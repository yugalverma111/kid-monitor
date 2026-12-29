package com.family.kidmonitor

import android.Manifest
import android.app.RecoverableSecurityException
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

object GalleryHelper {

    private val isSyncing = AtomicBoolean(false)

    private data class MediaStub(
        val id: Long,
        val mediaId: String,
        val name: String,
        val mediaType: String,
        val mimeType: String,
        val sizeBytes: Long,
        val dateTaken: Long,
        val width: Int,
        val height: Int,
        val contentUri: android.net.Uri
    )

    data class GalleryItem(
        val mediaId: String,
        val name: String,
        val mediaType: String, // "image" | "video"
        val mimeType: String,
        val sizeBytes: Long,
        val dateTaken: Long,
        val width: Int,
        val height: Int,
        val thumbnailB64: String?
    )

    data class FullMediaPayload(
        val mimeType: String,
        val bytes: ByteArray
    )

    fun hasPermission(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_IMAGES) ==
                PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_VIDEO) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    /**
     * Collects metadata for ALL photos and videos without thumbnails (fast & tiny RAM),
     * sorts newest-first, then generates lightweight JPEG thumbnails (180x180, q=50)
     * and uploads sequentially in small batches (15 items/request) so zero artificial caps
     * or payload-size limits are ever hit.
     */
    fun streamAndSyncAllMedia(context: Context, batchSize: Int = 15) {
        if (!hasPermission(context)) return
        if (!isSyncing.compareAndSet(false, true)) return
        try {
            val prefs = DevicePrefs(context)
            val stubs = mutableListOf<MediaStub>()
            stubs.addAll(queryMediaStubs(context, "image"))
            stubs.addAll(queryMediaStubs(context, "video"))
            if (stubs.isEmpty()) return

            stubs.sortByDescending { it.dateTaken }
            val safeBatch = batchSize.coerceIn(5, 30)

            for (chunk in stubs.chunked(safeBatch)) {
                if (!prefs.isPaired) break
                val batch = ArrayList<GalleryItem>(chunk.size)
                for (stub in chunk) {
                    val thumb = createThumbnailBase64(context, stub.contentUri)
                    batch.add(
                        GalleryItem(
                            mediaId = stub.mediaId,
                            name = stub.name,
                            mediaType = stub.mediaType,
                            mimeType = stub.mimeType,
                            sizeBytes = stub.sizeBytes,
                            dateTaken = stub.dateTaken,
                            width = stub.width,
                            height = stub.height,
                            thumbnailB64 = thumb
                        )
                    )
                }
                if (batch.isNotEmpty()) {
                    ServerClient.syncGalleryBatchBlocking(context, batch)
                }
            }
        } finally {
            isSyncing.set(false)
        }
    }

    fun collectRecentMedia(context: Context, maxImages: Int = Int.MAX_VALUE, maxVideos: Int = Int.MAX_VALUE): List<GalleryItem> {
        if (!hasPermission(context)) return emptyList()
        val items = mutableListOf<GalleryItem>()
        items.addAll(queryBucket(context, "image", maxImages))
        items.addAll(queryBucket(context, "video", maxVideos))
        return items.sortedByDescending { it.dateTaken }
    }

    private fun queryMediaStubs(context: Context, mediaType: String): List<MediaStub> {
        val out = mutableListOf<MediaStub>()
        val collectionUri = if (mediaType == "video") {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val projection = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.WIDTH,
            MediaStore.MediaColumns.HEIGHT
        )
        try {
            context.contentResolver.query(
                collectionUri,
                projection,
                null,
                null,
                "${MediaStore.MediaColumns.DATE_ADDED} DESC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(MediaStore.MediaColumns._ID)
                val nameCol = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                val mimeCol = cursor.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                val sizeCol = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                val dateCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                val wCol = cursor.getColumnIndex(MediaStore.MediaColumns.WIDTH)
                val hCol = cursor.getColumnIndex(MediaStore.MediaColumns.HEIGHT)

                while (cursor.moveToNext()) {
                    val id = if (idCol >= 0) cursor.getLong(idCol) else continue
                    val name = if (nameCol >= 0) cursor.getString(nameCol) ?: "Media" else "Media"
                    val mime = if (mimeCol >= 0) cursor.getString(mimeCol)
                        ?: (if (mediaType == "video") "video/mp4" else "image/jpeg")
                    else "image/jpeg"
                    val size = if (sizeCol >= 0) cursor.getLong(sizeCol) else 0L
                    val dateSec = if (dateCol >= 0) cursor.getLong(dateCol) else 0L
                    val dateTaken = if (dateSec > 0L) dateSec * 1000L else System.currentTimeMillis()
                    val width = if (wCol >= 0) cursor.getInt(wCol) else 0
                    val height = if (hCol >= 0) cursor.getInt(hCol) else 0
                    val contentUri = ContentUris.withAppendedId(collectionUri, id)
                    out.add(
                        MediaStub(
                            id = id,
                            mediaId = "${mediaType}_$id",
                            name = name,
                            mediaType = mediaType,
                            mimeType = mime,
                            sizeBytes = size,
                            dateTaken = dateTaken,
                            width = width,
                            height = height,
                            contentUri = contentUri
                        )
                    )
                }
            }
        } catch (_: Exception) {
        }
        return out
    }

    private fun queryBucket(context: Context, mediaType: String, limit: Int): List<GalleryItem> {
        val out = mutableListOf<GalleryItem>()
        val collectionUri = if (mediaType == "video") {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val projection = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.WIDTH,
            MediaStore.MediaColumns.HEIGHT
        )
        try {
            context.contentResolver.query(
                collectionUri,
                projection,
                null,
                null,
                "${MediaStore.MediaColumns.DATE_ADDED} DESC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndex(MediaStore.MediaColumns._ID)
                val nameCol = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                val mimeCol = cursor.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                val sizeCol = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                val dateCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                val wCol = cursor.getColumnIndex(MediaStore.MediaColumns.WIDTH)
                val hCol = cursor.getColumnIndex(MediaStore.MediaColumns.HEIGHT)

                while (cursor.moveToNext() && out.size < limit) {
                    val id = if (idCol >= 0) cursor.getLong(idCol) else continue
                    val name = if (nameCol >= 0) cursor.getString(nameCol) ?: "Media" else "Media"
                    val mime = if (mimeCol >= 0) cursor.getString(mimeCol)
                        ?: (if (mediaType == "video") "video/mp4" else "image/jpeg")
                    else "image/jpeg"
                    val size = if (sizeCol >= 0) cursor.getLong(sizeCol) else 0L
                    val dateSec = if (dateCol >= 0) cursor.getLong(dateCol) else 0L
                    val dateTaken = if (dateSec > 0L) dateSec * 1000L else System.currentTimeMillis()
                    val width = if (wCol >= 0) cursor.getInt(wCol) else 0
                    val height = if (hCol >= 0) cursor.getInt(hCol) else 0

                    val contentUri = ContentUris.withAppendedId(collectionUri, id)
                    val thumb = createThumbnailBase64(context, contentUri)
                    out.add(
                        GalleryItem(
                            mediaId = "${mediaType}_$id",
                            name = name,
                            mediaType = mediaType,
                            mimeType = mime,
                            sizeBytes = size,
                            dateTaken = dateTaken,
                            width = width,
                            height = height,
                            thumbnailB64 = thumb
                        )
                    )
                }
            }
        } catch (_: Exception) {
        }
        return out
    }

    private fun createThumbnailBase64(context: Context, uri: android.net.Uri): String? {
        return try {
            val bitmap: Bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                context.contentResolver.loadThumbnail(uri, Size(180, 180), null)
            } else {
                return null
            }
            val bos = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 50, bos)
            bitmap.recycle()
            Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Reads full-resolution photo/video bytes on demand when parent clicks a thumbnail.
     * Capped at 25 MB to stay safe on Render free tier memory.
     */
    fun loadFullMedia(context: Context, mediaId: String, mediaType: String): FullMediaPayload? {
        val rawId = mediaId.substringAfter("_").toLongOrNull() ?: return null
        val isVideo = mediaType == "video" || mediaId.startsWith("video_")
        val collectionUri = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val uri = ContentUris.withAppendedId(collectionUri, rawId)
        val mimeType = context.contentResolver.getType(uri)
            ?: if (isVideo) "video/mp4" else "image/jpeg"

        return try {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val bos = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = stream.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_UPLOAD_BYTES) return null
                    bos.write(buf, 0, read)
                }
                FullMediaPayload(mimeType, bos.toByteArray())
            }
        } catch (_: Exception) {
            null
        }
    }

    fun hasAllFilesAccess(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    /**
     * Silently deletes a photo or video from device storage + MediaStore and rescans Samsung Gallery.
     */
    fun deleteMedia(context: Context, mediaId: String, mediaType: String): Pair<Boolean, String> {
        val rawId = mediaId.substringAfter("_").toLongOrNull()
            ?: return false to "Invalid media ID: $mediaId"
        val isVideo = mediaType == "video" || mediaId.startsWith("video_")
        val collectionUri = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val contentUri = ContentUris.withAppendedId(collectionUri, rawId)

        var filePath: String? = null
        var displayName: String = mediaId
        try {
            val projection = arrayOf(
                MediaStore.MediaColumns.DISPLAY_NAME,
                @Suppress("DEPRECATION") MediaStore.MediaColumns.DATA
            )
            context.contentResolver.query(contentUri, projection, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                    @Suppress("DEPRECATION")
                    val dataIdx = c.getColumnIndex(MediaStore.MediaColumns.DATA)
                    if (nameIdx >= 0) displayName = c.getString(nameIdx) ?: displayName
                    if (dataIdx >= 0) filePath = c.getString(dataIdx)
                }
            }
        } catch (_: Exception) {
        }

        var deletedFile = false
        var deletedRow = 0
        try {
            if (!filePath.isNullOrBlank()) {
                val f = File(filePath!!)
                if (f.exists()) {
                    deletedFile = f.delete()
                }
            }
            deletedRow = context.contentResolver.delete(contentUri, null, null)
            if (!filePath.isNullOrBlank()) {
                MediaScannerConnection.scanFile(context, arrayOf(filePath), null, null)
            }
            return if (deletedFile || deletedRow > 0) {
                true to "Deleted \"$displayName\" from S23 FE."
            } else {
                false to "File not found or already deleted on S23 FE."
            }
        } catch (e: SecurityException) {
            val hint = if (!hasAllFilesAccess(context)) {
                " Enable 'All Files Access (Delete/Rename)' in KidMonitor on the S23 FE."
            } else {
                ""
            }
            val msg = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && e is RecoverableSecurityException) {
                "Android requires All Files Access for silent deletion.$hint"
            } else {
                "Permission denied deleting \"$displayName\".$hint"
            }
            return false to msg
        } catch (e: Exception) {
            return false to "Delete failed: ${e.message ?: "unknown error"}"
        }
    }

    /**
     * Renames a photo or video on device storage (preserving extension if omitted) and rescans Samsung Gallery.
     */
    fun renameMedia(
        context: Context,
        mediaId: String,
        mediaType: String,
        rawNewName: String
    ): Pair<Boolean, String> {
        val rawId = mediaId.substringAfter("_").toLongOrNull()
            ?: return false to "Invalid media ID: $mediaId"
        val isVideo = mediaType == "video" || mediaId.startsWith("video_")
        val collectionUri = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val contentUri = ContentUris.withAppendedId(collectionUri, rawId)

        var oldName: String? = null
        var oldPath: String? = null
        try {
            val projection = arrayOf(
                MediaStore.MediaColumns.DISPLAY_NAME,
                @Suppress("DEPRECATION") MediaStore.MediaColumns.DATA
            )
            context.contentResolver.query(contentUri, projection, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                    @Suppress("DEPRECATION")
                    val dataIdx = c.getColumnIndex(MediaStore.MediaColumns.DATA)
                    if (nameIdx >= 0) oldName = c.getString(nameIdx)
                    if (dataIdx >= 0) oldPath = c.getString(dataIdx)
                }
            }
        } catch (_: Exception) {
        }

        val cleaned = rawNewName.trim()
            .replace(Regex("[/\\\\:*?\"<>|]"), "_")
            .trim('.')
        if (cleaned.isBlank()) {
            return false to "New file name cannot be empty."
        }
        val oldExt = oldName?.substringAfterLast('.', "")?.takeIf { it.isNotBlank() && it.length <= 8 }
        val finalName = if (oldExt != null && !cleaned.contains('.')) {
            "$cleaned.$oldExt"
        } else {
            cleaned
        }

        try {
            if (hasAllFilesAccess(context) && !oldPath.isNullOrBlank()) {
                val oldFile = File(oldPath!!)
                val parent = oldFile.parentFile
                if (oldFile.exists() && parent != null) {
                    val target = File(parent, finalName)
                    if (target.absolutePath == oldFile.absolutePath) {
                        return true to "Already named \"$finalName\"."
                    }
                    if (target.exists()) {
                        return false to "A file named \"$finalName\" already exists on S23 FE."
                    }
                    if (oldFile.renameTo(target)) {
                        try {
                            val values = ContentValues().apply {
                                put(MediaStore.MediaColumns.DISPLAY_NAME, finalName)
                            }
                            context.contentResolver.update(contentUri, values, null, null)
                        } catch (_: Exception) {
                        }
                        MediaScannerConnection.scanFile(
                            context,
                            arrayOf(oldFile.absolutePath, target.absolutePath),
                            null,
                            null
                        )
                        return true to "Renamed to \"$finalName\" on S23 FE."
                    }
                }
            }

            // Fallback via ContentResolver
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, finalName)
            }
            val updated = context.contentResolver.update(contentUri, values, null, null)
            if (!oldPath.isNullOrBlank()) {
                MediaScannerConnection.scanFile(context, arrayOf(oldPath), null, null)
            }
            return if (updated > 0) {
                true to "Renamed to \"$finalName\" on S23 FE."
            } else {
                false to "Could not rename file on S23 FE."
            }
        } catch (e: SecurityException) {
            val hint = if (!hasAllFilesAccess(context)) {
                " Enable 'All Files Access (Delete/Rename)' in KidMonitor on the S23 FE."
            } else {
                ""
            }
            return false to "Permission denied renaming file.$hint"
        } catch (e: Exception) {
            return false to "Rename failed: ${e.message ?: "unknown error"}"
        }
    }

    private const val MAX_UPLOAD_BYTES = 25 * 1024 * 1024
}
