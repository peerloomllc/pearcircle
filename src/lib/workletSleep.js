// When an iPhone's worklet may sleep (src/iosSleep.js, proposal 2026-12-22).
// bare-kit asks it to as soon as the app is left, drive or not, so the shell
// wakes it again while GPS follows a drive, and lets it sleep once GPS is off.
//
// -> 'resume', 'suspend' or null (leave it as it is)
function workletSleep ({ appState, suspended, tracking }) {
  if (appState !== 'background') return null // bare-kit wakes it on return
  if (tracking === !suspended) return null
  return tracking ? 'resume' : 'suspend'
}

module.exports = { workletSleep }
