import React from 'react';
import {
  Headphones,
  Square,
  Volume2,
  VolumeX,
  Circle,
  AlertCircle,
  Download,
} from 'lucide-react';

function formatRecTime(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export default function AmbientMicCard({ ambient, compact = false }) {
  const {
    state,
    message,
    inCallNote,
    muted,
    setMuted,
    volume,
    setVolume,
    level,
    isRecording,
    recSeconds,
    savedNotice,
    start,
    stop,
    toggleRecording,
  } = ambient;

  const isActive = state === 'live' || state === 'connecting';

  const statusMeta = {
    idle: {
      label: 'Stopped',
      badge: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
      dot: 'bg-slate-400',
    },
    connecting: {
      label: 'Connecting…',
      badge: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300',
      dot: 'animate-pulse bg-amber-500',
    },
    live: {
      label: 'Listening Live',
      badge: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300',
      dot: 'animate-pulse bg-emerald-500',
    },
    error: {
      label: 'Error',
      badge: 'bg-rose-50 text-rose-700 ring-1 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300',
      dot: 'bg-rose-500',
    },
  }[state] || {
    label: 'Stopped',
    badge: 'bg-slate-100 text-slate-600',
    dot: 'bg-slate-400',
  };

  return (
    <section
      className={`rounded-3xl border shadow-soft transition ${
        state === 'live'
          ? 'border-emerald-300/80 bg-emerald-50/40 dark:border-emerald-500/40 dark:bg-emerald-950/20'
          : 'border-slate-200/80 bg-white dark:border-slate-800 dark:bg-slate-900'
      } ${compact ? 'p-4' : 'p-5 sm:p-6'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`rounded-2xl p-2.5 ${
              state === 'live'
                ? 'bg-emerald-600 text-white'
                : 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400'
            }`}
          >
            <Headphones className={`h-5 w-5 ${state === 'live' ? 'animate-pulse' : ''}`} />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white sm:text-base">
                Live One-Way Mic (Ambient Listen)
              </h3>
              <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusMeta.badge}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`} />
                {statusMeta.label}
              </span>
              {isRecording && (
                <span className="inline-flex items-center gap-1 rounded-full bg-rose-600 px-2 py-0.5 font-mono text-[10px] font-bold text-white">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
                  REC {formatRecTime(recSeconds)}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {message}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {state === 'live' && (
            <button
              type="button"
              onClick={toggleRecording}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold text-white transition ${
                isRecording
                  ? 'bg-slate-800 hover:bg-slate-900 dark:bg-slate-700'
                  : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {isRecording ? (
                <>
                  <Square className="h-3 w-3 fill-current" />
                  <span>Stop &amp; Save Audio</span>
                </>
              ) : (
                <>
                  <Circle className="h-3 w-3 fill-current" />
                  <span>Record Live Audio</span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={isActive ? stop : start}
            className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white shadow-sm transition sm:text-sm ${
              isActive
                ? 'bg-rose-600 hover:bg-rose-700'
                : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            {isActive ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>Stop</span>
              </>
            ) : (
              <>
                <Headphones className="h-4 w-4" />
                <span>Listen Live (Ambient Mic)</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Audio Level Meter & Volume Controls */}
      {isActive && (
        <div className="mt-4 flex flex-wrap items-center gap-4 rounded-2xl border border-emerald-200/60 bg-white/80 px-4 py-2.5 dark:border-emerald-500/20 dark:bg-slate-900/60">
          <div className="flex min-w-[160px] flex-1 items-center gap-2.5">
            <span className="text-[11px] font-semibold text-slate-500">Level</span>
            <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-teal-400 to-amber-400 transition-[width] duration-75"
                style={{ width: `${state === 'live' ? level : 0}%` }}
              />
            </div>
            <span className="w-8 text-right font-mono text-[11px] text-slate-500">
              {state === 'live' ? `${level}%` : '—'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              title={muted ? 'Unmute' : 'Mute'}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
            >
              {muted ? <VolumeX className="h-4 w-4 text-rose-500" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                setMuted(false);
                setVolume(Number(e.target.value));
              }}
              className="w-24 accent-emerald-600"
            />
          </div>
        </div>
      )}

      {inCallNote && state === 'live' && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>Ambient mic active — call audio may be limited on earpiece mode.</span>
        </div>
      )}

      {savedNotice && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] font-medium text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200">
          <Download className="h-3.5 w-3.5 shrink-0" />
          <span>{savedNotice}</span>
        </div>
      )}
    </section>
  );
}
