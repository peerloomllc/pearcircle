# An iOS Home Screen widget for one friend's location

**Status**: Proposed 2026-12-29. The pure snapshot builder and its tests are drafted locally on `feature/ios-widget`; the native widget target has not been written yet.

**Goal**: Show one friend's last shared location on the iOS Home Screen as a map widget that matches PearCircle's visual language and is honest about age, pause and missing data, without giving the widget access to keys, P2P or the network.

**Tier**: T1. New iOS target and local App Group data only. No wire-protocol, replicated-record, invite, encryption or peer-visible behavior change; old and new peers continue to interoperate unchanged. Written as a proposal because it adds an Xcode target, a native map dependency and an App Group entitlement.

## Background

PearCircle's map lives inside the app. On iPhone there is no way to see a circle member's location without opening PearCircle. The other PeerLoom apps do not have an iOS widget.

A WidgetKit extension cannot run the Bare worklet, hold the identity key, join the swarm or read the app's encrypted store. It must read a small, already-derived snapshot. The app writes that snapshot while it is running or woken in the background; the widget only reads local files and never fetches over P2P or HTTP.

Miataru's iOS client shows the useful shape: the main app pre-renders map images into an App Group, and the widget draws text and a pin over the image. Miataru uses Apple Maps through `MKMapSnapshotter`. PearCircle will not: sending a friend's map region to Apple would conflict with the app's privacy posture and with the in-app MapLibre/OpenFreeMap map. The map is rendered in the main app by MapLibre Native (`MLNMapSnapshotter`) using the same public OpenFreeMap Liberty style as the app. The widget extension receives only the rendered PNG.

The visual design was reviewed in an HTML mockup on 2026-12-29. Small and medium are in scope first; large is deferred.

## What the widget shows

### Layout

Small (square) and medium (wide) both use a full-bleed light street map, a centred avatar pin with a status dot, and a dark floating pill at the bottom.

- Map source: OpenFreeMap Liberty, light style. One map style in v1; the app's satellite option is not used by the widget.
- Pin: circular avatar with initials fallback, dark ring (`#1a1a1a`), drop shadow, and a top-left status dot. Live is green (`#7ec77a`), Reconnecting amber (`#e0b76a`), old fix gray (`#666`). No animated focus ring.
- Pill: dark blurred `rgba(26,26,26,0.92)`, `#4d4d4d` border, `#f0f0f0` text, Manrope 300/400, full pill radius, 8 pt inset, shrink-wrapped and capped at widget width minus 16 pt.
- **No duplicate avatar in the pill.** The centre pin already identifies the friend.
- **No duplicate status dot in the pill.** The colored dot lives only on the pin; the pill carries the status word only. This saves width, especially for `Reconnecting`, and avoids showing the same indicator twice. In paused/no-location states there is no pin and no pill dot.
- Content order is `Name · at Place · status [battery]`.
- Medium is one line. Small is two lines: line 1 `Name [battery]`, line 2 `at Place · status` (or just the status when there is no Place).
- Status is the app's own wording: `Live`, `Reconnecting`, `Last updated 2h ago`, `Sharing paused`, `No location yet`.
- No saved Place means the place label is omitted. No locality or city is invented; PearCircle does no reverse geocoding.
- Battery uses the app's 20x10 SVG badge and percentage: red below 20%, amber below 50%, green at 50% or above, with the charging bolt when charging. No numeric battery means the badge is omitted.
- The app's status thresholds are unchanged: a fix is Live while its age is under 60 seconds (`LIVE_THRESHOLD_MS`), `stale: true` with a fresh timestamp reads Reconnecting, and anything older reads as last updated. A future timestamp is treated as just now, matching the app.

Overflow is single-line and deterministic:

1. The Place label truncates first with a tail ellipsis.
2. If the line is still too wide, the friend's name truncates with a tail ellipsis.
3. Status text and battery never shrink; the pill never wraps or leaves the widget.

