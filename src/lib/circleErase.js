// Erase what this phone stores of one circle, once its Autobase is closed.
//
// Deleting only part of a circle's logs is not enough: joining the circle again
// then opens a half-empty Autobase, which stops the app. So this finds all of
// them, also the empty logs every Autobase starts its view with.
//
// Never use it on a circle that is still joined (DECISIONS, 2026-05-29).
const b4a = require('b4a')
const Hypercore = require('hypercore')
const Hyperbee = require('hyperbee')
const { discoveryKey } = require('hypercore-crypto')
const AutoStore = require('autobase/lib/store')

const VIEWS = ['_system', '_encryption', 'view']
const LOCAL_NAME = 'local'
const LOCAL_STAGE_NAME = 'local:compact-stage'
const LOCAL_STAGE_DONE = '__pearcircle_compact_done__'
const COMPACT_FLAG_KEY = 'compactLocalNeeded'
const LOCAL_BEE_OPTS = { keyEncoding: 'utf-8', valueEncoding: 'json' }

// The discovery keys (hex) of the circle's logs.
//   keys:       log keys the caller knows: writers and last-known positions
//   namespaces: the corestore namespaces this phone used for the circle
async function findCircleLogs (store, { bootstrap, encryptionKey = null, keys = [], namespaces = [] }) {
  const found = new Set()
  const add = (key) => found.add(b4a.toString(discoveryKey(typeof key === 'string' ? b4a.from(key, 'hex') : key), 'hex'))
  for (const key of [bootstrap, ...keys]) add(key)
  for (const name of namespaces) {
    for await (const dk of store.list(store.namespace(name).ns)) found.add(b4a.toString(dk, 'hex'))
  }

  // The view logs are signed with the keys of the writers.
  const signersOf = async (dk) => ((await store.getAuth(dk))?.manifest?.signers ?? []).map((s) => b4a.toString(s.publicKey, 'hex'))
  const writers = new Set()
  for (const dk of found) for (const s of await signersOf(b4a.from(dk, 'hex'))) writers.add(s)
  for await (const dk of store.list()) {
    if ((await signersOf(dk)).some((s) => writers.has(s))) found.add(b4a.toString(dk, 'hex'))
  }

  // The empty logs a view starts with have no signer. Their key follows from the
  // circle, and from the manifest version.
  const views = new AutoStore({
    store,
    key: b4a.from(bootstrap, 'hex'),
    encryptionKey: encryptionKey ? b4a.from(encryptionKey, 'hex') : null,
  })
  for (const name of VIEWS) {
    for (const version of [0, 1, 2]) add(Hypercore.key(views._createManifest([], name, null, version, null, [], null)))
  }
  return [...found]
}

// Returns how many logs were deleted. A log that is not there is skipped, so the
// same list can be used again. Throws if one could not be deleted, after trying all.
async function eraseLogs (store, discoveryKeys) {
  let erased = 0
  let failed = null
  for (const dk of discoveryKeys) {
    try {
      if (!(await store.storage.hasCore(b4a.from(dk, 'hex')))) continue
      const core = store.get({ discoveryKey: b4a.from(dk, 'hex'), active: false, createIfMissing: false })
      await core.ready()
      await core.purge()
      erased++
    } catch (err) { failed = err }
  }
  if (failed) throw failed
  return erased
}

// Discovery keys (hex) in `store` that are not in `keepDiscoveryKeys`.
async function findOrphanLogs (store, keepDiscoveryKeys) {
  const keep = keepDiscoveryKeys instanceof Set ? keepDiscoveryKeys : new Set(keepDiscoveryKeys)
  const orphans = []
  for await (const dk of store.list()) {
    const hex = b4a.toString(dk, 'hex')
    if (!keep.has(hex)) orphans.push(hex)
  }
  return orphans
}

async function copyStageToLocal (store, stageCore, stageDb, expectedCount) {
  const oldLocal = store.get({ name: LOCAL_NAME })
  await oldLocal.ready()
  await oldLocal.purge()

  const core = store.get({ name: LOCAL_NAME })
  await core.ready()
  const db = new Hyperbee(core, LOCAL_BEE_OPTS)
  await db.ready()

  const batch = db.batch()
  let written = 0
  for await (const { key, value } of stageDb.createReadStream()) {
    if (key === LOCAL_STAGE_DONE || key === COMPACT_FLAG_KEY) continue
    await batch.put(key, value)
    written++
  }
  await batch.flush()
  if (written !== expectedCount) throw new Error('local db compact count mismatch: ' + written + ' vs ' + expectedCount)

  await stageCore.purge()
  return { core, db, rows: written }
}

