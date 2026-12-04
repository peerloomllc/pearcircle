// Two phones on mobile data that cannot open a direct path must fall back to the
// relay. Ported from PearList (its PRs #216 and #272): an Android and an iPhone,
// both on mobile data, joined a space but never synced until both were on one wifi.
//
// Runs two real Hyperswarms on a local DHT testnet with a real blind relay node.
// Every direct dial is made to fail with CANNOT_HOLEPUNCH, one of the ways
// hyperdht ends a direct dial that Hyperswarm does not count, so on its own it
// keeps dialling direct and never asks the relay. The swarms are wired the same
// way as the member-mode swarm in src/bare.js.
//
// What this proves is that the next dial ASKS for the relay and the phones then
// connect. Whether the relay carries the data on real mobile networks is
// hyperdht's job and needs two phones on mobile data.

const b4a = require('b4a')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const BlindRelay = require('blind-relay')
const createTestnet = require('hyperdht/testnet')
const relay = require('../src/lib/relay')

jest.setTimeout(60000)

// A real blind relay node on the testnet. A dial that asks for a relay nobody
// serves fails outright, even when the direct path works.
async function startRelayNode (bootstrap) {
  const dht = new DHT({ bootstrap })
  const server = new BlindRelay.Server({ createStream: (opts) => dht.createRawStream({ ...opts, framed: true }) })
  const listener = dht.createServer((socket) => {
    server.accept(socket, { id: socket.remotePublicKey }).on('error', () => {})
  })
  await listener.listen()
  return { key: listener.publicKey, close: async () => { await listener.close(); await dht.destroy() } }
}

// Every dial that does not ask for the relay fails the way an unpunchable mobile
// network does. Counts the dials that did ask.
function directDialsFail (dht, relayKey, counts, code) {
  function connect (key, opts = {}) {
    const socket = dht.connect(key, opts)
    if (opts.relayThrough && b4a.equals(opts.relayThrough, relayKey)) counts.relayed++
    else queueMicrotask(() => socket.destroy(Object.assign(new Error('simulated'), { code })))
    return socket
  }
  return new Proxy(dht, {
    get (target, prop) {
      if (prop === 'connect') return connect
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    }
  })
}

function phone ({ bootstrap, relayKey, withFix, counts, code }) {
  // Same policy as the member-mode swarm in bare.js, with the test key. The
  // testnet DHT's `randomized` is false, which matches a phone that has not
  // finished sampling its NAT.
  const swarm = new Hyperswarm({
    bootstrap,
    relayThrough: (force, s) => relay.relayThroughFor({ force, randomized: s?.dht?.randomized, useRelay: true, relayKey })
  })
  const failing = directDialsFail(swarm.dht, relayKey, counts, code)
  swarm.dht = withFix ? relay.relayingDht(failing, { useRelay: () => true, relayKey }) : failing
  swarm.on('connection', (conn) => conn.on('error', () => {}))
  return swarm
}

async function tryToConnect (ms, withFix, code) {
  const testnet = await createTestnet(3)
  const node = await startRelayNode(testnet.bootstrap)
  relay._resetStats()
  const counts = { relayed: 0 }
  const android = phone({ bootstrap: testnet.bootstrap, relayKey: node.key, withFix, counts, code })
  const iphone = phone({ bootstrap: testnet.bootstrap, relayKey: node.key, withFix, counts, code })
  try {
    const topic = b4a.alloc(32, 9)
    const connected = new Promise((resolve) => android.once('connection', () => resolve(true)))
    await android.join(topic, { server: true, client: true }).flushed()
    iphone.join(topic, { server: true, client: true })
    let timer
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms) })
    const ok = await Promise.race([connected, timedOut])
    clearTimeout(timer)
    return { ok, relayed: counts.relayed }
  } finally {
    await android.destroy()
    await iphone.destroy()
    await node.close()
    await testnet.destroy()
    relay._resetStats()
  }
}

test('without the wrapper: direct dials refused as CANNOT_HOLEPUNCH never connect', async () => {
  const { ok, relayed } = await tryToConnect(15000, false, 'CANNOT_HOLEPUNCH')
  expect(relayed).toBe(0)
  expect(ok).toBe(false)
})

test('with the wrapper: a dial refused as CANNOT_HOLEPUNCH falls back to the relay and connects', async () => {
  const { ok, relayed } = await tryToConnect(20000, true, 'CANNOT_HOLEPUNCH')
  expect(relayed).toBeGreaterThan(0)
  expect(ok).toBe(true)
})
