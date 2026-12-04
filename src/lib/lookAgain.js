// Look a just-joined circle topic up again until the circle has a connected
// peer.
//
// joinCircleTopic's discovery.flushed() only waits for Hyperswarm's one lookup.
// A phone that joins right after the invite is made does that lookup before the
// inviter's announce has landed, finds no one, and Hyperswarm does not look
// again for 10 minutes (REFRESH_INTERVAL in hyperswarm lib/peer-discovery.js).
// Only a network change refreshes sooner. Same race as PearPetal PR #191 and
// peerloom-core PR #28, which measured 11 of 11 such joins stalling.
//
// Uses the topic's own discovery refresh (swarm.status(topic).refresh()), so no
// new join, topic or stored field. Stops once the circle has a connected peer,
// once the topic is left (swarm.status returns nothing) or on stop / stopAll.

// Gaps between lookups: they run 3, 10, 25, 55 and 115 s after the join.
const LOOK_AGAIN_DELAYS_MS = [3000, 7000, 15000, 30000, 60000]

// getSwarm: () => current Hyperswarm (or null). Read on every tick so a swarm
//   torn down and rebuilt (account restore) is never refreshed after destroy.
// hasPeer: (circleId) => true once the circle has a connected peer.
// delays: overridable for tests. [] turns the extra lookups off.
function createLookAgain ({ getSwarm, hasPeer, delays = LOOK_AGAIN_DELAYS_MS, mark = () => {} } = {}) {
  const timers = new Map() // circleId -> pending timeout

  function stop (circleId) {
    const t = timers.get(circleId)
    if (t) { clearTimeout(t); timers.delete(circleId) }
  }

  function stopAll () {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }

  function start (circleId, topic) {
    stop(circleId)
    const list = Array.isArray(delays) ? delays : []
    if (!list.length || !topic) return
    let i = 0
    const next = () => {
      if (i >= list.length) return
      const t = setTimeout(() => {
        if (timers.get(circleId) !== t) return
        timers.delete(circleId)
        try {
          const swarm = getSwarm && getSwarm()
          if (!swarm || swarm.destroyed || typeof swarm.status !== 'function') return
          if (hasPeer && hasPeer(circleId)) return
          const d = swarm.status(topic)
          if (!d || typeof d.refresh !== 'function') return
          mark('circle:lookup:again', { circleId, n: i })
          const p = d.refresh()
          if (p && typeof p.catch === 'function') p.catch(() => {})
        } catch { return }
        next()
      }, list[i++])
      if (t && typeof t.unref === 'function') t.unref()
      timers.set(circleId, t)
    }
    next()
  }

  return { start, stop, stopAll, pending: () => timers.size }
}

module.exports = { LOOK_AGAIN_DELAYS_MS, createLookAgain }
