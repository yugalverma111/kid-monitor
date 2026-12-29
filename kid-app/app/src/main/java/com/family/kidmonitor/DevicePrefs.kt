package com.family.kidmonitor

import android.content.Context
import android.os.Build
import java.util.UUID

class DevicePrefs(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var isPaired: Boolean
        get() = prefs.getBoolean(KEY_PAIRED, false) && !deviceToken.isNullOrBlank() && serverUrl.isNotBlank()
        set(value) = prefs.edit().putBoolean(KEY_PAIRED, value).apply()

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "")?.trim()?.trimEnd('/').orEmpty()
        set(value) = prefs.edit().putString(KEY_SERVER_URL, normalizeUrl(value)).apply()

    var deviceToken: String?
        get() = prefs.getString(KEY_DEVICE_TOKEN, null)
        set(value) = prefs.edit().putString(KEY_DEVICE_TOKEN, value).apply()

    var deviceId: String
        get() {
            var existing = prefs.getString(KEY_DEVICE_ID, null)
            if (existing.isNullOrBlank()) {
                val modelTag = Build.MODEL
                    .lowercase()
                    .replace(Regex("[^a-z0-9]"), "")
                    .take(8)
                    .ifEmpty { "android" }
                existing = "${modelTag}_${UUID.randomUUID().toString().take(8)}"
                prefs.edit().putString(KEY_DEVICE_ID, existing).apply()
            }
            return existing
        }
        set(value) = prefs.edit().putString(KEY_DEVICE_ID, value).apply()

    var deviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, defaultDeviceName()) ?: defaultDeviceName()
        set(value) = prefs.edit().putString(KEY_DEVICE_NAME, value).apply()

    var lastSyncMillis: Long
        get() = prefs.getLong(KEY_LAST_SYNC, 0L)
        set(value) = prefs.edit().putLong(KEY_LAST_SYNC, value).apply()

    var lastBattery: Int
        get() = prefs.getInt(KEY_LAST_BATTERY, -1)
        set(value) = prefs.edit().putInt(KEY_LAST_BATTERY, value).apply()

    var lastCharging: Boolean
        get() = prefs.getBoolean(KEY_LAST_CHARGING, false)
        set(value) = prefs.edit().putBoolean(KEY_LAST_CHARGING, value).apply()

    var lastLocationMillis: Long
        get() = prefs.getLong(KEY_LAST_LOC_TIME, 0L)
        set(value) = prefs.edit().putLong(KEY_LAST_LOC_TIME, value).apply()

    var lastUsageSyncMillis: Long
        get() = prefs.getLong(KEY_LAST_USAGE_SYNC, 0L)
        set(value) = prefs.edit().putLong(KEY_LAST_USAGE_SYNC, value).apply()

    var lastDailyUsageMinutes: Int
        get() = prefs.getInt(KEY_LAST_USAGE_MINUTES, 0)
        set(value) = prefs.edit().putInt(KEY_LAST_USAGE_MINUTES, value).apply()

    var lastUsageDate: String
        get() = prefs.getString(KEY_LAST_USAGE_DATE, "") ?: ""
        set(value) = prefs.edit().putString(KEY_LAST_USAGE_DATE, value).apply()

    var lastLimitAlertDate: String
        get() = prefs.getString(KEY_LAST_LIMIT_ALERT_DATE, "") ?: ""
        set(value) = prefs.edit().putString(KEY_LAST_LIMIT_ALERT_DATE, value).apply()

    var capturedNotifCount: Int
        get() = prefs.getInt(KEY_NOTIF_COUNT, 0)
        set(value) = prefs.edit().putInt(KEY_NOTIF_COUNT, value).apply()

    var uploadedRecordings: Set<String>
        get() = prefs.getStringSet(KEY_UPLOADED_RECORDINGS, emptySet())?.toSet() ?: emptySet()
        set(value) = prefs.edit().putStringSet(KEY_UPLOADED_RECORDINGS, value.take(200).toSet()).apply()

    var cachedBlockedApps: Set<String>
        get() = prefs.getStringSet(KEY_BLOCKED_APPS, emptySet())?.toSet() ?: emptySet()
        set(value) = prefs.edit().putStringSet(KEY_BLOCKED_APPS, value.toSet()).apply()

    var cachedIsLocked: Boolean
        get() = prefs.getBoolean(KEY_IS_LOCKED, false)
        set(value) = prefs.edit().putBoolean(KEY_IS_LOCKED, value).apply()

    var cachedLockMessage: String
        get() = prefs.getString(KEY_LOCK_MESSAGE, KidAccessibilityService.DEFAULT_LOCK_MESSAGE)
            ?: KidAccessibilityService.DEFAULT_LOCK_MESSAGE
        set(value) = prefs.edit().putString(KEY_LOCK_MESSAGE, value).apply()

    var cachedDailyLimitMinutes: Int
        get() = prefs.getInt(KEY_DAILY_LIMIT_MINUTES, 0)
        set(value) = prefs.edit().putInt(KEY_DAILY_LIMIT_MINUTES, value).apply()

    fun getGeofenceState(zoneId: String): Boolean? {
        val key = "$KEY_GF_PREFIX$zoneId"
        return if (prefs.contains(key)) prefs.getBoolean(key, false) else null
    }

    fun setGeofenceState(zoneId: String, inside: Boolean) {
        prefs.edit().putBoolean("$KEY_GF_PREFIX$zoneId", inside).apply()
    }

    fun pruneGeofenceStates(activeIds: Set<String>) {
        val editor = prefs.edit()
        var changed = false
        for (key in prefs.all.keys) {
            if (key.startsWith(KEY_GF_PREFIX)) {
                val id = key.removePrefix(KEY_GF_PREFIX)
                if (id !in activeIds) {
                    editor.remove(key)
                    changed = true
                }
            }
        }
        if (changed) editor.apply()
    }

    fun incrementCapturedNotifCount() {
        capturedNotifCount = capturedNotifCount + 1
    }

    fun savePairing(serverUrl: String, deviceToken: String, deviceId: String, deviceName: String) {
        prefs.edit()
            .putBoolean(KEY_PAIRED, true)
            .putString(KEY_SERVER_URL, normalizeUrl(serverUrl))
            .putString(KEY_DEVICE_TOKEN, deviceToken)
            .putString(KEY_DEVICE_ID, deviceId)
            .putString(KEY_DEVICE_NAME, deviceName.ifBlank { defaultDeviceName() })
            .apply()
    }

    fun clearPairing() {
        prefs.edit()
            .putBoolean(KEY_PAIRED, false)
            .remove(KEY_DEVICE_TOKEN)
            .putLong(KEY_LAST_SYNC, 0L)
            .putLong(KEY_LAST_LOC_TIME, 0L)
            .putLong(KEY_LAST_USAGE_SYNC, 0L)
            .putInt(KEY_NOTIF_COUNT, 0)
            .putBoolean(KEY_IS_LOCKED, false)
            .putInt(KEY_DAILY_LIMIT_MINUTES, 0)
            .remove(KEY_BLOCKED_APPS)
            .apply()
    }

    private fun defaultDeviceName(): String {
        val manufacturer = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        val model = Build.MODEL
        return if (model.startsWith(manufacturer, ignoreCase = true)) {
            model
        } else {
            "$manufacturer $model"
        }
    }

    companion object {
        private const val PREFS_NAME = "kid_monitor_prefs"
        private const val KEY_PAIRED = "is_paired"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_TOKEN = "device_token"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_LAST_SYNC = "last_sync_millis"
        private const val KEY_LAST_BATTERY = "last_battery"
        private const val KEY_LAST_CHARGING = "last_charging"
        private const val KEY_LAST_LOC_TIME = "last_location_millis"
        private const val KEY_LAST_USAGE_SYNC = "last_usage_sync_millis"
        private const val KEY_LAST_USAGE_MINUTES = "last_usage_minutes"
        private const val KEY_LAST_USAGE_DATE = "last_usage_date"
        private const val KEY_LAST_LIMIT_ALERT_DATE = "last_limit_alert_date"
        private const val KEY_NOTIF_COUNT = "captured_notif_count"
        private const val KEY_UPLOADED_RECORDINGS = "uploaded_recordings"
        private const val KEY_BLOCKED_APPS = "cached_blocked_apps"
        private const val KEY_IS_LOCKED = "cached_is_locked"
        private const val KEY_LOCK_MESSAGE = "cached_lock_message"
        private const val KEY_DAILY_LIMIT_MINUTES = "cached_daily_limit_minutes"
        private const val KEY_GF_PREFIX = "gf_state_"

        fun normalizeUrl(raw: String): String {
            var trimmed = raw.trim().trimEnd('/')
            if (trimmed.isNotEmpty() && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
                trimmed = "http://$trimmed"
            }
            return trimmed
        }
    }
}
