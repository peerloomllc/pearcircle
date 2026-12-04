// lookAgain (src/lib/lookAgain.js): after a circle topic is joined, look it up
// again on each delay until the circle has a connected peer. Fake swarm, short
// delays. Only plain counts are compared.

const b4a = require('b4a')
const { createLookAgain, LOOK_AGAIN_DELAYS_MS } = require('../src/lib/lookAgain')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Keeps joined topics like hyperswarm does: status(topic) returns the topic's
// discovery until it is left. Counts refreshes per topic.
function countingSwarm () {
  const joined = new Set()
  const counts = {}
  return {
    counts,
    destroyed: false,
    join (topic) { joined.add(b4a.toString(topic, 'hex')) },
    leave (topic) { joined.delete(b4a.toString(topic, 'hex')) },
    status (topic) {
      const hex = b4a.toString(topic, 'hex')
      if (!joined.has(hex)) return null
      return { refresh: async () => { counts[hex] = (counts[hex] || 0) + 1 } }
    },
  }
}

const topicA = b4a.alloc(32, 1)
const hexA = b4a.toString(topicA, 'hex')

function setup (delays, peers = new Set()) {
  let swarm = countingSwarm()
  swarm.join(topicA)
  const la = createLookAgain({ getSwarm: () => swarm, hasPeer: (id) => peers.has(id), delays })
  return { la, peers, get swarm () { return swarm }, setSwarm: (s) => { swarm = s } }
}

test('default schedule looks again at 3, 10, 25, 55 and 115 s', () => {
  const at = []
  let sum = 0
  for (const d of LOOK_AGAIN_DELAYS_MS) { sum += d; at.push(sum / 1000) }
  expect(at.join(',')).toBe('3,10,25,55,115')
})

test('looks again once per delay while no peer is connected', async () => {
  const s = setup([10, 10, 10])
  s.la.start('c1', topicA)
  await sleep(150)
  expect(s.swarm.counts[hexA] || 0).toBe(3)
  expect(Object.keys(s.swarm.counts).length).toBe(1)
  expect(s.la.pending()).toBe(0)
})

test('stops once the circle has a connected peer', async () => {
  const s = setup([10, 60, 60, 60])
  s.la.start('c1', topicA)
  await sleep(35)
  s.peers.add('c1')
  await sleep(250)
  expect(s.swarm.counts[hexA] || 0).toBe(1)
  expect(s.la.pending()).toBe(0)
})

test('stops once the topic is left', async () => {
  const s = setup([10, 60, 60])
  s.la.start('c1', topicA)
  await sleep(35)
  s.swarm.leave(topicA)
  await sleep(200)
  expect(s.swarm.counts[hexA] || 0).toBe(1)
  expect(s.la.pending()).toBe(0)
})

test('stop(circleId) clears the pending timer', async () => {
  const s = setup([10, 60, 60])
  s.la.start('c1', topicA)
  await sleep(35)
  s.la.stop('c1')
  expect(s.la.pending()).toBe(0)
  await sleep(200)
  expect(s.swarm.counts[hexA] || 0).toBe(1)
})

test('stopAll clears every circle (app close)', async () => {
  const s = setup([20, 20])
  const topicB = b4a.alloc(32, 2)
  s.swarm.join(topicB)
  s.la.start('c1', topicA)
  s.la.start('c2', topicB)
  expect(s.la.pending()).toBe(2)
  s.la.stopAll()
  expect(s.la.pending()).toBe(0)
  await sleep(100)
  expect(Object.keys(s.swarm.counts).length).toBe(0)
})

test('a destroyed or missing swarm is never refreshed', async () => {
  const s = setup([10, 10])
  s.la.start('c1', topicA)
  s.swarm.destroyed = true
  await sleep(80)
  expect(s.swarm.counts[hexA] || 0).toBe(0)
  s.setSwarm(null)
  s.la.start('c1', topicA)
  await sleep(80)
  expect(s.la.pending()).toBe(0)
})

test('starting again replaces the old schedule', async () => {
  const s = setup([30, 30])
  s.la.start('c1', topicA)
  s.la.start('c1', topicA)
  expect(s.la.pending()).toBe(1)
  await sleep(150)
  expect(s.swarm.counts[hexA] || 0).toBe(2)
})

test('delays [] turns the extra lookups off', async () => {
  const s = setup([])
  s.la.start('c1', topicA)
  expect(s.la.pending()).toBe(0)
  await sleep(50)
  expect(s.swarm.counts[hexA] || 0).toBe(0)
})

test('timers are unref-ed', () => {
  const s = setup([10000])
  const orig = global.setTimeout
  let unrefs = 0
  global.setTimeout = (fn, ms) => { const t = orig(fn, ms); const u = t.unref.bind(t); t.unref = () => { unrefs++; return u() }; return t }
  try { s.la.start('c1', topicA) } finally { global.setTimeout = orig }
  s.la.stopAll()
  expect(unrefs).toBe(1)
})
