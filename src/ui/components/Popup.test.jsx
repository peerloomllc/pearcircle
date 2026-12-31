/** @jest-environment jsdom */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Popup, ErrorPopup } from './Popup.jsx'
import { _backStack } from '../lib/back.js'

global.IS_REACT_ACT_ENVIRONMENT = true
let root, before
beforeEach(() => {
  document.body.innerHTML = '<button id="before">Open</button><div id="app"></div>'
  before = document.getElementById('before')
  before.focus()
  root = createRoot(document.getElementById('app'))
})
afterEach(() => act(() => root.unmount()))
const draw = (el) => act(() => root.render(el))
const boxes = () => [...document.querySelectorAll('[data-popup]')]
const key = (k, shiftKey = false) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, cancelable: true, bubbles: true })) })

test('a question has Cancel on the left, takes the focus and gives it back', () => {
  const onClose = jest.fn()
  draw(<Popup title='Leave circle?' text='Really?' confirmLabel='Leave' onConfirm={() => {}} onClose={onClose} />)
  const [box] = boxes()
  expect([...box.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Cancel', 'Leave'])
  expect(box.getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(box.getAttribute('aria-labelledby')).textContent).toBe('Leave circle?')
  expect(document.activeElement).toBe(box)
  key('Tab'); expect(document.activeElement.textContent).toBe('Cancel')
  key('Tab', true); expect(document.activeElement.textContent).toBe('Leave')
  key('Tab'); expect(document.activeElement.textContent).toBe('Cancel')
  draw(null)
  expect(document.activeElement).toBe(before)
})

test('Esc and Back do the same as Cancel, but not while it is busy', () => {
  const onClose = jest.fn()
  draw(<Popup title='Leave circle?' confirmLabel='Leave' onConfirm={() => {}} onClose={onClose} />)
  key('Escape')
  act(() => { expect(_backStack.at(-1)()).toBe(true) })
  expect(onClose).toHaveBeenCalledTimes(2)
  draw(<Popup title='Leave circle?' busy confirmLabel='Leave' onConfirm={() => {}} onClose={onClose} />)
  key('Escape')
  act(() => { expect(_backStack.at(-1)()).toBe(true) })
  expect(onClose).toHaveBeenCalledTimes(2)
  draw(null)
  expect(_backStack).toHaveLength(0)
})

test('an error over a question: Esc closes only the error', () => {
  const question = jest.fn(); const error = jest.fn()
  const ask = (text) => draw(<Popup title='Remove?' text={<><b>Anna</b><ErrorPopup text={text} onClose={error} /></>} confirmLabel='Remove' onConfirm={() => {}} onClose={question} />)
  ask(null)
  ask('No one is online')
  expect(boxes()).toHaveLength(2)
  const box = document.querySelector('[role=alertdialog]')
  expect(box.textContent).toBe('That did not workNo one is onlineOK')
  key('Escape')
  act(() => { _backStack.at(-1)() })
  expect(error).toHaveBeenCalledTimes(2)
  expect(question).not.toHaveBeenCalled()
})
