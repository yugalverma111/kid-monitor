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
import org.webrtc.VideoCapturer
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Clean, isolated WebRTC manager tuned for 4G/5G + TURN relay on Samsung Galaxy S23 FE:
 * - Every stream mode (Camera, One-Way Audio, Screen Mirroring) starts with a fresh
 *   PeerConnection, Video/AudioSource, Video/AudioTrack, and Capturer, and disposes
 *   everything cleanly on stop() so Camera & Mic work reliably every single time.
 * - Camera: 640x480 @ 24 fps, bitrate capped 200kbps–700kbps.
 * - Screen Mirroring: 480x854 @ 20 fps, bitrate capped 200kbps–750kbps.
 */
class WebRtcManager(
    private val context: Context,
    private val onStatusChange: (state: String, mode: String?, facing: String?, message: String) -> Unit
) {

    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var videoCapturer: VideoCapturer? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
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

    @Volatile
    private var isStopping = false

    private fun ensureFactory() {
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
        stop()
        currentMode = "camera"
        currentFacing = if (facing.equals("front", ignoreCase = true)) "front" else "back"
        onStatusChange(
            "connecting",
            "camera",
            currentFacing,
            "Opening $currentFacing camera (${CAMERA_WIDTH}x${CAMERA_HEIGHT} @ ${CAMERA_FPS}fps)…"
        )

        try {
            ensureFactory()
            createPeerConnection()

            val capturer = createCameraCapturer(currentFacing)
                ?: throw IllegalStateException("No $currentFacing camera available on this device.")
            videoCapturer = capturer

            val eglContext = eglBase!!.eglBaseContext
            surfaceTextureHelper = SurfaceTextureHelper.create("KidCamThread", eglContext)
            videoSource = factory!!.createVideoSource(false)
            capturer.initialize(surfaceTextureHelper, context, videoSource!!.capturerObserver)
            capturer.startCapture(CAMERA_WIDTH, CAMERA_HEIGHT, CAMERA_FPS)

            videoTrack = factory!!.createVideoTrack("kid_video_track", videoSource)
            videoTrack?.setEnabled(true)
            currentVideoSender = peerConnection?.addTrack(videoTrack, listOf("kid_stream"))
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
        val capturer = videoCapturer as? CameraVideoCapturer ?: run {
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

    @Synchronized
    fun startScreenMirror(projectionData: Intent?) {
        stop()
        currentMode = "screen"

        if (projectionData == null) {
            onStatusChange(
                "error",
                null,
                null,
                "Screen sharing not authorized — open KidMonitor on S23 FE and tap 'Authorize Screen Mirroring'."
            )
            return
        }

        onStatusChange(
            "connecting",
            "screen",
            null,
            "Starting screen mirroring (${SCREEN_WIDTH}x${SCREEN_HEIGHT} @ ${SCREEN_FPS}fps)…"
        )

        try {
            ensureFactory()
            createPeerConnection()

            val capturer = ScreenCapturerAndroid(
                projectionData,
                object : MediaProjection.Callback() {
                    override fun onStop() {
                        if (isStopping) return
                        Log.i(TAG, "MediaProjection stopped by Android system.")
                        MediaProjectionHolder.clear()
                        if (currentMode == "screen") {
                            stop()
                            onStatusChange(
                                "idle",
                                null,
                                null,
                                "Screen sharing ended — tap 'Authorize Screen Mirroring' in KidMonitor on the S23 FE to share again."
                            )
                        }
                    }
                }
            )
            videoCapturer = capturer

            val eglContext = eglBase!!.eglBaseContext
            surfaceTextureHelper = SurfaceTextureHelper.create("KidScreenThread", eglContext)
            videoSource = factory!!.createVideoSource(true)
            capturer.initialize(surfaceTextureHelper, context, videoSource!!.capturerObserver)
            capturer.startCapture(SCREEN_WIDTH, SCREEN_HEIGHT, SCREEN_FPS)

            videoTrack = factory!!.createVideoTrack("kid_screen_track", videoSource)
            videoTrack?.setEnabled(true)
            currentVideoSender = peerConnection?.addTrack(videoTrack, listOf("kid_stream"))
            applyVideoBitrateCap(currentVideoSender, SCREEN_MAX_BITRATE_BPS, SCREEN_FPS)

            createAndSendOffer("screen", "", SCREEN_MAX_BITRATE_BPS, SCREEN_FPS)
        } catch (se: SecurityException) {
            Log.e(TAG, "Screen share SecurityException", se)
            MediaProjectionHolder.clear()
            stop()
            onStatusChange(
                "error",
                null,
                null,
                "Screen sharing permission required — open KidMonitor on S23 FE and tap 'Authorize Screen Mirroring'."
            )
        } catch (e: Exception) {
            Log.e(TAG, "startScreenMirror failed", e)
            MediaProjectionHolder.clear()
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
                val isScreen = currentMode == "screen"
                if (currentMode == "camera" || isScreen) {
                    applyVideoBitrateCap(
                        currentVideoSender,
                        if (isScreen) SCREEN_MAX_BITRATE_BPS else CAMERA_MAX_BITRATE_BPS,
                        if (isScreen) SCREEN_FPS else CAMERA_FPS
                    )
                }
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

    @Synchronized
    fun stop() {
        isStopping = true
        try {
            remoteDescriptionSet = false
            pendingIceCandidates.clear()
            currentMode = null
            currentVideoSender = null

            try {
                videoCapturer?.stopCapture()
            } catch (_: Exception) {
            }
            try {
                videoCapturer?.dispose()
            } catch (_: Exception) {
            }
            videoCapturer = null

            try {
                surfaceTextureHelper?.dispose()
            } catch (_: Exception) {
            }
            surfaceTextureHelper = null

            try {
                videoTrack?.setEnabled(false)
                videoTrack?.dispose()
            } catch (_: Exception) {
            }
            videoTrack = null

            try {
                videoSource?.dispose()
            } catch (_: Exception) {
            }
            videoSource = null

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

            try {
                peerConnection?.close()
                peerConnection?.dispose()
            } catch (_: Exception) {
            }
            peerConnection = null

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
        } finally {
            isStopping = false
        }
    }

    @Synchronized
    fun release() {
        stop()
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
                        onStatusChange(
                            "error",
                            currentMode,
                            null,
                            "WebRTC connection failed even via TURN relay. Try restarting the stream."
                        )
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED,
                    PeerConnection.PeerConnectionState.CLOSED -> {
                        if (currentMode != null && !isStopping) {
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
