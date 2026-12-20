import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { env } from '../../config/env.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, slugify, toPaise } from '../../utils/helpers.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { logAdminActivity } from '../../services/audit.service.js';
import { getAllSettings, setSetting } from '../../services/settings.service.js';
import { createNotification } from '../../services/notification.service.js';
import { findProducts } from '../products/product.repository.js';

const router = Router();

// All routes inside /admin strictly require SUPER_ADMIN role
router.use(requireAuth, requireRole('SUPER_ADMIN'));

// Dashboard metrics & real SQLite charts
router.get('/dashboard', asyncHandler(async (_req, res) => {
  const counts = {
    total_customers: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'CUSTOMER'`).get().c,
    total_sellers: db.prepare(`SELECT COUNT(*) AS c FROM sellers`).get().c,
    active_sellers: db.prepare(`SELECT COUNT(*) AS c FROM sellers WHERE verification_status = 'APPROVED' AND account_status = 'ACTIVE'`).get().c,
    pending_sellers: db.prepare(`SELECT COUNT(*) AS c FROM sellers WHERE verification_status = 'PENDING'`).get().c,
    suspended_sellers: db.prepare(`SELECT COUNT(*) AS c FROM sellers WHERE account_status = 'SUSPENDED'`).get().c,
    total_products: db.prepare(`SELECT COUNT(*) AS c FROM products WHERE status != 'ARCHIVED'`).get().c,
    pending_products: db.prepare(`SELECT COUNT(*) AS c FROM products WHERE approval_status = 'PENDING'`).get().c,
    approved_products: db.prepare(`SELECT COUNT(*) AS c FROM products WHERE approval_status = 'APPROVED' AND status = 'ACTIVE'`).get().c,
    total_orders: db.prepare(`SELECT COUNT(*) AS c FROM orders`).get().c,
    pending_orders: db.prepare(`SELECT COUNT(*) AS c FROM orders WHERE overall_status IN ('PENDING','CONFIRMED','PROCESSING','PACKED')`).get().c,
    delivered_orders: db.prepare(`SELECT COUNT(*) AS c FROM orders WHERE overall_status = 'DELIVERED'`).get().c,
    cancelled_orders: db.prepare(`SELECT COUNT(*) AS c FROM orders WHERE overall_status IN ('CANCELLED','REJECTED')`).get().c,
  };

  const financials = {
    gmv_paise: db.prepare(`SELECT COALESCE(SUM(total_paise), 0) AS v FROM orders WHERE overall_status NOT IN ('CANCELLED','REJECTED')`).get().v,
    platform_revenue_paise: db.prepare(`SELECT COALESCE(SUM(commission_paise), 0) AS v FROM seller_orders WHERE status NOT IN ('CANCELLED','REJECTED','REFUNDED')`).get().v,
    seller_earnings_paise: db.prepare(`SELECT COALESCE(SUM(net_earning_paise), 0) AS v FROM seller_orders WHERE status NOT IN ('CANCELLED','REJECTED','REFUNDED')`).get().v,
    refunds_paise: db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS v FROM payments WHERE status = 'REFUNDED'`).get().v,
    pending_payouts_paise: db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS v FROM seller_payouts WHERE status IN ('REQUESTED','APPROVED')`).get().v,
  };

  const dailySales = db.prepare(
    `SELECT strftime('%Y-%m-%d', created_at) AS label,
      SUM(CASE WHEN overall_status NOT IN ('CANCELLED','REJECTED') THEN total_paise ELSE 0 END) AS gmv_paise,
      COUNT(*) AS orders
     FROM orders GROUP BY label ORDER BY label ASC LIMIT 30`
  ).all();

  const weeklySales = db.prepare(
    `SELECT strftime('%Y-W%W', created_at) AS label,
      SUM(CASE WHEN overall_status NOT IN ('CANCELLED','REJECTED') THEN total_paise ELSE 0 END) AS gmv_paise,
      COUNT(*) AS orders
     FROM orders GROUP BY label ORDER BY label ASC LIMIT 16`
  ).all();

  const monthlyRevenue = db.prepare(
    `SELECT strftime('%Y-%m', created_at) AS label,
      SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN gross_paise ELSE 0 END) AS gmv_paise,
      SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN commission_paise ELSE 0 END) AS revenue_paise,
      COUNT(*) AS orders
     FROM seller_orders GROUP BY label ORDER BY label ASC LIMIT 12`
  ).all();

  const yearlyRevenue = db.prepare(
    `SELECT strftime('%Y', created_at) AS label,
      SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN gross_paise ELSE 0 END) AS gmv_paise,
      SUM(CASE WHEN status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN commission_paise ELSE 0 END) AS revenue_paise
     FROM seller_orders GROUP BY label ORDER BY label ASC LIMIT 5`
  ).all();

  const topSellers = db.prepare(
    `SELECT s.id, s.firm_name, s.store_slug, s.city, s.commission_percent, s.verification_status, s.account_status,
      COALESCE(SUM(CASE WHEN so.status NOT IN ('CANCELLED','REJECTED','REFUNDED') THEN so.gross_paise ELSE 0 END), 0) AS gross_paise,
      COUNT(so.id) AS order_count
     FROM sellers s
     LEFT JOIN seller_orders so ON so.seller_id = s.id
     GROUP BY s.id ORDER BY gross_paise DESC LIMIT 6`
  ).all();

  const bestProducts = db.prepare(
    `SELECT p.id, p.name, p.sku, p.sold_count, p.price_paise, p.stock_quantity, s.firm_name AS seller_name
     FROM products p JOIN sellers s ON s.id = p.seller_id
     WHERE p.status != 'ARCHIVED' ORDER BY p.sold_count DESC LIMIT 6`
  ).all();

  const recentOrders = db.prepare(
    `SELECT o.id, o.order_number, o.customer_name, o.total_paise, o.payment_method, o.payment_status, o.overall_status, o.created_at
     FROM orders o ORDER BY o.id DESC LIMIT 8`
  ).all();

  const recentUsers = db.prepare(
    `SELECT id, full_name, username, mobile, role, status, created_at FROM users WHERE role != 'SUPER_ADMIN' ORDER BY id DESC LIMIT 6`
  ).all();

  const recentActivities = db.prepare(
    `SELECT al.*, u.username AS admin_username
     FROM admin_activity_logs al
     LEFT JOIN users u ON u.id = al.admin_id
     ORDER BY al.id DESC LIMIT 12`
  ).all();

  sendSuccess(res, {
    counts, financials, dailySales, weeklySales, monthlyRevenue, yearlyRevenue,
    topSellers, bestProducts, recentOrders, recentUsers, recentActivities,
  }, 'Admin dashboard loaded');
}));

// Sellers management
router.get('/sellers', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT s.*, u.username, u.status AS user_status,
      (SELECT COUNT(*) FROM products p WHERE p.seller_id = s.id AND p.status != 'ARCHIVED') AS product_count,
      (SELECT COUNT(*) FROM seller_orders so WHERE so.seller_id = s.id) AS order_count,
      (SELECT COALESCE(SUM(amount_paise), 0) FROM seller_ledger sl WHERE sl.seller_id = s.id) AS ledger_balance_paise
     FROM sellers s
     JOIN users u ON u.id = s.user_id
     ORDER BY s.id DESC`
  ).all();
  sendSuccess(res, rows, 'Sellers loaded');
}));

