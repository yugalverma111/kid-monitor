import React, { useEffect, useState } from 'react';
import {
  Camera,
  Play,
  Square,
  Trash2,
  Download,
  X,
  Aperture,
  Video,
  Circle,
} from 'lucide-react';
import { apiRequest, getApiBase, getToken } from '../api';
import { formatTimestamp } from '../utils/formatters';

const INTERVAL_PRESETS = [
  { label: '10 sec', value: 10 },
  { label: '30 sec', value: 30 },
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '15 min', value: 900 },
];

const CLIP_DURATION_PRESETS = [
  { label: '5 sec', value: 5 },
  { label: '10 sec', value: 10 },
  { label: '15 sec', value: 15 },
  { label: '30 sec', value: 30 },
  { label: '1 min', value: 60 },
];

const CLIP_INTERVAL_PRESETS = [
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '15 min', value: 900 },
];

export default function SnapshotsTab({ device, lastEvent, refreshTick }) {
  // Periodic Auto Snapshots
  const [snapshots, setSnapshots] = useState([]);
  const [enabled, setEnabled] = useState(false);
  const [camera, setCamera] = useState('front');
  const [intervalSec, setIntervalSec] = useState(30);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);

  // Timer-Based Auto Camera Video Clips (v6.7)
  const [clips, setClips] = useState([]);
  const [clipEnabled, setClipEnabled] = useState(false);
  const [clipCamera, setClipCamera] = useState('back');
  const [clipDurationSec, setClipDurationSec] = useState(10);
  const [clipIntervalSec, setClipIntervalSec] = useState(300);
  const [savingClip, setSavingClip] = useState(false);
  const [recordingNowMsg, setRecordingNowMsg] = useState('');

  async function fetchAll() {
    if (!device?.id) return;
    try {
      const [snapData, clipData] = await Promise.all([
        apiRequest(`/api/devices/${encodeURIComponent(device.id)}/snapshots?limit=60`),
        apiRequest(`/api/devices/${encodeURIComponent(device.id)}/video-clips?limit=40`),
      ]);
      setSnapshots(snapData.snapshots || []);
      if (snapData.config) {
        setEnabled(Boolean(snapData.config.enabled));
        setCamera(snapData.config.camera || 'front');
        setIntervalSec(Number(snapData.config.intervalSec || 30));
      }
      setClips(clipData.clips || []);
      if (clipData.config) {
        setClipEnabled(Boolean(clipData.config.enabled));
        setClipCamera(clipData.config.camera || 'back');
        setClipDurationSec(Number(clipData.config.durationSec || 10));
        setClipIntervalSec(Number(clipData.config.intervalSec || 300));
      }
    } catch (err) {
      setError(err?.message || 'Unable to load snapshots and video clips.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchAll();
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (!lastEvent || lastEvent.deviceId !== device?.id) return;
    if (lastEvent.type === 'snapshot_added' && lastEvent.snapshot) {
      setSnapshots((prev) => [lastEvent.snapshot, ...prev].slice(0, 120));
    } else if (lastEvent.type === 'video_clip_added' && lastEvent.clip) {
      setClips((prev) => [lastEvent.clip, ...prev].slice(0, 40));
      setRecordingNowMsg('');
    }
  }, [lastEvent, device?.id]);

  async function updateConfig(nextEnabled) {
    setSaving(true);
    setError('');
    try {
      const safeInterval = Math.max(10, Math.min(3600, Number(intervalSec) || 30));
      const data = await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/snapshots/config`,
        {
          method: 'PUT',
          body: JSON.stringify({
            enabled: nextEnabled,
            camera,
            intervalSec: safeInterval,
          }),
        }
      );
      if (data.config) {
        setEnabled(Boolean(data.config.enabled));
        setCamera(data.config.camera);
        setIntervalSec(data.config.intervalSec);
      }
    } catch (err) {
      setError(err?.message || 'Failed to update auto-snapshot schedule.');
    } finally {
      setSaving(false);
    }
  }

  async function updateClipConfig(nextEnabled) {
    setSavingClip(true);
    setError('');
    try {
      const safeDur = Math.max(5, Math.min(60, Number(clipDurationSec) || 10));
      const safeInterval = Math.max(30, Math.min(3600, Number(clipIntervalSec) || 300));
      const data = await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/video-clips/config`,
        {
          method: 'PUT',
          body: JSON.stringify({
            enabled: nextEnabled,
            camera: clipCamera,
            durationSec: safeDur,
            intervalSec: safeInterval,
          }),
        }
      );
      if (data.config) {
        setClipEnabled(Boolean(data.config.enabled));
        setClipCamera(data.config.camera);
        setClipDurationSec(data.config.durationSec);
        setClipIntervalSec(data.config.intervalSec);
      }
    } catch (err) {
      setError(err?.message || 'Failed to update video clip schedule.');
    } finally {
      setSavingClip(false);
    }
  }

  async function handleRecordClipNow() {
    setError('');
    setRecordingNowMsg(`Recording ${clipDurationSec}s ${clipCamera} clip on S23 FE…`);
    try {
      await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/video-clips/record-now`,
        {
          method: 'POST',
          body: JSON.stringify({
            camera: clipCamera,
            durationSec: Math.max(5, Math.min(60, Number(clipDurationSec) || 10)),
          }),
        }
      );
    } catch (err) {
      setRecordingNowMsg('');
      setError(err?.message || 'Failed to trigger clip recording.');
    }
  }

  async function handleDelete(id) {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/snapshots/${id}`, {
        method: 'DELETE',
      });
      setSnapshots((prev) => prev.filter((s) => s.id !== id));
      if (selected?.id === id) setSelected(null);
    } catch (err) {
      setError(err?.message || 'Delete failed.');
    }
  }

  async function handleDeleteClip(id) {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/video-clips/${id}`, {
        method: 'DELETE',
      });
      setClips((prev) => prev.filter((c) => c.id !== id));
    } catch (err) {
      setError(err?.message || 'Clip delete failed.');
    }
  }

  async function handleClearAll() {
    if (!window.confirm('Delete ALL captured snapshots for this device?')) return;
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/snapshots`, {
        method: 'DELETE',
      });
      setSnapshots([]);
      setSelected(null);
    } catch (err) {
      setError(err?.message || 'Clear failed.');
    }
  }

  async function handleClearAllClips() {
    if (!window.confirm('Delete ALL recorded video clips for this device?')) return;
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/video-clips`, {
        method: 'DELETE',
      });
      setClips([]);
    } catch (err) {
      setError(err?.message || 'Clear clips failed.');
    }
  }

  function getClipUrl(clipId) {
    const token = getToken();
    return `${getApiBase()}/api/devices/${encodeURIComponent(device.id)}/video-clips/${encodeURIComponent(clipId)}/stream?token=${encodeURIComponent(token)}`;
  }

  return (
    <div className="space-y-6">
      {/* Control Card: Periodic Auto Snapshots */}
      <section className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="rounded-2xl bg-indigo-50 p-2.5 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
              <Aperture className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Periodic Auto Snapshots
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Captures lightweight photos at the selected interval (off main thread).
              </p>
            </div>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
              enabled
                ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            <span className={`h-2 w-2 rounded-full ${enabled ? 'animate-pulse bg-emerald-500' : 'bg-slate-400'}`} />
            {enabled ? `Active: ${camera} every ${intervalSec}s` : 'Stopped'}
          </span>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Camera lens
            </label>
            <div className="flex gap-2">
              {['front', 'back'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCamera(c)}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold capitalize transition ${
                    camera === c
                      ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-indigo-300'
                      : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  <Camera className="h-3.5 w-3.5" />
                  <span>{c}</span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Interval (seconds)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {INTERVAL_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => setIntervalSec(p.value)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    intervalSec === p.value
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min={10}
                max={3600}
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value))}
                className="w-20 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>
          </div>

          <div className="flex items-end gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => updateConfig(!enabled)}
              className={`flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition disabled:opacity-60 ${
                enabled ? 'bg-rose-600 hover:bg-rose-700' : 'bg-indigo-600 hover:bg-indigo-700'
              }`}
            >
              {enabled ? <Square className="h-4 w-4 fill-current" /> : <Play className="h-4 w-4 fill-current" />}
              <span>{enabled ? 'Stop Auto-Snapshot' : 'Start Auto-Snapshot'}</span>
            </button>
            {snapshots.length > 0 && (
              <button
                type="button"
                onClick={handleClearAll}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:border-slate-700 dark:bg-slate-800"
                title="Delete all snapshots"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Control Card: Timer-Based Auto Camera Video Clips */}
      <section className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="rounded-2xl bg-violet-50 p-2.5 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400">
              <Video className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Auto Camera Video Clips
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Records lightweight compressed MP4 clips on a timer or on demand and uploads immediately.
              </p>
            </div>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
              clipEnabled
                ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            <span className={`h-2 w-2 rounded-full ${clipEnabled ? 'animate-pulse bg-emerald-500' : 'bg-slate-400'}`} />
            {clipEnabled ? `Active: ${clipDurationSec}s ${clipCamera} every ${clipIntervalSec}s` : 'Stopped'}
          </span>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Camera lens
            </label>
            <div className="flex gap-2">
              {['front', 'back'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setClipCamera(c)}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold capitalize transition ${
                    clipCamera === c
                      ? 'border-violet-500 bg-violet-50 text-violet-700 dark:border-violet-400 dark:bg-violet-500/15 dark:text-violet-300'
                      : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  <Camera className="h-3.5 w-3.5" />
                  <span>{c}</span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Clip duration
            </label>
            <div className="flex flex-wrap gap-1.5">
              {CLIP_DURATION_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => setClipDurationSec(p.value)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    clipDurationSec === p.value
                      ? 'bg-violet-600 text-white'
                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Interval
            </label>
            <div className="flex flex-wrap gap-1.5">
              {CLIP_INTERVAL_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => setClipIntervalSec(p.value)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    clipIntervalSec === p.value
                      ? 'bg-violet-600 text-white'
                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min={30}
                max={3600}
                value={clipIntervalSec}
                onChange={(e) => setClipIntervalSec(Number(e.target.value))}
                className="w-20 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-900 outline-none focus:border-violet-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingClip}
            onClick={() => updateClipConfig(!clipEnabled)}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition disabled:opacity-60 ${
              clipEnabled ? 'bg-rose-600 hover:bg-rose-700' : 'bg-violet-600 hover:bg-violet-700'
            }`}
          >
            {clipEnabled ? <Square className="h-4 w-4 fill-current" /> : <Play className="h-4 w-4 fill-current" />}
            <span>{clipEnabled ? 'Stop Auto-Clip' : 'Start Auto-Clip'}</span>
          </button>
          <button
            type="button"
            onClick={handleRecordClipNow}
            className="inline-flex items-center gap-2 rounded-xl border border-violet-200 bg-violet-50 px-4 py-2.5 text-sm font-semibold text-violet-700 hover:bg-violet-100 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-200"
          >
            <Circle className="h-3.5 w-3.5 fill-current text-rose-500" />
            <span>Record Clip Now</span>
          </button>
          {clips.length > 0 && (
            <button
              type="button"
              onClick={handleClearAllClips}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:border-slate-700 dark:bg-slate-800"
              title="Delete all video clips"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
          {recordingNowMsg && (
            <span className="text-xs font-medium text-violet-600 dark:text-violet-300">
              {recordingNowMsg}
            </span>
          )}
        </div>
      </section>

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Video Clips Grid */}
      {!loading && clips.length > 0 && (
        <section className="space-y-3">
          <h4 className="text-sm font-bold text-slate-900 dark:text-white">
            Recorded Video Clips ({clips.length})
          </h4>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {clips.map((clip) => {
              const url = getClipUrl(clip.id);
              return (
                <div
                  key={clip.id}
                  className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900"
                >
                  <video
                    src={url}
                    controls
                    preload="metadata"
                    className="aspect-video w-full bg-black object-contain"
                  />
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]">
                    <div className="min-w-0">
                      <p className="font-semibold capitalize text-slate-900 dark:text-white">
                        {clip.camera} cam · {clip.durationSec}s
                      </p>
                      <p className="truncate text-[10px] text-slate-500">
                        {formatTimestamp(clip.timestamp)} · {(clip.sizeBytes / 1024).toFixed(0)} KB
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      <a
                        href={url}
                        download={`clip_${clip.camera}_${clip.id}.mp4`}
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-indigo-50 hover:text-indigo-600"
                        title="Download clip"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                      <button
                        type="button"
                        onClick={() => handleDeleteClip(clip.id)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        title="Delete clip"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Snapshots Grid */}
      {loading ? (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : snapshots.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <Aperture className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No snapshots yet
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Pick a camera &amp; interval above and click <strong>Start Auto-Snapshot</strong> or <strong>Record Clip Now</strong>.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <h4 className="text-sm font-bold text-slate-900 dark:text-white">
            Snapshots ({snapshots.length})
          </h4>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {snapshots.map((snap) => {
              const src = `data:${snap.mimeType || 'image/jpeg'};base64,${snap.imageB64}`;
              return (
                <div
                  key={snap.id}
                  className="group relative overflow-hidden rounded-2xl border border-slate-200/80 bg-slate-900 shadow-sm dark:border-slate-800"
                >
                  <button
                    type="button"
                    onClick={() => setSelected(snap)}
                    className="block aspect-[4/3] w-full overflow-hidden"
                  >
                    <img
                      src={src}
                      alt={`Snapshot ${snap.id}`}
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  </button>
                  <div className="flex items-center justify-between gap-2 bg-white px-3 py-2 text-[11px] dark:bg-slate-900">
                    <div className="min-w-0">
                      <p className="font-semibold capitalize text-slate-900 dark:text-white">
                        {snap.camera} cam
                      </p>
                      <p className="truncate text-[10px] text-slate-500">
                        {formatTimestamp(snap.timestamp)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDelete(snap.id)}
                      className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      title="Delete snapshot"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          onClick={() => setSelected(null)}
        >
          <div
            className="w-full max-w-2xl overflow-hidden rounded-3xl border border-slate-700 bg-slate-900 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3 text-white">
              <div>
                <p className="text-sm font-bold capitalize">{selected.camera} Camera Snapshot</p>
                <p className="text-[11px] text-slate-400">{formatTimestamp(selected.timestamp)}</p>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={`data:${selected.mimeType || 'image/jpeg'};base64,${selected.imageB64}`}
                  download={`snapshot_${selected.camera}_${selected.id}.jpg`}
                  className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Save</span>
                </a>
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="rounded-xl p-1.5 text-slate-400 hover:text-white"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>
            <div className="flex items-center justify-center bg-black p-2">
              <img
                src={`data:${selected.mimeType || 'image/jpeg'};base64,${selected.imageB64}`}
                alt="Snapshot preview"
                className="max-h-[75vh] w-auto object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
