// Picture cards for first-run onboarding (mockup approved by Tim 2026-12-01:
// https://claude.ai/artifact/4ewAttATeYsCiWxf7c9UL4). Inline SVG on the theme
// variables, so light and dark both work. The moving parts are the `.pcpic-*`
// classes below, injected once and still under Reduce motion.

const P = 'var(--color-primary)'
const A = 'var(--color-accent)'
const W = 'var(--color-warn)'
const T2 = 'var(--color-text-secondary)'
const INK = 'var(--color-text-primary)'
const BORDER = 'var(--color-border)'
const CARD = 'var(--color-surface-card)'
const ELEV = 'var(--color-surface-elevated)'
const BASE = 'var(--color-surface-base)'
const MAP = 'var(--color-surface-input)'

const CSS = `
.pcpic { display: block; width: 100%; max-width: 340px; height: auto; align-self: center; }
.pcpic-ping { transform-box: fill-box; transform-origin: center; animation: pcpic-ping 2.4s ease-out infinite; }
.pcpic-d1 { animation-delay: .8s; } .pcpic-d2 { animation-delay: 1.6s; }
.pcpic-walk { animation: pcpic-walk 6s ease-in-out infinite; }
.pcpic-walk2 { animation: pcpic-walk2 7s ease-in-out infinite; }
.pcpic-dash { animation: pcpic-dash 3s linear infinite; }
.pcpic-z { animation: pcpic-z 3s ease-out infinite; }
.pcpic-dot { animation: pcpic-travel 2.4s ease-in-out infinite; }
.pcpic-dot2 { animation: pcpic-travel 2.4s ease-in-out 1.2s infinite; }
.pcpic-move { animation: pcpic-move 4.8s ease-in-out infinite; }
.pcpic-l1 { --dx: -84px; --dy: -36px; animation: pcpic-send 4s ease-in-out infinite; }
.pcpic-l2 { --dx: 84px; --dy: -36px; animation: pcpic-send 4s ease-in-out infinite; }
.pcpic-l3 { --dx: 0px; --dy: 58px; animation: pcpic-send 4s ease-in-out infinite; }
.pcpic-join { transform-box: fill-box; transform-origin: center; animation: pcpic-join 4s ease-out infinite; }
@keyframes pcpic-ping { 0% { transform: scale(.4); opacity: .8; } 100% { transform: scale(2.2); opacity: 0; } }
@keyframes pcpic-walk { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(18px, -10px); } }
@keyframes pcpic-walk2 { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(-14px, 8px); } }
@keyframes pcpic-dash { to { stroke-dashoffset: -40; } }
@keyframes pcpic-z { 0% { transform: translate(0, 0); opacity: 0; } 20% { opacity: 1; } 100% { transform: translate(12px, -24px); opacity: 0; } }
@keyframes pcpic-travel { 0% { transform: translateX(0); opacity: 0; } 15%, 85% { opacity: 1; } 100% { transform: translateX(112px); opacity: 0; } }
@keyframes pcpic-move { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(22px, -12px); } }
@keyframes pcpic-send { 0% { transform: translate(0, 0); opacity: 0; } 15%, 70% { opacity: 1; } 85%, 100% { transform: translate(var(--dx), var(--dy)); opacity: 0; } }
@keyframes pcpic-join { 0%, 70% { transform: scale(0); opacity: 0; } 82% { transform: scale(1.15); opacity: 1; } 90%, 100% { transform: scale(1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .pcpic-ping, .pcpic-walk, .pcpic-walk2, .pcpic-dash, .pcpic-z, .pcpic-dot, .pcpic-dot2, .pcpic-move,
  .pcpic-l1, .pcpic-l2, .pcpic-l3, .pcpic-join { animation: none; }
  .pcpic-extra { opacity: 0; }
}
`

if (typeof document !== 'undefined' && !document.getElementById('pearcircle-setup-pictures')) {
  const styleEl = document.createElement('style')
  styleEl.id = 'pearcircle-setup-pictures'
  styleEl.textContent = CSS
  document.head.appendChild(styleEl)
}

const label = { fill: T2, fontSize: 11, fontFamily: 'inherit' }

function Pin ({ x, y, color, s = 1 }) {
  // A map pin whose tip is at (x, y + 16 * s).
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      <path d='M0 16 c-8 -10 -12 -16 -12 -22 a12 12 0 0 1 24 0 c0 6 -4 12 -12 22 z' style={{ fill: color }} />
      <circle cx='0' cy='-6' r='5' style={{ fill: BASE }} />
    </g>
  )
}

function Person ({ cx, cy, color, r = 16 }) {
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} style={{ fill: CARD, stroke: color }} strokeWidth='2.5' />
      <circle cx={cx} cy={cy - 5} r='5' fill='none' style={{ stroke: color }} strokeWidth='2' />
      <path d={`M${cx - 8} ${cy + 8} c2 -4 5 -6 8 -6 s6 2 8 6`} fill='none' style={{ stroke: color }} strokeWidth='2' strokeLinecap='round' />
    </g>
  )
}

