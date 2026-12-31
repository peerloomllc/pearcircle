// An app killed in the middle of an Autobase save must still agree with the other
// device afterwards: see src/lib/autobaseSaveOrder.js.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Corestore = require('corestore')
const Autobase = require('autobase')
const b4a = require('b4a')
const ApplyState = require('autobase/lib/apply-state.js')
const { applySaveOrderFix } = require('../src/lib/autobaseSaveOrder')

const applied = applySaveOrderFix(Autobase)
jest.setTimeout(60000)

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name))

test('the fix applies to the installed Autobase, once', () => {
  assert.equal(applied, true)
  const patched = ApplyState.prototype._flush
  assert.equal(applySaveOrderFix(Autobase), true)
  assert.ok(ApplyState.prototype._flush === patched)
})

test('a changed Autobase is left alone', () => {
  class State { async _flush () {} }
  class Base { async _premigrate () {} }
  const { _flush } = State.prototype
  assert.equal(applySaveOrderFix(Base, State), false)
  assert.ok(State.prototype._flush === _flush)
})

const open = (store, key) => new Autobase(store, key, {
  valueEncoding: 'json',
  ackInterval: 100,
  open: (s) => s.get('view', { valueEncoding: 'json' }),
  apply: async (nodes, view, host) => {
    for (const { value } of nodes) {
      if (!value) continue
      if (value.add) await host.addWriter(b4a.from(value.add, 'hex'), { indexer: true })
      else if (value.remove) await host.removeWriter(b4a.from(value.remove, 'hex'))
      else await view.append(value)
    }
  }
})

function connect (a, b) {
  const s = a.replicate(true)
  const t = b.replicate(false)
  s.on('error', () => {})
  t.on('error', () => {})
  s.pipe(t).pipe(s)
  return () => { s.destroy(); t.destroy() }
}

