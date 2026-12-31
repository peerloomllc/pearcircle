const b4a = require('b4a')
const { generateKeypair } = require('../src/identity')
const { signValue } = require('../src/lib/sign')
const { newcomerRow, memberState } = require('../src/lib/inviteRows')
const { copiedRowOk, RULES_KEY } = require('../src/lib/moveRows')
const { AHEAD_MS, signMember, signedByThem, plain, memberToStore, shownMember, membersView, signPlace, placeToStore } = require('../src/lib/memberRows')

const CIRCLE = 'A'.repeat(43)
const person = () => { const k = generateKeypair(); return { key: b4a.toString(k.publicKey, 'hex'), secret: k.secretKey } }
const [olga, nina, eve] = [person(), person(), person()]
const viewOf = (rows) => ({
  get: async (key) => (key in rows ? { key, value: rows[key] } : null),
  async * createReadStream ({ gt, lt }) { for (const key of Object.keys(rows).sort()) if (key > gt && key < lt) yield { key, value: rows[key] } },
})
const own = (p, over = {}, now = 1000, circleId = CIRCLE) => signMember({ pubkey: p.key, displayName: 'n', joinedAt: 10, v: 1, ...over }, circleId, p.secret, null, now)
const stored = (row) => ({ ...plain(row), own: true })
const from = (adder, p, over = {}) => signValue({ pubkey: p.key, displayName: 'x', joinedAt: 200, joinedBy: ['i1'], v: 1, ...over, addedBy: adder.key }, adder.secret)

describe('signing', () => {
  test('a row is for one person and one circle', () => {
    expect(signedByThem(own(nina), CIRCLE)).toBe(true)
    expect(signedByThem(own(nina), 'B'.repeat(43))).toBe(false)
    expect(signedByThem({ ...own(nina), displayName: 'other' }, CIRCLE)).toBe(false)
    expect(signedByThem({ ...own(nina), pubkey: olga.key }, CIRCLE)).toBe(false)
    expect(signedByThem(from(olga, nina), CIRCLE)).toBe(false)
    for (const row of [null, undefined, 5, 'x', {}, { pubkey: nina.key }]) expect(signedByThem(row, CIRCLE)).toBe(false)
  })

  test('the next row is always later, also with a clock that was ahead', () => {
    const first = stored(own(nina, {}, 9000))
    expect(signMember({ pubkey: nina.key }, CIRCLE, nina.secret, first, 1000).updatedAt).toBe(9001)
    // A number from a row that person did not sign plays no part.
    expect(signMember({ pubkey: nina.key }, CIRCLE, nina.secret, { updatedAt: 1e300 }, 1000).updatedAt).toBe(1000)
  })

  test('marks for showing are not signed', () => {
    const row = signMember({ ...stored(own(nina)), restored: true, addedBy: olga.key }, CIRCLE, nina.secret)
    expect(row).not.toHaveProperty('own')
    expect(row).not.toHaveProperty('restored')
    expect(row).not.toHaveProperty('addedBy')
  })
})