The same rule applies to line 2 of the small widget, except that status and battery remain fixed there too.

### States

| Situation | Map and pin | Text |
| --- | --- | --- |
| Live, inside a saved Place | Map, pin with green dot | `Maya Rivera · at Home · Live` + battery |
| Live, no saved Place | Map, pin with green dot | `Maya Rivera · Live` + battery |
| Reconnecting (fresh, stale preload) | Map, pin with amber dot | Place if inside one, then `Reconnecting` + battery |
| Old fix (60 s or more) | Muted map, last known pin with gray dot | `Maya Rivera · Last updated 2h ago` + battery; Place omitted |
| Sharing paused | No map, no pin | `Maya Rivera · Sharing paused`; battery and motion hidden |
| No location yet | No map, no pin | `Maya Rivera · No location yet`; battery hidden |
| No friend selected (default state, or the configured friend was removed) | No map, no pin | `Select a friend`, with a tap opening the widget configuration / friend selection |

Paused wins over no location, and no location wins over any old `lastSeen`. A malformed position or missing/non-finite timestamp is treated as no location rather than showing an undated pin. An old fix keeps its last known pin on a slightly desaturated map, but drops the Place label because it does not describe where the friend is now.

There is **no automatic default friend**. A newly added widget starts with no friend selected and shows `Select a friend`. On iOS 17 the widget uses `AppIntentConfiguration` with a friend picker; the chosen friend is stored by WidgetKit and passed to the snapshot builder as `selectedFriendPubkey`. If the chosen friend leaves every circle or is removed, the widget returns to `Select a friend`. Tapping the unconfigured widget opens the app's selection path; long-pressing the widget and choosing Edit Widget opens the system picker.

### Framing

The map is centred on the friend, with no auto-fit to Places, previous fixes or other members:

- Small base span: 1,000 m square.
- Medium base span: 2,800 x 1,300 m.
- Both dimensions expand proportionally if the shorter side would be less than 4x the fix's reported accuracy. A missing or invalid accuracy is ignored.
- The base spans do not change with movement, so the pin does not appear to jump scale.

The map image contains no pin, pill or text. Those are SwiftUI overlays, so battery/status updates do not require a new map render. Images are rendered at the widget's display scale for the maximum nominal sizes (small 170 x 170 pt, medium 364 x 170 pt): about 340/510 px square and 728/1092 x 340/510 px wide at 2x/3x. SwiftUI lays the map out flexibly for smaller devices using `contentMarginsDisabled()` and `containerBackground(for: .widget)`.

## Snapshot and data flow

```
worklet circles:getAll + selfLastSeen
        |
        v
RN shell: buildWidgetSnapshot(...)  ->  small JSON
        |
        +--> avatar image (if the selected friend has one)
        +--> PearCircleWidgetModule (native, main app)
                 - writes snapshot.json, avatar.img
                 - renders map PNGs with MLNMapSnapshotter + OpenFreeMap Liberty
                 - writes map manifest atomically
                 - asks WidgetCenter to reload timelines (throttled)
        |
        v
WidgetKit extension reads App Group files only
```

`src/lib/widgetSnapshot.js` is a pure function over the data the UI already reads. It mirrors the existing rules in `src/ui/App.jsx` and `src/bare.js`:

- Merge circles the same way as `mergeCircleSnapshots`: member rows by newest `joinedAt`, `lastSeen` by newest `ts`, `presence` by newest `setAt`, Places flattened with their `circleId`. Errored circles and owner-deleted circles are skipped.
- A muted presence row hides the member's location and battery while its `expiresAt` is in the future (or absent); an expired mute reads as visible even if the peer never wrote a resume row.
- Place matching is the app's `currentPlaceFor`: point inside the Place radius, smallest radius wins.
- `effectivePresenceMuted`, `initialsFor`, `shownText` (64-character cap), `liveStatus`, `motionState` and `haversineMeters` are reused, not reimplemented.
- No automatic default friend. `selectedFriendPubkey` comes from the widget's iOS 17 AppIntent configuration. When it is missing, unknown, self, or points at a member who has left, `friend` is `null` and the widget shows `Select a friend`.
- The iOS 17 configuration picker gets its choices from `listWidgetFriends` in the same module. That returns a sorted display-only `friends.json` candidate list (`pubkey`, `name`, `initials`, `circleId`, `circleName`) for non-self members, deduped and capped the same way as the snapshot. It carries no locations, battery, presence or keys.

