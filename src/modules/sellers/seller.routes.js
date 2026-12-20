import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, toPaise } from '../../utils/helpers.js';
import { requireAuth, requireRole, requireSellerProfile } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createImageUploader } from '../../middleware/upload.js';
import { buildUploadRecord } from '../../services/storage.service.js';
import { findProducts } from '../products/product.repository.js';

const router = Router();
const uploadSellerAsset = createImageUploader('sellers');

// Public list of approved sellers
router.get('/public', asyncHandler(async (_req, res) => {
  const sellers = db
    .prepare(
      `SELECT s.id, s.firm_name, s.store_slug, s.owner_name, s.city, s.state, s.business_description,
        s.business_category, s.logo_url, s.banner_url, s.accent_color, s.verification_status,
        s.rating_avg, s.rating_count,
        (SELECT COUNT(*) FROM products p WHERE p.seller_id = s.id AND p.approval_status = 'APPROVED' AND p.status = 'ACTIVE') AS product_count
       FROM sellers s
       WHERE s.verification_status = 'APPROVED' AND s.account_status = 'ACTIVE'
       ORDER BY s.rating_avg DESC, s.firm_name ASC`
    )
    .all();
  sendSuccess(res, sellers, 'Approved sellers loaded');
}));

// Public individual storefront
router.get('/store/:slug', asyncHandler(async (req, res) => {
  const seller = db
    .prepare(
      `SELECT s.id, s.firm_name, s.store_slug, s.owner_name, s.city, s.state, s.email, s.business_description,
        s.business_category, s.logo_url, s.banner_url, s.accent_color, s.verification_status,
        s.rating_avg, s.rating_count, s.created_at
       FROM sellers s
       WHERE s.store_slug = ? AND s.verification_status = 'APPROVED' AND s.account_status = 'ACTIVE'`
    )
    .get(req.params.slug);
  if (!seller) throw new AppError(404, 'Storefront not found.');

  const products = findProducts({ publicOnly: true, sellerId: seller.id, limit: 60 }).items;
  const reviews = db
    .prepare(
      `SELECT r.id, r.rating, r.title, r.comment, r.created_at, u.full_name AS author_name, p.name AS product_name, p.slug AS product_slug
       FROM product_reviews r
       JOIN products p ON p.id = r.product_id
       JOIN users u ON u.id = r.user_id
       WHERE p.seller_id = ? AND r.status = 'APPROVED'
       ORDER BY r.created_at DESC LIMIT 12`
    )
    .all(seller.id);

  sendSuccess(res, { seller, products, reviews }, 'Storefront loaded');
}));

