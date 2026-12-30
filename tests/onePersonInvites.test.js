const { EventEmitter } = require('events')
const b4a = require('b4a')
const c = require('compact-encoding')
const Protomux = require('protomux')
const SecretStream = require('@hyperswarm/secret-stream')
const { generateKeypair } = require('../src/identity')
const { signValue, verifyValueWithSigner } = require('../src/lib/sign')
const { buildInvite, parseInvite } = require('../src/invite')
const { createInvites, newInvite, readInvite, circleMark, LIFE_MS, PROTOCOL } = require('../src/invites')
const { listInvites, lookupInvite, newcomerRow, newWatcherRow } = require('../src/lib/inviteRows')

const BOOT = 'b'.repeat(64)
const CIRCLE = { circleId: 'A'.repeat(43), circleKey: 'c'.repeat(64), bootstrap: BOOT, encryptionKey: 'e'.repeat(64), name: 'Smith & Co' }
const hex = (buf) => b4a.toString(buf, 'hex')
const viewOf = (rows) => ({
  get: async (key) => (key in rows ? { key, value: rows[key] } : null),
  async * createReadStream ({ gt, lt }) { for (const key of Object.keys(rows).sort()) if (key > gt && key < lt) yield { key, value: rows[key] } },
})

describe('the link', () => {
  const made = newInvite({ bootstrap: BOOT, name: 'Smith & Co #1', now: 1000 })

  test('says everything behind the # and holds no keys', () => {
    expect(made.link).toMatch(/^https:\/\/peerloomllc\.com\/circle\/join\?v=2#i=/)
    expect(made.link).not.toContain(BOOT)
    expect(made.expiresAt).toBe(1000 + LIFE_MS)
    expect(readInvite(made.link)).toMatchObject({ id: made.id, circle: circleMark(BOOT), name: 'Smith & Co #1', expiresAt: made.expiresAt, role: 'member' })
  })

  test('is read in the forms the join page and share sheets make of it', () => {
    const values = made.link.split('#')[1]
    for (const link of ['pear://pearcircle/join?' + values, 'pear://pearcircle/join#' + values, 'https://peerloomllc.com/circle/join/?v=2#' + values, '  ' + made.link + '\n']) {
      expect(readInvite(link)?.id).toBe(made.id)
    }
  })

  test('a watch link says so', () => {
    expect(readInvite(newInvite({ bootstrap: BOOT, name: 'x', role: 'watch' }).link).role).toBe('watch')
  })

  test('older links and broken ones are not read as one', () => {
    const old = buildInvite({ ...CIRCLE, inviterPublicKey: 'a'.repeat(64) })
    expect(readInvite(old)).toBe(null)
    expect(parseInvite(old).ok).toBe(true)
    expect(parseInvite(made.link).ok).toBe(false)
    for (const link of [null, '', 'https://example.com/#' + made.link.split('#')[1], made.link.slice(0, 80), made.link.replace('&e=', '&x='), 'https://peerloomllc.com/circle/joined?v=2#' + made.link.split('#')[1]]) expect(readInvite(link)).toBe(null)
  })
})

describe('the rows', () => {
  const OLGA = '1'.repeat(64); const NINA = '2'.repeat(64); const EVE = '3'.repeat(64); const DESK = '4'.repeat(64)
  const ID = 'a'.repeat(64)
  const base = (invite = {}) => ({
    circle: { name: 'Family' },
    ['member:' + OLGA]: { pubkey: OLGA, joinedAt: 10 },
    ['presence:' + OLGA]: { pubkey: OLGA, state: 'visible', invites: [{ id: ID, exp: 500, ...invite }] },
  })
  const joined = (over = {}) => ({ ['member:' + NINA]: { pubkey: NINA, displayName: 'Nina', joinedAt: 100, joinedBy: [ID], ...over } })

  test('an open, a used and a cancelled invite', async () => {
    expect(await listInvites(viewOf(base()))).toEqual([{ id: ID, expiresAt: 500 }])
    expect(await lookupInvite(viewOf(base()), 'b'.repeat(64))).toBe(null)
    expect(await lookupInvite(viewOf(base()), ID, NINA)).toEqual({ expiresAt: 500, role: 'member', cancelled: false, used: null, usedByThem: false })
    const used = viewOf({ ...base(), ...joined() })
    expect(await lookupInvite(used, ID, EVE)).toMatchObject({ used: { pubkey: NINA, name: 'Nina' }, usedByThem: false, cancelled: false })
    expect(await lookupInvite(used, ID, NINA)).toMatchObject({ usedByThem: true, cancelled: false })
    expect((await lookupInvite(viewOf(base({ off: true })), ID, NINA)).cancelled).toBe(true)
  })

  test('counts no more once the inviter left or was removed, or the circle was deleted', async () => {
    expect((await lookupInvite(viewOf({ ...base(), ['removed:' + OLGA]: { ts: 20 } }), ID)).cancelled).toBe(true)
    expect((await lookupInvite(viewOf({ ...base(), ['left:' + OLGA]: { leftAt: 20 } }), ID)).cancelled).toBe(true)
    expect((await lookupInvite(viewOf({ ...base(), circle: { deleted: true } }), ID)).cancelled).toBe(true)
  })

  test('someone who left may come back with it, someone who was removed may not', async () => {
    expect(await lookupInvite(viewOf({ ...base(), ...joined(), ['left:' + NINA]: { leftAt: 200 } }), ID, NINA)).toMatchObject({ used: null, usedByThem: false, cancelled: false })
    expect(await lookupInvite(viewOf({ ...base(), ...joined(), ['removed:' + NINA]: { ts: 200 } }), ID, NINA)).toMatchObject({ usedByThem: false, cancelled: true })
    expect((await lookupInvite(viewOf({ ...base(), ...joined(), ['left:' + NINA]: { leftAt: 200 } }), ID, EVE)).used).toBeTruthy()
  })

  test('a newcomer, a returning person and someone who is in already', async () => {
    const args = { id: ID, identity: NINA, name: 'Nina', addedBy: OLGA, caps: ['x'], now: 300 }
    expect(await newcomerRow(viewOf(base()), args)).toEqual({ pubkey: NINA, displayName: 'Nina', joinedAt: 300, caps: ['x'], v: 1, joinedBy: [ID], addedBy: OLGA })
    const back = await newcomerRow(viewOf({ ...base(), ...joined({ joinedBy: ['old'], avatar: 'pic' }), ['removed:' + NINA]: { ts: 900 } }), args)
    expect(back).toMatchObject({ joinedAt: 901, joinedBy: ['old', ID] })
    expect(back.avatar).toBeUndefined()
    const stays = await newcomerRow(viewOf({ ...base(), ...joined({ joinedBy: ['old'], avatar: 'pic', sig: 's' }) }), args)
    expect(stays).toMatchObject({ joinedAt: 100, avatar: 'pic', joinedBy: ['old', ID], addedBy: OLGA })
    expect(stays.sig).toBeUndefined()
  })

  test('a watching computer', async () => {
    const rows = base({ role: 'watch' })
    expect(await lookupInvite(viewOf(rows), ID, DESK)).toMatchObject({ role: 'watch', used: null })
    const row = await newWatcherRow(viewOf({ ...rows, ['watcherRemoved:' + DESK]: { ts: 900 } }), { id: ID, identity: DESK, label: 'PC', addedBy: OLGA, now: 300 })
    expect(row).toEqual({ pubkey: DESK, label: 'PC', addedBy: OLGA, ts: 901, joinedBy: [ID], v: 1 })
    const view = (more) => viewOf({ ...rows, ['watcher:' + DESK]: row, ...more })
    expect(await lookupInvite(view(), ID, DESK)).toMatchObject({ used: { pubkey: DESK, name: 'PC' }, usedByThem: true })
    expect((await lookupInvite(view({ ['watcherRemoved:' + DESK]: { ts: 902 } }), ID, DESK)).cancelled).toBe(true)
  })
})

describe('over a connection', () => {
  const open = []
  afterEach(() => { for (const close of open.splice(0)) close() })
  const until = async (fn) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise((resolve) => setTimeout(resolve, 10)) } throw new Error('timed out') }

  // A phone with a circle of its own (rows) or without one.
  function phone (rows = null, over = {}) {
    const kp = generateKeypair()
    const store = new Map()
    const localDb = {
      put: async (k, v) => { store.set(k, v) },
      del: async (k) => { store.delete(k) },
      async * createReadStream ({ gt, lt }) { for (const [key, value] of [...store]) if (key > gt && key < lt) yield { key, value } },
    }
    const swarm = Object.assign(new EventEmitter(), { join: () => ({ refresh: async () => {} }), leave: async () => {} })
    const p = { id: hex(kp.publicKey), kp, store, rows, entered: [], progress: [], joined: [] }
    p.invites = createInvites({
      identity: kp,
      swarm,
      localDb,
      myName: async () => 'Nina',
      active: async () => (rows ? (await listInvites(viewOf(rows))).map((i) => ({ ...i, circleId: CIRCLE.circleId })) : []),
      lookup: async (_c, id, identity) => lookupInvite(viewOf(rows), id, identity),
      admit: async (_c, id, { identity, name }) => {
        rows['member:' + identity] = signValue(await newcomerRow(viewOf(rows), { id, identity, name, addedBy: p.id, caps: [] }), kp.secretKey)
        return true
      },
      keysOf: async () => { const { circleId, ...keys } = CIRCLE; return keys },
      enter: async (got) => { p.entered.push(got) },
      onJoined: (e) => p.joined.push(e),
      onProgress: (e) => p.progress.push(e.why),
      askEvery: [50],
      ...over,
    })
    open.push(() => p.invites.close())
    return p
  }
  function connect (a, b) {
    const s1 = new SecretStream(true, null, { keyPair: a.kp }); const s2 = new SecretStream(false, null, { keyPair: b.kp })
    s1.rawStream.pipe(s2.rawStream).pipe(s1.rawStream)
    s1.on('error', () => {}); s2.on('error', () => {})
    open.push(() => { s1.destroy(); s2.destroy() })
    if (a.invites) a.invites.onConnection(s1)
    if (b.invites) b.invites.onConnection(s2)
    return [s1, s2]
  }
  function member (over, invite = newInvite({ bootstrap: BOOT, name: CIRCLE.name })) {
    const p = phone({ circle: { name: CIRCLE.name } }, over)
    p.rows['member:' + p.id] = { pubkey: p.id, joinedAt: 1 }
    p.rows['presence:' + p.id] = { pubkey: p.id, invites: [{ id: invite.id, exp: invite.expiresAt }] }
    p.link = invite.link
    p.inviteId = invite.id
    return p
  }

  test('one person gets in and is written down first, the next one is told', async () => {
    const olga = member(); const nina = phone(); const eve = phone()
    await olga.invites.start(); await nina.invites.start(); await eve.invites.start()
    connect(olga, nina); connect(olga, eve)
    await nina.invites.join(olga.link)
    expect(nina.invites.pending()).toMatchObject([{ id: olga.inviteId, name: CIRCLE.name }])
    await until(() => nina.joined.length)
    expect(nina.entered).toEqual([{ ...CIRCLE, role: 'member', inviter: olga.id }])
    expect(verifyValueWithSigner(olga.rows['member:' + nina.id], 'addedBy')).toBe(true)
    expect(olga.rows['member:' + nina.id]).toMatchObject({ displayName: 'Nina', joinedBy: [olga.inviteId] })
    expect(nina.invites.pending()).toEqual([])
    expect(nina.store.size).toBe(0)
    await eve.invites.join(olga.link)
    await until(() => eve.progress.length)
    expect(eve.progress).toEqual(['used'])
    expect(eve.entered).toEqual([])
    expect(olga.rows['member:' + eve.id]).toBeUndefined()
  })

  test('two people at the same moment: one gets in', async () => {
    const olga = member(); const people = [phone(), phone(), phone()]
    await olga.invites.start()
    for (const p of people) { connect(olga, p); p.invites.join(olga.link) }
    await until(() => people.filter((p) => p.joined.length).length === 1 && people.filter((p) => p.progress.includes('used')).length === 2)
  })

  test('no keys when the use could not be written down', async () => {
    const olga = member({ admit: async () => false }); const nina = phone()
    await olga.invites.start(); connect(olga, nina)
    await nina.invites.join(olga.link)
    await until(() => nina.progress.length)
    expect(nina.progress).toEqual(['cannot'])
    expect(nina.entered).toEqual([])
  })

  test('a join that waits goes on after a restart, and can be stopped', async () => {
    const olga = member(); const nina = phone()
    await nina.invites.join(olga.link)
    const [[key, value]] = [...nina.store]
    const again = phone(); again.store.set(key, value)
    await olga.invites.start(); await again.invites.start()
    connect(olga, again)
    await until(() => again.joined.length)
    await nina.invites.cancel(olga.inviteId)
    expect(nina.store.size).toBe(0)
  })

  test('an ended link is refused by both sides', async () => {
    const invite = newInvite({ bootstrap: BOOT, name: 'x', lifeMs: -1000 })
    const olga = member({}, invite)
    await expect(phone().invites.join(invite.link)).rejects.toMatchObject({ code: 'INVITE_ENDED' })
    const slow = phone(null, { now: () => Date.now() - 60000 })
    await olga.invites.start(); connect(olga, slow)
    await slow.invites.join(invite.link)
    await until(() => slow.progress.includes('ended'))
  })

  test('the answer of another circle is refused', async () => {
    const olga = member({ keysOf: async () => ({ ...CIRCLE, bootstrap: 'd'.repeat(64) }) }); const nina = phone()
    await olga.invites.start(); connect(olga, nina)
    await nina.invites.join(olga.link)
    await until(() => nina.progress.length)
    expect(nina.progress).toEqual(['wrong-circle'])
    expect(nina.entered).toEqual([])
  })

  test('only a claim made with the link, by the person on the connection, is answered', async () => {
    const olga = member(); await olga.invites.start()
    const me = { kp: generateKeypair() }; const other = generateKeypair()
    const [, conn] = connect(olga, me)
    const { id, keyPair } = readInvite(olga.link)
    const got = []
    const ch = Protomux.from(conn).createChannel({ protocol: PROTOCOL, id: b4a.from(id, 'hex') })
    const msg = ch.addMessage({ encoding: c.json, onmessage: (m) => got.push(m.t) })
    ch.open()
    const ask = (over = {}, key = keyPair.secretKey) => msg.send({ t: 'ask', claim: signValue({ purpose: 'pearcircle/invite-claim/1', invite: id, identity: hex(me.kp.publicKey), name: 'x', ...over }, key) })
    ask({ identity: hex(other.publicKey) }); ask({}, me.kp.secretKey); ask({ purpose: 'x' }); ask({ invite: 'f'.repeat(64) })
    for (const bad of [null, 5, {}, { t: 'ask' }, { t: 'ask', claim: null }, { t: 'welcome' }, { t: 'no', why: {} }]) msg.send(bad)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(got).toEqual([])
    expect(Object.keys(olga.rows).filter((k) => k.startsWith('member:'))).toHaveLength(1)
    ask()
    await until(() => got.length)
    expect(got).toEqual(['welcome'])
  })
})
