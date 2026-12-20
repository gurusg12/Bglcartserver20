import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, toPaise } from '../../utils/helpers.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { logAdminActivity } from '../../services/audit.service.js';

const router = Router();

router.get('/public', asyncHandler(async (_req, res) => {
  const rows = db
    .prepare(`SELECT id, code, description, discount_type, discount_value, min_cart_paise, max_discount_paise, expires_at FROM coupons WHERE is_active = 1 AND user_id IS NULL AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY id DESC`)
    .all();
  sendSuccess(res, rows, 'Available coupons');
}));

router.post('/validate', requireAuth, validate(z.object({
  code: z.string().trim().min(2).max(40),
  subtotal_paise: z.coerce.number().int().min(0),
})), asyncHandler(async (req, res) => {
  const { code, subtotal_paise } = req.body;
  const c = db.prepare(`SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND is_active = 1`).get(code);
  if (!c) throw new AppError(404, 'Coupon code not found or inactive.');
  if (c.expires_at && new Date(c.expires_at).getTime() <= Date.now()) throw new AppError(400, 'Coupon has expired.');
  if (c.used_count >= c.usage_limit) throw new AppError(400, 'Coupon usage limit reached.');
  if (c.user_id && c.user_id !== req.user.id) throw new AppError(403, 'Coupon is not valid for this account.');
  if (subtotal_paise < c.min_cart_paise) {
    throw new AppError(400, `Add ₹${Math.ceil((c.min_cart_paise - subtotal_paise) / 100)} more to use ${c.code}.`);
  }
  const used = db.prepare(`SELECT COUNT(*) AS count FROM coupon_usage WHERE coupon_id = ? AND user_id = ?`).get(c.id, req.user.id).count;
  if (used > 0) throw new AppError(400, 'You have already used this coupon.');

  let discount = c.discount_type === 'PERCENT'
    ? Math.round(subtotal_paise * (c.discount_value / 100))
    : c.discount_value;
  if (c.max_discount_paise) discount = Math.min(discount, c.max_discount_paise);
  discount = Math.min(discount, subtotal_paise);

  sendSuccess(res, { code: c.code, description: c.description, discount_paise: discount }, 'Coupon applied.');
}));

router.get('/', requireAuth, requireRole('SUPER_ADMIN', 'SELLER'), asyncHandler(async (req, res) => {
  const rows = req.user.role === 'SUPER_ADMIN'
    ? db.prepare(`SELECT * FROM coupons ORDER BY id DESC`).all()
    : db.prepare(`SELECT * FROM coupons WHERE seller_id = ? ORDER BY id DESC`).all(req.user.seller_id);
  sendSuccess(res, rows, 'Coupons loaded');
}));

router.post('/', requireAuth, requireRole('SUPER_ADMIN', 'SELLER'), validate(z.object({
  code: z.string().trim().min(3).max(30),
  description: z.string().trim().max(200).optional().default(''),
  discount_type: z.enum(['PERCENT', 'FIXED']),
  discount_value: z.coerce.number().positive(),
  min_cart_rupees: z.coerce.number().min(0).default(0),
  max_discount_rupees: z.coerce.number().positive().optional().nullable(),
  usage_limit: z.coerce.number().int().min(1).default(500),
  expires_at: z.string().trim().optional().nullable(),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const val = b.discount_type === 'PERCENT' ? Math.min(90, Math.round(b.discount_value)) : toPaise(b.discount_value);
  const sellerId = req.user.role === 'SELLER' ? req.user.seller_id : null;
  const info = db
    .prepare(
      `INSERT INTO coupons (code, description, discount_type, discount_value, min_cart_paise, max_discount_paise, usage_limit, seller_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      b.code.toUpperCase(), b.description, b.discount_type, val,
      toPaise(b.min_cart_rupees),
      b.max_discount_rupees ? toPaise(b.max_discount_rupees) : null,
      b.usage_limit, sellerId, b.expires_at || null
    );
  const created = db.prepare(`SELECT * FROM coupons WHERE id = ?`).get(info.lastInsertRowid);
  if (req.user.role === 'SUPER_ADMIN') {
    logAdminActivity({ adminId: req.user.id, action: 'COUPON_CREATED', entityType: 'coupons', entityId: created.id, details: created.code });
  }
  sendSuccess(res, created, 'Coupon created.', 201);
}));

router.patch('/:id/toggle', requireAuth, requireRole('SUPER_ADMIN', 'SELLER'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare(`SELECT * FROM coupons WHERE id = ?`).get(id);
  if (!c) throw new AppError(404, 'Coupon not found.');
  if (req.user.role === 'SELLER' && c.seller_id !== req.user.seller_id) throw new AppError(403, 'Unauthorized.');
  db.prepare(`UPDATE coupons SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE id = ?`).run(id);
  sendSuccess(res, db.prepare(`SELECT * FROM coupons WHERE id = ?`).get(id), 'Coupon toggled.');
}));

export default router;