Snapshot schema (`v: 1`):

```json
{
  "v": 1,
  "generatedAt": 1798599000000,
  "liveThresholdMs": 60000,
  "friend": {
    "pubkey": "…",
    "name": "Maya Rivera",
    "initials": "MR",
    "circleId": "…",
    "circleName": "Family",
    "hasAvatar": true,
    "state": "located",
    "location": {
      "lat": 37.775,
      "lon": -122.419,
      "accuracy": 12,
      "ts": 1798598999000,
      "stale": false,
      "status": "live",
      "battery": 82,
      "isCharging": false,
      "speed": 1.2,
      "motion": "walking",
      "place": { "id": "home", "name": "Home", "type": "home", "circleId": "…" },
      "distanceMeters": 38
    },
    "map": {
      "center": { "lat": 37.775, "lon": -122.419 },
      "accuracyMeters": 12,
      "spans": {
        "small": { "widthMeters": 1000, "heightMeters": 1000 },
        "medium": { "widthMeters": 2800, "heightMeters": 1300 }
      }
    }
  }
}
```

`friend` is `null` in the `Select a friend` state. Otherwise `friend.state` is `located`, `paused` or `noLocation`. For `paused` and `noLocation`, `location` and `map` are `null`, and no last position or battery is written. `location.place` is `null` when there is no containing Place or when the fix is old. `status` is the classification at `generatedAt`; `battery` is clamped and rounded, invalid battery is `null`, and non-charging values are `false`. `speed`/`motion`/`distanceMeters` are kept for a future detail/large layout but are not shown in the small/medium pill.

The widget recomputes Live / Reconnecting / old and the relative age from `ts`, `stale`, `liveThresholdMs` and the timeline entry's date. It does not trust a stale `status` after the snapshot sits on disk, and it can schedule timeline entries at the 60-second boundary and at age-label changes without waking the app.

### Map files and freshness guard

The App Group contains:

- `snapshot.json` — the schema above.
- `friends.json` — display-only candidate list for the iOS 17 widget configuration picker (`pubkey`, `name`, `initials`, `circleId`, `circleName`), from `listWidgetFriends`.
- `avatar.img` — optional, normalised from the selected member's avatar data and removed when `hasAvatar` is false. Initials are used otherwise.
- `map-small.png`, `map-medium.png` — map-only PNGs.
- `map.json` — manifest with the rendered centre, spans, `renderedAt` and the fix timestamp the images were rendered for.

Writes use temporary files and atomic rename; the widget reads only complete snapshots. Map PNGs and their manifest are kept as a set so a widget never mixes two generations.

The widget shows a map image only when all of these hold:

1. `friend.map` exists and `friend.state` is `located`.
2. The manifest's centre matches `friend.map.center` (within 0.5 m) and the spans match.
3. The PNG modification time is not older than `friend.location.ts`.
4. The PNG decodes.

If the image is missing, stale, failed to render or does not match the current fix, the widget shows a dark map fallback and **no pin**. It never puts the pin on a map centred somewhere else. For an old fix whose image passes the guard, the map is shown slightly desaturated with the last known pin.

Map rendering is triggered when a snapshot has a located friend and the map metadata or source avatar changes. A fix at the same coordinates with a newer timestamp still requires a fresh render before the map is shown again; until then the guard hides it. Rendering and timeline reloads are debounced and throttled to avoid churn and WidgetKit reload budget. Timeline entries also cover the Live-to-old transition, so the widget becomes honest about age even if the app is never opened or woken again.

