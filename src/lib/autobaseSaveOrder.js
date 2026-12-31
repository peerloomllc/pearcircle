// Copy of ../peerloom-core/src/autobase-save-order.js. Change it there first.
//
// Autobase 7.28.x: an app killed in the middle of a save can leave two linked
// devices that never confirm the same history again.
//
// Autobase saves an update in several steps. Killed in between, it can reopen
//   1. with views ahead of its own list of updates (holepunchto/autobase#394), or
//   2. after a change of devices, with one update too many in that list
//      (holepunchto/autobase#392).
// Either way it builds a different view from the other device. Entries still
// sync, but nothing new is confirmed, so old data is never cleaned up.
//
// The fix saves the list before the views, and marks a change of devices as
// unfinished so the next start redoes it. PearCal has the same two changes in
// patches/autobase+7.28.1.patch. Applied only while the installed code still has
// the order below, so an Autobase that changes it is left alone. The test fails
// then: check whether that release has both fixes and drop this file.
//
// A third fix, for a device that stops updating (holepunchto/autobase#395). After
// a confirmed change of devices Autobase moves its views, and on the next start
// asks shouldMigrate() whether that move is done. It compares with the newest
// devices, also unconfirmed ones, while the move itself uses the confirmed ones.
// If they differ, a finished move is repeated and waits forever for entries it
// just deleted. With the fix both use the confirmed devices.

const { BOOT_RECORD_VERSION } = require('autobase/lib/caps.js')

const SAVES_VIEWS_FIRST = /await this\.store\.flush\(\)\s+await this\.localCheckpoint\.update\(\)\s+\}\s+this\.localState\.setBootRecord\(/
const CHECKS_NEWEST_DEVICES = /getIndexerManifests\(this\.system\.indexers\)/

function applyMoveCheckFix (proto) {
  const shouldMigrate = proto.shouldMigrate
  if (!CHECKS_NEWEST_DEVICES.test(String(shouldMigrate))) return
  proto.shouldMigrate = async function () {
    const { fastForwarding, indexersUpdated, store, system } = this
    if (!fastForwarding && !indexersUpdated) return false
    const { indexers } = await system.getIndexedInfo(this.indexedLength)
    return shouldMigrate.call({ fastForwarding, indexersUpdated, store, system: { core: system.core, indexers } })
  }
}

function applySaveOrderFix (Autobase, ApplyState = require('autobase/lib/apply-state.js')) {
  const proto = ApplyState.prototype
  if (proto.__peerloomSaveOrder) return true
  applyMoveCheckFix(proto)
  if (!SAVES_VIEWS_FIRST.test(String(proto._flush)) || typeof Autobase.prototype._premigrate !== 'function') return false
  const flush = proto._flush
  const premigrate = Autobase.prototype._premigrate

  // Autobase calls this between applying a change of devices and saving it.
  Autobase.prototype._premigrate = async function (...args) {
    const state = this._applyState
    const key = await premigrate.apply(this, args)
    state.__devicesChanged = true
    return key
  }

  proto._flush = async function (localNodes) {
    const local = this.localState
    if (this.__devicesChanged) {
      const set = local.setBootRecord
      local.setBootRecord = (record) => set.call(local, { ...record, indexersUpdated: true })
    }
    if (localNodes) await this._appendLocalNodes(localNodes)
    if (this.localCheckpoint) {
      local.setBootRecord({
        version: BOOT_RECORD_VERSION,
        key: this.key,
        systemLength: this.systemView.indexedLength,
        indexersUpdated: false,
        fastForwarding: false,
        recoveries: this.base.recoveries
      })
      await local.flush()
    }
    return flush.call(this, null)
  }
  proto.__peerloomSaveOrder = true
  return true
}

module.exports = { applySaveOrderFix }
