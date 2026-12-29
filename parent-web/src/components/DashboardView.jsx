import React, { useEffect, useRef, useState } from 'react';
import {
  Shield,
  Plus,
  LogOut,
  Smartphone,
  Activity,
  MapPin,
  Bell,
  BarChart3,
  LayoutDashboard,
  Lock,
  Radar,
  Radio,
  Phone,
  MessageSquare,
  Users,
  Image,
  Aperture,
} from 'lucide-react';
import { apiRequest, getToken, getWsUrl } from '../api';
import { isDeviceOnline } from '../utils/formatters';
import ThemeToggle from './ThemeToggle';
import RefreshButton from './RefreshButton';
import DeviceCard from './DeviceCard';
import PairDeviceModal from './PairDeviceModal';
import LocationTab from './LocationTab';
import NotificationsTab from './NotificationsTab';
import AppUsageTab from './AppUsageTab';
import ControlsTab from './ControlsTab';
import GeofencesTab from './GeofencesTab';
import LiveMonitorTab from './LiveMonitorTab';
import CallsTab from './CallsTab';
import SmsTab from './SmsTab';
import ContactsTab from './ContactsTab';
import GalleryTab from './GalleryTab';
import SnapshotsTab from './SnapshotsTab';
import AmbientMicCard from './AmbientMicCard';
import useAmbientMic from '../hooks/useAmbientMic';

const TABS = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'location', label: 'Location', icon: MapPin },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'calls', label: 'Calls', icon: Phone },
  { id: 'sms', label: 'SMS', icon: MessageSquare },
  { id: 'contacts', label: 'Contacts', icon: Users },
  { id: 'gallery', label: 'Gallery', icon: Image },
  { id: 'usage', label: 'App Usage', icon: BarChart3 },
  { id: 'controls', label: 'Controls', icon: Lock },
  { id: 'geofences', label: 'Geofences', icon: Radar },
  { id: 'snapshots', label: 'Snapshots', icon: Aperture },
  { id: 'live', label: 'Live Monitor', icon: Radio },
];

