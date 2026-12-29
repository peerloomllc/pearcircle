import Foundation
import CoreLocation
import CoreMotion
import Network
import UIKit
import React

// iOS counterpart to Android's PearCircleLocationModule + LocationService.
// On iOS the OS itself handles the "foreground service" role: with the
// `location` UIBackgroundMode set in Info.plist and Always authorization
// granted, CLLocationManager keeps delivering updates while the app is
// suspended. There is no separate Service to stand up.
//
// Emit contract matches Android exactly so the worklet's IPC handlers
// (`location:update`, `network:changed` in src/bare.js) need zero
// changes:
//   PearCircleLocation:update
//     { lat, lon, accuracy, ts, speed, battery, isCharging }
//   PearCircleLocation:network:changed
//     { transport, netHandle }
@objc(PearCircleLocation)
class PearCircleLocationModule: RCTEventEmitter, CLLocationManagerDelegate {

  private static let UPDATE_EVENT = "PearCircleLocation:update"
  private static let NETWORK_EVENT = "PearCircleLocation:network:changed"
  private static let REGION_ENTER_EVENT = "PearCircleLocation:region:enter"
  private static let REGION_EXIT_EVENT = "PearCircleLocation:region:exit"
  private static let MOTION_EVENT = "PearCircleLocation:motion:changed"
  // CoreLocation paused or resumed continuous delivery on its own. Surfaced to
  // JS purely so it lands in trips.log: a pause is the moment the app loses its
  // reason to keep running in the background, and until this event existed
  // there was no signal anywhere that it had happened (2026-07-21).
  private static let UPDATES_PAUSED_EVENT = "PearCircleLocation:updates:paused"
  private static let DEBOUNCE_SECONDS: TimeInterval = 2.0
  // CoreMotion smoothing (proposal 2026-05-21 Q4, reusing the 2026-05-03
  // isMoving decision): a raw classification must repeat this many
  // consecutive activity callbacks before it flips the value emitted to
  // JS, filtering CoreMotion's brief low-confidence flickers.
  private static let MOTION_SMOOTHING_SAMPLES = 3
  // Cold-start launch path: when iOS revives the app from a region
  // crossing while the user had it force-quit, didEnterRegion can fire
  // before the JS bundle finishes booting and attaches the
  // NativeEventEmitter listener. Buffer up to this many events so the
  // first crossing isn't lost; cap the queue so a runaway scenario
  // (JS never attaches) can't grow unbounded.
  private static let REGION_BUFFER_MAX = 64
  // Self-region re-centering (Tier 1 B, 2026-05-29). A single dynamic
  // geofence centered on the user's current location; exiting it wakes
  // the app (even when suspended / force-quit) at SELF_REGION_RADIUS
  // granularity, much finer than SLC's ~500m, at negligible battery. The
  // id is namespaced so it never collides with a Place region and is
  // excluded from the setMonitoredRegions reconciliation.
  private static let SELF_REGION_ID = "pearcircle:self-region"
  private static let SELF_REGION_RADIUS: CLLocationDistance = 120
  // Apple caps an app at 20 simultaneously-monitored regions; reserve
  // one for the self-region so a 20-Place user doesn't starve it.
  private static let MAX_PLACE_REGIONS = 19

  private var manager: CLLocationManager?
  private var hasListeners = false
  // Adaptive location mode (proposal 2026-05-16). Worklet drives this
  // via setMode("idle" | "tracking"). Both modes leave the SLC
  // subscription on so iOS keeps waking us for ~500m cell-tower moves
  // even when continuous delivery is stopped. Default "tracking" keeps
  // behavior identical to pre-adaptive until the worklet's first
  // setMode call lands.
  private var currentMode: String = "tracking"
  // False while every circle is paused. The manager's first authorization
  // callback, a mode change or a one-shot must not turn location back on then,
  // and no fix goes into the durable log.
  private var updatesOn = false
  // Meters between two fixes worth passing on.
  private static let MIN_MOVE: CLLocationDistance = 5
  private var lastEmitted: CLLocation?
  // FIFO of region events that fired while no JS listener was attached.
  // Flushed in startObserving when the shell side wires up the
  // NativeEventEmitter listener.
  private var bufferedRegionEvents: [(name: String, body: [String: Any])] = []
  // Latest location fix that arrived while no JS listener was attached.
  // A Visit / SLC / region crossing can revive a force-quit app and
  // deliver a fix before the RN bundle wires up the emitter; without
  // this the wake would be wasted. Only the newest fix matters, so this
  // is a single slot (newer supersedes), flushed in startObserving.
  private var pendingLocation: [String: Any]?
  // Set when the next fix should re-center the self-region: after a
  // self-region exit (the user moved out of the circle) or when no
  // self-region is armed yet. Keeps re-centering off the per-fix hot
  // path while the user stays put inside the circle.
  private var pendingSelfRecenter = false

  // Durable background fix log (proposal 2026-07-18-background-trip-capture,
  // Part B). A trip only materializes if the worklet processes a continuous fix
  // stream through its whole drive, but on a backgrounded iPhone the worklet is
  // killed and SLC-relaunched repeatedly mid-drive, so the in-memory trip is
  // lost before it can finalize (measured: 57 trips reached active, 0 created
  // over 48h). The single-slot pendingLocation only holds the newest fix, so
  // intermittent background wakes can't be replayed into a trip after the fact.
  // Here we durably append EVERY fix that arrives while JS is detached to a
  // flat append-only file; on a later worklet wake the shell drains the slice
  // through the one JS trip machine (stepTrip), which is ts-driven so a replay
  // reconstructs the identical trip. Trip-only: fixes delivered while JS IS
  // attached go through the live location:update path and are not logged here,
  // so the drain never double-processes a fix the trip machine already saw.
  private lazy var fixLogURL: URL = {
    let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    // In Documents so it can be pulled off the phone, same as coldstart.log and
    // trips.log. AppDelegate keeps this folder out of backups.
    return docs.appendingPathComponent("pearcircle/fixbuffer.log")
  }()
  private let fixLogQueue = DispatchQueue(label: "com.pearcircle.fixlog")
  private var fixLogAppendsSinceCompact = 0
  // Age backstop: a device that never drains cannot grow the file past trip
  // retention (14d), matching the JS side's pruneOldTrips cutoff.
  private static let FIX_LOG_MAX_AGE_MS: Double = 14 * 24 * 60 * 60 * 1000
  // Hard line cap backstop, dropping oldest, so a pathological never-draining
  // device is bounded even within the age window.
  private static let FIX_LOG_MAX_LINES = 20000
  // Floor on the encoded size of one fix line, used by fixLogMayExceedCapLocked
  // to turn the line cap into a stat-only byte test. `{"ts":,"lat":,"lon":,
  // "speed":,"accuracy":}` plus the newline is 48 bytes of punctuation before a
  // single digit of data, so 64 is a safe under-estimate.
  private static let FIX_LOG_MIN_LINE_BYTES = 64
  // Compact (age + cap) after this many appends so append stays O(1) and the
  // file is swept without reading it on every fix.
  private static let FIX_LOG_COMPACT_EVERY = 500

