import React, { useCallback, useEffect, useState } from 'react';
import {
  PhoneIncoming,
  PhoneOutgoing,
  PhoneMissed,
  PhoneOff,
  Phone,
  Search,
  Clock,
  Play,
  Download,
  Volume2,
  Calendar,
  Loader2,
} from 'lucide-react';
import { apiRequest, getApiBase, getToken } from '../api';
import { formatTimestamp } from '../utils/formatters';
import AmbientMicCard from './AmbientMicCard';

const PAGE_SIZE = 100;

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

export default function CallsTab({ device, lastEvent, refreshTick, ambient }) {
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [allTotal, setAllTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [playingId, setPlayingId] = useState(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const fetchLogs = useCallback(
    async ({ offset = 0, append = false } = {}) => {
      if (!device?.id) return;
      if (append) setLoadingMore(true);
      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (typeFilter !== 'ALL') params.set('type', typeFilter);
        if (debouncedSearch) params.set('q', debouncedSearch);
        const data = await apiRequest(
          `/api/devices/${encodeURIComponent(device.id)}/call-logs?${params.toString()}`
        );
        const rows = data.callLogs || [];
        setLogs((prev) => {
          if (!append) return rows;
          const seen = new Set(prev.map((c) => c.id));
          return [...prev, ...rows.filter((c) => !seen.has(c.id))];
        });
        setTotal(Number(data.total ?? rows.length));
        setAllTotal(Number(data.allTotal ?? data.total ?? rows.length));
        setHasMore(Boolean(data.hasMore));
      } catch (err) {
        setError(err?.message || 'Unable to load call logs.');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [device?.id, typeFilter, debouncedSearch]
  );

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchLogs({ offset: 0, append: false });
  }, [fetchLogs, refreshTick]);

  useEffect(() => {
    if (!lastEvent || lastEvent.deviceId !== device?.id) return;
    if (lastEvent.type === 'call_log_added' && lastEvent.call) {
      setAllTotal((t) => t + 1);
      if (typeFilter === 'ALL' && !debouncedSearch) {
        setLogs((prev) => {
          if (prev.some((c) => c.id === lastEvent.call.id)) return prev;
          setTotal((t) => t + 1);
          return [lastEvent.call, ...prev];
        });
      }
    } else if (lastEvent.type === 'call_logs_updated') {
      if (Number.isFinite(lastEvent.total)) {
        setAllTotal(Number(lastEvent.total));
      }
      // Refresh first page softly so newly synced history & recordings appear cleanly
      if (logs.length <= PAGE_SIZE || lastEvent.recordingAdded) {
        fetchLogs({ offset: 0, append: false });
      }
    }
  }, [lastEvent, device?.id, typeFilter, debouncedSearch, logs.length, fetchLogs]);

  function getRecordingUrl(recId) {
    const token = getToken();
    return `${getApiBase()}/api/devices/${encodeURIComponent(device.id)}/call-recordings/${encodeURIComponent(recId)}/audio?token=${encodeURIComponent(token)}`;
  }

  const remaining = Math.max(0, total - logs.length);

  return (
    <div className="space-y-4">
      {ambient && <AmbientMicCard ambient={ambient} compact />}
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
                {t === 'ALL' ? `All (${allTotal.toLocaleString()})` : t}
              </button>
            ))}
          </div>
        </div>
        {!loading && (
          <p className="mt-2.5 text-xs text-slate-400">
            Showing <strong className="text-slate-600 dark:text-slate-300">{logs.length.toLocaleString()}</strong> of{' '}
            <strong className="text-slate-600 dark:text-slate-300">{total.toLocaleString()}</strong> calls
          </p>
        )}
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
      ) : logs.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <Phone className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No call logs found
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>Call Logs</strong> &amp; <strong>Phone State</strong> permissions in KidMonitor v6.4 on the S23 FE and click <strong>Refresh</strong>.
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="max-h-[620px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {logs.map((call) => {
              const { icon: Icon, cls } = getCallBadge(call.callType);
              const hasRec = Boolean(call.recordingId);
              const recUrl = hasRec ? getRecordingUrl(call.recordingId) : '';
              const isPlaying = playingId === call.id;

              return (
                <div key={call.id} className="px-5 py-3.5 transition hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${cls}`}>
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

                    <div className="flex flex-col items-end gap-1 text-right">
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${cls}`}>
                          {call.callType}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          <Clock className="h-3 w-3 text-slate-400" />
                          {formatCallDuration(call.durationSec)}
                        </span>
                      </div>
                      <p className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                        <Calendar className="h-3 w-3 text-slate-400" />
                        {formatTimestamp(call.timestamp)}
                      </p>
                    </div>
                  </div>

                  {hasRec && (
                    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl bg-indigo-50/70 p-2.5 dark:bg-indigo-500/10">
                      <button
                        type="button"
                        onClick={() => setPlayingId(isPlaying ? null : call.id)}
                        className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                      >
                        {isPlaying ? <Volume2 className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        <span>{isPlaying ? 'Hide Player' : 'Play Recording'}</span>
                      </button>
                      <a
                        href={recUrl}
                        download={call.recordingFileName || `call_${call.id}.m4a`}
                        className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>Download</span>
                      </a>
                      {isPlaying && (
                        <audio controls autoPlay src={recUrl} className="mt-1 h-9 w-full sm:mt-0 sm:w-auto sm:flex-1" />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {hasMore && (
            <div className="border-t border-slate-100 bg-slate-50/60 p-3 text-center dark:border-slate-800 dark:bg-slate-900/60">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => fetchLogs({ offset: logs.length, append: true })}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:opacity-60"
              >
                {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Load More ({remaining.toLocaleString()} remaining)</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