The app keeps the snapshot current while active and on background wakes: after worklet startup, app foreground/background changes, own location updates, circle live-location events, sharing changes, member/join events, `transition:applied`, and a low-frequency refresh while active. Each update re-reads `identity:get` and `circles:getAll`, rebuilds the snapshot and lets the native module decide whether the map needs a new PNG. The extension does no refresh work beyond rereading the App Group.

## Privacy and map attribution

- The widget extension receives no identity secret key, invite key, circle encryption key, encrypted log or P2P handle. It has no P2P code and no network client.
- `snapshot.json` contains derived display data for the selected friend only, and once paused it contains no last location or battery. `friends.json` contains only candidate display names, public member ids (not secret keys), initials and circle labels for the picker; no locations, battery, presence or secrets. App Group files use iOS's default file protection (available after first unlock) so WidgetKit can read them while the phone is locked.
- Map tiles are fetched only by the main app's native snapshotter, using the same public OpenFreeMap Liberty style as the in-app map. Requests contain only map tile coordinates in their URLs, with no names, circles, keys or device location in a body; OpenFreeMap/Cloudflare still sees the requested tile coordinates and internet address, as the app's README already discloses for map tiles. Because the widget map is centred on the friend, the tile area is around the friend. Self-hosted/offline tiles remain a later option; v1 uses public OpenFreeMap as chosen.
- No Apple Maps, MapKit or `MKMapSnapshotter`. No new server, account or subscription.
- OpenFreeMap and OpenStreetMap attribution is required by their terms, and the app already shows `© OpenStreetMap contributors` on its in-app map. For v1 the contributor's choice is to leave a separate attribution chip off the widget, because the widget only displays map images already rendered and saved by the app. A compliance note stays on the proposal: widget-level attribution should be confirmed with Tim/OpenFreeMap terms before upstream submission, and a small credit can be added later (either as a widget overlay or baked into the saved map image) if needed.

## Native and project changes (after approval)

