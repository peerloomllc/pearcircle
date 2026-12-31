// The list behind About > Open source licenses. scripts/licenses.mjs writes it.
test('every package in the app has a license text, build tools are left out', () => {
  const all = require('../licenses.json').flatMap((g) => g.texts.flatMap((t) => t.packages.map((name) => ({ license: g.license, text: t.text, name }))))
  for (const p of all) expect([p.name, p.license !== 'Unknown' && p.text.length > 300]).toEqual([p.name, true])
  const find = (start) => all.find((p) => p.name.startsWith(start))
  for (const name of ['react 19', 'react-native 0', 'hyperswarm 4', 'bare-process ', 'maplibre-gl ', '@mapbox/jsonlint-lines-primitives ', 'Manrope']) expect([name, !!find(name)]).toEqual([name, true])
  expect(find('metro ')).toBeUndefined()
})
