// New keys for a circle, after someone was removed or when the owner asks for
// them. The idea is PearOffice's (src/worklet/moves.js), the rows are in
// lib/moveRows.js.
//
// The phone that changes the keys (a "job"):
//   1. writes the removal in the circle, as before
//   2. makes a copy of the circle with a new number and new keys
//   3. posts the row with an envelope for everyone who stays
//   4. switches to the copy itself
//
// Every other phone that sees the row opens its envelope and fetches the copy.
// Until all of it is there the old circle stays on the screen, but this phone
// writes nothing in it any more: what it would write is kept here and goes into
// the new circle. Then it switches. Someone who was off comes along later, adds
// what only their phone had, and until then the others see their last position.
//
// The old circle stays open, out of sight, so that others can still find the row.
// It is erased once everyone has switched, after KEEP_MIN_MS at the earliest (so
// that the phone of someone who was removed hears of it) and KEEP_MS at the latest.
//
// Local records:
//   circles:joined:{id}   followed   id of the row this phone went along with
//                         moving     the copy it is fetching: { from, row, author,
//                                    ownerKey, target, after, rebuildGen }
//                         movedTo, movedAt      after the switch
//                         movedFrom, carry, removeToo   in the record of the new circle
//   moves:job:{id}        { id, at, remove, watcher, revoke, keep, target, heads, postedAt }
//   moves:held:{id}:{row} an entry this phone kept back

const b4a = require('b4a')
const { signValue } = require('./lib/sign')
const { readRecord } = require('./lib/badEntry')
const { signMember, signPlace } = require('./lib/memberRows')
const { raceAppend, withTimeout, APPEND_TIMEOUT_MS, READ_TIMEOUT_MS } = require('./lib/appendTimeout')
const { memberState, watcherState } = require('./lib/inviteRows')
const { PREFIX, NO_INVITE, RULES_KEY, markOf, seal, unseal, authorOf, readMoves, pickMove, peopleIn, copyRows, carryOps, hex } = require('./lib/moveRows')

const JOB = 'moves:job:'
const HELD = 'moves:held:'
const RECORD = 'circles:joined:'
const KEEP_MIN_MS = 7 * 24 * 3600 * 1000
const KEEP_MS = 90 * 24 * 3600 * 1000
// How long someone who stays has to be connected before the change is posted, so
// that a change they already know about arrives first. Without anyone there, the
// change goes on after WAIT_MS.
const HEAR_MS = 3000
const WAIT_MS = 30000

const without = (record, ...fields) => Object.fromEntries(Object.entries(record).filter(([k, v]) => !fields.includes(k) && v !== undefined))

const pick = ({ key, value }) => ({ key, value })

