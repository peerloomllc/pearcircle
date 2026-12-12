// Tests for the pure pieces of trip replication (proposal 2026-05-10):
// apply-branch decision, sharing-gate predicate, view-layer dedup.

const {
  padTripStartTs,
  tripApplyDecision,
  shouldReplicateTrip,
  mergeTripStreams,
} = require('../src/lib/tripWire')
const { generateKeypair } = require('../src/identity')
const { signValue } = require('../src/lib/sign')
const b4a = require('b4a')

const kp = generateKeypair()
const pub = b4a.toString(kp.publicKey, 'hex')

function buildTrip (overrides = {}) {
  const base = {
    pubkey: pub,
    startTs: 1715000000000,
    endTs: 1715000600000,
    polyline: [[40.0, -73.0], [40.001, -73.001]],
    distanceMeters: 150,
    durationMs: 600000,
    maxSpeedMps: 1.2,
    v: 1,
  }
  return signValue({ ...base, ...overrides }, kp.secretKey)
}

function buildTombstone (overrides = {}) {
  const base = {
    pubkey: pub,
    startTs: 1715000000000,
    deleted: true,
    deletedAt: 1715000700000,
    v: 1,
  }
  return signValue({ ...base, ...overrides }, kp.secretKey)
}

function keyFor (pubkey, startTs) {
  return 'trip:' + pubkey + ':' + padTripStartTs(startTs)
}

const verifyValue = require('../src/lib/sign').verifyValue

describe('padTripStartTs', () => {
  test('pads ms to 13 digits for chronological prefix scans', () => {
    expect(padTripStartTs(1)).toBe('0000000000001')
    expect(padTripStartTs(1715000000000)).toBe('1715000000000')
  })
})

describe('tripApplyDecision (apply-branch rules)', () => {
  test('accepts well-formed signed original with no existing row', () => {
    const trip = buildTrip()
    const decision = tripApplyDecision(keyFor(pub, trip.startTs), trip, null, verifyValue)
    expect(decision).toBe('accept')
  })

  test('rejects when the signature does not verify', () => {
    const trip = buildTrip()
    const tampered = { ...trip, distanceMeters: 99999 }  // distanceMeters not in canonical, wait it is. Tamper polyline.
    const tampered2 = { ...trip, polyline: [[1, 1]] }
    expect(tripApplyDecision(keyFor(pub, trip.startTs), tampered2, null, verifyValue)).toBe('reject')
  })

  test('rejects when the key pubkey does not match the value pubkey', () => {
    const trip = buildTrip()
    const wrongKey = 'trip:' + 'deadbeef'.repeat(8) + ':' + padTripStartTs(trip.startTs)
    expect(tripApplyDecision(wrongKey, trip, null, verifyValue)).toBe('reject')
  })

  test('rejects when the key startTs does not match the value startTs', () => {
    const trip = buildTrip()
    const wrongTsKey = 'trip:' + pub + ':' + padTripStartTs(trip.startTs + 1)
    expect(tripApplyDecision(wrongTsKey, trip, null, verifyValue)).toBe('reject')
  })

  test('rejects when startTs is more than 5 min in the future', () => {
    const farFuture = Date.now() + 6 * 60 * 1000
    const trip = buildTrip({ startTs: farFuture })
    expect(tripApplyDecision(keyFor(pub, farFuture), trip, null, verifyValue)).toBe('reject')
  })

  test('rejects when value is missing required fields', () => {
    expect(tripApplyDecision(keyFor(pub, 1715000000000), null, null, verifyValue)).toBe('reject')
    expect(tripApplyDecision(keyFor(pub, 1715000000000), {}, null, verifyValue)).toBe('reject')
    expect(tripApplyDecision(
      keyFor(pub, 1715000000000),
      { pubkey: pub, v: 1 },
      null,
      verifyValue,
    )).toBe('reject')
  })

  test('rejects key that does not start with trip:', () => {
    const trip = buildTrip()
    expect(tripApplyDecision('lastSeen:' + pub, trip, null, verifyValue)).toBe('reject')
  })

  test('rejects malformed key (no colon after trip:)', () => {
    const trip = buildTrip()
    expect(tripApplyDecision('trip:', trip, null, verifyValue)).toBe('reject')
    expect(tripApplyDecision('trip:nokey', trip, null, verifyValue)).toBe('reject')
  })

  test('rejects overwrite of an existing original by another original (no edit)', () => {
    const original = buildTrip()
    const newOriginal = buildTrip({ distanceMeters: 200 })
    const existing = { value: original }
    expect(tripApplyDecision(keyFor(pub, original.startTs), newOriginal, existing, verifyValue)).toBe('reject')
  })

  test('accepts a delete tombstone over an existing original', () => {
    const original = buildTrip()
    const tombstone = buildTombstone({ startTs: original.startTs })
    const existing = { value: original }
    expect(tripApplyDecision(keyFor(pub, original.startTs), tombstone, existing, verifyValue)).toBe('accept')
  })

  test('rejects any write over an existing tombstone (no resurrection)', () => {
    const tombstone = buildTombstone()
    const existing = { value: tombstone }
    const tryResurrect = buildTrip()
    expect(tripApplyDecision(keyFor(pub, tryResurrect.startTs), tryResurrect, existing, verifyValue)).toBe('reject')
    const anotherTombstone = buildTombstone({ deletedAt: 1715000800000 })
    expect(tripApplyDecision(keyFor(pub, anotherTombstone.startTs), anotherTombstone, existing, verifyValue)).toBe('reject')
  })

  test('accepts tombstone arriving before original (delete wins for offline-peer order)', () => {
    const tombstone = buildTombstone()
    // No existing row yet — tombstone is the first write to land.
    expect(tripApplyDecision(keyFor(pub, tombstone.startTs), tombstone, null, verifyValue)).toBe('accept')
    // Then the original tries to land; rejected by the no-resurrection rule
    // once the tombstone is in place (asserted in the prior test).
  })
})

