package com.family.kidmonitor

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlin.math.abs

/**
 * Dual-mode GPS + Compass Heading tracker:
 * - Background mode: battery-friendly 60s / 15m updates.
 * - Live Tracking mode (when parent views the Location tab): PRIORITY_HIGH_ACCURACY
 *   every ~2.5s or 3m movement + live compass heading via Sensor.TYPE_ROTATION_VECTOR.
 */
class LocationTracker(
    private val context: Context,
    private val onLocationUpdated: (Location, Float?) -> Unit
) : SensorEventListener {

    private val client: FusedLocationProviderClient =
        LocationServices.getFusedLocationProviderClient(context)
    private val sensorManager: SensorManager? =
        context.getSystemService(SensorManager::class.java)
    private val rotationSensor: Sensor? =
        sensorManager?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)

    private var isTracking = false
    private var highFrequencyMode = false
    private var lastDispatchedLocation: Location? = null

    @Volatile
    private var currentHeadingDeg: Float? = null
    private var lastHeadingPushMillis = 0L
    private var lastHeadingPushedDeg: Float? = null

    private val rotationMatrix = FloatArray(9)
    private val orientationAngles = FloatArray(3)

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            val loc = result.lastLocation ?: return
            handleLocation(loc, force = highFrequencyMode)
        }
    }

    fun hasLocationPermission(): Boolean {
        val fine = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        return fine || coarse
    }

    fun isHighFrequency(): Boolean = highFrequencyMode

    @SuppressLint("MissingPermission")
    fun setHighFrequency(enabled: Boolean) {
        if (highFrequencyMode == enabled && isTracking) return
        highFrequencyMode = enabled
        if (enabled) {
            registerCompass()
        } else {
            unregisterCompass()
        }
        if (isTracking) {
            try {
                client.removeLocationUpdates(locationCallback)
            } catch (_: Exception) {
            }
            isTracking = false
        }
        start()
    }

    @SuppressLint("MissingPermission")
    fun start() {
        if (!hasLocationPermission()) {
            Log.i(TAG, "Location permission not granted yet; skipping GPS updates.")
            return
        }
        if (isTracking) return

        val interval = if (highFrequencyMode) LIVE_INTERVAL_MS else BG_INTERVAL_MS
        val minInterval = if (highFrequencyMode) LIVE_MIN_INTERVAL_MS else BG_MIN_INTERVAL_MS
        val minDist = if (highFrequencyMode) LIVE_MIN_DISTANCE_METERS else BG_MIN_DISTANCE_METERS

        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, interval)
            .setMinUpdateIntervalMillis(minInterval)
            .setMinUpdateDistanceMeters(minDist)
            .setWaitForAccurateLocation(false)
            .build()

        try {
            client.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
            isTracking = true
            if (highFrequencyMode) registerCompass()
            fetchLastKnownLocation(force = true)
            Log.i(TAG, "Started GPS updates (live=$highFrequencyMode, interval=${interval}ms).")
        } catch (e: SecurityException) {
            Log.w(TAG, "SecurityException starting location updates: ${e.message}")
            isTracking = false
        } catch (e: Exception) {
            Log.w(TAG, "Failed to start location updates: ${e.message}")
            isTracking = false
        }
    }

    @SuppressLint("MissingPermission")
    fun fetchLastKnownLocation(force: Boolean = true) {
        if (!hasLocationPermission()) return
        try {
            client.lastLocation
                .addOnSuccessListener { loc ->
                    if (loc != null) {
                        handleLocation(loc, force = force)
                    } else {
                        requestSingleFix()
                    }
                }
                .addOnFailureListener { e ->
                    Log.w(TAG, "lastLocation failed: ${e.message}")
                }
        } catch (e: SecurityException) {
            Log.w(TAG, "SecurityException reading lastLocation: ${e.message}")
        }
    }

    @SuppressLint("MissingPermission")
    private fun requestSingleFix() {
        if (!hasLocationPermission()) return
        try {
            client.getCurrentLocation(
                if (highFrequencyMode) Priority.PRIORITY_HIGH_ACCURACY else Priority.PRIORITY_BALANCED_POWER_ACCURACY,
                null
            ).addOnSuccessListener { loc ->
                if (loc != null) {
                    handleLocation(loc, force = true)
                }
            }
        } catch (_: Exception) {
        }
    }

    fun stop() {
        unregisterCompass()
        if (!isTracking) return
        try {
            client.removeLocationUpdates(locationCallback)
        } catch (_: Exception) {
        }
        isTracking = false
    }

    private fun registerCompass() {
        val sensor = rotationSensor ?: return
        try {
            sensorManager?.registerListener(this, sensor, SensorManager.SENSOR_DELAY_UI)
        } catch (_: Exception) {
        }
    }

    private fun unregisterCompass() {
        try {
            sensorManager?.unregisterListener(this)
        } catch (_: Exception) {
        }
    }

    override fun onSensorChanged(event: SensorEvent?) {
        if (event?.sensor?.type != Sensor.TYPE_ROTATION_VECTOR) return
        SensorManager.getRotationMatrixFromVector(rotationMatrix, event.values)
        SensorManager.getOrientation(rotationMatrix, orientationAngles)
        val azimuthDeg = ((Math.toDegrees(orientationAngles[0].toDouble()) + 360.0) % 360.0).toFloat()

        // Smooth circular heading filter
        val prev = currentHeadingDeg
        val smoothed = if (prev == null) {
            azimuthDeg
        } else {
            var delta = azimuthDeg - prev
            if (delta > 180f) delta -= 360f
            if (delta < -180f) delta += 360f
            (prev + delta * 0.25f + 360f) % 360f
        }
        currentHeadingDeg = smoothed

        // In live mode, push heading-only refreshes smoothly if phone rotates >= 10°
        if (highFrequencyMode) {
            val now = System.currentTimeMillis()
            val lastPushDeg = lastHeadingPushedDeg
            var diff = if (lastPushDeg != null) abs(smoothed - lastPushDeg) else 180f
            if (diff > 180f) diff = 360f - diff
            if (diff >= 10f && (now - lastHeadingPushMillis) >= 1_200L) {
                lastHeadingPushMillis = now
                lastHeadingPushedDeg = smoothed
                lastDispatchedLocation?.let { loc ->
                    onLocationUpdated(loc, smoothed)
                }
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    private fun handleLocation(loc: Location, force: Boolean) {
        val prev = lastDispatchedLocation
        val movedThreshold = if (highFrequencyMode) LIVE_MIN_DISTANCE_METERS else SIGNIFICANT_MOVE_METERS
        val intervalThreshold = if (highFrequencyMode) LIVE_MIN_INTERVAL_MS else BG_INTERVAL_MS
        val movedEnough = prev == null || prev.distanceTo(loc) >= movedThreshold
        val elapsedEnough = prev == null || (loc.time - prev.time) >= intervalThreshold
        if (force || movedEnough || elapsedEnough) {
            lastDispatchedLocation = loc
            lastHeadingPushMillis = System.currentTimeMillis()
            lastHeadingPushedDeg = currentHeadingDeg
            onLocationUpdated(loc, currentHeadingDeg)
        }
    }

    companion object {
        private const val TAG = "KidLocationTracker"
        private const val BG_INTERVAL_MS = 60_000L
        private const val BG_MIN_INTERVAL_MS = 25_000L
        private const val BG_MIN_DISTANCE_METERS = 15f
        private const val SIGNIFICANT_MOVE_METERS = 25f

        private const val LIVE_INTERVAL_MS = 2_500L
        private const val LIVE_MIN_INTERVAL_MS = 1_500L
        private const val LIVE_MIN_DISTANCE_METERS = 3f
    }
}
