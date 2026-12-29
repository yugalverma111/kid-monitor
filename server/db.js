import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
export const RECORDINGS_DIR = path.join(DATA_DIR, 'recordings');
export const CLIPS_DIR = path.join(DATA_DIR, 'clips');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });

export const DB_PATH = path.join(DATA_DIR, 'kidmonitor.db');
export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      device_label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      paired_device_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      device_token TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      model TEXT,
      android_version TEXT,
      app_version TEXT,
      online INTEGER NOT NULL DEFAULT 1,
      battery_level INTEGER,
      is_charging INTEGER NOT NULL DEFAULT 0,
      charging_type TEXT,
      lat REAL,
      lng REAL,
      accuracy REAL,
      speed REAL,
      bearing REAL,
      heading REAL,
      location_timestamp INTEGER,
      last_seen_millis INTEGER,
      paired_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS location_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      accuracy REAL,
      speed REAL,
      bearing REAL,
      heading REAL,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      package_name TEXT,
      app_name TEXT,
      title TEXT,
      text TEXT,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_usage (
      device_id TEXT NOT NULL,
      date_key TEXT NOT NULL,
      total_minutes INTEGER NOT NULL DEFAULT 0,
      total_millis INTEGER NOT NULL DEFAULT 0,
      apps_json TEXT NOT NULL DEFAULT '[]',
      updated_at_millis INTEGER NOT NULL,
      PRIMARY KEY (device_id, date_key),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS installed_apps (
      device_id TEXT PRIMARY KEY,
      apps_json TEXT NOT NULL DEFAULT '[]',
      count INTEGER NOT NULL DEFAULT 0,
      updated_at_millis INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS controls (
      device_id TEXT PRIMARY KEY,
      blocked_apps_json TEXT NOT NULL DEFAULT '[]',
      is_locked INTEGER NOT NULL DEFAULT 0,
      lock_message TEXT NOT NULL DEFAULT 'This device is paused right now. Please check in with your parent.',
      daily_limit_minutes INTEGER NOT NULL DEFAULT 0,
      updated_at_millis INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS geofences (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      name TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      radius_meters REAL NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      geofence_id TEXT,
      geofence_name TEXT,
      lat REAL,
      lng REAL,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS call_logs (
      device_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      name TEXT,
      number TEXT,
      call_type TEXT NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (device_id, external_id),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sms_messages (
      device_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      address TEXT,
      contact_name TEXT,
      body TEXT,
      sms_type TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (device_id, external_id),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS contacts (
      device_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      name TEXT,
      phones_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (device_id, external_id),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS gallery_items (
      device_id TEXT NOT NULL,
      media_id TEXT NOT NULL,
      name TEXT,
      caption TEXT,
      media_type TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      date_taken INTEGER NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      thumbnail_b64 TEXT,
      PRIMARY KEY (device_id, media_id),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    -- v6.1: Call Recordings
    CREATE TABLE IF NOT EXISTS call_recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      call_external_id TEXT,
      file_name TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      phone_hint TEXT,
      recorded_at INTEGER NOT NULL,
      audio_path TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    -- v6.1: Periodic Auto Snapshots
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      camera TEXT NOT NULL DEFAULT 'back',
      mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      image_b64 TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    -- v6.1: Auto-Snapshot Config per Device
    CREATE TABLE IF NOT EXISTS snapshot_config (
      device_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      camera TEXT NOT NULL DEFAULT 'front',
      interval_sec INTEGER NOT NULL DEFAULT 60,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    -- v6.7: Timer-Based Auto Camera Video Clips
    CREATE TABLE IF NOT EXISTS video_clips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      camera TEXT NOT NULL DEFAULT 'back',
      duration_sec INTEGER NOT NULL DEFAULT 10,
      mime_type TEXT NOT NULL DEFAULT 'video/mp4',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      clip_path TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS video_clip_config (
      device_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      camera TEXT NOT NULL DEFAULT 'back',
      duration_sec INTEGER NOT NULL DEFAULT 10,
      interval_sec INTEGER NOT NULL DEFAULT 300,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );
  `);

  // Safe migrations for existing DBs missing gallery_items.caption or bearing/heading columns
  const migrations = [
    'ALTER TABLE gallery_items ADD COLUMN caption TEXT;',
    'ALTER TABLE devices ADD COLUMN bearing REAL;',
    'ALTER TABLE devices ADD COLUMN heading REAL;',
    'ALTER TABLE location_history ADD COLUMN bearing REAL;',
    'ALTER TABLE location_history ADD COLUMN heading REAL;',
  ];
  for (const sql of migrations) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_notifications_dev_ts ON notifications(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_dev_ts ON alerts(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_loc_history_dev_ts ON location_history(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_call_logs_dev_ts ON call_logs(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_sms_dev_ts ON sms_messages(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_gallery_dev_ts ON gallery_items(device_id, date_taken DESC);
    CREATE INDEX IF NOT EXISTS idx_recordings_dev_ts ON call_recordings(device_id, recorded_at DESC);
    CREATE INDEX IF NOT EXISTS idx_snapshots_dev_ts ON snapshots(device_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_video_clips_dev_ts ON video_clips(device_id, timestamp DESC);
  `);

  const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  if (existingCount === 0) {
    const email = (process.env.ADMIN_EMAIL || 'admin@kidmonitor.local').toLowerCase();
    const password = process.env.ADMIN_PASSWORD || 'admin123';
    db.prepare(
      'INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)'
    ).run(email, hashPassword(password), Date.now());
    return { seeded: true, email, password };
  }
  return { seeded: false };
}

export function formatDeviceRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    deviceId: row.id,
    parentUid: String(row.user_id),
    name: row.name,
    model: row.model || 'Android Device',
    androidVersion: row.android_version || '',
    appVersion: row.app_version || '6.1',
    online: Boolean(row.online),
    batteryLevel: row.battery_level,
    isCharging: Boolean(row.is_charging),
    chargingType: row.charging_type || 'Battery',
    lat: row.lat,
    lng: row.lng,
    accuracy: row.accuracy,
    speed: row.speed,
    bearing: row.bearing,
    heading: row.heading,
    locationTimestamp: row.location_timestamp,
    lastSeenMillis: row.last_seen_millis,
    lastSeen: row.last_seen_millis,
    pairedAt: row.paired_at,
  };
}

export function getControlsForDevice(deviceId) {
  const row = db.prepare('SELECT * FROM controls WHERE device_id = ?').get(deviceId);
  if (!row) {
    return {
      blockedApps: [],
      isLocked: false,
      lockMessage: 'This device is paused right now. Please check in with your parent.',
      dailyLimitMinutes: 0,
      updatedAtMillis: 0,
    };
  }
  return {
    blockedApps: safeJsonParse(row.blocked_apps_json, []),
    isLocked: Boolean(row.is_locked),
    lockMessage: row.lock_message,
    dailyLimitMinutes: Number(row.daily_limit_minutes || 0),
    updatedAtMillis: row.updated_at_millis,
  };
}

export function getGeofencesForDevice(deviceId) {
  const rows = db
    .prepare('SELECT * FROM geofences WHERE device_id = ? AND active = 1 ORDER BY created_at DESC')
    .all(deviceId);
  return rows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    name: r.name,
    lat: r.lat,
    lng: r.lng,
    radiusMeters: r.radius_meters,
    active: Boolean(r.active),
    createdAt: r.created_at,
  }));
}

export function getSnapshotConfigForDevice(deviceId) {
  const row = db.prepare('SELECT * FROM snapshot_config WHERE device_id = ?').get(deviceId);
  if (!row) {
    return { enabled: false, camera: 'front', intervalSec: 60, updatedAt: 0 };
  }
  return {
    enabled: Boolean(row.enabled),
    camera: row.camera || 'front',
    intervalSec: Number(row.interval_sec || 60),
    updatedAt: row.updated_at,
  };
}

export function getVideoClipConfigForDevice(deviceId) {
  const row = db.prepare('SELECT * FROM video_clip_config WHERE device_id = ?').get(deviceId);
  if (!row) {
    return { enabled: false, camera: 'back', durationSec: 10, intervalSec: 300, updatedAt: 0 };
  }
  return {
    enabled: Boolean(row.enabled),
    camera: row.camera || 'back',
    durationSec: Number(row.duration_sec || 10),
    intervalSec: Number(row.interval_sec || 300),
    updatedAt: row.updated_at,
  };
}

export function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
