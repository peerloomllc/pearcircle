// New keys for a circle: what goes along, who gets the keys, and which change
// counts. src/moves.js does the work.
//
// Autobase cannot change the key of a circle, so a phone makes a copy with a
// new number and new keys. It hands them out in the old circle with a row that
// versions before this one store and otherwise ignore:
//
//   supersede:{id}  { newCircleId: the same id, invite: NO_INVITE,
//                     name, ownerKey, by?, postedAt,
//                     sealed: { identity: envelope },
//                     heads: { writer key: entries in the copy } }
//
// The id is a hash of the new circle's number (`markOf`), so a phone that came into
// the new circle with an invite can tell which old one it belongs to.
//
// Only the person an envelope is for can open it. The number and keys of the new
// circle are in there and nowhere else.

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { verifyValue } = require('./sign')
const { memberState, watcherState } = require('./inviteRows')
const { transitionIsExpired } = require('./transitionRetention')
const { tripIsExpired } = require('./tripRetention')

const PREFIX = 'supersede:'
// Not a link. Versions before this one show their "Your group moved" window for a
// row with some text here, and their Join button then does nothing.
const NO_INVITE = 'pearcircle:update'
// The capability in a member's row that says their version follows new keys.
const NEW_KEYS_CAP = 'new-keys'
// Only in the view, never an entry: { v: 2, founding? }. Entries under this name
// are dropped, so it cannot be set from outside.
const RULES_KEY = 'rules'
// What a phone wrote itself and takes along when it switches later.
const CARRY = ['place:', 'transition:', 'trip:', 'member:', 'lastSeen:', 'removed:', 'watcherRemoved:', 'hidden:']
// The rows a copy starts with.
const COPIED = ['member:', 'watcher:', 'hidden:', 'coowner:', 'seeder:', 'pseeder:', 'place:', 'transition:', 'trip:', 'presence:', 'lastSeen:']
// Rows that carry the signature of the person they are about.
const PERSONAL = ['lastSeen:', 'presence:', 'transition:', 'trip:']

const hex = (buf) => b4a.toString(buf, 'hex')

