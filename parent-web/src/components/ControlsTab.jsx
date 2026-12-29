import React, { useEffect, useMemo, useState } from 'react';
import {
  Lock,
  Unlock,
  Clock,
  Search,
  ShieldAlert,
  Save,
  Check,
  Smartphone,
} from 'lucide-react';
import { apiRequest } from '../api';
import { formatDurationMinutes, getAppColor } from '../utils/formatters';

const DEFAULT_LOCK_MSG = 'This device is paused right now. Please check in with your parent.';
const LIMIT_PRESETS = [
  { label: 'Unlimited', value: 0 },
  { label: '1h', value: 60 },
  { label: '2h', value: 120 },
  { label: '3h', value: 180 },
  { label: '4h', value: 240 },
];

export default function ControlsTab({ device, lastEvent, refreshTick }) {
  const [isLocked, setIsLocked] = useState(false);
  const [lockMessage, setLockMessage] = useState(DEFAULT_LOCK_MSG);
  const [dailyLimitMinutes, setDailyLimitMinutes] = useState(0);
  const [blockedApps, setBlockedApps] = useState([]);
  const [installedApps, setInstalledApps] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState('');
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState('ALL');

  useEffect(() => {
    if (!device?.id) return undefined;
    let active = true;
    setLoading(true);
    Promise.all([
      apiRequest(`/api/devices/${encodeURIComponent(device.id)}/controls`),
      apiRequest(`/api/devices/${encodeURIComponent(device.id)}/installed-apps`),
    ])
      .then(([ctrlData, appsData]) => {
        if (!active) return;
        const c = ctrlData.controls || {};
        setIsLocked(Boolean(c.isLocked));
        setLockMessage(c.lockMessage || DEFAULT_LOCK_MSG);
        setDailyLimitMinutes(Number(c.dailyLimitMinutes || 0));
        setBlockedApps(Array.isArray(c.blockedApps) ? c.blockedApps : []);
        setInstalledApps(Array.isArray(appsData.apps) ? appsData.apps : []);
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Unable to load controls.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (lastEvent?.deviceId !== device?.id) return;
    if (lastEvent?.type === 'controls_updated' && lastEvent?.controls) {
      const c = lastEvent.controls;
      setIsLocked(Boolean(c.isLocked));
      setLockMessage(c.lockMessage || DEFAULT_LOCK_MSG);
      setDailyLimitMinutes(Number(c.dailyLimitMinutes || 0));
      setBlockedApps(Array.isArray(c.blockedApps) ? c.blockedApps : []);
    } else if (lastEvent?.type === 'installed_apps_updated' && Array.isArray(lastEvent?.apps)) {
      setInstalledApps(lastEvent.apps);
    }
  }, [lastEvent, device?.id]);

  function flashSaved(msg) {
    setSavedToast(msg);
    setTimeout(() => setSavedToast(''), 2000);
  }

  async function persistControls(partial, toastMsg = 'Saved') {
    setSaving(true);
    setError('');
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/controls`, {
        method: 'PUT',
        body: JSON.stringify({
          isLocked,
          lockMessage: lockMessage.trim() || DEFAULT_LOCK_MSG,
          dailyLimitMinutes: Math.max(0, Number(dailyLimitMinutes) || 0),
          blockedApps,
          ...partial,
        }),
      });
      if (data.controls) {
        setIsLocked(Boolean(data.controls.isLocked));
        setBlockedApps(data.controls.blockedApps || []);
        setDailyLimitMinutes(Number(data.controls.dailyLimitMinutes || 0));
      }
      flashSaved(toastMsg);
    } catch (err) {
      setError(err?.message || 'Failed to save controls.');
    } finally {
      setSaving(false);
    }
  }

  function handleToggleLock() {
    const nextLocked = !isLocked;
    setIsLocked(nextLocked);
    persistControls({ isLocked: nextLocked }, nextLocked ? 'Device locked instantly' : 'Device unlocked');
  }

  function handleToggleAppBlock(pkg) {
    const nextBlocked = blockedApps.includes(pkg)
      ? blockedApps.filter((p) => p !== pkg)
      : [...blockedApps, pkg];
    setBlockedApps(nextBlocked);
    persistControls({ blockedApps: nextBlocked }, blockedApps.includes(pkg) ? 'App unblocked' : 'App blocked');
  }

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return installedApps.filter((app) => {
      const blocked = blockedApps.includes(app.packageName);
      if (filterMode === 'BLOCKED' && !blocked) return false;
      if (filterMode === 'USER' && app.isSystem) return false;
      if (!q) return true;
      return (
        (app.appName || '').toLowerCase().includes(q) ||
        (app.packageName || '').toLowerCase().includes(q)
      );
    });
  }, [installedApps, blockedApps, search, filterMode]);

  if (loading) {
    return (
      <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {savedToast && (
        <div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
          <Check className="h-4 w-4" />
          <span>{savedToast}</span>
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Instant Device Lock
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Pauses all non-essential apps immediately over WebSocket.
              </p>
            </div>
            <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${isLocked ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'}`}>
              {isLocked ? 'Locked' : 'Unlocked'}
            </span>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={handleToggleLock}
            className={`mt-5 flex w-full items-center justify-center gap-2.5 rounded-2xl px-4 py-4 text-sm font-bold text-white shadow-sm transition disabled:opacity-60 ${isLocked ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'}`}
          >
            {isLocked ? <Unlock className="h-5 w-5" /> : <Lock className="h-5 w-5" />}
            <span>{isLocked ? 'Unlock Device Now' : 'Lock Device Instantly'}</span>
          </button>

          <div className="mt-4">
            <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Custom lock / block message
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={lockMessage}
                onChange={(e) => setLockMessage(e.target.value)}
                className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
              <button
                type="button"
                disabled={saving}
                onClick={() => persistControls({ lockMessage }, 'Lock message updated')}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Save className="h-3.5 w-3.5" />
                <span>Save</span>
              </button>
            </div>
          </div>
        </section>

        <section className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Daily Screen Time Limit
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Locks non-essential apps once daily usage hits the limit.
              </p>
            </div>
            <div className="rounded-xl bg-indigo-50 p-2 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
              <Clock className="h-4 w-4" />
            </div>
          </div>

          <div className="mt-5 flex items-baseline justify-between">
            <span className="text-3xl font-bold text-slate-900 dark:text-white">
              {dailyLimitMinutes > 0 ? formatDurationMinutes(dailyLimitMinutes) : 'Unlimited'}
            </span>
            <span className="text-xs text-slate-500">
              {dailyLimitMinutes > 0 ? `${dailyLimitMinutes} min / day` : 'No daily cap'}
            </span>
          </div>

          <input
            type="range"
            min={0}
            max={480}
            step={15}
            value={dailyLimitMinutes}
            onChange={(e) => setDailyLimitMinutes(Number(e.target.value))}
            className="mt-4 w-full accent-indigo-600"
          />

          <div className="mt-3 flex flex-wrap gap-1.5">
            {LIMIT_PRESETS.map((p) => (
              <button
                key={p.value}
                type="button"
                onClick={() => setDailyLimitMinutes(p.value)}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${dailyLimitMinutes === p.value ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => persistControls({ dailyLimitMinutes }, 'Daily limit saved')}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            <Save className="h-4 w-4" />
            <span>Save Daily Limit</span>
          </button>
        </section>
      </div>

      <section className="rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-100 p-5 dark:border-slate-800 sm:p-6">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">App Blocking</h3>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {blockedApps.length} blocked
            </span>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search installed apps…"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3.5 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>
            <div className="flex gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
              {[
                { id: 'ALL', label: 'All' },
                { id: 'USER', label: 'User' },
                { id: 'BLOCKED', label: 'Blocked' },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilterMode(f.id)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${filterMode === f.id ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-white' : 'text-slate-500'}`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {installedApps.length === 0 ? (
          <div className="p-10 text-center">
            <Smartphone className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
            <p className="mt-3 text-sm font-bold text-slate-900 dark:text-white">
              No installed apps synced yet
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Tap <strong>Sync All Now</strong> inside KidMonitor on your S23 FE.
            </p>
          </div>
        ) : (
          <div className="max-h-[460px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {filteredApps.map((app) => {
              const blocked = blockedApps.includes(app.packageName);
              return (
                <div key={app.packageName} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${getAppColor(app.appName || app.packageName)}`}>
                      {(app.appName || '?').slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                        {app.appName || app.packageName}
                      </p>
                      <p className="truncate font-mono text-[11px] text-slate-400">
                        {app.packageName}
                        {app.isSystem ? ' · system' : ''}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleAppBlock(app.packageName)}
                    className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-semibold ${blocked ? 'bg-rose-600 text-white hover:bg-rose-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'}`}
                  >
                    {blocked ? 'Blocked' : 'Block'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
