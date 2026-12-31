import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { CopiedDataGate } from './CopiedData.jsx'

let container, root, events, calls, answers
beforeEach(() => {
  events = {}
  calls = []
  answers = {}
  window.pear = {
    call: async (method, args) => { calls.push([method, args]); return answers[method] ?? { ok: true } },
    on: (event, fn) => { events[event] = fn; return () => { delete events[event] } },
  }
  container = document.createElement('div')
  root = createRoot(container)
})
afterEach(() => act(() => root.unmount()))

const draw = () => act(async () => { root.render(<CopiedDataGate><p>map</p></CopiedDataGate>) })
const tap = (text) => act(async () => { [...container.querySelectorAll('button')].find((b) => b.textContent === text).click() })

test('the app shows as usual when the data is its own', async () => {
  answers['shell:data:copied'] = { copied: false }
  await draw()
  expect(container.textContent).toBe('map')
})

test('copied data: the page takes the place of the app, and starts over with a new account', async () => {
  answers['shell:data:copied'] = { copied: true }
  await draw()
  expect(container.textContent).toContain('copied from another phone')
  expect(container.textContent).not.toContain('map')

  calls = []
  await tap('Start on this phone')
  expect(calls).toEqual([['shell:onboarding:set', { complete: false }], ['shell:startOver', { reload: true }]])
})

test('it also shows when the shell finds out later, and a failure can be tried again', async () => {
  answers['shell:data:copied'] = { copied: false }
  await draw()
  act(() => events['data:copied']({}))
  expect(container.textContent).toContain('copied from another phone')

  answers['shell:startOver'] = { ok: false, error: 'no space left' }
  await tap('Start on this phone')
  expect(document.querySelector('[role=alertdialog]').textContent).toBe('That did not workno space leftOK')
  await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'OK').click())
  expect(document.querySelector('[role=alertdialog]')).toBeNull()
  expect(container.textContent).toContain('Start on this phone')
})

test('a restore starts over first, only once a file and password are there', async () => {
  answers['shell:data:copied'] = { copied: true }
  answers['shell:importFile'] = { ok: true, contents: '{}' }
  await draw()
  await tap('Restore from a backup')
  await tap('Choose backup file')
  expect(calls.map(([m]) => m)).not.toContain('shell:startOver')

  const input = container.querySelector('input')
  act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'password')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  calls = []
  await tap('Restore')
  expect(calls.map(([m]) => m)).toEqual(['shell:startOver', 'account:restore', 'shell:onboarding:set', 'shell:worklet:restart'])
})
