package com.family.kidmonitor

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build

class KidMonitorApp : Application() {

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java) ?: return

            val serviceChannel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.notification_channel_desc)
                setShowBadge(false)
            }
            manager.createNotificationChannel(serviceChannel)

            // Dedicated high-priority channel for transparent one-tap consent prompts
            val promptChannel = NotificationChannel(
                PROMPT_CHANNEL_ID,
                "Screen Sharing Prompts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Prompts to review and authorize standard Android screen sharing."
                setShowBadge(true)
            }
            manager.createNotificationChannel(promptChannel)
        }
    }

    companion object {
        const val CHANNEL_ID = "kid_monitor_service_channel"
        const val PROMPT_CHANNEL_ID = "kid_monitor_prompts_channel"
    }
}
