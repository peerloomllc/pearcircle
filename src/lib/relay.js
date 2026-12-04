// The PeerLoom blind relay - client-side constant + policy.
// Proposal: proposals/2026-07-23-blind-relay-adoption.md (T3).
//
// Deliberately mirrors peartune/protocol/relay.js so the two apps cannot drift.
// The relay is one public hyperdht node running a blind-relay.Server: when two
// peers cannot hole-punch, both dial it and it pairs their half-connections by
// token and forwards bytes. It holds no key to the Noise session, so it carries
// ciphertext only, and stores nothing.

const z32 = require('z32')
const b4a = require('b4a')

// The deployed PeerLoom relay's public key (DigitalOcean droplet, 2026-07-23,
// provisioned for PearTune). App-agnostic: a blind byte-forwarder does not know
// which app's bytes it carries, so PearCircle shares the same node. Its private
// seed lives only on the relay box and in Tim's password manager.
const RELAY_PUBLIC_KEY_Z = 'qshao3eawtzecrt5p7buswr4meyyhw6q6b51qtxazd8wwfdp8uqy'

const RELAY_PUBLIC_KEY = RELAY_PUBLIC_KEY_Z ? z32.decode(RELAY_PUBLIC_KEY_Z) : null

// The direct-first relay policy - what Hyperswarm calls per outbound connect.
// It accepts `relayThrough` as either a key or a `(force, swarm) => key|null`
// fn; we pass the fn so the toggle applies live, without a reconnect.
// Returns the relay key to route through, or null for a direct-only attempt.
//
//   force      - Hyperswarm sets peerInfo.forceRelaying=true after a
//                HOLEPUNCH_ABORTED / HOLEPUNCH_DOUBLE_RANDOMIZED_NATS /
//                REMOTE_NOT_HOLEPUNCHABLE, i.e. the direct punch already failed
//                for this peer. This is what makes us direct-FIRST: null on the
//                normal attempt, the key only after a failure.
//   randomized - this device's own NAT is double-randomized, so a direct punch
//                can never work; relay from the first attempt. Matches
//                Hyperswarm's own default gate (`force || swarm.dht.randomized`).
//                Undefined on hyperdht builds that do not expose it, which just
//                means this early-out never fires.
//   useRelay   - the user's privacy toggle (Settings, default true). Off means
//                pure peer-to-peer: never touch PeerLoom's relay, and accept
//                that a 0%-punch network simply will not connect.
//   relayKey   - the baked relay key, or null when no relay is configured.
//
// Order matters: the toggle and the "is a relay even configured" check gate
// first, so a user who opted out never relays regardless of NAT.
function relayThroughFor ({ force, randomized, useRelay, relayKey }) {
  if (!useRelay || !relayKey) return null
  return (force || randomized) ? relayKey : null
}

// PeerLoom Seeder traffic (blind-peering backups, pulls, requests) dials with
// dht.connect outside Hyperswarm, where a relay key means "relay from the
// first attempt". This wraps the DHT so those dials are direct first too, per
// remote key: after a failed direct dial to a key, later dials to it relay.
// A seeder on a Start9 is reachable from a phone on the same network only
// through the relay. From PearOffice's src/worklet/relay.js.
//
// The main swarm's own dials go through this too (src/bare.js, member-mode
// swarm), because Hyperswarm only switches a peer to the relay after three
// codes (HOLEPUNCH_ABORTED, HOLEPUNCH_DOUBLE_RANDOMIZED_NATS,
// REMOTE_NOT_HOLEPUNCHABLE). hyperdht can end a direct dial in many other
// ways: HOLEPUNCH_PROBE_TIMEOUT when the phone has not worked out its NAT type
// yet, CANNOT_HOLEPUNCH, REMOTE_NOT_HOLEPUNCHING, REMOTE_ABORTED, a dht-rpc
// REQUEST_TIMEOUT in the middle of a probe round, a punch that seems to land
// and then never finishes the Noise handshake. After each of those Hyperswarm
// kept dialling direct forever, so two phones on mobile data never synced.
// PearList hit this twice in the field (its PRs #216 and #272). So ANY dial
// that errors before it opens switches that peer to the relay, except the
// failures below, where the other phone was never reached or nothing about the
// path is wrong, so a relay cannot help. Direct still goes first, and again
// after every network change.
const NOT_A_PATH_FAILURE = new Set([
  'PEER_NOT_FOUND', 'PEER_CONNECTION_FAILED', 'SUSPENDED', 'NODE_DESTROYED',
  'DUPLICATE_CONNECTION', 'SERVER_INCOMPATIBLE', 'SERVER_ERROR',
  'KEYPAIR_ALREADY_USED', 'ALREADY_LISTENING'
])

// The newest failed direct dial, for the relay:get readout, so a field report
// can say what actually happened instead of "it did not sync".
let lastFailure = null
// How many dials THIS phone sent through the relay. hyperdht's own relaying
// counters only climb on the side that accepted, so the dialling phone reads 0.
let relayDials = 0
function lastDirectFailure () { return lastFailure }
function relayDialCount () { return relayDials }

// Wrappers already made, so wrapping a wrapped DHT (the seeder path wraps
// _swarm.dht, which is itself wrapped) hands back the same one instead of
// stacking two and counting every dial twice.
const WRAPPED = new WeakSet()

//   useRelay - () => the live toggle; relayKey - as above.
function relayingDht (dht, { useRelay, relayKey }) {
  if (WRAPPED.has(dht)) return dht
  const failed = new Set()
  // A failed punch is a fact about the network it happened on. After a network
  // change (mobile data to wifi, say) go direct first again, so two phones that
  // now share a wifi do not keep routing through the relay.
  if (typeof dht.on === 'function') dht.on('network-change', () => failed.clear())
  function connect (remotePublicKey, opts = {}) {
    const key = b4a.toString(remotePublicKey, 'hex')
    const relayThrough = relayThroughFor({ force: failed.has(key), randomized: !!dht.randomized, useRelay: useRelay(), relayKey })
    const viaRelay = !!(relayThrough || opts.relayThrough)
    if (viaRelay) relayDials++
    const socket = dht.connect(remotePublicKey, relayThrough ? { ...opts, relayThrough } : opts)
    let opened = false
    socket.on('open', () => { opened = true })
    socket.on('error', (err) => {
      // A connection that opened and later dropped found its path; only a dial
      // that never opened says anything about the route.
      if (opened || viaRelay) return
      const code = (err && err.code) || 'UNKNOWN'
      if (NOT_A_PATH_FAILURE.has(code)) return
      failed.add(key)
      lastFailure = { code, at: Date.now() }
    })
    return socket
  }
  const proxy = new Proxy(dht, {
    get (target, prop) {
      if (prop === 'connect') return connect
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    }
  })
  WRAPPED.add(proxy)
  return proxy
}

// Test-only: clear the readout counters.
function _resetStats () { lastFailure = null; relayDials = 0 }

module.exports = { RELAY_PUBLIC_KEY, RELAY_PUBLIC_KEY_Z, relayThroughFor, relayingDht, NOT_A_PATH_FAILURE, lastDirectFailure, relayDialCount, _resetStats }
