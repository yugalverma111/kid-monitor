/**
 * Heartbeat freshness threshold.
 * Kid app sends updates every 60 seconds; allow 2.5 minutes grace for network/Doze jitter.
 */
export const ONLINE_THRESHOLD_MS = 150_000;

export function toMillis(ts) {
  if (!ts) return null;
  if (typeof ts === 'number') return ts;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isDeviceOnline(device, now = Date.now()) {
  if (!device || device.online === false) return false;
  const lastMs = toMillis(device.lastSeen) ?? device.lastSeenMillis ?? null;
  if (!lastMs) return false;
  return now - lastMs <= ONLINE_THRESHOLD_MS;
}

export function formatRelativeTime(ts, now = Date.now()) {
  const ms = toMillis(ts);
  if (!ms) return 'Never';
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 15) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

export function formatTimestamp(ts) {
  const ms = toMillis(ts);
  if (!ms) return '—';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ms));
}

export function formatTimeOnly(ts) {
  const ms = toMillis(ts);
  if (!ms) return '—';
  return new Intl.DateTimeFormat(undefined, {
    timeStyle: 'short',
  }).format(new Date(ms));
}

export function formatDurationMinutes(minutes) {
  const total = Math.max(0, Math.round(minutes || 0));
  if (total < 60) return `${total}m`;
  const hrs = Math.floor(total / 60);
  const mins = total % 60;
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`;
}

export function getTodayDateKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function generatePairingCode() {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const arr = new Uint32Array(1);
    window.crypto.getRandomValues(arr);
    return String(100000 + (arr[0] % 900000));
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

export function getBatteryTone(level, isCharging) {
  if (isCharging) {
    return {
      text: 'text-emerald-600 dark:text-emerald-400',
      bar: 'bg-emerald-500',
      softBg: 'bg-emerald-50 dark:bg-emerald-500/10',
    };
  }
  if (typeof level !== 'number') {
    return {
      text: 'text-slate-500 dark:text-slate-400',
      bar: 'bg-slate-400',
      softBg: 'bg-slate-100 dark:bg-slate-800',
    };
  }
  if (level <= 20) {
    return {
      text: 'text-rose-600 dark:text-rose-400',
      bar: 'bg-rose-500',
      softBg: 'bg-rose-50 dark:bg-rose-500/10',
    };
  }
  if (level <= 45) {
    return {
      text: 'text-amber-600 dark:text-amber-400',
      bar: 'bg-amber-500',
      softBg: 'bg-amber-50 dark:bg-amber-500/10',
    };
  }
  return {
    text: 'text-emerald-600 dark:text-emerald-400',
    bar: 'bg-emerald-500',
    softBg: 'bg-emerald-50 dark:bg-emerald-500/10',
  };
}

export function getAppColor(name = '') {
  const palette = [
    'bg-indigo-500',
    'bg-emerald-500',
    'bg-sky-500',
    'bg-amber-500',
    'bg-rose-500',
    'bg-violet-500',
    'bg-cyan-500',
    'bg-fuchsia-500',
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) % 997;
  }
  return palette[hash % palette.length];
}
