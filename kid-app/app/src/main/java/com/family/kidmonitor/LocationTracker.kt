package com.family.kidmonitor

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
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

class LocationTracker(
    private val context: Context,
    private val onLocationUpdated: (Location) -> Unit
) {
    private val client: FusedLocationProviderClient =
        LocationServices.getFusedLocationProviderClient(context)

    private var isTracking = false
    private var lastDispatchedLocation: Location? = null

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            val loc = result.lastLocation ?: return
            handleLocation(loc, force = false)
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

    @SuppressLint("MissingPermission")
    fun start() {
        if (!hasLocationPermission()) {
            Log.i(TAG, "Location permission not granted yet; skipping GPS updates.")
            return
        }
        if (isTracking) return

        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, UPDATE_INTERVAL_MS)
            .setMinUpdateIntervalMillis(MIN_UPDATE_INTERVAL_MS)
            .setMinUpdateDistanceMeters(MIN_DISTANCE_METERS)
            .setWaitForAccurateLocation(false)
            .build()

        try {
            client.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
            isTracking = true
            fetchLastKnownLocation(force = true)
            Log.i(TAG, "Started FusedLocationProvider updates.")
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
                        // Try a single fresh reading when lastLocation is empty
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
            client.getCurrentLocation(Priority.PRIORITY_BALANCED_POWER_ACCURACY, null)
                .addOnSuccessListener { loc ->
                    if (loc != null) {
                        handleLocation(loc, force = true)
                    }
                }
        } catch (_: Exception) {
            // Safe ignore
        }
    }

    fun stop() {
        if (!isTracking) return
        try {
            client.removeLocationUpdates(locationCallback)
        } catch (_: Exception) {
            // Safe ignore
        }
        isTracking = false
    }

    private fun handleLocation(loc: Location, force: Boolean) {
        val prev = lastDispatchedLocation
        val movedEnough = prev == null || prev.distanceTo(loc) >= SIGNIFICANT_MOVE_METERS
        val elapsedEnough = prev == null || (loc.time - prev.time) >= UPDATE_INTERVAL_MS
        if (force || movedEnough || elapsedEnough) {
            lastDispatchedLocation = loc
            onLocationUpdated(loc)
        }
    }

    companion object {
        private const val TAG = "KidLocationTracker"
        private const val UPDATE_INTERVAL_MS = 60_000L
        private const val MIN_UPDATE_INTERVAL_MS = 25_000L
        private const val MIN_DISTANCE_METERS = 15f
        private const val SIGNIFICANT_MOVE_METERS = 25f
    }
}
