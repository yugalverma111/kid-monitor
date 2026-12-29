package com.family.kidmonitor

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Foreground Service for Live Monitoring (Camera, One-Way Audio, Screen Mirroring, Remote Ring).
 * - Survives swipe/kill from Recent Apps via START_STICKY + AlarmManager restart.
 * - Calls startForeground() with the exact active FGS type STRICTLY ONCE before opening
 *   Camera2Enumerator, AudioRecord, or MediaProjection.
 * - Never calls startForeground() recursively from WebRtcManager status callbacks (uses notify()).
 * - Sends clear error messages over WebSocket whenever Android 14–16 blocks background access
 *   or a single-use MediaProjection token has expired.
 */
class LiveStreamService : Service() {

    private lateinit var prefs: DevicePrefs
    private lateinit var ringAlarmHelper: RingAlarmHelper
    private var webRtcManager: WebRtcManager? = null
    private var streamWakeLock: PowerManager.WakeLock? = null
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var snapshotJob: Job? = null
    private var autoSnapshotActive: Boolean = false

    private val wsListener = object : ServerClient.WsEventListener {
        override fun onCommand(action: String, facing: String) {
            serviceScope.launch { handleCommand(action, facing) }
        }

        override fun onAutoSnapshotCommand(enabled: Boolean, facing: String, intervalSec: Int) {
            snapshotJob?.cancel()
            snapshotJob = null
            autoSnapshotActive = enabled
            if (enabled) {
                val safeIntervalMs = intervalSec.coerceAtLeast(10) * 1000L
                snapshotJob = serviceScope.launch {
                    while (isActive && autoSnapshotActive && prefs.isPaired) {
                        SnapshotCapturer.captureSingle(this@LiveStreamService, facing) { ok, msg ->
                            pushStatus(if (ok) "idle" else "error", null, null, msg)
                        }
                        delay(safeIntervalMs)
                    }
                }
            }
        }

        override fun onFetchMedia(mediaId: String, mediaType: String) {
            serviceScope.launch {
                val loaded = GalleryHelper.loadFullMedia(this@LiveStreamService, mediaId, mediaType)
                if (loaded != null) {
                    ServerClient.uploadFullMedia(
                        this@LiveStreamService,
                        mediaId,
                        loaded.mimeType,
                        loaded.bytes
                    )
                }
            }
        }

        override fun onDeleteMedia(mediaId: String, mediaType: String) {
            serviceScope.launch {
                val (ok, message) = GalleryHelper.deleteMedia(this@LiveStreamService, mediaId, mediaType)
                ServerClient.pushMediaActionResult("delete_media", mediaId, ok, message)
            }
        }

        override fun onRenameMedia(mediaId: String, mediaType: String, newName: String) {
            serviceScope.launch {
                val (ok, message) = GalleryHelper.renameMedia(this@LiveStreamService, mediaId, mediaType, newName)
                ServerClient.pushMediaActionResult("rename_media", mediaId, ok, message)
            }
        }

        override fun onWebRtcAnswer(sdp: String) {
            serviceScope.launch { webRtcManager?.handleAnswer(sdp) }
        }

        override fun onIceCandidate(sdpMid: String, sdpMLineIndex: Int, candidate: String) {
            serviceScope.launch { webRtcManager?.handleIceCandidate(sdpMid, sdpMLineIndex, candidate) }
        }

        override fun onUnpaired() {
            serviceScope.launch {
                ringAlarmHelper.stop()
                webRtcManager?.stop()
                releaseStreamWakeLock()
                ServerClient.disconnectWebSocket()
                prefs.clearPairing()
                MonitorService.stop(this@LiveStreamService)
                stopSelf()
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = DevicePrefs(this)
        ringAlarmHelper = RingAlarmHelper(this)
        webRtcManager = WebRtcManager(
            context = this,
            onStatusChange = { state, mode, facing, message ->
                pushStatus(state, mode, facing, message)
                val label = when {
                    mode == "screen" && (state == "live" || state == "connecting") ->
                        "KidMonitor — Screen Sharing Active"
                    mode == "camera" && (state == "live" || state == "connecting") ->
                        "KidMonitor — Camera Active (${facing ?: "back"})"
                    mode == "audio" && (state == "live" || state == "connecting") ->
                        "KidMonitor — Audio Active"
                    webRtcManager?.hasReusableScreenSession() == true ->
                        "KidMonitor — Screen Sharing Ready (Paused)"
                    else -> message
                }
                updateNotification(label)
                if (state == "idle" || state == "error") {
                    releaseStreamWakeLock()
                }
            },
            onScreenSessionChanged = { alive ->
                if (!alive) {
                    serviceScope.launch {
                        startAsForeground(null, "KidMonitor — Connected to server")
                    }
                }
            }
        )
        startAsForeground(activeMode = null, statusText = "KidMonitor — Connected to server")
        ServerClient.addWsListener(wsListener)
        ServerClient.connectWebSocket(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            releaseStreamWakeLock()
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_REVOKE_SCREEN) {
            serviceScope.launch {
                webRtcManager?.releaseScreenSession()
                MediaProjectionHolder.clear()
                dismissScreenPromptNotification()
                startAsForeground(null, "KidMonitor — Connected to server")
                pushStatus("idle", null, null, "Screen sharing revoked on phone.")
            }
            return START_STICKY
        }
        if (intent?.action == ACTION_SCREEN_AUTHORIZED) {
            dismissScreenPromptNotification()
            serviceScope.launch {
                updateNotification("KidMonitor — Screen Sharing Authorized")
                pushStatus("idle", null, null, "Screen sharing authorized on S23 FE — ready to mirror.")
            }
            return START_STICKY
        }
        if (intent?.action == ACTION_SCREEN_DENIED) {
            dismissScreenPromptNotification()
            serviceScope.launch {
                pushStatus("idle", null, null, "Screen sharing prompt cancelled on phone.")
            }
            return START_STICKY
        }
        if (!prefs.isPaired) {
            stopSelf()
            return START_NOT_STICKY
        }
        serviceScope.launch { ServerClient.connectWebSocket(this@LiveStreamService) }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (prefs.isPaired) {
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = LiveStreamService::class.java,
                action = ACTION_START,
                requestCode = RESTART_REQUEST_CODE
            )
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = MonitorService::class.java,
                action = MonitorService.ACTION_START,
                requestCode = RESTART_REQUEST_CODE - 1
            )
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        autoSnapshotActive = false
        snapshotJob?.cancel()
        snapshotJob = null
        ServerClient.removeWsListener(wsListener)
        ringAlarmHelper.stop()
        webRtcManager?.release()
        webRtcManager = null
        releaseStreamWakeLock()
        serviceScope.cancel()
        if (prefs.isPaired) {
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = LiveStreamService::class.java,
                action = ACTION_START,
                requestCode = RESTART_REQUEST_CODE
            )
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun handleCommand(action: String, facing: String) {
        when (action) {
            "sync_now" -> {
                MonitorService.syncNow(this)
            }
            "get_live_status" -> {
                pushStatus(
                    state = "idle",
                    mode = null,
                    facing = null,
                    message = if (isScreenAuthorized()) {
                        "Screen sharing ready (standard MediaProjection)."
                    } else {
                        "Screen sharing permission needed on device."
                    }
                )
            }
            "prompt_screen_permission" -> {
                if (isScreenAuthorized()) {
                    pushStatus("idle", null, null, "Screen sharing is already authorized on S23 FE.")
                    return
                }
                showScreenConsentPromptNotification()
                pushStatus(
                    "idle",
                    null,
                    null,
                    "Prompt sent to S23 FE — tap the notification to approve screen sharing."
                )
            }
            "start_camera" -> {
                if (!hasPermission(Manifest.permission.CAMERA)) {
                    pushStatus("error", null, null, "Camera permission not granted on S23 FE.")
                    return
                }
                acquireStreamWakeLock()
                val hasMic = hasPermission(Manifest.permission.RECORD_AUDIO)

                // Try CAMERA (+MIC if permitted); if background MIC is blocked, retry CAMERA only
                var includeAudio = hasMic
                var fgsResult = startAsForegroundResult(
                    activeMode = "camera",
                    statusText = "Starting $facing camera…",
                    includeMicWithCamera = includeAudio
                )
                if (!fgsResult.first && includeAudio) {
                    includeAudio = false
                    fgsResult = startAsForegroundResult(
                        activeMode = "camera",
                        statusText = "Starting $facing camera (video only)…",
                        includeMicWithCamera = false
                    )
                }

                if (!fgsResult.first) {
                    releaseStreamWakeLock()
                    pushStatus(
                        "error",
                        null,
                        null,
                        "Android 16 blocked background Camera start (${fgsResult.second}). Open KidMonitor on the S23 FE and try again."
                    )
                    return
                }
                webRtcManager?.startCamera(facing = facing, includeAudio = includeAudio)
            }
            "switch_camera" -> webRtcManager?.switchCamera()
            "start_audio" -> {
                if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    pushStatus("error", null, null, "Microphone permission not granted on S23 FE.")
                    return
                }
                acquireStreamWakeLock()
                val fgsResult = startAsForegroundResult("audio", "Streaming live audio…")
                if (!fgsResult.first) {
                    releaseStreamWakeLock()
                    pushStatus(
                        "error",
                        null,
                        null,
                        "Android 16 blocked background Microphone start (${fgsResult.second}). Open KidMonitor on the S23 FE and try again."
                    )
                    return
                }
                webRtcManager?.startAudioOnly()
            }
            "start_screen" -> {
                val reusable = webRtcManager?.hasReusableScreenSession() == true
                if (reusable) {
                    acquireStreamWakeLock()
                    // Keep existing MEDIA_PROJECTION foreground service alive; reuse live capturer!
                    updateNotification("Resuming screen mirroring…")
                    webRtcManager?.startScreenMirror(null)
                    return
                }
                val token = MediaProjectionHolder.peekCopy()
                if (token == null) {
                    pushStatus(
                        "error",
                        null,
                        null,
                        "Screen sharing permission needed on device — tap 'Send Prompt to Phone'."
                    )
                    return
                }
                acquireStreamWakeLock()
                val fgsResult = startAsForegroundResult("screen", "KidMonitor — Screen Sharing Active")
                if (!fgsResult.first) {
                    MediaProjectionHolder.clear()
                    releaseStreamWakeLock()
                    pushStatus(
                        "error",
                        null,
                        null,
                        "Screen sharing permission needed on device (${fgsResult.second})."
                    )
                    return
                }
                webRtcManager?.startScreenMirror(token)
            }
            "stop_stream" -> {
                webRtcManager?.stop()
                releaseStreamWakeLock()
                // Keep MEDIA_PROJECTION FGS alive when a reusable screen session is in standby
                // so Android 14–16 does NOT invalidate the projection or re-prompt next time!
                if (webRtcManager?.hasReusableScreenSession() == true) {
                    updateNotification("KidMonitor — Screen Sharing Ready (Paused)")
                } else {
                    startAsForeground(null, "KidMonitor — Connected to server")
                }
                pushStatus("idle", null, null, "Stream stopped.")
            }
            "ring_device" -> {
                acquireStreamWakeLock()
                updateNotification("Ringing device alarm…")
                ringAlarmHelper.start {
                    releaseStreamWakeLock()
                    pushStatus("idle", null, null, "Ring finished.")
                    updateNotification("Connected to local server")
                }
                pushStatus("idle", null, null, "Device is ringing.")
            }
            "stop_ring" -> {
                ringAlarmHelper.stop()
                releaseStreamWakeLock()
                updateNotification("Connected to local server")
                pushStatus("idle", null, null, "Ring stopped.")
            }
        }
    }

    private fun acquireStreamWakeLock() {
        try {
            if (streamWakeLock == null) {
                val pm = getSystemService(PowerManager::class.java) ?: return
                streamWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "KidMonitor::LiveStreamWakeLock")
                    .apply { setReferenceCounted(false) }
            }
            if (streamWakeLock?.isHeld == false) {
                streamWakeLock?.acquire(30 * 60 * 1000L) // 30m max per live session
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseStreamWakeLock() {
        try {
            if (streamWakeLock?.isHeld == true) {
                streamWakeLock?.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun isScreenAuthorized(): Boolean =
        MediaProjectionHolder.hasToken() || webRtcManager?.hasReusableScreenSession() == true

    private fun showScreenConsentPromptNotification() {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(MainActivity.EXTRA_REQUEST_SCREEN_PERMISSION, true)
        }
        val pi = PendingIntent.getActivity(
            this,
            PROMPT_NOTIFICATION_ID,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(this, KidMonitorApp.PROMPT_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_shield_stat)
            .setContentTitle("Screen Sharing Request")
            .setContentText("Tap to review and authorize KidMonitor screen sharing.")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .addAction(R.drawable.ic_shield_stat, "Authorize", pi)
            .build()
        try {
            val nm = getSystemService(NotificationManager::class.java)
            nm?.notify(PROMPT_NOTIFICATION_ID, notification)
        } catch (_: Exception) {
        }
    }

    private fun dismissScreenPromptNotification() {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            nm?.cancel(PROMPT_NOTIFICATION_ID)
        } catch (_: Exception) {
        }
    }

    private fun pushStatus(state: String, mode: String?, facing: String?, message: String) {
        val screenAuthorized = isScreenAuthorized()
        val obj = JSONObject().apply {
            put("type", "live_status")
            put("state", state)
            put("mode", mode ?: JSONObject.NULL)
            put("facing", facing ?: JSONObject.NULL)
            put("ringing", ringAlarmHelper.isActive())
            put("screenAuthorized", screenAuthorized)
            put("screenSessionActive", webRtcManager?.hasReusableScreenSession() == true)
            put("screenPermissionNeeded", !screenAuthorized)
            put("message", message)
            put("updatedAt", System.currentTimeMillis())
        }
        ServerClient.sendWsJson(obj)
    }

    private fun startAsForeground(activeMode: String?, statusText: String): Boolean =
        startAsForegroundResult(activeMode, statusText).first

    private fun startAsForegroundResult(
        activeMode: String?,
        statusText: String,
        includeMicWithCamera: Boolean = false
    ): Pair<Boolean, String> {
        val notification = buildNotification(statusText)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            var fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            // CRITICAL Android 14/15/16 FIX: Keep MEDIA_PROJECTION flag attached whenever a
            // screen capture session is alive in standby so switching Screen -> Camera -> Screen
            // NEVER kills the MediaProjection or forces a re-prompt on the phone!
            if (webRtcManager?.hasReusableScreenSession() == true) {
                fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            }
            when (activeMode) {
                "camera" -> {
                    if (!hasPermission(Manifest.permission.CAMERA)) {
                        return false to "CAMERA permission missing"
                    }
                    fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
                    if (includeMicWithCamera && hasPermission(Manifest.permission.RECORD_AUDIO)) {
                        fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    }
                }
                "audio" -> {
                    if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
                        return false to "RECORD_AUDIO permission missing"
                    }
                    fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                }
                "screen" -> {
                    if (!MediaProjectionHolder.hasToken() && webRtcManager?.hasReusableScreenSession() != true) {
                        return false to "MediaProjection token missing"
                    }
                    fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                }
            }
            return try {
                startForeground(NOTIFICATION_ID, notification, fgsType)
                true to "ok"
            } catch (e: SecurityException) {
                Log.e(TAG, "startForeground($activeMode) SecurityException: ${e.message}")
                try {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                    )
                } catch (_: Exception) {
                }
                false to (e.message ?: "SecurityException")
            }
        } else {
            startForeground(NOTIFICATION_ID, notification)
            return true to "ok"
        }
    }

    private fun updateNotification(text: String) {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            nm?.notify(NOTIFICATION_ID, buildNotification(text))
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            1,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, KidMonitorApp.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_shield_stat)
            .setContentTitle(getString(R.string.live_notification_title))
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pi)
            .build()
    }

