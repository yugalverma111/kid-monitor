import React from 'react';
import { RefreshCw } from 'lucide-react';

export default function RefreshButton({ onClick, refreshing = false, label = 'Refresh' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={refreshing}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 hover:text-indigo-600 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
      title="Sync fresh data from phone and reload"
    >
      <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin text-indigo-500' : ''}`} />
      <span>{refreshing ? 'Syncing…' : label}</span>
    </button>
  );
}
