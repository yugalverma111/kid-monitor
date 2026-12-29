package com.family.kidmonitor

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log

/**
 * Schedules automatic Foreground Service restart via AlarmManager when the user
 * swipes KidMonitor away from Recent Apps.
 */
object ServiceRestartHelper {

    private const val TAG = "KidServiceRestart"
    private const val DELAY_MS = 1_000L

    fun scheduleRestart(context: Context, serviceClass: Class<*>, action: String, requestCode: Int) {
        try {
            val intent = Intent(context, serviceClass).apply {
                this.action = action
                setPackage(context.packageName)
            }
            val flags = PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
            val pendingIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PendingIntent.getForegroundService(context, requestCode, intent, flags)
            } else {
                PendingIntent.getService(context, requestCode, intent, flags)
            }

            val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val triggerAt = SystemClock.elapsedRealtime() + DELAY_MS
            alarmManager.setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                triggerAt,
                pendingIntent
            )
            Log.i(TAG, "Scheduled restart for ${serviceClass.simpleName} in ${DELAY_MS}ms")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to schedule restart for ${serviceClass.simpleName}: ${e.message}")
        }
    }
}
