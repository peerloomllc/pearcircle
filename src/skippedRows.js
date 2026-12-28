// Rows an older version skipped (proposal 2026-12-28-skipped-rows). Autobase
// runs each entry through `apply` once, so a device whose version did not know
// a kind of row yet never gets it, not even after it updates. This finds those
// rows among the entries the device already applied, so they can be appended
// again unchanged.
//
// These kinds came after 1.0.0. Do not add more: a new kind of row waits until
// every member's version knows it, as `coowner:` does (DECISIONS.md, 2026-12-28).

const b4a = require('b4a')

const KINDS = ['removed:', 'lastknownCore:', 'supersede:', 'hidden:', 'pseeder:', 'watcher:', 'watcherRemoved:']

const rowTime = (v) => v.ts || v.postedAt || v.updatedAt || 0

// The put ops whose row is missing from the view, oldest first. Reads stored
// blocks only, nothing is downloaded.
async function findSkippedRows (base) {
  const found = new Map() // row key -> Map(signature -> op)
  for await (const { key, value } of base.system.list()) {
    const core = base._makeWriterCore(key)
    try {
      await core.ready()
      for (let i = 0; i < value.length; i++) {
        const block = await core.get(i, { wait: false })
        const bytes = block && block.node && block.node.value
        if (!bytes || !bytes.length) continue
        let op
        try { op = JSON.parse(b4a.toString(bytes)) } catch { continue }
        if (op?.type !== 'put' || typeof op.key !== 'string' || !KINDS.some((k) => op.key.startsWith(k))) continue
        // Without a signature (removals before 1.1.5) only the owner's own
        // writer counts, so adding it again would do nothing.
        if (typeof op.value?.sig !== 'string') continue
        if (!found.has(op.key)) found.set(op.key, new Map())
        found.get(op.key).set(op.value.sig, op)
      }
    } finally {
      await core.close().catch(() => {})
    }
  }
  const missing = []
  for (const [rowKey, ops] of found) {
    if (await base.view.get(rowKey)) continue
    // No time in these, so two different ones cannot be put in order.
    if (rowKey.startsWith('lastknownCore:') && ops.size > 1) continue
    missing.push(...ops.values())
  }
  return missing.sort((a, b) => rowTime(a.value) - rowTime(b.value))
}

module.exports = { findSkippedRows }
