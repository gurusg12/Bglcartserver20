import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, generateCode } from '../../utils/helpers.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createNotification } from '../../services/notification.service.js';

const router = Router();

function hydrateTickets(rows) {
  return rows.map((t) => ({
    ...t,
    messages: db
      .prepare(
        `SELECT sm.*, u.full_name AS sender_name
         FROM support_messages sm
         JOIN users u ON u.id = sm.sender_id
         WHERE sm.ticket_id = ? ORDER BY sm.id ASC`
      )
      .all(t.id),
  }));
}

router.get('/my', requireAuth, asyncHandler(async (req, res) => {
  const rows = db
    .prepare(`SELECT * FROM support_tickets WHERE user_id = ? ORDER BY id DESC`)
    .all(req.user.id);
  sendSuccess(res, hydrateTickets(rows), 'Support tickets loaded');
}));

router.post('/', requireAuth, validate(z.object({
  subject: z.string().trim().min(4).max(160),
  category: z.enum(['ORDER', 'RETURN', 'REPLACEMENT', 'PAYMENT', 'ACCOUNT', 'GENERAL']),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional().default('MEDIUM'),
  order_id: z.coerce.number().int().positive().nullable().optional(),
  message: z.string().trim().min(10).max(2000),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const ticketId = db.transaction(() => {
    const num = generateCode('TKT', 2);
    const info = db
      .prepare(`INSERT INTO support_tickets (ticket_number, user_id, order_id, category, priority, status, subject) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)`)
      .run(num, req.user.id, b.order_id || null, b.category, b.priority, b.subject);
    const id = Number(info.lastInsertRowid);
    db.prepare(`INSERT INTO support_messages (ticket_id, sender_id, sender_role, message) VALUES (?, ?, ?, ?)`).run(id, req.user.id, req.user.role, b.message);
    return id;
  })();
  const row = db.prepare(`SELECT * FROM support_tickets WHERE id = ?`).get(ticketId);
  sendSuccess(res, hydrateTickets([row])[0], 'Support ticket created.', 201);
}));

router.post('/:id/messages', requireAuth, validate(z.object({ message: z.string().trim().min(2).max(2000) })), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const ticket = db.prepare(`SELECT * FROM support_tickets WHERE id = ?`).get(id);
  if (!ticket) throw new AppError(404, 'Ticket not found.');
  if (ticket.user_id !== req.user.id && req.user.role !== 'SUPER_ADMIN') {
    throw new AppError(403, 'Unauthorized.');
  }
  db.prepare(`INSERT INTO support_messages (ticket_id, sender_id, sender_role, message) VALUES (?, ?, ?, ?)`).run(id, req.user.id, req.user.role, req.body.message);
  db.prepare(`UPDATE support_tickets SET status = CASE WHEN ? = 'SUPER_ADMIN' AND status = 'OPEN' THEN 'IN_PROGRESS' ELSE status END, updated_at = datetime('now') WHERE id = ?`).run(req.user.role, id);

  if (req.user.role === 'SUPER_ADMIN' && ticket.user_id !== req.user.id) {
    createNotification({
      userId: ticket.user_id,
      type: 'SUPPORT',
      title: `Reply on ${ticket.ticket_number}`,
      message: `BGLCart support replied to "${ticket.subject}".`,
      link: '/customer/support',
    });
  }
  sendSuccess(res, hydrateTickets([db.prepare(`SELECT * FROM support_tickets WHERE id = ?`).get(id)])[0], 'Reply sent.');
}));

router.patch('/:id/status', requireAuth, requireRole('SUPER_ADMIN'), validate(z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']),
})), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  db.prepare(`UPDATE support_tickets SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.status, id);
  sendSuccess(res, db.prepare(`SELECT * FROM support_tickets WHERE id = ?`).get(id), 'Ticket status updated.');
}));

export default router;
