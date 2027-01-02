# Really erase expired and deleted shared trips (CIR-08)

**Status:** Approved 2027-01-01.

**Goal:** Expired shared trips (older than 7 days) and deleted shared trips are erased from disk on the sender's phone and on every normal member's phone, not only hidden from the list.

**Tier:** T3. Moves shared trips out of the circle Autobase into a per-member clearable log, adds a `tripCore` field inside `presence:{pubkey}` and changes how trips replicate and delete across peers.

## The problem

Shared trips are written into each circle's Autobase under `trip:{pubkey}:{startTsPadded}` (`src/bare.js`, `src/lib/tripWire.js`). Because an Autobase writer log and its view are append-only:

- Deleting a shared trip writes a `deleted: true` tombstone. The full route stays in earlier blocks of the circle's logs on every member's phone (and on PeerLoom Seeder for 90 days) until someone leaves the circle or the circle gets new keys.
- After 7 days (`TRIP_RETENTION_MS`), `trips:listFor` and `trips:listForMember` hide expired trips when reading, while the routes stay on disk.
- PR #332 updated the delete message to note that other phones may still keep the route in their stored history. Real erasing was deferred to this proposal.

## Scope

### What changes

1. **Per-member clearable trip log (`src/lib/memberTrips.js`).**
   - Mirrors `src/memberLastKnown.js`: each member owns one single-writer Hypercore per circle under namespace `trips:{circleId}` (core name `self`, or `self:{ts}` if replaced after a crash), encrypted with the circle's `encryptionKey`.
   - Refuses to write plaintext when a circle is encrypted (`circleIsEncrypted` guard).
   - Each appended block is one signed JSON entry:
     - Trip entry: `{ type: 'trip', pubkey, startTs, endTs, polyline, distanceMeters, durationMs, maxSpeedMps, v: 2, sig }` (same simplified polyline as `sharedTripValue`).
     - Delete entry: `{ type: 'delete', pubkey, startTs, blockIndex, deletedAt, v: 2, sig }` (no polyline).
   - **Manual delete (`trips:delete`):**
     - On the sender's phone: clears `blockIndex` in the sender's own trip core (`core.clear(blockIndex, blockIndex + 1)`), appends the signed `delete` entry referencing `startTs` and `blockIndex`, deletes the local trip from `_localDb`, sets `COMPACT_FLAG_KEY` so the next startup scrubs `_localDb` and calls `compactStore`.
     - On every receiver's phone: when reading a peer's trip core, any valid signed `delete` entry clears `blockIndex` on disk (`peerCore.clear(blockIndex, blockIndex + 1)`), removes the trip from memory/cache and triggers `compactStore`. Receivers that were offline see the `delete` entry first and skip downloading `blockIndex`.
   - **7-day expiration (`TRIP_RETENTION_MS`):**
     - Both sender and receivers scan their trip cores on startup and during the retention sweep, clearing any block whose `endTs` (or `startTs`) is older than 7 days (`core.clear(index, index + 1)`) and triggering `compactStore`.
     - Receivers scan backward from the tip and never download blocks older than 7 days.
   - **Fork/crash recovery:** same `selfCoreBroken` check as `memberLastKnown` (rotate to `self:{ts}` and announce the new key).

2. **Discovery without a new Autobase row kind.**
   - Store `tripCore: coreKeyHex` inside the existing signed `presence:{pubkey}` row (carried forward by `writePresenceToCircle`, same pattern as `invites` in `src/invites.js`).
   - `applyCircleNodes` already validates and stores the full signed `presence:{pubkey}` object on 1.1.15 and 1.1.16, so older versions keep the field untouched with zero skipped-rows risk.
   - Every updated member announces their `tripCore` key once per writable circle so per-circle cutover knows when every visible member has updated.