router.post('/sellers', validate(z.object({
  firm_name: z.string().trim().min(2).max(120),
  owner_name: z.string().trim().min(2).max(100),
  username: z.string().trim().regex(/^[a-zA-Z0-9_.-]{3,40}$/),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/),
  email: z.string().trim().email().optional().or(z.literal('')),
  password: z.string().min(6).max(100),
  city: z.string().trim().max(100).optional().default(''),
  state: z.string().trim().max(100).optional().default(''),
  address: z.string().trim().max(300).optional().default(''),
  pin_code: z.string().trim().max(10).optional().default(''),
  gstin: z.string().trim().max(20).optional().default(''),
  business_category: z.string().trim().max(80).optional().default('General'),
  business_description: z.string().trim().max(600).optional().default(''),
  commission_percent: z.coerce.number().min(0).max(50).default(10),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const dup = db.prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR mobile = ?`).get(b.username, b.mobile);
  if (dup) throw new AppError(409, 'Username or mobile number already exists.');
  const slug = `${slugify(b.firm_name)}-${crypto.randomBytes(2).toString('hex')}`;
  const hash = bcrypt.hashSync(b.password, env.bcryptRounds);

  const sellerId = db.transaction(() => {
    const uInfo = db.prepare(
      `INSERT INTO users (full_name, username, mobile, email, password_hash, role, status, referral_code)
       VALUES (?, ?, ?, ?, ?, 'SELLER', 'ACTIVE', ?)`
    ).run(b.owner_name, b.username, b.mobile, b.email || null, hash, `BGLS${crypto.randomBytes(3).toString('hex').toUpperCase()}`);
    const sInfo = db.prepare(
      `INSERT INTO sellers (user_id, firm_name, store_slug, owner_name, mobile, email, address, city, state, pin_code, gstin, business_category, business_description, commission_percent, verification_status, account_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', 'ACTIVE')`
    ).run(uInfo.lastInsertRowid, b.firm_name, slug, b.owner_name, b.mobile, b.email || '', b.address, b.city, b.state, b.pin_code, b.gstin, b.business_category, b.business_description, b.commission_percent);
    return Number(sInfo.lastInsertRowid);
  })();

  logAdminActivity({ adminId: req.user.id, action: 'SELLER_CREATED', entityType: 'sellers', entityId: sellerId, details: b.firm_name });
  sendSuccess(res, db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(sellerId), 'Seller created and approved.', 201);
}));

