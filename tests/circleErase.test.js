// Leaving a circle erases its logs from this phone, leaves other circles alone
// and lets the person join the same circle again.
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const { findCircleLogs, eraseLogs } = require('../src/lib/circleErase')

const ENC = '07'.repeat(32)

function openBase (store, key) {
  return new Autobase(store, key, {
    valueEncoding: 'json',
    encryptionKey: b4a.from(ENC, 'hex'),
    open: (s) => new Hyperbee(s.get('view'), { extension: false, keyEncoding: 'utf-8', valueEncoding: 'json' }),
    apply: async (nodes, view, base) => {
      for (const { value: op } of nodes) {
        if (op.addWriter) await base.addWriter(b4a.from(op.addWriter, 'hex'))
        else await view.put(op.key, 1)
      }
    },
  })
}

async function syncUntil (a, b, until) {
  const x = a.replicate(true)
  const y = b.replicate(false)
  x.on('error', () => {})
  y.on('error', () => {})
  x.pipe(y).pipe(x)
  let done = false
  for (let i = 0; i < 200 && !done; i++) {
    await a.update()
    await b.update()
    done = await until()
    if (!done) await new Promise((resolve) => setTimeout(resolve, 25))
  }
  x.destroy()
  y.destroy()
  if (!done) throw new Error('did not sync')
}

const names = async (base) => {
  const out = []
  for await (const { key } of base.view.createReadStream()) out.push(key)
  return out
}

const storedLogs = async (store) => {
  const out = []
  for await (const dk of store.list()) out.push(b4a.toString(dk, 'hex'))
  return out
}

let dir, owner, phone
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erase-'))
  owner = new Corestore(path.join(dir, 'owner'))
  phone = new Corestore(path.join(dir, 'phone'))
})
afterEach(async () => {
  await owner.close()
  await phone.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

// The phone joins the owner's circle and writes to it.
async function join (circle, ns, place) {
  const base = openBase(phone.namespace(ns), circle.key)
  await base.ready()
  await circle.append({ addWriter: b4a.toString(base.local.key, 'hex') })
  await syncUntil(circle, base, () => base.writable)
  await base.append({ key: place })
  await syncUntil(circle, base, async () => (await names(circle)).includes(place))
  return base
}

async function erase (base, ns) {
  const keys = []
  for await (const { key } of base.system.list()) keys.push(key)
  const logs = await findCircleLogs(phone, { bootstrap: b4a.toString(base.key, 'hex'), encryptionKey: ENC, keys, namespaces: [ns] })
  await base.close()
  await eraseLogs(phone, logs)
  return logs
}

test('everything of the circle is gone, the other circle stays', async () => {
  const kept = openBase(owner.namespace('kept'), null)
  const left = openBase(owner.namespace('left'), null)
  await kept.append({ key: 'home' })
  await left.append({ key: 'school' })
  const onPhone = await join(kept, 'kept', 'work')
  const before = await storedLogs(phone)
  const leaving = await join(left, 'left', 'gym')
  expect((await storedLogs(phone)).length).toBeGreaterThan(before.length)

  const logs = await erase(leaving, 'left')
  expect((await storedLogs(phone)).sort()).toEqual(before.sort())
  expect(before.filter((dk) => logs.includes(dk))).toEqual([])
  expect(await names(onPhone)).toEqual(['home', 'work'])
  await kept.append({ key: 'later' })
  await syncUntil(kept, onPhone, async () => (await names(onPhone)).includes('later'))

  await Promise.all([kept.close(), left.close(), onPhone.close()])
})

test('the same circle can be joined again, also after stopping halfway', async () => {
  const circle = openBase(owner.namespace('circle'), null)
  await circle.append({ key: 'home' })
  const expected = ['home']
  for (let round = 1; round <= 3; round++) {
    const base = await join(circle, 'circle:r' + round, 'place' + round)
    expected.push('place' + round)
    expect(await names(base)).toEqual(expected)
    if (round === 2) {
      // Only half of the logs were erased. The next start finishes the list.
      const keys = []
      for await (const { key } of base.system.list()) keys.push(key)
      const logs = await findCircleLogs(phone, { bootstrap: b4a.toString(circle.key, 'hex'), encryptionKey: ENC, keys, namespaces: ['circle:r2'] })
      await base.close()
      await eraseLogs(phone, logs.slice(0, 4))
      await phone.close()
      phone = new Corestore(path.join(dir, 'phone'))
      await eraseLogs(phone, logs)
    } else await erase(base, 'circle:r' + round)
    expect(await storedLogs(phone)).toEqual([])
  }
  await circle.close()
})
