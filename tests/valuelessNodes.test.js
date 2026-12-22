const os = require('os')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')

// Autobase writes nodes that carry no value (acks), so every shared circle
// holds some. autobase and hyperschema must agree on the compact-encoding major:
// when they did not, these nodes read back as an empty buffer, JSON.parse('')
// threw while the circle was mounting and the app opened with no circles
// (hypercore 11.43.2 with autobase 7.27.3).

function openBase (store) {
  return new Autobase(store, null, {
    valueEncoding: 'json',
    encryptionKey: b4a.alloc(32, 7),
    open: (s) => new Hyperbee(s.get('view'), { keyEncoding: 'utf-8', valueEncoding: 'json' }),
    apply: async (nodes, view) => {
      for (const { value } of nodes) if (value) await view.put(value.key, value.value)
    },
  })
}

test('an encrypted circle holding nodes with no value reopens and stays writable', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'valueless-')), 's')
  let store = new Corestore(dir)
  let base = openBase(store)
  await base.append({ key: 'a', value: 1 })
  await base.append(null)
  await base.append({ key: 'b', value: 2 })
  await base.append(null)
  await base.close()
  await store.close()

  store = new Corestore(dir)
  base = openBase(store)
  await base.update()
  expect(base.local.length).toBe(4)
  expect((await base.view.get('a'))?.value).toBe(1)
  expect((await base.view.get('b'))?.value).toBe(2)
  const node = await base.local.get(1)
  expect(node.node.value === null).toBe(true)
  await base.append({ key: 'c', value: 3 })
  expect((await base.view.get('c'))?.value).toBe(3)
  await base.close()
  await store.close()
})
