// Trip detection state machine.
//
// Driven by the speed and (lat, lon, ts) on every location:update.
// State machine with four phases:
//
//   idle      - no trip in progress
//   arming    - sustained-motion candidate; waits TRIP_ARMING_DURATION_MS
//               before promoting to a real trip. Throws away brief
//               speed spikes (red light to a sprint and back).
//   active    - trip in progress; every location:update extends the
//               polyline.
//   cooldown  - was active, speed has dropped below threshold. If
//               motion resumes within TRIP_COOLDOWN_DURATION_MS we
//               stay on the same trip (red light, gas station, brief
//               stop). If the cooldown elapses we finalize the trip.
//
// Trips below TRIP_MIN_DURATION_MS or TRIP_MIN_DISTANCE_M are discarded
// at finalize time. Trips that crash (worklet restart mid-active) lose
// their in-flight polyline; that's acceptable for the v1 slice -- the
// state lives only in memory and isn't worth a checkpoint to disk on
// every update. Slice 2 (the history UI) can revisit if it matters.

const { haversineMeters } = require('./geofence')

const TRIP_START_THRESHOLD_MPS = 4         // walking-fast threshold; same as motion's driving cutoff
const TRIP_ARMING_DURATION_MS = 30_000     // sustain motion this long before counting as a trip
const TRIP_COOLDOWN_DURATION_MS = 5 * 60_000 // default: tolerate this much idle mid-trip before ending
// The stop lengths a person can pick in Settings (GitHub #291: a drink stop or a
// long red light split one drive into several trips at 5 minutes).
const TRIP_COOLDOWN_CHOICES_MS = [5, 15, 30, 60].map((m) => m * 60_000)

// The idle window to use: the caller's choice when it is one we offer, else the
// default. Keeps a bad stored value from ending trips instantly or never.
function cooldownMsOf (opts) {
  const ms = opts && opts.cooldownMs
  return TRIP_COOLDOWN_CHOICES_MS.includes(ms) ? ms : TRIP_COOLDOWN_DURATION_MS
}
const TRIP_MIN_DURATION_MS = 60_000        // discard trips shorter than 1 minute
const SHARED_ROUTE_TOLERANCE_M = 10            // shared routes keep every point more than 10 m off the line
const TRIP_MIN_DISTANCE_M = 100            // discard trips shorter than 100m

function newTripState () {
  return {
    phase: 'idle',
    armingStartTs: null,
    startTs: null,
    polyline: [],
    cooldownStartTs: null,
    maxSpeedMps: 0,
  }
}

// A speed reading we can actually act on. Rejects null/undefined (native sends
// null when CLLocation reported its -1 unknown sentinel), non-finite values and
// any leftover negative. "Unknown" is NOT "stopped" -- see stepTrip.
function isKnownSpeed (speed) {
  return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0
}

// Returns the higher of the running max and a candidate speed, ignoring
// non-finite, negative, and CLLocation's -1 unknown-speed sentinel.
function bumpMaxSpeed (current, candidate) {
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 0) return current
  return candidate > current ? candidate : current
}

// Extend the polyline if the new point is meaningfully different from
// the last one. Sub-meter additions are GPS noise and would inflate the
// distance estimate without adding anything visual.
function appendPoint (polyline, lat, lon, ts) {
  const last = polyline.length > 0 ? polyline[polyline.length - 1] : null
  if (last && haversineMeters(last[0], last[1], lat, lon) < 1) return polyline
  return polyline.concat([[lat, lon, ts]])
}

function polylineDistanceMeters (polyline) {
  let total = 0
  for (let i = 1; i < polyline.length; i++) {
    total += haversineMeters(
      polyline[i - 1][0], polyline[i - 1][1],
      polyline[i][0], polyline[i][1],
    )
  }
  return total
}

