// A link opened while the app runs must not make expo-router navigate: the
// join routes only redirect home, and that remount drops the running page and
// the circle:join call it was waiting on. Plain values only.

const fs = require('node:fs')
const path = require('node:path')
const { routeForSystemLink } = require('../src/shell/systemLink')

const HTTPS_INVITE = 'https://peerloomllc.com/circle/join?circle=abc&name=Home'
const HTTPS_SLASH = 'https://peerloomllc.com/circle/join/?circle=abc'
const PEAR_INVITE = 'pear://pearcircle/join?circle=abc&name=Home'

test('a warm link does not navigate', () => {
  expect(routeForSystemLink(HTTPS_INVITE, false)).toBe(null)
  expect(routeForSystemLink(HTTPS_SLASH, false)).toBe(null)
  expect(routeForSystemLink(PEAR_INVITE, false)).toBe(null)
  expect(routeForSystemLink('/join?circle=abc', false)).toBe(null)
  expect(routeForSystemLink('pear://pearcircle/other', false)).toBe(null)
})

test('a cold invite link keeps its route', () => {
  expect(routeForSystemLink(HTTPS_INVITE, true)).toBe(HTTPS_INVITE)
  expect(routeForSystemLink(HTTPS_SLASH, true)).toBe(HTTPS_SLASH)
  expect(routeForSystemLink(PEAR_INVITE, true)).toBe(PEAR_INVITE)
  expect(routeForSystemLink('/join?circle=abc', true)).toBe('/join?circle=abc')
  expect(routeForSystemLink('/circle/join', true)).toBe('/circle/join')
})

test('a cold link with no route goes home instead of the not-found page', () => {
  expect(routeForSystemLink('pear://pearcircle/joined', true)).toBe('/')
  expect(routeForSystemLink('pear://pearcircle/seed?circle=abc', true)).toBe('/')
  expect(routeForSystemLink('https://peerloomllc.com/circle/joinx', true)).toBe('/')
  expect(routeForSystemLink('/somewhere', true)).toBe('/')
  expect(routeForSystemLink('', true)).toBe('/')
})

test('expo-router picks the rule up from app/+native-intent.tsx', () => {
  const file = path.join(__dirname, '../app/+native-intent.tsx')
  expect(fs.existsSync(file)).toBe(true)
  const src = fs.readFileSync(file, 'utf8')
  expect(/export function redirectSystemPath[^\n]*\n[^\n]*routeForSystemLink\(path, initial\)/.test(src)).toBe(true)
})
