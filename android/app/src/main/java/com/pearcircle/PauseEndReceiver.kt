package com.pearcircle

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat

// Turns sharing back on when a timed pause of every circle ends and the app is
// not there to do it. On time only if the app is exempt from battery
// optimization, which allows an exact alarm; otherwise up to an hour late.
// Alarms do not outlive a restart or an update; BootReceiver sets it again.
class PauseEndReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (isOver(context)) resumeSharing(context)
    }

    companion object {
        private const val TAG = "PearCirclePause"
        private const val KEY_RESUME_AT = "resume_at"
        private const val CHANNEL_ID = "pause_ended"
        private const val NOTIFICATION_ID = 4711

        // resumeAt = 0: nothing is waiting to resume.
        fun set(ctx: Context, resumeAt: Long) {
            prefs(ctx).edit().putLong(KEY_RESUME_AT, resumeAt).apply()
            arm(ctx)
            if (resumeAt == 0L) notifications(ctx).cancel(NOTIFICATION_ID)
        }

        fun arm(ctx: Context) {
            val alarms = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val pi = PendingIntent.getBroadcast(
                ctx, 0, Intent(ctx, PauseEndReceiver::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val at = resumeAt(ctx)
            when {
                at == 0L -> alarms.cancel(pi)
                Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms.canScheduleExactAlarms() ->
                    alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
                else -> alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            }
        }

        fun isOver(ctx: Context): Boolean {
            val at = resumeAt(ctx)
            return at != 0L && at <= System.currentTimeMillis()
        }

        fun resumeSharing(ctx: Context) {
            if (!PearCircleLocationService.hasBackgroundLocation(ctx)) {
                Log.i(TAG, "pause ended, location allowed only while in use")
                notifyEnded(ctx)
                return
            }
            try {
                PearCircleLocationService.start(ctx, fromBoot = true)
                Log.i(TAG, "pause ended, sharing resumed")
            } catch (e: Exception) {
                Log.w(TAG, "pause ended, could not start sharing: ${e.message}")
                notifyEnded(ctx)
            }
        }

        private fun notifyEnded(ctx: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                notifications(ctx).createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "Pause ended", NotificationManager.IMPORTANCE_DEFAULT),
                )
            }
            val open = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)?.let {
                PendingIntent.getActivity(
                    ctx, 0, it,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
            notifications(ctx).notify(
                NOTIFICATION_ID,
                NotificationCompat.Builder(ctx, CHANNEL_ID)
                    .setContentTitle("Your pause has ended")
                    .setContentText("Open PearCircle to share again.")
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentIntent(open)
                    .setAutoCancel(true)
                    .build(),
            )
        }

        private fun prefs(ctx: Context) =
            ctx.getSharedPreferences(PearCircleLocationModule.PREFS, Context.MODE_PRIVATE)

        private fun resumeAt(ctx: Context) = prefs(ctx).getLong(KEY_RESUME_AT, 0L)

        private fun notifications(ctx: Context) =
            ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    }
}
