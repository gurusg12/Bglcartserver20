import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, slugify, toPaise } from '../../utils/helpers.js';
import { optionalAuth, requireAuth, requireRole, requireSellerProfile } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createImageUploader } from '../../middleware/upload.js';
import { buildUploadRecord } from '../../services/storage.service.js';
import { getNumericSetting } from '../../services/settings.service.js';
import { findProducts, findProductByIdOrSlug, getProductFacets } from './product.repository.js';

const router = Router();
const uploadProductImages = createImageUploader('products');

const productWriteSchema = z.object({
  category_id: z.coerce.number().int().positive(),
  name: z.string().trim().min(3).max(160),
  brand: z.string().trim().min(1).max(80),
  sku: z.string().trim().min(2).max(60),
  description: z.string().trim().min(10).max(4000),
  highlights: z.union([z.array(z.string()), z.string()]).optional(),
  specifications: z.union([z.record(z.string(), z.any()), z.string()]).optional(),
  price_rupees: z.coerce.number().positive(),
  discount_price_rupees: z.coerce.number().positive().optional().nullable(),
  stock_quantity: z.coerce.number().int().min(0),
  low_stock_threshold: z.coerce.number().int().min(0).optional().default(5),
  warranty: z.string().trim().max(160).optional().default('1 Year Standard Warranty'),
  return_policy: z.string().trim().max(160).optional().default('7-Day Easy Replacement'),
  weight_grams: z.coerce.number().int().min(0).optional().default(0),
  dimensions: z.string().trim().max(100).optional().default(''),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional().default('ACTIVE'),
  image_url: z.string().trim().max(500).optional().default(''),
  variants: z.array(z.object({
    variant_name: z.string().trim().min(1).max(80),
    color: z.string().trim().max(40).optional().default(''),
    size: z.string().trim().max(40).optional().default(''),
    sku_suffix: z.string().trim().max(20).optional().default(''),
    price_delta_rupees: z.coerce.number().optional().default(0),
    stock_quantity: z.coerce.number().int().min(0).default(0),
  })).optional(),
});

// Public catalogue listing
router.get('/', asyncHandler(async (req, res) => {
  const minPricePaise = req.query.minPrice ? toPaise(req.query.minPrice) : undefined;
  const maxPricePaise = req.query.maxPrice ? toPaise(req.query.maxPrice) : undefined;
  const result = findProducts({
    publicOnly: true,
    category: req.query.category || undefined,
    brand: req.query.brand || undefined,
    sellerSlug: req.query.seller || undefined,
    search: req.query.q || req.query.search || undefined,
    minPricePaise,
    maxPricePaise,
    minRating: req.query.minRating ? Number(req.query.minRating) : undefined,
    inStockOnly: req.query.inStock === 'true',
    discountedOnly: req.query.discounted === 'true',
    featuredOnly: req.query.featured === 'true',
    trendingOnly: req.query.trending === 'true',
    sort: req.query.sort || 'popularity',
    page: req.query.page || 1,
    limit: req.query.limit || 24,
  });
  sendSuccess(res, result.items, 'Products loaded', 200, {
    total: result.total,
    page: result.page,
    limit: result.limit,
    facets: getProductFacets(),
  });
}));