describe('circles with new keys: what is stored', () => {
  const key = 'member:' + nina.key
  const rows = (over = {}) => ({ ['member:' + olga.key]: stored(own(olga)), ['member:' + eve.key]: stored(own(eve)), ...over })
  const store = (over, row, k = key) => memberToStore(viewOf(rows(over)), k, row, CIRCLE)

  test('a row from that person, the latest one', async () => {
    expect(await store({}, own(nina))).toEqual(stored(own(nina)))
    expect(await store({ [key]: stored(own(nina)) }, own(nina, { displayName: 'new' }, 2000))).toMatchObject({ displayName: 'new', own: true })
    expect(await store({ [key]: stored(own(nina, {}, 3000)) }, own(nina, {}, 2000))).toBe(null)
  })

  test('nothing from anybody else, except a first row from a member', async () => {
    const mine = { [key]: stored(own(nina)) }
    for (const row of [null, 'x', { pubkey: nina.key, displayName: 'x', joinedAt: 1 }, { ...own(nina), displayName: 'x' }, own(nina, {}, 2000, 'B'.repeat(43)), own(eve)]) {
      expect(await store(mine, row)).toBe(null)
      expect(await store({}, row)).toBe(null)
    }
    expect(await store({}, from(eve, nina))).toEqual(from(eve, nina))
    expect(await store({}, from(person(), nina))).toBe(null)
    expect(await store({}, { ...from(eve, nina), own: true })).toBe(null)
  })

  test('a member who lets in somebody who is here already only adds the used invite', async () => {
    const mine = stored(own(nina, { joinedBy: ['i0'] }))
    expect(await store({ [key]: mine }, from(eve, nina))).toEqual({ ...mine, joinedBy: ['i0', 'i1'] })
    const copied = { pubkey: nina.key, displayName: 'Nina', joinedAt: 10 }
    expect(await store({ [key]: copied }, from(eve, nina))).toEqual({ ...copied, joinedBy: ['i1'] })
  })

  test('somebody who left or was removed can be let in again, and then writes their own row', async () => {
    const gone = { [key]: stored(own(nina)), ['removed:' + nina.key]: { pubkey: nina.key, ts: 100 } }
    const back = await store(gone, from(eve, nina))
    expect(back).toMatchObject({ joinedAt: 200, displayName: 'x' })
    expect(back.own).toBeUndefined()
    expect(await store({ ...gone, [key]: back }, own(nina, { joinedAt: 200 }, 300))).toMatchObject({ displayName: 'n', own: true, joinedBy: ['i1'] })
    expect(await store(gone, from(eve, nina, { joinedAt: 50 }))).toEqual({ ...gone[key], joinedBy: ['i1'] })
    expect(await store({ ...gone, ['removed:' + eve.key]: { pubkey: eve.key, ts: 100 } }, from(eve, nina))).toBe(null)
  })

  test('the row of a newcomer keeps the marks for showing out', async () => {
    const view = viewOf(rows({ [key]: { ...stored(own(nina)), restored: true } }))
    const row = await newcomerRow(view, { id: 'i1', identity: nina.key, name: 'x', addedBy: olga.key, caps: [] })
    expect(row).not.toHaveProperty('own')
    expect(row).not.toHaveProperty('restored')
  })

  test('copied rows sit under their own name', () => {
    expect(copiedRowOk(key, { pubkey: nina.key })).toBe(true)
    expect(copiedRowOk(key, { pubkey: eve.key })).toBe(false)
    expect(copiedRowOk('place:p', { id: 'p', createdAt: 5 })).toBe(true)
    for (const value of [{ id: 'q', createdAt: 5 }, { id: 'p', createdAt: 1e300 }, { id: 'p' }]) expect(copiedRowOk('place:p', value)).toBe(false)
  })
})

describe('older circles: what is shown', () => {
  const key = 'member:' + nina.key
  const show = (row, known, rows = {}) => shownMember(viewOf({ ['member:' + olga.key]: { pubkey: olga.key, joinedAt: 1 }, ...rows }), key, row, known, CIRCLE)
  const unsigned = { pubkey: nina.key, displayName: 'x', joinedAt: 10 }

  test('unsigned rows count until the first signed one', async () => {
    expect(await show(unsigned)).toEqual(unsigned)
    expect(await show({ ...unsigned, own: true, restored: true })).toEqual(unsigned)
    expect(await show(own(nina))).toEqual(stored(own(nina)))
    expect(await show(unsigned, stored(own(nina)))).toEqual({ ...stored(own(nina)), restored: true })
  })

  test('an earlier signed row does not take the place of a later one', async () => {
    const known = stored(own(nina, { displayName: 'new' }, 3000))
    expect(await show(own(nina, {}, 2000), known)).toEqual({ ...known, restored: true })
    expect(await show(own(nina, { displayName: 'newer' }, 4000), known)).toMatchObject({ displayName: 'newer' })
  })

  test('damaged rows and rows of somebody else show nothing false', async () => {
    for (const row of [null, 'x', 7, { pubkey: eve.key, displayName: 'x' }]) {
      expect(await show(row)).toBe(null)
      expect(await show(row, stored(own(nina)))).toMatchObject({ displayName: 'n', restored: true })
    }
  })

  test('the used invite counts, and a member can let them in again', async () => {
    const known = stored(own(nina))
    expect(await show(from(olga, nina), known)).toEqual({ ...known, joinedBy: ['i1'], restored: true })
    expect(await show(from(olga, nina), known, { ['left:' + nina.key]: { leftAt: 100 } })).toEqual(from(olga, nina))
    expect(await show(unsigned, known, { ['left:' + nina.key]: { leftAt: 5 } })).toMatchObject({ displayName: 'n' })
  })
})

