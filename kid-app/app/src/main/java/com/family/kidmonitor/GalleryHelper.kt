package com.family.kidmonitor

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream

object GalleryHelper {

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

    fun collectRecentMedia(context: Context, maxImages: Int = 36, maxVideos: Int = 12): List<GalleryItem> {
        if (!hasPermission(context)) return emptyList()
        val items = mutableListOf<GalleryItem>()
        items.addAll(queryBucket(context, "image", maxImages))
        items.addAll(queryBucket(context, "video", maxVideos))
        return items.sortedByDescending { it.dateTaken }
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
                context.contentResolver.loadThumbnail(uri, Size(160, 160), null)
            } else {
                return null
            }
            val bos = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 58, bos)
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

    private const val MAX_UPLOAD_BYTES = 25 * 1024 * 1024
}