// Public live search suggestions
router.get('/suggestions', asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return sendSuccess(res, [], 'Suggestions');
  const like = `%${q}%`;
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.slug, p.brand, p.sku, COALESCE(p.discount_price_paise, p.price_paise) AS effective_price_paise,
        c.name AS category_name,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS primary_image
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN sellers s ON s.id = p.seller_id
       WHERE p.approval_status = 'APPROVED' AND p.status = 'ACTIVE' AND s.verification_status = 'APPROVED'
         AND (p.name LIKE ? OR p.brand LIKE ? OR p.sku LIKE ? OR c.name LIKE ?)
       ORDER BY p.sold_count DESC
       LIMIT 8`
    )
    .all(like, like, like, like);
  sendSuccess(res, rows, 'Suggestions');
}));

// Active flash sales
router.get('/flash-sales', asyncHandler(async (_req, res) => {
  const sales = db
    .prepare(`SELECT * FROM flash_sales WHERE is_active = 1 AND ends_at > datetime('now') ORDER BY ends_at ASC`)
    .all();
  const payload = sales.map((s) => {
    const items = db
      .prepare(
        `SELECT fsp.sale_price_paise, p.id, p.name, p.slug, p.brand, p.price_paise, p.stock_quantity, p.rating_avg,
          (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image,
          c.name AS category_name, s.firm_name AS seller_name
         FROM flash_sale_products fsp
         JOIN products p ON p.id = fsp.product_id
         JOIN categories c ON c.id = p.category_id
         JOIN sellers s ON s.id = p.seller_id
         WHERE fsp.flash_sale_id = ? AND p.approval_status = 'APPROVED' AND p.status = 'ACTIVE'`
      )
      .all(s.id);
    return { ...s, products: items };
  });
  sendSuccess(res, payload, 'Flash sales loaded');
}));

// Seller's own products (must be registered BEFORE /:idOrSlug)
router.get('/seller/mine', requireAuth, requireRole('SELLER'), requireSellerProfile, asyncHandler(async (req, res) => {
  const result = findProducts({
    publicOnly: false,
    sellerId: req.user.seller_id,
    search: req.query.q || undefined,
    limit: 100,
    sort: 'newest',
  });
  sendSuccess(res, result.items, 'Seller products loaded');
}));

// Public product detail + reviews + related + recently viewed tracking
router.get('/:idOrSlug', optionalAuth, asyncHandler(async (req, res) => {
  const product = findProductByIdOrSlug(req.params.idOrSlug);
  if (!product) throw new AppError(404, 'Product not found.');

  const isOwnerOrAdmin =
    req.user &&
    (req.user.role === 'SUPER_ADMIN' || (req.user.role === 'SELLER' && req.user.seller_id === product.seller_id));

  if (!isOwnerOrAdmin && (product.approval_status !== 'APPROVED' || product.status !== 'ACTIVE')) {
    throw new AppError(404, 'Product is not currently available.');
  }

  if (req.user) {
    db.prepare(
      `INSERT INTO recently_viewed_products (user_id, product_id, viewed_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(user_id, product_id) DO UPDATE SET viewed_at = datetime('now')`
    ).run(req.user.id, product.id);
  }

  const reviews = db
    .prepare(
      `SELECT r.*, u.full_name AS author_name
       FROM product_reviews r
       JOIN users u ON u.id = r.user_id
       WHERE r.product_id = ? AND r.status = 'APPROVED'
       ORDER BY r.created_at DESC`
    )
    .all(product.id)
    .map((r) => ({
      ...r,
      images: db.prepare(`SELECT id, image_url FROM review_images WHERE review_id = ?`).all(r.id),
    }));

  const related = findProducts({
    publicOnly: true,
    category: product.category_slug,
    limit: 5,
  }).items.filter((p) => p.id !== product.id).slice(0, 4);

  const questions = db
    .prepare(
      `SELECT q.*, u.full_name AS asked_by
       FROM product_questions q
       JOIN users u ON u.id = q.user_id
       WHERE q.product_id = ?
       ORDER BY q.created_at DESC LIMIT 20`
    )
    .all(product.id);

  sendSuccess(res, { ...product, reviews, related, questions }, 'Product details loaded');
}));

// Seller create product
router.post('/', requireAuth, requireRole('SELLER'), requireSellerProfile, validate(productWriteSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  const pricePaise = toPaise(b.price_rupees);
  const discountPaise = b.discount_price_rupees ? toPaise(b.discount_price_rupees) : null;
  if (discountPaise !== null && discountPaise >= pricePaise) {
    throw new AppError(400, 'Discount price must be lower than regular price.');
  }

  const cat = db.prepare(`SELECT id FROM categories WHERE id = ?`).get(b.category_id);
  if (!cat) throw new AppError(400, 'Selected category does not exist.');

  const slugBase = slugify(b.name);
  const slug = `${slugBase}-${crypto.randomBytes(2).toString('hex')}`;
  const highlights = Array.isArray(b.highlights)
    ? b.highlights.filter(Boolean)
    : typeof b.highlights === 'string'
      ? b.highlights.split('\n').map((s) => s.trim()).filter(Boolean)
      : [];
  let specifications = {};
  if (typeof b.specifications === 'string' && b.specifications.trim()) {
    try {
      specifications = JSON.parse(b.specifications);
    } catch {
      specifications = {};
    }
  } else if (b.specifications && typeof b.specifications === 'object') {
    specifications = b.specifications;
  }

  const autoApprove = getNumericSetting('auto_approve_products', 0) === 1 ||
    db.prepare(`SELECT value FROM platform_settings WHERE key = 'auto_approve_products'`).get()?.value === 'true';
  const approvalStatus = autoApprove && req.user.verification_status === 'APPROVED' ? 'APPROVED' : 'PENDING';

  const productId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO products (seller_id, category_id, name, slug, brand, sku, description, highlights_json, specifications_json, price_paise, discount_price_paise, stock_quantity, low_stock_threshold, warranty, return_policy, weight_grams, dimensions, approval_status, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.user.seller_id, b.category_id, b.name, slug, b.brand, b.sku.toUpperCase(),
        b.description, JSON.stringify(highlights), JSON.stringify(specifications),
        pricePaise, discountPaise, b.stock_quantity, b.low_stock_threshold,
        b.warranty, b.return_policy, b.weight_grams, b.dimensions, approvalStatus, b.status
      );
    const id = Number(info.lastInsertRowid);

    if (b.image_url) {
      db.prepare(`INSERT INTO product_images (product_id, image_url, alt_text, is_primary, display_order) VALUES (?, ?, ?, 1, 0)`)
        .run(id, b.image_url, b.name);
    }

    if (Array.isArray(b.variants)) {
      const insVar = db.prepare(
        `INSERT INTO product_variants (product_id, variant_name, color, size, sku_suffix, price_paise_delta, stock_quantity)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const v of b.variants) {
        insVar.run(id, v.variant_name, v.color, v.size, v.sku_suffix, toPaise(v.price_delta_rupees), v.stock_quantity);
      }
    }

    db.prepare(
      `INSERT INTO inventory_transactions (product_id, seller_id, change_qty, previous_qty, new_qty, reason, created_by)
       VALUES (?, ?, ?, 0, ?, 'INITIAL_STOCK', ?)`
    ).run(id, req.user.seller_id, b.stock_quantity, b.stock_quantity, req.user.id);

    return id;
  })();

  sendSuccess(res, findProductByIdOrSlug(productId), 'Product created and submitted for review.', 201);
}));

