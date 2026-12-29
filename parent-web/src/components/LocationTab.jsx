import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import { Crosshair, MapPin, Navigation, Gauge, Clock } from 'lucide-react';
import { formatRelativeTime, formatTimestamp } from '../utils/formatters';

function createDeviceIcon() {
  return L.divIcon({
    className: 'km-device-pin',
    html: `
      <div style="position:relative;width:28px;height:28px;display:flex;align-items:center;justify-content:center;">
        <span style="position:absolute;inset:0;border-radius:9999px;background:rgba(79,70,229,0.28);animation:km-ping 1.8s cubic-bezier(0,0,0.2,1) infinite;"></span>
        <span style="position:relative;width:16px;height:16px;border-radius:9999px;background:#4F46E5;border:3px solid #FFFFFF;box-shadow:0 2px 8px rgba(15,23,42,0.35);"></span>
      </div>
    `,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14],
  });
}

export default function LocationTab({ device, now, demoMode }) {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const circleRef = useRef(null);

  const hasCoords =
    typeof device?.lat === 'number' &&
    typeof device?.lng === 'number' &&
    !Number.isNaN(device.lat) &&
    !Number.isNaN(device.lng);

  const lat = hasCoords ? device.lat : null;
  const lng = hasCoords ? device.lng : null;
  const accuracy = typeof device?.accuracy === 'number' ? Math.round(device.accuracy) : null;
  const speedKmh =
    typeof device?.speed === 'number' ? Math.max(0, device.speed * 3.6).toFixed(1) : '0.0';
  const locTime = device?.locationTimestamp ?? device?.lastSeen ?? device?.lastSeenMillis ?? null;

  useEffect(() => {
    if (!hasCoords || !mapContainerRef.current) return undefined;

    if (!mapRef.current) {
      const map = L.map(mapContainerRef.current, {
        center: [lat, lng],
        zoom: 16,
        zoomControl: true,
      });

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19,
        className: 'km-map-tiles',
      }).addTo(map);

      mapRef.current = map;

      // Ensure tiles render properly after tab transition
      setTimeout(() => map.invalidateSize(), 120);
    }

    const map = mapRef.current;
    const popupHtml = `
      <div style="font-size:12px;line-height:1.4;">
        <strong>${device.name || 'Samsung Galaxy S23 FE'}</strong><br/>
        Battery: ${device.batteryLevel ?? '—'}%<br/>
        Accuracy: ${accuracy !== null ? `±${accuracy} m` : '—'}<br/>
        Updated: ${formatRelativeTime(locTime, now)}
      </div>
    `;

    if (!markerRef.current) {
      markerRef.current = L.marker([lat, lng], { icon: createDeviceIcon() })
        .addTo(map)
        .bindPopup(popupHtml);
    } else {
      markerRef.current.setLatLng([lat, lng]).setPopupContent(popupHtml);
    }

    const circleRadius = Math.max(10, accuracy || 25);
    if (!circleRef.current) {
      circleRef.current = L.circle([lat, lng], {
        radius: circleRadius,
        color: '#4F46E5',
        fillColor: '#4F46E5',
        fillOpacity: 0.14,
        weight: 1.5,
      }).addTo(map);
    } else {
      circleRef.current.setLatLng([lat, lng]).setRadius(circleRadius);
    }

    return undefined;
  }, [hasCoords, lat, lng, accuracy, device?.name, device?.batteryLevel, locTime, now]);

  useEffect(() => {
    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        markerRef.current = null;
        circleRef.current = null;
      }
    };
  }, []);

  function handleCenter() {
    if (mapRef.current && hasCoords) {
      mapRef.current.flyTo([lat, lng], 16, { duration: 0.6 });
      markerRef.current?.openPopup();
    }
  }

  if (!hasCoords) {
    return (
      <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
          <MapPin className="h-6 w-6" />
        </div>
        <h3 className="mt-4 text-base font-bold text-slate-900 dark:text-white">
          Waiting for first GPS fix
        </h3>
        <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
          Grant <strong>Location (While using &amp; Allow all the time)</strong> inside the KidMonitor app on the Samsung S23 FE to start live tracking.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900 dark:shadow-soft-dark">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Live Location
            </h3>
            {demoMode && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                Sample GPS
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleCenter}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm shadow-indigo-600/20 transition hover:bg-indigo-700"
          >
            <Crosshair className="h-3.5 w-3.5" />
            <span>Center on Device</span>
          </button>
        </div>

        <div ref={mapContainerRef} className="h-[380px] w-full sm:h-[440px]" />
      </div>

      {/* Location Stats */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Coordinates &amp; Accuracy</span>
            <Navigation className="h-4 w-4 text-indigo-500" />
          </div>
          <p className="mt-1.5 font-mono text-sm font-bold text-slate-900 dark:text-white">
            {lat.toFixed(5)}, {lng.toFixed(5)}
          </p>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Accuracy: {accuracy !== null ? `±${accuracy} meters` : 'Unknown'}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Speed</span>
            <Gauge className="h-4 w-4 text-emerald-500" />
          </div>
          <p className="mt-1.5 text-lg font-bold text-slate-900 dark:text-white">
            {speedKmh} km/h
          </p>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            {Number(speedKmh) < 1 ? 'Stationary' : 'Moving'}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Last Updated</span>
            <Clock className="h-4 w-4 text-amber-500" />
          </div>
          <p className="mt-1.5 text-lg font-bold text-slate-900 dark:text-white">
            {formatRelativeTime(locTime, now)}
          </p>
          <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
            {formatTimestamp(locTime)}
          </p>
        </div>
      </div>
    </div>
  );
}
