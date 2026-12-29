package com.family.kidmonitor

import android.app.Notification
import android.content.pm.PackageManager
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

class KidNotificationListener : NotificationListenerService() {

    private val recentSignatures = ConcurrentHashMap<String, Long>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return

        val prefs = DevicePrefs(this)
        if (!prefs.isPaired) return

        val pkg = sbn.packageName ?: return

        // Ignore our own persistent foreground service notification
        if (pkg == packageName) return

        // Ignore noisy system UI / ongoing foreground service spam
        if (pkg in IGNORED_PACKAGES) return
        if (sbn.isOngoing) return

        val notification = sbn.notification ?: return
        val flags = notification.flags
        if ((flags and Notification.FLAG_ONGOING_EVENT) != 0) return
        if ((flags and Notification.FLAG_FOREGROUND_SERVICE) != 0) return
        if ((flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val extras = notification.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val text = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
            ?: extras.getCharSequence(Notification.EXTRA_TEXT))
            ?.toString()?.trim().orEmpty()

        // Skip empty notifications
        if (title.isEmpty() && text.isEmpty()) return

        // Deduplicate rapid repeats within 5 seconds
        val now = System.currentTimeMillis()
        val signature = "$pkg|$title|$text"
        val prevTime = recentSignatures[signature]
        if (prevTime != null && now - prevTime < DEDUPE_WINDOW_MS) {
            return
        }
        recentSignatures[signature] = now
        if (recentSignatures.size > MAX_CACHE_SIZE) {
            val cutoff = now - 60_000L
            recentSignatures.entries.removeIf { it.value < cutoff }
        }

        val timestamp = if (sbn.postTime > 0L) sbn.postTime else now

        scope.launch {
            val appLabel = resolveAppLabel(pkg)
            ServerClient.saveNotification(
                context = this@KidNotificationListener,
                packageName = pkg,
                appName = appLabel,
                title = title,
                text = text,
                timestamp = timestamp
            ) { saved ->
                if (saved) {
                    prefs.incrementCapturedNotifCount()
                }
            }
        }
    }

    private fun resolveAppLabel(pkg: String): String {
        return try {
            val pm = packageManager
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getApplicationInfo(pkg, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(pkg, 0)
            }
            pm.getApplicationLabel(info).toString().ifBlank { pkg }
        } catch (_: Exception) {
            pkg
        }
    }

    companion object {
        private const val TAG = "KidNotifListener"
        private const val DEDUPE_WINDOW_MS = 5_000L
        private const val MAX_CACHE_SIZE = 150

        private val IGNORED_PACKAGES = setOf(
            "android",
            "com.android.systemui",
            "com.samsung.android.app.smartcapture",
            "com.samsung.android.incallui",
            "com.google.android.gms"
        )
    }
}