// Pure step function: takes current state + new location point,
// returns { state, completed }. `completed` is the finalized trip
// record when this step caused the trip to end (caller persists it),
// otherwise null. State is freshly returned each call so callers can
// freely overwrite their stored reference.
function stepTrip (state, { lat, lon, ts, speed }, opts) {
  if (typeof lat !== 'number' || typeof lon !== 'number' || typeof ts !== 'number') {
    return { state, completed: null }
  }
  // A fix with no usable speed carries NO information about whether the drive
  // is still going, so it must not move the machine at all. CLLocation reports
  // -1 for unknown, and the cached/coarse fix iOS delivers on an SLC relaunch
  // is exactly that; the old code read it as "stopped" and reset a rehydrated
  // arming trip on the first fix after every mid-drive kill (device trace
  // 2026-07-21). A REAL measured stop still demotes normally.
  if (!isKnownSpeed(speed)) return { state, completed: null }
  // Ignore a fix that does not advance time. A cached fix carries its original
  // (older) CLLocation timestamp, and every arming / cooldown decision below is
  // a ts subtraction, so letting the clock run backwards silently corrupts the
  // windows. Ordered replays (replayTrip) are unaffected.
  const last = lastActivityTs(state)
  if (last != null && ts <= last) return { state, completed: null }
  const moving = speed >= TRIP_START_THRESHOLD_MPS

  switch (state.phase) {
    case 'idle': {
      if (!moving) return { state, completed: null }
      return {
        state: {
          phase: 'arming',
          armingStartTs: ts,
          startTs: null,
          polyline: [[lat, lon, ts]],
          cooldownStartTs: null,
          maxSpeedMps: bumpMaxSpeed(0, speed),
        },
        completed: null,
      }
    }
    case 'arming': {
      if (!moving) {
        // Speed dropped before the arming window elapsed -- not a trip.
        return { state: newTripState(), completed: null }
      }
      const polyline = appendPoint(state.polyline, lat, lon, ts)
      const maxSpeedMps = bumpMaxSpeed(state.maxSpeedMps, speed)
      if (ts - state.armingStartTs >= TRIP_ARMING_DURATION_MS) {
        return {
          state: { ...state, phase: 'active', startTs: state.armingStartTs, polyline, maxSpeedMps },
          completed: null,
        }
      }
      return { state: { ...state, polyline, maxSpeedMps }, completed: null }
    }
    case 'active': {
      const polyline = appendPoint(state.polyline, lat, lon, ts)
      const maxSpeedMps = bumpMaxSpeed(state.maxSpeedMps, speed)
      if (!moving) {
        return {
          state: { ...state, phase: 'cooldown', cooldownStartTs: ts, polyline, maxSpeedMps },
          completed: null,
        }
      }
      return { state: { ...state, polyline, maxSpeedMps }, completed: null }
    }
    case 'cooldown': {
      if (moving) {
        // Brief stop is over; resume the same trip and keep extending
        // the polyline from the new point.
        const polyline = appendPoint(state.polyline, lat, lon, ts)
        const maxSpeedMps = bumpMaxSpeed(state.maxSpeedMps, speed)
        return {
          state: { ...state, phase: 'active', cooldownStartTs: null, polyline, maxSpeedMps },
          completed: null,
        }
      }
      if (ts - state.cooldownStartTs >= cooldownMsOf(opts)) {
        const endTs = state.cooldownStartTs
        const distanceMeters = polylineDistanceMeters(state.polyline)
        const durationMs = endTs - state.startTs
        if (durationMs < TRIP_MIN_DURATION_MS || distanceMeters < TRIP_MIN_DISTANCE_M) {
          return { state: newTripState(), completed: null }
        }
        return {
          state: newTripState(),
          completed: {
            startTs: state.startTs,
            endTs,
            polyline: state.polyline,
            distanceMeters,
            durationMs,
            maxSpeedMps: state.maxSpeedMps,
          },
        }
      }
      // Still in cooldown; user is stopped, don't extend the polyline.
      // Speed is below threshold so maxSpeedMps doesn't move.
      return { state, completed: null }
    }
  }
  return { state, completed: null }
}

// The ts of the most recent activity in an in-flight trip: the last point
// added to the polyline, falling back to the arming/start anchor. Used to tell
// a trip that is still accumulating across background wakes from one whose drive
// actually ended while the worklet was suspended.
function lastActivityTs (state) {
  if (state.polyline && state.polyline.length > 0) {
    return state.polyline[state.polyline.length - 1][2]
  }
  return state.cooldownStartTs ?? state.startTs ?? state.armingStartTs ?? null
}

// Replay a batch of fixes (ORDERED BY ts) through stepTrip, starting from
// `state`. Returns the final state and every trip completed during the batch.
// Pure and ts-driven, so replaying the native durable fix log reconstructs the
// exact same trip(s) the live path would have, across worklet lifetimes. The
// caller persists each completed trip and checkpoints the returned state.
function replayTrip (state, fixes, opts) {
  const completed = []
  for (const fix of fixes) {
    const r = stepTrip(state, fix, opts)
    state = r.state
    if (r.completed) completed.push(r.completed)
  }
  return { state, completed }
}

