// Past pauses of location sharing, per circle, so a trip that touches one is not
// shared with that circle. Kept as long as a trip can be shared.
const { TRIP_RETENTION_MS } = require('./tripRetention')

// pauses: [[from, to], ...] in ms. Returns the list with the new one added.
function addPause (pauses, from, to) {
  const list = Array.isArray(pauses) ? pauses : []
  return [...list, [from, to]].filter(([, end]) => to - end <= TRIP_RETENTION_MS)
}

function touchesPause (pauses, { startTs, endTs }) {
  return Array.isArray(pauses) && pauses.some(([from, to]) => startTs <= to && endTs >= from)
}

module.exports = { addPause, touchesPause }
