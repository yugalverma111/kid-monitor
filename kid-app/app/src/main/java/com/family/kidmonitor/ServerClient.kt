package com.family.kidmonitor

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit

/**
 * Self-hosted REST + WebSocket client connecting directly to the parent's local MacBook server.
 * Zero Firebase / zero third-party cloud dependencies.
 */
object ServerClient {

    private const val TAG = "KidServerClient"
    private const val APP_VERSION = "7.0"
    val DEFAULT_SERVER_URL: String = BuildConfig.DEFAULT_SERVER_URL.trim().trimEnd('/')

    fun isDefaultUrlConfigured(): Boolean =
        DEFAULT_SERVER_URL.isNotBlank() &&
            !DEFAULT_SERVER_URL.contains("REPLACE-WITH-YOUR-APP") &&
            (DEFAULT_SERVER_URL.startsWith("https://") || DEFAULT_SERVER_URL.startsWith("http://"))

    private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

    data class DeviceControls(
        val blockedApps: Set<String> = emptySet(),
        val isLocked: Boolean = false,
        val lockMessage: String = KidAccessibilityService.DEFAULT_LOCK_MESSAGE,
        val dailyLimitMinutes: Int = 0
    )

    interface WsEventListener {
        fun onControlsUpdated(controls: DeviceControls) {}
        fun onGeofencesUpdated(geofences: List<GeofenceManager.GeofenceZone>) {}
        fun onCommand(action: String, facing: String, fps: Int = 24, quality: String = "auto") {}
        fun onLiveLocationMode(enabled: Boolean) {}
        fun onAutoSnapshotCommand(enabled: Boolean, facing: String, intervalSec: Int) {}
        fun onVideoClipCommand(enabled: Boolean, facing: String, durationSec: Int, intervalSec: Int) {}
        fun onRecordClipNow(facing: String, durationSec: Int) {}
        fun onFetchMedia(mediaId: String, mediaType: String) {}
        fun onDeleteMedia(mediaId: String, mediaType: String) {}
        fun onRenameMedia(mediaId: String, mediaType: String, newName: String) {}
        fun onWebRtcAnswer(sdp: String) {}
        fun onIceCandidate(sdpMid: String, sdpMLineIndex: Int, candidate: String) {}
        fun onAmbientAnswer(sdp: String) {}
        fun onAmbientIceCandidate(sdpMid: String, sdpMLineIndex: Int, candidate: String) {}
        fun onUnpaired() {}
    }

    // Fast client reserved for control/status/snapshot calls so big uploads never block them
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    // Separate client for heavy binary uploads (call recordings & full-resolution gallery items)
    private val uploadClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .build()

    private val listeners = CopyOnWriteArraySet<WsEventListener>()
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var webSocket: WebSocket? = null

    @Volatile
    private var wsConnected = false

    @Volatile
    private var reconnectScheduled = false

    @Volatile
    private var appContext: Context? = null

    fun addWsListener(listener: WsEventListener) {
        listeners.add(listener)
    }

    fun removeWsListener(listener: WsEventListener) {
        listeners.remove(listener)
    }

    fun isWsConnected(): Boolean = wsConnected