// Finalize (or discard) an in-flight trip whose drive has clearly ended while
// the worklet was suspended -- the drain saw no further fixes, so stepTrip's
// arrival-triggered cooldown-elapse never fired. If the last activity is at
// least a cooldown-window behind `nowTs`, apply the SAME finalize decision the
// cooldown-elapse branch of stepTrip would (min duration/distance -> a trip or a
// discard); otherwise the trip is still live and is returned untouched so it can
// keep accumulating on the next wake. This is what lets a trip that spans
// several disjoint background wakes actually finalize on a later one, rather
// than waiting for a coincidental post-cooldown fix to arrive.
function settleStaleTrip (state, nowTs, opts) {
  const last = lastActivityTs(state)
  if (last == null || nowTs - last < cooldownMsOf(opts)) {
    return { state, completed: null }
  }
  // Arming never promoted to a real trip: just reset.
  if (state.phase === 'arming' || state.phase === 'idle') {
    return { state: newTripState(), completed: null }
  }
  // active or cooldown: the drive is over. End at the cooldown anchor for a
  // trip already coasting, else at the last real point we captured.
  const endTs = state.phase === 'cooldown' ? state.cooldownStartTs : last
  const distanceMeters = polylineDistanceMeters(state.polyline)
  const durationMs = endTs - state.startTs
  if (durationMs < TRIP_MIN_DURATION_MS || distanceMeters < TRIP_MIN_DISTANCE_M) {
    return { state: newTripState(), completed: null }
  }
  return {
    state: newTripState(),
    completed: {
      startTs: state.startTs,
      endTs,
      polyline: state.polyline,
      distanceMeters,
      durationMs,
      maxSpeedMps: state.maxSpeedMps,
    },
  }
}

// The route stored with a SHARED trip (proposals/2026-12-02-smaller-shared-trips.md).
// Every shared trip stays in each member's append-only store forever, so the
// route is thinned before it is signed: Douglas-Peucker drops every point that
// lies within toleranceMeters of the line between the points kept around it,
// then lat/lon are rounded to 5 decimals (about 1 m). First and last points are
// always kept and the [lat, lon, ts] shape is unchanged, so older app versions
// read the result as before. Distances are measured on a flat projection around
// the route's first point, which is accurate to well under a metre at trip scale.
const ROUTE_DECIMALS = 1e5

function simplifyRoute (polyline, toleranceMeters) {
  if (!Array.isArray(polyline)) return polyline
  const pts = polyline.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
  const round = (p) => [Math.round(p[0] * ROUTE_DECIMALS) / ROUTE_DECIMALS, Math.round(p[1] * ROUTE_DECIMALS) / ROUTE_DECIMALS, ...p.slice(2)]
  if (pts.length <= 2) return pts.map(round)
  const mPerDegLat = 111320
  const mPerDegLon = mPerDegLat * Math.cos(pts[0][0] * Math.PI / 180)
  const xy = pts.map((p) => [(p[1] - pts[0][1]) * mPerDegLon, (p[0] - pts[0][0]) * mPerDegLat])
  const offLine = (k, i, j) => {
    const [px, py] = xy[k]; const [ax, ay] = xy[i]; const [bx, by] = xy[j]
    const dx = bx - ax; const dy = by - ay; const len2 = dx * dx + dy * dy
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
    t = Math.max(0, Math.min(1, t))
    return Math.hypot(px - ax - t * dx, py - ay - t * dy)
  }
  const keep = new Uint8Array(pts.length)
  keep[0] = 1
  keep[pts.length - 1] = 1
  const stack = [[0, pts.length - 1]]
  while (stack.length > 0) {
    const [i, j] = stack.pop()
    let far = -1
    let farD = 0
    for (let k = i + 1; k < j; k++) {
      const d = offLine(k, i, j)
      if (d > farD) { farD = d; far = k }
    }
    if (farD > toleranceMeters) {
      keep[far] = 1
      stack.push([i, far], [far, j])
    }
  }
  return pts.filter((_, k) => keep[k]).map(round)
}

module.exports = {
  simplifyRoute,
  newTripState,
  stepTrip,
  replayTrip,
  settleStaleTrip,
  lastActivityTs,
  isKnownSpeed,
  polylineDistanceMeters,
  TRIP_START_THRESHOLD_MPS,
  TRIP_ARMING_DURATION_MS,
  TRIP_COOLDOWN_DURATION_MS,
  TRIP_COOLDOWN_CHOICES_MS,
  SHARED_ROUTE_TOLERANCE_M,
  TRIP_MIN_DURATION_MS,
  TRIP_MIN_DISTANCE_M,
}
