import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { getNumericSetting } from '../../services/settings.service.js';

const router = Router();

function ensureCart(userId) {
  let cart = db.prepare(`SELECT * FROM carts WHERE user_id = ?`).get(userId);
  if (!cart) {
    const info = db.prepare(`INSERT INTO carts (user_id) VALUES (?)`).run(userId);
    cart = db.prepare(`SELECT * FROM carts WHERE id = ?`).get(info.lastInsertRowid);
  }
  return cart;
}

export function buildCartPayload(userId) {
  const cart = ensureCart(userId);
  const rows = db
    .prepare(
      `SELECT ci.id, ci.product_id, ci.variant_id, ci.quantity,
        p.name, p.slug, p.brand, p.sku, p.price_paise, p.discount_price_paise, p.stock_quantity,
        p.seller_id, s.firm_name AS seller_name, s.store_slug AS seller_slug,
        v.variant_name, v.price_paise_delta, v.stock_quantity AS variant_stock,
        (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS primary_image,
        (SELECT fsp.sale_price_paise FROM flash_sale_products fsp JOIN flash_sales fs ON fs.id = fsp.flash_sale_id WHERE fsp.product_id = p.id AND fs.is_active = 1 AND fs.ends_at > datetime('now') ORDER BY fsp.sale_price_paise ASC LIMIT 1) AS flash_price_paise
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       JOIN sellers s ON s.id = p.seller_id
       LEFT JOIN product_variants v ON v.id = ci.variant_id
       WHERE ci.cart_id = ?
       ORDER BY ci.id DESC`
    )
    .all(cart.id);

  let subtotalPaise = 0;
  let originalTotalPaise = 0;
  const items = rows.map((r) => {
    const baseEffective = r.flash_price_paise ?? (r.discount_price_paise !== null && r.discount_price_paise < r.price_paise ? r.discount_price_paise : r.price_paise);
    const delta = r.price_paise_delta || 0;
    const unitPricePaise = Math.max(0, baseEffective + delta);
    const unitMrpPaise = Math.max(0, r.price_paise + delta);
    const lineTotalPaise = unitPricePaise * r.quantity;
    subtotalPaise += lineTotalPaise;
    originalTotalPaise += unitMrpPaise * r.quantity;
    return {
      ...r,
      unit_price_paise: unitPricePaise,
      unit_mrp_paise: unitMrpPaise,
      line_total_paise: lineTotalPaise,
      available_stock: r.variant_id ? (r.variant_stock ?? r.stock_quantity) : r.stock_quantity,
    };
  });

  const freeThreshold = getNumericSetting('free_shipping_threshold_paise', 249900);
  const flatShipping = getNumericSetting('flat_shipping_fee_paise', 9900);
  const taxPercent = getNumericSetting('tax_percent', 12);
  const shippingFeePaise = items.length === 0 ? 0 : subtotalPaise >= freeThreshold ? 0 : flatShipping;
  const taxPaise = Math.round(subtotalPaise * (taxPercent / 100));

  return {
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal_paise: subtotalPaise,
    savings_paise: Math.max(0, originalTotalPaise - subtotalPaise),
    shipping_fee_paise: shippingFeePaise,
    free_shipping_threshold_paise: freeThreshold,
    tax_percent: taxPercent,
    tax_paise: taxPaise,
    total_paise: subtotalPaise + shippingFeePaise + taxPaise,
  };
}

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  sendSuccess(res, buildCartPayload(req.user.id), 'Cart loaded');
}));

