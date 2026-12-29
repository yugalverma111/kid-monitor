import React, { useEffect, useMemo, useState } from 'react';
import {
  PhoneIncoming,
  PhoneOutgoing,
  PhoneMissed,
  PhoneOff,
  Phone,
  Search,
  Clock,
} from 'lucide-react';
import { apiRequest } from '../api';
import { formatRelativeTime, formatTimestamp } from '../utils/formatters';

function formatCallDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s === 0) return '0s';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
}

function getCallBadge(type) {
  switch (type) {
    case 'Incoming':
      return {
        icon: PhoneIncoming,
        cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
      };
    case 'Outgoing':
      return {
        icon: PhoneOutgoing,
        cls: 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300',
      };
    case 'Missed':
      return {
        icon: PhoneMissed,
        cls: 'bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300',
      };
    case 'Rejected':
      return {
        icon: PhoneOff,
        cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300',
      };
    default:
      return {
        icon: Phone,
        cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
      };
  }
}

export default function CallsTab({ device, now, lastEvent }) {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('ALL');

  async function fetchLogs() {
    if (!device?.id) return;
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/call-logs?limit=200`);
      setLogs(data.callLogs || []);
    } catch (err) {
      setError(err?.message || 'Unable to load call logs.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchLogs();
  }, [device?.id]);

  useEffect(() => {
    if (lastEvent?.type === 'call_logs_updated' && lastEvent?.deviceId === device?.id) {
      fetchLogs();
    }
  }, [lastEvent, device?.id]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((c) => {
      if (typeFilter !== 'ALL' && c.callType !== typeFilter) return false;
      if (!q) return true;
      return (
        (c.name || '').toLowerCase().includes(q) ||
        (c.number || '').toLowerCase().includes(q)
      );
    });
  }, [logs, search, typeFilter]);

  return (
    <div className="space-y-4">
      <div className="rounded-3xl border border-slate-200/80 bg-white p-4 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search contact or number…"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3.5 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>
          <div className="flex gap-1 overflow-x-auto">
            {['ALL', 'Incoming', 'Outgoing', 'Missed', 'Rejected'].map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTypeFilter(t)}
                className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition ${
                  typeFilter === t
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {t === 'ALL' ? `All (${logs.length})` : t}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <Phone className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No call logs yet
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>Call Logs Access</strong> in KidMonitor v6.0 on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="max-h-[540px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {filtered.map((call) => {
              const { icon: Icon, cls } = getCallBadge(call.callType);
              return (
                <div key={call.id} className="flex items-center justify-between gap-3 px-5 py-3.5 hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${cls}`}>
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                        {call.name || call.number || 'Unknown'}
                      </p>
                      <p className="truncate font-mono text-xs text-slate-500 dark:text-slate-400">
                        {call.number}
                      </p>
                    </div>
                  </div>

                  <div className="shrink-0 text-right">
                    <div className="flex items-center justify-end gap-1.5">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}>
                        {call.callType}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                        <Clock className="h-3 w-3 text-slate-400" />
                        {formatCallDuration(call.durationSec)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-400" title={formatTimestamp(call.timestamp)}>
                      {formatRelativeTime(call.timestamp, now)}
                    </p>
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
