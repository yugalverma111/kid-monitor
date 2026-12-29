import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  db,
  DB_PATH,
  RECORDINGS_DIR,
  CLIPS_DIR,
  initSchema,
  hashPassword,
  verifyPassword,
  formatDeviceRow,
  getControlsForDevice,
  getGeofencesForDevice,
  getSnapshotConfigForDevice,
  getVideoClipConfigForDevice,
  safeJsonParse,
} from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../parent-web/dist');
const PORT = Number(process.env.PORT || 3000);
const CODE_TTL_MS = 15 * 60 * 1000;

const seedInfo = initSchema();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50mb' }));

// In-memory LRU cache for on-demand full-resolution gallery items (keeps Render disk clean)
const fullMediaCache = new Map();
const MAX_MEDIA_CACHE_ITEMS = 6;
function storeFullMedia(deviceId, mediaId, mimeType, buffer) {
  const key = `${deviceId}:${mediaId}`;
  if (fullMediaCache.has(key)) fullMediaCache.delete(key);
  fullMediaCache.set(key, { mimeType, buffer, storedAt: Date.now() });
  while (fullMediaCache.size > MAX_MEDIA_CACHE_ITEMS) {
    const oldest = fullMediaCache.keys().next().value;
    fullMediaCache.delete(oldest);
  }
}
function getFullMedia(deviceId, mediaId) {
  return fullMediaCache.get(`${deviceId}:${mediaId}`) || null;
}

// Simple CORS support for local development (Vite proxy or cross-origin testing)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------------------
// Auth Helpers (Stateless HMAC tokens survive Render free-tier restarts!)
// ---------------------------------------------------------------------------
const TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(
    `${process.env.SESSION_SECRET || 'kidmonitor-local-secret'}::${process.env.ADMIN_PASSWORD || 'admin123'}::${process.env.ADMIN_EMAIL || 'admin@kidmonitor.local'}`
  )
  .digest();

function extractBearerToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

function signSessionToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ uid: user.id, email: user.email, iat: Date.now() })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `km1.${payload}.${sig}`;
}

function verifySignedSessionToken(token) {
  if (!token || !token.startsWith('km1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, payload, sig] = parts;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  const data = safeJsonParse(Buffer.from(payload, 'base64url').toString('utf8'), null);
  if (!data?.email) return null;
  return data;
}

function getDefaultUser() {
  return db.prepare('SELECT id, email, created_at FROM users ORDER BY id ASC LIMIT 1').get() || null;
}

function getUserByToken(token) {
  if (!token) return null;
  // 1) Check stateless HMAC token (survives Render free-tier SQLite resets!)
  const signed = verifySignedSessionToken(token);
  if (signed) {
    const byEmail = db
      .prepare('SELECT id, email, created_at FROM users WHERE email = ?')
      .get(String(signed.email).toLowerCase());
    if (byEmail) return byEmail;
    return getDefaultUser();
  }
  // 2) Legacy SQLite session fallback
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token);
  return row || null;
}

function getOrAutoRegisterDevice(token, meta = {}) {
  if (!token) return null;
  const existing = db.prepare('SELECT * FROM devices WHERE device_token = ?').get(token);
  if (existing) return existing;

  // Auto-re-register previously paired device after Render free-tier DB wipe!
  const devId = String(meta.deviceId || '').trim();
  if (!devId) return null;
  const owner = getDefaultUser();
  if (!owner) return null;

  const now = Date.now();
  const name = String(meta.name || meta.model || 'Samsung Galaxy S23 FE');
  const model = String(meta.model || 'SM-S711B');
  const androidVersion = String(meta.androidVersion || '');
  const appVersion = String(meta.appVersion || '6.2');

  db.prepare(
    `INSERT INTO devices (
       id, user_id, device_token, name, model, android_version, app_version,
       online, last_seen_millis, paired_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       device_token = excluded.device_token,
       online = 1,
       last_seen_millis = excluded.last_seen_millis`
  ).run(devId, owner.id, token, name, model, androidVersion, appVersion, now, now);

  const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(devId);
  if (row) {
    broadcastToUser(owner.id, { type: 'device_updated', device: formatDeviceRow(row) });
  }
  return row || null;
}

function getDeviceByToken(token, meta = {}) {
  return getOrAutoRegisterDevice(token, meta);
}

function requireParent(req, res, next) {
  const user = getUserByToken(extractBearerToken(req));
  if (!user) return res.status(401).json({ error: 'Unauthorized. Please sign in.' });
  req.user = user;
  return next();
}

function requireDevice(req, res, next) {
  const meta = {
    deviceId: req.params.deviceId || req.headers['x-device-id'],
    name: req.headers['x-device-name'],
    model: req.headers['x-device-model'],
    androidVersion: req.headers['x-android-version'],
    appVersion: req.headers['x-app-version'],
  };
  const device = getDeviceByToken(extractBearerToken(req), meta);
  if (!device) return res.status(401).json({ error: 'Invalid device token.' });
  if (req.params.deviceId && device.id !== req.params.deviceId) {
    return res.status(403).json({ error: 'Token does not match deviceId.' });
  }
  req.device = device;
  return next();
}

function requireParentOrDevice(req, res, next) {
  const token = extractBearerToken(req);
  const user = getUserByToken(token);
  if (user) {
    const dev = db
      .prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
      .get(req.params.deviceId, user.id);
    if (!dev) return res.status(404).json({ error: 'Device not found.' });
    req.user = user;
    req.device = dev;
    return next();
  }
  const device = getDeviceByToken(token, { deviceId: req.params.deviceId });
  if (device && device.id === req.params.deviceId) {
    req.device = device;
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized.' });
}

function createSession(userId) {
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId);
  if (!user) return crypto.randomBytes(32).toString('hex');
  return signSessionToken(user);
}

function generateSixDigitCode() {
  let code;
  do {
    code = String(100000 + crypto.randomInt(0, 900000));
  } while (db.prepare('SELECT code FROM pairing_codes WHERE code = ?').get(code));
  return code;
}

// ---------------------------------------------------------------------------
// WebSocket Hub (Real-Time Updates + WebRTC Signaling + Remote Commands)
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

/** Map<userId, Set<WebSocket>> */
const parentSockets = new Map();
/** Map<deviceId, Set<WebSocket>> */
const deviceSockets = new Map();
/** Map<deviceId, { lat, lng, timestamp }> to throttle DB writes during 2-3s live GPS streaming */
const lastSavedLocationMap = new Map();

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function addSocket(map, key, ws) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(ws);
}

function removeSocket(map, key, ws) {
  const set = map.get(key);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) map.delete(key);
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastToUser(userId, payload) {
  const set = parentSockets.get(String(userId));
  if (!set) return;
  const raw = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) ws.send(raw);
  }
}

