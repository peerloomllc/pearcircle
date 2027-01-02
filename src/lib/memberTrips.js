// Per-member clearable shared-trip log (CIR-08, proposals/2027-01-01-erase-shared-trips.md).
//
// Each member owns one single-writer Hypercore per circle under namespace
// `trips:{circleId}`, encrypted with the circle encryption key. Unlike rows in
// the circle Autobase, individual blocks in this core can be cleared on disk
// (`core.clear(index, index + 1)`) when a trip expires after 7 days or when
// the author deletes it.
//
// Entry shapes (signed JSON):
//   trip:   { type: 'trip', pubkey, startTs, endTs, polyline, distanceMeters, durationMs, maxSpeedMps, v: 2, sig }
//   delete: { type: 'delete', pubkey, startTs, blockIndex, deletedAt, v: 2, sig }

const b4a = require('b4a')
const { sharedTripValue, FUTURE_TS_TOLERANCE_MS } = require('./tripWire')
const { TRIP_RETENTION_MS, tripIsExpired } = require('./tripRetention')

const TRIP_CORE_KEY_RE = /^[0-9a-f]{64}$/
const DEFAULT_MAX_SCAN = 64
const DEFAULT_FETCH_TIMEOUT_MS = 4000

function isValidTripCoreKey (key) {
  return typeof key === 'string' && TRIP_CORE_KEY_RE.test(key)
}

function openSelfTripCore (store, circleId, encryptionKeyHex, name = 'self') {
  const opts = { name }
  if (encryptionKeyHex) opts.encryptionKey = b4a.from(encryptionKeyHex, 'hex')
  return store.namespace('trips:' + circleId).get(opts)
}

function openPeerTripCore (store, coreKeyHex, encryptionKeyHex) {
  const opts = { key: b4a.from(coreKeyHex, 'hex') }
  if (encryptionKeyHex) opts.encryptionKey = b4a.from(encryptionKeyHex, 'hex')
  return store.get(opts)
}

function selfTripCoreBroken (core) {
  if (!core || core.closing || core.closed) return true
  return core.peers.some((p) => p.remoteFork === core.fork && p.remoteLength > core.length)
}

function buildSharedTripEntry (pubkey, trip) {
  return {
    type: 'trip',
    ...sharedTripValue(pubkey, trip),
    v: 2,
  }
}

function buildDeleteTripEntry (pubkey, startTs, blockIndex, deletedAt = Date.now()) {
  const entry = {
    type: 'delete',
    pubkey,
    startTs,
    deletedAt,
    v: 2,
  }
  if (Number.isInteger(blockIndex) && blockIndex >= 0) entry.blockIndex = blockIndex
  return entry
}

async function appendTripEntry (core, signedEntry) {
  await core.ready()
  await core.append(b4a.from(JSON.stringify(signedEntry)))
  return { index: core.length - 1, length: core.length }
}

function parseEntry (block) {
  if (!block) return null
  try {
    const obj = JSON.parse(b4a.toString(block))
    return obj && typeof obj === 'object' ? obj : null
  } catch {
    return null
  }
}

function isValidEntry (entry, expectedPubkey, verifyValue, now) {
  if (!entry || typeof entry !== 'object') return false
  if (typeof entry.pubkey !== 'string' || typeof entry.startTs !== 'number') return false
  if (expectedPubkey && entry.pubkey !== expectedPubkey) return false
  if (entry.startTs > now + FUTURE_TS_TOLERANCE_MS) return false
  if (typeof verifyValue === 'function' && !verifyValue(entry)) return false
  return entry.type === 'trip' || entry.type === 'delete'
}

