// Simulated-peer tests for PeerLoom Seeder keeping PearCircle shared trips
// with 7-day expiry and immediate delete clearing
// (proposals/2027-01-02-pearcircle-shared-trips-on-seeder.md).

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
const { NAMES, signClearBlocks } = require('../src/peerloom-seeder/protocol')
const {
  openSelfTripCore,
  openPeerTripCore,
  buildSharedTripEntry,
  buildDeleteTripEntry,
  appendTripEntry,
  scanAndCleanTripCore,
} = require('../src/lib/memberTrips')
const { signValue, verifyValue } = require('../src/lib/sign')
const { generateKeypair } = require('../src/identity')

const sibling = path.join(__dirname, '..', '..', 'peerloom-seeder')
const hasSibling = fs.existsSync(sibling)
const describeIf = hasSibling ? describe : describe.skip

const hex = (buf) => b4a.toString(buf, 'hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ENC = b4a.alloc(32, 19).toString('hex')
const DAY = 24 * 3600 * 1000
const NOW = 1_800_000_000_000

jest.setTimeout(120000)

async function waitFor (what, fn, timeout = 25000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(100)
  }
  throw new Error('timed out waiting for ' + what)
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
      else if (req.cmd === 'heldBlocks') {
        const core = seeder.peer.store.get({ key: b4a.from(req.keyHex, 'hex') })
        await core.ready()
        const out = []
        const n = Math.max(core.length, req.len || 0)
        for (let i = 0; i < n; i++) out.push(await core.has(i))
        await core.close()
        send({ id: req.id, res: out })
      } else if (req.cmd === 'runRetention') {
        const cleared = await seeder.runRetention(req.now)
        send({ id: req.id, res: cleared })
      } else if (req.cmd === 'coreRecord') {
        const rec = await seeder.peer.db.getCoreRecord(b4a.from(req.keyHex, 'hex'))
        send({ id: req.id, res: rec ? { length: rec.length, blocksCleared: rec.blocksCleared || 0 } : null })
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
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pending = new Map()
    let nextId = 1
    let settled = false
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('exit', (code) => {
      for (const p of pending.values()) p.reject(new Error('seeder exited ' + code + ': ' + stderr))
      pending.clear()
      if (!settled) { settled = true; reject(new Error('seeder exited early ' + code + ': ' + stderr)) }
    })
    const rl = readline.createInterface({ input: child.stdout })
    const call = (cmd, args = {}) => new Promise((res, rej) => {
      const id = nextId++
      pending.set(id, { resolve: res, reject: rej })
      child.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
    })
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.event === 'ready') {
        settled = true
        resolve({
          seederKeyHex: msg.seederKey,
          seederKey: b4a.from(msg.seederKey, 'hex'),
          openPairing: () => call('openPairing'),
          closePairing: () => call('closePairing'),
          allowedSpaces: () => call('allowedSpaces'),
          heldBlocks: (keyHex, len) => call('heldBlocks', { keyHex, len }),
          runRetention: (now) => call('runRetention', { now }),
          coreRecord: (keyHex) => call('coreRecord', { keyHex }),
          close: () => call('close').catch(() => { try { child.kill() } catch {} }),
        })
        return
      }
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.err) p.reject(new Error(msg.err))
      else p.resolve(msg.res)
    })
  })
}

// Extract the literal plsTripsAll, plsTrips and plsClearTripBlocks from src/bare.js.
function loadBareTripSeederFns (env) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')
  const start = src.indexOf('async function plsTripsAll ()')
  const end = src.indexOf('\n// If a peer\'s position log stops advancing', start)
  if (start < 0 || end < 0) throw new Error('could not locate plsTripsAll in src/bare.js')
  const snippet = src.slice(start, end)
  const factory = new Function(
    'env',
    `with (env) {\n${snippet}\nreturn { plsTripsAll, plsTrips, plsClearTripBlocks }\n}`
  )
  return factory(env)
}