function broadcastToDevice(deviceId, payload) {
  const set = deviceSockets.get(deviceId);
  if (!set) return;
  const raw = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) ws.send(raw);
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
  const role = url.searchParams.get('role');
  const token = url.searchParams.get('token');

  if (role === 'parent') {
    const user = getUserByToken(token);
    if (!user) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    const key = String(user.id);
    addSocket(parentSockets, key, ws);
    ws.send(JSON.stringify({ type: 'connected', role: 'parent', userId: user.id }));

    ws.on('message', (data) => {
      const msg = safeJsonParse(data.toString(), null);
      if (!msg || !msg.deviceId) return;
      const dev = db
        .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
        .get(msg.deviceId, user.id);
      if (!dev) return;

      if (msg.type === 'command') {
        const payload = {
          type: 'command',
          deviceId: dev.id,
          action: msg.action,
          facing: msg.facing || 'back',
          quality: msg.quality || null,
          fps: msg.fps ? Number(msg.fps) : null,
          durationSec: msg.durationSec ? Number(msg.durationSec) : null,
          intervalSec: msg.intervalSec ? Number(msg.intervalSec) : null,
          mediaId: msg.mediaId || null,
          mediaType: msg.mediaType || null,
          newName: msg.newName || null,
          timestamp: Date.now(),
        };
        const devSet = deviceSockets.get(dev.id);
        const hasOpenDevice =
          devSet && [...devSet].some((sock) => sock.readyState === WebSocket.OPEN);
        if (
          !hasOpenDevice &&
          (msg.action === 'start_camera' ||
            msg.action === 'start_audio' ||
            msg.action === 'start_screen' ||
            msg.action === 'start_ambient_mic' ||
            msg.action === 'record_clip_now')
        ) {
          if (msg.action === 'start_ambient_mic') {
            sendJson(ws, {
              type: 'ambient_status',
              deviceId: dev.id,
              state: 'error',
              message: 'Phone WebSocket is offline — open KidMonitor on the S23 FE to reconnect.',
            });
            return;
          }
          sendJson(ws, {
            type: 'stream_error',
            deviceId: dev.id,
            action: msg.action,
            message: 'Phone WebSocket is offline — open KidMonitor on the S23 FE to reconnect.',
          });
          sendJson(ws, {
            type: 'live_status',
            deviceId: dev.id,
            state: 'error',
            mode: null,
            message: 'Phone WebSocket is offline — open KidMonitor on the S23 FE to reconnect.',
          });
          return;
        }
        broadcastToDevice(dev.id, payload);
      } else if (
        msg.type === 'webrtc_answer' ||
        msg.type === 'ice_candidate' ||
        msg.type === 'ambient_answer' ||
        msg.type === 'ambient_ice_candidate'
      ) {
        broadcastToDevice(dev.id, { ...msg, from: 'parent', deviceId: dev.id });
      }
    });

    ws.on('close', () => removeSocket(parentSockets, key, ws));
    return;
  }

  if (role === 'device') {
    const device = getDeviceByToken(token, {
      deviceId: url.searchParams.get('deviceId'),
      name: url.searchParams.get('name'),
      model: url.searchParams.get('model'),
      androidVersion: url.searchParams.get('androidVersion'),
      appVersion: url.searchParams.get('appVersion'),
    });
    if (!device) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    const deviceId = device.id;
    addSocket(deviceSockets, deviceId, ws);
    ws.send(JSON.stringify({ type: 'connected', role: 'device', deviceId }));

    // Immediately mark device online & push to parent dashboard
    db.prepare('UPDATE devices SET online = 1, last_seen_millis = ? WHERE id = ?').run(
      Date.now(),
      deviceId
    );
    const refreshed = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
    if (refreshed) {
      broadcastToUser(device.user_id, { type: 'device_updated', device: formatDeviceRow(refreshed) });
    }

    // Push latest controls & geofences right on connect
    sendJson(ws, {
      type: 'controls_updated',
      deviceId,
      controls: getControlsForDevice(deviceId),
    });
    sendJson(ws, {
      type: 'geofences_updated',
      deviceId,
      geofences: getGeofencesForDevice(deviceId),
    });

    ws.on('message', (data) => {
      const msg = safeJsonParse(data.toString(), null);
      if (!msg) return;
      if (
        msg.type === 'live_status' ||
        msg.type === 'stream_starting' ||
        msg.type === 'stream_error' ||
        msg.type === 'webrtc_offer' ||
        msg.type === 'ice_candidate' ||
        msg.type === 'ambient_status' ||
        msg.type === 'ambient_offer' ||
        msg.type === 'ambient_ice_candidate' ||
        msg.type === 'media_action_result'
      ) {
        broadcastToUser(device.user_id, { ...msg, from: 'kid', deviceId });
      } else if (msg.type === 'location_update') {
        const lat = Number(msg.lat);
        const lng = Number(msg.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const accuracy = Number.isFinite(Number(msg.accuracy)) ? Number(msg.accuracy) : null;
        const speed = Number.isFinite(Number(msg.speed)) ? Number(msg.speed) : 0;
        const bearing = Number.isFinite(Number(msg.bearing)) ? Number(msg.bearing) : null;
        const heading = Number.isFinite(Number(msg.heading)) ? Number(msg.heading) : null;
        const ts = Number.isFinite(Number(msg.timestamp)) ? Number(msg.timestamp) : Date.now();
        const now = Date.now();

        // Instant real-time relay to parent dashboard (smooth 2-3s moving marker!)
        broadcastToUser(device.user_id, {
          type: 'location_update',
          deviceId,
          lat,
          lng,
          accuracy,
          speed,
          bearing,
          heading,
          timestamp: ts,
        });

        db.prepare(
          `UPDATE devices SET
             lat = ?, lng = ?, accuracy = ?, speed = ?, bearing = ?, heading = ?,
             location_timestamp = ?, online = 1, last_seen_millis = ?
           WHERE id = ?`
        ).run(lat, lng, accuracy, speed, bearing, heading, ts, now, deviceId);

        // Throttle DB history writes slightly (every >=8s or >=10m move) so SQLite stays lean
        const prev = lastSavedLocationMap.get(deviceId);
        const shouldSave =
          !prev ||
          Math.abs(ts - prev.timestamp) >= 8000 ||
          haversineMeters(prev.lat, prev.lng, lat, lng) >= 10;
        if (shouldSave) {
          db.prepare(
            `INSERT INTO location_history (device_id, lat, lng, accuracy, speed, bearing, heading, timestamp)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(deviceId, lat, lng, accuracy, speed, bearing, heading, ts);
          lastSavedLocationMap.set(deviceId, { lat, lng, timestamp: ts });
        }
      } else if (msg.type === 'notification_live') {
        const ts = Number(msg.timestamp || Date.now());
        const pkg = String(msg.packageName || '');
        const appName = String(msg.appName || pkg || 'App');
        const title = String(msg.title || '');
        const text = String(msg.text || '');
        const result = db
          .prepare(
            `INSERT INTO notifications (device_id, package_name, app_name, title, text, timestamp)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(deviceId, pkg, appName, title, text, ts);
        broadcastToUser(device.user_id, {
          type: 'notification_added',
          deviceId,
          notification: {
            id: String(result.lastInsertRowid),
            packageName: pkg,
            appName,
            title,
            text,
            timestamp: ts,
          },
        });
      } else if (msg.type === 'call_alert_live') {
        const ts = Number(msg.timestamp || Date.now());
        const title = String(msg.title || 'Incoming Call');
        const message = String(msg.message || '');
        const resAlert = db
          .prepare(
            `INSERT INTO alerts (device_id, type, title, message, timestamp) VALUES (?, 'new_call', ?, ?, ?)`
          )
          .run(deviceId, title, message, ts);
        db.prepare(
          `INSERT INTO notifications (device_id, package_name, app_name, title, text, timestamp)
           VALUES (?, 'com.android.phone', 'Phone Call', ?, ?, ?)`
        ).run(deviceId, title, message, ts);
        broadcastToUser(device.user_id, {
          type: 'alert_added',
          deviceId,
          alert: { id: String(resAlert.lastInsertRowid), type: 'new_call', title, message, timestamp: ts },
        });
        broadcastToUser(device.user_id, {
          type: 'notification_added',
          deviceId,
          notification: {
            id: `call_alert_${ts}`,
            packageName: 'com.android.phone',
            appName: 'Phone Call',
            title,
            text: message,
            timestamp: ts,
          },
        });
      } else if (msg.type === 'call_log_live' && msg.call) {
        const c = msg.call;
        const extId = String(c.id || `${c.number || ''}_${c.timestamp || Date.now()}`);
        const name = String(c.name || '').trim();
        const number = String(c.number || 'Unknown').trim();
        const callType = String(c.callType || 'Incoming');
        const durationSec = Math.max(0, Number(c.durationSec || 0));
        const ts = Number(c.timestamp || Date.now());
        db.prepare(
          `INSERT OR IGNORE INTO call_logs (device_id, external_id, name, number, call_type, duration_sec, timestamp)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(deviceId, extId, name, number, callType, durationSec, ts);
        const callObj = { id: extId, name, number, callType, durationSec, timestamp: ts };
        broadcastToUser(device.user_id, { type: 'call_log_added', deviceId, call: callObj });
        broadcastToUser(device.user_id, { type: 'call_logs_updated', deviceId, added: 1 });
      } else if (msg.type === 'snapshot_upload' && msg.imageB64) {
        const camera = String(msg.camera || 'front');
        const mimeType = String(msg.mimeType || 'image/jpeg');
        const imageB64 = String(msg.imageB64);
        const sizeBytes = Math.max(0, Number(msg.sizeBytes || Math.floor(imageB64.length * 0.75)));
        const ts = Number(msg.timestamp || Date.now());
        const resSnap = db
          .prepare(
            `INSERT INTO snapshots (device_id, camera, mime_type, size_bytes, image_b64, timestamp)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(deviceId, camera, mimeType, sizeBytes, imageB64, ts);
        db.prepare(
          `DELETE FROM snapshots WHERE device_id = ? AND id NOT IN (
             SELECT id FROM snapshots WHERE device_id = ? ORDER BY timestamp DESC LIMIT 120
           )`
        ).run(deviceId, deviceId);
        broadcastToUser(device.user_id, {
          type: 'snapshot_added',
          deviceId,
          snapshot: { id: Number(resSnap.lastInsertRowid), camera, mimeType, sizeBytes, imageB64, timestamp: ts },
        });
      }
    });

    ws.on('close', () => {
      removeSocket(deviceSockets, deviceId, ws);
    });
    return;
  }

  ws.close(4000, 'Invalid role');
});

// ---------------------------------------------------------------------------
// Health Check
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'KidMonitor Self-Hosted Server',
    version: '5.0.0',
    time: Date.now(),
  });
});

