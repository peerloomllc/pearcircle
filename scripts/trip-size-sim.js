// Simulated 20 km drive: 1 fix/s, ~14 m/s, straight roads with turns and curves, 3 m GPS noise.
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())
const M = 111320, lat0 = 40.71, cos = Math.cos(lat0 * Math.PI / 180)
let x = 0, y = 0, hd = 0, ts = 1764600000000, d = 0, pts = []
while (d < 20000) {
  const r = rnd(); if (r < 0.004) hd += (rnd() < 0.5 ? 1 : -1) * Math.PI / 2; else if (r < 0.05) hd += (rnd() - 0.5) * 0.08
  const v = 14 + gauss(); x += v * Math.cos(hd); y += v * Math.sin(hd); d += v; ts += 1000
  pts.push([lat0 + (y + 3 * gauss()) / M, -74 + (x + 3 * gauss()) / (M * cos), ts])
}
function perp (p, a, b) { // metres
  const P = q => [(q[1] + 74) * M * cos, (q[0] - lat0) * M]; const [px, py] = P(p), [ax, ay] = P(a), [bx, by] = P(b)
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy; let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0; t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}
function dp (pts, tol) {
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1; const st = [[0, pts.length - 1]]
  while (st.length) { const [i, j] = st.pop(); let m = -1, md = 0; for (let k = i + 1; k < j; k++) { const dd = perp(pts[k], pts[i], pts[j]); if (dd > md) { md = dd; m = k } } if (md > tol) { keep[m] = 1; st.push([i, m], [m, j]) } }
  return pts.filter((_, k) => keep[k])
}
const round = p => [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5, p[2]]
const kb = a => (JSON.stringify(a).length / 1024).toFixed(1) + ' KB'
console.log('points', pts.length, 'raw', kb(pts))
console.log('rounded to 5 decimals', kb(pts.map(round)))
for (const t of [3, 5, 10]) { const s = dp(pts, t).map(round); console.log(`simplified ${t} m + rounded: ${s.length} points, ${kb(s)}`) }
// encoded-polyline style string (Google algorithm) for comparison, ts as delta seconds
function enc (v) { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5 } return s + String.fromCharCode(v + 63) }
const s5 = dp(pts, 5); let pl = 0, pn = 0, pt = s5[0][2], str = ''
for (const p of s5) { const a = Math.round(p[0] * 1e5), b = Math.round(p[1] * 1e5), t = Math.round((p[2] - pt) / 1000); str += enc(a - pl) + enc(b - pn) + enc(t); pl = a; pn = b; pt = p[2] }
console.log('simplified 5 m + encoded string', (str.length / 1024).toFixed(1) + ' KB')