    fun connectWebSocket(context: Context) {
        appContext = context.applicationContext
        val prefs = DevicePrefs(context)
        if (!prefs.isPaired) return
        val token = prefs.deviceToken ?: return
        val base = prefs.serverUrl
        if (base.isBlank()) return
        if (wsConnected || webSocket != null) return

        val wsBase = base
            .replaceFirst(Regex("^https://"), "wss://")
            .replaceFirst(Regex("^http://"), "ws://")
        val encodedToken = URLEncoder.encode(token, "UTF-8")
        val encodedId = URLEncoder.encode(prefs.deviceId, "UTF-8")
        val encodedName = URLEncoder.encode(prefs.deviceName, "UTF-8")
        val encodedModel = URLEncoder.encode(Build.MODEL, "UTF-8")
        val encodedAndroid = URLEncoder.encode(Build.VERSION.RELEASE, "UTF-8")
        val url = "$wsBase/ws?role=device&deviceId=$encodedId&token=$encodedToken&name=$encodedName&model=$encodedModel&androidVersion=$encodedAndroid&appVersion=$APP_VERSION"

        val request = Request.Builder().url(url).build()
        webSocket = httpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                wsConnected = true
                reconnectScheduled = false
                Log.i(TAG, "Connected to local server WebSocket: $wsBase")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleWsMessage(text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                wsConnected = false
                this@ServerClient.webSocket = null
                if (code == 4001) return
                scheduleReconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                wsConnected = false
                this@ServerClient.webSocket = null
                Log.w(TAG, "WebSocket failure: ${t.message}")
                scheduleReconnect()
            }
        })
    }

    fun disconnectWebSocket() {
        reconnectScheduled = false
        wsConnected = false
        try {
            webSocket?.close(1000, "Stopped")
        } catch (_: Exception) {
        }
        webSocket = null
    }

    fun sendWsJson(payload: JSONObject): Boolean {
        val ws = webSocket ?: return false
        return try {
            ws.send(payload.toString())
        } catch (_: Exception) {
            false
        }
    }

    private fun scheduleReconnect() {
        val ctx = appContext ?: return
        if (reconnectScheduled) return
        if (!DevicePrefs(ctx).isPaired) return
        reconnectScheduled = true
        mainHandler.postDelayed({
            reconnectScheduled = false
            connectWebSocket(ctx)
        }, 4_000L)
    }

    private fun handleWsMessage(raw: String) {
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        when (json.optString("type")) {
            "controls_updated" -> {
                val obj = json.optJSONObject("controls") ?: return
                val parsed = parseControls(obj)
                // Persist immediately into DevicePrefs so KidAccessibilityService always sees latest rules
                appContext?.let { ctx ->
                    val prefs = DevicePrefs(ctx)
                    prefs.cachedBlockedApps = parsed.blockedApps
                    prefs.cachedIsLocked = parsed.isLocked
                    prefs.cachedLockMessage = parsed.lockMessage
                    prefs.cachedDailyLimitMinutes = parsed.dailyLimitMinutes
                    ctx.sendBroadcast(
                        android.content.Intent(KidAccessibilityService.ACTION_CONTROLS_UPDATED)
                            .setPackage(ctx.packageName)
                    )
                }
                listeners.forEach { it.onControlsUpdated(parsed) }
            }
            "geofences_updated" -> {
                val arr = json.optJSONArray("geofences") ?: return
                val zones = parseGeofences(arr)
                listeners.forEach { it.onGeofencesUpdated(zones) }
            }
            "command" -> {
                val action = json.optString("action")
                when (action) {
                    "fetch_media" -> {
                        val mediaId = json.optString("mediaId")
                        val mediaType = json.optString("mediaType", "image")
                        if (mediaId.isNotBlank()) {
                            listeners.forEach { it.onFetchMedia(mediaId, mediaType) }
                        }
                    }
                    "delete_media" -> {
                        val mediaId = json.optString("mediaId")
                        val mediaType = json.optString("mediaType", "image")
                        if (mediaId.isNotBlank()) {
                            listeners.forEach { it.onDeleteMedia(mediaId, mediaType) }
                        }
                    }
                    "rename_media" -> {
                        val mediaId = json.optString("mediaId")
                        val mediaType = json.optString("mediaType", "image")
                        val newName = json.optString("newName", "")
                        if (mediaId.isNotBlank() && newName.isNotBlank()) {
                            listeners.forEach { it.onRenameMedia(mediaId, mediaType, newName) }
                        }
                    }
                    "start_auto_snapshot" -> {
                        val facing = json.optString("facing", "front")
                        val intervalSec = json.optInt("intervalSec", 60).coerceAtLeast(10)
                        listeners.forEach { it.onAutoSnapshotCommand(true, facing, intervalSec) }
                    }
                    "stop_auto_snapshot" -> {
                        listeners.forEach { it.onAutoSnapshotCommand(false, "front", 60) }
                    }
                    "start_auto_clip" -> {
                        val facing = json.optString("facing", "back")
                        val durationSec = json.optInt("durationSec", 10).coerceIn(5, 60)
                        val intervalSec = json.optInt("intervalSec", 300).coerceAtLeast(30)
                        listeners.forEach { it.onVideoClipCommand(true, facing, durationSec, intervalSec) }
                    }
                    "stop_auto_clip" -> {
                        listeners.forEach { it.onVideoClipCommand(false, "back", 10, 300) }
                    }
                    "record_clip_now" -> {
                        val facing = json.optString("facing", "back")
                        val durationSec = json.optInt("durationSec", 10).coerceIn(5, 60)
                        listeners.forEach { it.onRecordClipNow(facing, durationSec) }
                    }
                    "start_live_location" -> {
                        listeners.forEach { it.onLiveLocationMode(true) }
                    }
                    "stop_live_location" -> {
                        listeners.forEach { it.onLiveLocationMode(false) }
                    }
                    else -> {
                        val facing = json.optString("facing", "back")
                        val rawQuality = json.optString("quality", "").lowercase()
                        val rawFps = json.optInt("fps", 0)
                        val quality = when {
                            rawQuality == "60" || rawFps >= 50 -> "60"
                            rawQuality == "30" || rawFps in 25..49 -> "30"
                            else -> "auto"
                        }
                        val fps = when (quality) {
                            "60" -> 60
                            "30" -> 30
                            else -> 24
                        }
                        if (action.isNotBlank()) {
                            listeners.forEach { it.onCommand(action, facing, fps, quality) }
                        }
                    }
                }
            }
            "webrtc_answer" -> {
                val sdp = json.optString("sdp")
                if (sdp.isNotBlank()) {
                    listeners.forEach { it.onWebRtcAnswer(sdp) }
                }
            }
            "ice_candidate" -> {
                if (json.optString("from") == "parent") {
                    val c = json.optJSONObject("candidate") ?: return
                    val mid = c.optString("sdpMid")
                    val idx = c.optInt("sdpMLineIndex", 0)
                    val cand = c.optString("candidate")
                    if (cand.isNotBlank()) {
                        listeners.forEach { it.onIceCandidate(mid, idx, cand) }
                    }
                }
            }
            "ambient_answer" -> {
                val sdp = json.optString("sdp")
                if (sdp.isNotBlank()) {
                    listeners.forEach { it.onAmbientAnswer(sdp) }
                }
            }
            "ambient_ice_candidate" -> {
                if (json.optString("from") == "parent") {
                    val c = json.optJSONObject("candidate") ?: return
                    val mid = c.optString("sdpMid")
                    val idx = c.optInt("sdpMLineIndex", 0)
                    val cand = c.optString("candidate")
                    if (cand.isNotBlank()) {
                        listeners.forEach { it.onAmbientIceCandidate(mid, idx, cand) }
                    }
                }
            }
            "unpaired" -> {
                listeners.forEach { it.onUnpaired() }
            }
        }
    }

    private fun parseControls(obj: JSONObject): DeviceControls {
        val blockedArr = obj.optJSONArray("blockedApps")
        val blockedSet = mutableSetOf<String>()
        if (blockedArr != null) {
            for (i in 0 until blockedArr.length()) {
                val pkg = blockedArr.optString(i)
                if (pkg.isNotBlank()) blockedSet.add(pkg)
            }
        }
        val msg = obj.optString("lockMessage").ifBlank { KidAccessibilityService.DEFAULT_LOCK_MESSAGE }
        return DeviceControls(
            blockedApps = blockedSet,
            isLocked = obj.optBoolean("isLocked", false),
            lockMessage = msg,
            dailyLimitMinutes = obj.optInt("dailyLimitMinutes", 0).coerceAtLeast(0)
        )
    }

    private fun parseGeofences(arr: JSONArray): List<GeofenceManager.GeofenceZone> {
        val out = mutableListOf<GeofenceManager.GeofenceZone>()
        for (i in 0 until arr.length()) {
            val z = arr.optJSONObject(i) ?: continue
            if (!z.optBoolean("active", true)) continue
            val id = z.optString("id")
            val name = z.optString("name", "Zone")
            val lat = z.optDouble("lat", Double.NaN)
            val lng = z.optDouble("lng", Double.NaN)
            val radius = z.optDouble("radiusMeters", 200.0)
            if (id.isNotBlank() && !lat.isNaN() && !lng.isNaN()) {
                out.add(GeofenceManager.GeofenceZone(id, name, lat, lng, radius))
            }
        }
        return out
    }

    // -----------------------------------------------------------------------
    // REST API Methods
    // -----------------------------------------------------------------------

    fun pairWithServer(
        context: Context,
        rawServerUrl: String,
        code: String,
        batteryLevel: Int,
        isCharging: Boolean,
        chargingType: String,
        onSuccess: (deviceName: String, deviceId: String) -> Unit,
        onError: (String) -> Unit
    ) {
        val base = DevicePrefs.normalizeUrl(rawServerUrl)
        if (base.isBlank()) {
            onError("Enter your MacBook server URL (e.g., http://192.168.1.5:3000).")
            return
        }

        val prefs = DevicePrefs(context)
        val bodyJson = JSONObject().apply {
            put("code", code)
            put("deviceId", prefs.deviceId)
            put("model", Build.MODEL)
            put("androidVersion", Build.VERSION.RELEASE)
            put("appVersion", APP_VERSION)
            put("batteryLevel", batteryLevel)
            put("isCharging", isCharging)
            put("chargingType", chargingType)
        }

        val request = Request.Builder()
            .url("$base/api/pairing/claim")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA))
            .build()

        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                onError("Cannot reach server at $base (${e.message}). Check Wi-Fi and server URL.")
            }

            override fun onResponse(call: Call, response: Response) {
                val raw = response.body?.string().orEmpty()
                val json = try {
                    JSONObject(raw)
                } catch (_: Exception) {
                    JSONObject()
                }
                if (!response.isSuccessful) {
                    onError(json.optString("error", "Pairing failed (${response.code})."))
                    return
                }
                val token = json.optString("deviceToken")
                val devId = json.optString("deviceId", prefs.deviceId)
                val devName = json.optString("deviceName", prefs.deviceName)
                if (token.isBlank()) {
                    onError("Server did not return a device token.")
                    return
                }
                prefs.savePairing(base, token, devId, devName)
                prefs.lastSyncMillis = System.currentTimeMillis()
                prefs.lastBattery = batteryLevel
                prefs.lastCharging = isCharging
                connectWebSocket(context)
                onSuccess(devName, devId)
            }
        })
    }

    private fun postAuthed(
        context: Context,
        path: String,
        body: JSONObject,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) {
            onComplete?.invoke(false)
            return
        }
        val req = Request.Builder()
            .url("$base$path")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Device-Id", prefs.deviceId)
            .addHeader("X-Device-Name", prefs.deviceName)
            .addHeader("X-Device-Model", Build.MODEL)
            .addHeader("X-Android-Version", Build.VERSION.RELEASE)
            .addHeader("X-App-Version", APP_VERSION)
            .post(body.toString().toRequestBody(JSON_MEDIA))
            .build()

        httpClient.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                onComplete?.invoke(false)
            }

            override fun onResponse(call: Call, response: Response) {
                response.close()
                onComplete?.invoke(response.isSuccessful)
            }
        })
    }

    fun syncStatus(
        context: Context,
        online: Boolean,
        batteryLevel: Int,
        isCharging: Boolean,
        chargingType: String,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val body = JSONObject().apply {
            put("online", online)
            put("batteryLevel", batteryLevel)
            put("isCharging", isCharging)
            put("chargingType", chargingType)
            put("model", Build.MODEL)
            put("androidVersion", Build.VERSION.RELEASE)
            put("appVersion", APP_VERSION)
        }
        postAuthed(context, "/api/devices/${prefs.deviceId}/status", body) { ok ->
            if (ok) {
                prefs.lastSyncMillis = System.currentTimeMillis()
                prefs.lastBattery = batteryLevel
                prefs.lastCharging = isCharging
            }
            onComplete?.invoke(ok)
        }
    }

    fun pushLocationLive(
        context: Context,
        lat: Double,
        lng: Double,
        accuracy: Float,
        speed: Float,
        bearing: Float?,
        heading: Float?,
        timestampMillis: Long
    ): Boolean {
        val wsPayload = JSONObject().apply {
            put("type", "location_update")
            put("lat", lat)
            put("lng", lng)
            put("accuracy", accuracy.toDouble())
            put("speed", speed.toDouble())
            if (bearing != null) put("bearing", bearing.toDouble())
            if (heading != null) put("heading", heading.toDouble())
            put("timestamp", timestampMillis)
        }
        val sent = sendWsJson(wsPayload)
        if (sent) {
            DevicePrefs(context).lastLocationMillis = timestampMillis
        }
        return sent
    }

    fun syncLocation(
        context: Context,
        lat: Double,
        lng: Double,
        accuracy: Float,
        speed: Float,
        timestampMillis: Long,
        bearing: Float? = null,
        heading: Float? = null,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val body = JSONObject().apply {
            put("lat", lat)
            put("lng", lng)
            put("accuracy", accuracy.toDouble())
            put("speed", speed.toDouble())
            if (bearing != null) put("bearing", bearing.toDouble())
            if (heading != null) put("heading", heading.toDouble())
            put("locationTimestamp", timestampMillis)
        }
        postAuthed(context, "/api/devices/${prefs.deviceId}/location", body) { ok ->
            if (ok) prefs.lastLocationMillis = timestampMillis
            onComplete?.invoke(ok)
        }
    }

    fun saveNotification(
        context: Context,
        packageName: String,
        appName: String,
        title: String,
        text: String,
        timestamp: Long,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        // Instant path: send directly over active WebSocket (sub-second delivery!)
        val wsPayload = JSONObject().apply {
            put("type", "notification_live")
            put("packageName", packageName)
            put("appName", appName)
            put("title", title)
            put("text", text)
            put("timestamp", timestamp)
        }
        if (sendWsJson(wsPayload)) {
            onComplete?.invoke(true)
            return
        }
        // Fallback: HTTP POST when WS is reconnecting
        val prefs = DevicePrefs(context)
        val body = JSONObject().apply {
            put("packageName", packageName)
            put("appName", appName)
            put("title", title)
            put("text", text)
            put("timestamp", timestamp)
        }
        postAuthed(context, "/api/devices/${prefs.deviceId}/notifications", body, onComplete)
    }

    fun pushCallAlertLive(context: Context, title: String, message: String) {
        val ts = System.currentTimeMillis()
        val wsPayload = JSONObject().apply {
            put("type", "call_alert_live")
            put("title", title)
            put("message", message)
            put("timestamp", ts)
        }
        if (!sendWsJson(wsPayload)) {
            writeAlert(context, "new_call", title, message)
        }
    }

    fun pushCallLogLive(entry: CallLogHelper.CallEntry) {
        val wsPayload = JSONObject().apply {
            put("type", "call_log_live")
            put(
                "call",
                JSONObject().apply {
                    put("id", entry.id)
                    put("name", entry.name)
                    put("number", entry.number)
                    put("callType", entry.callType)
                    put("durationSec", entry.durationSec)
                    put("timestamp", entry.timestamp)
                }
            )
        }
        sendWsJson(wsPayload)
    }

    fun syncAppUsage(
        context: Context,
        report: UsageStatsHelper.DailyUsageReport,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        prefs.lastUsageDate = report.dateKey
        prefs.lastDailyUsageMinutes = report.totalMinutes

        val appsArr = JSONArray()
        for (a in report.apps) {
            appsArr.put(
                JSONObject().apply {
                    put("packageName", a.packageName)
                    put("appName", a.appName)
                    put("durationMillis", a.durationMillis)
                    put("durationMinutes", a.durationMinutes)
                }
            )
        }
        val body = JSONObject().apply {
            put("date", report.dateKey)
            put("totalMinutes", report.totalMinutes)
            put("totalMillis", report.totalMillis)
            put("apps", appsArr)
        }
        postAuthed(context, "/api/devices/${prefs.deviceId}/app-usage/${report.dateKey}", body) { ok ->
            if (ok) prefs.lastUsageSyncMillis = System.currentTimeMillis()
            onComplete?.invoke(ok)
        }
    }

    fun syncInstalledApps(
        context: Context,
        apps: List<InstalledAppsHelper.InstalledApp>,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (apps.isEmpty()) {
            onComplete?.invoke(false)
            return
        }
        val prefs = DevicePrefs(context)
        val arr = JSONArray()
        for (a in apps) {
            arr.put(
                JSONObject().apply {
                    put("packageName", a.packageName)
                    put("appName", a.appName)
                    put("isSystem", a.isSystem)
                }
            )
        }
        val body = JSONObject().put("apps", arr)
        postAuthed(context, "/api/devices/${prefs.deviceId}/installed-apps", body, onComplete)
    }

    fun writeAlert(
        context: Context,
        type: String,
        title: String,
        message: String,
        geofenceId: String? = null,
        geofenceName: String? = null,
        lat: Double? = null,
        lng: Double? = null,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val body = JSONObject().apply {
            put("type", type)
            put("title", title)
            put("message", message)
            put("timestamp", System.currentTimeMillis())
            if (geofenceId != null) put("geofenceId", geofenceId)
            if (geofenceName != null) put("geofenceName", geofenceName)
            if (lat != null) put("lat", lat)
            if (lng != null) put("lng", lng)
        }
        postAuthed(context, "/api/devices/${prefs.deviceId}/alerts", body, onComplete)
    }

    fun fetchControls(context: Context, onResult: (DeviceControls) -> Unit) {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken ?: return
        if (!prefs.isPaired || prefs.serverUrl.isBlank()) return
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/devices/${prefs.deviceId}/controls")
            .addHeader("Authorization", "Bearer $token")
            .get()
            .build()
        httpClient.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) {
                val raw = response.body?.string().orEmpty()
                if (!response.isSuccessful) return
                val obj = try {
                    JSONObject(raw).optJSONObject("controls")
                } catch (_: Exception) {
                    null
                } ?: return
                val parsed = parseControls(obj)
                val prefsLocal = DevicePrefs(context)
                prefsLocal.cachedBlockedApps = parsed.blockedApps
                prefsLocal.cachedIsLocked = parsed.isLocked
                prefsLocal.cachedLockMessage = parsed.lockMessage
                prefsLocal.cachedDailyLimitMinutes = parsed.dailyLimitMinutes
                onResult(parsed)
            }
        })
    }

    fun fetchGeofences(context: Context, onResult: (List<GeofenceManager.GeofenceZone>) -> Unit) {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken ?: return
        if (!prefs.isPaired || prefs.serverUrl.isBlank()) return
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/devices/${prefs.deviceId}/geofences")
            .addHeader("Authorization", "Bearer $token")
            .get()
            .build()
        httpClient.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) {
                val raw = response.body?.string().orEmpty()
                if (!response.isSuccessful) return
                val arr = try {
                    JSONObject(raw).optJSONArray("geofences")
                } catch (_: Exception) {
                    null
                } ?: return
                onResult(parseGeofences(arr))
            }
        })
    }

    // -----------------------------------------------------------------------
    // v6.0: Call Logs, SMS, Contacts & Remote Gallery Sync
    // -----------------------------------------------------------------------

    fun syncCallLogs(
        context: Context,
        logs: List<CallLogHelper.CallEntry>,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (logs.isEmpty()) {
            onComplete?.invoke(false)
            return
        }
        // Upload sequentially in chunks of 200 so full call history syncs with zero payload limits
        val chunks = logs.chunked(200)
        val path = "/api/devices/${DevicePrefs(context).deviceId}/call-logs"
        var allOk = true

        fun sendNext(index: Int) {
            if (index >= chunks.size) {
                onComplete?.invoke(allOk)
                return
            }
            val arr = JSONArray()
            for (l in chunks[index]) {
                arr.put(
                    JSONObject().apply {
                        put("id", l.id)
                        put("name", l.name)
                        put("number", l.number)
                        put("callType", l.callType)
                        put("durationSec", l.durationSec)
                        put("timestamp", l.timestamp)
                    }
                )
            }
            postAuthed(context, path, JSONObject().put("callLogs", arr)) { ok ->
                if (!ok) allOk = false
                sendNext(index + 1)
            }
        }
        sendNext(0)
    }

    fun syncSms(
        context: Context,
        messages: List<SmsHelper.SmsEntry>,
        realtime: Boolean = false,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (messages.isEmpty()) {
            onComplete?.invoke(false)
            return
        }
        // Upload sequentially in chunks of 200 so full SMS history syncs with zero payload limits
        val chunks = messages.chunked(200)
        val path = "/api/devices/${DevicePrefs(context).deviceId}/sms"
        var allOk = true

        fun sendNext(index: Int) {
            if (index >= chunks.size) {
                onComplete?.invoke(allOk)
                return
            }
            val arr = JSONArray()
            for (m in chunks[index]) {
                arr.put(
                    JSONObject().apply {
                        put("id", m.id)
                        put("address", m.address)
                        put("contactName", m.contactName)
                        put("body", m.body)
                        put("smsType", m.smsType)
                        put("timestamp", m.timestamp)
                    }
                )
            }
            val body = JSONObject().apply {
                put("messages", arr)
                put("realtime", realtime && index == 0)
            }
            postAuthed(context, path, body) { ok ->
                if (!ok) allOk = false
                sendNext(index + 1)
            }
        }
        sendNext(0)
    }

    fun syncContacts(
        context: Context,
        contacts: List<ContactsHelper.ContactEntry>,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (contacts.isEmpty()) {
            onComplete?.invoke(false)
            return
        }
        // Upload in chunks of 400 so huge contact lists never hit payload limits
        val chunks = contacts.chunked(400)
        val path = "/api/devices/${DevicePrefs(context).deviceId}/contacts"
        var remaining = chunks.size
        var allOk = true
        for (chunk in chunks) {
            val arr = JSONArray()
            for (c in chunk) {
                val phonesArr = JSONArray()
                for (p in c.phones) phonesArr.put(p)
                arr.put(
                    JSONObject().apply {
                        put("id", c.id)
                        put("name", c.name)
                        put("phones", phonesArr)
                    }
                )
            }
            postAuthed(context, path, JSONObject().put("contacts", arr)) { ok ->
                if (!ok) allOk = false
                remaining -= 1
                if (remaining == 0) onComplete?.invoke(allOk)
            }
        }
    }

    fun uploadCallRecordingBlocking(
        context: Context,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
        recordedAt: Long,
        durationSec: Int,
        phoneHint: String
    ): Boolean {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) return false
        val req = Request.Builder()
            .url("$base/api/devices/${prefs.deviceId}/call-recordings")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Device-Id", prefs.deviceId)
            .addHeader("X-Device-Name", prefs.deviceName)
            .addHeader("X-Device-Model", Build.MODEL)
            .addHeader("X-Android-Version", Build.VERSION.RELEASE)
            .addHeader("X-App-Version", APP_VERSION)
            .addHeader("X-File-Name", fileName)
            .addHeader("X-Recorded-At", recordedAt.toString())
            .addHeader("X-Duration-Sec", durationSec.toString())
            .addHeader("X-Phone-Hint", phoneHint)
            .post(bytes.toRequestBody(mimeType.toMediaType()))
            .build()

        return try {
            uploadClient.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    fun uploadCallRecording(
        context: Context,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
        recordedAt: Long,
        durationSec: Int,
        phoneHint: String,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) {
            onComplete?.invoke(false)
            return
        }
        val req = Request.Builder()
            .url("$base/api/devices/${prefs.deviceId}/call-recordings")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-File-Name", fileName)
            .addHeader("X-Recorded-At", recordedAt.toString())
            .addHeader("X-Duration-Sec", durationSec.toString())
            .addHeader("X-Phone-Hint", phoneHint)
            .post(bytes.toRequestBody(mimeType.toMediaType()))
            .build()

        uploadClient.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                onComplete?.invoke(false)
            }

            override fun onResponse(call: Call, response: Response) {
                response.close()
                onComplete?.invoke(response.isSuccessful)
            }
        })
    }

    fun uploadSnapshot(
        context: Context,
        camera: String,
        imageB64: String,
        sizeBytes: Int,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val ts = System.currentTimeMillis()
        // Instant WS delivery so 10-second snapshots appear live in <1s without waiting for Stop!
        val wsPayload = JSONObject().apply {
            put("type", "snapshot_upload")
            put("camera", camera)
            put("mimeType", "image/jpeg")
            put("sizeBytes", sizeBytes)
            put("imageB64", imageB64)
            put("timestamp", ts)
        }
        if (sendWsJson(wsPayload)) {
            onComplete?.invoke(true)
            return
        }
        val body = JSONObject().apply {
            put("camera", camera)
            put("mimeType", "image/jpeg")
            put("sizeBytes", sizeBytes)
            put("imageB64", imageB64)
            put("timestamp", ts)
        }
        postAuthed(context, "/api/devices/${DevicePrefs(context).deviceId}/snapshots", body, onComplete)
    }

    fun syncGalleryBatchBlocking(
        context: Context,
        items: List<GalleryHelper.GalleryItem>
    ): Boolean {
        if (items.isEmpty()) return false
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) return false

        val arr = JSONArray()
        for (item in items) {
            arr.put(
                JSONObject().apply {
                    put("mediaId", item.mediaId)
                    put("name", item.name)
                    put("mediaType", item.mediaType)
                    put("mimeType", item.mimeType)
                    put("sizeBytes", item.sizeBytes)
                    put("dateTaken", item.dateTaken)
                    put("width", item.width)
                    put("height", item.height)
                    if (item.thumbnailB64 != null) put("thumbnailB64", item.thumbnailB64)
                }
            )
        }
        val body = JSONObject().put("items", arr)
        val req = Request.Builder()
            .url("$base/api/devices/${prefs.deviceId}/gallery")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Device-Id", prefs.deviceId)
            .addHeader("X-Device-Name", prefs.deviceName)
            .addHeader("X-Device-Model", Build.MODEL)
            .addHeader("X-Android-Version", Build.VERSION.RELEASE)
            .addHeader("X-App-Version", APP_VERSION)
            .post(body.toString().toRequestBody(JSON_MEDIA))
            .build()

        return try {
            uploadClient.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    fun syncGallery(
        context: Context,
        items: List<GalleryHelper.GalleryItem>,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (items.isEmpty()) {
            onComplete?.invoke(false)
            return
        }
        val chunks = items.chunked(15)
        val path = "/api/devices/${DevicePrefs(context).deviceId}/gallery"
        var allOk = true

        fun sendNext(index: Int) {
            if (index >= chunks.size) {
                onComplete?.invoke(allOk)
                return
            }
            val arr = JSONArray()
            for (item in chunks[index]) {
                arr.put(
                    JSONObject().apply {
                        put("mediaId", item.mediaId)
                        put("name", item.name)
                        put("mediaType", item.mediaType)
                        put("mimeType", item.mimeType)
                        put("sizeBytes", item.sizeBytes)
                        put("dateTaken", item.dateTaken)
                        put("width", item.width)
                        put("height", item.height)
                        if (item.thumbnailB64 != null) put("thumbnailB64", item.thumbnailB64)
                    }
                )
            }
            postAuthed(context, path, JSONObject().put("items", arr)) { ok ->
                if (!ok) allOk = false
                sendNext(index + 1)
            }
        }
        sendNext(0)
    }

    fun pushMediaActionResult(action: String, mediaId: String, ok: Boolean, message: String) {
        val wsPayload = JSONObject().apply {
            put("type", "media_action_result")
            put("action", action)
            put("mediaId", mediaId)
            put("ok", ok)
            put("message", message)
            put("timestamp", System.currentTimeMillis())
        }
        sendWsJson(wsPayload)
    }

    fun pushStreamAck(type: String, action: String, mode: String?, message: String) {
        val wsPayload = JSONObject().apply {
            put("type", type)
            put("action", action)
            put("mode", mode ?: JSONObject.NULL)
            put("message", message)
            put("timestamp", System.currentTimeMillis())
        }
        sendWsJson(wsPayload)
    }

    fun uploadVideoClipBlocking(
        context: Context,
        camera: String,
        durationSec: Int,
        bytes: ByteArray,
        timestamp: Long
    ): Boolean {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) return false
        val req = Request.Builder()
            .url("$base/api/devices/${prefs.deviceId}/video-clips")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Device-Id", prefs.deviceId)
            .addHeader("X-Device-Name", prefs.deviceName)
            .addHeader("X-Device-Model", Build.MODEL)
            .addHeader("X-Android-Version", Build.VERSION.RELEASE)
            .addHeader("X-App-Version", APP_VERSION)
            .addHeader("X-Camera", camera)
            .addHeader("X-Duration-Sec", durationSec.toString())
            .addHeader("X-Timestamp", timestamp.toString())
            .post(bytes.toRequestBody("video/mp4".toMediaType()))
            .build()

        return try {
            uploadClient.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    fun uploadFullMedia(
        context: Context,
        mediaId: String,
        mimeType: String,
        bytes: ByteArray,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        val prefs = DevicePrefs(context)
        val token = prefs.deviceToken
        val base = prefs.serverUrl
        if (!prefs.isPaired || token.isNullOrBlank() || base.isBlank()) {
            onComplete?.invoke(false)
            return
        }
        val mediaType = mimeType.toMediaType()
        val req = Request.Builder()
            .url("$base/api/devices/${prefs.deviceId}/gallery/${URLEncoder.encode(mediaId, "UTF-8")}/full")
            .addHeader("Authorization", "Bearer $token")
            .post(bytes.toRequestBody(mediaType))
            .build()

        uploadClient.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                onComplete?.invoke(false)
            }

            override fun onResponse(call: Call, response: Response) {
                response.close()
                onComplete?.invoke(response.isSuccessful)
            }
        })
    }
}
