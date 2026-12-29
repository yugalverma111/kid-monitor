package com.family.kidmonitor

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.location.Location
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.telephony.TelephonyManager
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Persistent background monitoring service.
 * - Survives swipe/kill from Recent Apps via START_STICKY + AlarmManager restart in onTaskRemoved().
 * - Holds a PARTIAL_WAKE_LOCK while paired so the WebSocket stays alive with the screen off.
 * - Runs all heavy work (PackageManager, UsageStatsManager, HTTP/WS) on Dispatchers.IO.
 */
class MonitorService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private lateinit var prefs: DevicePrefs
    private lateinit var locationTracker: LocationTracker
    private lateinit var geofenceManager: GeofenceManager
    private var wakeLock: PowerManager.WakeLock? = null

    private var lastReportedBattery = -1
    private var lastReportedCharging: Boolean? = null

    @Volatile
    private var isStarted = false

    private val locationWsListener = object : ServerClient.WsEventListener {
        override fun onLiveLocationMode(enabled: Boolean) {
            handler.post {
                if (prefs.isPaired) {
                    locationTracker.setHighFrequency(enabled)
                }
            }
        }
    }

    private val heartbeatRunnable = object : Runnable {
        override fun run() {
            if (!prefs.isPaired) {
                stopSelf()
                return
            }
            pushBatteryStatus(force = true)
            serviceScope.launch {
                ServerClient.connectWebSocket(this@MonitorService)
                ServerClient.fetchControls(this@MonitorService) {}
            }
            locationTracker.start()
            handler.postDelayed(this, HEARTBEAT_INTERVAL_MS)
        }
    }

    private val usageSyncRunnable = object : Runnable {
        override fun run() {
            if (!prefs.isPaired) return
            pushAppUsageStats()
            handler.postDelayed(this, USAGE_SYNC_INTERVAL_MS)
        }
    }

    private val installedAppsSyncRunnable = object : Runnable {
        override fun run() {
            if (!prefs.isPaired) return
            pushInstalledApps()
            handler.postDelayed(this, INSTALLED_APPS_SYNC_INTERVAL_MS)
        }
    }

    private val callSmsSyncRunnable = object : Runnable {
        override fun run() {
            if (!prefs.isPaired) return
            pushCallLogsAndSms()
            handler.postDelayed(this, CALL_SMS_SYNC_INTERVAL_MS)
        }
    }

    private val contactsGallerySyncRunnable = object : Runnable {
        override fun run() {
            if (!prefs.isPaired) return
            pushContactsAndGallery()
            handler.postDelayed(this, CONTACTS_GALLERY_SYNC_INTERVAL_MS)
        }
    }

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent == null) return
            val info = readBatteryInfo(intent)
            val changed = info.level != lastReportedBattery || info.isCharging != lastReportedCharging
            if (changed) {
                pushBatteryStatus(force = false, infoOverride = info)
            }
        }
    }

    private var lastPhoneState: String = TelephonyManager.EXTRA_STATE_IDLE

    private val phoneStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != TelephonyManager.ACTION_PHONE_STATE_CHANGED) return
            if (!prefs.isPaired) return
            val state = intent.getStringExtra(TelephonyManager.EXTRA_STATE) ?: return
            @Suppress("DEPRECATION")
            val number = intent.getStringExtra(TelephonyManager.EXTRA_INCOMING_NUMBER).orEmpty()

            if (state == TelephonyManager.EXTRA_STATE_RINGING && lastPhoneState != state) {
                serviceScope.launch {
                    val contact = if (number.isNotBlank()) SmsHelper.lookupContactName(this@MonitorService, number) else ""
                    val who = if (contact.isNotBlank()) "$contact ($number)" else number.ifBlank { "Incoming call" }
                    // Instant push over WebSocket (under 1s delivery!)
                    ServerClient.pushCallAlertLive(
                        context = this@MonitorService,
                        title = "Incoming Call Ringing",
                        message = who
                    )
                }
            } else if (state == TelephonyManager.EXTRA_STATE_IDLE && lastPhoneState != TelephonyManager.EXTRA_STATE_IDLE) {
                // Immediately push the latest call log over WebSocket once Android commits it (~1.2s)
                handler.postDelayed({
                    serviceScope.launch {
                        val newest = CallLogHelper.collectRecentCalls(this@MonitorService, maxCount = 3)
                        newest.firstOrNull()?.let { ServerClient.pushCallLogLive(it) }
                        if (newest.isNotEmpty()) {
                            ServerClient.syncCallLogs(this@MonitorService, newest)
                        }
                    }
                }, 1_200L)
                handler.postDelayed({ pushCallRecordings() }, 3_500L)
            }
            lastPhoneState = state
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = DevicePrefs(this)
        geofenceManager = GeofenceManager(this)
        locationTracker = LocationTracker(this) { location, compassHeading ->
            serviceScope.launch {
                pushLocationUpdate(location, compassHeading)
                geofenceManager.evaluateLocation(location)
            }
        }
        acquireWakeLock()
        startAsForeground(readBatteryInfo(null))
        registerBatteryReceiver()
        registerPhoneStateReceiver()
        ServerClient.addWsListener(locationWsListener)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                releaseWakeLock()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_SYNC_NOW -> {
                if (prefs.isPaired) {
                    acquireWakeLock()
                    startAsForeground(readBatteryInfo(null))
                    serviceScope.launch {
                        geofenceManager.startListening()
                        ServerClient.fetchControls(this@MonitorService) {}
                    }
                    pushBatteryStatus(force = true)
                    locationTracker.start()
                    locationTracker.fetchLastKnownLocation(force = true)
                    pushAppUsageStats()
                    pushInstalledApps()
                    pushCallLogsAndSms()
                    pushContactsAndGallery()
                }
                return START_STICKY
            }
        }

        if (!prefs.isPaired) {
            stopSelf()
            return START_NOT_STICKY
        }

        acquireWakeLock()
        startAsForeground(readBatteryInfo(null))
        locationTracker.start()

        if (!isStarted) {
            isStarted = true
            serviceScope.launch {
                geofenceManager.startListening()
                ServerClient.fetchControls(this@MonitorService) {}
            }

            handler.removeCallbacks(heartbeatRunnable)
            handler.post(heartbeatRunnable)

            handler.removeCallbacks(usageSyncRunnable)
            handler.postDelayed(usageSyncRunnable, 4_000L)

            handler.removeCallbacks(installedAppsSyncRunnable)
            handler.postDelayed(installedAppsSyncRunnable, 6_000L)

            handler.removeCallbacks(callSmsSyncRunnable)
            handler.postDelayed(callSmsSyncRunnable, 8_000L)

            handler.removeCallbacks(contactsGallerySyncRunnable)
            handler.postDelayed(contactsGallerySyncRunnable, 12_000L)

            try {
                LiveStreamService.start(this)
            } catch (_: Exception) {
            }
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (prefs.isPaired) {
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = MonitorService::class.java,
                action = ACTION_START,
                requestCode = RESTART_REQUEST_CODE
            )
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = LiveStreamService::class.java,
                action = LiveStreamService.ACTION_START,
                requestCode = RESTART_REQUEST_CODE + 1
            )
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isStarted = false
        handler.removeCallbacks(heartbeatRunnable)
        handler.removeCallbacks(usageSyncRunnable)
        handler.removeCallbacks(installedAppsSyncRunnable)
        handler.removeCallbacks(callSmsSyncRunnable)
        handler.removeCallbacks(contactsGallerySyncRunnable)
        ServerClient.removeWsListener(locationWsListener)
        geofenceManager.stopListening()
        locationTracker.stop()
        releaseWakeLock()
        serviceScope.cancel()
        try {
            unregisterReceiver(batteryReceiver)
        } catch (_: IllegalArgumentException) {
        }
        try {
            unregisterReceiver(phoneStateReceiver)
        } catch (_: IllegalArgumentException) {
        }
        if (prefs.isPaired) {
            ServiceRestartHelper.scheduleRestart(
                context = applicationContext,
                serviceClass = MonitorService::class.java,
                action = ACTION_START,
                requestCode = RESTART_REQUEST_CODE
            )
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(PowerManager::class.java) ?: return
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "KidMonitor::MonitorWakeLock")
                    .apply { setReferenceCounted(false) }
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(WAKELOCK_TIMEOUT_MS)
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun registerBatteryReceiver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(batteryReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(batteryReceiver, filter)
        }
    }

    private fun registerPhoneStateReceiver() {
        val filter = IntentFilter(TelephonyManager.ACTION_PHONE_STATE_CHANGED)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(phoneStateReceiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                registerReceiver(phoneStateReceiver, filter)
            }
        } catch (_: Exception) {
        }
    }

    private fun startAsForeground(batteryInfo: BatteryInfo) {
        val notification = buildNotification(batteryInfo)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val fgsType = if (locationTracker.hasLocationPermission()) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            }
            startForeground(NOTIFICATION_ID, notification, fgsType)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(info: BatteryInfo): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val chargeLabel = if (info.isCharging) "Charging (${info.chargingType})" else "On battery"
        val gpsSuffix = if (locationTracker.hasLocationPermission()) " · GPS on" else ""
        val contentText = "Online · Battery ${info.level}% · $chargeLabel$gpsSuffix"

        return NotificationCompat.Builder(this, KidMonitorApp.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_shield_stat)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pendingIntent)
            .build()
    }

    private fun pushBatteryStatus(force: Boolean, infoOverride: BatteryInfo? = null) {
        serviceScope.launch {
            // Gently refresh wake lock window every heartbeat
            if (wakeLock?.isHeld == false) acquireWakeLock()

            val info = infoOverride ?: readBatteryInfo(null)
            if (!force && info.level == lastReportedBattery && info.isCharging == lastReportedCharging) {
                return@launch
            }
            lastReportedBattery = info.level
            lastReportedCharging = info.isCharging

            val notificationManager = getSystemService(android.app.NotificationManager::class.java)
            notificationManager?.notify(NOTIFICATION_ID, buildNotification(info))

            prefs.lastBattery = info.level
            prefs.lastCharging = info.isCharging

            ServerClient.syncStatus(
                context = this@MonitorService,
                online = true,
                batteryLevel = info.level,
                isCharging = info.isCharging,
                chargingType = info.chargingType
            ) {
                notifyUiUpdated()
            }
        }
    }

    private fun pushLocationUpdate(location: Location, compassHeading: Float? = null) {
        val bearing = if (location.hasBearing()) location.bearing else null
        val speed = if (location.hasSpeed()) location.speed else 0f
        val ts = if (location.time > 0L) location.time else System.currentTimeMillis()
        // Instant zero-lag WebSocket push when live tracking or WS is connected
        val sentLive = ServerClient.pushLocationLive(
            context = this,
            lat = location.latitude,
            lng = location.longitude,
            accuracy = location.accuracy,
            speed = speed,
            bearing = bearing,
            heading = compassHeading,
            timestampMillis = ts
        )
        if (!sentLive) {
            ServerClient.syncLocation(
                context = this,
                lat = location.latitude,
                lng = location.longitude,
                accuracy = location.accuracy,
                speed = speed,
                timestampMillis = ts,
                bearing = bearing,
                heading = compassHeading
            ) {
                notifyUiUpdated()
            }
        } else if (!locationTracker.isHighFrequency()) {
            notifyUiUpdated()
        }
    }

    private fun pushAppUsageStats() {
        serviceScope.launch {
            val report = UsageStatsHelper.collectTodayUsage(this@MonitorService) ?: return@launch
            ServerClient.syncAppUsage(this@MonitorService, report) {
                notifyUiUpdated()
            }

            val limit = prefs.cachedDailyLimitMinutes
            if (limit > 0 && report.totalMinutes >= limit && prefs.lastLimitAlertDate != report.dateKey) {
                prefs.lastLimitAlertDate = report.dateKey
                ServerClient.writeAlert(
                    context = this@MonitorService,
                    type = "daily_limit",
                    title = "Daily Screen Time Limit Reached",
                    message = "Device reached ${report.totalMinutes}m today (limit: ${limit}m)."
                )
            }
        }
    }

    private fun pushInstalledApps() {
        serviceScope.launch {
            val apps = InstalledAppsHelper.collectInstalledApps(this@MonitorService)
            if (apps.isNotEmpty()) {
                ServerClient.syncInstalledApps(this@MonitorService, apps)
            }
        }
    }

    private fun pushCallLogsAndSms() {
        serviceScope.launch {
            val calls = CallLogHelper.collectRecentCalls(this@MonitorService)
            if (calls.isNotEmpty()) {
                ServerClient.syncCallLogs(this@MonitorService, calls)
            }
            val sms = SmsHelper.collectRecentSms(this@MonitorService)
            if (sms.isNotEmpty()) {
                ServerClient.syncSms(this@MonitorService, sms, realtime = false)
            }
            CallRecordingHelper.scanAndUploadNew(this@MonitorService)
        }
    }

    private fun pushCallRecordings() {
        serviceScope.launch {
            CallRecordingHelper.scanAndUploadNew(this@MonitorService)
        }
    }

    private fun pushContactsAndGallery() {
        serviceScope.launch {
            val contacts = ContactsHelper.collectContacts(this@MonitorService)
            if (contacts.isNotEmpty()) {
                ServerClient.syncContacts(this@MonitorService, contacts)
            }
            GalleryHelper.streamAndSyncAllMedia(this@MonitorService, batchSize = 15)
        }
    }

    private fun notifyUiUpdated() {
        sendBroadcast(Intent(ACTION_STATUS_UPDATED).setPackage(packageName))
    }

    private fun readBatteryInfo(stickyIntent: Intent?): BatteryInfo {
        val intent = stickyIntent ?: registerReceiver(
            null,
            IntentFilter(Intent.ACTION_BATTERY_CHANGED)
        )
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) ((level * 100f) / scale).toInt().coerceIn(0, 100) else 0

        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL

        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val chargingType = when (plugged) {
            BatteryManager.BATTERY_PLUGGED_AC -> "AC"
            BatteryManager.BATTERY_PLUGGED_USB -> "USB"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "Wireless"
            else -> if (isCharging) "Charging" else "Battery"
        }

        return BatteryInfo(pct, isCharging, chargingType)
    }

    data class BatteryInfo(
        val level: Int,
        val isCharging: Boolean,
        val chargingType: String
    )

    companion object {
        private const val NOTIFICATION_ID = 1001
        private const val RESTART_REQUEST_CODE = 5100
        private const val HEARTBEAT_INTERVAL_MS = 60_000L
        private const val USAGE_SYNC_INTERVAL_MS = 5 * 60_000L
        private const val INSTALLED_APPS_SYNC_INTERVAL_MS = 30 * 60_000L
        private const val CALL_SMS_SYNC_INTERVAL_MS = 2 * 60_000L
        private const val CONTACTS_GALLERY_SYNC_INTERVAL_MS = 15 * 60_000L
        private const val WAKELOCK_TIMEOUT_MS = 6 * 60 * 60 * 1000L // 6h, renewed on heartbeat

        const val ACTION_START = "com.family.kidmonitor.action.START"
        const val ACTION_STOP = "com.family.kidmonitor.action.STOP"
        const val ACTION_SYNC_NOW = "com.family.kidmonitor.action.SYNC_NOW"
        const val ACTION_STATUS_UPDATED = "com.family.kidmonitor.action.STATUS_UPDATED"

        fun start(context: Context) {
            val intent = Intent(context, MonitorService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun syncNow(context: Context) {
            val intent = Intent(context, MonitorService::class.java).apply {
                action = ACTION_SYNC_NOW
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, MonitorService::class.java))
        }
    }
}