// ---------------------------------------------------------------------------
// Parent Auth Routes
// ---------------------------------------------------------------------------
app.post('/api/auth/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  const token = createSession(user.id);
  return res.json({ token, user: { id: user.id, email: user.email } });
});

app.post('/api/auth/register', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || password.length < 6) {
    return res.status(400).json({ error: 'Enter a valid email and password (6+ chars).' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return res.status(409).json({ error: 'Account already exists. Please sign in.' });
  }
  const result = db
    .prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)')
    .run(email, hashPassword(password), Date.now());
  const userId = Number(result.lastInsertRowid);
  const token = createSession(userId);
  return res.status(201).json({ token, user: { id: userId, email } });
});

app.get('/api/auth/me', requireParent, (req, res) => {
  res.json({ user: req.user });
});

app.post('/api/auth/logout', (req, res) => {
  const token = extractBearerToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Pairing Routes
// ---------------------------------------------------------------------------
app.post('/api/pairing/create', requireParent, (req, res) => {
  const deviceLabel = String(req.body?.deviceLabel || 'Samsung Galaxy S23 FE').trim();
  const code = generateSixDigitCode();
  const now = Date.now();
  const expiresAt = now + CODE_TTL_MS;

  db.prepare(
    `INSERT INTO pairing_codes (code, user_id, device_label, status, created_at, expires_at)
     VALUES (?, ?, ?, 'pending', ?, ?)`
  ).run(code, req.user.id, deviceLabel, now, expiresAt);

  res.status(201).json({ code, deviceLabel, status: 'pending', expiresAt });
});

app.get('/api/pairing/:code', requireParent, (req, res) => {
  const row = db
    .prepare('SELECT * FROM pairing_codes WHERE code = ? AND user_id = ?')
    .get(req.params.code, req.user.id);
  if (!row) return res.status(404).json({ error: 'Pairing code not found.' });
  res.json({
    code: row.code,
    status: row.status,
    pairedDeviceId: row.paired_device_id,
    expiresAt: row.expires_at,
  });
});

app.post('/api/pairing/claim', (req, res) => {
  const code = String(req.body?.code || '').trim();
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Please enter a valid 6-digit pairing code.' });
  }
  const row = db.prepare('SELECT * FROM pairing_codes WHERE code = ?').get(code);
  if (!row) return res.status(404).json({ error: 'Pairing code not found.' });
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'This pairing code was already used.' });
  }
  if (row.expires_at < Date.now()) {
    return res.status(410).json({ error: 'This pairing code has expired. Generate a new one.' });
  }

  const now = Date.now();
  const deviceId =
    String(req.body?.deviceId || '').trim() ||
    `dev_${crypto.randomBytes(6).toString('hex')}`;
  const model = String(req.body?.model || 'Android');
  const androidVersion = String(req.body?.androidVersion || '');
  const appVersion = String(req.body?.appVersion || '5.0');
  const batteryLevel = Number.isFinite(Number(req.body?.batteryLevel))
    ? Number(req.body.batteryLevel)
    : null;
  const isCharging = req.body?.isCharging ? 1 : 0;
  const chargingType = String(req.body?.chargingType || 'Battery');
  const deviceToken = crypto.randomBytes(24).toString('hex');
  const deviceName = row.device_label || model;

  db.prepare(
    `INSERT INTO devices (
       id, user_id, device_token, name, model, android_version, app_version,
       online, battery_level, is_charging, charging_type, last_seen_millis, paired_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       user_id = excluded.user_id,
       device_token = excluded.device_token,
       name = excluded.name,
       model = excluded.model,
       android_version = excluded.android_version,
       app_version = excluded.app_version,
       online = 1,
       battery_level = excluded.battery_level,
       is_charging = excluded.is_charging,
       charging_type = excluded.charging_type,
       last_seen_millis = excluded.last_seen_millis`
  ).run(
    deviceId,
    row.user_id,
    deviceToken,
    deviceName,
    model,
    androidVersion,
    appVersion,
    batteryLevel,
    isCharging,
    chargingType,
    now,
    now
  );

  db.prepare(
    `UPDATE pairing_codes SET status = 'paired', paired_device_id = ? WHERE code = ?`
  ).run(deviceId, code);

  const deviceRow = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  const formatted = formatDeviceRow(deviceRow);

  broadcastToUser(row.user_id, {
    type: 'pairing_completed',
    code,
    device: formatted,
  });
  broadcastToUser(row.user_id, {
    type: 'device_updated',
    device: formatted,
  });

  res.json({
    deviceId,
    deviceToken,
    deviceName,
    device: formatted,
  });
});

// ---------------------------------------------------------------------------
// Device List / Delete / Heartbeat / Location
// ---------------------------------------------------------------------------
app.get('/api/devices', requireParent, (req, res) => {
  const rows = db
    .prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen_millis DESC')
    .all(req.user.id);
  res.json({ devices: rows.map(formatDeviceRow) });
});

app.delete('/api/devices/:deviceId', requireParent, (req, res) => {
  const info = db
    .prepare('DELETE FROM devices WHERE id = ? AND user_id = ?')
    .run(req.params.deviceId, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Device not found.' });
  broadcastToDevice(req.params.deviceId, { type: 'unpaired' });
  res.json({ ok: true });
});

app.post('/api/devices/:deviceId/status', requireDevice, (req, res) => {
  const now = Date.now();
  const online = req.body?.online === false ? 0 : 1;
  const batteryLevel = Number.isFinite(Number(req.body?.batteryLevel))
    ? Math.max(0, Math.min(100, Math.round(Number(req.body.batteryLevel))))
    : req.device.battery_level;
  const isCharging = req.body?.isCharging ? 1 : 0;
  const chargingType = String(req.body?.chargingType || 'Battery');
  const model = req.body?.model ? String(req.body.model) : req.device.model;
  const androidVersion = req.body?.androidVersion
    ? String(req.body.androidVersion)
    : req.device.android_version;
  const appVersion = req.body?.appVersion ? String(req.body.appVersion) : req.device.app_version;

  db.prepare(
    `UPDATE devices SET
       online = ?, battery_level = ?, is_charging = ?, charging_type = ?,
       model = ?, android_version = ?, app_version = ?, last_seen_millis = ?
     WHERE id = ?`
  ).run(
    online,
    batteryLevel,
    isCharging,
    chargingType,
    model,
    androidVersion,
    appVersion,
    now,
    req.device.id
  );

  const updated = formatDeviceRow(
    db.prepare('SELECT * FROM devices WHERE id = ?').get(req.device.id)
  );
  broadcastToUser(req.device.user_id, { type: 'device_updated', device: updated });
  res.json({ ok: true, device: updated });
});

app.post('/api/devices/:deviceId/location', requireDevice, (req, res) => {
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'Valid lat and lng are required.' });
  }
  const accuracy = Number.isFinite(Number(req.body?.accuracy)) ? Number(req.body.accuracy) : null;
  const speed = Number.isFinite(Number(req.body?.speed)) ? Number(req.body.speed) : 0;
  const bearing = Number.isFinite(Number(req.body?.bearing)) ? Number(req.body.bearing) : null;
  const heading = Number.isFinite(Number(req.body?.heading)) ? Number(req.body.heading) : null;
  const locTs = Number.isFinite(Number(req.body?.locationTimestamp))
    ? Number(req.body.locationTimestamp)
    : Date.now();
  const now = Date.now();

  db.prepare(
    `UPDATE devices SET
       lat = ?, lng = ?, accuracy = ?, speed = ?, bearing = ?, heading = ?,
       location_timestamp = ?, online = 1, last_seen_millis = ?
     WHERE id = ?`
  ).run(lat, lng, accuracy, speed, bearing, heading, locTs, now, req.device.id);

  db.prepare(
    `INSERT INTO location_history (device_id, lat, lng, accuracy, speed, bearing, heading, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.device.id, lat, lng, accuracy, speed, bearing, heading, locTs);
  lastSavedLocationMap.set(req.device.id, { lat, lng, timestamp: locTs });

  const updated = formatDeviceRow(
    db.prepare('SELECT * FROM devices WHERE id = ?').get(req.device.id)
  );
  broadcastToUser(req.device.user_id, { type: 'device_updated', device: updated });
  res.json({ ok: true });
});

app.get('/api/devices/:deviceId/location-history', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const dateStr = String(req.query.date || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD.' });
  }
  // Browser getTimezoneOffset() in minutes (e.g., -330 for IST +05:30)
  const tzOffsetMin = Number.isFinite(Number(req.query.tzOffsetMin))
    ? Number(req.query.tzOffsetMin)
    : 0;
  const [yr, mo, dy] = dateStr.split('-').map(Number);
  const startUtcMs = Date.UTC(yr, mo - 1, dy, 0, 0, 0, 0) + tzOffsetMin * 60 * 1000;
  const endUtcMs = startUtcMs + 24 * 60 * 60 * 1000;

  const points = db
    .prepare(
      `SELECT id, lat, lng, accuracy, speed, bearing, heading, timestamp
       FROM location_history
       WHERE device_id = ? AND timestamp >= ? AND timestamp < ?
       ORDER BY timestamp ASC`
    )
    .all(dev.id, startUtcMs, endUtcMs);

  let totalDistanceMeters = 0;
  for (let i = 1; i < points.length; i += 1) {
    totalDistanceMeters += haversineMeters(
      points[i - 1].lat,
      points[i - 1].lng,
      points[i].lat,
      points[i].lng
    );
  }

  // Detect stops: stayed within 40m radius for >= 3 minutes
  const stops = [];
  if (points.length >= 2) {
    let clusterStart = 0;
    for (let i = 1; i <= points.length; i += 1) {
      const anchor = points[clusterStart];
      const movedAway =
        i === points.length ||
        haversineMeters(anchor.lat, anchor.lng, points[i].lat, points[i].lng) > 40;
      if (movedAway) {
        const last = points[i - 1];
        const durMin = Math.round((last.timestamp - anchor.timestamp) / 60000);
        if (durMin >= 3) {
          stops.push({
            lat: anchor.lat,
            lng: anchor.lng,
            arrivalTs: anchor.timestamp,
            departureTs: last.timestamp,
            durationMin: durMin,
          });
        }
        clusterStart = i;
      }
    }
  }

  res.json({
    date: dateStr,
    points,
    stops,
    totalDistanceMeters: Math.round(totalDistanceMeters),
  });
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/notifications', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const limit = Math.min(300, Math.max(1, Number(req.query.limit || 100)));
  const rows = db
    .prepare(
      `SELECT id, package_name AS packageName, app_name AS appName, title, text, timestamp
       FROM notifications WHERE device_id = ? ORDER BY timestamp DESC LIMIT ?`
    )
    .all(dev.id, limit);
  res.json({ notifications: rows });
});

app.post('/api/devices/:deviceId/notifications', requireDevice, (req, res) => {
  const timestamp = Number.isFinite(Number(req.body?.timestamp))
    ? Number(req.body.timestamp)
    : Date.now();
  const packageName = String(req.body?.packageName || '');
  const appName = String(req.body?.appName || packageName || 'App');
  const title = String(req.body?.title || '');
  const text = String(req.body?.text || '');

  const result = db
    .prepare(
      `INSERT INTO notifications (device_id, package_name, app_name, title, text, timestamp)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(req.device.id, packageName, appName, title, text, timestamp);

  const item = {
    id: String(result.lastInsertRowid),
    packageName,
    appName,
    title,
    text,
    timestamp,
  };
  broadcastToUser(req.device.user_id, {
    type: 'notification_added',
    deviceId: req.device.id,
    notification: item,
  });
  res.status(201).json({ ok: true, notification: item });
});