function makePhone (bootstrap, dir, pairedSeeders = new Set()) {
  const store = new Corestore(path.join(dir, 'store'))
  const swarm = new Hyperswarm({ bootstrap })
  const peering = plsClient.createPeering({ dht: swarm.dht, store, keyPair: swarm.keyPair })
  swarm.on('connection', (conn) => { conn.on('error', () => {}); store.replicate(conn) })
  const circleBases = new Map()
  const tripSelfCores = new Map()
  const tripPeerCores = new Map()
  const seederLists = new Map()
  const plsTripsMap = new Map()
  const plsTripsRetryAt = new Map()
  const plsTripsCleared = new Map()
  const marks = []
  const env = {
    b4a,
    plsClient,
    plsSignClearBlocks: signClearBlocks,
    PLS_LOCAL: 'pls:local:',
    PLS_TRIPS_RETAIN_DAYS: 7,
    PLS_POS_RETRY_MS: 500,
    PLS_POS_TIMEOUT_RETRY_MS: 1000,
    _plsPeering: peering,
    _swarm: swarm,
    _circleBases: circleBases,
    _tripSelfCores: tripSelfCores,
    _tripPeerCores: tripPeerCores,
    _plsTrips: plsTripsMap,
    _plsTripsRetryAt: plsTripsRetryAt,
    _plsTripsCleared: plsTripsCleared,
    _plsTripsInFlight: null,
    _localDb: { get: async (k) => (pairedSeeders.has(k.slice('pls:local:'.length)) ? { value: { at: 1 } } : null) },
    plsKeyPair: async () => swarm.keyPair,
    plsDht: () => swarm.dht,
    plsSeedersOf: async (base) => seederLists.get(base) || [],
    refreshPeerTrips: async () => {},
    mark: (name, data) => marks.push({ name, data }),
  }
  const fns = loadBareTripSeederFns(env)
  return {
    store,
    swarm,
    peering,
    circleBases,
    tripSelfCores,
    tripPeerCores,
    seederLists,
    plsTripsMap,
    marks,
    ...fns,
    async close () {
      await peering.close().catch(() => {})
      await swarm.destroy().catch(() => {})
      await store.close().catch(() => {})
    },
  }
}

