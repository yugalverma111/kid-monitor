import React from 'react';
import {
  Smartphone,
  BatteryCharging,
  BatteryLow,
  BatteryMedium,
  BatteryFull,
  Clock,
  Wifi,
  WifiOff,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  isDeviceOnline,
  formatRelativeTime,
  formatTimestamp,
  getBatteryTone,
} from '../utils/formatters';

function BatteryIcon({ level, isCharging, className }) {
  if (isCharging) return <BatteryCharging className={className} />;
  if (typeof level !== 'number') return <BatteryMedium className={className} />;
  if (level <= 20) return <BatteryLow className={className} />;
  if (level <= 65) return <BatteryMedium className={className} />;
  return <BatteryFull className={className} />;
}

export default function DeviceCard({ device, now, onRemove }) {
  const online = isDeviceOnline(device, now);
  const batteryLevel =
    typeof device.batteryLevel === 'number'
      ? Math.max(0, Math.min(100, Math.round(device.batteryLevel)))
      : null;
  const isCharging = Boolean(device.isCharging);
  const chargingType = device.chargingType || (isCharging ? 'Charging' : 'Battery');
  const tone = getBatteryTone(batteryLevel, isCharging);
  const lastSeenSource = device.lastSeen ?? device.lastSeenMillis ?? null;

  return (
    <article className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft transition dark:border-slate-800 dark:bg-slate-900 dark:shadow-soft-dark">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800 sm:px-6">
        <div className="flex items-center gap-3.5">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
            <Smartphone className="h-6 w-6" />
          </div>
          <div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white">
              {device.name || 'Samsung Galaxy S23 FE'}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {[
                device.model || 'SM-S711B',
                device.androidVersion ? `Android ${device.androidVersion}` : null,
                device.appVersion ? `v${device.appVersion}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
              online
                ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30'
                : 'bg-slate-100 text-slate-600 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:ring-slate-700'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                online ? 'animate-pulse bg-emerald-500' : 'bg-slate-400'
              }`}
            />
            {online ? 'Online' : 'Offline'}
          </span>

          {onRemove && (
            <button
              type="button"
              onClick={() => onRemove(device)}
              title="Unlink device"
              className="rounded-xl p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Metrics Grid */}
      <div className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-3 sm:p-6">
        {/* Battery */}
        <div className="rounded-2xl border border-slate-100 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Battery
            </span>
            <span className={`rounded-lg p-1.5 ${tone.softBg}`}>
              <BatteryIcon level={batteryLevel} isCharging={isCharging} className={`h-4 w-4 ${tone.text}`} />
            </span>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {batteryLevel !== null ? `${batteryLevel}%` : '—'}
            </span>
          </div>
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
            <div
              className={`h-full rounded-full transition-all duration-500 ${tone.bar}`}
              style={{ width: `${batteryLevel ?? 0}%` }}
            />
          </div>
        </div>

        {/* Charging Status */}
        <div className="rounded-2xl border border-slate-100 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Power Status
            </span>
            <span
              className={`rounded-lg p-1.5 ${
                isCharging
                  ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400'
                  : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'
              }`}
            >
              <Zap className="h-4 w-4" />
            </span>
          </div>
          <p className="mt-2 text-lg font-bold text-slate-900 dark:text-white">
            {isCharging ? 'Charging' : 'On Battery'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {isCharging ? `Source: ${chargingType}` : 'Unplugged'}
          </p>
        </div>

        {/* Last Seen */}
        <div className="rounded-2xl border border-slate-100 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Last Seen
            </span>
            <span className="rounded-lg bg-indigo-50 p-1.5 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400">
              <Clock className="h-4 w-4" />
            </span>
          </div>
          <p className="mt-2 text-lg font-bold text-slate-900 dark:text-white">
            {formatRelativeTime(lastSeenSource, now)}
          </p>
          <p className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
            {formatTimestamp(lastSeenSource)}
          </p>
        </div>
      </div>

      {/* Footer Connection Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/50 px-5 py-3 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400 sm:px-6">
        <span className="inline-flex items-center gap-1.5">
          {online ? (
            <Wifi className="h-3.5 w-3.5 text-emerald-500" />
          ) : (
            <WifiOff className="h-3.5 w-3.5 text-slate-400" />
          )}
          {online
            ? 'Receiving 60s heartbeat updates'
            : 'No heartbeat in the last 2.5 minutes'}
        </span>
        <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
          ID: {device.id}
        </span>
      </div>
    </article>
  );
}
