const { EventEmitter } = require('events')
const Protomux = require('protomux')
const SecretStream = require('@hyperswarm/secret-stream')
const { generateKeypair } = require('../src/identity')
const { signValue, verifyValueWithSigner } = require('../src/lib/sign')
const { shouldAcceptSupersede } = require('../src/lib/supersedeApply')
const { setupPairChannel } = require('../src/pair')
const { NO_INVITE, NEW_KEYS_CAP, markOf, seal, unseal, readMoves, pickMove, peopleIn, copyRows, copiedRowOk, carryOps, hex } = require('../src/lib/moveRows')

const DAY = 24 * 3600 * 1000
const person = () => { const id = generateKeypair(); return { ...id, pk: hex(id.publicKey) } }
const [OLGA, ANNA, BEN, CARL, DESK] = [person(), person(), person(), person(), person()]
const viewOf = (rows) => ({
  get: async (key) => (key in rows ? { key, value: rows[key] } : null),
  async * createReadStream ({ gt, lt }) { for (const key of Object.keys(rows).sort()) if (key > gt && key < lt) yield { key, value: rows[key] } },
})

describe('envelopes', () => {
  const target = { circleId: 'A'.repeat(43), circleKey: 'c'.repeat(64), name: 'Family' }
  test('only the person it is for can open one', () => {
    const box = seal(target, ANNA.pk)
    expect(unseal(box, ANNA)).toEqual(target)
    expect(unseal(box, CARL)).toBe(null)
    expect(box).not.toContain('Family')
  })
  test('a broken one opens for nobody', () => {
    for (const box of [undefined, null, '', 'x', 5, seal(target, ANNA.pk).slice(0, 90)]) expect(unseal(box, ANNA)).toBe(null)
  })
})

describe('the row in the old circle', () => {
  const row = (by) => signValue({
    newCircleId: 'N'.repeat(43), name: 'Family (update PearCircle first)', invite: NO_INVITE, ownerKey: OLGA.pk,
    ...(by === OLGA ? {} : { by: by.pk }), postedAt: 5000, sealed: { [OLGA.pk]: 'x', [ANNA.pk]: 'y' }, heads: {}, v: 1,
  }, by.secretKey)
  // The rule versions before this one have too.
  const accepted = (incoming, coowners = new Set()) => shouldAcceptSupersede({
    keyNew: incoming.newCircleId, incoming, ownerKey: OLGA.pk, now: 6000, coowners,
    verifySig: (v) => verifyValueWithSigner(v, typeof v?.by === 'string' ? 'by' : 'ownerKey'),
  })
  test('is kept from the owner and a co-owner, and from nobody else', async () => {
    expect(accepted(row(OLGA))).toBe(true)
    expect(accepted(row(ANNA), new Set([ANNA.pk]))).toBe(true)
    expect(accepted(row(CARL))).toBe(false)
    expect(accepted({ ...row(CARL), by: undefined })).toBe(false)
  })
  test('is told apart from the notice after a recreate', async () => {
    const view = viewOf({ 'supersede:a': row(OLGA), 'supersede:b': { newCircleId: 'b', invite: 'https://peerloomllc.com/circle/join?x', postedAt: 1 } })
    expect((await readMoves(view)).map((r) => r.newCircleId)).toEqual(['N'.repeat(43)])
  })
})

test('the row says which circle it leads to, to someone who has that circle', () => {
  expect(markOf('N'.repeat(43))).toMatch(/^[\w-]{43}$/)
  expect(markOf('N'.repeat(43))).toBe(markOf('N'.repeat(43)))
  expect(markOf('N'.repeat(43))).not.toBe(markOf('M'.repeat(43)))
})