router.patch('/sellers/:id', validate(z.object({
  verification_status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  account_status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  commission_percent: z.coerce.number().min(0).max(50).optional(),
})), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const s = db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(id);
  if (!s) throw new AppError(404, 'Seller not found.');
  const b = req.body;
  db.prepare(
    `UPDATE sellers
     SET verification_status = COALESCE(?, verification_status),
         account_status = COALESCE(?, account_status),
         commission_percent = COALESCE(?, commission_percent),
         updated_at = datetime('now')
     WHERE id = ?`
  ).run(b.verification_status ?? null, b.account_status ?? null, b.commission_percent ?? null, id);

  if (b.account_status === 'SUSPENDED') {
    db.prepare(`UPDATE users SET status = 'SUSPENDED' WHERE id = ?`).run(s.user_id);
  } else if (b.account_status === 'ACTIVE') {
    db.prepare(`UPDATE users SET status = 'ACTIVE' WHERE id = ?`).run(s.user_id);
  }

  logAdminActivity({ adminId: req.user.id, action: 'SELLER_UPDATED', entityType: 'sellers', entityId: id, details: JSON.stringify(b) });
  createNotification({
    userId: s.user_id,
    type: 'SELLER',
    title: 'Storefront Status Updated',
    message: `Your seller account settings were updated by BGLCart Admin (${b.verification_status || b.account_status || `Commission ${b.commission_percent}%`}).`,
    link: '/seller/dashboard',
  });
  sendSuccess(res, db.prepare(`SELECT * FROM sellers WHERE id = ?`).get(id), 'Seller updated.');
}));

// Customer management
router.get('/customers', asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const rows = db.prepare(
    `SELECT u.id, u.full_name, u.username, u.mobile, u.email, u.status, u.created_at,
      (SELECT COUNT(*) FROM orders o WHERE o.customer_id = u.id) AS order_count,
      (SELECT COALESCE(SUM(total_paise), 0) FROM orders o WHERE o.customer_id = u.id AND o.overall_status NOT IN ('CANCELLED','REJECTED')) AS total_spent_paise
     FROM users u
     WHERE u.role = 'CUSTOMER' ${q ? 'AND (u.full_name LIKE ? OR u.mobile LIKE ? OR u.email LIKE ?)' : ''}
     ORDER BY u.id DESC`
  ).all(...(q ? [like, like, like] : []));
  sendSuccess(res, rows, 'Customers loaded');
}));

router.patch('/users/:id/status', validate(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']) })), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare(`SELECT id, role, full_name FROM users WHERE id = ?`).get(id);
  if (!u) throw new AppError(404, 'User not found.');
  if (u.role === 'SUPER_ADMIN') throw new AppError(403, 'Cannot suspend a Super Admin account.');
  db.prepare(`UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.status, id);
  logAdminActivity({ adminId: req.user.id, action: `USER_${req.body.status}`, entityType: 'users', entityId: id, details: u.full_name });
  sendSuccess(res, { id, status: req.body.status }, `User status set to ${req.body.status}.`);
}));

// Product moderation
router.get('/products', asyncHandler(async (req, res) => {
  const result = findProducts({
    publicOnly: false,
    approvalStatus: req.query.status || undefined,
    search: req.query.q || undefined,
    limit: 100,
    sort: 'newest',
  });
  sendSuccess(res, result.items, 'All products loaded');
}));

router.patch('/products/:id/moderate', validate(z.object({
  approval_status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  is_featured: z.boolean().optional(),
  is_trending: z.boolean().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional(),
})), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const p = db.prepare(`SELECT p.*, s.user_id AS seller_user_id FROM products p JOIN sellers s ON s.id = p.seller_id WHERE p.id = ?`).get(id);
  if (!p) throw new AppError(404, 'Product not found.');
  const b = req.body;
  db.prepare(
    `UPDATE products
     SET approval_status = COALESCE(?, approval_status),
         is_featured = COALESCE(?, is_featured),
         is_trending = COALESCE(?, is_trending),
         status = COALESCE(?, status),
         updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    b.approval_status ?? null,
    b.is_featured === undefined ? null : (b.is_featured ? 1 : 0),
    b.is_trending === undefined ? null : (b.is_trending ? 1 : 0),
    b.status ?? null,
    id
  );
  logAdminActivity({ adminId: req.user.id, action: 'PRODUCT_MODERATED', entityType: 'products', entityId: id, details: `${p.name}: ${JSON.stringify(b)}` });
  if (b.approval_status) {
    createNotification({
      userId: p.seller_user_id,
      type: 'PRODUCT',
      title: `Product ${b.approval_status}`,
      message: `"${p.name}" is now ${b.approval_status}.`,
      link: '/seller/products',
    });
  }
  sendSuccess(res, db.prepare(`SELECT * FROM products WHERE id = ?`).get(id), 'Product updated.');
}));

