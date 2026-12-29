package com.family.kidmonitor

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.util.Base64
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight off-main-thread Camera2 one-shot snapshot capturer.
 * Opens camera -> captures one compressed 640x480 JPEG -> closes immediately so camera
 * hardware is never held locked and battery/lag impact stays minimal.
 */
object SnapshotCapturer {

    private const val TAG = "KidSnapshotCapturer"
    private val capturing = AtomicBoolean(false)

    @SuppressLint("MissingPermission")
    fun captureSingle(
        context: Context,
        facing: String,
        onResult: (ok: Boolean, message: String) -> Unit
    ) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            onResult(false, "Camera permission not granted on S23 FE.")
            return
        }
        if (!capturing.compareAndSet(false, true)) {
            return
        }

        val thread = HandlerThread("KidSnapshotThread").apply { start() }
        val handler = Handler(thread.looper)
        val wantFront = facing.equals("front", ignoreCase = true)

        var cameraDevice: CameraDevice? = null
        var imageReader: ImageReader? = null

        fun cleanup() {
            try {
                cameraDevice?.close()
            } catch (_: Exception) {
            }
            cameraDevice = null
            try {
                imageReader?.close()
            } catch (_: Exception) {
            }
            imageReader = null
            try {
                thread.quitSafely()
            } catch (_: Exception) {
            }
            capturing.set(false)
        }

        try {
            val manager = context.getSystemService(CameraManager::class.java)
                ?: throw IllegalStateException("CameraManager unavailable")

            val targetLens = if (wantFront) {
                CameraCharacteristics.LENS_FACING_FRONT
            } else {
                CameraCharacteristics.LENS_FACING_BACK
            }
            val cameraId = manager.cameraIdList.firstOrNull { id ->
                manager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.LENS_FACING) == targetLens
            } ?: manager.cameraIdList.firstOrNull()
                ?: throw IllegalStateException("No camera found on device")

            val reader = ImageReader.newInstance(640, 480, ImageFormat.JPEG, 2)
            imageReader = reader
            val handled = AtomicBoolean(false)

            reader.setOnImageAvailableListener({ r ->
                if (!handled.compareAndSet(false, true)) return@setOnImageAvailableListener
                val image = try {
                    r.acquireLatestImage()
                } catch (_: Exception) {
                    null
                }
                if (image == null) {
                    cleanup()
                    onResult(false, "No image frame received.")
                    return@setOnImageAvailableListener
                }
                try {
                    val buf = image.planes[0].buffer
                    val rawBytes = ByteArray(buf.remaining())
                    buf.get(rawBytes)
                    image.close()

                    // Compress and upload immediately on its own Dispatchers.IO coroutine
                    // so camera closes instantaneously and 10s snapshots arrive in real time!
                    CoroutineScope(Dispatchers.IO).launch {
                        try {
                            val compressed = compressJpeg(rawBytes)
                            val b64 = Base64.encodeToString(compressed, Base64.NO_WRAP)
                            ServerClient.uploadSnapshot(
                                context = context,
                                camera = if (wantFront) "front" else "back",
                                imageB64 = b64,
                                sizeBytes = compressed.size
                            ) { ok ->
                                onResult(
                                    ok,
                                    if (ok) "Snapshot sent (${compressed.size / 1024} KB)" else "Snapshot upload failed."
                                )
                            }
                        } catch (e: Exception) {
                            onResult(false, "Snapshot upload error: ${e.message}")
                        }
                    }
                } catch (e: Exception) {
                    onResult(false, "Snapshot encode failed: ${e.message}")
                } finally {
                    cleanup()
                }
            }, handler)

            manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    cameraDevice = device
                    try {
                        @Suppress("DEPRECATION")
                        device.createCaptureSession(
                            listOf(reader.surface),
                            object : CameraCaptureSession.StateCallback() {
                                override fun onConfigured(session: CameraCaptureSession) {
                                    try {
                                        val req = device.createCaptureRequest(
                                            CameraDevice.TEMPLATE_STILL_CAPTURE
                                        ).apply {
                                            addTarget(reader.surface)
                                            set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                                            set(
                                                CaptureRequest.JPEG_ORIENTATION,
                                                if (wantFront) 270 else 90
                                            )
                                        }.build()
                                        session.capture(req, null, handler)
                                    } catch (e: Exception) {
                                        cleanup()
                                        onResult(false, "Snapshot capture error: ${e.message}")
                                    }
                                }

                                override fun onConfigureFailed(session: CameraCaptureSession) {
                                    cleanup()
                                    onResult(false, "Camera session config failed.")
                                }
                            },
                            handler
                        )
                    } catch (e: Exception) {
                        cleanup()
                        onResult(false, "Snapshot session error: ${e.message}")
                    }
                }

                override fun onDisconnected(device: CameraDevice) {
                    cleanup()
                    onResult(false, "Camera disconnected.")
                }

                override fun onError(device: CameraDevice, error: Int) {
                    cleanup()
                    onResult(false, "Camera error code $error.")
                }
            }, handler)

            // Safety timeout so thread/camera never leaks if a device hangs
            handler.postDelayed({
                if (capturing.get() && !handled.get()) {
                    cleanup()
                    onResult(false, "Snapshot timed out.")
                }
            }, 8_000L)
        } catch (se: SecurityException) {
            cleanup()
            onResult(false, "Camera blocked in background (${se.message}).")
        } catch (e: Exception) {
            Log.w(TAG, "Snapshot failed: ${e.message}")
            cleanup()
            onResult(false, "Snapshot failed: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun compressJpeg(input: ByteArray): ByteArray {
        val bmp = BitmapFactory.decodeByteArray(input, 0, input.size) ?: return input
        val maxW = 640
        val scaled = if (bmp.width > maxW) {
            val h = ((bmp.height.toFloat() / bmp.width) * maxW).toInt().coerceAtLeast(1)
            Bitmap.createScaledBitmap(bmp, maxW, h, true).also { bmp.recycle() }
        } else {
            bmp
        }
        val bos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 60, bos)
        scaled.recycle()
        return bos.toByteArray()
    }
}