describe('the view of the members', () => {
  const now = Date.now()
  const key = 'member:' + nina.key
  const far = { pubkey: nina.key, displayName: 'x', joinedAt: now + AHEAD_MS + 60000 }
  const people = (rows, opts) => membersView(() => viewOf(rows), { circleId: CIRCLE, known: new Map(), ...opts })

  test('a join date too far ahead does not hold off a removal', async () => {
    const rows = { [key]: far, ['removed:' + nina.key]: { ts: now } }
    expect(await memberState(viewOf(rows), nina.key)).toBe('in')
    expect(await memberState(people(rows), nina.key)).toBe('removed')
    expect(await memberState(people({ [key]: far }), nina.key)).toBe('in')
    expect(await memberState(people({ ...rows, [RULES_KEY]: { v: 2 } }), nina.key)).toBe('removed')
    const near = { ...far, joinedAt: now + AHEAD_MS - 60000 }
    expect((await people({ [key]: near }).get(key)).value).toEqual(near)
  })

  test('our own row and notices keep the date', async () => {
    expect((await people({ [key]: far }, { me: () => nina.key }).get(key)).value.joinedAt).toBe(far.joinedAt)
    expect((await people({ [key]: far }, { dated: false }).get(key)).value.joinedAt).toBe(far.joinedAt)
  })

  test('lists are checked too, other rows come through', async () => {
    const known = new Map([[nina.key, stored(own(nina))]])
    const rows = { circle: { name: 'c' }, [key]: { pubkey: nina.key, displayName: 'x' }, ['member:' + eve.key]: { pubkey: olga.key }, 'place:p': null }
    const list = async (prefix) => { const out = []; for await (const n of people(rows, { known }).createReadStream({ gt: prefix, lt: prefix + '~' })) out.push(n); return out }
    expect((await list('member:')).map((n) => n.value.displayName)).toEqual(['n'])
    expect(await list('place:')).toEqual([{ key: 'place:p', value: null }])
    expect((await people(rows).get('circle')).value.name).toBe('c')
    // A circle with new keys was checked when it stored them.
    expect((await people({ ...rows, [RULES_KEY]: { v: 2 } }, { known }).get(key)).value.displayName).toBe('x')
  })
})

describe('places', () => {
  const place = { id: 'p', name: 'Home', lat: 1, lon: 2, radiusMeters: 100 }
  const view = viewOf({ ['member:' + nina.key]: { pubkey: nina.key, joinedAt: 1 } })

  test('a change is always later than the place', () => {
    expect(signPlace(place, nina.key, nina.secret, { createdAt: 5000 }, 1000).createdAt).toBe(5001)
    expect(signPlace(place, nina.key, nina.secret, { createdAt: 500 }, 1000).createdAt).toBe(1000)
    expect(signPlace({ ...place, createdAt: 7 }, nina.key, nina.secret, null, 7).createdAt).toBe(7)
  })

  test('a circle with new keys stores what a member signed', async () => {
    const signed = signPlace(place, nina.key, nina.secret, null, 1000)
    expect(await placeToStore(view, 'place:p', signed)).toBe(true)
    expect(await placeToStore(view, 'place:q', signed)).toBe(false)
    expect(await placeToStore(view, 'place:p', { ...signed, name: 'x' })).toBe(false)
    expect(await placeToStore(view, 'place:p', { ...place, createdAt: 1 })).toBe(false)
    expect(await placeToStore(view, 'place:p', signPlace(place, eve.key, eve.secret))).toBe(false)
  })

  test('there is always a later date', async () => {
    const at = (createdAt) => signPlace(place, nina.key, nina.secret, null, createdAt)
    expect(await placeToStore(view, 'place:p', at(2 ** 52 - 1))).toBe(true)
    expect(await placeToStore(view, 'place:p', at(2 ** 52))).toBe(false)
    expect(await placeToStore(view, 'place:p', at(2 ** 52), { createdAt: 2 ** 52 - 1 })).toBe(true)
    expect(await placeToStore(view, 'place:p', at(1e300))).toBe(false)
  })
})
