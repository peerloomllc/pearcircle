// A circle that was left or deleted is erased from this phone at once, except
// for this phone's own log, which ends with the goodbye. That stays until
// somebody else has it, for 7 days at most.
//
// Row `leaving:{circleId}`: { key, length, circleKey, at, waitFor, keepLog }
//   key, length  the log, and how long it is with the goodbye
//   waitFor      the people who all must have it (deleting a circle: whoever
//                hears of it erases the circle too, so they pass nothing on).
//                Without it anybody will do.
//   keepLog      another circle uses the same log, so it is not erased
const b4a = require('b4a')

const LEAVING = 'leaving:'
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const LOOK_MS = 1000
const QUIET_MS = 10000

// tearDown(circleId): erase the circle except for kept(circleId). Also called
//                     after a start, when the app may have stopped before it.
// erase(circleId, log): drop the row and erase this log (null: only the row)
function createGoodbyes ({ localDb, store, tearDown, join, leave, erase, mark = () => {}, keepMs = KEEP_MS, lookMs = LOOK_MS, quietMs = QUIET_MS, now = Date.now }) {
  const open = new Map() // circleId -> { row, core, stop }
  const short = (circleId) => circleId.slice(0, 8)

  // Once the goodbye is written. Tears the circle down.
  async function keep (circleId, value) {
    await localDb.put(LEAVING + circleId, { ...value, at: now() })
    await wait(circleId)
  }

  async function wait (circleId) {
    if (open.has(circleId)) return
    const value = (await localDb.get(LEAVING + circleId)).value
    const core = store.get({ key: b4a.from(value.key, 'hex') })
    await core.ready()
    const o = { row: value, core, stop: () => {} }
    open.set(circleId, o)
    await tearDown(circleId)
    let looking = null
    let lastSent = 0
    const left = Math.min(value.at + keepMs - now(), keepMs)
    const end = setTimeout(() => finish(circleId, 'nobody'), Math.max(0, left))
    const look = () => {
      if (!core.peers.length) { clearInterval(looking); looking = null; return }
      // Someone who joined late skips old entries, so their copy is never whole.
      // They have the goodbye and asked for nothing more in a while.
      const quiet = now() - lastSent > quietMs
      const have = core.peers.filter((p) => p.remoteContiguousLength >= value.length || (quiet && p.remoteBitfield.get(value.length - 1)))
      if (have.length) heard(circleId, have.map((p) => b4a.toString(p.remotePublicKey, 'hex')))
    }
    const online = () => { lastSent = now(); looking ??= setInterval(look, lookMs) }
    core.on('peer-add', online)
    core.on('upload', () => { lastSent = now() })
    if (core.peers.length) online()
    o.stop = () => { clearTimeout(end); clearInterval(looking) }
    join(circleId, value.circleKey)
    mark('goodbye:waiting', { circleId: short(circleId), length: value.length, waitFor: value.waitFor?.length })
  }

  function heard (circleId, people) {
    const o = open.get(circleId)
    if (!o) return
    if (!o.row.waitFor) return finish(circleId, 'heard')
    const waitFor = o.row.waitFor.filter((p) => !people.includes(p))
    if (waitFor.length === o.row.waitFor.length) return
    if (!waitFor.length) return finish(circleId, 'heard')
    o.row.waitFor = waitFor
    localDb.put(LEAVING + circleId, o.row).catch(() => {})
  }

  // Also when the circle is joined again before anybody heard it.
  async function finish (circleId, why) {
    const o = open.get(circleId)
    if (!o) return
    open.delete(circleId)
    o.stop()
    await leave(circleId, o.row.circleKey)
    const log = b4a.toString(o.core.discoveryKey, 'hex')
    await o.core.close()
    await erase(circleId, o.row.keepLog ? null : log)
    mark('goodbye:done', { circleId: short(circleId), why })
  }

  async function start () {
    const ids = []
    for await (const { key } of localDb.createReadStream({ gt: LEAVING, lt: LEAVING + '~' })) ids.push(key.slice(LEAVING.length))
    for (const circleId of ids) await wait(circleId)
  }

  // The log (discovery key) that must stay when the circle's logs are erased.
  const kept = (circleId) => { const o = open.get(circleId); return o ? b4a.toString(o.core.discoveryKey, 'hex') : null }

  async function shared (circleId) {
    const o = open.get(circleId)
    o.row.keepLog = true
    await localDb.put(LEAVING + circleId, o.row)
  }

  return { keep, start, finish, kept, shared }
}

module.exports = { createGoodbyes, LEAVING, KEEP_MS }
