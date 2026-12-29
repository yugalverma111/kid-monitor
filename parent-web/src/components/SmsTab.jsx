import React, { useCallback, useEffect, useState } from 'react';
import { MessageSquare, Search, ArrowDownLeft, ArrowUpRight, Loader2 } from 'lucide-react';
import { apiRequest } from '../api';
import { formatRelativeTime, formatTimestamp, getAppColor } from '../utils/formatters';

const PAGE_SIZE = 100;

export default function SmsTab({ device, now, lastEvent, refreshTick }) {
  const [messages, setMessages] = useState([]);
  const [total, setTotal] = useState(0);
  const [allTotal, setAllTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('ALL');

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const fetchSms = useCallback(
    async ({ offset = 0, append = false } = {}) => {
      if (!device?.id) return;
      if (append) setLoadingMore(true);
      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (typeFilter === 'Received' || typeFilter === 'Sent') {
          params.set('type', typeFilter);
        }
        if (debouncedSearch) params.set('q', debouncedSearch);

        const data = await apiRequest(
          `/api/devices/${encodeURIComponent(device.id)}/sms?${params.toString()}`
        );
        const rows = data.messages || [];
        setMessages((prev) => {
          if (!append) return rows;
          const seen = new Set(prev.map((m) => m.id));
          return [...prev, ...rows.filter((m) => !seen.has(m.id))];
        });
        setTotal(Number(data.total ?? rows.length));
        setAllTotal(Number(data.allTotal ?? data.total ?? rows.length));
        setHasMore(Boolean(data.hasMore));
      } catch (err) {
        setError(err?.message || 'Unable to load SMS messages.');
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
    fetchSms({ offset: 0, append: false });
  }, [fetchSms, refreshTick]);

  useEffect(() => {
    if (lastEvent?.type === 'sms_updated' && lastEvent?.deviceId === device?.id) {
      if (Number.isFinite(lastEvent.total)) {
        setAllTotal(Number(lastEvent.total));
      }
      if (messages.length <= PAGE_SIZE) {
        fetchSms({ offset: 0, append: false });
      }
    }
  }, [lastEvent, device?.id, messages.length, fetchSms]);

  const remaining = Math.max(0, total - messages.length);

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
              placeholder="Search sender, number, or message…"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3.5 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>
          <div className="flex gap-1">
            {['ALL', 'Received', 'Sent'].map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTypeFilter(t)}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${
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
            Showing <strong className="text-slate-600 dark:text-slate-300">{messages.length.toLocaleString()}</strong> of{' '}
            <strong className="text-slate-600 dark:text-slate-300">{total.toLocaleString()}</strong> messages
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
      ) : messages.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <MessageSquare className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No SMS messages found
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>SMS Access</strong> in KidMonitor v6.9 on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="max-h-[580px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {messages.map((msg) => {
              const label = msg.contactName || msg.address || 'Unknown';
              const isSent = msg.smsType === 'Sent';
              return (
                <div key={msg.id} className="flex items-start gap-3 px-5 py-3.5 hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <span className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${getAppColor(label)}`}>
                    {label.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                          {label}
                        </span>
                        <span className={`inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-semibold ${isSent ? 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'}`}>
                          {isSent ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownLeft className="h-3 w-3" />}
                          {msg.smsType}
                        </span>
                      </div>
                      <span className="shrink-0 text-[11px] text-slate-400" title={formatTimestamp(msg.timestamp)}>
                        {formatRelativeTime(msg.timestamp, now)}
                      </span>
                    </div>
                    <p className="mt-1 break-words text-sm text-slate-700 dark:text-slate-300">
                      {msg.body}
                    </p>
                    {msg.contactName && (
                      <p className="mt-0.5 font-mono text-[11px] text-slate-400">{msg.address}</p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {hasMore && (
            <div className="border-t border-slate-100 bg-slate-50/60 p-3 text-center dark:border-slate-800 dark:bg-slate-900/60">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => fetchSms({ offset: messages.length, append: true })}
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
