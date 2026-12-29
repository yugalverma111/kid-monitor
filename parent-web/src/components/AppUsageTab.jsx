import React, { useEffect, useState } from 'react';
import { Clock, Smartphone, Calendar, BarChart3 } from 'lucide-react';
import { apiRequest } from '../api';
import {
  formatDurationMinutes,
  formatRelativeTime,
  getAppColor,
  getTodayDateKey,
} from '../utils/formatters';

export default function AppUsageTab({ device, now, lastEvent, refreshTick }) {
  const [dateKey, setDateKey] = useState(getTodayDateKey());
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!device?.id) return undefined;
    let active = true;
    setLoading(true);
    setError('');
    apiRequest(`/api/devices/${encodeURIComponent(device.id)}/app-usage/${encodeURIComponent(dateKey)}`)
      .then((data) => {
        if (active) setReport(data.report || null);
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Unable to load app usage report.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [device?.id, dateKey, refreshTick]);

  useEffect(() => {
    if (
      lastEvent?.type === 'usage_updated' &&
      lastEvent?.deviceId === device?.id &&
      lastEvent?.report?.date === dateKey
    ) {
      setReport(lastEvent.report);
    }
  }, [lastEvent, device?.id, dateKey]);

  const apps = Array.isArray(report?.apps)
    ? [...report.apps].sort((a, b) => (b.durationMinutes || 0) - (a.durationMinutes || 0))
    : [];
  const totalMinutes = report?.totalMinutes ?? apps.reduce((s, a) => s + (a.durationMinutes || 0), 0);
  const maxMinutes = Math.max(1, apps[0]?.durationMinutes || 1);
  const topApp = apps[0] || null;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Total Screen Time</span>
            <Clock className="h-4 w-4 text-indigo-500" />
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {report ? formatDurationMinutes(totalMinutes) : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {report?.updatedAtMillis ? `Updated ${formatRelativeTime(report.updatedAtMillis, now)}` : dateKey}
          </p>
        </div>

        <div className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Most Used App</span>
            <Smartphone className="h-4 w-4 text-emerald-500" />
          </div>
          <p className="mt-2 truncate text-xl font-bold text-slate-900 dark:text-white">
            {topApp ? topApp.appName : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {topApp ? formatDurationMinutes(topApp.durationMinutes) : 'No usage recorded'}
          </p>
        </div>

        <div className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Select Date</span>
            <Calendar className="h-4 w-4 text-amber-500" />
          </div>
          <input
            type="date"
            value={dateKey}
            max={getTodayDateKey()}
            onChange={(e) => setDateKey(e.target.value)}
            className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm font-medium text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
          />
          <p className="mt-1 text-[11px] text-slate-400">
            {apps.length} {apps.length === 1 ? 'app' : 'apps'} tracked
          </p>
        </div>
      </div>

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : apps.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
            <BarChart3 className="h-6 w-6" />
          </div>
          <h3 className="mt-4 text-base font-bold text-slate-900 dark:text-white">
            No usage stats for {dateKey}
          </h3>
          <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
            Enable Usage Access in KidMonitor on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-6">
          <h3 className="mb-4 text-sm font-bold text-slate-900 dark:text-white">
            App Breakdown · {dateKey}
          </h3>
          <div className="space-y-4">
            {apps.map((app) => {
              const barPct = Math.max(4, Math.round(((app.durationMinutes || 0) / maxMinutes) * 100));
              const sharePct = totalMinutes > 0 ? Math.round(((app.durationMinutes || 0) / totalMinutes) * 100) : 0;
              const colorClass = getAppColor(app.appName || app.packageName);
              return (
                <div key={app.packageName || app.appName}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${colorClass}`}>
                        {(app.appName || '?').slice(0, 1).toUpperCase()}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                          {app.appName || app.packageName}
                        </p>
                        <p className="truncate font-mono text-[11px] text-slate-400">
                          {app.packageName}
                        </p>
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-sm font-bold text-slate-900 dark:text-white">
                        {formatDurationMinutes(app.durationMinutes)}
                      </p>
                      <p className="text-[11px] text-slate-500">{sharePct}%</p>
                    </div>
                  </div>
                  <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                    <div className={`h-full rounded-full transition-all duration-500 ${colorClass}`} style={{ width: `${barPct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
