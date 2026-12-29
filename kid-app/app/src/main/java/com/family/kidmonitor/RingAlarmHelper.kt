package com.family.kidmonitor

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Plays a loud looping alarm sound even when the device is on silent or vibrate mode.
 */
class RingAlarmHelper(private val context: Context) {

    private val handler = Handler(Looper.getMainLooper())
    private var mediaPlayer: MediaPlayer? = null
    private var previousAlarmVolume: Int? = null
    private var isRinging: Boolean = false

    private val autoStopRunnable = Runnable {
        stop()
    }

    fun start(onStopped: (() -> Unit)? = null) {
        if (isRinging) return
        isRinging = true

        try {
            val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (audioManager != null) {
                previousAlarmVolume = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
                val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
                audioManager.setStreamVolume(AudioManager.STREAM_ALARM, maxVol, 0)
            }

            val alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

            val player = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
                setDataSource(context, alarmUri)
                isLooping = true
                prepare()
                start()
            }
            mediaPlayer = player

            handler.removeCallbacks(autoStopRunnable)
            handler.postDelayed({
                stop()
                onStopped?.invoke()
            }, MAX_RING_DURATION_MS)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to play ring alarm: ${e.message}")
            isRinging = false
            onStopped?.invoke()
        }
    }

    fun stop() {
        handler.removeCallbacksAndMessages(null)
        try {
            mediaPlayer?.let {
                if (it.isPlaying) it.stop()
                it.release()
            }
        } catch (_: Exception) {
            // Safe ignore
        }
        mediaPlayer = null

        val prevVol = previousAlarmVolume
        if (prevVol != null) {
            try {
                val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                audioManager?.setStreamVolume(AudioManager.STREAM_ALARM, prevVol, 0)
            } catch (_: Exception) {
                // Safe ignore
            }
            previousAlarmVolume = null
        }
        isRinging = false
    }

    fun isActive(): Boolean = isRinging

    companion object {
        private const val TAG = "KidRingAlarm"
        private const val MAX_RING_DURATION_MS = 2 * 60 * 1000L // Safety auto-stop after 2 mins
    }
}
