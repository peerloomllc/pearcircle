import { addPlaceToCircles } from './addPlace.js'

const place = { name: 'Home', lat: 1, lon: 2, radiusMeters: 150 }

describe('addPlaceToCircles', () => {
  test('makes one place per circle, in order', async () => {
    const calls = []
    const call = async (method, args) => { calls.push([method, args]); return { ok: true } }
    const r = await addPlaceToCircles(call, ['a', 'b'], place)
    expect(r).toEqual({ added: ['a', 'b'], failed: [] })
    expect(calls).toEqual([
      ['place:create', { circleId: 'a', ...place }],
      ['place:create', { circleId: 'b', ...place }],
    ])
  })

  test('one failing circle does not stop the others', async () => {
    const call = async (method, { circleId }) => {
      if (circleId === 'b') throw new Error('circle closed')
      if (circleId === 'c') return { ok: false }
      return { ok: true }
    }
    const r = await addPlaceToCircles(call, ['a', 'b', 'c', 'd'], place)
    expect(r.added).toEqual(['a', 'd'])
    expect(r.failed).toEqual([
      { circleId: 'b', error: 'circle closed' },
      { circleId: 'c', error: 'Could not save place' },
    ])
  })
})
