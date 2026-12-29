package com.family.kidmonitor

import android.content.Context
import android.media.AudioManager
import android.media.MediaRecorder
import android.util.Log
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Isolated Audio-Only WebRTC Pipeline for Live One-Way Mic (Ambient Listen).
 * - Completely independent from Camera / Screen Sharing (WebRtcManager).
 * - Uses standard MediaRecorder.AudioSource.MIC via JavaAudioDeviceModule.
 * - Detects active GSM call mode via AudioManager and emits a non-fatal status note
 *   ("Ambient mic active — call audio may be limited on earpiece mode") without crashing.
 */
class AmbientAudioManager(
    private val context: Context,
    private val onStatusChange: (state: String, message: String, inCallNote: Boolean) -> Unit
) {

    private var factory: PeerConnectionFactory? = null
    private var audioDeviceModule: JavaAudioDeviceModule? = null
    private var peerConnection: PeerConnection? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private val pendingIceCandidates = CopyOnWriteArrayList<IceCandidate>()

    @Volatile
    private var remoteDescriptionSet = false

    @Volatile
    private var isFactoryInitialized = false

    @Volatile
    private var active = false

    fun isActive(): Boolean = active

    private fun isPhoneInCall(): Boolean {
        return try {
            val am = context.getSystemService(AudioManager::class.java) ?: return false
            am.mode == AudioManager.MODE_IN_CALL ||
                am.mode == AudioManager.MODE_IN_COMMUNICATION ||
                am.mode == AudioManager.MODE_RINGTONE
        } catch (_: Exception) {
            false
        }
    }

    private fun ensureFactory() {
        if (!isFactoryInitialized) {
            val initOptions = PeerConnectionFactory.InitializationOptions.builder(context)
                .setEnableInternalTracer(false)
                .createInitializationOptions()
            PeerConnectionFactory.initialize(initOptions)
            isFactoryInitialized = true
        }
        if (factory == null) {
            val adm = try {
                JavaAudioDeviceModule.builder(context)
                    .setAudioSource(MediaRecorder.AudioSource.MIC)
                    .setUseHardwareAcousticEchoCanceler(false)
                    .setUseHardwareNoiseSuppressor(false)
                    .createAudioDeviceModule()
            } catch (e: Exception) {
                Log.w(TAG, "Custom JavaAudioDeviceModule fallback: ${e.message}")
                null
            }
            audioDeviceModule = adm

            val builder = PeerConnectionFactory.builder()
            if (adm != null) builder.setAudioDeviceModule(adm)
            factory = builder.createPeerConnectionFactory()
        }
    }

    @Synchronized
    fun startAmbientListen() {
        stop()
        active = true
        val inCall = isPhoneInCall()
        onStatusChange(
            "connecting",
            if (inCall) {
                "Connecting ambient mic (call active — audio may be limited on earpiece mode)…"
            } else {
                "Opening ambient microphone…"
            },
            inCall
        )

        try {
            ensureFactory()
            createPeerConnection()

            val constraints = MediaConstraints().apply {
                optional.add(MediaConstraints.KeyValuePair("googEchoCancellation", "false"))
                optional.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
                optional.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "false"))
                optional.add(MediaConstraints.KeyValuePair("googHighpassFilter", "true"))
            }
            audioSource = factory!!.createAudioSource(constraints)
            audioTrack = factory!!.createAudioTrack(
                "kid_ambient_audio_${System.currentTimeMillis()}",
                audioSource
            )
            audioTrack?.setEnabled(true)
            peerConnection?.addTrack(audioTrack, listOf("kid_ambient_stream"))

            createAndSendOffer(inCall)
        } catch (se: SecurityException) {
            Log.e(TAG, "Ambient mic SecurityException", se)
            stop()
            onStatusChange(
                "error",
                "Ambient mic blocked by Android while-in-use restriction (${se.message}). Open KidMonitor on phone and try again.",
                false
            )
        } catch (t: Throwable) {
            Log.e(TAG, "startAmbientListen failed", t)
            stop()
            onStatusChange(
                "error",
                "Ambient mic failed: ${t.javaClass.simpleName}: ${t.message ?: "unknown"}",
                false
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
            }
            override fun onCreateFailure(err: String?) {}
            override fun onSetFailure(err: String?) {
                onStatusChange("error", "Ambient SDP answer error: $err", false)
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
        active = false
        remoteDescriptionSet = false
        pendingIceCandidates.clear()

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
    }

    @Synchronized
    fun release() {
        stop()
        try {
            factory?.dispose()
        } catch (_: Exception) {
        }
        factory = null
        try {
            audioDeviceModule?.release()
        } catch (_: Exception) {
        }
        audioDeviceModule = null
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
                    put("type", "ambient_ice_candidate")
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
                        val inCall = isPhoneInCall()
                        val msg = if (inCall) {
                            "Ambient mic active — call audio may be limited on earpiece mode"
                        } else {
                            "Listening live (ambient mic)"
                        }
                        onStatusChange("live", msg, inCall)
                    }
                    PeerConnection.PeerConnectionState.FAILED -> {
                        onStatusChange(
                            "error",
                            "Ambient mic WebRTC connection failed via TURN relay. Try again.",
                            false
                        )
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED,
                    PeerConnection.PeerConnectionState.CLOSED -> {
                        if (active) {
                            active = false
                            onStatusChange("idle", "Ambient mic stopped.", false)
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

    private fun createAndSendOffer(inCall: Boolean) {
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
                    override fun onSetSuccess() {}
                    override fun onCreateFailure(err: String?) {}
                    override fun onSetFailure(err: String?) {}
                }, desc)

                val offer = JSONObject().apply {
                    put("type", "ambient_offer")
                    put("sdp", desc.description)
                    put("inCall", inCall)
                    put("timestamp", System.currentTimeMillis())
                }
                val sent = ServerClient.sendWsJson(offer)
                if (!sent) {
                    onStatusChange("error", "WebSocket disconnected before sending ambient offer.", false)
                }
            }

            override fun onCreateFailure(err: String?) {
                onStatusChange("error", "Failed to create ambient offer: $err", false)
            }

            override fun onSetSuccess() {}
            override fun onSetFailure(err: String?) {}
        }, constraints)
    }

    companion object {
        private const val TAG = "KidAmbientAudio"
    }
}
