// Clearable per-member shared-trip cores (CIR-08, proposals/2027-01-01-erase-shared-trips.md).
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { signValue, verifyValue } = require('../src/lib/sign')
const { generateKeypair } = require('../src/identity')
const { mergeTripStreams } = require('../src/lib/tripWire')
const { TRIP_RETENTION_MS } = require('../src/lib/tripRetention')
const { findCircleLogs, eraseLogs } = require('../src/lib/circleErase')
const {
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
} = require('../src/lib/memberTrips')

const ENC = b4a.alloc(32, 11).toString('hex')
const NOW = 1_800_000_000_000
const DAY = 24 * 3600 * 1000

function tmpStore () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtrip-'))
  return {
    dir,
    store: new Corestore(path.join(dir, 's')),
    async cleanup () {
      await this.store.close().catch(() => {})
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeTrip (startTs, latBase) {
  return {
    startTs,
    endTs: startTs + 10 * 60 * 1000,
    polyline: [
      [latBase, -122.4],
      [latBase + 0.01, -122.41],
      [latBase + 0.02, -122.42],
    ],
    distanceMeters: 2500,
    durationMs: 10 * 60 * 1000,
    maxSpeedMps: 15,
  }
}

async function rawCoreText (core) {
  const out = []
  for (let i = 0; i < core.length; i++) {
    if (!(await core.has(i))) continue
    const blk = await core.get(i, { wait: false }).catch(() => null)
    if (blk) out.push(b4a.toString(blk, 'utf8'))
  }
  return out.join('\n')
}

test('deleting a shared trip clears its block on sender, connected receiver and skips download on offline receiver', async () => {
  const sender = tmpStore()
  const onlineRx = tmpStore()
  const offlineRx = tmpStore()
  const kp = generateKeypair()
  const pk = b4a.toString(kp.publicKey, 'hex')

  try {
    const selfCore = openSelfTripCore(sender.store, 'c1', ENC)
    const t1 = makeTrip(NOW - 3 * 3600 * 1000, 37.1)
    const t2 = makeTrip(NOW - 2 * 3600 * 1000, 37.2) // will be deleted
    const t3 = makeTrip(NOW - 1 * 3600 * 1000, 37.3)

    const e1 = signValue(buildSharedTripEntry(pk, t1), kp.secretKey)
    const e2 = signValue(buildSharedTripEntry(pk, t2), kp.secretKey)
    const e3 = signValue(buildSharedTripEntry(pk, t3), kp.secretKey)

    const r1 = await appendTripEntry(selfCore, e1)
    const r2 = await appendTripEntry(selfCore, e2)
    const r3 = await appendTripEntry(selfCore, e3)
    expect([r1.index, r2.index, r3.index]).toEqual([0, 1, 2])
    const keyHex = b4a.toString(selfCore.key, 'hex')

    // Online receiver syncs all 3 trips before the delete happens.
    const s1 = sender.store.replicate(true)
    const s2 = onlineRx.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    const peerOnline = openPeerTripCore(onlineRx.store, keyHex, ENC)
    await peerOnline.ready()
    await peerOnline.update({ wait: true })
    const beforeDel = await scanAndCleanTripCore(peerOnline, { expectedPubkey: pk, verifyValue, now: NOW })
    expect(beforeDel.trips.map((t) => t.startTs)).toEqual([t3.startTs, t2.startTs, t1.startTs])
    expect(await peerOnline.has(1)).toBe(true)
    expect(await rawCoreText(peerOnline)).toContain('37.2')

    // Sender deletes t2: finds block index 1, clears block 1 locally and appends delete record at block 3.
    const idx = await findTripBlockIndex(selfCore, t2.startTs, { expectedPubkey: pk, verifyValue })
    expect(idx).toBe(1)
    await selfCore.clear(idx, idx + 1)
    await appendTripEntry(selfCore, signValue(buildDeleteTripEntry(pk, t2.startTs, idx, NOW), kp.secretKey))
    expect(await selfCore.has(1)).toBe(false)
    expect(await rawCoreText(selfCore)).not.toContain('37.2')

    // Online receiver pulls the delete record and clears block 1 from disk too.
    await peerOnline.update({ wait: true })
    const afterDel = await scanAndCleanTripCore(peerOnline, { expectedPubkey: pk, verifyValue, now: NOW })
    expect(afterDel.clearedBlocks).toBe(1)
    expect(await peerOnline.has(1)).toBe(false)
    expect(afterDel.deletedStartTs.has(t2.startTs)).toBe(true)
    expect(afterDel.trips.map((t) => t.startTs)).toEqual([t3.startTs, t1.startTs])
    expect(await rawCoreText(peerOnline)).not.toContain('37.2')

    s1.destroy()
    s2.destroy()

    // Offline receiver connects after the delete: sees block 3 first and never downloads block 1.
    const s3 = sender.store.replicate(true)
    const s4 = offlineRx.store.replicate(false)
    s3.pipe(s4).pipe(s3)
    const peerOffline = openPeerTripCore(offlineRx.store, keyHex, ENC)
    await peerOffline.ready()
    await peerOffline.update({ wait: true })
    const offRes = await scanAndCleanTripCore(peerOffline, { expectedPubkey: pk, verifyValue, now: NOW })
    expect(offRes.trips.map((t) => t.startTs)).toEqual([t3.startTs, t1.startTs])
    expect(offRes.deletedStartTs.has(t2.startTs)).toBe(true)
    expect(await peerOffline.has(1)).toBe(false)
    expect(await rawCoreText(peerOffline)).not.toContain('37.2')

    // Merging delete tombstones with legacy trips hides t2 across sources.
    const merged = mergeTripStreams({
      circleTrips: [
        [e2],
        [...offRes.trips, ...[...offRes.deletedStartTs].map((startTs) => ({ pubkey: pk, startTs, deleted: true }))],
      ],
    })
    expect(merged.map((t) => t.startTs)).toEqual([t3.startTs, t1.startTs])

    s3.destroy()
    s4.destroy()
    await Promise.all([selfCore.close(), peerOnline.close(), peerOffline.close()])
  } finally {
    await Promise.all([sender.cleanup(), onlineRx.cleanup(), offlineRx.cleanup()])
  }
})

test('7-day expiry clears old blocks on both sender and receiver while keeping recent trips', async () => {
  const sender = tmpStore()
  const rx = tmpStore()
  const kp = generateKeypair()
  const pk = b4a.toString(kp.publicKey, 'hex')

  try {
    const selfCore = openSelfTripCore(sender.store, 'c2', ENC)
    const oldTrip = makeTrip(NOW - 9 * DAY, 38.1)
    const freshTrip = makeTrip(NOW - 4 * DAY, 38.2)
    await appendTripEntry(selfCore, signValue(buildSharedTripEntry(pk, oldTrip), kp.secretKey))
    await appendTripEntry(selfCore, signValue(buildSharedTripEntry(pk, freshTrip), kp.secretKey))

    const s1 = sender.store.replicate(true)
    const s2 = rx.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    const peerCore = openPeerTripCore(rx.store, b4a.toString(selfCore.key, 'hex'), ENC)
    await peerCore.ready()
    await peerCore.update({ wait: true })
    // Download both blocks at NOW - 3 days while both are still inside the 7-day window.
    const earlyRes = await scanAndCleanTripCore(peerCore, { expectedPubkey: pk, verifyValue, now: NOW - 3 * DAY })
    expect(earlyRes.trips).toHaveLength(2)
    expect(await peerCore.has(0)).toBe(true)
    expect(await rawCoreText(peerCore)).toContain('38.1')

    // At NOW (9 days later), both sender and receiver clear block 0 and keep block 1.
    const senderPrune = await scanAndCleanTripCore(selfCore, { expectedPubkey: pk, verifyValue, now: NOW, retentionMs: TRIP_RETENTION_MS, fetchMissing: false })
    const peerPrune = await scanAndCleanTripCore(peerCore, { expectedPubkey: pk, verifyValue, now: NOW, retentionMs: TRIP_RETENTION_MS, fetchMissing: false })
    expect(senderPrune.clearedBlocks).toBe(1)
    expect(peerPrune.clearedBlocks).toBe(1)
    expect(await selfCore.has(0)).toBe(false)
    expect(await selfCore.has(1)).toBe(true)
    expect(await peerCore.has(0)).toBe(false)
    expect(await peerCore.has(1)).toBe(true)
    expect(await rawCoreText(peerCore)).not.toContain('38.1')
    expect(await rawCoreText(peerCore)).toContain('38.2')
    expect(peerPrune.trips.map((t) => t.startTs)).toEqual([freshTrip.startTs])

    s1.destroy()
    s2.destroy()
    await Promise.all([selfCore.close(), peerCore.close()])
  } finally {
    await Promise.all([sender.cleanup(), rx.cleanup()])
  }
})

test('forged delete entries and unencrypted blind readers are rejected', async () => {
  const sender = tmpStore()
  const blind = tmpStore()
  const kp = generateKeypair()
  const other = generateKeypair()
  const pk = b4a.toString(kp.publicKey, 'hex')

  try {
    const selfCore = openSelfTripCore(sender.store, 'c3', ENC)
    const t1 = makeTrip(NOW - 3600 * 1000, 39.1)
    await appendTripEntry(selfCore, signValue(buildSharedTripEntry(pk, t1), kp.secretKey))
    // Append a forged delete signed by another key.
    await appendTripEntry(selfCore, signValue(buildDeleteTripEntry(pk, t1.startTs, 0, NOW), other.secretKey))

    const res = await scanAndCleanTripCore(selfCore, { expectedPubkey: pk, verifyValue, now: NOW, fetchMissing: false })
    expect(res.trips).toHaveLength(1)
    expect(res.clearedBlocks).toBe(0)
    expect(await selfCore.has(0)).toBe(true)

    // A blind peer without the circle encryption key cannot read any trip.
    const s1 = sender.store.replicate(true)
    const s2 = blind.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    const blindCore = openPeerTripCore(blind.store, b4a.toString(selfCore.key, 'hex'), null)
    await blindCore.ready()
    await blindCore.update({ wait: true })
    const blindRes = await scanAndCleanTripCore(blindCore, { expectedPubkey: pk, verifyValue, now: NOW })
    expect(blindRes.trips).toEqual([])

    s1.destroy()
    s2.destroy()
    await Promise.all([selfCore.close(), blindCore.close()])
  } finally {
    await Promise.all([sender.cleanup(), blind.cleanup()])
  }
})

test('cutover gate, key validation, selfCoreBroken and circleErase integration', async () => {
  expect(isValidTripCoreKey('a'.repeat(64))).toBe(true)
  expect(isValidTripCoreKey('short')).toBe(false)
  expect(allMembersAnnouncedTripCore([], new Set())).toBe(false)
  expect(allMembersAnnouncedTripCore(['a', 'b'], new Set(['a']))).toBe(false)
  expect(allMembersAnnouncedTripCore(['a', 'b'], new Set(['a', 'b']))).toBe(true)

  const t = tmpStore()
  try {
    const core = openSelfTripCore(t.store, 'c4', ENC)
    await core.ready()
    expect(selfTripCoreBroken(core)).toBe(false)
    expect(selfTripCoreBroken({ length: 2, fork: 0, closing: null, closed: false, peers: [{ remoteFork: 0, remoteLength: 5 }] })).toBe(true)

    // findCircleLogs with trips:{circleId} namespace includes the self trip core and eraseLogs deletes it.
    const logs = await findCircleLogs(t.store, {
      bootstrap: '11'.repeat(32),
      encryptionKey: ENC,
      keys: [],
      namespaces: ['trips:c4'],
    })
    expect(logs).toContain(b4a.toString(core.discoveryKey, 'hex'))
    await core.close()
    await eraseLogs(t.store, logs)
    const left = []
    for await (const dk of t.store.list()) left.push(b4a.toString(dk, 'hex'))
    expect(left).toEqual([])
  } finally {
    await t.cleanup()
  }
})

test('scanAndCleanTripCore stops remote fetching after consecutive misses on a cleared prefix', async () => {
  const kp = generateKeypair()
  const pk = b4a.toString(kp.publicKey, 'hex')
  const recent = signValue(buildSharedTripEntry(pk, makeTrip(NOW - 3600 * 1000, 40.1)), kp.secretKey)
  const fetched = []
  const fakeCore = {
    length: 10,
    ready: async () => {},
    has: async (i) => i === 9,
    get: async (i, opts) => {
      if (i === 9) return b4a.from(JSON.stringify(recent))
      fetched.push(i)
      if (opts && opts.wait) return null
      return null
    },
    clear: async () => {},
  }
  const res = await scanAndCleanTripCore(fakeCore, {
    expectedPubkey: pk,
    verifyValue,
    now: NOW,
    fetchTimeoutMs: 50,
    maxConsecutiveMisses: 2,
  })
  expect(res.trips).toHaveLength(1)
  expect(fetched).toEqual([8, 7])
})
