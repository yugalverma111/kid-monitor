package com.family.kidmonitor

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import android.provider.Telephony
import androidx.core.content.ContextCompat

object SmsHelper {

    data class SmsEntry(
        val id: String,
        val address: String,
        val contactName: String,
        val body: String,
        val smsType: String,
        val timestamp: Long
    )

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * Collects ALL SMS messages (no artificial 100-message cap) with an in-memory
     * contact name cache so full-history scans stay fast.
     */
    fun collectRecentSms(context: Context, maxCount: Int = Int.MAX_VALUE): List<SmsEntry> {
        if (!hasPermission(context)) return emptyList()
        val results = mutableListOf<SmsEntry>()
        val nameCache = HashMap<String, String>()
        val projection = arrayOf(
            Telephony.Sms._ID,
            Telephony.Sms.ADDRESS,
            Telephony.Sms.BODY,
            Telephony.Sms.TYPE,
            Telephony.Sms.DATE
        )
        try {
            context.contentResolver.query(
                Telephony.Sms.CONTENT_URI,
                projection,
                null,
                null,
                "${Telephony.Sms.DATE} DESC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(Telephony.Sms._ID)
                val addrCol = cursor.getColumnIndex(Telephony.Sms.ADDRESS)
                val bodyCol = cursor.getColumnIndex(Telephony.Sms.BODY)
                val typeCol = cursor.getColumnIndex(Telephony.Sms.TYPE)
                val dateCol = cursor.getColumnIndex(Telephony.Sms.DATE)

                while (cursor.moveToNext() && results.size < maxCount) {
                    val id = if (idCol >= 0) cursor.getString(idCol) ?: continue else continue
                    val address = if (addrCol >= 0) cursor.getString(addrCol) ?: "Unknown" else "Unknown"
                    val body = if (bodyCol >= 0) cursor.getString(bodyCol).orEmpty() else ""
                    val typeInt = if (typeCol >= 0) cursor.getInt(typeCol) else Telephony.Sms.MESSAGE_TYPE_INBOX
                    val date = if (dateCol >= 0) cursor.getLong(dateCol) else System.currentTimeMillis()
                    val smsType = if (typeInt == Telephony.Sms.MESSAGE_TYPE_SENT) "Sent" else "Received"
                    val contactName = nameCache.getOrPut(address) {
                        lookupContactName(context, address)
                    }
                    results.add(SmsEntry(id, address, contactName, body, smsType, date))
                }
            }
        } catch (_: Exception) {
        }
        return results
    }

    fun lookupContactName(context: Context, phoneNumber: String): String {
        if (phoneNumber.isBlank()) return ""
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return ""
        }
        return try {
            val uri = Uri.withAppendedPath(
                ContactsContract.PhoneLookup.CONTENT_FILTER_URI,
                Uri.encode(phoneNumber)
            )
            context.contentResolver.query(
                uri,
                arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { c ->
                if (c.moveToFirst()) c.getString(0).orEmpty() else ""
            }.orEmpty()
        } catch (_: Exception) {
            ""
        }
    }
}
