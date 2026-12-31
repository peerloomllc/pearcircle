// Pop-ups (DESIGN-RULES 9 and 10), after PearPetal.
import React, { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { WarningCircle } from '@phosphor-icons/react'
import { colors, typography, spacing, radius } from '../theme.js'
import { useBackHandler } from '../lib/back.js'
import { zoomBackOnMap } from '../lib/zoom.js'

// A window over the app: takes the focus so a screen reader announces it, keeps the
// Tab key inside, closes on Esc and gives the focus back.
export function useWindowKeys (box, onEsc) {
  const before = useRef(document.activeElement)
  const esc = useRef(onEsc); esc.current = onEsc
  useEffect(() => {
    if (box.current && !box.current.contains(document.activeElement)) box.current.focus({ preventScroll: true })
    const onKey = (e) => {
      if (!box.current || [...document.querySelectorAll('[data-popup]')].pop() !== box.current) return
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); esc.current() }
      if (e.key !== 'Tab') return
      const all = [...box.current.querySelectorAll('button:not(:disabled), input, textarea, a[href]')]
      const at = all.indexOf(document.activeElement)
      if (!all.length || (e.shiftKey ? at <= 0 : at === all.length - 1 || at < 0)) { e.preventDefault(); (e.shiftKey ? all[all.length - 1] : all[0])?.focus() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (before.current?.isConnected && before.current !== document.body) before.current.focus({ preventScroll: true })
      zoomBackOnMap()
    }
  }, [])
}

// With the keyboard open the page does not get smaller, it moves up. This is the
// part still shown, or null without a keyboard.
export function useShown () {
  const [shown, setShown] = useState(null)
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    // Zoomed in, the part shown is smaller too: leave the window as it is.
    const fit = () => { if (vv.scale < 1.01) setShown(document.documentElement.clientHeight - vv.height > 100 ? { top: vv.offsetTop, height: vv.height } : null) }
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    return () => { vv.removeEventListener('resize', fit); vv.removeEventListener('scroll', fit) }
  }, [])
  // Once more when it stands still: the window can still shrink after the first one.
  useEffect(() => {
    if (!shown) return
    const show = () => document.activeElement?.scrollIntoView({ block: 'nearest' })
    show()
    const t = setTimeout(show, 300)
    return () => clearTimeout(t)
  }, [shown?.height])
  return shown
}

const button = {
  flex: 1, minHeight: 44, padding: '12px 16px', borderRadius: radius.md, cursor: 'pointer',
  fontFamily: typography.fontFamily, fontSize: 14, fontWeight: 400,
}

// A question (Cancel on the left) or, without onConfirm, a message with one button.
// Without onClose it cannot be closed, for something that is running.
export function Popup ({ title, text, error = false, busy = false, confirmLabel, danger = false, onConfirm, onClose, closeLabel = onConfirm ? 'Cancel' : 'OK' }) {
  const box = useRef(null)
  const id = useId()
  const close = () => { if (!busy) onClose?.() }
  useBackHandler(() => { close(); return true })
  useWindowKeys(box, close)
  const shown = useShown()
  return createPortal(
    <div style={{
      position: 'fixed', left: 0, right: 0, top: shown ? shown.top : 0, height: shown ? shown.height : '100%', zIndex: 430, boxSizing: 'border-box',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(0,0,0,0.6)', padding: spacing.lg,
    }}>
      <div
        ref={box} data-popup tabIndex={-1} role={error ? 'alertdialog' : 'dialog'} aria-modal='true'
        aria-labelledby={id + 't'} aria-describedby={text ? id + 'd' : undefined}
        style={{
          width: '100%', maxWidth: 400, maxHeight: '100%', overflowY: 'auto', boxSizing: 'border-box', outline: 'none',
          background: colors.surface.elevated, border: `1px solid ${colors.border}`, borderRadius: radius.lg,
          padding: spacing.lg, textAlign: 'center', fontFamily: typography.fontFamily,
          display: 'flex', flexDirection: 'column', gap: spacing.md,
        }}>
        {busy && !onConfirm && (
          <span data-testid='popup-spinner' style={{
            width: 28, height: 28, borderRadius: '50%', margin: '0 auto', boxSizing: 'border-box',
            border: `3px solid ${colors.border}`, borderTopColor: colors.primary,
            animation: 'pearcircle-focus-spin 0.8s linear infinite',
          }} />
        )}
        {error && <WarningCircle size={40} weight='fill' color={colors.error} style={{ margin: '0 auto', flexShrink: 0 }} />}
        <div id={id + 't'} style={{ ...typography.heading, color: colors.text.primary }}>{title}</div>
        {text && <div id={id + 'd'} style={{ ...typography.body, color: colors.text.secondary, lineHeight: 1.5 }}>{text}</div>}
        {(onConfirm || (onClose && !busy)) && (
          <div style={{ display: 'flex', gap: spacing.sm }}>
            {onClose && (
              <button
                onClick={close} disabled={busy}
                style={onConfirm
                  ? { ...button, background: 'transparent', color: colors.text.secondary, border: `1px solid ${colors.border}`, opacity: busy ? 0.5 : 1 }
                  : { ...button, background: colors.primary, color: colors.text.onPrimary, border: 'none' }}
              >{closeLabel}</button>
            )}
            {onConfirm && (
              <button
                data-haptic={danger ? 'warn' : 'light'} onClick={onConfirm} disabled={busy}
                style={{ ...button, background: danger ? colors.error : colors.primary, color: colors.text.onPrimary, border: 'none', opacity: busy ? 0.7 : 1 }}
              >{busy ? '...' : confirmLabel}</button>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

export function ErrorPopup ({ text, onClose }) {
  return text ? <Popup error title='That did not work' text={text} onClose={onClose} /> : null
}