    private fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    companion object {
        private const val TAG = "KidLiveStreamService"
        private const val NOTIFICATION_ID = 1002
        const val PROMPT_NOTIFICATION_ID = 1003
        private const val RESTART_REQUEST_CODE = 5101
        const val ACTION_START = "com.family.kidmonitor.action.LIVE_START"
        const val ACTION_STOP = "com.family.kidmonitor.action.LIVE_STOP"
        const val ACTION_REVOKE_SCREEN = "com.family.kidmonitor.action.REVOKE_SCREEN"
        const val ACTION_SCREEN_AUTHORIZED = "com.family.kidmonitor.action.SCREEN_AUTHORIZED"
        const val ACTION_SCREEN_DENIED = "com.family.kidmonitor.action.SCREEN_DENIED"

        fun notifyScreenAuthorized(context: Context) {
            val intent = Intent(context, LiveStreamService::class.java).apply {
                action = ACTION_SCREEN_AUTHORIZED
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun notifyScreenDenied(context: Context) {
            val intent = Intent(context, LiveStreamService::class.java).apply {
                action = ACTION_SCREEN_DENIED
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun revokeScreenSharing(context: Context) {
            val intent = Intent(context, LiveStreamService::class.java).apply {
                action = ACTION_REVOKE_SCREEN
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun start(context: Context) {
            val intent = Intent(context, LiveStreamService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LiveStreamService::class.java))
        }
    }
}