// ---------------------------------------------------------------------------
// App Usage
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/app-usage/:date', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const row = db
    .prepare('SELECT * FROM app_usage WHERE device_id = ? AND date_key = ?')
    .get(dev.id, req.params.date);
  if (!row) return res.json({ report: null });
  res.json({
    report: {
      date: row.date_key,
      totalMinutes: row.total_minutes,
      totalMillis: row.total_millis,
      apps: safeJsonParse(row.apps_json, []),
      updatedAtMillis: row.updated_at_millis,
    },
  });
});

app.post('/api/devices/:deviceId/app-usage/:date', requireDevice, (req, res) => {
  const dateKey = String(req.params.date || req.body?.date || '');
  const totalMinutes = Math.max(0, Number(req.body?.totalMinutes || 0));
  const totalMillis = Math.max(0, Number(req.body?.totalMillis || 0));
  const apps = Array.isArray(req.body?.apps) ? req.body.apps : [];
  const now = Date.now();

  db.prepare(
    `INSERT INTO app_usage (device_id, date_key, total_minutes, total_millis, apps_json, updated_at_millis)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, date_key) DO UPDATE SET
       total_minutes = excluded.total_minutes,
       total_millis = excluded.total_millis,
       apps_json = excluded.apps_json,
       updated_at_millis = excluded.updated_at_millis`
  ).run(req.device.id, dateKey, totalMinutes, totalMillis, JSON.stringify(apps), now);

  const report = {
    date: dateKey,
    totalMinutes,
    totalMillis,
    apps,
    updatedAtMillis: now,
  };
  broadcastToUser(req.device.user_id, {
    type: 'usage_updated',
    deviceId: req.device.id,
    report,
  });
  res.json({ ok: true, report });
});

// ---------------------------------------------------------------------------
// Installed Apps
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/installed-apps', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const row = db.prepare('SELECT * FROM installed_apps WHERE device_id = ?').get(dev.id);
  if (!row) return res.json({ apps: [], count: 0, updatedAtMillis: 0 });
  res.json({
    apps: safeJsonParse(row.apps_json, []),
    count: row.count,
    updatedAtMillis: row.updated_at_millis,
  });
});

app.post('/api/devices/:deviceId/installed-apps', requireDevice, (req, res) => {
  const apps = Array.isArray(req.body?.apps) ? req.body.apps : [];
  const now = Date.now();
  db.prepare(
    `INSERT INTO installed_apps (device_id, apps_json, count, updated_at_millis)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       apps_json = excluded.apps_json,
       count = excluded.count,
       updated_at_millis = excluded.updated_at_millis`
  ).run(req.device.id, JSON.stringify(apps), apps.length, now);

  broadcastToUser(req.device.user_id, {
    type: 'installed_apps_updated',
    deviceId: req.device.id,
    apps,
    count: apps.length,
    updatedAtMillis: now,
  });
  res.json({ ok: true, count: apps.length });
});

// ---------------------------------------------------------------------------
// Controls (App Blocking, Instant Lock, Daily Screen Time Limit)
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/controls', requireParentOrDevice, (req, res) => {
  res.json({ controls: getControlsForDevice(req.device.id) });
});

app.put('/api/devices/:deviceId/controls', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const current = getControlsForDevice(dev.id);
  const blockedApps = Array.isArray(req.body?.blockedApps)
    ? req.body.blockedApps.filter((x) => typeof x === 'string')
    : current.blockedApps;
  const isLocked =
    typeof req.body?.isLocked === 'boolean' ? req.body.isLocked : current.isLocked;
  const lockMessage =
    typeof req.body?.lockMessage === 'string' && req.body.lockMessage.trim()
      ? req.body.lockMessage.trim()
      : current.lockMessage;
  const dailyLimitMinutes = Number.isFinite(Number(req.body?.dailyLimitMinutes))
    ? Math.max(0, Math.round(Number(req.body.dailyLimitMinutes)))
    : current.dailyLimitMinutes;
  const now = Date.now();

  db.prepare(
    `INSERT INTO controls (device_id, blocked_apps_json, is_locked, lock_message, daily_limit_minutes, updated_at_millis)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       blocked_apps_json = excluded.blocked_apps_json,
       is_locked = excluded.is_locked,
       lock_message = excluded.lock_message,
       daily_limit_minutes = excluded.daily_limit_minutes,
       updated_at_millis = excluded.updated_at_millis`
  ).run(dev.id, JSON.stringify(blockedApps), isLocked ? 1 : 0, lockMessage, dailyLimitMinutes, now);

  const controls = {
    blockedApps,
    isLocked,
    lockMessage,
    dailyLimitMinutes,
    updatedAtMillis: now,
  };
  broadcastToUser(dev.user_id, { type: 'controls_updated', deviceId: dev.id, controls });
  broadcastToDevice(dev.id, { type: 'controls_updated', deviceId: dev.id, controls });
  res.json({ ok: true, controls });
});

// ---------------------------------------------------------------------------
// Geofences & Alerts
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/geofences', requireParentOrDevice, (req, res) => {
  res.json({ geofences: getGeofencesForDevice(req.device.id) });
});

