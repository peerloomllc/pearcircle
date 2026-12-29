# A phone that lost its latest entries can write again

**Status**: Proposed 2026-12-28.

**Goal**: A phone that loses its last entries in a crash or power loss keeps working in its circles, and others keep seeing its position.

**Tier**: T3. It changes which writer key a phone gets when it joins. No new kind of row, no change to invites, encryption or the apply rules.

Parts 1 and 2 follow the approved suite proposal `pearpetal/proposals/2026-12-28-lost-entries-lock-up.md`, already merged in the other apps. Parts 3 and 4 are only in PearCircle.

## Background

Two real engines on one computer, one of them losing its latest entries (`tools/lost-entries.js`):

| Case | Version 1.1.15 | With this change |
|---|---|---|
| Crash one second after a new place | the next place never reaches the other phone | works |
| Data goes back to an earlier state | the next place never reaches the other phone | works |
| Data goes back to before joining, then joins again | places and positions stop, both ways | works |

## Scope

1. **The circle's own log** (`src/lib/ownLog.js`, a copy from `@peerloom/core`). Save to disk 200 ms after a write, and fetch this phone's missing entries before the next one. After 5 seconds without them, that write fails with an error. Replaces `rewindGuard.js`. Testing this app found two faults in that shared guard, fixed in peerloom-core: a write already on its way could still freeze the app, and over a slow connection the missing entries never stayed.
2. **A new writer key for every join** when the phone holds nothing of the circle. It uses the rebuild generation that Repair already stores (`rebuildGen`), set to the time of joining.
3. **The last-known position log.** When another phone holds more of it, or it forked, the phone starts a new one and announces it with the existing `lastknownCore:` row. It only carries the latest position, so nothing is lost. It is also saved to disk about 1.5 s after a position.
4. **Other phones switch to the new position log** at once. Today they keep the old one until the app restarts.
5. **No needless write at startup.** The app wrote one position into the circle's log on every start, before checking whether any member still needs it there. That write could fork the log just before the phones compared theirs. It now checks first.

## Effects

- **Older versions** accept all of this. They follow a replaced position log after their next restart, and still get live positions before that.
- **After joining again** the phone needs to be let in as a writer, as on a first join.

## Not covered

- Data that goes back to an earlier state, followed by another write (a new place, or a position in a circle where someone still has a version before 1.0.11) before the phones have compared their logs. The log then forks. Saving after every write makes lost data rare, and Repair fixes such a circle.

## Alternatives

- **Only fetch the missing part of the position log.** It does not help once the log has forked, and the lost positions are out of date anyway.

## Checks

- `tools/lost-entries.js` in its three modes, for the phone that made the circle and one that joined, also with positions coming in during startup.
- Android and iPhone: places and positions both ways, a hard stop, leave and join again.
