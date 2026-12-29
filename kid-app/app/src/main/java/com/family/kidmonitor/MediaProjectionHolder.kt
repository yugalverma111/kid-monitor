package com.family.kidmonitor

import android.content.Intent

/**
 * Holds the latest MediaProjection permission grant token in memory.
 * On Android 14/15/16, the consent Intent is strictly SINGLE-USE for creating a MediaProjection.
 */
object MediaProjectionHolder {
    @Volatile
    var resultCode: Int = 0
        private set

    @Volatile
    var resultData: Intent? = null
        private set

    fun setToken(code: Int, data: Intent?) {
        resultCode = code
        resultData = data?.let { Intent(it) }
    }

    fun hasToken(): Boolean = resultData != null

    /**
     * Returns a copy of the consent Intent and clears it only when requested (after session stops/fails).
     */
    fun peekCopy(): Intent? = resultData?.let { Intent(it) }

    fun clear() {
        resultCode = 0
        resultData = null
    }
}
