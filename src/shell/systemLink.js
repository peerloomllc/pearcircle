// Where expo-router goes when the system hands the app a link.
//
// The only routes a link can match are app/join.tsx and app/circle/join.tsx,
// and both just redirect home. On a WARM link that redirect mounts a second
// shell screen with a fresh WebView, so the page that was running is gone
// along with any circle:join call it was waiting on (its reply or error never
// shows). So a warm link does not navigate at all. app/index.tsx's own Linking
// listener hands the link to the running page instead, as it always has.
// expo-router 6 skips navigation when redirectSystemPath returns a falsy value.
//
// A COLD link keeps its route when it is one of the two join routes. Any other
// cold link goes to '/', so it never lands on the "Go home" +not-found page.
// That includes pear://pearcircle/join: expo-router reads it as the path
// pearcircle/join, which has no route. The invite is not lost, the shell reads
// the launch URL itself with Linking.getInitialURL.

// https://peerloomllc.com/circle/join or a bare /join or /circle/join path,
// with an optional trailing slash, then the end, a query or a fragment.
const KNOWN_ROUTE = /^(?:https:\/\/peerloomllc\.com)?\/(?:circle\/)?join\/?(?:[?#]|$)/

function routeForSystemLink (path, initial) {
  if (!initial) return null
  return typeof path === 'string' && KNOWN_ROUTE.test(path) ? path : '/'
}

module.exports = { routeForSystemLink }