  // CoreMotion activity monitoring (proposal 2026-05-21). Feeds the
  // worklet a trip-detector-independent "device started moving" signal
  // so it can leave SLC-only "idle" mode promptly, closing the
  // idle-trap. Runs on the always-on motion coprocessor at negligible
  // battery cost. motionEmittedMoving is the smoothed state last sent
  // to JS; motionPendingMoving / motionPendingCount implement the
  // N-consistent-samples smoothing (see MOTION_SMOOTHING_SAMPLES).
  private var motionManager: CMMotionActivityManager?
  private var motionUpdatesActive = false
  private var motionEmittedMoving = false
  private var motionPendingMoving: Bool?
  private var motionPendingCount = 0

  // Resolver for an in-flight startUpdates() call that's blocked on
  // the user's response to the location-permission dialog. didChange
  // fires later with the result; we resolve(true|false) at that point.
  // If a second startUpdates() arrives before the first resolves we
  // resolve the prior one as false rather than leaking it.
  private var pendingResolve: RCTPromiseResolveBlock?

  // One-shot last-known fallback (proposal 2026-06-03, iOS parity with the
  // Android requestSingleFix). requestLocation() can fail to obtain a fresh
  // fix (indoors, precise-location off, no signal) and then emits nothing,
  // leaving a stationary phone's shared position frozen. We track the in-
  // flight one-shot; if it hasn't delivered within SINGLE_FIX_TIMEOUT (or it
  // fails), we publish the cached last-known fix (mgr.location) instead, with
  // its real timestamp, so peers see the last real position rather than a
  // multi-day freeze. The gen token ignores a stale timeout after a newer
  // one-shot supersedes it.
  private var singleFixPending = false
  private var singleFixGen = 0
  private static let SINGLE_FIX_TIMEOUT: TimeInterval = 8

  // Network-change debounce. iOS emits a burst of NWPathMonitor
  // callbacks during a single transition (interface up, address
  // assigned, default route changed, ...). We collapse them with a
  // 2s debounce, identical to the Android side. lastTransport guards
  // against emitting when the actual stack didn't change. The
  // monotonic netSeq stands in for Android's network handle so the
  // worklet has a numeric tag to log.
  private var pathMonitor: NWPathMonitor?
  private let pathQueue = DispatchQueue(label: "com.pearcircle.netpath")
  private var debounceItem: DispatchWorkItem?
  private var hasSeenInitialPath = false
  private var lastTransport: String?
  private var netSeq: Int64 = 0

  override init() {
    super.init()
    // Battery monitoring must be enabled before batteryLevel /
    // batteryState read anything other than -1 / .unknown. Apple
    // requires this on the main thread.
    DispatchQueue.main.async {
      UIDevice.current.isBatteryMonitoringEnabled = true
    }
    startPathMonitor()
  }

  deinit {
    pathMonitor?.cancel()
    motionManager?.stopActivityUpdates()
  }

  override static func requiresMainQueueSetup() -> Bool { return true }

  override func supportedEvents() -> [String] {
    return [
      PearCircleLocationModule.UPDATE_EVENT,
      PearCircleLocationModule.NETWORK_EVENT,
      PearCircleLocationModule.REGION_ENTER_EVENT,
      PearCircleLocationModule.REGION_EXIT_EVENT,
      PearCircleLocationModule.MOTION_EVENT,
      PearCircleLocationModule.UPDATES_PAUSED_EVENT,
    ]
  }

  override func startObserving() {
    hasListeners = true
    // Drain any region events that fired while !hasListeners. Capture
    // and clear before sending so a re-entrant stopObserving from
    // inside sendEvent (shouldn't happen, but defensively) doesn't
    // re-append into the buffer we're iterating.
    let pending = bufferedRegionEvents
    bufferedRegionEvents.removeAll()
    for event in pending {
      sendEvent(withName: event.name, body: event.body)
    }
    // Flush a location fix that landed during the cold-start window
    // (Visit / SLC / region wake before JS attached) so the wake-driven
    // refresh actually reaches the worklet.
    if let loc = pendingLocation {
      pendingLocation = nil
      sendEvent(withName: PearCircleLocationModule.UPDATE_EVENT, body: loc)
    }
  }
  override func stopObserving() { hasListeners = false }

  // MARK: - JS-exposed API

