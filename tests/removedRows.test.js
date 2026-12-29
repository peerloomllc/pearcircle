const { someoneWasRemoved, isRemoved } = require('../src/lib/removedRows')
const { shouldRetrySupersede, supersedePendingNext, supersedeFailureMessage } = require('../src/lib/supersedeApply')

const viewOf = (rows) => ({
  get: async (key) => (key in rows ? { key, value: rows[key] } : null),
  async * createReadStream ({ gt, lt }) { for (const key of Object.keys(rows).sort()) if (key > gt && key < lt) yield { key, value: rows[key] } },
})
const circle = { circle: { name: 'Family' }, 'member:a': { joinedAt: 10 }, 'watcher:d': { ts: 10 } }

test('nobody removed', async () => {
  const view = viewOf({ ...circle, 'left:b': { leftAt: 20 }, 'hidden:a': { ts: 20 } })
  expect(await someoneWasRemoved(view)).toBe(false)
  expect(await isRemoved(view, 'a')).toBe(false)
  expect(await isRemoved(view, 'd')).toBe(false)
  expect(await isRemoved(view, 'x')).toBe(false)
})

test('a removed member and a removed desktop', async () => {
  const member = viewOf({ ...circle, 'removed:a': { ts: 20 } })
  expect(await someoneWasRemoved(member)).toBe(true)
  expect(await isRemoved(member, 'a')).toBe(true)
  expect(await isRemoved(member, 'd')).toBe(false)
  const desktop = viewOf({ ...circle, 'watcherRemoved:d': { ts: 20 } })
  expect(await someoneWasRemoved(desktop)).toBe(true)
  expect(await isRemoved(desktop, 'd')).toBe(true)
  expect(await isRemoved(desktop, 'a')).toBe(false)
})

test('someone who came back is in again, but still counts as removed once', async () => {
  const view = viewOf({ ...circle, 'member:a': { joinedAt: 30 }, 'removed:a': { ts: 20 } })
  expect(await isRemoved(view, 'a')).toBe(false)
  expect(await someoneWasRemoved(view)).toBe(true)
})

test('no notice after a removal is final, also for one still waiting', () => {
  expect(shouldRetrySupersede('someone_removed', 0)).toBe(false)
  const prev = { newCircleId: 'n', attempts: 2, since: 1 }
  expect(supersedePendingNext({ prev, newCircleId: 'n', result: { ok: false, reason: 'someone_removed' } }).action).toBe('clear')
  expect(supersedeFailureMessage('someone_removed')).toContain('Send the new invite')
})
