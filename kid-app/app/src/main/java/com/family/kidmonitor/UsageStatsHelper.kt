package com.family.kidmonitor

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

object UsageStatsHelper {

    data class AppUsageEntry(
        val packageName: String,
        val appName: String,
        val durationMillis: Long,
        val durationMinutes: Int
    ) {
        fun toMap(): Map<String, Any> = mapOf(
            "packageName" to packageName,
            "appName" to appName,
            "durationMillis" to durationMillis,
            "durationMinutes" to durationMinutes
        )
    }

    data class DailyUsageReport(
        val dateKey: String,
        val totalMillis: Long,
        val totalMinutes: Int,
        val apps: List<AppUsageEntry>
    )

    fun todayDateKey(): String =
        SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(System.currentTimeMillis()))

    fun hasUsageAccess(context: Context): Boolean {
        val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
            ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun collectTodayUsage(context: Context): DailyUsageReport? {
        if (!hasUsageAccess(context)) return null

        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
            ?: return null

        val now = System.currentTimeMillis()
        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val startOfDay = cal.timeInMillis
        val dateKey = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(now))

        val totalsMs = computeFromEvents(usm, startOfDay, now).ifEmpty {
            computeFromStats(usm, startOfDay, now)
        }

        val filtered = totalsMs
            .filter { (pkg, ms) ->
                ms >= MIN_APP_DURATION_MS &&
                    pkg != context.packageName &&
                    pkg !in IGNORED_PACKAGES
            }
            .entries
            .sortedByDescending { it.value }
            .take(MAX_TOP_APPS)

        val entries = filtered.map { (pkg, ms) ->
            AppUsageEntry(
                packageName = pkg,
                appName = resolveAppLabel(context, pkg),
                durationMillis = ms,
                durationMinutes = ((ms + 30_000L) / 60_000L).toInt().coerceAtLeast(1)
            )
        }

        val totalMillis = totalsMs
            .filterKeys { it != context.packageName && it !in IGNORED_PACKAGES }
            .values
            .sum()
        val totalMinutes = (totalMillis / 60_000L).toInt()

        return DailyUsageReport(
            dateKey = dateKey,
            totalMillis = totalMillis,
            totalMinutes = totalMinutes,
            apps = entries
        )
    }

    private fun computeFromEvents(
        usm: UsageStatsManager,
        startMs: Long,
        endMs: Long
    ): Map<String, Long> {
        val totals = mutableMapOf<String, Long>()
        val openStarts = mutableMapOf<String, Long>()
        val event = UsageEvents.Event()

        val events = try {
            usm.queryEvents(startMs, endMs)
        } catch (_: Exception) {
            return emptyMap()
        } ?: return emptyMap()

        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            val pkg = event.packageName ?: continue
            when (event.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    openStarts[pkg] = event.timeStamp
                }
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    val start = openStarts.remove(pkg)
                    if (start != null && event.timeStamp > start) {
                        val delta = (event.timeStamp - start).coerceAtMost(MAX_SESSION_MS)
                        totals[pkg] = (totals[pkg] ?: 0L) + delta
                    }
                }
            }
        }

        // Attribute currently active foreground app up to now
        for ((pkg, start) in openStarts) {
            if (endMs > start) {
                val delta = (endMs - start).coerceAtMost(MAX_SESSION_MS)
                totals[pkg] = (totals[pkg] ?: 0L) + delta
            }
        }

        return totals
    }

    private fun computeFromStats(
        usm: UsageStatsManager,
        startMs: Long,
        endMs: Long
    ): Map<String, Long> {
        val stats = try {
            usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, startMs, endMs)
        } catch (_: Exception) {
            return emptyMap()
        } ?: return emptyMap()

        val totals = mutableMapOf<String, Long>()
        for (item in stats) {
            val fg = item.totalTimeInForeground
            if (fg > 0L) {
                totals[item.packageName] = (totals[item.packageName] ?: 0L) + fg
            }
        }
        return totals
    }

    private fun resolveAppLabel(context: Context, pkg: String): String {
        return try {
            val pm = context.packageManager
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

    private const val MIN_APP_DURATION_MS = 60_000L // 1 minute
    private const val MAX_SESSION_MS = 4 * 60 * 60 * 1000L // Guard against stuck events
    private const val MAX_TOP_APPS = 15

    private val IGNORED_PACKAGES = setOf(
        "com.android.systemui",
        "com.sec.android.app.launcher",
        "com.google.android.apps.nexuslauncher",
        "com.android.settings"
    )
}
