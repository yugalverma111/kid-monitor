import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  RefreshCw,
  Mic,
  MonitorSmartphone,
  Square,
  BellRing,
  Volume2,
  VolumeX,
  Maximize2,
  Radio,
  AlertCircle,
  ShieldAlert,
  Bell,
  CheckCircle2,
} from 'lucide-react';

const RTC_CONFIG = {
  iceTransportPolicy: 'all',
  iceServers: [
    // Free public STUN servers (fast direct P2P on same Wi-Fi)
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:openrelay.metered.ca:80' },
    // Free public Metered OpenRelay TURN servers (NAT traversal over 4G/5G)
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

export default function LiveMonitorTab({
  device,
  subscribeWs,
  sendWsMessage,
  wsConnected,
}) {
  const videoRef = useRef(null);
  const audioRef = useRef(null);
  const stageRef = useRef(null);
  const pcRef = useRef(null);
  const pendingIceRef = useRef([]);
  const remoteDescSetRef = useRef(false);

  const [connState, setConnState] = useState('idle');
  const [activeMode, setActiveMode] = useState(null);
  const [facing, setFacing] = useState('back');
  const [ringing, setRinging] = useState(false);
  const [statusMessage, setStatusMessage] = useState('Ready for local WebRTC streaming.');
  const [errorDetail, setErrorDetail] = useState('');
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [screenAuthorized, setScreenAuthorized] = useState(null); // null | true | false
  const [promptSentMsg, setPromptSentMsg] = useState('');

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
      videoRef.current.volume = volume;
    }
    if (audioRef.current) {
      audioRef.current.muted = muted;
      audioRef.current.volume = volume;
    }
  }, [muted, volume]);

  function cleanupPeer() {
    remoteDescSetRef.current = false;
    pendingIceRef.current = [];
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // Ignore
      }
      pcRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    if (audioRef.current) audioRef.current.srcObject = null;
  }

  useEffect(() => () => cleanupPeer(), []);

  // Subscribe synchronously to WebSocket signaling so NO ICE candidates or offers are dropped
  useEffect(() => {
    if (!subscribeWs || !device?.id) return undefined;

    return subscribeWs((evt) => {
      if (!evt || evt.deviceId !== device.id) return;

      if (evt.type === 'live_status') {
        if (evt.state) setConnState(evt.state);
        if (evt.mode !== undefined) setActiveMode(evt.mode || null);
        if (evt.facing) setFacing(evt.facing);
        if (typeof evt.ringing === 'boolean') setRinging(evt.ringing);
        if (typeof evt.screenAuthorized === 'boolean') {
          setScreenAuthorized(evt.screenAuthorized);
          if (evt.screenAuthorized) setPromptSentMsg('');
        }
        if (evt.message) {
          setStatusMessage(evt.message);
          if (evt.state === 'error') setErrorDetail(evt.message);
          else if (evt.state === 'live' || evt.state === 'connecting') setErrorDetail('');
        }
        if (evt.state === 'idle') cleanupPeer();
        return;
      }

      if (evt.type === 'webrtc_offer' && evt.sdp) {
        (async () => {
          cleanupPeer();
          setErrorDetail('');
          setConnState('connecting');
          setActiveMode(evt.mode || null);
          setStatusMessage('Negotiating local WebRTC stream…');

          const pc = new RTCPeerConnection(RTC_CONFIG);
          pcRef.current = pc;

          pc.onicecandidate = (iceEvt) => {
            if (iceEvt.candidate) {
              sendWsMessage({
                type: 'ice_candidate',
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
            if (evt.mode === 'audio') {
              if (audioRef.current) {
                audioRef.current.srcObject = stream;
                audioRef.current.play().catch(() => {});
              }
            } else if (videoRef.current) {
              videoRef.current.srcObject = stream;
              videoRef.current.play().catch(() => {});
            }
          };

          pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') {
              setConnState('live');
              setErrorDetail('');
            } else if (pc.connectionState === 'failed') {
              const msg = 'WebRTC connection failed even via TURN relay. Try restarting the stream.';
              setConnState('error');
              setStatusMessage(msg);
              setErrorDetail(msg);
            } else if (pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
              setConnState('idle');
              setActiveMode(null);
            }
          };

          try {
            await pc.setRemoteDescription({ type: 'offer', sdp: evt.sdp });
            remoteDescSetRef.current = true;

            // Flush any ICE candidates that arrived before setRemoteDescription finished
            const queued = pendingIceRef.current.splice(0);
            for (const c of queued) {
              await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendWsMessage({
              type: 'webrtc_answer',
              deviceId: device.id,
              sdp: answer.sdp,
              timestamp: Date.now(),
            });
          } catch (err) {
            const msg = err?.message || 'Failed to create WebRTC answer.';
            setConnState('error');
            setStatusMessage(msg);
            setErrorDetail(msg);
          }
        })();
        return;
      }

      if (evt.type === 'ice_candidate' && evt.from === 'kid' && evt.candidate) {
        if (pcRef.current && remoteDescSetRef.current) {
          pcRef.current.addIceCandidate(new RTCIceCandidate(evt.candidate)).catch(() => {});
        } else {
          pendingIceRef.current.push(evt.candidate);
        }
      }
    });
  }, [subscribeWs, device?.id, sendWsMessage]);

  useEffect(() => {
    if (!wsConnected || !device?.id) return;
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action: 'get_live_status',
    });
  }, [wsConnected, device?.id, sendWsMessage]);

  function sendScreenPrompt() {
    if (!wsConnected) {
      setErrorDetail('WebSocket disconnected. Reconnecting to server…');
      return;
    }
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action: 'prompt_screen_permission',
    });
    setPromptSentMsg('Prompt sent to S23 FE — tap the notification on the phone to allow screen sharing.');
  }

  function sendCommand(action, extra = {}) {
    if (!wsConnected) {
      const msg = 'WebSocket disconnected. Reconnecting to local server…';
      setConnState('error');
      setStatusMessage(msg);
      setErrorDetail(msg);
      return;
    }
    if (action.startsWith('start_')) {
      setErrorDetail('');
      setConnState('connecting');
      setStatusMessage('Sending command over local WebSocket…');
    }
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action,
      ...extra,
    });
  }

  function handleFullscreen() {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  }

  const badgeStyles = {
    idle: 'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700',
    connecting: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30',
    live: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-500/30',
    error: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-500/30',
  };

  return (
    <div className="space-y-4">
      {screenAuthorized === false && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <p className="text-xs font-bold">Screen sharing permission needed on device</p>
              <p className="mt-0.5 text-[11px] text-amber-800/80 dark:text-amber-200/80">
                {promptSentMsg ||
                  'Send a one-tap notification prompt to open the standard Android screen-capture consent dialog on the S23 FE.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={sendScreenPrompt}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-amber-700"
          >
            <Bell className="h-3.5 w-3.5" />
            <span>Send Prompt to Phone</span>
          </button>
        </div>
      )}

      {screenAuthorized === true && (
        <div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/80 px-4 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>Screen sharing authorized — switching between Screen &amp; Camera reuses the active MediaProjection session.</span>
        </div>
      )}

      {errorDetail && (
        <div className="flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
          <span>{errorDetail}</span>
        </div>
      )}

      <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <Radio className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">Live Monitor</h3>
            <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ${badgeStyles[connState] || badgeStyles.idle}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${connState === 'live' ? 'animate-pulse bg-rose-500' : connState === 'connecting' ? 'animate-pulse bg-amber-500' : connState === 'error' ? 'bg-rose-500' : 'bg-slate-400'}`} />
              {connState.charAt(0).toUpperCase() + connState.slice(1)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {activeMode && (
              <button
                type="button"
                onClick={() => sendCommand('stop_stream')}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>Stop Stream</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleFullscreen}
              className="rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div ref={stageRef} className="relative flex aspect-video w-full items-center justify-center bg-slate-950 text-white">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            className={`h-full w-full object-contain ${activeMode === 'camera' || activeMode === 'screen' ? 'block' : 'hidden'}`}
          />
          <audio ref={audioRef} autoPlay className="hidden" />

          {(!activeMode || activeMode === 'audio' || connState === 'connecting' || connState === 'error') && (
            <div className="absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
              {connState === 'error' ? (
                <AlertCircle className="h-10 w-10 text-rose-400" />
              ) : activeMode === 'audio' ? (
                <div className="flex h-16 w-16 items-center justify-center rounded-full bg-indigo-500/20 text-indigo-300 ring-1 ring-indigo-400/40">
                  <Mic className="h-7 w-7 animate-pulse" />
                </div>
              ) : (
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-800 text-slate-400">
                  <Radio className="h-6 w-6" />
                </div>
              )}
              <p className="mt-4 text-sm font-semibold text-white">
                {activeMode === 'audio' ? 'One-Way Audio Active' : activeMode === 'camera' ? `Connecting ${facing} camera…` : activeMode === 'screen' ? 'Connecting screen mirror…' : 'No active live stream'}
              </p>
              <p className="mt-1 max-w-md text-xs text-slate-400">{statusMessage}</p>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/70 px-5 py-3 dark:border-slate-800 dark:bg-slate-900/60">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
            >
              {muted ? <VolumeX className="h-4 w-4 text-rose-500" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                setMuted(false);
                setVolume(Number(e.target.value));
              }}
              className="w-28 accent-indigo-600"
            />
            <span className="text-xs text-slate-500">{muted ? 'Muted' : `${Math.round(volume * 100)}%`}</span>
          </div>
          <span className="text-[11px] text-slate-400">
            480x854 screen (20fps) · 640x480 cam (24fps) · STUN + TURN
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <button type="button" onClick={() => sendCommand('start_camera', { facing })} className="flex flex-col items-start gap-2 rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-sm hover:border-indigo-400 dark:border-slate-800 dark:bg-slate-900">
          <div className="rounded-xl bg-indigo-50 p-2.5 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400"><Camera className="h-5 w-5" /></div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-white">Live Camera</p>
            <p className="text-xs text-slate-500">Stream {facing} lens</p>
          </div>
        </button>

        <button type="button" onClick={() => sendCommand('switch_camera')} disabled={activeMode !== 'camera'} className="flex flex-col items-start gap-2 rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-sm hover:border-indigo-400 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900">
          <div className="rounded-xl bg-violet-50 p-2.5 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400"><RefreshCw className="h-5 w-5" /></div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-white">Flip Camera</p>
            <p className="text-xs text-slate-500">Current: {facing}</p>
          </div>
        </button>

        <button type="button" onClick={() => sendCommand('start_audio')} className="flex flex-col items-start gap-2 rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-sm hover:border-emerald-400 dark:border-slate-800 dark:bg-slate-900">
          <div className="rounded-xl bg-emerald-50 p-2.5 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400"><Mic className="h-5 w-5" /></div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-white">One-Way Audio</p>
            <p className="text-xs text-slate-500">Live microphone</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => (screenAuthorized === false ? sendScreenPrompt() : sendCommand('start_screen'))}
          className="flex flex-col items-start gap-2 rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-sm hover:border-sky-400 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="rounded-xl bg-sky-50 p-2.5 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400"><MonitorSmartphone className="h-5 w-5" /></div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-white">Screen Mirroring</p>
            <p className="text-xs text-slate-500">
              {screenAuthorized === false ? 'Tap to send consent prompt' : '480x854 @ 20fps (reusable)'}
            </p>
          </div>
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-3">
          <div className={`rounded-2xl p-3 ${ringing ? 'bg-rose-100 text-rose-600' : 'bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400'}`}>
            <BellRing className={`h-5 w-5 ${ringing ? 'animate-bounce' : ''}`} />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-white">Remote Ring Alarm</p>
            <p className="text-xs text-slate-500">Plays loud alarm even on silent/vibrate.</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => sendCommand(ringing ? 'stop_ring' : 'ring_device')}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-white ${ringing ? 'bg-slate-700 hover:bg-slate-800' : 'bg-amber-600 hover:bg-amber-700'}`}
        >
          <BellRing className="h-4 w-4" />
          <span>{ringing ? 'Stop Ring' : 'Ring Device'}</span>
        </button>
      </div>
    </div>
  );
}