describe('shouldReplicateTrip (sharing-gate predicate)', () => {
  test('false when sharing row is absent (default-off / opt-in)', () => {
    expect(shouldReplicateTrip(null)).toBe(false)
    expect(shouldReplicateTrip(undefined)).toBe(false)
  })

  test('false when row.value is missing or enabled is not strictly true', () => {
    expect(shouldReplicateTrip({})).toBe(false)
    expect(shouldReplicateTrip({ value: null })).toBe(false)
    expect(shouldReplicateTrip({ value: {} })).toBe(false)
    expect(shouldReplicateTrip({ value: { enabled: false } })).toBe(false)
    expect(shouldReplicateTrip({ value: { enabled: 'true' } })).toBe(false)
    expect(shouldReplicateTrip({ value: { enabled: 1 } })).toBe(false)
  })

  test('true only when enabled === true (explicit opt-in)', () => {
    expect(shouldReplicateTrip({ value: { enabled: true } })).toBe(true)
    expect(shouldReplicateTrip({ value: { enabled: true, enabledAt: 123 } })).toBe(true)
  })
})

describe('mergeTripStreams (view-layer dedup by startTs)', () => {
  const a = pub
  const b = 'deadbeef'.repeat(8)

  test('returns empty when no streams', () => {
    expect(mergeTripStreams({})).toEqual([])
    expect(mergeTripStreams({ localTrips: [], circleTrips: [] })).toEqual([])
  })

  test('local-only trips pass through, sorted by startTs desc', () => {
    const t1 = { pubkey: a, startTs: 1000 }
    const t2 = { pubkey: a, startTs: 2000 }
    const merged = mergeTripStreams({ localTrips: [t1, t2] })
    expect(merged.map(t => t.startTs)).toEqual([2000, 1000])
  })

  test('same trip in two circles surfaces once', () => {
    const t = { pubkey: a, startTs: 1000 }
    const merged = mergeTripStreams({
      circleTrips: [[t], [t]],
    })
    expect(merged.length).toBe(1)
    expect(merged[0].startTs).toBe(1000)
  })

  test('distinct trips with same pubkey but different startTs are not deduped', () => {
    const t1 = { pubkey: a, startTs: 1000 }
    const t2 = { pubkey: a, startTs: 2000 }
    const merged = mergeTripStreams({ circleTrips: [[t1, t2]] })
    expect(merged.map(t => t.startTs)).toEqual([2000, 1000])
  })

  test('limit keeps only the newest N after sort', () => {
    const trips = [1000, 4000, 2000, 5000, 3000].map((startTs) => ({ pubkey: a, startTs }))
    const merged = mergeTripStreams({ localTrips: trips, limit: 3 })
    expect(merged.map(t => t.startTs)).toEqual([5000, 4000, 3000])
  })

  test('limit undefined or non-positive means no cap', () => {
    const trips = [1000, 2000, 3000].map((startTs) => ({ pubkey: a, startTs }))
    expect(mergeTripStreams({ localTrips: trips }).length).toBe(3)
    expect(mergeTripStreams({ localTrips: trips, limit: 0 }).length).toBe(3)
  })

  test('any tombstone wins: deleted in circle A hides the trip even if circle B still has the original', () => {
    const original = { pubkey: a, startTs: 1000 }
    const tombstone = { pubkey: a, startTs: 1000, deleted: true }
    const merged = mergeTripStreams({
      circleTrips: [[original], [tombstone]],
    })
    expect(merged).toEqual([])
  })

  test('tombstone in any circle hides the local copy too', () => {
    const localCopy = { pubkey: a, startTs: 1000 }
    const tombstone = { pubkey: a, startTs: 1000, deleted: true }
    const merged = mergeTripStreams({
      localTrips: [localCopy],
      circleTrips: [[tombstone]],
    })
    expect(merged).toEqual([])
  })

  test('trips for different pubkeys are independent', () => {
    const tA = { pubkey: a, startTs: 1000 }
    const tB = { pubkey: b, startTs: 1000 }
    const merged = mergeTripStreams({ circleTrips: [[tA, tB]] })
    expect(merged.length).toBe(2)
  })

  test('skips malformed entries (missing pubkey or startTs)', () => {
    const merged = mergeTripStreams({
      localTrips: [{ startTs: 1000 }, { pubkey: a }, null, { pubkey: a, startTs: 'oops' }],
      circleTrips: [[{ pubkey: a, startTs: 2000 }]],
    })
    expect(merged.length).toBe(1)
    expect(merged[0].startTs).toBe(2000)
  })
})

