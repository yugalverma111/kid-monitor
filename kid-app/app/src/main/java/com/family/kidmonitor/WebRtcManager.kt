package com.family.kidmonitor

import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import android.util.Log
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpSender
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.concurrent.CopyOnWriteArrayList

/**
 * High-performance WebRTC manager tuned for 4G/5G + TURN relay on Samsung Galaxy S23 FE:
 * - Camera: 640x480 @ 24 fps, bitrate capped 200kbps–700kbps (smooth over mobile data)
 * - Screen Mirroring: 480x854 @ 20 fps, bitrate capped 200kbps–750kbps
 * - Persistent ScreenCapturerAndroid: on Stop Stream we ONLY close/detach the PeerConnection
 *   and VideoTrack instead of calling mediaProjection.stop(), so subsequent Screen Mirroring
 *   sessions reuse the active Android 14/15/16 MediaProjection without re-prompting on the phone!
 */
class WebRtcManager(
    private val context: Context,
    private val onStatusChange: (state: String, mode: String?, facing: String?, message: String) -> Unit,
    private val onScreenSessionChanged: (alive: Boolean) -> Unit = {}
) {

    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null

    // Disposable per-session camera & audio resources
    private var cameraCapturer: CameraVideoCapturer? = null
    private var cameraSurfaceHelper: SurfaceTextureHelper? = null
    private var cameraVideoSource: VideoSource? = null
    private var cameraVideoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null

    // Persistent ScreenCapturerAndroid (kept alive across Stop/Start so Android 16 doesn't re-ask)
    private var screenCapturer: ScreenCapturerAndroid? = null
    private var screenSurfaceHelper: SurfaceTextureHelper? = null
    private var screenVideoSource: VideoSource? = null
    private var screenVideoTrack: VideoTrack? = null

    @Volatile
    private var isScreenSessionAlive: Boolean = false

    private var currentVideoSender: RtpSender? = null
    private val pendingIceCandidates = CopyOnWriteArrayList<IceCandidate>()

    @Volatile
    private var remoteDescriptionSet = false

    @Volatile
    private var currentMode: String? = null

    @Volatile
    private var currentFacing: String = "back"

    @Volatile
    private var isFactoryInitialized = false

    fun hasReusableScreenSession(): Boolean =
        isScreenSessionAlive && screenCapturer != null && screenVideoSource != null

    private fun ensureFactory() {
        if (factory != null && eglBase != null) return

        if (!isFactoryInitialized) {
            val initOptions = PeerConnectionFactory.InitializationOptions.builder(context)
                .setEnableInternalTracer(false)
                .createInitializationOptions()
            PeerConnectionFactory.initialize(initOptions)
            isFactoryInitialized = true
        }

        val egl = EglBase.create()
        eglBase = egl

        val encoderFactory = DefaultVideoEncoderFactory(egl.eglBaseContext, true, true)
        val decoderFactory = DefaultVideoDecoderFactory(egl.eglBaseContext)

        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(encoderFactory)
            .setVideoDecoderFactory(decoderFactory)
            .createPeerConnectionFactory()
    }

    @Synchronized
    fun startCamera(facing: String = "back", includeAudio: Boolean = false) {
        val targetFacing = if (facing.equals("front", ignoreCase = true)) "front" else "back"

        // Fast seamless swap when switching Screen -> Camera: reuse PeerConnection & keep MediaProjection alive!
        val canSwapTrack = currentMode == "screen" &&
            peerConnection != null &&
            currentVideoSender != null &&
            factory != null &&
            eglBase != null

        if (canSwapTrack) {
            onStatusChange("connecting", "camera", targetFacing, "Switching to $targetFacing camera…")
            try {
                screenVideoTrack?.setEnabled(false)
                disposeCameraOnly()

                val capturer = createCameraCapturer(targetFacing)
                    ?: throw IllegalStateException("No $targetFacing camera available on this device.")
                cameraCapturer = capturer

                val eglContext = eglBase!!.eglBaseContext
                cameraSurfaceHelper = SurfaceTextureHelper.create("KidCamThread", eglContext)
                cameraVideoSource = factory!!.createVideoSource(false)
                capturer.initialize(cameraSurfaceHelper, context, cameraVideoSource!!.capturerObserver)
                capturer.startCapture(CAMERA_WIDTH, CAMERA_HEIGHT, CAMERA_FPS)

                cameraVideoTrack = factory!!.createVideoTrack("kid_cam_track_${System.currentTimeMillis()}", cameraVideoSource)
                cameraVideoTrack?.setEnabled(true)

                val swapped = currentVideoSender?.setTrack(cameraVideoTrack, false) == true
                if (swapped) {
                    currentMode = "camera"
                    currentFacing = targetFacing
                    applyVideoBitrateCap(currentVideoSender, CAMERA_MAX_BITRATE_BPS, CAMERA_FPS)
                    onStatusChange(
                        "live",
                        "camera",
                        currentFacing,
                        "Streaming $currentFacing camera (${CAMERA_WIDTH}x${CAMERA_HEIGHT} @ ${CAMERA_FPS}fps)"
                    )
                    return
                }
                Log.w(TAG, "RtpSender.setTrack swap to camera returned false; renegotiating.")
                disposeCameraOnly()
            } catch (se: SecurityException) {
                Log.e(TAG, "Camera swap SecurityException", se)
                disposeCameraOnly()
                screenVideoTrack?.setEnabled(true)
                onStatusChange(
                    "error",
                    currentMode,
                    currentFacing,
                    "Camera blocked by Android while-in-use restriction (${se.message}). Open KidMonitor on phone and try again."
                )
                return
            } catch (e: Exception) {
                Log.w(TAG, "Seamless camera swap failed, falling back to full offer: ${e.message}")
                disposeCameraOnly()
            }
        }

        stop()
        currentMode = "camera"
        currentFacing = targetFacing
        onStatusChange("connecting", "camera", currentFacing, "Opening $currentFacing camera (640x480 @ ${CAMERA_FPS}fps)…")

        try {
            ensureFactory()
            createPeerConnection()

            val capturer = createCameraCapturer(currentFacing)
                ?: throw IllegalStateException("No $currentFacing camera available on this device.")
            cameraCapturer = capturer

            val eglContext = eglBase!!.eglBaseContext
            cameraSurfaceHelper = SurfaceTextureHelper.create("KidCamThread", eglContext)
            cameraVideoSource = factory!!.createVideoSource(false)
            capturer.initialize(cameraSurfaceHelper, context, cameraVideoSource!!.capturerObserver)
            capturer.startCapture(CAMERA_WIDTH, CAMERA_HEIGHT, CAMERA_FPS)

            cameraVideoTrack = factory!!.createVideoTrack("kid_video_track", cameraVideoSource)
            cameraVideoTrack?.setEnabled(true)
            currentVideoSender = peerConnection?.addTrack(cameraVideoTrack, listOf("kid_stream"))
            applyVideoBitrateCap(currentVideoSender, CAMERA_MAX_BITRATE_BPS, CAMERA_FPS)

            var audioWarning = ""
            if (includeAudio) {
                try {
                    attachAudioTrack()
                } catch (e: Exception) {
                    Log.w(TAG, "Mic skipped during camera stream: ${e.message}")
                    audioWarning = " (video only — mic unavailable in background)"
                }
            }

            createAndSendOffer("camera", audioWarning, CAMERA_MAX_BITRATE_BPS, CAMERA_FPS)
        } catch (se: SecurityException) {
            Log.e(TAG, "Camera SecurityException", se)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Camera blocked by Android while-in-use restriction (${se.message}). Open KidMonitor on phone and try again."
            )
        } catch (e: Exception) {
            Log.e(TAG, "startCamera failed", e)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Camera failed to start: ${e.message ?: e.javaClass.simpleName}"
            )
        }
    }

    fun switchCamera() {
        val capturer = cameraCapturer ?: run {
            onStatusChange("error", currentMode, currentFacing, "Camera stream is not active.")
            return
        }
        currentFacing = if (currentFacing == "front") "back" else "front"
        capturer.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFront: Boolean) {
                currentFacing = if (isFront) "front" else "back"
                onStatusChange("live", "camera", currentFacing, "Streaming $currentFacing camera")
            }

            override fun onCameraSwitchError(err: String?) {
                onStatusChange("error", "camera", currentFacing, "Camera flip failed: $err")
            }
        })
    }

    @Synchronized
    fun startAudioOnly() {
        stop()
        currentMode = "audio"
        onStatusChange("connecting", "audio", null, "Opening microphone…")

        try {
            ensureFactory()
            createPeerConnection()
            attachAudioTrack()
            createAndSendOffer("audio")
        } catch (se: SecurityException) {
            Log.e(TAG, "Mic SecurityException", se)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Microphone blocked by Android while-in-use restriction (${se.message}). Open KidMonitor on phone and try again."
            )
        } catch (e: Exception) {
            Log.e(TAG, "startAudioOnly failed", e)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Microphone failed to start: ${e.message ?: e.javaClass.simpleName}"
            )
        }
    }

    /**
     * Reuses the existing ScreenCapturerAndroid/MediaProjection if already running (NO re-prompt!),
     * otherwise initializes a new one from the authorized MediaProjection token.
     */
    @Synchronized
    fun startScreenMirror(projectionData: Intent?) {
        // Fast seamless swap when switching Camera -> Screen: reuse PeerConnection & alive MediaProjection!
        val canSwapTrack = currentMode == "camera" &&
            hasReusableScreenSession() &&
            peerConnection != null &&
            currentVideoSender != null &&
            factory != null

        if (canSwapTrack) {
            onStatusChange("connecting", "screen", null, "Switching back to screen sharing…")
            try {
                audioTrack?.setEnabled(false)
                if (screenVideoTrack == null) {
                    screenVideoTrack = factory!!.createVideoTrack(
                        "kid_screen_track_${System.currentTimeMillis()}",
                        screenVideoSource
                    )
                }
                screenVideoTrack?.setEnabled(true)
                val swapped = currentVideoSender?.setTrack(screenVideoTrack, false) == true
                if (swapped) {
                    disposeCameraOnly()
                    currentMode = "screen"
                    applyVideoBitrateCap(currentVideoSender, SCREEN_MAX_BITRATE_BPS, SCREEN_FPS)
                    onStatusChange(
                        "live",
                        "screen",
                        null,
                        "Mirroring screen (${SCREEN_WIDTH}x${SCREEN_HEIGHT} @ ${SCREEN_FPS}fps)"
                    )
                    return
                }
                Log.w(TAG, "RtpSender.setTrack swap to screen returned false; renegotiating.")
            } catch (e: Exception) {
                Log.w(TAG, "Seamless screen swap failed, falling back to full offer: ${e.message}")
            }
        }

        // Close any previous PeerConnection / camera / audio WITHOUT stopping active MediaProjection
        stop()
        currentMode = "screen"

        try {
            ensureFactory()
            createPeerConnection()

            if (!hasReusableScreenSession()) {
                if (projectionData == null) {
                    throw IllegalStateException("Screen sharing permission needed on device — tap 'Send Prompt to Phone'.")
                }
                onStatusChange("connecting", "screen", null, "Starting screen mirroring (${SCREEN_WIDTH}x${SCREEN_HEIGHT} @ ${SCREEN_FPS}fps)…")

                val capturer = ScreenCapturerAndroid(
                    projectionData,
                    object : MediaProjection.Callback() {
                        override fun onStop() {
                            Log.i(TAG, "MediaProjection stopped by Android system.")
                            handleSystemProjectionStop()
                        }
                    }
                )
                val eglContext = eglBase!!.eglBaseContext
                val surfHelper = SurfaceTextureHelper.create("KidScreenThread", eglContext)
                val source = factory!!.createVideoSource(true)
                capturer.initialize(surfHelper, context, source.capturerObserver)
                capturer.startCapture(SCREEN_WIDTH, SCREEN_HEIGHT, SCREEN_FPS)

                screenCapturer = capturer
                screenSurfaceHelper = surfHelper
                screenVideoSource = source
                isScreenSessionAlive = true
                onScreenSessionChanged(true)
            } else {
                onStatusChange("connecting", "screen", null, "Resuming screen mirroring…")
            }

            // Create a fresh track bound to the persistent screenVideoSource
            screenVideoTrack = factory!!.createVideoTrack("kid_screen_track_${System.currentTimeMillis()}", screenVideoSource)
            screenVideoTrack?.setEnabled(true)
            currentVideoSender = peerConnection?.addTrack(screenVideoTrack, listOf("kid_stream"))
            applyVideoBitrateCap(currentVideoSender, SCREEN_MAX_BITRATE_BPS, SCREEN_FPS)

            createAndSendOffer("screen", "", SCREEN_MAX_BITRATE_BPS, SCREEN_FPS)
        } catch (se: SecurityException) {
            Log.e(TAG, "Screen share SecurityException", se)
            teardownScreenCapturer()
            MediaProjectionHolder.clear()
            onScreenSessionChanged(false)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Screen sharing permission needed on device (${se.message})."
            )
        } catch (e: IllegalStateException) {
            Log.e(TAG, "Screen share IllegalStateException", e)
            teardownScreenCapturer()
            MediaProjectionHolder.clear()
            onScreenSessionChanged(false)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                e.message ?: "Screen sharing permission needed on device."
            )
        } catch (e: Exception) {
            Log.e(TAG, "startScreenMirror failed", e)
            teardownScreenCapturer()
            MediaProjectionHolder.clear()
            onScreenSessionChanged(false)
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Screen sharing failed: ${e.message ?: e.javaClass.simpleName}"
            )
        }
    }

    fun handleAnswer(sdp: String) {
        val pc = peerConnection ?: return
        if (remoteDescriptionSet || pc.remoteDescription != null) return
        val answer = SessionDescription(SessionDescription.Type.ANSWER, sdp)
        pc.setRemoteDescription(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription?) {}
            override fun onSetSuccess() {
                remoteDescriptionSet = true
                flushPendingIceCandidates(pc)
                // Re-apply bitrate cap once remote SDP is negotiated
                val isScreen = currentMode == "screen"
                applyVideoBitrateCap(
                    currentVideoSender,
                    if (isScreen) SCREEN_MAX_BITRATE_BPS else CAMERA_MAX_BITRATE_BPS,
                    if (isScreen) SCREEN_FPS else CAMERA_FPS
                )
            }
            override fun onCreateFailure(err: String?) {}
            override fun onSetFailure(err: String?) {
                onStatusChange("error", currentMode, null, "SDP answer error: $err")
            }
        }, answer)
    }

    fun handleIceCandidate(sdpMid: String, sdpMLineIndex: Int, candidate: String) {
        val ice = IceCandidate(sdpMid, sdpMLineIndex, candidate)
        val pc = peerConnection
        if (pc != null && remoteDescriptionSet) {
            pc.addIceCandidate(ice)
        } else {
            pendingIceCandidates.add(ice)
        }
    }

    private fun flushPendingIceCandidates(pc: PeerConnection) {
        val queued = pendingIceCandidates.toList()
        pendingIceCandidates.clear()
        for (ice in queued) {
            pc.addIceCandidate(ice)
        }
    }

    /**
     * Stops the active WebRTC PeerConnection, camera, and mic tracks cleanly.
     * Intentionally KEEPS the active ScreenCapturerAndroid / MediaProjection alive in standby
     * so restarting Screen Mirroring does NOT re-prompt on Android 14/15/16!
     */
    @Synchronized
    fun stop() {
        remoteDescriptionSet = false
        pendingIceCandidates.clear()
        val wasMode = currentMode
        currentMode = null

        // Detach track from RtpSender cleanly before closing PeerConnection
        try {
            currentVideoSender?.setTrack(null, false)
        } catch (_: Exception) {
        }
        currentVideoSender = null

        // Pause/dispose only the screen VideoTrack (do NOT stop ScreenCapturerAndroid!)
        try {
            screenVideoTrack?.setEnabled(false)
            screenVideoTrack?.dispose()
        } catch (_: Exception) {
        }
        screenVideoTrack = null

        // Fully clean up camera resources
        disposeCameraOnly()

        // Fully clean up audio resources
        try {
            audioTrack?.setEnabled(false)
            audioTrack?.dispose()
        } catch (_: Exception) {
        }
        audioTrack = null

        try {
            audioSource?.dispose()
        } catch (_: Exception) {
        }
        audioSource = null

        // Close and dispose PeerConnection
        try {
            peerConnection?.close()
            peerConnection?.dispose()
        } catch (_: Exception) {
        }
        peerConnection = null

        // Only dispose factory & eglBase when no reusable MediaProjection capturer is held alive
        if (!isScreenSessionAlive) {
            try {
                factory?.dispose()
            } catch (_: Exception) {
            }
            factory = null

            try {
                eglBase?.release()
            } catch (_: Exception) {
            }
            eglBase = null
        }
        if (wasMode != null) {
            Log.d(TAG, "Stopped WebRTC session (was=$wasMode, screenAlive=$isScreenSessionAlive)")
        }
    }

    private fun disposeCameraOnly() {
        try {
            cameraCapturer?.stopCapture()
        } catch (_: Exception) {
        }
        try {
            cameraCapturer?.dispose()
        } catch (_: Exception) {
        }
        cameraCapturer = null

        try {
            cameraSurfaceHelper?.dispose()
        } catch (_: Exception) {
        }
        cameraSurfaceHelper = null

        try {
            cameraVideoTrack?.setEnabled(false)
            cameraVideoTrack?.dispose()
        } catch (_: Exception) {
        }
        cameraVideoTrack = null

        try {
            cameraVideoSource?.dispose()
        } catch (_: Exception) {
        }
        cameraVideoSource = null
    }

    private fun handleSystemProjectionStop() {
        val wasScreenActive: Boolean
        synchronized(this) {
            wasScreenActive = currentMode == "screen"
            teardownScreenCapturer()
            MediaProjectionHolder.clear()
        }
        onScreenSessionChanged(false)
        if (wasScreenActive) {
            stop()
        }
        onStatusChange(
            "idle",
            null,
            null,
            "Screen sharing stopped or expired — tap 'Send Prompt to Phone' to re-authorize."
        )
    }

    /**
     * Explicit revocation called only when parent/user taps "Revoke Screen Sharing" on the phone.
     */
    @Synchronized
    fun releaseScreenSession() {
        teardownScreenCapturer()
        onScreenSessionChanged(false)
        if (currentMode == "screen") {
            stop()
        }
    }

    /**
     * Full teardown called on Service destroy / unpair. Stops MediaProjection completely.
     */
    @Synchronized
    fun release() {
        teardownScreenCapturer()
        stop()
    }

    private fun teardownScreenCapturer() {
        isScreenSessionAlive = false
        try {
            screenVideoTrack?.setEnabled(false)
            screenVideoTrack?.dispose()
        } catch (_: Exception) {
        }
        screenVideoTrack = null

        try {
            screenCapturer?.stopCapture()
        } catch (_: Exception) {
        }
        try {
            screenCapturer?.dispose()
        } catch (_: Exception) {
        }
        screenCapturer = null

        try {
            screenSurfaceHelper?.dispose()
        } catch (_: Exception) {
        }
        screenSurfaceHelper = null

        try {
            screenVideoSource?.dispose()
        } catch (_: Exception) {
        }
        screenVideoSource = null
    }

    private fun applyVideoBitrateCap(sender: RtpSender?, maxBitrateBps: Int, maxFps: Int) {
        sender ?: return
        try {
            val params = sender.parameters ?: return
            if (params.encodings.isEmpty()) return
            for (enc in params.encodings) {
                enc.minBitrateBps = MIN_VIDEO_BITRATE_BPS
                enc.maxBitrateBps = maxBitrateBps
                enc.maxFramerate = maxFps
            }
            sender.parameters = params
        } catch (e: Exception) {
            Log.w(TAG, "Bitrate cap skipped: ${e.message}")
        }
    }

    private fun attachAudioTrack() {
        audioSource = factory!!.createAudioSource(MediaConstraints())
        audioTrack = factory!!.createAudioTrack("kid_audio_track", audioSource)
        audioTrack?.setEnabled(true)
        peerConnection?.addTrack(audioTrack, listOf("kid_stream"))
    }

    private fun createPeerConnection() {
        remoteDescriptionSet = false
        pendingIceCandidates.clear()

        val iceServers = listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:openrelay.metered.ca:80").createIceServer(),
            PeerConnection.IceServer.builder("turn:openrelay.metered.ca:80")
                .setUsername("openrelayproject")
                .setPassword("openrelayproject")
                .createIceServer(),
            PeerConnection.IceServer.builder("turn:openrelay.metered.ca:443")
                .setUsername("openrelayproject")
                .setPassword("openrelayproject")
                .createIceServer(),
            PeerConnection.IceServer.builder("turn:openrelay.metered.ca:443?transport=tcp")
                .setUsername("openrelayproject")
                .setPassword("openrelayproject")
                .createIceServer(),
            PeerConnection.IceServer.builder("turns:openrelay.metered.ca:443?transport=tcp")
                .setUsername("openrelayproject")
                .setPassword("openrelayproject")
                .createIceServer()
        )
        val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            iceTransportsType = PeerConnection.IceTransportsType.ALL
        }

        peerConnection = factory!!.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate?) {
                if (candidate == null) return
                val payload = JSONObject().apply {
                    put("type", "ice_candidate")
                    put("from", "kid")
                    put(
                        "candidate",
                        JSONObject().apply {
                            put("sdpMid", candidate.sdpMid)
                            put("sdpMLineIndex", candidate.sdpMLineIndex)
                            put("candidate", candidate.sdp)
                        }
                    )
                }
                ServerClient.sendWsJson(payload)
            }

            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                when (newState) {
                    PeerConnection.PeerConnectionState.CONNECTED -> {
                        val mode = currentMode
                        val label = when (mode) {
                            "camera" -> "Streaming $currentFacing camera (${CAMERA_WIDTH}x${CAMERA_HEIGHT} @ ${CAMERA_FPS}fps)"
                            "audio" -> "Streaming live audio"
                            "screen" -> "Mirroring screen (${SCREEN_WIDTH}x${SCREEN_HEIGHT} @ ${SCREEN_FPS}fps)"
                            else -> "Connected"
                        }
                        onStatusChange("live", mode, if (mode == "camera") currentFacing else null, label)
                    }
                    PeerConnection.PeerConnectionState.FAILED -> {
                        onStatusChange("error", currentMode, null, "WebRTC connection failed even via TURN relay. Try restarting the stream.")
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED,
                    PeerConnection.PeerConnectionState.CLOSED -> {
                        if (currentMode != null) {
                            onStatusChange("idle", null, null, "Stream ended.")
                        }
                    }
                    else -> {}
                }
            }

            override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) {}
            override fun onIceConnectionReceivingChange(b: Boolean) {}
            override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(arr: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: org.webrtc.MediaStream?) {}
            override fun onRemoveStream(stream: org.webrtc.MediaStream?) {}
            override fun onDataChannel(dc: org.webrtc.DataChannel?) {}
            override fun onRenegotiationNeeded() {}
        })
    }

    private fun createAndSendOffer(
        mode: String,
        extraSuffix: String = "",
        maxBitrateBps: Int = CAMERA_MAX_BITRATE_BPS,
        maxFps: Int = CAMERA_FPS
    ) {
        val pc = peerConnection ?: return
        val constraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "false"))
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }

        pc.createOffer(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription?) {
                if (desc == null) return
                pc.setLocalDescription(object : SdpObserver {
                    override fun onCreateSuccess(d: SessionDescription?) {}
                    override fun onSetSuccess() {
                        if (mode == "camera" || mode == "screen") {
                            applyVideoBitrateCap(currentVideoSender, maxBitrateBps, maxFps)
                        }
                    }
                    override fun onCreateFailure(err: String?) {}
                    override fun onSetFailure(err: String?) {}
                }, desc)

                val offer = JSONObject().apply {
                    put("type", "webrtc_offer")
                    put("sdp", desc.description)
                    put("mode", mode)
                    put("facing", currentFacing)
                    put("note", extraSuffix)
                    put("timestamp", System.currentTimeMillis())
                }
                val sent = ServerClient.sendWsJson(offer)
                if (!sent) {
                    onStatusChange("error", mode, null, "WebSocket disconnected before sending offer.")
                } else if (extraSuffix.isNotEmpty()) {
                    onStatusChange("connecting", mode, currentFacing, "Negotiating stream$extraSuffix")
                }
            }

            override fun onCreateFailure(err: String?) {
                onStatusChange("error", mode, null, "Failed to create offer: $err")
            }

            override fun onSetSuccess() {}
            override fun onSetFailure(err: String?) {}
        }, constraints)
    }

    private fun createCameraCapturer(facing: String): CameraVideoCapturer? {
        val wantFront = facing.equals("front", ignoreCase = true)

        try {
            if (Camera2Enumerator.isSupported(context)) {
                val c2 = Camera2Enumerator(context)
                val preferred = c2.deviceNames.firstOrNull {
                    if (wantFront) c2.isFrontFacing(it) else c2.isBackFacing(it)
                } ?: c2.deviceNames.firstOrNull()
                if (preferred != null) {
                    c2.createCapturer(preferred, null)?.let { return it }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Camera2Enumerator failed, trying Camera1: ${e.message}")
        }

        return try {
            val c1 = Camera1Enumerator(false)
            val preferred = c1.deviceNames.firstOrNull {
                if (wantFront) c1.isFrontFacing(it) else c1.isBackFacing(it)
            } ?: c1.deviceNames.firstOrNull()
            preferred?.let { c1.createCapturer(it, null) }
        } catch (e: Exception) {
            Log.w(TAG, "Camera1Enumerator failed: ${e.message}")
            null
        }
    }

    companion object {
        private const val TAG = "KidWebRtcManager"
        private const val CAMERA_WIDTH = 640
        private const val CAMERA_HEIGHT = 480
        private const val CAMERA_FPS = 24
        private const val SCREEN_WIDTH = 480
        private const val SCREEN_HEIGHT = 854
        private const val SCREEN_FPS = 20
        private const val MIN_VIDEO_BITRATE_BPS = 200_000
        private const val CAMERA_MAX_BITRATE_BPS = 700_000
        private const val SCREEN_MAX_BITRATE_BPS = 750_000
    }
}