describeIf('PeerLoom Seeder shared trips (7-day expiry and delete clearing)', () => {
  test('offline receiver pulls shared trips, deleted middle trip never reaches offline receiver and 7-day expiry clears old trips', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pls-trips-'))
    const testnet = await createTestnet(3)
    const seeder = await spawnSeeder(path.join(tmp, 'seeder'), testnet.bootstrap)
    const pairedSet = new Set([seeder.seederKeyHex])
    const sender = makePhone(testnet.bootstrap, path.join(tmp, 'sender'), pairedSet)
    const unpaired = makePhone(testnet.bootstrap, path.join(tmp, 'unpaired'), new Set())
    const receiver = makePhone(testnet.bootstrap, path.join(tmp, 'receiver'), new Set())

    try {
      const link = await seeder.openPairing()
      await plsClient.pair({ swarm: sender.swarm, link, app: 'PearCircle' })
      await seeder.closePairing()

      // Register circle space on seeder.
      const baseCore = sender.store.get({ name: 'circle-base' })
      await baseCore.append(b4a.from('circle-init'))
      const bootstrapHex = hex(baseCore.key)
      sender.peering.addCoreBackground(baseCore, { target: baseCore.key, referrer: baseCore.key, keys: [seeder.seederKey], pick: 1 })
      await waitFor('seeder accepts circle space', async () => (await seeder.allowedSpaces()).includes(bootstrapHex))

      // Set 90-day circle retention as PearCircle does in production.
      const asker = plsClient.createAsker({
        dht: () => sender.swarm.dht,
        keyPair: sender.swarm.keyPair,
        openSocket: (k) => sender.peering.blindPeers?.get(k)?.socket || null,
      })
      await asker.ask(seeder.seederKeyHex, { t: 'retain', bootstrap: bootstrapHex, days: 90 })

      // Sender shares 3 trips in their encrypted clearable trip core.
      const kp = generateKeypair()
      const pk = hex(kp.publicKey)
      const selfTripCore = openSelfTripCore(sender.store, 'c1', ENC)
      const t1 = makeTrip(NOW - 3 * 3600 * 1000, 35.1)
      const t2 = makeTrip(NOW - 2 * 3600 * 1000, 35.2) // will be deleted
      const t3 = makeTrip(NOW - 1 * 3600 * 1000, 35.3)
      await appendTripEntry(selfTripCore, signValue(buildSharedTripEntry(pk, t1), kp.secretKey))
      await appendTripEntry(selfTripCore, signValue(buildSharedTripEntry(pk, t2), kp.secretKey))
      await appendTripEntry(selfTripCore, signValue(buildSharedTripEntry(pk, t3), kp.secretKey))
      const selfKeyHex = hex(selfTripCore.key)

      // Unpaired family member shares 2 trips too.
      const kpU = generateKeypair()
      const pkU = hex(kpU.publicKey)
      const uTripCore = openSelfTripCore(unpaired.store, 'c1', ENC)
      const u1 = makeTrip(NOW - 2 * 3600 * 1000, 36.1) // will be deleted by unpaired member
      const u2 = makeTrip(NOW - 1 * 3600 * 1000, 36.2)
      await appendTripEntry(uTripCore, signValue(buildSharedTripEntry(pkU, u1), kpU.secretKey))
      await appendTripEntry(uTripCore, signValue(buildSharedTripEntry(pkU, u2), kpU.secretKey))
      const uKeyHex = hex(uTripCore.key)

      // Wire sender's circle + both trip cores into plsTripsAll (sends retain-cores=7 then adds to peering).
      sender.circleBases.set('c1', baseCore)
      sender.seederLists.set(baseCore, [seeder.seederKeyHex])
      sender.tripSelfCores.set('c1', selfTripCore)
      await sender.plsTripsAll()
      expect(sender.marks.some((m) => m.name === 'pls:trips')).toBe(true)

      await waitFor('seeder holds all 3 blocks of sender trip core', async () => {
        return (await seeder.heldBlocks(selfKeyHex, 3)).every(Boolean)
      })

      // Unpaired member uploads their trip core under the circle space and sender marks it 7-day retained.
      unpaired.circleBases.set('c1', baseCore)
      unpaired.seederLists.set(baseCore, [seeder.seederKeyHex])
      unpaired.peering.addCoreBackground(uTripCore, { target: uTripCore.key, referrer: baseCore.key, keys: [seeder.seederKey], pick: 1 })
      await waitFor('seeder holds both blocks of unpaired trip core', async () => {
        return (await seeder.heldBlocks(uKeyHex, 2)).every(Boolean)
      })

      // Sender deletes t2 (block 1): clears locally, appends delete record at block 3 and tells seeder to clear block 1.
      await selfTripCore.clear(1, 2)
      await appendTripEntry(selfTripCore, signValue(buildDeleteTripEntry(pk, t2.startTs, 1, NOW), kp.secretKey))
      await sender.plsClearTripBlocks('c1', selfKeyHex, [1], selfTripCore.keyPair?.secretKey)
      await waitFor('seeder clears block 1 and receives delete entry at block 3', async () => {
        const b = await seeder.heldBlocks(selfKeyHex, 4)
        return b[0] === true && b[1] === false && b[2] === true && b[3] === true
      })

      // Unpaired member deletes u1 (block 0) directly using their Hypercore writer key signature (even without pairing!).
      await uTripCore.clear(0, 1)
      await appendTripEntry(uTripCore, signValue(buildDeleteTripEntry(pkU, u1.startTs, 0, NOW), kpU.secretKey))
      await unpaired.plsClearTripBlocks('c1', uKeyHex, [0], uTripCore.keyPair?.secretKey)
      await waitFor('seeder clears block 0 of unpaired trip core and receives block 2', async () => {
        const b = await seeder.heldBlocks(uKeyHex, 3)
        return b[0] === false && b[1] === true && b[2] === true
      })

      // Both sender and unpaired member go OFFLINE before receiver wakes up.
      await sender.close()
      await unpaired.close()

      // Offline receiver connects ONLY to the seeder and pulls both trip cores.
      const conn = receiver.swarm.dht.connect(seeder.seederKey, { keyPair: receiver.swarm.keyPair })
      conn.on('error', () => {})
      receiver.store.replicate(conn)
      await new Promise((res, rej) => { conn.once('open', res); conn.once('error', rej) })

      const rxSelf = openPeerTripCore(receiver.store, selfKeyHex, ENC)
      const rxU = openPeerTripCore(receiver.store, uKeyHex, ENC)
      await Promise.all([rxSelf.ready(), rxU.ready()])
      await waitFor('receiver gets trip core lengths from seeder', async () => {
        await rxSelf.update({ wait: false }).catch(() => {})
        await rxU.update({ wait: false }).catch(() => {})
        return rxSelf.length === 4 && rxU.length === 3
      })

      const scanSelf = await scanAndCleanTripCore(rxSelf, { expectedPubkey: pk, verifyValue, now: NOW })
      expect(scanSelf.trips.map((t) => t.startTs)).toEqual([t3.startTs, t1.startTs])
      expect(scanSelf.deletedStartTs.has(t2.startTs)).toBe(true)
      expect(await rxSelf.has(1)).toBe(false)
      expect(await rawCoreText(rxSelf)).not.toContain('35.2')

      const scanU = await scanAndCleanTripCore(rxU, { expectedPubkey: pkU, verifyValue, now: NOW })
      expect(scanU.trips.map((t) => t.startTs)).toEqual([u2.startTs])
      expect(scanU.deletedStartTs.has(u1.startTs)).toBe(true)
      expect(await rxU.has(0)).toBe(false)
      expect(await rawCoreText(rxU)).not.toContain('36.1')

      // 7-day retention sweep on seeder clears all old blocks of selfTripCore while baseCore (90d) stays intact.
      const t0 = NOW
      await seeder.runRetention(t0)
      const cleared = await seeder.runRetention(t0 + 8 * DAY)
      expect(cleared).toBe(1)
      expect(await seeder.heldBlocks(selfKeyHex, 4)).toEqual([false, false, false, false])
      expect(await seeder.heldBlocks(bootstrapHex, 1)).toEqual([true])

      conn.destroy()
      await Promise.all([rxSelf.close(), rxU.close()])
    } finally {
      await sender.close().catch(() => {})
      await unpaired.close().catch(() => {})
      await receiver.close().catch(() => {})
      await seeder.close().catch(() => {})
      await testnet.destroy()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('older seeder that refuses retain-cores receives no trip cores', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pls-old-'))
    const testnet = await createTestnet(3)
    const oldSwarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
    let sawRetainCores = false
    oldSwarm.on('connection', (conn) => {
      conn.on('error', () => {})
      const mux = Protomux.from(conn)
      mux.pair({ protocol: NAMES.peerloom.seederProtocol }, () => {
        const ch = mux.createChannel({ protocol: NAMES.peerloom.seederProtocol })
        if (!ch) return
        const msg = ch.addMessage({
          encoding: c.json,
          onmessage: (m) => {
            if (m && m.t === 'retain-cores') {
              sawRetainCores = true
              msg.send({ t: 'no', reason: 'unknown request' })
            }
          },
        })
        ch.open()
      })
    })
    await oldSwarm.listen()
    const oldKeyHex = hex(oldSwarm.keyPair.publicKey)
    const phone = makePhone(testnet.bootstrap, path.join(tmp, 'phone'), new Set([oldKeyHex]))
    let added = 0
    phone.peering.addCoreBackground = () => { added++ }

    try {
      const baseCore = phone.store.get({ name: 'circle-old' })
      await baseCore.ready()
      const tripCore = openSelfTripCore(phone.store, 'c1', ENC)
      await tripCore.ready()
      phone.circleBases.set('c1', baseCore)
      phone.seederLists.set(baseCore, [oldKeyHex])
      phone.tripSelfCores.set('c1', tripCore)

      await phone.plsTripsAll()
      expect(sawRetainCores).toBe(true)
      expect(added).toBe(0)
      expect(phone.marks.some((m) => m.name === 'pls:trips-failed')).toBe(true)
    } finally {
      await phone.close().catch(() => {})
      await oldSwarm.destroy().catch(() => {})
      await testnet.destroy()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
