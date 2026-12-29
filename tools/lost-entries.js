// A phone that loses its latest entries after others received them (power loss,
// system crash). Two real engines under Bare, on a private network.
//
//   node tools/lost-entries.js crash     the system had not saved the last second to disk
//   node tools/lost-entries.js older     the phone's data goes back to an earlier state
//   node tools/lost-entries.js rejoin    the same, to before it joined, and it joins again
// Add `founder` to let the phone that made the circle lose its data, and `busy`
// to have positions come in while it starts and reconnects.
//
// PEARCIRCLE_BARE=/path/to/other/src/bare.js runs another copy of the engine.

const fs = require('fs')
const os = require('os')
const path = require('path')
const createTestnet = require('hyperdht/testnet')
const { Worklet } = require('../seeder-launcher/host/worklet.js')

const MODE = process.argv[2] || 'crash'
const FOUNDER = process.argv.includes('founder')
const BUSY = process.argv.includes('busy')
const ENGINE = path.resolve(process.env.PEARCIRCLE_BARE || path.join(__dirname, '..', 'src', 'bare.js'))
const BARE = path.join(__dirname, '..', 'node_modules', 'bare-runtime-' + process.platform + '-' + process.arch, 'bin', 'bare')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const files = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile())
let failed = 0
function check (name, ok) { if (!ok) failed++; console.log((ok ? 'ok   ' : 'FAIL ') + name) }

