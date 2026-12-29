import React, { useEffect, useMemo, useState } from 'react';
import { Users, Search, Phone, Copy, Check } from 'lucide-react';
import { apiRequest } from '../api';
import { getAppColor } from '../utils/formatters';

export default function ContactsTab({ device, lastEvent, refreshTick }) {
  const [contacts, setContacts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState('');

  async function fetchContacts() {
    if (!device?.id) return;
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/contacts`);
      setContacts(data.contacts || []);
    } catch (err) {
      setError(err?.message || 'Unable to load contacts.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchContacts();
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (lastEvent?.type === 'contacts_updated' && lastEvent?.deviceId === device?.id) {
      fetchContacts();
    }
  }, [lastEvent, device?.id]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.phones || []).some((p) => p.toLowerCase().includes(q))
    );
  }, [contacts, search]);

  async function handleCopy(num) {
    try {
      await navigator.clipboard.writeText(num);
      setCopied(num);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      // Ignore
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-3xl border border-slate-200/80 bg-white p-4 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or phone number…"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3.5 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>
          <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {filtered.length} {filtered.length === 1 ? 'contact' : 'contacts'}
          </span>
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
          <Users className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No contacts synced yet
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>Contacts Access</strong> in KidMonitor v6.0 on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((contact) => (
            <div
              key={contact.id}
              className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex items-center gap-3">
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${getAppColor(contact.name)}`}>
                  {(contact.name || '?').slice(0, 1).toUpperCase()}
                </span>
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {contact.name}
                </p>
              </div>
              <div className="mt-3 space-y-1.5">
                {(contact.phones || []).map((num) => (
                  <div
                    key={num}
                    className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-1.5 dark:bg-slate-800/70"
                  >
                    <a
                      href={`tel:${num}`}
                      className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono text-xs text-slate-700 hover:text-indigo-600 dark:text-slate-200"
                    >
                      <Phone className="h-3 w-3 shrink-0 text-slate-400" />
                      <span className="truncate">{num}</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => handleCopy(num)}
                      className="shrink-0 text-slate-400 hover:text-indigo-600"
                      title="Copy number"
                    >
                      {copied === num ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