// Welcome: three people's pins on a map, inside one circle.
export function CircleMap () {
  return (
    <svg className='pcpic' viewBox='0 0 340 190' role='img' aria-label='A map with three people in a circle, each sharing where they are with the others'>
      <rect width='340' height='190' rx='14' style={{ fill: MAP }} />
      <path d='M0 60 C70 50 120 90 200 80 S300 40 340 50' fill='none' style={{ stroke: ELEV }} strokeWidth='10' />
      <path d='M90 0 C100 60 80 120 110 190' fill='none' style={{ stroke: ELEV }} strokeWidth='8' />
      <path d='M240 190 C230 140 260 110 250 0' fill='none' style={{ stroke: ELEV }} strokeWidth='6' />
      <circle className='pcpic-dash' cx='170' cy='95' r='66' fill='none' style={{ stroke: P }} strokeWidth='1.5' strokeDasharray='4 6' opacity='.7' />
      <circle className='pcpic-ping pcpic-extra' cx='120' cy='54' r='10' fill='none' style={{ stroke: P }} strokeWidth='2' />
      <Pin x={120} y={60} color={P} />
      <g className='pcpic-walk'>
        <circle className='pcpic-ping pcpic-d1 pcpic-extra' cx='226' cy='68' r='10' fill='none' style={{ stroke: A }} strokeWidth='2' />
        <Pin x={226} y={74} color={A} />
      </g>
      <g className='pcpic-walk2'>
        <circle className='pcpic-ping pcpic-d2 pcpic-extra' cx='166' cy='138' r='10' fill='none' style={{ stroke: W }} strokeWidth='2' />
        <Pin x={166} y={144} color={W} />
      </g>
    </svg>
  )
}

// Battery: your phone sleeps in a pocket and still moves your pin on their map.
export function SleepingShare () {
  return (
    <svg className='pcpic' viewBox='0 0 340 190' role='img' aria-label="Your phone sleeps in a pocket and still sends your location, so your pin keeps moving on a friend's map">
      <rect width='340' height='190' rx='14' style={{ fill: ELEV }} />
      <path d='M22 64 h88 v100 a14 14 0 0 1 -14 14 h-60 a14 14 0 0 1 -14 -14 z' style={{ fill: CARD, stroke: BORDER }} strokeWidth='2' />
      <path d='M22 64 q44 22 88 0' fill='none' style={{ stroke: BORDER }} strokeWidth='2' />
      <rect x='44' y='30' width='44' height='80' rx='8' style={{ fill: BASE, stroke: P }} strokeWidth='2' />
      <path d='M72 48 a10 10 0 1 1 -8 -13 a8 8 0 0 0 8 13 z' style={{ fill: P }} opacity='.85' />
      <text className='pcpic-z' x='92' y='34' style={{ fill: P, fontSize: 13, fontWeight: 700, fontFamily: 'inherit' }}>z</text>
      <text className='pcpic-z pcpic-d1 pcpic-extra' x='92' y='34' style={{ fill: P, fontSize: 10, fontWeight: 700, fontFamily: 'inherit' }}>z</text>
      <text x='66' y='186' textAnchor='middle' style={label}>In your pocket</text>
      <line x1='110' y1='80' x2='222' y2='80' style={{ stroke: BORDER }} strokeWidth='2' strokeDasharray='3 6' />
      <circle className='pcpic-dot' cx='110' cy='80' r='5' style={{ fill: P }} />
      <circle className='pcpic-dot2 pcpic-extra' cx='110' cy='80' r='5' style={{ fill: P }} />
      <rect x='226' y='24' width='88' height='148' rx='12' style={{ fill: BASE, stroke: A }} strokeWidth='2' />
      <rect x='232' y='38' width='76' height='122' rx='4' style={{ fill: MAP }} />
      <path d='M232 80 C256 72 282 98 308 88' fill='none' style={{ stroke: ELEV }} strokeWidth='6' />
      <path d='M262 38 C268 80 254 120 270 160' fill='none' style={{ stroke: ELEV }} strokeWidth='5' />
      <g className='pcpic-move'><Pin x={256} y={107} color={P} s={0.85} /></g>
      <text x='270' y='186' textAnchor='middle' style={label}>Their map</text>
    </svg>
  )
}

// Start sharing: invites go out from you and people join your circle.
export function InviteCircle () {
  const invite = (cls) => (
    <g className={cls}>
      <rect x='160' y='80' width='20' height='14' rx='3' style={{ fill: A }} />
      <path d='M164 87 h12 M170 83 l6 4 l-6 4' fill='none' style={{ stroke: BASE }} strokeWidth='1.6' strokeLinecap='round' strokeLinejoin='round' />
    </g>
  )
  return (
    <svg className='pcpic' viewBox='0 0 340 190' role='img' aria-label='You start a circle and send an invite link, and the people you invite join it'>
      <rect width='340' height='190' rx='14' style={{ fill: ELEV }} />
      <circle cx='170' cy='92' r='72' fill='none' style={{ stroke: P }} strokeWidth='1.5' strokeDasharray='4 6' opacity='.7' />
      <Person cx={170} cy={92} color={P} r={20} />
      <text x='170' y='128' textAnchor='middle' style={label}>You</text>
      {invite('pcpic-l1 pcpic-extra')}
      {invite('pcpic-l2 pcpic-extra')}
      {invite('pcpic-l3 pcpic-extra')}
      <g className='pcpic-join'><Person cx={86} cy={52} color={A} /></g>
      <g className='pcpic-join'><Person cx={254} cy={52} color={W} /></g>
      <g className='pcpic-join'><Person cx={170} cy={160} color={INK} /></g>
    </svg>
  )
}
