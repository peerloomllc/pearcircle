// A circle that was left while nobody was online: our own log stays until somebody has the goodbye.
const EventEmitter = require('events')
const b4a = require('b4a')
const { createGoodbyes, LEAVING, KEEP_MS } = require('../src/goodbyes')

const DAY = 24 * 3600 * 1000
const hex = (n) => n.toString(16).padStart(2, '0').repeat(32)
const ANNA = hex(1)
const BEN = hex(2)
const LOG = hex(9)
const VALUE = { key: hex(8), length: 5, circleKey: hex(7) }

// blocks: which of the 5 entries this person has
function person (key, blocks) {
  return {
    remotePublicKey: b4a.from(key, 'hex'),
    get remoteContiguousLength () { let n = 0; while (blocks.includes(n)) n++; return n },
    remoteBitfield: { get: (i) => blocks.includes(i) },
  }
}

function setup (rows = new Map()) {
  const calls = []
  const core = Object.assign(new EventEmitter(), { peers: [], ready: async () => {}, close: async () => { calls.push('close') }, discoveryKey: b4a.from(LOG, 'hex') })
  const goodbyes = createGoodbyes({
    localDb: {
      get: async (k) => (rows.has(k) ? { value: rows.get(k) } : null),
      put: async (k, v) => { rows.set(k, JSON.parse(JSON.stringify(v))) },
      createReadStream: () => [...rows].map(([key, value]) => ({ key, value })),
    },
    store: { get: () => core },
    tearDown: async (id) => { calls.push('tearDown ' + goodbyes.kept(id).slice(0, 2)) },
    join: () => calls.push('join'),
    leave: async () => { calls.push('leave') },
    erase: async (id, log) => { calls.push('erase ' + (log === null ? 'row' : log.slice(0, 2))); rows.delete(LEAVING + id) },
  })
  const comes = (p) => { core.peers.push(p); core.emit('peer-add', p) }
  return { goodbyes, rows, calls, core, comes }
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }))
afterEach(() => jest.useRealTimers())

const DONE = ['tearDown 09', 'join', 'leave', 'close', 'erase 09']

test('erased as soon as one person has all of it', async () => {
  const { goodbyes, calls, comes } = setup()
  await goodbyes.keep('c', VALUE)
  await jest.advanceTimersByTimeAsync(DAY)
  expect(calls).toEqual(['tearDown 09', 'join'])
  comes(person(ANNA, [0, 1, 2]))
  await jest.advanceTimersByTimeAsync(60000)
  expect(calls).toEqual(['tearDown 09', 'join'])
  comes(person(BEN, [0, 1, 2, 3, 4]))
  await jest.advanceTimersByTimeAsync(1000)
  expect(calls).toEqual(DONE)
})

test('someone who skipped the old entries has it once they ask for nothing more', async () => {
  const { goodbyes, calls, core, comes } = setup()
  await goodbyes.keep('c', VALUE)
  comes(person(ANNA, [3, 4]))
  await jest.advanceTimersByTimeAsync(8000)
  core.emit('upload')
  await jest.advanceTimersByTimeAsync(9000)
  expect(calls).toEqual(['tearDown 09', 'join'])
  await jest.advanceTimersByTimeAsync(3000)
  expect(calls).toEqual(DONE)
})

test('a deleted circle waits for everybody, also over a restart', async () => {
  const first = setup()
  await first.goodbyes.keep('c', { ...VALUE, waitFor: [ANNA, BEN] })
  first.comes(person(ANNA, [0, 1, 2, 3, 4]))
  await jest.advanceTimersByTimeAsync(5000)
  expect(first.rows.get(LEAVING + 'c').waitFor).toEqual([BEN])
  const { goodbyes, calls, comes } = setup(new Map(first.rows))
  await goodbyes.start()
  comes(person(BEN, [0, 1, 2, 3, 4]))
  await jest.advanceTimersByTimeAsync(1000)
  expect(calls).toEqual(DONE)
})

test('erased after 7 days, counted from leaving', async () => {
  const first = setup()
  await first.goodbyes.keep('c', VALUE)
  await jest.advanceTimersByTimeAsync(5 * DAY)
  const { goodbyes, calls } = setup(new Map(first.rows))
  await goodbyes.start()
  await jest.advanceTimersByTimeAsync(KEEP_MS - 5 * DAY - 1000)
  expect(calls).toEqual(['tearDown 09', 'join'])
  await jest.advanceTimersByTimeAsync(1000)
  expect(calls).toEqual(DONE)
})

test('joining again erases it first', async () => {
  const { goodbyes, calls, rows } = setup()
  await goodbyes.finish('c', 'joined')
  expect(calls).toEqual([])
  await goodbyes.keep('c', VALUE)
  await goodbyes.finish('c', 'joined')
  expect(calls).toEqual(DONE)
  expect(rows.size).toBe(0)
  await jest.advanceTimersByTimeAsync(KEEP_MS)
  expect(calls).toEqual(DONE)
})

test('a log that another circle uses is not erased', async () => {
  const { goodbyes, calls } = setup()
  await goodbyes.keep('c', VALUE)
  await goodbyes.shared('c')
  await goodbyes.finish('c', 'joined')
  expect(calls.at(-1)).toBe('erase row')
})