// Scan backward from the tip of a trip core, clearing any deleted or expired
// blocks on disk and skipping download of blocks already named by a signed
// delete entry. Stops remote fetching after `maxConsecutiveMisses` unavailable
// blocks so a seeder's cleared 7-day prefix never stalls catch-up.
async function scanAndCleanTripCore (core, {
  expectedPubkey = null,
  verifyValue = null,
  now = Date.now(),
  retentionMs = TRIP_RETENTION_MS,
  maxScan = DEFAULT_MAX_SCAN,
  fetchMissing = true,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxConsecutiveMisses = 2,
} = {}) {
  await core.ready()
  const trips = []
  const deletedStartTs = new Set()
  const deletedIndices = new Set()
  const blockByStartTs = new Map()
  let clearedBlocks = 0

  if (core.length === 0) return { trips, deletedStartTs, deletedBlockIndices: deletedIndices, clearedBlocks, blockByStartTs }

  const minIdx = Math.max(0, core.length - maxScan)
  let expiredCutoff = -1
  let consecutiveMisses = 0
  let stopRemote = false

  for (let i = core.length - 1; i >= minIdx; i--) {
    if (deletedIndices.has(i)) {
      if (await core.has(i)) {
        try { await core.clear(i, i + 1); clearedBlocks++ } catch {}
      }
      continue
    }

    const local = await core.has(i)
    let block = null
    if (local) {
      block = await core.get(i, { wait: false }).catch(() => null)
    } else if (fetchMissing && !stopRemote) {
      block = await core.get(i, { wait: true, timeout: fetchTimeoutMs }).catch(() => null)
      if (!block) {
        consecutiveMisses++
        if (consecutiveMisses >= maxConsecutiveMisses) {
          stopRemote = true
          expiredCutoff = i
          break
        }
      } else {
        consecutiveMisses = 0
      }
    }
    if (!block) continue
    if (local) consecutiveMisses = 0

    const entry = parseEntry(block)
    if (!isValidEntry(entry, expectedPubkey, verifyValue, now)) continue

    if (entry.type === 'delete') {
      deletedStartTs.add(entry.startTs)
      if (Number.isInteger(entry.blockIndex) && entry.blockIndex >= 0 && entry.blockIndex < i) {
        deletedIndices.add(entry.blockIndex)
        if (await core.has(entry.blockIndex)) {
          try { await core.clear(entry.blockIndex, entry.blockIndex + 1); clearedBlocks++ } catch {}
        }
      }
      continue
    }

    if (deletedStartTs.has(entry.startTs)) {
      try { await core.clear(i, i + 1); clearedBlocks++ } catch {}
      continue
    }

    if (tripIsExpired(entry, now, retentionMs)) {
      try { await core.clear(i, i + 1); clearedBlocks++ } catch {}
      expiredCutoff = i
      break
    }

    if (!blockByStartTs.has(entry.startTs)) {
      blockByStartTs.set(entry.startTs, i)
      trips.push(entry)
    }
  }

  // Clear any older local trip blocks below the expired cutoff (or beyond maxScan)
  // without downloading missing ones.
  const clearBefore = expiredCutoff >= 0 ? expiredCutoff : minIdx
  for (let j = clearBefore - 1; j >= 0; j--) {
    if (!(await core.has(j))) continue
    const block = await core.get(j, { wait: false }).catch(() => null)
    const entry = parseEntry(block)
    if (!entry) continue
    if (entry.type === 'trip' && (deletedStartTs.has(entry.startTs) || tripIsExpired(entry, now, retentionMs))) {
      try { await core.clear(j, j + 1); clearedBlocks++ } catch {}
    } else if (deletedIndices.has(j)) {
      try { await core.clear(j, j + 1); clearedBlocks++ } catch {}
    }
  }

  return { trips, deletedStartTs, deletedBlockIndices: deletedIndices, clearedBlocks, blockByStartTs }
}

// Find the block index for a given startTs in our own trip core (for deletes
// after a restart when the in-memory index map is empty).
async function findTripBlockIndex (core, startTs, { expectedPubkey = null, verifyValue = null, maxScan = 128 } = {}) {
  await core.ready()
  const minIdx = Math.max(0, core.length - maxScan)
  for (let i = core.length - 1; i >= minIdx; i--) {
    if (!(await core.has(i))) continue
    const block = await core.get(i, { wait: false }).catch(() => null)
    const entry = parseEntry(block)
    if (!entry || entry.type !== 'trip' || entry.startTs !== startTs) continue
    if (expectedPubkey && entry.pubkey !== expectedPubkey) continue
    if (typeof verifyValue === 'function' && !verifyValue(entry)) continue
    return i
  }
  return null
}

// Same rule as lastSeenCutover: cut over off the circle Autobase once every
// visible member has announced a valid tripCore key in their presence row.
function allMembersAnnouncedTripCore (memberPubkeys, announcedSet) {
  if (!Array.isArray(memberPubkeys) || memberPubkeys.length === 0) return false
  if (!announcedSet || typeof announcedSet.has !== 'function') return false
  for (const pk of memberPubkeys) {
    if (typeof pk !== 'string' || !announcedSet.has(pk)) return false
  }
  return true
}

module.exports = {
  TRIP_CORE_KEY_RE,
  isValidTripCoreKey,
  openSelfTripCore,
  openPeerTripCore,
  selfTripCoreBroken,
  buildSharedTripEntry,
  buildDeleteTripEntry,
  appendTripEntry,
  scanAndCleanTripCore,
  findTripBlockIndex,
  allMembersAnnouncedTripCore,
}
