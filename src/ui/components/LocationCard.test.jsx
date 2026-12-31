/** @jest-environment jsdom */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { LocationCard } from './LocationCard.jsx'
import { _backStack } from '../lib/back.js'

global.IS_REACT_ACT_ENVIRONMENT = true
let root
beforeEach(() => {
  document.body.innerHTML = '<div id="app"></div>'
  root = createRoot(document.getElementById('app'))
})
afterEach(() => act(() => root.unmount()))
const draw = (el) => act(() => root.render(el))
const box = () => document.querySelector('[data-popup]')

test('says what Google Play asks for, with a way to say no', () => {
  const onContinue = jest.fn()
  const onNotNow = jest.fn()
  draw(<LocationCard onContinue={onContinue} onNotNow={onNotNow} />)
  expect(box().textContent).toContain('PearCircle collects location data to show your circles where you are, tell them when you arrive at or leave a place and record your trips, even when the app is closed or not in use.')
  expect(box().textContent).not.toContain('Allow all the time')
  const [no, yes] = box().querySelectorAll('button')
  expect([no.textContent, yes.textContent]).toEqual(['Not now', 'Continue'])
  act(() => no.click()); expect(onNotNow).toHaveBeenCalledTimes(1)
  act(() => yes.click()); expect(onContinue).toHaveBeenCalledTimes(1)
})

test('Back means Not now', () => {
  const onContinue = jest.fn()
  const onNotNow = jest.fn()
  draw(<LocationCard always onContinue={onContinue} onNotNow={onNotNow} />)
  expect(box().textContent).toContain('On the next screen, choose Allow all the time.')
  act(() => { _backStack[_backStack.length - 1]() })
  expect(onNotNow).toHaveBeenCalledTimes(1)
  expect(onContinue).not.toHaveBeenCalled()
})
