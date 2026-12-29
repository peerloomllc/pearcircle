// A name written by another device, as the app shows it: text of at most 64
// characters, the app's own limit, or undefined when it is not text. After
// PearOffice's src/shared/text.js.

const NAME_MAX = 64

function shownText (value, max = NAME_MAX) {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

module.exports = { shownText, NAME_MAX }
