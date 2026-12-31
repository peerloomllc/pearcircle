const { pagePolicy, isOwnMap } = require('../src/lib/pagePolicy')
const { STREET_STYLE_URL, satelliteStyleUrl } = require('../src/ui/lib/mapStyles')

const part = (policy, name) => policy.split('; ').find((p) => p.startsWith(name + ' '))

test('the two built-in maps are not an own map', () => {
  for (const url of [null, undefined, '', STREET_STYLE_URL, satelliteStyleUrl('abcdefgh')]) expect(isOwnMap(url)).toBe(false)
  for (const url of ['https://example.com/style.json', 'http://192.168.1.5:8080/style.json', 'https://tiles.openfreemap.org.example.com/x']) expect(isOwnMap(url)).toBe(true)
})

test('the page reaches the map services and GitHub only', () => {
  const policy = pagePolicy({ script: "'nonce-1'", styleUrl: STREET_STYLE_URL })
  expect(part(policy, 'connect-src')).toBe('connect-src https://api.github.com https://tiles.openfreemap.org https://api.maptiler.com')
  expect(part(policy, 'script-src')).toBe("script-src 'nonce-1'")
  expect(policy.startsWith("default-src 'none'; ")).toBe(true)
})

test('with an own map address the page may reach any address, but runs no other code', () => {
  const policy = pagePolicy({ script: "'nonce-1'", styleUrl: 'https://example.com/style.json' })
  expect(part(policy, 'connect-src')).toMatch(/ https: http:$/)
  expect(part(policy, 'img-src')).toMatch(/ https: http:$/)
  expect(part(policy, 'script-src')).toBe("script-src 'nonce-1'")
})