// All orders & payment management
router.get('/orders', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT o.*,
      (SELECT COUNT(*) FROM seller_orders so WHERE so.order_id = o.id) AS vendor_count,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
     FROM orders o ORDER BY o.id DESC LIMIT 100`
  ).all();
  sendSuccess(res, rows, 'All orders loaded');
}));

router.get('/payments', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT p.*, o.order_number, o.customer_name
     FROM payments p JOIN orders o ON o.id = p.order_id
     ORDER BY p.id DESC LIMIT 100`
  ).all();
  sendSuccess(res, rows, 'Payments loaded');
}));

// Payout approvals & settlement
router.get('/payouts', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT sp.*, s.firm_name, s.store_slug, s.owner_name,
      (SELECT COALESCE(SUM(amount_paise), 0) FROM seller_ledger sl WHERE sl.seller_id = sp.seller_id) AS current_ledger_paise
     FROM seller_payouts sp
     JOIN sellers s ON s.id = sp.seller_id
     ORDER BY sp.id DESC`
  ).all();
  sendSuccess(res, rows, 'Payouts loaded');
}));

router.patch('/payouts/:id', validate(z.object({
  status: z.enum(['APPROVED', 'PAID', 'REJECTED']),
  bank_reference: z.string().trim().max(100).optional().default(''),
  notes: z.string().trim().max(300).optional().default(''),
})), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const payout = db.prepare(`SELECT sp.*, s.user_id AS seller_user_id FROM seller_payouts sp JOIN sellers s ON s.id = sp.seller_id WHERE sp.id = ?`).get(id);
  if (!payout) throw new AppError(404, 'Payout not found.');
  if (payout.status === 'PAID' || payout.status === 'REJECTED') {
    throw new AppError(400, 'This payout has already been finalized.');
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE seller_payouts
       SET status = ?, bank_reference = ?, notes = COALESCE(NULLIF(?, ''), notes), processed_at = datetime('now'), processed_by = ?
       WHERE id = ?`
    ).run(req.body.status, req.body.bank_reference, req.body.notes, req.user.id, id);

    if (req.body.status === 'PAID') {
      const bal = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS bal FROM seller_ledger WHERE seller_id = ?`).get(payout.seller_id).bal;
      db.prepare(
        `INSERT INTO seller_ledger (seller_id, payout_id, entry_type, amount_paise, balance_after_paise, description)
         VALUES (?, ?, 'PAYOUT_DEBIT', ?, ?, ?)`
      ).run(payout.seller_id, id, -payout.amount_paise, bal - payout.amount_paise, `Payout settled ${req.body.bank_reference ? `(${req.body.bank_reference})` : ''}`);
    }

    createNotification({
      userId: payout.seller_user_id,
      type: 'PAYOUT',
      title: `Payout ${req.body.status}`,
      message: `Your payout request #${id} has been marked ${req.body.status}.`,
      link: '/seller/payouts',
    });

    logAdminActivity({ adminId: req.user.id, action: `PAYOUT_${req.body.status}`, entityType: 'seller_payouts', entityId: id, details: req.body.bank_reference });
  })();

  sendSuccess(res, db.prepare(`SELECT * FROM seller_payouts WHERE id = ?`).get(id), `Payout marked ${req.body.status}.`);
}));

