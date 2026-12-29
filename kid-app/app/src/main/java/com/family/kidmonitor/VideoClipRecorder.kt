package com.family.kidmonitor

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Off-main-thread Camera2 + MediaRecorder short video clip recorder.
 * Records lightweight compressed MP4 (640x480 H.264 @ 700kbps, 24fps, AAC audio if permitted),
 * uploads immediately to the server, and deletes the temporary file right after.
 */
object VideoClipRecorder {

    private const val TAG = "KidVideoClipRecorder"
    private const val MAX_UPLOAD_BYTES = 24 * 1024 * 1024
    private val recording = AtomicBoolean(false)

    fun isRecording(): Boolean = recording.get()

    @SuppressLint("MissingPermission")
    fun recordClip(
        context: Context,
        facing: String,
        durationSec: Int,
        includeAudio: Boolean,
        onResult: (ok: Boolean, message: String) -> Unit
    ) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            onResult(false, "Camera permission not granted on S23 FE.")
            return
        }
        if (!recording.compareAndSet(false, true)) {
            onResult(false, "Another video clip is already recording.")
            return
        }

        val safeDurSec = durationSec.coerceIn(5, 60)
        val wantFront = facing.equals("front", ignoreCase = true)
        val camLabel = if (wantFront) "front" else "back"
        val startedAt = System.currentTimeMillis()
        val outputFile = File(context.cacheDir, "clip_${startedAt}_$camLabel.mp4")

        val thread = HandlerThread("KidVideoClipThread").apply { start() }
        val handler = Handler(thread.looper)

        var cameraDevice: CameraDevice? = null
        var captureSession: CameraCaptureSession? = null
        var mediaRecorder: MediaRecorder? = null
        val finished = AtomicBoolean(false)

        fun cleanup(deleteFile: Boolean = false) {
            try {
                captureSession?.close()
            } catch (_: Exception) {
            }
            captureSession = null
            try {
                cameraDevice?.close()
            } catch (_: Exception) {
            }
            cameraDevice = null
            try {
                mediaRecorder?.reset()
                mediaRecorder?.release()
            } catch (_: Exception) {
            }
            mediaRecorder = null
            try {
                thread.quitSafely()
            } catch (_: Exception) {
            }
            if (deleteFile) {
                try {
                    if (outputFile.exists()) outputFile.delete()
                } catch (_: Exception) {
                }
            }
            recording.set(false)
        }

        fun finishAndUpload() {
            if (!finished.compareAndSet(false, true)) return
            val recorder = mediaRecorder
            var stopOk = false
            try {
                recorder?.stop()
                stopOk = true
            } catch (e: Exception) {
                Log.w(TAG, "MediaRecorder stop warning: ${e.message}")
            }
            cleanup(deleteFile = !stopOk)

            if (!stopOk || !outputFile.exists() || outputFile.length() <= 1024L) {
                try {
                    outputFile.delete()
                } catch (_: Exception) {
                }
                onResult(false, "Recorded clip was empty or interrupted.")
                return
            }
            if (outputFile.length() > MAX_UPLOAD_BYTES) {
                try {
                    outputFile.delete()
                } catch (_: Exception) {
                }
                onResult(false, "Video clip exceeded 24 MB upload limit.")
                return
            }

            CoroutineScope(Dispatchers.IO).launch {
                try {
                    val bytes = outputFile.readBytes()
                    val ok = ServerClient.uploadVideoClipBlocking(
                        context = context,
                        camera = camLabel,
                        durationSec = safeDurSec,
                        bytes = bytes,
                        timestamp = startedAt
                    )
                    onResult(
                        ok,
                        if (ok) "Video clip uploaded (${safeDurSec}s, ${bytes.size / 1024} KB)"
                        else "Video clip upload failed."
                    )
                } catch (e: Exception) {
                    onResult(false, "Video clip upload error: ${e.message}")
                } finally {
                    try {
                        outputFile.delete()
                    } catch (_: Exception) {
                    }
                }
            }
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

            val canRecordAudio = includeAudio &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED

            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(context)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
            mediaRecorder = recorder

            if (canRecordAudio) {
                recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            }
            recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setOutputFile(outputFile.absolutePath)
            recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            recorder.setVideoSize(640, 480)
            recorder.setVideoFrameRate(24)
            recorder.setVideoEncodingBitRate(700_000)
            if (canRecordAudio) {
                recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                recorder.setAudioEncodingBitRate(64_000)
                recorder.setAudioSamplingRate(44_100)
            }
            recorder.setOrientationHint(if (wantFront) 270 else 90)
            recorder.prepare()

            val recorderSurface = recorder.surface

            manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    cameraDevice = device
                    try {
                        @Suppress("DEPRECATION")
                        device.createCaptureSession(
                            listOf(recorderSurface),
                            object : CameraCaptureSession.StateCallback() {
                                override fun onConfigured(session: CameraCaptureSession) {
                                    captureSession = session
                                    try {
                                        val req = device.createCaptureRequest(
                                            CameraDevice.TEMPLATE_RECORD
                                        ).apply {
                                            addTarget(recorderSurface)
                                            set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                                        }.build()
                                        session.setRepeatingRequest(req, null, handler)
                                        recorder.start()
                                        handler.postDelayed({ finishAndUpload() }, safeDurSec * 1000L)
                                    } catch (e: Exception) {
                                        if (finished.compareAndSet(false, true)) {
                                            cleanup(deleteFile = true)
                                            onResult(false, "Clip capture failed: ${e.message}")
                                        }
                                    }
                                }

                                override fun onConfigureFailed(session: CameraCaptureSession) {
                                    if (finished.compareAndSet(false, true)) {
                                        cleanup(deleteFile = true)
                                        onResult(false, "Video clip camera config failed.")
                                    }
                                }
                            },
                            handler
                        )
                    } catch (e: Exception) {
                        if (finished.compareAndSet(false, true)) {
                            cleanup(deleteFile = true)
                            onResult(false, "Clip session error: ${e.message}")
                        }
                    }
                }

                override fun onDisconnected(device: CameraDevice) {
                    if (finished.compareAndSet(false, true)) {
                        cleanup(deleteFile = true)
                        onResult(false, "Camera disconnected during clip recording.")
                    }
                }

                override fun onError(device: CameraDevice, error: Int) {
                    if (finished.compareAndSet(false, true)) {
                        cleanup(deleteFile = true)
                        onResult(false, "Camera error $error during clip recording.")
                    }
                }
            }, handler)
        } catch (se: SecurityException) {
            cleanup(deleteFile = true)
            onResult(false, "Camera/mic blocked in background (${se.message}).")
        } catch (e: Exception) {
            Log.w(TAG, "recordClip failed: ${e.message}")
            cleanup(deleteFile = true)
            onResult(false, "Clip recording failed: ${e.message ?: e.javaClass.simpleName}")
        }
    }
}
