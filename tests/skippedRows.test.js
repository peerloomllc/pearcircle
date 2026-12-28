const os = require('os')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const { generateKeypair } = require('../src/identity')
const { signValue, verifyValueWithSigner } = require('../src/lib/sign')
const { shouldAcceptHiddenRow } = require('../src/lib/memberHide')
const { findSkippedRows } = require('../src/skippedRows')

const OLD = ['member:']
const NEW = ['member:', 'hidden:', 'lastknownCore:', 'removed:']

function openBase (store, key, kinds) {
  return new Autobase(store, key, {
    valueEncoding: 'json',
    encryptionKey: b4a.alloc(32, 7),
    open: (s) => new Hyperbee(s.get('view'), { extension: false, keyEncoding: 'utf-8', valueEncoding: 'json' }),
    apply: async (nodes, view, base) => {
      for (const { value: op } of nodes) {
        if (!op) continue
        if (op.type === 'addWriter') { await base.addWriter(b4a.from(op.pubkey, 'hex')); continue }
        if (!kinds.some((k) => op.key.startsWith(k))) continue
        if (op.key.startsWith('hidden:') && !shouldAcceptHiddenRow({ keyPubkey: op.key.slice(7), value: op.value, verifySig: (v) => verifyValueWithSigner(v, 'hiddenBy') })) continue
        await view.put(op.key, op.value)
      }
    },
  })
}

async function sync (a, b, until) {
  const x = a.replicate(true)
  const y = b.replicate(false)
  x.on('error', () => {})
  y.on('error', () => {})
  x.pipe(y).pipe(x)
  for (let i = 0; i < 200; i++) {
    await a.update()
    await b.update()
    if (await until()) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  x.destroy()
  y.destroy()
}

test('rows an older version skipped come back after the update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skipped-'))
  const alice = generateKeypair()
  const me = b4a.toString(alice.publicKey, 'hex')
  const [p1, p2, p3, core1, core2] = Array.from({ length: 5 }, () => b4a.toString(generateKeypair().publicKey, 'hex'))
  const hide = (pubkey, ts) => signValue({ pubkey, hiddenBy: me, ts, v: 1 }, alice.secretKey)
  const announce = (pubkey, coreKey) => ({ pubkey, coreKey, v: 1, sig: coreKey })

  const storeA = new Corestore(path.join(dir, 'a'))
  let storeB = new Corestore(path.join(dir, 'b'))
  const a = openBase(storeA, null, NEW)
  await a.ready()
  let b = openBase(storeB, a.key, OLD)
  await b.ready()
  const put = (key, value) => a.append({ type: 'put', key, value })
  await a.append({ type: 'addWriter', pubkey: b4a.toString(b.local.key, 'hex') })
  await a.append(null) // an entry without a value, as acks are
  await put('hidden:' + p1, hide(p1, 100))
  await put('hidden:' + p1, hide(p1, 200))
  await put('hidden:' + p2, { ...hide(p2, 100), ts: 300 }) // tampered with
  await put('lastknownCore:' + p1, announce(p1, core1))
  await put('lastknownCore:' + p2, announce(p2, core1))
  await put('lastknownCore:' + p2, announce(p2, core2))
  await put('removed:' + p3, { pubkey: p3, ts: 100 }) // before 1.1.5: no signature
  await put('member:' + me, { pubkey: me })
  await sync(a, b, async () => b.writable && !!(await b.view.get('member:' + me)))
  expect(!!(await b.view.get('hidden:' + p1))).toBe(false)

  await b.close()
  await storeB.close()
  storeB = new Corestore(path.join(dir, 'b'))
  b = openBase(storeB, a.key, NEW)
  await b.ready()
  await b.update()
  expect(!!(await b.view.get('hidden:' + p1))).toBe(false)

  const ops = await findSkippedRows(b)
  expect(ops.map((op) => op.key + '@' + (op.value.ts || 0))).toEqual([
    'lastknownCore:' + p1 + '@0', 'hidden:' + p1 + '@100', 'hidden:' + p1 + '@200', 'hidden:' + p2 + '@300',
  ])
  await b.append(ops)
  await b.update()
  expect((await b.view.get('hidden:' + p1)).value.ts).toBe(200)
  expect((await b.view.get('lastknownCore:' + p1)).value.coreKey).toBe(core1)
  expect(!!(await b.view.get('hidden:' + p2))).toBe(false)

  // The device that had the rows keeps them as they were.
  await put('member:' + p1, { pubkey: p1 })
  await sync(a, b, async () => !!(await b.view.get('member:' + p1)) && (await a.system.get(b.local.key))?.length > 0)
  expect((await a.view.get('hidden:' + p1)).value.ts).toBe(200)
  expect((await findSkippedRows(a)).map((op) => op.key)).toEqual(['hidden:' + p2])

  for (const x of [a, b, storeA, storeB]) await x.close()
  fs.rmSync(dir, { recursive: true, force: true })
}, 30000)