router.post('/items', requireAuth, validate(z.object({
  product_id: z.coerce.number().int().positive(),
  variant_id: z.coerce.number().int().positive().nullable().optional(),
  quantity: z.coerce.number().int().min(1).max(50).default(1),
})), asyncHandler(async (req, res) => {
  const { product_id, variant_id = null, quantity } = req.body;
  const product = db
    .prepare(`SELECT id, stock_quantity, approval_status, status FROM products WHERE id = ?`)
    .get(product_id);
  if (!product || product.approval_status !== 'APPROVED' || product.status !== 'ACTIVE') {
    throw new AppError(404, 'Product is not available.');
  }

  let availableStock = product.stock_quantity;
  if (variant_id) {
    const v = db.prepare(`SELECT id, stock_quantity FROM product_variants WHERE id = ? AND product_id = ?`).get(variant_id, product_id);
    if (!v) throw new AppError(400, 'Selected variant not found.');
    availableStock = v.stock_quantity;
  }

  const cart = ensureCart(req.user.id);
  const existing = db
    .prepare(`SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ? AND variant_id IS ?`)
    .get(cart.id, product_id, variant_id);

  const nextQty = (existing?.quantity || 0) + quantity;
  if (nextQty > availableStock) {
    throw new AppError(400, `Only ${availableStock} unit(s) available in stock.`);
  }

  if (existing) {
    db.prepare(`UPDATE cart_items SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(nextQty, existing.id);
  } else {
    db.prepare(`INSERT INTO cart_items (cart_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?)`).run(cart.id, product_id, variant_id, nextQty);
  }

  sendSuccess(res, buildCartPayload(req.user.id), 'Added to cart.');
}));

// Merge guest localStorage cart on login
router.post('/merge', requireAuth, validate(z.object({
  items: z.array(z.object({
    product_id: z.coerce.number().int().positive(),
    variant_id: z.coerce.number().int().positive().nullable().optional(),
    quantity: z.coerce.number().int().min(1).max(50),
  })).max(50),
})), asyncHandler(async (req, res) => {
  const cart = ensureCart(req.user.id);
  const tx = db.transaction(() => {
    for (const item of req.body.items) {
      const product = db.prepare(`SELECT id, stock_quantity FROM products WHERE id = ? AND approval_status = 'APPROVED' AND status = 'ACTIVE'`).get(item.product_id);
      if (!product || product.stock_quantity <= 0) continue;
      const vid = item.variant_id || null;
      const existing = db.prepare(`SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ? AND variant_id IS ?`).get(cart.id, item.product_id, vid);
      const capped = Math.min(product.stock_quantity, (existing?.quantity || 0) + item.quantity);
      if (capped <= 0) continue;
      if (existing) {
        db.prepare(`UPDATE cart_items SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(capped, existing.id);
      } else {
        db.prepare(`INSERT INTO cart_items (cart_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?)`).run(cart.id, item.product_id, vid, capped);
      }
    }
  });
  tx();
  sendSuccess(res, buildCartPayload(req.user.id), 'Guest cart merged.');
}));

router.put('/items/:id', requireAuth, validate(z.object({
  quantity: z.coerce.number().int().min(1).max(50),
})), asyncHandler(async (req, res) => {
  const cart = ensureCart(req.user.id);
  const item = db
    .prepare(
      `SELECT ci.id, p.stock_quantity, v.stock_quantity AS variant_stock, ci.variant_id
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       LEFT JOIN product_variants v ON v.id = ci.variant_id
       WHERE ci.id = ? AND ci.cart_id = ?`
    )
    .get(Number(req.params.id), cart.id);
  if (!item) throw new AppError(404, 'Cart item not found.');
  const maxStock = item.variant_id ? (item.variant_stock ?? item.stock_quantity) : item.stock_quantity;
  if (req.body.quantity > maxStock) {
    throw new AppError(400, `Only ${maxStock} unit(s) available in stock.`);
  }
  db.prepare(`UPDATE cart_items SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.quantity, item.id);
  sendSuccess(res, buildCartPayload(req.user.id), 'Cart updated.');
}));

router.delete('/items/:id', requireAuth, asyncHandler(async (req, res) => {
  const cart = ensureCart(req.user.id);
  db.prepare(`DELETE FROM cart_items WHERE id = ? AND cart_id = ?`).run(Number(req.params.id), cart.id);
  sendSuccess(res, buildCartPayload(req.user.id), 'Item removed.');
}));

export default router;
