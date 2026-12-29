// When a screen cannot be drawn, React takes the whole app off the page. This
// shows a message in its place, and Reload draws the app again from the start.
// After PearOffice's ErrorBoundary.jsx.
import React, { Component } from 'react'
import { colors, typography, spacing, radius } from '../theme.js'

export class ErrorBoundary extends Component {
  constructor (props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError (error) {
    return { error }
  }

  // Nothing is sent anywhere: the text on screen is how a report reaches us.
  componentDidCatch (error, info) {
    console.error('[pearcircle] could not draw', error, info?.componentStack)
  }

  render () {
    const { error } = this.state
    if (!error) return this.props.children
    const reload = () => {
      this.props.onReload?.()
      this.setState({ error: null })
    }
    return (
      <div role='alert' style={{
        minHeight: '100vh', boxSizing: 'border-box', background: colors.surface.base,
        padding: `calc(env(safe-area-inset-top, 24px) + ${spacing.xl}px) ${spacing.lg}px ${spacing.xl}px`,
        display: 'flex', flexDirection: 'column', justifyContent: 'center', textAlign: 'center',
      }}>
        <h1 style={{ ...typography.heading, color: colors.text.primary, margin: 0 }}>Something went wrong</h1>
        <p style={{ ...typography.body, color: colors.text.secondary, margin: `${spacing.sm}px 0 ${spacing.lg}px` }}>
          Your circles are still on this device. If it keeps happening, send us the text below and we will fix it.
        </p>
        <button
          onClick={reload}
          style={{
            width: '100%', padding: '12px', borderRadius: radius.md,
            background: colors.primary, color: colors.text.onPrimary,
            border: 'none', cursor: 'pointer',
            fontFamily: typography.fontFamily, fontWeight: 500, fontSize: 14,
          }}>
          Reload
        </button>
        <p style={{ ...typography.caption, color: colors.text.secondary, marginTop: spacing.lg, overflowWrap: 'anywhere' }}>
          {String(error?.message || error).slice(0, 300)}
        </p>
      </div>
    )
  }
}
