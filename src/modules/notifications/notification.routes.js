import { Router } from 'express';
import { db } from '../../database/connection.js';
import { asyncHandler } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';

const router = Router();

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const items = db
    .prepare(`SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 40`)
    .all(req.user.id);
  const unreadCount = db
    .prepare(`SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0`)
    .get(req.user.id).count;
  sendSuccess(res, { items, unread_count: unreadCount }, 'Notifications loaded');
}));

router.patch('/:id/read', requireAuth, asyncHandler(async (req, res) => {
  db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`).run(Number(req.params.id), req.user.id);
  sendSuccess(res, null, 'Notification marked as read.');
}));

router.post('/read-all', requireAuth, asyncHandler(async (req, res) => {
  db.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`).run(req.user.id);
  sendSuccess(res, null, 'All notifications marked as read.');
}));

export default router;
