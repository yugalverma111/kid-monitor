package com.family.kidmonitor

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CallLog
import androidx.core.content.ContextCompat

object CallLogHelper {

    data class CallEntry(
        val id: String,
        val name: String,
        val number: String,
        val callType: String,
        val durationSec: Int,
        val timestamp: Long
    )

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALL_LOG) ==
            PackageManager.PERMISSION_GRANTED

    fun collectRecentCalls(context: Context, maxCount: Int = Int.MAX_VALUE): List<CallEntry> {
        if (!hasPermission(context)) return emptyList()
        val results = mutableListOf<CallEntry>()
        val projection = arrayOf(
            CallLog.Calls._ID,
            CallLog.Calls.CACHED_NAME,
            CallLog.Calls.NUMBER,
            CallLog.Calls.TYPE,
            CallLog.Calls.DURATION,
            CallLog.Calls.DATE
        )
        try {
            context.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                projection,
                null,
                null,
                "${CallLog.Calls.DATE} DESC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(CallLog.Calls._ID)
                val nameCol = cursor.getColumnIndex(CallLog.Calls.CACHED_NAME)
                val numCol = cursor.getColumnIndex(CallLog.Calls.NUMBER)
                val typeCol = cursor.getColumnIndex(CallLog.Calls.TYPE)
                val durCol = cursor.getColumnIndex(CallLog.Calls.DURATION)
                val dateCol = cursor.getColumnIndex(CallLog.Calls.DATE)

                while (cursor.moveToNext() && results.size < maxCount) {
                    val id = if (idCol >= 0) cursor.getString(idCol) ?: continue else continue
                    val name = if (nameCol >= 0) cursor.getString(nameCol).orEmpty() else ""
                    val number = if (numCol >= 0) cursor.getString(numCol) ?: "Unknown" else "Unknown"
                    val typeInt = if (typeCol >= 0) cursor.getInt(typeCol) else CallLog.Calls.INCOMING_TYPE
                    val duration = if (durCol >= 0) cursor.getInt(durCol) else 0
                    val date = if (dateCol >= 0) cursor.getLong(dateCol) else System.currentTimeMillis()
                    val callType = when (typeInt) {
                        CallLog.Calls.INCOMING_TYPE -> "Incoming"
                        CallLog.Calls.OUTGOING_TYPE -> "Outgoing"
                        CallLog.Calls.MISSED_TYPE -> "Missed"
                        CallLog.Calls.REJECTED_TYPE -> "Rejected"
                        else -> "Other"
                    }
                    results.add(CallEntry(id, name, number, callType, duration, date))
                }
            }
        } catch (_: Exception) {
        }
        return results
    }
}
