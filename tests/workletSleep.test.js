const { workletSleep } = require('../src/lib/workletSleep')

const rule = (appState, suspended, tracking) => workletSleep({ appState, suspended, tracking })

test('a drive in the background keeps the worklet awake', () => {
  expect(rule('background', true, true)).toBe('resume')
  expect(rule('background', false, true)).toBe(null)
})

test('GPS off lets it sleep', () => {
  expect(rule('background', false, false)).toBe('suspend')
  expect(rule('background', true, false)).toBe(null)
})

test('on screen it is left alone', () => {
  expect(rule('active', false, false)).toBe(null)
  expect(rule('inactive', false, false)).toBe(null)
})