// Open the local Hyperbee, recovering cleanly if an earlier compaction crashed
// mid-way. Keeps the live database named `local` so older versions still open it.
async function openLocalDb (store) {
  const stageCore = store.get({ name: LOCAL_STAGE_NAME })
  await stageCore.ready()
  if (stageCore.length > 0) {
    const stageDb = new Hyperbee(stageCore, LOCAL_BEE_OPTS)
    await stageDb.ready()
    const done = (await stageDb.get(LOCAL_STAGE_DONE).catch(() => null))?.value
    if (done && Number.isInteger(done.count) && done.count >= 0) {
      const { core, db, rows } = await copyStageToLocal(store, stageCore, stageDb, done.count)
      return { core, db, recovered: true, rows }
    }
    await stageCore.purge()
  } else {
    await stageCore.purge()
  }

  const core = store.get({ name: LOCAL_NAME })
  await core.ready()
  const db = new Hyperbee(core, LOCAL_BEE_OPTS)
  await db.ready()
  return { core, db, recovered: false, rows: 0 }
}

// Rebuild `local` with only its live rows so deleted entries (such as left
// circles, geofences and pruned trips) no longer remain in earlier blocks.
// Crash-safe via two-phase staging: `local` is untouched until the staging copy
// is flushed and verified.
async function compactLocalDbIfNeeded (store, localCore, localDb, { minExtraBlocks = 20, force = false, _crashAfterStage = false, _crashAfterPurgeLocal = false } = {}) {
  const before = localCore.length
  if (before === 0) return { core: localCore, db: localDb, compacted: false, rows: 0, before, after: before }

  const rows = []
  let flagged = false
  for await (const { key, value } of localDb.createReadStream()) {
    if (key === COMPACT_FLAG_KEY) { flagged = true; continue }
    if (key === LOCAL_STAGE_DONE) continue
    rows.push({ key, value })
  }
  if (!force && !flagged && before <= rows.length + minExtraBlocks) {
    return { core: localCore, db: localDb, compacted: false, rows: rows.length, before, after: before }
  }

  const stageCore = store.get({ name: LOCAL_STAGE_NAME })
  await stageCore.ready()
  if (stageCore.length > 0) await stageCore.purge()
  const freshStageCore = stageCore.closed ? store.get({ name: LOCAL_STAGE_NAME }) : stageCore
  await freshStageCore.ready()
  const stageDb = new Hyperbee(freshStageCore, LOCAL_BEE_OPTS)
  await stageDb.ready()

  const stageBatch = stageDb.batch()
  for (const { key, value } of rows) await stageBatch.put(key, value)
  await stageBatch.put(LOCAL_STAGE_DONE, { count: rows.length })
  await stageBatch.flush()

  let verified = 0
  for await (const { key } of stageDb.createReadStream()) {
    if (key === LOCAL_STAGE_DONE) continue
    verified++
  }
  if (verified !== rows.length) {
    await freshStageCore.purge()
    return { core: localCore, db: localDb, compacted: false, rows: rows.length, before, after: before }
  }

  if (_crashAfterStage) return { core: localCore, db: localDb, compacted: false, rows: rows.length, before, after: before }

  await localCore.purge()
  if (_crashAfterPurgeLocal) return { core: null, db: null, compacted: false, rows: rows.length, before, after: 0 }

  const core = store.get({ name: LOCAL_NAME })
  await core.ready()
  const db = new Hyperbee(core, LOCAL_BEE_OPTS)
  await db.ready()
  const restoreBatch = db.batch()
  let written = 0
  for await (const { key, value } of stageDb.createReadStream()) {
    if (key === LOCAL_STAGE_DONE || key === COMPACT_FLAG_KEY) continue
    await restoreBatch.put(key, value)
    written++
  }
  await restoreBatch.flush()
  if (written !== rows.length) throw new Error('local db compact restore mismatch: ' + written + ' vs ' + rows.length)

  await freshStageCore.purge()
  return { core, db, compacted: true, rows: rows.length, before, after: core.length }
}

module.exports = { findCircleLogs, eraseLogs, findOrphanLogs, openLocalDb, compactLocalDbIfNeeded, COMPACT_FLAG_KEY, LOCAL_NAME, LOCAL_STAGE_NAME }
