# Smaller shared trips

**Status**: Approved 2026-12-02 by Tim, with both open questions resolved as recommended: 10 m tolerance, and the local copy keeps the full route.

**Goal**: Shrink the route stored with each shared trip by about 25 times, without changing its format, so every member's store grows much more slowly.

**Tier**: T2. It changes the values written under `trip:{pubkey}:{startTs}` in the circle Autobase (fewer, rounder points). Keys, fields and the format stay the same, and old peers read the new values as they read the old ones.

## Background

A shared trip is the largest thing in a circle's Autobase. The Autobase is append-only, so every trip stays in every member's store forever, even after the 7-day trim and after a delete (a tombstone hides it but the old block stays).

The route is `polyline: [[lat, lon, ts], ...]` with one point per location fix. Only a 1 m dedup thins it. Numbers are full floats (`40.712345678912`).

Measured on a simulated 20 km drive (1 fix a second, about 50 km/h, turns and curves, 3 m GPS noise; script in the PR):

| Route as stored | Points | Size |
| --- | --- | --- |
| Today | 1424 | 73.7 KB |
| Rounded to 5 decimals (about 1 m) | 1424 | 48.3 KB |
| Simplified to 3 m + rounded | 762 | 25.9 KB |
| Simplified to 5 m + rounded | 458 | 15.6 KB |
| Simplified to 10 m + rounded | 81 | 2.7 KB |
| Simplified to 5 m + encoded string (new format) | 458 | 1.8 KB |

Phone GPS on Android is smoother than the white noise in the simulation, so real drives should simplify at least this well.

Nothing reads a route point's time: the map and the thumbnails draw `lat, lon` only. Distance, duration and top speed are worked out from the full route before simplifying and stored as their own fields, so they do not change.

## Scope

Changes:

1. A new pure function `simplifyRoute(polyline, toleranceMeters)` in `src/lib/trip.js`: Douglas-Peucker in metres (the same flat-earth projection `haversineMeters` uses at trip scale), keeping the first and last point, then rounding lat and lon to 5 decimals. Times stay whole milliseconds.
2. `replicateTripToOptedInCircles` signs and appends `simplifyRoute(trip.polyline, 10)` in place of `trip.polyline`.
3. The local copy (`trips:{pubkey}:{ts}`) keeps the full route, so the person who drove still sees every point on their own phone. It is local, pruned at 7 days and never replicated.

Stays the same:

- The `trip:` key, every field name and the `[lat, lon, ts]` point shape.
- `tripApplyDecision` and the signature check.
- Trips already shared. They stay as they are; nothing is rewritten.

Left out: an encoded-string route field. After simplifying, it would save about 1 KB more per trip, and older app versions would show trips with no route, or every trip would have to carry both forms. Not worth it at that size.

## Compat

Old peers read the new values with no change: the route is still an array of `[lat, lon, ts]`, only shorter. A route with as few as 2 points draws a straight line, which the current code already handles. No migration.

## Verify

- Unit tests for `simplifyRoute`: a straight line drops to 2 points, a right-angle turn keeps the corner, no kept point is more than 10 m off the original route, first and last points are kept, rounding is to 5 decimals, an empty or 1-point route comes back unchanged.
- A test that the value given to `safeAppend` carries the simplified route and the original distance.
- `npm run verify`.
- Emulator and TCL, one circle: share a trip from the emulator and check it shows on the TCL with the route on the map and the same distance as on the emulator.

## Rollback

Revert the PR. Trips shared in between keep their short routes and still draw; new trips go back to full routes.

## Open questions

1. **Tolerance: 10 m (recommended) or 5 m.** At 10 m the route still follows the road at the zoom the trip screen uses, and the size drops about 25 times. At 5 m it is about 5 times. 10 m can cut a little off a tight roundabout or a hairpin.
2. **Simplify the local copy too (no, recommended).** Your own phone keeps the full route so your trip screen loses nothing; it is pruned at 7 days anyway.
