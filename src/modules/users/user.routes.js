import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';

const router = Router();

const addressSchema = z.object({
  full_name: z.string().trim().min(2).max(100),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/),
  address_line: z.string().trim().min(5).max(300),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  pin_code: z.string().trim().regex(/^[0-9]{5,8}$/),
  label: z.string().trim().max(30).optional().default('Home'),
  is_default: z.boolean().optional().default(false),
});

router.get('/addresses', requireAuth, asyncHandler(async (req, res) => {
  const rows = db.prepare(`SELECT * FROM user_addresses WHERE user_id = ? ORDER BY is_default DESC, id DESC`).all(req.user.id);
  sendSuccess(res, rows, 'Addresses loaded');
}));

router.post('/addresses', requireAuth, validate(addressSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  if (b.is_default) {
    db.prepare(`UPDATE user_addresses SET is_default = 0 WHERE user_id = ?`).run(req.user.id);
  }
  const info = db
    .prepare(`INSERT INTO user_addresses (user_id, full_name, mobile, address_line, city, state, pin_code, label, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, b.full_name, b.mobile, b.address_line, b.city, b.state, b.pin_code, b.label, b.is_default ? 1 : 0);
  sendSuccess(res, db.prepare(`SELECT * FROM user_addresses WHERE id = ?`).get(info.lastInsertRowid), 'Address added.', 201);
}));

router.delete('/addresses/:id', requireAuth, asyncHandler(async (req, res) => {
  const info = db.prepare(`DELETE FROM user_addresses WHERE id = ? AND user_id = ?`).run(Number(req.params.id), req.user.id);
  if (info.changes === 0) throw new AppError(404, 'Address not found.');
  sendSuccess(res, null, 'Address removed.');
}));

router.get('/recently-viewed', requireAuth, asyncHandler(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.slug, p.brand, p.price_paise, p.discount_price_paise, p.rating_avg, p.stock_quantity,
        s.firm_name AS seller_name,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image,
        rv.viewed_at
       FROM recently_viewed_products rv
       JOIN products p ON p.id = rv.product_id
       JOIN sellers s ON s.id = p.seller_id
       WHERE rv.user_id = ? AND p.approval_status = 'APPROVED' AND p.status = 'ACTIVE'
       ORDER BY rv.viewed_at DESC LIMIT 8`
    )
    .all(req.user.id);
  sendSuccess(res, rows, 'Recently viewed products');
}));

export default router;
