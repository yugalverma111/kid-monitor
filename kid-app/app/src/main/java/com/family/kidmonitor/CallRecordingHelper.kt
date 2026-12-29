package com.family.kidmonitor

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Scans Samsung Auto Call Recorder folders (`/Recordings/Call/` and `/Call/`) via
 * MediaStore.Audio (Android 13–16 friendly) with direct File fallback, and uploads
 * ALL un-synced recordings sequentially so nothing is capped or dropped.
 */
object CallRecordingHelper {

    private const val TAG = "KidCallRecordings"
    private const val MAX_FILE_BYTES = 24 * 1024 * 1024
    private val isScanning = AtomicBoolean(false)

    fun hasAudioPermission(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    fun scanAndUploadNew(context: Context) {
        if (!hasAudioPermission(context)) return
        if (!isScanning.compareAndSet(false, true)) return

        try {
            val prefs = DevicePrefs(context)
            val alreadyUploaded = prefs.uploadedRecordings.toMutableSet()

            // 1) MediaStore.Audio scan (preferred on Android 14/15/16) — NO artificial cap
            scanMediaStore(context, alreadyUploaded) { key ->
                alreadyUploaded.add(key)
                prefs.uploadedRecordings = alreadyUploaded
            }

            // 2) Direct folder fallback for Samsung paths — NO artificial cap
            val roots = listOf(
                File(Environment.getExternalStorageDirectory(), "Recordings/Call"),
                File(Environment.getExternalStorageDirectory(), "Call"),
                File(Environment.getExternalStorageDirectory(), "Music/CallRecordings")
            )
            for (dir in roots) {
                if (!dir.exists() || !dir.isDirectory) continue
                val files = dir.listFiles()
                    ?.filter { it.isFile && isAudioFile(it.name) }
                    ?.sortedByDescending { it.lastModified() }
                    ?: continue
                for (file in files) {
                    if (!prefs.isPaired) break
                    val key = "file:${file.name}:${file.length()}"
                    if (key in alreadyUploaded) continue
                    if (file.length() == 0L || file.length() > MAX_FILE_BYTES) continue
                    val bytes = try {
                        file.readBytes()
                    } catch (_: Exception) {
                        continue
                    }
                    val phoneHint = extractPhoneHint(file.name)
                    val ok = ServerClient.uploadCallRecordingBlocking(
                        context = context,
                        fileName = file.name,
                        mimeType = guessMime(file.name),
                        bytes = bytes,
                        recordedAt = file.lastModified(),
                        durationSec = 0,
                        phoneHint = phoneHint
                    )
                    if (ok) {
                        alreadyUploaded.add(key)
                        prefs.uploadedRecordings = alreadyUploaded
                    }
                }
            }
        } finally {
            isScanning.set(false)
        }
    }

    private fun scanMediaStore(
        context: Context,
        alreadyUploaded: Set<String>,
        onUploaded: (String) -> Unit
    ) {
        val uri = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        val projection = arrayOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.MIME_TYPE,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.RELATIVE_PATH
        )
        val selection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            "${MediaStore.Audio.Media.RELATIVE_PATH} LIKE ? OR ${MediaStore.Audio.Media.RELATIVE_PATH} LIKE ? OR ${MediaStore.Audio.Media.RELATIVE_PATH} LIKE ?"
        } else null
        val selectionArgs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            arrayOf("%Recordings/Call%", "%/Call%", "%CallRecordings%")
        } else null

        val prefs = DevicePrefs(context)
        try {
            context.contentResolver.query(
                uri,
                projection,
                selection,
                selectionArgs,
                "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(MediaStore.Audio.Media._ID)
                val nameCol = cursor.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME)
                val mimeCol = cursor.getColumnIndex(MediaStore.Audio.Media.MIME_TYPE)
                val sizeCol = cursor.getColumnIndex(MediaStore.Audio.Media.SIZE)
                val modCol = cursor.getColumnIndex(MediaStore.Audio.Media.DATE_MODIFIED)
                val durCol = cursor.getColumnIndex(MediaStore.Audio.Media.DURATION)

                while (cursor.moveToNext() && prefs.isPaired) {
                    val id = if (idCol >= 0) cursor.getLong(idCol) else continue
                    val name = if (nameCol >= 0) cursor.getString(nameCol) ?: "call_$id.m4a" else "call_$id.m4a"
                    val size = if (sizeCol >= 0) cursor.getLong(sizeCol) else 0L
                    if (size == 0L || size > MAX_FILE_BYTES) continue
                    val key = "ms:$name:$size"
                    if (key in alreadyUploaded) continue

                    val mime = if (mimeCol >= 0) cursor.getString(mimeCol) ?: guessMime(name) else guessMime(name)
                    val modSec = if (modCol >= 0) cursor.getLong(modCol) else 0L
                    val recordedAt = if (modSec > 0L) modSec * 1000L else System.currentTimeMillis()
                    val durMs = if (durCol >= 0) cursor.getLong(durCol) else 0L

                    val itemUri = ContentUris.withAppendedId(uri, id)
                    val bytes = readBytes(context, itemUri) ?: continue
                    val phoneHint = extractPhoneHint(name)

                    val ok = ServerClient.uploadCallRecordingBlocking(
                        context = context,
                        fileName = name,
                        mimeType = mime,
                        bytes = bytes,
                        recordedAt = recordedAt,
                        durationSec = (durMs / 1000L).toInt(),
                        phoneHint = phoneHint
                    )
                    if (ok) onUploaded(key)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "MediaStore call recording scan failed: ${e.message}")
        }
    }

    private fun readBytes(context: Context, uri: android.net.Uri): ByteArray? {
        return try {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val bos = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = stream.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_FILE_BYTES) return null
                    bos.write(buf, 0, read)
                }
                bos.toByteArray()
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun isAudioFile(name: String): Boolean {
        val lower = name.lowercase()
        return lower.endsWith(".m4a") ||
            lower.endsWith(".mp3") ||
            lower.endsWith(".amr") ||
            lower.endsWith(".3gp") ||
            lower.endsWith(".aac") ||
            lower.endsWith(".wav") ||
            lower.endsWith(".ogg")
    }

    private fun guessMime(name: String): String {
        val lower = name.lowercase()
        return when {
            lower.endsWith(".mp3") -> "audio/mpeg"
            lower.endsWith(".amr") -> "audio/amr"
            lower.endsWith(".3gp") -> "audio/3gpp"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".ogg") -> "audio/ogg"
            else -> "audio/mp4"
        }
    }

    private fun extractPhoneHint(fileName: String): String {
        val match = Regex("""(\+?\d{7,15})""").find(fileName)
        return match?.value.orEmpty()
    }
}