// Authenticated Seller dashboard analytics
router.get('/me/dashboard', requireAuth, requireRole('SELLER'), requireSellerProfile, asyncHandler(async (req, res) => {
  const sId = req.user.seller_id;
  const seller = db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(sId);

  const productStats = db
    .prepare(
      `SELECT
        COUNT(*) AS total_products,
        SUM(CASE WHEN status = 'ACTIVE' AND approval_status = 'APPROVED' THEN 1 ELSE 0 END) AS active_products,
        SUM(CASE WHEN stock_quantity = 0 THEN 1 ELSE 0 END) AS out_of_stock,
        SUM(CASE WHEN stock_quantity > 0 AND stock_quantity <= low_stock_threshold THEN 1 ELSE 0 END) AS low_stock,
        SUM(CASE WHEN approval_status = 'PENDING' THEN 1 ELSE 0 END) AS pending_approval
       FROM products WHERE seller_id = ? AND status != 'ARCHIVED'`
    )
    .get(sId);

  const orderStats = db
    .prepare(
      `SELECT
        COUNT(*) AS total_orders,
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS new_orders,
        SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END) AS accepted_orders,
        SUM(CASE WHEN status IN ('PROCESSING', 'PACKED') THEN 1 ELSE 0 END) AS processing_orders,
        SUM(CASE WHEN status IN ('SHIPPED', 'OUT_FOR_DELIVERY') THEN 1 ELSE 0 END) AS shipped_orders,
        SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) AS delivered_orders,
        SUM(CASE WHEN status IN ('CANCELLED', 'REJECTED') THEN 1 ELSE 0 END) AS cancelled_orders,
        COALESCE(SUM(CASE WHEN status NOT IN ('CANCELLED', 'REJECTED', 'REFUNDED') THEN gross_paise ELSE 0 END), 0) AS gross_sales_paise,
        COALESCE(SUM(CASE WHEN status NOT IN ('CANCELLED', 'REJECTED', 'REFUNDED') THEN commission_paise ELSE 0 END), 0) AS commission_paise,
        COALESCE(SUM(CASE WHEN status NOT IN ('CANCELLED', 'REJECTED', 'REFUNDED') THEN net_earning_paise ELSE 0 END), 0) AS net_earnings_paise
       FROM seller_orders WHERE seller_id = ?`
    )
    .get(sId);

  const ledgerBalanceRow = db
    .prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS balance_paise FROM seller_ledger WHERE seller_id = ?`)
    .get(sId);

  const pendingPayoutRow = db
    .prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS pending_paise FROM seller_payouts WHERE seller_id = ? AND status IN ('REQUESTED', 'APPROVED')`)
    .get(sId);

  const monthlyRevenue = db
    .prepare(
      `SELECT strftime('%Y-%m', created_at) AS month,
        SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN gross_paise ELSE 0 END) AS gross_paise,
        SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN net_earning_paise ELSE 0 END) AS net_paise,
        COUNT(*) AS orders
       FROM seller_orders WHERE seller_id = ?
       GROUP BY month ORDER BY month ASC LIMIT 12`
    )
    .all(sId);

  const bestSelling = db
    .prepare(
      `SELECT p.id, p.name, p.sku, p.stock_quantity, p.sold_count, p.price_paise, p.rating_avg,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image
       FROM products p WHERE p.seller_id = ? AND p.status != 'ARCHIVED'
       ORDER BY p.sold_count DESC LIMIT 5`
    )
    .all(sId);

  const recentOrders = db
    .prepare(
      `SELECT so.*, o.order_number, o.customer_name, o.payment_status, o.payment_method,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.seller_order_id = so.id) AS item_count
       FROM seller_orders so
       JOIN orders o ON o.id = so.order_id
       WHERE so.seller_id = ?
       ORDER BY so.created_at DESC LIMIT 8`
    )
    .all(sId);

  const recentReviews = db
    .prepare(
      `SELECT r.*, p.name AS product_name, u.full_name AS author_name
       FROM product_reviews r
       JOIN products p ON p.id = r.product_id
       JOIN users u ON u.id = r.user_id
       WHERE p.seller_id = ?
       ORDER BY r.created_at DESC LIMIT 6`
    )
    .all(sId);

  sendSuccess(res, {
    seller,
    metrics: {
      ...productStats,
      ...orderStats,
      available_balance_paise: Math.max(0, ledgerBalanceRow.balance_paise - pendingPayoutRow.pending_paise),
      ledger_balance_paise: ledgerBalanceRow.balance_paise,
      pending_payout_paise: pendingPayoutRow.pending_paise,
    },
    monthlyRevenue,
    bestSelling,
    recentOrders,
    recentReviews,
  }, 'Seller dashboard loaded');
}));

// Seller profile & storefront customization
router.get('/me/profile', requireAuth, requireRole('SELLER'), requireSellerProfile, asyncHandler(async (req, res) => {
  const seller = db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(req.user.seller_id);
  sendSuccess(res, seller, 'Seller profile');
}));

