const { PLACE_TYPES, validPlaceType, guessPlaceType, placeTypeOf, nextPlaceType } = require('../src/lib/placeType')

describe('place type', () => {
  test('a set type wins over the name guess', () => {
    expect(placeTypeOf({ name: "Grandma's", type: 'home' })).toBe('home')
    expect(placeTypeOf({ name: 'Park Street office', type: 'school' })).toBe('school')
  })

  test('no type, or an unknown one, falls back to the name guess', () => {
    expect(placeTypeOf({ name: "Sam's house" })).toBe('home')
    expect(placeTypeOf({ name: "Grandma's" })).toBe(null)
    expect(placeTypeOf({ name: 'Work', type: 'spaceport' })).toBe('work')
    expect(placeTypeOf(null)).toBe(null)
  })

  test('every type the name guess gives is a known type', () => {
    for (const n of ['home', 'office', 'campus', 'yoga', 'mosque', 'mall', 'trail', 'vet', 'pub', 'airport', 'friends']) {
      expect(validPlaceType(guessPlaceType(n))).toBe(true)
    }
    expect(PLACE_TYPES).toHaveLength(11)
  })

  test('create and update: keep, set, clear and refuse', () => {
    expect(nextPlaceType(undefined, undefined)).toBeUndefined()
    expect(nextPlaceType(undefined, 'home')).toBe('home')
    expect(nextPlaceType('home', undefined)).toBe('home') // a rename keeps it
    expect(nextPlaceType('home', 'school')).toBe('school')
    expect(nextPlaceType('home', null)).toBeUndefined()
    expect(nextPlaceType('spaceport', undefined)).toBeUndefined()
    expect(() => nextPlaceType(undefined, 'spaceport')).toThrow(/type must be one of/)
    expect(() => nextPlaceType(undefined, 7)).toThrow(/type must be one of/)
  })
})