function markOf (circleId) {
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, b4a.from('pearcircle/new-keys/1' + circleId))
  return b4a.toString(out, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// --- envelopes (as in PearOffice's membership.js) ----------------------------

function x25519 (publicKey) {
  const pk = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  sodium.crypto_sign_ed25519_pk_to_curve25519(pk, publicKey)
  return pk
}

function seal (value, identityHex) {
  const m = b4a.from(JSON.stringify(value))
  const c = b4a.alloc(m.length + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(c, m, x25519(b4a.from(identityHex, 'hex')))
  return b4a.toString(c, 'base64')
}

// What is in the envelope, or null when it is not for this identity.
function unseal (envelope, identity) {
  try {
    const c = b4a.from(envelope, 'base64')
    if (c.length <= sodium.crypto_box_SEALBYTES) return null
    const sk = b4a.alloc(sodium.crypto_box_SECRETKEYBYTES)
    sodium.crypto_sign_ed25519_sk_to_curve25519(sk, identity.secretKey)
    const m = b4a.alloc(c.length - sodium.crypto_box_SEALBYTES)
    if (!sodium.crypto_box_seal_open(m, c, x25519(identity.publicKey), sk)) return null
    return JSON.parse(b4a.toString(m))
  } catch { return null }
}

// --- which change counts -----------------------------------------------------

const authorOf = (row) => row.by ?? row.ownerKey
const isMove = (row) => !!row && typeof row.newCircleId === 'string' && !!row.sealed && typeof row.sealed === 'object'

async function readMoves (view) {
  const out = []
  for await (const { value } of view.createReadStream({ gt: PREFIX, lt: PREFIX + '~' })) if (isMove(value)) out.push(value)
  return out
}

// Two people can change the keys at the same moment. Every phone picks the same
// change: one that leaves out the other's author, then the owner's, then the
// earliest. `followed` is the id of the change this phone went along with: it does
// not go back to one from someone that change left out, unless that is the owner.
function pickMove (rows, ownerKey, followed = null) {
  const leavesOut = (row, person) => !(person in row.sealed)
  // Nobody but the owner can leave out the owner.
  const valid = rows.filter((r) => authorOf(r) === ownerKey || !leavesOut(r, ownerKey))
  const mine = valid.find((r) => r.newCircleId === followed)
  const open = valid.filter((r) => r === mine || !mine || authorOf(r) === ownerKey || !leavesOut(mine, authorOf(r)))
  const standing = open.filter((r) => !open.some((o) => leavesOut(o, authorOf(r)) && !leavesOut(r, authorOf(o))))
  const rank = (r) => (authorOf(r) === ownerKey ? 0 : 1)
  return (standing.length ? standing : open).sort((a, b) => rank(a) - rank(b) || a.postedAt - b.postedAt || (a.newCircleId < b.newCircleId ? -1 : 1))[0] ?? null
}

// --- what goes along ---------------------------------------------------------

async function rows (view, prefix) {
  const out = []
  for await (const { key, value } of view.createReadStream({ gt: prefix, lt: prefix + '~' })) if (value) out.push({ key, value })
  return out
}

// Everyone who is in the circle now, also members who are hidden as inactive:
//   [{ pubkey, name, watcher, old }]  old: their version does not follow new keys
async function peopleIn (view) {
  const out = []
  for (const { key, value } of await rows(view, 'member:')) {
    if (key !== 'member:' + value.pubkey || (await memberState(view, value.pubkey)) !== 'in') continue
    out.push({ pubkey: value.pubkey, name: value.displayName, watcher: false, old: !(Array.isArray(value.caps) && value.caps.includes(NEW_KEYS_CAP)) })
  }
  for (const { key, value } of await rows(view, 'watcher:')) {
    if (key === 'watcher:' + value.pubkey && (await watcherState(view, value.pubkey)) === 'in') out.push({ pubkey: value.pubkey, name: value.label, watcher: true, old: false })
  }
  return out
}

// The rows for the new circle, between its first and its last `circle` row.
//   keep       Set of identities that stay
//   remove     who is removed, or null
//   positions  Map identity -> their latest signed position
async function copyRows (view, { keep, remove = null, positions = new Map(), now = Date.now() }) {
  const ops = []
  const put = ({ key, value }) => ops.push({ type: 'put', key, value })
  const last = (key) => key.slice(key.indexOf(':') + 1)
  const stays = (r) => keep.has(last(r.key))
  for (const r of await rows(view, 'member:')) if (stays(r)) put(r)
  for (const r of await rows(view, 'watcher:')) if (stays(r)) put(r)
  for (const r of await rows(view, 'hidden:')) if (stays(r)) put(r)
  for (const r of await rows(view, 'coowner:')) if (stays(r) && r.value.revoked !== true) put(r)
  for (const r of await rows(view, 'seeder:')) if (!remove || r.value.writer !== remove) put(r)
  for (const r of await rows(view, 'pseeder:')) if (!remove || r.value.writer !== remove) put(r)
  for (const r of await rows(view, 'place:')) put(r)
  for (const r of await rows(view, 'transition:')) if (keep.has(r.value.pubkey) && !transitionIsExpired(r.value, now)) put(r)
  for (const r of await rows(view, 'trip:')) if (keep.has(r.value.pubkey) && !tripIsExpired(r.value, now)) put(r)
  // Open invites end with the old keys. They are part of what the inviter signed,
  // so a row with some stays behind. A pause is written again by that phone.
  for (const r of await rows(view, 'presence:')) if (stays(r) && r.value.state === 'muted' && !r.value.invites) put(r)
  const fixes = new Map((await rows(view, 'lastSeen:')).map((r) => [last(r.key), r.value]))
  for (const [pubkey, fix] of positions) if (!(fixes.get(pubkey)?.ts >= fix.ts)) fixes.set(pubkey, fix)
  for (const [pubkey, value] of fixes) if (keep.has(pubkey)) put({ key: 'lastSeen:' + pubkey, value })
  return ops
}

// Whether a row of the copy may be stored. The copying phone vouches for the rest.
function copiedRowOk (key, value) {
  if (!value || typeof value !== 'object' || !COPIED.some((p) => key.startsWith(p))) return false
  if (key.startsWith('member:')) return key === 'member:' + value.pubkey
  if (key.startsWith('place:')) return key === 'place:' + value.id && Number.isSafeInteger(value.createdAt)
  if (!PERSONAL.some((p) => key.startsWith(p))) return true
  return key.includes(':' + value.pubkey) && verifyValue(value)
}

// The entries a phone takes along from what it wrote itself, the latest per row.
function carryOps (ops, me, now = Date.now()) {
  const out = new Map()
  for (const op of ops) {
    if (op?.type !== 'put' || typeof op.key !== 'string' || !CARRY.some((p) => op.key.startsWith(p))) continue
    if (/^(member|lastSeen):/.test(op.key) && op.key.slice(op.key.indexOf(':') + 1) !== me) continue
    if (op.key.startsWith('transition:') && transitionIsExpired(op.value, now)) continue
    if (op.key.startsWith('trip:') && tripIsExpired(op.value, now)) continue
    out.delete(op.key)
    out.set(op.key, op)
  }
  return [...out.values()]
}

module.exports = { PREFIX, NO_INVITE, NEW_KEYS_CAP, RULES_KEY, markOf, seal, unseal, authorOf, readMoves, pickMove, peopleIn, copyRows, copiedRowOk, carryOps, hex }
