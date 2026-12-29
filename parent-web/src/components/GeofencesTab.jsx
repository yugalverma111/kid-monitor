import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  MapPin,
  Plus,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  ShieldAlert,
  Clock,
} from 'lucide-react';
import { apiRequest } from '../api';
import { formatRelativeTime, formatTimeOnly } from '../utils/formatters';

export default function GeofencesTab({ device, now, lastEvent, refreshTick }) {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const layerGroupRef = useRef(null);

  const defaultLat = typeof device?.lat === 'number' ? device.lat : 12.9716;
  const defaultLng = typeof device?.lng === 'number' ? device.lng : 77.5946;

  const [geofences, setGeofences] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [name, setName] = useState('');
  const [radiusMeters, setRadiusMeters] = useState(250);
  const [pickedLat, setPickedLat] = useState(defaultLat);
  const [pickedLng, setPickedLng] = useState(defaultLng);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!device?.id) return undefined;
    let active = true;
    Promise.all([
      apiRequest(`/api/devices/${encodeURIComponent(device.id)}/geofences`),
      apiRequest(`/api/devices/${encodeURIComponent(device.id)}/alerts?limit=50`),
    ])
      .then(([gfData, alData]) => {
        if (!active) return;
        setGeofences(gfData.geofences || []);
        setAlerts(alData.alerts || []);
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Unable to load geofences.');
      });
    return () => {
      active = false;
    };
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (lastEvent?.deviceId !== device?.id) return;
    if (lastEvent?.type === 'geofences_updated' && Array.isArray(lastEvent?.geofences)) {
      setGeofences(lastEvent.geofences);
    } else if (lastEvent?.type === 'alert_added' && lastEvent?.alert) {
      setAlerts((prev) => [lastEvent.alert, ...prev].slice(0, 50));
    }
  }, [lastEvent, device?.id]);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return undefined;
    const map = L.map(mapContainerRef.current, { center: [pickedLat, pickedLng], zoom: 14 });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
      className: 'km-map-tiles',
    }).addTo(map);
    map.on('click', (e) => {
      setPickedLat(Number(e.latlng.lat.toFixed(6)));
      setPickedLng(Number(e.latlng.lng.toFixed(6)));
    });
    layerGroupRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;
    setTimeout(() => map.invalidateSize(), 120);
    return () => {
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
    };
  }, []);

  useEffect(() => {
    const group = layerGroupRef.current;
    if (!group) return;
    group.clearLayers();
    geofences.forEach((zone) => {
      L.circle([zone.lat, zone.lng], {
        radius: Number(zone.radiusMeters || 200),
        color: '#059669',
        fillColor: '#10B981',
        fillOpacity: 0.16,
        weight: 2,
      })
        .bindTooltip(`${zone.name} (${Math.round(zone.radiusMeters)}m)`)
        .addTo(group);
    });
    L.circle([pickedLat, pickedLng], {
      radius: Number(radiusMeters || 250),
      color: '#4F46E5',
      fillColor: '#4F46E5',
      fillOpacity: 0.12,
      weight: 2,
      dashArray: '6 4',
    }).addTo(group);
    L.circleMarker([pickedLat, pickedLng], {
      radius: 6,
      color: '#FFFFFF',
      weight: 2,
      fillColor: '#4F46E5',
      fillOpacity: 1,
    }).addTo(group);
    if (typeof device?.lat === 'number' && typeof device?.lng === 'number') {
      L.circleMarker([device.lat, device.lng], {
        radius: 7,
        color: '#FFFFFF',
        weight: 2,
        fillColor: '#E11D48',
        fillOpacity: 1,
      }).addTo(group);
    }
  }, [geofences, pickedLat, pickedLng, radiusMeters, device?.lat, device?.lng]);

  function handleUseDeviceLocation() {
    if (typeof device?.lat === 'number' && typeof device?.lng === 'number') {
      setPickedLat(Number(device.lat.toFixed(6)));
      setPickedLng(Number(device.lng.toFixed(6)));
      mapRef.current?.flyTo([device.lat, device.lng], 15, { duration: 0.5 });
    }
  }

  async function handleAddGeofence(e) {
    e.preventDefault();
    if (!name.trim()) {
      setError('Enter a name for the geofence zone.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/geofences`, {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          lat: Number(pickedLat),
          lng: Number(pickedLng),
          radiusMeters: Math.max(50, Number(radiusMeters) || 250),
        }),
      });
      setGeofences(data.geofences || []);
      setName('');
    } catch (err) {
      setError(err?.message || 'Could not save geofence.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteGeofence(id) {
    try {
      const data = await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/geofences/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
      setGeofences(data.geofences || []);
    } catch (err) {
      setError(err?.message || 'Could not delete geofence.');
    }
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
        <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900 lg:col-span-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-3 dark:border-slate-800">
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              <MapPin className="h-4 w-4 text-indigo-500" />
              Click map to pick a zone center
            </span>
            <button
              type="button"
              onClick={handleUseDeviceLocation}
              disabled={typeof device?.lat !== 'number'}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Crosshair className="h-3.5 w-3.5 text-indigo-500" />
              <span>Use Device Location</span>
            </button>
          </div>
          <div ref={mapContainerRef} className="h-[320px] w-full lg:h-[380px]" />
        </div>

        <form onSubmit={handleAddGeofence} className="flex flex-col justify-between rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900 lg:col-span-2">
          <div className="space-y-4">
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Add Geofence Zone</h3>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Home, School, Tuition"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
            <div>
              <div className="flex justify-between text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-300">Radius</span>
                <span className="font-semibold text-indigo-600">{radiusMeters} m</span>
              </div>
              <input
                type="range"
                min={50}
                max={2000}
                step={25}
                value={radiusMeters}
                onChange={(e) => setRadiusMeters(Number(e.target.value))}
                className="mt-2 w-full accent-indigo-600"
              />
            </div>
            <div className="rounded-xl bg-slate-50 p-3 font-mono text-[11px] text-slate-600 dark:bg-slate-800/70 dark:text-slate-300">
              Center: {pickedLat.toFixed(5)}, {pickedLng.toFixed(5)}
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            <Plus className="h-4 w-4" />
            <span>{saving ? 'Saving…' : 'Add Geofence'}</span>
          </button>
        </form>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="border-b border-slate-100 px-5 py-3.5 dark:border-slate-800">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Saved Zones ({geofences.length})
            </h3>
          </div>
          {geofences.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No geofence zones yet.</div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {geofences.map((zone) => (
                <div key={zone.id} className="flex items-center justify-between gap-3 px-5 py-3.5">
                  <div>
                    <p className="text-sm font-semibold text-slate-900 dark:text-white">{zone.name}</p>
                    <p className="font-mono text-[11px] text-slate-400">
                      {Number(zone.lat).toFixed(4)}, {Number(zone.lng).toFixed(4)} · {Math.round(zone.radiusMeters || 200)}m
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteGeofence(zone.id)}
                    className="rounded-xl p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900">
          <div className="border-b border-slate-100 px-5 py-3.5 dark:border-slate-800">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Recent Alerts ({alerts.length})
            </h3>
          </div>
          {alerts.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No alerts yet.</div>
          ) : (
            <div className="max-h-[340px] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
              {alerts.map((alert) => {
                const isEnter = alert.type === 'geofence_enter';
                const isLimit = alert.type === 'daily_limit';
                return (
                  <div key={alert.id} className="flex items-start gap-3 px-5 py-3.5">
                    <span className={`mt-0.5 rounded-xl p-2 ${isEnter ? 'bg-emerald-50 text-emerald-600' : isLimit ? 'bg-rose-50 text-rose-600' : 'bg-amber-50 text-amber-600'}`}>
                      {isEnter ? <CheckCircle2 className="h-4 w-4" /> : isLimit ? <ShieldAlert className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">{alert.title}</p>
                        <span className="shrink-0 text-[11px] text-slate-400">{formatRelativeTime(alert.timestamp, now)}</span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{alert.message}</p>
                      <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-slate-400">
                        <Clock className="h-3 w-3" />
                        {formatTimeOnly(alert.timestamp)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