app.post('/api/devices/:deviceId/geofences', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const name = String(req.body?.name || '').trim();
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  const radiusMeters = Math.max(50, Number(req.body?.radiusMeters || 250));
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'Name, lat, and lng are required.' });
  }

  const id = `gf_${crypto.randomBytes(6).toString('hex')}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO geofences (id, device_id, name, lat, lng, radius_meters, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(id, dev.id, name, lat, lng, radiusMeters, now);

  const geofences = getGeofencesForDevice(dev.id);
  broadcastToUser(dev.user_id, { type: 'geofences_updated', deviceId: dev.id, geofences });
  broadcastToDevice(dev.id, { type: 'geofences_updated', deviceId: dev.id, geofences });
  res.status(201).json({ ok: true, geofences });
});

app.delete('/api/devices/:deviceId/geofences/:gfId', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  db.prepare('DELETE FROM geofences WHERE id = ? AND device_id = ?').run(req.params.gfId, dev.id);
  const geofences = getGeofencesForDevice(dev.id);
  broadcastToUser(dev.user_id, { type: 'geofences_updated', deviceId: dev.id, geofences });
  broadcastToDevice(dev.id, { type: 'geofences_updated', deviceId: dev.id, geofences });
  res.json({ ok: true, geofences });
});

app.get('/api/devices/:deviceId/alerts', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const rows = db
    .prepare(
      `SELECT id, type, title, message, geofence_id AS geofenceId, geofence_name AS geofenceName,
              lat, lng, timestamp
       FROM alerts WHERE device_id = ? ORDER BY timestamp DESC LIMIT ?`
    )
    .all(dev.id, limit);
  res.json({ alerts: rows });
});

app.post('/api/devices/:deviceId/alerts', requireDevice, (req, res) => {
  const timestamp = Number.isFinite(Number(req.body?.timestamp))
    ? Number(req.body.timestamp)
    : Date.now();
  const type = String(req.body?.type || 'alert');
  const title = String(req.body?.title || 'Alert');
  const message = String(req.body?.message || '');
  const geofenceId = req.body?.geofenceId ? String(req.body.geofenceId) : null;
  const geofenceName = req.body?.geofenceName ? String(req.body.geofenceName) : null;
  const lat = Number.isFinite(Number(req.body?.lat)) ? Number(req.body.lat) : null;
  const lng = Number.isFinite(Number(req.body?.lng)) ? Number(req.body.lng) : null;

  const result = db
    .prepare(
      `INSERT INTO alerts (device_id, type, title, message, geofence_id, geofence_name, lat, lng, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(req.device.id, type, title, message, geofenceId, geofenceName, lat, lng, timestamp);

  const alert = {
    id: String(result.lastInsertRowid),
    type,
    title,
    message,
    geofenceId,
    geofenceName,
    lat,
    lng,
    timestamp,
  };
  broadcastToUser(req.device.user_id, {
    type: 'alert_added',
    deviceId: req.device.id,
    alert,
  });
  res.status(201).json({ ok: true, alert });
});

// ---------------------------------------------------------------------------
// v6.0: Call Logs, SMS, Contacts & Remote Gallery
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/call-logs', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const limit = Math.max(1, Math.min(50000, Number(req.query.limit || 100)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const typeFilter = String(req.query.type || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  const whereParts = ['c.device_id = ?'];
  const params = [dev.id];
  if (typeFilter && typeFilter !== 'ALL') {
    whereParts.push('c.call_type = ?');
    params.push(typeFilter);
  }
  if (q) {
    whereParts.push('(LOWER(COALESCE(c.name, \'\')) LIKE ? OR LOWER(COALESCE(c.number, \'\')) LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  const whereSql = whereParts.join(' AND ');

  const allTotal = db
    .prepare('SELECT COUNT(*) AS cnt FROM call_logs WHERE device_id = ?')
    .get(dev.id).cnt;
  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM call_logs c WHERE ${whereSql}`)
    .get(...params).cnt;

  const rows = db
    .prepare(
      `SELECT c.external_id AS id, c.name, c.number, c.call_type AS callType,
              c.duration_sec AS durationSec, c.timestamp,
              r.id AS recordingId, r.file_name AS recordingFileName, r.mime_type AS recordingMimeType
       FROM call_logs c
       LEFT JOIN (
         SELECT device_id, call_external_id, MAX(id) AS id, file_name, mime_type
         FROM call_recordings
         WHERE call_external_id IS NOT NULL
         GROUP BY device_id, call_external_id
       ) r
         ON r.device_id = c.device_id AND r.call_external_id = c.external_id
       WHERE ${whereSql}
       ORDER BY c.timestamp DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  res.json({
    callLogs: rows,
    total,
    allTotal,
    hasMore: offset + rows.length < total,
    limit,
    offset,
  });
});