// Seller update own product (or Super Admin)
router.put('/:id', requireAuth, requireRole('SELLER', 'SUPER_ADMIN'), validate(productWriteSchema.partial()), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);
  if (!existing) throw new AppError(404, 'Product not found.');

  if (req.user.role === 'SELLER' && existing.seller_id !== req.user.seller_id) {
    throw new AppError(403, 'You can only modify products belonging to your storefront.');
  }

  const b = req.body;
  const pricePaise = b.price_rupees !== undefined ? toPaise(b.price_rupees) : existing.price_paise;
  const discountPaise =
    b.discount_price_rupees !== undefined
      ? (b.discount_price_rupees ? toPaise(b.discount_price_rupees) : null)
      : existing.discount_price_paise;
  if (discountPaise !== null && discountPaise >= pricePaise) {
    throw new AppError(400, 'Discount price must be lower than regular price.');
  }

  const newStock = b.stock_quantity !== undefined ? b.stock_quantity : existing.stock_quantity;
  const highlights =
    b.highlights === undefined
      ? existing.highlights_json
      : JSON.stringify(
          Array.isArray(b.highlights)
            ? b.highlights.filter(Boolean)
            : String(b.highlights).split('\n').map((s) => s.trim()).filter(Boolean)
        );
  const specs =
    b.specifications === undefined
      ? existing.specifications_json
      : typeof b.specifications === 'string'
        ? b.specifications
        : JSON.stringify(b.specifications);

  db.transaction(() => {
    db.prepare(
      `UPDATE products
       SET category_id = ?, name = ?, brand = ?, sku = ?, description = ?,
           highlights_json = ?, specifications_json = ?,
           price_paise = ?, discount_price_paise = ?,
           stock_quantity = ?, low_stock_threshold = ?,
           warranty = ?, return_policy = ?, weight_grams = ?, dimensions = ?,
           status = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      b.category_id ?? existing.category_id,
      b.name ?? existing.name,
      b.brand ?? existing.brand,
      (b.sku ?? existing.sku).toUpperCase(),
      b.description ?? existing.description,
      highlights,
      specs,
      pricePaise,
      discountPaise,
      newStock,
      b.low_stock_threshold ?? existing.low_stock_threshold,
      b.warranty ?? existing.warranty,
      b.return_policy ?? existing.return_policy,
      b.weight_grams ?? existing.weight_grams,
      b.dimensions ?? existing.dimensions,
      b.status ?? existing.status,
      id
    );

    if (newStock !== existing.stock_quantity) {
      db.prepare(
        `INSERT INTO inventory_transactions (product_id, seller_id, change_qty, previous_qty, new_qty, reason, created_by)
         VALUES (?, ?, ?, ?, ?, 'MANUAL_ADJUSTMENT', ?)`
      ).run(id, existing.seller_id, newStock - existing.stock_quantity, existing.stock_quantity, newStock, req.user.id);
    }

    if (discountPaise !== null && existing.discount_price_paise && discountPaise < existing.discount_price_paise) {
      // Price drop alert notifications for wishlisted users
      const watchers = db
        .prepare(
          `SELECT DISTINCT w.user_id FROM wishlist_items wi
           JOIN wishlists w ON w.id = wi.wishlist_id
           WHERE wi.product_id = ?`
        )
        .all(id);
      for (const wt of watchers) {
        db.prepare(
          `INSERT INTO notifications (user_id, type, title, message, link)
           VALUES (?, 'PRICE_DROP', 'Price Drop Alert', ?, ?)`
        ).run(wt.user_id, `${b.name ?? existing.name} just dropped in price on BGLCart.`, `/product/${existing.slug}`);
      }
    }
  })();

  sendSuccess(res, findProductByIdOrSlug(id), 'Product updated.');
}));

// Seller multi-image upload for product
router.post('/:id/images', requireAuth, requireRole('SELLER', 'SUPER_ADMIN'), uploadProductImages.array('images', 6), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const product = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);
  if (!product) throw new AppError(404, 'Product not found.');
  if (req.user.role === 'SELLER' && product.seller_id !== req.user.seller_id) {
    throw new AppError(403, 'Unauthorized product upload.');
  }
  const files = req.files || [];
  if (files.length === 0) throw new AppError(400, 'Please select at least one image file.');

  const hasPrimary = db.prepare(`SELECT COUNT(*) AS count FROM product_images WHERE product_id = ? AND is_primary = 1`).get(id).count > 0;
  const ins = db.prepare(
    `INSERT INTO product_images (product_id, image_url, alt_text, storage_provider, mime_type, file_size, is_primary, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const created = [];
  files.forEach((f, idx) => {
    const rec = buildUploadRecord('products', f, product.name);
    const info = ins.run(id, rec.image_url, rec.alt_text, rec.storage_provider, rec.mime_type, rec.file_size, !hasPrimary && idx === 0 ? 1 : 0, idx);
    created.push({ id: Number(info.lastInsertRowid), ...rec });
  });
  sendSuccess(res, created, `${created.length} image(s) uploaded.`, 201);
}));

// Delete / archive product
router.delete('/:id', requireAuth, requireRole('SELLER', 'SUPER_ADMIN'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);
  if (!existing) throw new AppError(404, 'Product not found.');
  if (req.user.role === 'SELLER' && existing.seller_id !== req.user.seller_id) {
    throw new AppError(403, 'You can only remove your own products.');
  }
  const usedInOrders = db.prepare(`SELECT COUNT(*) AS count FROM order_items WHERE product_id = ?`).get(id).count;
  if (usedInOrders > 0) {
    db.prepare(`UPDATE products SET status = 'ARCHIVED', updated_at = datetime('now') WHERE id = ?`).run(id);
    return sendSuccess(res, null, 'Product archived (preserved for order history).');
  }
  db.prepare(`DELETE FROM products WHERE id = ?`).run(id);
  sendSuccess(res, null, 'Product deleted.');
}));

// Product Q&A
router.post('/:id/questions', requireAuth, validate(z.object({ question: z.string().trim().min(5).max(400) })), asyncHandler(async (req, res) => {
  const productId = Number(req.params.id);
  const product = db.prepare(`SELECT id FROM products WHERE id = ?`).get(productId);
  if (!product) throw new AppError(404, 'Product not found.');
  const info = db
    .prepare(`INSERT INTO product_questions (product_id, user_id, question) VALUES (?, ?, ?)`)
    .run(productId, req.user.id, req.body.question);
  sendSuccess(res, { id: Number(info.lastInsertRowid), question: req.body.question }, 'Question submitted.', 201);
}));

export default router;