async function until (fn, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

// Stops `base` where the app was killed: after the first save of an update that
// it also confirms, before anything later reaches the disk.
function stopAfterFirstSave (base) {
  return new Promise((resolve) => {
    const flush = ApplyState.prototype._flush
    ApplyState.prototype._flush = function (...args) {
      if (this.base !== base || !this.localCheckpoint) return flush.apply(this, args)
      ApplyState.prototype._flush = flush
      const save = this.store.flush
      this.store.flush = async () => {
        await save.call(this.store)
        resolve()
        return new Promise(() => {})
      }
      return flush.apply(this, args)
    }
  })
}

test('a device killed between two saves still agrees with the other one', async () => {
  const dir = tmpDir('saved-together-')

  const storeA = new Corestore(path.join(dir, 'a'))
  const a = open(storeA)
  await a.ready()
  await a.append({ n: 1 })

  let storeB = new Corestore(path.join(dir, 'b'))
  let b = open(storeB, a.key)
  await b.ready()
  let disconnect = connect(a, b)
  await a.append({ add: b4a.toString(b.local.key, 'hex') })
  assert.equal(await until(() => b.writable), true, 'the second device may write')
  await b.append({ n: 2 })
  assert.equal(await until(() => a.view.signedLength >= 2 && b.view.signedLength >= 2), true, 'both confirm')

  const stopped = stopAfterFirstSave(b)
  for (let n = 3; n < 8; n++) b.append({ n }).catch(() => {})
  await stopped
  disconnect()
  await storeB.close()

  storeB = new Corestore(path.join(dir, 'b'))
  b = open(storeB, a.key)
  await b.ready()
  for (let n = 10; n < 15; n++) await a.append({ n })
  disconnect = connect(a, b)
  for (let n = 20; n < 25; n++) await b.append({ n })

  const all = () => a.view.length === b.view.length && a.view.length >= 11 &&
    a.view.signedLength === a.view.length && b.view.signedLength === b.view.length
  const agreed = await until(all)
  assert.equal(agreed, true, `confirmed ${a.view.signedLength} of ${a.view.length} and ${b.view.signedLength} of ${b.view.length}`)

  disconnect()
  await a.close()
  await b.close()
  await storeA.close()
  await storeB.close()
})

test('a device closed during the switch still agrees with the other one', async () => {
  const dir = tmpDir('link-switch-')

  const storeA = new Corestore(path.join(dir, 'a'))
  const a = open(storeA)
  await a.ready()
  await a.append({ n: 1 })
  await a.append({ n: 2 })

  let storeB = new Corestore(path.join(dir, 'b'))
  let b = open(storeB, a.key)
  await b.ready()
  // Stop where the app was closed: after the first save, before the second.
  let stopped = false
  b._reboot = () => { stopped = true; return new Promise(() => {}) }
  let disconnect = connect(a, b)
  assert.equal(await until(() => stopped), true, 'the switch started')
  disconnect()
  await storeB.close()

  storeB = new Corestore(path.join(dir, 'b'))
  b = open(storeB, a.key)
  await b.ready()
  disconnect = connect(a, b)
  await a.append({ add: b4a.toString(b.local.key, 'hex') })
  assert.equal(await until(() => b.writable), true, 'the second device may write')
  await b.append([{ n: 3 }, { n: 4 }])
  for (let n = 5; n < 10; n++) await b.append({ n })

  const agreed = await until(() => a.view.signedLength >= 9 && b.view.signedLength >= 9)
  assert.equal(agreed, true, `confirmed ${a.view.signedLength} and ${b.view.signedLength} of 9`)

  disconnect()
  await a.close()
  await b.close()
  await storeA.close()
  await storeB.close()
})

// Closes `base` right after its views moved for the `count`th time.
function closeAfterMove (base, count) {
  return new Promise((resolve) => {
    const finalize = ApplyState.prototype.finalize
    ApplyState.prototype.finalize = async function (key) {
      await finalize.call(this, key)
      if (this.base !== base || --count > 0) return
      ApplyState.prototype.finalize = finalize
      resolve(base.close().catch(() => {}))
    }
  })
}

// A third device closes when one change of devices is confirmed and the next is not.
async function closedBetweenChanges ({ moves, remove }) {
  const dir = tmpDir('between-changes-')
  const storeA = new Corestore(path.join(dir, 'a'))
  const a = open(storeA)
  await a.ready()
  await a.append({ n: 1 })

  const storeB = new Corestore(path.join(dir, 'b'))
  const b = open(storeB, a.key)
  await b.ready()
  const disconnect = connect(a, b)
  await a.append({ add: b4a.toString(b.local.key, 'hex') })
  assert.equal(await until(() => b.writable), true, 'the second device may write')
  await b.append({ n: 2 })
  assert.equal(await until(() => a.view?.signedLength >= 2 && b.view?.signedLength >= 2), true, 'both confirm')
  disconnect()
  if (remove) await a.append({ remove: b4a.toString(b.local.key, 'hex') }) // needs b to be confirmed

  // The third device has all entries before it opens the group, so it gets them in one update.
  let storeC = new Corestore(path.join(dir, 'c'))
  let disconnectC = connect(a, storeC)
  for (const { key, length } of [a.local, b.local]) {
    const core = storeC.get({ key })
    await core.ready()
    await core.download({ start: 0, end: length }).done()
    await core.close()
  }
  let c = open(storeC, a.key)
  const closed = closeAfterMove(c, moves)
  c.ready().catch(() => {})
  assert.equal(await Promise.race([closed.then(() => true), until(() => false, 5000)]), true, 'closed after the move')
  disconnectC()
  await storeC.close()

  storeC = new Corestore(path.join(dir, 'c'))
  c = open(storeC, a.key)
  await c.ready()
  disconnectC = connect(a, storeC)
  await a.append({ n: 3 })
  const last = async () => c.view?.length > 0 && (await c.view.get(c.view.length - 1, { timeout: 500 })).n === 3
  assert.equal(await until(() => Promise.race([last().catch(() => false), new Promise((resolve) => setTimeout(resolve, 1000))]), 5000), true, 'the third device gets new entries')

  disconnectC()
  await a.close()
  await b.close()
  await c.close()
  await storeA.close()
  await storeB.close()
  await storeC.close()
}

test('a device closed while it first opens a group with more than one device still updates', () =>
  closedBetweenChanges({ moves: 1 }))

test('a device closed between adding and removing another device still updates', () =>
  closedBetweenChanges({ moves: 2, remove: true }))
