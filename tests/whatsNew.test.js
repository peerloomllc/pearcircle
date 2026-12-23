// The What's new pop-up's notes (whats-new.json, written by the release script)
// are what src/ui/whatsNew.js reads: newest first, ten at most, no Markdown
// left but bold. The rules are tested in peerloom-release/whats-new.
const entries = require('../whats-new.json')
const { whatsNew, compareVersions } = require('../src/ui/whatsNew.js')

test('whats-new.json is well formed, and the window opens for it', () => {
  expect(entries.length).toBeGreaterThanOrEqual(3)
  expect(entries.length).toBeLessThanOrEqual(10)
  entries.forEach((e, i) => {
    expect(e.version).toMatch(/^\d+\.\d+\.\d+$/)
    if (i) expect(compareVersions(entries[i - 1].version, e.version)).toBeGreaterThan(0)
    expect(e.sections.length).toBeGreaterThan(0)
    for (const s of e.sections) {
      for (const item of s.items) {
        expect(item).not.toMatch(/^#|`|\]\(/)
        expect(item.split('**').length % 2).toBe(1)
      }
    }
  })
  const { version } = entries[0]
  expect(whatsNew(entries, { version, seen: entries[entries.length - 1].version }).sections.length).toBeGreaterThan(0)
  expect(whatsNew(entries, { version, seen: null, used: false }).sections).toBe(null)
})
