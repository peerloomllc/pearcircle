# Let iPhones put PearCircle to sleep instead of ending it

**Status**: Proposed 2026-12-22.

**Goal**: Stop iOS ending PearCircle soon after it is left, without losing location updates, Place alerts or drives.

**Tier**: T2. One new message from the shell to the worklet. Nothing changes between members: no new keys, values or topics, so old and new builds work together as before.

## Background

Measured on the iPhone SE on 2026-12-22 (PearCircle 1.1.7, open 20 s, then Settings in front): iOS ended it after 43 s. The other apps had the same fault and were ended after about 32 s. When an app is left, bare-kit asks iOS for time to finish and gives it back once the worklet is quiet. Our connections and timers never go quiet, so the time runs out and iOS ends the app.

The other apps now close their connections 10 s after being left and idle (`iosSleep.js`, PearList #284). They then stay asleep in memory. PearTune also stays awake while music plays (#480).

PearCircle differs in three ways:

1. **iOS wakes it for location.** A move of about 500 m, a Place boundary, a visit or movement wakes it. Today the app has been ended by then, so iOS starts it again from nothing. A sleeping app would be woken instead, and the worklet has to be told.
2. **It records drives.** During a drive it is in "tracking" mode with GPS on, and must stay awake.
3. **A fresh start is treated as a sign of movement.** Every new process keeps GPS on for its first 90 s (`MODE_BOOT_GRACE_MS`), because on a real drive on 2026-07-22 switching GPS off at once meant no trip was recorded. A woken app has no fresh start, so it would lose those 90 s.

**Drives are probably being cut up today.** In the 43 s measurement the log shows the app still in tracking mode, with no switch to idle, when iOS ended it. So GPS being on did not protect it. That would also happen in the middle of a drive. It fits the drive of 2026-07-22 (22 minutes, 4 separate wakes) and is the reason trips needed a saved checkpoint. This is one measurement with a parked phone, so step 1 below checks it first.

## Plan

**Step 1: measure today's behaviour.** Simulate a drive of about 10 minutes on the iPhone SE (`devicectl device simulate location route`) with the current code. Record how often iOS ends the app, how many fixes arrive and what trip comes out. If iOS does not end it during a drive, the "stay awake" rule below stays, but the gain is smaller than expected.

**Step 2: the change.**

| Situation in the background | What the app does |
|---|---|
| Idle mode | Closes connections after 10 s and sleeps |
| Tracking mode (a drive, recent movement, the first 90 s) | Stays awake and connected |
| iOS delivers a location, Place, visit or movement event while asleep | Wakes, handles it, reconnects and sends it, then sleeps again after 10 s unless it is now tracking |
| Opened again | Wakes and reconnects |

- **Worklet:** add `iosSleep.js`, using the existing `_swarm`. The seeder connections share its DHT and close with it.
- **Shell:** the rule from PearTune (`app/worklet-sleep.js`), with "tracking" in place of "music is playing". It listens to `location:mode:set`, which already exists. Every native location event wakes the worklet before it is passed on.
- **The 90 s of GPS after a wake:** a new message, `app:woken`, sent when a location event wakes a sleeping worklet. It restarts the same 90 s window a fresh start gets, so a drive is noticed as it is now.
- **Saved fixes:** native writes every fix to a file, and the worklet collects them at each start and on opening. With fewer starts that must also happen on each wake, or the file grows.
- **Timers:** they stand still during sleep. The one that ends GPS after movement stops only runs in tracking mode, where the app stays awake. A trip left open is closed on the next wake, as today.

**Step 3: test the new code** on the same simulated drive and compare with step 1.

Android does not change.

## Risks

- **Battery.** If the app stayed in tracking mode by mistake, GPS would stay on. Today iOS ending the app hides such a fault. The test includes parking after a drive and checks that GPS goes off and the app sleeps.
- **Late updates to the circle.** A woken app has to reconnect before others see the new position. The other apps took 0.4 to 7 s on Wi-Fi. A fresh start has to connect too, so this should be no slower than today. It will be measured.
- **iOS may still end a sleeping app** when it needs the memory. Then PearCircle starts from nothing on the next event, exactly as today. That path stays.

## Testing

On the iPhone SE:

1. Left in idle mode for 5 minutes: same process.
2. Simulated 10 minute drive with the app left and never opened: same process throughout, one trip with the right length, nothing missing from the route.
3. Parked after the drive: GPS off within the existing limits, then asleep.
4. Asleep, then a simulated move into and out of a Place: the alert is recorded and reaches a second device. Time it.
5. Ended on purpose in the middle of a drive: the trip still comes out, as `scripts/ios-sim-trip-smoke.sh` checks now.
6. `npm run verify`, with unit tests for the sleep rule and `app:woken`.

A simulated drive does not trigger the iPhone's motion sensor, so **one real drive is needed before release**. The iPhone SE has no SIM card, so its trip would reach others once it is back on Wi-Fi.

**Keeping fake positions away from real people.** A simulated location applies to the whole phone, and the PearCircle on the iPhone SE is in 2 circles. Its sharing has to be paused in both during the tests, and the tests run in a separate copy of the app (`com.pearcircle.sleeptest`) with a circle of its own.

## Rollback

Remove the call to `sleepWithApp` and the shell rule. The app goes back to being ended by iOS and started again on the next event. Nothing stored changes.

## Questions for Tim

1. May I pause sharing in both circles on the iPhone SE during the tests, and turn it back on afterwards? Recommended: yes.
2. Can you take the iPhone SE on one real drive before this is released? Recommended: yes. Merging can happen before that.
