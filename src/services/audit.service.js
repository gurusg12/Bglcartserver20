import { db } from '../database/connection.js';

export function logAdminActivity({ adminId = null, action, entityType, entityId = '', details = '' }) {
  db.prepare(
    `INSERT INTO admin_activity_logs (admin_id, action, entity_type, entity_id, details)
     VALUES (?, ?, ?, ?, ?)`
  ).run(adminId, String(action), String(entityType), String(entityId), String(details).slice(0, 600));
}
