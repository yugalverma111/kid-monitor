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
    private var ambientAudioManager: AmbientAudioManager? = null
    private var streamWakeLock: PowerManager.WakeLock? = null
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var snapshotJob: Job? = null
    private var autoSnapshotActive: Boolean = false
    private var clipJob: Job? = null
    private var autoClipActive: Boolean = false

    private val wsListener = object : ServerClient.WsEventListener {
        override fun onCommand(action: String, facing: String, fps: Int, quality: String) {
            serviceScope.launch {
                try {
                    handleCommand(action, facing, fps, quality)
                } catch (t: Throwable) {
                    val errMsg = "Command '$action' failed: ${t.javaClass.simpleName}: ${t.message ?: "unknown"}"
                    Log.e(TAG, errMsg, t)
                    ServerClient.pushStreamAck("stream_error", action, null, errMsg)
                    pushStatus("error", null, null, errMsg)
                }
            }
        }

        override fun onVideoClipCommand(enabled: Boolean, facing: String, durationSec: Int, intervalSec: Int) {
            clipJob?.cancel()
            clipJob = null
            autoClipActive = enabled
            if (enabled) {
                val safeIntervalMs = intervalSec.coerceAtLeast(30) * 1000L
                clipJob = serviceScope.launch {
                    while (isActive && autoClipActive && prefs.isPaired) {
                        triggerVideoClipRecording(facing, durationSec)
                        delay(safeIntervalMs)
                    }
                }
            }
        }

        override fun onRecordClipNow(facing: String, durationSec: Int) {
            serviceScope.launch {
                triggerVideoClipRecording(facing, durationSec)
            }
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

        override fun onAmbientAnswer(sdp: String) {
            serviceScope.launch { ambientAudioManager?.handleAnswer(sdp) }
        }

        override fun onAmbientIceCandidate(sdpMid: String, sdpMLineIndex: Int, candidate: String) {
            serviceScope.launch { ambientAudioManager?.handleIceCandidate(sdpMid, sdpMLineIndex, candidate) }
        }

        override fun onUnpaired() {
            serviceScope.launch {
                ringAlarmHelper.stop()
                ambientAudioManager?.stop()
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
        webRtcManager = WebRtcManager(this) { state, mode, facing, message ->
            pushStatus(state, mode, facing, message)
            val label = when {
                mode == "screen" && (state == "live" || state == "connecting") ->
                    "KidMonitor — Screen Sharing Active"
                mode == "camera" && (state == "live" || state == "connecting") ->
                    "KidMonitor — Camera Active (${facing ?: "back"})"
                mode == "audio" && (state == "live" || state == "connecting") ->
                    "KidMonitor — Audio Active"
                else -> "KidMonitor — Connected to server"
            }
            updateNotification(label)
            if (state == "idle" || state == "error") {
                releaseStreamWakeLock()
            }
        }
        ambientAudioManager = AmbientAudioManager(this) { state, message, inCallNote ->
            pushAmbientStatus(state, message, inCallNote)
            if (state == "live" || state == "connecting") {
                updateNotification("KidMonitor — Ambient Mic Active")
            } else if (state == "idle" || state == "error") {
                if (webRtcManager?.isCameraActive() != true) {
                    updateNotification("KidMonitor — Connected to server")
                }
            }
        }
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
                webRtcManager?.stop()
                MediaProjectionHolder.clear()
                startAsForeground(null, "KidMonitor — Connected to server")
                pushStatus("idle", null, null, "Screen sharing revoked on phone.")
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
        autoClipActive = false
        clipJob?.cancel()
        clipJob = null
        ServerClient.removeWsListener(wsListener)
        ringAlarmHelper.stop()
        ambientAudioManager?.release()
        ambientAudioManager = null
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

    private fun triggerVideoClipRecording(facing: String, durationSec: Int) {
        if (webRtcManager?.isCameraActive() == true) {
            pushStatus("idle", null, null, "Skipped video clip because Live Camera is active.")
            return
        }
        if (!hasPermission(Manifest.permission.CAMERA)) {
            pushStatus("error", null, null, "Camera permission not granted on S23 FE.")
            return
        }
        acquireStreamWakeLock()
        var includeAudio = hasPermission(Manifest.permission.RECORD_AUDIO)
        var fgsResult = startAsForegroundResult(
            activeMode = "camera",
            statusText = "KidMonitor — Recording ${durationSec}s clip…",
            includeMicWithCamera = includeAudio
        )
        if (!fgsResult.first && includeAudio) {
            includeAudio = false
            fgsResult = startAsForegroundResult(
                activeMode = "camera",
                statusText = "KidMonitor — Recording ${durationSec}s clip (video only)…",
                includeMicWithCamera = false
            )
        }
        if (!fgsResult.first) {
            releaseStreamWakeLock()
            pushStatus(
                "error",
                null,
                null,
                "Cannot record video clip in background (${fgsResult.second})."
            )
            return
        }
        VideoClipRecorder.recordClip(
            context = this,
            facing = facing,
            durationSec = durationSec,
            includeAudio = includeAudio
        ) { ok, msg ->
            releaseStreamWakeLock()
            startAsForeground(null, "KidMonitor — Connected to server")
            pushStatus(if (ok) "idle" else "error", null, null, msg)
        }
    }

    private fun handleCommand(action: String, facing: String, fps: Int = 24, quality: String = "auto") {
        when (action) {
            "sync_now" -> {
                MonitorService.syncNow(this)
            }
            "get_live_status" -> {
                pushStatus(
                    state = "idle",
                    mode = null,
                    facing = null,
                    message = if (MediaProjectionHolder.hasToken()) {
                        "Screen sharing authorized on phone."
                    } else {
                        "Ready for Camera, Audio, or Screen Mirroring."
                    }
                )
            }
            "start_camera" -> {
                ServerClient.pushStreamAck("stream_starting", action, "camera", "Phone received camera command — starting…")
                pushStatus("connecting", "camera", facing, "Phone received camera command — starting…")

                if (!hasPermission(Manifest.permission.CAMERA)) {
                    val msg = "Camera permission not granted on S23 FE."
                    ServerClient.pushStreamAck("stream_error", action, "camera", msg)
                    pushStatus("error", null, null, msg)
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
                    val msg = "Android 16 blocked background Camera start (${fgsResult.second}). Open KidMonitor on the S23 FE and try again."
                    ServerClient.pushStreamAck("stream_error", action, "camera", msg)
                    pushStatus("error", null, null, msg)
                    return
                }
                webRtcManager?.startCamera(
                    facing = facing,
                    includeAudio = includeAudio,
                    requestedFps = fps,
                    qualityMode = quality
                )
            }
            "start_ambient_mic" -> {
                pushAmbientStatus("connecting", "Phone received ambient mic command — starting…", false)
                if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    pushAmbientStatus("error", "Microphone permission not granted on S23 FE.", false)
                    return
                }
                acquireStreamWakeLock()
                val fgsResult = startAsForegroundResult(
                    activeMode = if (webRtcManager?.isCameraActive() == true) "camera" else "audio",
                    statusText = "KidMonitor — Ambient Mic Active",
                    includeMicWithCamera = true
                )
                if (!fgsResult.first) {
                    pushAmbientStatus(
                        "error",
                        "Android 16 blocked background Microphone start (${fgsResult.second}). Open KidMonitor on S23 FE and try again.",
                        false
                    )
                    return
                }
                ambientAudioManager?.startAmbientListen()
            }
            "stop_ambient_mic" -> {
                ambientAudioManager?.stop()
                if (webRtcManager?.isCameraActive() != true) {
                    releaseStreamWakeLock()
                    startAsForeground(null, "KidMonitor — Connected to server")
                }
                pushAmbientStatus("idle", "Ambient mic stopped.", false)
            }
            "switch_camera" -> webRtcManager?.switchCamera()
            "start_audio" -> {
                ServerClient.pushStreamAck("stream_starting", action, "audio", "Phone received audio command — starting…")
                pushStatus("connecting", "audio", null, "Phone received audio command — starting…")

                if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    val msg = "Microphone permission not granted on S23 FE."
                    ServerClient.pushStreamAck("stream_error", action, "audio", msg)
                    pushStatus("error", null, null, msg)
                    return
                }
                acquireStreamWakeLock()
                val fgsResult = startAsForegroundResult("audio", "Streaming live audio…")
                if (!fgsResult.first) {
                    releaseStreamWakeLock()
                    val msg = "Android 16 blocked background Microphone start (${fgsResult.second}). Open KidMonitor on the S23 FE and try again."
                    ServerClient.pushStreamAck("stream_error", action, "audio", msg)
                    pushStatus("error", null, null, msg)
                    return
                }
                webRtcManager?.startAudioOnly()
            }
            "start_screen" -> {
                ServerClient.pushStreamAck("stream_starting", action, "screen", "Phone received screen command — starting…")
                pushStatus("connecting", "screen", null, "Phone received screen command — starting…")

                val token = MediaProjectionHolder.peekCopy()
                if (token == null) {
                    val msg = "Screen sharing not authorized — open KidMonitor on the S23 FE and tap 'Authorize Screen Mirroring'."
                    ServerClient.pushStreamAck("stream_error", action, "screen", msg)
                    pushStatus("error", null, null, msg)
                    return
                }
                acquireStreamWakeLock()
                val fgsResult = startAsForegroundResult("screen", "KidMonitor — Screen Sharing Active")
                if (!fgsResult.first) {
                    MediaProjectionHolder.clear()
                    releaseStreamWakeLock()
                    val msg = "Screen sharing permission required (${fgsResult.second}) — open KidMonitor on S23 FE and tap 'Authorize Screen Mirroring'."
                    ServerClient.pushStreamAck("stream_error", action, "screen", msg)
                    pushStatus("error", null, null, msg)
                    return
                }
                webRtcManager?.startScreenMirror(token)
            }
            "stop_stream" -> {
                webRtcManager?.stop()
                releaseStreamWakeLock()
                startAsForeground(null, "KidMonitor — Connected to server")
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

    private fun pushAmbientStatus(state: String, message: String, inCallNote: Boolean) {
        val obj = JSONObject().apply {
            put("type", "ambient_status")
            put("state", state)
            put("message", message)
            put("inCallNote", inCallNote)
            put("updatedAt", System.currentTimeMillis())
        }
        ServerClient.sendWsJson(obj)
    }

    private fun pushStatus(state: String, mode: String?, facing: String?, message: String) {
        val obj = JSONObject().apply {
            put("type", "live_status")
            put("state", state)
            put("mode", mode ?: JSONObject.NULL)
            put("facing", facing ?: JSONObject.NULL)
            put("ringing", ringAlarmHelper.isActive())
            put("screenAuthorized", MediaProjectionHolder.hasToken())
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
                    if (!MediaProjectionHolder.hasToken()) {
                        return false to "MediaProjection token missing"
                    }
                    fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                }
            }
            return try {
                startForeground(NOTIFICATION_ID, notification, fgsType)
                true to "ok"
            } catch (e: Exception) {
                Log.e(TAG, "startForeground($activeMode) ${e.javaClass.simpleName}: ${e.message}")
                try {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                    )
                } catch (_: Exception) {
                }
                false to "${e.javaClass.simpleName}: ${e.message ?: "blocked"}"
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
        private const val RESTART_REQUEST_CODE = 5101
        const val ACTION_START = "com.family.kidmonitor.action.LIVE_START"
        const val ACTION_STOP = "com.family.kidmonitor.action.LIVE_STOP"
        const val ACTION_REVOKE_SCREEN = "com.family.kidmonitor.action.REVOKE_SCREEN"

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
