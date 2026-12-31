// The page can be zoomed with two fingers, except on the map, where they zoom the
// map. So go back to normal size once only the map is left: from there the page
// could not be made smaller again.
export function zoomBackOnMap () {
  if (!(window.visualViewport?.scale > 1.01) || document.querySelector('[data-popup], [data-page]')) return
  const meta = document.querySelector('meta[name="viewport"]')
  const content = meta.content
  meta.content = content + ', maximum-scale=1'
  setTimeout(() => { meta.content = content }, 300)
}
