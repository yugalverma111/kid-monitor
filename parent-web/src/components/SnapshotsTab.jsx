import React, { useEffect, useState } from 'react';
import {
  Camera,
  Play,
  Square,
  Trash2,
  Download,
  X,
  Aperture,
} from 'lucide-react';
import { apiRequest } from '../api';
import { formatTimestamp } from '../utils/formatters';

const INTERVAL_PRESETS = [
  { label: '10 sec', value: 10 },
  { label: '30 sec', value: 30 },
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '15 min', value: 900 },
];

export default function SnapshotsTab({ device, lastEvent, refreshTick }) {
  const [snapshots, setSnapshots] = useState([]);
  const [enabled, setEnabled] = useState(false);
  const [camera, setCamera] = useState('front');
  const [intervalSec, setIntervalSec] = useState(30);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);

  async function fetchSnapshots() {
    if (!device?.id) return;
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/snapshots?limit=60`);
      setSnapshots(data.snapshots || []);
      if (data.config) {
        setEnabled(Boolean(data.config.enabled));
        setCamera(data.config.camera || 'front');
        setIntervalSec(Number(data.config.intervalSec || 30));
      }
    } catch (err) {
      setError(err?.message || 'Unable to load snapshots.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchSnapshots();
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (
      lastEvent?.type === 'snapshot_added' &&
      lastEvent?.deviceId === device?.id &&
      lastEvent?.snapshot
    ) {
      setSnapshots((prev) => [lastEvent.snapshot, ...prev].slice(0, 120));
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

  return (
    <div className="space-y-4">
      {/* Control Card */}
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
                Silently captures lightweight photos at the selected interval (off main thread).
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
          {/* Camera Selector */}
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

          {/* Interval Selector */}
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

          {/* Toggle */}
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

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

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
            Pick a camera &amp; interval above and click <strong>Start Auto-Snapshot</strong>.
          </p>
        </div>
      ) : (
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