// Support tickets list for admin
router.get('/support', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT st.*, u.full_name AS customer_name, u.mobile AS customer_mobile
     FROM support_tickets st JOIN users u ON u.id = st.user_id
     ORDER BY st.id DESC`
  ).all().map((t) => ({
    ...t,
    messages: db.prepare(`SELECT sm.*, u.full_name AS sender_name FROM support_messages sm JOIN users u ON u.id = sm.sender_id WHERE sm.ticket_id = ? ORDER BY sm.id ASC`).all(t.id),
  }));
  sendSuccess(res, rows, 'Support tickets loaded');
}));

// Reviews moderation
router.get('/reviews', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT r.*, p.name AS product_name, u.full_name AS author_name
     FROM product_reviews r
     JOIN products p ON p.id = r.product_id
     JOIN users u ON u.id = r.user_id
     ORDER BY r.id DESC LIMIT 100`
  ).all();
  sendSuccess(res, rows, 'Reviews loaded');
}));

router.patch('/reviews/:id', validate(z.object({ status: z.enum(['APPROVED', 'HIDDEN', 'FLAGGED']) })), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  db.prepare(`UPDATE product_reviews SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.status, id);
  logAdminActivity({ adminId: req.user.id, action: 'REVIEW_MODERATED', entityType: 'product_reviews', entityId: id, details: req.body.status });
  sendSuccess(res, db.prepare(`SELECT * FROM product_reviews WHERE id = ?`).get(id), 'Review status updated.');
}));

// Banners & Flash sales
router.get('/banners', asyncHandler(async (_req, res) => {
  sendSuccess(res, db.prepare(`SELECT * FROM banners ORDER BY display_order ASC, id DESC`).all(), 'Banners loaded');
}));

router.post('/banners', validate(z.object({
  title: z.string().trim().min(3).max(160),
  subtitle: z.string().trim().max(300).optional().default(''),
  cta_text: z.string().trim().max(60).optional().default('Explore'),
  cta_link: z.string().trim().max(200).optional().default('/shop'),
  image_url: z.string().trim().max(400).optional().default(''),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const info = db.prepare(`INSERT INTO banners (title, subtitle, cta_text, cta_link, image_url) VALUES (?, ?, ?, ?, ?)`).run(b.title, b.subtitle, b.cta_text, b.cta_link, b.image_url);
  sendSuccess(res, db.prepare(`SELECT * FROM banners WHERE id = ?`).get(info.lastInsertRowid), 'Banner created.', 201);
}));

router.post('/flash-sales', validate(z.object({
  title: z.string().trim().min(3).max(120),
  product_id: z.coerce.number().int().positive(),
  sale_price_rupees: z.coerce.number().positive(),
  duration_hours: z.coerce.number().int().min(1).max(720).default(48),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const starts = new Date().toISOString();
  const ends = new Date(Date.now() + b.duration_hours * 3600000).toISOString();
  const id = db.transaction(() => {
    const fsInfo = db.prepare(`INSERT INTO flash_sales (title, starts_at, ends_at, is_active) VALUES (?, ?, ?, 1)`).run(b.title, starts, ends);
    db.prepare(`INSERT INTO flash_sale_products (flash_sale_id, product_id, sale_price_paise) VALUES (?, ?, ?)`).run(fsInfo.lastInsertRowid, b.product_id, toPaise(b.sale_price_rupees));
    return Number(fsInfo.lastInsertRowid);
  })();
  logAdminActivity({ adminId: req.user.id, action: 'FLASH_SALE_CREATED', entityType: 'flash_sales', entityId: id, details: b.title });
  sendSuccess(res, { id }, 'Flash sale created.', 201);
}));

// Platform settings & Audit logs
router.get('/settings', asyncHandler(async (_req, res) => {
  sendSuccess(res, getAllSettings(), 'Settings loaded');
}));

router.put('/settings', validate(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))), asyncHandler(async (req, res) => {
  const allowed = new Set([
    'platform_name', 'tagline', 'default_commission_percent', 'flat_shipping_fee_paise',
    'free_shipping_threshold_paise', 'tax_percent', 'points_per_100_inr', 'point_value_paise',
    'min_redeem_points', 'max_redeem_percent', 'referral_bonus_points', 'review_bonus_points',
    'return_policy', 'auto_approve_products',
  ]);
  for (const [k, v] of Object.entries(req.body)) {
    if (allowed.has(k)) setSetting(k, v);
  }
  logAdminActivity({ adminId: req.user.id, action: 'SETTINGS_UPDATED', entityType: 'platform_settings', entityId: 'global', details: Object.keys(req.body).join(', ') });
  sendSuccess(res, getAllSettings(), 'Platform settings saved.');
}));

router.get('/audit-logs', asyncHandler(async (_req, res) => {
  const rows = db.prepare(
    `SELECT al.*, u.username AS admin_username
     FROM admin_activity_logs al
     LEFT JOIN users u ON u.id = al.admin_id
     ORDER BY al.id DESC LIMIT 120`
  ).all();
  sendSuccess(res, rows, 'Audit logs loaded');
}));

export default router;
