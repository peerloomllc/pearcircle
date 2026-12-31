import { useEffect, useRef } from 'react'

// Module-level LIFO stack for hardware-back handlers. Each component
// that wants to claim back uses useBackHandler() to push its handler
// while it's "active" (sheet open, focus set, etc.). The shell's
// BackHandler emits a `back:pressed` event; App walks this stack
// from the top (most recently pushed = innermost UI), and the first
// handler to return true consumes the event. If none consume, App
// falls through to `shell:exitApp`. Mirrors React's render-order
// nesting so an inner sheet/modal naturally dismisses first.
export const _backStack = []
// For code outside React (the QR scanner): push a handler, get back a remover.
export function pushBackHandler (fn) {
  _backStack.push(fn)
  return () => {
    const i = _backStack.lastIndexOf(fn)
    if (i >= 0) _backStack.splice(i, 1)
  }
}

export function useBackHandler (handler, active = true) {
  const handlerRef = useRef(handler)
  useEffect(() => { handlerRef.current = handler }, [handler])
  useEffect(() => {
    if (!active) return
    const wrapped = () => handlerRef.current?.()
    _backStack.push(wrapped)
    return () => {
      const i = _backStack.lastIndexOf(wrapped)
      if (i >= 0) _backStack.splice(i, 1)
    }
  }, [active])
}
