// Leaving a circle erases its logs from this phone, leaves other circles alone
// and lets the person join the same circle again.
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const { findCircleLogs, eraseLogs, findOrphanLogs, openLocalDb, compactLocalDbIfNeeded, COMPACT_FLAG_KEY, LOCAL_NAME, LOCAL_STAGE_NAME } = require('../src/lib/circleErase')
const { openSelfCore, appendFix } = require('../src/memberLastKnown')
const { withTimeout } = require('../src/lib/appendTimeout')

const ENC = '07'.repeat(32)

function openBase (store, key) {
  return new Autobase(store, key, {
    valueEncoding: 'json',
    encryptionKey: b4a.from(ENC, 'hex'),
    open: (s) => new Hyperbee(s.get('view'), { extension: false, keyEncoding: 'utf-8', valueEncoding: 'json' }),
    apply: async (nodes, view, base) => {
      for (const { value: op } of nodes) {
        if (op.addWriter) await base.addWriter(b4a.from(op.addWriter, 'hex'))
        else await view.put(op.key, 1)
      }
    },
  })
}

async function syncUntil (a, b, until) {
  const x = a.replicate(true)
  const y = b.replicate(false)
  x.on('error', () => {})
  y.on('error', () => {})
  x.pipe(y).pipe(x)
  let done = false
  for (let i = 0; i < 200 && !done; i++) {
    await a.update()
    await b.update()
    done = await until()
    if (!done) await new Promise((resolve) => setTimeout(resolve, 25))
  }
  x.destroy()
  y.destroy()
  if (!done) throw new Error('did not sync')
}

const names = async (base) => {
  const out = []
  for await (const { key } of base.view.createReadStream()) out.push(key)
  return out
}

const storedLogs = async (store) => {
  const out = []
  for await (const dk of store.list()) out.push(b4a.toString(dk, 'hex'))
  return out
}