// `live` and `old` are Maps circleId -> Autobase: the circles in use, and those
// this phone has switched away from. `app` is what the engine does for it, see
// openMoves in bare.js.
function createMoves ({ identity, localDb, live, old, app, log = () => {} }) {
  const me = hex(identity.publicKey)
  const frozen = new Map() // circleId -> { base, append }, circles nothing is written in
  const arriving = new Map() // circleId in use -> the copy it switches to
  const copies = new Map() // circleId -> the copy a job is making
  const next = new Map() // old circleId -> the circle that came after it
  const away = new Map() // old circleId -> Set of people who have not switched yet
  const behind = new Set() // circles that switched without us
  const told = new Set()
  const heardAt = new Map()
  const ended = new Set() // circles being left, deleted or erased
  let timer = null
  let working = null
  let again = false
  let erasing = 0
  let closed = false

  const record = async (circleId) => (await localDb.get(RECORD + circleId))?.value ?? null
  const jobOf = async (circleId) => (await localDb.get(JOB + circleId))?.value ?? null
  async function putRecords (...records) {
    const batch = localDb.batch()
    for (const r of records) await batch.put(RECORD + r.circleId, without(r))
    await batch.flush()
  }
  function lastOf (circleId) {
    while (next.has(circleId)) circleId = next.get(circleId)
    return circleId
  }
  async function range (prefix) {
    const out = []
    for await (const { key, value } of localDb.createReadStream({ gt: prefix, lt: prefix + '~' })) out.push({ key, value })
    return out
  }
  const inCircle = async (view, pubkey) => (await memberState(view, pubkey)) === 'in' || (await watcherState(view, pubkey)) === 'in'
  const isOut = async (view, pubkey) => !(await inCircle(view, pubkey)) && ((await memberState(view, pubkey)) === 'removed' || (await watcherState(view, pubkey)) === 'removed')

  // --- writing nothing in a circle -------------------------------------------

  function freeze (circleId) {
    const base = live.get(circleId) ?? old.get(circleId)
    if (!base || frozen.get(circleId)?.base === base) return
    frozen.set(circleId, { base, append: base.append.bind(base) })
    base.append = (value) => hold(circleId, value)
    app.silence(circleId)
  }

  async function thaw (circleId) {
    const f = frozen.get(circleId)
    if (!f) return
    frozen.delete(circleId)
    f.base.append = f.append
    app.open(circleId, f.base)
    await deliver()
  }

  async function hold (circleId, value) {
    for (const op of carryOps([].concat(value), me)) await localDb.put(HELD + circleId + ':' + op.key, op)
  }

  // Write in a circle that is frozen for everything else.
  async function write (circleId, value) {
    const f = frozen.get(circleId)
    return (await raceAppend(f ? f.append(value) : live.get(circleId).append(value), APPEND_TIMEOUT_MS)).ok
  }

  // What was kept back goes into the circle this phone uses now.
  async function deliver () {
    for (const { key, value } of await range(HELD)) {
      const from = key.slice(HELD.length).split(':')[0]
      const to = lastOf(from)
      const base = live.get(to)
      if (!base) { if (!old.has(from)) await localDb.del(key); continue }
      if (frozen.has(to) || !base.writable) continue
      if (await add(to, base, [value])) await localDb.del(key)
    }
  }

  // Our own row carries the mark of its circle, and a version before signing
  // may have written the place.
  function signed (circleId, op, have) {
    if (op.key.startsWith('member:')) return { ...op, value: signMember(op.value, circleId, identity.secretKey, have) }
    if (op.key.startsWith('place:')) return { ...op, value: signPlace(op.value, me, identity.secretKey, null, op.value.createdAt) }
    return op
  }

  async function add (circleId, base, ops) {
    const list = []
    for (const op of ops) {
      const have = /^(lastSeen|member):/.test(op.key) ? (await base.people.get(op.key))?.value : null
      if (op.key.startsWith('lastSeen:') && have?.ts >= op.value.ts) continue
      list.push(signed(circleId, op, have))
    }
    return !list.length || write(circleId, list)
  }

  // --- changing the keys -----------------------------------------------------

  // remove: a member or a watching computer, or null to change the keys only.
  // people: who comes along as the person who asks was told. Someone who was added
  // since then does not get the keys.
  async function change (circleId, { remove = null, people = null } = {}) {
    const base = live.get(circleId)
    if (frozen.has(circleId)) throw new Error('This circle is already getting new keys.')
    const { circle, coowners, ready } = await app.standing(circleId, base)
    if (remove === me) throw new Error('you cannot remove yourself')
    if (remove && remove === circle.ownerKey) throw new Error('the owner cannot be removed')
    const inside = await peopleIn(base.people)
    const gone = remove ? inside.find((p) => p.pubkey === remove) : null
    if (remove && !gone) throw new Error('not in this circle')
    const keep = inside.filter((p) => p !== gone && (!people || people.includes(p.pubkey) || p.pubkey === me || p.pubkey === circle.ownerKey)).map((p) => p.pubkey)
    const joinedAt = gone && !gone.watcher ? (await base.people.get('member:' + remove)).value.joinedAt || 0 : 0
    const target = app.newTarget()
    const job = {
      id: markOf(target.circleId),
      at: Math.max(Date.now(), joinedAt + 1),
      remove,
      watcher: !!gone?.watcher,
      revoke: !!remove && ready && coowners.has(remove),
      keep,
      target,
    }
    await localDb.put(JOB + circleId, job)
    freeze(circleId)
    if (remove && !(await writeRemoval(circleId, job))) {
      await localDb.del(JOB + circleId)
      await thaw(circleId)
      throw new Error('The change could not be saved. Please try again.')
    }
    log('started', { cid: circleId.slice(0, 8), keep: keep.length, remove: !!remove })
    soon(0)
    return { ok: true }
  }

  function writeRemoval (circleId, { remove, watcher, revoke, at }) {
    const row = (key, value) => ({ type: 'put', key: key + remove, value: signValue({ pubkey: remove, ...value, ts: at, v: 1 }, identity.secretKey) })
    const ops = [row(watcher ? 'watcherRemoved:' : 'removed:', { removedBy: me })]
    if (revoke) ops.unshift(row('coowner:', { by: me, revoked: true }))
    return write(circleId, ops)
  }

  async function runJob (circleId, job) {
    const base = live.get(circleId)
    if (!base) return localDb.del(JOB + circleId)
    const rec = await record(circleId)
    if (rec.moving) return
    freeze(circleId)
    const { people: view } = base
    if (job.remove && !(await isOut(view, job.remove)) && !(await writeRemoval(circleId, job))) return
    if (!base.writable) {
      await dropJob(circleId, job)
      return thaw(circleId)
    }
    if (!heard(circleId, job.keep.filter((p) => p !== me))) return
    let standing
    try { standing = await app.standing(circleId, base) } catch (err) {
      log('given-up', { cid: circleId.slice(0, 8), err: err.message })
      await dropJob(circleId, job)
      return thaw(circleId)
    }
    const { name, ownerKey, createdAt } = standing.circle
    // Someone else was first. look() takes that up.
    if (pickMove((await readMoves(view)).filter((r) => r.newCircleId !== job.id && !rec.ignored?.includes(r.newCircleId)), ownerKey)) return

    let copy = copies.get(circleId)
    if (!copy) {
      copy = (await app.openCopy({ ...job.target, rebuildGen: 0 })).base
      copies.set(circleId, copy)
      job.target.bootstrap = hex(copy.local.key)
      await localDb.put(JOB + circleId, job)
    }
    if (!(await complete(copy.view))) {
      job.heads = {}
      for await (const { key, value } of base.system.list()) job.heads[hex(key)] = value.length
      await localDb.put(JOB + circleId, job)
      const circle = { type: 'put', key: 'circle', value: app.signCircleRow({ id: job.target.circleId, name, ownerKey, createdAt, encrypted: true, rules: 2, movedAt: Date.now(), v: 1 }) }
      const rows = await copyRows(view, { keep: new Set(job.keep), remove: job.remove, positions: app.positions(circleId) })
      await copy.append([circle, ...rows, circle])
      if (!(await complete(copy.view))) throw new Error('the copy is not complete')
      log('copied', { cid: circleId.slice(0, 8), rows: rows.length })
    }
    const target = { ...job.target, name }

    if (!job.postedAt) {
      job.postedAt = Date.now()
      await localDb.put(JOB + circleId, job)
    }
    const sealed = {}
    for (const p of job.keep) sealed[p] = seal(target, p)
    const row = signValue({
      newCircleId: job.id,
      name: name + ' (update PearCircle first)',
      invite: NO_INVITE,
      ownerKey,
      ...(me === ownerKey ? {} : { by: me }),
      postedAt: job.postedAt,
      sealed,
      heads: job.heads,
      v: 1,
    }, identity.secretKey)
    if (!(await view.get(PREFIX + job.id))) await write(circleId, { type: 'put', key: PREFIX + job.id, value: row })
    if (!(await view.get(PREFIX + job.id))) return
    log('posted', { cid: circleId.slice(0, 8) })
    await begin(circleId, row, target, copy)
  }

  const complete = async (view) => {
    const rules = (await view.get(RULES_KEY))?.value
    return !!rules && !rules.founding
  }

  // Whether to go on: one of `people` has been connected for a moment, there is
  // nobody else in the circle, or nobody came.
  function heard (circleId, people) {
    const now = Date.now()
    if (!heardAt.has(circleId)) heardAt.set(circleId, { since: now, online: null })
    const h = heardAt.get(circleId)
    h.online = app.online(people) ? h.online ?? now : null
    if (!people.length || now - h.since >= WAIT_MS || (h.online && now - h.online >= HEAR_MS)) return true
    soon(HEAR_MS / 3)
    return false
  }

  // Throw away the copy of a job that did not go on.
  async function dropJob (circleId, job) {
    const copy = copies.get(circleId)
    copies.delete(circleId)
    heardAt.delete(circleId)
    if (copy) await app.dropCopy(job.target, copy)
    await localDb.del(JOB + circleId)
  }

  // --- going along -----------------------------------------------------------

  // Whether a change of keys was posted in this circle that concerns us.
  async function look (circleId, base) {
    const rows = await readMoves(base.view)
    if (!rows.length) return
    const rec = await record(circleId)
    if (!rec) return
    const ownerKey = (await base.view.get('circle'))?.value?.ownerKey
    const row = pickMove(rows.filter((r) => !rec.ignored?.includes(r.newCircleId)), ownerKey, rec.followed)
    if (!row || row.newCircleId === rec.followed) return
    const job = await jobOf(circleId)
    if (job && job.id === row.newCircleId) return // our own, runJob goes on with it
    const have = [...live.keys()].find((id) => id !== circleId && markOf(id) === row.newCircleId)
    if (have && !rec.followed && !(await isOut(base.people, me))) {
      // circle:join saves the record last.
      return (await record(have)) ? joinUp(circleId, have, row) : undefined
    }
    const target = me in row.sealed ? unseal(row.sealed[me], identity) : null
    if (!target || !app.validTarget(target)) {
      if (await isOut(base.people, me)) {
        if (rec.followed) tellRemoved(lastOf(circleId))
      } else if (!rec.followed && !behind.has(circleId)) {
        behind.add(circleId)
        log('left-behind', { cid: circleId.slice(0, 8) })
      }
      return
    }
    if (await record(target.circleId)) return // a circle we have already is not a copy
    await begin(circleId, row, target)
  }

  // This phone came into the new circle with an invite, so there is no copy to
  // fetch. The old circle goes out of sight as after a switch.
  async function joinUp (circleId, newId, row) {
    const job = await jobOf(circleId)
    if (job) await dropJob(circleId, job)
    freeze(circleId)
    const { local } = live.get(circleId)
    const after = row.heads?.[local && hex(local.key)] ?? 0
    await app.copySettings(circleId, newId)
    await putRecords(
      { ...(await record(circleId)), followed: row.newCircleId, movedTo: newId, movedAt: Date.now() },
      { ...(await record(newId)), movedFrom: circleId, carry: app.watching ? undefined : [{ from: circleId, after }] }
    )
    putAway(circleId, newId)
    log('joined-up', { from: circleId.slice(0, 8), to: newId.slice(0, 8) })
    app.moved({ from: circleId, to: newId, name: (await live.get(newId).view.get('circle'))?.value?.name })
    again = true
  }

  function putAway (circleId, newId) {
    old.set(circleId, live.get(circleId))
    live.delete(circleId)
    next.set(circleId, newId)
    behind.delete(circleId)
    app.retire(circleId)
  }

  function tellRemoved (circleId) {
    if (told.has(circleId)) return
    told.add(circleId)
    app.removed(circleId)
  }

  // Start to switch: to the copy a row in `from` leads to, away from the circle
  // this phone uses now. That is another one if it went along with a change that
  // does not count after all.
  async function begin (from, row, target, copy = null) {
    const using = lastOf(from)
    const rec = await record(using)
    if (rec.moving) {
      const base = arriving.get(using)
      arriving.delete(using)
      if (base) await app.dropCopy({ ...rec.moving.target, rebuildGen: rec.moving.rebuildGen }, base)
    }
    const job = await jobOf(using)
    if (job && !copy) await dropJob(using, job)
    const { base, rebuildGen = 0 } = copy ? { base: copy } : await app.openCopy(target)
    const source = live.get(from) ?? old.get(from)
    const moving = {
      from,
      row: row.newCircleId,
      author: authorOf(row),
      ownerKey: row.ownerKey,
      target,
      after: row.heads?.[source.local && hex(source.local.key)] ?? 0,
      rebuildGen,
    }
    // A removal of ours that the other change does not have is done again there.
    const removeToo = copy ? undefined : (job?.remove ?? rec.removed ?? rec.removeToo)
    const records = [{ ...rec, moving, removeToo, removed: copy ? job.remove : undefined }]
    if (from === using) records[0].followed = moving.row
    else records.push({ ...(await record(from)), followed: moving.row })
    await putRecords(...records)
    copies.delete(using)
    arriving.set(using, base)
    freeze(using)
    app.joinTopic(target)
    await arrive(using)
  }

  // Switch, once all of the copy is here.
  async function arrive (using) {
    const rec = await record(using)
    const m = rec?.moving
    const base = arriving.get(using)
    if (!m || !base || !(await complete(base.view))) return
    const { target } = m
    const circle = (await base.view.get('circle')).value
    if (circle.id !== target.circleId || circle.ownerKey !== m.ownerKey) {
      // Not a copy of our circle.
      log('refused', { cid: using.slice(0, 8) })
      arriving.delete(using)
      await app.dropCopy({ ...target, rebuildGen: m.rebuildGen }, base)
      const source = m.from === using ? rec : await record(m.from)
      const put = [{ ...source, moving: undefined, followed: undefined, ignored: [...(source.ignored ?? []), m.row] }]
      if (source !== rec) put.push({ ...rec, moving: undefined })
      await putRecords(...put)
      return thaw(using)
    }
    if (await isOut(base.people, me)) return tellRemoved(using)
    const newId = target.circleId
    await app.copySettings(using, newId)
    const carry = [{ from: m.from, after: m.after }]
    if (m.from !== using) carry.push({ from: using, after: rec.copied ?? 0 })
    const at = Date.now()
    const own = b4a.equals(base.local.key, base.key)
    const records = [
      { ...rec, moving: undefined, movedTo: newId, movedAt: at },
      {
        ...target,
        role: rec.role,
        joinedAt: rec.joinedAt,
        createdAt: rec.createdAt,
        inviterPublicKey: m.author,
        movedFrom: using,
        carry: app.watching ? undefined : carry,
        rebuildGen: m.rebuildGen || undefined,
        removeToo: rec.removeToo,
        // What this phone did itself, in case another change turns out to count.
        removed: own ? rec.removed : undefined,
        copied: own ? base.local.length : undefined,
      },
    ]
    if (m.from !== using) records.push({ ...(await record(m.from)), movedTo: newId })
    await putRecords(...records)
    await localDb.del(JOB + using)
    heardAt.delete(using)
    arriving.delete(using)
    putAway(using, newId)
    next.set(m.from, newId)
    live.set(newId, base)
    await app.enter(newId, base)
    log('switched', { from: using.slice(0, 8), to: newId.slice(0, 8) })
    app.moved({ from: using, to: newId, name: circle.name })
    again = true
  }

  // Add what only this phone had: its own entries after the copy was made.
  async function carryOver (circleId, base) {
    const rec = await record(circleId)
    if (!base.writable || frozen.has(circleId)) return
    if (rec?.carry) {
      const ops = []
      for (const { from, after } of rec.carry) if (old.has(from)) ops.push(...await ownEntries(old.get(from), after))
      const list = carryOps(ops, me)
      if (!(await add(circleId, base, list))) return
      await app.writePresence(circleId)
      await putRecords({ ...(await record(circleId)), carry: undefined })
      log('carried', { cid: circleId.slice(0, 8), rows: list.length })
    }
    if (rec?.removeToo) {
      const pubkey = rec.removeToo
      const has = (await base.view.get('member:' + pubkey)) || (await base.view.get('watcher:' + pubkey))
      if (has) {
        try { await change(circleId, { remove: (await inCircle(base.people, pubkey)) ? pubkey : null }) } catch (err) { log('not-repeated', { err: err.message }) }
      }
      await putRecords({ ...(await record(circleId)), removeToo: undefined })
    }
  }

  async function ownEntries (base, after) {
    const out = []
    const core = base._makeWriterCore(base.local.key)
    try {
      await core.ready()
      for (let i = after; i < base.local.length; i++) {
        const block = await core.get(i, { wait: false })
        const bytes = block && block.node && block.node.value
        if (bytes && bytes.length) out.push(readRecord(bytes))
      }
    } finally { await core.close().catch(() => {}) }
    return out
  }

  // Runs drop() on the way, from inside a round.
  async function erase (oldId) {
    erasing++
    try { await app.forget(oldId) } finally { erasing-- }
  }

  // Who has not switched yet, and whether the old circle can go.
  async function settle (oldId, base) {
    const rec = await record(oldId)
    const to = lastOf(oldId)
    const now = live.get(to)
    if (!rec || !now) return
    const row = (await readMoves(base.view)).find((r) => r.newCircleId === rec.followed)
    const later = [now]
    for (let id = next.get(oldId); id !== to; id = next.get(id)) if (old.has(id)) later.push(old.get(id))
    const waiting = new Set()
    for (const pubkey of Object.keys(row?.sealed ?? {})) {
      if (pubkey === me || !(await inCircle(now.people, pubkey))) continue
      // Left without ever switching. They signed that themselves.
      if ((await memberState(base.people, pubkey)) === 'left') {
        if (now.writable && !frozen.has(to)) await write(to, { type: 'put', ...pick(await base.view.get('left:' + pubkey)) })
        continue
      }
      let here = false
      for (const b of later) here = here || !!(await b.view.get('lastknownCore:' + pubkey))
      if (!here) waiting.add(pubkey)
    }
    away.set(oldId, waiting)
    const busy = (await record(to))?.carry || (await range(HELD + oldId + ':')).length > 0
    const age = Date.now() - rec.movedAt
    if ((!waiting.size && !busy && age > KEEP_MIN_MS) || age > KEEP_MS) {
      await erase(oldId)
      log('erased', { cid: oldId.slice(0, 8) })
    }
  }

  // --- running ---------------------------------------------------------------

  // Look through everything once. Runs one at a time, and again if asked meanwhile.
  function check () {
    if (closed) return Promise.resolve()
    again = true
    if (!working) {
      working = (async () => {
        while (again && !closed) {
          again = false
          await round()
        }
      })().finally(() => { working = null })
    }
    return working
  }

  async function round () {
    // A repair puts another base in place.
    for (const circleId of frozen.keys()) freeze(circleId)
    const each = async (list, fn) => {
      for (const [circleId, x] of list) {
        if (ended.has(circleId)) continue
        try { await fn(circleId, x) } catch (err) { log('failed', { cid: circleId.slice(0, 8), err: err.message }) }
      }
    }
    await each([...old, ...live], look)
    await each((await range(JOB)).map(({ key, value }) => [key.slice(JOB.length), value]), runJob)
    await each([...arriving], arrive)
    await each([...live], carryOver)
    await deliver()
    await each([...old], settle)
  }

  function soon (ms = 300) {
    const at = Date.now() + ms
    if (timer && timer.at <= at) return
    if (timer) clearTimeout(timer.t)
    const t = setTimeout(() => { timer = null; check().catch(() => {}) }, ms)
    if (t.unref) t.unref()
    timer = { t, at }
  }

  // Call once at the start, with every circle in `live` or `old`.
  async function start () {
    for (const { value } of await range(RECORD)) if (value.movedTo) next.set(value.circleId, value.movedTo)
    for (const circleId of old.keys()) freeze(circleId)
    for (const { key } of await range(JOB)) freeze(key.slice(JOB.length))
    for (const circleId of [...live.keys()]) {
      const { moving } = (await record(circleId)) ?? {}
      if (!moving) continue
      freeze(circleId)
      try {
        arriving.set(circleId, (await app.openCopy({ ...moving.target, rebuildGen: moving.rebuildGen })).base)
        app.joinTopic(moving.target)
      } catch (err) { log('failed', { cid: circleId.slice(0, 8), err: err.message }) }
    }
  }

  // The circle is left, deleted or erased: forget the ones before it too.
  async function drop (circleId) {
    if (ended.has(circleId)) return
    ended.add(circleId)
    if (!erasing) await withTimeout(working ?? Promise.resolve(), READ_TIMEOUT_MS)
    try { await dropNow(circleId) } finally { ended.delete(circleId) }
  }

  async function dropNow (circleId) {
    for (const oldId of [...old.keys()]) if (oldId !== circleId && lastOf(oldId) === circleId) await erase(oldId)
    const job = await jobOf(circleId)
    if (job) await dropJob(circleId, job)
    const base = arriving.get(circleId)
    arriving.delete(circleId)
    if (base) {
      const { target, rebuildGen } = (await record(circleId)).moving
      await app.dropCopy({ ...target, rebuildGen }, base)
    }
    // A circle before this one now leads to the one after it.
    const to = next.get(circleId)
    for (const [id, after] of [...next]) {
      if (after !== circleId || !to) continue
      next.set(id, to)
      const rec = await record(id)
      if (rec) await putRecords({ ...rec, movedTo: to })
    }
    for (const { key } of await range(HELD + circleId + ':')) if (!next.has(circleId)) await localDb.del(key)
    for (const map of [frozen, next, away, heardAt, behind, told]) map.delete(circleId)
  }

  return {
    start,
    check,
    soon,
    write,
    change,
    drop,
    lastOf,
    frozen: (circleId) => frozen.has(circleId),
    behind: (circleId) => behind.has(circleId),
    // [old circleId, Set of people], for the last positions of those still there.
    awayFrom: (circleId) => [...away].filter(([oldId, people]) => people.size && lastOf(oldId) === circleId),
    // The circle to name in a notice about this person, or null for no notice.
    noticeFor: (circleId, pubkey) => (!old.has(circleId) ? circleId : away.get(circleId)?.has(pubkey) ? lastOf(circleId) : null),
    close: () => { closed = true; if (timer) clearTimeout(timer.t) },
  }
}

module.exports = { createMoves, KEEP_MS }