export default function DashboardView({ user, dark, onToggleTheme, onSignOut }) {
  const wsRef = useRef(null);
  const wsListenersRef = useRef(new Set());
  const [wsConnected, setWsConnected] = useState(false);
  const [lastEvent, setLastEvent] = useState(null);
  const [alertToast, setAlertToast] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  function subscribeWs(handler) {
    wsListenersRef.current.add(handler);
    return () => wsListenersRef.current.delete(handler);
  }

  const [devices, setDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(() => {
    try {
      return localStorage.getItem('km_selected_device_id') || null;
    } catch {
      return null;
    }
  });
  const [activeTab, setActiveTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pairOpen, setPairOpen] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    try {
      if (selectedDeviceId) localStorage.setItem('km_selected_device_id', selectedDeviceId);
    } catch {
      // Ignore
    }
  }, [selectedDeviceId]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);

  // Load initial device list from local SQLite API
  useEffect(() => {
    let active = true;
    setLoading(true);
    apiRequest('/api/devices')
      .then((data) => {
        if (!active) return;
        const list = data.devices || [];
        setDevices(list);
        setSelectedDeviceId((prev) =>
          prev && list.some((d) => d.id === prev) ? prev : list[0]?.id || null
        );
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Unable to load devices.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Persistent WebSocket connection with automatic reconnect
  useEffect(() => {
    let closedByUs = false;
    let reconnectTimer = null;

    function connect() {
      const token = getToken();
      if (!token || closedByUs) return;

      const ws = new WebSocket(getWsUrl(token));
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onmessage = (evt) => {
        let msg;
        try {
          msg = JSON.parse(evt.data);
        } catch {
          return;
        }
        // Deliver synchronously to all subscribers so rapid WebRTC ICE candidates are never dropped
        wsListenersRef.current.forEach((fn) => {
          try {
            fn(msg);
          } catch {
            // Ignore individual listener errors
          }
        });
        setLastEvent(msg);

        if (msg.type === 'alert_added' && msg.alert) {
          setAlertToast(msg.alert);
          setTimeout(() => setAlertToast((curr) => (curr?.id === msg.alert.id ? null : curr)), 5000);
        }

        if (msg.type === 'device_updated' && msg.device) {
          setDevices((prev) => {
            const exists = prev.some((d) => d.id === msg.device.id);
            const next = exists
              ? prev.map((d) => (d.id === msg.device.id ? msg.device : d))
              : [msg.device, ...prev];
            return next.sort((a, b) => (b.lastSeenMillis || 0) - (a.lastSeenMillis || 0));
          });
          setSelectedDeviceId((prev) => prev || msg.device.id);
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closedByUs) {
          reconnectTimer = setTimeout(connect, 2500);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connect();

    return () => {
      closedByUs = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        wsRef.current?.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    };
  }, []);

  function sendWsMessage(payload) {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  async function handleGlobalRefresh() {
    setRefreshing(true);
    if (selectedDeviceId) {
      sendWsMessage({ type: 'command', deviceId: selectedDeviceId, action: 'sync_now' });
    }
    try {
      const data = await apiRequest('/api/devices');
      if (Array.isArray(data.devices)) setDevices(data.devices);
    } catch {
      // Ignore
    }
    setRefreshTick((t) => t + 1);
    setTimeout(() => setRefreshing(false), 900);
  }

  async function handleRemoveDevice(device) {
    if (!window.confirm(`Unlink "${device.name || device.id}" from your local server?`)) {
      return;
    }
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(device.id)}`, {
        method: 'DELETE',
      });
      setDevices((prev) => {
        const next = prev.filter((d) => d.id !== device.id);
        setSelectedDeviceId(next[0]?.id || null);
        return next;
      });
    } catch (err) {
      setError(err?.message || 'Could not remove device.');
    }
  }

  const onlineCount = devices.filter((d) => isDeviceOnline(d, now)).length;
  const selectedDevice = devices.find((d) => d.id === selectedDeviceId) || devices[0] || null;
  const ambient = useAmbientMic({
    device: selectedDevice,
    subscribeWs,
    sendWsMessage,
    wsConnected,
  });

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/85">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm shadow-indigo-600/25">
              <Shield className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-sm font-bold leading-tight text-slate-900 dark:text-white sm:text-base">
                KidMonitor
              </h1>
              <p className="hidden text-[11px] text-slate-500 dark:text-slate-400 sm:block">
                {user?.email} · {wsConnected ? 'Live WS Connected' : 'Reconnecting…'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPairOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm shadow-indigo-600/20 transition hover:bg-indigo-700 sm:text-sm"
            >
              <Plus className="h-4 w-4" />
              <span>Pair Device</span>
            </button>
            <ThemeToggle dark={dark} onToggle={onToggleTheme} />
            <button
              type="button"
              onClick={onSignOut}
              title="Sign out"
              className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        <audio ref={ambient.audioRef} autoPlay className="hidden" />
        {alertToast && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 shadow-sm dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
            <div>
              <span className="font-bold">{alertToast.title}:</span> {alertToast.message}
            </div>
            <div className="flex items-center gap-2">
              {alertToast.type === 'new_call' && (
                <button
                  type="button"
                  onClick={() => {
                    if (ambient.state === 'live' || ambient.state === 'connecting') ambient.stop();
                    else ambient.start();
                  }}
                  className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                >
                  {ambient.state === 'live' || ambient.state === 'connecting'
                    ? 'Stop Ambient Mic'
                    : 'Listen Live (Ambient Mic)'}
                </button>
              )}
              <button type="button" onClick={() => setAlertToast(null)} className="font-semibold hover:underline">
                Dismiss
              </button>
            </div>
          </div>
        )}
        <section className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white sm:text-2xl">
              {selectedDevice ? selectedDevice.name || 'Linked Device' : 'Linked Devices'}
            </h2>
            <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
              100% self-hosted on your MacBook Air M1 · SQLite + WebSocket.
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs font-medium">
            {selectedDevice && (
              <RefreshButton onClick={handleGlobalRefresh} refreshing={refreshing} />
            )}
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-slate-700 shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
              <Smartphone className="h-3.5 w-3.5 text-indigo-500" />
              {devices.length} {devices.length === 1 ? 'device' : 'devices'}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-slate-700 shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
              <Activity className="h-3.5 w-3.5 text-emerald-500" />
              {onlineCount} online
            </span>
          </div>
        </section>

        {devices.length > 1 && (
          <div className="mb-4 flex gap-2 overflow-x-auto pb-1">
            {devices.map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() => setSelectedDeviceId(d.id)}
                className={`inline-flex shrink-0 items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                  d.id === selectedDevice?.id
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-indigo-300'
                    : 'border-slate-200 bg-white text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    isDeviceOnline(d, now) ? 'bg-emerald-500' : 'bg-slate-400'
                  }`}
                />
                <span>{d.name || d.id}</span>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className="mb-5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            {error}
          </div>
        )}

        {loading ? (
          <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
            <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
            <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
              Loading devices from local SQLite…
            </p>
          </div>
        ) : !selectedDevice ? (
          <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
              <Smartphone className="h-7 w-7" />
            </div>
            <h3 className="mt-4 text-base font-bold text-slate-900 dark:text-white">
              No device paired yet
            </h3>
            <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
              Click <strong>Pair Device</strong>, then enter{' '}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs dark:bg-slate-800">
                {window.location.origin}
              </code>{' '}
              and the 6-digit code in the KidMonitor v5.0 app on your Samsung S23 FE.
            </p>
            <button
              type="button"
              onClick={() => setPairOpen(true)}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>Pair Device</span>
            </button>
          </div>
        ) : (
          <>
            <nav
              aria-label="Device monitoring tabs"
              className="mb-5 flex gap-1.5 overflow-x-auto rounded-2xl border border-slate-200/80 bg-white p-1.5 shadow-sm dark:border-slate-800 dark:bg-slate-900"
            >
              {TABS.map(({ id, label, icon: Icon }) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    className={`inline-flex shrink-0 flex-1 items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-xs font-semibold transition sm:text-sm ${
                      active
                        ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-600/25'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </nav>

            {(ambient.state === 'live' || ambient.state === 'connecting') &&
              activeTab !== 'live' &&
              activeTab !== 'calls' && (
                <div className="mb-4">
                  <AmbientMicCard ambient={ambient} compact />
                </div>
              )}

            {activeTab === 'overview' && (
              <div className="space-y-4">
                <DeviceCard
                  device={selectedDevice}
                  now={now}
                  onRemove={handleRemoveDevice}
                />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {[
                    {
                      tab: 'location',
                      icon: MapPin,
                      title: 'Live Location',
                      desc:
                        typeof selectedDevice.lat === 'number'
                          ? `${selectedDevice.lat.toFixed(4)}, ${selectedDevice.lng.toFixed(4)}`
                          : 'Waiting for GPS fix',
                    },
                    {
                      tab: 'notifications',
                      icon: Bell,
                      title: 'Notifications',
                      desc: 'Real-time local alert feed & search',
                    },
                    {
                      tab: 'live',
                      icon: Radio,
                      title: 'Live Monitor',
                      desc: 'Camera, one-way audio, screen & ring',
                    },
                  ].map(({ tab, icon: Icon, title, desc }) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setActiveTab(tab)}
                      className="flex items-start gap-3 rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-sm transition hover:border-indigo-300 dark:border-slate-800 dark:bg-slate-900"
                    >
                      <div className="rounded-xl bg-indigo-50 p-2 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 dark:text-white">
                          {title}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                          {desc}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeTab === 'location' && (
              <LocationTab
                device={selectedDevice}
                now={now}
                demoMode={false}
                subscribeWs={subscribeWs}
                sendWsMessage={sendWsMessage}
                wsConnected={wsConnected}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'notifications' && (
              <NotificationsTab
                device={selectedDevice}
                now={now}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'calls' && (
              <CallsTab
                device={selectedDevice}
                now={now}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
                ambient={ambient}
              />
            )}

            {activeTab === 'sms' && (
              <SmsTab device={selectedDevice} now={now} lastEvent={lastEvent} refreshTick={refreshTick} />
            )}

            {activeTab === 'contacts' && (
              <ContactsTab device={selectedDevice} lastEvent={lastEvent} refreshTick={refreshTick} />
            )}

            {activeTab === 'gallery' && (
              <GalleryTab
                device={selectedDevice}
                lastEvent={lastEvent}
                sendWsMessage={sendWsMessage}
                wsConnected={wsConnected}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'usage' && (
              <AppUsageTab
                device={selectedDevice}
                now={now}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'controls' && (
              <ControlsTab
                device={selectedDevice}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'geofences' && (
              <GeofencesTab
                device={selectedDevice}
                now={now}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'snapshots' && (
              <SnapshotsTab
                device={selectedDevice}
                lastEvent={lastEvent}
                refreshTick={refreshTick}
              />
            )}

            {activeTab === 'live' && (
              <LiveMonitorTab
                device={selectedDevice}
                subscribeWs={subscribeWs}
                sendWsMessage={sendWsMessage}
                wsConnected={wsConnected}
                ambient={ambient}
              />
            )}
          </>
        )}
      </main>

      <PairDeviceModal
        open={pairOpen}
        onClose={() => setPairOpen(false)}
        lastEvent={lastEvent}
      />
    </div>
  );
}
