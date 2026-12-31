// Whether location permission is off (the same states that show the
// "Location turned off" bar at the top of the map).
export function isLocationOff (status) {
  return status === 'denied' || status === 'restricted' || status === 'askable'
}

// Whether to show the waiting label over an empty map. Hides "Getting your
// location..." while location is not allowed so the map does not wait on a
// fix that cannot arrive.
export function showMapWaiting ({ lastSeen, watchOnly, circleCount, permissionStatus }) {
  if (Object.keys(lastSeen || {}).length > 0) return false
  if (watchOnly) return circleCount > 0
  return !isLocationOff(permissionStatus)
}