  @objc func startUpdates(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      self.updatesOn = true
      let mgr = self.ensureManager()
      let status: CLAuthorizationStatus
      if #available(iOS 14.0, *) {
        status = mgr.authorizationStatus
      } else {
        status = CLLocationManager.authorizationStatus()
      }
      switch status {
      case .notDetermined:
        if let prior = self.pendingResolve {
          prior(false)
        }
        self.pendingResolve = resolve
        // Always > WhenInUse for background sharing; iOS may show
        // WhenInUse first and prompt for the Always upgrade later
        // through its own provisional flow.
        mgr.requestAlwaysAuthorization()
      case .restricted, .denied:
        resolve(false)
      case .authorizedWhenInUse:
        // Foreground updates work; background callbacks won't fire
        // until the user upgrades to Always. Start anyway and request
        // the upgrade -- iOS suppresses the duplicate dialog itself.
        mgr.requestAlwaysAuthorization()
        self.startUpdatesNow(mgr)
        resolve(true)
      case .authorizedAlways:
        self.startUpdatesNow(mgr)
        resolve(true)
      @unknown default:
        resolve(false)
      }
    }
  }

  @objc func stopUpdates(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    stop(keepWaking: false, resolve)
  }

  // For a pause with an end time: SLC stays on, so iOS still wakes the app and
  // the worklet can end the pause on time. The worklet drops the fixes.
  @objc func stopUpdatesKeepWaking(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    stop(keepWaking: true, resolve)
  }

  private func stop(keepWaking: Bool, _ resolve: @escaping RCTPromiseResolveBlock) {
    DispatchQueue.main.async {
      self.updatesOn = false
      // SLC, visits and regions outlive the process, so an app launched while
      // paused needs a manager to stop them.
      let mgr = self.ensureManager()
      // Stop BOTH continuous and SLC. The FGS-lifecycle caller (mute
      // every circle) wants the radio fully idle; leaving SLC on would
      // still wake the worklet for nothing. CoreMotion activity
      // monitoring stops too -- with sharing off there is no escalation
      // for it to drive.
      mgr.stopUpdatingLocation()
      if keepWaking {
        mgr.startMonitoringSignificantLocationChanges()
      } else {
        mgr.stopMonitoringSignificantLocationChanges()
      }
      mgr.stopMonitoringVisits()
      // Drop the self-region too; with sharing off there is no reason to
      // wake on movement.
      for region in mgr.monitoredRegions
          where region.identifier == PearCircleLocationModule.SELF_REGION_ID {
        mgr.stopMonitoring(for: region)
      }
      self.pendingSelfRecenter = false
      self.stopActivityUpdates()
      resolve(true)
    }
  }

  // Read the current authorization status without triggering a dialog.
  // Used by the shell to decide whether to show the priming screen and
  // by the home banner to nudge users stuck below Always toward the
  // iOS Settings deep-link.
  @objc func getAuthorizationStatus(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      let mgr = self.ensureManager()
      let status: CLAuthorizationStatus
      if #available(iOS 14.0, *) {
        status = mgr.authorizationStatus
      } else {
        status = CLLocationManager.authorizationStatus()
      }
      let s: String
      switch status {
      case .notDetermined:        s = "notDetermined"
      case .restricted:           s = "restricted"
      case .denied:               s = "denied"
      case .authorizedWhenInUse:  s = "whenInUse"
      case .authorizedAlways:     s = "always"
      @unknown default:           s = "unknown"
      }
      resolve(s)
    }
  }

  // Deep-link into the iOS Settings app's PearCircle entry. Apple allows
  // this URL; it's the canonical "send the user to fix this permission"
  // path. Resolves true on a successful open.
  @objc func openSettings(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      guard let url = URL(string: UIApplication.openSettingsURLString) else {
        resolve(false)
        return
      }
      UIApplication.shared.open(url, options: [:]) { ok in
        resolve(ok)
      }
    }
  }

  // Replace the set of CLCircularRegions we monitor with the supplied
  // list. Apple caps each app at 20 simultaneously-monitored regions
  // (shared with iBeacon); the caller is expected to enforce the cap
  // before invoking. Each entry is `{ id: String, lat: Double,
  // lon: Double, radius: Double }`; radius is in meters. We stop
  // monitoring any region whose identifier isn't in the new set, then
  // start fresh monitoring for the new set. CLLocationManager keeps
  // monitored regions persistent across app launches at the OS level,
  // so this is the canonical way to reconcile the registered set on
  // every launch: call setMonitoredRegions with the desired list and
  // the OS does the diff. Returns the count of regions now registered.
  @objc func setMonitoredRegions(
    _ regions: NSArray,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      let mgr = self.ensureManager()
      // Apple requires location authorization (when in use is enough
      // for region monitoring to register, but didEnterRegion only
      // fires reliably with Always). We still register what we can.
      var desired: [(id: String, lat: Double, lon: Double, radius: Double)] = regions.compactMap { raw in
        guard let dict = raw as? [String: Any],
              let id = dict["id"] as? String,
              let lat = (dict["lat"] as? NSNumber)?.doubleValue,
              let lon = (dict["lon"] as? NSNumber)?.doubleValue,
              let radius = (dict["radius"] as? NSNumber)?.doubleValue,
              radius > 0 else {
          return nil
        }
        return (id, lat, lon, radius)
      }
      // Reserve one of Apple's 20 region slots for the self-region (Tier
      // 1 B) so a user with many Places can't starve the movement-wake
      // mechanism. The worklet already caps + prioritizes Places; this
      // trims the tail of that list. Phase 3 distance-based Place
      // rotation should account for the reserved slot too.
      if desired.count > PearCircleLocationModule.MAX_PLACE_REGIONS {
        NSLog("PearCircleLocation: trimming %d place regions to %d (1 reserved for self-region)",
              desired.count, PearCircleLocationModule.MAX_PLACE_REGIONS)
        desired = Array(desired.prefix(PearCircleLocationModule.MAX_PLACE_REGIONS))
      }
      let desiredIds = Set(desired.map { $0.id })
      // Stop monitoring anything that's been dropped from the set or
      // is a non-circular region (defensive; only CLCircularRegion
      // entries should exist, but the OS may have leftover types).
      // Never touch the self-region here; it is managed independently by
      // recenterSelfRegion and is not part of the Place set.
      for region in mgr.monitoredRegions
          where region.identifier != PearCircleLocationModule.SELF_REGION_ID
              && !desiredIds.contains(region.identifier) {
        mgr.stopMonitoring(for: region)
      }
      // Start (or refresh) monitoring for each desired region. Apple
      // tolerates startMonitoring on an already-monitored identifier
      // by replacing the registration, which lets us pick up edits
      // (radius change, recenter) on the same id without a stop+start
      // ceremony.
      let monitoredById: [String: CLRegion] = Dictionary(uniqueKeysWithValues: mgr.monitoredRegions.map { ($0.identifier, $0) })
      for entry in desired {
        // If the region exists with identical geometry, leave it
        // alone to avoid bouncing the OS state (and the brief gap
        // where neither registration is active).
        if let existing = monitoredById[entry.id] as? CLCircularRegion,
           existing.center.latitude == entry.lat,
           existing.center.longitude == entry.lon,
           existing.radius == entry.radius {
          continue
        }
        // If geometry changed, stop the old one first so the new
        // registration doesn't collide.
        if let existing = monitoredById[entry.id] {
          mgr.stopMonitoring(for: existing)
        }
        let region = CLCircularRegion(
          center: CLLocationCoordinate2D(latitude: entry.lat, longitude: entry.lon),
          radius: entry.radius,
          identifier: entry.id
        )
        region.notifyOnEntry = true
        region.notifyOnExit = true
        mgr.startMonitoring(for: region)
      }
      // Report Place count only; the self-region is internal and would
      // otherwise inflate the worklet's accounting against its own cap.
      let placeCount = mgr.monitoredRegions.filter {
        $0.identifier != PearCircleLocationModule.SELF_REGION_ID
      }.count
      resolve(["count": placeCount])
    }
  }

  // Inspect what CLLocationManager currently has registered. Useful
  // for tests and debug surfaces, and for reconciling the JS-side
  // desired set against the OS-side reality.
  @objc func getMonitoredRegions(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      let mgr = self.ensureManager()
      var out: [[String: Any]] = []
      for region in mgr.monitoredRegions {
        guard let circular = region as? CLCircularRegion else { continue }
        out.append([
          "id": circular.identifier,
          "lat": circular.center.latitude,
          "lon": circular.center.longitude,
          "radius": circular.radius,
        ])
      }
      resolve(out)
    }
  }

  // MARK: - CLLocationManagerDelegate

  // iOS 14+ delegate.
  @available(iOS 14.0, *)
  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    handleAuthChange(manager: manager, status: manager.authorizationStatus)
  }

  // Pre-iOS 14 delegate. Kept for completeness; deployment target is
  // 15.1 today but the bridging header doesn't strip it.
  func locationManager(
    _ manager: CLLocationManager,
    didChangeAuthorization status: CLAuthorizationStatus
  ) {
    handleAuthChange(manager: manager, status: status)
  }

  func locationManager(
    _ manager: CLLocationManager,
    didUpdateLocations locations: [CLLocation]
  ) {
    guard let loc = locations.last else { return }
    // A fresh fix satisfies any in-flight one-shot, so its timeout/last-known
    // fallback should not fire.
    // Unless it answers a one-shot, pass on only a real move (see applyModeTuning).
    let answersOneShot = singleFixPending
    singleFixPending = false
    let moved = lastEmitted.map { loc.distance(from: $0) >= PearCircleLocationModule.MIN_MOVE } ?? true
    guard answersOneShot || moved || pendingSelfRecenter else { return }
    lastEmitted = loc
    emitLocation(loc)
    // Arm the self-region on the first fix, or re-center it after an
    // exit (Tier 1 B). No churn while the user stays inside the circle;
    // each SELF_REGION_RADIUS of travel costs one exit + re-center.
    if updatesOn && (pendingSelfRecenter || !hasSelfRegion(manager)) {
      pendingSelfRecenter = false
      recenterSelfRegion(manager, at: loc)
    }
  }

  // CoreLocation decided to stop delivering continuous updates. Until this was
  // added (2026-07-21) the delegate did not exist at all, so a pause left no
  // trace anywhere and nothing ever restarted delivery: the app simply went
  // quiet and waited for the next SLC wake. Two jobs here, deliberately kept
  // separate so the drive tells us which one mattered.
  //
  // 1. Say so. The event reaches trips.log via the shell, which is the only way
  //    to confirm or kill the diagnosis that pausing is what starves the fix
  //    stream. If this line never appears on a drive, the theory is wrong.
  // 2. Re-arm. In tracking mode a pause is never what we want, so ask for
  //    delivery again. Best-effort by nature: if iOS suspends us in the same
  //    breath, this may not get to run, which is exactly why (1) is not
  //    conditional on it.
  func locationManagerDidPauseLocationUpdates(_ manager: CLLocationManager) {
    NSLog("PearCircleLocation: CoreLocation paused updates (mode=%@)", currentMode)
    if hasListeners {
      sendEvent(withName: PearCircleLocationModule.UPDATES_PAUSED_EVENT,
                body: ["paused": true, "mode": currentMode])
    }
    if updatesOn && currentMode == "tracking" {
      applyModeTuning(manager)
      manager.startUpdatingLocation()
    }
  }

  func locationManagerDidResumeLocationUpdates(_ manager: CLLocationManager) {
    NSLog("PearCircleLocation: CoreLocation resumed updates (mode=%@)", currentMode)
    if hasListeners {
      sendEvent(withName: PearCircleLocationModule.UPDATES_PAUSED_EVENT,
                body: ["paused": false, "mode": currentMode])
    }
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    NSLog("PearCircleLocation: didFailWithError %@", error.localizedDescription)
    // If a one-shot was in flight and CoreLocation couldn't produce a fix,
    // republish the cached last-known instead of emitting nothing (parity
    // with Android's last-known fallback, proposal 2026-06-03).
    if singleFixPending {
      singleFixPending = false
      if let last = manager.location {
        emitLocation(last)
      }
    }
  }

  // Visit arrive/depart callback (Tier 1 A, 2026-05-29). departureDate
  // == distantFuture means the visit is ongoing (the user just arrived /
  // is still here); a real departureDate means they left. iOS may revive
  // a force-quit app to deliver this, so it is a key freshness signal
  // for a stationary, backgrounded phone.
  func locationManager(_ manager: CLLocationManager, didVisit visit: CLVisit) {
    let isArrival = visit.departureDate == Date.distantFuture
    if isArrival {
      // They are at this coordinate right now. Emit it immediately,
      // stamped now, so lastSeen refreshes even if a precise fix can't
      // be had (indoor "Home"/"Work" visits, where GPS often stalls).
      let fix = CLLocation(
        coordinate: visit.coordinate,
        altitude: 0,
        horizontalAccuracy: visit.horizontalAccuracy >= 0 ? visit.horizontalAccuracy : 0,
        verticalAccuracy: -1,
        timestamp: Date()
      )
      emitLocation(fix)
    }
    // Refine with (arrival) or rely on (departure) a precise current fix.
    // requestLocation routes through didUpdateLocations -> emitLocation,
    // superseding the coarse visit coordinate when a real fix lands.
    manager.requestLocation()
  }

  // CLCircularRegion enter/exit callbacks. Fires both while the app is
  // running and when iOS revives the app from a force-quit / terminated
  // state on a boundary cross. emitOrBufferRegion routes through the
  // bridge if JS is listening; otherwise queues for the cold-start
  // flush in startObserving so the first crossing isn't lost while the
  // RN bundle is still booting.
  func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
    // The self-region is exit-only and internal; never forward it as a
    // Place crossing (the worklet would fail to classify the id).
    if region.identifier == PearCircleLocationModule.SELF_REGION_ID { return }
    emitOrBufferRegion(name: PearCircleLocationModule.REGION_ENTER_EVENT, id: region.identifier)
  }

  func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
    if region.identifier == PearCircleLocationModule.SELF_REGION_ID {
      // The user left the self-region, i.e. moved ~SELF_REGION_RADIUS.
      // Pull a fresh fix: requestLocation publishes it via emitLocation
      // and the didUpdateLocations handler re-centers the self-region.
      // This is not a Place event, so it never reaches the worklet's
      // geofence classifier.
      pendingSelfRecenter = true
      manager.requestLocation()
      return
    }
    emitOrBufferRegion(name: PearCircleLocationModule.REGION_EXIT_EVENT, id: region.identifier)
  }

  // OS-side failure to start or maintain a region monitor. Usually
  // means we exceeded the 20-region cap, the user revoked Always
  // authorization, or the region geometry was invalid. Logged so the
  // first incident surfaces in device logs; not propagated to JS
  // because the JS classifier still covers the foreground case.
  func locationManager(_ manager: CLLocationManager, monitoringDidFailFor region: CLRegion?, withError error: Error) {
    NSLog("PearCircleLocation: monitoringDidFailFor %@ -- %@", region?.identifier ?? "<nil>", error.localizedDescription)
  }

  // MARK: - Helpers

  private func ensureManager() -> CLLocationManager {
    if let m = manager { return m }
    let m = CLLocationManager()
    m.delegate = self
    // NearestTenMeters keeps the radio in a much lower-power mode than
    // Best (which pins the GPS chip on). 10m is plenty for friend-on-
    // a-map rendering, trip polylines, and the geofence layer (region
    // monitoring runs on its own OS-managed pipeline and is unaffected
    // by this knob).
    m.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
    // MIN_MOVE, 5m (was 10m, foreground-refresh 2026-05-29): tightens how often a
    // moving device republishes so the map and trip polylines refresh
    // sooner. Still well above kCLDistanceFilterNone, which fires on
    // every raw GPS sample and pins the radio -- the battery posture
    // (NearestTenMeters accuracy + pausesLocationUpdatesAutomatically +
    // SLC-backed adaptive idle) is unchanged. Note this knob only
    // affects a device that is actually moving; the stationary-staleness
    // case is handled by requestSingleFix on foreground.
    // Pausing is now per-mode, not fixed on. See applyModeTuning.
    applyModeTuning(m)
    // allowsBackgroundLocationUpdates needs UIBackgroundModes "location"
    // in Info.plist (set) and Always authorization at runtime; iOS
    // silently ignores the flag otherwise.
    m.allowsBackgroundLocationUpdates = true
    // Hidden (was true, 2026-06-05): the blue status-bar location pill is
    // a single shared system indicator, and tapping it returns to the app
    // that displays it. With this true, PearCircle's continuous-tracking
    // mode owned the pill while the user was driving with Google Maps or
    // ordering on the Chick-fil-A app, so tapping the pill to jump back to
    // that app opened PearCircle instead. Only continuous startUpdatingLocation
    // shows the pill (SLC, visits, and region monitoring never do), which is
    // why apps like Life360 that lean on those pipelines never steal it.
    // Setting false removes us from owning/displaying the pill (allowed
    // under Always authorization) while continuous background tracking and
    // trip polylines keep working unchanged.
    m.showsBackgroundLocationIndicator = false
    manager = m
    return m
  }

  // Auto-pausing and activityType, set per adaptive mode rather than once at
  // manager creation.
  //
  // Why this is per-mode now (measured 2026-07-21): with pausing on in BOTH
  // modes, a real drive gave the app a median lifetime of 20-50 SECONDS per
  // wake, across every build tested, and ~18 native fixes in 4.5 hours. The
  // UIBackgroundModes "location" entitlement only keeps a process alive while
  // updates are actually being delivered, so the moment CoreLocation pauses us
  // we lose the reason to keep running: iOS suspends then terminates the app,
  // and only SLC or a visit can bring it back 15-30 minutes later. A trip needs
  // 30s of arming plus sustained motion, so it never had a chance. That is the
  // real reason no trip has ever been created on iOS, not the in-memory trip
  // state the 2026-07-18 proposal set out to make durable.
  //
  // The battery history matters here and does NOT argue against this. Pausing
  // was turned on because it "combined with Best accuracy kept the GPS chip hot
  // 24/7". Accuracy is now NearestTenMeters, so the expensive half of that pair
  // is already gone, and this only disables pausing in `tracking`, which the
  // adaptive driver enters when the device is genuinely moving. `idle` keeps the
  // original battery posture exactly.
  //
  // activityType was never set at all, so it defaulted to .other, the value
  // CoreLocation is most willing to pause on. .automotiveNavigation tells it
  // this is a drive and makes it far more reluctant to stop delivery.
  private func applyModeTuning(_ mgr: CLLocationManager) {
    if currentMode == "tracking" {
      mgr.pausesLocationUpdatesAutomatically = false
      mgr.activityType = .automotiveNavigation
      // With a distance filter set, iOS 16.4 and later suspends an app that
      // runs this next to significant-change monitoring, GPS on or not. So no
      // filter here; didUpdateLocations drops the small moves instead.
      mgr.distanceFilter = kCLDistanceFilterNone
    } else {
      mgr.pausesLocationUpdatesAutomatically = true
      mgr.activityType = .other
      mgr.distanceFilter = PearCircleLocationModule.MIN_MOVE
    }
  }

  private func startUpdatesNow(_ mgr: CLLocationManager) {
    // SLC runs in BOTH adaptive modes (proposal 2026-05-16). It's the
    // steady-state subscription that keeps the worklet alive on cell-
    // tower transitions while continuous delivery is stopped. Cheap
    // (<1% battery) and required for "idle" mode to deliver anything.
    mgr.startMonitoringSignificantLocationChanges()
    // Visit monitoring (Tier 1 A, 2026-05-29). Very-low-power arrive/
    // depart wakes at significant locations; like SLC and region
    // monitoring it revives a suspended or force-quit app. It is the
    // antidote to the stationary-staleness case: when a backgrounded
    // phone settles somewhere, didVisit fires so we publish a fresh fix
    // instead of letting lastSeen rot. Runs in both adaptive modes.
    mgr.startMonitoringVisits()
    if currentMode == "tracking" {
      mgr.startUpdatingLocation()
    }
    // CoreMotion activity monitoring (proposal 2026-05-21). Started
    // alongside location so a trip beginning while the worklet is in
    // "idle" mode is noticed promptly instead of ~500m in.
    startActivityUpdatesIfAvailable()
  }

  // MARK: - Self-region (Tier 1 B)

  private func hasSelfRegion(_ mgr: CLLocationManager) -> Bool {
    return mgr.monitoredRegions.contains {
      $0.identifier == PearCircleLocationModule.SELF_REGION_ID
    }
  }

  // (Re)create the self-region centered on `loc`, removing any prior one
  // so exactly one is ever monitored. Exit-only: iOS treats the device
  // as already inside on creation, so the wake comes when the user
  // leaves the circle.
  private func recenterSelfRegion(_ mgr: CLLocationManager, at loc: CLLocation) {
    for region in mgr.monitoredRegions
        where region.identifier == PearCircleLocationModule.SELF_REGION_ID {
      mgr.stopMonitoring(for: region)
    }
    let region = CLCircularRegion(
      center: loc.coordinate,
      radius: PearCircleLocationModule.SELF_REGION_RADIUS,
      identifier: PearCircleLocationModule.SELF_REGION_ID
    )
    region.notifyOnEntry = false
    region.notifyOnExit = true
    mgr.startMonitoring(for: region)
  }

  // MARK: - CoreMotion activity monitoring

  // Begin CoreMotion activity updates if the device has the motion
  // coprocessor. The first call triggers the Motion & Fitness
  // permission dialog; if the user denies it the handler simply never
  // reports motion and the trip-phase / foreground escalations still
  // cover the idle-trap. Idempotent.
  private func startActivityUpdatesIfAvailable() {
    guard CMMotionActivityManager.isActivityAvailable() else { return }
    if motionUpdatesActive { return }
    let mgr = motionManager ?? CMMotionActivityManager()
    motionManager = mgr
    motionUpdatesActive = true
    mgr.startActivityUpdates(to: OperationQueue.main) { [weak self] activity in
      guard let self = self, let activity = activity else { return }
      self.handleActivityUpdate(activity)
    }
  }

  private func stopActivityUpdates() {
    guard motionUpdatesActive else { return }
    motionManager?.stopActivityUpdates()
    motionUpdatesActive = false
    // Reset the smoothing state so a later restart re-derives from
    // scratch rather than carrying a stale pending count.
    motionPendingMoving = nil
    motionPendingCount = 0
  }

  // Classify one CMMotionActivity sample. A sample counts as "moving"
  // only for an active mode of transport (walking / running / cycling /
  // automotive) reported at medium-or-higher confidence (Q4). Stationary,
  // unknown, and any low-confidence sample read as not-moving.
  private func rawMoving(_ activity: CMMotionActivity) -> Bool {
    guard activity.confidence != .low else { return false }
    return activity.walking || activity.running || activity.cycling || activity.automotive
  }

  // Apply the N-consistent-samples smoothing and emit a motion:changed
  // event only when the smoothed value actually flips.
  private func handleActivityUpdate(_ activity: CMMotionActivity) {
    let raw = rawMoving(activity)
    if raw == motionEmittedMoving {
      // Sample agrees with what JS already knows; drop any pending flip.
      motionPendingMoving = nil
      motionPendingCount = 0
      return
    }
    if motionPendingMoving == raw {
      motionPendingCount += 1
    } else {
      motionPendingMoving = raw
      motionPendingCount = 1
    }
    if motionPendingCount >= PearCircleLocationModule.MOTION_SMOOTHING_SAMPLES {
      motionPendingMoving = nil
      motionPendingCount = 0
      motionEmittedMoving = raw
      emitMotionChanged(raw)
    }
  }

  private func emitMotionChanged(_ moving: Bool) {
    guard hasListeners else { return }
    sendEvent(withName: PearCircleLocationModule.MOTION_EVENT, body: ["moving": moving])
  }

  // Apply a worklet-requested mode change. "idle" stops continuous
  // delivery and leaves SLC running; "tracking" adds continuous back
  // on top. Idempotent — repeat calls to the same mode are no-ops.
  // Called via the location:mode:set IPC route in app/index.tsx.
  @objc func setMode(
    _ mode: NSString,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      let m = mode as String
      guard m == "idle" || m == "tracking" else {
        resolve(false)
        return
      }
      if m == self.currentMode {
        resolve(true)
        return
      }
      self.currentMode = m
      guard let mgr = self.manager else {
        // startUpdates not called yet; mode will apply on next start.
        resolve(true)
        return
      }
      // Re-tune BEFORE starting: pausing and activityType are read by
      // CoreLocation when delivery begins, so setting them after
      // startUpdatingLocation would leave the first stretch of a drive on the
      // idle-mode posture, which is the one that gets paused.
      self.applyModeTuning(mgr)
      if !self.updatesOn {
        // Paused; startUpdates picks the mode up.
        resolve(true)
        return
      }
      if m == "tracking" {
        mgr.startUpdatingLocation()
      } else {
        mgr.stopUpdatingLocation()
      }
      resolve(true)
    }
  }

  // One-shot fresh fix, used by the shell on app-foreground
  // (foreground-refresh, 2026-05-29). The steady-state pipeline only
  // writes lastSeen when the device moves past distanceFilter (or on a
  // ~500m SLC), and pausesLocationUpdatesAutomatically shuts the GPS off
  // while stationary -- so a phone that just reopened the app at a new
  // place keeps reporting a stale "last seen" timestamp even though the
  // peer is live. requestLocation() makes CoreLocation actively obtain
  // one current fix and deliver it through the normal
  // didUpdateLocations -> emitLocation path, refreshing position and
  // timestamp. iOS auto-stops after the single delivery; the SLC and any
  // continuous subscriptions are untouched. The shell issues this a beat
  // after forwarding app:state so a coincident idle->tracking
  // startUpdatingLocation can't cancel the pending one-shot. No-op
  // (resolve false) when unauthorized.
  @objc func requestSingleFix(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      guard self.updatesOn else {
        resolve(false)
        return
      }
      let mgr = self.ensureManager()
      let status: CLAuthorizationStatus
      if #available(iOS 14.0, *) {
        status = mgr.authorizationStatus
      } else {
        status = CLLocationManager.authorizationStatus()
      }
      guard status == .authorizedAlways || status == .authorizedWhenInUse else {
        resolve(false)
        return
      }
      self.singleFixGen += 1
      let gen = self.singleFixGen
      self.singleFixPending = true
      mgr.requestLocation()
      resolve(true)
      // If requestLocation hasn't delivered a fix in time, fall back to the
      // cached last-known so a fix-starved / stationary device still
      // republishes a real position (parity with Android's last-known
      // fallback). The gen guard skips a stale timeout once a fresh fix
      // arrived (didUpdateLocations clears singleFixPending) or a newer
      // one-shot started.
      DispatchQueue.main.asyncAfter(deadline: .now() + PearCircleLocationModule.SINGLE_FIX_TIMEOUT) { [weak self] in
        guard let self = self, self.singleFixPending, self.singleFixGen == gen else { return }
        self.singleFixPending = false
        if let last = mgr.location {
          self.emitLocation(last)
        }
      }
    }
  }

  private func handleAuthChange(manager: CLLocationManager, status: CLAuthorizationStatus) {
    let resolve = pendingResolve
    pendingResolve = nil
    switch status {
    case .authorizedAlways, .authorizedWhenInUse:
      if updatesOn { startUpdatesNow(manager) }
      resolve?(true)
    case .denied, .restricted:
      resolve?(false)
    case .notDetermined:
      // Still pending; restash so the next callback resolves.
      pendingResolve = resolve
    @unknown default:
      resolve?(false)
    }
  }

  private func emitOrBufferRegion(name: String, id: String) {
    let payload: [String: Any] = [
      "id": id,
      "ts": Date().timeIntervalSince1970 * 1000,
    ]
    if hasListeners {
      sendEvent(withName: name, body: payload)
      return
    }
    // No JS listener attached yet (cold-start launch or stopObserving
    // window). Buffer for the next startObserving flush, with a cap
    // so a stuck launch can't pin memory.
    bufferedRegionEvents.append((name: name, body: payload))
    if bufferedRegionEvents.count > PearCircleLocationModule.REGION_BUFFER_MAX {
      bufferedRegionEvents.removeFirst(bufferedRegionEvents.count - PearCircleLocationModule.REGION_BUFFER_MAX)
    }
  }

  // MARK: - Durable fix log (Part B)

  // Append one fix as a JSON line. Runs on fixLogQueue so it can't race a
  // concurrent flush/ack. Interpolated Doubles use "." regardless of locale.
  // `speed` is nil when CLLocation reported -1 (unknown); it is written as JSON
  // null so a replayed fix carries the same no-information signal the live path
  // sends, rather than a fabricated 0 that would end the trip on replay.
  private func appendFixToLog(lat: Double, lon: Double, ts: Double, speed: Double?, accuracy: Double) {
    let speedJSON = speed.map { "\($0)" } ?? "null"
    let line = "{\"ts\":\(ts),\"lat\":\(lat),\"lon\":\(lon),\"speed\":\(speedJSON),\"accuracy\":\(accuracy)}\n"
    guard let data = line.data(using: .utf8) else { return }
    fixLogQueue.async {
      if let handle = try? FileHandle(forWritingTo: self.fixLogURL) {
        defer { try? handle.close() }
        handle.seekToEndOfFile()
        handle.write(data)
      } else {
        // File doesn't exist yet.
        try? data.write(to: self.fixLogURL, options: .atomic)
      }
      self.fixLogAppendsSinceCompact += 1
      // Only rewrite the file when the line cap is actually in reach. The
      // periodic compaction reads the whole log into a String and writes it
      // back atomically, so doing it unconditionally every N appends is by far
      // the most expensive thing in this path: with auto-pausing now off, a
      // drive delivers a fix roughly every 5m (~5/s at speed), which made this
      // a multi-megabyte rewrite every ~100 seconds for no benefit on a log
      // that is already truncated at every drain. The age sweep still runs on
      // flush and ack, where it costs one rewrite per wake instead of dozens.
      if self.fixLogAppendsSinceCompact >= PearCircleLocationModule.FIX_LOG_COMPACT_EVERY {
        self.fixLogAppendsSinceCompact = 0
        if self.fixLogMayExceedCapLocked() {
          self.compactFixLogLocked(dropThroughTs: nil)
        }
      }
    }
  }

  // Cheap stat-only test for "the line cap might be in reach", used to decide
  // whether the expensive full-file compaction is worth running. Every line
  // carries five JSON keys plus their punctuation, so it cannot be shorter than
  // FIX_LOG_MIN_LINE_BYTES; a file under cap*min bytes therefore CANNOT hold
  // more than FIX_LOG_MAX_LINES entries. That makes this conservative in the
  // safe direction: it can fire early and waste one rewrite, never late and let
  // the log grow unbounded. MUST run on fixLogQueue.
  private func fixLogMayExceedCapLocked() -> Bool {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: fixLogURL.path),
          let size = attrs[.size] as? NSNumber else { return false }
    let budget = PearCircleLocationModule.FIX_LOG_MAX_LINES * PearCircleLocationModule.FIX_LOG_MIN_LINE_BYTES
    return size.intValue > budget
  }

  private func parseFixLine(_ line: Substring) -> [String: Any]? {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return obj
  }

  // Rewrite the log dropping entries older than the age backstop and, when
  // given, entries at or below an acked drain cursor; then enforce the hard
  // line cap by dropping oldest. MUST run on fixLogQueue.
  private func compactFixLogLocked(dropThroughTs: Double?) {
    guard let content = try? String(contentsOf: fixLogURL, encoding: .utf8) else { return }
    let nowMs = Date().timeIntervalSince1970 * 1000
    let minTs = nowMs - PearCircleLocationModule.FIX_LOG_MAX_AGE_MS
    var kept: [Substring] = []
    var droppedAge = 0
    for line in content.split(separator: "\n") {
      guard let obj = parseFixLine(line), let ts = obj["ts"] as? Double else { continue }
      if ts < minTs { droppedAge += 1; continue }
      if let cut = dropThroughTs, ts <= cut { continue }
      kept.append(line)
    }
    if kept.count > PearCircleLocationModule.FIX_LOG_MAX_LINES {
      let over = kept.count - PearCircleLocationModule.FIX_LOG_MAX_LINES
      kept.removeFirst(over)
      NSLog("[PearCircleLocation] fixlog line cap dropped \(over) oldest entries")
    }
    if droppedAge > 0 {
      NSLog("[PearCircleLocation] fixlog age backstop dropped \(droppedAge) entries older than 14d")
    }
    let out = kept.isEmpty ? "" : kept.joined(separator: "\n") + "\n"
    try? out.data(using: .utf8)?.write(to: fixLogURL, options: .atomic)
  }

  // JS drain entry point: age-compact, then hand back the un-drained slice
  // ordered by ts. Does NOT truncate at the cursor -- the worklet acks that
  // separately via ackFixBuffer once it has durably drained, so a worklet that
  // dies mid-drain re-derives the same (idempotent) trip on the next wake.
  @objc func flushFixBuffer(_ resolve: @escaping RCTPromiseResolveBlock,
                            reject: @escaping RCTPromiseRejectBlock) {
    fixLogQueue.async {
      self.compactFixLogLocked(dropThroughTs: nil)
      var fixes: [[String: Any]] = []
      if let content = try? String(contentsOf: self.fixLogURL, encoding: .utf8) {
        for line in content.split(separator: "\n") {
          if let obj = self.parseFixLine(line) { fixes.append(obj) }
        }
      }
      fixes.sort { (($0["ts"] as? Double) ?? 0) < (($1["ts"] as? Double) ?? 0) }
      resolve(fixes)
    }
  }

  // JS ack: the worklet drained through this ts, so drop everything at or below
  // it (and anything now aged out).
  @objc func ackFixBuffer(_ cursor: NSNumber,
                          resolve: @escaping RCTPromiseResolveBlock,
                          reject: @escaping RCTPromiseRejectBlock) {
    fixLogQueue.async {
      self.compactFixLogLocked(dropThroughTs: cursor.doubleValue)
      resolve(true)
    }
  }

  private func emitLocation(_ loc: CLLocation) {
    let level = UIDevice.current.batteryLevel
    let battery: Any = level >= 0 ? Int(round(level * 100)) : NSNull()
    let state = UIDevice.current.batteryState
    // Treat .full as charging so a plugged-in 100%-charged device
    // shows the bolt, matching Android's BATTERY_STATUS_FULL handling.
    let isCharging = state == .charging || state == .full
    let accuracy = loc.horizontalAccuracy >= 0 ? loc.horizontalAccuracy : 0
    // CLLocation reports -1 for "speed unknown", which is exactly what the
    // cached/coarse fix delivered on an SLC relaunch carries. Coercing that to
    // 0 told the trip machine "the user has stopped" and reset a rehydrated
    // arming trip on the first fix after every kill (device trace 2026-07-21).
    // Ship unknown as null instead; motionState() and lastSeen already treat a
    // null speed as no-information, and stepTrip now leaves the phase alone.
    let speed = loc.speed >= 0 ? loc.speed : nil
    let ts = loc.timestamp.timeIntervalSince1970 * 1000
    let payload: [String: Any] = [
      "lat": loc.coordinate.latitude,
      "lon": loc.coordinate.longitude,
      "accuracy": accuracy,
      "ts": ts,
      "speed": speed as Any? ?? NSNull(),
      "battery": battery,
      "isCharging": isCharging,
    ]
    // Durably record EVERY fix, attached or not (Part B). The original gate on
    // `!hasListeners` never fired in practice: the CLLocationManager is only
    // created when JS calls startUpdates, so on an SLC relaunch JS is always
    // attached before the first fix arrives and fixbuffer.log was never even
    // created (device trace 2026-07-21). The worklet de-duplicates the overlap
    // with the live path via the drain cursor / lastLiveFixTs, so capturing
    // unconditionally here is the only way a drive survives a mid-drive kill.
    if updatesOn {
      appendFixToLog(lat: loc.coordinate.latitude, lon: loc.coordinate.longitude,
                     ts: ts, speed: speed, accuracy: accuracy)
    }
    guard hasListeners else {
      // Cold-start wake before JS attached; hold the newest fix for the
      // startObserving flush rather than dropping it.
      pendingLocation = payload
      return
    }
    sendEvent(withName: PearCircleLocationModule.UPDATE_EVENT, body: payload)
  }

  // MARK: - Network change

  private func startPathMonitor() {
    let monitor = NWPathMonitor()
    pathMonitor = monitor
    monitor.pathUpdateHandler = { [weak self] path in
      self?.onPathUpdate(path)
    }
    monitor.start(queue: pathQueue)
  }

  private func onPathUpdate(_ path: NWPath) {
    let transport = transportName(path)
    if !hasSeenInitialPath {
      // Skip the first satisfied path: it's the network we're already
      // running on. Re-announcing on cold-start is wasted work.
      hasSeenInitialPath = true
      lastTransport = transport
      return
    }
    if lastTransport == transport { return }
    lastTransport = transport
    debounceItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.emitNetworkChanged(transport)
    }
    debounceItem = work
    pathQueue.asyncAfter(deadline: .now() + PearCircleLocationModule.DEBOUNCE_SECONDS, execute: work)
  }

  private func transportName(_ path: NWPath) -> String {
    if path.status != .satisfied { return "unknown" }
    if path.usesInterfaceType(.wifi) { return "wifi" }
    if path.usesInterfaceType(.cellular) { return "cellular" }
    if path.usesInterfaceType(.wiredEthernet) { return "ethernet" }
    if path.usesInterfaceType(.other) { return "vpn" }
    return "unknown"
  }

  private func emitNetworkChanged(_ transport: String) {
    guard hasListeners else { return }
    netSeq += 1
    let payload: [String: Any] = [
      "transport": transport,
      "netHandle": Double(netSeq),
    ]
    sendEvent(withName: PearCircleLocationModule.NETWORK_EVENT, body: payload)
  }
}
