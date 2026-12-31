// Who may open the watcher's page. The browser gets a link with a code that
// works once and swaps it for a cookie. The key behind the cookie stays in the
// data folder, so a browser keeps its access when the watcher starts again.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const COOKIE = 'pearcircle_watch'
const COOKIE_DAYS = 365

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
const readFile = (file) => { try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' } }

function readKey (dataDir) {
  return readFile(path.join(dataDir, 'auth.key'))
}

function createAccess (dataDir) {
  let key = readKey(dataDir)
  if (!key) {
    key = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(path.join(dataDir, 'auth.key'), key, { mode: 0o600 })
  }
  fs.rmSync(path.join(dataDir, 'auth.token'), { force: true }) // versions up to 1.1.15

  const codes = new Set()
  const hasCookie = (req) => {
    const m = /(?:^|;\s*)pearcircle_watch=([^;]*)/.exec(req.headers.cookie || '')
    return !!m && same(m[1], key)
  }
  return {
    newCode () {
      const code = crypto.randomBytes(16).toString('hex')
      codes.add(code)
      return code
    },
    // The watcher started a second time asks the running one for a new code.
    mayAskForCode: (req) => same(req.headers.authorization || '', 'Bearer ' + key),
    // { open: true, cookie } shows the page, { redirect: true, cookie } goes to
    // the address without the code, { text } says why neither.
    page (req, url) {
      const cookie = `${COOKIE}=${key}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax`
      const code = url.searchParams.get('code')
      if (codes.delete(code) || (hasCookie(req) && url.search)) return { redirect: true, cookie }
      if (hasCookie(req)) return { open: true, cookie }
      if (url.search) return { text: 'This link has already been used. Start PearCircle Watcher again to open the map.' }
      return { text: 'Open the link printed by the watcher.' }
    },
    // The socket carries everything the page shows, so it wants the cookie and
    // the watcher's own page.
    socket (req) {
      let from
      try { from = new URL(req.headers.origin).host } catch { return false }
      return from === req.headers.host && hasCookie(req)
    },
  }
}

module.exports = { createAccess, readKey, readFile }