describe('which change counts', () => {
  const move = (id, by, people, postedAt) => ({ newCircleId: id, ownerKey: 'o', ...(by === 'o' ? {} : { by }), postedAt, sealed: Object.fromEntries(people.map((p) => [p, 'box'])) })
  const pick = (rows, followed) => pickMove(rows, 'o', followed)?.newCircleId ?? null
  test('none, one, and the earliest of two', () => {
    expect(pick([])).toBe(null)
    expect(pick([move('x', 'a', ['o', 'a', 'b'], 5)])).toBe('x')
    expect(pick([move('y', 'b', ['o', 'a', 'b'], 9), move('x', 'a', ['o', 'a', 'b'], 5)])).toBe('x')
    expect(pick([move('z', 'a', ['o', 'a', 'b'], 5), move('x', 'b', ['o', 'a', 'b'], 5)])).toBe('x')
  })
  test('the owner goes first', () => {
    expect(pick([move('x', 'a', ['o', 'a', 'b'], 5), move('y', 'o', ['o', 'a', 'b'], 9)])).toBe('y')
  })
  test('nobody but the owner leaves out the owner', () => {
    expect(pick([move('x', 'a', ['a', 'b'], 5)])).toBe(null)
  })
  test('one that leaves out the other\'s author wins', () => {
    expect(pick([move('x', 'a', ['o', 'a', 'b'], 5), move('y', 'b', ['o', 'b'], 9)])).toBe('y')
    expect(pick([move('x', 'a', ['o', 'a'], 5), move('y', 'o', ['o', 'b'], 9)])).toBe('y')
  })
  test('a phone does not go back to a change by someone that was left out', () => {
    const [mine, late] = [move('x', 'b', ['o', 'b'], 9), move('y', 'a', ['o', 'a'], 1)]
    expect(pick([mine, late], 'x')).toBe('x')
    expect(pick([mine, move('z', 'o', ['o', 'a', 'b'], 20)], 'x')).toBe('z')
  })
})

