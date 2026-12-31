const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createAccess, readKey } = require('../watch-desktop/access.js')

let dir
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-access-')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const HOST = '127.0.0.1:8743'
const req = (headers = {}) => ({ headers: { host: HOST, ...headers } })
const open = (access, search, headers) => access.page(req(headers), new URL('http://' + HOST + '/' + search))
const cookieOf = (answer) => answer.cookie.split(';')[0]

test('a link works once and gives the browser a cookie', () => {
  const access = createAccess(dir)
  const link = '?code=' + access.newCode()
  const first = open(access, link)
  expect(first.redirect).toBe(true)
  expect(first.cookie).toMatch(/HttpOnly/)
  expect(open(access, link).text).toMatch(/already been used/)
  expect(open(access, '', { cookie: 'other=1; ' + cookieOf(first) }).open).toBe(true)
  // The same browser may open the used link again.
  expect(open(access, link, { cookie: cookieOf(first) }).redirect).toBe(true)
})

test('no page without a code or a cookie', () => {
  const access = createAccess(dir)
  expect(open(access, '').text).toBe('Open the link printed by the watcher.')
  expect(open(access, '', { cookie: 'pearcircle_watch=' }).open).toBeUndefined()
  expect(open(access, '', { cookie: 'pearcircle_watch=' + 'a'.repeat(64) }).open).toBeUndefined()
  expect(open(access, '?code=').open).toBeUndefined()
})

test('the cookie still works after the watcher starts again, a code does not', () => {
  const before = createAccess(dir)
  const cookie = cookieOf(open(before, '?code=' + before.newCode()))
  const unused = before.newCode()
  const after = createAccess(dir)
  expect(open(after, '', { cookie }).open).toBe(true)
  expect(open(after, '?code=' + unused).text).toBeTruthy()
})

test('the socket wants the cookie and the watcher\'s own page', () => {
  const access = createAccess(dir)
  const cookie = cookieOf(open(access, '?code=' + access.newCode()))
  expect(access.socket(req({ cookie, origin: 'http://' + HOST }))).toBe(true)
  expect(access.socket(req({ origin: 'http://' + HOST }))).toBe(false)
  expect(access.socket(req({ cookie }))).toBe(false)
  expect(access.socket(req({ cookie, origin: 'http://127.0.0.1:9000' }))).toBe(false)
  expect(access.socket(req({ cookie, origin: 'null' }))).toBe(false)
})

test('only a watcher with the key gets a new code', () => {
  const access = createAccess(dir)
  expect(access.mayAskForCode(req({ authorization: 'Bearer ' + readKey(dir) }))).toBe(true)
  expect(access.mayAskForCode(req({ authorization: 'Bearer ' }))).toBe(false)
  expect(access.mayAskForCode(req())).toBe(false)
})

test('the key is for this account only and the old one is gone', () => {
  fs.writeFileSync(path.join(dir, 'auth.token'), 'old')
  const access = createAccess(dir)
  expect(fs.existsSync(path.join(dir, 'auth.token'))).toBe(false)
  expect(open(access, '?t=old').text).toBeTruthy()
  if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'auth.key')).mode & 0o777).toBe(0o600)
})