let dir, owner, phone
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erase-'))
  owner = new Corestore(path.join(dir, 'owner'))
  phone = new Corestore(path.join(dir, 'phone'))
})
afterEach(async () => {
  await owner.close()
  await phone.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

// The phone joins the owner's circle and writes to it.
async function join (circle, ns, place) {
  const base = openBase(phone.namespace(ns), circle.key)
  await base.ready()
  await circle.append({ addWriter: b4a.toString(base.local.key, 'hex') })
  await syncUntil(circle, base, () => base.writable)
  await base.append({ key: place })
  await syncUntil(circle, base, async () => (await names(circle)).includes(place))
  return base
}

async function erase (base, ns) {
  const keys = []
  for await (const { key } of base.system.list()) keys.push(key)
  const logs = await findCircleLogs(phone, { bootstrap: b4a.toString(base.key, 'hex'), encryptionKey: ENC, keys, namespaces: [ns] })
  await base.close()
  await eraseLogs(phone, logs)
  return logs
}

test('everything of the circle is gone, the other circle stays', async () => {
  const kept = openBase(owner.namespace('kept'), null)
  const left = openBase(owner.namespace('left'), null)
  await kept.append({ key: 'home' })
  await left.append({ key: 'school' })
  const onPhone = await join(kept, 'kept', 'work')
  const before = await storedLogs(phone)
  const leaving = await join(left, 'left', 'gym')
  expect((await storedLogs(phone)).length).toBeGreaterThan(before.length)

  const logs = await erase(leaving, 'left')
  expect((await storedLogs(phone)).sort()).toEqual(before.sort())
  expect(before.filter((dk) => logs.includes(dk))).toEqual([])
  expect(await names(onPhone)).toEqual(['home', 'work'])
  await kept.append({ key: 'later' })
  await syncUntil(kept, onPhone, async () => (await names(onPhone)).includes('later'))

  await Promise.all([kept.close(), left.close(), onPhone.close()])
})

test('the same circle can be joined again, also after stopping halfway', async () => {
  const circle = openBase(owner.namespace('circle'), null)
  await circle.append({ key: 'home' })
  const expected = ['home']
  for (let round = 1; round <= 3; round++) {
    const base = await join(circle, 'circle:r' + round, 'place' + round)
    expected.push('place' + round)
    expect(await names(base)).toEqual(expected)
    if (round === 2) {
      // Only half of the logs were erased. The next start finishes the list.
      const keys = []
      for await (const { key } of base.system.list()) keys.push(key)
      const logs = await findCircleLogs(phone, { bootstrap: b4a.toString(circle.key, 'hex'), encryptionKey: ENC, keys, namespaces: ['circle:r2'] })
      await base.close()
      await eraseLogs(phone, logs.slice(0, 4))
      await phone.close()
      phone = new Corestore(path.join(dir, 'phone'))
      await eraseLogs(phone, logs)
    } else await erase(base, 'circle:r' + round)
    expect(await storedLogs(phone)).toEqual([])
  }
  await circle.close()
})

function loadSweepOrphanLogs (env) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')
  const start = src.indexOf('async function sweepOrphanLogs (localCore, joinedRecords) {')
  const end = src.indexOf('// Autobase hooks.', start)
  if (start < 0 || end <= start) throw new Error('could not slice sweepOrphanLogs from bare.js')
  const fn = new Function(
    'env',
    `
    const {
      require, b4a, _store, _localDb, _circleBases, _oldBases,
      _degradedCircles, _repairingCircles, LEAVING, isWriterKey,
      withTimeout, READ_TIMEOUT_MS, findCircleLogs, findOrphanLogs,
      eraseLogs, circleNamespaceKey, mark, compactStore
    } = env
    ${src.slice(start, end)}
    return sweepOrphanLogs
    `
  )
  return fn(env)
}

async function rawBlocksText (core) {
  const parts = []
  for (let i = 0; i < core.length; i++) {
    const blk = await core.get(i, { wait: false }).catch(() => null)
    if (blk) parts.push(b4a.toString(blk, 'utf8'))
  }
  return parts.join('\n')
}

test('orphan sweep erases circles left before PR #332 while keeping current circles and local db', async () => {
  const kept = openBase(owner.namespace('kept'), null)
  const leftOld = openBase(owner.namespace('leftOld'), null)
  await kept.append({ key: 'home' })
  await leftOld.append({ key: 'secret-old-place' })

  const { core: localCore, db: localDb } = await openLocalDb(phone)
  await localDb.put('identity', { publicKey: 'aa'.repeat(32) })

  const onPhone = await join(kept, 'kept', 'work')
  const selfPos = openSelfCore(phone, 'kept', ENC)
  await appendFix(selfPos, { pubkey: 'me', ts: 1, lat: 10, lon: 20 })
  const before = await storedLogs(phone)

  // Simulate leaving a circle before PR #332: close its Autobase without erasing its logs.
  const leaving = await join(leftOld, 'leftOld', 'gym')
  const leftPos = openSelfCore(phone, 'leftOld', ENC)
  await appendFix(leftPos, { pubkey: 'me', ts: 2, lat: 30, lon: 40 })
  await leaving.close()
  await leftPos.close()
  expect((await storedLogs(phone)).length).toBeGreaterThan(before.length)

  const marks = []
  const compacted = []
  const sweep = loadSweepOrphanLogs({
    require,
    b4a,
    _store: phone,
    _localDb: localDb,
    _circleBases: new Map([['kept', onPhone]]),
    _oldBases: new Map(),
    _degradedCircles: new Set(),
    _repairingCircles: new Set(),
    LEAVING: 'leaving:',
    isWriterKey: (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k),
    withTimeout,
    READ_TIMEOUT_MS: 5000,
    findCircleLogs,
    findOrphanLogs,
    eraseLogs,
    circleNamespaceKey: (cid, gen) => (gen ? cid + ':r' + gen : cid),
    mark: (ev, data) => marks.push({ ev, ...data }),
    compactStore: (why) => compacted.push(why),
  })

  const joinedRecords = [{ circleId: 'kept', bootstrap: b4a.toString(kept.key, 'hex'), encryptionKey: ENC, rebuildGen: 0 }]
  await sweep(localCore, joinedRecords)

  expect(marks.some((m) => m.ev === 'orphans:erased' && m.count > 0)).toBe(true)
  expect(compacted).toEqual(['orphans-erased'])
  expect((await storedLogs(phone)).sort()).toEqual(before.sort())
  expect(await names(onPhone)).toEqual(['home', 'work'])
  await kept.append({ key: 'after-sweep' })
  await syncUntil(kept, onPhone, async () => (await names(onPhone)).includes('after-sweep'))

  await Promise.all([kept.close(), leftOld.close(), onPhone.close(), selfPos.close(), localCore.close()])
})

test('orphan sweep aborts without deleting anything when any safety gate triggers', async () => {
  const leftOld = openBase(owner.namespace('leftOld'), null)
  await leftOld.append({ key: 'school' })
  const { core: localCore, db: localDb } = await openLocalDb(phone)
  const leaving = await join(leftOld, 'leftOld', 'gym')
  await leaving.close()
  const before = (await storedLogs(phone)).sort()

  const runCase = async (overrides = {}) => {
    const marks = []
    const sweep = loadSweepOrphanLogs({
      require,
      b4a,
      _store: phone,
      _localDb: localDb,
      _circleBases: new Map(),
      _oldBases: new Map(),
      _degradedCircles: new Set(),
      _repairingCircles: new Set(),
      LEAVING: 'leaving:',
      isWriterKey: (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k),
      withTimeout,
      READ_TIMEOUT_MS: 5000,
      findCircleLogs,
      findOrphanLogs,
      eraseLogs,
      circleNamespaceKey: (cid, gen) => (gen ? cid + ':r' + gen : cid),
      mark: (ev, data) => marks.push({ ev, ...data }),
      compactStore: () => {},
      ...overrides.env,
    })
    await sweep(localCore, overrides.joined ?? [])
    return marks
  }

  // Degraded circle
  let marks = await runCase({ env: { _degradedCircles: new Set(['c1']) } })
  expect(marks).toEqual([{ ev: 'orphans:skipped', reason: 'degraded-or-repairing' }])
  expect((await storedLogs(phone)).sort()).toEqual(before)

  // Unmounted joined circle
  marks = await runCase({ joined: [{ circleId: 'c1', bootstrap: '11'.repeat(32) }] })
  expect(marks[0].reason).toBe('unmounted-circle')
  expect((await storedLogs(phone)).sort()).toEqual(before)

  // Moving circle
  marks = await runCase({ joined: [{ circleId: 'c1', bootstrap: '11'.repeat(32), moving: { target: {} } }] })
  expect(marks[0].reason).toBe('incomplete-or-moving')
  expect((await storedLogs(phone)).sort()).toEqual(before)

  // Pending move job
  await localDb.put('moves:job:c1', { id: 'm1' })
  marks = await runCase()
  expect(marks[0].reason).toBe('move-job')
  expect((await storedLogs(phone)).sort()).toEqual(before)
  await localDb.del('moves:job:c1')

  // Pending erase
  await localDb.put('erase:c1', ['22'.repeat(32)])
  marks = await runCase()
  expect(marks[0].reason).toBe('erase-pending')
  expect((await storedLogs(phone)).sort()).toEqual(before)
  await localDb.del('erase:c1')

  // Pending leaving goodbye log is preserved while orphans are erased.
  const goodbyeCore = phone.get({ name: 'goodbye-log' })
  await goodbyeCore.append(b4a.from('bye'))
  const goodbyeDk = b4a.toString(goodbyeCore.discoveryKey, 'hex')
  await localDb.put('leaving:g1', { key: b4a.toString(goodbyeCore.key, 'hex') })
  marks = await runCase()
  expect(marks.some((m) => m.ev === 'orphans:erased')).toBe(true)
  expect((await storedLogs(phone)).sort()).toEqual([b4a.toString(localCore.discoveryKey, 'hex'), goodbyeDk].sort())

  await Promise.all([leftOld.close(), goodbyeCore.close(), localCore.close()])
})

test('local db compaction erases deleted row history and recovers from crashes at any step', async () => {
  let { core, db } = await openLocalDb(phone)
  await db.put('identity', { publicKey: 'ab'.repeat(32), secretKey: 'cd'.repeat(64) })
  await db.put('circles:joined:kept', { circleId: 'kept', bootstrap: '11'.repeat(32) })
  await db.put('circles:joined:left', { circleId: 'left', circleKey: 'SECRET_LEFT_CIRCLE_KEY_999' })
  await db.del('circles:joined:left')
  await db.put(COMPACT_FLAG_KEY, { at: Date.now() })

  // Before compaction, the deleted circle key is still sitting in an earlier block.
  expect(await rawBlocksText(core)).toContain('SECRET_LEFT_CIRCLE_KEY_999')

  // 1. Crash right after staging completes (before purging local): recovery rebuilds cleanly.
  const staged = await compactLocalDbIfNeeded(phone, core, db, { _crashAfterStage: true })
  expect(staged.compacted).toBe(false)
  await core.close()
  await phone.close()

  phone = new Corestore(path.join(dir, 'phone'))
  const rec1 = await openLocalDb(phone)
  expect(rec1.recovered).toBe(true)
  expect((await rec1.db.get('identity')).value.publicKey).toBe('ab'.repeat(32))
  expect((await rec1.db.get('circles:joined:kept')).value.circleId).toBe('kept')
  expect(await rec1.db.get('circles:joined:left')).toBeNull()
  expect(await rec1.db.get(COMPACT_FLAG_KEY)).toBeNull()
  expect(await rawBlocksText(rec1.core)).not.toContain('SECRET_LEFT_CIRCLE_KEY_999')
  expect(await storedLogs(phone)).toEqual([b4a.toString(rec1.core.discoveryKey, 'hex')])

  // Second compaction right away is a no-op.
  const noop = await compactLocalDbIfNeeded(phone, rec1.core, rec1.db)
  expect(noop.compacted).toBe(false)

  // 2. Crash right after purging local (worst-case crash window): recovery restores everything from stage.
  await rec1.db.put('circles:joined:left2', { circleId: 'left2', circleKey: 'SECRET_SECOND_KEY_777' })
  await rec1.db.del('circles:joined:left2')
  await rec1.db.put(COMPACT_FLAG_KEY, { at: Date.now() })
  await compactLocalDbIfNeeded(phone, rec1.core, rec1.db, { _crashAfterPurgeLocal: true })
  await phone.close()

  phone = new Corestore(path.join(dir, 'phone'))
  const rec2 = await openLocalDb(phone)
  expect(rec2.recovered).toBe(true)
  expect((await rec2.db.get('identity')).value.publicKey).toBe('ab'.repeat(32))
  expect((await rec2.db.get('circles:joined:kept')).value.circleId).toBe('kept')
  expect(await rawBlocksText(rec2.core)).not.toContain('SECRET_SECOND_KEY_777')

  // 3. Incomplete staging core (crash mid-Phase 1) leaves original local untouched.
  const halfStage = phone.get({ name: LOCAL_STAGE_NAME })
  await halfStage.append(b4a.from('partial'))
  await halfStage.close()
  await rec2.core.close()
  await phone.close()

  phone = new Corestore(path.join(dir, 'phone'))
  const rec3 = await openLocalDb(phone)
  expect(rec3.recovered).toBe(false)
  expect((await rec3.db.get('identity')).value.publicKey).toBe('ab'.repeat(32))
  expect((await rec3.db.get('circles:joined:kept')).value.circleId).toBe('kept')
  expect(await storedLogs(phone)).toEqual([b4a.toString(rec3.core.discoveryKey, 'hex')])

  // 4. Normal upgrade path (no flag, > minExtraBlocks dead blocks): compacts automatically.
  await rec3.db.put('circles:joined:pre332', { circleId: 'pre332', circleKey: 'SECRET_PRE332_KEY_555' })
  await rec3.db.del('circles:joined:pre332')
  for (let i = 0; i < 25; i++) await rec3.db.put('geofence:c1:p1', { inside: i % 2 === 0, ts: i })
  expect(await rawBlocksText(rec3.core)).toContain('SECRET_PRE332_KEY_555')
  const autoRes = await compactLocalDbIfNeeded(phone, rec3.core, rec3.db)
  expect(autoRes.compacted).toBe(true)
  expect(autoRes.after).toBeLessThan(autoRes.before)
  expect(await rawBlocksText(autoRes.core)).not.toContain('SECRET_PRE332_KEY_555')
  expect((await autoRes.db.get('identity')).value.publicKey).toBe('ab'.repeat(32))
  expect((await autoRes.db.get('geofence:c1:p1')).value.ts).toBe(24)
  expect(await storedLogs(phone)).toEqual([b4a.toString(autoRes.core.discoveryKey, 'hex')])

  // 5. Rollback compatibility: an older version opening `name: 'local'` directly reads all live rows.
  await autoRes.core.close()
  await phone.close()
  phone = new Corestore(path.join(dir, 'phone'))
  const legacyCore = phone.get({ name: LOCAL_NAME })
  await legacyCore.ready()
  const legacyDb = new Hyperbee(legacyCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await legacyDb.ready()
  expect((await legacyDb.get('identity')).value.publicKey).toBe('ab'.repeat(32))
  expect((await legacyDb.get('circles:joined:kept')).value.circleId).toBe('kept')
  await legacyCore.close()
})
