import { isLocationOff, showMapWaiting } from './mapWaiting.js'

describe('isLocationOff', () => {
  test('matches the states that trigger the Location turned off bar', () => {
    expect(isLocationOff('denied')).toBe(true)
    expect(isLocationOff('restricted')).toBe(true)
    expect(isLocationOff('askable')).toBe(true)
    expect(isLocationOff('always')).toBe(false)
    expect(isLocationOff('whenInUse')).toBe(false)
    expect(isLocationOff('notDetermined')).toBe(false)
    expect(isLocationOff('unknown')).toBe(false)
  })
})

describe('showMapWaiting', () => {
  test('hides when location is not allowed', () => {
    for (const permissionStatus of ['denied', 'restricted', 'askable']) {
      expect(showMapWaiting({ lastSeen: {}, watchOnly: false, circleCount: 1, permissionStatus })).toBe(false)
    }
  })

  test('shows when location is allowed or not yet known and the map is empty', () => {
    for (const permissionStatus of ['always', 'whenInUse', 'notDetermined', 'unknown']) {
      expect(showMapWaiting({ lastSeen: {}, watchOnly: false, circleCount: 0, permissionStatus })).toBe(true)
    }
  })

  test('hides once any pin is on the map', () => {
    expect(showMapWaiting({
      lastSeen: { abc: { lat: 1, lon: 2 } },
      watchOnly: false,
      circleCount: 1,
      permissionStatus: 'always',
    })).toBe(false)
  })

  test('watch-only mode depends on having circles, not phone location', () => {
    expect(showMapWaiting({ lastSeen: {}, watchOnly: true, circleCount: 0, permissionStatus: 'denied' })).toBe(false)
    expect(showMapWaiting({ lastSeen: {}, watchOnly: true, circleCount: 1, permissionStatus: 'denied' })).toBe(true)
  })
})
