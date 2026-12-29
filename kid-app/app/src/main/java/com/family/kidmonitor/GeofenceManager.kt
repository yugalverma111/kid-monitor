package com.family.kidmonitor

import android.content.Context
import android.location.Location

class GeofenceManager(private val context: Context) {

    data class GeofenceZone(
        val id: String,
        val name: String,
        val lat: Double,
        val lng: Double,
        val radiusMeters: Double
    )

    private val prefs = DevicePrefs(context)

    @Volatile
    private var zones: List<GeofenceZone> = emptyList()

    private val wsListener = object : ServerClient.WsEventListener {
        override fun onGeofencesUpdated(geofences: List<GeofenceZone>) {
            zones = geofences
            val activeIds = geofences.map { it.id }.toSet()
            prefs.pruneGeofenceStates(activeIds)
        }
    }

    fun startListening() {
        ServerClient.addWsListener(wsListener)
        ServerClient.connectWebSocket(context)
        ServerClient.fetchGeofences(context) { fetched ->
            zones = fetched
            prefs.pruneGeofenceStates(fetched.map { it.id }.toSet())
        }
    }

    fun stopListening() {
        ServerClient.removeWsListener(wsListener)
    }

    fun evaluateLocation(location: Location) {
        val currentZones = zones
        if (currentZones.isEmpty()) return

        val results = FloatArray(1)
        for (zone in currentZones) {
            Location.distanceBetween(
                location.latitude,
                location.longitude,
                zone.lat,
                zone.lng,
                results
            )
            val isInside = results[0] <= zone.radiusMeters
            val prevState = prefs.getGeofenceState(zone.id)

            if (prevState == null) {
                prefs.setGeofenceState(zone.id, isInside)
                continue
            }

            if (prevState != isInside) {
                prefs.setGeofenceState(zone.id, isInside)
                val type = if (isInside) "geofence_enter" else "geofence_exit"
                val title = if (isInside) "Entered ${zone.name}" else "Left ${zone.name}"
                val distRounded = results[0].toInt()
                val message = if (isInside) {
                    "Device arrived inside '${zone.name}' (${distRounded}m from center)."
                } else {
                    "Device moved outside '${zone.name}' (${distRounded}m from center, limit ${zone.radiusMeters.toInt()}m)."
                }

                ServerClient.writeAlert(
                    context = context,
                    type = type,
                    title = title,
                    message = message,
                    geofenceId = zone.id,
                    geofenceName = zone.name,
                    lat = location.latitude,
                    lng = location.longitude
                )
            }
        }
    }
}
