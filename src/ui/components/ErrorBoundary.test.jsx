import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from './ErrorBoundary.jsx'

test('shows a message instead of a blank page, and Reload draws the app again', () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  const onReload = jest.fn()
  let broken = true
  const App = () => { if (broken) throw new Error('bad name'); return <p>map</p> }
  const container = document.createElement('div')
  document.body.appendChild(container)
  act(() => { createRoot(container).render(<ErrorBoundary onReload={onReload}><App /></ErrorBoundary>) })
  expect(container.textContent).toContain('Something went wrong')
  expect(container.textContent).toContain('bad name')

  broken = false
  act(() => { container.querySelector('button').click() })
  expect(onReload).toHaveBeenCalledTimes(1)
  expect(container.textContent).toBe('map')
  log.mockRestore()
})
