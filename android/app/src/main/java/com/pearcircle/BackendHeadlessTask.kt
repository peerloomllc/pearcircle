package com.pearcircle

import android.app.Application
import android.content.Context
import android.os.PowerManager
import android.util.Log
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import java.util.concurrent.CopyOnWriteArraySet

// Starts the "PearCircleBackend" headless JS task (registered in index.js)
// directly inside PearCircleLocationService instead of via a second Android
// Service. Some OEMs (seen on TCL's AppBootManager) block startService() for a
// second non-foreground service even while the location FGS is running, which
// left location streaming into a missing React context until the app opened.
//
// Single process by design: this shares the same ReactHost / JS runtime as
// MainActivity, so the worklet's _workletStarted singleton and JS start lock
// guarantee one Autobase writer whichever path starts first.
//
// Wake lock: acquired with a kernel-enforced timeout (WAKE_LOCK_TIMEOUT_MS) so
// a hung React start can never pin the CPU awake indefinitely, and released as
// soon as the task finishes or the location service stops.
class BackendHeadlessTask(private val app: Application) {

    private var wakeLock: PowerManager.WakeLock? = null
    private var pendingHostListener: ReactInstanceEventListener? = null
    private var pendingLegacyListener: ReactInstanceEventListener? = null
    private var taskContext: HeadlessJsTaskContext? = null
    private val activeTasks = CopyOnWriteArraySet<Int>()
    @Volatile private var stopped = false

    private val taskListener = object : HeadlessJsTaskEventListener {
        override fun onHeadlessJsTaskStart(taskId: Int) = Unit

        override fun onHeadlessJsTaskFinish(taskId: Int) {
            activeTasks.remove(taskId)
            if (activeTasks.isEmpty()) {
                taskContext?.removeTaskEventListener(this)
                taskContext = null
                releaseWakeLock()
                Log.i(TAG, "headless backend task finished id=$taskId")
            }
        }
    }

    // Bring up the React context if needed and run the PearCircleBackend task.
    // Must be called on the main thread (from PearCircleLocationService).
    // Returns false only if starting the React host fails synchronously.
    fun start(): Boolean {
        stopped = false
        val reactApp = app as? ReactApplication ?: return false
        return try {
            acquireWakeLock()
            if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) {
                startWithReactHost(reactApp)
            } else {
                startWithLegacyHost(reactApp)
            }
        } catch (e: Exception) {
            Log.w(TAG, "headless backend start failed: ${e.message}")
            releaseWakeLock()
            false
        }
    }

    private fun startWithReactHost(reactApp: ReactApplication): Boolean {
        val host = reactApp.reactHost ?: return false
        val ctx = host.currentReactContext
        if (ctx != null) {
            invokeStartTask(ctx)
            return true
        }
        if (pendingHostListener == null) {
            val listener = object : ReactInstanceEventListener {
                override fun onReactContextInitialized(context: ReactContext) {
                    UiThreadUtil.runOnUiThread {
                        if (pendingHostListener === this) {
                            host.removeReactInstanceEventListener(this)
                            pendingHostListener = null
                        }
                        invokeStartTask(context)
                    }
                }
            }
            pendingHostListener = listener
            host.addReactInstanceEventListener(listener)
            val nowCtx = host.currentReactContext
            if (nowCtx != null) {
                host.removeReactInstanceEventListener(listener)
                pendingHostListener = null
                invokeStartTask(nowCtx)
                return true
            }
        }
        host.start()
        return true
    }

    @Suppress("DEPRECATION")
    private fun startWithLegacyHost(reactApp: ReactApplication): Boolean {
        val mgr = reactApp.reactNativeHost.reactInstanceManager
        val ctx = mgr.currentReactContext
        if (ctx != null) {
            invokeStartTask(ctx)
            return true
        }
        if (pendingLegacyListener == null) {
            val listener = object : ReactInstanceEventListener {
                override fun onReactContextInitialized(context: ReactContext) {
                    UiThreadUtil.runOnUiThread {
                        if (pendingLegacyListener === this) {
                            mgr.removeReactInstanceEventListener(this)
                            pendingLegacyListener = null
                        }
                        invokeStartTask(context)
                    }
                }
            }
            pendingLegacyListener = listener
            mgr.addReactInstanceEventListener(listener)
            val nowCtx = mgr.currentReactContext
            if (nowCtx != null) {
                mgr.removeReactInstanceEventListener(listener)
                pendingLegacyListener = null
                invokeStartTask(nowCtx)
                return true
            }
        }
        if (!mgr.hasStartedCreatingInitialContext()) {
            mgr.createReactContextInBackground()
        }
        return true
    }

    private fun invokeStartTask(context: ReactContext) {
        UiThreadUtil.runOnUiThread {
            if (stopped) {
                releaseWakeLock()
                return@runOnUiThread
            }
            try {
                val headless = HeadlessJsTaskContext.getInstance(context)
                taskContext = headless
                headless.addTaskEventListener(taskListener)
                val taskId = headless.startTask(
                    HeadlessJsTaskConfig(
                        TASK_KEY,
                        Arguments.createMap(),
                        TASK_TIMEOUT_MS,
                        // allowedInForeground = true: the location FGS puts us in
                        // a foreground procstate, and ensureBackendStarted is
                        // idempotent if the Activity already started the backend.
                        true,
                    ),
                )
                activeTasks.add(taskId)
                Log.i(TAG, "started headless backend task id=$taskId")
            } catch (e: Exception) {
                Log.w(TAG, "headless backend task invoke failed: ${e.message}")
                releaseWakeLock()
            }
        }
    }

    // Release listeners and the wake lock when the location service stops.
    // Does not stop the JS runtime or worklet.
    @Suppress("DEPRECATION")
    fun stop() {
        stopped = true
        val reactApp = app as? ReactApplication
        pendingHostListener?.let { listener ->
            try { reactApp?.reactHost?.removeReactInstanceEventListener(listener) } catch (_: Exception) {}
            pendingHostListener = null
        }
        pendingLegacyListener?.let { listener ->
            try { reactApp?.reactNativeHost?.reactInstanceManager?.removeReactInstanceEventListener(listener) } catch (_: Exception) {}
            pendingLegacyListener = null
        }
        taskContext?.removeTaskEventListener(taskListener)
        taskContext = null
        activeTasks.clear()
        releaseWakeLock()
    }

    private fun acquireWakeLock() {
        if (wakeLock == null) {
            val pm = app.getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)?.apply {
                setReferenceCounted(false)
            }
        }
        wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        if (lock.isHeld) {
            try { lock.release() } catch (_: Exception) {}
        }
    }

    companion object {
        private const val TASK_KEY = "PearCircleBackend"
        private const val TAG = "PearCircleBackend"
        private const val WAKE_LOCK_TAG = "com.pearcircle:BackendHeadlessTask"
        private const val TASK_TIMEOUT_MS = 60_000L
        private const val WAKE_LOCK_TIMEOUT_MS = 90_000L
    }
}
