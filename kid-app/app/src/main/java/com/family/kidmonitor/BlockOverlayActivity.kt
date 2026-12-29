package com.family.kidmonitor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity

class BlockOverlayActivity : AppCompatActivity() {

    private var reason: String = ""
    private var blockedPkg: String = ""

    private val controlsReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val prefs = DevicePrefs(this@BlockOverlayActivity)
            val stillBlocked = when (reason) {
                "locked" -> prefs.cachedIsLocked
                "app_blocked" -> blockedPkg.isNotEmpty() && blockedPkg in prefs.cachedBlockedApps
                "daily_limit" -> {
                    val limit = prefs.cachedDailyLimitMinutes
                    limit > 0 &&
                        prefs.lastUsageDate == UsageStatsHelper.todayDateKey() &&
                        prefs.lastDailyUsageMinutes >= limit
                }
                else -> false
            }
            if (!stillBlocked && !prefs.cachedIsLocked) {
                finish()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_block_overlay)

        applyIntentExtras(intent)

        findViewById<Button>(R.id.btnGoHome).setOnClickListener {
            goToHomeScreen()
        }

        findViewById<Button>(R.id.btnOpenApp).setOnClickListener {
            val appIntent = Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            startActivity(appIntent)
            finish()
        }

        // Send user safely to Home when pressing Back instead of returning into the blocked app
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                goToHomeScreen()
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyIntentExtras(intent)
    }

    override fun onResume() {
        super.onResume()
        val filter = IntentFilter(KidAccessibilityService.ACTION_CONTROLS_UPDATED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(controlsReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(controlsReceiver, filter)
        }
    }

    override fun onPause() {
        try {
            unregisterReceiver(controlsReceiver)
        } catch (_: IllegalArgumentException) {
            // Safe ignore
        }
        super.onPause()
    }

    private fun applyIntentExtras(intent: Intent?) {
        reason = intent?.getStringExtra(EXTRA_REASON).orEmpty()
        blockedPkg = intent?.getStringExtra(EXTRA_BLOCKED_PKG).orEmpty()

        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "App Blocked"
        val message = intent?.getStringExtra(EXTRA_MESSAGE)
            ?: KidAccessibilityService.DEFAULT_LOCK_MESSAGE

        findViewById<TextView>(R.id.tvBlockTitle).text = title
        findViewById<TextView>(R.id.tvBlockMessage).text = message
    }

    private fun goToHomeScreen() {
        val homeIntent = Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_HOME)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
        startActivity(homeIntent)
        finish()
    }

    companion object {
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_MESSAGE = "extra_message"
        const val EXTRA_REASON = "extra_reason"
        const val EXTRA_BLOCKED_PKG = "extra_blocked_pkg"
    }
}
