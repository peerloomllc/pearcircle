// The join race on a local DHT testnet: the joiner joins the circle topic and
// does its one lookup before the inviter has announced. Without the extra
// lookups (src/lib/lookAgain.js) Hyperswarm would not look again for 10
// minutes, so the joiner never connects inside the window. With them it does.
// Only booleans and counts are compared.

const b4a = require('b4a')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const { createLookAgain } = require('../src/lib/lookAgain')

jest.setTimeout(60000)

async function joinRace ({ delays, windowMs }) {
  const testnet = await createTestnet(3)
  const joiner = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const inviter = new Hyperswarm({ bootstrap: testnet.bootstrap })
  joiner.on('connection', (conn) => conn.on('error', () => {}))
  inviter.on('connection', (conn) => conn.on('error', () => {}))
  const la = createLookAgain({ getSwarm: () => joiner, hasPeer: () => joiner.connections.size > 0, delays })
  let timer
  try {
    const topic = b4a.alloc(32, 7)
    const connected = new Promise((resolve) => joiner.once('connection', () => resolve(true)))
    // Joiner: same join options as joinCircleTopic. Its lookup finds no one.
    await joiner.join(topic, { server: true, client: true }).flushed()
    const peersAfterFirstLookup = joiner.connections.size
    la.start('c1', topic)
    // Inviter's announce lands after the joiner's lookup. Its own lookup ran
    // earlier (before the joiner existed), so it joins as server only here.
    await inviter.join(topic, { server: true, client: false }).flushed()
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), windowMs) })
    const ok = await Promise.race([connected, timeout])
    return { ok, peersAfterFirstLookup }
  } finally {
    clearTimeout(timer)
    la.stopAll()
    await joiner.destroy()
    await inviter.destroy()
    await testnet.destroy()
  }
}

test('without the extra lookups the joiner stays alone', async () => {
  const r = await joinRace({ delays: [], windowMs: 4000 })
  expect(r.peersAfterFirstLookup).toBe(0)
  expect(r.ok).toBe(false)
})

test('looking again connects the joiner to the late inviter', async () => {
  const r = await joinRace({ delays: [300, 700, 1500], windowMs: 8000 })
  expect(r.peersAfterFirstLookup).toBe(0)
  expect(r.ok).toBe(true)
})
