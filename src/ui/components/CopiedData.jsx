// Shown in place of the app when its data was copied from another phone. The
// worklet refuses to open a copy: two phones writing the same circle would
// damage it for everyone.
import { useEffect, useState } from 'react'
import { colors, typography, spacing, radius } from '../theme.js'
import { ErrorPopup } from './Popup.jsx'
import { RestoreBackupFlow } from './BackupSection.jsx'

const startOver = async (reload) => {
  const r = await window.pear.call('shell:startOver', { reload })
  if (r?.ok !== true) throw new Error(r?.error || 'Could not start. Close the app and open it again.')
}

export function CopiedDataGate ({ children }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    // The shell may have found out before this page was there to hear it.
    window.pear.call('shell:data:copied').then((r) => { if (r?.copied) setCopied(true) })
    return window.pear.on('data:copied', () => setCopied(true))
  }, [])
  return copied ? <CopiedDataPage /> : children
}

export function CopiedDataPage () {
  const [restoring, setRestoring] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.pear.call('shell:onboarding:set', { complete: false })
      await startOver(true)
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }

  return (
    <div style={{
      minHeight: '100vh', boxSizing: 'border-box', background: colors.surface.base,
      padding: `calc(env(safe-area-inset-top, 24px) + ${spacing.xl}px) ${spacing.lg}px ${spacing.xl}px`,
      display: 'flex', flexDirection: 'column', justifyContent: 'center', textAlign: 'center',
    }}>
      <h1 style={{ ...typography.heading, color: colors.text.primary, margin: 0 }}>Your PearCircle data was copied from another phone</h1>
      <p style={{ ...typography.body, color: colors.text.secondary, margin: `${spacing.sm}px 0 ${spacing.lg}px`, lineHeight: 1.6 }}>
        To keep your circles safe, this phone needs to start on its own. If you have a PearCircle backup file, restore it to get your name and circles back. If not, start here and ask for a new invite to each circle.
      </p>
      {restoring
        ? <RestoreBackupFlow before={() => startOver(false)} onCancel={() => setRestoring(false)} />
        : (
          <>
            <button style={button(colors.primary, colors.text.onPrimary)} disabled={busy} onClick={start}>{busy ? 'Starting...' : 'Start on this phone'}</button>
            <button style={{ ...button('transparent', colors.text.primary), border: `1px solid ${colors.border}`, marginTop: spacing.sm }} disabled={busy} onClick={() => setRestoring(true)}>Restore from a backup</button>
          </>
          )}
      <ErrorPopup text={error} onClose={() => setError(null)} />
    </div>
  )
}

const button = (background, color) => ({
  width: '100%', padding: '12px', borderRadius: radius.md, background, color,
  border: 'none', cursor: 'pointer',
  fontFamily: typography.fontFamily, fontWeight: 500, fontSize: 14,
})
