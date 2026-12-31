// Who a `member:` row is from, and which one counts.
//
// Every phone signs its own row for one circle:
//   member:{pubkey}  { ..., circle: mark of the circle, updatedAt, sig }
// The first row of a newcomer may come from the member who let them in. That
// member signs it as `addedBy` (inviteRows.js).
//
//   Circles with the row `rules`   checked before it is stored (memberToStore)
//   Older circles                  everything is stored, as versions before this
//                                  one do, and checked when it is read
//                                  (shownMember). For that a phone remembers
//                                  the last row each member signed.
//
// A row that counts has `own: true` when that person signed it, and
// `restored: true` when the circle holds another one in its place.

const { signValue, verifyValue, verifyValueWithSigner } = require('./sign')
const { memberHiddenByLeft, memberHiddenByRemoved } = require('./circleFilter')
const { memberState } = require('./inviteRows')
const { markOf, RULES_KEY } = require('./moveRows')

const AHEAD_MS = 5 * 60 * 1000
const KEEP_IDS = 5
const PREFIX = 'member:'

// `prev` is the row that counts now: the new one gets a later `updatedAt`, also
// when this phone's clock was ahead before.
function signMember (row, circleId, secretKey, prev = null, now = Date.now()) {
  const { sig: _s, addedBy: _a, ...fields } = plain(row)
  return signValue({ ...fields, circle: markOf(circleId), updatedAt: Math.max(now, (prev?.own ? prev.updatedAt : 0) + 1) }, secretKey)
}

const plain = ({ own: _o, restored: _r, ...row }) => row

const signedByThem = (row, circleId) => !!row && Number.isSafeInteger(row.updatedAt) && row.circle === markOf(circleId) && verifyValue(row)

// `row` with the used invites of `other` too, or a used link would work again.
function withInvites (row, other) {
  const ids = (r) => (Array.isArray(r?.joinedBy) ? r.joinedBy : [])
  const more = ids(other).filter((id) => !ids(row).includes(id))
  return more.length ? { ...row, joinedBy: [...ids(row), ...more].slice(-KEEP_IDS) } : row
}

// Whether `row` is from a member who let this person in after they had left or
// were removed. `prior` is the row that counted until now.
async function letBackIn (view, row, prior) {
  const at = async (key, field) => (await view.get(key + row.pubkey))?.value?.[field]
  const removedAt = await at('removed:', 'ts')
  const leftAt = await at('left:', 'leftAt')
  const out = (joinedAt) => memberHiddenByRemoved(removedAt, joinedAt) || memberHiddenByLeft(leftAt, joinedAt)
  return out(prior.joinedAt) && !out(row.joinedAt)
}

const fromAnotherMember = async (view, row) => row.addedBy !== row.pubkey && verifyValueWithSigner(row, 'addedBy') && (await memberState(view, row.addedBy)) === 'in'

// What a circle with `rules` stores for this entry, or null for nothing. It looks
// only at the circle's own rows: every phone has to come to the same answer.
async function memberToStore (view, key, row, circleId) {
  if (!row || typeof row !== 'object' || key !== PREFIX + row.pubkey) return null
  const prior = (await view.get(key))?.value ?? null
  if (signedByThem(row, circleId)) {
    if (prior?.own && prior.updatedAt >= row.updatedAt) return null
    return { ...withInvites(plain(row), prior), own: true }
  }
  if (!(await fromAnotherMember(view, row))) return null
  // Someone who is in the circle keeps their row, only the used invite is added.
  if (prior && !(await letBackIn(view, row, prior))) return withInvites(prior, row)
  return plain(row)
}

// The row to show in an older circle, or null for none. `known` is the last row
// this phone has seen with that person's signature.
async function shownMember (view, key, row, known, circleId) {
  if (!row || key !== PREFIX + row.pubkey) return known ? { ...known, own: true, restored: true } : null
  if (signedByThem(row, circleId) && !(known?.updatedAt > row.updatedAt)) return { ...plain(row), own: true }
  if (!known || ((await letBackIn(view, row, known)) && (await fromAnotherMember(view, row)))) return plain(row)
  return { ...withInvites(known, row), own: true, restored: true }
}

// A circle's view for everything that shows or uses members. Rows of other kinds
// come through as they are.
//   known   Map identity -> the last row they signed, for older circles
//   me      our own identity
//   dated   a join date more than 5 minutes ahead reads as 0, so that leaving and
//           removals after it count. Not for our own row, which we write again.
function membersView (viewOf, { circleId, known, me = () => null, dated = true }) {
  const check = async (view, rules, key, row) => {
    const shown = rules ? row : await shownMember(view, key, row, known.get(key.slice(PREFIX.length)), circleId)
    return dated && shown?.joinedAt > Date.now() + AHEAD_MS && shown.pubkey !== me() ? { ...shown, joinedAt: 0 } : shown
  }
  return {
    get: async (key) => {
      const view = viewOf()
      const node = await view.get(key)
      if (!node || !key.startsWith(PREFIX)) return node
      const value = await check(view, await view.get(RULES_KEY), key, node.value)
      return value ? { ...node, value } : null
    },
    async * createReadStream (range) {
      const view = viewOf()
      const rules = await view.get(RULES_KEY)
      for await (const node of view.createReadStream(range)) {
        const value = node.key.startsWith(PREFIX) ? await check(view, rules, node.key, node.value) : node.value
        if (value || !node.key.startsWith(PREFIX)) yield { ...node, value }
      }
    },
  }
}

// --- places ------------------------------------------------------------------

// The phone that adds, changes or deletes a place signs it. Its date is always
// later than the one the place has, or the change would not count.
function signPlace (place, pubkey, secretKey, prev = null, now = Date.now()) {
  const { sig: _s, ...fields } = place
  return signValue({ ...fields, by: pubkey, createdAt: Math.max(now, (prev?.createdAt ?? 0) + 1) }, secretKey)
}

// Whether a circle with `rules` stores this place. `prior` is the one it has. The
// date is a number up to 2^52, or one more than the last: there is always a later one.
async function placeToStore (view, key, place, prior) {
  return !!place && key === 'place:' + place.id && Number.isSafeInteger(place.createdAt) &&
    (place.createdAt < 2 ** 52 || place.createdAt === prior?.createdAt + 1) &&
    verifyValueWithSigner(place, 'by') && (await memberState(view, place.by)) === 'in'
}

module.exports = { AHEAD_MS, signMember, signedByThem, plain, memberToStore, shownMember, membersView, signPlace, placeToStore }