describe('smaller shared trips (proposal 2026-12-02)', () => {
  const { simplifyRoute } = require('../src/lib/trip')
  const { sharedTripValue } = require('../src/lib/tripWire')
  const { haversineMeters } = require('../src/lib/geofence')

  // Metres to degrees near lat 40.
  const LAT = 40.7
  const dLat = (m) => m / 111320
  const dLon = (m) => m / (111320 * Math.cos(LAT * Math.PI / 180))
  const at = (eastM, northM, ts = 0) => [LAT + dLat(northM), -74 + dLon(eastM), ts]

  // Distance in metres from point p to segment a-b.
  function offSegment (p, a, b) {
    const P = (q) => [(q[1] + 74) / dLon(1), (q[0] - LAT) / dLat(1)]
    const [px, py] = P(p); const [ax, ay] = P(a); const [bx, by] = P(b)
    const dx = bx - ax; const dy = by - ay; const L = dx * dx + dy * dy
    const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0
    return Math.hypot(px - ax - t * dx, py - ay - t * dy)
  }

  test('a straight line drops to its two ends', () => {
    const line = []
    for (let i = 0; i <= 100; i++) line.push(at(i * 10, 0, i * 1000))
    const out = simplifyRoute(line, 10)
    expect(out).toHaveLength(2)
    expect(out[0][2]).toBe(0)
    expect(out[1][2]).toBe(100_000)
  })

  test('a right-angle turn keeps its corner', () => {
    const route = []
    for (let i = 0; i <= 50; i++) route.push(at(i * 10, 0, i))
    for (let i = 1; i <= 50; i++) route.push(at(500, i * 10, 50 + i))
    const out = simplifyRoute(route, 10)
    expect(out).toHaveLength(3)
    expect(out[1][2]).toBe(50)
  })

  test('no dropped point is more than 10 m from the kept route', () => {
    let seed = 3
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const route = []
    let x = 0; let y = 0; let hd = 0
    for (let i = 0; i < 2000; i++) {
      hd += (rnd() - 0.5) * 0.3
      x += 12 * Math.cos(hd); y += 12 * Math.sin(hd)
      route.push(at(x + (rnd() - 0.5) * 6, y + (rnd() - 0.5) * 6, i * 1000))
    }
    const out = simplifyRoute(route, 10)
    expect(out.length).toBeLessThan(route.length / 3)
    expect(out[0][2]).toBe(route[0][2])
    expect(out[out.length - 1][2]).toBe(route[route.length - 1][2])
    // Walk the original points against the kept segment around each by time.
    let seg = 0
    for (const p of route) {
      while (seg < out.length - 2 && out[seg + 1][2] < p[2]) seg++
      // +1.5 m for the 5-decimal rounding of the kept points.
      expect(offSegment(p, out[seg], out[seg + 1])).toBeLessThanOrEqual(11.5)
    }
  })

  test('points are rounded to 5 decimals and keep their time', () => {
    const out = simplifyRoute([[40.123456789, -74.987654321, 1764600000123], [40.2, -74.1, 1764600060456]], 10)
    expect(out).toEqual([[40.12346, -74.98765, 1764600000123], [40.2, -74.1, 1764600060456]])
  })

  test('empty, single-point and bad input', () => {
    expect(simplifyRoute([], 10)).toEqual([])
    expect(simplifyRoute([[40.1, -74.1, 5]], 10)).toEqual([[40.1, -74.1, 5]])
    expect(simplifyRoute(undefined, 10)).toBeUndefined()
    expect(simplifyRoute([[40.1, -74.1, 1], null, ['x', 1], [40.2, -74.2, 2]], 10)).toEqual([[40.1, -74.1, 1], [40.2, -74.2, 2]])
  })

  test('the shared value carries the short route and the full-route figures', () => {
    const polyline = []
    for (let i = 0; i <= 100; i++) polyline.push(at(i * 10, 0, 1000 + i * 1000))
    const trip = { startTs: 1000, endTs: 101_000, polyline, distanceMeters: 1000, durationMs: 100_000, maxSpeedMps: 11 }
    const v = sharedTripValue('ab', trip)
    expect(v).toEqual({ pubkey: 'ab', startTs: 1000, endTs: 101_000, polyline: expect.any(Array), distanceMeters: 1000, durationMs: 100_000, maxSpeedMps: 11, v: 1 })
    expect(v.polyline).toHaveLength(2)
    expect(trip.polyline).toHaveLength(101) // the local copy is untouched
    expect(Math.abs(haversineMeters(v.polyline[0][0], v.polyline[0][1], v.polyline[1][0], v.polyline[1][1]) - 1000)).toBeLessThan(2)
  })

  test('mergeTripStreams keeps tombstone when tombstoned circle precedes live circle', () => {
    const live = { pubkey: 'ab', startTs: 5000, endTs: 9000, distanceMeters: 500 }
    const tomb = { pubkey: 'ab', startTs: 5000, deleted: true, deletedAt: 10000 }
    expect(mergeTripStreams({ circleTrips: [[tomb], [live]] })).toEqual([])
    expect(mergeTripStreams({ circleTrips: [[live], [tomb]] })).toEqual([])
  })
})
