// Simulated-peer tests for PearCircle keeping everyone's newest position on
// PeerLoom Seeder (proposals/2026-12-31-pearcircle-newest-position-on-seeder.md).
// Runs the literal plsPositionsAll, plsPositions and freshCopies functions from
// src/bare.js against a real peerloom-seeder child process when
// ../peerloom-seeder exists (keeps Babel/Jest out of peerloom-seeder and
// matches production process separation).

const fs = require('fs')
const os = require('os')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const b4a = require('b4a')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Protomux = require('protomux')
const c = require('compact-encoding')
const createTestnet = require('hyperdht/testnet')
const plsClient = require('../src/peerloom-seeder/client')
const { NAMES } = require('../src/peerloom-seeder/protocol')
const { openSelfCore, openPeerCore, appendFix, readTipDetailed } = require('../src/memberLastKnown')
const { signValue } = require('../src/lib/sign')
const { generateKeypair } = require('../src/identity')

const sibling = path.join(__dirname, '..', '..', 'peerloom-seeder')
const hasSibling = fs.existsSync(sibling)
const describeIf = hasSibling ? describe : describe.skip

const hex = (buf) => b4a.toString(buf, 'hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ENC = b4a.alloc(32, 7).toString('hex')

jest.setTimeout(120000)

async function waitFor (what, fn, timeout = 25000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(100)
  }
  throw new Error('timed out waiting for ' + what)
}

const SEEDER_RUNNER = `
const readline = require('readline')
const b4a = require('b4a')
const { createSeeder } = require(process.argv[1])
const dataDir = process.argv[2]
const bootstrap = JSON.parse(process.argv[3])
let seeder = null
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
;(async () => {
  seeder = await createSeeder({ dataDir, bootstrap })
  send({ event: 'ready', seederKey: b4a.toString(seeder.seederKey, 'hex') })
  const rl = readline.createInterface({ input: process.stdin })
  for await (const line of rl) {
    const req = JSON.parse(line)
    try {
      if (req.cmd === 'openPairing') send({ id: req.id, res: seeder.openPairing().link })
      else if (req.cmd === 'closePairing') { seeder.closePairing(); send({ id: req.id, res: true }) }
      else if (req.cmd === 'allowedSpaces') send({ id: req.id, res: seeder.allowedSpaces() })
      else if (req.cmd === 'coreRecord') {
        const rec = await seeder.peer.db.getCoreRecord(b4a.from(req.keyHex, 'hex'))
        send({ id: req.id, res: rec ? { length: rec.length, blocksCleared: rec.blocksCleared || 0 } : null })
      } else if (req.cmd === 'scheduleDrop') {
        await seeder.scheduleDrop(req.space, req.afterMs || 0)
        send({ id: req.id, res: true })
      } else if (req.cmd === 'close') {
        await seeder.close()
        seeder = null
        send({ id: req.id, res: true })
        process.exit(0)
      }
    } catch (e) {
      send({ id: req.id, err: e.message })
    }
  }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\\n'); process.exit(1) })
`

function spawnSeeder (dataDir, bootstrap) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', SEEDER_RUNNER, sibling, dataDir, JSON.stringify(bootstrap)], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const pending = new Map()
    let nextId = 1
    let settled = false
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d.toString() })
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.event === 'ready') {
        settled = true
        const call = (cmd, extra = {}) => new Promise((res, rej) => {
          const id = nextId++
          pending.set(id, { res, rej })
          child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n')
        })
        resolve({
          seederKey: b4a.from(msg.seederKey, 'hex'),
          openPairing: () => call('openPairing'),
          closePairing: () => call('closePairing'),
          allowedSpaces: () => call('allowedSpaces'),
          coreRecord: (keyHex) => call('coreRecord', { keyHex }),
          scheduleDrop: (space, afterMs = 0) => call('scheduleDrop', { space, afterMs }),
          close: () => call('close').catch(() => { try { child.kill() } catch {} })
        })
        return
      }
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.err) p.rej(new Error(msg.err))
      else p.res(msg.res)
    })
    child.on('exit', (code) => {
      for (const p of pending.values()) p.rej(new Error('seeder exited ' + code + ': ' + stderr))
      pending.clear()
      if (!settled) reject(new Error('seeder failed to start (' + code + '): ' + stderr))
    })
  })
}

