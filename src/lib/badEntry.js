// The circle log skips a record it cannot read. These checks look only at the
// record itself, so every device skips the same ones and they keep agreeing on
// the content. Errors from storage must still reach Autobase: do not replace
// this with a try/catch around the whole record.

const c = require('compact-encoding')
const b4a = require('b4a')

const HEX64 = /^[0-9a-f]{64}$/i
const MAX_DEPTH = 32 // our own records are at most 4 levels deep

const isWriterKey = (k) => typeof k === 'string' && HEX64.test(k)

function deeperThan (value, levels) {
  if (typeof value !== 'object' || value === null) return false
  if (levels === 0) return true
  return Object.values(value).some((v) => deeperThan(v, levels - 1))
}

// The record in `bytes`, or null when it cannot be read.
function readRecord (bytes) {
  let value
  try { value = JSON.parse(b4a.toString(bytes)) } catch { return null }
  return deeperThan(value, MAX_DEPTH) ? null : value
}

// Autobase's 'json' encoding, with readRecord for reading.
const recordEncoding = {
  preencode: c.raw.json.preencode,
  encode: c.raw.json.encode,
  decode: (state) => readRecord(c.raw.decode(state)),
}

module.exports = { isWriterKey, readRecord, recordEncoding, MAX_DEPTH }
