// What the app's page may load (Content-Security-Policy), on phones and in the
// desktop watcher: its own code, the two map services and the seeder's version
// number from GitHub. A map address the person typed in can name parts at any
// address, so with one saved the page may reach any.

const MAPS = ['https://tiles.openfreemap.org', 'https://api.maptiler.com']
const GITHUB = 'https://api.github.com'

function isOwnMap (styleUrl) {
  return typeof styleUrl === 'string' && styleUrl !== '' && !MAPS.some((host) => styleUrl.startsWith(host + '/'))
}

// script: where the code comes from. connect: more addresses the page talks to.
function pagePolicy ({ script, styleUrl, connect = [] }) {
  const maps = isOwnMap(styleUrl) ? ['https:', 'http:'] : MAPS
  return [
    "default-src 'none'",
    'script-src ' + script,
    "style-src 'unsafe-inline'",
    ['img-src data: blob:', ...maps].join(' '),
    'font-src data:',
    'worker-src blob:', // MapLibre's worker
    'child-src blob:', // the same for iOS before 15.5
    ['connect-src', GITHUB, ...maps, ...connect].join(' '),
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

module.exports = { pagePolicy, isOwnMap }
