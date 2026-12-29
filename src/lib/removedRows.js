// Who was removed from a circle, read from its view: `removed:` rows for members
// and `watcherRemoved:` rows for watch-only desktops.

const { memberHiddenByRemoved } = require('./circleFilter')
const { watcherActive } = require('./watcher')

// Whether anyone was ever removed, also someone who came back later.
async function someoneWasRemoved (view) {
  for (const prefix of ['removed:', 'watcherRemoved:']) {
    for await (const _ of view.createReadStream({ gt: prefix, lt: prefix + '~', limit: 1 })) return true
  }
  return false
}

// Whether this identity is out now, as a member or as a watch-only desktop.
async function isRemoved (view, pubkey) {
  const read = async (prefix) => (await view.get(prefix + pubkey))?.value
  if (memberHiddenByRemoved((await read('removed:'))?.ts, (await read('member:'))?.joinedAt)) return true
  const removedTs = (await read('watcherRemoved:'))?.ts
  return typeof removedTs === 'number' && !watcherActive((await read('watcher:'))?.ts, removedTs)
}

module.exports = { someoneWasRemoved, isRemoved }
