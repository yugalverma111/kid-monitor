import { useCallback, useEffect, useRef, useState } from 'react';

const RTC_CONFIG = {
  iceTransportPolicy: 'all',
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:openrelay.metered.ca:80' },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turns:openrelay.metered.ca:443?transport=tcp',
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
};

function pickAudioMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/**
 * Completely isolated hook managing Live One-Way Mic (Ambient Listen) WebRTC session.
 * Persists across dashboard tab switches (Overview / Calls / Live Monitor).
 */
export default function useAmbientMic({ device, subscribeWs, sendWsMessage, wsConnected }) {
  const audioRef = useRef(null);
  const pcRef = useRef(null);
  const pendingIceRef = useRef([]);
  const remoteDescSetRef = useRef(false);
  const streamRef = useRef(null);

  // Audio level meter refs
  const audioCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const rafRef = useRef(null);

  // MediaRecorder refs
  const recorderRef = useRef(null);
  const recChunksRef = useRef([]);
  const recTimerRef = useRef(null);

  const [state, setState] = useState('idle'); // idle | connecting | live | error
  const [message, setMessage] = useState('Ambient mic ready (independent of camera & screen).');
  const [inCallNote, setInCallNote] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [level, setLevel] = useState(0); // 0..100
  const [isRecording, setIsRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const [savedNotice, setSavedNotice] = useState('');

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.muted = muted;
      audioRef.current.volume = volume;
    }
  }, [muted, volume]);

  const stopMeter = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    setLevel(0);
  }, []);

  const startMeter = useCallback(
    (stream) => {
      stopMeter();
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        audioCtxRef.current = ctx;
        analyserRef.current = analyser;
        const data = new Uint8Array(analyser.frequencyBinCount);

        const tick = () => {
          if (!analyserRef.current) return;
          analyserRef.current.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i += 1) {
            const v = (data[i] - 128) / 128;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / data.length);
          const pct = Math.min(100, Math.round(rms * 320));
          setLevel(pct);
          rafRef.current = requestAnimationFrame(tick);
        };
        tick();
      } catch {
        // Ignore if browser blocks AudioContext
      }
    },
    [stopMeter]
  );

  const stopRecording = useCallback(() => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // Ignore
      }
    }
    setIsRecording(false);
  }, []);

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      stopRecording();
      return;
    }
    const stream = streamRef.current;
    if (!stream || typeof MediaRecorder === 'undefined') {
      setMessage('No active ambient audio stream to record.');
      return;
    }
    const mimeType = pickAudioMime();
    recChunksRef.current = [];
    try {
      const rec = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = rec;
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recChunksRef.current.push(e.data);
      };
      rec.onstop = () => {
        const finalType = rec.mimeType || mimeType || 'audio/webm';
        const ext = finalType.includes('mp4') ? 'm4a' : finalType.includes('ogg') ? 'ogg' : 'webm';
        const blob = new Blob(recChunksRef.current, { type: finalType });
        recChunksRef.current = [];
        recorderRef.current = null;
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob);
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const fileName = `AmbientMic_${stamp}.${ext}`;
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
          setSavedNotice(`Saved ${fileName}`);
          setTimeout(() => setSavedNotice(''), 5000);
        }
      };
      rec.start(1000);
      setIsRecording(true);
      setRecSeconds(0);
      setSavedNotice('');
      recTimerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);
    } catch (err) {
      setState('error');
      setMessage(`Audio recording failed: ${err?.message || 'unsupported format'}`);
    }
  }, [isRecording, stopRecording]);

  const cleanupPeer = useCallback(() => {
    stopRecording();
    stopMeter();
    remoteDescSetRef.current = false;
    pendingIceRef.current = [];
    streamRef.current = null;
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // Ignore
      }
      pcRef.current = null;
    }
    if (audioRef.current) audioRef.current.srcObject = null;
  }, [stopMeter, stopRecording]);

  useEffect(() => () => cleanupPeer(), [cleanupPeer]);

  useEffect(() => {
    cleanupPeer();
    setState('idle');
    setInCallNote(false);
    setMessage('Ambient mic ready (independent of camera & screen).');
  }, [device?.id, cleanupPeer]);

  useEffect(() => {
    if (!subscribeWs || !device?.id) return undefined;

    return subscribeWs((evt) => {
      if (!evt || evt.deviceId !== device.id) return;

      if (evt.type === 'ambient_status') {
        if (evt.state) setState(evt.state);
        if (evt.message) setMessage(evt.message);
        if (typeof evt.inCallNote === 'boolean') setInCallNote(evt.inCallNote);
        if (evt.state === 'idle' || evt.state === 'error') {
          cleanupPeer();
        }
        return;
      }

      if (evt.type === 'ambient_offer' && evt.sdp) {
        (async () => {
          cleanupPeer();
          setState('connecting');
          if (typeof evt.inCall === 'boolean') setInCallNote(evt.inCall);
          setMessage('Negotiating live ambient audio…');

          const pc = new RTCPeerConnection(RTC_CONFIG);
          pcRef.current = pc;

          pc.onicecandidate = (iceEvt) => {
            if (iceEvt.candidate) {
              sendWsMessage({
                type: 'ambient_ice_candidate',
                deviceId: device.id,
                candidate: {
                  sdpMid: iceEvt.candidate.sdpMid,
                  sdpMLineIndex: iceEvt.candidate.sdpMLineIndex,
                  candidate: iceEvt.candidate.candidate,
                },
              });
            }
          };

          pc.ontrack = (trackEvt) => {
            const [stream] = trackEvt.streams;
            if (!stream) return;
            streamRef.current = stream;
            if (audioRef.current) {
              audioRef.current.srcObject = stream;
              audioRef.current.muted = muted;
              audioRef.current.volume = volume;
              audioRef.current.play().catch(() => {});
            }
            startMeter(stream);
          };

          pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') {
              setState('live');
            } else if (pc.connectionState === 'failed') {
              cleanupPeer();
              setState('error');
              setMessage('Ambient mic connection failed even via TURN relay.');
            } else if (pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
              cleanupPeer();
              setState('idle');
              setMessage('Ambient mic stopped.');
            }
          };

          try {
            await pc.setRemoteDescription({ type: 'offer', sdp: evt.sdp });
            remoteDescSetRef.current = true;
            const queued = pendingIceRef.current.splice(0);
            for (const c of queued) {
              await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendWsMessage({
              type: 'ambient_answer',
              deviceId: device.id,
              sdp: answer.sdp,
              timestamp: Date.now(),
            });
          } catch (err) {
            cleanupPeer();
            setState('error');
            setMessage(err?.message || 'Failed to negotiate ambient mic.');
          }
        })();
        return;
      }

      if (evt.type === 'ambient_ice_candidate' && evt.from === 'kid' && evt.candidate) {
        if (pcRef.current && remoteDescSetRef.current) {
          pcRef.current.addIceCandidate(new RTCIceCandidate(evt.candidate)).catch(() => {});
        } else {
          pendingIceRef.current.push(evt.candidate);
        }
      }
    });
  }, [subscribeWs, device?.id, sendWsMessage, cleanupPeer, startMeter, muted, volume]);

  const start = useCallback(() => {
    if (!device?.id) return;
    if (!wsConnected) {
      setState('error');
      setMessage('WebSocket disconnected. Reconnecting…');
      return;
    }
    setState('connecting');
    setSavedNotice('');
    setMessage('Sending ambient mic command…');
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action: 'start_ambient_mic',
    });
  }, [device?.id, wsConnected, sendWsMessage]);

  const stop = useCallback(() => {
    if (device?.id && wsConnected) {
      sendWsMessage({
        type: 'command',
        deviceId: device.id,
        action: 'stop_ambient_mic',
      });
    }
    cleanupPeer();
    setState('idle');
    setInCallNote(false);
    setMessage('Ambient mic stopped.');
  }, [device?.id, wsConnected, sendWsMessage, cleanupPeer]);

  return {
    audioRef,
    state,
    message,
    inCallNote,
    muted,
    setMuted,
    volume,
    setVolume,
    level,
    isRecording,
    recSeconds,
    savedNotice,
    start,
    stop,
    toggleRecording,
  };
}