app.post('/api/devices/:deviceId/call-logs', requireDevice, (req, res) => {
  const list = Array.isArray(req.body?.callLogs) ? req.body.callLogs : [];
  const hadExisting =
    db.prepare('SELECT COUNT(*) AS cnt FROM call_logs WHERE device_id = ?').get(req.device.id)
      .cnt > 0;
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO call_logs (device_id, external_id, name, number, call_type, duration_sec, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  let inserted = 0;
  let newestCall = null;
  db.exec('BEGIN');
  try {
    for (const item of list) {
      const extId = String(item?.id || `${item?.number || ''}_${item?.timestamp || Date.now()}`);
      const name = String(item?.name || '').trim();
      const number = String(item?.number || 'Unknown').trim();
      const callType = String(item?.callType || 'Incoming');
      const durationSec = Math.max(0, Number(item?.durationSec || 0));
      const ts = Number(item?.timestamp || Date.now());
      const info = insertStmt.run(req.device.id, extId, name, number, callType, durationSec, ts);
      if (info.changes > 0) {
        inserted += 1;
        if (!newestCall || ts > newestCall.timestamp) {
          newestCall = { id: extId, name, number, callType, durationSec, timestamp: ts };
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err?.message || 'Failed to save call logs.' });
  }

  if (inserted > 0) {
    const total = db
      .prepare('SELECT COUNT(*) AS cnt FROM call_logs WHERE device_id = ?')
      .get(req.device.id).cnt;
    broadcastToUser(req.device.user_id, {
      type: 'call_logs_updated',
      deviceId: req.device.id,
      added: inserted,
      total,
    });
    const isRecentCall = newestCall && Math.abs(Date.now() - newestCall.timestamp) <= 10 * 60 * 1000;
    if (hadExisting && isRecentCall) {
      const label = newestCall.name || newestCall.number;
      const alertTitle = `${newestCall.callType} Call`;
      const alertMsg = `${label} (${newestCall.number})${newestCall.durationSec > 0 ? ` · ${newestCall.durationSec}s` : ''}`;
      const resAlert = db
        .prepare(
          `INSERT INTO alerts (device_id, type, title, message, timestamp) VALUES (?, 'new_call', ?, ?, ?)`
        )
        .run(req.device.id, alertTitle, alertMsg, newestCall.timestamp);
      db.prepare(
        `INSERT INTO notifications (device_id, package_name, app_name, title, text, timestamp)
         VALUES (?, 'com.android.phone', 'Phone Call', ?, ?, ?)`
      ).run(req.device.id, alertTitle, alertMsg, newestCall.timestamp);
      broadcastToUser(req.device.user_id, {
        type: 'notification_added',
        deviceId: req.device.id,
        notification: {
          id: `call_${newestCall.id}`,
          packageName: 'com.android.phone',
          appName: 'Phone Call',
          title: alertTitle,
          text: alertMsg,
          timestamp: newestCall.timestamp,
        },
      });
      broadcastToUser(req.device.user_id, {
        type: 'alert_added',
        deviceId: req.device.id,
        alert: {
          id: String(resAlert.lastInsertRowid),
          type: 'new_call',
          title: alertTitle,
          message: alertMsg,
          timestamp: newestCall.timestamp,
        },
      });
    }
  }
  res.json({ ok: true, inserted });
});

app.get('/api/devices/:deviceId/sms', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const limit = Math.max(1, Math.min(50000, Number(req.query.limit || 100)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const typeFilter = String(req.query.type || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  const whereParts = ['device_id = ?'];
  const params = [dev.id];
  if (typeFilter === 'Received' || typeFilter === 'Sent') {
    whereParts.push('sms_type = ?');
    params.push(typeFilter);
  }
  if (q) {
    whereParts.push(
      "(LOWER(COALESCE(contact_name, '')) LIKE ? OR LOWER(COALESCE(address, '')) LIKE ? OR LOWER(COALESCE(body, '')) LIKE ?)"
    );
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const whereSql = whereParts.join(' AND ');

  const allTotal = db
    .prepare('SELECT COUNT(*) AS cnt FROM sms_messages WHERE device_id = ?')
    .get(dev.id).cnt;
  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM sms_messages WHERE ${whereSql}`)
    .get(...params).cnt;

  const rows = db
    .prepare(
      `SELECT external_id AS id, address, contact_name AS contactName, body, sms_type AS smsType, timestamp
       FROM sms_messages WHERE ${whereSql} ORDER BY timestamp DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  res.json({
    messages: rows,
    total,
    allTotal,
    hasMore: offset + rows.length < total,
    limit,
    offset,
  });
});

app.post('/api/devices/:deviceId/sms', requireDevice, (req, res) => {
  const list = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const hadExisting =
    db.prepare('SELECT COUNT(*) AS cnt FROM sms_messages WHERE device_id = ?').get(req.device.id)
      .cnt > 0;
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO sms_messages (device_id, external_id, address, contact_name, body, sms_type, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  let inserted = 0;
  let newestSms = null;
  db.exec('BEGIN');
  try {
    for (const item of list) {
      const ts = Number(item?.timestamp || Date.now());
      const address = String(item?.address || 'Unknown').trim();
      const body = String(item?.body || '');
      const extId = String(item?.id || `${address}_${ts}_${body.slice(0, 12)}`);
      const contactName = String(item?.contactName || '').trim();
      const smsType = String(item?.smsType || 'Received');
      const info = insertStmt.run(req.device.id, extId, address, contactName, body, smsType, ts);
      if (info.changes > 0) {
        inserted += 1;
        if (!newestSms || ts > newestSms.timestamp) {
          newestSms = { id: extId, address, contactName, body, smsType, timestamp: ts };
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err?.message || 'Failed to save SMS messages.' });
  }

  if (inserted > 0) {
    const total = db
      .prepare('SELECT COUNT(*) AS cnt FROM sms_messages WHERE device_id = ?')
      .get(req.device.id).cnt;
    broadcastToUser(req.device.user_id, {
      type: 'sms_updated',
      deviceId: req.device.id,
      added: inserted,
      total,
    });
    const isRecent = newestSms && Math.abs(Date.now() - newestSms.timestamp) <= 10 * 60 * 1000;
    if ((req.body?.realtime === true || (hadExisting && isRecent)) && newestSms) {
      const label = newestSms.contactName || newestSms.address;
      const alertTitle = `${newestSms.smsType} SMS`;
      const alertMsg = `${label}: ${newestSms.body.slice(0, 120)}`;
      const resAlert = db
        .prepare(
          `INSERT INTO alerts (device_id, type, title, message, timestamp) VALUES (?, 'new_sms', ?, ?, ?)`
        )
        .run(req.device.id, alertTitle, alertMsg, newestSms.timestamp);
      broadcastToUser(req.device.user_id, {
        type: 'alert_added',
        deviceId: req.device.id,
        alert: {
          id: String(resAlert.lastInsertRowid),
          type: 'new_sms',
          title: alertTitle,
          message: alertMsg,
          timestamp: newestSms.timestamp,
        },
      });
    }
  }
  res.json({ ok: true, inserted });
});

app.get('/api/devices/:deviceId/contacts', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const rows = db
    .prepare(
      `SELECT external_id AS id, name, phones_json AS phonesJson
       FROM contacts WHERE device_id = ? ORDER BY LOWER(name) ASC`
    )
    .all(dev.id);
  res.json({
    contacts: rows.map((r) => ({
      id: r.id,
      name: r.name,
      phones: safeJsonParse(r.phonesJson, []),
    })),
  });
});

app.post('/api/devices/:deviceId/contacts', requireDevice, (req, res) => {
  const list = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
  const upsert = db.prepare(
    `INSERT INTO contacts (device_id, external_id, name, phones_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(device_id, external_id) DO UPDATE SET
       name = excluded.name,
       phones_json = excluded.phones_json`
  );
  for (const c of list) {
    const extId = String(c?.id || c?.name || '');
    if (!extId) continue;
    const name = String(c?.name || 'Unnamed');
    const phones = Array.isArray(c?.phones) ? c.phones.map((p) => String(p)) : [];
    upsert.run(req.device.id, extId, name, JSON.stringify(phones));
  }
  broadcastToUser(req.device.user_id, {
    type: 'contacts_updated',
    deviceId: req.device.id,
    count: list.length,
  });
  res.json({ ok: true, count: list.length });
});

app.get('/api/devices/:deviceId/gallery', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });

  const limit = Math.max(1, Math.min(50000, Number(req.query.limit || 40)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const typeFilter = String(req.query.type || '').trim();

  const whereParts = ['device_id = ?'];
  const params = [dev.id];
  if (typeFilter === 'image' || typeFilter === 'video') {
    whereParts.push('media_type = ?');
    params.push(typeFilter);
  }
  const whereSql = whereParts.join(' AND ');

  const allTotal = db
    .prepare('SELECT COUNT(*) AS cnt FROM gallery_items WHERE device_id = ?')
    .get(dev.id).cnt;
  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM gallery_items WHERE ${whereSql}`)
    .get(...params).cnt;

  const rows = db
    .prepare(
      `SELECT media_id AS mediaId, name, caption, media_type AS mediaType, mime_type AS mimeType,
              size_bytes AS sizeBytes, date_taken AS dateTaken, width, height, thumbnail_b64 AS thumbnailB64
       FROM gallery_items WHERE ${whereSql} ORDER BY date_taken DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  res.json({
    items: rows,
    total,
    allTotal,
    hasMore: offset + rows.length < total,
    limit,
    offset,
  });
});

app.delete('/api/devices/:deviceId/gallery/:mediaId', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const mediaId = String(req.params.mediaId);
  const existing = db
    .prepare('SELECT media_type AS mediaType FROM gallery_items WHERE device_id = ? AND media_id = ?')
    .get(dev.id, mediaId);
  const mediaType = existing?.mediaType || (mediaId.startsWith('video_') ? 'video' : 'image');

  db.prepare('DELETE FROM gallery_items WHERE device_id = ? AND media_id = ?').run(dev.id, mediaId);
  fullMediaCache.delete(`${dev.id}:${mediaId}`);

  // Send immediate delete_media command to the phone
  broadcastToDevice(dev.id, {
    type: 'command',
    deviceId: dev.id,
    action: 'delete_media',
    mediaId,
    mediaType,
    timestamp: Date.now(),
  });
  broadcastToUser(dev.user_id, {
    type: 'gallery_deleted',
    deviceId: dev.id,
    mediaId,
  });
  res.json({ ok: true, mediaId });
});

app.patch('/api/devices/:deviceId/gallery/:mediaId', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const mediaId = String(req.params.mediaId);
  const existing = db
    .prepare(
      `SELECT media_id AS mediaId, name, caption, media_type AS mediaType, mime_type AS mimeType,
              size_bytes AS sizeBytes, date_taken AS dateTaken, width, height, thumbnail_b64 AS thumbnailB64
       FROM gallery_items WHERE device_id = ? AND media_id = ?`
    )
    .get(dev.id, mediaId);
  if (!existing) return res.status(404).json({ error: 'Gallery item not found.' });

  const newName =
    typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim()
      : existing.name;
  const newCaption =
    typeof req.body?.caption === 'string' ? req.body.caption.trim() : existing.caption || '';
  const renameOnDevice = Boolean(req.body?.renameOnDevice);

  db.prepare('UPDATE gallery_items SET name = ?, caption = ? WHERE device_id = ? AND media_id = ?').run(
    newName,
    newCaption,
    dev.id,
    mediaId
  );

  if (renameOnDevice && newName !== existing.name) {
    broadcastToDevice(dev.id, {
      type: 'command',
      deviceId: dev.id,
      action: 'rename_media',
      mediaId,
      mediaType: existing.mediaType,
      newName,
      timestamp: Date.now(),
    });
  }

  const updated = { ...existing, name: newName, caption: newCaption };
  broadcastToUser(dev.user_id, {
    type: 'gallery_updated',
    deviceId: dev.id,
    item: updated,
  });
  res.json({ ok: true, item: updated });
});

app.post('/api/devices/:deviceId/gallery', requireDevice, (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const upsert = db.prepare(
    `INSERT INTO gallery_items (
       device_id, media_id, name, media_type, mime_type, size_bytes, date_taken, width, height, thumbnail_b64
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, media_id) DO UPDATE SET
       name = excluded.name,
       media_type = excluded.media_type,
       mime_type = excluded.mime_type,
       size_bytes = excluded.size_bytes,
       date_taken = excluded.date_taken,
       width = excluded.width,
       height = excluded.height,
       thumbnail_b64 = COALESCE(excluded.thumbnail_b64, gallery_items.thumbnail_b64)`
  );
  db.exec('BEGIN');
  try {
    for (const item of items) {
      const mediaId = String(item?.mediaId || '').trim();
      if (!mediaId) continue;
      upsert.run(
        req.device.id,
        mediaId,
        String(item?.name || 'Media'),
        String(item?.mediaType || 'image'),
        String(item?.mimeType || 'image/jpeg'),
        Math.max(0, Number(item?.sizeBytes || 0)),
        Number(item?.dateTaken || Date.now()),
        Math.max(0, Number(item?.width || 0)),
        Math.max(0, Number(item?.height || 0)),
        item?.thumbnailB64 ? String(item.thumbnailB64) : null
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err?.message || 'Failed to save gallery items.' });
  }
  const total = db
    .prepare('SELECT COUNT(*) AS cnt FROM gallery_items WHERE device_id = ?')
    .get(req.device.id).cnt;
  broadcastToUser(req.device.user_id, {
    type: 'gallery_updated',
    deviceId: req.device.id,
    count: items.length,
    total,
  });
  res.json({ ok: true, count: items.length, total });
});

app.post(
  '/api/devices/:deviceId/gallery/:mediaId/full',
  requireDevice,
  express.raw({ type: '*/*', limit: '28mb' }),
  (req, res) => {
    const mediaId = String(req.params.mediaId);
    const mimeType = req.headers['content-type'] || 'application/octet-stream';
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (buf.length === 0) {
      return res.status(400).json({ error: 'Empty media upload.' });
    }
    storeFullMedia(req.device.id, mediaId, mimeType, buf);
    broadcastToUser(req.device.user_id, {
      type: 'media_ready',
      deviceId: req.device.id,
      mediaId,
      mimeType,
      sizeBytes: buf.length,
    });
    res.json({ ok: true, sizeBytes: buf.length });
  }
);

app.get('/api/devices/:deviceId/gallery/:mediaId/full', (req, res) => {
  const token = extractBearerToken(req) || req.query.token;
  const user = getUserByToken(token);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const cached = getFullMedia(dev.id, String(req.params.mediaId));
  if (!cached) {
    return res.status(404).json({ error: 'Media not cached yet. Request it from the phone.' });
  }
  res.setHeader('Content-Type', cached.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(cached.buffer);
});

// ---------------------------------------------------------------------------
// v6.1: Call Recordings Upload & Audio Streaming
// ---------------------------------------------------------------------------
app.post(
  '/api/devices/:deviceId/call-recordings',
  requireDevice,
  express.raw({ type: '*/*', limit: '28mb' }),
  (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (buf.length === 0) return res.status(400).json({ error: 'Empty recording.' });

    const fileName = String(req.headers['x-file-name'] || `call_${Date.now()}.m4a`)
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const mimeType = String(req.headers['content-type'] || 'audio/mp4');
    const recordedAt = Number(req.headers['x-recorded-at'] || Date.now());
    const durationSec = Math.max(0, Number(req.headers['x-duration-sec'] || 0));
    const phoneHint = String(req.headers['x-phone-hint'] || '').replace(/[^\d+]/g, '');

    // Avoid duplicate uploads of the same filename for the same device
    const dup = db
      .prepare('SELECT id FROM call_recordings WHERE device_id = ? AND file_name = ?')
      .get(req.device.id, fileName);
    if (dup) return res.json({ ok: true, id: dup.id, duplicate: true });

    const diskName = `${req.device.id}_${Date.now()}_${fileName}`;
    const audioPath = path.join(RECORDINGS_DIR, diskName);
    fs.writeFileSync(audioPath, buf);

    // Try matching to the closest call log within ±10 minutes (preferring phoneHint match)
    let matchedCallId = null;
    const candidates = db
      .prepare(
        `SELECT external_id, number, timestamp, ABS(timestamp - ?) AS diff
         FROM call_logs WHERE device_id = ? AND ABS(timestamp - ?) <= 600000
         ORDER BY diff ASC LIMIT 10`
      )
      .all(recordedAt, req.device.id, recordedAt);

    if (candidates.length > 0) {
      if (phoneHint.length >= 6) {
        const tail = phoneHint.slice(-6);
        const byPhone = candidates.find((c) =>
          String(c.number || '').replace(/\D/g, '').endsWith(tail)
        );
        matchedCallId = byPhone ? byPhone.external_id : candidates[0].external_id;
      } else {
        matchedCallId = candidates[0].external_id;
      }
    }

    const result = db
      .prepare(
        `INSERT INTO call_recordings (device_id, call_external_id, file_name, mime_type, size_bytes, duration_sec, phone_hint, recorded_at, audio_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.device.id,
        matchedCallId,
        fileName,
        mimeType,
        buf.length,
        durationSec,
        phoneHint,
        recordedAt,
        audioPath
      );

    broadcastToUser(req.device.user_id, {
      type: 'call_logs_updated',
      deviceId: req.device.id,
      recordingAdded: true,
    });
    res.status(201).json({ ok: true, id: Number(result.lastInsertRowid), matchedCallId });
  }
);

app.get('/api/devices/:deviceId/call-recordings/:recId/audio', (req, res) => {
  const token = extractBearerToken(req) || req.query.token;
  const user = getUserByToken(token);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });
  const row = db
    .prepare(
      `SELECT r.audio_path, r.mime_type, r.file_name
       FROM call_recordings r
       JOIN devices d ON d.id = r.device_id
       WHERE r.id = ? AND r.device_id = ? AND d.user_id = ?`
    )
    .get(Number(req.params.recId), req.params.deviceId, user.id);
  if (!row || !fs.existsSync(row.audio_path)) {
    return res.status(404).json({ error: 'Recording not found.' });
  }
  res.setHeader('Content-Type', row.mime_type || 'audio/mp4');
  res.setHeader('Content-Disposition', `inline; filename="${row.file_name}"`);
  fs.createReadStream(row.audio_path).pipe(res);
});

// ---------------------------------------------------------------------------
// v6.1: Periodic Auto Snapshots
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/snapshots', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const limit = Math.min(120, Math.max(1, Number(req.query.limit || 60)));
  const rows = db
    .prepare(
      `SELECT id, camera, mime_type AS mimeType, size_bytes AS sizeBytes, image_b64 AS imageB64, timestamp
       FROM snapshots WHERE device_id = ? ORDER BY timestamp DESC LIMIT ?`
    )
    .all(dev.id, limit);
  res.json({ snapshots: rows, config: getSnapshotConfigForDevice(dev.id) });
});

app.post('/api/devices/:deviceId/snapshots', requireDevice, (req, res) => {
  const imageB64 = String(req.body?.imageB64 || '');
  if (!imageB64) return res.status(400).json({ error: 'Missing imageB64.' });
  const camera = String(req.body?.camera || 'front');
  const mimeType = String(req.body?.mimeType || 'image/jpeg');
  const sizeBytes = Math.max(0, Number(req.body?.sizeBytes || Math.floor(imageB64.length * 0.75)));
  const timestamp = Number(req.body?.timestamp || Date.now());

  const result = db
    .prepare(
      `INSERT INTO snapshots (device_id, camera, mime_type, size_bytes, image_b64, timestamp)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(req.device.id, camera, mimeType, sizeBytes, imageB64, timestamp);

  // Prune beyond latest 120 snapshots per device
  db.prepare(
    `DELETE FROM snapshots WHERE device_id = ? AND id NOT IN (
       SELECT id FROM snapshots WHERE device_id = ? ORDER BY timestamp DESC LIMIT 120
     )`
  ).run(req.device.id, req.device.id);

  const snap = {
    id: Number(result.lastInsertRowid),
    camera,
    mimeType,
    sizeBytes,
    imageB64,
    timestamp,
  };
  broadcastToUser(req.device.user_id, {
    type: 'snapshot_added',
    deviceId: req.device.id,
    snapshot: snap,
  });
  res.status(201).json({ ok: true, snapshot: snap });
});

app.put('/api/devices/:deviceId/snapshots/config', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const enabled = Boolean(req.body?.enabled);
  const camera = req.body?.camera === 'back' ? 'back' : 'front';
  const intervalSec = Math.max(10, Math.min(3600, Math.round(Number(req.body?.intervalSec || 60))));
  const now = Date.now();

  db.prepare(
    `INSERT INTO snapshot_config (device_id, enabled, camera, interval_sec, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       enabled = excluded.enabled,
       camera = excluded.camera,
       interval_sec = excluded.interval_sec,
       updated_at = excluded.updated_at`
  ).run(dev.id, enabled ? 1 : 0, camera, intervalSec, now);

  const config = { enabled, camera, intervalSec, updatedAt: now };
  broadcastToDevice(dev.id, {
    type: 'command',
    deviceId: dev.id,
    action: enabled ? 'start_auto_snapshot' : 'stop_auto_snapshot',
    facing: camera,
    intervalSec,
    timestamp: now,
  });
  res.json({ ok: true, config });
});

app.delete('/api/devices/:deviceId/snapshots/:snapId', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  db.prepare('DELETE FROM snapshots WHERE id = ? AND device_id = ?').run(
    Number(req.params.snapId),
    dev.id
  );
  res.json({ ok: true });
});

app.delete('/api/devices/:deviceId/snapshots', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  db.prepare('DELETE FROM snapshots WHERE device_id = ?').run(dev.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// v6.7: Timer-Based Auto Camera Video Clips
// ---------------------------------------------------------------------------
app.get('/api/devices/:deviceId/video-clips', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 40)));
  const rows = db
    .prepare(
      `SELECT id, camera, duration_sec AS durationSec, mime_type AS mimeType,
              size_bytes AS sizeBytes, timestamp
       FROM video_clips WHERE device_id = ? ORDER BY timestamp DESC LIMIT ?`
    )
    .all(dev.id, limit);
  res.json({ clips: rows, config: getVideoClipConfigForDevice(dev.id) });
});

app.post(
  '/api/devices/:deviceId/video-clips',
  requireDevice,
  express.raw({ type: '*/*', limit: '28mb' }),
  (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (buf.length === 0) return res.status(400).json({ error: 'Empty video clip.' });

    const camera = req.headers['x-camera'] === 'front' ? 'front' : 'back';
    const durationSec = Math.max(1, Math.min(120, Number(req.headers['x-duration-sec'] || 10)));
    const mimeType = String(req.headers['content-type'] || 'video/mp4');
    const timestamp = Number(req.headers['x-timestamp'] || Date.now());

    const diskName = `${req.device.id}_${timestamp}_${camera}.mp4`;
    const clipPath = path.join(CLIPS_DIR, diskName);
    fs.writeFileSync(clipPath, buf);

    const result = db
      .prepare(
        `INSERT INTO video_clips (device_id, camera, duration_sec, mime_type, size_bytes, clip_path, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(req.device.id, camera, durationSec, mimeType, buf.length, clipPath, timestamp);

    // Keep latest 40 clips per device to protect Render ephemeral disk
    const oldRows = db
      .prepare(
        `SELECT id, clip_path FROM video_clips
         WHERE device_id = ? ORDER BY timestamp DESC LIMIT -1 OFFSET 40`
      )
      .all(req.device.id);
    for (const old of oldRows) {
      try {
        if (fs.existsSync(old.clip_path)) fs.unlinkSync(old.clip_path);
      } catch {
        // Ignore
      }
      db.prepare('DELETE FROM video_clips WHERE id = ?').run(old.id);
    }

    const clip = {
      id: Number(result.lastInsertRowid),
      camera,
      durationSec,
      mimeType,
      sizeBytes: buf.length,
      timestamp,
    };
    broadcastToUser(req.device.user_id, {
      type: 'video_clip_added',
      deviceId: req.device.id,
      clip,
    });
    res.status(201).json({ ok: true, clip });
  }
);

app.get('/api/devices/:deviceId/video-clips/:clipId/stream', (req, res) => {
  const token = extractBearerToken(req) || req.query.token;
  const user = getUserByToken(token);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });
  const row = db
    .prepare(
      `SELECT v.clip_path, v.mime_type, v.camera, v.timestamp
       FROM video_clips v
       JOIN devices d ON d.id = v.device_id
       WHERE v.id = ? AND v.device_id = ? AND d.user_id = ?`
    )
    .get(Number(req.params.clipId), req.params.deviceId, user.id);
  if (!row || !fs.existsSync(row.clip_path)) {
    return res.status(404).json({ error: 'Video clip not found.' });
  }

  const stat = fs.statSync(row.clip_path);
  const fileSize = stat.size;
  const range = req.headers.range;
  const contentType = row.mime_type || 'video/mp4';
  const fileName = `clip_${row.camera}_${row.timestamp}.mp4`;

  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkSize,
    });
    fs.createReadStream(row.clip_path, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': fileSize });
    fs.createReadStream(row.clip_path).pipe(res);
  }
});

app.put('/api/devices/:deviceId/video-clips/config', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id, user_id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const enabled = Boolean(req.body?.enabled);
  const camera = req.body?.camera === 'front' ? 'front' : 'back';
  const durationSec = Math.max(5, Math.min(60, Math.round(Number(req.body?.durationSec || 10))));
  const intervalSec = Math.max(30, Math.min(3600, Math.round(Number(req.body?.intervalSec || 300))));
  const now = Date.now();

  db.prepare(
    `INSERT INTO video_clip_config (device_id, enabled, camera, duration_sec, interval_sec, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       enabled = excluded.enabled,
       camera = excluded.camera,
       duration_sec = excluded.duration_sec,
       interval_sec = excluded.interval_sec,
       updated_at = excluded.updated_at`
  ).run(dev.id, enabled ? 1 : 0, camera, durationSec, intervalSec, now);

  const config = { enabled, camera, durationSec, intervalSec, updatedAt: now };
  broadcastToDevice(dev.id, {
    type: 'command',
    deviceId: dev.id,
    action: enabled ? 'start_auto_clip' : 'stop_auto_clip',
    facing: camera,
    durationSec,
    intervalSec,
    timestamp: now,
  });
  res.json({ ok: true, config });
});

app.post('/api/devices/:deviceId/video-clips/record-now', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const camera = req.body?.camera === 'front' ? 'front' : 'back';
  const durationSec = Math.max(5, Math.min(60, Math.round(Number(req.body?.durationSec || 10))));
  broadcastToDevice(dev.id, {
    type: 'command',
    deviceId: dev.id,
    action: 'record_clip_now',
    facing: camera,
    durationSec,
    timestamp: Date.now(),
  });
  res.json({ ok: true });
});

app.delete('/api/devices/:deviceId/video-clips/:clipId', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const row = db
    .prepare('SELECT clip_path FROM video_clips WHERE id = ? AND device_id = ?')
    .get(Number(req.params.clipId), dev.id);
  if (row?.clip_path) {
    try {
      if (fs.existsSync(row.clip_path)) fs.unlinkSync(row.clip_path);
    } catch {
      // Ignore
    }
  }
  db.prepare('DELETE FROM video_clips WHERE id = ? AND device_id = ?').run(
    Number(req.params.clipId),
    dev.id
  );
  res.json({ ok: true });
});

app.delete('/api/devices/:deviceId/video-clips', requireParent, (req, res) => {
  const dev = db
    .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .get(req.params.deviceId, req.user.id);
  if (!dev) return res.status(404).json({ error: 'Device not found.' });
  const rows = db
    .prepare('SELECT clip_path FROM video_clips WHERE device_id = ?')
    .all(dev.id);
  for (const r of rows) {
    try {
      if (fs.existsSync(r.clip_path)) fs.unlinkSync(r.clip_path);
    } catch {
      // Ignore
    }
  }
  db.prepare('DELETE FROM video_clips WHERE device_id = ?').run(dev.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Serve Built Parent Web Dashboard (parent-web/dist)
// ---------------------------------------------------------------------------
if (fs.existsSync(WEB_DIST_DIR)) {
  app.use(express.static(WEB_DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(WEB_DIST_DIR, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.status(200).send(
      '<h2>KidMonitor server is running.</h2><p>Run <code>./start-server.sh</code> to build and serve <code>parent-web/dist/</code>.</p>'
    );
  });
}

// ---------------------------------------------------------------------------
// Startup Banner
// ---------------------------------------------------------------------------
function getLanAddresses() {
  const results = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push(net.address);
      }
    }
  }
  return results;
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLanAddresses();
  const publicUrl =
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  const wsProto = publicUrl.startsWith('https://') ? 'wss://' : 'ws://';
  const publicWs = publicUrl
    ? `${publicUrl.replace(/^https?:\/\//, wsProto)}/ws`
    : '';

  console.log('\n====================================================');
  console.log('  KidMonitor Server v5.3 (HTTPS/WSS Ready)');
  console.log('====================================================');
  console.log(`  Database : ${DB_PATH}`);
  if (publicUrl) {
    console.log(`  Public   : ${publicUrl}`);
    console.log(`  WebSocket: ${publicWs}`);
  }
  console.log(`  Local    : http://localhost:${PORT}`);
  if (ips.length > 0 && !publicUrl) {
    ips.forEach((ip) => console.log(`  Wi-Fi    : http://${ip}:${PORT}   <-- Use this on iPhone & S23 FE`));
  }
  if (seedInfo.seeded) {
    console.log('----------------------------------------------------');
    console.log('  Default Admin Account Created (first run):');
    console.log(`    Email    : ${seedInfo.email}`);
    console.log(`    Password : ${seedInfo.password}`);
  }
  console.log('====================================================\n');
});
