// Erase what this phone stores of one circle, once its Autobase is closed.
//
// Deleting only part of a circle's logs is not enough: joining the circle again
// then opens a half-empty Autobase, which stops the app. So this finds all of
// them, also the empty logs every Autobase starts its view with.
//
// Never use it on a circle that is still joined (DECISIONS, 2026-05-29).
const b4a = require('b4a')
const Hypercore = require('hypercore')
const { discoveryKey } = require('hypercore-crypto')
const AutoStore = require('autobase/lib/store')

const VIEWS = ['_system', '_encryption', 'view']

// The discovery keys (hex) of the circle's logs.
//   keys:       log keys the caller knows: writers and last-known positions
//   namespaces: the corestore namespaces this phone used for the circle
async function findCircleLogs (store, { bootstrap, encryptionKey = null, keys = [], namespaces = [] }) {
  const found = new Set()
  const add = (key) => found.add(b4a.toString(discoveryKey(typeof key === 'string' ? b4a.from(key, 'hex') : key), 'hex'))
  for (const key of [bootstrap, ...keys]) add(key)
  for (const name of namespaces) {
    for await (const dk of store.list(store.namespace(name).ns)) found.add(b4a.toString(dk, 'hex'))
  }

  // The view logs are signed with the keys of the writers.
  const signersOf = async (dk) => ((await store.getAuth(dk))?.manifest?.signers ?? []).map((s) => b4a.toString(s.publicKey, 'hex'))
  const writers = new Set()
  for (const dk of found) for (const s of await signersOf(b4a.from(dk, 'hex'))) writers.add(s)
  for await (const dk of store.list()) {
    if ((await signersOf(dk)).some((s) => writers.has(s))) found.add(b4a.toString(dk, 'hex'))
  }

  // The empty logs a view starts with have no signer. Their key follows from the
  // circle, and from the manifest version.
  const views = new AutoStore({
    store,
    key: b4a.from(bootstrap, 'hex'),
    encryptionKey: encryptionKey ? b4a.from(encryptionKey, 'hex') : null,
  })
  for (const name of VIEWS) {
    for (const version of [0, 1, 2]) add(Hypercore.key(views._createManifest([], name, null, version, null, [], null)))
  }
  return [...found]
}

// Returns how many logs were deleted. A log that is not there is skipped, so the
// same list can be used again. Throws if one could not be deleted, after trying all.
async function eraseLogs (store, discoveryKeys) {
  let erased = 0
  let failed = null
  for (const dk of discoveryKeys) {
    try {
      if (!(await store.storage.hasCore(b4a.from(dk, 'hex')))) continue
      const core = store.get({ discoveryKey: b4a.from(dk, 'hex'), active: false, createIfMissing: false })
      await core.ready()
      await core.purge()
      erased++
    } catch (err) { failed = err }
  }
  if (failed) throw failed
  return erased
}

module.exports = { findCircleLogs, eraseLogs }
