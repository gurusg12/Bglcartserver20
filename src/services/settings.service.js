import { db } from '../database/connection.js';

export function getAllSettings() {
  const rows = db.prepare(`SELECT key, value FROM platform_settings`).all();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

export function getNumericSetting(key, fallback) {
  const row = db.prepare(`SELECT value FROM platform_settings WHERE key = ?`).get(key);
  if (!row) return fallback;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : fallback;
}

export function setSetting(key, value) {
  db.prepare(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(key, String(value));
}
