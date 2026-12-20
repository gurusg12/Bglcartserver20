import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { env } from '../../config/env.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, generateCode } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';

const router = Router();

// Create Razorpay test-mode payment intent for an existing order
router.post('/create-intent', requireAuth, validate(z.object({
  order_id: z.coerce.number().int().positive(),
})), asyncHandler(async (req, res) => {
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(req.body.order_id);
  if (!order) throw new AppError(404, 'Order not found.');
  if (order.customer_id !== req.user.id) throw new AppError(403, 'Unauthorized.');
  if (order.payment_status === 'PAID') throw new AppError(409, 'Order has already been paid.');

  const providerOrderId = generateCode('RZP');
  db.prepare(
    `UPDATE payments SET provider_order_id = ?, updated_at = datetime('now') WHERE order_id = ?`
  ).run(providerOrderId, order.id);

  sendSuccess(res, {
    order_id: order.id,
    order_number: order.order_number,
    amount_paise: order.total_paise,
    currency: 'INR',
    provider_order_id: providerOrderId,
    mode: env.razorpayKeyId ? 'RAZORPAY_TEST_LIVE_KEY' : 'TEST_SANDBOX',
    key_id: env.razorpayKeyId || null,
  }, 'Payment intent initialized.');
}));

// Verify Razorpay signature on backend & prevent duplicate settlement
router.post('/verify', requireAuth, validate(z.object({
  order_id: z.coerce.number().int().positive(),
  provider_order_id: z.string().trim().min(3),
  provider_payment_id: z.string().trim().min(3),
  signature: z.string().trim().optional().default(''),
})), asyncHandler(async (req, res) => {
  const { order_id, provider_order_id, provider_payment_id, signature } = req.body;
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(order_id);
  if (!order) throw new AppError(404, 'Order not found.');
  if (order.customer_id !== req.user.id) throw new AppError(403, 'Unauthorized.');
  if (order.payment_status === 'PAID') {
    throw new AppError(409, 'Duplicate payment rejected: order is already marked PAID.');
  }

  const dupPayment = db.prepare(`SELECT id FROM payments WHERE provider_payment_id = ?`).get(provider_payment_id);
  if (dupPayment) {
    throw new AppError(409, 'Duplicate payment reference rejected.');
  }

  if (env.razorpayKeySecret) {
    const expected = crypto
      .createHmac('sha256', env.razorpayKeySecret)
      .update(`${provider_order_id}|${provider_payment_id}`)
      .digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature || '', 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      db.prepare(`UPDATE payments SET status = 'FAILED', updated_at = datetime('now') WHERE order_id = ?`).run(order.id);
      throw new AppError(400, 'Payment signature verification failed.');
    }
  }

  db.transaction(() => {
    db.prepare(`UPDATE orders SET payment_status = 'PAID', overall_status = CASE WHEN overall_status = 'PENDING' THEN 'CONFIRMED' ELSE overall_status END, updated_at = datetime('now') WHERE id = ?`).run(order.id);
    db.prepare(
      `UPDATE payments SET status = 'PAID', provider_order_id = ?, provider_payment_id = ?, paid_at = datetime('now'), updated_at = datetime('now')
       WHERE order_id = ?`
    ).run(provider_order_id, provider_payment_id, order.id);

    const subs = db.prepare(`SELECT * FROM seller_orders WHERE order_id = ?`).all(order.id);
    for (const sub of subs) {
      if (sub.status === 'PENDING') {
        db.prepare(`UPDATE seller_orders SET status = 'CONFIRMED', updated_at = datetime('now') WHERE id = ?`).run(sub.id);
      }
      const existingCredit = db.prepare(`SELECT id FROM seller_ledger WHERE seller_order_id = ? AND entry_type = 'SALE_CREDIT'`).get(sub.id);
      if (!existingCredit) {
        const cur = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS bal FROM seller_ledger WHERE seller_id = ?`).get(sub.seller_id).bal;
        db.prepare(
          `INSERT INTO seller_ledger (seller_id, seller_order_id, entry_type, amount_paise, balance_after_paise, description)
           VALUES (?, ?, 'SALE_CREDIT', ?, ?, ?)`
        ).run(sub.seller_id, sub.id, sub.gross_paise, cur + sub.gross_paise, `Online payment settled for ${sub.suborder_number}`);
        db.prepare(
          `INSERT INTO seller_ledger (seller_id, seller_order_id, entry_type, amount_paise, balance_after_paise, description)
           VALUES (?, ?, 'COMMISSION_DEBIT', ?, ?, ?)`
        ).run(sub.seller_id, sub.id, -sub.commission_paise, cur + sub.net_earning_paise, `Platform commission (${sub.commission_percent}%) for ${sub.suborder_number}`);
      }
    }
  })();

  sendSuccess(res, { order_id: order.id, payment_status: 'PAID' }, 'Payment verified and recorded.');
}));

router.get('/history', requireAuth, asyncHandler(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT p.*, o.order_number, o.overall_status
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       WHERE o.customer_id = ?
       ORDER BY p.id DESC`
    )
    .all(req.user.id);
  sendSuccess(res, rows, 'Payment history loaded');
}));

export default router;
