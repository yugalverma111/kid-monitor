package com.family.kidmonitor

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class KidAccessibilityService : AccessibilityService() {

    private lateinit var prefs: DevicePrefs
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var blockedApps: Set<String> = emptySet()

    @Volatile
    private var isDeviceLocked: Boolean = false

    @Volatile
    private var lockMessage: String = DEFAULT_LOCK_MESSAGE

    @Volatile
    private var dailyLimitMinutes: Int = 0

    private var lastLaunchedPackage: String = ""
    private var lastOverlayTimeMs: Long = 0L

    private val wsListener = object : ServerClient.WsEventListener {
        override fun onControlsUpdated(controls: ServerClient.DeviceControls) {
            applyControls(controls)
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        prefs = DevicePrefs(this)
        reloadFromPrefs()

        ServerClient.addWsListener(wsListener)
        scope.launch {
            if (prefs.isPaired) {
                ServerClient.connectWebSocket(this@KidAccessibilityService)
                ServerClient.fetchControls(this@KidAccessibilityService) { applyControls(it) }
            }
        }
        Log.i(TAG, "KidAccessibilityService connected. Blocked=${blockedApps.size}, Locked=$isDeviceLocked")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val type = event.eventType
        if (type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            type != AccessibilityEvent.TYPE_WINDOWS_CHANGED
        ) {
            return
        }
        if (!prefs.isPaired) return

        // Refresh in-memory copy from prefs in case ServerClient updated rules while rebinding
        blockedApps = prefs.cachedBlockedApps
        isDeviceLocked = prefs.cachedIsLocked
        lockMessage = prefs.cachedLockMessage
        dailyLimitMinutes = prefs.cachedDailyLimitMinutes

        // Determine active foreground package (event package + rootInActiveWindow fallback)
        val rawPkg = event.packageName?.toString()?.takeIf { it.isNotBlank() }
            ?: try {
                rootInActiveWindow?.packageName?.toString()
            } catch (_: Exception) {
                null
            }
            ?: return

        if (rawPkg == packageName) return
        if (isAlwaysWhitelisted(rawPkg)) return

        val limitExceeded = isDailyLimitExceeded()
        val appBlocked = rawPkg in blockedApps
        if (!isDeviceLocked && !limitExceeded && !appBlocked) return

        val now = System.currentTimeMillis()
        if (rawPkg == lastLaunchedPackage && now - lastOverlayTimeMs < OVERLAY_COOLDOWN_MS) {
            return
        }
        lastLaunchedPackage = rawPkg
        lastOverlayTimeMs = now

        val (title, message, reason) = when {
            isDeviceLocked -> Triple(
                "Device Locked",
                lockMessage.ifBlank { DEFAULT_LOCK_MESSAGE },
                "locked"
            )
            limitExceeded -> Triple(
                "Daily Limit Reached",
                "Today's screen time limit (${formatLimit(dailyLimitMinutes)}) has been reached.",
                "daily_limit"
            )
            else -> Triple(
                "App Blocked",
                lockMessage.ifBlank { "This app is currently restricted by your parent." },
                "app_blocked"
            )
        }

        Log.i(TAG, "Blocking $rawPkg (reason=$reason)")
        enforceBlock(title, message, reason, rawPkg)
    }

    override fun onInterrupt() {}

    override fun onDestroy() {
        ServerClient.removeWsListener(wsListener)
        scope.cancel()
        super.onDestroy()
    }

    private fun reloadFromPrefs() {
        blockedApps = prefs.cachedBlockedApps
        isDeviceLocked = prefs.cachedIsLocked
        lockMessage = prefs.cachedLockMessage
        dailyLimitMinutes = prefs.cachedDailyLimitMinutes
    }

    private fun applyControls(controls: ServerClient.DeviceControls) {
        val wasLocked = isDeviceLocked
        blockedApps = controls.blockedApps
        isDeviceLocked = controls.isLocked
        lockMessage = controls.lockMessage
        dailyLimitMinutes = controls.dailyLimitMinutes

        prefs.cachedBlockedApps = controls.blockedApps
        prefs.cachedIsLocked = controls.isLocked
        prefs.cachedLockMessage = controls.lockMessage
        prefs.cachedDailyLimitMinutes = controls.dailyLimitMinutes

        sendBroadcast(Intent(ACTION_CONTROLS_UPDATED).setPackage(packageName))

        if (!wasLocked && controls.isLocked && prefs.isPaired) {
            mainHandler.post {
                enforceBlock(
                    title = "Device Locked",
                    message = controls.lockMessage.ifBlank { DEFAULT_LOCK_MESSAGE },
                    reason = "locked",
                    blockedPkg = ""
                )
            }
        }
    }

    /**
     * Reliably blocks apps on Android 14/15/16 (Samsung One UI 6–8):
     * 1) Immediately send GLOBAL_ACTION_HOME to exit the blocked app (immune to BAL blocks).
     * 2) Launch BlockOverlayActivity right after with explicit flags.
     */
    private fun enforceBlock(
        title: String,
        message: String,
        reason: String,
        blockedPkg: String
    ) {
        try {
            performGlobalAction(GLOBAL_ACTION_HOME)
        } catch (e: Exception) {
            Log.w(TAG, "GLOBAL_ACTION_HOME failed: ${e.message}")
        }

        val intent = Intent(this, BlockOverlayActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_NO_ANIMATION or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            )
            putExtra(BlockOverlayActivity.EXTRA_TITLE, title)
            putExtra(BlockOverlayActivity.EXTRA_MESSAGE, message)
            putExtra(BlockOverlayActivity.EXTRA_REASON, reason)
            putExtra(BlockOverlayActivity.EXTRA_BLOCKED_PKG, blockedPkg)
        }

        // Launch immediately AND retry once briefly after HOME animation settles on One UI 8
        tryStartOverlay(intent)
        mainHandler.postDelayed({ tryStartOverlay(intent) }, 160L)
    }

    private fun tryStartOverlay(intent: Intent) {
        try {
            startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to launch BlockOverlayActivity: ${e.message}")
        }
    }

    private fun isDailyLimitExceeded(): Boolean {
        val limit = dailyLimitMinutes
        if (limit <= 0) return false
        val todayKey = UsageStatsHelper.todayDateKey()
        if (prefs.lastUsageDate != todayKey) return false
        return prefs.lastDailyUsageMinutes >= limit
    }

    private fun isAlwaysWhitelisted(pkg: String): Boolean {
        if (pkg in WHITELISTED_PACKAGES) return true
        return pkg.contains("inputmethod", ignoreCase = true) ||
            pkg.contains("honeyboard", ignoreCase = true) ||
            pkg.contains("dialer", ignoreCase = true) ||
            pkg.contains("emergency", ignoreCase = true)
    }

    private fun formatLimit(minutes: Int): String {
        val h = minutes / 60
        val m = minutes % 60
        return when {
            h > 0 && m > 0 -> "${h}h ${m}m"
            h > 0 -> "${h}h"
            else -> "${m}m"
        }
    }

    companion object {
        private const val TAG = "KidAccessibilitySvc"
        const val ACTION_CONTROLS_UPDATED = "com.family.kidmonitor.action.CONTROLS_UPDATED"
        const val DEFAULT_LOCK_MESSAGE = "This device is paused right now. Please check in with your parent."
        private const val OVERLAY_COOLDOWN_MS = 900L

        private val WHITELISTED_PACKAGES = setOf(
            "android",
            "com.family.kidmonitor",
            "com.android.systemui",
            "com.android.settings",
            "com.android.phone",
            "com.android.server.telecom",
            "com.android.dialer",
            "com.google.android.dialer",
            "com.samsung.android.dialer",
            "com.samsung.android.incallui",
            "com.samsung.android.app.telephonyui",
            "com.android.emergency",
            "com.samsung.android.emergency",
            "com.google.android.apps.safetyhub",
            "com.sec.android.app.launcher",
            "com.google.android.apps.nexuslauncher",
            "com.android.launcher3",
            "com.samsung.android.honeyboard",
            "com.google.android.inputmethod.latin",
            "com.android.inputmethod.latin",
            "com.google.android.packageinstaller",
            "com.android.permissioncontroller",
            "com.google.android.permissioncontroller"
        )
    }
}
