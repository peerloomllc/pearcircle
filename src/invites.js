// Invites that let in one person, for a day. Copied from peerloom-core
// (src/invites.js) and fitted to PearCircle.
//
// The link holds a secret and no keys. A member's phone first writes down in the
// circle who uses the invite and only then sends the keys, so everyone with the
// keys is in the member list.
//
// The secret gives a key pair. Its public half is the invite's id: it names the
// swarm topic and the channel (`pearcircle/invite/1`) on which both sides meet,
// and it is what the circle stores (see lib/inviteRows.js).
//
//   newcomer -> member   ask      { claim }
//   member -> newcomer   welcome  { circleId, circleKey, bootstrap, encryptionKey, name, role }
//                        or no    { why }
//
// The claim is signed with the invite's key and names the newcomer. A phone's
// network key is its identity here, so the member compares that name with the
// connection the claim came over.
//
// The link also carries a hash of the circle's first key, so someone else with
// the link cannot answer first with a circle of theirs.

const Protomux = require('protomux')
const sodium = require('sodium-universal')
const c = require('compact-encoding')
const b4a = require('b4a')
const { signValue, verifyValueWithSigner } = require('./lib/sign')

const PROTOCOL = 'pearcircle/invite/1'
const CLAIM_PURPOSE = 'pearcircle/invite-claim/1'
const TOPIC_CONTEXT = 'pearcircle/invite-topic/1'
const CIRCLE_CONTEXT = 'pearcircle/invite-circle/1'
const HOST_PATHS = ['https://peerloomllc.com/circle/join', 'pear://pearcircle/join']
const LIFE_MS = 24 * 3600 * 1000
// How long after its end an invite is still answered, for someone who was
// written down but did not get the welcome.
const GRACE_MS = 3600 * 1000
// Hyperswarm looks a topic up once and then waits minutes, and a member that was
// not listening yet refuses the channel. So ask again on a short timer.
const ASK_EVERY_MS = [3000, 5000, 10000, 15000]
// Each open invite is a swarm topic of its own on every member's phone.
const MAX_OPEN = 20
const PENDING = 'invites:joining:'
const HEX_64 = /^[0-9a-f]{64}$/

const hex = (buf) => b4a.toString(buf, 'hex')
const b64 = (buf) => b4a.toString(buf, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fail = (message, code) => Object.assign(new Error(message), { code })

function hash (context, valueHex) {
  const out = b4a.allocUnsafe(32)
  sodium.crypto_generichash(out, b4a.concat([b4a.from(context), b4a.from(valueHex, 'hex')]))
  return out
}
const circleMark = (bootstrap) => b64(hash(CIRCLE_CONTEXT, bootstrap))
const topicOf = (id) => hash(TOPIC_CONTEXT, id)
const channelOf = (id) => ({ protocol: PROTOCOL, id: b4a.from(id, 'hex') })

function keyPairOf (seed) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  return { publicKey, secretKey }
}

// A new invite. Store `id` and `expiresAt` in the circle and hand out `link`.
// The link cannot be made again from what the circle stores. `v=2` sits before
// the "#" so that a version that cannot read the rest still opens its Join
// screen and says so.
function newInvite ({ bootstrap, name, role = 'member', lifeMs = LIFE_MS, now = Date.now() }) {
  const seed = b4a.alloc(32)
  sodium.randombytes_buf(seed)
  const expiresAt = now + lifeMs
  const values = ['i=' + b64(seed), 'g=' + circleMark(bootstrap), 'n=' + encodeURIComponent(name), 'e=' + expiresAt]
  if (role === 'watch') values.push('r=watch')
  return { id: hex(keyPairOf(seed).publicKey), expiresAt, link: HOST_PATHS[0] + '?v=2#' + values.join('&') }
}

