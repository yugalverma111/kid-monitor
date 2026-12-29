import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Crosshair,
  MapPin,
  Navigation,
  Gauge,
  Clock,
  ExternalLink,
  Layers,
  Play,
  Pause,
  RotateCcw,
  Route,
  Calendar,
  Compass,
  Radio,
} from 'lucide-react';
import { apiRequest } from '../api';
import { formatRelativeTime, formatTimestamp } from '../utils/formatters';

const TILE_LAYERS = {
  road: {
    label: 'Map',
    url: 'https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
    attribution: '&copy; Google Maps',
  },
  satellite: {
    label: 'Satellite',
    url: 'https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    attribution: '&copy; Google Satellite',
  },
};

function todayInputValue() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function headingToCardinal(deg) {
  if (deg === null || deg === undefined || Number.isNaN(deg)) return '—';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round(((deg % 360) + 360) % 360 / 45) % 8;
  return `${Math.round(((deg % 360) + 360) % 360)}° ${dirs[idx]}`;
}

function formatDistance(meters) {
  if (!meters || meters <= 0) return '0 m';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function formatShortTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function shortestAngleLerp(from, to, t) {
  if (from === null || from === undefined || Number.isNaN(from)) return to;
  if (to === null || to === undefined || Number.isNaN(to)) return from;
  let delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

function createDirectionalDeviceIcon(headingDeg) {
  const angle = Number.isFinite(headingDeg) ? headingDeg : 0;
  const showCone = Number.isFinite(headingDeg);
  return L.divIcon({
    className: 'km-device-pin',
    html: `
      <div style="position:relative;width:54px;height:54px;display:flex;align-items:center;justify-content:center;">
        <div class="km-heading-rotator" style="position:absolute;inset:0;transform:rotate(${angle}deg);transition:transform 0.25s linear;opacity:${showCone ? 1 : 0};pointer-events:none;">
          <svg viewBox="0 0 54 54" width="54" height="54" style="display:block;">
            <defs>
              <linearGradient id="kmConeGrad" x1="0" y1="1" x2="0" y2="0">
                <stop offset="0%" stop-color="#2563EB" stop-opacity="0.45"/>
                <stop offset="100%" stop-color="#2563EB" stop-opacity="0"/>
              </linearGradient>
            </defs>
            <path d="M27 27 L14 4 A24 24 0 0 1 40 4 Z" fill="url(#kmConeGrad)" />
            <polygon points="27,4 32,14 22,14" fill="#1D4ED8" stroke="#FFFFFF" stroke-width="1.2" stroke-linejoin="round" />
          </svg>
        </div>
        <span style="position:absolute;width:30px;height:30px;border-radius:9999px;background:rgba(37,99,235,0.22);animation:km-ping 1.8s cubic-bezier(0,0,0.2,1) infinite;"></span>
        <span style="position:relative;width:16px;height:16px;border-radius:9999px;background:#2563EB;border:3px solid #FFFFFF;box-shadow:0 2px 8px rgba(15,23,42,0.4);"></span>
      </div>
    `,
    iconSize: [54, 54],
    iconAnchor: [27, 27],
    popupAnchor: [0, -18],
  });
}

function createPinIcon(color, label) {
  return L.divIcon({
    className: 'km-route-pin',
    html: `
      <div style="display:flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:9999px;background:${color};color:#fff;font-size:10px;font-weight:700;border:2.5px solid #fff;box-shadow:0 2px 6px rgba(15,23,42,0.35);">
        ${label}
      </div>
    `,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
    popupAnchor: [0, -12],
  });
}

export default function LocationTab({
  device,
  now,
  demoMode,
  subscribeWs,
  sendWsMessage,
  wsConnected,
  refreshTick,
}) {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const tileLayerRef = useRef(null);
  const markerRef = useRef(null);
  const circleRef = useRef(null);
  const routeLayerRef = useRef(null);
  const replayMarkerRef = useRef(null);

  // Smooth marker interpolation state
  const currentPosRef = useRef({ lat: null, lng: null, heading: null });
  const animFrameRef = useRef(null);
  const followRef = useRef(true);

  const [mapStyle, setMapStyle] = useState('road'); // 'road' | 'satellite'
  const [followDevice, setFollowDevice] = useState(true);
  const [liveTracking, setLiveTracking] = useState(true);

  // Live location state (starts from device row, updates smoothly via WS location_update)
  const [liveLoc, setLiveLoc] = useState(() => ({
    lat: typeof device?.lat === 'number' ? device.lat : null,
    lng: typeof device?.lng === 'number' ? device.lng : null,
    accuracy: typeof device?.accuracy === 'number' ? device.accuracy : null,
    speed: typeof device?.speed === 'number' ? device.speed : 0,
    bearing: typeof device?.bearing === 'number' ? device.bearing : null,
    heading: typeof device?.heading === 'number' ? device.heading : null,
    timestamp: device?.locationTimestamp ?? device?.lastSeen ?? device?.lastSeenMillis ?? null,
  }));

  // Timeline / Route History state
  const [selectedDate, setSelectedDate] = useState(todayInputValue);
  const [historyPoints, setHistoryPoints] = useState([]);
  const [historyStops, setHistoryStops] = useState([]);
  const [totalDistMeters, setTotalDistMeters] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedEntryIdx, setSelectedEntryIdx] = useState(null);

  // Route Replay state
  const [isPlaying, setIsPlaying] = useState(false);
  const [replayIdx, setReplayIdx] = useState(0);
  const [replaySpeed, setReplaySpeed] = useState(3);
  const replayTimerRef = useRef(null);

  useEffect(() => {
    followRef.current = followDevice;
  }, [followDevice]);

  // Sync baseline when switching devices
  useEffect(() => {
    setLiveLoc({
      lat: typeof device?.lat === 'number' ? device.lat : null,
      lng: typeof device?.lng === 'number' ? device.lng : null,
      accuracy: typeof device?.accuracy === 'number' ? device.accuracy : null,
      speed: typeof device?.speed === 'number' ? device.speed : 0,
      bearing: typeof device?.bearing === 'number' ? device.bearing : null,
      heading: typeof device?.heading === 'number' ? device.heading : null,
      timestamp: device?.locationTimestamp ?? device?.lastSeen ?? device?.lastSeenMillis ?? null,
    });
  }, [device?.id, device?.lat, device?.lng, device?.accuracy, device?.speed, device?.bearing, device?.heading, device?.locationTimestamp]);

  // Tell Android phone to switch to high-accuracy 2-3s GPS + compass mode while tab is open
  useEffect(() => {
    if (!wsConnected || !device?.id) return undefined;
    if (liveTracking) {
      sendWsMessage({ type: 'command', deviceId: device.id, action: 'start_live_location' });
    } else {
      sendWsMessage({ type: 'command', deviceId: device.id, action: 'stop_live_location' });
    }
    return () => {
      sendWsMessage({ type: 'command', deviceId: device.id, action: 'stop_live_location' });
    };
  }, [wsConnected, device?.id, liveTracking, sendWsMessage]);

  // Subscribe synchronously to real-time WS location_update frames
  useEffect(() => {
    if (!subscribeWs || !device?.id) return undefined;
    return subscribeWs((evt) => {
      if (!evt || evt.deviceId !== device.id) return;
      if (evt.type === 'location_update' && typeof evt.lat === 'number' && typeof evt.lng === 'number') {
        setLiveLoc({
          lat: evt.lat,
          lng: evt.lng,
          accuracy: typeof evt.accuracy === 'number' ? evt.accuracy : null,
          speed: typeof evt.speed === 'number' ? evt.speed : 0,
          bearing: typeof evt.bearing === 'number' ? evt.bearing : null,
          heading: typeof evt.heading === 'number' ? evt.heading : null,
          timestamp: evt.timestamp || Date.now(),
        });
      }
    });
  }, [subscribeWs, device?.id]);

  // Fetch day's Location Timeline / Route History
  const fetchHistory = useCallback(async () => {
    if (!device?.id || !selectedDate) return;
    setHistoryLoading(true);
    setIsPlaying(false);
    setReplayIdx(0);
    setSelectedEntryIdx(null);
    try {
      const tzOffsetMin = new Date().getTimezoneOffset();
      const data = await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/location-history?date=${encodeURIComponent(selectedDate)}&tzOffsetMin=${tzOffsetMin}`
      );
      setHistoryPoints(data.points || []);
      setHistoryStops(data.stops || []);
      setTotalDistMeters(Number(data.totalDistanceMeters || 0));
    } catch {
      setHistoryPoints([]);
      setHistoryStops([]);
      setTotalDistMeters(0);
    } finally {
      setHistoryLoading(false);
    }
  }, [device?.id, selectedDate]);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory, refreshTick]);

  const hasCoords =
    typeof liveLoc.lat === 'number' &&
    typeof liveLoc.lng === 'number' &&
    !Number.isNaN(liveLoc.lat) &&
    !Number.isNaN(liveLoc.lng);

  const effectiveHeading = useMemo(() => {
    // Prefer GPS bearing when actively moving (>= 1.2 m/s), otherwise phone compass heading
    if (typeof liveLoc.speed === 'number' && liveLoc.speed >= 1.2 && typeof liveLoc.bearing === 'number') {
      return liveLoc.bearing;
    }
    if (typeof liveLoc.heading === 'number') return liveLoc.heading;
    if (typeof liveLoc.bearing === 'number') return liveLoc.bearing;
    return null;
  }, [liveLoc.speed, liveLoc.bearing, liveLoc.heading]);

  // Initialize Leaflet map + Google Road/Satellite tile layer
  useEffect(() => {
    const startLat = hasCoords ? liveLoc.lat : historyPoints[0]?.lat;
    const startLng = hasCoords ? liveLoc.lng : historyPoints[0]?.lng;
    if (typeof startLat !== 'number' || typeof startLng !== 'number' || !mapContainerRef.current) {
      return undefined;
    }

    if (!mapRef.current) {
      const map = L.map(mapContainerRef.current, {
        center: [startLat, startLng],
        zoom: 17,
        zoomControl: true,
      });

      const cfg = TILE_LAYERS[mapStyle];
      tileLayerRef.current = L.tileLayer(cfg.url, {
        attribution: cfg.attribution,
        maxZoom: 21,
      }).addTo(map);

      routeLayerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;

      // Stop auto-follow if the parent manually drags the map
      map.on('dragstart', () => {
        if (followRef.current) setFollowDevice(false);
      });

      setTimeout(() => map.invalidateSize(), 120);
    }

    return undefined;
  }, [hasCoords, historyPoints.length]);

  // Switch Map / Satellite tile layers dynamically
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const cfg = TILE_LAYERS[mapStyle];
    if (tileLayerRef.current) {
      tileLayerRef.current.setUrl(cfg.url);
    } else {
      tileLayerRef.current = L.tileLayer(cfg.url, {
        attribution: cfg.attribution,
        maxZoom: 21,
      }).addTo(map);
    }
  }, [mapStyle]);

  // Smoothly animate live marker position + rotating heading cone + accuracy circle
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !hasCoords) return undefined;

    const targetLat = liveLoc.lat;
    const targetLng = liveLoc.lng;
    const targetHeading = effectiveHeading;
    const accuracy = typeof liveLoc.accuracy === 'number' ? Math.round(liveLoc.accuracy) : null;
    const speedKmh = typeof liveLoc.speed === 'number' ? Math.max(0, liveLoc.speed * 3.6).toFixed(1) : '0.0';

    const popupHtml = `
      <div style="font-size:12px;line-height:1.45;">
        <strong>${device?.name || 'Samsung Galaxy S23 FE'}</strong><br/>
        Speed: ${speedKmh} km/h · Heading: ${headingToCardinal(targetHeading)}<br/>
        Accuracy: ${accuracy !== null ? `±${accuracy} m` : '—'}<br/>
        Battery: ${device?.batteryLevel ?? '—'}%<br/>
        Updated: ${formatRelativeTime(liveLoc.timestamp, now)}
      </div>
    `;

    const circleRadius = Math.max(8, accuracy || 20);

    if (!markerRef.current) {
      currentPosRef.current = { lat: targetLat, lng: targetLng, heading: targetHeading };
      markerRef.current = L.marker([targetLat, targetLng], {
        icon: createDirectionalDeviceIcon(targetHeading),
        zIndexOffset: 1000,
      })
        .addTo(map)
        .bindPopup(popupHtml);

      circleRef.current = L.circle([targetLat, targetLng], {
        radius: circleRadius,
        color: '#2563EB',
        fillColor: '#2563EB',
        fillOpacity: 0.14,
        weight: 1.5,
      }).addTo(map);
      return undefined;
    }

    markerRef.current.setPopupContent(popupHtml);
    circleRef.current?.setRadius(circleRadius);

    // Update heading rotation smoothly directly in DOM without resetting the icon
    const updateRotation = (angleDeg) => {
      const el = markerRef.current?.getElement();
      if (!el) return;
      const rot = el.querySelector('.km-heading-rotator');
      if (rot) {
        if (Number.isFinite(angleDeg)) {
          rot.style.opacity = '1';
          rot.style.transform = `rotate(${angleDeg}deg)`;
        } else {
          rot.style.opacity = '0';
        }
      }
    };

    const start = { ...currentPosRef.current };
    const startLat = start.lat ?? targetLat;
    const startLng = start.lng ?? targetLng;
    const startHeading = start.heading;

    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);

    const distChanged =
      Math.abs(targetLat - startLat) > 0.000002 || Math.abs(targetLng - startLng) > 0.000002;
    const startTime = performance.now();
    const duration = distChanged ? 900 : 250;

    function animate(ts) {
      const rawT = Math.min(1, (ts - startTime) / duration);
      // Cubic ease-out
      const t = 1 - Math.pow(1 - rawT, 3);
      const curLat = startLat + (targetLat - startLat) * t;
      const curLng = startLng + (targetLng - startLng) * t;
      const curHeading = shortestAngleLerp(startHeading, targetHeading, t);

      currentPosRef.current = { lat: curLat, lng: curLng, heading: curHeading };
      markerRef.current?.setLatLng([curLat, curLng]);
      circleRef.current?.setLatLng([curLat, curLng]);
      updateRotation(curHeading);

      if (followRef.current && distChanged && rawT === 1) {
        map.panTo([targetLat, targetLng], { animate: true, duration: 0.45 });
      }

      if (rawT < 1) {
        animFrameRef.current = requestAnimationFrame(animate);
      } else {
        animFrameRef.current = null;
      }
    }

    animFrameRef.current = requestAnimationFrame(animate);

    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    };
  }, [hasCoords, liveLoc.lat, liveLoc.lng, liveLoc.accuracy, liveLoc.speed, liveLoc.timestamp, effectiveHeading, device?.name, device?.batteryLevel, now]);

  // Draw Location Timeline route polyline + Start / Stop / End markers
  useEffect(() => {
    const map = mapRef.current;
    const group = routeLayerRef.current;
    if (!map || !group) return;

    group.clearLayers();
    if (historyPoints.length === 0) return;

    const coords = historyPoints.map((p) => [p.lat, p.lng]);
    if (coords.length >= 2) {
      L.polyline(coords, {
        color: '#4F46E5',
        weight: 4,
        opacity: 0.85,
        lineJoin: 'round',
      }).addTo(group);
    }

    const first = historyPoints[0];
    L.marker([first.lat, first.lng], { icon: createPinIcon('#10B981', 'S') })
      .addTo(group)
      .bindPopup(`<strong>Start</strong><br/>${formatShortTime(first.timestamp)}`);

    historyStops.forEach((stop, i) => {
      L.marker([stop.lat, stop.lng], { icon: createPinIcon('#F59E0B', String(i + 1)) })
        .addTo(group)
        .bindPopup(
          `<strong>Stop #${i + 1} (${stop.durationMin}m)</strong><br/>${formatShortTime(stop.arrivalTs)} – ${formatShortTime(stop.departureTs)}`
        );
    });

    if (historyPoints.length >= 2) {
      const last = historyPoints[historyPoints.length - 1];
      L.marker([last.lat, last.lng], { icon: createPinIcon('#EF4444', 'E') })
        .addTo(group)
        .bindPopup(`<strong>Latest Point</strong><br/>${formatShortTime(last.timestamp)}`);
    }
  }, [historyPoints, historyStops]);

  // Route Replay animation loop
  useEffect(() => {
    if (!isPlaying || historyPoints.length < 2) {
      if (replayTimerRef.current) {
        clearInterval(replayTimerRef.current);
        replayTimerRef.current = null;
      }
      return undefined;
    }

    const map = mapRef.current;
    const stepMs = Math.max(80, Math.round(900 / replaySpeed));

    replayTimerRef.current = setInterval(() => {
      setReplayIdx((prev) => {
        const next = prev + 1;
        if (next >= historyPoints.length) {
          setIsPlaying(false);
          return prev;
        }
        const pt = historyPoints[next];
        if (map && pt) {
          if (!replayMarkerRef.current) {
            replayMarkerRef.current = L.marker([pt.lat, pt.lng], {
              icon: createPinIcon('#7C3AED', '▶'),
              zIndexOffset: 1200,
            }).addTo(map);
          } else {
            replayMarkerRef.current.setLatLng([pt.lat, pt.lng]);
          }
          map.panTo([pt.lat, pt.lng], { animate: true, duration: 0.25 });
        }
        return next;
      });
    }, stepMs);

    return () => {
      if (replayTimerRef.current) clearInterval(replayTimerRef.current);
    };
  }, [isPlaying, replaySpeed, historyPoints]);

  // Cleanup map on unmount
  useEffect(() => {
    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (replayTimerRef.current) clearInterval(replayTimerRef.current);
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        tileLayerRef.current = null;
        markerRef.current = null;
        circleRef.current = null;
        routeLayerRef.current = null;
        replayMarkerRef.current = null;
      }
    };
  }, []);

  function handleCenter() {
    if (mapRef.current && hasCoords) {
      setFollowDevice(true);
      mapRef.current.flyTo([liveLoc.lat, liveLoc.lng], 17, { duration: 0.55 });
      markerRef.current?.openPopup();
    }
  }

  function handleFitRoute() {
    if (!mapRef.current || historyPoints.length < 2) return;
    setFollowDevice(false);
    const bounds = L.latLngBounds(historyPoints.map((p) => [p.lat, p.lng]));
    mapRef.current.fitBounds(bounds, { padding: [40, 40], maxZoom: 18 });
  }

  function handleTimelineClick(pt, idx) {
    setSelectedEntryIdx(idx);
    setFollowDevice(false);
    if (mapRef.current) {
      mapRef.current.flyTo([pt.lat, pt.lng], 18, { duration: 0.5 });
      L.popup()
        .setLatLng([pt.lat, pt.lng])
        .setContent(
          `<div style="font-size:12px;"><strong>${formatShortTime(pt.timestamp)}</strong><br/>Speed: ${Math.max(0, (pt.speed || 0) * 3.6).toFixed(1)} km/h</div>`
        )
        .openOn(mapRef.current);
    }
  }

  function togglePlayRoute() {
    if (historyPoints.length < 2) return;
    setFollowDevice(false);
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (replayIdx >= historyPoints.length - 1) setReplayIdx(0);
    setIsPlaying(true);
  }

  function resetReplay() {
    setIsPlaying(false);
    setReplayIdx(0);
    if (replayMarkerRef.current && mapRef.current) {
      mapRef.current.removeLayer(replayMarkerRef.current);
      replayMarkerRef.current = null;
    }
  }

  const accuracy = typeof liveLoc.accuracy === 'number' ? Math.round(liveLoc.accuracy) : null;
  const speedKmh =
    typeof liveLoc.speed === 'number' ? Math.max(0, liveLoc.speed * 3.6).toFixed(1) : '0.0';
  const gmapsUrl = hasCoords
    ? `https://www.google.com/maps?q=${liveLoc.lat},${liveLoc.lng}`
    : '';

  // Build readable chronological timeline (stops + sampled waypoints)
  const timelineEntries = useMemo(() => {
    const out = [];
    historyStops.forEach((s, i) => {
      out.push({
        kind: 'stop',
        title: `Stop #${i + 1} (${s.durationMin} min)`,
        subtitle: `${formatShortTime(s.arrivalTs)} – ${formatShortTime(s.departureTs)}`,
        lat: s.lat,
        lng: s.lng,
        speed: 0,
        timestamp: s.arrivalTs,
      });
    });
    const stride = Math.max(1, Math.floor(historyPoints.length / 40));
    historyPoints.forEach((p, i) => {
      if (i === 0 || i === historyPoints.length - 1 || i % stride === 0) {
        out.push({
          kind: i === 0 ? 'start' : i === historyPoints.length - 1 ? 'end' : 'point',
          title:
            i === 0
              ? 'Route Start'
              : i === historyPoints.length - 1
                ? 'Latest Recorded Point'
                : 'Location Check',
          subtitle: `${formatShortTime(p.timestamp)} · ${(Math.max(0, (p.speed || 0) * 3.6)).toFixed(1)} km/h`,
          lat: p.lat,
          lng: p.lng,
          speed: p.speed || 0,
          timestamp: p.timestamp,
        });
      }
    });
    return out.sort((a, b) => a.timestamp - b.timestamp);
  }, [historyPoints, historyStops]);

  if (!hasCoords && historyPoints.length === 0) {
    return (
      <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
          <MapPin className="h-6 w-6" />
        </div>
        <h3 className="mt-4 text-base font-bold text-slate-900 dark:text-white">
          Waiting for first GPS fix
        </h3>
        <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
          Grant <strong>Location (While using &amp; Allow all the time)</strong> inside KidMonitor v7.0 on the Samsung S23 FE to start live tracking.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-soft dark:border-slate-800 dark:bg-slate-900 dark:shadow-soft-dark">
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-100 px-4 py-3 dark:border-slate-800 sm:px-5">
          <div className="flex flex-wrap items-center gap-2">
            <MapPin className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">Live Location</h3>
            <button
              type="button"
              onClick={() => setLiveTracking((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                liveTracking
                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              <Radio className={`h-3 w-3 ${liveTracking ? 'animate-pulse' : ''}`} />
              <span>{liveTracking ? 'Live 2–3s' : 'Paused'}</span>
            </button>
            {demoMode && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                Sample GPS
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Map / Satellite Layer Switcher */}
            <div className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-semibold dark:border-slate-700 dark:bg-slate-800">
              <Layers className="mx-1.5 h-3.5 w-3.5 text-slate-400" />
              {Object.entries(TILE_LAYERS).map(([key, cfg]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setMapStyle(key)}
                  className={`rounded-lg px-2.5 py-1 transition ${
                    mapStyle === key
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  {cfg.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setFollowDevice((f) => !f)}
              className={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                followDevice
                  ? 'border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-500/15 dark:text-blue-300'
                  : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {followDevice ? 'Following' : 'Follow Device'}
            </button>

            <button
              type="button"
              onClick={handleCenter}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700"
            >
              <Crosshair className="h-3.5 w-3.5" />
              <span>Center</span>
            </button>

            {gmapsUrl && (
              <a
                href={gmapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Google Maps</span>
              </a>
            )}
          </div>
        </div>

        {/* Map Canvas + Floating Live Status Pill */}
        <div className="relative">
          <div ref={mapContainerRef} className="h-[420px] w-full sm:h-[490px]" />
          {hasCoords && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-[400] flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200/80 bg-white/95 px-3 py-1.5 text-[11px] font-semibold text-slate-800 shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/90 dark:text-slate-100">
              <span className="inline-flex items-center gap-1">
                <Gauge className="h-3.5 w-3.5 text-emerald-500" />
                {speedKmh} km/h
              </span>
              <span className="text-slate-300 dark:text-slate-600">·</span>
              <span className="inline-flex items-center gap-1">
                <Compass className="h-3.5 w-3.5 text-blue-500" />
                {headingToCardinal(effectiveHeading)}
              </span>
              <span className="text-slate-300 dark:text-slate-600">·</span>
              <span>{accuracy !== null ? `±${accuracy}m` : '±—'}</span>
              <span className="text-slate-300 dark:text-slate-600">·</span>
              <span className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400">
                <Clock className="h-3 w-3" />
                {formatRelativeTime(liveLoc.timestamp, now)}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Live Stats Cards */}
      {hasCoords && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Coordinates &amp; Accuracy</span>
              <Navigation className="h-4 w-4 text-blue-500" />
            </div>
            <p className="mt-1.5 font-mono text-sm font-bold text-slate-900 dark:text-white">
              {liveLoc.lat.toFixed(6)}, {liveLoc.lng.toFixed(6)}
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Accuracy: {accuracy !== null ? `±${accuracy} meters` : 'Unknown'}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Speed &amp; Direction</span>
              <Compass className="h-4 w-4 text-emerald-500" />
            </div>
            <p className="mt-1.5 text-lg font-bold text-slate-900 dark:text-white">
              {speedKmh} km/h
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Heading: {headingToCardinal(effectiveHeading)} · {Number(speedKmh) < 1 ? 'Stationary' : 'Moving'}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Last Updated</span>
              <Clock className="h-4 w-4 text-amber-500" />
            </div>
            <p className="mt-1.5 text-lg font-bold text-slate-900 dark:text-white">
              {formatRelativeTime(liveLoc.timestamp, now)}
            </p>
            <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
              {formatTimestamp(liveLoc.timestamp)}
            </p>
          </div>
        </div>
      )}

      {/* Location Timeline & Route Replay */}
      <section className="rounded-3xl border border-slate-200/80 bg-white p-5 shadow-soft dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="rounded-xl bg-indigo-50 p-2 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400">
              <Route className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Location Timeline &amp; Route History
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {historyLoading
                  ? 'Loading history…'
                  : `${historyPoints.length} points · ${historyStops.length} stops · ${formatDistance(totalDistMeters)}`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800">
              <Calendar className="h-3.5 w-3.5 text-slate-400" />
              <input
                type="date"
                value={selectedDate}
                max={todayInputValue()}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="bg-transparent font-semibold text-slate-900 outline-none dark:text-white"
              />
            </div>

            {historyPoints.length >= 2 && (
              <>
                <button
                  type="button"
                  onClick={handleFitRoute}
                  className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Fit Route
                </button>
                <div className="inline-flex rounded-xl bg-slate-100 p-0.5 text-[10px] font-bold dark:bg-slate-800">
                  {[1, 3, 5].map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      onClick={() => setReplaySpeed(spd)}
                      className={`rounded-lg px-2 py-1 ${
                        replaySpeed === spd
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {spd}x
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={togglePlayRoute}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  <span>{isPlaying ? 'Pause' : 'Play Route'}</span>
                </button>
                {(isPlaying || replayIdx > 0) && (
                  <button
                    type="button"
                    onClick={resetReplay}
                    title="Reset replay"
                    className="rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Replay Progress Bar */}
        {historyPoints.length >= 2 && (isPlaying || replayIdx > 0) && (
          <div className="mt-3 flex items-center gap-3 text-[11px] text-slate-500">
            <span className="font-mono">
              {formatShortTime(historyPoints[replayIdx]?.timestamp)}
            </span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
              <div
                className="h-full rounded-full bg-indigo-600 transition-[width] duration-150"
                style={{ width: `${Math.round((replayIdx / Math.max(1, historyPoints.length - 1)) * 100)}%` }}
              />
            </div>
            <span>
              {replayIdx + 1}/{historyPoints.length}
            </span>
          </div>
        )}

        {/* Chronological List */}
        {timelineEntries.length === 0 ? (
          <div className="mt-4 rounded-2xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500 dark:border-slate-700">
            No route points recorded for {selectedDate}.
          </div>
        ) : (
          <div className="mt-4 max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-2xl border border-slate-100 dark:divide-slate-800 dark:border-slate-800">
            {timelineEntries.map((entry, idx) => {
              const dotCls =
                entry.kind === 'stop'
                  ? 'bg-amber-500'
                  : entry.kind === 'start'
                    ? 'bg-emerald-500'
                    : entry.kind === 'end'
                      ? 'bg-rose-500'
                      : 'bg-indigo-500';
              return (
                <button
                  key={`${entry.kind}-${entry.timestamp}-${idx}`}
                  type="button"
                  onClick={() => handleTimelineClick(entry, idx)}
                  className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition hover:bg-slate-50 dark:hover:bg-slate-800/50 ${
                    selectedEntryIdx === idx ? 'bg-indigo-50/70 dark:bg-indigo-500/10' : ''
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotCls}`} />
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-slate-900 dark:text-white">
                        {entry.title}
                      </p>
                      <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                        {entry.subtitle}
                      </p>
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-slate-400">
                    {entry.lat.toFixed(4)}, {entry.lng.toFixed(4)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
