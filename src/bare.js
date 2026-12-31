// PearCircle — Bare worklet entry point.
// Wire protocol v1 (proposals/2026-05-03-wire-protocol.md).
// Runs inside the Bare runtime launched by BareKit. No Node.js APIs.
//
// Slices landed: identity, local circle creation, Hyperswarm topic join,
// per-circle Autobase + replication, addWriter pair flow.
//
// IPC envelope per CLAUDE.md:
//   shell → worklet: { id, method, args }
//   worklet → shell: { id, result } or { id, error }
//   worklet → shell (events): { event, data }
//
// Shell MUST send `init` with a writable dataDir before any other method.
//
// Local-only Hyperbee namespaces (never replicated):
//   identity                  — keypair (proposal §3)
//   circles:joined:{id}       — index of circles this device participates in,
//                               including the circleKey needed to rejoin the
//                               swarm topic on next launch. Implementation
//                               detail; the replicated `circle:{id}` row in
//                               the per-circle Autobase is the canonical
//                               cross-peer record.

const Corestore = require('corestore')
const Hyperbee = require('hyperbee')
const Hyperswarm = require('hyperswarm')
const Autobase = require('autobase')
const b4a = require('b4a')
const { generateKeypair } = require('./identity')
const { generateCircleId, generateRendezvousKey, generateCircleKey, generateEncryptionKey, generatePlaceId } = require('./circle')
const { buildInvite, parseInvite, buildSeedInvite, buildSeederPairLink, parseSeederPairLink, inviteCircleIdMismatch } = require('./invite')
const { detectSeedMode, loadOrCreateSeederIdentity, createSeederHandlers, enrollSeedInvite } = require('./seeder')
const { isDeviceFileModifiedError, healCorestoreDeviceFiles } = require('./lib/deviceFileHeal.js')
const { topicForCircleKey, seederPairTopic } = require('./swarm')
const { setupPairChannel, PAIR_PROTOCOL } = require('./pair')
const { setupSeederPairChannel } = require('./seederPair')
const { setupLiveChannel, LIVE_PROTOCOL } = require('./liveLocation')
const { mergeLiveLastSeen } = require('./lib/liveLastSeen')
const { openSelfCore, openPeerCore, selfCoreBroken, appendFix, readTip, readTipDetailed, readTipUnencrypted } = require('./memberLastKnown')
const { findSkippedRows } = require('./skippedRows')
const { isWriterKey, recordEncoding } = require('./lib/badEntry')
const { shownText } = require('./lib/text')
const { signMember, signedByThem, plain: plainMember, memberToStore, membersView, signPlace, placeToStore } = require('./lib/memberRows')
const { createInvites, newInvite, readInvite, circleMark, GRACE_MS: INVITE_GRACE_MS } = require('./invites')
const { listInvites, lookupInvite, newcomerRow, newWatcherRow, memberState } = require('./lib/inviteRows')
const { createMoves } = require('./moves')
const { createGoodbyes, LEAVING } = require('./goodbyes')
const { RULES_KEY, NEW_KEYS_CAP, readMoves, pickMove, peopleIn, copiedRowOk } = require('./lib/moveRows')
const Protomux = require('protomux')
const { signValue, verifyValue, verifyValueWithSigner } = require('./lib/sign')
const { shouldAcceptSeederRow, buildSeederRevoke, buildSeederAdmission, buildSeederGone, sanitizeSeederNickname } = require('./lib/seederApply')
const plsClient = require('./peerloom-seeder/client.js')
const { DROP_GRACE_MS: PLS_DROP_GRACE_MS } = require('./peerloom-seeder/protocol.js')
const plsRecord = require('./lib/peerloomSeeder')
const { shouldAcceptSupersede, supersedePendingNext } = require('./lib/supersedeApply')
const { setupSeederAdmissionChannel } = require('./seederAdmission')
const { setupSeederSyncChannel } = require('./seederSync')
const { classifySeederConnection } = require('./lib/seederPeerFilter')
const { seederSeenKey, shouldPersistSeederContact } = require('./lib/seederContact')
const { recordBlockReceived, removeBlockTracking, runSeederRetentionSweep, rangeForCircle, rangeForWriterCircle, recordWriterBlockReceived, removeWriterBlockTracking, runSeederWriterRetentionSweep } = require('./lib/seederRetention')
const { planSeederLeavePurge } = require('./lib/seederLeavePurge')
const { summarizeSeederCoverage } = require('./lib/seederCoverage')
const { revocationNoticeFor, recordRevocationNotice, clearRevocationNotice, loadRevokedCircles } = require('./lib/seederRevocation')
const { circleIsDeleted, memberHiddenByLeft, memberHiddenByRemoved, shouldAcceptRemovedRow, shouldRecoverFromTombstone } = require('./lib/circleFilter')
const { memberHiddenByHide, memberLastActiveAt, canHideMember, shouldAcceptHiddenRow } = require('./lib/memberHide')
const { shouldAcceptWatcherRow, shouldAcceptWatcherRemovedRow, watcherActive, checkWatcherHello, normalizeWatcherLabel, WATCHER_LABEL_MAX } = require('./lib/watcher')
const { liveRecipientSet } = require('./lib/liveRecipients')
const { isRemoved, someoneWasRemoved } = require('./lib/removedRows')
const accountBackup = require('./lib/accountBackup')
const { OWNER_V2_CAP, activeCoowners, isAuthorized, circleOwnerV2Ready, shouldAcceptCircleRow, shouldAcceptSignedRemovedRow, shouldAcceptCoownerRow } = require('./lib/ownerAuth')
const { haversineMeters, classify, isFixUsable, applyRegionEvent, selectNearestRegions, regionAppendDecision, isUsablePosition, isUsablePlace, MIN_PLACE_RADIUS_M, OS_REGION_MIN_RADIUS_M } = require('./lib/geofence')
const geofencePersist = require('./lib/geofencePersist')
const { shouldAppendLastSeen } = require('./lib/lastSeenGate')
const {
  batteryAlertDecision,
  isValidBatteryThreshold,
  BATTERY_ALERT_MIN_THRESHOLD,
  BATTERY_ALERT_MAX_THRESHOLD,
  BATTERY_ALERT_THRESHOLD_STEP,
  BATTERY_ALERT_DEFAULT_THRESHOLD,
} = require('./lib/batteryAlert')
const { allMembersAnnouncedCore } = require('./lib/lastSeenCutover')
const { resolveCircleName } = require('./lib/circleName')
const { createStoreFlusher, createStoreCompactor } = require('./lib/storeFlush')
const { buildExport, validateImport, planPlaceCopy } = require('./lib/circleExport')
const { nextPlaceType } = require('./lib/placeType')
const { raceAppend, withTimeout, APPEND_TIMEOUT_MS, READ_TIMEOUT_MS } = require('./lib/appendTimeout')
const { stalledGets, writerSummary, unfetchableWriters, keyPrefix, TRACK_LIMIT } = require('./lib/appendStall')
const { shouldAttemptAppend, nextAppendHealth } = require('./lib/appendHealth')
const { shouldEmit, coverageSummary } = require('./lib/lastKnownDiag')
const { shouldHealSelfTip } = require('./lib/lastKnownHeal')
const { blindnessVerdict } = require('./lib/blindnessCheck')
const { repairEscalated: repairValueEscalated, recordRepairFailure, shouldRetryStagedRepair, shouldArmStagedRepairTimer, STAGED_REPAIR_RETRY_MS } = require('./lib/repairRetry')
const { shouldSwallowFault, parseConflictLog } = require('./lib/conflictSeatbelt')
const { guardOwnLog } = require('./lib/ownLog')
const { handleNetworkChange } = require('./lib/networkChange')
const { newTripState, stepTrip, replayTrip, settleStaleTrip, lastActivityTs, isKnownSpeed, polylineDistanceMeters, TRIP_MIN_DURATION_MS, TRIP_MIN_DISTANCE_M, TRIP_COOLDOWN_DURATION_MS, TRIP_COOLDOWN_CHOICES_MS } = require('./lib/trip')
const { nextEmittedMode, MODE_BOOT_GRACE_MS } = require('./lib/locationMode')
const { padTripStartTs, tripApplyDecision, shouldReplicateTrip, mergeTripStreams, sharedTripValue } = require('./lib/tripWire')
const { TRIP_RETENTION_MS, MAX_TRIPS_PER_MEMBER, tripIsExpired } = require('./lib/tripRetention')
const { TRANSITION_RETENTION_MS, transitionIsExpired } = require('./lib/transitionRetention')
const { addPause, touchesPause } = require('./lib/sharingPauses')
const { findCircleLogs, eraseLogs } = require('./lib/circleErase')
const { RELAY_PUBLIC_KEY, relayThroughFor, relayingDht, lastDirectFailure, relayDialCount } = require('./lib/relay')
const { createLookAgain } = require('./lib/lookAgain')

// Hyperswarm can swap a working connection for a dead one; see src/lib/hyperswarmDupPatch.js.
require('./lib/hyperswarmDupPatch').applyDupFix(Hyperswarm)

// An app killed mid-save must still agree with the other phones afterwards; see src/lib/autobaseSaveOrder.js.
require('./lib/autobaseSaveOrder').applySaveOrderFix(Autobase)

// Reject values stamped more than 5 minutes in the future against the local
// clock (proposal §5). Catches replay/forgery and clock skew on the writer.
const FUTURE_TS_TOLERANCE_MS = 5 * 60 * 1000
// Bound a background peer last-known tip fetch so a never-served block can't
// leave a get() pending forever (proposal 2026-06-04-lastseen-ephemeral 2a).
const PEER_TIP_FETCH_TIMEOUT_MS = 15000

// Avatar base64 cap. Per DECISIONS 2026-05-03 the byte-budget is ~30KB,
// which is ~40KB after base64 inflation. We leave a small headroom.
// Upper bound for any avatar payload (base64 portion only — the
// data URL prefix is free). UI enforces stricter per-format caps:
// ~150KB for static formats (256x256 JPEG) and up to this 1MB
// ceiling for animated GIF/WebP that we store raw to preserve
// animation. Generous enough that common user-picked GIFs
// (400-700KB raw → ~530-930KB base64) make it through. Defensive
// upper bound vs. malicious peers sending oversized avatars to
// blow up replication bandwidth.
const AVATAR_MAX_BASE64 = 1_000_000

// Cold-start instrumentation. _bootTs anchors all timing relative to
// the moment Bare loaded this script; mark() emits a tagged console
// line so `adb logcat | grep coldstart` reconstructs the timeline.
// See TODO.md "Investigate ~60s cold-start delay".
//
// File-tee (added phase 4 verification, 2026-05-08): on iOS the only
// way to read these markers from a remote shell is to pull a file out
// of the app container with `xcrun devicectl device copy from`, since
// `log collect --device` requires root. mark() also appends each line
// to <dataDir>/coldstart.log once init has run; pre-init marks buffer
// in memory and get flushed on the same write. The file is rewritten
// (not appended) on every cold start so the trace stays tight.
const _bootTs = Date.now()
const _coldStartLines = []
function mark (name, extra) {
  const dt = Date.now() - _bootTs
  const line = (extra !== undefined)
    ? '[coldstart worklet+' + dt + 'ms] ' + name + ' ' + JSON.stringify(extra)
    : '[coldstart worklet+' + dt + 'ms] ' + name
  console.warn(line)
  _coldStartLines.push(line)
}
mark('worklet:loaded')

// Re-ship the accumulated mark buffer to the shell so it overwrites
// coldstart.log with the latest lines. The buffered trace is otherwise only
// shipped once at init:done; this lets late, rare marks (e.g. the first live
// broadcast/receive, proposal 2026-06-04 phase 1) reach the pulled log on a
// debug build where worklet console.warn does not hit logcat. Called only on
// bounded one-shot events, never per location update, so no IPC flood.
function reshipTrace () {
  try { send({ event: 'coldstart:trace', data: { lines: _coldStartLines.slice() } }) } catch {}
}

// Trip-lifecycle trace (proposal 2026-07-18-background-trip-capture, Part A).
// A SEPARATE, APPEND-mode log from coldstart.log: coldstart.log is rewritten on
// every cold start, which would erase exactly the cross-restart history the
// durability question needs (did the worklet die mid-drive?). Lines are queued
// and shipped to the shell as `trips:trace`, which APPENDS them to
// FileSystem.documentDirectory/pearcircle/trips.log. Per-fix lines are throttled so they
// can't flood IPC in tracking mode (fixes can arrive several times a second);
// lifecycle events (mode / phase / finalize / discard / replicate) pass
// flushNow=true and ship immediately, and backgrounding flushes before iOS can
// suspend us. `send` is resolved at call time, so defining this above its
// declaration is fine (same as reshipTrace).
const _tripTraceQueue = []
let _tripTraceLastFlush = 0
let _lastFixTraceTs = 0
const TRIP_TRACE_FLUSH_MS = 15_000
// Sample per-fix breadcrumbs at most this often. A steady drive emits fixes
// several times a second; logging each would roll the append-mode log's most
// diagnostic head (arming + mode escalation) out of the shell's size cap. A
// ~10s sample still shows stream density, speed, and mode; lifecycle events
// (phase / mode / finalize / discard / replicate) are never sampled.
const FIX_TRACE_SAMPLE_MS = 10_000
// Compact per-boot id stamped on fix/phase lines. Because trips.log is
// append-mode, this id CHANGING mid-drive is the reliable proof the worklet
// restarted and lost its in-memory _tripState -- more robust than the one-shot
// session-start line, which can be lost if the first fix beats the shell's
// trips:trace listener. Cycles every ~1000s, far longer than any restart gap.
const _bootId = _bootTs % 1000000
function flushTripTrace () {
  if (_tripTraceQueue.length === 0) return
  try {
    send({ event: 'trips:trace', data: { lines: _tripTraceQueue.slice() } })
    _tripTraceQueue.length = 0
    _tripTraceLastFlush = Date.now()
  } catch { /* shell not attached yet; keep queued for the next flush */ }
}
function traceTrip (name, extra, flushNow) {
  // Every line carries the per-boot id `s`. The shell watches it and emits a
  // session-start marker whenever it changes -- which detects a restart even
  // though the worklet's own earliest lines are lost (send() doesn't throw when
  // the shell's trips:trace listener isn't attached yet, so a startup line is
  // dropped, not requeued). The shell is by definition ready when it receives a
  // line, so moving session-start generation there makes it reliable.
  const line = Date.now() + ' ' + name + ' ' + JSON.stringify({ ...(extra || {}), s: _bootId })
  _tripTraceQueue.push(line)
  if (flushNow || Date.now() - _tripTraceLastFlush > TRIP_TRACE_FLUSH_MS) flushTripTrace()
}

const _firstPeerMarked = new Set()      // circleIds with peer:first-connected emitted
const _firstWriterMarked = new Set()    // circleIds with writer:first-added emitted
const _firstLastSeenWriteMarked = new Set()   // circleIds with our first own lastSeen write
const _firstLastSeenRemoteMarked = new Set()  // circleIds where a non-self lastSeen has applied
const _firstLiveBroadcastMarked = new Set()   // circleIds where we first broadcast a live fix (proposal 2026-06-04 phase 1)
const _firstLiveRecvMarked = new Set()        // circleIds where we first received a peer's live fix
const _firstLastKnownWriteMarked = new Set()  // circleIds where we first appended our last-known core fix (proposal 2026-06-04 slice 2a)
const _firstPeerLastKnownMarked = new Set()   // circleIds where we first cached a peer's last-known core tip
const _seederLastknownTipMarked = new Set()   // coreKeyHex of peer last-known cores whose tip the seeder has replicated (slice 2b)
// Cores this seeder has already warned about for readable (unencrypted) content.
// Cleared when the member heals, so a regression warns again.
const _seederBlindnessWarned = new Set()

let _store = null
let _localDb = null
let _identity = null
let _swarm = null
let _invites = null // one-person invites, src/invites.js
let _invitesChanged = false // a circle changed since they were last looked through
// Whether every circle gives out one-person links. Until everyone can read them,
// only circles with `rules: 2` do.
const ONE_PERSON_LINKS = false
const MAX_OPEN_LINKS = 10 // per person and circle
let _moves = null // new keys for a circle, src/moves.js
const _signedMembers = new Map() // circleId -> Map identity -> the last member row they signed (src/lib/memberRows.js)
const _memberRowSignedAt = new Map() // circleId -> when we last put our own row right there
const MEMBER_ROW_AGAIN_MS = 60 * 1000
let _goodbyes = null // circles that were left before anybody heard it, src/goodbyes.js
// Off: nobody can give a circle new keys. Phones still follow a change made before.
const NEW_KEYS = true
// What this version tells the others it can do, in its own member row.
const MY_CAPS = [OWNER_V2_CAP, NEW_KEYS_CAP]
// Extra lookups of a just-joined circle topic until the circle has a peer
// (src/lib/lookAgain.js). Started by joinCircleTopic, stopped on leave,
// rollback and swarm teardown.
const _lookAgain = createLookAgain({
  getSwarm: () => _swarm,
  // A phone that cannot write yet still has to find one that lets it.
  hasPeer: (circleId) => (_circlePeers.get(circleId)?.size ?? 0) > 0 && _circleBases.get(circleId)?.writable !== false,
  mark: (name, extra) => mark(name, extra),
})
let _initialized = false
// Active IPC handler map, swapped in by init based on mode. Defaults to
// member-mode `handlers` (declared below); seed-mode init reassigns to
// the restricted seeder handlers from src/seeder.js. The dispatcher at
// the bottom of this file consults _activeHandlers, never `handlers`
// directly, so a seed-mode worklet cannot accidentally route a member
// IPC method (proposal 2026-05-19-blind-seeder-peers Q3 resolution:
// mode is fixed at process launch and not mixable).
let _activeHandlers = null
let _seedMode = false
// Watch-only desktop (proposal 2026-10-18-watch-only-client): member-mode IPC,
// but the worklet never becomes a writer. It sends a watcherHello on each
// circle's pair channel until a member writes its watcher: row. Set by init
// { mode: 'watch' }; _watchLabel is the name members see.
let _watchMode = false
let _watchLabel = 'Desktop watcher'
// circleId -> 'pending' | 'active' | 'removed', from our own watcher: and
// watcherRemoved: rows. Watch mode only.
const _watchStatus = new Map()
// Seeder build version, passed in by the launcher host at init (proposal
// 2026-06-05-seeder-update slice 1). Reported via seeder:status and announced
// to members so the app can surface "update available". null when unknown.
let _seederVersion = null
// Seed-mode: operator-set nickname (proposal 2026-07-15-seeder-nickname). One
// global name per seeder device, persisted in _localDb and sent as the announce
// `label` for every circle so members show it instead of the hex pubkey. null =
// unset (members fall back to `Seeder <hex>`).
let _seederNickname = null
// Member-side: remote seeder pubkey hex → its reported build version, learned
// from the admission announce. Advisory + in-memory; surfaced by
// circle:seeders:list so the mobile app can flag out-of-date seeders.
const _seederVersions = new Map()
// Member-side: `${circleId}:${seederPubkey}` → ms timestamp of the last
// admission announce received from that seeder FOR that circle. An announce is
// the only signal that proves a seeder actually has the circle: the admission
// row alone is written locally at circle:create for every followed seeder
// (admitFollowedSeedersToCircle), so it records intent, not fact. Persisted
// under `seederseen:` and rehydrated at boot so "last contact" survives a
// restart, which is the whole point of the field.
const _seederLastSeen = new Map()
const SEEDER_SEEN_PREFIX = 'seederseen:'
// Don't write a row on every announce - they arrive on each channel open, so a
// busy seeder would churn the local DB for no extra information.
const SEEDER_SEEN_PERSIST_MS = 60000

// Record that `pubkey` announced itself as a seeder for `circleId` just now.
// In-memory always, persisted at most once per SEEDER_SEEN_PERSIST_MS.
function recordSeederContact (circleId, pubkey) {
  if (typeof circleId !== 'string' || typeof pubkey !== 'string' || pubkey.length !== 64) return
  const k = seederSeenKey(circleId, pubkey)
  const now = Date.now()
  const prev = _seederLastSeen.get(k)
  _seederLastSeen.set(k, now)
  if (!shouldPersistSeederContact(prev, now, SEEDER_SEEN_PERSIST_MS)) return
  _localDb.put(SEEDER_SEEN_PREFIX + k, { circleId, pubkey, at: now })
    .catch((e) => console.warn('[bare] seeder contact persist failed', e?.message))
}

// Rehydrate `_seederLastSeen` from the local DB at boot.
async function hydrateSeederLastSeen () {
  try {
    for await (const { value } of _localDb.createReadStream({
      gt: SEEDER_SEEN_PREFIX,
      lt: SEEDER_SEEN_PREFIX + '~',
    })) {
      if (!value || typeof value.at !== 'number') continue
      if (typeof value.circleId !== 'string' || typeof value.pubkey !== 'string') continue
      _seederLastSeen.set(seederSeenKey(value.circleId, value.pubkey), value.at)
    }
  } catch (e) {
    console.warn('[bare] seeder last-seen hydrate failed', e?.message)
  }
}

const _circlePeers = new Map()    // circleId → Set<remotePublicKeyHex>
const _topicToCircle = new Map()  // topicHex → circleId
const _circleBases = new Map()    // circleId → Autobase instance
// Circles that got new keys, kept out of sight until everyone has switched
// (src/moves.js). Nothing is written or shown for them.
const _oldBases = new Map()       // circleId → Autobase instance
// Those, and copies this phone does not use yet: applying their rows is silent.
const _quietCircles = new Set()
// Ephemeral live position (proposal 2026-06-04-lastseen-ephemeral, phase 1).
// _liveLastSeen: circleId → Map<pubkeyHex, signed value> of the freshest fix
// received over the live protomux channel (never persisted). _liveByCircle:
// circleId → Map<conn, send(value)>, indexed by circle so broadcasting our fix
// touches only the peers on that circle (O(peers), not O(all connections) per
// fix — storage/sync audit 2026-06-22).
const _liveLastSeen = new Map()
const _liveByCircle = new Map()

// Live-channel index helpers (keep the circle→conn→send map consistent).
function liveChannelAdd (circleId, conn, sendFn) {
  let byConn = _liveByCircle.get(circleId)
  if (!byConn) { byConn = new Map(); _liveByCircle.set(circleId, byConn) }
  byConn.set(conn, sendFn)
}
function liveChannelHas (circleId, conn) {
  const byConn = _liveByCircle.get(circleId)
  return !!(byConn && byConn.has(conn))
}
function liveChannelDropConn (conn) {
  for (const byConn of _liveByCircle.values()) byConn.delete(conn)
}
function liveChannelDropCircle (circleId) {
  _liveByCircle.delete(circleId)
  _liveRecipients.delete(circleId)
}

// Who may receive our live position, per circle (proposal
// 2026-10-18-watch-only-client slice 2): current members plus active
// watchers. circleId → { base, gen, set }. Rebuilt off the view whenever
// invalidateCircleView bumps the gen. Until the first build lands we send to
// nobody, and the build then sends our current fix to everyone it allows.
// While a rebuild is pending we keep using the previous set: every applied
// write bumps the gen, including our own lastSeen dual-write just before a
// broadcast, so treating a stale set as empty would drop most broadcasts.
const _liveRecipients = new Map()
const _liveRecipientsPending = new Map() // circleId → timer
const LIVE_RECIPIENTS_DEBOUNCE_MS = 250

function connPubkeyHex (conn) {
  return conn?.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex').toLowerCase() : null
}

// The latest built set (scheduling a rebuild if it is out of date), or null
// if none has been built for the current base yet.
function liveRecipientsFor (circleId) {
  const entry = _liveRecipients.get(circleId)
  const base = _circleBases.get(circleId)
  if (!entry || entry.base !== base) { scheduleLiveRecipientsRefresh(circleId); return null }
  if (entry.gen !== (_viewGen.get(circleId) || 0)) scheduleLiveRecipientsRefresh(circleId)
  return entry.set
}

function liveRecipientAllowed (circleId, conn) {
  const set = liveRecipientsFor(circleId)
  if (!set) return false
  const pk = connPubkeyHex(conn)
  return !!pk && set.has(pk)
}

function scheduleLiveRecipientsRefresh (circleId) {
  if (_liveRecipientsPending.has(circleId)) return
  const t = setTimeout(() => {
    _liveRecipientsPending.delete(circleId)
    refreshLiveRecipients(circleId).catch((e) => {
      console.warn('[bare] refreshLiveRecipients failed', circleId, e?.message)
    })
  }, LIVE_RECIPIENTS_DEBOUNCE_MS)
  if (typeof t.unref === 'function') t.unref()
  _liveRecipientsPending.set(circleId, t)
}

async function readLiveRecipientRows (view) {
  const rows = { members: new Map(), leftAt: new Map(), removedAt: new Map(), watchers: new Map(), watcherRemovedAt: new Map() }
  const scan = async (prefix, into, field) => {
    for await (const { key, value } of view.createReadStream({ gt: prefix, lt: prefix + '~' })) {
      if (typeof value?.[field] === 'number') into.set(key.slice(prefix.length), value[field])
    }
  }
  await scan('member:', rows.members, 'joinedAt')
  await scan('left:', rows.leftAt, 'leftAt')
  await scan('removed:', rows.removedAt, 'ts')
  await scan('watcher:', rows.watchers, 'ts')
  await scan('watcherRemoved:', rows.watcherRemovedAt, 'ts')
  return rows
}

async function refreshLiveRecipients (circleId) {
  const base = _circleBases.get(circleId)
  if (!base) return
  const gen = _viewGen.get(circleId) || 0
  const set = liveRecipientSet(await readLiveRecipientRows(base.people))
  if (_circleBases.get(circleId) !== base) return
  // Store it under the gen we started from even if a write landed mid-scan,
  // so busy circles still get a set. liveRecipientsFor sees the older gen and
  // builds again.
  if ((_viewGen.get(circleId) || 0) !== gen) scheduleLiveRecipientsRefresh(circleId)
  const prev = _liveRecipients.get(circleId)
  const prevSet = prev && prev.base === base ? prev.set : new Set()
  _liveRecipients.set(circleId, { base, gen, set })
  // Peers we couldn't send to before (a new member, a new watcher, or
  // everyone on the first build) get our current fix now instead of waiting
  // for our next location update.
  if (!getCircleSharing(circleId).enabled || !_selfLastSeen) return
  const byConn = _liveByCircle.get(circleId)
  if (!byConn) return
  for (const [conn, sendFn] of byConn) {
    const pk = connPubkeyHex(conn)
    if (pk && set.has(pk) && !prevSet.has(pk)) sendFn(_selfLastSeen)
  }
}
// Per-member last-known cores (proposal 2026-06-04-lastseen-ephemeral, slice 2a).
// The bounded, persisted offline fallback that will replace the Autobase
// lastSeen oplog write. _lastKnownSelfCores: circleId → our own single-writer
// Hypercore (append latest + clear earlier blocks). _lastKnownPeerCores:
// circleId → Map<pubkeyHex, core> opened by each peer's announced key.
// _lastKnownCache: circleId → Map<pubkeyHex, signed value> of the freshest tip
// we have downloaded, read into snapshotCircle's precedence overlay.
// _circleEncKeys: circleId → circle enc key hex (for opening the cores).
// _lastKnownAnnounced: circleIds whose self core key is published in the view.
const _lastKnownSelfCores = new Map()
const _lastKnownPeerCores = new Map()
const _lastKnownCache = new Map()
const _circleEncKeys = new Map()
const _lastKnownAnnounced = new Set()
// circleId → signature of the last-known core-key set last pushed to seeders,
// so the periodic re-push (slice 2b) only sends on a real delta.
const _lastSentLastknownSig = new Map()
// circleId → signature of the writer core-key set last pushed to seeders, so the
// periodic re-push (slice 3d) only sends when the writer set changes.
const _lastSentWriterSig = new Map()
// Phase-2 cutover (slice 3): circleIds whose Autobase lastSeen write we have
// stopped because every visible member announced a last-known core. Recomputed
// off the hot path (5s sweep); the location:update + appendLastSeen paths
// consult it. _forceAutobaseLastSeen is the keep-writing safety kill-switch.
const _lastSeenCutoverCircles = new Set()
const _lastSeenCutoverChecked = new Set() // circleIds looked at since launch
const _cutoverBlockedMarked = new Set() // circleIds we've logged a cutover-blocked diagnostic for (re-armed on engage)
let _forceAutobaseLastSeen = false
const _degradedCircles = new Set() // circleIds whose base append/read timed out (wedged local Autobase); surfaced as needsRepair, persisted as circleDegraded:{id}, healed by nukeTip on boot / circle:repair (proposal 2026-06-03-autobase-append-hang)
const _repairingCircles = new Set() // circleIds whose circle:repair is in flight: rebuilt but still re-syncing / awaiting writer re-admission. Surfaced as `repairing`, persisted as circleRepairing:{id}, cleared when the base is writable again
const _repairStaged = new Set() // circleIds whose rebuild couldn't be mounted in-process (the in-app remount hangs) and is staged for the next app launch. In-memory only; surfaced as `repairStaged` so the UI asks the user to reopen the app. The OLD base stays mounted meanwhile so the circle never blanks. Retried on every foreground (proposal 2026-07-16), since the worklet outlives the UI and a swipe-away never restarts it.
const _repairMounting = new Set() // circleIds inside the gen+1 mount race right now, whether from circle:repair or a foreground retry. One mount per circle: two would race to swap _circleBases and leave the loser's base orphaned but live (proposal 2026-07-16)
const _repairEscalated = new Set() // circleIds whose rebuild lost the mount race REPAIR_MAX_ATTEMPTS times: it won't converge (bloated oplog / forked view), so we stop retrying and the UI offers leave + rejoin. Surfaced as `repairEscalated`, persisted in the circleRepairing:{id} value (proposal 2026-07-16)
let _lastConflictAt = 0 // ts of the most recent hypercore 'conflict' event; gates the post-conflict seatbelt so it only swallows a fork's fallout, not unrelated bugs (proposal 2026-06-27-fork-conflict-recovery)
let _faultHandlersInstalled = false // guards installFaultHandlers against re-running on init retry (lock-contention reattempts)
const _leavingCircles = new Set() // circleIds with a voluntary circle:leave in flight. Set before we append our left: tombstone, cleared on local teardown. Suppresses autoAppendMemberRow so the membership sweep doesn't mistake our just-written self-leave for a stale tombstone and resurrect our member row with a fresh joinedAt -- which would un-leave us on every peer (and fire a spurious member:joined).
const _lastGoodSnapshot = new Map() // circleId → last successful snapshotCircle result, served when a bounded snapshot times out so the UI stays populated (proposal 2026-06-03c)
const _lastAppendedPos = new Map() // circleId → { lat, lon } last written to lastSeen (movement-gate state, proposal 2026-05-29)
// Seed-mode only: per-circle replication state. Each entry holds the
// bootstrap Hypercore session + the swarm discovery handle so leave can
// tear both down cleanly. Empty in member mode.
const _seederCircles = new Map()  // circleId → { core, topicHex, discovery }
// Seed-mode only: circleIds that carry a seeder:revoked:{circleId} local
// row. Mirrors the persisted rows in memory so the per-block download hook
// can clear a revocation cheaply when replication resumes (proposal
// 2026-05-21 question 4). Populated at boot from loadRevokedCircles.
const _seederRevokedCircles = new Set()
// Seed-mode only: last-writer-wins clock per circle, keyed by circleId, value
// is the updatedAt/revokedAt of the most recent admission verdict we've applied
// to _seederRevokedCircles. The seeder row's updatedAt bumps on every
// revoke/admit, so both the `revoked` (revokedAt) and `admitted` (updatedAt)
// notices carry a value from the same monotonic clock. A notice older than the
// stored ts is stale — a not-yet-synced member re-asserting its lagging row —
// and is ignored so it can't flap the flag (proposal 2026-06-11-seeder-readmit).
// Seeded at boot from the persisted seeder:revoked:* revokedAt.
const _seederFlagTs = new Map()
// Member-side: live member-role seeder-admission channels, so
// circle:seeder:revoke can push a revocation notice to a connected seeder
// at once instead of waiting for the next connection (proposal 2026-05-21
// amendment). conn → Map(circleId → { pubkeyHex, sendRevoked }).
const _memberAdmissionChannels = new Map()
// conn → remote pubkey hex. Lets openPairChannelsForCircle key the
// registry above by seeder pubkey when all it has is the connection.
const _connPubkey = new Map()
// Per-circle Protomux channels (pair / member-admission / live) opened on
// the active connections. Tracked so tearDownCircleLocally can close them on
// leave: Protomux.createChannel refuses a duplicate protocol+id, so if a
// leave leaves these open on a still-live connection, an immediate rejoin in
// the same session can't recreate them (pair/admission/live:create-failed) --
// and the stale channels stay bound to the now-closed base. That breaks
// writer re-admission (the joiner can't re-advertise its writer key) and live
// presence on the rejoined circle. circleId → Set<channel>.
const _circleProtoChannels = new Map()
function trackCircleChannel (circleId, channel) {
  if (!channel) return
  let set = _circleProtoChannels.get(circleId)
  if (!set) { set = new Set(); _circleProtoChannels.set(circleId, set) }
  // Drop refs to channels that have since closed (e.g. their connection
  // dropped) so the set doesn't accumulate across reconnects.
  for (const ch of set) { if (ch.closed) set.delete(ch) }
  set.add(channel)
}
function closeCircleChannels (circleId) {
  const set = _circleProtoChannels.get(circleId)
  if (!set) return
  for (const ch of set) { try { ch.close() } catch {} }
  _circleProtoChannels.delete(circleId)
}
// Active Hyperswarm connections (post-handshake, pre-close). Tracked so
// circle:join can open the pair channel for a newly-added circle on
// every live connection. Hyperswarm reuses one connection per peer
// pair regardless of how many topics they share, so a connection
// established before a circle existed has no pair channel for that
// circle unless we open it explicitly post-hoc.
// Proposal 2026-05-18-pair-channel-on-circle-add.
const _activeConns = new Set()
// Member connections we've attached corestore replication to. A revoked-
// everywhere seeder is skipped (onSwarmConnection), so resumeSeederReplication
// can re-attach it on re-admit without double-attaching to a connection that
// already replicates (proposal 2026-06-11-seeder-readmit-resume-replication).
const _replicatingConns = new Set()
// Seed-mode active connections. Tracked so a circle auto-enrolled after
// a connection already exists can open its admission channel on that
// connection — Hyperswarm reuses one connection per peer pair, so a new
// topic join emits no fresh `connection` event. Member-mode equivalent
// is _activeConns. Proposal amendment 2026-05-20 (blind-seeder auto-follow).
const _seederActiveConns = new Set()
// Seed-mode: per-connection admission-channel send handles, so leaveSeederCircle
// can push the in-band `left` notice to currently-connected members before
// tearing the circle down (proposal 2026-06-17-seeder-leave-propagation).
// conn → Map<circleId, { sendLeft }>. Cleaned on connection close.
const _seederAdmissionChannels = new Map()
// Open member-side seeder-sync channels. One per live connection; each
// entry is { resend }. The channel sends the seed bundle only when the
// remote is a followed seeder (checked at send time), so a channel to a
// plain member peer just sits idle. circle:create / circle:join and the
// follow toggle call every resend so a new circle (or a freshly-followed
// seeder) picks up the bundle without waiting for a reconnect.
// Proposal amendment 2026-05-20 (blind-seeder auto-follow).
const _memberSyncChannels = new Set()
let _selfLastSeen = null          // latest signed location for own pubkey, used by the home map's empty state
// Per-circle sharing state. circleId → { enabled, expiresAt, expiryTimer }.
// Missing entry = enabled (default-on). Persisted as one Hyperbee row per
// circle under `sharing:{circleId}`. Loaded on init; pre-2026-05-14 global
// `sharing` row is migrated and removed in loadPersistedSharing().
//
// expiresAt: ms timestamp for a time-bounded pause. While enabled is false
// and expiresAt is in the future, the worklet auto-resumes when the timer
// fires (writes a fresh `visible` presence row to that circle and clears
// the disabled entry). null expiresAt with enabled=false = indefinite mute.
const _circleSharing = new Map()
// In-process trip-detection state. Lives only in memory; if the worklet
// dies mid-trip the in-flight polyline is lost. v1 doesn't persist
// every checkpoint to disk -- the cost would dominate the budget for
// no real benefit, since the most common loss case (force-stop or OOM)
// also kills the active drive use case. See proposal-deferred slice 2
// if this ever needs to survive crashes.
let _tripState = newTripState()

// Adaptive iOS location mode (proposal 2026-05-16). When enabled, the
// worklet drives the native CLLocationManager between SLC-only ("idle")
// and SLC+continuous ("tracking") based on trip-detection phase. Flip
// to false to pin the native side at "tracking" so behavior matches
// pre-adaptive without removing the driver wiring.
const ADAPTIVE_LOCATION_MODE_ENABLED = true
let _lastAdaptiveMode = null   // null until the first emission; mirrors what the shell last received

// Adaptive-mode escalation inputs (proposal 2026-05-21). The 2026-05-16
// design drove the mode from trip phase alone, which left the idle-trap:
// in "idle" mode location:update fires only on ~500m SLC events, so a
// trip starting while idle wasn't seen until ~500m in. These two
// trip-detector-independent signals escalate to "tracking" promptly.
let _appForeground = false   // RN AppState 'active'; set via the app:state IPC
let _motionMoving = false    // CoreMotion reported the device moving (iOS)
let _movedAt = 0             // last fix or start of motion (ms)
let _motionRecentUntil = 0   // motion still counts as "recent" until this ms timestamp
let _motionGraceTimer = null // re-runs the driver when the grace window lapses
// True once the first real location:update has been processed. The
// driver must not emit "idle" before this: native startUpdatesNow only
// begins continuous delivery when its mode is "tracking", so a premature
// "idle" (from an app:state event that lands before native startUpdates)
// would suppress the very first GPS fix entirely.
let _locationUpdateSeen = false
// Q3: hold "tracking" for this long after motion stops before allowing
// a step-down, so a brief stop (red light, gas station, the user
// briefly backgrounding the app mid-walk) doesn't flap the radio.
const MOTION_GRACE_MS = 2 * 60 * 1000
const TRIP_SETTLE_TICK_MS = 60 * 1000
const MODE_CHECK_MS = 60 * 1000
const MOTION_STALE_MS = 10 * 60 * 1000

// Suppress duplicate `transition:applied` IPC emits when autobase
// re-applies the same op (indexer reorganization on writer-add or
// fork-merge can replay previously-processed nodes). The shell already
// dedups close-in-time repeats with a 10s TTL, but re-applies can
// land minutes apart and slip through. Keyed by the autobase op key
// `transition:{ts}:{pubkey}:{placeId}` which uniquely identifies a
// single transition write. Bounded to keep memory flat over long
// sessions; eviction is FIFO-on-overflow.
const _emittedTransitionKeys = new Set()
const _EMITTED_TRANSITION_MAX = 1024
// Cross-session freshness gate. The in-session dedup above only catches
// re-applies within a single worklet run; on cold boot (or after force-
// quit), the autobase indexer replays every historical transition op
// through the apply pass and the dedup set is empty. Without this gate,
// a user who hadn't opened the app in a day would get a notification
// for every peer arrival/departure that landed during the offline
// window. Real-time crossings carry a near-now ts and are unaffected.
// 10min matches the peer-trip path's window for the same reason.
const TRANSITION_FRESHNESS_MS = 10 * 60 * 1000

// Same in-session dedup mechanism for `peerTrip:completed` emits on
// `trip:{pubkey}:{startTsPadded}` appends. Cross-session replay (e.g.
// worklet restart re-applying historical trips) is gated separately by
// the PEER_TRIP_FRESHNESS_MS window below so we don't fire days-old
// notifications on cold boot.
// Notified-trip dedup. Persisted across cold boots in the local Hyperbee
// (`tripNotify:seen`) so a trip notified once never re-notifies, which is what
// lets the freshness window below be generous instead of a 10-min cliff
// (proposal 2026-06-11-peer-trip-notification-freshness). Loaded into this set
// on init; _EMITTED_PEER_TRIP_MAX caps the in-memory set, _PERSISTED_TRIP_SEEN_MAX
// caps the persisted FIFO list.
const _emittedPeerTripKeys = new Set()
const _EMITTED_PEER_TRIP_MAX = 1024
const _PERSISTED_TRIP_SEEN_MAX = 512
// Suppress notifications for trips that ended before this device first started
// caring (set once on init, persisted as `tripNotify:baseline`), so a fresh
// install / first upgrade doesn't replay a circle's trip history as a burst of
// notifications. Loaded on init.
let _tripNotifyBaseline = null
// Backstop freshness window (was 10 min, a cliff that dropped late-replicating
// trips even though they're real). With the persisted dedup as the primary
// guard and the baseline suppressing first-sync history, this only bounds a
// long-absence catch-up: a device offline for days notifies for at most the
// last 24h of unseen trips, not weeks. Trips that end away and replicate in
// 10-20 min later now notify instead of being silently dropped.
const PEER_TRIP_FRESHNESS_MS = 24 * 60 * 60 * 1000
// Don't notify on micro-trips (GPS drift across the cooldown window can
// log a "trip" with a few meters of distance). Either bound flips the
// notification on. Trip record itself is always written; this only
// gates the OS notification.
const PEER_TRIP_MIN_DISTANCE_M = 500
const PEER_TRIP_MIN_DURATION_MS = 5 * 60 * 1000

// Member join / leave OS notifications ("Jane joined Family" / "Jane
// left Family"). Same dual gate the transition and peer-trip emits use:
// an in-session dedup set absorbs autobase re-applies, and a freshness
// window keeps a fresh device's historical-roster replay quiet. A join
// is a member: row whose joinedAt is fresh; a leave is a fresh left: /
// removed: tombstone. joinedAt is stable across profile edits (see the
// profile:set handler, which preserves it on a displayName/avatar
// change), so {circleId}:{pubkey}:{joinedAt} uniquely identifies one
// join and a rename never re-notifies.
const _emittedMemberJoinKeys = new Set()
const _emittedMemberLeaveKeys = new Set()
const _EMITTED_MEMBER_MAX = 1024
const MEMBER_NOTIF_FRESHNESS_MS = 10 * 60 * 1000

// User pref. Default on; off mutes peer-trip OS notifications entirely.
// Persisted in _localDb under `tripNotifications`; loaded on init below.
let _tripNotificationsEnabled = true

// User pref (GitHub #291): how long a stop can last before the trip ends.
// Persisted in _localDb under `tripSplit`; loaded on init before the trip
// checkpoint is restored, so a restored trip is settled with the same window.
let _tripCooldownMs = TRIP_COOLDOWN_DURATION_MS
function tripOpts () { return { cooldownMs: _tripCooldownMs } }

// Low-battery alerts for circle MEMBERS ("Jane's phone is at 12%"). Decision
// rules live in src/lib/batteryAlert.js; this owns the pref, the durable
// already-alerted set and the emit.
//
// One alert per member per discharge cycle. _batteryAlertFired marks a member
// as already-alerted; the mark clears when their phone recovers above the
// threshold, or starts charging. Keyed by pubkey alone rather than
// circleId:pubkey, because the same person in two circles is one phone with one
// battery and one alert is the right number.
let _batteryAlertsEnabled = true
let _batteryAlertThreshold = BATTERY_ALERT_DEFAULT_THRESHOLD
const _batteryAlertFired = new Set()

// User pref. Default on; off means pure peer-to-peer - never escalate a failed
// hole-punch through the PeerLoom blind relay (proposal 2026-07-23-blind-relay-
// adoption). Persisted in _localDb under `relay`; loaded on init before the
// swarm is created. The swarm's relayThrough is a FUNCTION reading this live,
// so flipping it applies to the next connect without a reconnect.
let _useRelay = true

// In-process geofence state: every place across every circle, with the
// most recent inside/outside classification. checkPlaceTransitions runs
// on every location:update, computes haversine distances, and fires
// transitions when classification flips. lastClassification === null is
// the "haven't seen a location yet" state; the next observation
// establishes the baseline silently (no spurious enter on cold start).
const _circlePlaces = new Map() // "{circleId}|{placeId}" → state

// Last transition kind we actually appended per place, keyed
// "{circleId}|{placeId}" → 'enter' | 'exit'. The in-memory classifier plus
// applyRegionEvent already dedup the common case, but they can't span the
// seams where two writer paths and a cold-boot restore disagree about the
// running state (observed 2026-06-10: a phantom exit followed by two enters
// for the same place in one circle, with no exit between). This guard makes
// the invariant structural — appendTransition refuses to write the same kind
// twice in a row for a place, so a duplicate enter/exit can never reach the
// autobase regardless of which path raced. Seeded from the persisted
// classification on boot; alternating real crossings always pass.
const _lastAppendedKind = new Map()

// Crossings detected while the writer wasn't ready to append them. Keyed by
// circleId|placeId, holding only the LATEST crossing per Place. This is the
// no-resurrection backstop for the native OS region path: iOS fires
// didEnterRegion/didExitRegion exactly once at the boundary, and on a
// suspended-app wake the autobase can still be opening or rebuilding (not yet
// writable) at that instant. Without this queue the crossing is dropped with
// no history and no notification, and because the persisted classification
// would advance, it never re-fires -- lost forever. Flushed from the 5s sweep
// and on foreground once the writer is writable (proposal 2026-07-01).
const _pendingTransitions = new Map()
// circleIds for which we've re-pushed the OS region set since the writer last
// became writable, so a registration that went stale while read-only self-heals.
const _regionsPushedForWriter = new Set()

// Rolling record of the last N geofence outcomes, surfaced in-app via
// geofence:diag so a missed crossing is observable on a production build with
// no devicectl access to the device (the affected phone is an App Store
// install, not a dev-provisioned one). Newest last.
const _geofenceLog = []
function logGeofence (ev, placeId, kind, extra) {
  _geofenceLog.push({ ev, place: placeId ? placeId.slice(0, 8) : null, kind: kind || null, at: Date.now(), ...(extra || {}) })
  if (_geofenceLog.length > 40) _geofenceLog.shift()
}

function trackPlace (circleId, place) {
  const key = circleId + '|' + place.id
  const existing = _circlePlaces.get(key)
  _circlePlaces.set(key, {
    circleId,
    placeId: place.id,
    lat: place.lat,
    lon: place.lon,
    radiusMeters: place.radiusMeters,
    // Preserve classification across rename/move so we don't fire a
    // spurious enter just because the user relocated a Place.
    lastClassification: existing?.lastClassification ?? null,
    // In-memory dwell state for the 2-consecutive-fix confirmation (never
    // persisted; a cold boot simply re-confirms). Preserved across rename/move.
    geoDwell: existing?.geoDwell ?? { pending: null, count: 0 },
  })
  schedulePushRegionsToShell()
}

function untrackPlace (circleId, placeId) {
  _circlePlaces.delete(circleId + '|' + placeId)
  _lastAppendedKind.delete(circleId + '|' + placeId)
  // Drop the persisted classification too so deleted places don't leave
  // stale geofence: rows on _localDb (proposal 2026-05-30).
  if (_localDb) geofencePersist.deleteClassification(_localDb, circleId, placeId).catch(() => {})
  schedulePushRegionsToShell()
}

// Persist a place's inside/outside classification to the local Hyperbee so a
// crossing that happens while the app is suspended or force-quit can be
// recovered on the first fix after the next wake, instead of being lost to the
// in-memory reset (which silently re-baselines and drops the transition).
// Local-only, never signed, never replicated (proposal 2026-05-30).
function persistClassification (circleId, placeId, classification, ts) {
  if (!_localDb) return Promise.resolve()
  return geofencePersist
    .persistClassification(_localDb, circleId, placeId, classification, ts)
    .catch((e) => console.warn('[bare] persistClassification failed', e?.message))
}

// Restore a place's persisted classification into the in-process tracker.
// Called during boot hydration, before _initialized flips (so before any
// location:update is processed). Only fills a null slot; never clobbers an
// in-session value, and ignores anything but a clean inside/outside.
async function trackPlacesOf (circleId, base) {
  try {
    for await (const { value } of base.view.createReadStream({ gt: 'place:', lt: 'place:~' })) {
      if (isLivePlace(value)) {
        trackPlace(circleId, value)
        await restorePersistedClassification(circleId, value.id)
      }
    }
  } catch (e) {
    console.warn('[bare] failed to enumerate places for', circleId, e?.message)
  }
}

async function restorePersistedClassification (circleId, placeId) {
  if (!_localDb) return
  const state = _circlePlaces.get(circleId + '|' + placeId)
  if (!state) return
  try {
    const restored = await geofencePersist.readClassification(_localDb, circleId, placeId)
    if (geofencePersist.shouldRestore(state.lastClassification, restored)) {
      state.lastClassification = restored
      // Seed the same-kind append guard so a redundant native region:enter (or
      // a re-baselined classifier) right after boot can't re-emit a transition
      // we already wrote in the previous session. inside ⟺ last crossing was an
      // enter; outside ⟺ exit. A genuine crossing flips the kind and passes.
      _lastAppendedKind.set(circleId + '|' + placeId, restored === 'inside' ? 'enter' : 'exit')
    }
  } catch (e) {
    console.warn('[bare] restorePersistedClassification failed', e?.message)
  }
}

// CLCircularRegion reconciliation. Apple caps each app at 20
// simultaneously-monitored regions; we send up to that many on every
// place-set change so the iOS-side OS state stays in sync. Phase 1
// picks the first 20 by insertion order; Phase 3 will rotate based on
// distance to the user once a real >20-place user complains. The
// shell side no-ops on Android until Phase 2 wires GeofencingClient.
//
// Debounced via setTimeout because trackPlace fires repeatedly during
// circle sync / initial apply -- coalescing avoids 10+ native calls
// per second while a circle hydrates.
const REGIONS_PUSH_DEBOUNCE_MS = 200
const REGIONS_HARD_CAP = 20
// Re-rank the OS region set once the device has moved far enough that the
// nearest-N places may have changed (proposal 2026-05-30 fix 2, Q3). Big
// enough not to churn native setMonitoredRegions calls on every ~10s fix
// while stationary or on a short walk, small enough to follow a real drive.
const REGION_RERANK_MIN_MOVE_M = 500
let _regionsPushTimer = null
// Device's last known position, used to proximity-rank which Places win the
// limited OS region slots. Null before the first fix (we then fall back to
// insertion order). _lastRegionRankPos is the position captured at the last
// push, used to decide when a move warrants a re-rank.
let _lastDevicePos = null
let _lastRegionRankPos = null
function schedulePushRegionsToShell () {
  if (_regionsPushTimer) return
  _regionsPushTimer = setTimeout(() => {
    _regionsPushTimer = null
    pushRegionsToShell()
  }, REGIONS_PUSH_DEBOUNCE_MS)
}
function pushRegionsToShell () {
  // Keep the nearest Places (proposal 2026-05-30 fix 2). Compose circleId into
  // the id so the shell-side enter/exit handler can route back to the right
  // autobase without an extra lookup; the worklet splits it on '|'.
  const selected = selectNearestRegions([..._circlePlaces.values()], _lastDevicePos, REGIONS_HARD_CAP)
  const regions = selected.map((state) => ({
    id: state.circleId + '|' + state.placeId,
    lat: state.lat,
    lon: state.lon,
    // Floor the OS-region radius at the iOS reliability minimum. A Place can
    // be smaller (MIN_PLACE_RADIUS_M), but its OS geofence still needs
    // widening or iOS may never fire the wake.
    // The JS classifier keeps state.radiusMeters unchanged (see checkPlaceTransitions).
    radius: Math.max(state.radiusMeters, OS_REGION_MIN_RADIUS_M),
  }))
  _lastRegionRankPos = _lastDevicePos
  send({ event: 'regions:set', data: { regions } })
}

// Soft-delete tombstone (proposal amended 2026-05-05). A place row
// with `deleted: true` is treated as non-existent by all consumers:
// rendering, place:list, geofence checks. Older rows without the
// field are deleted=false (additive amendment).
function isDeleted (place) {
  return place != null && place.deleted === true
}

// A row that is not a usable Place is still stored, as older versions do, so
// every version holds the same data. It is only left out where Places are read.
function isLivePlace (place) {
  return !isDeleted(place) && isUsablePlace(place) && Number.isSafeInteger(place.createdAt)
}

// IPC duplex. On mobile the RN shell exposes BareKit.IPC. On a standalone
// bare-runtime CLI launch (the desktop blind-seeder launcher spawns
// `bare src/bare.js --seed`) BareKit is undefined; bridge to bare-process
// stdio so the host parent can pipe the same JSON-newline IPC over the
// subprocess's stdin/stdout.
//
// Outbound IPC is a synchronous write straight to fd 1: bare-stdio wraps a
// piped stdout in a buffered pipe stream that does not flush to the parent
// until the worklet exits, which deadlocks the host's init handshake.
const _bareProcess = typeof BareKit === 'undefined' ? require('bare-process') : null
const _bareFs = _bareProcess ? require('bare-fs') : null
const _ipcRead = _bareProcess ? _bareProcess.stdin : BareKit.IPC
const _ipcWrite = (buf) => _bareProcess ? _bareFs.writeSync(1, buf) : BareKit.IPC.write(buf)

const send = (msg) => _ipcWrite(Buffer.from(JSON.stringify(msg) + '\n'))

// Motion counts as "recent" while CoreMotion still reports the device
// moving, or within MOTION_GRACE_MS of the last moving->stationary
// transition (the Q3 step-down grace window).
function motionIsRecent () {
  // The sensor can keep saying "moving" on a parked iPhone. Believe it only for
  // a while after the last real move.
  const stale = Bare.platform === 'ios' && Date.now() - _movedAt > MOTION_STALE_MS
  return (_motionMoving && !stale) || Date.now() < _motionRecentUntil
}

// Adaptive iOS location-mode driver (proposals 2026-05-16, 2026-05-21).
// Recomputes the desired native CLLocationManager mode from the three
// escalation inputs (trip phase, app foreground, recent motion) and
// emits location:mode:set only on an actual change. Called from the
// location:update, app:state, and motion:changed handlers and from the
// motion grace timer. The shell ignores the event on non-iOS platforms,
// so it is safe to run unconditionally.
// The start of the 90 s in which "idle" is held back: the boot, or the last time
// iOS woke this sleeping app for a location event (app:woken).
let _wakeTs = _bootTs

// iPhones: look again every minute while GPS is on in the background. Nothing
// else runs the driver on a parked phone, so GPS would stay on. It used to go
// unnoticed because iOS ended the app.
let _modeCheckTimer = null
function armModeCheck () {
  clearTimeout(_modeCheckTimer)
  if (Bare.platform !== 'ios' || _appForeground || _lastAdaptiveMode === 'idle') return
  _modeCheckTimer = setTimeout(runLocationModeDriver, MODE_CHECK_MS)
}

function runLocationModeDriver () {
  armTripSettleTimer()
  const nextMode = nextEmittedMode(
    _lastAdaptiveMode,
    {
      phase: _tripState.phase,
      appForeground: _appForeground,
      recentMotion: motionIsRecent(),
      locationStarted: _locationUpdateSeen,
      sinceBootMs: Date.now() - _wakeTs,
    },
    ADAPTIVE_LOCATION_MODE_ENABLED,
  )
  if (nextMode != null) {
    _lastAdaptiveMode = nextMode
    send({ event: 'location:mode:set', data: { mode: nextMode } })
    // The idle<->tracking flip is the key idle-trap signal: continuous fast
    // fixes only flow in 'tracking', so a trip that never escalates never arms.
    traceTrip('mode', { to: nextMode, phase: _tripState.phase, fg: _appForeground, motion: motionIsRecent() }, true)
  }
  armModeCheck()
}

// While a trip is open, close it on a timer once it has gone a full cooldown
// window without activity (proposal 2026-09-30). stepTrip only settles a trip
// when a fix arrives, and a phone parked at the end of a drive may send none
// (Android filters fixes under 10m), which would leave the trip open and the
// mode pinned to "tracking" with the GPS on. iOS settles on its next wake via
// drainTripFixes; this covers a process that stays alive. Idempotent: at most
// one timer, and none while idle.
let _tripSettleTimer = null
function armTripSettleTimer () {
  if (_tripSettleTimer || _tripState.phase === 'idle') return
  _tripSettleTimer = setTimeout(async () => {
    _tripSettleTimer = null
    try {
      const prevPhase = _tripState.phase
      const settled = settleStaleTrip(_tripState, Date.now(), tripOpts())
      if (settled.state !== _tripState) {
        _tripState = settled.state
        traceTrip('settle-timer', { from: prevPhase, completed: !!settled.completed }, true)
        if (settled.completed) await finalizeCompletedTrip(settled.completed)
        await persistTripCheckpoint()
      }
    } catch (e) { console.warn('[bare] trip settle timer failed', e?.message) }
    runLocationModeDriver()
  }, TRIP_SETTLE_TICK_MS)
}

const handlers = {
  'ping': async () => ({ ok: true, ts: Date.now() }),

  // Force a RocksDB memtable flush (truncates the WAL). Exposed for the
  // verify gate / recovery tooling; the worklet also flushes on a timer and
  // on background. See flushStore for the why (device 4fc221b3 WAL wedge).
  'store:flush': async ({ reason } = {}) => ({ flushed: await flushStore(reason || 'manual') }),

  // RN AppState foreground/background, forwarded from app/index.tsx.
  // Foreground pins the adaptive location mode to "tracking" (proposal
  // 2026-05-21) so an opened map shows fresh positions including the
  // user's own; backgrounding hands control back to the trip-phase and
  // motion escalations.
  'app:state': async ({ state } = {}) => {
    const wasForeground = _appForeground
    _appForeground = state === 'active'
    // Trace it. A great deal hangs off this flag (staged-repair retry, the
    // pending migration nudge, the stale-socket probe, the queued-transition
    // flush, the location mode driver), and when the shell stopped delivering
    // 'active' after an Activity recreate, every one of them went quiet with
    // nothing in the log to say why (2026-07-24).
    if (wasForeground !== _appForeground) mark('app:state', { state, foreground: _appForeground })
    // Reset the lastSeen movement gate on foreground so the next fix
    // (typically the foreground one-shot, #63) always publishes a current
    // position even when the user is stationary (storage-growth
    // remediation, proposal 2026-05-29).
    if (_appForeground) _lastAppendedPos.clear()
    // On foreground, nudge connections so a stale socket from a network change
    // while backgrounded is shed before the user looks at the map (proposal
    // 2026-06-01).
    if (_appForeground) probeConnections('foreground')
    if (_appForeground && _plsPeering) plsPull()
    // Backgrounding is the most likely moment just before the OS kills or the
    // user swipes the app away, so flush the WAL now to keep the next cold
    // start's replay small (store maintenance). Fire-and-forget: never block
    // the IPC response on disk I/O, and flushStore swallows its own errors.
    if (!_appForeground) { flushStore('background'); traceTrip('app-background', { phase: _tripState.phase }, true) }
    // On foreground, drain any crossings that queued while the writer was
    // read-only and re-push the OS region set, so the map the user is about to
    // look at reflects reality promptly (proposal 2026-07-01).
    if (_appForeground) {
      flushAllPendingTransitions().catch(() => {})
      schedulePushRegionsToShell()
    }
    // A staged rebuild waits for a fresh process, but this worklet outlives the
    // UI, so a swipe-away + reopen never delivered one — the banner said "reopen
    // the app" and nothing but a force-stop could satisfy it. Retry the mount
    // here instead (proposal 2026-07-16). Fire-and-forget: the mount race can
    // run REPAIR_MOUNT_TIMEOUT_MS and must not block this handler's response.
    if (_appForeground && _repairStaged.size) retryStagedRepairs().catch(() => {})
    // ...and keep retrying on a timer while the app stays open, since a user
    // watching the banner never produces another foreground. Backgrounding
    // cancels it; the next foreground retries directly.
    if (_appForeground) scheduleStagedRepairRetry()
    else cancelStagedRepairRetry()
    // Same shape for the migration nudge an owner still owes a wedged old
    // circle (proposal 2026-07-24): foreground is when a stuck base has most
    // plausibly become writable again, and the owner may never open Settings to
    // press the manual button. Fire-and-forget for the same reason.
    if (_appForeground) retryPendingSupersedes('foreground').catch(() => {})
    runLocationModeDriver()
    return { state, appForeground: _appForeground }
  },

  // A location event woke the sleeping app (proposal 2026-12-22). It says the
  // phone moved, as a fresh start after an event does, so it gets the same 90 s
  // of GPS.
  'app:woken': async () => {
    _wakeTs = Date.now()
    traceTrip('woken', { phase: _tripState.phase, mode: _lastAdaptiveMode }, true)
    if (_lastAdaptiveMode !== 'tracking') {
      _lastAdaptiveMode = 'tracking'
      send({ event: 'location:mode:set', data: { mode: 'tracking' } })
    }
    armModeCheck()
    return { ok: true }
  },

  // CoreMotion activity transition from the iOS native module (proposal
  // 2026-05-21). A stationary->moving change escalates the adaptive
  // location mode to "tracking" without waiting on the trip detector,
  // closing the idle-trap. On moving->stationary the Q3 grace window
  // holds "tracking" a while longer before a step-down is allowed.
  'motion:changed': async ({ moving } = {}) => {
    const isMoving = moving === true
    if (_motionGraceTimer) { clearTimeout(_motionGraceTimer); _motionGraceTimer = null }
    traceTrip('motion', { moving: isMoving }, true)
    if (isMoving) {
      _motionMoving = true
      _movedAt = Date.now()
    } else {
      _motionMoving = false
      _motionRecentUntil = Date.now() + MOTION_GRACE_MS
      // Nothing else fires once the device is sitting still, so arm a
      // timer to re-run the driver when the grace window lapses --
      // otherwise the mode would stay "tracking" indefinitely.
      _motionGraceTimer = setTimeout(() => {
        _motionGraceTimer = null
        runLocationModeDriver()
      }, MOTION_GRACE_MS)
    }
    runLocationModeDriver()
    return { moving: isMoving, recentMotion: motionIsRecent() }
  },

  // iOS told us CoreLocation paused or resumed continuous delivery by itself.
  // Purely diagnostic here (native re-arms delivery on its own): a `pause` line
  // landing mid-drive is what proves auto-pausing is what starves the fix
  // stream, and its absence across a whole drive is what kills that theory.
  // flushNow so it survives the app being suspended moments later, which is
  // precisely what a pause tends to precede.
  'location:pauseState': async ({ paused, mode } = {}) => {
    traceTrip('loc-pause', { paused: paused === true, mode: mode ?? null, ph: _tripState.phase }, true)
    return { ok: true }
  },

  // Default-network change on the device (wifi <-> cell, vpn on/off,
  // ethernet plug). The Android side debounces the burst of native
  // callbacks during a single transition; we receive one event per real
  // network identity change. Hyperswarm's prior DHT announcement is now
  // stale (announced an IP that's no longer ours) and any existing peer
  // sockets are dead until TCP keepalive eventually times them out.
  // _swarm.flush() forces a fresh announce on the current network so
  // peers can find this device again within seconds instead of waiting
  // on Hyperswarm's internal periodic re-announce. See proposal
  // 2026-05-07-network-change-handler.md.
  'network:changed': async ({ transport, netHandle } = {}) => {
    if (!_initialized) return { ok: false, reason: 'not_initialized' }
    mark('network:changed', { transport, netHandle })
    const result = await handleNetworkChange(_swarm)
    if (!result.ok && result.error) {
      console.warn('[bare] swarm.flush after network:changed failed', result.error)
    }
    return result
  },

  'identity:get': async () => {
    if (!_identity) return { publicKey: null, ready: false }
    return { publicKey: b4a.toString(_identity.publicKey, 'hex'), ready: true }
  },

  // Account backup (proposal 2026-10-06-owner-continuity, part 3). The key
  // is derived once from the password; the shell keeps it in its secure
  // store so auto-backup can seal without asking again.
  'account:backup:key': async ({ password } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    return accountBackup.newBackupKey(password)
  },

  // Seal the current account into a backup file. Returns the file text and
  // a fingerprint that only changes when the backup's contents would.
  'account:backup:build': async ({ key, kdf } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof key !== 'string' || key.length !== 64 || !kdf) throw new Error('backup key missing')
    const source = await readAccountForBackup()
    const plain = accountBackup.buildPlain(source)
    const file = accountBackup.sealBackup(plain, { key, kdf })
    mark('account:backup:built', { circles: plain.circles.length })
    return { contents: JSON.stringify(file), fingerprint: accountBackup.backupFingerprint(source), circles: plain.circles.length }
  },

  'account:backup:fingerprint': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    return { fingerprint: accountBackup.backupFingerprint(await readAccountForBackup()) }
  },

  // Restore an account backup on a fresh install. Writes the identity,
  // profile and circle records, then closes the store: the swarm and every
  // circle are keyed by the identity, so the shell restarts the worklet to
  // come up as the restored account (shell:worklet:restart).
  'account:restore': async ({ contents, password } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    for await (const _ of _localDb.createReadStream({ gt: 'circles:joined:', lt: 'circles:joined:~', limit: 1 })) {
      throw new Error('this phone already has circles. Restore only works on a fresh install')
    }
    const plain = accountBackup.openBackup(contents, password)
    await _localDb.put('identity', { publicKey: plain.identity.publicKey, secretKey: plain.identity.secretKey, createdAt: Date.now(), restoredAt: Date.now() })
    if (plain.profile && typeof plain.profile.displayName === 'string') {
      const profile = { displayName: plain.profile.displayName, updatedAt: Date.now() }
      if (typeof plain.profile.avatar === 'string') profile.avatar = plain.profile.avatar
      await _localDb.put('profile', profile)
    }
    for (const c of plain.circles) {
      await _goodbyes.finish(c.circleId, 'restored')
      await _localDb.put('circles:joined:' + c.circleId, c)
    }
    mark('account:restored', { circles: plain.circles.length, pk: plain.identity.publicKey.slice(0, 8) })
    _initialized = false
    _lookAgain.stopAll()
    try { await _swarm?.destroy() } catch {}
    try { await _store?.close() } catch {}
    return { ok: true, circles: plain.circles.length, displayName: plain.profile?.displayName ?? null }
  },

  'profile:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const row = await _localDb.get('profile')
    return row ? row.value : null
  },

  'profile:set': async (args = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    const { displayName } = args
    if (typeof displayName !== 'string') throw new Error('displayName must be a string')
    const trimmed = displayName.trim().slice(0, 64)
    if (trimmed.length === 0) throw new Error('displayName must be non-empty')
    // avatar handling distinguishes three states:
    //   - key absent          → preserve existing avatar (PATCH-like)
    //   - key present, null   → explicit clear
    //   - key present, string → validate + set
    // The previous implementation conflated absent and null, so any name
    // update wiped the photo.
    const avatarSpecified = Object.prototype.hasOwnProperty.call(args, 'avatar')
    const avatar = args.avatar
    let avatarValue
    if (!avatarSpecified) {
      const existing = await _localDb.get('profile')
      avatarValue = existing?.value?.avatar ?? null
    } else if (avatar === null || avatar === undefined) {
      avatarValue = null
    } else if (typeof avatar !== 'string') {
      throw new Error('avatar must be a string or null')
    } else {
      // avatar: a data URL (current) or raw base64 (legacy v1 = JPEG).
      // Cap is on the BASE64 PORTION only; the prefix is free.
      const comma = avatar.indexOf(',')
      const b64Len = (avatar.startsWith('data:') && comma > 0)
        ? avatar.length - comma - 1
        : avatar.length
      if (b64Len > AVATAR_MAX_BASE64) {
        throw new Error('avatar too large; pick a smaller photo')
      }
      avatarValue = avatar
    }

    const updatedAt = Date.now()
    const profile = { displayName: trimmed, updatedAt, v: 1 }
    if (avatarValue) profile.avatar = avatarValue
    await _localDb.put('profile', profile)

    // Re-broadcast member row to every writable circle so peers see the new name + avatar.
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    let republished = 0
    for (const [circleId, base] of _circleBases) {
      if (!base.writable) continue
      try {
        const existing = await base.people.get('member:' + ourKey)
        const joinedAt = existing?.value?.joinedAt ?? updatedAt
        const memberValue = { pubkey: ourKey, displayName: trimmed, joinedAt, caps: MY_CAPS, ...usedInvites(existing?.value), v: 1 }
        if (avatarValue) memberValue.avatar = avatarValue
        await base.append({
          type: 'put',
          key: 'member:' + ourKey,
          value: signOwnMember(circleId, memberValue, existing?.value),
        })
        republished++
      } catch {
        // base closed mid-flight, etc.
      }
    }
    return { ok: true, displayName: trimmed, updatedAt, republished }
  },

  'circle:create': async ({ name } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof name !== 'string' || name.length === 0 || name.length > 64) {
      throw new Error('name must be a non-empty string of at most 64 chars')
    }

    const circleId = generateCircleId()
    const circleKey = generateCircleKey()
    // Per-circle block-encryption key. Always-on for new circles (proposal
    // 2026-05-19-blind-seeder-peers Q1 resolution). Distinct from circleKey
    // so a blind seeder holding the swarm topic seed cannot derive enc.
    const encryptionKey = generateEncryptionKey()
    const encryptionKeyBuf = b4a.from(encryptionKey, 'hex')
    const ownerPublicKey = b4a.toString(_identity.publicKey, 'hex')
    const createdAt = Date.now()
    const profile = await readProfileForMemberRow(ownerPublicKey)

    // Open the per-circle Autobase as the founding writer (bootstrap=null).
    // Autobase auto-generates the writer keypair under our corestore
    // namespace; base.local.key becomes the published bootstrap (proposal
    // §2 amended 2026-05-04).
    const ns = _store.namespace(circleId)
    const base = await newCircleBase(circleId, ns, null, {
      open: openCircleView,
      apply: (nodes, view, b) => applyCircleNodes(nodes, view, b, circleId),
      valueEncoding: recordEncoding,
      encryptionKey: encryptionKeyBuf,
    })
    await base.ready()
    attachConflictListeners(base, circleId)
    _circleBases.set(circleId, base)
    const bootstrap = b4a.toString(base.local.key, 'hex')

    // Append initial replicated records per proposal §3 schema.
    await base.append({
      type: 'put',
      key: 'circle',
      value: signCircleRow({ id: circleId, name, ownerKey: ownerPublicKey, createdAt, encrypted: true, v: 1 }),
    })
    const ownerMember = { pubkey: ownerPublicKey, displayName: profile.displayName, joinedAt: createdAt, caps: MY_CAPS, v: 1 }
    if (profile.avatar) ownerMember.avatar = profile.avatar
    await base.append({
      type: 'put',
      key: 'member:' + ownerPublicKey,
      value: signOwnMember(circleId, ownerMember),
    })

    await _localDb.put('circles:joined:' + circleId, {
      circleId,
      name,
      circleKey,
      bootstrap,
      encryptionKey,
      role: 'owner',
      createdAt,
    })

    const invite = buildInvite({ circleId, name, circleKey, bootstrap, encryptionKey, inviterPublicKey: ownerPublicKey })

    joinCircleTopic(circleId, circleKey)
    // Open pair + admission channels for the new circle on any live
    // connection (e.g. an existing connection to a followed seeder for
    // another circle) so the seeder's announce can be received here.
    openPairChannelsForCircle(circleId, base)

    // Auto-follow (proposal amendment 2026-05-20): push the updated
    // bundle to followed seeders so the new circle seeds, and write the
    // admission rows directly — the founder is the writer here, so the
    // seeder shows up in every member's Seeders list immediately with no
    // announce handshake.
    repushFollowedSeeders().catch(() => {})
    admitFollowedSeedersToCircle(circleId, base).catch(() => {})

    return { circleId, circleKey, bootstrap, encryptionKey, name, ownerPublicKey, createdAt, invite }
  },

  // Export a circle's curated config (name + Places + per-circle toggles) as a
  // versioned, keyless JSON envelope (proposal 2026-06-17). Read-only.
  'circle:export': async ({ circleId, password } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const config = await readCircleConfigForExport(circleId)
    // Refuse rather than hand back a file that looks complete but has lost
    // every Place because the circle's data is stuck.
    if (config.placesUnavailable) throw new Error("Could not read this circle's Places - its data is stuck. Repair the circle and try again.")
    const exported = buildExport(config)
    // Optional password (proposal 2026-10-06-owner-continuity).
    return (typeof password === 'string' && password.length > 0) ? accountBackup.sealCircleExport(exported, password) : exported
  },

  // Create a brand-new circle from a previously-exported config envelope.
  // Always mints a fresh circle (the envelope carries no keys/ids); returns the
  // new circle's invite for the owner to share.
  'circle:import': async ({ payload, password } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (accountBackup.isSealedCircleExport(payload)) {
      if (typeof password !== 'string' || password.length === 0) return { ok: false, needsPassword: true }
      payload = accountBackup.openCircleExport(payload, password)
    }
    const result = validateImport(payload)
    if (!result.ok) throw new Error('invalid import: ' + result.error)
    const created = await createCircleFromConfig(result.value)
    return {
      circleId: created.circleId,
      name: created.name,
      invite: created.invite,
      placesCopied: created.placesCopied,
      placesSkipped: created.placesSkipped,
    }
  },

  // In-app one-shot: recreate THIS circle on a fresh empty Autobase, keeping its
  // name + Places + toggles, and link the two locally so Settings can tell them
  // apart and guard the delete screen. Owner-only. Leaves the source untouched.
  'circle:recreate': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const sourceRec = await _localDb.get('circles:joined:' + circleId)
    if (!sourceRec) throw new Error('unknown circle: ' + circleId)
    const sourceBase = _circleBases.get(circleId)
    if (!sourceBase) throw new Error('unknown circle: ' + circleId)
    assertCanManage(await ownerStanding(circleId, sourceBase), 'recreate')

    const sourceConfig = await readCircleConfigForExport(circleId)
    const created = await createCircleFromConfig(sourceConfig)
    const recreatedAt = Date.now()
    // Local-only links: distinguish the two same-named circles in Settings and
    // back the delete-confirmation guard (proposal 2026-06-17). No wire effect.
    const newRec = await _localDb.get('circles:joined:' + created.circleId)
    if (newRec) {
      await _localDb.put('circles:joined:' + created.circleId, { ...newRec.value, recreatedFrom: circleId, recreatedAt })
    }
    await _localDb.put('circles:joined:' + circleId, { ...sourceRec.value, recreatedTo: created.circleId, recreatedAt })

    // Post the in-band migration nudge into the OLD circle so upgraded members
    // get a one-tap "your group moved" prompt carrying the new invite (proposal
    // 2026-06-17 slice 3). Best-effort: a supersede failure (e.g. source not yet
    // writable) must not fail the recreate, which already succeeded.
    //
    // It fails more often than the happy path suggests: the circles owners
    // recreate are usually the wedged ones, and a wedged base is exactly what
    // can't be appended to. So we REPORT the outcome instead of swallowing it -
    // the owner has to know whether members were nudged or whether the invite
    // is the only way they'll hear about the move.
    let superseded = false
    let supersedeReason = null
    try {
      const r = await handlers['circle:supersede']({ oldCircleId: circleId, newCircleId: created.circleId })
      superseded = r?.ok === true
      if (!superseded) supersedeReason = r?.reason ?? 'failed'
    } catch (e) {
      supersedeReason = e?.message ?? String(e)
      console.warn('[bare] circle:supersede during recreate failed', supersedeReason)
    }
    mark('circle:recreate:done', {
      cid: created.circleId.slice(0, 8),
      from: circleId.slice(0, 8),
      places: created.placesCopied,
      skipped: created.placesSkipped.length,
      unreadable: sourceConfig.placesUnavailable === true,
      superseded,
      reason: supersedeReason,
    })

    return {
      circleId: created.circleId,
      name: created.name,
      invite: created.invite,
      sourceCircleId: circleId,
      placesCopied: created.placesCopied,
      placesSkipped: created.placesSkipped,
      placesUnavailable: sourceConfig.placesUnavailable === true,
      superseded,
      supersedeReason,
    }
  },

  // Post (or re-post) the owner-signed migration nudge into the OLD circle's
  // Autobase: a `supersede:{newCircleId}` record carrying the new circle's
  // invite, readable only by the old circle's current members (the view is
  // encrypted with the old encryptionKey, so the blind seeder can't read it).
  // applyCircleNodes accepts it only when its signature verifies against the
  // circle's ownerKey, so no other writer can forge a "we moved" notice. A
  // no-op for a non-owner of the old circle. Proposal 2026-06-17 slice 3.
  //
  // Owns the retry bookkeeping for its own outcome (proposal 2026-07-24): a
  // retryable failure leaves a `supersede:pending:` row that the foreground
  // sweep and the owner's "Notify members" button both re-drive, and any
  // success clears it. Keeping that here rather than in the callers means the
  // automatic and manual paths can never disagree about the state.
  'circle:supersede': async ({ oldCircleId, newCircleId, manual = false } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof oldCircleId !== 'string') throw new Error('oldCircleId must be a string')
    if (typeof newCircleId !== 'string') throw new Error('newCircleId must be a string')
    if (!_circleBases.has(oldCircleId)) throw new Error('unknown circle: ' + oldCircleId)
    const result = await postSupersede(oldCircleId, newCircleId)
    await recordSupersedeOutcome(oldCircleId, newCircleId, result, manual === true)
    return result
  },

  'circle:join': async ({ invite } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof invite !== 'string') throw new Error('invite must be a string')

    const onePerson = readInvite(invite)
    if (onePerson) return await joinWithOnePersonLink(invite, onePerson)

    const parsed = parseInvite(invite)
    if (!parsed.ok) throw new Error('invalid invite: ' + parsed.error)
    // A watch invite is for the PearCircle desktop app (proposal
    // 2026-10-18-watch-only-client). Joining it as a phone member would
    // quietly turn a watcher invite into a full one.
    if (parsed.role === 'watch' && !_watchMode) throw new Error('This is a watch invite for the PearCircle desktop app. Ask for a normal invite to join from a phone.')

    const { circleId, name, circleKey, bootstrap, inviterPublicKey, encryptionKey } = parsed

    await _goodbyes.finish(circleId, 'joined')
    if (await _localDb.get('erase:' + circleId)) throw new Error('This circle is still being erased from this phone. Close the app, open it again and try once more.')

    // Idempotent: if we already have a record (owner or member), return it
    // unchanged. The owner re-scanning their own invite must not be demoted
    // to 'member', and a member re-scanning the same invite is a no-op.
    const existing = await _localDb.get('circles:joined:' + _moves.lastOf(circleId))
    if (existing && existing.value.circleId !== circleId) return { ...existing.value, alreadyJoined: true }
    if (existing) {
      // Rejoining with a fresh invite after being removed or leaving, before
      // the old record was cleaned up: count this as a new join so
      // autoAppendMemberRow out-dates the tombstone (shouldRecoverFromTombstone).
      const base = _circleBases.get(circleId)
      const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
      const row = base && (await base.people.get('member:' + ourKeyHex).catch(() => null))?.value
      const removedTs = base && (await base.view.get('removed:' + ourKeyHex).catch(() => null))?.value?.ts
      const leftTs = base && (await base.view.get('left:' + ourKeyHex).catch(() => null))?.value?.leftAt
      if (memberHiddenByRemoved(removedTs, row?.joinedAt) || memberHiddenByLeft(leftTs, row?.joinedAt)) {
        const record = { ...existing.value, joinedAt: Date.now() }
        await _localDb.put('circles:joined:' + circleId, record)
        _leavingCircles.delete(circleId)
        return { ...record, alreadyJoined: true }
      }
      return { ...existing.value, alreadyJoined: true }
    }

    // Open the per-circle Autobase as a reader. Replication populates the
    // view once a writer connects. addWriter (slice 6E) flips writable=true.
    // encryptionKey is null for legacy unencrypted invites; in that case
    // Autobase opens without block encryption (proposal 2026-05-19 Compat).
    // A device that holds nothing of the circle gets a new writer key, by using a
    // rebuild generation no earlier join had. Its old log may still be with the
    // others, and writing to it again would fork it (proposal 2026-12-28-lost-entries).
    const first = _store.get({ key: b4a.from(bootstrap, 'hex'), active: false })
    await first.ready()
    const rebuildGen = !first.writable && first.length === 0 ? Date.now() : 0
    await first.close()
    const ns = _store.namespace(circleNamespaceKey(circleId, rebuildGen))
    const baseOpts = {
      open: openCircleView,
      apply: (nodes, view, b) => applyCircleNodes(nodes, view, b, circleId),
      valueEncoding: recordEncoding,
    }
    if (encryptionKey) baseOpts.encryptionKey = b4a.from(encryptionKey, 'hex')
    const base = await newCircleBase(circleId, ns, b4a.from(bootstrap, 'hex'), baseOpts)
    await base.ready()
    attachConflictListeners(base, circleId)

    // Stale-invite check (proposal amendment 2026-05-07 §1). Join the
    // swarm topic briefly so we can pull the latest `circle:` row; if the
    // owner has already torn down, refuse the join with a clear error.
    // We mount the topic before checking so peers serving the deleted
    // tombstone can reach us. If the post-sync circle row carries
    // `deleted: true`, we close the autobase and clean up the namespace
    // we never persisted; nothing lingers on disk.
    //
    // discovery.flushed() drives the DHT announce + lookup synchronously
    // so the existing writer finds us (and we find them) before the
    // user dismisses the "Joining…" dialog. Without it the joiner
    // sometimes sits with no peers for tens of seconds and pre-existing
    // members appear "disconnected" until an app restart kicks the DHT.
    // Make the encryption key resolvable BEFORE the base goes live (2026-07-24).
    // Registering the base opens this circle to the location write loop, which
    // iterates every base in _circleBases - but the joined record carrying the
    // key is not persisted until the end of this handler, after a DHT flush and
    // a base.update() that take seconds. Any fix landing in that window used to
    // resolve "no key", cache it, and create this member's last-known core
    // UNENCRYPTED for the whole session. That is how two Hudgins members ended
    // up publishing their positions in the clear on 2026-06-19, the day they
    // rejoined. Priming the cache closes the window without persisting a joined
    // record before the deleted-circle and franken-invite checks below have
    // passed - a record written that early would survive a crash mid-join and
    // enrol this device in a circle it never validated.
    if (encryptionKey) _circleEncKeys.set(circleId, encryptionKey)
    _circleBases.set(circleId, base)
    const discovery = joinCircleTopic(circleId, circleKey)
    if (discovery && typeof discovery.flushed === 'function') {
      try { await discovery.flushed() } catch (e) {
        console.warn('[bare] discovery.flushed during join failed', e?.message)
      }
    }
    try {
      await base.update()
    } catch (e) { console.warn('[bare] base.update during join failed', e?.message) }
    const circleRow = await base.view.get('circle')
    if (circleRow?.value?.deleted) {
      // Roll back: leave swarm (only if we own the topic), close base, clear
      // in-memory state.
      rollbackJoinTopic(circleId, circleKey)
      try { await base.close() } catch {}
      _circleBases.delete(circleId)
      _circlePeers.delete(circleId)
      _circleEncKeys.delete(circleId)
      throw new Error('this circle has been deleted by the owner')
    }
    // New keys went to the people in this circle at that time (src/moves.js).
    const move = pickMove(await readMoves(base.view), circleRow?.value?.ownerKey)
    if (move && !(b4a.toString(_identity.publicKey, 'hex') in move.sealed)) {
      rollbackJoinTopic(circleId, circleKey)
      try { await base.close() } catch {}
      _circleBases.delete(circleId)
      _circlePeers.delete(circleId)
      _circleEncKeys.delete(circleId)
      throw new Error('This link no longer works. Ask someone in the circle for a new one.')
    }
    // circleId-binding guard (proposal 2026-06-11). The founder wrote the
    // canonical id into the `circle` row at creation; if the invite's circleId
    // disagrees, adopting it would diverge this device from every other member
    // and silently break the per-circle protomux channels (pair / live / admin
    // all key on circleId). A mismatch is always a malformed or stale invite,
    // so reject rather than reconcile (reconciling means re-keying all local
    // state). Only fires on a positive mismatch - if the row hasn't replicated
    // yet (id undefined) we don't block the join.
    if (inviteCircleIdMismatch(circleId, circleRow?.value)) {
      rollbackJoinTopic(circleId, circleKey)
      try { await base.close() } catch {}
      _circleBases.delete(circleId)
      _circlePeers.delete(circleId)
      _circleEncKeys.delete(circleId)
      throw new Error('invite does not match this circle (malformed or stale invite)')
    }

    // Only now - the circle is confirmed real and not a franken - advertise our
    // writer key over the pair channel. Doing this before the canonical-id check
    // let a rejected franken join (for a circle we share an autobase with) get a
    // junk writer admitted into the shared autobase before the rollback. The
    // pair channel isn't needed for base.update above (that replicates over the
    // connection-level corestore stream). Proposal 2026-06-11 follow-up.
    openPairChannelsForCircle(circleId, base)

    const joinedAt = Date.now()
    const record = {
      circleId,
      name,
      circleKey,
      bootstrap,
      role: 'member',
      inviterPublicKey,
      joinedAt,
    }
    if (encryptionKey) record.encryptionKey = encryptionKey
    if (rebuildGen) {
      record.rebuildGen = rebuildGen
      // The same goes for our last-known position.
      await _localDb.put('lastknownSelfName:' + circleId, 'self:' + rebuildGen)
    }
    await _localDb.put('circles:joined:' + circleId, record)

    // Auto-follow: push the updated bundle to followed seeders so the
    // joined circle seeds too (proposal amendment 2026-05-20).
    repushFollowedSeeders().catch(() => {})

    return { ...record, alreadyJoined: false }
  },

  // Joins with a one-person link that no member has answered yet.
  'invites:pending': async () => ({ pending: _invites ? _invites.pending() : [] }),

  'invites:stop': async ({ id } = {}) => {
    if (typeof id !== 'string') throw new Error('id must be a string')
    if (_invites) await _invites.cancel(id)
    return { ok: true }
  },

  'circle:get': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    return await safeSnapshot(circleId, base)
  },

  'circles:getAll': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const out = []
    for (const [circleId, base] of _circleBases) {
      try {
        const snap = await safeSnapshot(circleId, base)
        // Attach the local-only recreate links + createdAt so the Settings UI
        // can date each row, show member counts, badge a recreated pair
        // ("Being replaced" / "New") and guard the delete confirmation
        // (proposal 2026-06-17 slice 3). These live in the joined record, not
        // the replicated view, so they're read here rather than in the snapshot.
        const localRec = await _localDb.get('circles:joined:' + circleId).catch(() => null)
        const lv = localRec?.value || {}
        // Self-heal the local name cache: the app shows snap.circle.name (live
        // view), but circles:joined.name only updates at create/join + on the
        // renamer's own device, so a member who joined before a rename keeps a
        // stale name that seed invites then leak. Mirror the live name back when
        // it has moved past the cache. Only writes on an actual change, so the
        // ~3s poll isn't chatty; skips when the view hasn't replicated (snap.circle
        // null / empty name) so a cold-boot blank can't clobber a good cache.
        const healedName = resolveCircleName(lv.name, snap?.circle)
        if (localRec && healedName && healedName !== lv.name) {
          lv.name = healedName
          await _localDb.put('circles:joined:' + circleId, { ...localRec.value, name: healedName }).catch(() => {})
        }
        out.push({
          circleId,
          ...snap,
          createdAt: typeof lv.createdAt === 'number' ? lv.createdAt : (typeof lv.joinedAt === 'number' ? lv.joinedAt : null),
          recreatedFrom: lv.recreatedFrom || null,
          recreatedTo: lv.recreatedTo || null,
          recreatedAt: typeof lv.recreatedAt === 'number' ? lv.recreatedAt : null,
          // The circle this one replaced when it got new keys (src/moves.js).
          movedFrom: lv.movedFrom || null,
          // The migration nudge this circle still owes its members (proposal
          // 2026-07-24). In-memory read, so it costs the poll nothing.
          supersedePending: _supersedePending.has(circleId),
          // Owner / co-owner standing (proposal 2026-10-06-owner-continuity).
          owner: await readOwnerStandingForUi(circleId, base),
          // Whether the owner can give the circle new keys, and whether someone
          // was removed while it had none.
          keys: { offered: NEW_KEYS, someoneRemoved: NEW_KEYS && snap.someoneRemoved },
        })
        // A repairing circle is "done enough" once its rebuilt base is
        // writable again (re-admitted as a writer == functional). Historical
        // catch-up continues as normal replication after this.
        if (_repairingCircles.has(circleId) && base.writable) clearRepairing(circleId)
        // Maintenance: every refresh, ensure our member row exists in
        // every writable circle. Idempotent: skips if a row already
        // exists. This is the reliable path that catches cases the
        // apply-branch hook misses (timing, missed restart, etc). Skip a
        // degraded circle: its view reads stall, so this would just spawn
        // more hung tasks until the next-boot nukeTip heals it (2026-06-03c).
        if (!_degradedCircles.has(circleId)) autoAppendMemberRow(circleId).catch(() => {})
      } catch (e) {
        // Surface the failure but keep going so one bad base doesn't
        // black out the whole home view.
        out.push({ circleId, error: String(e?.message ?? e) })
      }
    }
    return { circles: out, selfLastSeen: _selfLastSeen }
  },

  'circle:append:member': async ({ circleId, displayName } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')

    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const profile = await readProfileForMemberRow(ourKey)
    const dn = (typeof displayName === 'string' && displayName.length > 0)
      ? displayName.slice(0, 64)
      : profile.displayName
    const joinedAt = Date.now()

    const existing = await base.people.get('member:' + ourKey)
    const memberValue = { pubkey: ourKey, displayName: dn, joinedAt, caps: MY_CAPS, ...usedInvites(existing?.value), v: 1 }
    if (profile.avatar) memberValue.avatar = profile.avatar
    await base.append({
      type: 'put',
      key: 'member:' + ourKey,
      value: signOwnMember(circleId, memberValue, existing?.value),
    })

    return { ok: true, pubkey: ourKey, displayName: dn, joinedAt }
  },

  'place:create': async ({ circleId, name, lat, lon, radiusMeters, type } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 64) {
      throw new Error('name must be a non-empty string of at most 64 chars')
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('lat must be in [-90, 90]')
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error('lon must be in [-180, 180]')
    if (!Number.isFinite(radiusMeters) || radiusMeters < MIN_PLACE_RADIUS_M || radiusMeters > 10000) {
      throw new Error('radiusMeters must be in [' + MIN_PLACE_RADIUS_M + ', 10000]')
    }

    // Optional (proposals/2026-12-07-place-type.md); throws on an unknown one.
    const placeType = nextPlaceType(undefined, type)

    const id = generatePlaceId()
    const createdBy = b4a.toString(_identity.publicKey, 'hex')
    const createdAt = Date.now()
    const place = { id, name: name.trim(), lat, lon, radiusMeters, createdBy, createdAt, v: 1 }
    if (placeType) place.type = placeType
    const value = signPlace(place, createdBy, _identity.secretKey, null, createdAt)

    await base.append({ type: 'put', key: 'place:' + id, value })
    return { ok: true, place: value }
  },

  'place:update': async ({ circleId, placeId, name, radiusMeters, type } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof placeId !== 'string') throw new Error('placeId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 64) {
      throw new Error('name must be a non-empty string of at most 64 chars')
    }
    if (!Number.isFinite(radiusMeters) || radiusMeters < MIN_PLACE_RADIUS_M || radiusMeters > 10000) {
      throw new Error('radiusMeters must be in [' + MIN_PLACE_RADIUS_M + ', 10000]')
    }
    const existing = await base.view.get('place:' + placeId)
    if (!existing || !existing.value) throw new Error('place not found')
    const prev = existing.value
    // Preserve id, lat, lon, createdBy from the original. Bump
    // createdAt to now, or to just after the original's date if that is
    // later (signPlace) - the apply branch (proposal §4) treats
    // createdAt as the LWW timestamp, so a fresh value here wins
    // over older replicas. Original creation time is sacrificed for
    // simplicity; if we want to preserve it later, add a separate
    // updatedAt field and amend the apply rule.
    const place = {
      id: prev.id,
      name: name.trim(),
      lat: prev.lat,
      lon: prev.lon,
      radiusMeters,
      createdBy: prev.createdBy,
      v: 1,
    }
    // No `type` given keeps the current one, so a rename never drops it;
    // null removes it (proposals/2026-12-07-place-type.md).
    const placeType = nextPlaceType(prev.type, type)
    if (placeType) place.type = placeType
    const value = signPlace(place, b4a.toString(_identity.publicKey, 'hex'), _identity.secretKey, prev)
    await base.append({ type: 'put', key: 'place:' + placeId, value })
    return { ok: true, place: value }
  },

  'place:delete': async ({ circleId, placeId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof placeId !== 'string') throw new Error('placeId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const existing = await base.view.get('place:' + placeId)
    if (!existing || !existing.value) throw new Error('place not found')
    if (isDeleted(existing.value)) return { ok: true, place: existing.value }
    const prev = existing.value
    // Soft-delete tombstone: same key, deleted: true, fresh
    // createdAt + deletedAt. The apply branch's existing
    // LWW-on-createdAt rule (proposal §4) keeps this winning over
    // older replicas. Undelete is just a non-deleted write with a
    // newer createdAt.
    const now = Date.now()
    const value = signPlace({
      id: prev.id,
      name: prev.name,
      lat: prev.lat,
      lon: prev.lon,
      radiusMeters: prev.radiusMeters,
      createdBy: prev.createdBy,
      deleted: true,
      deletedAt: now,
      v: 1,
    }, b4a.toString(_identity.publicKey, 'hex'), _identity.secretKey, prev, now)
    await base.append({ type: 'put', key: 'place:' + placeId, value })
    return { ok: true, place: value }
  },

  'place:list': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    // No base.update(): same cold-boot discovery stall as snapshotCircle
    // (see the note there). Read the on-disk view directly.
    const places = []
    for await (const { value } of base.view.createReadStream({ gt: 'place:', lt: 'place:~' })) {
      if (isLivePlace(value)) places.push({ ...value, name: shownText(value.name) })
    }
    return { places }
  },

  'geofence:transition': async ({ circleId, placeId, kind, lat, lon, accuracy, ts } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof placeId !== 'string') throw new Error('placeId must be a string')
    if (kind !== 'enter' && kind !== 'exit') throw new Error("kind must be 'enter' or 'exit'")
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')

    const stamp = typeof ts === 'number' ? ts : Date.now()
    if (stamp > Date.now() + FUTURE_TS_TOLERANCE_MS) {
      throw new Error('ts is too far in the future')
    }
    // Manual fire (debug affordance): bypass the same-kind guard so a tester
    // can re-emit a kind on demand, but still keep the guard's state in sync.
    const transition = await appendTransition(base, placeId, kind, stamp, { circleId, force: true })
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      await appendLastSeen(base, lat, lon, accuracy, stamp)
    }
    // Sync the tracked classification so the JS check doesn't fight with
    // the manual fire on the next location:update.
    const tracked = _circlePlaces.get(circleId + '|' + placeId)
    if (tracked) {
      tracked.lastClassification = kind === 'enter' ? 'inside' : 'outside'
      tracked.geoDwell = { pending: null, count: 0 }
      await persistClassification(circleId, placeId, tracked.lastClassification, stamp)
    }

    return { ok: true, transition }
  },

  // Rebuild a shareable invite for a circle the local device is already
  // a member of. The persisted joined-record holds everything buildInvite
  // needs (circleId, name, circleKey, bootstrap); the inviter pubkey is
  // ours so peers know who shared it. Used by the existing-circle share
  // flow — no new state, no Hyperbee writes, just a deterministic build.
  // `role: 'watch'` builds a watch invite for the desktop watcher (proposal
  // 2026-10-18-watch-only-client).
  // `another` makes a new one-person link next to the ones that are still open.
  'circle:invite': async ({ circleId, role, another } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const record = await _localDb.get('circles:joined:' + circleId)
    if (!record?.value) throw new Error('not a member of that circle')
    const { name, circleKey, bootstrap, encryptionKey } = record.value
    if (await givesOnePersonLinks(circleId)) return await onePersonLink(circleId, record.value, role === 'watch' ? 'watch' : 'member', another === true)
    const inviterPublicKey = b4a.toString(_identity.publicKey, 'hex')
    const invite = buildInvite({ circleId, name, circleKey, bootstrap, encryptionKey, inviterPublicKey, role: role === 'watch' ? 'watch' : 'member' })
    return { invite, name }
  },

  // What became of a one-person link: { used: { pubkey, name } | null, cancelled }.
  'circle:invite:state': async ({ circleId, id } = {}) => {
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('not a member of that circle')
    const invite = await lookupInvite(base.people, id)
    return { used: invite?.used ?? null, cancelled: !invite || invite.cancelled }
  },

  'circle:invite:cancel': async ({ circleId, id } = {}) => {
    if (typeof circleId !== 'string' || typeof id !== 'string') throw new Error('circleId and id must be strings')
    if (!(await saveMyInvites(circleId, (list) => list.map((i) => (i.id === id ? { ...i, off: true } : i))))) throw new Error('The link could not be cancelled. Please try again.')
    return { ok: true }
  },

  // Mint a seed-only invite for a circle the local device is a member of.
  // Proposal 2026-05-19-blind-seeder-peers slice 3b. The seed invite uses
  // the /circle/seed path and intentionally omits any encryption-key field
  // so a blind seeder consuming it cannot decrypt circle content. The
  // optional label is for the inviter's own record-keeping and is NOT
  // baked into the URL (it lands on the seeder:{pubkey} row at admission
  // time in slice 3d).
  'circle:invite:seed': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const record = await _localDb.get('circles:joined:' + circleId)
    if (!record?.value) throw new Error('not a member of that circle')
    const { name, circleKey, bootstrap } = record.value
    // Defense-in-depth (bugfix 2026-06-19): refuse to mint a seed invite from a
    // franken local record whose circleId disagrees with the founder-written
    // circle.id in our own view — it would enroll a phantom on the blind seeder.
    const base = _circleBases.get(circleId)
    let viewRow = null
    if (base) { try { viewRow = await base.view.get('circle') } catch (e) { /* view not ready */ } }
    if (inviteCircleIdMismatch(circleId, viewRow?.value)) {
      throw new Error('refusing to mint a seed invite: local record does not match this circle')
    }
    const liveName = resolveCircleName(name, viewRow)
    const inviterPublicKey = b4a.toString(_identity.publicKey, 'hex')
    const invite = buildSeedInvite({ circleId, name: liveName, circleKey, bootstrap, inviterPublicKey })
    return { invite, name: liveName }
  },

  // List the current (non-revoked) seeders for a circle the local device
  // is a member of. Proposal 2026-05-19-blind-seeder-peers slice 3b.
  // Reads the autobase view's `seeder:` prefix; the apply branch already
  // rejected malformed / unauthorized rows, so consumers can trust the
  // shape returned here. Settings UI in slice 4 renders this list.
  'circle:seeders:list': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    const seeders = []
    for await (const { value } of base.view.createReadStream({
      gt: 'seeder:',
      lt: 'seeder:~',
    })) {
      // `left` rows are seeders that left/were removed — hidden entirely
      // (proposal 2026-06-17-seeder-leave-propagation), unlike `revoked`.
      if (!value || value.revoked === true || value.left === true) continue
      seeders.push({
        pubkey: value.pubkey,
        addedBy: value.addedBy,
        addedAt: value.addedAt,
        updatedAt: value.updatedAt,
        label: typeof value.label === 'string' ? value.label : null,
        // Build version learned from the seeder's admission announce (proposal
        // 2026-06-05-seeder-update slice 1). undefined → never connected this
        // session; null → connected but pre-version (old) seeder.
        version: _seederVersions.has(value.pubkey) ? _seederVersions.get(value.pubkey) : undefined,
        // ms of the last admission announce from this seeder for this circle,
        // or null if it has never announced here. The admission row alone does
        // not imply coverage - it is written locally for every followed seeder
        // at circle:create - so this is the field that says whether the seeder
        // really has the circle.
        lastSeenAt: _seederLastSeen.get(seederSeenKey(circleId, value.pubkey)) ?? null,
      })
    }
    return { seeders }
  },

  // Mint seed invites for every encrypted circle this device is in,
  // newline-joined into one bundle. Proposal amendment 2026-05-19
  // (global seeder setup): a seeder operator wants one device covering
  // all their circles, so the UI mints the whole set in one action.
  // Legacy unencrypted circles can't take a blind seeder (no encryption
  // boundary to hide behind) — they're skipped and counted. Each bundle
  // line is an independent /circle/seed URL that round-trips through
  // parseSeedInvite; no new invite grammar.
  'circle:invite:seed:all': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const { entries, skipped } = await collectSeedInvites()
    return {
      bundle: entries.map((e) => e.invite).join('\n'),
      invites: entries.map(({ circleId, name }) => ({ circleId, name })),
      skipped,
    }
  },

  // Every seeder across every circle this device is in, grouped by
  // seeder pubkey so the Settings UI renders one row per seeder device
  // (each listing the circles it covers). Proposal amendment 2026-05-19
  // (global seeder setup). Includes revoked rows with a revoked flag so
  // the UI can show per-circle state.
  'seeders:listAll': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const byPubkey = new Map()
    for (const [circleId, base] of _circleBases) {
      let circleName = circleId.slice(0, 8)
      try {
        const circleRow = await base.view.get('circle')
        circleName = shownText(circleRow?.value?.name) || circleName
      } catch {}
      try {
        for await (const { value } of base.view.createReadStream({
          gt: 'seeder:',
          lt: 'seeder:~',
        })) {
          if (!value || typeof value.pubkey !== 'string') continue
          // A seeder that left / was removed is hidden entirely (proposal
          // 2026-06-17-seeder-leave-propagation). If this is its only circle,
          // the seeder won't appear at all; if it's still live elsewhere, just
          // this circle is dropped from its list.
          if (value.left === true) continue
          let entry = byPubkey.get(value.pubkey)
          if (!entry) {
            entry = { pubkey: value.pubkey, label: null, followed: false, circles: [] }
            byPubkey.set(value.pubkey, entry)
          }
          if (!entry.label && typeof value.label === 'string') entry.label = value.label
          // lastSeenAt distinguishes a seeder that has actually announced for
          // this circle from one merely admitted at circle:create. null = never
          // heard from for this circle, i.e. it is NOT known to hold it. The
          // held/unconfirmed split is derived from this by summarizeSeederCircles
          // so there is exactly one source of truth.
          entry.circles.push({
            circleId,
            name: circleName,
            revoked: value.revoked === true,
            lastSeenAt: _seederLastSeen.get(seederSeenKey(circleId, value.pubkey)) ?? null,
          })
          // Build version learned from this seeder's admission announce (proposal
          // 2026-06-05-seeder-update slice 1). undefined = not connected this
          // session; null = connected but pre-version (out-of-date) seeder.
          if (_seederVersions.has(value.pubkey)) entry.version = _seederVersions.get(value.pubkey)
        }
      } catch {}
    }
    // Mark which seeders are followed (auto-enrolled in new circles).
    // Proposal amendment 2026-05-20 (blind-seeder auto-follow).
    for (const entry of byPubkey.values()) {
      entry.followed = await isFollowedSeeder(entry.pubkey)
    }
    return { seeders: Array.from(byPubkey.values()) }
  },

  // Toggle a seeder as "followed" — when on, this device auto-pushes
  // seed invites for every circle it creates/joins to that seeder over
  // the seeder-sync channel, and auto-approves its announces. Off by
  // default; the user opts in per device. Proposal amendment 2026-05-20.
  'circle:seeder:follow:set': async ({ pubkey, enabled } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof pubkey !== 'string' || pubkey.length !== 64) {
      throw new Error('pubkey must be a 64-char hex string')
    }
    if (enabled) {
      await _localDb.put('seederfollow:' + pubkey, { pubkey, since: Date.now() })
      // Push the current bundle immediately if we already have an open
      // sync channel to this seeder (it just became followed).
      repushFollowedSeeders().catch(() => {})
    } else {
      await _localDb.del('seederfollow:' + pubkey).catch(() => {})
    }
    return { ok: true, pubkey, enabled: !!enabled }
  },

  // Pair with a seeder by scanning its QR (proposal 2026-06-22). Parse the
  // pairing link, join its one-time rendezvous topic, and push our seed bundle
  // to the connection whose authenticated remote pubkey matches the QR's seeder
  // (the security anchor). Resolves when the seeder acks the enroll, or after a
  // timeout. Also marks the seeder followed so future circles auto-push.
  'seeder:pair:scan': async ({ link } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (!SEEDER_PAIR_ENABLED) throw new Error('seeder pairing is disabled')
    const parsed = parseSeederPairLink(link)
    if (!parsed.ok) throw new Error('invalid pairing link: ' + (parsed.error ?? 'unknown'))
    if (_pairScan) throw new Error('a pairing is already in progress')
    const { rv, seeder } = parsed
    const topic = seederPairTopic(rv)
    const topicHex = b4a.toString(topic, 'hex')
    try { _swarm.join(topic, { server: true, client: true }) } catch (e) {
      throw new Error('rendezvous join failed: ' + (e?.message ?? String(e)))
    }
    return await new Promise((resolve) => {
      const timer = setTimeout(() => finishPairScan({ ok: false, error: 'timed out waiting for the seeder' }), SEEDER_PAIR_SCAN_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
      _pairScan = { rv, topic, topicHex, seederKeyHex: seeder, timer, resolve }
      mark('seeder:pair:scan-started', { seeder: seeder.slice(0, 8) })
      // Cover the rare case where we're already connected to the seeder.
      for (const conn of _activeConns) {
        if (_connPubkey.get(conn) === seeder) maybeSetupPairScanChannel(conn, seeder)
      }
    })
  },

  // Revoke an admitted seeder. Proposal 2026-05-19-blind-seeder-peers
  // slice 3b. Writes a tombstone row signed by the local member. Apply
  // branch + peer-filter (slice 3d) enforce the revocation across the
  // fleet: members refuse swarm connections to revoked seeder pubkeys.
  // Idempotent on already-revoked rows in the sense that re-revoking
  // just bumps updatedAt; harmless. Refuses on absent rows so callers
  // get a clear error rather than a silent no-op.
  // PeerLoom Seeder (proposals/2026-10-13-peerloom-seeder.md).
  'pls:list': async () => plsList(),
  'pls:pair': async ({ link } = {}) => {
    if (typeof link !== 'string' || !link.trim()) throw new Error('No pairing link')
    return plsPair(link.trim())
  },
  'pls:circle:set': async ({ seederKey, circleId, on } = {}) => {
    if (typeof seederKey !== 'string' || !/^[0-9a-f]{64}$/.test(seederKey)) throw new Error('seederKey must be 64 hex characters')
    await plsWriteRow(circleId, seederKey, !!on)
    return { ok: true }
  },
  'pls:forget': async ({ seederKey } = {}) => plsForget(seederKey),
  'pls:prompt:dismiss': async () => { await _localDb.put(PLS_PROMPT_DISMISSED, { at: Date.now() }); return { ok: true } },

  'circle:seeder:revoke': async ({ circleId, pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || pubkey.length !== 64) {
      throw new Error('pubkey must be a 64-char hex string')
    }
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const existingNode = await base.view.get('seeder:' + pubkey)
    const existing = existingNode?.value
    if (!existing) throw new Error('no seeder with that pubkey in this circle')
    const revokerPubkeyHex = b4a.toString(_identity.publicKey, 'hex')
    const unsigned = buildSeederRevoke({ existing, revokerPubkeyHex, now: Date.now() })
    if (!unsigned) throw new Error('existing seeder row is malformed; cannot revoke')
    const signed = signValue(unsigned, _identity.secretKey)
    await base.append({ type: 'put', key: 'seeder:' + pubkey, value: signed })
    // Push the content-blind notice to the seeder over any live connection
    // right away, so its dashboard updates without waiting for a reconnect
    // (proposal 2026-05-21 amendment). Best-effort.
    notifySeederRevoked(circleId, pubkey, unsigned.revokedAt)
    return { ok: true, circleId, pubkey }
  },

  // Remove a seeder from this circle's list entirely (proposal 2026-06-17
  // -seeder-leave-propagation). Writes a `left` tombstone — distinct from
  // revoke, which lingers for re-admit. The manual counterpart to the seeder's
  // in-band "left" notice: use it to clear a seeder that's gone (e.g. it left
  // while no member was connected, so the in-band signal was never delivered).
  // A later re-announce from the same seeder auto-re-admits it (left is not a
  // durable trust decision; see handleSeederAnnounce).
  'circle:seeder:remove': async ({ circleId, pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || pubkey.length !== 64) {
      throw new Error('pubkey must be a 64-char hex string')
    }
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const wrote = await writeSeederGone(circleId, base, pubkey)
    if (!wrote) throw new Error('no removable seeder with that pubkey in this circle')
    return { ok: true, circleId, pubkey }
  },

  // Admit a seeder (fresh or re-admit) for a circle the local device is a
  // member of. Proposal 2026-05-19-blind-seeder-peers slice 3d. Called by
  // the shell when the user approves a seeder:announced prompt OR when the
  // user wants to re-admit a previously-revoked seeder via Settings.
  // The seeder pubkey is signed into the row by the local member (writer
  // field); apply branch ensures the writer is a current circle member.
  'circle:seeder:approve': async ({ circleId, pubkey, label } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || pubkey.length !== 64) {
      throw new Error('pubkey must be a 64-char hex string')
    }
    if (label !== undefined && label !== null && typeof label !== 'string') {
      throw new Error('label must be a string if provided')
    }
    const result = await approveSeederRow(circleId, pubkey, label)
    // Re-admit of a previously-revoked seeder (proposal 2026-06-11-seeder-readmit):
    // (1) tell the seeder explicitly so it clears its revoked flag now (the seed
    // can't read the encrypted row, and we no longer rely on the fragile
    // any-block-clears-it heuristic), and (2) resume replication so a seeder that
    // was revoked-everywhere (skipped at connect time) starts receiving blocks
    // and re-seeds.
    if (result?.reAdmit) {
      notifySeederAdmitted(circleId, pubkey, result.updatedAt)
      resumeSeederReplication(pubkey)
    }
    return result
  },

  // Owner-only rename. Appends a fresh `circle:` row with the new name
  // retaining the rest of the row. The apply branch already restricts
  // `circle:` to owner-write only and uses linearization order (last
  // owner-write wins by ordering, no LWW-on-createdAt needed since the
  // owner is the sole writer). createdAt stays at the original value
  // so the UI's "Created on..." semantics stay intact.
  'circle:rename': async ({ circleId, name } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof name !== 'string') throw new Error('name must be a string')
    const trimmed = name.trim().slice(0, 64)
    if (trimmed.length === 0) throw new Error('name must be non-empty')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    const standing = await ownerStanding(circleId, base)
    if (!standing.circle) throw new Error('circle metadata missing')
    assertCanManage(standing, 'rename')
    if (standing.circle.deleted) throw new Error('this circle has been deleted')
    if (!base.writable) throw new Error('not yet a writer for this circle')
    if (standing.circle.name === trimmed) return { ok: true, name: trimmed }
    const updated = signCircleRow({ ...standing.circle, name: trimmed })
    await base.append({ type: 'put', key: 'circle', value: updated })
    // Mirror the new name to the local circles:joined record so the
    // dropdown / sheets reflect the rename even before circles:getAll
    // refreshes from the autobase view.
    const localRecord = await _localDb.get('circles:joined:' + circleId).catch(() => null)
    if (localRecord?.value) {
      await _localDb.put('circles:joined:' + circleId, { ...localRecord.value, name: trimmed }).catch(() => {})
    }
    return { ok: true, name: trimmed }
  },

  // Owner-only tear-down (proposal amendment 2026-05-07 §1). Appends a
  // `circle:` row with `deleted: true, deletedAt` retaining all other
  // existing fields, then runs local teardown. Our own log stays until every
  // member has it (src/goodbyes.js).
  'circle:delete': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    const standing = await ownerStanding(circleId, base)
    const circleRow = standing.circle ? { value: standing.circle } : null
    if (!circleRow?.value) throw new Error('circle metadata missing')
    assertCanManage(standing, 'delete')
    if (circleRow.value.deleted) {
      // Idempotent: already deleted on the wire; just ensure local state
      // is gone too.
      await tearDownCircleLocally(circleId)
      return { ok: true, alreadyDeleted: true }
    }
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const tombstone = signCircleRow({
      ...circleRow.value,
      deleted: true,
      deletedAt: Date.now(),
    })
    await base.append({ type: 'put', key: 'circle', value: tombstone })
    const us = b4a.toString(_identity.publicKey, 'hex')
    const others = (await readCircleView(circleId, base)).members.map((m) => m.value?.pubkey).filter((p) => p && p !== us)
    await sayGoodbye(circleId, base, others.length ? others : undefined)
    return { ok: true, alreadyDeleted: false }
  },

  // Voluntary self-leave (proposal amendment 2026-05-07 §2). Appends a
  // signed `left:{ourKey}` row with our identity pubkey, then runs local
  // teardown. Our own log stays until somebody has it (src/goodbyes.js).
  // Owners CAN call this for
  // symmetry; the UI nudges owners toward `circle:delete` instead since
  // owner-leave abandons the circle without a tombstone (other writers
  // continue, but no future delete is possible without an active owner).
  'circle:leave': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) {
      // No autobase mounted — could be a stale local record left over
      // from a partial cleanup. Just clear local state and return.
      await tearDownCircleLocally(circleId)
      return { ok: true, alreadyLeft: true }
    }
    if (!base.writable) {
      // We were never granted writer access — our `left:` write would be
      // dropped by the apply branch. Skip the on-wire write, just remove
      // ourselves locally; peers never knew us as a writer anyway.
      await tearDownCircleLocally(circleId)
      return { ok: true, alreadyLeft: true }
    }
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    // Guard the resurrection race: the 5s membership sweep / circles:getAll
    // poll both call autoAppendMemberRow, which rewrites our member row
    // with a fresh joinedAt whenever a left:/removed: tombstone currently
    // hides us (the rejoin-recovery path). Our own just-written left: row
    // trips that exact condition, so without this flag the sweep would
    // out-date our leave and replicate a fresh member row to peers --
    // un-leaving us. Set before the append, cleared in tearDownCircleLocally.
    _leavingCircles.add(circleId)
    const value = signValue({
      pubkey: ourKeyHex,
      leftAt: Date.now(),
      v: 1,
    }, _identity.secretKey)
    try {
      const op = { type: 'put', key: 'left:' + ourKeyHex, value }
      await (_moves.frozen(circleId) ? _moves.write(circleId, op) : base.append(op))
    } catch (e) {
      _leavingCircles.delete(circleId)
      throw e
    }
    await sayGoodbye(circleId, base)
    return { ok: true, alreadyLeft: false }
  },

  // Owner-only member removal (proposal 2026-05-03 §3). Appends a
  // `removed:{pubkey}` tombstone. Owner-write only: the apply branch
  // accepts it solely from the bootstrap writer. The tombstone rides the
  // owner's bootstrap core -- the most reliably replicated core in the
  // circle -- so it converges to every member. snapshotCircle then hides
  // the member and the pubkey-keyed apply branches drop their later
  // writes; the removed member's own device tears the circle down via
  // the circle:removed-self event.
  'circle:remove': async ({ circleId, pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || pubkey.length === 0) throw new Error('pubkey must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    if (pubkey === ourKeyHex) throw new Error('you cannot remove yourself')
    const standing = await ownerStanding(circleId, base)
    if (!standing.circle) throw new Error('circle metadata missing')
    assertCanManage(standing, 'remove members from')
    if (pubkey === standing.circle.ownerKey) throw new Error('the owner cannot be removed')
    if (standing.circle.deleted) throw new Error('this circle has been deleted')
    if (!base.writable) throw new Error('not yet a writer for this circle')
    // Signed by our identity so receivers accept it from any writer core
    // (proposal 2026-10-06-owner-continuity). Old peers ignore the signature.
    const joinedAt = (await base.people.get('member:' + pubkey))?.value?.joinedAt || 0
    await base.append({
      type: 'put',
      key: 'removed:' + pubkey,
      value: signValue({ pubkey, removedBy: ourKeyHex, ts: Math.max(Date.now(), joinedAt + 1), v: 1 }, _identity.secretKey),
    })
    return { ok: true, pubkey }
  },

  // Who comes along if the circle gets new keys now, for the question before it.
  // `old` marks someone whose version does not follow, `remove` is who would go.
  'circle:keys:plan': async ({ circleId, remove = null } = {}) => {
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    const people = (await peopleIn(base.people)).filter((p) => p.pubkey !== remove && p.pubkey !== ourKeyHex)
    return { people: people.map((p) => ({ ...p, name: shownText(p.name) || p.pubkey.slice(0, 8) })) }
  },

  // Give the circle new keys, without `remove` if that is a member or a watching
  // computer. `people` is who comes along, from circle:keys:plan.
  'circle:keys:change': async ({ circleId, remove = null, people } = {}) => {
    if (!NEW_KEYS) throw new Error('not available in this version')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!Array.isArray(people)) throw new Error('people must be a list')
    if (!base.writable) throw new Error('not yet a writer for this circle')
    if (_degradedCircles.has(circleId)) throw new Error("This circle's data is stuck. Repair the circle and try again.")
    return await _moves.change(circleId, { remove, people })
  },

  // Appoint or revoke a co-owner (proposal 2026-10-06-owner-continuity).
  // The owner or any co-owner can do either, except to the owner identity.
  // Identity-signed, so it waits until the whole circle can apply it.
  'coowner:set': async ({ circleId, pubkey, coowner } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || pubkey.length !== 64) throw new Error('pubkey must be a 64-char hex string')
    if (typeof coowner !== 'boolean') throw new Error('coowner must be a boolean')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const standing = await ownerStanding(circleId, base)
    if (!standing.circle) throw new Error('circle metadata missing')
    if (standing.circle.deleted) throw new Error('this circle has been deleted')
    if (!standing.isOwner && !standing.isCoowner) throw new Error('only the owner or a co-owner can change co-owners')
    if (standing.changing) throw new Error('This circle is getting new keys. Please try again in a moment.')
    if (!standing.ready) throw new Error('everyone in this circle needs the latest PearCircle first (waiting on ' + standing.waitingOn.join(', ') + ')')
    if (pubkey === standing.circle.ownerKey) throw new Error('the owner is already in charge of this circle')
    if (!(await base.view.get('member:' + pubkey))?.value) throw new Error('not a member of this circle')
    if (standing.coowners.has(pubkey) === coowner) return { ok: true, pubkey, coowner }
    const value = signValue({ pubkey, by: standing.ourKey, revoked: !coowner, ts: Date.now(), v: 1 }, _identity.secretKey)
    if (!(await safeAppend(base, { type: 'put', key: 'coowner:' + pubkey, value }, 'coowner'))) {
      throw new Error('could not save the change, try again')
    }
    mark('coowner:set', { cid: circleId.slice(0, 8), pk: pubkey.slice(0, 8), coowner })
    return { ok: true, pubkey, coowner }
  },

  // Remove a watch-only desktop from the circle (proposal
  // 2026-10-18-watch-only-client). Any member can do it. Phones stop sending
  // it live positions, but it can still read the circle until the circle moves
  // to a new invite.
  'watcher:remove': async ({ circleId, pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) throw new Error('pubkey must be a 64-char hex string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const row = (await base.view.get('watcher:' + pubkey))?.value
    if (!row) throw new Error('not a watcher of this circle')
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    const value = signValue({ pubkey, removedBy: ourKeyHex, ts: Date.now(), v: 1 }, _identity.secretKey)
    if (!(await safeAppend(base, { type: 'put', key: 'watcherRemoved:' + pubkey, value }, 'watcherRemoved'))) {
      throw new Error('could not save the change, try again')
    }
    mark('watcher:remove', { cid: circleId.slice(0, 8), pk: pubkey.slice(0, 8) })
    return { ok: true, pubkey }
  },

  // Hide a member who hasn't been seen in 30 days, for the whole circle
  // (proposal 2026-10-06-hide-inactive-member). Any member can do it; it only
  // hides them from the list. `inactiveMs` is a shorter threshold debug builds
  // pass for testing, clamped by hideThresholdMs.
  'member:hide': async ({ circleId, pubkey, inactiveMs } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const base = _circleBases.get(circleId)
    if (!base) throw new Error('unknown circle: ' + circleId)
    if (!base.writable) throw new Error('not yet a writer for this circle')
    const circleRow = await base.view.get('circle')
    if (circleRow?.value?.deleted) throw new Error('this circle has been deleted')
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    const memberRow = typeof pubkey === 'string' ? (await base.people.get('member:' + pubkey))?.value : null
    const seenTs = []
    if (typeof pubkey === 'string') {
      seenTs.push((await base.view.get('lastSeen:' + pubkey))?.value?.ts)
      seenTs.push(_lastKnownCache.get(circleId)?.get(pubkey)?.ts)
      seenTs.push(_liveLastSeen.get(circleId)?.get(pubkey)?.ts)
    }
    const verdict = canHideMember({
      pubkey,
      ourKey: ourKeyHex,
      hasMemberRow: !!memberRow,
      lastActiveAt: memberLastActiveAt({ joinedAt: memberRow?.joinedAt, seenTs }),
      inactiveMs,
    })
    if (!verdict.ok) {
      const why = {
        bad_pubkey: 'pubkey must be a 64-char hex string',
        self: 'you cannot hide yourself',
        not_member: 'not a member of this circle',
        recently_seen: 'this member was seen recently',
      }[verdict.reason] || verdict.reason
      throw new Error(why)
    }
    const value = signValue({ pubkey, hiddenBy: ourKeyHex, ts: Date.now(), v: 1 }, _identity.secretKey)
    if (!(await safeAppend(base, { type: 'put', key: 'hidden:' + pubkey, value }, 'hidden'))) {
      throw new Error('could not save the change, try again')
    }
    mark('member:hide', { cid: circleId.slice(0, 8), pk: pubkey.slice(0, 8) })
    return { ok: true, pubkey }
  },

  // Peer-side post-notification cleanup (proposal amendment 2026-05-07).
  // Bare emits `circle:deleted` when the apply branch processes an
  // owner-tear-down tombstone; the UI shows a one-time notice and then
  // calls this to actually free local state. Splitting emission from
  // teardown gives the UI a chance to surface the message before the
  // circle disappears from the user's list.
  'circle:cleanup-deleted': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    await tearDownCircleLocally(circleId)
    return { ok: true }
  },

  // Local recovery for a wedged circle Autobase (proposal
  // 2026-06-03-autobase-append-hang). When appends to a circle have timed
  // out (it shows needsRepair), the local Autobase is wedged below the tip
  // (the linearizer stalls on the indexed history) and every append hangs.
  // nukeTip is not enough — it rewinds the tip but the corruption persists
  // (validated on-device 2026-06-03). Strong repair: remount the circle under
  // a FRESH corestore namespace (rebuildGen+1), giving it brand-new local
  // writer/view/system cores that re-apply from the bootstrap and re-sync
  // clean from the seeder. The corrupt old-generation cores are orphaned on
  // disk. The new namespace means a new local writer key, so this device
  // drops to read-only for the circle until an existing writer re-admits it
  // via the pair-channel addWriter flow (automatic once the owner is online)
  // — exactly the join-as-writer path. Identity, membership and history are
  // preserved (the seeder holds them). Every await is bounded so a still-bad
  // base reports an error instead of re-wedging the worklet.
  'circle:repair': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    const record = await _localDb.get('circles:joined:' + circleId).catch(() => null)
    if (!record?.value?.bootstrap) return { ok: false, reason: 'unknown_circle' }
    const { bootstrap, encryptionKey } = record.value
    const newGen = (typeof record.value.rebuildGen === 'number' ? record.value.rebuildGen : 0) + 1
    mark('circle:repair:start', { circleId: circleId.slice(0, 8), newGen })
    // 1. Clear the bootstrap's autobase/local pin so the gen+1 mount derives a
    //    BRAND-NEW local writer. A fresh namespace alone re-opens the same
    //    corrupt writer, which boot.js finds via the shared bootstrap core's
    //    autobase/local userData. Bounded so a hung core open can't freeze us.
    //    Safe to clear while the old base is still mounted: that base already
    //    booted its writer and won't re-read the pin.
    const pinRes = await withTimeout((async () => {
      const bc = _store.get({ key: b4a.from(bootstrap, 'hex'), active: false })
      await bc.ready()
      await bc.setUserData('autobase/local', null)
      await bc.close()
      return true
    })(), APPEND_TIMEOUT_MS)
    if (pinRes.timedOut) mark('circle:repair:pin-clear-timeout', { circleId: circleId.slice(0, 8) })
    else if (pinRes.error) mark('circle:repair:pin-clear-failed', { circleId: circleId.slice(0, 8), err: pinRes.error?.message })
    // 2. Persist the new generation so the next launch boots into the fresh
    //    namespace even if everything below is interrupted.
    await _localDb.put('circles:joined:' + circleId, { ...record.value, rebuildGen: newGen }).catch(() => {})
    // 3. BUILD the rebuilt base and swap it in, bounded. Shared with the
    //    foreground retry so the two endings can never drift apart.
    return attemptRepairMount(circleId, { bootstrap, encryptionKey, newGen })
  },

  'circles:list': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const circles = []
    for await (const { value } of _localDb.createReadStream({
      gt: 'circles:joined:',
      lt: 'circles:joined:~',
    })) {
      if (value && !value.movedTo) circles.push(withoutMove(value))
    }
    return { circles }
  },

  'circles:peers': async () => {
    // Connected-peer truth is derived live from the current connections, not
    // the connection-time topic snapshot in _circlePeers. Hyperswarm reuses one
    // connection per peer pair, so a circle joined AFTER a connection formed
    // (e.g. every device migrating to a recreated circle over the links it
    // already held for the old one) never fires a fresh 'connection' event and
    // never lands in _circlePeers — the peer then reads as "not connected" until
    // an app restart re-forms every link with the new topic. Intersecting the
    // set of pubkeys we hold a live socket to with each circle's membership
    // reflects reality regardless of when the socket formed. The event-tracked
    // _circlePeers set is merged in as a floor so nothing regresses; a degraded
    // circle (view reads stall) falls back to it alone.
    const connectedRemotes = new Set(_connPubkey.values())
    const out = {}
    for (const [circleId, base] of _circleBases) {
      const acc = new Set(_circlePeers.get(circleId) ?? [])
      if (connectedRemotes.size && !_degradedCircles.has(circleId)) {
        try {
          for await (const { value } of base.view.createReadStream({ gt: 'member:', lt: 'member:~' })) {
            const pk = value?.pubkey
            if (typeof pk === 'string' && connectedRemotes.has(pk)) acc.add(pk)
          }
        } catch (e) { console.warn('[bare] circles:peers member reconcile failed', e?.message) }
      }
      out[circleId] = Array.from(acc)
    }
    return { peers: out }
  },

  // Per-circle sharing read. With circleId: returns the explicit state
  // for that circle (defaults applied). Without: returns the full map
  // plus an `anyEnabled` summary the shell uses for FGS lifecycle.
  'sharing:get': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (circleId != null && typeof circleId !== 'string') {
      throw new Error('circleId must be a string when present')
    }
    if (typeof circleId === 'string') {
      const s = getCircleSharing(circleId)
      return { circleId, enabled: s.enabled, expiresAt: s.expiresAt }
    }
    const sharing = {}
    for (const cid of _circleBases.keys()) {
      const s = getCircleSharing(cid)
      sharing[cid] = { enabled: s.enabled, expiresAt: s.expiresAt }
    }
    return { sharing, anyEnabled: anyCircleEnabled() }
  },

  // Who gets this phone's position: the other people and the watching computers
  // of every circle it shares with, for the shell's reminders (src/lib/whoSees.js).
  'sharing:audience': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const us = b4a.toString(_identity.publicKey, 'hex')
    const circles = []
    const people = new Set()
    const computers = new Set()
    for (const [circleId, base] of _circleBases) {
      if (!getCircleSharing(circleId).enabled) continue
      const { circle, members, watchers } = await readCircleView(circleId, base)
      const others = members.map((m) => m.value?.pubkey).filter((p) => p && p !== us)
      for (const p of others) people.add(p)
      for (const w of watchers) computers.add(w.pubkey)
      circles.push({ name: circle?.name || 'a circle', people: others.length, computers: watchers.length })
    }
    return { circles, people: people.size, computers: computers.size }
  },

  // Phase-2 cutover controls (proposal 2026-06-04 slice 3). `get` reports the
  // keep-writing kill-switch and which circles have stopped the Autobase
  // lastSeen write. `set` flips the kill-switch (true = force the durable write
  // back on everywhere) and persists it.
  'lastSeen:cutover:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    return {
      forceAutobaseLastSeen: _forceAutobaseLastSeen,
      cutoverCircles: Array.from(_lastSeenCutoverCircles),
    }
  },

  'lastSeen:cutover:setForceWrite': async ({ enabled } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean')
    const now = await setForceAutobaseLastSeen(enabled)
    return { forceAutobaseLastSeen: now }
  },

  // Relay privacy toggle (proposal 2026-07-23-blind-relay-adoption). `available`
  // reports whether a relay key is even baked into this build, so the UI can
  // hide the control rather than offer a switch that does nothing.
  'relay:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    // relayDials and lastDirectFailure ({ code, at } or null) say whether this
    // phone has needed the relay and why the last direct dial failed.
    return { useRelay: _useRelay, available: !!RELAY_PUBLIC_KEY, relayDials: relayDialCount(), lastDirectFailure: lastDirectFailure() }
  },

  'relay:set': async ({ useRelay } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof useRelay !== 'boolean') throw new Error('useRelay must be boolean')
    await _localDb.put('relay', { useRelay, setAt: Date.now() })
    _useRelay = useRelay
    // No reconnect: the swarm's relayThrough fn reads _useRelay per connect, so
    // the next dial already honors this. Live connections are unaffected either
    // way (turning it off does not tear down a relayed connection that works).
    mark('relay:toggled', { useRelay })
    send({ event: 'relay:changed', data: { useRelay } })
    return { ok: true, useRelay }
  },

  'tripNotifications:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    return { enabled: _tripNotificationsEnabled }
  },

  'tripNotifications:set': async ({ enabled } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    await _localDb.put('tripNotifications', { enabled, setAt: Date.now() })
    _tripNotificationsEnabled = enabled
    send({ event: 'tripNotifications:changed', data: { enabled } })
    return { ok: true, enabled }
  },

  'tripSplit:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    return { minutes: _tripCooldownMs / 60_000, choices: TRIP_COOLDOWN_CHOICES_MS.map((ms) => ms / 60_000) }
  },

  'tripSplit:set': async ({ minutes } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    const ms = minutes * 60_000
    if (!TRIP_COOLDOWN_CHOICES_MS.includes(ms)) throw new Error('minutes must be one of the offered choices')
    await _localDb.put('tripSplit', { minutes, setAt: Date.now() })
    _tripCooldownMs = ms
    send({ event: 'tripSplit:changed', data: { minutes } })
    return { ok: true, minutes }
  },

  'batteryAlerts:get': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    return {
      enabled: _batteryAlertsEnabled,
      threshold: _batteryAlertThreshold,
      min: BATTERY_ALERT_MIN_THRESHOLD,
      max: BATTERY_ALERT_MAX_THRESHOLD,
      step: BATTERY_ALERT_THRESHOLD_STEP,
    }
  },

  // Either field may be set independently, so the UI can flip the toggle
  // without restating the threshold and vice versa. Changing the threshold
  // clears the already-alerted set: lowering it to 10% should still alert for a
  // member sitting at 8% who was passed over by the old 25% rule.
  'batteryAlerts:set': async ({ enabled, threshold } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    if (threshold !== undefined && !isValidBatteryThreshold(threshold)) {
      throw new Error(`threshold must be a multiple of ${BATTERY_ALERT_THRESHOLD_STEP} between ${BATTERY_ALERT_MIN_THRESHOLD} and ${BATTERY_ALERT_MAX_THRESHOLD}`)
    }
    if (typeof enabled === 'boolean') _batteryAlertsEnabled = enabled
    if (threshold !== undefined && threshold !== _batteryAlertThreshold) {
      _batteryAlertThreshold = threshold
      _batteryAlertFired.clear()
      await persistBatteryAlertFired()
    }
    await _localDb.put('batteryAlerts', {
      enabled: _batteryAlertsEnabled,
      threshold: _batteryAlertThreshold,
      setAt: Date.now(),
    })
    const state = { enabled: _batteryAlertsEnabled, threshold: _batteryAlertThreshold }
    send({ event: 'batteryAlerts:changed', data: state })
    return { ok: true, ...state }
  },

  // Debug-only, same purpose as trip:debugComplete: synthesize a peer battery
  // reading and push it through the real observePeerBattery path, so the whole
  // chain (decision -> fired-set persist -> IPC emit -> OS notification) can be
  // exercised on a device without waiting for someone's phone to actually run
  // down. Defaults to the first non-self member of the first circle, so the
  // displayName lookup resolves against a real member row. Writes nothing to
  // any circle -- alerts are a local read of data peers already sent.
  'batteryAlert:debugFire': async ({ pubkey = null, level = 5, isCharging = false } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    let targetCircle = null
    let target = pubkey
    for (const [circleId, base] of _circleBases) {
      targetCircle = targetCircle ?? circleId
      if (target) { if (circleId === targetCircle) break; else continue }
      for await (const { key } of base.view.createReadStream({ gt: 'member:', lt: 'member:~' })) {
        const k = key.slice('member:'.length)
        if (k !== ourKey) { target = k; targetCircle = circleId; break }
      }
      if (target) break
    }
    if (!targetCircle) throw new Error('no circles to fire against')
    if (!target) throw new Error('no non-self member to fire against')
    await observePeerBattery(targetCircle, {
      pubkey: target, battery: level, isCharging, ts: Date.now(),
    })
    return { ok: true, circleId: targetCircle, pubkey: target, level, isCharging }
  },

  'sharing:set': async ({ circleId, enabled, expiresAt = null } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    if (expiresAt != null && (typeof expiresAt !== 'number' || expiresAt <= Date.now())) {
      throw new Error('expiresAt must be a future ms timestamp')
    }
    if (!_circleBases.has(circleId)) throw new Error('unknown circleId')
    // Resume always clears any pending expiry; mute keeps the caller's
    // expiresAt (null = indefinite) and arms the auto-resume timer.
    const effectiveExpiresAt = enabled ? null : expiresAt
    await persistCircleSharing(circleId, enabled, effectiveExpiresAt)
    armCircleExpiryTimer(circleId)
    // Presence write to THIS circle only (proposal §3 / §4): a signed
    // `presence:{ourKey}` row so other members can distinguish "muted"
    // from "stale lastSeen". expiresAt rides on the row so a peer whose
    // app is running can surface a countdown, and an expired mute reads
    // as visible even if the muting peer's app died before resume.
    await writePresenceToCircle(circleId, enabled ? 'visible' : 'muted', effectiveExpiresAt)
    const anyEnabled = anyCircleEnabled()
    send({ event: 'sharing:changed', data: { circleId, enabled, expiresAt: effectiveExpiresAt, anyEnabled, pauseEnds: firstPauseEnd() } })
    return { ok: true, circleId, enabled, expiresAt: effectiveExpiresAt, anyEnabled }
  },

  'location:update': async ({ lat, lon, accuracy, ts, speed, battery, isCharging } = {}) => {
    if (!_initialized) return { ok: false, reason: 'not_initialized' }
    // The pause timer stands still while the phone sleeps, so a pause can be
    // over before it fires.
    for (const [cid, p] of _circleSharing) {
      if (!p.enabled && p.expiresAt && p.expiresAt <= Date.now()) await autoResumeCircleSharing(cid)
    }
    // Per-circle sharing gate: if EVERY circle is muted, drop the update.
    // The shell-side FGS lifecycle stops the foreground service in this
    // state, but a queued native event can still slip through during the
    // wind-down window. Partial mute (some circles on, some off) falls
    // through; the per-base write loop below skips muted circles.
    if (!anyCircleEnabled()) return { ok: false, reason: 'sharing_disabled' }
    if (typeof lat !== 'number' || typeof lon !== 'number') {
      return { ok: false, reason: 'invalid_coords' }
    }
    // Continuous delivery is confirmed up: the driver may now step the
    // native side down to "idle" when escalations go quiet.
    _locationUpdateSeen = true
    _movedAt = Date.now()
    // Track position for proximity-ranking the OS region set, and re-rank
    // when we've moved far enough that the nearest-N places may have changed
    // (proposal 2026-05-30 fix 2). The first fix always re-ranks (the boot
    // push used insertion order with no position). Debounced in the scheduler.
    _lastDevicePos = { lat, lon }
    if (!_lastRegionRankPos ||
        haversineMeters(_lastRegionRankPos.lat, _lastRegionRankPos.lon, lat, lon) >= REGION_RERANK_MIN_MOVE_M) {
      schedulePushRegionsToShell()
    }
    // We're getting fresh fixes (likely moving), the exact case where a swarm
    // socket goes stale. Probe connections so a dead one is shed and a fresh
    // one redials before we try to replicate this position (proposal
    // 2026-06-01; debounced internally).
    probeConnections('location')
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const stamp = typeof ts === 'number' ? ts : Date.now()
    if (stamp > Date.now() + FUTURE_TS_TOLERANCE_MS) {
      return { ok: false, reason: 'future_ts' }
    }
    const batt = (typeof battery === 'number' && battery >= 0 && battery <= 100) ? battery : null
    // Charging state is an additive optional field on lastSeen (T1).
    // Older peers without this code simply ignore the unknown key when
    // they verify+apply the signed value; UI degrades to "no bolt".
    const charging = typeof isCharging === 'boolean' ? isCharging : null
    const value = signValue({
      pubkey: ourKey,
      lat,
      lon,
      accuracy: typeof accuracy === 'number' ? accuracy : null,
      ts: stamp,
      speed: typeof speed === 'number' ? speed : null,
      battery: batt,
      isCharging: charging,
      v: 1,
    }, _identity.secretKey)
    _selfLastSeen = value

    let written = 0
    for (const [circleId, base] of _circleBases) {
      if (!base.writable) continue
      // Per-circle mute: skip writes to muted circles. Local geofence
      // classification + trip detection below still run so the user
      // sees their own arrivals/trips.
      if (!getCircleSharing(circleId).enabled) continue
      // Phase-2 cutover (proposal 2026-06-04 slice 3): once every member of
      // this circle supports the new read path (live + last-known core), the
      // durable Autobase write is redundant, so skip it and let the oplog stop
      // growing. The live broadcast + core append below still run. The last
      // value we wrote stays in the view, so even a brand-new old joiner sees a
      // position until the cutover reverts and we refresh it.
      // Look before the first position after a launch. A write that is not needed,
      // made just before the phones compare their logs, forks ours if we lost
      // entries (proposal 2026-12-28-lost-entries).
      if (!_lastSeenCutoverChecked.has(circleId)) {
        _lastSeenCutoverChecked.add(circleId)
        await withTimeout(updateLastSeenCutover(circleId, base), READ_TIMEOUT_MS)
      }
      if (_lastSeenCutoverCircles.has(circleId)) continue
      // Movement gate (storage-growth remediation, proposal 2026-05-29):
      // skip the append when we haven't moved far enough since the last
      // one we wrote for this circle. lastSeen is LWW current position,
      // so dropping near-stationary repeats costs the peer nothing and
      // stops a stationary phone bloating the core on every ~10s native
      // fix. _lastAppendedPos is reset on app foreground so opening the
      // app always publishes a current fix even when stationary. The
      // classifier and trip detector below run on every fix regardless.
      if (!shouldAppendLastSeen(_lastAppendedPos.get(circleId), lat, lon)) continue
      // safeAppend bounds a wedged base so one stuck append can't freeze the
      // whole worklet (proposal 2026-06-03-autobase-append-hang). Only record
      // the write / first-write mark when it actually landed.
      if (await safeAppend(base, { type: 'put', key: 'lastSeen:' + ourKey, value }, 'lastSeen')) {
        _lastAppendedPos.set(circleId, { lat, lon })
        written++
        if (!_firstLastSeenWriteMarked.has(circleId)) {
          _firstLastSeenWriteMarked.add(circleId)
          const peers = _circlePeers.get(circleId)?.size ?? 0
          mark('lastseen:first-write', { circleId, peers })
        }
      }
    }

    // Phase 1 (proposal 2026-06-04-lastseen-ephemeral): also broadcast the
    // fix ephemerally to connected peers, alongside the Autobase dual-write
    // above. This is the path that will replace the oplog write in phase 2.
    // Independent of writable / the movement gate, so a read-only member and a
    // stationary-but-open app still share live position.
    for (const circleId of _circleBases.keys()) {
      if (!getCircleSharing(circleId).enabled || _moves.frozen(circleId)) continue
      broadcastLive(circleId, value)
      // Persist the bounded last-known fix to our per-member core (slice 2a).
      // The offline fallback that will replace the Autobase write in phase 2;
      // append + clear keeps on-disk DATA O(1), unlike the oplog.
      appendSelfLastKnown(circleId, value).catch((e) => {
        console.warn('[bare] appendSelfLastKnown failed', circleId, e?.message)
      })
    }

    // After lastSeen lands, run the JS-side geofence check. Any flips
    // produce additional transition appends (and bump lastSeen again,
    // but the second write is byte-identical so the view is unchanged).
    await checkPlaceTransitions(lat, lon, accuracy, stamp, batt, charging)

    // Trip detection: feed the speed/coord pair through the state
    // machine. A completed trip (return value's `completed` is set)
    // gets persisted to the local Hyperbee under
    // `trips:{ourKey}:{startTs}` and broadcast as a `trip:completed`
    // event so the UI / OS-notification layer can react.
    //
    // Per proposal 2026-05-10, the trip is ALSO appended to each
    // per-circle autobase when the user has opted in via the
    // `trips:sharing:{circleId}` toggle. Default is OFF (absent row =
    // sharing disabled, opt-in policy); explicit enable starts
    // future trips replicating, never resurrects past ones. Policy
    // lives in shouldReplicateTrip.
    try {
      // Durability marker, emitted on the first fix of the session rather than
      // at init:done — the shell's trips:trace listener isn't attached that
      // early, so a one-shot init ship is lost (coldstart.log survives only by
      // re-shipping). Because trips.log is append-mode, a fresh session-start
      // line between a trip's arm and finalize is proof the worklet restarted
      // mid-drive and lost its in-memory _tripState.
      const sp = typeof speed === 'number' ? speed : null
      // If the worklet was suspended (not killed) through the end of a drive,
      // the cooldown-elapse fix never arrived; settle the stale trip before this
      // fresh fix resumes it as one giant trip spanning the gap (proposal
      // 2026-07-18, Part C). A no-op when the trip is still live or idle.
      const staleSettle = settleStaleTrip(_tripState, stamp, tripOpts())
      _tripState = staleSettle.state
      if (staleSettle.completed) await finalizeCompletedTrip(staleSettle.completed)
      const prevState = _tripState
      const prevPhase = prevState.phase
      // stepTrip ignores a fix with no measured speed or one that doesn't
      // advance time. Say so in the trace when a trip is in flight, so a pull
      // states why a drive stalled instead of leaving it to be inferred from
      // spd/acc. Silent while idle: a parked phone emits these constantly.
      const skip = !isKnownSpeed(sp)
        ? 'speed-unknown'
        : (() => {
            const lastTs = lastActivityTs(_tripState)
            return lastTs != null && stamp <= lastTs ? 'ts-stale' : null
          })()
      if (skip && prevPhase !== 'idle') {
        traceTrip('fix-skip', { reason: skip, ph: prevPhase, acc: Number.isFinite(accuracy) ? Math.round(accuracy) : null }, true)
      }
      const r = stepTrip(_tripState, { lat, lon, ts: stamp, speed: sp }, tripOpts())
      _tripState = r.state
      _tripFixesSinceCheckpoint++
      // Only a fix the machine actually acted on advances the consumed mark. A
      // skipped one stays claimable by a later drain, which may see it in a
      // context (ordered replay after a hydrate) where it does mean something.
      if (!skip) noteTripFixConsumed(stamp)
      // Per-fix breadcrumb (sampled ~10s): stream density, speed, the adaptive
      // mode, and the phase each fix lands in. The raw signal that separates the
      // idle-trap (sparse low-speed fixes, trip never arms) from a durability
      // gap (the boot id `s` changes mid-drive -> the worklet restarted).
      if (Date.now() - _lastFixTraceTs > FIX_TRACE_SAMPLE_MS) {
        _lastFixTraceTs = Date.now()
        traceTrip('fix', {
          spd: sp == null ? null : Math.round(sp * 10) / 10,
          acc: Number.isFinite(accuracy) ? Math.round(accuracy) : null,
          mode: _lastAdaptiveMode,
          ph: prevPhase,
        })
      }
      if (r.state.phase !== prevPhase) {
        traceTrip('phase', { from: prevPhase, to: r.state.phase, spd: sp == null ? null : Math.round(sp) }, true)
      }
      // Checkpoint the in-flight trip so a mid-drive restart resumes it instead
      // of losing the polyline (proposal 2026-07-18, Part C). On every phase
      // change, and periodically through a long active leg so a restart loses at
      // most ~N points. Completion clears the checkpoint via finalizeCompletedTrip.
      if (!r.completed && (r.state.phase !== prevPhase ||
          (r.state.phase !== 'idle' && _tripFixesSinceCheckpoint >= TRIP_CHECKPOINT_EVERY))) {
        persistTripCheckpoint().catch((e) => console.warn('[bare] trip checkpoint failed', e?.message))
      }
      // A drive that ended below the min duration/distance is discarded as a
      // silent cooldown->idle with no completed record; reconstruct it from the
      // prior state so the trace shows why a real drive produced nothing.
      if (prevPhase === 'cooldown' && r.state.phase === 'idle' && !r.completed) {
        const distM = Math.round(polylineDistanceMeters(prevState.polyline))
        const durMs = (prevState.cooldownStartTs ?? stamp) - (prevState.startTs ?? stamp)
        traceTrip('discard', {
          durMs,
          distM,
          reason: durMs < TRIP_MIN_DURATION_MS ? 'duration' : distM < TRIP_MIN_DISTANCE_M ? 'distance' : 'unknown',
        }, true)
      }
      // Re-evaluate the adaptive location mode now that trip phase may
      // have changed. The foreground and motion escalations re-run the
      // driver from their own IPC handlers.
      runLocationModeDriver()
      if (r.completed) await finalizeCompletedTrip(r.completed)
    } catch (e) { console.warn('[bare] trip step failed', e?.message) }

    return { ok: true, written, pubkey: ourKey }
  },

  // Drain the native durable fix log through the trip machine (proposal
  // 2026-07-18, Part B/C). Native captures every background fix on disk even
  // when JS is detached; on any later worklet wake (attach / foreground / SLC)
  // the shell hands us the un-drained slice here. We replay it through the one
  // trip machine, finalize completed trips, and return the cursor native should
  // truncate at. Trip-only by design (see drainTripFixes). Idempotent: an
  // un-acked cursor re-delivers a span that lands on the same startTs-keyed row.
  'location:flushBuffer': async ({ fixes } = {}) => {
    if (!_initialized) return { ok: false, reason: 'not_initialized' }
    try {
      const res = await drainTripFixes(fixes)
      return { ok: true, ...res }
    } catch (e) {
      console.warn('[bare] flushBuffer drain failed', e?.message)
      return { ok: false, reason: 'drain_failed' }
    }
  },

  // CLCircularRegion enter/exit, delivered from the iOS native module
  // via the shell. id is "{circleId}|{placeId}" -- the worklet packs
  // both into a single CLRegion.identifier in pushRegionsToShell so the
  // shell can route the callback back to the right autobase without an
  // extra lookup. Phase 1 is iOS-only; Phase 2 will route Android
  // GeofencingClient through the same path.
  //
  // Dedup is via _circlePlaces[].lastClassification: if the JS
  // classifier already saw the user inside (foreground / backgrounded
  // location:update path) it will have flipped state to 'inside'; a
  // duplicate native enter is a no-op. Same for outside / exit. This
  // is correctness-critical for the case where the app was alive AND
  // iOS fired didEnterRegion -- both paths race to write the same
  // transition; the classification flip is the serialization point.
  'region:enter': async ({ id, ts } = {}) => {
    return await handleRegionEvent('enter', id, ts)
  },

  'region:exit': async ({ id, ts } = {}) => {
    return await handleRegionEvent('exit', id, ts)
  },

  // Geofence health snapshot for the in-app diagnostics reveal. Read-only and
  // cheap; safe to call from a production build. Lets us confirm on the actual
  // device whether a Place's OS region should be registered, whether the writer
  // is writable, and whether any crossing is stuck in the pending queue
  // (proposal 2026-07-01).
  'geofence:diag': async () => {
    const circles = []
    for (const [circleId, base] of _circleBases) {
      circles.push({
        circleId: circleId.slice(0, 8),
        writable: !!(base && base.writable),
        sharing: getCircleSharing(circleId).enabled,
      })
    }
    const places = [..._circlePlaces.values()]
    const selected = selectNearestRegions(places, _lastDevicePos, REGIONS_HARD_CAP)
    return {
      circles,
      placeCount: places.length,
      // How many Places SHOULD be registered as OS regions right now.
      regionsMonitored: selected.length,
      hasDevicePos: !!_lastDevicePos,
      classifications: places.map((s) => ({ place: s.placeId.slice(0, 8), radius: s.radiusMeters, state: s.lastClassification })),
      pending: [..._pendingTransitions.values()].map((p) => ({ place: p.placeId.slice(0, 8), kind: p.kind, ts: p.ts })),
      recent: _geofenceLog.slice(-25),
    }
  },

  'trips:list': async () => {
    if (!_initialized) throw new Error('worklet not initialized')
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const trips = []
    for await (const { value } of _localDb.createReadStream({
      gt: 'trips:' + ourKey + ':',
      lt: 'trips:' + ourKey + ':~',
    })) {
      if (value && !tripIsExpired(value, Date.now())) trips.push(value)
    }
    return { trips }
  },

  // Unified trip lookup for any member, merged across the local
  // Hyperbee (if pubkey is self) and every per-circle autobase the
  // user is in. Per proposal 2026-05-10 Q4, dedup happens here via
  // mergeTripStreams so the UI gets a single chronological list with
  // any-tombstone-wins semantics. Used by TripsView for both self and
  // non-self paths.
  'trips:listFor': async ({ pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof pubkey !== 'string') throw new Error('pubkey must be a string')
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    // Diagnostic marks (2026-06-03): TripsView reports an indefinite
    // "Loading…" on some devices. This handler fans a read across the
    // local DB and every circle base; if any stream stalls the IPC
    // never resolves. Marking each stage localises where it hangs.
    mark('trips:listFor:start', { self: pubkey === ourKey, bases: _circleBases.size })

    const localTrips = []
    if (pubkey === ourKey) {
      for await (const { value } of _localDb.createReadStream({
        gt: 'trips:' + pubkey + ':',
        lt: 'trips:' + pubkey + ':~',
      })) {
        if (value && !tripIsExpired(value, Date.now())) localTrips.push(value)
      }
    }
    mark('trips:listFor:local-done', { count: localTrips.length })

    const circleTrips = []
    for (const [circleId, base] of _circleBases) {
      // Bound the per-base view read (proposal 2026-06-03c): a corrupt base
      // stalls the stream and would hang trips forever. On timeout, flag the
      // circle for repair and skip it rather than freeze the whole list.
      const drain = (async () => {
        const list = []
        for await (const { value } of base.view.createReadStream({
          gt: 'trip:' + pubkey + ':',
          lt: 'trip:' + pubkey + ':~',
        })) {
          // A deleted row still hides its copy in another circle.
          if (value && (value.deleted === true || !tripIsExpired(value, Date.now()))) list.push(value)
        }
        return list
      })()
      const { value: list, timedOut } = await withTimeout(drain, READ_TIMEOUT_MS)
      if (timedOut) {
        flagDegraded(circleId, 'trips:read')
        mark('trips:listFor:base-timeout', { circleId: circleId.slice(0, 8) })
        continue
      }
      if (list && list.length > 0) circleTrips.push(list)
      mark('trips:listFor:base-done', { circleId: circleId.slice(0, 8), count: list ? list.length : 0 })
    }

    mark('trips:listFor:done', { circles: circleTrips.length })
    // Cap to the newest MAX_TRIPS_PER_MEMBER (2026-07-01): bounds the list and
    // its map polylines so first open stays snappy even in a heavy-driving week.
    return { trips: mergeTripStreams({ localTrips, circleTrips, limit: MAX_TRIPS_PER_MEMBER }) }
  },

  // Scan a single circle's autobase view for `trip:{pubkey}:*` rows
  // (proposal 2026-05-10). Returns deleted-tombstone rows filtered out.
  // Kept alongside trips:listFor for callers (Settings UI) that need a
  // per-circle count rather than the merged view.
  'trips:listForMember': async ({ circleId, pubkey } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof pubkey !== 'string') throw new Error('pubkey must be a string')
    const base = _circleBases.get(circleId)
    if (!base) return { trips: [] }
    const trips = []
    for await (const { value } of base.view.createReadStream({
      gt: 'trip:' + pubkey + ':',
      lt: 'trip:' + pubkey + ':~',
    })) {
      if (value && value.deleted !== true && !tripIsExpired(value, Date.now())) trips.push(value)
    }
    return { trips }
  },

  // Per-circle trip-sharing toggle (proposal 2026-05-10). Local-only;
  // default on (absent row = true) so new users start sharing trips
  // with their circles unless they opt out. Toggling affects only
  // FUTURE trips — no backfill on enable, no auto-tombstone on disable.
  // The shell prompts the user to delete past shared trips separately
  // if they want a clean wipe.
  // Debug-only (peer-trip notification investigation 2026-06-11): synthesize a
  // completed trip and run the exact real completion path (local store +
  // replicateTripToOptedInCircles) so the peer-trip notification chain can be
  // tested deterministically without a real drive. Triggered from the Advanced
  // settings "Inject test trip" button. distanceMeters defaults above the 500m
  // notification threshold; endTs is now so the receiver's freshness gate
  // passes when both devices are connected.
  'trip:debugComplete': async ({ distanceMeters = 1600, durationMs = 6 * 60 * 1000 } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const now = Date.now()
    const startTs = now - durationMs
    const trip = {
      pubkey: ourKey,
      startTs,
      endTs: now,
      polyline: [[0, 0, startTs], [0, 0, now]],
      distanceMeters,
      durationMs,
      maxSpeedMps: 20,
      v: 1,
    }
    await _localDb.put('trips:' + ourKey + ':' + startTs, trip)
    send({ event: 'trip:completed', data: trip })
    mark('trip:debug-injected', { distanceMeters, durationMs })
    reshipTrace()
    await replicateTripToOptedInCircles(ourKey, trip)
    return { ok: true, trip }
  },

  'trips:sharing:get': async ({ circleId } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (circleId != null && typeof circleId !== 'string') {
      throw new Error('circleId must be a string when present')
    }
    if (typeof circleId === 'string') {
      const row = await _localDb.get('trips:sharing:' + circleId)
      return { enabled: row?.value?.enabled === true }
    }
    // No circleId: return explicit toggles. Missing entries default
    // to disabled (opt-in) matching shouldReplicateTrip's policy
    // (proposal 2026-05-10-trip-replication).
    const map = {}
    for await (const { key, value } of _localDb.createReadStream({
      gt: 'trips:sharing:',
      lt: 'trips:sharing:~',
    })) {
      const cid = key.slice('trips:sharing:'.length)
      map[cid] = value?.enabled === true
    }
    return { sharing: map }
  },

  'trips:sharing:set': async ({ circleId, enabled } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof circleId !== 'string') throw new Error('circleId must be a string')
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    await _localDb.put('trips:sharing:' + circleId, {
      enabled,
      enabledAt: enabled ? Date.now() : null,
      v: 1,
    })
    return { ok: true, circleId, enabled }
  },

  // Delete a trip (proposal 2026-05-10). Scope:
  //   'local'  → remove from local Hyperbee only; replicated copies survive
  //   'circle' → write soft-delete tombstone to every per-circle autobase
  //              currently holding this trip; leave local Hyperbee intact
  //   'all'    → both of the above
  // Tombstone shape: signed value with deleted:true, deletedAt:now, no
  // polyline (polyline is omitted on the wire so the data is actually
  // wiped from receivers' views).
  'trips:delete': async ({ startTs, scope = 'all' } = {}) => {
    if (!_initialized) throw new Error('worklet not initialized')
    if (typeof startTs !== 'number') throw new Error('startTs must be a number')
    if (scope !== 'local' && scope !== 'circle' && scope !== 'all') {
      throw new Error("scope must be 'local', 'circle', or 'all'")
    }
    const ourKey = b4a.toString(_identity.publicKey, 'hex')

    if (scope === 'local' || scope === 'all') {
      await _localDb.del('trips:' + ourKey + ':' + startTs)
    }

    let circlesTombstoned = 0
    if (scope === 'circle' || scope === 'all') {
      const tombstone = signValue({
        pubkey: ourKey,
        startTs,
        deleted: true,
        deletedAt: Date.now(),
        v: 1,
      }, _identity.secretKey)
      const replicatedKey = 'trip:' + ourKey + ':' + padTripStartTs(startTs)
      for (const [, base] of _circleBases) {
        if (!base.writable) continue
        const existing = await base.view.get(replicatedKey)
        if (!existing?.value) continue  // never replicated to this circle
        if (existing.value.deleted === true) continue  // already deleted
        if (await safeAppend(base, { type: 'put', key: replicatedKey, value: tombstone }, 'trip:delete')) {
          circlesTombstoned++
        }
      }
    }

    return { ok: true, scope, circlesTombstoned }
  },
}

// Worklet-side trip retention sweep (proposal 2026-05-10 follow-up).
// Drops our own trips older than TRIP_RETENTION_MS from the local Hyperbee
// (trips:{pubkey}:{ts}). A circle's view can only be changed by its apply pass,
// so expired trips stay stored there and are left out when read (trips:listFor).
// Returns counts for logging.
async function pruneOldTrips () {
  if (!_initialized || !_localDb) return { localDeleted: 0 }
  const now = Date.now()
  let localDeleted = 0
  try {
    const toDelete = []
    for await (const { key, value } of _localDb.createReadStream({
      gt: 'trips:',
      lt: 'trips:~',
    })) {
      if (tripIsExpired(value, now)) toDelete.push(key)
    }
    for (const k of toDelete) {
      try { await _localDb.del(k); localDeleted++ } catch {}
    }
  } catch (e) { console.warn('[bare] pruneOldTrips local scan failed', e?.message) }
  return { localDeleted }
}

// Replicate a freshly-completed trip to every per-circle autobase
// whose sharing toggle is on. Per proposal 2026-05-10 the toggle is
// strict opt-in (absent row = off) and only applies to FUTURE trips
// (this function runs at trip-completion time, never on cold-start
// catch-up). The wire key is fixed-width zero-padded so lexicographic
// scans across `trip:{pubkey}:` return chronological order.
// --- Durable in-flight trip capture (proposal 2026-07-18, Part C) ---------
// _tripState lives only in memory and is reset on every worklet start. On a
// backgrounded iPhone the worklet is killed and SLC-relaunched repeatedly
// mid-drive (measured ~94 restarts in 48h on the daughter's device), so a trip
// that goes active almost never survives to finalize -- no trip is ever created.
// We checkpoint the in-flight state to a local-only Hyperbee key on each
// meaningful transition and rehydrate it on boot, and (Part B, native) capture
// the background fix stream durably and drain it here on any later wake. Every
// store below is device-local and never crosses the wire (T2, peer-invisible).
const TRIP_CHECKPOINT_EVERY = 20   // also checkpoint every N appended points in a long active leg
let _tripFixesSinceCheckpoint = 0
// Highest fix ts the trip machine has consumed, by EITHER path (live
// location:update or a drain of the native log). Native now records every fix,
// including the ones the live path already handled, so this is what stops the
// drain re-feeding the machine fixes it has already seen. Persisted as the
// drain cursor at each checkpoint, so the pair is one consistent
// "state as of ts" snapshot.
let _tripConsumedThroughTs = null
let _tripDrainCursor = null   // in-memory mirror of the persisted cursor

function tripCheckpointKey () { return 'tripInFlight:' + b4a.toString(_identity.publicKey, 'hex') }
function tripDrainCursorKey () { return 'tripDrainCursor:' + b4a.toString(_identity.publicKey, 'hex') }

// Note the live path's consumption of a fix. Cheap and in-memory; it reaches
// disk on the next checkpoint.
function noteTripFixConsumed (ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return
  if (_tripConsumedThroughTs == null || ts > _tripConsumedThroughTs) _tripConsumedThroughTs = ts
}

// Persist (or clear, when idle) the in-flight trip so a mid-drive restart can
// resume it instead of losing the whole polyline.
async function persistTripCheckpoint () {
  _tripFixesSinceCheckpoint = 0
  try {
    if (_tripState.phase === 'idle') {
      await _localDb.del(tripCheckpointKey())
    } else {
      await _localDb.put(tripCheckpointKey(), { state: _tripState, updatedAt: Date.now(), v: 1 })
    }
  } catch (e) { console.warn('[bare] trip checkpoint persist failed', e?.message) }
  // AFTER the state, never before: if we die in between, a stale cursor just
  // replays a few already-consumed fixes (idempotent, startTs-keyed), whereas a
  // cursor ahead of the state would drop them and lose that stretch of road.
  if (_tripConsumedThroughTs != null &&
      (_tripDrainCursor == null || _tripConsumedThroughTs > _tripDrainCursor)) {
    await setTripDrainCursor(_tripConsumedThroughTs)
  }
}

// Rehydrate the in-flight trip on boot. If the drive clearly ended while the
// worklet was suspended (no closing fix ever arrived), settle it now so it
// finalizes or is discarded, rather than resuming days later as one giant trip
// when the next fix lands. Called once during init after identity + circles are
// ready so a settled trip can persist and replicate.
async function hydrateTripCheckpoint () {
  try {
    // Seed the in-memory cursor mirror before anything can advance it, so the
    // first checkpoint of this session compares against what is actually on
    // disk rather than re-writing a cursor that is already current.
    _tripDrainCursor = await getTripDrainCursor()
    _tripConsumedThroughTs = _tripDrainCursor
    const rec = await _localDb.get(tripCheckpointKey())
    const saved = rec?.value?.state
    if (!saved || typeof saved.phase !== 'string' || saved.phase === 'idle') return
    const { state, completed } = settleStaleTrip(saved, Date.now(), tripOpts())
    _tripState = state
    traceTrip('hydrate', { phase: saved.phase, to: state.phase, finalized: !!completed }, true)
    if (completed) await finalizeCompletedTrip(completed)
    else if (state.phase === 'idle') await _localDb.del(tripCheckpointKey()).catch(() => {})
  } catch (e) { console.warn('[bare] trip checkpoint hydrate failed', e?.message) }
}

async function getTripDrainCursor () {
  try { const r = await _localDb.get(tripDrainCursorKey()); return typeof r?.value?.ts === 'number' ? r.value.ts : null } catch { return null }
}
async function setTripDrainCursor (ts) {
  _tripDrainCursor = ts
  if (_tripConsumedThroughTs == null || ts > _tripConsumedThroughTs) _tripConsumedThroughTs = ts
  try { await _localDb.put(tripDrainCursorKey(), { ts, updatedAt: Date.now() }) } catch (e) { console.warn('[bare] trip drain cursor persist failed', e?.message) }
}

// Persist + broadcast + replicate a finalized trip. Shared by the live
// location:update path and the drain path so both produce an identical trip.
// Keyed on startTs, so re-deriving an already-published span (an un-acked drain
// cursor) lands on the same row -- idempotent, no duplicate. Clears the in-flight
// checkpoint since state has returned to idle.
async function finalizeCompletedTrip (completed) {
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  traceTrip('finalize', {
    durMs: completed.durationMs,
    distM: Math.round(completed.distanceMeters),
    maxSpd: Math.round((completed.maxSpeedMps ?? 0) * 10) / 10,
    pts: completed.polyline.length,
  }, true)
  const tripKey = 'trips:' + ourKey + ':' + completed.startTs
  const trip = {
    pubkey: ourKey,
    startTs: completed.startTs,
    endTs: completed.endTs,
    polyline: completed.polyline,
    distanceMeters: completed.distanceMeters,
    durationMs: completed.durationMs,
    maxSpeedMps: completed.maxSpeedMps ?? 0,
    v: 1,
  }
  await _localDb.put(tripKey, trip)
  send({ event: 'trip:completed', data: trip })
  replicateTripToOptedInCircles(ourKey, trip).catch((e) =>
    console.warn('[bare] trip replicate failed', e?.message),
  )
  await _localDb.del(tripCheckpointKey()).catch(() => {})
}

// Drain a batch of durably-captured fixes (Part B native log) through the one
// trip machine, resuming from the persisted checkpoint. Ordered + cursor-gated
// so a re-delivered span can't double-count. Returns the new cursor for native
// to truncate at (via the shell's ack). Trip-only: buffered fixes are stale for
// lastSeen (LWW current position) and would fire late geofence notifications, so
// this path deliberately does NOT touch those.
async function drainTripFixes (fixes) {
  const persisted = await getTripDrainCursor()
  // Native captures every fix now, including the ones this session already
  // handled live, so gate on the higher of the persisted cursor and what the
  // live path has consumed since the last checkpoint. Without the in-memory
  // half, a foreground drain would re-feed the machine the fixes it just
  // stepped and double-count the current leg.
  const cursor = _tripConsumedThroughTs != null && (persisted == null || _tripConsumedThroughTs > persisted)
    ? _tripConsumedThroughTs
    : persisted
  const fresh = (Array.isArray(fixes) ? fixes : [])
    .filter((f) => f && typeof f.lat === 'number' && typeof f.lon === 'number' && typeof f.ts === 'number' &&
      (cursor == null || f.ts > cursor))
    .sort((a, b) => a.ts - b.ts)
  if (fresh.length === 0) return { drained: 0, trips: 0, cursor }
  // Every circle is paused: drop them, as location:update does. The cursor moves
  // past them, so they do not become a trip after the pause either.
  if (!anyCircleEnabled()) {
    const dropped = fresh[fresh.length - 1].ts
    await setTripDrainCursor(dropped)
    traceTrip('drain-paused', { fixes: fresh.length }, true)
    return { drained: 0, trips: 0, cursor: dropped }
  }
  const { state, completed } = replayTrip(_tripState, fresh, tripOpts())
  _tripState = state
  for (const c of completed) await finalizeCompletedTrip(c)
  // The buffered span may END the drive without a trailing post-cooldown fix;
  // settle so it finalizes on this wake instead of waiting for a coincidence.
  const settled = settleStaleTrip(_tripState, Date.now(), tripOpts())
  _tripState = settled.state
  if (settled.completed) await finalizeCompletedTrip(settled.completed)
  await persistTripCheckpoint()
  const newCursor = fresh[fresh.length - 1].ts
  await setTripDrainCursor(newCursor)
  const trips = completed.length + (settled.completed ? 1 : 0)
  // Report what was in the batch, not just how many. A drain that reports
  // `trips: 0` is ambiguous on its own: it reads the same whether the buffered
  // fixes were a stationary phone, a drive iOS only ever described in coarse
  // SLC fixes, or a real drive the machine mishandled. maxSpd and the
  // known-speed count separate those, and spanS says whether the batch even
  // covers a meaningful stretch of time. Cost is one pass over an array we have
  // already sorted.
  let maxSpd = 0
  let known = 0
  let coarse = 0
  for (const f of fresh) {
    if (isKnownSpeed(f.speed)) { known++; if (f.speed > maxSpd) maxSpd = f.speed }
    if (typeof f.accuracy === 'number' && f.accuracy > 50) coarse++
  }
  traceTrip('drain', {
    fixes: fresh.length,
    trips,
    known,
    coarse,
    maxSpd: Math.round(maxSpd * 10) / 10,
    spanS: Math.round((fresh[fresh.length - 1].ts - fresh[0].ts) / 1000),
    cursor: newCursor,
  }, true)
  reshipTrace()
  return { drained: fresh.length, trips, cursor: newCursor }
}

async function replicateTripToOptedInCircles (ourKey, trip) {
  const signedValue = signValue(sharedTripValue(ourKey, trip), _identity.secretKey)
  const key = 'trip:' + ourKey + ':' + padTripStartTs(trip.startTs)
  // Diagnostic (peer-trip notification investigation 2026-06-11): mark the
  // sender-side outcome per circle so a missing peer notification can be traced
  // to (a) trip sharing / location sharing off here, (b) the block never being
  // pulled by a peer (instrumentTripUpload), vs (c) a receiver-side gate.
  let replicated = 0
  for (const [circleId, base] of _circleBases) {
    if (!base.writable) { mark('trip:replicate-skip', { circleId: circleId.slice(0, 8), reason: 'not-writable' }); traceTrip('replicate-skip', { circle: circleId.slice(0, 8), reason: 'not-writable' }, true); continue }
    // If location sharing is muted for this circle, trips are too:
    // sharing your route is strictly more revealing than sharing
    // presence, so the stricter gate wins.
    const locOn = getCircleSharing(circleId).enabled
    const row = await _localDb.get('trips:sharing:' + circleId)
    const shareOn = shouldReplicateTrip(row)
    if (touchesPause((await _localDb.get('pauses:' + circleId))?.value, trip)) { mark('trip:replicate-skip', { circleId: circleId.slice(0, 8), reason: 'paused' }); traceTrip('replicate-skip', { circle: circleId.slice(0, 8), reason: 'paused' }, true); continue }
    if (!locOn || !shareOn) { mark('trip:replicate-skip', { circleId: circleId.slice(0, 8), locOn, shareOn }); traceTrip('replicate-skip', { circle: circleId.slice(0, 8), reason: !locOn ? 'loc-off' : 'share-off' }, true); continue }
    const ok = await safeAppend(base, { type: 'put', key, value: signedValue }, 'trip')
    if (ok) { replicated++; instrumentTripUpload(base, circleId); traceTrip('replicate-append', { circle: circleId.slice(0, 8) }, true) }
  }
  mark('trip:replicated', { circles: replicated, distanceMeters: trip.distanceMeters })
  traceTrip('replicated', { circles: replicated, distM: Math.round(trip.distanceMeters) }, true)
  reshipTrace()
}

// One-shot watch on our local writer core: marks how long after a trip commit a
// peer first pulls the new block (peer-trip investigation 2026-06-11). A trip
// that commits but is never pulled (no `trip:uploaded` mark) is the iPhone-
// killed-before-upload case the user suspects. Reaped after 30min so an offline
// device can't leak a listener.
function instrumentTripUpload (base, circleId) {
  const local = base && base.local
  if (!local || typeof local.on !== 'function') return
  const ourIndex = (typeof local.length === 'number' ? local.length : 1) - 1
  const t0 = Date.now()
  let timer = null
  const onUpload = (index) => {
    if (typeof index === 'number' && index < ourIndex) return
    local.off('upload', onUpload)
    if (timer) clearTimeout(timer)
    mark('trip:uploaded', { circleId: circleId.slice(0, 8), lagMs: Date.now() - t0 })
    reshipTrace()
  }
  local.on('upload', onUpload)
  timer = setTimeout(() => local.off('upload', onUpload), 30 * 60 * 1000)
}

// Load the persisted peer-trip notification state on init (proposal
// 2026-06-11-peer-trip-notification-freshness): the durable already-notified set
// and the one-time baseline. Both are local-only, never replicated. The baseline
// is stamped now on first run so a fresh install doesn't replay trip history.
async function loadTripNotifyState () {
  try {
    const seen = await _localDb.get('tripNotify:seen')
    if (Array.isArray(seen?.value?.keys)) {
      for (const k of seen.value.keys) _emittedPeerTripKeys.add(k)
    }
  } catch (e) { console.warn('[bare] load tripNotify:seen failed', e?.message) }
  try {
    const base = await _localDb.get('tripNotify:baseline')
    if (typeof base?.value?.ts === 'number') {
      _tripNotifyBaseline = base.value.ts
    } else {
      _tripNotifyBaseline = Date.now()
      await _localDb.put('tripNotify:baseline', { ts: _tripNotifyBaseline })
    }
  } catch (e) {
    console.warn('[bare] load tripNotify:baseline failed', e?.message)
    if (_tripNotifyBaseline == null) _tripNotifyBaseline = Date.now()
  }
}

// Record that we've fired a notification for this trip key: in-memory for the
// hot path, persisted (capped FIFO) so a cold boot / autobase replay never
// re-notifies. Called only on actual emit, so the persisted list grows at the
// rate of real peer-trip notifications (a few per day).
async function markTripNotified (key) {
  if (_emittedPeerTripKeys.size >= _EMITTED_PEER_TRIP_MAX) {
    const arr = [..._emittedPeerTripKeys]
    _emittedPeerTripKeys.clear()
    for (let i = arr.length >> 1; i < arr.length; i++) _emittedPeerTripKeys.add(arr[i])
  }
  _emittedPeerTripKeys.add(key)
  try {
    let keys = [..._emittedPeerTripKeys]
    if (keys.length > _PERSISTED_TRIP_SEEN_MAX) keys = keys.slice(keys.length - _PERSISTED_TRIP_SEEN_MAX)
    await _localDb.put('tripNotify:seen', { keys })
  } catch (e) { console.warn('[bare] persist tripNotify:seen failed', e?.message) }
}

// Restore the low-battery pref and the already-alerted set. Missing rows leave
// the defaults (on, at BATTERY_ALERT_DEFAULT_THRESHOLD) in place; only an
// explicit persisted false opts out.
async function loadBatteryAlertState () {
  try {
    const row = await _localDb.get('batteryAlerts')
    if (row?.value?.enabled === false) _batteryAlertsEnabled = false
    if (isValidBatteryThreshold(row?.value?.threshold)) {
      _batteryAlertThreshold = row.value.threshold
    }
  } catch (e) { console.warn('[bare] load batteryAlerts failed', e?.message) }
  try {
    const row = await _localDb.get('batteryAlert:fired')
    if (Array.isArray(row?.value?.keys)) {
      for (const k of row.value.keys) if (typeof k === 'string') _batteryAlertFired.add(k)
    }
  } catch (e) { console.warn('[bare] load batteryAlert:fired failed', e?.message) }
}

// The already-alerted set survives a worklet restart, so a phone that reboots
// while Jane sits at 9% doesn't alert about her all over again. Written only on
// an actual fire or re-arm, so a handful of writes per day at most.
async function persistBatteryAlertFired () {
  try {
    await _localDb.put('batteryAlert:fired', { keys: Array.from(_batteryAlertFired) })
  } catch (e) { console.warn('[bare] persist batteryAlert:fired failed', e?.message) }
}

// Single chokepoint for every peer battery reading, whichever transport carried
// it: the ephemeral live channel, a per-member last-known core tip, or a
// durable lastSeen apply. All three deliver the same signed value shape, and a
// member's reading routinely arrives by more than one of them, so the
// already-alerted set is what keeps that from being three notifications.
async function observePeerBattery (circleId, value) {
  const ourKey = _identity && b4a.toString(_identity.publicKey, 'hex')
  if (!ourKey) return
  const decision = batteryAlertDecision(value, {
    enabled: _batteryAlertsEnabled,
    threshold: _batteryAlertThreshold,
    ourPubkey: ourKey,
    fired: _batteryAlertFired,
  })
  if (decision === 'ignore') return
  if (decision === 'rearm') {
    _batteryAlertFired.delete(value.pubkey)
    await persistBatteryAlertFired()
    return
  }
  _batteryAlertFired.add(value.pubkey)
  await persistBatteryAlertFired()
  let displayName = value.pubkey.slice(0, 8)
  try {
    const base = _circleBases.get(circleId)
    const memberRow = base && await base.people.get('member:' + value.pubkey)
    displayName = shownText(memberRow?.value?.displayName) || displayName
  } catch (e) { console.warn('[bare] batteryAlert name lookup failed', e?.message) }
  mark('battery:alert', { peer: value.pubkey.slice(0, 8), level: value.battery, threshold: _batteryAlertThreshold })
  send({ event: 'batteryAlert:low', data: {
    circleId,
    pubkey: value.pubkey,
    displayName,
    level: value.battery,
    threshold: _batteryAlertThreshold,
    ts: value.ts,
  }})
}

//
// The row also holds the one-person invites we made (src/lib/inviteRows.js), so
// every write takes them along and only one runs at a time.
const _presenceWrites = new Map() // circleId -> the last write
function writePresenceToCircle (circleId, state, expiresAt = null, changeInvites = (list) => list) {
  const write = (_presenceWrites.get(circleId) || Promise.resolve()).then(async () => {
    const base = _circleBases.get(circleId)
    if (!base || !base.writable) return false
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const prev = (await withTimeout(base.view.get('presence:' + ourKey), READ_TIMEOUT_MS)).value?.value
    const setAt = Math.max(Date.now(), (prev?.setAt || 0) + 1)
    const payload = { pubkey: ourKey, state, setAt, v: 1 }
    if (typeof expiresAt === 'number') payload.expiresAt = expiresAt
    const open = (Array.isArray(prev?.invites) ? prev.invites : []).filter((i) => i.exp + INVITE_GRACE_MS > setAt)
    const invites = changeInvites(open)
    if (invites.length) payload.invites = invites
    const value = signValue(payload, _identity.secretKey)
    return await safeAppend(base, { type: 'put', key: 'presence:' + ourKey, value }, 'presence')
  })
  _presenceWrites.set(circleId, write.catch(() => {}))
  return write
}

// --- One-person invites (src/invites.js) ------------------------------------

async function givesOnePersonLinks (circleId) {
  return ONE_PERSON_LINKS || !!(await _circleBases.get(circleId)?.view.get(RULES_KEY))
}

async function saveMyInvites (circleId, change) {
  const sharing = getCircleSharing(circleId)
  const saved = await writePresenceToCircle(circleId, sharing.enabled ? 'visible' : 'muted', sharing.expiresAt, change)
  await _invites.refresh()
  return saved
}

// The links we made that still work, newest first.
async function myOpenLinks (circleId, view) {
  const mine = (await _localDb.get('invites:mine:' + circleId))?.value ?? []
  const open = []
  for (const link of mine) {
    if (link.expiresAt <= Date.now()) continue
    const invite = await lookupInvite(view, link.id)
    if (invite && !invite.used && !invite.cancelled) open.unshift(link)
  }
  return open
}

// The newest link that still works, or a new one. The circle does not hold the
// link itself, so this phone keeps the ones it made.
async function onePersonLink (circleId, { name, bootstrap }, role, another) {
  const base = _circleBases.get(circleId)
  if (!base?.writable) throw new Error('This phone cannot invite people to this circle yet. Open PearCircle while someone else in the circle has it open.')
  let open = await myOpenLinks(circleId, base.people)
  if (another || !open.some((l) => l.role === role)) {
    if (open.length >= MAX_OPEN_LINKS) throw new Error(`You have ${MAX_OPEN_LINKS} open links for this circle. Cancel one first.`)
    const { id, expiresAt, link } = newInvite({ bootstrap, name, role })
    if (!(await saveMyInvites(circleId, (list) => [...list, { id, exp: expiresAt, ...(role === 'watch' ? { role } : {}) }]))) throw new Error('The link could not be made. Please try again.')
    open = [{ id, link, expiresAt, role }, ...open]
    await _localDb.put('invites:mine:' + circleId, [...open].reverse())
  }
  const { id, link, expiresAt } = open.find((l) => l.role === role)
  return { invite: link, name, id, expiresAt, others: open.filter((l) => l.id !== id).map(({ id, expiresAt, role }) => ({ id, expiresAt, role })) }
}

async function joinWithOnePersonLink (link, invite) {
  if (invite.role === 'watch' && !_watchMode) throw new Error('This is a watch invite for the PearCircle desktop app. Ask for a normal invite to join from a phone.')
  if (invite.role !== 'watch' && _watchMode) throw new Error('This link is for a phone. Ask for a link for a desktop watcher.')
  for await (const { value } of _localDb.createReadStream({ gt: 'circles:joined:', lt: 'circles:joined:~' })) {
    if (!value?.bootstrap || circleMark(value.bootstrap) !== invite.circle) continue
    if (value.movedTo) return { ...(await _localDb.get('circles:joined:' + _moves.lastOf(value.circleId))).value, alreadyJoined: true }
    const base = _circleBases.get(value.circleId)
    const inIt = _watchMode ? _watchStatus.get(value.circleId) !== 'removed' : base && !['left', 'removed'].includes(await memberState(base.people, b4a.toString(_identity.publicKey, 'hex')))
    if (inIt) return { ...value, alreadyJoined: true }
  }
  await _invites.join(link)
  return { waiting: true, id: invite.id, name: invite.name, expiresAt: invite.expiresAt }
}

// A connection that began with an invite is not on the circle's topic, so count
// the person behind it as a peer of the circle here.
function addCirclePeer (circleId, conn) {
  const peers = _circlePeers.get(circleId)
  const remotePublicKey = _connPubkey.get(conn)
  if (!peers || !remotePublicKey || peers.has(remotePublicKey)) return
  peers.add(remotePublicKey)
  send({ event: 'peer:connected', data: { circleId, remotePublicKey } })
  conn.on('close', () => {
    _circlePeers.get(circleId)?.delete(remotePublicKey)
    send({ event: 'peer:disconnected', data: { circleId, remotePublicKey } })
  })
}

function openInvites () {
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  return createInvites({
    identity: _identity,
    swarm: _swarm,
    localDb: _localDb,
    myName: async (role) => (role === 'watch' ? _watchLabel : (await readProfileForMemberRow(ourKey)).displayName),
    active: async () => {
      const out = []
      for (const [circleId, base] of _circleBases) {
        if (!base.writable || _degradedCircles.has(circleId) || _moves.frozen(circleId) || _moves.behind(circleId)) continue
        if ((await memberState(base.people, ourKey)) !== 'in') continue
        for (const invite of await listInvites(base.view)) out.push({ ...invite, circleId })
      }
      // Links from before new keys, to say that they no longer work.
      for (const [circleId, base] of _oldBases) for (const invite of await listInvites(base.view)) out.push({ ...invite, circleId })
      return out
    },
    lookup: async (circleId, id, identity) => {
      const base = _circleBases.get(circleId)
      return base ? lookupInvite(base.people, id, identity) : { cancelled: true }
    },
    admit: async (circleId, id, { identity, name }, role) => {
      const base = _circleBases.get(circleId)
      const row = role === 'watch'
        ? await newWatcherRow(base.view, { id, identity, label: normalizeWatcherLabel(name.slice(0, WATCHER_LABEL_MAX)) ?? 'Desktop watcher', addedBy: ourKey })
        : await newcomerRow(base.people, { id, identity, name, addedBy: ourKey, caps: MY_CAPS })
      const key = (role === 'watch' ? 'watcher:' : 'member:') + identity
      return await safeAppend(base, { type: 'put', key, value: signValue(row, _identity.secretKey) }, 'invite')
    },
    keysOf: async (circleId) => {
      const record = (await _localDb.get('circles:joined:' + circleId))?.value
      if (!record || !_circleBases.get(circleId)?.writable) return null
      const { circleKey, bootstrap, encryptionKey, name } = record
      return { circleKey, bootstrap, encryptionKey, name }
    },
    onWelcomed: addCirclePeer,
    enter: async ({ circleId, circleKey, bootstrap, encryptionKey, name, inviter }, conn) => {
      const invite = buildInvite({ circleId, name, circleKey, bootstrap, encryptionKey, inviterPublicKey: inviter })
      await handlers['circle:join']({ invite })
      addCirclePeer(circleId, conn)
    },
    onJoined: (data) => send({ event: 'invite:joined', data }),
    onProgress: (data) => send({ event: 'invite:progress', data }),
    log: (step, extra) => mark('invite:' + step, extra),
  })
}

// --- New keys for a circle (src/moves.js) -----------------------------------

function openMoves () {
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const settingsKeys = (circleId) => ['sharing:', 'pauses:', 'trips:sharing:'].map((k) => k + circleId)
  return createMoves({
    identity: _identity,
    localDb: _localDb,
    live: _circleBases,
    old: _oldBases,
    log: (step, extra) => mark('keys:' + step, extra),
    app: {
      watching: _watchMode,
      newTarget: () => ({ circleId: generateCircleId(), circleKey: generateCircleKey(), encryptionKey: generateEncryptionKey() }),
      validTarget: (t) => parseInvite(buildInvite({ ...t, inviterPublicKey: ourKey })).ok,
      signCircleRow,
      standing: async (circleId, base) => {
        const standing = await ownerStanding(circleId, base)
        if (!standing.circle) throw new Error('circle metadata missing')
        if (standing.circle.deleted) throw new Error('this circle has been deleted')
        assertCanManage({ ...standing, changing: false }, 'change the keys of')
        return standing
      },
      online: (people) => [..._activeConns].some((conn) => people.includes(_connPubkey.get(conn))),
      positions: (circleId) => {
        const out = new Map()
        const from = [circleId, ..._moves.awayFrom(circleId).map(([oldId]) => oldId)]
        const fixes = from.flatMap((id) => [..._lastKnownCache.get(id)?.values() ?? [], ..._liveLastSeen.get(id)?.values() ?? []])
        if (_selfLastSeen && getCircleSharing(circleId).enabled) fixes.push(_selfLastSeen)
        for (const fix of fixes) if (!(out.get(fix.pubkey)?.ts >= fix.ts)) out.set(fix.pubkey, fix)
        return out
      },
      openCopy: async ({ circleId, bootstrap, encryptionKey, rebuildGen }) => {
        _quietCircles.add(circleId)
        _circleEncKeys.set(circleId, encryptionKey)
        // As in circle:join: a phone that holds nothing of it gets a new writer key.
        if (rebuildGen === undefined) {
          const first = _store.get({ key: b4a.from(bootstrap, 'hex'), active: false })
          await first.ready()
          rebuildGen = !first.writable && first.length === 0 ? Date.now() : 0
          await first.close()
          if (rebuildGen) await _localDb.put('lastknownSelfName:' + circleId, 'self:' + rebuildGen)
        }
        return { base: await buildCircleAutobase(circleId, bootstrap, encryptionKey, rebuildGen), rebuildGen }
      },
      dropCopy: async (target, base) => {
        rollbackJoinTopic(target.circleId, target.circleKey)
        const logs = await circleLogs(target.circleId, { ...target, bootstrap: b4a.toString(base.key, 'hex') }, base)
        await base.close()
        _quietCircles.delete(target.circleId)
        _circlePeers.delete(target.circleId)
        _circleEncKeys.delete(target.circleId)
        await _localDb.del('lastknownSelfName:' + target.circleId)
        if (logs.length) await _localDb.put('erase:' + target.circleId, logs)
        await eraseLeftCircle(target.circleId, logs)
      },
      joinTopic: ({ circleId, circleKey }) => joinCircleTopic(circleId, circleKey),
      // Nothing more goes out in this circle, and nobody is let in.
      silence: (circleId) => {
        closeCircleChannels(circleId)
        for (const perConn of _memberAdmissionChannels.values()) perConn.delete(circleId)
        liveChannelDropCircle(circleId)
      },
      open: openPairChannelsForCircle,
      copySettings: async (from, to) => {
        const keys = settingsKeys(from)
        const batch = _localDb.batch()
        for (const [i, key] of settingsKeys(to).entries()) {
          const row = await _localDb.get(keys[i])
          if (row) await batch.put(key, row.value)
        }
        const prefix = 'geofence:' + from + ':'
        for await (const { key, value } of _localDb.createReadStream({ gt: prefix, lt: prefix + '~' })) {
          await batch.put('geofence:' + to + ':' + key.slice(prefix.length), value)
        }
        await batch.flush()
        const sharing = _circleSharing.get(from)
        if (sharing) {
          _circleSharing.set(to, { ...sharing, expiryTimer: null })
          armCircleExpiryTimer(to)
        }
        for (const { circleId, placeId, kind, ts } of [..._pendingTransitions.values()]) if (circleId === from) enqueuePendingTransition(to, placeId, kind, ts)
      },
      // The circle goes out of sight. Its base stays open for the others.
      retire: (circleId) => {
        _quietCircles.add(circleId)
        invalidateCircleView(circleId)
        const sharing = _circleSharing.get(circleId)
        if (sharing?.expiryTimer) clearTimeout(sharing.expiryTimer)
        _circleSharing.delete(circleId)
        for (const map of [_circlePlaces, _lastAppendedKind, _pendingTransitions]) {
          for (const key of [...map.keys()]) if (key.startsWith(circleId + '|')) map.delete(key)
        }
        schedulePushRegionsToShell()
      },
      enter: async (circleId, base) => {
        _quietCircles.delete(circleId)
        invalidateCircleView(circleId)
        await trackPlacesOf(circleId, base)
        openPairChannelsForCircle(circleId, base)
        for (const conn of _activeConns) {
          if ((await memberState(base.people, _connPubkey.get(conn))) === 'in') addCirclePeer(circleId, conn)
        }
        const circle = (await base.view.get('circle')).value
        if (circle.deleted) send({ event: 'circle:deleted', data: { circleId, circleName: shownText(circle.name) || 'Circle', deletedAt: circle.deletedAt } })
        repushFollowedSeeders().catch(() => {})
      },
      writePresence: async (circleId) => {
        const { enabled, expiresAt } = getCircleSharing(circleId)
        const state = enabled ? 'visible' : 'muted'
        const row = (await _circleBases.get(circleId).view.get('presence:' + ourKey))?.value
        if ((row?.state ?? 'visible') !== state || (row?.expiresAt ?? null) !== expiresAt) await writePresenceToCircle(circleId, state, expiresAt)
      },
      removed: (circleId) => {
        _localDb.get('circles:joined:' + circleId).then((record) => {
          send({ event: 'circle:removed-self', data: { circleId, circleName: shownText(record?.value?.name) || 'Circle' } })
        })
      },
      forget: tearDownCircleLocally,
      moved: (data) => send({ event: 'circle:moved', data: { ...data, name: shownText(data.name) } }),
    },
  })
}

// Per-circle sharing helpers. _circleSharing stores explicit entries
// only; missing key means "enabled with no expiry" (default-on).
function getCircleSharing (circleId) {
  const s = _circleSharing.get(circleId)
  if (!s) return { enabled: true, expiresAt: null }
  return { enabled: s.enabled, expiresAt: s.expiresAt }
}

function anyCircleEnabled () {
  // Zero circles → treat as enabled so the FGS keeps running for trip
  // detection and so a freshly-mounted circle picks up locations
  // immediately. Otherwise, any non-muted circle keeps the FGS alive.
  if (_circleBases.size === 0) return true
  for (const cid of _circleBases.keys()) {
    if (getCircleSharing(cid).enabled) return true
  }
  return false
}

// When the first timed pause ends (ms), or null if no pause has an end time.
function firstPauseEnd () {
  const ends = [..._circleBases.keys()].map((cid) => getCircleSharing(cid).expiresAt).filter(Boolean)
  return ends.length ? Math.min(...ends) : null
}

async function persistCircleSharing (circleId, enabled, expiresAt) {
  const paused = (await _localDb.get('sharing:' + circleId).catch(() => null))?.value
  if (enabled) {
    if (typeof paused?.setAt === 'number') {
      const past = (await _localDb.get('pauses:' + circleId))?.value
      await _localDb.put('pauses:' + circleId, addPause(past, paused.setAt, Date.now()))
    }
    // Resume: drop the explicit row so default-on (absent) wins. Keeps
    // the local DB tidy and means cross-version reads always agree.
    _circleSharing.delete(circleId)
    await _localDb.del('sharing:' + circleId).catch(() => {})
    return
  }
  const entry = _circleSharing.get(circleId) ?? { enabled: true, expiresAt: null, expiryTimer: null }
  entry.enabled = false
  entry.expiresAt = expiresAt
  _circleSharing.set(circleId, entry)
  await _localDb.put('sharing:' + circleId, {
    enabled: false,
    expiresAt,
    setAt: paused?.setAt ?? Date.now(), // a changed end time does not restart the pause
    v: 1,
  })
}

// Schedule (or cancel) the auto-resume timer for one circle. Called
// from sharing:set and on init. Idempotent: always clears the pending
// timer for that circle first.
function armCircleExpiryTimer (circleId) {
  const entry = _circleSharing.get(circleId)
  if (entry?.expiryTimer) {
    clearTimeout(entry.expiryTimer)
    entry.expiryTimer = null
  }
  if (!entry || entry.enabled || !entry.expiresAt) return
  const ms = entry.expiresAt - Date.now()
  if (ms <= 0) {
    // Already expired (clock jump or worklet sleep). Fire immediately.
    autoResumeCircleSharing(circleId).catch(() => {})
    return
  }
  entry.expiryTimer = setTimeout(() => {
    entry.expiryTimer = null
    autoResumeCircleSharing(circleId).catch(() => {})
  }, ms)
}

async function autoResumeCircleSharing (circleId) {
  const entry = _circleSharing.get(circleId)
  if (!entry || entry.enabled) return
  await persistCircleSharing(circleId, true, null)
  await writePresenceToCircle(circleId, 'visible', null)
  send({
    event: 'sharing:changed',
    data: { circleId, enabled: true, expiresAt: null, auto: true, anyEnabled: anyCircleEnabled(), pauseEnds: firstPauseEnd() },
  })
}

// Load all `sharing:{circleId}` rows into _circleSharing. Also migrates
// the legacy global `sharing` row (pre-2026-05-14): if found with
// enabled=false, fan out to every mounted circle so an existing mute
// survives the upgrade, then delete the legacy row.
async function loadPersistedSharing () {
  for await (const { key, value } of _localDb.createReadStream({
    gt: 'sharing:', lt: 'sharing:~',
  })) {
    // Defensive: the `trips:sharing:` prefix shares the same root path
    // but lives outside this range because 't' > ':'. Skip anyway in
    // case future keys collide.
    if (key.startsWith('trips:sharing:')) continue
    if (!value || value.enabled !== false) continue
    const circleId = key.slice('sharing:'.length)
    _circleSharing.set(circleId, {
      enabled: false,
      expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : null,
      expiryTimer: null,
    })
  }
  const legacy = await _localDb.get('sharing').catch(() => null)
  if (legacy?.value && legacy.value.enabled === false) {
    const exp = typeof legacy.value.expiresAt === 'number' ? legacy.value.expiresAt : null
    for (const cid of _circleBases.keys()) {
      if (_circleSharing.has(cid)) continue  // explicit per-circle row already takes precedence
      await persistCircleSharing(cid, false, exp)
    }
  }
  if (legacy) await _localDb.del('sharing').catch(() => {})
  for (const cid of _circleSharing.keys()) armCircleExpiryTimer(cid)
}

function circleIdForBase (base) {
  for (const [cid, b] of _circleBases) if (b === base) return cid
  return null
}

// Best-effort attribution of a conflicting Hypercore to a mounted circle.
// The observed fork (Benjamin's Pixel 7, 2026-06-24) is on the local writer
// core (writable=true), so a base.local.key match covers the real case;
// bootstrap/view matches are added defensively. An unattributable conflict
// (e.g. a remote writer core opened on demand) still gets the seatbelt — the
// affected base's sessions close, so its next append times out and the
// existing flagDegraded path catches it (proposal 2026-06-27-fork-conflict-recovery).
function circleIdForConflictCore (core) {
  let keyHex = null
  try { keyHex = core && core.key ? b4a.toString(core.key, 'hex') : null } catch (e) { /* core not ready */ }
  if (!keyHex) return null
  for (const [cid, base] of _circleBases) {
    try { if (base.local && base.local.key && b4a.toString(base.local.key, 'hex') === keyHex) return cid } catch (e) {}
    try { if (base.bootstrap && b4a.toString(base.bootstrap, 'hex') === keyHex) return cid } catch (e) {}
    try { if (base.view && base.view.key && b4a.toString(base.view.key, 'hex') === keyHex) return cid } catch (e) {}
  }
  return null
}

// Fires on a hypercore fork conflict (two validly-signed but divergent blocks
// at the same index). Hypercore emits this from _onconflict BEFORE it tears
// down the core's sessions, so we stamp _lastConflictAt (arming the seatbelt
// for the 'Closed' rejection that the teardown leaks) and flag the circle for
// repair, which the user heals via circle:repair (fresh writer + seeder
// re-sync). Recovery is routing, not crashing.
function onCoreConflict (core, length, fork, knownCircleId) {
  _lastConflictAt = Date.now()
  let disc = null
  try { disc = core && core.discoveryKey ? b4a.toString(core.discoveryKey, 'hex') : null } catch (e) {}
  const circleId = knownCircleId || circleIdForConflictCore(core)
  let writable = false
  try { writable = !!(core && core.writable) } catch (e) {}
  mark('conflict:detected', { circle: circleId ? circleId.slice(0, 8) : null, disc: disc ? disc.slice(0, 16) : null, writable, length, fork })
  if (circleId) {
    flagDegraded(circleId, 'conflict')
    mark('conflict:routed-to-repair', { circle: circleId.slice(0, 8) })
  } else {
    mark('conflict:unattributed', { disc: disc ? disc.slice(0, 16) : null })
  }
}

// Last line of defense. Hypercore's conflict teardown rejects in-flight
// sessions with Error('Closed'), and that rejection escapes through the
// replicator's Promise.all as an unhandled rejection. With no handler Bare
// aborts the whole worklet (every circle, not just the broken one) — the
// 17x crash loop on Benjamin's Pixel 7. shouldSwallowFault (lib/conflictSeatbelt)
// swallows ONLY a conflict's fallout; we preserve fail-fast abort for everything
// else, so the diagnostic stack the logcat report relies on is never lost.
function onWorkletFault (err, kind) {
  if (shouldSwallowFault(err, _lastConflictAt, Date.now())) {
    mark('conflict:seatbelt-caught', { kind, msg: ((err && err.message) || String(err)).slice(0, 80) })
    console.warn('[bare] swallowed post-conflict ' + kind + ': ' + ((err && err.message) || err))
    return // circle already flagged needsRepair; keep the rest of the app alive
  }
  // Not conflict fallout: preserve today's fail-fast behavior. Log the stack
  // the crash report depends on, then terminate via the Bare runtime global
  // (Bare.exit) — NOT a native abort addon, which isn't linked into the APK.
  console.error('[bare] fatal ' + kind + ': ' + ((err && err.stack) || (err && err.message) || err))
  Bare.exit(1)
}

// Install once (guarded against init-retry double-registration). Just the
// global seatbelt; per-core 'conflict' listeners are attached per circle at
// mount time (attachConflictListeners), since corestore's core tracker hands
// back an internal Core without an .on() — only the Autobase's Hypercore
// sessions (base.local / base.view) expose the event.
function installFaultHandlers () {
  if (_faultHandlersInstalled) return
  _faultHandlersInstalled = true
  Bare.on('uncaughtException', (err) => onWorkletFault(err, 'uncaughtException'))
  Bare.on('unhandledRejection', (err) => onWorkletFault(err, 'unhandledRejection'))
  // Source-agnostic conflict arming: hypercore logs '[hypercore] conflict
  // detected in <discoveryKey>' for ANY forked core, including a remote
  // member's writer core that base.local/base.view listeners never see. Tap
  // that line to stamp _lastConflictAt (so the seatbelt swallows the 'Closed'
  // fallout regardless of whose core forked) and flag the circle best-effort.
  // Always passes through to the original console.log; never throws.
  const _origConsoleLog = console.log.bind(console)
  console.log = function (...consoleArgs) {
    try {
      const disc = parseConflictLog(consoleArgs[0])
      if (disc) onConflictLog(disc)
    } catch (e) { /* never let logging break */ }
    return _origConsoleLog(...consoleArgs)
  }
  mark('faulthandlers:installed')
}

// Arm the seatbelt from hypercore's conflict log line (remote- or local-core
// fork). Attribution is best-effort: a remote writer core's discoveryKey won't
// match a known circle, in which case the affected base's next append times out
// and the existing flagDegraded path flags it. The stamp itself is what keeps
// the worklet alive.
function onConflictLog (discHex) {
  _lastConflictAt = Date.now()
  const circleId = circleIdForDiscoveryKey(discHex)
  mark('conflict:log-detected', { disc: discHex.slice(0, 16), circle: circleId ? circleId.slice(0, 8) : null })
  if (circleId) flagDegraded(circleId, 'conflict')
}

// Map a discoveryKey hex to a mounted circle by comparing against each base's
// local/view core discoveryKeys (the cores we open ourselves). Remote writer
// cores aren't covered — see onConflictLog.
function circleIdForDiscoveryKey (discHex) {
  for (const [cid, base] of _circleBases) {
    for (const core of [base.local, base.view]) {
      try { if (core && core.discoveryKey && b4a.toString(core.discoveryKey, 'hex') === discHex) return cid } catch (e) {}
    }
  }
  return null
}

// Attach 'conflict' listeners to a mounted circle's writer + view Hypercore
// sessions. Fully defensive: a fork must never let listener wiring break the
// mount. The observed fork (Benjamin's Pixel 7) is on the local writer core
// (writable=true), so base.local is the load-bearing one; base.view is added
// in case the linearized view core conflicts. attachConflictListeners is safe
// to call repeatedly (hypercore dedups identical listeners by monitor index).
function attachConflictListeners (base, circleId) {
  if (!base) return
  for (const core of [base.local, base.view]) {
    try {
      if (core && typeof core.on === 'function') {
        core.on('conflict', (length, fork) => onCoreConflict(core, length, fork, circleId))
      }
    } catch (e) { mark('conflict:listener-attach-failed', { circle: circleId ? circleId.slice(0, 8) : null, err: e && e.message }) }
  }
}

// Mark a circle's local Autobase as wedged (append or read timed out). Idempotent.
// Persists `circleDegraded:{id}` so the next boot mounts it with nukeTip and
// self-heals (proposal 2026-06-03c), surfaces needsRepair to the UI, and the
// in-memory set short-circuits further appends until repaired.
function flagDegraded (circleId, label) {
  if (!circleId || _degradedCircles.has(circleId)) return
  // A repair already in flight (mounted-and-syncing, or staged for restart):
  // don't re-flag needsRepair from the old base's stalls, or the UI would
  // flip back to "needs repair" while the rebuild is underway.
  if (_repairingCircles.has(circleId) || _repairStaged.has(circleId)) return
  _degradedCircles.add(circleId)
  mark('circle:degraded', { circleId: circleId.slice(0, 8), label })
  _localDb.put('circleDegraded:' + circleId, { ts: Date.now(), label: label || null }).catch(() => {})
  send({ event: 'circle:degraded', data: { circleId } })
}

// Clear the degraded state after a (presumed) heal — circle:repair, or a clean
// nukeTip mount on boot. If the base re-wedges, the next timeout re-flags it.
function clearDegraded (circleId) {
  _degradedCircles.delete(circleId)
  _localDb.del('circleDegraded:' + circleId).catch(() => {})
}

// Repair-in-progress state. circle:repair returns right after the fresh-
// namespace remount, but the actual re-sync from the seeder + writer re-
// admission run asynchronously and can take a long time (hours on a big
// circle / slow link, observed on-device). Track it so the UI can show an
// indeterminate "Repairing…" indicator. Persisted so it survives an app
// restart mid-repair. Cleared once the rebuilt base is writable again (re-
// admitted == functional); see circles:getAll.
function setRepairing (circleId) {
  if (!circleId || _repairingCircles.has(circleId)) return
  _repairingCircles.add(circleId)
  _localDb.put('circleRepairing:' + circleId, { ts: Date.now() }).catch(() => {})
  send({ event: 'circle:repairing', data: { circleId, repairing: true } })
}

function clearRepairing (circleId) {
  if (!_repairingCircles.has(circleId)) return
  _repairingCircles.delete(circleId)
  // Drops the persisted failed-attempt count with it: the repair converged, so
  // a future one starts from a clean slate rather than inheriting an old tally.
  _repairEscalated.delete(circleId)
  _localDb.del('circleRepairing:' + circleId).catch(() => {})
  mark('circle:repair:settled', { circleId: circleId.slice(0, 8) })
  // A repair settling is the other moment a base that refused the migration
  // nudge becomes writable, and it can happen with the app already open, so
  // waiting for the next foreground would leave the notice unposted for hours.
  if (_supersedePending.has(circleId)) retryPendingSupersedes('repair-settled').catch(() => {})
  send({ event: 'circle:repairing', data: { circleId, repairing: false } })
}

// How long the gen+1 mount may take before we stage it. The old base is still
// mounted meanwhile, so this bounds a hang, not the repair itself.
const REPAIR_MOUNT_TIMEOUT_MS = 18000

// Mount the circle's rebuilt (gen `newGen`) Autobase and swap it in, bounded.
// Shared by the user-triggered circle:repair and the foreground retry
// (proposal 2026-07-16) so their two endings can't drift apart. Caller owns the
// gen bump + writer-pin clear: a retry re-mounts the SAME gen, since bumping
// again would orphan another core set and derive yet another writer key to be
// re-admitted.
async function attemptRepairMount (circleId, opts = {}) {
  // One mount per circle at a time. A foreground retry can otherwise race a
  // user-triggered circle:repair (the member sheet still offers one) and both
  // would swap _circleBases — the loser's base stays live but unreferenced,
  // replicating into a view nothing reads.
  if (_repairMounting.has(circleId)) {
    mark('circle:repair:mount-in-flight', { circleId: circleId.slice(0, 8) })
    return { ok: false, reason: 'repair_in_flight' }
  }
  _repairMounting.add(circleId)
  try {
    return await runRepairMount(circleId, opts)
  } finally {
    _repairMounting.delete(circleId)
  }
}

async function runRepairMount (circleId, { bootstrap, encryptionKey, newGen } = {}) {
  // BUILD without touching the live one. The old base stays mounted the whole
  // time, so a hung build can never leave the circle unmounted ("not in any
  // circles"). The in-app remount of a fresh namespace can still hang while the
  // old base is around; if it does we stage it.
  let newBase = null
  try {
    newBase = await Promise.race([
      buildCircleAutobase(circleId, bootstrap, encryptionKey || null, newGen),
      new Promise((_, reject) => setTimeout(() => reject(new Error('repair_mount_timeout')), REPAIR_MOUNT_TIMEOUT_MS)),
    ])
  } catch (e) {
    mark('circle:repair:mount-staged', { circleId: circleId.slice(0, 8), newGen, err: e?.message })
  }
  if (newBase) {
    // Built in-process - swap atomically. Close old Protomux pair/live channels
    // first so peers accept fresh channels for the new base instead of rejecting
    // duplicates. Abandon the old base (no Autobase.close(); it hangs) and
    // install the rebuilt one. Mark repairing so the indicator runs until it is
    // writable again.
    closeCircleChannels(circleId)
    try { liveChannelDropCircle(circleId) } catch {}
    _circleBases.delete(circleId)
    _circleBases.set(circleId, newBase)
    openPairChannelsForCircle(circleId, newBase)
    clearDegraded(circleId)
    _firstLastSeenWriteMarked.delete(circleId)
    _firstWriterMarked.delete(circleId)
    _lastAppendedPos.delete(circleId)
    _lastGoodSnapshot.delete(circleId)
    _repairStaged.delete(circleId)
    _repairEscalated.delete(circleId)
    // Re-announce the (namespace-stable) last-known core key into the rebuilt
    // view, which starts empty (proposal 2026-06-04 slice 2a).
    _lastKnownAnnounced.delete(circleId)
    setRepairing(circleId)
    mark('circle:repair:done', { circleId: circleId.slice(0, 8), newGen, writable: !!newBase.writable })
    send({ event: 'circle:repaired', data: { circleId, restartRequired: false } })
    return { ok: true, writable: !!newBase.writable }
  }
  // In-app remount hung. Keep the OLD base mounted (circle stays visible) and
  // stage the rebuild for the next foreground, which retries this same mount —
  // and for the next launch, where the boot mount loop opens gen+1 cleanly.
  // clearDegraded so the old base's stalls don't read as "needs repair";
  // _repairStaged surfaces "reopen to finish"; the persisted circleRepairing
  // flag resumes "Repairing…" after a restart. We do NOT add to
  // _repairingCircles now — the old base is writable, which would clear it
  // prematurely in circles:getAll.
  clearDegraded(circleId)
  _repairStaged.add(circleId)
  // Count the failure and escalate once it's established this mount won't
  // converge (proposal 2026-07-16 Part C). Read-modify-write is safe here: the
  // _repairMounting guard means only one attempt per circle is ever in flight.
  const prev = await _localDb.get('circleRepairing:' + circleId).catch(() => null)
  const next = recordRepairFailure(prev?.value, Date.now())
  if (next.escalated) {
    _repairEscalated.add(circleId)
    mark('circle:repair:escalated', { circleId: circleId.slice(0, 8), newGen, attempts: next.attempts })
  }
  await _localDb.put('circleRepairing:' + circleId, next).catch(() => {})
  scheduleStagedRepairRetry()
  send({ event: 'circle:repaired', data: { circleId, restartRequired: true, escalated: next.escalated } })
  return { ok: true, staged: true, restartRequired: true, escalated: next.escalated }
}

// Retry every staged rebuild. Called on foreground: the worklet outlives the
// UI (it keeps running for background location), so a swipe-away and reopen
// returns the same process with the same _repairStaged — which is exactly why
// "reopen the app to finish repairing" used to strand the user until a
// force-stop (proposal 2026-07-16).
//
// Fire-and-forget from the app:state handler: each attempt can sit in the mount
// race for REPAIR_MOUNT_TIMEOUT_MS, and awaiting that inside a handler would
// wedge the IPC dispatcher — the exact failure mode proposal 2026-06-03 exists
// to prevent.
async function retryStagedRepairs () {
  for (const circleId of Array.from(_repairStaged)) {
    // attemptRepairMount enforces the one-mount-per-circle rule; this just
    // avoids the DB read when there's plainly nothing to do.
    if (!shouldRetryStagedRepair({
      staged: true,
      escalated: _repairEscalated.has(circleId),
      inFlight: _repairMounting.has(circleId),
    })) continue
    try {
      const record = await _localDb.get('circles:joined:' + circleId).catch(() => null)
      if (!record?.value?.bootstrap) continue
      // Re-mount the gen the original repair already bumped to and persisted.
      // Bumping again would orphan another core set and derive yet another
      // writer key for the owner to re-admit.
      const gen = typeof record.value.rebuildGen === 'number' ? record.value.rebuildGen : 0
      mark('circle:repair:retry', { circleId: circleId.slice(0, 8), gen })
      await attemptRepairMount(circleId, {
        bootstrap: record.value.bootstrap,
        encryptionKey: record.value.encryptionKey,
        newGen: gen,
      })
    } catch (e) {
      mark('circle:repair:retry-failed', { circleId: circleId.slice(0, 8), err: e?.message })
    }
  }
}

// Foreground retry timer for staged rebuilds. One timer for all circles; it
// re-arms after each round while the app is open and a non-escalated circle is
// still staged. Each failed round counts toward REPAIR_MAX_ATTEMPTS inside
// attemptRepairMount, so this cannot spin forever.
let _stagedRepairTimer = null

function scheduleStagedRepairRetry () {
  if (_stagedRepairTimer) return
  if (!shouldArmStagedRepairTimer({ foreground: _appForeground, staged: _repairStaged, escalated: _repairEscalated })) return
  _stagedRepairTimer = setTimeout(() => {
    _stagedRepairTimer = null
    if (!_appForeground) return
    mark('circle:repair:timer-retry', { staged: _repairStaged.size })
    retryStagedRepairs().catch(() => {}).finally(() => scheduleStagedRepairRetry())
  }, STAGED_REPAIR_RETRY_MS)
}

function cancelStagedRepairRetry () {
  if (_stagedRepairTimer) { clearTimeout(_stagedRepairTimer); _stagedRepairTimer = null }
}

// Drop-in for `await base.append(op)` on the automatic/background write paths.
// Bounds the append (raceAppend) so it cannot wedge the dispatcher: on timeout
// it flags the circle degraded (surfaced to the UI as needsRepair), skips
// further appends to that base until circle:repair rebuilds it, and returns
// false. A normal rejection (base closed mid-flight) returns false WITHOUT
// degrading. Returns true iff the row was appended. Proposal
// 2026-06-03-autobase-append-hang.
// Per-circle append health (proposal 2026-07-24). All in-memory: a fresh mount
// starts with a clean slate, which is the point - the first append after one is
// slow by design and must not condemn the circle.
const _appendFailStreak = new Map()   // cid -> consecutive timeouts
const _firstAppendDone = new Set()    // cids that have attempted an append since mount
const _lastDegradedProbe = new Map()  // cid -> ts of the last probe while degraded

// Called when a circle's base is (re)mounted, so the next append is treated as
// the cold first one again.
function resetAppendHealth (circleId) {
  if (!circleId) return
  _appendFailStreak.delete(circleId)
  _firstAppendDone.delete(circleId)
  _lastDegradedProbe.delete(circleId)
}

async function safeAppend (base, op, label) {
  const cid = circleIdForBase(base)
  const degraded = !!(cid && _degradedCircles.has(cid))
  if (cid) {
    // Degraded no longer hard-blocks: it throttles. Recovery has to be
    // reachable, and it cannot be if the flag suppresses every append that
    // would demonstrate it (proposal 2026-07-24).
    const { attempt, probe } = shouldAttemptAppend({ degraded, lastProbeAt: _lastDegradedProbe.get(cid) ?? 0 })
    if (!attempt) return false
    if (probe) {
      _lastDegradedProbe.set(cid, Date.now())
      mark('circle:degraded-probe', { cid: cid.slice(0, 8), label: label || null })
    }
  }
  const firstAttemptDone = !cid || _firstAppendDone.has(cid)
  if (cid) _firstAppendDone.add(cid)
  beginAppendTrace()
  const { ok, timedOut } = await raceAppend(base.append(op), APPEND_TIMEOUT_MS)
  // Report BEFORE ending the trace: the reads that were outstanding when the
  // append gave up are the evidence, and endAppendTrace drops them.
  if (timedOut) dumpAppendStall(base, cid, label)
  endAppendTrace()

  const health = nextAppendHealth({
    ok,
    timedOut,
    degraded,
    streak: cid ? (_appendFailStreak.get(cid) ?? 0) : 0,
    firstAttemptDone,
  })
  if (cid) {
    _appendFailStreak.set(cid, health.streak)
    if (health.firstSlow) {
      // Expected: the discovery gate makes the first append after a mount slow.
      // The append promise is still running, so this write may yet land.
      mark('append:first-slow', { cid: cid.slice(0, 8), label: label || null })
    }
    if (health.degrade) flagDegraded(cid, 'append:' + (label || ''))
    else if (timedOut && !health.firstSlow) {
      mark('append:timeout', { cid: cid.slice(0, 8), label: label || null, streak: health.streak })
    }
    if (health.clearDegrade) {
      clearDegraded(cid)
      mark('circle:degraded-cleared', { cid: cid.slice(0, 8), label: label || null })
      send({ event: 'circle:degraded', data: { circleId: cid, degraded: false } })
    }
  }
  return ok
}

// --- Append-stall tracing (investigation 2026-07-24) ------------------------
// Records Hypercore reads while a writer append is in flight so a timeout can
// say what the append was waiting on. See src/lib/appendStall.js for why this
// has to run on a real device.
//
// Cost in the healthy case is one integer comparison per read: tracking only
// engages while an append is actually in flight, and a healthy append settles
// in milliseconds. Only the wedged case, where the window stretches to the full
// APPEND_TIMEOUT_MS, records anything worth the name.
let _appendTraceDepth = 0
let _inflightGets = new Map()
let _getSeq = 0
let _getPatched = false

function patchHypercoreGet () {
  if (_getPatched) return
  _getPatched = true
  try {
    const Hypercore = require('hypercore')
    const orig = Hypercore.prototype.get
    Hypercore.prototype.get = function (index, ...rest) {
      if (_appendTraceDepth === 0 || _inflightGets.size >= TRACK_LIMIT) return orig.call(this, index, ...rest)
      const id = ++_getSeq
      _inflightGets.set(id, {
        core: this.key ? keyPrefix(b4a.toString(this.key, 'hex')) : '?',
        index,
        ts: Date.now(),
        coreLength: this.length,
      })
      let p
      try {
        p = orig.call(this, index, ...rest)
      } catch (e) {
        _inflightGets.delete(id)
        throw e
      }
      return Promise.resolve(p).finally(() => _inflightGets.delete(id))
    }
    mark('append-trace:armed')
  } catch (e) {
    // A worklet that can't patch still works; it just can't explain a stall.
    mark('append-trace:arm-failed', { err: e?.message })
  }
}

function beginAppendTrace () {
  _appendTraceDepth++
}

function endAppendTrace () {
  _appendTraceDepth = Math.max(0, _appendTraceDepth - 1)
  // An append that timed out never settles, so its reads never resolve and
  // would otherwise sit in the map forever. Nothing reads them after the dump.
  if (_appendTraceDepth === 0 && _inflightGets.size) _inflightGets = new Map()
}

// Emit what the timed-out append was blocked on. Three shapes, so a log line
// stays readable: the summary, the writers whose history this device cannot
// fetch, and the individual stuck reads.
function dumpAppendStall (base, cid, label) {
  try {
    const now = Date.now()
    const stuck = stalledGets(_inflightGets.values(), now)
    const writers = writerSummary(base?.activeWriters ? [...base.activeWriters] : [])
    const gaps = unfetchableWriters(writers)
    mark('append:stall', {
      cid: cid ? cid.slice(0, 8) : null,
      label: label || null,
      writable: !!base?.writable,
      writers: writers.length,
      // Zero stuck reads is the informative negative: the append is blocked on
      // something other than fetching a block.
      stuckGets: stuck.length,
      tracked: _inflightGets.size,
      unfetchable: gaps.count,
      worstGap: gaps.worst,
      sysLen: base?.system?.core?.length ?? null,
      localLen: base?.local?.length ?? null,
    })
    for (const g of stuck) {
      mark('append:stall:get', { core: g.core, index: g.index, coreLen: g.coreLength, pendingMs: g.pendingMs })
    }
    for (const w of writers) {
      if (typeof w.length === 'number' && typeof w.contig === 'number' && w.contig < w.length) {
        mark('append:stall:writer', { core: w.core, len: w.length, contig: w.contig })
      }
    }
  } catch (e) {
    mark('append:stall:dump-failed', { err: e?.message })
  }
}

// Bounded snapshotCircle (proposal 2026-06-03c). A corrupt base stalls the
// view reads inside snapshotCircle, which would freeze the circles:getAll
// poll and the whole UI. Bound it: on timeout, flag the circle degraded (so
// the next boot nuke-tips it) and serve the last good snapshot so the map
// stays populated instead of hanging. Caches every clean snapshot.
async function safeSnapshot (circleId, base) {
  const { value, timedOut } = await withTimeout(snapshotCircle(circleId, base), READ_TIMEOUT_MS)
  if (timedOut) {
    flagDegraded(circleId, 'snapshot')
    const cached = _lastGoodSnapshot.get(circleId)
    if (cached) return { ...cached, needsRepair: true }
    // No prior snapshot to serve: return the full empty shape (not a bare
    // object) so the UI's renderers never hit an undefined members/places.
    return { circle: null, members: [], lastSeen: {}, presence: {}, places: [], transitions: [], supersedes: [], writable: false, writers: null, needsRepair: true, stale: true }
  }
  _lastGoodSnapshot.set(circleId, value)
  return value
}

async function appendTransition (base, placeId, kind, ts, { circleId = circleIdForBase(base), force = false } = {}) {
  // Same-kind dedup guard (2026-06-10). A place's transitions must strictly
  // alternate enter/exit; two enters (or two exits) in a row are always a
  // double-write from racing writer paths or a cold-boot re-baseline, never a
  // real event. Refuse the redundant write here so the invariant holds no
  // matter which path called us. `force` is for the manual debug fire, which
  // is deliberately allowed to repeat a kind.
  const gkey = (circleId || '') + '|' + placeId
  if (!force && _lastAppendedKind.get(gkey) === kind) return null
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const value = signValue(
    { pubkey: ourKey, placeId, kind, ts, v: 1 },
    _identity.secretKey,
  )
  // Key shape per proposal §3 amended 2026-05-04: ts:pubkey:placeId.
  // The placeId suffix prevents same-tick collisions when one
  // location:update produces multiple transitions.
  const ok = await safeAppend(base, {
    type: 'put',
    key: 'transition:' + ts + ':' + ourKey + ':' + placeId,
    value,
  }, 'transition')
  if (!ok) throw new Error('transition append failed')
  _lastAppendedKind.set(gkey, kind)
  return value
}

// Stash a crossing that could not be durably appended (writer not writable, or
// the append threw). Only the latest crossing per Place is kept; a newer one
// supersedes. We deliberately do NOT advance the persisted classification here
// -- leaving it lets flushPendingTransitions re-detect and, if the crossing is
// stale by flush time, appendTransition's same-kind guard makes it idempotent.
function enqueuePendingTransition (circleId, placeId, kind, ts) {
  _pendingTransitions.set(circleId + '|' + placeId, { circleId, placeId, kind, ts })
  mark('transition:queued', { circleId: circleId.slice(0, 8), placeId: placeId.slice(0, 8), kind })
  logGeofence('queued', placeId, kind)
}

// Append any queued crossings for a circle now that its writer is ready.
// Advances + persists the dedup classifier only after the append succeeds, so
// the crossing survives a suspend/force-quit exactly like the live path.
async function flushPendingTransitions (circleId, base) {
  if (_pendingTransitions.size === 0) return
  if (!base || !base.writable) return
  // Muted circles don't append; leave the crossing queued so it publishes if
  // sharing is turned back on (rare; the live path never queues while muted).
  if (!getCircleSharing(circleId).enabled) return
  for (const [key, pend] of _pendingTransitions) {
    if (pend.circleId !== circleId) continue
    try {
      const appended = await appendTransition(base, pend.placeId, pend.kind, pend.ts, { circleId })
      _pendingTransitions.delete(key)
      const state = _circlePlaces.get(key)
      if (state) {
        state.lastClassification = pend.kind === 'enter' ? 'inside' : 'outside'
        state.geoDwell = { pending: null, count: 0 }
        await persistClassification(circleId, pend.placeId, state.lastClassification, pend.ts)
      }
      mark('transition:flushed', { circleId: circleId.slice(0, 8), placeId: pend.placeId.slice(0, 8), kind: pend.kind, appended: !!appended })
      logGeofence('flushed', pend.placeId, pend.kind, { appended: !!appended })
    } catch (e) {
      // Still not durable; leave it queued and let the next sweep retry.
      mark('transition:flush-fail', { circleId: circleId.slice(0, 8), err: e && e.message })
      break
    }
  }
}

async function flushAllPendingTransitions () {
  if (_pendingTransitions.size === 0) return
  for (const [circleId, base] of _circleBases) {
    try { await flushPendingTransitions(circleId, base) } catch {}
  }
}

async function appendLastSeen (base, lat, lon, accuracy, ts, battery = null, isCharging = null) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return
  // Phase-2 cutover (proposal 2026-06-04 slice 3): skip the durable write once
  // the circle has converged on the new read path. Covers the geofence-flip and
  // region:enter/exit lastSeen refreshes, not just the location:update path.
  const cutoverCid = circleIdForBase(base)
  if (cutoverCid && _lastSeenCutoverCircles.has(cutoverCid)) return
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const batt = (typeof battery === 'number' && battery >= 0 && battery <= 100) ? battery : null
  const charging = typeof isCharging === 'boolean' ? isCharging : null
  const value = signValue({
    pubkey: ourKey,
    lat,
    lon,
    accuracy: Number.isFinite(accuracy) ? accuracy : null,
    ts,
    battery: batt,
    isCharging: charging,
    v: 1,
  }, _identity.secretKey)
  await safeAppend(base, { type: 'put', key: 'lastSeen:' + ourKey, value }, 'lastSeen:transition')
}

// Shared body for region:enter / region:exit IPC handlers. Splits the
// composite "{circleId}|{placeId}" id back into its parts, runs the
// applyRegionEvent dedup against the in-process geofence state, and
// appends a transition if the cross is new. Reasons returned to the
// caller are useful in tests; the shell discards them.
async function handleRegionEvent (kind, id, ts) {
  if (!_initialized) return { ok: false, reason: 'not_initialized' }
  if (typeof id !== 'string') return { ok: false, reason: 'invalid_id' }
  const sep = id.indexOf('|')
  if (sep < 0) return { ok: false, reason: 'invalid_id_shape' }
  const circleId = _moves.lastOf(id.slice(0, sep))
  const placeId = id.slice(sep + 1)
  const state = _circlePlaces.get(circleId + '|' + placeId)
  if (!state) return { ok: false, reason: 'unknown_place' }
  const result = applyRegionEvent(state.lastClassification, kind)
  if (result.deduped) return { ok: true, deduped: true }
  const stamp = typeof ts === 'number' ? ts : Date.now()
  const sharing = getCircleSharing(circleId).enabled
  const base = _circleBases.get(circleId)
  const decision = regionAppendDecision({ sharing, writable: !!(base && base.writable) })

  // Writer isn't ready (opening / rebuilding / wedged on a suspended-app wake):
  // DO NOT advance or persist the classifier. iOS fires the region event
  // exactly once, so advancing here would strand the crossing forever -- no
  // append now, and the recovered baseline would read as already-crossed. Queue
  // it and let flushPendingTransitions append it once writable (2026-07-01).
  if (decision === 'queue') {
    enqueuePendingTransition(circleId, placeId, kind, stamp)
    return { ok: false, reason: 'not_writable_queued' }
  }

  // Safe to advance + persist the dedup classifier now: either the circle is
  // muted (append is intentionally suppressed) or the writer is ready and we
  // are about to append durably. Persist so the baseline survives a
  // suspend/force-quit (proposal 2026-05-30).
  state.lastClassification = result.classification
  // The OS region event is authoritative for this boundary; drop any half-
  // formed JS-classifier dwell candidate so it can't shortcut the next fix.
  state.geoDwell = { pending: null, count: 0 }
  await persistClassification(circleId, placeId, result.classification, stamp)

  // Per-circle mute: dedup classifier is advanced above; suppress the append.
  if (decision === 'muted') { logGeofence('muted', placeId, kind); return { ok: false, reason: 'sharing_disabled' } }
  try {
    await appendTransition(base, placeId, kind, stamp, { circleId })
    logGeofence('region-append', placeId, kind)
    return { ok: true }
  } catch (e) {
    // Append failed after advancing the classifier (timeout / wedge). Queue for
    // retry; the same-kind guard keeps the eventual flush idempotent.
    enqueuePendingTransition(circleId, placeId, kind, stamp)
    return { ok: false, error: e?.message, queued: true }
  }
}

async function checkPlaceTransitions (lat, lon, accuracy, ts, battery = null, isCharging = null) {
  // Accuracy gate: a fix too blurry to trust can't drive a transition at all
  // (GrapheneOS network-location fallback jumps hundreds of metres). Gated
  // fixes still update lastSeen / the map upstream; they just don't touch the
  // geofence state or the dwell counter (bugfix/geofence-flap-hardening).
  if (!isFixUsable(accuracy)) {
    logGeofence('gated', null, null, { accuracy: Math.round(accuracy) })
    return
  }
  for (const state of _circlePlaces.values()) {
    const base = _circleBases.get(state.circleId)
    if (!base || !base.writable) continue
    const dist = haversineMeters(lat, lon, state.lat, state.lon)
    const prev = state.lastClassification
    // Pass the fix's accuracy (uncertainty-circle read) and the running dwell
    // state so a low-confidence or single-outlier reading can't bounce an
    // at-home user out of the radius and back in (phantom pair, 2026-07-18).
    const result = classify(dist, state.radiusMeters, prev, accuracy, state.geoDwell)
    state.geoDwell = result.dwell
    state.lastClassification = result.classification
    // Persist on any change of stored state, including the null->baseline
    // establishment, so the inside/outside is on disk to recover a crossing
    // after a suspend/force-quit (proposal 2026-05-30).
    if (result.classification !== prev) {
      await persistClassification(state.circleId, state.placeId, result.classification, ts)
    }
    if (!result.kind) continue
    // Per-circle mute: still flip the classifier above (so a later
    // resume doesn't re-fire the entry/exit), but skip the autobase
    // append. Peers in muted circles don't see this transition.
    if (!getCircleSharing(state.circleId).enabled) continue
    try {
      await appendTransition(base, state.placeId, result.kind, ts, { circleId: state.circleId })
      logGeofence('live-append', state.placeId, result.kind)
      // Pass battery and isCharging so the post-transition lastSeen write stays
      // consistent with the location:update one.
      await appendLastSeen(base, lat, lon, accuracy, ts, battery, isCharging)
    } catch (e) {
      // The classifier already advanced above, so a dropped append would
      // otherwise be lost (no re-detect). Queue it for the writable-flush
      // retry, same backstop as the native region path.
      enqueuePendingTransition(state.circleId, state.placeId, result.kind, ts)
      console.warn('[bare] failed to append transition, queued for retry', e?.message)
    }
  }
}

// Cache of the expensive view-derived part of a snapshot: the range scans over
// circle/left/removed/member/lastSeen/presence/place/transition/supersede keys.
// circles:getAll polls snapshotCircle every ~3s, and the view only changes when
// the autobase apply pass mutates it -- so we rebuild this
// part only when the view is dirty and re-overlay the cheap live/runtime state
// on every read. Keyed by circleId; the stored base ref guards a repair/rebuild
// swap (storage/sync audit 2026-06-22). Entries are dropped by
// invalidateCircleView from applyCircleNodes.
const _viewSnapshotCache = new Map() // circleId → { base, gen, view: {...} }
// Monotonic per-circle mutation counter. The worklet is single-threaded but
// readCircleView awaits between range scans, so an apply / prune can interleave
// mid-scan. Bumping the gen on every invalidation lets readCircleView refuse to
// cache a result that was built across a concurrent mutation -- otherwise a
// write that lands mid-scan and is the last write for a while could be served
// stale indefinitely (storage/sync audit 2026-06-22).
const _viewGen = new Map() // circleId → number

function invalidateCircleView (circleId) {
  _invitesChanged = true
  _moves?.soon()
  _viewGen.set(circleId, (_viewGen.get(circleId) || 0) + 1)
  _viewSnapshotCache.delete(circleId)
  if (_liveRecipients.has(circleId)) scheduleLiveRecipientsRefresh(circleId)
  if (_watchMode) scheduleWatchStatusRefresh(circleId)
}

// Read (and cache) the view-derived part of a circle snapshot. Pure reads off
// base.view -- no base.update() (see snapshotCircle's cold-boot rationale). The
// returned object is treated as immutable; snapshotCircle composes the live
// overlay into a fresh object rather than mutating these.
async function readCircleView (circleId, base) {
  const genAtStart = _viewGen.get(circleId) || 0
  const cached = _viewSnapshotCache.get(circleId)
  if (cached && cached.base === base && cached.gen === genAtStart) return cached.view
  const view = base.people
  const circleRow = await view.get('circle')
  // Pull `left:` rows up front so the member / lastSeen / presence
  // streams below can filter against them via the leftAt > joinedAt rule
  // (proposal amendment 2026-05-07 §2). leavers stay hidden until they
  // rejoin with a fresh member: write whose joinedAt > left.leftAt.
  const leftAtByPubkey = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'left:', lt: 'left:~' })) {
    const pubkey = key.slice('left:'.length)
    if (typeof value?.leftAt === 'number') leftAtByPubkey.set(pubkey, value.leftAt)
  }
  // Owner-kicked members (proposal 2026-05-03 §3). Like `left:`, a
  // `removed:` tombstone hides the member only while its `ts` beats
  // their member-row joinedAt -- a fresh rejoin (newer joinedAt)
  // overrides it, so removal is reversible by rejoining.
  const removedAtByPubkey = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'removed:', lt: 'removed:~' })) {
    const pubkey = key.slice('removed:'.length)
    if (typeof value?.ts === 'number') removedAtByPubkey.set(pubkey, value.ts)
  }
  // Members hidden as inactive (proposal 2026-10-06), same newer-than-
  // joinedAt rule.
  const hiddenAtByPubkey = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'hidden:', lt: 'hidden:~' })) {
    const pubkey = key.slice('hidden:'.length)
    if (typeof value?.ts === 'number') hiddenAtByPubkey.set(pubkey, value.ts)
  }
  const members = []
  for await (const { key, value } of view.createReadStream({ gt: 'member:', lt: 'member:~' })) {
    if (typeof value?.pubkey !== 'string') continue
    if (memberHiddenByRemoved(removedAtByPubkey.get(value.pubkey), value.joinedAt)) continue
    const leftAt = leftAtByPubkey.get(value.pubkey)
    if (memberHiddenByLeft(leftAt, value.joinedAt)) continue
    if (memberHiddenByHide(hiddenAtByPubkey.get(value.pubkey), value.joinedAt)) continue
    members.push({ key, value: { ...value, displayName: shownText(value.displayName) } })
  }
  const lastSeen = {}
  for await (const { key, value } of view.createReadStream({ gt: 'lastSeen:', lt: 'lastSeen:~' })) {
    const pubkey = key.slice('lastSeen:'.length)
    if (removedAtByPubkey.has(pubkey) || leftAtByPubkey.has(pubkey) || hiddenAtByPubkey.has(pubkey)) {
      const memberRow = await view.get('member:' + pubkey)
      if (memberHiddenByRemoved(removedAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
      if (memberHiddenByLeft(leftAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
      if (memberHiddenByHide(hiddenAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
    }
    if (isUsablePosition(value)) lastSeen[pubkey] = value
  }
  const presence = {}
  for await (const { key, value } of view.createReadStream({ gt: 'presence:', lt: 'presence:~' })) {
    const pubkey = key.slice('presence:'.length)
    if (removedAtByPubkey.has(pubkey) || leftAtByPubkey.has(pubkey) || hiddenAtByPubkey.has(pubkey)) {
      const memberRow = await view.get('member:' + pubkey)
      if (memberHiddenByRemoved(removedAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
      if (memberHiddenByLeft(leftAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
      if (memberHiddenByHide(hiddenAtByPubkey.get(pubkey), memberRow?.value?.joinedAt)) continue
    }
    presence[pubkey] = value
  }
  const places = []
  for await (const { value } of view.createReadStream({ gt: 'place:', lt: 'place:~' })) {
    if (isLivePlace(value)) places.push({ ...value, name: shownText(value.name) })
  }
  // Most recent 50 transitions, newest first. Reverse-stream the
  // ts-prefixed keys so we don't have to load the whole range. We don't
  // filter transitions by `left:` — they're historical events; hiding
  // them after the fact would rewrite history (proposal §2).
  const transitions = []
  for await (const { value } of view.createReadStream({
    gt: 'transition:', lt: 'transition:~', reverse: true, limit: 50,
  })) {
    if (value && !transitionIsExpired(value, Date.now())) transitions.push(value)
  }
  // Owner-signed migration nudges (proposal 2026-06-17 slice 3). Each record
  // carries the new circle's invite; the member-side UI shows a "your group
  // moved" prompt for any circle the local device does NOT already hold (it
  // filters by newCircleId against circles:list). Newest first.
  // Not on a device that was removed.
  const supersedes = []
  const weWereRemoved = await isRemoved(view, b4a.toString(_identity.publicKey, 'hex'))
  for await (const { value } of view.createReadStream({ gt: 'supersede:', lt: 'supersede:~' })) {
    // A row with envelopes needs no tap (src/moves.js).
    if (!weWereRemoved && value && !value.sealed && typeof value.newCircleId === 'string' && typeof value.invite === 'string') {
      supersedes.push({
        newCircleId: value.newCircleId,
        name: shownText(value.name),
        invite: value.invite,
        postedAt: typeof value.postedAt === 'number' ? value.postedAt : 0,
      })
    }
  }
  supersedes.sort((a, b) => b.postedAt - a.postedAt)
  // Active watch-only desktops (proposal 2026-10-18-watch-only-client), for
  // the Watching section. Kept apart from `members`. Oldest first.
  const watcherRemovedAt = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'watcherRemoved:', lt: 'watcherRemoved:~' })) {
    if (typeof value?.ts === 'number') watcherRemovedAt.set(key.slice('watcherRemoved:'.length), value.ts)
  }
  const watchers = []
  for await (const { key, value } of view.createReadStream({ gt: 'watcher:', lt: 'watcher:~' })) {
    const pubkey = key.slice('watcher:'.length)
    if (!watcherActive(value?.ts, watcherRemovedAt.get(pubkey))) continue
    watchers.push({ pubkey, label: shownText(value.label), addedBy: value.addedBy, ts: value.ts })
  }
  watchers.sort((a, b) => a.ts - b.ts)
  const result = {
    someoneRemoved: await someoneWasRemoved(view),
    circle: circleRow?.value ? { ...circleRow.value, name: shownText(circleRow.value.name) } : null,
    members,
    lastSeen,
    presence,
    places,
    transitions,
    supersedes,
    watchers,
  }
  // Only cache when no mutation raced our scans; if the gen moved, return this
  // result for the current call but leave the cache empty so the next poll
  // rebuilds from the post-mutation view.
  if ((_viewGen.get(circleId) || 0) === genAtStart) {
    _viewSnapshotCache.set(circleId, { base, gen: genAtStart, view: result })
  }
  return result
}

async function snapshotCircle (circleId, base) {
  // No base.update() here. On a cold boot Autobase's update() blocks
  // until Hyperswarm peer discovery flushes -- 40+ seconds when a
  // circle's members are offline (confirmed on-device 2026-05-22 via the
  // snapshot:slow trace). circles:getAll polls this every ~3s, so a
  // blocking update froze the whole circle list and map. The view core
  // is already on disk and Autobase auto-applies replicated data into
  // it, so reading it directly returns last-known state instantly and
  // the re-poll converges as the swarm warms up. The in-flight update()
  // also serialized base.append() behind it on the same base, delaying
  // the device's own location writes -- dropping it frees that too.
  // circle:join / circle:create keep their own explicit update() where
  // a synchronous wait is genuinely required.
  const v = await readCircleView(circleId, base)
  // Overlay last-known core tips then ephemeral live positions (proposal
  // 2026-06-04 phase 1, precedence live > core > view). mergeLiveLastSeen is
  // freshest-ts-wins, so composing it twice (view←core, then ←live) yields the
  // freshest of the three. Restricted to visible members so a stale entry for a
  // left/removed member (already filtered out of `members`) can't reappear.
  const allowedMemberKeys = new Set(v.members.map((m) => m.value?.pubkey).filter(Boolean))
  // Re-check on each poll until a member has added us, in case the apply that
  // brought our row in was read too early.
  if (_watchMode && _watchStatus.get(circleId) !== 'active') refreshWatchStatus(circleId).catch(() => {})
  // Kick a background refresh of peers' last-known cores; the result lands in
  // the cache for a later poll (slice 2a). Non-blocking — never awaited here.
  refreshPeerLastKnown(circleId).catch(() => {})
  const withCore = mergeLiveLastSeen(v.lastSeen, _lastKnownCache.get(circleId), allowedMemberKeys)
  let mergedLastSeen = mergeLiveLastSeen(withCore, _liveLastSeen.get(circleId), allowedMemberKeys)
  // Someone whose phone still has the old keys: what they last sent there.
  const presence = { ...v.presence }
  const notHere = new Set()
  for (const [oldId, people] of _moves.awayFrom(circleId)) {
    const old = await readCircleView(oldId, _oldBases.get(oldId))
    const away = new Set([...people].filter((p) => allowedMemberKeys.has(p)))
    refreshPeerLastKnown(oldId).catch(() => {})
    mergedLastSeen = mergeLiveLastSeen(mergedLastSeen, new Map(Object.entries(old.lastSeen)), away)
    mergedLastSeen = mergeLiveLastSeen(mergedLastSeen, _lastKnownCache.get(oldId), away)
    for (const p of away) {
      notHere.add(p)
      if (old.presence[p]?.setAt > (presence[p]?.setAt ?? 0)) presence[p] = old.presence[p]
    }
  }
  return {
    circle: v.circle,
    members: v.members,
    lastSeen: mergedLastSeen,
    presence,
    // New keys (src/moves.js): being changed now, changed without us, and who
    // has not switched yet.
    changingKeys: _moves.frozen(circleId),
    leftBehind: _moves.behind(circleId),
    someoneRemoved: v.someoneRemoved,
    notHere: [...notHere],
    places: v.places,
    transitions: v.transitions,
    supersedes: v.supersedes,
    watchers: v.watchers,
    // Watch mode only: whether a member has added this desktop yet.
    watchStatus: _watchMode ? (_watchStatus.get(circleId) || 'pending') : undefined,
    writable: base.writable,
    writers: base.writers ? base.writers.length : null,
    // True once an append to this circle timed out (wedged local Autobase);
    // the UI offers a "repair" action that calls circle:repair. Cleared by a
    // successful repair (proposal 2026-06-03-autobase-append-hang).
    needsRepair: _degradedCircles.has(circleId),
    // True while a circle:repair is in flight (rebuilt, still re-syncing /
    // awaiting writer re-admission). Drives the indeterminate "Repairing…"
    // indicator; supersedes needsRepair in the UI.
    repairing: _repairingCircles.has(circleId),
    // True when the rebuild was staged because the in-app remount hung: the
    // old base is still mounted and the rebuild is retried on the next
    // foreground. The UI shows "reopen the app to finish".
    repairStaged: _repairStaged.has(circleId),
    // True once the rebuild has lost the mount race REPAIR_MAX_ATTEMPTS times:
    // it isn't going to converge, so the UI stops promising a repair and offers
    // leave + rejoin instead (proposal 2026-07-16).
    repairEscalated: _repairEscalated.has(circleId),
  }
}

async function readProfileDisplayName (fallbackPubkey) {
  const row = await _localDb.get('profile')
  const dn = row?.value?.displayName
  if (typeof dn === 'string' && dn.length > 0) return dn
  return fallbackPubkey.slice(0, 8)
}

async function readProfileForMemberRow (fallbackPubkey) {
  const row = await _localDb.get('profile')
  const dn = row?.value?.displayName
  const av = row?.value?.avatar
  return {
    displayName: (typeof dn === 'string' && dn.length > 0) ? dn : fallbackPubkey.slice(0, 8),
    avatar: (typeof av === 'string' && av.length > 0) ? av : null,
  }
}

function joinCircleTopic (circleId, circleKey) {
  if (!_swarm) return null
  const topic = topicForCircleKey(circleKey)
  const topicHex = b4a.toString(topic, 'hex')
  if (_topicToCircle.has(topicHex)) return null
  _topicToCircle.set(topicHex, circleId)
  if (!_circlePeers.has(circleId)) _circlePeers.set(circleId, new Set())
  const discovery = _swarm.join(topic, { server: true, client: true })
  // The join's single lookup can run before the inviter's announce lands,
  // and Hyperswarm then waits 10 minutes to look again. Look again a few
  // times until the circle has a peer. Covers create, join and boot rejoin.
  _lookAgain.start(circleId, topic)
  return discovery
}

// Undo a joinCircleTopic done during a join that's being rolled back. Only
// leaves the topic + drops its mapping if THIS circle owns the mapping. If the
// topic is mapped to a different circle (e.g. a franken invite for a circle we
// are already in - same circleKey, so joinCircleTopic no-op'd), leaving would
// disconnect the legit membership. Proposal 2026-06-11 follow-up.
function rollbackJoinTopic (circleId, circleKey) {
  try {
    const topic = topicForCircleKey(circleKey)
    const topicHex = b4a.toString(topic, 'hex')
    if (_topicToCircle.get(topicHex) === circleId) {
      _topicToCircle.delete(topicHex)
      _lookAgain.stop(circleId)
      _swarm?.leave(topic)
    }
  } catch {}
}

// Local teardown for a circle (proposal amendment 2026-05-07): leave the
// swarm topic, close the autobase, drop in-memory geofence + peer state,
// remove the local `circles:joined` record, erase the circle's logs. Used by both `circle:delete`
// (owner) and `circle:leave` (member) after the on-wire write has been
// appended. Idempotent: repeated
// calls on an already-cleaned-up circle are no-ops.
async function tearDownCircleLocally (circleId) {
  await _moves.drop(circleId)
  // Leave finished (or circle otherwise gone): drop the resurrection
  // guard so a later rejoin of the same circleId can publish a member
  // row again. Harmless no-op for teardown paths that never set it.
  _leavingCircles.delete(circleId)
  _lookAgain.stop(circleId)
  const record = await _localDb.get('circles:joined:' + circleId).catch(() => null)
  if (record?.value?.circleKey && _swarm) {
    try {
      const topic = topicForCircleKey(record.value.circleKey)
      const topicHex = b4a.toString(topic, 'hex')
      _topicToCircle.delete(topicHex)
      const discovery = _swarm.leave(topic)
      if (discovery && typeof discovery.flushed === 'function') {
        try { await discovery.flushed() } catch {}
      }
    } catch (e) { console.warn('[bare] swarm leave failed', e?.message) }
  }
  const base = _circleBases.get(circleId) ?? _oldBases.get(circleId)
  const all = await circleLogs(circleId, record?.value, base)
  const kept = _goodbyes.kept(circleId)
  if (kept && record?.value && !all.includes(kept)) await _goodbyes.shared(circleId)
  const logs = all.filter((log) => log !== kept)
  if (base) {
    try { await base.close() } catch (e) { console.warn('[bare] base close failed', e?.message) }
    _circleBases.delete(circleId)
    _oldBases.delete(circleId)
  }
  _quietCircles.delete(circleId)
  _circlePeers.delete(circleId)
  // Close the per-circle pair/admission/live Protomux channels on every
  // active connection, then drop their registry entries. Without this an
  // immediate rejoin in the same session can't recreate them (Protomux
  // refuses a duplicate protocol+id) and they stay bound to the base we're
  // about to close -- breaking writer re-admission and live presence on
  // the rejoined circle (the warm leave->rejoin "join did nothing" path).
  closeCircleChannels(circleId)
  for (const perConn of _memberAdmissionChannels.values()) perConn.delete(circleId)
  // Drop ephemeral live state for the circle (proposal 2026-06-04 phase 1).
  _liveLastSeen.delete(circleId)
  liveChannelDropCircle(circleId)
  invalidateCircleView(circleId)
  // Close + drop per-member last-known cores for the circle (slice 2a).
  const selfCore = _lastKnownSelfCores.get(circleId)
  if (selfCore) {
    try { await selfCore.close() } catch (e) { console.warn('[bare] self last-known close failed', e?.message) }
    _lastKnownSelfCores.delete(circleId)
  }
  const peerCores = _lastKnownPeerCores.get(circleId)
  if (peerCores) {
    for (const c of peerCores.values()) {
      try { await c.close() } catch (e) { console.warn('[bare] peer last-known close failed', e?.message) }
    }
    _lastKnownPeerCores.delete(circleId)
  }
  _lastKnownCache.delete(circleId)
  _circleEncKeys.delete(circleId)
  _lastKnownAnnounced.delete(circleId)
  _firstLastKnownWriteMarked.delete(circleId)
  _firstPeerLastKnownMarked.delete(circleId)
  _lastSeenCutoverCircles.delete(circleId)
  _lastSeenCutoverChecked.delete(circleId)
  _cutoverBlockedMarked.delete(circleId)
  _lastSentLastknownSig.delete(circleId)
  _lastSentWriterSig.delete(circleId)
  for (const key of Array.from(_circlePlaces.keys())) {
    if (key.startsWith(circleId + '|')) _circlePlaces.delete(key)
  }
  for (const key of Array.from(_lastAppendedKind.keys())) {
    if (key.startsWith(circleId + '|')) _lastAppendedKind.delete(key)
  }
  for (const key of Array.from(_pendingTransitions.keys())) {
    if (key.startsWith(circleId + '|')) _pendingTransitions.delete(key)
  }
  _regionsPushedForWriter.delete(circleId)
  _liveRecipients.delete(circleId)
  _watchStatus.delete(circleId)
  schedulePushRegionsToShell()
  const staleGeoKeys = []
  try {
    for await (const { key } of _localDb.createReadStream({ gt: 'geofence:' + circleId + ':', lt: 'geofence:' + circleId + ':~' })) {
      staleGeoKeys.push(key)
    }
    for (const k of staleGeoKeys) await _localDb.del(k).catch(() => {})
  } catch {}
  // Clear per-circle sharing state so a fresh re-join starts on the
  // default (enabled) and any pending auto-resume timer doesn't fire
  // against a torn-down base.
  const sharingEntry = _circleSharing.get(circleId)
  if (sharingEntry?.expiryTimer) clearTimeout(sharingEntry.expiryTimer)
  _circleSharing.delete(circleId)
  await _localDb.del('sharing:' + circleId).catch(() => {})
  await _localDb.del('trips:sharing:' + circleId).catch(() => {})
  await _localDb.del('pauses:' + circleId).catch(() => {})
  await _localDb.del('invites:mine:' + circleId).catch(() => {})
  await forgetSignedMembers(circleId)
  await _localDb.del('lastknownSelfName:' + circleId).catch(() => {})
  // Saved first, so the next start finishes it if the app stops halfway.
  if (logs.length) await _localDb.put('erase:' + circleId, logs)
  await _localDb.del('circles:joined:' + circleId).catch(() => {})
  await eraseLeftCircle(circleId, logs)
}

// Leave or delete, once the row that says so is in our log. waitFor: src/goodbyes.js.
async function sayGoodbye (circleId, base, waitFor) {
  const { circleKey } = (await _localDb.get('circles:joined:' + circleId)).value
  await _goodbyes.keep(circleId, { key: b4a.toString(base.local.key, 'hex'), length: base.local.length, circleKey, waitFor })
}

// Not joinCircleTopic: this circle is gone for the rest of the app.
function joinForGoodbye (circleId, circleKey) {
  const topic = topicForCircleKey(circleKey)
  if (_topicToCircle.has(b4a.toString(topic, 'hex'))) return
  _swarm.join(topic, { server: true, client: true })
  _lookAgain.start(circleId, topic)
}

async function leaveAfterGoodbye (circleId, circleKey) {
  const topic = topicForCircleKey(circleKey)
  if (_topicToCircle.has(b4a.toString(topic, 'hex'))) return
  _lookAgain.stop(circleId)
  await _swarm.leave(topic).catch(() => {})
}

async function eraseGoodbye (circleId, log) {
  const logs = (await _localDb.get('erase:' + circleId))?.value ?? []
  if (log) logs.push(log)
  if (logs.length) await _localDb.put('erase:' + circleId, logs)
  await _localDb.del(LEAVING + circleId)
  await eraseLeftCircle(circleId, logs)
}

// The logs this phone keeps of a circle. None if another joined circle uses the
// same Autobase, which must keep its logs.
async function circleLogs (circleId, record, base) {
  if (!record?.bootstrap) return []
  for await (const { value } of _localDb.createReadStream({ gt: 'circles:joined:', lt: 'circles:joined:~' })) {
    if (value?.circleId !== circleId && value?.bootstrap === record.bootstrap) return []
  }
  // Bounded, as a damaged circle can hang a read. The keys read by then count.
  const keys = [...(_lastKnownPeerCores.get(circleId)?.values() ?? [])].map((c) => c.key)
  if (base) {
    await withTimeout((async () => {
      for await (const { key } of base.system.list()) keys.push(key)
      for await (const { value } of base.view.createReadStream({ gt: 'lastknownCore:', lt: 'lastknownCore:~' })) {
        if (isWriterKey(value?.coreKey)) keys.push(value.coreKey)
      }
    })(), READ_TIMEOUT_MS)
  }
  const { value: logs, error } = await withTimeout(findCircleLogs(_store, {
    bootstrap: record.bootstrap,
    encryptionKey: record.encryptionKey,
    keys: [...keys],
    namespaces: [circleNamespaceKey(circleId, record.rebuildGen), 'lastknown:' + circleId],
  }), READ_TIMEOUT_MS)
  // All or nothing: a circle with half of its logs cannot be joined again.
  if (!logs) mark('circle:erase:skipped', { circleId: circleId.slice(0, 8), err: error?.message ?? 'timeout' })
  return logs ?? []
}

// The `erase:` row goes once every log is gone. Until then circle:join refuses
// this circle, and the next start tries again.
async function eraseLeftCircle (circleId, logs) {
  if (!logs.length) return
  const work = eraseLogs(_store, logs).then(async (erased) => {
    await _localDb.del('erase:' + circleId)
    mark('circle:erased', { circleId: circleId.slice(0, 8), erased })
    compactStore('circle-erased')
  })
  const { error, timedOut } = await withTimeout(work, READ_TIMEOUT_MS)
  if (error || timedOut) mark('circle:erase:unfinished', { circleId: circleId.slice(0, 8), err: error?.message ?? 'timeout' })
}

// Autobase hooks. The view is a Hyperbee on a sub-core named 'view'; apply
// routes ops by record kind (proposal §4). For 6D scope, only `circle` and
// `member:*` are handled; addWriter and other kinds land in subsequent slices.
function openCircleView (store) {
  return new Hyperbee(store.get('view'), {
    keyEncoding: 'utf-8',
    valueEncoding: 'json',
  })
}

// FIFO-on-overflow bound for the member notify dedup sets: when full,
// drop the oldest half. Cheap and keeps memory flat over long sessions
// -- same eviction the transition / peer-trip emits inline.
function rememberEmitted (set, key, max) {
  if (set.size >= max) {
    const arr = [...set]
    set.clear()
    for (let i = arr.length >> 1; i < arr.length; i++) set.add(arr[i])
  }
  set.add(key)
}

// Our own identity + the joinedAt on our member row in this circle's
// view. Used to anchor join/leave notifications to events that post-
// date our own arrival: a brand-new circle's owner row carries a fresh
// joinedAt too, and without this anchor the peer who actually just
// joined would be told the owner "joined". Returns nulls when we have
// no identity yet or no member row (e.g. a read-only observer) -- the
// callers fall back to the freshness gate alone in that case.
async function memberSelfAnchor (view) {
  const ourKeyHex = _identity && b4a.toString(_identity.publicKey, 'hex')
  if (!ourKeyHex) return { ourKeyHex: null, joinedAt: null }
  const row = await view.get('member:' + ourKeyHex)
  return { ourKeyHex, joinedAt: typeof row?.value?.joinedAt === 'number' ? row.value.joinedAt : null }
}

// Emit member:joined so the shell can post an OS notification. Gated by:
// self-suppression, the freshness window, the post-dates-our-join anchor,
// per-(circle,pubkey,joinedAt) in-session dedup, and a circle-deleted
// check. memberValue is the stored member: row.
// Tell the UI a watcher was added, so it can notify every member (proposal
// 2026-10-18-watch-only-client). Same freshness and dedup gates as
// emitMemberJoined. The apply rule only gets here for a row newer than the
// one we held, so a re-apply of the same row doesn't reach it.
async function emitWatcherAdded (view, circleId, row) {
  try {
    if (!circleId || typeof row?.ts !== 'number' || typeof row.pubkey !== 'string') return
    if (Date.now() - row.ts > MEMBER_NOTIF_FRESHNESS_MS) return
    const removedTs = (await view.get('watcherRemoved:' + row.pubkey))?.value?.ts
    if (!watcherActive(row.ts, removedTs)) return
    const dedupKey = 'watcher:' + circleId + ':' + row.pubkey + ':' + row.ts
    if (_emittedMemberJoinKeys.has(dedupKey)) return
    rememberEmitted(_emittedMemberJoinKeys, dedupKey, _EMITTED_MEMBER_MAX)
    const circleRow = await view.get('circle')
    if (circleRow?.value?.deleted) return
    send({ event: 'watcher:added', data: {
      circleId,
      pubkey: row.pubkey,
      label: row.label,
      addedBy: row.addedBy,
      circleName: shownText(circleRow?.value?.name) || 'Circle',
    }})
  } catch {}
}

async function emitMemberJoined (view, circleId, memberValue, priorValue) {
  try {
    const joinedAt = memberValue && memberValue.joinedAt
    const pubkey = memberValue && memberValue.pubkey
    if (!circleId || typeof joinedAt !== 'number' || typeof pubkey !== 'string') return
    if (Date.now() - joinedAt > MEMBER_NOTIF_FRESHNESS_MS) return
    // A hidden member showing themselves again never left (proposal
    // 2026-10-06), so it is not a join.
    if (memberValue.rejoin === 'unhide') return
    // Only a genuinely new member row notifies. If we already held a row
    // for this pubkey with the same-or-newer joinedAt, this is an autobase
    // re-apply (indexer reorg) or a profile edit (joinedAt preserved) --
    // not a join. View-backed, so it holds even on a fresh session with an
    // empty dedup set, unlike the in-session set alone.
    if (priorValue && typeof priorValue.joinedAt === 'number' && priorValue.joinedAt >= joinedAt) return
    // Two phones let the same person in at the same moment: one notice.
    if (memberValue.addedBy && priorValue && joinedAt - priorValue.joinedAt < 60000) return
    const { ourKeyHex, joinedAt: ourJoinedAt } = await memberSelfAnchor(view)
    if (pubkey === ourKeyHex) return
    if (typeof ourJoinedAt === 'number' && joinedAt <= ourJoinedAt) return
    const dedupKey = circleId + ':' + pubkey + ':' + joinedAt
    if (_emittedMemberJoinKeys.has(dedupKey)) return
    rememberEmitted(_emittedMemberJoinKeys, dedupKey, _EMITTED_MEMBER_MAX)
    const circleRow = await view.get('circle')
    if (circleRow?.value?.deleted) return
    const displayName = shownText(memberValue.displayName) || pubkey.slice(0, 8)
    send({ event: 'member:joined', data: {
      circleId,
      pubkey,
      displayName,
      circleName: shownText(circleRow?.value?.name) || 'Circle',
    }})
  } catch (e) { console.warn('[bare] member:joined emit failed', e?.message) }
}

// Emit member:left for a voluntary `left:` or owner `removed:` tombstone.
// Same gates as the join path; leftTs is the tombstone's leftAt (left:)
// or ts (removed:). The leaver themselves is suppressed -- they already
// get circle:removed-self / their own teardown. displayName is read off
// the still-present member: row (tombstones hide the member at snapshot
// time, they don't delete the row).
async function emitMemberLeft (view, circleId, pubkey, leftTs) {
  try {
    if (!circleId || typeof pubkey !== 'string' || typeof leftTs !== 'number') return
    if (Date.now() - leftTs > MEMBER_NOTIF_FRESHNESS_MS) return
    const { ourKeyHex, joinedAt: ourJoinedAt } = await memberSelfAnchor(view)
    if (pubkey === ourKeyHex) return
    if (typeof ourJoinedAt === 'number' && leftTs <= ourJoinedAt) return
    const dedupKey = circleId + ':' + pubkey + ':' + leftTs
    if (_emittedMemberLeaveKeys.has(dedupKey)) return
    rememberEmitted(_emittedMemberLeaveKeys, dedupKey, _EMITTED_MEMBER_MAX)
    const circleRow = await view.get('circle')
    if (circleRow?.value?.deleted) return
    const memberRow = await view.get('member:' + pubkey)
    const displayName = shownText(memberRow?.value?.displayName) || pubkey.slice(0, 8)
    send({ event: 'member:left', data: {
      circleId,
      pubkey,
      displayName,
      circleName: shownText(circleRow?.value?.name) || 'Circle',
    }})
  } catch (e) { console.warn('[bare] member:left emit failed', e?.message) }
}

// A joined circle without what src/moves.js keeps in it for this phone.
function withoutMove ({ followed, ignored, moving, movedFrom, carry, removeToo, removed, copied, ...record }) {
  return record
}

// What goes in an account backup: identity, profile and every joined circle.
async function readAccountForBackup () {
  const circles = []
  for await (const { value } of _localDb.createReadStream({ gt: 'circles:joined:', lt: 'circles:joined:~' })) {
    if (value && value.circleId && !value.movedTo) circles.push(withoutMove(value))
  }
  const profile = (await _localDb.get('profile'))?.value || null
  return {
    identity: { publicKey: b4a.toString(_identity.publicKey, 'hex'), secretKey: b4a.toString(_identity.secretKey, 'hex') },
    profile,
    circles,
  }
}

// Current co-owners of a circle, read from its view (proposal
// 2026-10-06-owner-continuity). Read at apply time, so authority follows the
// linearized order.
async function readCoowners (view) {
  const rows = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'coowner:', lt: 'coowner:~' })) {
    rows.set(key.slice('coowner:'.length), value)
  }
  return activeCoowners(rows)
}

// Our standing in a circle for owner actions (proposal
// 2026-10-06-owner-continuity). viaBootstrap is the phone that created the
// circle, which old peers still trust. Anyone else authorized (the owner
// identity elsewhere, or a co-owner) may act only once every visible member
// can apply identity-signed owner rows (`ready`).
async function ownerStanding (circleId, base) {
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const circle = (await base.view.get('circle'))?.value || null
  const coowners = await readCoowners(base.view)
  // In a circle with new keys, having made the copy gives no rights, and only
  // versions that know the owner rules can be in it.
  const newRules = !!(await base.view.get(RULES_KEY))
  const viaBootstrap = !newRules && !!(base.local && b4a.equals(base.local.key, base.key))
  const authorized = isAuthorized(ourKey, { ownerKey: circle?.ownerKey, coowners })
  const { members } = await readCircleView(circleId, base)
  const { ready, waitingOn } = newRules ? { ready: true, waitingOn: [] } : circleOwnerV2Ready(members)
  return {
    circle,
    changing: _moves.frozen(circleId),
    ourKey,
    coowners,
    viaBootstrap,
    isOwner: !!circle && circle.ownerKey === ourKey,
    isCoowner: coowners.has(ourKey),
    ready,
    waitingOn,
    canManage: viaBootstrap || (authorized && ready),
  }
}

// Bounded, UI-shaped standing for circles:getAll. A degraded circle's view
// reads stall, so skip it rather than hang the poll.
async function readOwnerStandingForUi (circleId, base) {
  if (_degradedCircles.has(circleId)) return null
  const { value: st, timedOut } = await withTimeout(ownerStanding(circleId, base), READ_TIMEOUT_MS)
  if (timedOut || !st) return null
  return {
    isOwner: st.isOwner,
    isCoowner: st.isCoowner,
    canManage: st.canManage,
    ready: st.ready,
    waitingOn: st.waitingOn,
    coowners: Array.from(st.coowners),
  }
}

// Throws the user-facing reason when we may not act as an owner here.
function assertCanManage (standing, verb) {
  if (standing.changing) throw new Error('This circle is getting new keys. Please try again in a moment.')
  if (standing.canManage) return
  if (!standing.isOwner && !standing.isCoowner) throw new Error('only the owner or a co-owner can ' + verb + ' this circle')
  throw new Error('everyone in this circle needs the latest PearCircle first (waiting on ' + standing.waitingOn.join(', ') + ')')
}

// A `circle` row written by this version: signed by our identity with a fresh
// updatedAt, so receivers can check who wrote it and ignore an older copy
// replayed later. Old peers ignore the extra fields.
function signCircleRow (value) {
  const { sig: _s, by: _b, updatedAt: _u, ...rest } = value
  return signValue({ ...rest, by: b4a.toString(_identity.publicKey, 'hex'), updatedAt: Date.now() }, _identity.secretKey)
}

async function applyCircleNodes (nodes, view, base, ownId) {
  const circleId = _quietCircles.has(ownId) ? null : ownId
  // The circle a notice about this person names. Someone who still has the old
  // keys is only heard of in the old circle.
  const noticeIn = (pubkey) => circleId ?? _moves?.noticeFor(ownId, pubkey) ?? null
  const creatorHex = b4a.toString(base.key, 'hex')
  // A circle with new keys begins with a copy (src/lib/moveRows.js). After that,
  // having made the copy gives no rights.
  let rules = (await view.get(RULES_KEY))?.value ?? null
  let bootstrapHex = rules ? null : creatorHex
  let weJustBecameWritable = false
  const shown = peopleOf(() => view, ownId, { dated: false }) // names for notices
  for (const node of nodes) {
    const op = node.value
    if (!op || typeof op.type !== 'string') continue

    if (op.type === 'addWriter') {
      if (!isWriterKey(op.pubkey)) { console.warn('[bare] skipped a damaged entry'); continue }
      await base.addWriter(b4a.from(op.pubkey, 'hex'))
      // Detect "we just became a writer" so we can auto-append our
      // member row outside the apply pass. base.local.key is our local
      // writer-core key on this autobase.
      const ourLocalKey = base.local && b4a.toString(base.local.key, 'hex')
      if (ourLocalKey === op.pubkey) weJustBecameWritable = true
      continue
    }

    if (op.type === 'put' && typeof op.key === 'string') {
      const byCreator = b4a.toString(node.from.key, 'hex') === creatorHex
      if (byCreator && !rules && op.key === 'circle' && op.value?.rules === 2 && !(await view.get('circle'))) {
        rules = { v: 2, founding: true }
        bootstrapHex = null
        await view.put(RULES_KEY, rules)
        await view.put('circle', op.value)
        continue
      }
      if (byCreator && rules?.founding) {
        if (op.key === 'circle') {
          rules = { v: 2 }
          await view.put(RULES_KEY, rules)
          await view.put('circle', op.value)
        } else if (copiedRowOk(op.key, op.value)) await view.put(op.key, op.key.startsWith('member:') ? plainMember(op.value) : op.value)
        continue
      }
      // `circle`: owner-write only — bootstrap writer authored or ignored.
      // The optional `deleted: true, deletedAt` shape (proposal amendment
      // 2026-05-07) is the owner's tear-down tombstone. We pass it through
      // unchanged; consumers (snapshot helpers, circles:list, circle:join)
      // are responsible for filtering. Emit `circle:deleted` once the
      // deleted state lands so the shell can show a one-time notice and
      // clean up local state.
      if (op.key === 'circle') {
        const fromHex = b4a.toString(node.from.key, 'hex')
        // Bootstrap-authored, or signed by the owner identity or a co-owner
        // (proposal 2026-10-06-owner-continuity).
        const existingCircle = (await view.get('circle'))?.value
        if (fromHex !== bootstrapHex) {
          const accepted = shouldAcceptCircleRow({
            fromHex, bootstrapHex, incoming: op.value, existing: existingCircle,
            coowners: await readCoowners(view), now: Date.now(),
            futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: verifyValueWithSigner,
          })
          mark('owner:circle-row', { accepted, by: shownText(op.value?.by, 8) })
          if (!accepted) continue
        }
        const wasDeleted = !!existingCircle?.deleted
        await view.put('circle', op.value)
        // Suppress the event when this device originated the write — the
        // owner's own `circle:delete` IPC already runs the teardown, so
        // they don't need a "deleted by its owner" notification about
        // themselves. base.local.key is our writer-core key on this
        // autobase; for the owner it equals bootstrapHex, for peers it
        // doesn't.
        const ourLocalKey = base.local && b4a.toString(base.local.key, 'hex')
        const isOurOwnWrite = ourLocalKey && ourLocalKey === fromHex
        if (circleId && op.value?.deleted && !wasDeleted && !isOurOwnWrite) {
          try {
            send({ event: 'circle:deleted', data: {
              circleId,
              circleName: shownText(op.value?.name) || 'Circle',
              deletedAt: typeof op.value?.deletedAt === 'number' ? op.value.deletedAt : Date.now(),
            }})
          } catch (e) { console.warn('[bare] circle:deleted emit failed', e?.message) }
        }
        continue
      }
      // `left:{pubkey}` (proposal amendment 2026-05-07): voluntary-leave
      // tombstone. Self-write only — signature must verify against the
      // value's pubkey, and the key segment must match. Filter rule lives
      // in the snapshot helpers: a member is hidden when
      // left.leftAt > member.joinedAt. Rejoin works without any explicit
      // unset because the new member-row's joinedAt beats the older leftAt.
      if (op.key.startsWith('left:')) {
        const incoming = op.value
        if (!verifyValue(incoming)) continue
        if (typeof incoming.leftAt !== 'number') continue
        if (incoming.leftAt > Date.now() + FUTURE_TS_TOLERANCE_MS) continue
        const keyPubkey = op.key.slice('left:'.length)
        if (keyPubkey !== incoming.pubkey) continue
        await view.put(op.key, incoming)
        await emitMemberLeft(shown, circleId, keyPubkey, incoming.leftAt)
        continue
      }
      // `removed:{pubkey}` (proposal 2026-05-03 §3): owner-only kick
      // tombstone, gated by shouldAcceptRemovedRow (bootstrap-writer
      // authored, well-formed, key matches value), LWW on `ts`. Removal
      // is NOT permanent: snapshotCircle hides the member only while
      // removed.ts beats their member-row joinedAt, so a fresh rejoin
      // overrides it -- same rule as the `left:` tombstone. If the
      // tombstone names our own identity AND post-dates our current join
      // we emit circle:removed-self so the shell shows a notice and
      // tears the circle down; gating on the local circles:joined
      // joinedAt stops a stale removed: row from bouncing us again after
      // we have rejoined.
      if (op.key.startsWith('removed:')) {
        const fromHex = b4a.toString(node.from.key, 'hex')
        const keyPubkey = op.key.slice('removed:'.length)
        if (fromHex !== bootstrapHex) {
          // Signed by the owner identity or a co-owner (proposal 2026-10-06-owner-continuity).
          const accepted = shouldAcceptSignedRemovedRow({
            fromHex, bootstrapHex, keyPubkey, value: op.value,
            ownerKey: (await view.get('circle'))?.value?.ownerKey,
            coowners: await readCoowners(view), now: Date.now(),
            futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: verifyValueWithSigner,
          })
          mark('owner:removed-row', { accepted, by: shownText(op.value?.removedBy, 8) })
          if (!accepted) continue
        } else if (!shouldAcceptRemovedRow({ fromHex, bootstrapHex, keyPubkey, value: op.value })) continue
        const existingRemoved = (await view.get(op.key))?.value
        if (existingRemoved && typeof existingRemoved.ts === 'number' &&
            typeof op.value?.ts === 'number' && op.value.ts <= existingRemoved.ts) continue
        await view.put(op.key, op.value)
        // Other members see "X left Family". emitMemberLeft self-
        // suppresses, so the removed member gets only circle:removed-self
        // below, not a "you left" notification about themselves.
        await emitMemberLeft(shown, circleId, keyPubkey, op.value?.ts)
        if (circleId && typeof op.value?.ts === 'number') {
          const ourKeyHex = _identity && b4a.toString(_identity.publicKey, 'hex')
          if (ourKeyHex && keyPubkey === ourKeyHex) {
            try {
              const joinedRec = await _localDb.get('circles:joined:' + circleId).catch(() => null)
              const localJoinedAt = joinedRec?.value?.joinedAt
              if (typeof localJoinedAt === 'number' && op.value.ts > localJoinedAt) {
                const circleRow = await view.get('circle')
                send({ event: 'circle:removed-self', data: {
                  circleId,
                  circleName: shownText(circleRow?.value?.name) || 'Circle',
                }})
              }
            } catch (e) { console.warn('[bare] circle:removed-self emit failed', e?.message) }
          }
        }
        continue
      }
      // `hidden:{pubkey}` (proposal 2026-10-06-hide-inactive-member): any
      // member hides an inactive member from the list for everyone. Signed by
      // `hiddenBy`, LWW on `ts`, silent. Hides only while ts beats the member
      // row's joinedAt, and a live member rewrites that row to show again.
      if (op.key.startsWith('hidden:')) {
        const incoming = op.value
        const keyPubkey = op.key.slice('hidden:'.length)
        if (!shouldAcceptHiddenRow({ keyPubkey, value: incoming, futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: (v) => verifyValueWithSigner(v, 'hiddenBy') })) continue
        const existingHidden = (await view.get(op.key))?.value
        if (existingHidden && typeof existingHidden.ts === 'number' && incoming.ts <= existingHidden.ts) continue
        await view.put(op.key, incoming)
        continue
      }
      // `watcher:{pubkey}` / `watcherRemoved:{pubkey}` (proposal
      // 2026-10-18-watch-only-client): a member writes these for a watch-only
      // desktop, which is never a writer itself. Signed by `addedBy` /
      // `removedBy`, who must be a member. LWW on `ts` within each key.
      if (op.key.startsWith('watcher:')) {
        const incoming = op.value
        const keyPubkey = op.key.slice('watcher:'.length)
        const addedByIsMember = typeof incoming?.addedBy === 'string' && !!(await view.get('member:' + incoming.addedBy))?.value
        if (!shouldAcceptWatcherRow({ keyPubkey, value: incoming, addedByIsMember, futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: (v) => verifyValueWithSigner(v, 'addedBy') })) continue
        const existing = (await view.get(op.key))?.value
        if (existing && typeof existing.ts === 'number' && incoming.ts <= existing.ts) continue
        await view.put(op.key, incoming)
        await emitWatcherAdded(view, circleId, incoming)
        continue
      }
      if (op.key.startsWith('watcherRemoved:')) {
        const incoming = op.value
        const keyPubkey = op.key.slice('watcherRemoved:'.length)
        const removedByIsMember = typeof incoming?.removedBy === 'string' && !!(await view.get('member:' + incoming.removedBy))?.value
        if (!shouldAcceptWatcherRemovedRow({ keyPubkey, value: incoming, removedByIsMember, futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: (v) => verifyValueWithSigner(v, 'removedBy') })) continue
        const existing = (await view.get(op.key))?.value
        if (existing && typeof existing.ts === 'number' && incoming.ts <= existing.ts) continue
        await view.put(op.key, incoming)
        continue
      }
      // `member:*`: who may write it is in src/lib/memberRows.js. A removed
      // member's rejoin is a fresh member: row with a newer joinedAt; storing
      // it is what overrides the removed: tombstone (see snapshotCircle).
      if (op.key.startsWith('member:')) {
        // Capture the row we had BEFORE this put so emitMemberJoined can
        // tell a genuine (re)join from an autobase re-apply or a profile
        // edit (which re-puts the row with an unchanged joinedAt).
        const priorMember = await shown.get(op.key)
        if (rules) {
          const row = await memberToStore(view, op.key, op.value, ownId)
          if (!row) continue
          await view.put(op.key, row)
        } else {
          rememberSigned(ownId, op.key, (await view.get(op.key))?.value)
          rememberSigned(ownId, op.key, op.value)
          await view.put(op.key, op.value)
        }
        // A fresh member: row whose joinedAt post-dates our own join is a
        // real join (or rejoin -- autoAppendMemberRow rewrites with a new
        // joinedAt to out-date a stale tombstone). emitMemberJoined owns
        // the freshness / dedup / self / new-row gates.
        await emitMemberJoined(shown, circleId, (await shown.get(op.key))?.value, priorMember?.value)
        continue
      }
      // `lastSeen:{pubkey}`: signed by the user-identity in `pubkey`
      // (proposal §5). Reject unsigned, tampered, or future-stamped values.
      // Key suffix must match the signed pubkey so a writer can't impersonate
      // another member's row.
      if (op.key.startsWith('lastSeen:')) {
        const incoming = op.value
        if (!verifyValue(incoming)) continue
        if (typeof incoming.ts !== 'number') continue
        if (incoming.ts > Date.now() + FUTURE_TS_TOLERANCE_MS) continue
        const keyPubkey = op.key.slice('lastSeen:'.length)
        if (keyPubkey !== incoming.pubkey) continue
        await view.put(op.key, incoming)
        if (circleId) observePeerBattery(circleId, incoming).catch(() => {})
        if (circleId && !_firstLastSeenRemoteMarked.has(circleId)) {
          const ourKeyHex = _identity && b4a.toString(_identity.publicKey, 'hex')
          if (ourKeyHex && keyPubkey !== ourKeyHex) {
            _firstLastSeenRemoteMarked.add(circleId)
            mark('lastseen:first-remote', { circleId, from: keyPubkey.slice(0, 8) })
          }
        }
        continue
      }
      // `lastknownCore:{pubkey}` (proposal 2026-06-04-lastseen-ephemeral
      // slice 2a): a one-time announce of the author's per-member last-known
      // Hypercore key, signed by the user-identity in `pubkey`. Peers read it
      // to open + replicate that member's bounded last-known core. Same
      // pubkey-match rule as lastSeen so a writer can't announce a core under
      // another member's key. A negligible low-frequency op (one per member,
      // re-emitted only if the core key changes).
      if (op.key.startsWith('lastknownCore:')) {
        const incoming = op.value
        if (!verifyValue(incoming)) continue
        if (typeof incoming.coreKey !== 'string') continue
        const keyPubkey = op.key.slice('lastknownCore:'.length)
        if (keyPubkey !== incoming.pubkey) continue
        await view.put(op.key, incoming)
        continue
      }
      // `presence:{pubkey}` (proposal §3 / §4): signed by the user-
      // identity in `pubkey`. Same pubkey-match rule as lastSeen — a
      // writer can't flip another member's presence. LWW on `setAt`
      // so a late-replicating older write can't clobber a newer flip.
      if (op.key.startsWith('presence:')) {
        const incoming = op.value
        if (!verifyValue(incoming)) continue
        if (typeof incoming.setAt !== 'number') continue
        if (incoming.setAt > Date.now() + FUTURE_TS_TOLERANCE_MS) continue
        if (incoming.state !== 'visible' && incoming.state !== 'muted') continue
        const keyPubkey = op.key.slice('presence:'.length)
        if (keyPubkey !== incoming.pubkey) continue
        const existing = await view.get(op.key)
        if (existing?.value && typeof existing.value.setAt === 'number') {
          if (incoming.setAt <= existing.value.setAt) continue
        }
        await view.put(op.key, incoming)
        continue
      }
      // `place:{id}`: any current writer; last-write-wins on createdAt
      // collision (proposal §4). Older records dropped silently so a
      // late-replicating node can't clobber a newer rename.
      if (op.key.startsWith('place:')) {
        const incoming = op.value
        if (!incoming || typeof incoming.createdAt !== 'number') continue
        const existing = await view.get(op.key)
        if (existing && existing.value && typeof existing.value.createdAt === 'number') {
          if (incoming.createdAt <= existing.value.createdAt) continue
        }
        if (rules && !(await placeToStore(view, op.key, incoming, existing?.value))) continue
        await view.put(op.key, incoming)
        // Track for in-process geofence checks. circleId comes from the
        // closure captured at autobase creation. A delete tombstone
        // (deleted: true) untracks instead, so the next location:update
        // can't fire transitions against a deleted place.
        if (circleId) {
          if (isLivePlace(incoming)) trackPlace(circleId, incoming)
          else untrackPlace(circleId, op.key.slice('place:'.length))
        }
        continue
      }
      // `transition:{ts}:{pubkey}:{placeId}` (proposal §3 amended 2026-05-04):
      // signed by the user-identity in `pubkey` (proposal §5). Reject unsigned,
      // tampered, or future-stamped values. Each key segment is checked against
      // the corresponding value field so a writer can't impersonate another
      // member or claim a different place than the one they're writing about.
      // Old two-segment keys are silently dropped here; they remain in the
      // view from prior applies but no new ones land.
      if (op.key.startsWith('transition:')) {
        const incoming = op.value
        if (!verifyValue(incoming)) continue
        if (typeof incoming.ts !== 'number') continue
        if (typeof incoming.placeId !== 'string') continue
        if (incoming.ts > Date.now() + FUTURE_TS_TOLERANCE_MS) continue
        const tail = op.key.slice('transition:'.length)
        const firstColon = tail.indexOf(':')
        if (firstColon < 0) continue
        const secondColon = tail.indexOf(':', firstColon + 1)
        if (secondColon < 0) continue // old two-segment key
        const keyPubkey = tail.slice(firstColon + 1, secondColon)
        const keyPlaceId = tail.slice(secondColon + 1)
        if (keyPubkey !== incoming.pubkey) continue
        if (keyPlaceId !== incoming.placeId) continue
        // Retention gate: don't store transitions older than the 90-day
        // window, from a late-syncing peer. transitionIsExpired tolerates
        // malformed ts (keeps them).
        // Expired transitions are always well past TRANSITION_FRESHNESS_MS
        // so no notification would have fired anyway.
        if (transitionIsExpired(incoming, Date.now())) continue
        await view.put(op.key, incoming)
        // Emit transition:applied so the RN shell can fire an OS notification.
        // Skip the emit when we've already fired for this exact op key in
        // this worklet session -- autobase re-applies the same node when
        // the indexer reorganizes (writer-add, fork-merge), and each
        // re-apply would otherwise produce another notification minutes
        // after the first. Resolved displayName + placeName piggyback on
        // the event so the receiver doesn't need to round-trip back to
        // the worklet.
        if (!_emittedTransitionKeys.has(op.key)) {
          if (_emittedTransitionKeys.size >= _EMITTED_TRANSITION_MAX) {
            // FIFO-on-overflow: drop the oldest half. Cheap, bounded.
            const arr = [..._emittedTransitionKeys]
            _emittedTransitionKeys.clear()
            for (let i = arr.length >> 1; i < arr.length; i++) _emittedTransitionKeys.add(arr[i])
          }
          _emittedTransitionKeys.add(op.key)
          // Cross-session freshness gate. The incoming.ts is the
          // signed timestamp at which the geofence crossing happened;
          // historical replays on cold boot carry old values and get
          // filtered here. Non-numeric ts (defensive) is treated as
          // stale.
          const fresh =
            typeof incoming.ts === 'number' &&
            Date.now() - incoming.ts <= TRANSITION_FRESHNESS_MS
          try {
            const shownIn = noticeIn(incoming.pubkey)
            if (fresh && shownIn) {
              const memberRow = await shown.get('member:' + incoming.pubkey)
              const placeRow = await view.get('place:' + incoming.placeId)
              const placeDeleted = !!(placeRow?.value && isDeleted(placeRow.value))
              if (!placeDeleted) {
                send({ event: 'transition:applied', data: {
                  circleId: shownIn,
                  transition: incoming,
                  displayName: shownText(memberRow?.value?.displayName) || incoming.pubkey.slice(0, 8),
                  placeName: shownText(placeRow?.value?.name) || 'a place',
                }})
              }
            }
          } catch (e) { console.warn('[bare] transition:applied emit failed', e?.message) }
        }
        continue
      }
      // `trip:{pubkey}:{startTsPadded}` (proposal 2026-05-10): signed
      // trip record replicating across opted-in circles. Decision
      // rules live in src/lib/tripWire.js (sig verify + key/value
      // cross-check + no-resurrection-of-deleted + no-overwrite-of-
      // original); we just dispatch. Trip records are passive history
      // for UI list pulls (trips:listForMember), but fresh, non-self,
      // above-threshold completions also fire a `peerTrip:completed`
      // IPC so the shell can post an OS notification (Life360-style
      // "Jane completed a 12 km trip"). Freshness + in-session dedup
      // together keep cold-boot autobase replay quiet.
      if (op.key.startsWith('trip:')) {
        const existing = await view.get(op.key)
        if (tripApplyDecision(op.key, op.value, existing, verifyValue) === 'accept') {
          // Retention gate: don't store trip records older than the
          // 7-day window, from a late-syncing peer. tripIsExpired tolerates
          // malformed records (keeps them) so a missing endTs doesn't silently drop data.
          if (tripIsExpired(op.value, Date.now())) continue
          await view.put(op.key, op.value)
          try {
            const v = op.value
            const ourKeyHex = _identity && b4a.toString(_identity.publicKey, 'hex')
            const shownIn = noticeIn(v?.pubkey)
            if (
              shownIn && v && v.deleted !== true &&
              typeof v.pubkey === 'string' &&
              typeof v.endTs === 'number' &&
              typeof v.distanceMeters === 'number' &&
              v.pubkey !== ourKeyHex
            ) {
              const author = v.pubkey
              const lagMs = Date.now() - v.endTs
              // Freshness is now a generous backstop (24h); the persisted dedup
              // and baseline are the real guards (proposal 2026-06-11).
              const fresh = lagMs <= PEER_TRIP_FRESHNESS_MS
              const afterBaseline = typeof _tripNotifyBaseline !== 'number' || v.endTs >= _tripNotifyBaseline
              const notFuture = v.endTs <= Date.now() + FUTURE_TS_TOLERANCE_MS
              const meetsThreshold =
                v.distanceMeters >= PEER_TRIP_MIN_DISTANCE_M ||
                (typeof v.durationMs === 'number' && v.durationMs >= PEER_TRIP_MIN_DURATION_MS)
              const already = _emittedPeerTripKeys.has(op.key)
              const willEmit = _tripNotificationsEnabled && fresh && afterBaseline && notFuture && meetsThreshold && !already
              // Diagnostic (peer-trip notification investigation 2026-06-11):
              // record the gate decision so a non-firing notification splits
              // cleanly into stale / pre-baseline / below-threshold / toggle-off
              // / already-emitted. Marked only when it'll emit or is recent, so
              // a cold-boot replay of old trips can't flood the trace.
              if (willEmit || lagMs < 30 * 60 * 1000) {
                mark('trip:apply', { from: author.slice(0, 8), lagMs, fresh, afterBaseline, meetsThreshold, notif: _tripNotificationsEnabled, already, distanceMeters: v.distanceMeters, willEmit })
                reshipTrace()
              }
              if (willEmit) {
                await markTripNotified(op.key)
                const memberRow = await shown.get('member:' + author)
                send({ event: 'peerTrip:completed', data: {
                  circleId: shownIn,
                  authorPubkey: author,
                  displayName: shownText(memberRow?.value?.displayName) || author.slice(0, 8),
                  distanceMeters: v.distanceMeters,
                  durationMs: typeof v.durationMs === 'number' ? v.durationMs : null,
                  startTs: typeof v.startTs === 'number' ? v.startTs : null,
                  endTs: v.endTs,
                }})
              }
            }
          } catch (e) { console.warn('[bare] peerTrip:completed emit failed', e?.message) }
        }
        continue
      }
      // `seeder:{pubkey}` (proposal 2026-05-19-blind-seeder-peers slice 3a).
      // Signed by any current member via verifyValueWithSigner against the
      // `writer` field. shouldAcceptSeederRow encapsulates all gating:
      // shape, future-ts tolerance, writer-is-member, writer-not-removed,
      // LWW on updatedAt. See src/lib/seederApply.js for the full rule set.
      if (op.key.startsWith('seeder:')) {
        const incoming = op.value
        if (!incoming || typeof incoming.writer !== 'string') continue
        const keyPubkey = op.key.slice('seeder:'.length)
        const writerMember = (await view.get('member:' + incoming.writer))?.value
        // Soft-removal: the writer counts as removed only while a
        // removed: ts still beats their member-row joinedAt; a rejoin
        // clears it (same rule as snapshotCircle).
        const writerRemovedRow = (await view.get('removed:' + incoming.writer))?.value
        const writerRemoved = memberHiddenByRemoved(writerRemovedRow?.ts, writerMember?.joinedAt)
        const existing = (await view.get(op.key))?.value
        const accept = shouldAcceptSeederRow({
          keyPubkey,
          incoming,
          writerMember,
          writerRemoved,
          existing,
          now: Date.now(),
          futureToleranceMs: FUTURE_TS_TOLERANCE_MS,
          verifySig: (val) => verifyValueWithSigner(val, 'writer'),
        })
        if (accept) await view.put(op.key, incoming)
        continue
      }
      // `supersede:{newCircleId}` (proposal 2026-06-17 slice 3): the owner's
      // migration nudge, carrying the new circle's invite. Accepted only when
      // the signature verifies against the circle's ownerKey (no other writer
      // can forge a "we moved" notice), the embedded ownerKey matches the
      // circle row's ownerKey, and the key segment matches the signed
      // newCircleId. LWW on postedAt so a re-post out-dates the prior record.
      // Old-build members ignore the unknown prefix and migrate manually.
      if (op.key.startsWith('supersede:')) {
        const incoming = op.value
        const keyNew = op.key.slice('supersede:'.length)
        const ownerKey = (await view.get('circle'))?.value?.ownerKey
        const existing = (await view.get(op.key))?.value
        const accept = shouldAcceptSupersede({
          keyNew,
          incoming,
          ownerKey,
          existing,
          now: Date.now(),
          futureToleranceMs: FUTURE_TS_TOLERANCE_MS,
          coowners: await readCoowners(view),
          verifySig: (val) => verifyValueWithSigner(val, typeof val?.by === 'string' ? 'by' : 'ownerKey'),
        })
        if (accept) await view.put(op.key, incoming)
        continue
      }
      // `coowner:{pubkey}` (proposal 2026-10-06-owner-continuity): the owner
      // or a co-owner appoints or revokes a co-owner. Signed by `by`, LWW.
      if (op.key.startsWith('coowner:')) {
        const incoming = op.value
        const keyPubkey = op.key.slice('coowner:'.length)
        const accepted = shouldAcceptCoownerRow({
          keyPubkey, incoming,
          existing: (await view.get(op.key))?.value,
          ownerKey: (await view.get('circle'))?.value?.ownerKey,
          coowners: await readCoowners(view), now: Date.now(),
          futureToleranceMs: FUTURE_TS_TOLERANCE_MS, verifySig: verifyValueWithSigner,
        })
        mark('owner:coowner-row', { accepted, pk: keyPubkey.slice(0, 8), revoked: incoming?.revoked === true })
        if (accepted) await view.put(op.key, incoming)
        continue
      }
      // `pseeder:{seederKey}` (proposals/2026-10-13-peerloom-seeder.md): a
      // PeerLoom Seeder. Signed by `writer`; any current member may add one,
      // and only the owner, a current co-owner or whoever added it may change
      // it afterwards. See src/lib/peerloomSeeder.js.
      if (op.key.startsWith(plsRecord.PREFIX)) {
        const incoming = op.value
        if (!incoming || typeof incoming.writer !== 'string') continue
        const writerMember = (await view.get('member:' + incoming.writer))?.value
        const writerRemovedTs = (await view.get('removed:' + incoming.writer))?.value?.ts
        const writerLeftTs = (await view.get('left:' + incoming.writer))?.value?.leftAt
        const accept = plsRecord.acceptRecord({
          key: op.key,
          incoming,
          existing: (await view.get(op.key))?.value || null,
          writerMember,
          writerRemoved: memberHiddenByRemoved(writerRemovedTs, writerMember?.joinedAt) || memberHiddenByLeft(writerLeftTs, writerMember?.joinedAt),
          ownerKey: (await view.get('circle'))?.value?.ownerKey,
          coowners: await readCoowners(view),
          now: Date.now(),
          futureToleranceMs: FUTURE_TS_TOLERANCE_MS,
          verifySig: (val) => verifyValueWithSigner(val, 'writer'),
        })
        if (accept) await view.put(op.key, incoming)
        continue
      }
      // Other prefixes not yet wired — silently dropped.
    }
  }
  if (weJustBecameWritable) {
    // Schedule the member-row append for after this apply pass returns.
    // We can't append from inside apply (would deadlock the autobase
    // pipeline) and we don't have circleId in this scope, so look it up.
    let myCircleId = null
    for (const [cid, b] of _circleBases) {
      if (b === base) { myCircleId = cid; break }
    }
    if (myCircleId) {
      setTimeout(() => {
        autoAppendMemberRow(myCircleId).catch(() => {})
        autoAppendSelfLastSeen(myCircleId).catch(() => {})
      }, 0)
    }
  }
  // This apply pass may have mutated the view; drop the cached snapshot view so
  // the next circles:getAll poll rebuilds it (storage/sync audit 2026-06-22).
  // circleId is passed by every apply wrapper; fall back to a base match so a
  // future caller that omits it can't leave the cache silently stale.
  let cid = ownId
  if (!cid) for (const [c, b] of _circleBases) { if (b === base) { cid = c; break } }
  invalidateCircleView(cid)
}

// The invites a member came in with stay in their row, or a used link would work again.
function usedInvites (memberRow) {
  return Array.isArray(memberRow?.joinedBy) ? { joinedBy: memberRow.joinedBy } : {}
}

// Our own member row, signed for this circle. `shown` is the one that counts now.
function signOwnMember (circleId, value, shown = null) {
  const known = _signedMembers.get(circleId)?.get(value.pubkey)
  return signMember(value, circleId, _identity.secretKey, known ?? shown)
}

const SIGNED_MEMBER = 'signedMember:'

async function loadSignedMembers (circleId) {
  if (_signedMembers.has(circleId)) return
  const known = new Map()
  const prefix = SIGNED_MEMBER + circleId + ':'
  for await (const { key, value } of _localDb.createReadStream({ gt: prefix, lt: prefix + '~' })) known.set(key.slice(prefix.length), value)
  _signedMembers.set(circleId, known)
}

// Keep the last row each member signed in an older circle, which stores every row.
function rememberSigned (circleId, key, row) {
  const known = _signedMembers.get(circleId)
  if (!known || key !== 'member:' + row?.pubkey || !(row.updatedAt > (known.get(row.pubkey)?.updatedAt ?? 0)) || !signedByThem(row, circleId)) return
  const value = { ...plainMember(row), own: true }
  known.set(row.pubkey, value)
  _localDb.put(SIGNED_MEMBER + circleId + ':' + row.pubkey, value).catch((e) => console.warn('[bare] signed member not kept', e?.message))
}

async function forgetSignedMembers (circleId) {
  for (const pubkey of _signedMembers.get(circleId)?.keys() ?? []) await _localDb.del(SIGNED_MEMBER + circleId + ':' + pubkey).catch(() => {})
  _signedMembers.delete(circleId)
  _memberRowSignedAt.delete(circleId)
}

// What a circle shows about its members: its view, with every `member:` row checked.
function peopleOf (viewOf, circleId, opts) {
  return membersView(viewOf, { circleId, known: _signedMembers.get(circleId) ?? new Map(), me: () => _identity && b4a.toString(_identity.publicKey, 'hex'), ...opts })
}

async function newCircleBase (circleId, ns, bootstrap, opts) {
  await loadSignedMembers(circleId)
  const base = newGuardedBase(ns, bootstrap, opts)
  base.people = peopleOf(() => base.view, circleId)
  return base
}

async function autoAppendMemberRow (circleId) {
  // A voluntary leave is in flight: do not resurrect our member row. The
  // rejoin-recovery below would otherwise read our own left: tombstone as
  // a stale one and out-date it, cancelling the leave on every peer.
  if (_leavingCircles.has(circleId)) return
  const base = _circleBases.get(circleId)
  if (!base || !base.writable) return
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const existing = await base.people.get('member:' + ourKey)
  let unhide = false
  if (existing && existing.value) {
    // A member row already exists, so joinedAt normally stays stable --
    // a left: / removed: tombstone hides us only while its ts beats
    // joinedAt, and a periodic rewrite would keep bumping joinedAt and
    // defeat that. The exception is a rejoin: if such a tombstone
    // currently hides us, rewrite the row with a fresh joinedAt so the
    // tombstone is out-dated and peers see us again. Without this a
    // rejoining member keeps the stale joinedAt and stays hidden on
    // every other device (their own still shows them via self-inject).
    const leftRow = await base.view.get('left:' + ourKey)
    const removedRow = await base.view.get('removed:' + ourKey)
    const hiddenRow = await base.view.get('hidden:' + ourKey)
    // Only out-date a tombstone we rejoined after; a newer one is a real
    // leave or removal and must stick.
    const localJoinedAt = (await _localDb.get('circles:joined:' + circleId).catch(() => null))?.value?.joinedAt
    const hidden =
      shouldRecoverFromTombstone(leftRow?.value?.leftAt, existing.value.joinedAt, localJoinedAt) ||
      shouldRecoverFromTombstone(removedRow?.value?.ts, existing.value.joinedAt, localJoinedAt)
    // Another member hid us as inactive (proposal 2026-10-06), but we are
    // running, so show ourselves again. Tagged so peers skip the "joined"
    // notice: we never left.
    const tombstoned =
      memberHiddenByLeft(leftRow?.value?.leftAt, existing.value.joinedAt) ||
      memberHiddenByRemoved(removedRow?.value?.ts, existing.value.joinedAt)
    unhide = !hidden && !tombstoned && memberHiddenByHide(hiddenRow?.value?.ts, existing.value.joinedAt)
    if (!hidden && !unhide) {
      // A real leave or removal is in force: write nothing.
      if (tombstoned) return
      // Write the row again when it is not the one we signed: the member who let
      // us in wrote it, a version before signing did, or it was replaced. Also
      // when we come from a version without one of these caps. joinedAt stays,
      // so nobody gets a "joined" notice (proposal 2026-10-06-owner-continuity).
      const row = existing.value
      const caps = Array.isArray(row.caps) ? row.caps : []
      if (row.own && !row.restored && MY_CAPS.every((c) => caps.includes(c))) return
      if (Date.now() - (_memberRowSignedAt.get(circleId) ?? 0) < MEMBER_ROW_AGAIN_MS) return
      _memberRowSignedAt.set(circleId, Date.now())
      const { avatar, displayName } = await readProfileForMemberRow(ourKey)
      const value = { pubkey: ourKey, displayName, joinedAt: row.joinedAt, caps: MY_CAPS, ...usedInvites(row), v: 1 }
      if (avatar) value.avatar = avatar
      await safeAppend(base, { type: 'put', key: 'member:' + ourKey, value: signOwnMember(circleId, value, row) }, 'member')
      return
    }
  }
  const profile = await readProfileForMemberRow(ourKey)
  const memberValue = { pubkey: ourKey, displayName: profile.displayName, joinedAt: Date.now(), caps: MY_CAPS, ...usedInvites(existing?.value), v: 1 }
  if (profile.avatar) memberValue.avatar = profile.avatar
  if (unhide) memberValue.rejoin = 'unhide'
  if (await safeAppend(base, { type: 'put', key: 'member:' + ourKey, value: signOwnMember(circleId, memberValue, existing?.value) }, 'member')) {
    if (!_firstWriterMarked.has(circleId)) {
      _firstWriterMarked.add(circleId)
      mark('writer:first-added', { circleId })
    }
    send({ event: 'circle:writer:added', data: { circleId, writerKey: ourKey } })
  }
}

// Backfill our last-known position into a circle we just gained write
// access to. location:update writes lastSeen only to circles writable at
// the instant the native event fires, so a circle joined afterwards has
// no position for us until the next native event. On a stationary iPhone
// in significant-location-change mode that wait can be very long, leaving
// us as "no location yet" to the other members. Seeding _selfLastSeen on
// becoming a writer makes us visible right away. One-shot per circle: it
// is skipped once any lastSeen for us exists, so it never overwrites a
// fresher organic write and is not a periodic heartbeat.
async function autoAppendSelfLastSeen (circleId) {
  if (!_selfLastSeen) return
  const base = _circleBases.get(circleId)
  if (!base || !base.writable) return
  if (!getCircleSharing(circleId).enabled) return
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const existing = await base.view.get('lastSeen:' + ourKey)
  if (existing && existing.value) return
  await safeAppend(base, { type: 'put', key: 'lastSeen:' + ourKey, value: _selfLastSeen }, 'lastSeen:boot')
}

// Derive the corestore namespace for a circle at a given rebuild generation.
// Gen 0 uses the bare circleId (legacy / freshly joined). circle:repair bumps
// the generation and remounts under `:r{gen}`, so the rebuilt base gets fresh
// local cores (writer/view/system) and re-syncs clean from the seeder while
// the corrupt gen-0 cores are orphaned (proposal 2026-06-03c, strong repair).
function circleNamespaceKey (circleId, rebuildGen) {
  return rebuildGen ? circleId + ':r' + rebuildGen : circleId
}

// Below APPEND_TIMEOUT_MS, so a write that waits for this device's own missing
// entries fails instead of marking the circle as damaged.
const OWN_LOG_WAIT_MS = 5000
const newGuardedBase = (...args) => guardOwnLog(new Autobase(...args), { waitMs: OWN_LOG_WAIT_MS })

// Build (but do not register) a circle's Autobase under its rebuildGen
// namespace. Split out so circle:repair can build the rebuilt base BEFORE
// swapping out the old one — a hung build then never leaves the circle
// unmounted (it just keeps the old base).
async function buildCircleAutobase (circleId, bootstrapHex, encryptionKeyHex, rebuildGen = 0) {
  const ns = _store.namespace(circleNamespaceKey(circleId, rebuildGen))
  const baseOpts = {
    open: openCircleView,
    apply: (nodes, view, b) => applyCircleNodes(nodes, view, b, circleId),
    valueEncoding: recordEncoding,
  }
  if (encryptionKeyHex) baseOpts.encryptionKey = b4a.from(encryptionKeyHex, 'hex')
  const base = await newCircleBase(circleId, ns, bootstrapHex ? b4a.from(bootstrapHex, 'hex') : null, baseOpts)
  await base.ready()
  attachConflictListeners(base, circleId)
  // Fresh mount, fresh append health: the first append against it has to wait
  // on the discovery gate and must not count against the circle (proposal
  // 2026-07-24).
  resetAppendHealth(circleId)
  return base
}

async function mountCircleAutobase (circleId, bootstrapHex, encryptionKeyHex, { rebuildGen = 0 } = {}) {
  if (_circleBases.has(circleId)) return _circleBases.get(circleId)
  const base = await buildCircleAutobase(circleId, bootstrapHex, encryptionKeyHex, rebuildGen)
  _circleBases.set(circleId, base)
  openPairChannelsForCircle(circleId, base)
  return base
}

// Seed-mode counterpart of mountCircleAutobase. Opens the bootstrap
// Hypercore for the circle (via corestore namespace) so corestore.replicate
// can offer it to connecting member peers, then joins the swarm topic so
// peers find this seeder. Proposal 2026-05-19-blind-seeder-peers slice 3c.
//
// What this does NOT do: open the circle's Autobase, decrypt any blocks,
// or call any apply branch. The seeder is a dumb block-forwarder for the
// bootstrap core. View core + later writer cores reach the seeder via
// corestore's on-demand session opening as peers ask for them through
// the replication mux — provided the seeder has those cores in its store.
// Multi-writer circles will need the slice 3d admission protocol to push
// additional writer-core keys to the seeder; v1 of this slice only
// guarantees bootstrap-core replication.
async function mountSeederCircle (enrollment) {
  const { circleId, circleKey, bootstrap } = enrollment
  if (_seederCircles.has(circleId)) return _seederCircles.get(circleId)
  const ns = _store.namespace(circleId)
  const core = ns.get({ key: b4a.from(bootstrap, 'hex') })
  await core.ready()
  // Track per-block receive time so the retention sweep can drop blocks
  // older than the user's pruneOlderThan threshold. Proposal 2026-05-19
  // slice 5. The 'download' event fires per block as replication
  // progresses; receivedAt is when the seeder first stored the block,
  // not when the member wrote it (which we can't read without the
  // encryption key).
  const onDownload = (index) => {
    recordBlockReceived(_localDb, circleId, index, Date.now()).catch((e) => {
      console.warn('[bare] seeder block-track failed', circleId, index, e?.message)
    })
    // The revocation flag is now cleared ONLY by an explicit `admitted` notice
    // on the admission channel (handleSeederAdmittedNotice), not by block
    // downloads (proposal 2026-06-11-seeder-readmit). The old "any download
    // clears the revoke" heuristic was fundamentally broken: revoking appends a
    // block to the member's core, and on a still-live connection the seeder
    // downloaded that very block and cleared the revoke ~12ms after recording
    // it, so a revoke never stuck. Re-admission is explicit instead.
    // Coarse instrumentation: log every 10th block so the seeder.log
    // shows replication progress without flooding on a fast initial sync.
    if (index % 10 === 0 || index < 5) {
      mark('seeder:block-downloaded', { circleId, index, length: core.length, contiguousLength: core.contiguousLength })
    }
  }
  core.on('download', onDownload)
  // Hypercore's default replication is reactive — peers exchange "have"
  // bitfields and the core fetches blocks the peer offers. On a fresh
  // mount the seeder may not actively pull historical blocks until a
  // get() is called. Force a background download of every block so the
  // seeder can serve the full core to other peers even when no member
  // is requesting via the seeder. linear:false lets blocks arrive in
  // any order; the retention sweep doesn't care.
  core.download({ start: 0, end: -1, linear: false })
  const topic = topicForCircleKey(circleKey)
  const topicHex = b4a.toString(topic, 'hex')
  _topicToCircle.set(topicHex, circleId)
  const discovery = _swarm.join(topic, { server: true, client: true })
  // lastknownCores: pubkeyHex → that member's last-known core (opened blind,
  // tip-only, served to offline-last-known requesters). Proposal 2026-06-04 2b.
  // writerCores: coreKeyHex → a member's Autobase writer core (opened blind,
  // full history downloaded, so the seeder mirrors every member's contributions
  // and not just the founder's bootstrap. Proposal 2026-05-19 slice 3d.
  // bootstrap kept on the entry so the per-connection admission setup
  // (onSeederSwarmConnection) can derive the bootstrap-bound channel id without
  // re-reading the enrolled row. Proposal 2026-06-11-circleid-channel-binding.
  _seederCircles.set(circleId, { core, topicHex, discovery, onDownload, bootstrap, lastknownCores: new Map(), writerCores: new Map() })
  mark('seeder:mounted', { circleId, bootstrap: bootstrap.slice(0, 8), authorityLength: core.length, contiguousLength: core.contiguousLength })
  // Open the seed-role admission channel for this circle on every
  // existing connection. New connections get it via onSeederSwarmConnection;
  // this covers circles auto-enrolled after a connection already formed,
  // so the seeder can announce itself for them (proposal amendment
  // 2026-05-20). At boot _seederActiveConns is empty — harmless no-op.
  const seederPubkeyHex = b4a.toString(_identity.publicKey, 'hex')
  for (const conn of _seederActiveConns) {
    // Re-enroll over a persistent connection: the admission channel from before
    // the leave is still open on both sides, so just re-send the announce on it
    // (recreating the channel here is racy — create-failed / never-opens — and
    // was the re-enroll resurrection bug). Only create a fresh channel when none
    // exists for this connection (first enroll, or after a reconnect).
    const existing = _seederAdmissionChannels.get(conn)?.get(circleId)
    if (existing && typeof existing.sendAnnounce === 'function') {
      existing.sendAnnounce()
      mark('seeder:announce-channel-open', { circleId, remote: 'post-mount-reannounce' })
      continue
    }
    const handle = setupSeederAdmissionChannel({
      conn,
      role: 'seed',
      circleId,
      bootstrap,
      seederPubkey: seederPubkeyHex,
      label: () => _seederNickname,
      version: _seederVersion,
      onRevoked: handleSeederRevocationNotice,
      onAdmitted: handleSeederAdmittedNotice,
      onLastknownCores: handleSeederLastknownCores,
      onWriterCores: handleSeederWriterCores,
      mark,
    })
    trackSeederAdmissionChannel(conn, circleId, handle)
    mark('seeder:announce-channel-open', { circleId, remote: 'post-mount' })
  }
  return _seederCircles.get(circleId)
}

// Re-send the announce (which now carries the current nickname) on every live
// admission channel, so an operator nickname change propagates to connected
// members without waiting for a reconnect (proposal 2026-07-15-seeder-nickname).
function reannounceSeederToAll () {
  for (const conn of _seederActiveConns) {
    const perConn = _seederAdmissionChannels.get(conn)
    if (!perConn) continue
    for (const handle of perConn.values()) {
      if (typeof handle?.sendAnnounce === 'function') {
        try { handle.sendAnnounce() } catch {}
      }
    }
  }
}

// Seed-mode handler for an inbound revocation notice on the admission
// channel. Advisory and UI-only (proposal 2026-05-21 question 1): records
// the seeder:revoked:{circleId} local row so seeder:enrolled:list can flag
// the circle, and takes no automatic or network action — the seeder keeps
// announcing and joining the topic so re-admission stays instant. Only
// records for an enrolled circle; the admission channel is per-circle and
// opened only for enrolled circles, so this gate is belt-and-suspenders.
async function handleSeederRevocationNotice ({ circleId, revokedAt }) {
  if (!_seederCircles.has(circleId)) {
    mark('seeder:revocation-notice-unenrolled', { circleId })
    return
  }
  // Last-writer-wins: ignore a revoked notice older than the verdict we've
  // already applied for this circle, so a not-yet-synced member re-asserting
  // its lagging row can't undo a newer re-admit and flap the flag (proposal
  // 2026-06-11-seeder-readmit). A null revokedAt (legacy member, pre-revokedAt)
  // can't be ordered, so it always applies — no regression for old peers.
  if (typeof revokedAt === 'number' && Number.isFinite(revokedAt)) {
    const applied = _seederFlagTs.get(circleId)
    if (typeof applied === 'number' && revokedAt < applied) {
      mark('seeder:revoke-notice-stale', { circleId, revokedAt, applied })
      return
    }
  }
  try {
    await recordRevocationNotice(_localDb, { circleId, revokedAt, now: Date.now() })
    _seederRevokedCircles.add(circleId)
    if (typeof revokedAt === 'number' && Number.isFinite(revokedAt)) _seederFlagTs.set(circleId, revokedAt)
    mark('seeder:revocation-noticed', { circleId, revokedAt })
  } catch (e) {
    mark('seeder:revocation-record-failed', { circleId, err: e?.message ?? String(e) })
  }
}

// Seed-mode handler for an inbound explicit `admitted` notice on the admission
// channel (proposal 2026-06-11-seeder-readmit). Clears the seeder:revoked
// flag for this circle so the dashboard stops showing it revoked and the
// circle re-seeds. Idempotent: a no-op if the circle wasn't flagged revoked.
async function handleSeederAdmittedNotice ({ circleId, updatedAt }) {
  // Last-writer-wins: ignore an admitted notice older than the verdict we've
  // already applied, so a not-yet-synced member re-asserting a stale admitted
  // can't undo a newer revoke and flap the flag (proposal 2026-06-11-seeder-
  // readmit). A null updatedAt (legacy member) can't be ordered, so it always
  // applies. Record the ts even when not currently revoked, so a later stale
  // revoke is ordered against this admit and rejected.
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
    const applied = _seederFlagTs.get(circleId)
    if (typeof applied === 'number' && updatedAt < applied) {
      mark('seeder:admit-notice-stale', { circleId, updatedAt, applied })
      return
    }
    _seederFlagTs.set(circleId, updatedAt)
  }
  if (!_seederRevokedCircles.has(circleId)) return
  _seederRevokedCircles.delete(circleId)
  try {
    await clearRevocationNotice(_localDb, circleId)
    mark('seeder:admit-noticed', { circleId })
  } catch (e) {
    mark('seeder:admit-clear-failed', { circleId, err: e?.message ?? String(e) })
  }
}

// One pass of the seeder retention sweep. Reads pruneOlderThan from the
// seeder:retention:{circleId} sidecar for every currently-mounted circle;
// pure helper picks the stale block seqs; we call core.clear + drop the
// per-block tracker row. Proposal 2026-05-19-blind-seeder-peers slice 5.
// Estimate a core's per-block byte size for the sweep's reclaimed-bytes
// diagnostic. byteLength is the authority total and doesn't drop on clear(),
// and exact per-block sizes aren't cheaply available on a blind core, so the
// average is the honest cheap proxy (seeder blocks are uniform lastSeen/
// transition ops). Physical disk is reclaimed by the next RocksDB compaction.
function avgBlockBytes (core) {
  const len = core?.length || 0
  const bytes = core?.byteLength || 0
  return len > 0 && bytes > 0 ? Math.round(bytes / len) : 0
}

async function runOneSeederRetentionSweep () {
  return runSeederRetentionSweep({
    localDb: _localDb,
    enrolledCircles: Array.from(_seederCircles.keys()),
    getRetentionMs: async (circleId) => {
      const row = await _localDb.get('seeder:retention:' + circleId)
      const v = row?.value?.pruneOlderThan
      return typeof v === 'number' ? v : null
    },
    clearBlock: async (circleId, seq) => {
      const entry = _seederCircles.get(circleId)
      if (!entry?.core) return 0
      const bytes = avgBlockBytes(entry.core)
      try {
        await entry.core.clear(seq, seq + 1)
      } finally {
        await removeBlockTracking(_localDb, circleId, seq).catch(() => {})
      }
      return bytes
    },
    now: Date.now(),
  })
}

// One pass of the per-member writer-core retention sweep (storage audit
// 2026-06-22). Same time-based pruneOlderThan policy as the bootstrap
// sweep above, applied to every mounted circle's writer cores so the
// launcher retention knob actually bounds them. Clears on the specific
// writer core (independent seq space), not entry.core.
async function runOneSeederWriterRetentionSweep () {
  const writerCores = []
  for (const [circleId, entry] of _seederCircles) {
    if (!entry?.writerCores) continue
    for (const coreKey of entry.writerCores.keys()) writerCores.push({ circleId, coreKey })
  }
  return runSeederWriterRetentionSweep({
    localDb: _localDb,
    writerCores,
    getRetentionMs: async (circleId) => {
      const row = await _localDb.get('seeder:retention:' + circleId)
      const v = row?.value?.pruneOlderThan
      return typeof v === 'number' ? v : null
    },
    clearBlock: async (circleId, coreKey, seq) => {
      const entry = _seederCircles.get(circleId)
      const core = entry?.writerCores?.get(coreKey)
      if (!core) return 0
      const bytes = avgBlockBytes(core)
      try {
        await core.clear(seq, seq + 1)
      } finally {
        await removeWriterBlockTracking(_localDb, circleId, coreKey, seq).catch(() => {})
      }
      return bytes
    },
    now: Date.now(),
  })
}

// Register a seed-role admission channel's send handles so leaveSeederCircle can
// later push the in-band `left` notice over it (proposal 2026-06-17-seeder-leave
// -propagation). No-op for older handles lacking sendLeft.
function trackSeederAdmissionChannel (conn, circleId, handle) {
  if (!handle || typeof handle.sendLeft !== 'function') return
  let perConn = _seederAdmissionChannels.get(conn)
  if (!perConn) { perConn = new Map(); _seederAdmissionChannels.set(conn, perConn) }
  // Keep sendLeft (push the leave notice) + sendAnnounce (re-announce on
  // re-enroll over this same still-open channel — see leaveSeederCircle /
  // mountSeederCircle). We deliberately do NOT close the channel on leave:
  // recreating a per-circle admission channel on a persistent Hyperswarm
  // connection is racy (create-failed, or it never reaches onopen). Keeping it
  // open and re-sending the announce is the reliable re-enroll path.
  perConn.set(circleId, { sendLeft: handle.sendLeft, sendAnnounce: handle.sendAnnounce, channel: handle.channel })
}

async function leaveSeederCircle (circleId) {
  _seederRevokedCircles.delete(circleId)
  // Tell currently-connected members we're leaving BEFORE tearing down, so each
  // writes a `left` tombstone and the seeder vanishes from their Seeders list
  // (proposal 2026-06-17-seeder-leave-propagation). The Hyperswarm connection is
  // shared across circles and is NOT closed here, so the admission channel is
  // still live to carry this frame. Best-effort: members not connected right now
  // never receive it and rely on the manual Remove in Settings.
  // Push the leave notice over each connected member's admission channel, but
  // KEEP the channel open (do not close, do not drop the registry entry): a
  // re-enroll re-announces over this same channel (mountSeederCircle), which is
  // reliable, whereas closing + recreating on a persistent connection is racy
  // (the recreate hits create-failed or never reaches onopen, so the seeder
  // never reappears on members).
  let leftSent = 0
  for (const perConn of _seederAdmissionChannels.values()) {
    const h = perConn.get(circleId)
    if (h && h.sendLeft()) leftSent++
  }
  if (leftSent > 0) mark('seeder:left-notice-pushed', { circleId, sent: leftSent })
  // Decide which stored cores to wipe before anything is torn down. The
  // enrolled row for this circle is still present here (seeder:leave deletes it
  // after this returns), so every reference is visible.
  const plan = planSeederLeavePurge({
    circleId,
    enrolled: await readSeederRows('seeder:enrolled:', (v) => ({ circleId: v?.circleId, bootstrap: v?.bootstrap })),
    writers: await readSeederRows('seeder:writerCore:', (v) => ({ circleId: v?.circleId, coreKey: v?.coreKey })),
    lastknown: await readSeederRows('seeder:lastknownCore:', (v) => ({ circleId: v?.circleId, coreKey: v?.coreKey })),
  })
  const entry = _seederCircles.get(circleId)
  // Open cores for this circle, by key, so a mounted circle reuses its sessions.
  const openByKey = new Map()
  if (entry) {
    try {
      const topic = b4a.from(entry.topicHex, 'hex')
      await _swarm.leave(topic).catch(() => {})
    } catch {}
    _topicToCircle.delete(entry.topicHex)
    if (entry.onDownload && entry.core) {
      try { entry.core.off('download', entry.onDownload) } catch {}
    }
    if (entry.core) openByKey.set(b4a.toString(entry.core.key, 'hex'), entry.core)
    for (const c of entry.lastknownCores?.values() ?? []) openByKey.set(b4a.toString(c.key, 'hex'), c)
    for (const [coreKey, c] of entry.writerCores ?? []) {
      const fn = entry.writerOnDownload?.get(coreKey)
      if (fn) { try { c.off('download', fn) } catch {} }
      openByKey.set(coreKey, c)
    }
  }
  // Wipe the blocks of every core only this circle used. clear() deletes the
  // stored block data (the ciphertext positions and view entries); only the
  // small tree metadata stays.
  let cleared = 0
  for (const key of plan.clear) {
    try {
      const core = openByKey.get(key) ?? openPeerCore(_store, key, null)
      await core.ready()
      if (core.length > 0) await core.clear(0, core.length)
      openByKey.delete(key)
      await core.close().catch(() => {})
      cleared++
    } catch (e) {
      mark('seeder:leave-clear-failed', { circleId, coreKey: key.slice(0, 8), err: e?.message })
    }
  }
  // Anything still open (a shared core, or one whose clear failed) is closed
  // but left intact.
  for (const c of openByKey.values()) { try { await c.close() } catch {} }
  if (entry) {
    entry.lastknownCores?.clear()
    entry.writerCores?.clear()
    entry.writerOnDownload?.clear()
  }
  // Forget this circle's persisted rows whether or not it was mounted: core
  // keys (2b, slice 3d) and the per-block retention tracking for the bootstrap
  // and writer cores (storage audit 2026-06-22).
  for (const range of [
    { gt: 'seeder:lastknownCore:' + circleId + ':', lt: 'seeder:lastknownCore:' + circleId + ':~' },
    { gt: 'seeder:writerCore:' + circleId + ':', lt: 'seeder:writerCore:' + circleId + ':~' },
    rangeForWriterCircle(circleId),
    rangeForCircle(circleId),
  ]) {
    for await (const { key } of _localDb.createReadStream(range)) {
      await _localDb.del(key).catch(() => {})
    }
  }
  for (const k of [..._seederTipAt.keys()]) if (k.startsWith(circleId + ':')) _seederTipAt.delete(k)
  _seederCircles.delete(circleId)
  mark('seeder:left', { circleId, mounted: !!entry, cleared, shared: plan.shared.length })
}

// Read every row under a seeder: prefix, mapped to the fields the leave plan needs.
async function readSeederRows (prefix, pick) {
  const out = []
  for await (const { value } of _localDb.createReadStream({ gt: prefix, lt: prefix + '~' })) out.push(pick(value))
  return out
}

// Seed-mode handler for a member's last-known core-key list. The blind seeder
// can't read the encrypted view, so members push these keys here; we open each
// core (no enc key — we replicate ciphertext, never decrypt) and serve its tip
// to peers wanting offline last-known. Only for enrolled circles, persisted so
// a restart re-opens them. Proposal 2026-06-04-lastseen-ephemeral slice 2b.
async function handleSeederLastknownCores ({ circleId, cores }) {
  const entry = _seederCircles.get(circleId)
  if (!entry) return // not enrolled — ignore (channel is per-circle, belt-and-suspenders)
  if (!entry.lastknownCores) entry.lastknownCores = new Map()
  for (const { pubkey, coreKey } of cores) {
    const existing = entry.lastknownCores.get(pubkey)
    if (existing && b4a.toString(existing.key, 'hex') === coreKey) continue // already serving this exact core
    await openSeederLastknownCore(entry, circleId, pubkey, coreKey)
    await _localDb.put('seeder:lastknownCore:' + circleId + ':' + pubkey, {
      circleId, pubkey, coreKey, addedAt: Date.now(),
    }).catch((e) => console.warn('[bare] seeder lastknown persist failed', e?.message))
  }
}

// Open one peer last-known core blind and keep its tip downloaded + bounded.
async function openSeederLastknownCore (entry, circleId, pubkey, coreKey) {
  if (!entry.lastknownCores) entry.lastknownCores = new Map()
  const prev = entry.lastknownCores.get(pubkey)
  if (prev) { try { await prev.close() } catch {} } // key changed: drop the old one
  const core = openPeerCore(_store, coreKey, null)
  await core.ready()
  entry.lastknownCores.set(pubkey, core)
  // Follow the member's appends: download each new tip, then clear the prior
  // blocks so the seeder's copy stays O(1) (mirrors the member's appendFix).
  const onAppend = () => { refreshSeederLastknownTip(core, circleId, pubkey).catch(() => {}) }
  core.on('append', onAppend)
  refreshSeederLastknownTip(core, circleId, pubkey).catch(() => {})
  mark('seeder:lastknown-opened', { circleId, pubkey: pubkey.slice(0, 8), coreKey: coreKey.slice(0, 8) })
}

// Download a seeder-held last-known core's tip block, then clear earlier blocks
// so storage stays bounded to the latest fix (we never decrypt — the seeder
// only stores + serves ciphertext). Best-effort throughout.
// `${circleId}:${pubkey}` -> when this seeder last stored that member's newest
// last-known block. In memory only: after a restart the dashboard still shows
// whether the block is held, just not when it arrived.
const _seederTipAt = new Map()

// Coverage for one mounted circle, for the dashboard (seeder:enrolled:list).
async function seederCoverage (circleId) {
  const entry = _seederCircles.get(circleId)
  if (!entry) return null
  const members = []
  for (const [pubkey, core] of entry.lastknownCores ?? []) {
    const length = core.length
    let tipHeld = false
    try { tipHeld = length > 0 && await core.has(length - 1) } catch {}
    members.push({ pubkey, length, tipHeld, tipAt: _seederTipAt.get(circleId + ':' + pubkey) ?? null })
  }
  const writers = []
  if (entry.core) writers.push({ length: entry.core.length, contiguousLength: entry.core.contiguousLength })
  for (const core of entry.writerCores?.values() ?? []) writers.push({ length: core.length, contiguousLength: core.contiguousLength })
  return summarizeSeederCoverage({ members, writers })
}

async function refreshSeederLastknownTip (core, circleId, pubkey) {
  await core.ready()
  try { await core.update({ wait: false }) } catch {}
  if (core.length === 0) return
  let tipBlock = null
  try {
    tipBlock = await core.get(core.length - 1, { wait: true, timeout: PEER_TIP_FETCH_TIMEOUT_MS })
  } catch { return } // tip not served yet; the 'append'/next push retries
  if (tipBlock) _seederTipAt.set(circleId + ':' + pubkey, Date.now())
  // One-shot observability: the seeder replicated a member's (encrypted) tip,
  // so it can now serve offline last-known (proposal 2026-06-04 slice 2b).
  const coreKeyHex = b4a.toString(core.key, 'hex')
  // Blindness canary (2026-07-24). This seeder is supposed to be unable to read
  // what it mirrors. If the tip parses as JSON it was never encrypted, and that
  // promise is broken for this member - which went unnoticed for five weeks.
  // Warn only: peers recover these positions from us (PR #176), and the block
  // is replaced automatically by the clear below once the member heals.
  const verdict = blindnessVerdict({
    block: tipBlock,
    alreadyWarned: _seederBlindnessWarned.has(coreKeyHex),
    toString: (b) => b4a.toString(b),
  })
  if (verdict.warn) {
    _seederBlindnessWarned.add(coreKeyHex)
    mark('seeder:blindness-broken', {
      circleId,
      pubkey: (pubkey || '').slice(0, 8),
      core: coreKeyHex.slice(0, 8),
      detail: 'member is publishing last-known positions UNENCRYPTED; this seeder can read them',
    })
    console.warn('[seeder] BLINDNESS BROKEN: circle ' + String(circleId).slice(0, 8) +
      ' member ' + (pubkey || '').slice(0, 8) +
      ' is publishing last-known positions unencrypted. Their app needs the 2026-07-24 fix; this seeder can read their location.')
  } else if (!verdict.readable && _seederBlindnessWarned.has(coreKeyHex)) {
    // Healed: the member now writes ciphertext, and the clear below drops the
    // last readable copy we were holding.
    _seederBlindnessWarned.delete(coreKeyHex)
    mark('seeder:blindness-restored', { circleId, pubkey: (pubkey || '').slice(0, 8) })
  }
  if (!_seederLastknownTipMarked.has(coreKeyHex)) {
    _seederLastknownTipMarked.add(coreKeyHex)
    mark('seeder:lastknown-tip', { circleId, pubkey: (pubkey || '').slice(0, 8), length: core.length })
  }
  if (core.length > 1) { try { await core.clear(0, core.length - 1) } catch {} }
}

// Seed-mode handler for a member's writer-core-key list. The blind seeder can't
// enumerate the circle's writers from the encrypted view, so members push the
// per-member writer-core keys here; we open each blind (no enc key — ciphertext
// only) and download its full history so the seeder mirrors every member's
// contributions, not just the founder's bootstrap. Only for enrolled circles,
// persisted so a restart re-opens them. Proposal 2026-05-19 slice 3d.
async function handleSeederWriterCores ({ circleId, cores }) {
  const entry = _seederCircles.get(circleId)
  if (!entry) return // not enrolled — ignore (channel is per-circle, belt-and-suspenders)
  if (!entry.writerCores) entry.writerCores = new Map()
  for (const { pubkey, coreKey } of cores) {
    // The founder's writer core IS the bootstrap, already open + downloading
    // in mountSeederCircle; skip the redundant second open.
    if (entry.core && b4a.toString(entry.core.key, 'hex') === coreKey) continue
    if (entry.writerCores.has(coreKey)) continue // already mirroring this exact core
    await openSeederWriterCore(entry, circleId, pubkey, coreKey)
    await _localDb.put('seeder:writerCore:' + circleId + ':' + coreKey, {
      circleId, pubkey, coreKey, addedAt: Date.now(),
    }).catch((e) => console.warn('[bare] seeder writer-core persist failed', e?.message))
  }
}

// Open one member writer core blind and background-download its full history,
// mirroring the bootstrap-core treatment in mountSeederCircle. Unlike a
// last-known core (tip-only), a writer core carries the member's whole signed
// op log, so we keep all of it for the seeder to serve. Not TTL-pruned in this
// slice — see the retention note in proposal 2026-05-19 slice 3d completion.
async function openSeederWriterCore (entry, circleId, pubkey, coreKey) {
  if (!entry.writerCores) entry.writerCores = new Map()
  if (entry.writerCores.has(coreKey)) return
  const core = openPeerCore(_store, coreKey, null)
  await core.ready()
  entry.writerCores.set(coreKey, core)
  // Track per-block receive time so the writer-core retention sweep can
  // drop blocks older than the circle's pruneOlderThan (storage audit
  // 2026-06-22). Mirrors the bootstrap core's onDownload in
  // mountSeederCircle; track-forward only (already-downloaded blocks
  // don't re-emit 'download'). receivedAt is when THIS seeder stored the
  // block, the only thing measurable without the encryption key.
  const onDownload = (index) => {
    recordWriterBlockReceived(_localDb, circleId, coreKey, index, Date.now()).catch((e) => {
      console.warn('[bare] seeder writer block-track failed', circleId, coreKey.slice(0, 8), index, e?.message)
    })
  }
  core.on('download', onDownload)
  if (!entry.writerOnDownload) entry.writerOnDownload = new Map()
  entry.writerOnDownload.set(coreKey, onDownload)
  core.download({ start: 0, end: -1, linear: false })
  mark('seeder:writer-opened', { circleId, pubkey: (pubkey || '').slice(0, 8), coreKey: coreKey.slice(0, 8), length: core.length })
}

// Open pair channels for a newly-added circle on every currently-live
// swarm connection (joiner-initiated path). The owner side does NOT
// call this from circle:create — instead the owner relies on the
// protomux pair() callback registered at conn-open time to lazily
// match an incoming open from the joiner. See registerPairNotify
// below. Calling this on the joiner side creates the channel on the
// joiner's mux and sends an OPEN frame; the owner's pair() notify
// catches it and creates the matching channel, letting the handshake
// complete.
// Proposal 2026-05-18-pair-channel-on-circle-add.
// Open the per-circle Protomux channels (pair + seeder-admission) for a
// circle on every live connection. Needed when a circle is mounted after
// connections already exist — Hyperswarm reuses one connection per peer
// pair, so a new topic join emits no fresh `connection` event and the
// onSwarmConnection per-circle setup never runs for it. Proposal
// 2026-05-18 (pair) + amendment 2026-05-20 (admission, for auto-follow).
// Member-role seeder-admission channel setup + registration. Stores the
// channel's revoke-sender in _memberAdmissionChannels keyed by
// (conn, circleId) so circle:seeder:revoke can push a notice to a live
// seeder at once. Proposal 2026-05-21-seeder-revocation-signal amendment.
async function setupMemberAdmissionChannel (conn, circleId, base) {
  const pubkeyHex = _connPubkey.get(conn)
  // Our current verdict on this peer-as-seeder, pushed on channel open so the
  // seeder's revoked flag converges to ours even if a live signal was missed
  // (proposal 2026-06-11-seeder-readmit). A seeder row is either revoked or
  // admitted; no row means not a known seeder, so send nothing (it announces
  // and gets auto-admitted fresh).
  let revokedNotice = null
  let admittedNotice = null
  if (pubkeyHex) {
    try {
      const row = (await base.view.get('seeder:' + pubkeyHex))?.value ?? null
      revokedNotice = revocationNoticeFor(circleId, row)
      // Carry the row's updatedAt so the seed can order this admit against the
      // revoked notices other members push (proposal 2026-06-11-seeder-readmit).
      if (row && row.revoked !== true) {
        admittedNotice = { circleId, updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : null }
      }
    } catch {}
  }
  const result = setupSeederAdmissionChannel({
    conn,
    role: 'member',
    circleId,
    // base.key is this circle's bootstrap; the channel id binds to it so a
    // mislabeled circleId can't cross-pair (2026-06-11-circleid-channel-binding).
    bootstrap: b4a.toString(base.key, 'hex'),
    onAnnounce: (msg) => handleSeederAnnounce(circleId, base, msg, conn),
    // The seeder operator left this circle (proposal 2026-06-17-seeder-leave
    // -propagation): write the `left` tombstone so it vanishes from our list.
    onLeft: () => handleSeederLeaveNotice(circleId, base, conn),
    revokedNotice,
    admittedNotice,
    mark,
  })
  if (!result || typeof result.sendRevoked !== 'function') return
  trackCircleChannel(circleId, result.channel)
  if (!pubkeyHex) return
  let perConn = _memberAdmissionChannels.get(conn)
  if (!perConn) {
    perConn = new Map()
    _memberAdmissionChannels.set(conn, perConn)
  }
  // isSeeder flips true once this peer's announce arrives (handleSeederAnnounce);
  // last-known + writer core keys are pushed only to confirmed seeders.
  perConn.set(circleId, { pubkeyHex, isSeeder: false, sendRevoked: result.sendRevoked, sendAdmitted: result.sendAdmitted, sendLastknownCores: result.sendLastknownCores, sendWriterCores: result.sendWriterCores })
}

// Push a revocation notice to any live connection to `pubkey` for this
// circle. Best-effort: if the seeder is not currently connected, the
// connect-time send (revokedNotice on channel open) covers the next
// connection. Proposal 2026-05-21 amendment.
function notifySeederRevoked (circleId, pubkey, revokedAt) {
  let sent = 0
  for (const perConn of _memberAdmissionChannels.values()) {
    const entry = perConn.get(circleId)
    if (entry && entry.pubkeyHex === pubkey && entry.sendRevoked(revokedAt)) sent++
  }
  if (sent > 0) {
    mark('seeder:revoke-notice-pushed', { circleId, pubkey: pubkey.slice(0, 8), sent })
  }
}

// Push an explicit re-admission notice to any live connection to `pubkey` for
// this circle (proposal 2026-06-11-seeder-readmit). The seed clears its revoked
// flag on receipt; the connect-time admittedNotice on channel open covers a
// seeder that isn't connected at re-admit time. Best-effort, mirrors
// notifySeederRevoked.
function notifySeederAdmitted (circleId, pubkey, updatedAt) {
  let sent = 0
  for (const perConn of _memberAdmissionChannels.values()) {
    const entry = perConn.get(circleId)
    if (entry && entry.pubkeyHex === pubkey && typeof entry.sendAdmitted === 'function' && entry.sendAdmitted(updatedAt)) sent++
  }
  if (sent > 0) {
    mark('seeder:admit-notice-pushed', { circleId, pubkey: pubkey.slice(0, 8), sent })
  }
}

// Re-attach corestore replication to a seeder's live connection(s) after a
// re-admit (proposal 2026-06-11-seeder-readmit-resume-replication). A seeder
// revoked from every circle had `_store.replicate(conn)` skipped at connect
// time; re-admitting it must resume replication so blocks flow again and the
// seeder's own download-triggered revocation-clear fires. Guarded by
// _replicatingConns so a connection that already replicates is never
// double-attached (the partially-revoked case).
function resumeSeederReplication (pubkey) {
  let resumed = 0
  for (const conn of _activeConns) {
    if (_connPubkey.get(conn) !== pubkey) continue
    if (_replicatingConns.has(conn)) continue
    try {
      _store.replicate(conn)
      _replicatingConns.add(conn)
      resumed++
    } catch (e) {
      mark('seeder:replication-resume-failed', { pubkey: pubkey.slice(0, 8), err: e?.message ?? String(e) })
    }
  }
  if (resumed > 0) mark('seeder:replication-resumed', { pubkey: pubkey.slice(0, 8), resumed })
}

function openPairChannelsForCircle (circleId, base) {
  if (_moves.frozen(circleId)) return
  let opened = 0
  for (const conn of _activeConns) {
    const ch = setupPairChannel({
      conn,
      circleId,
      base,
      onWriterAdded: (writerKey) => {
        send({ event: 'circle:writer:added', data: { circleId, writerKey } })
      },
      ...watcherPairOpts(circleId),
      mark,
    })
    if (ch) { opened++; trackCircleChannel(circleId, ch) }
    // Member-role admission channel — without this a seeder that
    // auto-enrolls (or is invited to) a circle created after the
    // connection formed could never have its announce received.
    setupMemberAdmissionChannel(conn, circleId, base).catch(() => {})
    // Ephemeral live-position channel (proposal 2026-06-04 phase 1).
    setupLiveChannelFor(conn, circleId)
  }
  mark('pair:open-for-circle', { circleId: circleId.slice(0, 8), conns: _activeConns.size, opened, writable: !!base.writable })
}

// Open the live-position channel for (conn, circleId) and register its sender
// so location:update can broadcast to this peer. getOutgoing sends our current
// fix on open only when the circle is actively sharing (respects per-circle
// mute). Received positions go through handleLivePosition. Proposal 2026-06-04.
function setupLiveChannelFor (conn, circleId) {
  const handle = setupLiveChannel({
    conn,
    circleId,
    mark,
    getOutgoing: () => (getCircleSharing(circleId).enabled && liveRecipientAllowed(circleId, conn) ? _selfLastSeen : null),
    onPosition: (value) => { handleLivePosition(circleId, value).catch(() => {}) },
    // So that it can open again once they have the circle too.
    onClose: () => {
      const byConn = _liveByCircle.get(circleId)
      if (handle && byConn?.get(conn) === handle.send) byConn.delete(conn)
    },
  })
  if (!handle) return
  trackCircleChannel(circleId, handle.channel)
  liveChannelAdd(circleId, conn, handle.send)
}

// Lazy live-channel creation when a peer opens the live protocol for a circle
// we know about but didn't proactively open (mirrors registerPairNotify).
function registerLiveNotify (conn) {
  const mux = Protomux.from(conn)
  mux.pair({ protocol: LIVE_PROTOCOL, id: null }, async (id) => {
    if (!id) return
    let circleIdStr
    try { circleIdStr = b4a.toString(id) } catch { return }
    if (!_circleBases.has(circleIdStr) || _moves.frozen(circleIdStr)) return
    if (liveChannelHas(circleIdStr, conn)) return // already open
    setupLiveChannelFor(conn, circleIdStr)
  })
}

// Member side of the watcher pair flow (proposal 2026-10-18-watch-only-client).
// The desktop re-sends its hello every few seconds until its row lands, so
// _watcherHelloInFlight stops us appending the same row more than once.
const _watcherHelloInFlight = new Set()
async function handleWatcherHello (circleId, msg, remotePublicKey) {
  const base = _circleBases.get(circleId)
  if (!base || !base.writable || !_identity) return
  const pk = typeof msg?.pubkey === 'string' ? msg.pubkey : ''
  const flightKey = circleId + ':' + pk
  if (_watcherHelloInFlight.has(flightKey)) return
  _watcherHelloInFlight.add(flightKey)
  try {
    const view = base.view
    const isMember = !!(await view.get('member:' + pk).catch(() => null))?.value
    const addedTs = (await view.get('watcher:' + pk).catch(() => null))?.value?.ts
    const removedTs = (await view.get('watcherRemoved:' + pk).catch(() => null))?.value?.ts
    const verdict = checkWatcherHello({
      msg,
      remotePublicKey,
      isMember,
      hasActiveWatcherRow: watcherActive(addedTs, removedTs),
      wasRemoved: typeof removedTs === 'number',
    })
    if (!verdict.ok) {
      mark('watcher:hello-ignored', { cid: circleId.slice(0, 8), reason: verdict.reason })
      return
    }
    const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
    const value = signValue({ pubkey: verdict.pubkey, label: verdict.label, addedBy: ourKeyHex, ts: Date.now(), v: 1 }, _identity.secretKey)
    if (await safeAppend(base, { type: 'put', key: 'watcher:' + verdict.pubkey, value }, 'watcher')) {
      mark('watcher:added', { cid: circleId.slice(0, 8), pk: verdict.pubkey.slice(0, 8) })
    }
  } finally {
    _watcherHelloInFlight.delete(flightKey)
  }
}

// Pair-channel options for the watcher flow, shared by every setupPairChannel
// call site. In watch mode we send a hello (in place of the writerHello) until
// our watcher: row lands or a member removes us.
function watcherPairOpts (circleId) {
  const opts = {
    onWatcherHello: (msg, remote) => handleWatcherHello(circleId, msg, remote),
    // In a circle with new keys only someone on the member list can write.
    mayAdd: async (identity) => {
      const { people } = _circleBases.get(circleId)
      return !(await people.get(RULES_KEY)) || (await memberState(people, identity)) === 'in'
    },
  }
  if (_watchMode) {
    opts.getWatcherHello = () => {
      if ((_watchStatus.get(circleId) || 'pending') !== 'pending') return null
      return { pubkey: b4a.toString(_identity.publicKey, 'hex'), label: _watchLabel }
    }
  }
  return opts
}

// Called from invalidateCircleView, which runs at the end of an apply pass,
// before that pass's writes are readable from base.view. Wait a moment, the
// same as the live-recipient rebuild.
const _watchStatusPending = new Set()
function scheduleWatchStatusRefresh (circleId) {
  if (_watchStatusPending.has(circleId)) return
  _watchStatusPending.add(circleId)
  const t = setTimeout(() => {
    _watchStatusPending.delete(circleId)
    refreshWatchStatus(circleId).catch(() => {})
  }, LIVE_RECIPIENTS_DEBOUNCE_MS)
  if (typeof t.unref === 'function') t.unref()
}

// Watch mode: re-read our own watcher rows for a circle and tell the UI when
// the status changes.
async function refreshWatchStatus (circleId) {
  const base = _circleBases.get(circleId)
  if (!base || !_identity) return
  const pk = b4a.toString(_identity.publicKey, 'hex')
  const addedTs = (await base.view.get('watcher:' + pk).catch(() => null))?.value?.ts
  const removedTs = (await base.view.get('watcherRemoved:' + pk).catch(() => null))?.value?.ts
  const status = watcherActive(addedTs, removedTs) ? 'active' : typeof removedTs === 'number' ? 'removed' : 'pending'
  if (_watchStatus.get(circleId) === status) return
  _watchStatus.set(circleId, status)
  mark('watch:status', { cid: circleId.slice(0, 8), status })
  send({ event: 'watch:status', data: { circleId, status } })
}

// Verify + gate a received live position, then store the freshest per member.
// Security: verifyValue proves the sender holds the embedded pubkey's secret
// key, and the member-row check keeps non-members out of memory. snapshotCircle
// re-filters against left/removed, so this is a coarse gate. Drops our own
// echoes and stale/duplicate fixes (ts not advancing).
async function handleLivePosition (circleId, value) {
  if (!value || typeof value.pubkey !== 'string') return
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  if (value.pubkey === ourKey) return
  if (!verifyValue(value) || !isUsablePosition(value)) return
  const base = _circleBases.get(circleId)
  if (!base) return
  const member = await base.view.get('member:' + value.pubkey).catch(() => null)
  if (!member?.value) return
  let perCircle = _liveLastSeen.get(circleId)
  if (!perCircle) { perCircle = new Map(); _liveLastSeen.set(circleId, perCircle) }
  const cur = perCircle.get(value.pubkey)
  if (cur && typeof cur.ts === 'number' && typeof value.ts === 'number' && value.ts <= cur.ts) return
  perCircle.set(value.pubkey, value)
  observePeerBattery(circleId, value).catch(() => {})
  // One-shot observability: the first live fix received per circle confirms the
  // ephemeral receive path works (proposal 2026-06-04 phase 1). Bounded to once
  // per circle, then re-ship the trace so it lands in coldstart.log.
  if (!_firstLiveRecvMarked.has(circleId)) {
    _firstLiveRecvMarked.add(circleId)
    mark('live:recv:first', { circleId: circleId.slice(0, 8), from: value.pubkey.slice(0, 8) })
    reshipTrace()
  }
  // Nudge the UI to re-read the snapshot promptly (it polls circles:getAll).
  send({ event: 'circle:liveLocation', data: { circleId } })
}

// Broadcast a signed fix to every connected member and watcher on a circle's
// live channel. Other peers on the topic get nothing (slice 2 of proposal
// 2026-10-18-watch-only-client).
function broadcastLive (circleId, value) {
  let sent = 0
  const byConn = _liveByCircle.get(circleId)
  if (byConn) {
    for (const [conn, sendFn] of byConn) {
      if (!liveRecipientAllowed(circleId, conn)) continue
      if (sendFn(value)) sent++
    }
  }
  // One-shot observability: the first time we actually push a live fix to at
  // least one peer for a circle (proposal 2026-06-04 phase 1). Bounded to once
  // per circle, then re-ship the trace so it lands in coldstart.log.
  if (sent > 0 && !_firstLiveBroadcastMarked.has(circleId)) {
    _firstLiveBroadcastMarked.add(circleId)
    mark('live:broadcast:first', { circleId: circleId.slice(0, 8), peers: sent })
    reshipTrace()
  }
  return sent
}

// --- Per-member last-known cores (proposal 2026-06-04-lastseen-ephemeral slice 2a) ---

// Resolve a circle's enc key hex, caching it. Falls back to the local
// circles:joined record so callers don't have to thread it from the mount site
// (legacy unencrypted circles resolve to null, which openSelf/PeerCore handle).
// Never negative-cache (2026-07-24). This used to store whatever it resolved,
// including the null produced by a missing record or by the .catch below
// swallowing a transient read error - and that null was then returned for the
// rest of the process. Every consumer downstream treats "no key" as "this
// circle is unencrypted", so one swallowed error silently downgraded a member's
// last-known core to PLAINTEXT for the whole session, and the resulting blocks
// are readable by anyone who replicates them, including the blind seeder that
// is specifically designed not to read content. Two Hudgins members were found
// writing plaintext positions this way on 2026-06-19.
//
// A real key is cached; anything else is re-read next time, which costs one
// local get on a store that caches it anyway.
async function circleEncKeyHex (circleId) {
  if (_circleEncKeys.has(circleId)) return _circleEncKeys.get(circleId)
  let rec = null
  try {
    rec = await _localDb.get('circles:joined:' + circleId)
  } catch (e) {
    mark('circle:enckey-read-failed', { cid: circleId.slice(0, 8), err: e?.message })
    return null
  }
  const k = rec?.value?.encryptionKey || null
  if (k) _circleEncKeys.set(circleId, k)
  return k
}

// Open (creating on first use) our own last-known core for a circle, cached.
const _lastKnownSelfOpening = new Map() // circleId -> promise, so callers share one open
async function ensureSelfLastKnownCore (circleId) {
  const core = _lastKnownSelfCores.get(circleId)
  if (core && !selfCoreBroken(core)) return core
  let opening = _lastKnownSelfOpening.get(circleId)
  if (!opening) {
    opening = openSelfLastKnownCore(circleId, core).finally(() => _lastKnownSelfOpening.delete(circleId))
    _lastKnownSelfOpening.set(circleId, opening)
  }
  return opening
}

async function openSelfLastKnownCore (circleId, broken) {
  const encKey = await circleEncKeyHex(circleId)
  // Refuse to write positions in the clear. If this circle is encrypted (its
  // joined record carries an encryptionKey) but we could not resolve one, the
  // right move is to write nothing this round rather than publish coordinates
  // a blind seeder could read. The caller retries on the next fix, by which
  // time the key normally resolves. A genuinely legacy unencrypted circle has
  // no `encrypted` flag and proceeds as before.
  if (!encKey && await circleIsEncrypted(circleId)) {
    mark('lastknown:refused-plaintext', { cid: circleId.slice(0, 8) })
    return null
  }
  // A crash can leave this core behind what others hold of it. It only carries
  // the latest position, so start a new one and announce that.
  const nameKey = 'lastknownSelfName:' + circleId
  if (broken) {
    await _localDb.put(nameKey, 'self:' + Date.now())
    _lastKnownSelfCores.delete(circleId)
    _lastKnownAnnounced.delete(circleId)
    broken.close().catch(() => {})
    mark('lastknown:self-replaced', { cid: circleId.slice(0, 8) })
  }
  const name = (await _localDb.get(nameKey))?.value
  const core = openSelfCore(_store, circleId, encKey, name)
  await core.ready()
  _lastKnownSelfCores.set(circleId, core)
  return core
}

// Does this circle expect encryption? Read from the replicated circle row,
// which carries `encrypted: true` for every circle created since the
// blind-seeder proposal, with the local joined record as the fallback.
async function circleIsEncrypted (circleId) {
  try {
    const rec = await _localDb.get('circles:joined:' + circleId)
    if (rec?.value?.encryptionKey) return true
    const base = _circleBases.get(circleId)
    const row = base ? await base.view.get('circle') : null
    return row?.value?.encrypted === true
  } catch {
    // Unknown: assume encrypted. Withholding one position update is a far
    // smaller harm than publishing coordinates in the clear.
    return true
  }
}

// Persist the latest signed fix to our per-member core (append + clear earlier
// blocks so on-disk DATA stays O(1)). Runs alongside the live broadcast and the
// Autobase dual-write on every accepted location:update. Independent of base
// writability: the core is single-writer and entirely ours.
async function appendSelfLastKnown (circleId, value) {
  const core = await ensureSelfLastKnownCore(circleId)
  if (!core) return // refused rather than write in the clear; retried next fix
  await appendFix(core, value)
  scheduleDurabilityFlush()
  if (!_firstLastKnownWriteMarked.has(circleId)) {
    _firstLastKnownWriteMarked.add(circleId)
    mark('lastknown:first-write', { circleId: circleId.slice(0, 8) })
    reshipTrace()
  }
}

// Announce our last-known core key in the Autobase once per circle, so peers
// can discover and replicate the core. Writable-only (the announce is an
// Autobase op) and idempotent: skipped once the view already carries our
// current key. A single low-frequency op per member.
async function announceLastKnownCore (circleId) {
  if (_lastKnownAnnounced.has(circleId)) return
  const base = _circleBases.get(circleId)
  if (!base || !base.writable) return
  const core = await ensureSelfLastKnownCore(circleId)
  await core.ready()
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const coreKeyHex = b4a.toString(core.key, 'hex')
  const existing = await base.view.get('lastknownCore:' + ourKey).catch(() => null)
  if (existing?.value?.coreKey === coreKeyHex) { _lastKnownAnnounced.add(circleId); return }
  const announce = signValue({ pubkey: ourKey, coreKey: coreKeyHex, v: 1 }, _identity.secretKey)
  if (await safeAppend(base, { type: 'put', key: 'lastknownCore:' + ourKey, value: announce }, 'lastknownCore')) {
    _lastKnownAnnounced.add(circleId)
    mark('lastknown:announced', { circleId: circleId.slice(0, 8), coreKey: coreKeyHex.slice(0, 8) })
    reshipTrace()
  }
}

// Once per circle, add back the rows an older version of the app skipped
// (proposal 2026-12-28-skipped-rows). Tried once per launch until it works.
const _skippedRowsTried = new Set()
async function restoreSkippedRows (circleId, base) {
  if (_skippedRowsTried.has(circleId) || !base.writable || _degradedCircles.has(circleId)) return
  _skippedRowsTried.add(circleId)
  const doneKey = 'skippedRows:checked:' + circleId
  if (await _localDb.get(doneKey)) return
  const startedAt = Date.now()
  await base.update()
  const ops = await findSkippedRows(base)
  if (ops.length && !(await safeAppend(base, ops, 'skippedRows'))) return
  await _localDb.put(doneKey, { at: Date.now() })
  mark('skippedRows:checked', { circleId: circleId.slice(0, 8), added: ops.length, ms: Date.now() - startedAt })
  reshipTrace()
}

// Read peers' announced core keys from the view, open their cores (cached), and
// pull each tip into _lastKnownCache. Non-blocking with respect to snapshot: a
// not-yet-downloaded tip triggers a background fetch and lands on a later poll.
// Throttled per member+event tracing for the last-known fetch. This runs off
// the ~3s snapshot poll, so unthrottled marks would flood logcat; `force`
// bypasses it for one-shot outcomes (a fetch resolving or failing) that are
// rare and always worth seeing.
const _lastKnownDiagAt = new Map() // `${cid}:${pubkey}:${event}` -> ts
function diagLastKnown (circleId, pubkey, event, extra = {}, force = false) {
  const k = circleId + ':' + pubkey + ':' + event
  const now = Date.now()
  if (!force && !shouldEmit(_lastKnownDiagAt.get(k), now)) return
  _lastKnownDiagAt.set(k, now)
  mark('lastknown:' + event, { cid: circleId.slice(0, 8), peer: pubkey.slice(0, 8), ...extra })
}

async function refreshPeerLastKnown (circleId) {
  const base = _circleBases.get(circleId) ?? _oldBases.get(circleId)
  if (!base) return
  const ourKey = b4a.toString(_identity.publicKey, 'hex')
  const encKey = await circleEncKeyHex(circleId)
  let peerCores = _lastKnownPeerCores.get(circleId)
  if (!peerCores) { peerCores = new Map(); _lastKnownPeerCores.set(circleId, peerCores) }
  if (!_lastKnownCache.has(circleId)) _lastKnownCache.set(circleId, new Map())
  // Announced rows we could not use at all. A member whose row is missing or
  // fails verification never even gets a core opened, which looks identical
  // downstream to a fetch that failed.
  let announced = 0
  let unusable = 0
  const entries = []
  for await (const { key, value } of base.view.createReadStream({ gt: 'lastknownCore:', lt: 'lastknownCore:~' })) {
    const pubkey = key.slice('lastknownCore:'.length)
    if (pubkey === ourKey) continue
    announced++
    if (!value || typeof value.coreKey !== 'string') { unusable++; continue }
    if (value.pubkey !== pubkey || !verifyValue(value)) { unusable++; continue }
    let core = peerCores.get(pubkey)
    if (core && core.key && b4a.toString(core.key, 'hex') !== value.coreKey) {
      // The member replaced their core.
      core.close().catch(() => {})
      core = null
      _lastKnownPlaintextPeers.delete(circleId + ':' + pubkey)
    }
    if (!core) {
      core = openPeerCore(_store, value.coreKey, encKey)
      peerCores.set(pubkey, core)
    }
    entries.push({ pubkey, core })
    pullPeerTip(circleId, pubkey, core).catch(() => {})
  }
  // One coverage line per circle per throttle window: says at a glance whether
  // this is one stuck member or the whole path failing.
  if (shouldEmit(_lastKnownCoverageAt.get(circleId))) {
    _lastKnownCoverageAt.set(circleId, Date.now())
    const cache = _lastKnownCache.get(circleId)
    const summary = coverageSummary(entries.map(({ pubkey, core }) => ({
      pubkey,
      length: core?.length ?? 0,
      // contiguousLength >= length means the tip block is on disk here.
      tipLocal: (core?.contiguousLength ?? 0) >= (core?.length ?? 0) && (core?.length ?? 0) > 0,
      cachedTs: cache?.get(pubkey)?.ts,
    })))
    mark('lastknown:coverage', { cid: circleId.slice(0, 8), announced, unusable, ...summary })
  }
}
const _lastKnownCoverageAt = new Map()

// Download + cache a peer core's tip. readTip is non-blocking, so on a cold
// core we fire a bounded background fetch of the tip block and return; the next
// refresh reads it. Validates the signed value (signature + pubkey match) so a
// blind/forged block can't poison the cache, and is LWW on ts.
// Peers whose core we have established is written in the clear. Remembering
// them skips the doomed encrypted read on every subsequent poll, and keeps the
// recovery mark to once per peer instead of once per 3s tick.
const _lastKnownPlaintextPeers = new Set()

async function recoverPlaintextPeerTip (circleId, pubkey, core) {
  const seen = _lastKnownPlaintextPeers.has(circleId + ':' + pubkey)
  const plain = await readTipUnencrypted(_store, b4a.toString(core.key, 'hex'))
  // Verified exactly like an encrypted tip: nothing unsigned, and nothing
  // attributed to a member who did not sign it.
  if (!plain || plain.pubkey !== pubkey || !verifyValue(plain)) return false
  if (!seen) {
    _lastKnownPlaintextPeers.add(circleId + ':' + pubkey)
    mark('lastknown:tip-plaintext-recovered', { cid: circleId.slice(0, 8), peer: pubkey.slice(0, 8), len: core.length })
  }
  cacheLastKnownTip(circleId, pubkey, plain)
  return true
}

async function pullPeerTip (circleId, pubkey, core) {
  await core.ready()
  // Known-plaintext writer: go straight to the unencrypted read rather than
  // burning an attempt on a decrypt that cannot succeed.
  if (_lastKnownPlaintextPeers.has(circleId + ':' + pubkey)) {
    if (await recoverPlaintextPeerTip(circleId, pubkey, core)) return
  }
  try { await core.update({ wait: false }) } catch {}
  if (core.length === 0) {
    // Dead end 1: we have never learned this core's length, so we cannot even
    // name a block to ask for. Nothing here retries beyond the next poll, and
    // until 2026-07-24 it was completely silent (investigation: a peer stuck at
    // its pre-cutover position with no way to tell which step failed).
    diagLastKnown(circleId, pubkey, 'no-length', {})
    return
  }
  const detail = await readTipDetailed(core)
  const tip = detail.tip
  if (!tip) {
    // Dead end 2, now split by reason. 'absent' means the block genuinely is
    // not here and fetching is the right response. 'unparseable' means it IS
    // here and re-fetching is pointless - that is the infinite 5-second loop
    // observed on 2026-07-24, where three members' tips were "fetched" forever
    // and never cached.
    diagLastKnown(circleId, pubkey, 'tip-remote', { len: core.length, reason: detail.reason, bytes: detail.bytes ?? null, err: detail.err ?? null })
    if (detail.reason === 'unparseable') {
      // The writer published this block in the clear (proven on the Hudgins
      // circle 2026-07-24). Re-read it with encryption bypassed rather than
      // leaving the member permanently stuck at their pre-cutover position.
      // Verified below exactly like an encrypted tip, so nothing unsigned gets
      // in. Re-fetching would not help, so we never fall through to it.
      await recoverPlaintextPeerTip(circleId, pubkey, core)
      return
    }
    core.get(core.length - 1, { wait: true, timeout: PEER_TIP_FETCH_TIMEOUT_MS })
      .then((block) => diagLastKnown(circleId, pubkey, 'tip-fetched', { len: core.length, bytes: block ? block.length : 0 }, true))
      .catch((e) => diagLastKnown(circleId, pubkey, 'tip-fetch-failed', { len: core.length, err: e?.message }, true))
    return
  }
  if (tip.pubkey !== pubkey || !verifyValue(tip)) return
  cacheLastKnownTip(circleId, pubkey, tip)
}

// Rewrite our own last-known tip under encryption if the join-time race left it
// in the clear (2026-07-24). Runs once per circle at boot, fire-and-forget:
// recovery must not wait on the member happening to move, since the leak sits
// in the data until they write again.
async function healSelfLastKnownTip (circleId) {
  try {
    const encKey = await circleEncKeyHex(circleId)
    const core = encKey ? await ensureSelfLastKnownCore(circleId) : null
    if (!core || core.length === 0) return
    const detail = await readTipDetailed(core)
    const plain = detail.reason === 'unparseable'
      ? await readTipUnencrypted(_store, b4a.toString(core.key, 'hex'))
      : null
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    const verdict = shouldHealSelfTip({
      hasEncryptionKey: !!encKey,
      tipReason: detail.reason,
      recoveredPubkey: plain?.pubkey,
      ourPubkey: ourKey,
    })
    if (!verdict.heal) return
    if (!verifyValue(plain)) return
    // Same signed value, same ts: republished under encryption, not refreshed.
    await appendFix(core, plain)
    mark('lastknown:self-healed', { cid: circleId.slice(0, 8), ts: plain.ts })
  } catch (e) {
    mark('lastknown:self-heal-failed', { cid: circleId.slice(0, 8), err: e?.message })
  }
}

// LWW cache write for a verified peer tip. Shared by the normal (encrypted)
// path and the plaintext-recovery path so the freshness rule and the one-shot
// observability mark cannot drift apart between them.
function cacheLastKnownTip (circleId, pubkey, tip) {
  const cache = _lastKnownCache.get(circleId)
  if (!cache || !isUsablePosition(tip)) return
  const cur = cache.get(pubkey)
  if (cur && typeof cur.ts === 'number' && typeof tip.ts === 'number' && tip.ts <= cur.ts) return
  cache.set(pubkey, tip)
  observePeerBattery(circleId, tip).catch(() => {})
  // One-shot observability: the first peer tip we replicate + decrypt + cache
  // for a circle confirms the full last-known read path (announce -> open core
  // -> download tip -> verify -> cache), the slice-2a payoff (proposal
  // 2026-06-04).
  if (!_firstPeerLastKnownMarked.has(circleId)) {
    _firstPeerLastKnownMarked.add(circleId)
    mark('lastknown:peer-tip:first', { circleId: circleId.slice(0, 8), from: pubkey.slice(0, 8) })
    reshipTrace()
  }
}

// Collect the per-member last-known core keys known for a circle: our own self
// core plus every peer's announced `lastknownCore:` row from the view (which we
// can read but the blind seeder can't). Returned to the seeder over the
// admission channel so it can replicate + serve them (slice 2b).
async function collectLastknownCores (circleId) {
  const out = []
  const seen = new Set()
  try {
    const core = await ensureSelfLastKnownCore(circleId)
    await core.ready()
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    out.push({ pubkey: ourKey, coreKey: b4a.toString(core.key, 'hex') })
    seen.add(ourKey)
  } catch (e) { console.warn('[bare] collectLastknownCores self failed', e?.message) }
  const base = _circleBases.get(circleId)
  if (base) {
    try {
      for await (const { key, value } of base.view.createReadStream({ gt: 'lastknownCore:', lt: 'lastknownCore:~' })) {
        const pubkey = key.slice('lastknownCore:'.length)
        if (seen.has(pubkey)) continue
        if (!value || typeof value.coreKey !== 'string') continue
        if (value.pubkey !== pubkey || !verifyValue(value)) continue
        out.push({ pubkey, coreKey: value.coreKey })
        seen.add(pubkey)
      }
    } catch (e) { console.warn('[bare] collectLastknownCores view failed', e?.message) }
  }
  return out
}

// Re-push the circle's last-known core keys to every connected, confirmed
// seeder, but only when the set has changed since the last push (cheap
// signature compare) so the 5s sweep isn't chatty. The first push to a freshly
// confirmed seeder is driven by pushLastknownCoresToSeeder on its announce;
// this covers peer cores discovered afterward (slice 2b).
async function repushLastknownCoresToSeeders (circleId) {
  if (_memberAdmissionChannels.size === 0) return
  const cores = await collectLastknownCores(circleId)
  if (cores.length === 0) return
  const sig = cores.map((c) => c.pubkey + ':' + c.coreKey).sort().join('|')
  if (_lastSentLastknownSig.get(circleId) === sig) return
  let sent = 0
  for (const perConn of _memberAdmissionChannels.values()) {
    const entry = perConn.get(circleId)
    if (entry?.isSeeder && entry.sendLastknownCores && entry.sendLastknownCores(cores)) sent++
  }
  if (sent > 0) _lastSentLastknownSig.set(circleId, sig)
}

// Push the circle's current last-known core keys to one just-confirmed seeder
// (its admission entry). Used when a seeder's announce arrives so it gets the
// keys immediately, independent of the per-circle delta dedup (slice 2b).
async function pushLastknownCoresToSeeder (circleId, conn) {
  const entry = conn ? _memberAdmissionChannels.get(conn)?.get(circleId) : null
  if (!entry?.sendLastknownCores) return
  const cores = await collectLastknownCores(circleId)
  if (cores.length > 0) entry.sendLastknownCores(cores)
}

// Collect the circle's writer core keys from the live Autobase. Writers are
// identified by core key in this system (addWriter ops carry the writer key,
// not an identity pubkey), and the seeder keys its writerCores map by coreKey
// and uses pubkey only for its log line — so we pass the coreKey for both
// fields of the { pubkey, coreKey } wire shape. The founder's bootstrap core is
// included and de-duped seeder-side (it's already open there). Proposal
// 2026-05-19 slice 3d.
function collectCircleWriters (circleId) {
  const base = _circleBases.get(circleId)
  if (!base) return []
  const out = []
  const seen = new Set()
  const writers = base.activeWriters ? [...base.activeWriters] : []
  for (const w of writers) {
    if (!w?.core?.key) continue
    const coreKey = b4a.toString(w.core.key, 'hex')
    if (seen.has(coreKey)) continue
    seen.add(coreKey)
    out.push({ pubkey: coreKey, coreKey })
  }
  return out
}

// Re-push the circle's writer core keys to every connected, confirmed seeder,
// but only when the set has changed since the last push (cheap signature
// compare) so the 5s sweep isn't chatty. This is also the trigger that picks up
// a newly-added writer: the next sweep after the addWriter op linearizes sees a
// larger activeWriters set and pushes it. Proposal 2026-05-19 slice 3d.
function repushWriterCoresToSeeders (circleId) {
  if (_memberAdmissionChannels.size === 0) return
  const cores = collectCircleWriters(circleId)
  if (cores.length === 0) return
  const sig = cores.map((c) => c.coreKey).sort().join('|')
  if (_lastSentWriterSig.get(circleId) === sig) return
  let sent = 0
  for (const perConn of _memberAdmissionChannels.values()) {
    const entry = perConn.get(circleId)
    if (entry?.isSeeder && entry.sendWriterCores && entry.sendWriterCores(cores)) sent++
  }
  if (sent > 0) _lastSentWriterSig.set(circleId, sig)
}

// Push the circle's current writer core keys to one just-confirmed seeder, so it
// starts mirroring every member's core immediately on announce, independent of
// the per-circle delta dedup. Proposal 2026-05-19 slice 3d.
function pushWriterCoresToSeeder (circleId, conn) {
  const entry = conn ? _memberAdmissionChannels.get(conn)?.get(circleId) : null
  if (!entry?.sendWriterCores) return
  const cores = collectCircleWriters(circleId)
  if (cores.length > 0) entry.sendWriterCores(cores)
}

// Currently-visible member identity pubkeys for a circle (left/removed/hidden filtered
// out, same rule as snapshotCircle). Lean — only the pubkeys, for the cutover
// check. Proposal 2026-06-04 slice 3.
async function circleVisibleMemberPubkeys (view) {
  const leftAt = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'left:', lt: 'left:~' })) {
    if (typeof value?.leftAt === 'number') leftAt.set(key.slice('left:'.length), value.leftAt)
  }
  const removedAt = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'removed:', lt: 'removed:~' })) {
    if (typeof value?.ts === 'number') removedAt.set(key.slice('removed:'.length), value.ts)
  }
  // A member hidden as inactive (proposal 2026-10-06) is usually a dead
  // identity that will never announce a core, so it must not hold back the
  // cutover either.
  const hiddenAt = new Map()
  for await (const { key, value } of view.createReadStream({ gt: 'hidden:', lt: 'hidden:~' })) {
    if (typeof value?.ts === 'number') hiddenAt.set(key.slice('hidden:'.length), value.ts)
  }
  const out = []
  for await (const { value } of view.createReadStream({ gt: 'member:', lt: 'member:~' })) {
    const pubkey = value?.pubkey
    if (typeof pubkey !== 'string') continue
    if (memberHiddenByRemoved(removedAt.get(pubkey), value?.joinedAt)) continue
    if (memberHiddenByLeft(leftAt.get(pubkey), value?.joinedAt)) continue
    if (memberHiddenByHide(hiddenAt.get(pubkey), value?.joinedAt)) continue
    out.push(pubkey)
  }
  return out
}

// Recompute the phase-2 lastSeen-write cutover for a circle (off the hot path,
// from the 5s sweep). Stops the Autobase write once every visible member has
// announced a last-known core; reverts the moment an unsupported member appears
// or the keep-writing kill-switch is on. Proposal 2026-06-04 slice 3.
async function updateLastSeenCutover (circleId, base) {
  const wasActive = _lastSeenCutoverCircles.has(circleId)
  let active = false
  let members = []
  let announced = new Set()
  if (!_forceAutobaseLastSeen) {
    try {
      members = await circleVisibleMemberPubkeys(base.people)
      for await (const { key } of base.view.createReadStream({ gt: 'lastknownCore:', lt: 'lastknownCore:~' })) {
        announced.add(key.slice('lastknownCore:'.length))
      }
      active = allMembersAnnouncedCore(members, announced)
    } catch (e) {
      console.warn('[bare] updateLastSeenCutover failed', circleId, e?.message)
      active = false
    }
  }
  // One-shot diagnostic when the gate is held open: show how many members still
  // lack a core announce, so an operator can see why a circle hasn't stopped
  // growing yet (the unsupported peers). Re-armed when cutover later engages.
  if (!active && !_forceAutobaseLastSeen && members.length > 0 && !_cutoverBlockedMarked.has(circleId)) {
    const missing = members.filter((pk) => !announced.has(pk)).length
    if (missing > 0) {
      _cutoverBlockedMarked.add(circleId)
      mark('lastseen:cutover-blocked', { circleId: circleId.slice(0, 8), members: members.length, announced: announced.size, missing })
      reshipTrace()
    }
  }
  if (active === wasActive) return
  if (active) {
    _lastSeenCutoverCircles.add(circleId)
    _cutoverBlockedMarked.delete(circleId) // re-arm the blocked diagnostic
    mark('lastseen:cutover', { circleId: circleId.slice(0, 8), members: members.length })
  } else {
    _lastSeenCutoverCircles.delete(circleId)
    mark('lastseen:cutover-reverted', { circleId: circleId.slice(0, 8), reason: _forceAutobaseLastSeen ? 'kill-switch' : 'member-unsupported' })
  }
  reshipTrace()
}

// Flip the keep-writing kill-switch and persist it. When enabled, the Autobase
// lastSeen write resumes for every circle (cutover reverts on the next sweep).
async function setForceAutobaseLastSeen (enabled) {
  _forceAutobaseLastSeen = !!enabled
  await _localDb.put('config:forceAutobaseLastSeen', { enabled: _forceAutobaseLastSeen, setAt: Date.now() }).catch(() => {})
  if (_forceAutobaseLastSeen) {
    for (const circleId of Array.from(_lastSeenCutoverCircles)) {
      _lastSeenCutoverCircles.delete(circleId)
      mark('lastseen:cutover-reverted', { circleId: circleId.slice(0, 8), reason: 'kill-switch' })
    }
  }
  mark('lastseen:force-autobase', { enabled: _forceAutobaseLastSeen })
  return _forceAutobaseLastSeen
}

// Register a protomux pair() notify on every conn so an OPEN frame
// from a peer for ANY circle id we know about gets a matching
// channel created lazily. Protomux behavior: when a remote opens a
// (protocol, id) without a local channel pending, the open is queued
// on info.incoming and _requestSession awaits our notify; if notify
// creates a matching channel during the await, the create call grabs
// the queued incoming entry and onopen fires on both sides; if not,
// protomux rejects the open. This is the canonical mechanism for
// "owner doesn't know a joiner is coming". Called from
// onSwarmConnection.
function registerPairNotify (conn) {
  const mux = Protomux.from(conn)
  mux.pair({ protocol: PAIR_PROTOCOL, id: null }, async (id) => {
    if (!id) return
    let circleIdStr
    try { circleIdStr = b4a.toString(id) } catch { return }
    const base = _moves.frozen(circleIdStr) ? null : _circleBases.get(circleIdStr)
    if (!base) {
      mark('pair:remote-open-no-base', { cid: circleIdStr.slice(0, 8) })
      return
    }
    mark('pair:remote-open-matched', { cid: circleIdStr.slice(0, 8), writable: !!base.writable })
    const ch = setupPairChannel({
      conn,
      circleId: circleIdStr,
      base,
      onWriterAdded: (writerKey) => {
        send({ event: 'circle:writer:added', data: { circleId: circleIdStr, writerKey } })
      },
      ...watcherPairOpts(circleIdStr),
      mark,
    })
    trackCircleChannel(circleIdStr, ch)
  })
}

// Collect a seed invite for every encrypted circle this device is in.
// Shared by circle:invite:seed:all (the manual bundle mint) and the
// seeder-sync channel's getBundle (auto-follow push). Legacy unencrypted
// circles are skipped + counted. Proposal amendments 2026-05-19/-05-20.
async function collectSeedInvites () {
  const inviterPublicKey = b4a.toString(_identity.publicKey, 'hex')
  const entries = []
  let skipped = 0
  for await (const { value } of _localDb.createReadStream({
    gt: 'circles:joined:',
    lt: 'circles:joined:~',
  })) {
    if (!value || !value.circleId || value.movedTo) continue
    if (!value.encryptionKey) { skipped++; continue }
    const { circleId, name, circleKey, bootstrap } = value
    let viewRow = null
    const base = _circleBases.get(circleId)
    if (base) { try { viewRow = await base.view.get('circle') } catch (e) { /* view not ready */ } }
    // Defense-in-depth (bugfix 2026-06-19): never emit a seed invite whose
    // circleId disagrees with the founder-written circle.id in our own
    // (decryptable) view. Such a record is a franken (one circle's id glued onto
    // another's bootstrap) and would enroll a phantom duplicate on the blind
    // seeder, which cannot self-validate the binding. Skip it. Only fires on a
    // positive mismatch — an un-replicated view (id undefined) is not blocked.
    if (inviteCircleIdMismatch(circleId, viewRow?.value)) {
      console.warn('[bare] skip seed invite: circleId mismatch', circleId.slice(0, 8))
      continue
    }
    // Prefer the live view name (what the app shows + what tracks renames) over
    // the circles:joined cache, which freezes at join-time on non-renamer
    // devices and otherwise leaks a stale / duplicated name into the seed
    // invite. Falls back to the cache when the view hasn't replicated yet.
    const inviteName = resolveCircleName(name, viewRow)
    const invite = buildSeedInvite({ circleId, name: inviteName, circleKey, bootstrap, inviterPublicKey })
    entries.push({ circleId, name: inviteName, invite })
  }
  return { entries, skipped }
}

// Is this pubkey a followed seeder (auto-enroll new circles into it)?
// Proposal amendment 2026-05-20 (blind-seeder auto-follow).
async function isFollowedSeeder (pubkeyHex) {
  if (typeof pubkeyHex !== 'string' || pubkeyHex.length !== 64) return false
  const row = await _localDb.get('seederfollow:' + pubkeyHex).catch(() => null)
  return !!row?.value
}

// Re-push the seed bundle over every open member-side sync channel. Each
// channel's getBundle re-checks followed-status at send time, so this
// both feeds new circles to existing followed seeders and starts feeding
// a seeder the moment its follow toggle is flipped on.
async function repushFollowedSeeders () {
  for (const entry of _memberSyncChannels) {
    try { await entry.resend() } catch {}
  }
}

// Seed-mode trust gate: is this pubkey the inviter of a circle this
// seeder is already enrolled in? Only such members may auto-push more
// circles over the sync channel, so a random peer can't spam the seeder
// into enrolling. Proposal amendment 2026-05-20 (blind-seeder auto-follow).
async function isKnownInviter (pubkeyHex) {
  if (typeof pubkeyHex !== 'string' || pubkeyHex.length === 0) return false
  for await (const { value } of _localDb.createReadStream({
    gt: 'seeder:enrolled:',
    lt: 'seeder:enrolled:~',
  })) {
    if (value?.inviter === pubkeyHex) return true
  }
  return false
}

// ── PeerLoom Seeder (proposals/2026-10-13-peerloom-seeder.md) ────────────────
// The shared seeder for every PeerLoom app. A member pairs this device with one
// from the link its dashboard shows, then adds it to circles with a signed
// `pseeder:{seederKey}` row (src/lib/peerloomSeeder.js). Every member registers
// each circle with every seeder its rows name, through blind-peering, which
// follows new writers itself. Ported from PearCal (pearcal-native #340). The
// seeder never gets the circle key or the encryption key.
//
// Seeder traffic dials with its own fixed key (`plsSeed` in the local db), not
// the identity: pairing runs on a short-lived swarm, which must not announce
// the main swarm's key, and the seeder need not learn the identity members see.
const PLS_LOCAL = 'plSeeder:'
const PLS_PROMPT_DISMISSED = 'plSeederPromptDismissed'
const PLS_SWEEP_MS = 5000
// blind-peering drops its connection to a seeder a few seconds after it last
// uploaded something, so a member that stays open learns nothing more from it.
// A pull visits each seeder the circles use, replicates for a while and leaves:
// at start, after registration changes, on foreground and once a minute while
// in the foreground.
const PLS_PULL_MS = 60 * 1000
const PLS_PULL_HOLD_MS = 15 * 1000
// The seeder keeps blocks it received in the last 90 days of each circle: the
// longest any circle history is kept (place arrivals, TRANSITION_RETENTION_MS).
const PLS_RETAIN_DAYS = 90
let _plsKeyPair = null
let _plsPeering = null
let _plsTimer = null
let _plsPullTimer = null
let _plsSweeping = null
let _plsAgain = null
let _plsPulling = null
const _plsRegistered = new Map() // circleId -> base key + sorted seeder keys
const _plsRetained = new Set() // seederKey + ':' + base key, retain sent this run

async function plsKeyPair () {
  if (_plsKeyPair) return _plsKeyPair
  let seed = (await _localDb.get('plsSeed').catch(() => null))?.value?.seed
  if (!seed) {
    seed = b4a.toString(require('hypercore-crypto').randomBytes(32), 'hex')
    await _localDb.put('plsSeed', { seed })
  }
  _plsKeyPair = require('hypercore-crypto').keyPair(b4a.from(seed, 'hex'))
  return _plsKeyPair
}

// The non-revoked seeders a circle's rows name.
async function plsSeedersOf (base) {
  const out = []
  if (!base?.view) return out
  try {
    for await (const { key, value } of base.view.createReadStream({ gt: plsRecord.PREFIX, lt: plsRecord.PREFIX + '~' })) {
      const k = plsRecord.parseRecordKey(key)
      if (k && value && !value.revoked) out.push(k)
    }
  } catch {}
  return out.sort()
}

// The swarm's DHT, direct first and through the relay after a failed
// holepunch to that seeder (a Start9 on the same network needs the relay).
let _plsDht = null
let _plsDhtBase = null
function plsDht () {
  if (!_plsDht || _plsDhtBase !== _swarm.dht) {
    _plsDhtBase = _swarm.dht
    _plsDht = relayingDht(_swarm.dht, { useRelay: () => _useRelay, relayKey: RELAY_PUBLIC_KEY })
  }
  return _plsDht
}

async function plsMakePeering () {
  _plsPeering = plsClient.createPeering({ dht: plsDht(), store: _store, keyPair: await plsKeyPair() })
}

async function plsSweepAll () {
  if (!_plsPeering || !_swarm) return
  let removed = false
  const wanted = new Map()
  for (const [circleId, base] of _circleBases) {
    const keys = await plsSeedersOf(base)
    const id = keys.length ? b4a.toString(base.key, 'hex') + '|' + keys.join(',') : ''
    wanted.set(circleId, { keys, id })
    const prev = _plsRegistered.get(circleId)
    if (prev) {
      const [prevBase, prevKeys] = prev.split('|')
      // A repaired circle mounts a new base; a revoked seeder leaves the list.
      if (prevBase !== b4a.toString(base.key, 'hex') || prevKeys.split(',').some((k) => !keys.includes(k))) removed = true
    }
  }
  for (const circleId of _plsRegistered.keys()) if (!_circleBases.has(circleId)) removed = true
  if (removed) {
    // blind-peering cannot forget one base, so start over.
    const old = _plsPeering
    await plsMakePeering()
    _plsRegistered.clear()
    await old.close().catch(() => {})
  }
  for (const [circleId, { keys, id }] of wanted) {
    if (!keys.length || _plsRegistered.get(circleId) === id) continue
    const base = _circleBases.get(circleId)
    if (!base) continue
    try { await base.ready() } catch { continue }
    _plsRegistered.set(circleId, id)
    _plsPeering.addAutobaseBackground(base, { keys: keys.map((k) => b4a.from(k, 'hex')), pick: keys.length })
    mark('pls:registered', { circle: circleId.slice(0, 8), seeders: keys.length })
    plsPull()
  }
}

// Ask each seeder this phone paired with to keep only the last
// PLS_RETAIN_DAYS of each circle (the seeder takes it only from paired
// devices). It answers only once it has this device's registration, so this
// runs after a pull and retries on the next one until it is accepted.
async function plsRetainAll (bySeeder) {
  const keyPair = await plsKeyPair()
  const asker = plsClient.createAsker({ dht: () => plsDht(), keyPair })
  // In parallel: one unreachable seeder must not hold up the others.
  await Promise.all([...bySeeder].map(async ([seederKey, list]) => {
    if (!(await _localDb.get(PLS_LOCAL + seederKey).catch(() => null))?.value) return
    for (const base of list) {
      const space = b4a.toString(base.key, 'hex')
      const id = seederKey + ':' + space
      if (_plsRetained.has(id)) continue
      try {
        await asker.ask(seederKey, { t: 'retain', bootstrap: space, days: PLS_RETAIN_DAYS })
        _plsRetained.add(id)
        mark('pls:retain', { seeder: seederKey.slice(0, 8), days: PLS_RETAIN_DAYS })
      } catch (e) { mark('pls:retain-failed', { seeder: seederKey.slice(0, 8), error: e?.message }) }
    }
  }))
}

async function plsPullAll () {
  if (!_swarm) return
  const bySeeder = new Map()
  for (const [, base] of _circleBases) {
    for (const k of await plsSeedersOf(base)) {
      if (!bySeeder.has(k)) bySeeder.set(k, [])
      bySeeder.get(k).push(base)
    }
  }
  if (!bySeeder.size) return
  const keyPair = await plsKeyPair()
  const reached = new Map()
  await Promise.all([...bySeeder].map(async ([seederKey, list]) => {
    const conn = plsDht().connect(b4a.from(seederKey, 'hex'), { keyPair })
    conn.on('error', () => {})
    _store.replicate(conn)
    const opened = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), PLS_PULL_HOLD_MS)
      conn.once('open', () => { clearTimeout(t); resolve(true) })
      conn.once('close', () => { clearTimeout(t); resolve(false) })
    })
    if (opened) reached.set(seederKey, list)
    const end = Date.now() + PLS_PULL_HOLD_MS
    while (opened && Date.now() < end && !conn.destroyed) {
      for (const base of list) {
        try {
          for (const w of (base.activeWriters || [])) if (w?.core?.update) await w.core.update().catch(() => {})
          await base.update()
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    conn.destroy()
  }))
  // Only seeders this visit reached; an unreachable one would cost timeouts.
  await plsRetainAll(reached)
}

function plsPull () {
  if (_plsPulling) return _plsPulling
  _plsPulling = plsPullAll().catch((e) => console.warn('[pls] pull failed:', e?.message)).finally(() => { _plsPulling = null })
  return _plsPulling
}

function plsSweep () {
  if (!_plsSweeping) {
    _plsSweeping = plsSweepAll().catch((e) => console.warn('[pls] sweep failed:', e?.message)).finally(() => { _plsSweeping = null })
    return _plsSweeping
  }
  if (!_plsAgain) _plsAgain = _plsSweeping.then(() => { _plsAgain = null; return plsSweep() })
  return _plsAgain
}

function startPeerloomSeeding () {
  if (_plsTimer || !_swarm) return
  plsMakePeering().then(() => {
    _plsTimer = setInterval(() => plsSweep(), PLS_SWEEP_MS)
    _plsPullTimer = setInterval(() => { if (_appForeground) plsPull() }, PLS_PULL_MS)
    plsSweep()
  }).catch((e) => console.warn('[pls] start failed:', e?.message))
}

async function plsCircleAuth (base) {
  const circle = (await base.view.get('circle').catch(() => null))?.value || null
  return { circle, ownerKey: circle?.ownerKey || null, coowners: await readCoowners(base.view) }
}

// Add (on) or revoke (off) a seeder in one circle. Throws when this device may
// not change that row.
async function plsWriteRow (circleId, seederKey, on) {
  const base = _circleBases.get(circleId)
  if (!base) throw new Error('unknown circle: ' + circleId)
  if (!base.writable) throw new Error('This phone cannot write to that circle yet')
  const me = b4a.toString(_identity.publicKey, 'hex')
  const existing = (await base.view.get(plsRecord.recordKey(seederKey)).catch(() => null))?.value || null
  const { ownerKey, coowners } = await plsCircleAuth(base)
  if (!plsRecord.canChange({ me, existing, ownerKey, coowners })) throw new Error('Only the circle owner, a co-owner or whoever added this seeder can change it')
  if (!existing && !on) return
  if (existing && !!existing.revoked === !on) return
  const row = plsRecord.buildRecord({ seederKey, writer: me, existing, revoked: !on })
  await base.append({ type: 'put', key: plsRecord.recordKey(seederKey), value: signValue(row, _identity.secretKey) })
  plsSweep()
}

async function plsPair (link) {
  const keyPair = await plsKeyPair()
  // A short-lived swarm with the fixed key, so the seeder trusts that key.
  const temp = new Hyperswarm({
    keyPair,
    relayThrough: (force, s) => relayThroughFor({ force, randomized: s?.dht?.randomized, useRelay: _useRelay, relayKey: RELAY_PUBLIC_KEY }),
  })
  try {
    const { seederKey, style } = await plsClient.pair({ swarm: temp, link, app: 'PearCircle' })
    await _localDb.put(PLS_LOCAL + seederKey, { seederKey, style, pairedAt: Date.now() })
    // Back up every circle this phone is in; the person can untick them.
    const added = []
    for (const circleId of _circleBases.keys()) {
      try { await plsWriteRow(circleId, seederKey, true); added.push(circleId) } catch (e) { console.warn('[pls] add to circle failed:', e?.message) }
    }
    mark('pls:paired', { seeder: seederKey.slice(0, 8), circles: added.length })
    return { seederKey, circles: added.length }
  } finally {
    await temp.destroy().catch(() => {})
  }
}

// Seeders this phone paired with plus any a circle still uses, each with its
// circles, and whether to show the note that PeerLoom Seeder exists. A seeder
// every circle has removed and this phone is not paired with is left out.
async function plsList () {
  const me = b4a.toString(_identity.publicKey, 'hex')
  const seeders = new Map()
  const entry = (k) => { if (!seeders.has(k)) seeders.set(k, { seederKey: k, paired: false, pairedAt: null, circles: [] }); return seeders.get(k) }
  for await (const { value } of _localDb.createReadStream({ gt: PLS_LOCAL, lt: PLS_LOCAL + '~' })) {
    if (value?.seederKey) Object.assign(entry(value.seederKey), { paired: true, pairedAt: value.pairedAt })
  }
  const perCircle = []
  let oldSeeders = 0
  for (const [circleId, base] of _circleBases) {
    const rows = new Map()
    try {
      for await (const { key, value } of base.view.createReadStream({ gt: plsRecord.PREFIX, lt: plsRecord.PREFIX + '~' })) {
        const k = plsRecord.parseRecordKey(key)
        if (!k) continue
        rows.set(k, value)
        if (value && !value.revoked) entry(k)
      }
      for await (const { value } of base.view.createReadStream({ gt: 'seeder:', lt: 'seeder:~' })) {
        if (value && !value.revoked && !value.left) oldSeeders++
      }
    } catch {}
    const auth = await plsCircleAuth(base)
    const names = new Map()
    try {
      for await (const { key, value } of base.people.createReadStream({ gt: 'member:', lt: 'member:~' })) names.set(key.slice('member:'.length), value?.displayName)
    } catch {}
    perCircle.push({ circleId, rows, auth, names })
  }
  for (const s of seeders.values()) {
    for (const { circleId, rows, auth, names } of perCircle) {
      if (auth.circle?.deleted) continue
      const row = rows.get(s.seederKey) || null
      s.circles.push({
        circleId,
        name: auth.circle?.name || 'Circle',
        on: !!row && !row.revoked,
        addedBy: row?.addedBy || null,
        addedByName: row?.addedBy === me ? 'you' : (names.get(row?.addedBy) || null),
        canChange: plsRecord.canChange({ me, existing: row, ownerKey: auth.ownerKey, coowners: auth.coowners }),
      })
    }
  }
  const dismissed = !!(await _localDb.get(PLS_PROMPT_DISMISSED).catch(() => null))?.value
  return { seeders: [...seeders.values()], showPrompt: oldSeeders > 0 && seeders.size === 0 && !dismissed }
}

// Stop using a seeder from this phone: take it off the circles this phone may
// change and forget the pairing, then ask it to drop those circles (after its
// 7-day grace, unless someone else still backs them up there). Returns the
// circles that keep it because someone else added it.
async function plsForget (seederKey) {
  const keyPair = await plsKeyPair()
  const me = b4a.toString(_identity.publicKey, 'hex')
  const drops = []
  const kept = []
  for (const [circleId, base] of _circleBases) {
    const row = (await base.view.get(plsRecord.recordKey(seederKey)).catch(() => null))?.value
    if (!row || row.revoked) continue
    const { circle, ownerKey, coowners } = await plsCircleAuth(base)
    if (plsRecord.canChange({ me, existing: row, ownerKey, coowners })) {
      await plsWriteRow(circleId, seederKey, false).catch(() => {})
    } else {
      const member = (await base.people.get('member:' + row.addedBy).catch(() => null))?.value
      kept.push({ circleId, name: circle?.name || 'Circle', addedByName: member?.displayName || null })
    }
    drops.push(b4a.toString(base.key, 'hex'))
  }
  await _localDb.del(PLS_LOCAL + seederKey)
  plsSweep()
  // In the background, so an offline seeder does not hold up the screen. One
  // asker, so the requests go one after another over one connection at a
  // time: parallel connections from the same key lost requests (the seeder
  // keeps one connection per peer).
  const asker = plsClient.createAsker({ dht: () => plsDht(), keyPair })
  for (const bootstrap of drops) {
    asker
      .ask(seederKey, { t: 'drop', bootstrap, afterMs: PLS_DROP_GRACE_MS }, 10000)
      .then(() => mark('pls:drop', { seeder: seederKey.slice(0, 8) }))
      .catch((e) => mark('pls:drop-failed', { seeder: seederKey.slice(0, 8), error: e?.message }))
  }
  return { ok: true, kept }
}

// Write a signed seeder:{pubkey} admission row. Extracted from the
// circle:seeder:approve IPC so the auto-approve path (followed seeders)
// can reuse it. Proposal 2026-05-19 slice 3d + 2026-05-20 amendment.
async function approveSeederRow (circleId, pubkey, label) {
  const base = _circleBases.get(circleId)
  if (!base) throw new Error('unknown circle: ' + circleId)
  if (!base.writable) throw new Error('not yet a writer for this circle')
  const existingNode = await base.view.get('seeder:' + pubkey).catch(() => null)
  const existing = existingNode?.value ?? null
  const adminPubkeyHex = b4a.toString(_identity.publicKey, 'hex')
  const unsigned = buildSeederAdmission({
    seederPubkey: pubkey,
    adminPubkeyHex,
    label,
    existing,
    now: Date.now(),
  })
  if (!unsigned) throw new Error('cannot build admission row from given input')
  const signed = signValue(unsigned, _identity.secretKey)
  await base.append({ type: 'put', key: 'seeder:' + pubkey, value: signed })
  // updatedAt is the row's LWW clock; returned so circle:seeder:approve can
  // stamp the re-admit notice it pushes to the seeder (2026-06-11-seeder-readmit).
  return { ok: true, circleId, pubkey, reAdmit: existing !== null, updatedAt: unsigned.updatedAt }
}

// Member-side handler for a seeder's admission announce. A first-time
// announce (no seeder:{pubkey} row yet) is auto-admitted — the approval
// prompt was dropped (proposal amendment 2026-05-20): a blind seeder
// carries no encryption key, the row stays visible to every member, and
// revoke is one-tap, so a human consent gate added friction without
// payoff.
//
// Revocation is durable (proposal 2026-05-21-seeder-revocation-signal
// amendment, revises 2026-05-20): an announce from an *already-revoked*
// seeder is NOT a re-admission request. Re-admission is an explicit
// Settings action (circle:seeder:approve). Such an announce only means
// the seeder reconnected or mounted the circle late, so we re-send the
// revocation notice — this both keeps the revoke in force and closes the
// race where the seeder mounted the circle after we connected and so
// missed the connect-time notice.
async function handleSeederAnnounce (circleId, base, { pubkey, label, version }, conn) {
  // Record the seeder's reported build version regardless of admission state
  // (proposal 2026-06-05-seeder-update slice 1). Advisory + in-memory; surfaced
  // by circle:seeders:list for the app's "update available" flag.
  if (typeof pubkey === 'string') {
    if (typeof version === 'string' && version.length > 0) _seederVersions.set(pubkey, version)
    else if (!_seederVersions.has(pubkey)) _seederVersions.set(pubkey, null)
    // An announce is proof this seeder actually holds this circle, so stamp the
    // contact before any admission branching - a revoked or already-admitted
    // seeder is still a seeder we just heard from.
    recordSeederContact(circleId, pubkey)
  }
  const existingNode = await base.view.get('seeder:' + pubkey).catch(() => null)
  const existing = existingNode?.value ?? null
  // Already admitted (live, i.e. neither revoked nor left): nothing to admit,
  // but this announce confirms the peer is a live seeder, so hand it our
  // last-known core keys.
  if (existing && existing.revoked !== true && existing.left !== true) {
    mark('admission:dedup', { circleId, seeder: pubkey.slice(0, 8) })
    // Propagate an operator nickname change (proposal 2026-07-15-seeder-nickname):
    // if the seeder now announces a different name, rewrite the shared row so
    // every member converges on it. Only on an actual change + when writable.
    const nn = sanitizeSeederNickname(label)
    const cur = typeof existing.label === 'string' ? existing.label : null
    if (nn !== cur && base.writable) {
      try {
        await approveSeederRow(circleId, pubkey, nn) // null clears back to hex
        mark('seeder:nickname-updated', { circleId, seeder: pubkey.slice(0, 8) })
      } catch (e) {
        mark('seeder:nickname-update-failed', { circleId, err: e?.message ?? String(e) })
      }
    }
    markConnSeederAndPush(circleId, conn)
    return
  }
  // Already revoked: keep the revocation, re-send the notice, do not admit.
  // Revoke is a member trust decision (durable); re-admission is an explicit
  // Settings action, never a side effect of the seeder reconnecting.
  if (existing && existing.revoked === true) {
    mark('admission:announce-from-revoked', { circleId, seeder: pubkey.slice(0, 8) })
    const entry = conn ? _memberAdmissionChannels.get(conn)?.get(circleId) : null
    if (entry) {
      entry.sendRevoked(typeof existing.revokedAt === 'number' ? existing.revokedAt : null)
    }
    return
  }
  // No row yet — first admission — OR a `left` tombstone whose seeder is now
  // announcing again. Unlike `revoked`, `left` is not a member trust decision
  // (the seeder voluntarily left, or a member tidied a dead entry), so an
  // announce means it's back: auto-(re)admit resurrects it. buildSeederAdmission
  // preserves the original addedBy/addedAt and drops the `left` field, and LWW
  // (fresh updatedAt > leftAt) lets the admit out-date the tombstone.
  // Frictionless auto-admit (proposal 2026-06-17-seeder-leave-propagation).
  if (existing && existing.left === true) {
    mark('admission:announce-from-left', { circleId, seeder: pubkey.slice(0, 8) })
  }
  if (!base.writable) {
    mark('admission:not-writable', { circleId, seeder: pubkey.slice(0, 8) })
    return
  }
  try {
    await approveSeederRow(circleId, pubkey, sanitizeSeederNickname(label) ?? undefined)
    mark('admission:auto-admitted', { circleId, seeder: pubkey.slice(0, 8) })
    send({ event: 'seeder:admitted', data: { circleId, pubkey } })
    markConnSeederAndPush(circleId, conn)
  } catch (e) {
    mark('admission:auto-admit-failed', { circleId, err: e?.message ?? String(e) })
  }
}

// Mark a connection's admission entry as a confirmed seeder and immediately
// push the circle's last-known core keys to it (slice 2b).
function markConnSeederAndPush (circleId, conn) {
  const entry = conn ? _memberAdmissionChannels.get(conn)?.get(circleId) : null
  if (!entry) return
  entry.isSeeder = true
  pushLastknownCoresToSeeder(circleId, conn).catch(() => {})
  // Also hand the seeder every writer core key so it mirrors all members, not
  // just the founder's bootstrap (slice 3d).
  try { pushWriterCoresToSeeder(circleId, conn) } catch {}
}

// Member-side handler for a seeder's in-band "left" notice (proposal
// 2026-06-17-seeder-leave-propagation). The seeder operator left this circle,
// so write a `left` tombstone for its row — that hides it from the Seeders
// list entirely (vs `revoked`, which lingers for re-admit). The seeder pubkey
// is the connection's remote identity key; circleId is the trusted channel id.
async function handleSeederLeaveNotice (circleId, base, conn) {
  const pubkey = conn ? _connPubkey.get(conn) : null
  if (typeof pubkey !== 'string' || pubkey.length !== 64) return
  try {
    if (await writeSeederGone(circleId, base, pubkey)) {
      mark('seeder:left-noticed', { circleId, seeder: pubkey.slice(0, 8) })
      send({ event: 'seeder:left', data: { circleId, pubkey } })
    }
  } catch (e) {
    mark('seeder:left-notice-failed', { circleId, err: e?.message ?? String(e) })
  }
}

// Append a member-signed `left` tombstone for a seeder row. Shared by the
// in-band leave notice and the manual circle:seeder:remove IPC. Returns false
// (no-op) when there is no row, it is already left, or we can't write. A row
// that was `revoked` can still be turned into `left` (a revoked seeder the
// user also wants gone from the list) — buildSeederGone drops the revoked
// fields and the fresh updatedAt wins by LWW.
async function writeSeederGone (circleId, base, pubkey) {
  if (!base || !base.writable) return false
  const existingNode = await base.view.get('seeder:' + pubkey).catch(() => null)
  const existing = existingNode?.value ?? null
  if (!existing || existing.left === true) return false
  const byPubkeyHex = b4a.toString(_identity.publicKey, 'hex')
  const unsigned = buildSeederGone({ existing, byPubkeyHex, now: Date.now() })
  if (!unsigned) return false
  const signed = signValue(unsigned, _identity.secretKey)
  await base.append({ type: 'put', key: 'seeder:' + pubkey, value: signed })
  return true
}

// Re-admit a seeder in every circle this phone can write to where its row
// is revoked (the same steps as circle:seeder:approve).
async function reAdmitRevokedSeeder (pubkey) {
  for (const [circleId, base] of _circleBases) {
    if (!base.writable) continue
    const row = (await base.view.get('seeder:' + pubkey).catch(() => null))?.value
    if (!row?.revoked) continue
    try {
      const result = await approveSeederRow(circleId, pubkey)
      if (result?.reAdmit) {
        notifySeederAdmitted(circleId, pubkey, result.updatedAt)
        resumeSeederReplication(pubkey)
      }
      mark('seeder:pair:readmitted', { circleId: circleId.slice(0, 8), seeder: pubkey.slice(0, 8) })
    } catch (e) {
      mark('seeder:pair:readmit-failed', { circleId: circleId.slice(0, 8), err: e?.message ?? String(e) })
    }
  }
}

// Write seeder:{pubkey} admission rows for every followed seeder into a
// circle's autobase. Called on circle:create so an auto-followed
// seeder's admission lands immediately and locally — no dependence on a
// cross-device announce handshake. Proposal amendment 2026-05-20.
async function admitFollowedSeedersToCircle (circleId, base) {
  if (!base?.writable) return
  for await (const { value } of _localDb.createReadStream({
    gt: 'seederfollow:',
    lt: 'seederfollow:~',
  })) {
    const pubkey = value?.pubkey
    if (typeof pubkey !== 'string' || pubkey.length !== 64) continue
    try {
      await approveSeederRow(circleId, pubkey)
      mark('seeder:auto-admitted-followed', { circleId, seeder: pubkey.slice(0, 8) })
    } catch (e) {
      mark('seeder:auto-admit-failed', { circleId, err: e?.message ?? String(e) })
    }
  }
}

// Seed-mode swarm connection handler. Proposal 2026-05-19-blind-seeder-peers
// slice 3d. Pipes corestore replication (so encrypted blocks flow) and opens
// the admission Protomux channel for each enrolled circle whose topic is
// reachable through this connection.
// --- Seeder QR pairing (proposal 2026-06-22-seeder-qr-pairing) ---------------
// Seeder shows a QR = a one-time rendezvous topic + its pubkey; the phone scans
// it, joins the rendezvous, and pushes its seed bundle over a one-time
// pearcircle/seeder-pair/1 channel. No copy-paste; works headless/remote.
const SEEDER_PAIR_ENABLED = true                 // kill-switch (proposal §Rollback)
const SEEDER_PAIR_TTL_MS = 5 * 60 * 1000         // seed-side rendezvous lifetime (decision 2)
const SEEDER_PAIR_SCAN_TIMEOUT_MS = 60 * 1000    // phone-side give-up window
let _pairSession = null   // seed mode: { rv, topic, topicHex, ttlTimer }
let _pairScan = null      // member mode: { rv, topic, topicHex, seederKeyHex, timer, resolve }

// Seed side: open the receive channel for an active pairing session on a conn.
function setupSeederPairChannelFor (conn) {
  if (!_pairSession) return
  setupSeederPairChannel({
    conn,
    role: 'seed',
    rv: _pairSession.rv,
    // Progress beats for the dashboard (issue #179): "a phone is talking to me"
    // and "I am adding its circles now". Best-effort - a dropped beat only costs
    // the operator a nicer label, never the pairing itself.
    onPeer: () => {
      mark('seeder:pair:peer')
      try { send({ event: 'seeder:pair:progress', data: { stage: 'connected' } }) } catch {}
    },
    onBundle: async ({ invites }) => {
      const names = []
      let enrolled = 0
      try { send({ event: 'seeder:pair:progress', data: { stage: 'enrolling', count: invites.length } }) } catch {}
      for (const invite of invites) {
        try {
          const r = await enrollSeedInvite({ invite, localDb: _localDb, mountCircle: mountSeederCircle })
          if (r?.circleId) { enrolled++; if (!r.alreadyEnrolled) names.push(r.name || r.circleId.slice(0, 8)) }
        } catch (e) { mark('seeder:pair:enroll-failed', { err: e?.message ?? String(e) }) }
      }
      mark('seeder:pair:enrolled', { enrolled })
      try { send({ event: 'seeder:pair:result', data: { enrolled, names } }) } catch {}
      if (enrolled > 0) closeSeederPairSession('paired') // one-shot: pairing done
      return { enrolled, names }
    },
    mark,
  })
}

// Seed side: mint a fresh rendezvous + join its topic; return the QR link.
// Idempotent - re-opening returns the same live session's link.
async function openSeederPairSession () {
  if (!SEEDER_PAIR_ENABLED) return { error: 'pairing disabled' }
  const seederHex = b4a.toString(_identity.publicKey, 'hex')
  if (_pairSession) {
    return { link: buildSeederPairLink({ rv: _pairSession.rv, seeder: seederHex }), ttlMs: SEEDER_PAIR_TTL_MS, reused: true }
  }
  const rv = generateRendezvousKey()
  const topic = seederPairTopic(rv)
  const topicHex = b4a.toString(topic, 'hex')
  try { _swarm.join(topic, { server: true, client: true }) } catch (e) {
    return { error: 'join failed: ' + (e?.message ?? String(e)) }
  }
  const ttlTimer = setTimeout(() => closeSeederPairSession('ttl'), SEEDER_PAIR_TTL_MS)
  if (typeof ttlTimer.unref === 'function') ttlTimer.unref()
  _pairSession = { rv, topic, topicHex, ttlTimer }
  for (const conn of _seederActiveConns) setupSeederPairChannelFor(conn)
  mark('seeder:pair:open', { ttlMs: SEEDER_PAIR_TTL_MS })
  return { link: buildSeederPairLink({ rv, seeder: seederHex }), ttlMs: SEEDER_PAIR_TTL_MS }
}

function closeSeederPairSession (reason) {
  if (!_pairSession) return
  const s = _pairSession; _pairSession = null
  try { clearTimeout(s.ttlTimer) } catch {}
  try { _swarm.leave(s.topic) } catch {}
  mark('seeder:pair:closed', { reason })
}

// Member side: finish a scan (success or timeout), leave the rendezvous, resolve.
function finishPairScan (result) {
  if (!_pairScan) return
  const s = _pairScan; _pairScan = null
  try { clearTimeout(s.timer) } catch {}
  try { _swarm.leave(s.topic) } catch {}
  mark('seeder:pair:scan-finished', { ok: !!result.ok })
  try { s.resolve(result) } catch {}
}

// Member side: on a rendezvous connection, push the bundle ONLY if the
// authenticated remote pubkey equals the scanned seeder pubkey (the security
// anchor - circle secrets never go to an impostor who merely knows the topic).
function maybeSetupPairScanChannel (conn, remotePubkeyHex) {
  const session = _pairScan
  if (!session) return
  if (remotePubkeyHex !== session.seederKeyHex) {
    mark('seeder:pair:wrong-peer', { got: (remotePubkeyHex || '?').slice(0, 8), want: session.seederKeyHex.slice(0, 8) })
    return
  }
  setupSeederPairChannel({
    conn,
    role: 'member',
    rv: session.rv,
    getBundle: async () => {
      const { entries } = await collectSeedInvites()
      return entries.map((e) => e.invite)
    },
    onAck: async ({ enrolled, names }) => {
      // Follow the seeder so all FUTURE circles auto-push over the normal
      // circle-topic sync channels (no re-pairing). Same row shape as
      // circle:seeder:follow:set.
      try { await _localDb.put('seederfollow:' + session.seederKeyHex, { pubkey: session.seederKeyHex, since: Date.now() }) } catch {}
      // Scanning its code again is a deliberate choice, like Re-admit: the
      // list hides a seeder revoked from every circle, so this is the way back.
      await reAdmitRevokedSeeder(session.seederKeyHex)
      mark('seeder:pair:acked', { enrolled })
      finishPairScan({ ok: true, enrolled, names, seeder: session.seederKeyHex })
    },
    mark,
  })
}

function onSeederSwarmConnection (conn, info) {
  try { _store.replicate(conn) } catch (e) {
    console.warn('[bare] seeder replicate failed', e?.message)
  }
  // Track for post-mount admission-channel opening (auto-follow enrolls
  // circles after a connection already exists).
  _seederActiveConns.add(conn)
  conn.once('close', () => {
    _seederActiveConns.delete(conn)
    _seederAdmissionChannels.delete(conn)
  })
  const remotePublicKey = info?.publicKey ? b4a.toString(info.publicKey, 'hex') : null
  const seederPubkeyHex = b4a.toString(_identity.publicKey, 'hex')
  // Figure out which enrolled circles this connection belongs to. info.topics
  // is asymmetric (often empty on the announce side); fall back to "any
  // enrolled circle" so the announce reaches the member regardless of which
  // direction the connection went. Protomux unmatched channels are harmless.
  const candidateCircleIds = []
  if (info?.topics && info.topics.length > 0) {
    for (const topicBuf of info.topics) {
      const topicHex = b4a.toString(topicBuf, 'hex')
      const cid = _topicToCircle.get(topicHex)
      if (cid && _seederCircles.has(cid)) candidateCircleIds.push(cid)
    }
  } else {
    for (const cid of _seederCircles.keys()) candidateCircleIds.push(cid)
  }
  for (const circleId of candidateCircleIds) {
    const enrollment = _seederCircles.get(circleId)
    const handle = setupSeederAdmissionChannel({
      conn,
      role: 'seed',
      circleId,
      bootstrap: enrollment?.bootstrap,
      seederPubkey: seederPubkeyHex,
      // Global operator nickname wins; fall back to any per-enrollment label
      // (proposal 2026-07-15-seeder-nickname). Getter so a rename re-announces.
      label: () => _seederNickname ?? enrollment?.label ?? null,
      version: _seederVersion,
      onRevoked: handleSeederRevocationNotice,
      onAdmitted: handleSeederAdmittedNotice,
      onLastknownCores: handleSeederLastknownCores,
      onWriterCores: handleSeederWriterCores,
      mark,
    })
    trackSeederAdmissionChannel(conn, circleId, handle)
    if (remotePublicKey) {
      mark('seeder:announce-channel-open', { circleId, remote: remotePublicKey.slice(0, 8) })
    }
  }

  // Seeder-sync receiver (proposal amendment 2026-05-20, auto-follow). A
  // followed member pushes its full seed bundle here; auto-enroll any
  // circle not yet enrolled. Trust gate: only accept from a member that
  // is the inviter of an existing enrollment, so a random peer can't
  // spam this seeder into enrolling in arbitrary circles.
  setupSeederSyncChannel({
    conn,
    role: 'seed',
    onBundle: async ({ invites }) => {
      if (!await isKnownInviter(remotePublicKey)) {
        mark('seedersync:untrusted-push', { remote: (remotePublicKey || '?').slice(0, 8) })
        return
      }
      for (const invite of invites) {
        try {
          const r = await enrollSeedInvite({ invite, localDb: _localDb, mountCircle: mountSeederCircle })
          if (!r.alreadyEnrolled) mark('seedersync:auto-enrolled', { circleId: r.circleId })
        } catch (e) {
          mark('seedersync:enroll-failed', { err: e?.message ?? String(e) })
        }
      }
    },
    mark,
  })

  // One-time pairing receive channel, only while a pairing session is open
  // (the seeder is on the rendezvous topic only then). Proposal 2026-06-22.
  if (_pairSession) setupSeederPairChannelFor(conn)
}

// --- Stale-connection shedding (proposal 2026-06-01) ------------------------
// Addresses the "location lag while moving" limitation (TODO Bugs): a moving
// device's Hyperswarm socket dies on a network change without firing
// `network:changed`, and the dead socket lingers in the swarm's connection set
// until UDX's slow internal timeout, blocking a fresh connection and therefore
// replication of the fresh position. An earlier discovery.refresh() attempt
// failed because a new connection can't form while the dead one still occupies
// the set.
//
// HyperDHT already sends a 5s keepalive (empty frame) on every connection, but
// no secret-stream-level `timeout` is set, so dead-detection falls through to
// UDX. Two levers, both tunable:
//   1) PRIMARY: arm a secret-stream setTimeout on every connection. Inbound
//      data (incl. the peer's 5s keepalives) refreshes it, so a LIVE link
//      never trips; a DEAD link trips after STALE_CONN_TIMEOUT_MS and the
//      socket is destroyed, letting Hyperswarm redial a fresh one.
//   2) SECONDARY: a one-shot sendKeepAlive() nudge on demand (foreground +
//      movement) to solicit traffic and help the peer converge.
// On-device validated 2026-05-31 (drop at the 15s timeout, prompt redial when
// the peer was reachable, no lag observed while moving). STALE_CONN_PROBE_ENABLED
// is a kill-switch: flip to false to fall back to stock UDX-timeout behavior.
const STALE_CONN_PROBE_ENABLED = true
const STALE_CONN_TIMEOUT_MS = 15000   // > 2x the 5s DHT keepalive, so live links are safe
const CONN_PROBE_DEBOUNCE_MS = 3000   // min spacing between on-demand probes
let _lastConnProbeAt = 0

function armStaleConnTimeout (conn) {
  if (!STALE_CONN_PROBE_ENABLED || !STALE_CONN_TIMEOUT_MS) return
  if (typeof conn.setTimeout !== 'function') return
  try { conn.setTimeout(STALE_CONN_TIMEOUT_MS) } catch {}
}

// Solicit traffic on every active connection now (debounced). Does NOT reset
// the per-connection timeout (that would push detection out); it only writes
// an empty keepalive frame so the link exchanges data promptly.
function probeConnections (reason) {
  if (!STALE_CONN_PROBE_ENABLED) return
  const now = Date.now()
  if (now - _lastConnProbeAt < CONN_PROBE_DEBOUNCE_MS) return
  _lastConnProbeAt = now
  let probed = 0
  for (const conn of _activeConns) {
    if (typeof conn.sendKeepAlive !== 'function') continue
    try { conn.sendKeepAlive(); probed++ } catch {}
  }
  if (probed > 0) mark('conn:probe', { reason, probed })
}
// ----------------------------------------------------------------------------

async function onSwarmConnection (conn, info) {
  const remotePublicKey = b4a.toString(info.publicKey, 'hex')

  // Seeder revocation enforcement (slice 3d + 2026-05-19 amendment).
  // A seeder revoked in *every* circle it has a row in should stop
  // receiving blocks — but we must NOT destroy the connection. The
  // admission Protomux channel rides this same connection; destroying it
  // permanently bricks re-admission (the seeder could never re-announce,
  // making the proposal's "re-admit by writing a fresh row" impossible).
  // So: skip corestore replication for a revoked-everywhere seeder, but
  // keep the connection + admission channels alive. A seeder still
  // admitted in some circle keeps replicating — it is blind, so a
  // revoked circle's blocks are ciphertext to it (bandwidth cost only).
  // seeder:{pubkey} rows for the remote peer, captured per circle during
  // classification and reused below to emit revocation notices (proposal
  // 2026-05-21) without a second autobase read.
  const seederRowByCircle = new Map()
  let replicate = true
  try {
    const cls = await classifySeederConnection({
      remotePubkeyHex: remotePublicKey,
      circleIds: Array.from(_circleBases.keys()),
      getSeederRow: async (cid, pk) => {
        const base = _circleBases.get(cid)
        if (!base) return null
        const node = await base.view.get('seeder:' + pk)
        const row = node?.value ?? null
        seederRowByCircle.set(cid, row)
        return row
      },
    })
    if (cls === 'revoked-everywhere') {
      replicate = false
      mark('peer-filter:revoked-seeder-no-replicate', { remote: remotePublicKey.slice(0, 8) })
    }
  } catch {}
  if (conn.destroyed) return

  // Pipe corestore replication first so cores can negotiate before we
  // emit peer:connected — UI typically calls circle:get right after that
  // event and we want the view to be fresh. Skipped for a revoked-
  // everywhere seeder; the admission channels below still get set up so
  // the seeder can re-announce.
  if (replicate) { _store.replicate(conn); _replicatingConns.add(conn) }
  _activeConns.add(conn)
  _connPubkey.set(conn, remotePublicKey)
  // Drop this socket fast if it goes silent (proposal 2026-06-01).
  armStaleConnTimeout(conn)
  registerPairNotify(conn)
  registerLiveNotify(conn)
  _invites.onConnection(conn)

  // info.topics is asymmetric on real-DHT connections: the lookup side may
  // have it populated, the announce side often does not. Setting up the
  // pair channel for every known circle is safe — protomux only matches
  // when both sides open the same protocol+id, and unmatched channels
  // don't affect corestore replication.
  for (const [circleId, base] of _circleBases) {
    if (_moves.frozen(circleId)) continue
    const ch = setupPairChannel({
      conn,
      circleId,
      base,
      onWriterAdded: (writerKey) => {
        send({ event: 'circle:writer:added', data: { circleId, writerKey } })
      },
      ...watcherPairOpts(circleId),
      mark,
    })
    trackCircleChannel(circleId, ch)
    // Seeder admission receiver. Proposal 2026-05-19 slice 3d. Unmatched
    // channels (peer isn't a seeder) close harmlessly. The announce
    // handler dedupes / auto-approves / emits seeder:announced.
    //
    // revokedNotice: if this circle has revoked the remote peer as a
    // seeder, the channel pushes a content-blind revocation notice on
    // open so the seeder's dashboard stops listing the circle (proposal
    // 2026-05-21). Non-seeder peers have no seeder:{pubkey} row, so
    // revocationNoticeFor returns null and nothing is sent.
    setupMemberAdmissionChannel(conn, circleId, base).catch(() => {})
    // Ephemeral live-position channel (proposal 2026-06-04 phase 1).
    setupLiveChannelFor(conn, circleId)
  }

  // Member-side seeder-sync channel (proposal amendment 2026-05-20,
  // auto-follow). Set up on every connection — getBundle only emits the
  // seed bundle when the remote is a followed seeder, so a channel to a
  // plain member peer stays idle. Registered in _memberSyncChannels so
  // circle:create / circle:join / the follow toggle can re-push.
  const syncChannel = setupSeederSyncChannel({
    conn,
    role: 'member',
    getBundle: async () => {
      if (!await isFollowedSeeder(remotePublicKey)) return []
      const { entries } = await collectSeedInvites()
      return entries.map((e) => e.invite)
    },
    mark,
  })
  if (syncChannel) {
    const entry = { resend: syncChannel.resend }
    _memberSyncChannels.add(entry)
    conn.once('close', () => _memberSyncChannels.delete(entry))
  }

  // Seeder-pairing: if a scan is in progress and this connection's authenticated
  // remote is the scanned seeder, push the bundle. Proposal 2026-06-22.
  if (_pairScan) maybeSetupPairScanChannel(conn, remotePublicKey)

  // Peer tracking: prefer info.topics, fall back to all circles we both
  // could be on. The fallback over-counts when the remote isn't actually
  // in our circle, but in v1 we only accept connections on circle topics
  // we joined, so practically this matches.
  const matchedCircleIds = []
  if (info.topics && info.topics.length > 0) {
    for (const topicBuf of info.topics) {
      const topicHex = b4a.toString(topicBuf, 'hex')
      const circleId = _topicToCircle.get(topicHex)
      if (circleId) matchedCircleIds.push(_moves.lastOf(circleId))
    }
  } else {
    for (const circleId of _circleBases.keys()) matchedCircleIds.push(circleId)
  }

  for (const circleId of matchedCircleIds) {
    const peers = _circlePeers.get(circleId)
    if (peers) peers.add(remotePublicKey)
    if (!_firstPeerMarked.has(circleId)) {
      _firstPeerMarked.add(circleId)
      mark('peer:first-connected', { circleId, remote: remotePublicKey.slice(0, 8) })
    } else {
      mark('peer:reconnected', { circleId, remote: remotePublicKey.slice(0, 8) })
    }
    send({ event: 'peer:connected', data: { circleId, remotePublicKey } })
  }
  conn.on('close', () => {
    _activeConns.delete(conn)
    _replicatingConns.delete(conn)
    _memberAdmissionChannels.delete(conn)
    liveChannelDropConn(conn)
    _connPubkey.delete(conn)
    for (const circleId of matchedCircleIds) {
      const peers = _circlePeers.get(circleId)
      if (peers) peers.delete(remotePublicKey)
      mark('peer:disconnected', { circleId, remote: remotePublicKey.slice(0, 8) })
      send({ event: 'peer:disconnected', data: { circleId, remotePublicKey } })
    }
  })
  conn.on('error', (err) => {
    const msg = err?.message ?? String(err)
    // Distinguish our timeout-driven drop (proposal 2026-06-01) from other
    // errors so the on-device trace can confirm stale sockets are being shed.
    if (msg.includes('timed out')) {
      mark('conn:stale-dropped', { remote: remotePublicKey.slice(0, 8), timeoutMs: STALE_CONN_TIMEOUT_MS })
    }
    mark('peer:error', { remote: remotePublicKey.slice(0, 8), err: msg })
  })
}

// --- Store maintenance: bound the RocksDB write-ahead log ------------------
// The corestore backend (rocksdb-native) only flushes its in-memory memtable
// to an on-disk SST when the write buffer fills (the 64 MB default) or on a
// clean close. A location-sharing app appends lastSeen on every fix, so on a
// device that's actively moving the WAL grows fast -- meanwhile the app is far
// more often OS-killed or swiped away than closed cleanly, so the 64 MB
// auto-flush is usually the FIRST flush a busy device ever attempts. Replaying
// a 60 MB+ WAL on the next cold start (plus rebuilding the Autobase view on top
// of it) blows memory and trips Android's 5 s ANR watchdog before the
// post-recovery flush can finish, wedging the app in a crash loop where Circles
// never load (root cause, device 4fc221b3 -- a 62 MB WAL of 202k entries, ~80%
// lastSeen overwrites/deletes).
//
// Fix: flush the memtable to SST on a fixed cadence and whenever the app
// backgrounds. Each flush truncates the WAL, so cold-start replay stays cheap
// and no single flush is ever large enough to lose the ANR race. Flushing an
// empty memtable is a RocksDB no-op (creates no stray SST), so the idle cost is
// ~zero. This is the canonical lever -- Corestore.suspend() flushes via the
// same `storage.db.flush()` call. Belt to the lastSeen-ephemeral fix's braces:
// this bounds the damage from any high-frequency write path, present or future.
// --- Migration nudge: post + retry (proposals 2026-06-17, 2026-07-24) -------
// Append the owner-signed `supersede:{newCircleId}` record to the OLD circle.
// Every base touch is bounded: the circles an owner supersedes are typically
// the wedged ones, where an unbounded view read or append hangs forever - and
// the dispatcher awaits handlers serially, so that would freeze the whole
// worklet (proposal 2026-06-03 / 06-03c). Returns { ok } or { ok: false,
// reason }; the reason drives both the retry rules and the user-facing copy.
async function postSupersede (oldCircleId, newCircleId) {
  const base = _circleBases.get(oldCircleId)
  if (!base) return { ok: false, reason: 'unknown_old_circle' }
  const ourKeyHex = b4a.toString(_identity.publicKey, 'hex')
  const { value: circleRow, timedOut: rowTimedOut } = await withTimeout(base.view.get('circle'), READ_TIMEOUT_MS)
  // Ownership: prefer the replicated row, fall back to our own joined record
  // when the view can't be read (wedged or still-rebuilding base), which would
  // otherwise read as "not the owner" for the actual owner. The wire still
  // enforces ownership - applyCircleNodes verifies the signature against the
  // circle's ownerKey on every receiver - so this fallback only decides
  // whether we bother appending.
  const oldRec = await _localDb.get('circles:joined:' + oldCircleId)
  const ownerKey = circleRow?.value?.ownerKey ?? (oldRec?.value?.role === 'owner' ? ourKeyHex : null)
  // A co-owner posts with `by` (proposal 2026-10-06-owner-continuity), once
  // the whole circle can apply it.
  let coownerPost = false
  if (ownerKey !== ourKeyHex && circleRow?.value) {
    const standing = await ownerStanding(oldCircleId, base).catch(() => null)
    coownerPost = !!(standing && standing.isCoowner && standing.ready)
  }
  // Neither owner nor an eligible co-owner: nothing to post. A benign no-op
  // rather than an error.
  if (ownerKey !== ourKeyHex && !coownerPost) return { ok: false, reason: rowTimedOut ? 'circle_unreadable' : 'not_owner' }
  // Once anyone was removed from the old circle nothing is posted: the owner
  // sends the new invite to the people they want.
  const { value: removed } = await withTimeout(someoneWasRemoved(base.view), READ_TIMEOUT_MS)
  if (removed === undefined) return { ok: false, reason: 'circle_unreadable' }
  if (removed) return { ok: false, reason: 'someone_removed' }
  if (!base.writable) return { ok: false, reason: 'not_writable' }

  // Build the new circle's invite from its persisted joined record (same fields
  // circle:invite uses). The owner must already hold the new circle.
  const newRec = await _localDb.get('circles:joined:' + newCircleId)
  if (!newRec?.value) return { ok: false, reason: 'unknown_new_circle' }
  const { circleKey, bootstrap, encryptionKey, name } = newRec.value
  const invite = buildInvite({ circleId: newCircleId, name, circleKey, bootstrap, encryptionKey, inviterPublicKey: ourKeyHex })

  // ownerKey is the signer field (verifyValueWithSigner against 'ownerKey'),
  // and the apply branch cross-checks it equals the circle row's ownerKey.
  const value = signValue({
    newCircleId,
    name,
    invite,
    ownerKey,
    ...(coownerPost ? { by: ourKeyHex } : {}),
    postedAt: Date.now(),
    v: 1,
  }, _identity.secretKey)
  const { ok, timedOut } = await raceAppend(base.append({ type: 'put', key: 'supersede:' + newCircleId, value }), APPEND_TIMEOUT_MS)
  if (!ok) {
    mark('circle:supersede:append-failed', { cid: oldCircleId.slice(0, 8), timedOut })
    return { ok: false, reason: timedOut ? 'append_timeout' : 'append_failed' }
  }
  return { ok: true }
}

// Local-only pending row (never replicated) recording that an owner's migration
// nudge still owes the old circle a successful post. Keyed by the OLD circle,
// which is where the record has to land and is also the circle the UI badges.
const SUPERSEDE_PENDING_PREFIX = 'supersede:pending:'
// Mirrors the pending set in memory so circles:getAll can badge a row without a
// per-poll DB read. Rebuilt from disk at init.
const _supersedePending = new Map() // oldCircleId -> { newCircleId, attempts }

// Fold the outcome of one post into the pending state. A success clears it, a
// terminal failure drops it (waiting cannot change the answer), a retryable one
// keeps it with the attempt tally bumped. `manual` resets the tally, so an
// owner's explicit tap always buys a fresh run of automatic attempts.
async function recordSupersedeOutcome (oldCircleId, newCircleId, result, manual = false) {
  const key = SUPERSEDE_PENDING_PREFIX + oldCircleId
  const prev = _supersedePending.get(oldCircleId) ?? null
  const next = supersedePendingNext({ prev, newCircleId, result, manual })
  if (next.action === 'none') return
  if (next.action === 'clear') {
    mark(result?.ok ? 'circle:supersede:posted' : 'circle:supersede:retry-abandoned',
      { cid: oldCircleId.slice(0, 8), attempts: prev?.attempts ?? 0, reason: result?.reason })
    _supersedePending.delete(oldCircleId)
    await _localDb.del(key).catch(() => {})
    return
  }
  _supersedePending.set(oldCircleId, next.row)
  await _localDb.put(key, next.row).catch(() => {})
}

async function loadSupersedePending () {
  try {
    for await (const { key, value } of _localDb.createReadStream({ gt: SUPERSEDE_PENDING_PREFIX, lt: SUPERSEDE_PENDING_PREFIX + '~' })) {
      const oldCircleId = key.slice(SUPERSEDE_PENDING_PREFIX.length)
      if (value && typeof value.newCircleId === 'string') {
        _supersedePending.set(oldCircleId, { ...value, attempts: typeof value.attempts === 'number' ? value.attempts : 0 })
      }
    }
  } catch (e) {
    mark('circle:supersede:pending-load-failed', { err: e?.message })
  }
  if (_supersedePending.size) mark('circle:supersede:pending-loaded', { count: _supersedePending.size })
}

// Re-drive every pending nudge. Fire-and-forget from the foreground hook and
// from a settled repair (the two moments a wedged base plausibly became
// writable). Serial, because each attempt can sit out its bounds and there is
// no value in racing them. Self-heals stale rows: if either half of the pair is
// gone (the owner deleted one), the pending row goes with it.
let _supersedeSweeping = false
async function retryPendingSupersedes (trigger) {
  if (_supersedePending.size === 0 || _supersedeSweeping) return
  // One sweep at a time: a foreground can land while a repair-settled sweep is
  // still sitting out its bounds, and two concurrent passes would both post and
  // both bump the tally for the same row.
  _supersedeSweeping = true
  try {
    await sweepPendingSupersedes(trigger)
  } finally {
    _supersedeSweeping = false
  }
}

async function sweepPendingSupersedes (trigger) {
  for (const [oldCircleId, row] of Array.from(_supersedePending)) {
    const gone = !_circleBases.has(oldCircleId) || !(await _localDb.get('circles:joined:' + row.newCircleId).catch(() => null))
    if (gone) {
      _supersedePending.delete(oldCircleId)
      await _localDb.del(SUPERSEDE_PENDING_PREFIX + oldCircleId).catch(() => {})
      mark('circle:supersede:pending-dropped', { cid: oldCircleId.slice(0, 8) })
      continue
    }
    mark('circle:supersede:retry', { cid: oldCircleId.slice(0, 8), attempts: row.attempts, trigger })
    try {
      const result = await postSupersede(oldCircleId, row.newCircleId)
      await recordSupersedeOutcome(oldCircleId, row.newCircleId, result)
    } catch (e) {
      mark('circle:supersede:retry-failed', { cid: oldCircleId.slice(0, 8), err: e?.message })
    }
  }
}

// --- Circle config export / recreate (proposal 2026-06-17) ------------------
// Read a circle's curated config (name + Places + per-circle toggles) for
// export or recreate. Reads the on-disk view directly (no base.update(), same
// cold-boot rationale as snapshotCircle / place:list).
async function readCircleConfigForExport (circleId) {
  const base = _circleBases.get(circleId)
  if (!base) throw new Error('unknown circle: ' + circleId)
  const local = await _localDb.get('circles:joined:' + circleId)
  const name = local?.value?.name
  if (typeof name !== 'string') throw new Error('circle has no local name')
  // Bounded (proposal 2026-06-03c): recreate exists to escape a wedged circle,
  // and a wedged view stalls this stream forever. The dispatcher awaits
  // handlers serially, so an unbounded drain here would freeze the whole
  // worklet on exactly the circles this path is for. On a stall we report
  // `placesUnavailable` and let the caller decide - recreate still mints the
  // new circle (a circle with no Places beats no circle at all), export
  // refuses rather than write a silently empty file.
  const drain = (async () => {
    const out = []
    for await (const { value } of base.view.createReadStream({ gt: 'place:', lt: 'place:~' })) {
      if (isLivePlace(value)) {
        out.push({ name: value.name, lat: value.lat, lon: value.lon, radiusMeters: value.radiusMeters, ...(value.type ? { type: value.type } : {}) })
      }
    }
    return out
  })()
  const { value: places, timedOut } = await withTimeout(drain, READ_TIMEOUT_MS)
  if (places === undefined) mark('circle:config:places-unreadable', { cid: circleId.slice(0, 8), timedOut })
  const tripRow = await _localDb.get('trips:sharing:' + circleId)
  return {
    name,
    places: places ?? [],
    placesUnavailable: places === undefined,
    settings: {
      sharingDefault: getCircleSharing(circleId).enabled === true,
      tripSharing: tripRow?.value?.enabled === true,
    },
  }
}

// Create a brand-new circle from a validated config, reusing the live
// circle:create + place:create + toggle handlers so the result is
// indistinguishable from a hand-made circle. Returns the create result plus
// `placesCopied` / `placesSkipped`.
//
// Everything after circle:create is best-effort by design. Once the new circle
// exists on disk and in the owner's list, the invite is the whole point of the
// operation, and throwing here used to strand the owner with a half-built
// circle and no invite (the failure Tim hit: a legacy 100m Place, created when
// the Add Place default was 100m, rejected by the 150m floor place:create
// enforced from #139 until #199 lowered it to 50m). Copying config is not worth losing the circle over, so
// each step reports rather than aborts.
async function createCircleFromConfig ({ name, places, settings }) {
  const created = await handlers['circle:create']({ name })
  const { copy, skipped: placesSkipped } = planPlaceCopy(places)
  for (const s of placesSkipped) mark('circle:config:place-skipped', { cid: created.circleId.slice(0, 8), reason: s.reason })
  let placesCopied = 0
  for (const p of copy) {
    try {
      await handlers['place:create']({ circleId: created.circleId, name: p.name, lat: p.lat, lon: p.lon, radiusMeters: p.radiusMeters, type: p.type })
      placesCopied++
    } catch (e) {
      // planPlaceCopy already guarantees the bounds, so this is an append that
      // failed (closed / wedged base), not bad config. Still non-fatal.
      placesSkipped.push({ name: p.name, reason: e?.message ?? String(e) })
      mark('circle:config:place-failed', { cid: created.circleId.slice(0, 8), err: e?.message })
    }
  }
  const settingsFailed = []
  for (const [method, args] of [
    ['sharing:set', { circleId: created.circleId, enabled: settings.sharingDefault === true }],
    ['trips:sharing:set', { circleId: created.circleId, enabled: settings.tripSharing === true }],
  ]) {
    try {
      await handlers[method](args)
    } catch (e) {
      settingsFailed.push(method)
      mark('circle:config:setting-failed', { cid: created.circleId.slice(0, 8), method, err: e?.message })
    }
  }
  return { ...created, placesCopied, placesSkipped, settingsFailed }
}

const STORE_FLUSH_INTERVAL_MS = 5 * 60 * 1000
let _storeFlushTimer = null

const flushStore = createStoreFlusher({
  getStore: () => _store,
  mark,
  warn: (...args) => console.warn(...args),
})

function startStoreFlushTimer () {
  if (_storeFlushTimer) return
  _storeFlushTimer = setInterval(() => { flushStore('interval') }, STORE_FLUSH_INTERVAL_MS)
}

// Save our last-known position core soon after a fix, so a crash rarely leaves it
// behind what others hold. lib/ownLog.js does this for the circle's own log.
// Coalesced: a burst of fixes shares one save ~1.5 s after the first.
const DURABILITY_FLUSH_MS = 1500
let _durabilityFlushTimer = null
function scheduleDurabilityFlush () {
  if (_durabilityFlushTimer) return
  _durabilityFlushTimer = setTimeout(() => {
    _durabilityFlushTimer = null
    flushStore('lastknown').catch(() => {})
  }, DURABILITY_FLUSH_MS)
  if (_durabilityFlushTimer && _durabilityFlushTimer.unref) _durabilityFlushTimer.unref()
}

// Full-keyspace RocksDB compaction to reclaim dead SST left by overwritten
// lastSeen and the trip / transition / seeder retention deletes (storage
// audit 2026-06-22). Far heavier than a flush, so: one compaction per
// session delayed off the cold-start path, then a slow daily cadence. Never
// per-write. Shared by member + seed mode (seed mode accrues the most dead
// SST via retention clears).
const STORE_COMPACT_INTERVAL_MS = 24 * 60 * 60 * 1000
const STORE_COMPACT_BOOT_DELAY_MS = 90 * 1000
let _storeCompactTimer = null
let _deviceFileHealed = false

function deviceHealDisabled () {
  // Bare has no `Bare.env`; its environment is the bare-env module (what
  // bare-process's process.env wraps). Node has process.env.
  let env = {}
  try {
    env = typeof Bare !== 'undefined' ? require('bare-env')
      : (typeof process !== 'undefined' && process.env) ? process.env : {}
  } catch (e) { env = {} }
  return env.PEARCIRCLE_SEED_NO_DEVICE_HEAL === '1'
}

const compactStore = createStoreCompactor({
  getStore: () => _store,
  mark,
  warn: (...args) => console.warn(...args),
})

function startStoreCompactTimer () {
  if (_storeCompactTimer) return
  // Delayed boot compaction runs after the fire-and-forget retention sweeps
  // at init:done, so it reclaims their fresh deletes without competing with
  // worklet startup.
  setTimeout(() => { compactStore('boot') }, STORE_COMPACT_BOOT_DELAY_MS)
  _storeCompactTimer = setInterval(() => { compactStore('interval') }, STORE_COMPACT_INTERVAL_MS)
}

// Rename the store folder. Copied from peerloom-core (src/engine.js).
function setAside (dir) {
  const fs = typeof Bare === 'undefined' ? require('fs') : require('bare-fs')
  let to = dir + '-copied'
  for (let n = 2; fs.existsSync(to); n++) to = dir + '-copied-' + n
  fs.renameSync(dir, to)
}

async function init ({ dataDir, mode, version, label, startOver } = {}, attempt = 0) {
  if (mode === 'watch') {
    _watchMode = true
    const l = normalizeWatcherLabel(label)
    if (l) _watchLabel = l
  }
  if (typeof version === 'string' && version.length > 0) _seederVersion = version.slice(0, 64)
  if (_initialized) {
    const pubkey = _seedMode
      ? b4a.toString(_identity.publicKey, 'hex')
      : b4a.toString(_identity.publicKey, 'hex')
    send({ event: 'ready', data: { mode: _seedMode ? 'seed' : 'member', publicKey: pubkey } })
    return
  }
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('init requires { dataDir: string }')
  }
  mark('init:start', { attempt, mode: mode ?? 'member' })
  // Arm the append-stall tracer before any core exists, so the patched get is
  // the one every core inherits (investigation 2026-07-24).
  patchHypercoreGet()

  // Retry on lock errors: BareKit may restart the worklet before the prior
  // instance has released the corestore lock file.
  try {
    _store = new Corestore(dataDir + '/pearcircle/store')
    await _store.ready()
  } catch (e) {
    // Seed-mode self-heal (ported from PearCal PR #325). hypercore-storage's
    // device-file guard refuses a store whose CORESTORE marker no longer
    // matches the file's inode or birth time, which is what a host-side copy
    // of the data folder produces: StartOS 0.4.0.1 clones every package volume
    // into a btrfs subvolume on first boot and deletes the original, and this
    // seeder crash-looped on the Start9 on 2026-08-28 until the marker was
    // rewritten by hand. The seeder is blind and never writes a member's
    // cores, only its own local bee, so a stale marker on the single surviving
    // copy is a false alarm worth healing. MEMBER MODE IS DELIBERATELY NOT
    // HEALED: a phone writes, and a copied data folder is exactly what the
    // guard must catch there. Only the exact "was modified" case is healed;
    // "was moved unsafely" and "different platform" still fail as before.
    // PEARCIRCLE_SEED_NO_DEVICE_HEAL=1 disables it.
    if (detectSeedMode({ mode }) && isDeviceFileModifiedError(e) && !deviceHealDisabled() && !_deviceFileHealed) {
      _deviceFileHealed = true
      // Close the failed instance first: device-file holds an fd lock on the
      // marker and that lock conflicts in-process, so a retry against a
      // half-open store can never succeed.
      await _store.close().catch(() => {})
      const fs = typeof Bare !== 'undefined' ? require('bare-fs') : require('fs')
      const healed = healCorestoreDeviceFiles(fs, [dataDir + '/pearcircle/store'])
      console.error('[seed] device-file guard tripped (' + e.message + '). The host copied our data folder;',
        'this is what StartOS 0.4.0.1 does on first boot. Re-stamped', healed.length,
        'CORESTORE marker(s) in place and retrying once:', JSON.stringify(healed.map((h) => h.file)))
      mark('init:device-file-healed', { healed: healed.length })
      if (healed.length > 0) return init({ dataDir, mode, version }, attempt)
    }
    if (e?.message?.includes('lock') && attempt < 20) {
      await new Promise(r => setTimeout(r, 1000))
      return init({ dataDir, mode, startOver }, attempt + 1)
    }
    // The data was copied from another phone, and the person chose to start on
    // this one. The copy is set aside, never deleted.
    if (e?.code === 'DEVICE_FILE' && startOver) {
      await _store.close().catch(() => {})
      setAside(dataDir + '/pearcircle/store')
      return init({ dataDir, mode }, attempt)
    }
    throw e
  }

  mark('init:store-ready')

  // Install fault handlers before any circle/seeder core opens: the global
  // conflict seatbelt + the per-core 'conflict' watcher (proposal
  // 2026-06-27-fork-conflict-recovery). Covers both member and seed modes.
  installFaultHandlers()

  // Start bounding the WAL as soon as the store is open, before the heavy
  // Autobase mount. Runs in both member and seed modes (both share _store).
  startStoreFlushTimer()
  // Schedule the periodic dead-SST reclaim (delayed boot pass + daily).
  startStoreCompactTimer()

  const localCore = _store.get({ name: 'local' })
  await localCore.ready()
  _localDb = new Hyperbee(localCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await _localDb.ready()

  // Circles whose erasing the app did not finish, before anything opens a log.
  for await (const { key, value } of _localDb.createReadStream({ gt: 'erase:', lt: 'erase:~' })) {
    await eraseLeftCircle(key.slice('erase:'.length), value)
  }

  // Seed-mode branch (proposal 2026-05-19-blind-seeder-peers slices 2 + 3c).
  // Load (or generate) the seeder identity, stand up Hyperswarm wired to
  // corestore replication, mount every persisted enrollment, and install
  // the restricted handler map. No member-mode IPC surface, no Autobase
  // instance — the seeder replicates encrypted blocks at the Hypercore
  // protocol level without ever decrypting them.
  if (detectSeedMode({ mode })) {
    const seederIdentity = await loadOrCreateSeederIdentity(_localDb)
    _identity = seederIdentity
    _seedMode = true
    mark('init:identity-ready', { fresh: seederIdentity.fresh, mode: 'seed' })

    // Load the persisted operator nickname (proposal 2026-07-15-seeder-nickname)
    // before the swarm comes up, so the first announce already carries it.
    try {
      const nnNode = await _localDb.get('seeder:nickname')
      const nn = nnNode?.value?.nickname
      _seederNickname = typeof nn === 'string' && nn.length > 0 ? nn : null
    } catch {}

    _swarm = new Hyperswarm({ keyPair: _identity })
    _swarm.on('connection', onSeederSwarmConnection)
    mark('init:swarm-created', { mode: 'seed' })

    _activeHandlers = createSeederHandlers({
      localDb: _localDb,
      identity: seederIdentity,
      version: _seederVersion,
      mountCircle: mountSeederCircle,
      leaveCircle: leaveSeederCircle,
      // Sum byteLength across every mounted seeder core. Hypercore 11's
      // contiguousByteLength is a stub that returns 0 (hypercore/index.js
      // line 631), so we can't use it. byteLength is the AUTHORITY total
      // — would normally over-report by including blocks not yet
      // downloaded — but the open-ended core.download() in mountSeederCircle
      // means the seeder proactively pulls everything, so authority and
      // actual-downloaded converge within a short window.
      getReplicatedBytes: () => {
        let total = 0
        for (const entry of _seederCircles.values()) {
          if (entry?.core?.byteLength) total += entry.core.byteLength
        }
        return total
      },
      // On-demand retention sweep (launcher "Run sweep now"). Runs both the
      // bootstrap-core and per-member writer-core sweeps so a just-changed
      // retention policy applies immediately, without waiting for the 24h
      // interval or a restart.
      runRetentionSweeps: async () => ({
        bootstrap: await runOneSeederRetentionSweep(),
        writer: await runOneSeederWriterRetentionSweep(),
      }),
      // Seeder QR pairing (proposal 2026-06-22): open mints a rendezvous +
      // returns the QR link; close tears the session down.
      openPairSession: openSeederPairSession,
      closePairSession: closeSeederPairSession,
      // Operator nickname (proposal 2026-07-15-seeder-nickname). get returns the
      // current value; set persists it, updates the in-memory copy, and
      // re-announces to every live member so a rename propagates immediately.
      getCoverage: seederCoverage,
      getNickname: () => _seederNickname,
      setNickname: async (nickname) => {
        _seederNickname = typeof nickname === 'string' && nickname.length > 0 ? nickname : null
        await _localDb.put('seeder:nickname', { nickname: _seederNickname, updatedAt: Date.now() })
        reannounceSeederToAll()
        return _seederNickname
      },
    })

    // Mirror persisted seeder:revoked:* rows into the in-memory set so the
    // per-block download hook can clear a revocation when replication
    // resumes (proposal 2026-05-21 question 4). Loaded before the remount
    // loop because mountSeederCircle starts core.download() right away.
    const revokedAtBoot = await loadRevokedCircles(_localDb)
    for (const [cid, row] of revokedAtBoot) {
      _seederRevokedCircles.add(cid)
      // Seed the LWW clock from the persisted revokedAt so a stale notice that
      // arrives right after boot is ordered against the revoke we last applied,
      // not treated as fresh (proposal 2026-06-11-seeder-readmit).
      if (row && typeof row.revokedAt === 'number' && Number.isFinite(row.revokedAt)) {
        _seederFlagTs.set(cid, row.revokedAt)
      }
    }
    mark('seeder:revoked-loaded', { count: _seederRevokedCircles.size })

    // Re-mount every persisted enrollment so a process restart picks up
    // where the seeder left off.
    let mountedCount = 0
    for await (const { value } of _localDb.createReadStream({
      gt: 'seeder:enrolled:',
      lt: 'seeder:enrolled:~',
    })) {
      if (!value || !value.circleId || !value.bootstrap || !value.circleKey) continue
      try {
        await mountSeederCircle(value)
        mountedCount++
      } catch (e) {
        console.warn('[bare] seeder remount failed', value.circleId, e?.message)
      }
    }
    mark('init:circles-mounted', { mode: 'seed', count: mountedCount })

    // Re-open each persisted per-member last-known core so a restart keeps
    // serving offline last-known (proposal 2026-06-04-lastseen-ephemeral 2b).
    // Only for circles that actually remounted; orphaned rows are skipped.
    let lastknownReopened = 0
    for await (const { value } of _localDb.createReadStream({
      gt: 'seeder:lastknownCore:', lt: 'seeder:lastknownCore:~',
    })) {
      if (!value || !value.circleId || !value.pubkey || !value.coreKey) continue
      const entry = _seederCircles.get(value.circleId)
      if (!entry) continue
      try {
        await openSeederLastknownCore(entry, value.circleId, value.pubkey, value.coreKey)
        lastknownReopened++
      } catch (e) {
        console.warn('[bare] seeder lastknown reopen failed', value.circleId, e?.message)
      }
    }
    if (lastknownReopened > 0) mark('seeder:lastknown-reopened', { count: lastknownReopened })

    // Re-open each persisted per-member writer core so a restart keeps mirroring
    // every member's contributions, not just the bootstrap (proposal 2026-05-19
    // slice 3d). Only for circles that actually remounted; orphans are skipped.
    let writerReopened = 0
    for await (const { value } of _localDb.createReadStream({
      gt: 'seeder:writerCore:', lt: 'seeder:writerCore:~',
    })) {
      if (!value || !value.circleId || !value.coreKey) continue
      const entry = _seederCircles.get(value.circleId)
      if (!entry) continue
      if (entry.core && b4a.toString(entry.core.key, 'hex') === value.coreKey) continue
      try {
        await openSeederWriterCore(entry, value.circleId, value.pubkey, value.coreKey)
        writerReopened++
      } catch (e) {
        console.warn('[bare] seeder writer-core reopen failed', value.circleId, e?.message)
      }
    }
    if (writerReopened > 0) mark('seeder:writer-reopened', { count: writerReopened })

    // Schedule the retention sweep. Once on boot to claw back disk from
    // anything that aged past the cutoff while the seeder was down, then
    // on a 24h cadence. Fire-and-forget per the existing trip-prune
    // pattern; pure helper handles all the I/O.
    const SEEDER_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
    runOneSeederRetentionSweep().then((r) => mark('seeder:retention:boot', r))
      .catch((e) => console.warn('[bare] seeder retention boot failed', e?.message))
    runOneSeederWriterRetentionSweep().then((r) => mark('seeder:writer-retention:boot', r))
      .catch((e) => console.warn('[bare] seeder writer retention boot failed', e?.message))
    setInterval(() => {
      runOneSeederRetentionSweep().then((r) => mark('seeder:retention:interval', r))
        .catch((e) => console.warn('[bare] seeder retention interval failed', e?.message))
      runOneSeederWriterRetentionSweep().then((r) => mark('seeder:writer-retention:interval', r))
        .catch((e) => console.warn('[bare] seeder writer retention interval failed', e?.message))
    }, SEEDER_RETENTION_INTERVAL_MS)

    _initialized = true
    mark('init:done', { mode: 'seed' })
    return
  }

  const stored = await _localDb.get('identity')
  if (stored) {
    _identity = {
      publicKey: b4a.from(stored.value.publicKey, 'hex'),
      secretKey: b4a.from(stored.value.secretKey, 'hex'),
    }
  } else {
    _identity = generateKeypair()
    await _localDb.put('identity', {
      publicKey: b4a.toString(_identity.publicKey, 'hex'),
      secretKey: b4a.toString(_identity.secretKey, 'hex'),
      createdAt: Date.now(),
    })
  }
  mark('init:identity-ready', { fresh: !stored })

  // Relay privacy toggle, read before the swarm exists so a user who opted out
  // never relays even on the very first connect. Missing row = default on.
  try {
    const relayRow = await _localDb.get('relay')
    if (relayRow?.value?.useRelay === false) _useRelay = false
  } catch {}

  // relayThrough is a FUNCTION, not a static key, so the toggle is read live
  // per connect (no reconnect needed to apply it) and so we stay direct-FIRST:
  // Hyperswarm passes force=true only after this peer's direct punch already
  // aborted. See src/lib/relay.js and the proposal for why the seeder swarm
  // deliberately does NOT get this.
  _swarm = new Hyperswarm({
    keyPair: _identity,
    relayThrough: (force, s) => relayThroughFor({
      force,
      randomized: s?.dht?.randomized,
      useRelay: _useRelay,
      relayKey: RELAY_PUBLIC_KEY,
    }),
  })
  // Hyperswarm alone only switches a peer to the relay after three punch error
  // codes; after any other failed dial it keeps dialling direct forever. The
  // wrapper switches a peer after any dial that errors before it opens (see
  // relayingDht in src/lib/relay.js). Only outbound dials go through it: the
  // server Hyperswarm made in its constructor is untouched. plsDht() wraps
  // this same DHT and gets this wrapper back, so seeder dials are not wrapped twice.
  _swarm.dht = relayingDht(_swarm.dht, { useRelay: () => _useRelay, relayKey: RELAY_PUBLIC_KEY })
  _invites = openInvites()
  _moves = openMoves()
  _goodbyes = createGoodbyes({
    localDb: _localDb,
    store: _store,
    tearDown: tearDownCircleLocally,
    join: joinForGoodbye,
    leave: leaveAfterGoodbye,
    erase: eraseGoodbye,
    mark: (name, extra) => mark(name, extra),
  })
  _swarm.on('connection', onSwarmConnection)
  mark('init:swarm-created', { relay: _useRelay && !!RELAY_PUBLIC_KEY })

  // Persisted degraded flags (proposal 2026-06-03c). A circle whose
  // append/read timed out in a prior session persisted circleDegraded:{id}.
  // Re-arm the in-memory skip so needsRepair survives the reboot and appends
  // to the wedged base are skipped (keeping the worklet responsive). We do NOT
  // auto-rebuild on boot: the read/append bounding already prevents a freeze,
  // so the UI stays reachable and the user drives the (writer-key-changing)
  // strong repair from the Repair button. Recovery is therefore never an
  // automatic loop.
  for await (const { key } of _localDb.createReadStream({
    gt: 'circleDegraded:', lt: 'circleDegraded:~',
  })) {
    _degradedCircles.add(key.slice('circleDegraded:'.length))
  }
  if (_degradedCircles.size) mark('circle:degraded-persisted', { count: _degradedCircles.size })

  // A repair can take a long time, so it may span an app restart. Re-arm the
  // in-flight repairing state so the "Repairing…" indicator persists; the
  // circles:getAll poll clears it once the rebuilt base is writable again.
  for await (const { key, value } of _localDb.createReadStream({
    gt: 'circleRepairing:', lt: 'circleRepairing:~',
  })) {
    const circleId = key.slice('circleRepairing:'.length)
    _repairingCircles.add(circleId)
    // Re-arm a given-up repair so it shows leave-and-rejoin straight away
    // rather than spinning out the UI-side watchdog again (proposal
    // 2026-07-16). A value written before that proposal has no attempt count
    // and reads back as not-escalated.
    if (repairValueEscalated(value)) _repairEscalated.add(circleId)
  }
  if (_repairingCircles.size) mark('circle:repairing-persisted', { count: _repairingCircles.size, escalated: _repairEscalated.size })

  // Migration nudges an owner still owes an old circle (proposal 2026-07-24).
  // Restored before the bases mount so circles:getAll can badge the row on the
  // very first poll; the retry itself waits for the foreground hook.
  await loadSupersedePending()

  // Low-battery alert pref + the durable already-alerted set. Loaded BEFORE the
  // circles mount and their topics rejoin: the moment a peer connects, a live
  // fix or a replayed lastSeen can reach observePeerBattery, and it would judge
  // that reading against a default threshold and an empty fired set.
  await loadBatteryAlertState()

  // Peer-trip notification toggle, trip split wait and durable dedup + first-run
  // baseline. Loaded BEFORE circles mount so peer trips applied on boot respect
  // opt-out and never re-notify history or wipe tripNotify:seen.
  try {
    const row = await _localDb.get('tripNotifications')
    if (row?.value?.enabled === false) _tripNotificationsEnabled = false
  } catch {}
  try {
    const row = await _localDb.get('tripSplit')
    const ms = row?.value?.minutes * 60_000
    if (TRIP_COOLDOWN_CHOICES_MS.includes(ms)) _tripCooldownMs = ms
  } catch {}
  await loadTripNotifyState()

  // Rejoin all known circle topics and mount their Autobases. Pre-existing
  // local records (from prior launches) need their swarm topics re-announced
  // and their Autobases reopened on every boot. Mount at the record's
  // rebuildGen so a previously-repaired circle opens its fresh namespace, not
  // the orphaned corrupt one.
  for await (const { value } of _localDb.createReadStream({
    gt: 'circles:joined:',
    lt: 'circles:joined:~',
  })) {
    if (!value || !value.circleId) continue
    if (value.bootstrap) {
      const rebuildGen = typeof value.rebuildGen === 'number' ? value.rebuildGen : 0
      try {
        if (value.movedTo) {
          _quietCircles.add(value.circleId)
          _oldBases.set(value.circleId, await buildCircleAutobase(value.circleId, value.bootstrap, value.encryptionKey, rebuildGen))
        } else await mountCircleAutobase(value.circleId, value.bootstrap, value.encryptionKey, { rebuildGen })
      } catch (e) {
        console.warn('[bare] failed to mount circle', value.circleId, e?.message)
      }
    }
    if (value.circleKey) joinCircleTopic(value.circleId, value.circleKey)
  }
  await _moves.start()
  await _goodbyes.start()
  mark('init:circles-mounted', { count: _circleBases.size })

  // Heal any last-known tip this device published in the clear before the
  // join-time race was closed (2026-07-24). Fire-and-forget per circle: a local
  // read plus at most one append, and nothing downstream waits on it.
  for (const circleId of _circleBases.keys()) healSelfLastKnownTip(circleId).catch(() => {})

  // Stale-deleted sweep (proposal amendment 2026-05-07). If a previous
  // session pulled an owner's circle.deleted tombstone but the
  // circle:deleted event was lost (e.g., fired before the WebView was
  // loaded — the queue-until-loaded pattern only protects deeplink and
  // notification:focus), the local circles:joined record is still here
  // and the autobase view shows deleted=true. Tear down silently — the
  // user already missed the in-app notice on the prior session, so a
  // fresh notification on every cold-start would be noise.
  for (const [circleId, base] of Array.from(_circleBases)) {
    try {
      const circleRow = await base.view.get('circle')
      if (circleRow?.value?.deleted) {
        await tearDownCircleLocally(circleId)
      }
    } catch (e) {
      console.warn('[bare] stale-deleted check failed for', circleId, e?.message)
    }
  }

  // Populate the in-process geofence tracker from each circle's current
  // view. Places landing later via apply branch will be added there too.
  // Restore each place's persisted inside/outside classification (proposal
  // 2026-05-30) so the first location:update after a wake can recover a
  // crossing that happened while suspended/force-quit. A place with no
  // persisted row stays null and re-baselines silently on the first fix, so
  // a genuine first-ever cold start while inside a Place still fires no
  // spurious "arrived". This runs before _initialized flips, so it always
  // completes before any location:update is processed.
  _circlePlaces.clear()
  _lastAppendedKind.clear()
  for (const [circleId, base] of _circleBases) await trackPlacesOf(circleId, base)

  // Sweep: for every circle where we're a writer, make sure our member
  // row exists. Catches the case where we became writable while the app
  // was offline (or in an earlier session before the auto-append was
  // wired) and never got around to publishing our row.
  for (const [circleId] of _circleBases) {
    autoAppendMemberRow(circleId).catch(() => {})
  }

  // Worklet-level membership sweep. Runs even when the UI isn't open
  // (the foreground service keeps the bare process alive in the
  // background) so a fresh-joined circle gets our member row appended
  // promptly regardless of HomeMapView's polling cadence.
  await _invites.start()
  setInterval(() => {
    if (_invitesChanged) {
      _invitesChanged = false
      _invites.refresh().catch((e) => console.warn('[bare] invites refresh failed', e?.message))
    }
    for (const [circleId, base] of _circleBases) {
      // Local + idempotent: must run regardless of peer connectivity so a
      // fresh-joined or just-became-writable circle publishes our rows even
      // before a peer shows up. Each self-guards / skips fast when already done.
      autoAppendMemberRow(circleId).catch(() => {})
      autoAppendSelfLastSeen(circleId).catch(() => {})
      // Publish our last-known core key once (idempotent, proposal 2026-06-04 2a).
      announceLastKnownCore(circleId).catch(() => {})
      restoreSkippedRows(circleId, base).catch((e) => console.warn('[bare] skipped rows check failed', e?.message))
      // Append any crossing that was detected while the writer wasn't ready
      // (native region wake before the autobase finished opening/rebuilding).
      // No-op unless something is queued for this circle (proposal 2026-07-01).
      flushPendingTransitions(circleId, base).catch(() => {})
      // Re-push the OS region set once per writable transition, so a
      // registration that went stale while the writer was read-only self-heals.
      if (base.writable && !_regionsPushedForWriter.has(circleId)) {
        _regionsPushedForWriter.add(circleId)
        schedulePushRegionsToShell()
      } else if (!base.writable) {
        _regionsPushedForWriter.delete(circleId)
      }
      // Recompute the phase-2 lastSeen-write cutover (slice 3). Cheap two-range
      // view read; its inputs only move via apply or our own announce above.
      updateLastSeenCutover(circleId, base).catch(() => {})
      // Peer-dependent convergence work: a view scan + opening peer cores +
      // background tip fetches, and pushes to connected seeders. All no-ops
      // without a live peer, so skip the whole block for circles with none
      // (storage/sync audit 2026-06-22). Re-runs as soon as a peer connects
      // (_circlePeers populated in onSwarmConnection); the read-path also kicks
      // refreshPeerLastKnown on every snapshot while the UI is open.
      if (_circlePeers.get(circleId)?.size > 0) {
        refreshPeerLastKnown(circleId).catch(() => {})
        // Push any newly-known last-known core keys to connected seeders (2b).
        repushLastknownCoresToSeeders(circleId).catch(() => {})
        // Push any newly-added writer core keys to connected seeders (slice 3d).
        try { repushWriterCoresToSeeders(circleId) } catch {}
      }
    }
  }, 5000)

  // Load per-circle sharing state (default visible per circle). Mutes
  // with expired timestamps fire immediately via armCircleExpiryTimer.
  // Also migrates and clears any legacy global `sharing` row.
  try { await loadPersistedSharing() } catch (e) {
    console.warn('[bare] loadPersistedSharing failed', e?.message)
  }

  // Restore the keep-writing kill-switch (proposal 2026-06-04 slice 3). Default
  // off (cutover allowed). The 5s sweep computes per-circle cutover from here.
  try {
    const row = await _localDb.get('config:forceAutobaseLastSeen').catch(() => null)
    _forceAutobaseLastSeen = !!row?.value?.enabled
    if (_forceAutobaseLastSeen) mark('lastseen:force-autobase', { enabled: true, source: 'boot' })
  } catch (e) { console.warn('[bare] load forceAutobaseLastSeen failed', e?.message) }

  // Cold-boot self-position preload. Loads the most recent lastSeen
  // we previously wrote into any writable circle so the home-screen
  // empty-state and the self pin have something to render before the
  // first organic location:update arrives. Beyond the self pin, this
  // value is seeded once into a circle when we become its writer (see
  // autoAppendSelfLastSeen) so a freshly joined device shows up for the
  // other members without waiting on the next native fix. It is never
  // republished periodically; peers see ongoing freshness through their
  // swarm-connected dot plus our actual location writes (proposal
  // 2026-05-17-swarm-live-signal). The heartbeat republish that
  // motivated this preload's earlier incarnation is gone.
  try {
    const ourKey = b4a.toString(_identity.publicKey, 'hex')
    let newest = null
    for (const [, base] of _circleBases) {
      if (!base.writable) continue
      const row = await base.view.get('lastSeen:' + ourKey).catch(() => null)
      const v = row?.value
      if (v && typeof v.ts === 'number' && (!newest || v.ts > newest.ts)) {
        newest = v
      }
    }
    if (newest) {
      _selfLastSeen = newest
      mark('coldboot:selfLastSeen:preloaded', { ageMs: Date.now() - newest.ts })
    }
  } catch (e) {
    console.warn('[bare] selfLastSeen preload failed', e?.message)
  }

  // Resume any in-flight trip left by a prior worklet lifetime, or finalize one
  // whose drive ended while we were suspended (proposal 2026-07-18, Part C).
  // After circles are mounted so a settled trip can replicate.
  await hydrateTripCheckpoint()

  // Seeder last-contact stamps, so the Seeders list can report real coverage
  // from the first render instead of waiting for this session's first announce.
  await hydrateSeederLastSeen()

  _activeHandlers = handlers
  _initialized = true
  mark('init:done', { circles: _circleBases.size })
  _moves.soon()
  // Also without news from others: the wait for them has an end.
  setInterval(() => _moves.soon(), 60 * 1000)

  startPeerloomSeeding()

  // The boot grace suppresses the idle demotion, it does not schedule the
  // step-down that has to follow it. The driver only runs on its event inputs,
  // and if this wake turns out to be nothing (no motion, no trip, app never
  // opened) none of them fire again, which would leave the radio in tracking
  // indefinitely. Re-run it once the grace lapses so a false alarm settles back
  // to SLC-only under its own rules.
  setTimeout(() => runLocationModeDriver(), MODE_BOOT_GRACE_MS)

  // Trip retention sweep. Run once on boot to claw back space from
  // anything that aged past the cutoff while the worklet was down,
  // then on a 6h cadence. Fire-and-forget; failures are logged inside
  // pruneOldTrips and never block the boot path. Cheap (read-stream
  // + a handful of deletes) so a fixed cadence beats
  // anything cleverer.
  const TRIP_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
  pruneOldTrips().then((r) => mark('trip:prune:boot', r))
    .catch((e) => console.warn('[bare] pruneOldTrips boot failed', e?.message))
  setInterval(() => {
    pruneOldTrips().then((r) => mark('trip:prune:interval', r))
      .catch((e) => console.warn('[bare] pruneOldTrips interval failed', e?.message))
  }, TRIP_PRUNE_INTERVAL_MS)
  // Reconcile iOS CLCircularRegion state once init completes. Even
  // when zero places exist, this clears any stale OS-side regions
  // left over from a prior install. trackPlace calls during apply
  // also fire scheduled pushes via the debouncer, so this final call
  // is mostly a "ensure-at-least-once" guarantee.
  schedulePushRegionsToShell()
  // Phase-4 device verification side-channel: ship the buffered
  // cold-start trace to the shell so it can write it to
  // FileSystem.documentDirectory/pearcircle/coldstart.log. On a real iPhone the
  // os_log stream isn't reachable from a remote shell without root,
  // and bare-fs writes inside the worklet didn't materialize a file
  // (suspected bare-fs/iOS sandbox interaction). The shell-side
  // expo-file-system path is known-good. Android-side: the shell
  // ignores this event; logcat already has the same lines.
  send({ event: 'coldstart:trace', data: { lines: _coldStartLines.slice() } })
  send({
    event: 'ready',
    data: {
      publicKey: b4a.toString(_identity.publicKey, 'hex'),
      // Shell uses anyEnabled to decide whether to start the foreground
      // location service on cold start; if every circle is muted, skip
      // the FGS until the user resumes sharing.
      sharingAnyEnabled: anyCircleEnabled(),
      pauseEnds: firstPauseEnd(),
    },
  })
}

// iPhones: go to sleep with the app, so iOS does not end it.
if (typeof Bare !== 'undefined' && Bare.platform === 'ios') {
  require('./iosSleep').sleepWithApp(Bare, () => _swarm, { log: (step) => traceTrip('sleep', { step }, true) })
}

let buffer = ''
_ipcRead.on('data', async (chunk) => {
  buffer += chunk.toString()
  let nl
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    if (!line.trim()) continue

    let msg
    try { msg = JSON.parse(line) } catch { continue }

    if (msg.method === 'init') {
      try {
        await init(msg.args ?? {})
        send({ id: msg.id, result: { ok: true } })
      } catch (err) {
        send({ id: msg.id, error: err?.message ?? String(err), code: err?.code })
      }
      continue
    }

    const activeHandlers = _activeHandlers ?? handlers
    const handler = activeHandlers[msg.method]
    if (!handler) {
      // Distinguish "unknown" from "method exists in member mode but is
      // not exposed in seed mode" so callers can detect mode mismatch
      // without inspecting the worklet shape. The seeder handler map is
      // strictly smaller than the member map; methods present in
      // `handlers` but absent in seeder handlers fall here when the
      // worklet booted in seed mode.
      if (_seedMode && handlers[msg.method]) {
        send({ id: msg.id, error: 'not-permitted-in-seed-mode' })
      } else {
        send({ id: msg.id, error: `unknown method: ${msg.method}` })
      }
      continue
    }
    try {
      const result = await handler(msg.args ?? {})
      send({ id: msg.id, result })
    } catch (err) {
      // Trace every handler rejection. The reply carries the message back to
      // the UI, but the UI often renders its own generic text, so an
      // unexplained failure left no trace anywhere - which is what made the
      // legacy-Place recreate failure a black box on a real device.
      mark('ipc:handler-error', { method: msg.method, err: err?.message ?? String(err) })
      send({ id: msg.id, error: err?.message ?? String(err) })
    }
  }
})
