# Bring back rows an older version skipped

**Status**: Approved 2026-12-28 by Tim, with the open question resolved as recommended.

**Goal**: A phone that updated late gets the rows its old version did not know, so it shows the same circle as everyone else.

**Tier**: T2. The repair appends rows that already exist, unchanged. No new keys, no new apply rule, no change to invites, pairing or encryption.

## Background

Autobase runs each entry through `apply` once. An older build drops a `put` whose key it does not know, and updating the app does not run that entry again. PearNote had the same bug and was repaired the same way (pearnote PR #108).

Measured on 2026-12-28 with the apply code of 1.0.4, 1.1.5 and 1.1.15 on two real Autobases: every row the old build did not know was still missing after the update, and also after new entries arrived.

| Row | Known since | What a late updater sees |
|---|---|---|
| `removed:` | 1.0.5 | a removed member is still listed |
| `seeder:` | 1.0.5 | nothing, the old seeder is discontinued |
| `lastknownCore:` | 1.0.11 | no last position for a member who is offline |
| `supersede:` | 1.0.16 | no "your group moved" notice |
| `hidden:` | 1.1.5 | a hidden inactive member is still listed |
| `pseeder:` | 1.1.6 | the phone does not back up to the circle's PeerLoom Seeder |
| `watcher:`, `watcherRemoved:` | 1.1.7 | a watch-only computer gets no live position from this phone |

`coowner:` rows and changes signed by a co-owner are not affected: they are only created once every member's build knows them.

## Scope

**`src/skippedRows.js`**, called from the membership sweep in `src/bare.js`:

- Runs once per circle, when the circle is writable and not marked for repair. A flag in `localDb` marks it done. If it fails, the next launch tries again.
- Reads every writer's entries that are already stored on the phone (`wait: false`, no download) and collects the signed rows for `removed:`, `lastknownCore:`, `supersede:`, `hidden:`, `pseeder:`, `watcher:` and `watcherRemoved:`.
- Appends the rows whose key is missing from the view, unchanged, through `safeAppend` as one write, oldest first. `apply` checks each signature as it does today, so the repair cannot add anything its author did not sign.
- `lastknownCore:` has no time in it. If a member announced two different cores, the repair skips that member.

**From now on**: no new kinds of rows without a check that everyone's build knows them, as `coowner:` does. This goes in `DECISIONS.md` and `CLAUDE.md`.

## Effects

- **Someone who was removed while on an old build** is told so after updating, and the circle closes on their phone. That is what removal should have done.
- **Other phones** already have the rows. The time check drops the repeats, and `lastknownCore:` is written again with the same value.
- **Old notifications** are not sent again: joins, leaves and new watchers only notify when recent.
- **Cost**: 20,000 entries took 0.5 s and 4 MB on the Linux computer. To be measured on the TCL.

## Not repaired

- `removed:` rows from before 1.1.5. They have no signature and count only when the owner's first phone writes them. The owner can remove the member again.
- Entries the phone does not have stored. It gets those when it catches up from others.

## Alternatives

- **The existing Repair action.** It rebuilds the circle from the start, but the phone must then be let in again as a writer and download everything.
- **Other members send the rows again.** They cannot tell what a phone is missing.

## Checks

- Unit test on two real Autobases: rows an old apply skipped come back, a tampered row stays out, both ends hold the same data, a second run appends nothing.
- A released 1.0.x build on an emulator linked to the TCL, updated in place to the new build.
- iPhone SE: updates over the released version, keeps its circles, sleeps as before.
- Time on the TCL with a long history.

## Open questions

1. A phone whose owner was removed long ago closes that circle after updating. Recommended: yes, with the normal "you were removed" notice.
