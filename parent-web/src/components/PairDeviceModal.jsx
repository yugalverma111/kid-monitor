import React, { useEffect, useState } from 'react';
import { X, Copy, Check, RefreshCw, CheckCircle2, Smartphone } from 'lucide-react';
import { apiRequest } from '../api';

export default function PairDeviceModal({ open, onClose, lastEvent }) {
  const [deviceLabel, setDeviceLabel] = useState('Samsung Galaxy S23 FE');
  const [code, setCode] = useState('');
  const [status, setStatus] = useState('idle'); // 'idle' | 'creating' | 'active' | 'paired' | 'error'
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(15 * 60);

  useEffect(() => {
    if (!open) {
      setCode('');
      setStatus('idle');
      setError('');
      setCopied(false);
      setSecondsLeft(15 * 60);
    }
  }, [open]);

  useEffect(() => {
    if (!open || status !== 'active') return undefined;
    const timer = setInterval(() => setSecondsLeft((p) => (p > 0 ? p - 1 : 0)), 1000);
    return () => clearInterval(timer);
  }, [open, status]);

  useEffect(() => {
    if (
      open &&
      status === 'active' &&
      lastEvent?.type === 'pairing_completed' &&
      lastEvent?.code === code
    ) {
      setStatus('paired');
    }
  }, [open, status, code, lastEvent]);

  if (!open) return null;

  async function handleGenerateCode() {
    setError('');
    setCopied(false);
    setStatus('creating');
    try {
      const data = await apiRequest('/api/pairing/create', {
        method: 'POST',
        body: JSON.stringify({ deviceLabel: deviceLabel.trim() || 'Samsung Galaxy S23 FE' }),
      });
      setCode(data.code);
      setSecondsLeft(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
      setStatus('active');
    } catch (err) {
      setError(err?.message || 'Failed to generate pairing code.');
      setStatus('error');
    }
  }

  async function handleCopy() {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore
    }
  }

  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const ss = String(secondsLeft % 60).padStart(2, '0');

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 p-4 backdrop-blur-sm sm:items-center"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
              <Smartphone className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Pair New Device
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Link over local Wi-Fi ({window.location.origin})
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {status === 'paired' ? (
          <div className="mt-6 rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center dark:border-emerald-500/30 dark:bg-emerald-500/10">
            <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-600 dark:text-emerald-400" />
            <h4 className="mt-3 text-base font-bold text-emerald-900 dark:text-emerald-200">
              Device Paired Successfully!
            </h4>
            <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-300">
              Live data is now streaming straight to your MacBook server.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="mt-4 w-full rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700"
            >
              Done
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Device label
              </label>
              <input
                type="text"
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                disabled={status === 'active'}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            {!code ? (
              <button
                type="button"
                onClick={handleGenerateCode}
                disabled={status === 'creating'}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {status === 'creating' ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    <span>Generating…</span>
                  </>
                ) : (
                  <span>Generate 6-Digit Pairing Code</span>
                )}
              </button>
            ) : (
              <div className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-5 text-center dark:border-indigo-500/30 dark:bg-indigo-500/10">
                <p className="text-xs font-medium uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                  Enter Server URL &amp; Code in KidMonitor App
                </p>
                <p className="mt-1 font-mono text-xs text-slate-600 dark:text-slate-300">
                  {window.location.origin}
                </p>
                <div className="mt-3 font-mono text-4xl font-bold tracking-[0.22em] text-slate-900 dark:text-white">
                  {code}
                </div>
                <div className="mt-3 flex items-center justify-center gap-3 text-xs text-slate-600 dark:text-slate-400">
                  <span>{secondsLeft > 0 ? `Expires in ${mm}:${ss}` : 'Code expired'}</span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-indigo-500" />
                    Waiting…
                  </span>
                </div>

                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copied ? 'Copied' : 'Copy Code'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleGenerateCode}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>New Code</span>
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                {error}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
