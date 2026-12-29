import React, { useEffect, useMemo, useState } from 'react';
import { Bell, Search, Layers } from 'lucide-react';
import { apiRequest } from '../api';
import { formatRelativeTime, formatTimeOnly, getAppColor } from '../utils/formatters';

export default function NotificationsTab({ device, now, lastEvent, refreshTick }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selectedApp, setSelectedApp] = useState('ALL');
  const [groupByApp, setGroupByApp] = useState(false);

  useEffect(() => {
    if (!device?.id) return undefined;
    let active = true;
    setLoading(true);
    setError('');
    apiRequest(`/api/devices/${encodeURIComponent(device.id)}/notifications?limit=150`)
      .then((data) => {
        if (active) setItems(data.notifications || []);
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Unable to load notifications.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (
      lastEvent?.type === 'notification_added' &&
      lastEvent?.deviceId === device?.id &&
      lastEvent?.notification
    ) {
      setItems((prev) => [lastEvent.notification, ...prev].slice(0, 150));
    }
  }, [lastEvent, device?.id]);

  const appCounts = useMemo(() => {
    const map = new Map();
    for (const item of items) {
      const label = item.appName || item.packageName || 'Other';
      map.set(label, (map.get(label) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      const label = item.appName || item.packageName || 'Other';
      if (selectedApp !== 'ALL' && label !== selectedApp) return false;
      if (!q) return true;
      return (
        label.toLowerCase().includes(q) ||
        (item.title || '').toLowerCase().includes(q) ||
        (item.text || '').toLowerCase().includes(q)
      );
    });
  }, [items, search, selectedApp]);

  const grouped = useMemo(() => {
    const map = new Map();
    for (const item of filtered) {
      const label = item.appName || item.packageName || 'Other';
      if (!map.has(label)) map.set(label, []);
      map.get(label).push(item);
    }
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <div className="space-y-4">
      <div className="rounded-3xl border border-slate-200/80 bg-white p-4 shadow-soft dark:border-slate-800 dark:bg-slate-900 dark:shadow-soft-dark sm:p-5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search app, title, or message…"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3.5 text-sm text-slate-900 outline-none focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>
          <button
            type="button"
            onClick={() => setGroupByApp((g) => !g)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
              groupByApp
                ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-indigo-300'
                : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>Group by App</span>
          </button>
        </div>

        {appCounts.length > 0 && (
          <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
            <button
              type="button"
              onClick={() => setSelectedApp('ALL')}
              className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition ${
                selectedApp === 'ALL'
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              All ({items.length})
            </button>
            {appCounts.map(([app, count]) => (
              <button
                key={app}
                type="button"
                onClick={() => setSelectedApp(app)}
                className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition ${
                  selectedApp === app
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {app} ({count})
              </button>
            ))}
          </div>
        )}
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
      ) : filtered.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
            <Bell className="h-6 w-6" />
          </div>
          <h3 className="mt-4 text-base font-bold text-slate-900 dark:text-white">
            {items.length === 0 ? 'No notifications captured yet' : 'No matching notifications'}
          </h3>
          <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
            Enable Notification Access in KidMonitor on the Samsung S23 FE to stream notifications here.
          </p>
        </div>
      ) : groupByApp ? (
        <div className="space-y-4">
          {grouped.map(([app, entries]) => (
            <div
              key={app}
              className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3 dark:border-slate-800">
                <div className="flex items-center gap-2.5">
                  <span className={`flex h-7 w-7 items-center justify-center rounded-lg text-xs font-bold text-white ${getAppColor(app)}`}>
                    {app.slice(0, 1).toUpperCase()}
                  </span>
                  <h4 className="text-sm font-bold text-slate-900 dark:text-white">{app}</h4>
                </div>
                <span className="text-xs font-medium text-slate-500">{entries.length}</span>
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {entries.map((item) => (
                  <NotificationRow key={item.id} item={item} now={now} hideAppBadge />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="max-h-[520px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {filtered.map((item) => (
              <NotificationRow key={item.id} item={item} now={now} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function NotificationRow({ item, now, hideAppBadge = false }) {
  const label = item.appName || item.packageName || 'App';
  return (
    <div className="flex items-start gap-3 px-5 py-3.5 transition hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
      {!hideAppBadge && (
        <span className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${getAppColor(label)}`}>
          {label.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {!hideAppBadge && (
              <span className="truncate text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                {label}
              </span>
            )}
            <span className="truncate text-sm font-semibold text-slate-900 dark:text-white">
              {item.title || 'Notification'}
            </span>
          </div>
          <span className="shrink-0 text-[11px] text-slate-400">
            {formatRelativeTime(item.timestamp, now)}
          </span>
        </div>
        {item.text && (
          <p className="mt-0.5 break-words text-sm text-slate-600 dark:text-slate-300">
            {item.text}
          </p>
        )}
        <p className="mt-1 text-[11px] text-slate-400">{formatTimeOnly(item.timestamp)}</p>
      </div>
    </div>
  );
}
