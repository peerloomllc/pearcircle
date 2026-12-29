const { addPause, touchesPause } = require('../src/lib/sharingPauses')
const { TRIP_RETENTION_MS } = require('../src/lib/tripRetention')

const HOUR = 60 * 60 * 1000
const NOW = 1_800_000_000_000

test('a trip that touches a pause is found, wherever they overlap', () => {
  const pauses = addPause(undefined, NOW - 2 * HOUR, NOW - HOUR)
  const trip = (from, to) => touchesPause(pauses, { startTs: NOW + from * HOUR, endTs: NOW + to * HOUR })
  expect(trip(-1.5, -1.4)).toBe(true) // inside the pause
  expect(trip(-3, 0)).toBe(true) // around it
  expect(trip(-3, -1.5)).toBe(true) // paused on the way
  expect(trip(-1.5, 0)).toBe(true) // resumed on the way
  expect(trip(-4, -3)).toBe(false) // before
  expect(trip(-0.5, 0)).toBe(false) // after
})

test('no pauses, or none stored yet', () => {
  expect(touchesPause(undefined, { startTs: 1, endTs: 2 })).toBe(false)
  expect(touchesPause([], { startTs: 1, endTs: 2 })).toBe(false)
})

test('a pause is kept as long as a trip can be shared', () => {
  const old = [NOW - TRIP_RETENTION_MS - 2 * HOUR, NOW - TRIP_RETENTION_MS - HOUR]
  const recent = [NOW - TRIP_RETENTION_MS, NOW - TRIP_RETENTION_MS + HOUR]
  expect(addPause([old, recent], NOW - HOUR, NOW)).toEqual([recent, [NOW - HOUR, NOW]])
})
