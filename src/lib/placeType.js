// A Place's type (proposals/2026-12-07-place-type.md): an optional `type` on
// the place:{id} value, picked apart from the name. With no type, or one this
// build does not know, the type is guessed from the name, as before.

const PLACE_TYPES = ['home', 'work', 'school', 'gym', 'church', 'park', 'friends', 'doctor', 'store', 'restaurant', 'airport']

// The name guess. First match wins.
const NAME_RULES = [
  { re: /\b(home|house|casa|apartment|apt|condo)\b/, type: 'home' },
  { re: /\b(work|office|job|hq)\b/, type: 'work' },
  { re: /\b(school|college|university|campus|class|daycare|preschool)\b/, type: 'school' },
  { re: /\b(gym|fitness|workout|crossfit|yoga)\b/, type: 'gym' },
  { re: /\b(church|chapel|parish|cathedral|temple|mosque|synagogue)\b/, type: 'church' },
  { re: /\b(store|shop|mall|market|grocery|groceries|errand|errands)\b/, type: 'store' },
  { re: /\b(park|playground|trail|garden)\b/, type: 'park' },
  { re: /\b(doctor|dentist|clinic|hospital|medical|pharmacy|vet)\b/, type: 'doctor' },
  { re: /\b(restaurant|cafe|coffee|diner|bar|pub|eatery)\b/, type: 'restaurant' },
  { re: /\b(airport)\b/, type: 'airport' },
  { re: /\b(friend|friends)\b/, type: 'friends' },
]

function validPlaceType (t) {
  return typeof t === 'string' && PLACE_TYPES.includes(t)
}

function guessPlaceType (name) {
  const n = String(name || '').toLowerCase()
  for (const r of NAME_RULES) if (r.re.test(n)) return r.type
  return null
}

// The type to draw a Place with: its own, else the name guess, else null.
function placeTypeOf (place) {
  if (!place) return null
  return validPlaceType(place.type) ? place.type : guessPlaceType(place.name)
}

// The `type` a place:create or place:update writes. `given` undefined keeps
// `current` (so a rename never drops it), null removes it, anything else must
// be a known type. Returns undefined for "no type".
function nextPlaceType (current, given) {
  if (given === undefined) return validPlaceType(current) ? current : undefined
  if (given === null) return undefined
  if (!validPlaceType(given)) throw new Error('type must be one of ' + PLACE_TYPES.join(', '))
  return given
}

module.exports = { PLACE_TYPES, validPlaceType, guessPlaceType, placeTypeOf, nextPlaceType }
