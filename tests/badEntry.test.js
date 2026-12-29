const os = require('os')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const c = require('compact-encoding')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const { isWriterKey, readRecord, recordEncoding, MAX_DEPTH } = require('../src/lib/badEntry')
const { shownText } = require('../src/lib/text')

const KEY = 'a1'.repeat(32)
const nested = (levels) => '['.repeat(levels) + ']'.repeat(levels)

test('only 64 hex characters are a writer key', () => {
  expect(isWriterKey(KEY)).toBe(true)
  expect(isWriterKey(KEY.toUpperCase())).toBe(true)
  for (const k of ['', 'zz', KEY.slice(2), KEY + 'aa', 'zz'.repeat(32), 5, null, undefined, {}, [KEY]]) expect(isWriterKey(k)).toBe(false)
})

test('a record that cannot be read is null', () => {
  expect(readRecord(b4a.from('{"type":"put","key":"a","value":[[[1]]]}'))).toEqual({ type: 'put', key: 'a', value: [[[1]]] })
  for (const text of ['', '{', 'not json', nested(MAX_DEPTH + 1), nested(200000)]) expect(readRecord(b4a.from(text))).toBe(null)
  expect(readRecord(b4a.from(nested(MAX_DEPTH)))).not.toBe(null)
})

test('names are shown as short text', () => {
  expect(shownText('Mum')).toBe('Mum')
  expect(shownText('x'.repeat(500))).toHaveLength(64)
  for (const v of [undefined, null, 5, {}, ['Mum']]) expect(shownText(v)).toBe(undefined)
})

test('a circle goes on, and opens again, with unreadable records in it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badentry-'))
  const open = (name, key, valueEncoding, read = (v) => v) => {
    const store = new Corestore(path.join(dir, name))
    const base = new Autobase(store, key, {
      valueEncoding,
      encryptionKey: b4a.alloc(32, 7),
      open: (s) => new Hyperbee(s.get('view'), { keyEncoding: 'utf-8', valueEncoding: 'json' }),
      apply: async (nodes, view, b) => {
        for (const { value } of nodes) {
          const op = read(value)
          if (op?.type === 'addWriter') await b.addWriter(b4a.from(op.pubkey, 'hex'))
          if (op?.type === 'put') await view.put(op.key, op.value)
        }
      },
    })
    return { store, base }
  }
  const ours = open('ours', null, recordEncoding)
  await ours.base.ready()
  const other = open('other', ours.base.key, 'binary', readRecord) // sends its bytes as they are
  await other.base.ready()
  const a = ours.store.replicate(true)
  const b = other.store.replicate(false)
  for (const s of [a, b]) s.on('error', () => {})
  a.pipe(b).pipe(a)
  const until = async (done) => {
    for (let i = 0; i < 200 && !(await done()); i++) {
      await Promise.all([ours.base.update(), other.base.update()])
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  await ours.base.append({ type: 'addWriter', pubkey: b4a.toString(other.base.local.key, 'hex') })
  await until(() => other.base.writable)
  for (const text of ['not json', '{', '{"type":"put","key":"deep","value":' + nested(200000) + '}']) await other.base.append(b4a.from(text))
  await other.base.append(b4a.from('{"type":"put","key":"theirs","value":1}'))
  await until(() => ours.base.view.get('theirs'))
  expect((await ours.base.view.get('theirs'))?.value).toBe(1)
  expect(await ours.base.view.get('deep')).toBe(null)
  a.destroy()
  b.destroy()
  await ours.base.close()
  await ours.store.close()

  const again = open('ours', ours.base.key, recordEncoding)
  await again.base.update()
  await again.base.append({ type: 'put', key: 'after', value: 2 })
  expect((await again.base.view.get('theirs'))?.value).toBe(1)
  expect((await again.base.view.get('after'))?.value).toBe(2)
  for (const { base, store } of [again, other]) { await base.close(); await store.close() }
  fs.rmSync(dir, { recursive: true, force: true })
}, 20000)

test('the encoding writes the same bytes as before', () => {
  const op = { type: 'put', key: 'place:x', value: { name: 'Zoë', lat: 1.5 } }
  expect(b4a.equals(c.encode(recordEncoding, op), c.encode(c.from('json'), op))).toBe(true)
  expect(c.decode(recordEncoding, c.encode(recordEncoding, op))).toEqual(op)
})
