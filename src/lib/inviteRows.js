// Where a circle keeps its one-person invites (src/invites.js). No new kind of
// row: versions before this one keep both as they are.
//
//   presence:{inviter}  invites: [{ id, exp, role?, off? }]   signed by the inviter
//   member:{newcomer}   joinedBy: [id, ...]                   written by whoever lets them in
//   watcher:{desktop}   joinedBy: [id, ...]                   the same for a watching computer
//
// `off` is true for a cancelled invite. An invite of someone who left or was
// removed no longer counts.

const { memberHiddenByLeft, memberHiddenByRemoved } = require('./circleFilter')
const { watcherActive } = require('./watcher')

// Ids kept per person, for someone who comes back with another link while an
// earlier one could still be open.
const KEEP_IDS = 5

async function rows (view, prefix) {
  const out = []
  for await (const { value } of view.createReadStream({ gt: prefix, lt: prefix + '~' })) if (value) out.push(value)
  return out
}

const valueOf = async (view, key) => (await view.get(key))?.value

// Whether this person is not in the circle now: never was, left or was removed.
async function memberState (view, pubkey) {
  const row = await valueOf(view, 'member:' + pubkey)
  if (!row) return 'none'
  if (memberHiddenByRemoved((await valueOf(view, 'removed:' + pubkey))?.ts, row.joinedAt)) return 'removed'
  if (memberHiddenByLeft((await valueOf(view, 'left:' + pubkey))?.leftAt, row.joinedAt)) return 'left'
  return 'in'
}

async function watcherState (view, pubkey) {
  const row = await valueOf(view, 'watcher:' + pubkey)
  if (!row) return 'none'
  return watcherActive(row.ts, (await valueOf(view, 'watcherRemoved:' + pubkey))?.ts) ? 'in' : 'removed'
}

// Every invite the circle's rows name: [{ id, expiresAt }].
async function listInvites (view) {
  const out = []
  for (const row of await rows(view, 'presence:')) {
    for (const i of Array.isArray(row.invites) ? row.invites : []) {
      if (typeof i?.id === 'string' && typeof i.exp === 'number') out.push({ id: i.id, expiresAt: i.exp })
    }
  }
  return out
}

// One invite as this copy of the circle shows it, seen by `identity` (the person
// who wants to use it, or none). Null when no row names it.
//   used        someone used it: { pubkey, name }
//   usedByThem  that was `identity`, who is still in the circle
async function lookupInvite (view, id, identity = null) {
  let found = null
  for (const row of await rows(view, 'presence:')) {
    const i = Array.isArray(row.invites) ? row.invites.find((x) => x?.id === id && typeof x.exp === 'number') : null
    if (i) { found = { ...i, by: row.pubkey }; break }
  }
  if (!found) return null
  const watch = found.role === 'watch'
  const has = (r) => Array.isArray(r.joinedBy) && r.joinedBy.includes(id)
  const users = (await rows(view, watch ? 'watcher:' : 'member:')).filter(has)
  const theirs = users.find((r) => r.pubkey === identity)
  const state = theirs ? await (watch ? watcherState : memberState)(view, identity) : null
  const used = theirs || users[0] || null
  return {
    expiresAt: found.exp,
    role: watch ? 'watch' : 'member',
    cancelled: found.off === true || state === 'removed' || (await memberState(view, found.by)) !== 'in' || (await valueOf(view, 'circle'))?.deleted === true,
    used: used ? { pubkey: used.pubkey, name: used.displayName || used.label || '' } : null,
    usedByThem: state === 'in',
    // Someone who used it and then left may come back with it.
    ...(state === 'left' ? { used: null } : {}),
  }
}

const joinedByWith = (row, id) => [...(Array.isArray(row?.joinedBy) ? row.joinedBy : []).filter((x) => x !== id), id].slice(-KEEP_IDS)

// The unsigned `member:` row for someone an invite lets in. Someone who is in the
// circle already keeps their row and join date. The join date is later than an
// earlier leave or removal, also when that phone's clock was ahead.
async function newcomerRow (view, { id, identity, name, addedBy, caps, now = Date.now() }) {
  const prev = await valueOf(view, 'member:' + identity)
  const stays = prev && (await memberState(view, identity)) === 'in'
  const removedTs = (await valueOf(view, 'removed:' + identity))?.ts || 0
  const leftTs = (await valueOf(view, 'left:' + identity))?.leftAt || 0
  const { sig: _s, own: _o, restored: _r, ...kept } = stays ? prev : {}
  return {
    pubkey: identity,
    displayName: name || prev?.displayName || identity.slice(0, 8),
    joinedAt: Math.max(now, removedTs + 1, leftTs + 1),
    caps,
    v: 1,
    ...kept,
    joinedBy: joinedByWith(prev, id),
    addedBy,
  }
}

// The unsigned `watcher:` row for a watching computer an invite lets in.
async function newWatcherRow (view, { id, identity, label, addedBy, now = Date.now() }) {
  const prev = await valueOf(view, 'watcher:' + identity)
  const removedTs = (await valueOf(view, 'watcherRemoved:' + identity))?.ts || 0
  return { pubkey: identity, label, addedBy, ts: Math.max(now, removedTs + 1, (prev?.ts || 0) + 1), joinedBy: joinedByWith(prev, id), v: 1 }
}

module.exports = { listInvites, lookupInvite, newcomerRow, newWatcherRow, memberState, watcherState }