// What a link says, or null when it is not one of these (an older link, or none).
// The join page passes the values on behind "?".
function readInvite (link) {
  if (typeof link !== 'string') return null
  const text = link.trim()
  if (!HOST_PATHS.some((p) => new RegExp('^/?[?#]').test(text.slice(p.length)) && text.startsWith(p))) return null
  try {
    const values = {}
    for (const part of text.slice(text.search(/[?#]/) + 1).split(/[&#]/)) {
      const eq = part.indexOf('=')
      if (eq > 0) values[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1))
    }
    const { i, g, n, e, r } = values
    if (!/^[\w-]{43}$/.test(i) || !/^[\w-]{43}$/.test(g) || !/^\d{1,15}$/.test(e)) return null
    const keyPair = keyPairOf(b4a.from(i.replace(/-/g, '+').replace(/_/g, '/') + '=', 'base64'))
    return { id: hex(keyPair.publicKey), keyPair, circle: g, name: (n || '').slice(0, 64), expiresAt: Number(e), role: r === 'watch' ? 'watch' : 'member' }
  } catch { return null }
}

// The claim in an `ask`, or null when anything about it is wrong.
function readClaim (msg, id, remoteKey) {
  const claim = msg.claim
  if (!claim || claim.purpose !== CLAIM_PURPOSE || claim.invite !== id) return null
  if (!remoteKey || claim.identity !== hex(remoteKey) || !verifyValueWithSigner(claim, 'invite')) return null
  return { identity: claim.identity, name: typeof claim.name === 'string' ? claim.name.trim().slice(0, 64) : '' }
}

// How the circle stores invites is up to the caller:
//   active() -> [{ id, circleId, expiresAt }]
//     The invites this phone can answer. Keep used and cancelled ones until they
//     end, so people are told why.
//   lookup(circleId, id, identity) -> { expiresAt, cancelled, used, usedByThem, role } | null
//     Read from this phone's own copy of the circle.
//   admit(circleId, id, { identity, name }, role)
//     Append who uses the invite. After it, lookup must show it.
//   keysOf(circleId) -> { circleKey, bootstrap, encryptionKey, name }
//   enter({ circleId, circleKey, bootstrap, encryptionKey, name, role, inviter }, conn)
//     Join the circle with the keys that came back.
//
// onJoined({ id, circleId, name }) and onProgress({ id, why }) are for the
// newcomer's screen. why: 'unknown' (that phone has not seen the invite yet),
// 'cannot' (it cannot let people in), 'used', 'cancelled', 'ended', 'wrong-circle'
// or 'failed'.
function createInvites ({ identity, swarm, localDb, myName, active, lookup, admit, keysOf, enter, onWelcomed = () => {}, onJoined = () => {}, onProgress = () => {}, askEvery = ASK_EVERY_MS, now = () => Date.now(), log = () => {} }) {
  const conns = new Map() // mux -> connection
  const open = new Map() // id -> circleId, the invites this phone answers
  const joins = new Map() // id -> a join of our own that is under way
  const answering = new Map() // id -> the answer being worked on
  let refreshing = null
  let refreshAgain = false
  let timer = null
  let closed = false

  // --- connections -----------------------------------------------------------

  function onConnection (conn) {
    const mux = Protomux.from(conn)
    conns.set(mux, conn)
    conn.on('close', () => conns.delete(mux))
    for (const id of open.keys()) listen(mux, id)
    for (const id of joins.keys()) openChannel(mux, id)
  }

  function listen (mux, id) { mux.pair(channelOf(id), () => openChannel(mux, id)) }

  function openChannel (mux, id) {
    const ch = mux.createChannel({
      ...channelOf(id),
      onopen: () => ask(ch, id),
      onclose: () => { const j = joins.get(id); if (j) j.channels.delete(ch) },
    })
    if (!ch) return
    ch.msg = ch.addMessage({
      encoding: c.json,
      onmessage: (msg) => { onMessage(ch, mux, id, msg).catch((e) => log('failed', { err: e.message })) },
    })
    ch.open()
  }

  async function onMessage (ch, mux, id, msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.t === 'ask') {
      // One at a time per invite, or two people asking at once both get in.
      const turn = (answering.get(id) || Promise.resolve()).then(() => answer(id, mux, msg))
      const settled = turn.catch(() => {}).then(() => { if (answering.get(id) === settled) answering.delete(id) })
      answering.set(id, settled)
      const reply = await turn
      if (reply && !ch.closed) ch.msg.send(reply)
    } else if (msg.t === 'welcome') await welcomed(id, mux, msg)
    else if (msg.t === 'no') refused(id, msg.why)
  }

  // --- member side -----------------------------------------------------------

  async function answer (id, mux, msg) {
    const circleId = open.get(id)
    if (!circleId || closed) return null
    const no = (why) => ({ t: 'no', why })
    const claim = readClaim(msg, id, mux.stream.remotePublicKey)
    if (!claim) return null
    const keys = await keysOf(circleId)
    if (!keys) return no('cannot')
    let invite = await lookup(circleId, id, claim.identity)
    if (!invite) return no('unknown')
    if (invite.cancelled) return no('cancelled')
    if (invite.used && !invite.usedByThem) return no('used')
    if (!invite.usedByThem) {
      if (now() > invite.expiresAt) return no('ended')
      if (!(await admit(circleId, id, claim, invite.role))) return no('cannot')
      // Only what our own copy of the circle says counts.
      invite = await lookup(circleId, id, claim.identity)
      if (!invite || !invite.usedByThem) return no('cannot')
    }
    log('used', { id: id.slice(0, 8) })
    onWelcomed(circleId, conns.get(mux))
    return { t: 'welcome', circleId, ...keys, role: invite.role }
  }

  // Answer the invites that are open now, and stop with those that ended.
  function refresh () {
    if (closed) return Promise.resolve()
    if (refreshing) { refreshAgain = true; return refreshing }
    refreshing = (async () => {
      do { refreshAgain = false; await sweep() } while (refreshAgain && !closed)
    })().finally(() => { refreshing = null })
    return refreshing
  }

  async function sweep () {
    const end = (i) => i.expiresAt + GRACE_MS
    const list = (await active()).filter((i) => HEX_64.test(i.id) && end(i) > now())
      .sort((a, b) => b.expiresAt - a.expiresAt).slice(0, MAX_OPEN)
    if (closed) return
    const ids = new Set(list.map((i) => i.id))
    for (const id of [...open.keys()]) {
      if (ids.has(id)) continue
      open.delete(id)
      for (const mux of conns.keys()) mux.unpair(channelOf(id))
      leave(id)
    }
    for (const { id, circleId } of list) {
      if (open.has(id)) continue
      open.set(id, circleId)
      swarm.join(topicOf(id), { server: true, client: false })
      for (const mux of conns.keys()) listen(mux, id)
    }
    clearTimeout(timer)
    if (!list.length) return
    timer = setTimeout(() => { refresh().catch((e) => log('failed', { err: e.message })) }, Math.max(1000, Math.min(...list.map(end)) - now()))
    if (timer.unref) timer.unref()
  }

  function leave (id) { Promise.resolve(swarm.leave(topicOf(id))).catch(() => {}) }

  // --- newcomer side ---------------------------------------------------------

  // Use a link that readInvite could read. The join carries on until a member
  // answers or the invite ends, also after a restart.
  async function join (link) {
    const invite = readInvite(link)
    if (!invite) throw fail('This link cannot be read', 'BAD_LINK')
    if (joins.has(invite.id)) return invite
    if (now() > invite.expiresAt) throw fail('This link has ended. Ask for a new one.', 'INVITE_ENDED')
    await localDb.put(PENDING + invite.id, { link })
    begin(invite)
    return invite
  }

  function begin (invite) {
    const { id } = invite
    if (closed || joins.has(id)) return
    const j = { invite, channels: new Set(), why: null, busy: false, timer: null }
    joins.set(id, j)
    const discovery = swarm.join(topicOf(id), { server: false, client: true })
    for (const mux of conns.keys()) openChannel(mux, id)
    let n = 0
    const later = () => {
      j.timer = setTimeout(again, askEvery[Math.min(n++, askEvery.length - 1)])
      if (j.timer.unref) j.timer.unref()
    }
    const again = () => {
      if (joins.get(id) !== j) return
      if (now() > invite.expiresAt + GRACE_MS) {
        refused(id, 'ended')
        cancel(id).catch(() => {})
        return
      }
      if (discovery && discovery.refresh) discovery.refresh({ server: false, client: true }).catch(() => {})
      for (const ch of j.channels) ask(ch, id)
      for (const mux of conns.keys()) openChannel(mux, id)
      later()
    }
    later()
  }

  function ask (ch, id) {
    const j = joins.get(id)
    if (!j) return
    j.channels.add(ch)
    if (j.busy) return
    myName(j.invite.role).then((name) => {
      if (ch.closed || joins.get(id) !== j) return
      const claim = { purpose: CLAIM_PURPOSE, invite: id, identity: hex(identity.publicKey), name }
      ch.msg.send({ t: 'ask', claim: signValue(claim, j.invite.keyPair.secretKey) })
    }).catch((e) => log('failed', { err: e.message }))
  }

  async function welcomed (id, mux, msg) {
    const j = joins.get(id)
    if (!j || j.busy) return
    if (!HEX_64.test(msg.bootstrap) || circleMark(msg.bootstrap) !== j.invite.circle) return refused(id, 'wrong-circle')
    j.busy = true
    try {
      const { circleId, circleKey, encryptionKey, bootstrap, name, role } = msg
      await enter({ circleId, circleKey, encryptionKey, bootstrap, name, role, inviter: hex(mux.stream.remotePublicKey) }, conns.get(mux))
      await cancel(id)
      onJoined({ id, circleId, name })
    } catch (e) {
      log('enter-failed', { err: e.message })
      j.busy = false
      refused(id, 'failed')
    } finally { j.busy = false }
  }

  function refused (id, why) {
    const j = joins.get(id)
    if (!j || j.busy || j.why === why || typeof why !== 'string') return
    j.why = why
    onProgress({ id, why })
  }

  // Stop using a link.
  async function cancel (id) {
    const j = joins.get(id)
    joins.delete(id)
    if (j) {
      clearTimeout(j.timer)
      for (const ch of j.channels) ch.close()
      leave(id)
    }
    await localDb.del(PENDING + id)
  }

  const pending = () => [...joins].map(([id, j]) => ({ id, name: j.invite.name, expiresAt: j.invite.expiresAt, why: j.why }))

  // Call once, after the circles are mounted.
  async function start () {
    const stored = []
    for await (const row of localDb.createReadStream({ gt: PENDING, lt: PENDING + '~' })) stored.push(row)
    for (const { key, value } of stored) {
      const invite = readInvite(value.link)
      if (invite && now() <= invite.expiresAt + GRACE_MS) begin(invite)
      else await localDb.del(key)
    }
    await refresh()
  }

  function close () {
    closed = true
    clearTimeout(timer)
    for (const j of joins.values()) clearTimeout(j.timer)
  }

  return { start, onConnection, refresh, join, cancel, pending, close }
}

module.exports = { createInvites, newInvite, readInvite, circleMark, LIFE_MS, GRACE_MS, PROTOCOL }
