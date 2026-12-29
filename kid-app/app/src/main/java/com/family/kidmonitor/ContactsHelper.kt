package com.family.kidmonitor

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract
import androidx.core.content.ContextCompat

/**
 * Collects ALL contacts on the device (no 500-contact limit).
 * ServerClient uploads them in chunks of 400 so huge address books sync smoothly.
 */
object ContactsHelper {

    data class ContactEntry(
        val id: String,
        val name: String,
        val phones: List<String>
    )

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) ==
            PackageManager.PERMISSION_GRANTED

    fun collectContacts(context: Context): List<ContactEntry> {
        if (!hasPermission(context)) return emptyList()
        val map = LinkedHashMap<String, Pair<String, MutableSet<String>>>()
        val projection = arrayOf(
            ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER
        )
        try {
            context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                projection,
                null,
                null,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.CONTACT_ID)
                val nameCol = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
                val numCol = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)

                while (cursor.moveToNext()) {
                    val id = if (idCol >= 0) cursor.getString(idCol) ?: continue else continue
                    val name = if (nameCol >= 0) cursor.getString(nameCol) ?: "Unnamed" else "Unnamed"
                    val rawNum = if (numCol >= 0) cursor.getString(numCol)?.trim().orEmpty() else ""
                    if (rawNum.isEmpty()) continue

                    val existing = map[id]
                    if (existing != null) {
                        existing.second.add(rawNum)
                    } else {
                        map[id] = name to linkedSetOf(rawNum)
                    }
                }
            }
        } catch (_: Exception) {
        }

        return map.map { (id, pair) ->
            ContactEntry(id = id, name = pair.first, phones = pair.second.toList())
        }
    }
}