function loadBareHelpers (env) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')
  const start = src.indexOf('// Ask each paired seeder to keep only the newest block')
  const end = src.indexOf('async function plsPullAll () {')
  if (start < 0 || end <= start) throw new Error('could not slice bare.js position helpers')
  const snippet = src.slice(start, end)
  const factory = new Function(
    'env',
    `
    const {
      b4a, plsClient, PLS_LOCAL, PLS_POS_RETRY_MS, PLS_POS_TIMEOUT_RETRY_MS,
      getPlsPeering, getSwarm, plsKeyPair, plsDht, _circleBases, _localDb,
      plsSeedersOf, _plsPos, _plsPosRetryAt, _lastKnownSelfCores,
      _lastKnownPeerCores, refreshPeerLastKnown, mark
    } = env
    let _plsPosInFlight = null
    let _plsFreshInFlight = false
    ${snippet
      .replace(/\b_plsPeering\b/g, 'getPlsPeering()')
      .replace(/\b_swarm\b/g, 'getSwarm()')}
    return { plsPositionsAll, plsPositions, freshCopies }
    `
  )
  return factory(env)
}

function makeTmp () {
  const dirs = []
  return {
    make () {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-newest-'))
      dirs.push(d)
      return d
    },
    clean () {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
    }
  }
}

function makeFakeBase (store, name) {
  const core = store.get({ name })
  return {
    core,
    key: null,
    async ready () {
      await core.ready()
      this.key = core.key
    }
  }
}

function makePhone ({ bootstrap, dir, seederKeyHex = null }) {
  const store = new Corestore(dir)
  const swarm = new Hyperswarm({ bootstrap })
  swarm.on('connection', (conn) => store.replicate(conn))
  const kp = generateKeypair()
  const pubkey = hex(kp.publicKey)
  const peering = plsClient.createPeering({
    dht: swarm.dht,
    store,
    keyPair: swarm.keyPair,
    keys: seederKeyHex ? [b4a.from(seederKeyHex, 'hex')] : []
  })
  const _circleBases = new Map()
  const _localDbMap = new Map()
  const _lastKnownSelfCores = new Map()
  const _lastKnownPeerCores = new Map()
  const _lastKnownCache = new Map()
  const _plsPos = new Map()
  const _plsPosRetryAt = new Map()
  const seedersByBase = new Map()
  const announcedByCircle = new Map()
  const marks = []

  const _localDb = {
    async get (k) { return _localDbMap.has(k) ? { value: _localDbMap.get(k) } : null },
    async put (k, v) { _localDbMap.set(k, v) },
    async del (k) { _localDbMap.delete(k) }
  }

  async function refreshPeerLastKnown (circleId) {
    let peerCores = _lastKnownPeerCores.get(circleId)
    if (!peerCores) { peerCores = new Map(); _lastKnownPeerCores.set(circleId, peerCores) }
    if (!_lastKnownCache.has(circleId)) _lastKnownCache.set(circleId, new Map())
    const announced = announcedByCircle.get(circleId) || new Map()
    for (const [pk, coreKeyHex] of announced) {
      if (pk === pubkey) continue
      let core = peerCores.get(pk)
      if (!core) {
        core = openPeerCore(store, coreKeyHex, ENC)
        await core.ready()
        peerCores.set(pk, core)
      }
      await core.update({ wait: false }).catch(() => {})
      if (core.length > 0) {
        let d = await readTipDetailed(core)
        if (!d.tip && d.reason === 'absent') {
          await core.get(core.length - 1, { wait: true, timeout: 4000 }).catch(() => {})
          d = await readTipDetailed(core)
        }
        if (d.tip && typeof d.tip.ts === 'number') {
          const cache = _lastKnownCache.get(circleId)
          const cur = cache.get(pk)
          if (!cur || d.tip.ts > cur.ts) cache.set(pk, d.tip)
        }
      }
    }
  }

  let currentPeering = peering
  const helpers = loadBareHelpers({
    b4a,
    plsClient,
    PLS_LOCAL: 'plSeeder:',
    PLS_POS_RETRY_MS: 30 * 1000,
    PLS_POS_TIMEOUT_RETRY_MS: 5 * 60 * 1000,
    getPlsPeering: () => currentPeering,
    getSwarm: () => swarm,
    plsKeyPair: async () => swarm.keyPair,
    plsDht: () => swarm.dht,
    _circleBases,
    _localDb,
    plsSeedersOf: async (base) => seedersByBase.get(base) || [],
    _plsPos,
    _plsPosRetryAt,
    _lastKnownSelfCores,
    _lastKnownPeerCores,
    refreshPeerLastKnown,
    mark: (ev, data) => marks.push({ ev, ...data })
  })

  function pairLocally (sKeyHex) {
    _localDbMap.set('plSeeder:' + sKeyHex, { seederKey: sKeyHex, style: 'peerloom', pairedAt: Date.now() })
  }

  function signFix (ts, lat, lon) {
    return signValue({ pubkey, ts, lat, lon }, kp.secretKey)
  }

  function connectSeeder (sKeyHex) {
    const conn = swarm.dht.connect(b4a.from(sKeyHex, 'hex'), { keyPair: swarm.keyPair })
    conn.on('error', () => {})
    store.replicate(conn)
    return conn
  }

  async function teardownCircle (circleId) {
    _circleBases.delete(circleId)
    const sc = _lastKnownSelfCores.get(circleId)
    if (sc) { await sc.close().catch(() => {}); _lastKnownSelfCores.delete(circleId) }
    const pcs = _lastKnownPeerCores.get(circleId)
    if (pcs) {
      for (const pc of pcs.values()) await pc.close().catch(() => {})
      _lastKnownPeerCores.delete(circleId)
    }
    _lastKnownCache.delete(circleId)
    for (const k of Array.from(_plsPos.keys())) if (k.startsWith(circleId + ':')) _plsPos.delete(k)
    for (const k of Array.from(_plsPosRetryAt.keys())) if (k.startsWith(circleId + ':')) _plsPosRetryAt.delete(k)
  }

  return {
    store,
    swarm,
    pubkey,
    kp,
    get peering () { return currentPeering },
    set peering (p) { currentPeering = p },
    _circleBases,
    _localDbMap,
    _lastKnownSelfCores,
    _lastKnownPeerCores,
    _lastKnownCache,
    _plsPos,
    _plsPosRetryAt,
    seedersByBase,
    announcedByCircle,
    marks,
    refreshPeerLastKnown,
    pairLocally,
    signFix,
    connectSeeder,
    teardownCircle,
    ...helpers,
    async close () {
      await currentPeering.close().catch(() => {})
      await swarm.destroy().catch(() => {})
      await store.close().catch(() => {})
    }
  }
}