async function main () {
  // On disk: /tmp can be a RAM disk.
  const parent = path.join(os.homedir(), '.cache', 'pearcircle-tests')
  fs.mkdirSync(parent, { recursive: true })
  const root = fs.mkdtempSync(path.join(parent, process.argv.slice(2).join('-') + '-'))
  const testnet = await createTestnet(10)
  // The engine, with Hyperswarm pointed at the private network.
  const entry = path.join(root, 'entry.js')
  fs.writeFileSync(entry, `
    const at = require.resolve(${JSON.stringify(path.join(ENGINE, '..', '..', 'node_modules', 'hyperswarm', 'index.js'))})
    const Hyperswarm = require(at)
    const bootstrap = ${JSON.stringify(testnet.bootstrap)}
    require.cache[Object.keys(require.cache).find((k) => k.endsWith(at))].exports = class extends Hyperswarm { constructor (o) { super({ ...o, bootstrap }) } }
    require(${JSON.stringify(ENGINE)})
  `)
  const phones = {}
  const launch = async (name) => {
    const log = (kind, text) => fs.appendFileSync(path.join(root, name + '.log'), text.trimEnd() + '\n')
    const w = phones[name] = new Worklet({ barePath: BARE, bundleEntry: entry, dataDir: path.join(root, name), args: [], initArgs: {}, onLog: log })
    w.on('error', () => {})
    await w.start()
  }
  const kill = (name) => new Promise((resolve) => { const p = phones[name]._proc; p.on('exit', resolve); p.kill('SIGKILL') })
  const call = (name, method, args, ms = 15000) => phones[name].call(method, args, { timeoutMs: ms }).catch((e) => ({ error: e.message }))
  const until = async (fn, ms = 40000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await fn()) return true; await sleep(300) }
    return false
  }

  let circleId
  const circle = async (name) => (await call(name, 'circle:get', { circleId })) || {}
  const hasPlace = (name, place, ms) => until(async () => ((await circle(name)).places || []).some((p) => (p.name || p.value?.name) === place), ms)
  const addPlace = async (name, place) => { const r = await call(name, 'place:create', { circleId, name: place, lat: 10, lon: 20, radiusMeters: 150 }); return !r.error && r.ok !== false }
  let publicKey
  const position = (lat) => call('ben', 'location:update', { lat, lon: 20, accuracy: 5, speed: 0, battery: 0.5 })
  const seesPosition = (lat, ms) => until(async () => { const v = (await circle('ann')).lastSeen?.[publicKey]; return (v?.value || v)?.lat === lat }, ms)
  const writable = (name = 'ben') => until(async () => (await circle(name)).writable === true, 60000)

  try {
    fs.mkdirSync(path.join(root, 'ann')); fs.mkdirSync(path.join(root, 'ben'))
    await launch('ann'); await launch('ben')
    await call('ann', 'profile:set', { displayName: 'Ann' }); await call('ben', 'profile:set', { displayName: 'Ben' })
    const [owner, member] = FOUNDER ? ['ben', 'ann'] : ['ann', 'ben']
    circleId = (await call(owner, 'circle:create', { name: 'Home' })).circleId
    const inv = await call(owner, 'circle:invite', { circleId })
    const invite = inv.invite || inv.url || inv.link
    const store = path.join(root, 'ben')
    const older = path.join(root, 'ben-older')
    const snapshot = async () => { await phones.ben.stop(); fs.cpSync(store, older, { recursive: true }); await launch('ben') }
    if (MODE === 'rejoin') await snapshot()
    const join = async () => { const r = await call(member, 'circle:join', { invite }, 60000); return !r.error || r }
    check('joined', await join() === true)
    check('can write', await writable(member))
    publicKey = (await call('ben', 'identity:get')).publicKey || (await circle('ben')).members.find((m) => m.displayName === 'Ben')?.pubkey
    check('first place arrived', await addPlace('ben', 'first') && await hasPlace('ann', 'first'))
    await position(1)
    check('first position arrived', await seesPosition(1))
    // Past the entries the app adds by itself after joining, and any save on a
    // timer, so only what follows can be lost.
    await sleep(8000)
    if (MODE === 'older') { await snapshot(); await sleep(8000) }
    const isWal = (f) => /[/\\]\d+\.log$/.test(f)
    const saved = new Map(files(store).filter(isWal).map((f) => [f, fs.statSync(f).size]))
    check('last place arrived', await addPlace('ben', 'last') && await hasPlace('ann', 'last'))
    for (const lat of [2, 3, 4]) { await position(lat); await sleep(300) }
    check('last position arrived', await seesPosition(4))
    await sleep(1000)
    await kill('ben')
    if (MODE === 'crash') {
      for (const f of files(store)) if (isWal(f)) fs.truncateSync(f, saved.get(f) ?? 0)
    } else {
      // The CORESTORE marker must stay: storage refuses a copied one.
      for (const f of files(store)) if (path.basename(f) !== 'CORESTORE') fs.rmSync(f)
      for (const f of files(older)) {
        if (path.basename(f) === 'CORESTORE') continue
        const to = path.join(store, path.relative(older, f))
        fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(f, to)
      }
    }
    await launch('ben')
    if (BUSY) for (let i = 0; i < 60; i++) { position(4 + i / 1000); await sleep(100) }
    if (MODE === 'rejoin') { check('joined again', await join() === true); check('can write again', await writable()) }
    check('the lost place is back', await hasPlace('ben', 'last'))
    check('the phone accepts a new place', await addPlace('ben', 'after'))
    check('it reaches the other phone', await hasPlace('ann', 'after'))
    check('and the other way', await addPlace('ann', 'back') && await hasPlace('ben', 'back'))
    await position(5); await sleep(8000); await position(6)
    check('a new position arrives', await seesPosition(6))
    // Only the stored position log can deliver this one: Ann was closed when it was sent.
    await phones.ann.stop(); await position(7); await sleep(1000)
    await launch('ann')
    check('the stored position arrives', await seesPosition(7))
    const logs = ['ann', 'ben'].map((n) => fs.readFileSync(path.join(root, n + '.log'), 'utf8'))
    const inCircle = logs.filter((l) => l.includes('conflict:routed-to-repair') || l.includes('circle:degraded"')).length
    const n = logs.join('').split('conflict detected').length - 1
    console.log('conflicts logged: ' + n + ', position log replaced: ' + logs[1].includes('lastknown:self-replaced'))
    check('the circle has no conflict', !inCircle)
  } catch (e) { check('error: ' + e.stack, false) }
  for (const w of Object.values(phones)) await w.stop()
  await testnet.destroy()
  if (failed) console.log('data and logs in ' + root); else fs.rmSync(root, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
main()
