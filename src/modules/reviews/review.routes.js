import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, computeTier } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createImageUploader } from '../../middleware/upload.js';
import { buildUploadRecord } from '../../services/storage.service.js';
import { getNumericSetting } from '../../services/settings.service.js';

const router = Router();
const uploadReviewImg = createImageUploader('reviews');

function recomputeProductRating(productId) {
  const stats = db
    .prepare(`SELECT COALESCE(AVG(rating), 0) AS avg_rating, COUNT(*) AS cnt FROM product_reviews WHERE product_id = ? AND status = 'APPROVED'`)
    .get(productId);
  db.prepare(`UPDATE products SET rating_avg = ?, review_count = ? WHERE id = ?`).run(
    Math.round(stats.avg_rating * 10) / 10,
    stats.cnt,
    productId
  );
}

router.get('/my', requireAuth, asyncHandler(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT r.*, p.name AS product_name, p.slug AS product_slug,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image
       FROM product_reviews r
       JOIN products p ON p.id = r.product_id
       WHERE r.user_id = ?
       ORDER BY r.id DESC`
    )
    .all(req.user.id);
  sendSuccess(res, rows, 'Your reviews loaded');
}));

router.post('/', requireAuth, validate(z.object({
  product_id: z.coerce.number().int().positive(),
  rating: z.coerce.number().int().min(1).max(5),
  title: z.string().trim().max(120).optional().default(''),
  comment: z.string().trim().min(5).max(1200),
})), asyncHandler(async (req, res) => {
  const { product_id, rating, title, comment } = req.body;
  const product = db.prepare(`SELECT id FROM products WHERE id = ?`).get(product_id);
  if (!product) throw new AppError(404, 'Product not found.');

  // Strictly verify delivered purchase for verified-purchase reviews
  const delivered = db
    .prepare(
      `SELECT oi.id FROM order_items oi
       JOIN seller_orders so ON so.id = oi.seller_order_id
       JOIN orders o ON o.id = oi.order_id
       WHERE o.customer_id = ? AND oi.product_id = ? AND so.status = 'DELIVERED'
       LIMIT 1`
    )
    .get(req.user.id, product_id);

  if (!delivered) {
    throw new AppError(403, 'Only customers with a delivered purchase can submit a verified review for this product.');
  }

  const reviewId = db.transaction(() => {
    const existing = db.prepare(`SELECT id FROM product_reviews WHERE product_id = ? AND user_id = ?`).get(product_id, req.user.id);
    if (existing) {
      db.prepare(`UPDATE product_reviews SET rating = ?, title = ?, comment = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(rating, title, comment, existing.id);
      recomputeProductRating(product_id);
      return existing.id;
    }

    const info = db
      .prepare(`INSERT INTO product_reviews (product_id, user_id, rating, title, comment, verified_purchase, status) VALUES (?, ?, ?, ?, ?, 1, 'APPROVED')`)
      .run(product_id, req.user.id, rating, title, comment);
    const id = Number(info.lastInsertRowid);
    recomputeProductRating(product_id);

    // One-time verified review reward bonus
    const bonus = getNumericSetting('review_bonus_points', 25);
    if (bonus > 0) {
      db.prepare(
        `INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier)
         VALUES (?, ?, ?, 'BRONZE')
         ON CONFLICT(user_id) DO UPDATE SET points_balance = points_balance + ?, lifetime_earned = lifetime_earned + ?, updated_at = datetime('now')`
      ).run(req.user.id, bonus, bonus, bonus, bonus);
      const acct = db.prepare(`SELECT lifetime_earned FROM rewards_accounts WHERE user_id = ?`).get(req.user.id);
      db.prepare(`UPDATE rewards_accounts SET tier = ? WHERE user_id = ?`).run(computeTier(acct.lifetime_earned), req.user.id);
      db.prepare(
        `INSERT INTO rewards_transactions (user_id, points_delta, type, reference_id, description)
         VALUES (?, ?, 'REVIEW', ?, ?)`
      ).run(req.user.id, bonus, `REV-${id}`, 'Verified purchase review bonus');
    }
    return id;
  })();

  sendSuccess(res, db.prepare(`SELECT * FROM product_reviews WHERE id = ?`).get(reviewId), 'Review saved.', 201);
}));

router.post('/:id/images', requireAuth, uploadReviewImg.array('images', 3), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rev = db.prepare(`SELECT * FROM product_reviews WHERE id = ? AND user_id = ?`).get(id, req.user.id);
  if (!rev) throw new AppError(404, 'Review not found.');
  const files = req.files || [];
  const ins = db.prepare(`INSERT INTO review_images (review_id, image_url) VALUES (?, ?)`);
  const urls = files.map((f) => {
    const rec = buildUploadRecord('reviews', f);
    ins.run(id, rec.image_url);
    return rec.image_url;
  });
  sendSuccess(res, urls, 'Review images uploaded.', 201);
}));

router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rev = db.prepare(`SELECT * FROM product_reviews WHERE id = ?`).get(id);
  if (!rev) throw new AppError(404, 'Review not found.');
  if (rev.user_id !== req.user.id && req.user.role !== 'SUPER_ADMIN') {
    throw new AppError(403, 'Unauthorized.');
  }
  db.prepare(`DELETE FROM product_reviews WHERE id = ?`).run(id);
  recomputeProductRating(rev.product_id);
  sendSuccess(res, null, 'Review deleted.');
}));

export default router;