router.put('/me/profile', requireAuth, requireRole('SELLER'), requireSellerProfile, validate(z.object({
  firm_name: z.string().trim().min(2).max(120),
  owner_name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().optional().or(z.literal('')),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/),
  address: z.string().trim().max(300).optional().default(''),
  city: z.string().trim().max(100).optional().default(''),
  state: z.string().trim().max(100).optional().default(''),
  pin_code: z.string().trim().max(10).optional().default(''),
  gstin: z.string().trim().max(20).optional().default(''),
  business_description: z.string().trim().max(800).optional().default(''),
  business_category: z.string().trim().max(80).optional().default('General'),
  accent_color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#00C878'),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  db.prepare(
    `UPDATE sellers
     SET firm_name = ?, owner_name = ?, email = ?, mobile = ?, address = ?, city = ?, state = ?, pin_code = ?,
         gstin = ?, business_description = ?, business_category = ?, accent_color = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(b.firm_name, b.owner_name, b.email, b.mobile, b.address, b.city, b.state, b.pin_code, b.gstin, b.business_description, b.business_category, b.accent_color, req.user.seller_id);
  sendSuccess(res, db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(req.user.seller_id), 'Storefront updated.');
}));

router.post('/me/media', requireAuth, requireRole('SELLER'), requireSellerProfile, uploadSellerAsset.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) throw new AppError(400, 'Please select an image file.');
  const field = req.body.type === 'banner' ? 'banner_url' : 'logo_url';
  const rec = buildUploadRecord('sellers', req.file, req.user.firm_name);
  db.prepare(`UPDATE sellers SET ${field} = ?, updated_at = datetime('now') WHERE id = ?`).run(rec.image_url, req.user.seller_id);
  sendSuccess(res, { [field]: rec.image_url }, 'Storefront media updated.');
}));

// Seller Ledger & Payouts
router.get('/me/ledger', requireAuth, requireRole('SELLER'), requireSellerProfile, asyncHandler(async (req, res) => {
  const entries = db
    .prepare(`SELECT * FROM seller_ledger WHERE seller_id = ? ORDER BY id DESC LIMIT 100`)
    .all(req.user.seller_id);
  const balance = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS balance_paise FROM seller_ledger WHERE seller_id = ?`).get(req.user.seller_id).balance_paise;
  const payouts = db.prepare(`SELECT * FROM seller_payouts WHERE seller_id = ? ORDER BY id DESC`).all(req.user.seller_id);
  const inventoryLogs = db
    .prepare(
      `SELECT it.*, p.name AS product_name, p.sku
       FROM inventory_transactions it
       JOIN products p ON p.id = it.product_id
       WHERE it.seller_id = ? ORDER BY it.id DESC LIMIT 50`
    )
    .all(req.user.seller_id);
  sendSuccess(res, { entries, balance_paise: balance, payouts, inventoryLogs }, 'Ledger loaded');
}));

router.post('/me/payouts', requireAuth, requireRole('SELLER'), requireSellerProfile, validate(z.object({
  amount_rupees: z.coerce.number().positive(),
  notes: z.string().trim().max(300).optional().default(''),
})), asyncHandler(async (req, res) => {
  const amountPaise = toPaise(req.body.amount_rupees);
  const sId = req.user.seller_id;

  const created = db.transaction(() => {
    const balance = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS balance_paise FROM seller_ledger WHERE seller_id = ?`).get(sId).balance_paise;
    const locked = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS locked_paise FROM seller_payouts WHERE seller_id = ? AND status IN ('REQUESTED', 'APPROVED')`).get(sId).locked_paise;
    const available = Math.max(0, balance - locked);
    if (amountPaise > available) {
      throw new AppError(400, 'Requested payout exceeds your available settled balance.');
    }
    const info = db
      .prepare(`INSERT INTO seller_payouts (seller_id, amount_paise, status, notes) VALUES (?, ?, 'REQUESTED', ?)`)
      .run(sId, amountPaise, req.body.notes);
    return db.prepare(`SELECT * FROM seller_payouts WHERE id = ?`).get(info.lastInsertRowid);
  })();

  sendSuccess(res, created, 'Payout request submitted.', 201);
}));

export default router;