1. **`PearCircleWidgetModule.swift/.m`** in the main app, following the existing `RCT_EXTERN_MODULE` pattern: write the App Group snapshot/friends/avatar, render map PNGs with MapLibre Native `MLNMapSnapshotter`, write the manifest and call `WidgetCenter.shared.reloadTimelines(ofKind:)` with throttling.
2. **MapLibre Native iOS** added through CocoaPods to the app target (the WebView's MapLibre GL JS is not available to the main app in a background wake). This increases the app binary; exact pod/version to be pinned when the target is built.
3. **`PearCircleWidget` extension target**: iOS 17+ deployment target (confirmed: use `contentMarginsDisabled`, `containerBackground` and `AppIntentConfiguration`), flexible small/medium SwiftUI views, timeline provider, App Group reads, Manrope font files bundled in the extension, an AppIntent friend picker backed by `friends.json` with `Select a friend` as the unconfigured default, and a tap deep link to focus the friend. The main app keeps its iOS 15.1 minimum; devices below iOS 17 simply do not offer the widget.
4. **Shell integration** in `app/index.tsx`: a throttle/debounce around snapshot builds, `identity:get` + `circles:getAll`, avatar extraction, background wake hooks, and a deep-link route such as `pear://pearcircle/focus?circleId=…&pubkey=…` that reuses the existing `notification:focus` flow.
5. **Entitlements and signing**: add App Group `group.com.pearcircle` to the app and extension entitlements; add `com.pearcircle.widget` (both provisional, to confirm with Tim). An App Group is the shared on-device container that lets the app and widget extension read and write the same files; a bundle ID is the unique identifier for the widget extension. Neither is a contributor-facing choice: the IDs above are proposed defaults to confirm with Tim. This requires App Group capability on the App IDs and matching provisioning profiles in the Apple Developer portal. `scripts/ios-dev-install.sh` currently relies on a wildcard profile that cannot carry App Groups; `scripts/ios-appstore.sh` and `scripts/app.conf` need the extension bundle id and profile. Simulator builds work without paid signing.
6. **Large and lock-screen widgets** are out of scope for v1. The snapshot carries enough fields to add them later.

## Compat and effects

- Peers and the wire protocol are untouched. Older app versions ignore the new local files.
- The widget can lag the app: it shows the last snapshot written to the App Group and never claims to be a live fetch. Age and status are recomputed by the widget.
- If the app never runs after a new fix, the widget keeps the old snapshot, ages it honestly and eventually hides a map that fails the freshness guard. It does not keep a perpetual "Live".
- If the user pauses sharing for a circle, the next snapshot contains no location or map for that friend and says `Sharing paused`. If the app is not woken to write that snapshot, the widget can show the prior state until the app next runs; WidgetKit cannot be pushed from a peer.
- Extra storage is a few KB of JSON and up to roughly 2–4 MB of PNGs in the App Group. Old map generations are deleted after the new manifest is live.
- The main app gains a native map renderer and App Group capability; the app's in-app WebView map is unchanged.

## Verify

On Linux before Mac access:

- `tests/widgetSnapshot.test.js`: all mockup states, no-selection `Select a friend` state, pause precedence and expiry, Place containment and smallest-radius selection, battery/charging normalization, motion buckets, old fix dropping Place, accuracy span expansion, own-fix distance, missing timestamp treated as no location, malformed inputs, picker candidate list, long names.
- `npm run verify` (jest, bare bundles, UI bundle).

With Mac + iOS Simulator access:

- Build the app + widget target, run on an iPhone simulator, add small and medium widgets to the Home Screen.
- Seed or drive sample snapshots through the real app and verify the states at real WidgetKit sizes and margins: unconfigured `Select a friend`, configured friend selection and persistence, removed/left friend falling back to selection, Live inside Home, Live no Place, Reconnecting, old fix, paused, no location, long Place name, and a friend with a photo avatar and one with initials.
- Simulate movement with `xcrun simctl location` and confirm the snapshot/PNG update, freshness guard, Live-to-old timeline transition without reopening the app, and map render throttling.
- Suspend/kill and relaunch the app; confirm the widget still reads only App Group files, does not fetch, and never shows a pin on a mismatched/stale map.
- Inspect App Group contents to confirm no keys, invite data or ciphertext. Review whether the widget needs its own map attribution (currently omitted, with the in-app credit only) before upstream submission.
- Record screenshots for the PR only after the user has personally viewed/tested the simulator output. A physical-device build needs Tim's team/App Group provisioning profile.

## Rollback

Remove the widget target, `PearCircleWidgetModule`, shell hooks and App Group entitlement, and delete the derived files. No wire data or peer-visible record changes; the app returns to its previous state.

## Decided for v1

- **Widget target**: iOS 17+ (confirmed by contributor), while the main app keeps iOS 15.1. The widget uses `AppIntentConfiguration` for the friend picker.
- **Friend selection**: no automatic default; unconfigured widget shows `Select a friend`; picker choices come from the display-only App Group candidate list. A removed pick returns to `Select a friend`.
- **Map attribution**: omitted as a separate widget chip for now per contributor preference, relying on the app's existing `© OpenStreetMap contributors` credit and saved map images; compliance note retained below.
- **Map image source**: fixed OpenFreeMap Liberty street style rendered by the main app with `MLNMapSnapshotter`; no Apple Maps/MapKit.

## Open questions

1. **App Group and widget bundle ids**: confirm `group.com.pearcircle` and `com.pearcircle.widget` (proposed technical defaults, not contributor decisions), and how Tim wants the App ID capability and provisioning profiles managed for device and App Store builds.
2. **Widget attribution**: omitted for now per contributor preference, relying on the app's existing `© OpenStreetMap contributors` credit and the fact that widget maps come directly from saved app-rendered files. Confirm whether Tim/OpenFreeMap terms require widget-level credit; if so, add a small chip or bake it into the map image before upstream submission.
