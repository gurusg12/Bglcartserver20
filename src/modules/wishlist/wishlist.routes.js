import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';

const router = Router();

function ensureWishlist(userId) {
  let w = db.prepare(`SELECT * FROM wishlists WHERE user_id = ?`).get(userId);
  if (!w) {
    const info = db.prepare(`INSERT INTO wishlists (user_id) VALUES (?)`).run(userId);
    w = db.prepare(`SELECT * FROM wishlists WHERE id = ?`).get(info.lastInsertRowid);
  }
  return w;
}

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const w = ensureWishlist(req.user.id);
  const items = db
    .prepare(
      `SELECT wi.id, wi.product_id, wi.saved_price_paise, wi.created_at,
        p.name, p.slug, p.brand, p.price_paise, p.discount_price_paise, p.stock_quantity, p.rating_avg,
        s.firm_name AS seller_name, s.store_slug AS seller_slug,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image
       FROM wishlist_items wi
       JOIN products p ON p.id = wi.product_id
       JOIN sellers s ON s.id = p.seller_id
       WHERE wi.wishlist_id = ?
       ORDER BY wi.id DESC`
    )
    .all(w.id)
    .map((r) => {
      const current = r.discount_price_paise ?? r.price_paise;
      return {
        ...r,
        effective_price_paise: current,
        price_dropped: r.saved_price_paise > 0 && current < r.saved_price_paise,
      };
    });
  sendSuccess(res, items, 'Wishlist loaded');
}));

router.post('/toggle', requireAuth, validate(z.object({ product_id: z.coerce.number().int().positive() })), asyncHandler(async (req, res) => {
  const w = ensureWishlist(req.user.id);
  const product = db.prepare(`SELECT id, price_paise, discount_price_paise FROM products WHERE id = ?`).get(req.body.product_id);
  if (!product) throw new AppError(404, 'Product not found.');
  const existing = db.prepare(`SELECT id FROM wishlist_items WHERE wishlist_id = ? AND product_id = ?`).get(w.id, product.id);
  if (existing) {
    db.prepare(`DELETE FROM wishlist_items WHERE id = ?`).run(existing.id);
    return sendSuccess(res, { saved: false }, 'Removed from wishlist.');
  }
  const current = product.discount_price_paise ?? product.price_paise;
  db.prepare(`INSERT INTO wishlist_items (wishlist_id, product_id, saved_price_paise) VALUES (?, ?, ?)`).run(w.id, product.id, current);
  sendSuccess(res, { saved: true }, 'Saved to wishlist.');
}));

export default router;
