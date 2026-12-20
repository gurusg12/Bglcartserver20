import { db } from '../database/connection.js';

export function createNotification({ userId, type, title, message, link = '' }) {
  if (!userId) return null;
  const info = db
    .prepare(
      `INSERT INTO notifications (user_id, type, title, message, link)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(userId, String(type || 'GENERAL'), String(title), String(message), String(link || ''));
  return Number(info.lastInsertRowid);
}

export function getUnreadCount(userId) {
  return db
    .prepare(`SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0`)
    .get(userId).count;
}