describeIf('PeerLoom Seeder newest position', () => {
  let testnet
  let dirs
  let seeder
  let open = []

  beforeEach(async () => {
    testnet = await createTestnet(3)
    dirs = makeTmp()
    open = []
    seeder = await spawnSeeder(dirs.make(), testnet.bootstrap)
  })

  afterEach(async () => {
    for (const fn of open.reverse()) await fn().catch(() => {})
    if (seeder) { await seeder.close().catch(() => {}); seeder = null }
    if (testnet) { await testnet.destroy().catch(() => {}); testnet = null }
    if (dirs) { dirs.clean(); dirs = null }
  })

  async function spawnPhone (paired = true) {
    const p = makePhone({ bootstrap: testnet.bootstrap, dir: dirs.make(), seederKeyHex: hex(seeder.seederKey) })
    open.push(() => p.close())
    if (paired) {
      const link = await seeder.openPairing()
      await plsClient.pair({ swarm: p.swarm, link, app: 'PearCircle' })
      await seeder.closePairing()
      p.pairLocally(hex(seeder.seederKey))
    }
    return p
  }

  async function setupCircle (phone, circleId, baseStoreKey = null) {
    const base = baseStoreKey ? { key: baseStoreKey, async ready () {} } : makeFakeBase(phone.store, 'base-' + circleId)
    await base.ready()
    if (!baseStoreKey) {
      await base.core.append(b4a.from('init'))
      phone.peering.addCoreBackground(base.core, { target: base.key, referrer: base.key })
      await waitFor('seeder admits circle', async () => (await seeder.allowedSpaces()).includes(hex(base.key)))
    }
    phone._circleBases.set(circleId, base)
    phone.seedersByBase.set(base, [hex(seeder.seederKey)])
    return base
  }

  test('new phone gets newest, older phone catches up via fresh copy, pause leaves last fix', async () => {
    const sender = await spawnPhone(true)
    const oldPhone = await spawnPhone(true)
    const freshPhone = await spawnPhone(true)
    const seederKeyHex = hex(seeder.seederKey)

    const baseS = await setupCircle(sender, 'c1')
    await setupCircle(oldPhone, 'c1', baseS.key)
    await setupCircle(freshPhone, 'c1', baseS.key)

    const selfS = openSelfCore(sender.store, 'c1', ENC)
    await appendFix(selfS, sender.signFix(100, 10, 20))
    sender._lastKnownSelfCores.set('c1', selfS)
    const posKeyHex = hex(selfS.key)

    // oldPhone learns position 1 (ts: 100) while sender is online.
    oldPhone.announcedByCircle.set('c1', new Map([[sender.pubkey, posKeyHex]]))
    const directConn = oldPhone.store.replicate(true)
    const senderConn = sender.store.replicate(false)
    directConn.pipe(senderConn).pipe(directConn)
    await waitFor('oldPhone cached ts 100', async () => {
      await oldPhone.refreshPeerLastKnown('c1')
      return oldPhone._lastKnownCache.get('c1')?.get(sender.pubkey)?.ts === 100
    })
    directConn.destroy()
    senderConn.destroy()

    // sender shares position log via plsPositions (asks newest first) and writes fixes 2..10.
    await sender.plsPositions()
    await waitFor('sender sent newest', async () => sender.marks.some((m) => m.ev === 'pls:newest'))
    for (let i = 2; i <= 10; i++) await appendFix(selfS, sender.signFix(i * 100, 10 + i, 20 + i))

    let lastT1Rec = null
    try {
      await waitFor('seeder holds only newest block 9', async () => {
        lastT1Rec = await seeder.coreRecord(posKeyHex)
        return lastT1Rec && lastT1Rec.length === 10 && lastT1Rec.blocksCleared === 9
      })
    } catch (e) {
      throw new Error(e.message + ' (lastRec=' + JSON.stringify(lastT1Rec) + ', marks=' + JSON.stringify(sender.marks) + ')')
    }

    // Pause: sender writes nothing new, seeder still keeps block 9 (ts 1000).
    await sleep(400)
    const recAfterPause = await seeder.coreRecord(posKeyHex)
    expect(recAfterPause.length).toBe(10)
    expect(recAfterPause.blocksCleared).toBe(9)

    // Sender goes offline.
    await sender.close()

    // 1. Fresh phone with no prior position gets newest (ts 1000) from seeder alone.
    freshPhone.announcedByCircle.set('c1', new Map([[sender.pubkey, posKeyHex]]))
    const connF = freshPhone.connectSeeder(seederKeyHex)
    try {
      await waitFor('freshPhone got ts 1000 from seeder', async () => {
        await freshPhone.refreshPeerLastKnown('c1')
        return freshPhone._lastKnownCache.get('c1')?.get(sender.pubkey)?.ts === 1000
      })
    } finally {
      connF.destroy()
    }

    // 2. Old phone (has ts 100, length 1) stays on ts 100 until fresh copy reopens it and loads ts 1000.
    const connO = oldPhone.connectSeeder(seederKeyHex)
    try {
      await waitFor('oldPhone sees remoteLength > 1', async () => {
        const core = oldPhone._lastKnownPeerCores.get('c1').get(sender.pubkey)
        return core.peers.some((p) => p.remoteLength > core.length)
      })
      // Three stuck checks (~9s in production). Earlier ts 100 remains cached throughout.
      await oldPhone.freshCopies()
      expect(oldPhone._lastKnownCache.get('c1').get(sender.pubkey).ts).toBe(100)
      await oldPhone.freshCopies()
      expect(oldPhone._lastKnownCache.get('c1').get(sender.pubkey).ts).toBe(100)
      await oldPhone.freshCopies()
      expect(oldPhone.marks.some((m) => m.ev === 'lastknown:fresh-copy')).toBe(true)
      expect(oldPhone._lastKnownCache.get('c1').get(sender.pubkey).ts).toBe(100)

      await waitFor('oldPhone caught up to ts 1000 from seeder', async () => {
        await oldPhone.refreshPeerLastKnown('c1')
        return oldPhone._lastKnownCache.get('c1')?.get(sender.pubkey)?.ts === 1000
      })
    } finally {
      connO.destroy()
    }
  })

  test('new keys register new circle logs and drop removes old circle', async () => {
    const phone = await spawnPhone(true)
    const oldBase = await setupCircle(phone, 'old')
    const oldSelf = openSelfCore(phone.store, 'old', ENC)
    await appendFix(oldSelf, phone.signFix(100, 1, 2))
    phone._lastKnownSelfCores.set('old', oldSelf)
    await phone.plsPositions()
    await waitFor('old circle registered', async () => {
      const rec = await seeder.coreRecord(hex(oldSelf.key))
      return rec && rec.length === 1
    })

    await phone.teardownCircle('old')
    expect(phone._plsPos.size).toBe(0)
    await seeder.scheduleDrop(hex(oldBase.key), 0)
    await waitFor('old circle dropped', async () => !(await seeder.allowedSpaces()).includes(hex(oldBase.key)))

    const newBase = await setupCircle(phone, 'new')
    const newSelf = openSelfCore(phone.store, 'new', ENC)
    await appendFix(newSelf, phone.signFix(200, 3, 4))
    await appendFix(newSelf, phone.signFix(300, 5, 6))
    phone._lastKnownSelfCores.set('new', newSelf)
    await phone.plsPositions()
    await waitFor('new circle keeps only newest entry', async () => {
      const rec = await seeder.coreRecord(hex(newSelf.key))
      return rec && rec.length === 2 && rec.blocksCleared === 1
    })
    expect(await seeder.allowedSpaces()).toContain(hex(newBase.key))
  })

  test('older seeder that ignores newest gets zero position logs and triggers backoff', async () => {
    // Minimal mock server representing peerloom-seeder <= 1.0.3 (ignores m.t === 'newest').
    const oldSeeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
    const oldSeederKey = hex(oldSeeder.keyPair.publicKey)
    let ignoredNewest = 0
    oldSeeder.on('connection', (conn) => {
      conn.on('error', () => {})
      const mux = Protomux.from(conn)
      mux.pair({ protocol: NAMES.peerloom.seederProtocol }, () => {
        const ch = mux.createChannel({ protocol: NAMES.peerloom.seederProtocol })
        if (!ch) return
        ch.addMessage({
          encoding: c.json,
          onmessage: (m) => {
            if (m && m.t === 'newest') ignoredNewest++
          }
        })
        ch.open()
      })
    })
    await oldSeeder.listen()
    open.push(() => oldSeeder.destroy())

    const phone = await spawnPhone(false)
    phone.pairLocally(oldSeederKey)
    const added = []
    phone.peering = {
      addCoreBackground: (core, opts) => added.push({ core, opts }),
      close: async () => {}
    }
    const base = makeFakeBase(phone.store, 'old-seeder-base')
    await base.ready()
    phone._circleBases.set('c-old', base)
    phone.seedersByBase.set(base, [oldSeederKey])
    const selfCore = openSelfCore(phone.store, 'c-old', ENC)
    await appendFix(selfCore, phone.signFix(100, 1, 2))
    phone._lastKnownSelfCores.set('c-old', selfCore)

    await phone.plsPositions()
    expect(ignoredNewest).toBeGreaterThanOrEqual(1)
    expect(added).toHaveLength(0)
    expect(phone._plsPos.size).toBe(0)
    const retryAt = phone._plsPosRetryAt.get('c-old:' + oldSeederKey)
    expect(retryAt).toBeGreaterThan(Date.now() + 60 * 1000)

    // A second call during backoff does not talk to the older seeder again.
    const seen = ignoredNewest
    await phone.plsPositions()
    expect(ignoredNewest).toBe(seen)
  })

  test('circle with a 1.1.15 peer: newer phone shares the 1.1.15 peer position log as far as it has it', async () => {
    const legacy = await spawnPhone(false) // 1.1.15 never registers position logs with seeder
    const newer = await spawnPhone(true)
    const reader = await spawnPhone(true)
    const seederKeyHex = hex(seeder.seederKey)

    const baseN = await setupCircle(newer, 'c-leg')
    await setupCircle(reader, 'c-leg', baseN.key)

    const legacyCore = openSelfCore(legacy.store, 'c-leg', ENC)
    await appendFix(legacyCore, legacy.signFix(100, 1, 1))
    await appendFix(legacyCore, legacy.signFix(200, 2, 2))
    await appendFix(legacyCore, legacy.signFix(300, 3, 3))
    const legacyKeyHex = hex(legacyCore.key)

    // newer receives legacy's log directly, then legacy goes offline.
    newer.announcedByCircle.set('c-leg', new Map([[legacy.pubkey, legacyKeyHex]]))
    const s1 = newer.store.replicate(true)
    const s2 = legacy.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    await waitFor('newer cached legacy ts 300', async () => {
      await newer.refreshPeerLastKnown('c-leg')
      return newer._lastKnownCache.get('c-leg')?.get(legacy.pubkey)?.ts === 300
    })
    s1.destroy()
    s2.destroy()
    await legacy.close()

    await newer.plsPositions()
    let lastLegacyRec = null
    try {
      await waitFor('seeder keeps newest block of legacy core', async () => {
        lastLegacyRec = await seeder.coreRecord(legacyKeyHex)
        return lastLegacyRec && lastLegacyRec.length === 3 && lastLegacyRec.blocksCleared === 2
      })
    } catch (e) {
      throw new Error(e.message + ' (lastRec=' + JSON.stringify(lastLegacyRec) + ', marks=' + JSON.stringify(newer.marks) + ')')
    }
    await newer.close()

    reader.announcedByCircle.set('c-leg', new Map([[legacy.pubkey, legacyKeyHex]]))
    const connR = reader.connectSeeder(seederKeyHex)
    try {
      await waitFor('reader got legacy ts 300 from seeder', async () => {
        await reader.refreshPeerLastKnown('c-leg')
        return reader._lastKnownCache.get('c-leg')?.get(legacy.pubkey)?.ts === 300
      })
    } finally {
      connR.destroy()
    }
  })

  test('dropped connection during fresh copy leaves cached position intact and recovers on reconnect', async () => {
    const sender = await spawnPhone(true)
    const phone = await spawnPhone(true)
    const seederKeyHex = hex(seeder.seederKey)

    const base = await setupCircle(sender, 'c-drop')
    await setupCircle(phone, 'c-drop', base.key)
    const selfS = openSelfCore(sender.store, 'c-drop', ENC)
    await appendFix(selfS, sender.signFix(100, 1, 1))
    sender._lastKnownSelfCores.set('c-drop', selfS)
    const posKeyHex = hex(selfS.key)

    phone.announcedByCircle.set('c-drop', new Map([[sender.pubkey, posKeyHex]]))
    const s1 = phone.store.replicate(true)
    const s2 = sender.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    await waitFor('phone cached ts 100', async () => {
      await phone.refreshPeerLastKnown('c-drop')
      return phone._lastKnownCache.get('c-drop')?.get(sender.pubkey)?.ts === 100
    })
    s1.destroy()
    s2.destroy()

    await sender.plsPositions()
    for (let i = 2; i <= 5; i++) await appendFix(selfS, sender.signFix(i * 100, i, i))
    let lastDropRec = null
    try {
      await waitFor('seeder trimmed to block 4', async () => {
        lastDropRec = await seeder.coreRecord(posKeyHex)
        return lastDropRec && lastDropRec.length === 5 && lastDropRec.blocksCleared === 4
      })
    } catch (e) {
      throw new Error(e.message + ' (lastRec=' + JSON.stringify(lastDropRec) + ', marks=' + JSON.stringify(sender.marks) + ')')
    }
    await sender.close()

    const conn1 = phone.connectSeeder(seederKeyHex)
    await waitFor('phone sees remoteLength > 1', async () => {
      const core = phone._lastKnownPeerCores.get('c-drop').get(sender.pubkey)
      return core.peers.some((p) => p.remoteLength > core.length)
    })
    await phone.freshCopies()
    await phone.freshCopies()
    // Drop connection right as fresh copy is triggered.
    const freshPromise = phone.freshCopies()
    conn1.destroy()
    await freshPromise

    expect(phone.marks.some((m) => m.ev === 'lastknown:fresh-copy')).toBe(true)
    expect(phone._lastKnownCache.get('c-drop').get(sender.pubkey).ts).toBe(100)

    // Reconnect and confirm recovery to ts 500.
    const conn2 = phone.connectSeeder(seederKeyHex)
    try {
      await waitFor('phone recovers to ts 500 after reconnect', async () => {
        await phone.refreshPeerLastKnown('c-drop')
        return phone._lastKnownCache.get('c-drop')?.get(sender.pubkey)?.ts === 500
      })
    } finally {
      conn2.destroy()
    }
  })
})