describe('what comes along', () => {
  const NOW = 200 * DAY
  const signed = (who, value) => signValue({ pubkey: who.pk, ...value }, who.secretKey)
  const member = (who, name, over = {}) => ({ ['member:' + who.pk]: { pubkey: who.pk, displayName: name, joinedAt: 10, ...over } })
  const rows = {
    circle: { id: 'x', name: 'Family', ownerKey: OLGA.pk },
    ...member(OLGA, 'Olga', { caps: [NEW_KEYS_CAP] }),
    ...member(ANNA, 'Anna', { caps: [NEW_KEYS_CAP] }),
    ...member(BEN, 'Ben'),
    ...member(CARL, 'Carl'),
    ['removed:' + CARL.pk]: { pubkey: CARL.pk, ts: 20 },
    ['watcher:' + DESK.pk]: { pubkey: DESK.pk, label: 'Desk', ts: 5 },
    ['hidden:' + BEN.pk]: { pubkey: BEN.pk, ts: 30 },
    ['coowner:' + ANNA.pk]: { pubkey: ANNA.pk },
    ['coowner:' + CARL.pk]: { pubkey: CARL.pk, revoked: true },
    ['seeder:' + '7'.repeat(64)]: { writer: CARL.pk },
    ['seeder:' + '8'.repeat(64)]: { writer: ANNA.pk },
    'place:home': { id: 'home', createdAt: 1 },
    [`transition:${NOW - DAY}:${ANNA.pk}:home`]: signed(ANNA, { placeId: 'home', ts: NOW - DAY }),
    [`transition:${NOW - DAY}:${CARL.pk}:home`]: signed(CARL, { placeId: 'home', ts: NOW - DAY }),
    [`transition:${NOW - 100 * DAY}:${ANNA.pk}:home`]: signed(ANNA, { placeId: 'home', ts: NOW - 100 * DAY }),
    ['lastSeen:' + ANNA.pk]: signed(ANNA, { lat: 1, ts: 50 }),
    ['lastSeen:' + CARL.pk]: signed(CARL, { lat: 1, ts: 50 }),
    ['lastknownCore:' + ANNA.pk]: signed(ANNA, { coreKey: 'k' }),
    ['presence:' + ANNA.pk]: signed(ANNA, { state: 'muted', setAt: 5, expiresAt: 9 }),
    ['presence:' + OLGA.pk]: signed(OLGA, { state: 'visible', setAt: 5, invites: [{ id: 'i', exp: NOW }] }),
    'supersede:q': { newCircleId: 'q' },
  }
  const keep = new Set([OLGA.pk, ANNA.pk, BEN.pk, DESK.pk])

  test('who is in the circle, and who has an older version', async () => {
    const people = await peopleIn(viewOf(rows))
    expect(people.map((p) => [p.name, p.old, p.watcher]).sort()).toEqual([['Anna', false, false], ['Ben', true, false], ['Desk', false, true], ['Olga', false, false]])
  })

  test('rows of those who stay, unchanged, and nothing of who was removed', async () => {
    const ops = await copyRows(viewOf(rows), { keep, remove: CARL.pk, now: NOW, positions: new Map([[ANNA.pk, signed(ANNA, { lat: 2, ts: 60 })], [CARL.pk, signed(CARL, { lat: 9, ts: 99 })], [BEN.pk, signed(BEN, { lat: 3, ts: 1 })]]) })
    const out = Object.fromEntries(ops.map((o) => [o.key, o.value]))
    expect(JSON.stringify(out)).not.toContain(CARL.pk)
    expect(Object.keys(out).map((k) => k.split(':')[0]).sort()).toEqual(['coowner', 'hidden', 'lastSeen', 'lastSeen', 'member', 'member', 'member', 'place', 'presence', 'seeder', 'transition', 'watcher'])
    expect(out['lastSeen:' + ANNA.pk].lat).toBe(2)
    expect(out['member:' + BEN.pk]).toBe(rows['member:' + BEN.pk])
    expect(ops.every((o) => copiedRowOk(o.key, o.value))).toBe(true)
  })

  test('a position, pause, arrival or trip needs the signature of its person', () => {
    const fix = signed(ANNA, { lat: 1, ts: 50 })
    expect(copiedRowOk('lastSeen:' + ANNA.pk, fix)).toBe(true)
    expect(copiedRowOk('lastSeen:' + BEN.pk, fix)).toBe(false)
    expect(copiedRowOk('lastSeen:' + ANNA.pk, { ...fix, lat: 5 })).toBe(false)
    for (const key of ['rules', 'removed:' + BEN.pk, 'supersede:x', 'circle']) expect(copiedRowOk(key, { v: 1 })).toBe(false)
  })

  test('what a phone adds from its own entries: the latest of each row', () => {
    const op = (key, value) => ({ type: 'put', key, value })
    const old = op(`transition:${NOW - 100 * DAY}:${ANNA.pk}:home`, { ts: NOW - 100 * DAY })
    const list = [op('place:a', { n: 1 }), op('circle', {}), { type: 'addWriter', pubkey: 'x' }, op('member:' + BEN.pk, {}), op('member:' + ANNA.pk, { n: 1 }), op('presence:' + ANNA.pk, {}), op('place:a', { n: 2 }), old, null]
    expect(carryOps(list, ANNA.pk, NOW)).toEqual([op('member:' + ANNA.pk, { n: 1 }), op('place:a', { n: 2 })])
  })
})

test('only someone who may is let in as a writer', async () => {
  const [a, b] = [new SecretStream(true), new SecretStream(false)]
  a.noiseStream.rawStream.pipe(b.noiseStream.rawStream).pipe(a.noiseStream.rawStream)
  await Promise.all([a.opened, b.opened])
  const added = []
  const base = (writable) => Object.assign(new EventEmitter(), { writable, local: { key: Buffer.alloc(32, 7) }, append: async (op) => { added.push(op) } })
  const asked = []
  let answer = false
  Protomux.from(a); Protomux.from(b)
  const open = (circleId) => {
    setupPairChannel({ conn: a, circleId, base: base(true), mayAdd: async (id) => { asked.push(id); return answer } })
    setupPairChannel({ conn: b, circleId, base: base(false) })
  }
  open('one')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(asked).toEqual([hex(b.publicKey)])
  expect(added).toEqual([])
  answer = true
  open('two')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(added).toEqual([{ type: 'addWriter', pubkey: '07'.repeat(32) }])
  a.destroy(); b.destroy()
})
