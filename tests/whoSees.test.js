const { whoSees } = require('../src/lib/whoSees')

const all = (circles, people = 9, computers = 0) => ({ circles, people, computers })
const c = (name, people, computers = 0) => ({ name, people, computers })

test('names the circles, up to three', () => {
  expect(whoSees(all([c('Family', 3)]))).toBe('3 people in Family')
  expect(whoSees(all([c('Family', 3), c('Friends', 1)]))).toBe('3 people in Family and 1 person in Friends')
  expect(whoSees(all([c('Family', 3), c('Friends', 1), c('Work', 2)]))).toBe('3 people in Family, 1 person in Friends and 2 people in Work')
})

test('four or more circles are counted, each person once', () => {
  expect(whoSees(all([c('A', 3), c('B', 3), c('C', 3), c('D', 3)], 5, 1))).toBe('5 people and 1 computer in 4 circles')
})

test('a computer that watches counts too', () => {
  expect(whoSees(all([c('Family', 2, 1)]))).toBe('2 people and 1 computer in Family')
  expect(whoSees(all([c('Family', 0, 2)]))).toBe('2 computers in Family')
})

test('nobody', () => {
  for (const audience of [null, undefined, all([]), all([c('Family', 0)])]) expect(whoSees(audience)).toBeNull()
})