3. **Dual-write and automatic per-circle cutover.**
   - While a circle still has any visible member who has not announced `tripCore` (e.g. a 1.1.16 phone), shared trips are written to both `tripCore` and the circle Autobase so older phones keep seeing trips.
   - Once every visible member of a circle announces `tripCore` (`allMembersAnnouncedTripCore`), cutover engages for that circle and new shared trips are written **only** to `tripCore` (never to the Autobase).
   - Reading (`trips:listFor`, `trips:listForMember`) merges both `tripCore` and legacy Autobase `trip:` rows through `mergeTripStreams`, with deletes from either source winning.
   - Deleting a trip writes the `tripCore` clear+delete entry and also tombstones any legacy Autobase row if one exists.
   - Peer trip notifications fire for newly received non-expired trips from `tripCore` using the existing `tripNotify:seen` dedup set.

4. **Circle erase, orphan sweep, new keys and watch-desktop.**
   - `circleErase.js` (`circleLogs`) and `sweepOrphanLogs` include namespace `trips:{circleId}` and all `tripCore` keys from `presence:*` so leaving, deleting or orphan-sweeping a circle deletes every trip core too.
   - Rejoining a circle rotates `tripsSelfName:{circleId}` to `'self:' + rebuildGen`, matching `lastknownSelfName`.
   - `moves.js` (new keys) starts a fresh `tripCore` under the new circle key; old trip cores are erased when the old circle retires.
   - `watch-desktop` runs `src/bare.js` directly, so desktop watchers read peer trip cores and honor deletes and 7-day expiry automatically.

### What does not change

- Arrivals and leaves (`transition:` rows, 90-day window) stay in the circle Autobase.
- Local personal trips stay in `_localDb` (`trips:{ourKey}:{startTs}`), erased by `pruneOldTrips`, `trips:delete` and PR #360's `local` compaction.
- Existing pre-update trips in a circle's Autobase stay until the circle gets new keys ("Change keys") or is left/deleted.
- No change to places, members, invites, live positions or geofences.

## Compatibility

- **Older PearCircle versions (1.1.16 and earlier):** ignore `presence:{pubkey}.tripCore` and keep reading dual-written Autobase trips until every visible member in that circle updates.
- **PeerLoom Seeder (follow-up planned):** In this first step, `tripCore` is not sent to PeerLoom Seeder so no seeder holds trip routes for 90 days. A planned follow-up adds a 7-day retention and block-clear request to `peerloom-seeder` so offline members can also pull shared trips from PeerLoom Seeder while preserving real deletion and 7-day expiry.

## Ruled out

- **Clearing blocks inside the circle Autobase writer log.** Violates the 2026-05-29 stop: clearing blocks of an active Autobase writer breaks linearization and wedges circles.
- **A separate Autobase per circle for trips.** Still append-only; clearing deleted trips or 7-day blocks would require rebuilding the whole Autobase repeatedly.
- **A new top-level Autobase row key `tripCore:{pubkey}`.** Older versions skip unknown row kinds during apply (2026-12-28 skipped-rows rule). Putting `tripCore` inside `presence:{pubkey}` avoids that completely.

## Verification

- **Unit and simulated-peer tests:**
  - Sender shares 3 trips and deletes trip #2: block #2 is cleared on sender and connected receiver (`has(index) === false`, raw blocks contain no deleted polyline); offline receiver connects later and skips downloading block #2.
  - 7-day expiry clears expired blocks on both sender and receiver while keeping recent trips readable.
  - Mixed circle with a 1.1.16 peer dual-writes until all visible members announce `tripCore`, then cuts over and stops writing trips to the Autobase.
  - Leaving a circle, orphan sweep, new keys and `selfCoreBroken` rotation clean up or replace trip cores cleanly.
  - `npm run verify` passes under the 20 GB memory cap.
- **Device tests:**
  - Android (TCL or emulator) and iOS Simulator: clean launch, circle mount, trip core announce, cutover and no errors.

## Rollback

- Stop writing new trips to `tripCore` (or set `_forceAutobaseTrips = true` to fall back to Autobase `trip:` writes).
- Existing `tripCore` entries are safely ignored by older versions and removed by `circleErase` or `sweepOrphanLogs` once unreferenced.
