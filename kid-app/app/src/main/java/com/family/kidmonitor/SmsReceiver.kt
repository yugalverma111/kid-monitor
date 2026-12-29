package com.family.kidmonitor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Captures incoming SMS immediately and pushes to the self-hosted server (triggering real-time alert).
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val prefs = DevicePrefs(context)
        if (!prefs.isPaired) return

        val messages = try {
            Telephony.Sms.Intents.getMessagesFromIntent(intent)
        } catch (_: Exception) {
            return
        }
        if (messages.isNullOrEmpty()) return

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val grouped = messages.groupBy { it.displayOriginatingAddress ?: "Unknown" }
                val entries = grouped.map { (address, parts) ->
                    val body = parts.joinToString("") { it.displayMessageBody.orEmpty() }
                    val ts = parts.first().timestampMillis.takeIf { it > 0L } ?: System.currentTimeMillis()
                    SmsHelper.SmsEntry(
                        id = "${address}_${ts}_${body.take(10)}",
                        address = address,
                        contactName = SmsHelper.lookupContactName(context, address),
                        body = body,
                        smsType = "Received",
                        timestamp = ts
                    )
                }
                ServerClient.syncSms(context, entries, realtime = true)
            } finally {
                pending.finish()
            }
        }
    }
}
