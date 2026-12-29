package com.family.kidmonitor

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: DevicePrefs

    private lateinit var tvDeviceSubtitle: TextView
    private lateinit var tvStatusBadge: TextView
    private lateinit var layoutOnboarding: LinearLayout
    private lateinit var layoutPaired: LinearLayout
    private lateinit var tvOnboardingSubtitle: TextView
    private lateinit var tvServerUrlLabel: TextView
    private lateinit var etServerUrl: EditText
    private lateinit var etPairingCode: EditText
    private lateinit var tvPairError: TextView
    private lateinit var btnPair: Button
    private lateinit var tvPairedDeviceInfo: TextView
    private lateinit var tvBattery: TextView
    private lateinit var tvCharging: TextView
    private lateinit var tvLastSync: TextView
    private lateinit var tvPhase2Summary: TextView
    private lateinit var btnSyncNow: Button
    private lateinit var btnUnpair: Button
    private lateinit var btnNotifPerm: Button
    private lateinit var btnLocationFg: Button
    private lateinit var btnLocationBg: Button
    private lateinit var btnNotifAccess: Button
    private lateinit var btnUsageAccess: Button
    private lateinit var btnAccessibility: Button
    private lateinit var btnCameraPerm: Button
    private lateinit var btnMicPerm: Button
    private lateinit var btnScreenPerm: Button
    private lateinit var btnRevokeScreen: Button
    private lateinit var btnCallLogPerm: Button
    private lateinit var btnPhoneStatePerm: Button
    private lateinit var btnRecordingsPerm: Button
    private lateinit var btnSmsPerm: Button
    private lateinit var btnContactsPerm: Button
    private lateinit var btnGalleryPerm: Button
    private lateinit var btnAllFilesPerm: Button
    private lateinit var btnBatteryOpt: Button

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        updatePermissionButtons()
        if (granted) {
            Toast.makeText(this, "Notifications enabled", Toast.LENGTH_SHORT).show()
            if (prefs.isPaired) MonitorService.start(this)
        }
    }

    private val fgLocationLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        updatePermissionButtons()
        val granted = results[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            results[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        if (granted) {
            Toast.makeText(this, "Location granted! Now allow all the time.", Toast.LENGTH_SHORT).show()
            if (prefs.isPaired) MonitorService.start(this)
        }
    }

    private val bgLocationLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        updatePermissionButtons()
        if (granted) {
            Toast.makeText(this, "Background location enabled", Toast.LENGTH_SHORT).show()
            if (prefs.isPaired) MonitorService.start(this)
        } else {
            Toast.makeText(
                this,
                "In Settings → Permissions → Location, pick 'Allow all the time'.",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        updatePermissionButtons()
        if (granted) Toast.makeText(this, "Camera permission granted", Toast.LENGTH_SHORT).show()
    }

    private val micPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        updatePermissionButtons()
        if (granted) Toast.makeText(this, "Microphone permission granted", Toast.LENGTH_SHORT).show()
    }

    private val screenCaptureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == RESULT_OK && result.data != null) {
            MediaProjectionHolder.setToken(result.resultCode, result.data)
            LiveStreamService.notifyScreenAuthorized(this)
            Toast.makeText(this, "Screen sharing authorized for this session!", Toast.LENGTH_SHORT).show()
        } else {
            LiveStreamService.notifyScreenDenied(this)
            Toast.makeText(this, "Screen sharing authorization cancelled.", Toast.LENGTH_SHORT).show()
        }
        updatePermissionButtons()
    }

    private val multiPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        updatePermissionButtons()
        if (prefs.isPaired) {
            MonitorService.syncNow(this)
        }
    }

    private val statusUpdateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            renderState()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        prefs = DevicePrefs(this)
        bindViews()
        setupListeners()
        configureServerUrlField()
        renderState()

        if (prefs.isPaired) {
            ensureServiceRunning()
        } else {
            maybeRequestNotificationPermission()
        }
        maybeHandleScreenPromptIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        maybeHandleScreenPromptIntent(intent)
    }

    private fun maybeHandleScreenPromptIntent(incoming: Intent?) {
        if (incoming?.getBooleanExtra(EXTRA_REQUEST_SCREEN_PERMISSION, false) != true) return
        incoming.removeExtra(EXTRA_REQUEST_SCREEN_PERMISSION)
        if (MediaProjectionHolder.hasToken()) {
            LiveStreamService.notifyScreenAuthorized(this)
            return
        }
        val mpm = getSystemService(MediaProjectionManager::class.java)
        if (mpm != null) {
            screenCaptureLauncher.launch(mpm.createScreenCaptureIntent())
        }
    }

    override fun onResume() {
        super.onResume()
        val filter = IntentFilter(MonitorService.ACTION_STATUS_UPDATED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(statusUpdateReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(statusUpdateReceiver, filter)
        }
        if (prefs.isPaired && !ServerClient.isWsConnected()) {
            MonitorService.start(this)
        }
        renderState()
    }

    override fun onPause() {
        try {
            unregisterReceiver(statusUpdateReceiver)
        } catch (_: IllegalArgumentException) {
        }
        super.onPause()
    }

    private fun bindViews() {
        tvDeviceSubtitle = findViewById(R.id.tvDeviceSubtitle)
        tvStatusBadge = findViewById(R.id.tvStatusBadge)
        layoutOnboarding = findViewById(R.id.layoutOnboarding)
        layoutPaired = findViewById(R.id.layoutPaired)
        tvOnboardingSubtitle = findViewById(R.id.tvOnboardingSubtitle)
        tvServerUrlLabel = findViewById(R.id.tvServerUrlLabel)
        etServerUrl = findViewById(R.id.etServerUrl)
        etPairingCode = findViewById(R.id.etPairingCode)
        tvPairError = findViewById(R.id.tvPairError)
        btnPair = findViewById(R.id.btnPair)
        tvPairedDeviceInfo = findViewById(R.id.tvPairedDeviceInfo)
        tvBattery = findViewById(R.id.tvBattery)
        tvCharging = findViewById(R.id.tvCharging)
        tvLastSync = findViewById(R.id.tvLastSync)
        tvPhase2Summary = findViewById(R.id.tvPhase2Summary)
        btnSyncNow = findViewById(R.id.btnSyncNow)
        btnUnpair = findViewById(R.id.btnUnpair)
        btnNotifPerm = findViewById(R.id.btnNotifPerm)
        btnLocationFg = findViewById(R.id.btnLocationFg)
        btnLocationBg = findViewById(R.id.btnLocationBg)
        btnNotifAccess = findViewById(R.id.btnNotifAccess)
        btnUsageAccess = findViewById(R.id.btnUsageAccess)
        btnAccessibility = findViewById(R.id.btnAccessibility)
        btnCameraPerm = findViewById(R.id.btnCameraPerm)
        btnMicPerm = findViewById(R.id.btnMicPerm)
        btnScreenPerm = findViewById(R.id.btnScreenPerm)
        btnRevokeScreen = findViewById(R.id.btnRevokeScreen)
        btnCallLogPerm = findViewById(R.id.btnCallLogPerm)
        btnPhoneStatePerm = findViewById(R.id.btnPhoneStatePerm)
        btnRecordingsPerm = findViewById(R.id.btnRecordingsPerm)
        btnSmsPerm = findViewById(R.id.btnSmsPerm)
        btnContactsPerm = findViewById(R.id.btnContactsPerm)
        btnGalleryPerm = findViewById(R.id.btnGalleryPerm)
        btnAllFilesPerm = findViewById(R.id.btnAllFilesPerm)
        btnBatteryOpt = findViewById(R.id.btnBatteryOpt)
    }

    private fun setupListeners() {
        btnPair.setOnClickListener { handlePairClicked() }

        btnSyncNow.setOnClickListener {
            MonitorService.syncNow(this)
            Toast.makeText(this, "Syncing status, GPS, apps & usage…", Toast.LENGTH_SHORT).show()
        }

        btnUnpair.setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle("Unpair this device?")
                .setMessage("Monitoring will stop until you pair again with your MacBook server URL and a new 6-digit code.")
                .setPositiveButton("Unpair") { _, _ ->
                    val (pct, charging, chargeType) = readCurrentBattery()
                    ServerClient.syncStatus(this, false, pct, charging, chargeType)
                    prefs.clearPairing()
                    ServerClient.disconnectWebSocket()
                    MonitorService.stop(this)
                    LiveStreamService.stop(this)
                    MediaProjectionHolder.clear()
                    renderState()
                }
                .setNegativeButton("Cancel", null)
                .show()
        }

        btnNotifPerm.setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        btnLocationFg.setOnClickListener {
            if (!hasForegroundLocationPermission()) {
                fgLocationLauncher.launch(
                    arrayOf(
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                    )
                )
            }
        }

        btnLocationBg.setOnClickListener {
            if (!hasForegroundLocationPermission()) {
                Toast.makeText(this, "Grant 'Allow Location (While Using)' first.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (hasBackgroundLocationPermission()) return@setOnClickListener
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                AlertDialog.Builder(this)
                    .setTitle("Allow Location All the Time")
                    .setMessage("On the next screen, open Permissions → Location and choose 'Allow all the time'.")
                    .setPositiveButton("Open Settings") { _, _ ->
                        startActivity(
                            Intent(
                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.parse("package:$packageName")
                            )
                        )
                    }
                    .setNegativeButton("Cancel", null)
                    .show()
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                bgLocationLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            }
        }

        btnNotifAccess.setOnClickListener {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }

        btnUsageAccess.setOnClickListener {
            startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
        }

        btnAccessibility.setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }

        btnCameraPerm.setOnClickListener {
            if (!hasRuntimePermission(Manifest.permission.CAMERA)) {
                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            }
        }

        btnMicPerm.setOnClickListener {
            if (!hasRuntimePermission(Manifest.permission.RECORD_AUDIO)) {
                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        }

        btnScreenPerm.setOnClickListener {
            val mpm = getSystemService(MediaProjectionManager::class.java)
            if (mpm != null) {
                screenCaptureLauncher.launch(mpm.createScreenCaptureIntent())
            }
        }

        btnRevokeScreen.setOnClickListener {
            LiveStreamService.revokeScreenSharing(this)
            MediaProjectionHolder.clear()
            Toast.makeText(this, "Screen sharing revoked.", Toast.LENGTH_SHORT).show()
            updatePermissionButtons()
        }

        btnCallLogPerm.setOnClickListener {
            if (!CallLogHelper.hasPermission(this)) {
                multiPermLauncher.launch(arrayOf(Manifest.permission.READ_CALL_LOG))
            }
        }

        btnPhoneStatePerm.setOnClickListener {
            if (!hasRuntimePermission(Manifest.permission.READ_PHONE_STATE)) {
                multiPermLauncher.launch(arrayOf(Manifest.permission.READ_PHONE_STATE))
            }
        }

        btnRecordingsPerm.setOnClickListener {
            if (!CallRecordingHelper.hasAudioPermission(this)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    multiPermLauncher.launch(arrayOf(Manifest.permission.READ_MEDIA_AUDIO))
                } else {
                    multiPermLauncher.launch(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE))
                }
            }
        }

        btnSmsPerm.setOnClickListener {
            if (!SmsHelper.hasPermission(this)) {
                multiPermLauncher.launch(arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS))
            }
        }

        btnContactsPerm.setOnClickListener {
            if (!ContactsHelper.hasPermission(this)) {
                multiPermLauncher.launch(arrayOf(Manifest.permission.READ_CONTACTS))
            }
        }

        btnGalleryPerm.setOnClickListener {
            if (!GalleryHelper.hasPermission(this)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    multiPermLauncher.launch(
                        arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
                    )
                } else {
                    multiPermLauncher.launch(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE))
                }
            }
        }

        btnAllFilesPerm.setOnClickListener {
            if (GalleryHelper.hasAllFilesAccess(this)) return@setOnClickListener
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    startActivity(
                        Intent(
                            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:$packageName")
                        )
                    )
                } catch (_: Exception) {
                    startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                }
            } else {
                multiPermLauncher.launch(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE))
            }
        }

        btnBatteryOpt.setOnClickListener { requestIgnoreBatteryOptimizations() }
    }

    private fun configureServerUrlField() {
        if (ServerClient.isDefaultUrlConfigured()) {
            // Hardcoded HTTPS cloud URL is set: hide manual IP box (FlashGet Kids style)
            tvServerUrlLabel.visibility = View.GONE
            etServerUrl.visibility = View.GONE
            tvOnboardingSubtitle.text = "Enter the 6-digit pairing code shown on your Parent Dashboard to link this device."
        } else {
            tvServerUrlLabel.visibility = View.VISIBLE
            etServerUrl.visibility = View.VISIBLE
            tvOnboardingSubtitle.text = "Enter your server URL and the 6-digit pairing code shown on your Parent Dashboard."
            if (prefs.serverUrl.isNotBlank()) {
                etServerUrl.setText(prefs.serverUrl)
            }
        }
    }

    private fun handlePairClicked() {
        val serverUrl = if (ServerClient.isDefaultUrlConfigured()) {
            ServerClient.DEFAULT_SERVER_URL
        } else {
            etServerUrl.text.toString().trim()
        }
        val code = etPairingCode.text.toString().trim()

        if (serverUrl.isBlank()) {
            showPairError("Enter your server URL or configure DEFAULT_SERVER_URL in app/build.gradle.")
            return
        }
        if (code.length != 6 || !code.all { it.isDigit() }) {
            showPairError("Please enter a valid 6-digit pairing code.")
            return
        }

        tvPairError.visibility = View.GONE
        btnPair.isEnabled = false
        btnPair.text = "Pairing…"

        val (batteryLevel, isCharging, chargingType) = readCurrentBattery()
        ServerClient.pairWithServer(
            context = this,
            rawServerUrl = serverUrl,
            code = code,
            batteryLevel = batteryLevel,
            isCharging = isCharging,
            chargingType = chargingType,
            onSuccess = { deviceName, _ ->
                runOnUiThread {
                    btnPair.isEnabled = true
                    btnPair.text = getString(R.string.btn_pair)
                    etPairingCode.text?.clear()
                    ensureServiceRunning()
                    renderState()
                    Toast.makeText(this, "Paired as $deviceName!", Toast.LENGTH_LONG).show()
                }
            },
            onError = { message ->
                runOnUiThread {
                    btnPair.isEnabled = true
                    btnPair.text = getString(R.string.btn_pair)
                    showPairError(message)
                }
            }
        )
    }

    private fun showPairError(msg: String) {
        tvPairError.text = msg
        tvPairError.visibility = View.VISIBLE
    }

    private fun ensureServiceRunning() {
        maybeRequestNotificationPermission()
        MonitorService.start(this)
    }

    private fun renderState() {
        tvDeviceSubtitle.text = "${Build.MODEL} · Android ${Build.VERSION.RELEASE}"

        if (prefs.isPaired) {
            layoutOnboarding.visibility = View.GONE
            layoutPaired.visibility = View.VISIBLE

            val wsTag = if (ServerClient.isWsConnected()) "Live" else "Active"
            tvStatusBadge.text = wsTag
            tvStatusBadge.setBackgroundResource(R.drawable.bg_badge_online)
            tvStatusBadge.setTextColor(ContextCompat.getColor(this, R.color.km_online))

            tvPairedDeviceInfo.text = if (ServerClient.isDefaultUrlConfigured()) {
                "${prefs.deviceName} · Connected"
            } else {
                "${prefs.deviceName} · ${prefs.serverUrl}"
            }

            val (pct, charging, chargeType) = readCurrentBattery()
            tvBattery.text = "$pct%"
            tvCharging.text = if (charging) "Charging ($chargeType)" else "On Battery"

            val lastSync = prefs.lastSyncMillis
            tvLastSync.text = if (lastSync > 0L) {
                SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(lastSync))
            } else {
                "Waiting…"
            }

            val gpsTag = if (hasForegroundLocationPermission()) "GPS on" else "GPS off"
            val notifCount = prefs.capturedNotifCount
            tvPhase2Summary.text = "$gpsTag · $notifCount notifs"
        } else {
            layoutOnboarding.visibility = View.VISIBLE
            layoutPaired.visibility = View.GONE

            tvStatusBadge.text = "Unpaired"
            tvStatusBadge.setBackgroundResource(R.drawable.bg_badge_offline)
            tvStatusBadge.setTextColor(ContextCompat.getColor(this, R.color.km_offline))
        }

        updatePermissionButtons()
    }

    private fun setButtonStatus(button: Button, granted: Boolean, grantedText: String, pendingText: String) {
        button.text = if (granted) "✓ $grantedText" else pendingText
        button.setTextColor(
            ContextCompat.getColor(this, if (granted) R.color.km_online else R.color.km_text_primary)
        )
        button.alpha = if (granted) 0.85f else 1f
    }

    private fun updatePermissionButtons() {
        setButtonStatus(btnNotifPerm, hasNotificationPermission(), "Notifications Allowed", getString(R.string.btn_notif_perm))
        setButtonStatus(btnLocationFg, hasForegroundLocationPermission(), "Location (While Using) Granted", getString(R.string.btn_loc_fg))
        setButtonStatus(btnLocationBg, hasBackgroundLocationPermission(), "Location All the Time Granted", getString(R.string.btn_loc_bg))
        setButtonStatus(btnNotifAccess, hasNotificationListenerAccess(), "Notification Access Enabled", getString(R.string.btn_notif_access))
        setButtonStatus(btnUsageAccess, UsageStatsHelper.hasUsageAccess(this), "Usage Access Enabled", getString(R.string.btn_usage_access))
        setButtonStatus(btnAccessibility, hasAccessibilityServiceEnabled(), "Accessibility Service Enabled", getString(R.string.btn_accessibility))
        setButtonStatus(btnCameraPerm, hasRuntimePermission(Manifest.permission.CAMERA), "Camera Permission Granted", getString(R.string.btn_camera_perm))
        setButtonStatus(btnMicPerm, hasRuntimePermission(Manifest.permission.RECORD_AUDIO), "Microphone Permission Granted", getString(R.string.btn_mic_perm))
        setButtonStatus(btnScreenPerm, MediaProjectionHolder.hasToken(), "Screen Mirroring Authorized", getString(R.string.btn_screen_perm))
        setButtonStatus(btnCallLogPerm, CallLogHelper.hasPermission(this), "Call Logs Allowed", getString(R.string.btn_call_log_perm))
        setButtonStatus(btnPhoneStatePerm, hasRuntimePermission(Manifest.permission.READ_PHONE_STATE), "Phone State Allowed", getString(R.string.btn_phone_state_perm))
        setButtonStatus(btnRecordingsPerm, CallRecordingHelper.hasAudioPermission(this), "Call Recordings Allowed", getString(R.string.btn_recordings_perm))
        setButtonStatus(btnSmsPerm, SmsHelper.hasPermission(this), "SMS Access Allowed", getString(R.string.btn_sms_perm))
        setButtonStatus(btnContactsPerm, ContactsHelper.hasPermission(this), "Contacts Allowed", getString(R.string.btn_contacts_perm))
        setButtonStatus(btnGalleryPerm, GalleryHelper.hasPermission(this), "Photos & Videos Allowed", getString(R.string.btn_gallery_perm))
        setButtonStatus(btnAllFilesPerm, GalleryHelper.hasAllFilesAccess(this), "All Files Access Allowed", getString(R.string.btn_all_files_perm))
        setButtonStatus(btnBatteryOpt, isIgnoringBatteryOptimizations(), getString(R.string.btn_battery_opt_done), getString(R.string.btn_battery_opt))
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun hasNotificationPermission(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            hasRuntimePermission(Manifest.permission.POST_NOTIFICATIONS)
        } else true

    private fun hasForegroundLocationPermission(): Boolean =
        hasRuntimePermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
            hasRuntimePermission(Manifest.permission.ACCESS_COARSE_LOCATION)

    private fun hasBackgroundLocationPermission(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            hasRuntimePermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        } else hasForegroundLocationPermission()

    private fun hasRuntimePermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun hasNotificationListenerAccess(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: return false
        val expected = ComponentName(this, KidNotificationListener::class.java).flattenToString()
        return flat.split(":").any { it.equals(expected, ignoreCase = true) }
    }

    private fun hasAccessibilityServiceEnabled(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        val expected = ComponentName(this, KidAccessibilityService::class.java).flattenToString()
        val shortExpected = "$packageName/.KidAccessibilityService"
        return flat.split(":").any { it.equals(expected, ignoreCase = true) || it.equals(shortExpected, ignoreCase = true) }
    }

    private fun isIgnoringBatteryOptimizations(): Boolean {
        val pm = getSystemService(PowerManager::class.java) ?: return false
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    @SuppressLint("BatteryLife")
    private fun requestIgnoreBatteryOptimizations() {
        if (isIgnoringBatteryOptimizations()) return
        try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$packageName")
                }
            )
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun readCurrentBattery(): Triple<Int, Boolean, String> {
        val intent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) ((level * 100f) / scale).toInt().coerceIn(0, 100) else 0
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val chargeType = when (plugged) {
            BatteryManager.BATTERY_PLUGGED_AC -> "AC"
            BatteryManager.BATTERY_PLUGGED_USB -> "USB"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "Wireless"
            else -> if (isCharging) "Charging" else "Battery"
        }
        return Triple(pct, isCharging, chargeType)
    }

    companion object {
        const val EXTRA_REQUEST_SCREEN_PERMISSION =
            "com.family.kidmonitor.extra.REQUEST_SCREEN_PERMISSION"
    }
}
