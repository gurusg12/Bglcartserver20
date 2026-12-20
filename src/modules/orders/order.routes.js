import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, generateCode, canTransitionOrderStatus, computeTier } from '../../utils/helpers.js';
import { requireAuth, requireRole, requireSellerProfile } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { getNumericSetting } from '../../services/settings.service.js';
import { createNotification } from '../../services/notification.service.js';

const router = Router();

const checkoutSchema = z.object({
  customer_name: z.string().trim().min(2).max(120),
  customer_mobile: z.string().trim().regex(/^[0-9]{10,15}$/),
  shipping_address: z.string().trim().min(5).max(300),
  shipping_city: z.string().trim().min(2).max(100),
  shipping_state: z.string().trim().min(2).max(100),
  shipping_pin_code: z.string().trim().regex(/^[0-9]{5,8}$/),
  order_notes: z.string().trim().max(400).optional().default(''),
  payment_method: z.enum(['COD', 'RAZORPAY_TEST', 'UPI_TEST']),
  coupon_code: z.string().trim().max(40).optional().or(z.literal('')),
  redeem_points: z.coerce.number().int().min(0).optional().default(0),
});

function recomputeParentStatus(orderId) {
  const subs = db.prepare(`SELECT status FROM seller_orders WHERE order_id = ?`).all(orderId);
  if (subs.length === 0) return;
  const statuses = subs.map((s) => s.status);
  let next = statuses[0];
  if (statuses.every((s) => s === 'DELIVERED')) next = 'DELIVERED';
  else if (statuses.every((s) => s === 'CANCELLED')) next = 'CANCELLED';
  else if (statuses.every((s) => s === 'REJECTED')) next = 'REJECTED';
  else if (statuses.every((s) => s === 'REFUNDED')) next = 'REFUNDED';
  else if (statuses.some((s) => s === 'OUT_FOR_DELIVERY')) next = 'OUT_FOR_DELIVERY';
  else if (statuses.some((s) => s === 'SHIPPED')) next = 'SHIPPED';
  else if (statuses.some((s) => s === 'PACKED')) next = 'PACKED';
  else if (statuses.some((s) => s === 'PROCESSING')) next = 'PROCESSING';
  else if (statuses.some((s) => s === 'CONFIRMED')) next = 'CONFIRMED';
  else if (statuses.some((s) => s === 'RETURN_REQUESTED')) next = 'RETURN_REQUESTED';
  db.prepare(`UPDATE orders SET overall_status = ?, updated_at = datetime('now') WHERE id = ?`).run(next, orderId);
}

function hydrateOrder(orderRow) {
  if (!orderRow) return null;
  const suborders = db
    .prepare(
      `SELECT so.*, s.firm_name AS seller_name, s.store_slug AS seller_slug, s.city AS seller_city
       FROM seller_orders so
       JOIN sellers s ON s.id = so.seller_id
       WHERE so.order_id = ? ORDER BY so.id ASC`
    )
    .all(orderRow.id)
    .map((so) => ({
      ...so,
      items: db.prepare(`SELECT * FROM order_items WHERE seller_order_id = ? ORDER BY id ASC`).all(so.id),
      history: db.prepare(`SELECT * FROM order_status_history WHERE seller_order_id = ? ORDER BY id ASC`).all(so.id),
    }));
  const payments = db.prepare(`SELECT * FROM payments WHERE order_id = ? ORDER BY id DESC`).all(orderRow.id);
  const history = db.prepare(`SELECT * FROM order_status_history WHERE order_id = ? ORDER BY id ASC`).all(orderRow.id);
  return { ...orderRow, suborders, payments, history };
}

function validateAndCalculateCoupon(code, userId, subtotalPaise, sellerSubtotals) {
  if (!code) return { coupon: null, discountPaise: 0 };
  const coupon = db.prepare(`SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND is_active = 1`).get(code);
  if (!coupon) throw new AppError(400, 'Invalid or inactive coupon code.');
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() <= Date.now()) {
    throw new AppError(400, 'This coupon has expired.');
  }
  if (coupon.used_count >= coupon.usage_limit) {
    throw new AppError(400, 'This coupon has reached its usage limit.');
  }
  if (coupon.user_id && coupon.user_id !== userId) {
    throw new AppError(403, 'This coupon is assigned to another account.');
  }
  const eligibleSubtotal = coupon.seller_id ? (sellerSubtotals[coupon.seller_id] || 0) : subtotalPaise;
  if (eligibleSubtotal < coupon.min_cart_paise) {
    throw new AppError(400, `Minimum order value for ${coupon.code} is ₹${(coupon.min_cart_paise / 100).toFixed(0)}.`);
  }
  const alreadyUsed = db.prepare(`SELECT COUNT(*) AS count FROM coupon_usage WHERE coupon_id = ? AND user_id = ?`).get(coupon.id, userId).count;
  if (alreadyUsed >= 1) {
    throw new AppError(400, 'You have already redeemed this coupon.');
  }
  let discount = coupon.discount_type === 'PERCENT'
    ? Math.round(eligibleSubtotal * (coupon.discount_value / 100))
    : coupon.discount_value;
  if (coupon.max_discount_paise) discount = Math.min(discount, coupon.max_discount_paise);
  discount = Math.min(discount, eligibleSubtotal);
  return { coupon, discountPaise: discount };
}

function appendLedgerEntry(sellerId, sellerOrderId, payoutId, entryType, amountPaise, description) {
  const current = db.prepare(`SELECT COALESCE(SUM(amount_paise), 0) AS bal FROM seller_ledger WHERE seller_id = ?`).get(sellerId).bal;
  const nextBal = current + amountPaise;
  db.prepare(
    `INSERT INTO seller_ledger (seller_id, seller_order_id, payout_id, entry_type, amount_paise, balance_after_paise, description)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(sellerId, sellerOrderId, payoutId, entryType, amountPaise, nextBal, description);
  return nextBal;
}

// POST /orders/checkout — Atomic multi-vendor checkout
router.post('/checkout', requireAuth, validate(checkoutSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  const userId = req.user.id;

  const orderId = db.transaction(() => {
    const cart = db.prepare(`SELECT id FROM carts WHERE user_id = ?`).get(userId);
    if (!cart) throw new AppError(400, 'Your cart is empty.');

    const cartRows = db
      .prepare(
        `SELECT ci.id AS cart_item_id, ci.product_id, ci.variant_id, ci.quantity,
          p.name, p.sku, p.brand, p.price_paise, p.discount_price_paise, p.stock_quantity,
          p.seller_id, p.approval_status, p.status AS product_status,
          s.commission_percent, s.verification_status, s.account_status, s.user_id AS seller_user_id, s.firm_name,
          v.variant_name, v.price_paise_delta, v.stock_quantity AS variant_stock,
          (SELECT image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY is_primary DESC LIMIT 1) AS primary_image,
          (SELECT fsp.sale_price_paise FROM flash_sale_products fsp JOIN flash_sales fs ON fs.id = fsp.flash_sale_id WHERE fsp.product_id = p.id AND fs.is_active = 1 AND fs.ends_at > datetime('now') ORDER BY fsp.sale_price_paise ASC LIMIT 1) AS flash_price_paise
         FROM cart_items ci
         JOIN products p ON p.id = ci.product_id
         JOIN sellers s ON s.id = p.seller_id
         LEFT JOIN product_variants v ON v.id = ci.variant_id
         WHERE ci.cart_id = ?`
      )
      .all(cart.id);

    if (cartRows.length === 0) throw new AppError(400, 'Your cart is empty.');

    // Group by seller and validate stock + active state server-side
    const groups = new Map();
    const sellerSubtotals = {};
    let subtotalPaise = 0;

    for (const r of cartRows) {
      if (r.approval_status !== 'APPROVED' || r.product_status !== 'ACTIVE' || r.verification_status !== 'APPROVED' || r.account_status !== 'ACTIVE') {
        throw new AppError(400, `${r.name} is no longer available for purchase.`);
      }
      const stockAvail = r.variant_id ? (r.variant_stock ?? r.stock_quantity) : r.stock_quantity;
      if (stockAvail < r.quantity) {
        throw new AppError(400, `Insufficient stock for ${r.name}. Available: ${stockAvail}.`);
      }

      const basePrice = r.flash_price_paise ?? (r.discount_price_paise !== null && r.discount_price_paise < r.price_paise ? r.discount_price_paise : r.price_paise);
      const unitPricePaise = Math.max(0, basePrice + (r.price_paise_delta || 0));
      const lineTotalPaise = unitPricePaise * r.quantity;
      subtotalPaise += lineTotalPaise;
      sellerSubtotals[r.seller_id] = (sellerSubtotals[r.seller_id] || 0) + lineTotalPaise;

      if (!groups.has(r.seller_id)) {
        groups.set(r.seller_id, {
          sellerId: r.seller_id,
          sellerUserId: r.seller_user_id,
          firmName: r.firm_name,
          commissionPercent: r.commission_percent,
          items: [],
          grossPaise: 0,
        });
      }
      const grp = groups.get(r.seller_id);
      grp.items.push({ ...r, unitPricePaise, lineTotalPaise });
      grp.grossPaise += lineTotalPaise;
    }

    // Coupon validation
    const { coupon, discountPaise } = validateAndCalculateCoupon(b.coupon_code, userId, subtotalPaise, sellerSubtotals);

    // Reward points validation
    let pointsRedeemed = 0;
    let rewardDiscountPaise = 0;
    if (b.redeem_points > 0) {
      const acct = db.prepare(`SELECT * FROM rewards_accounts WHERE user_id = ?`).get(userId);
      const minPts = getNumericSetting('min_redeem_points', 50);
      const ptVal = getNumericSetting('point_value_paise', 100);
      const maxPct = getNumericSetting('max_redeem_percent', 20);
      if (!acct || acct.points_balance < b.redeem_points) {
        throw new AppError(400, 'Insufficient reward points balance.');
      }
      if (b.redeem_points < minPts) {
        throw new AppError(400, `Minimum redemption is ${minPts} points.`);
      }
      const maxAllowedPaise = Math.round((subtotalPaise - discountPaise) * (maxPct / 100));
      rewardDiscountPaise = Math.min(b.redeem_points * ptVal, maxAllowedPaise);
      pointsRedeemed = Math.floor(rewardDiscountPaise / ptVal);
      rewardDiscountPaise = pointsRedeemed * ptVal;
    }

    const freeThreshold = getNumericSetting('free_shipping_threshold_paise', 249900);
    const flatShipping = getNumericSetting('flat_shipping_fee_paise', 9900);
    const taxPercent = getNumericSetting('tax_percent', 12);
    const taxable = Math.max(0, subtotalPaise - discountPaise - rewardDiscountPaise);
    const shippingFeePaise = taxable >= freeThreshold ? 0 : flatShipping;
    const taxPaise = Math.round(taxable * (taxPercent / 100));
    const totalPaise = taxable + shippingFeePaise + taxPaise;

    const orderNumber = generateCode('BGL');
    const isPrepaidSimulated = b.payment_method === 'UPI_TEST';
    const paymentStatus = isPrepaidSimulated ? 'PAID' : 'PENDING';
    const initialStatus = isPrepaidSimulated ? 'CONFIRMED' : 'PENDING';

    const oInfo = db
      .prepare(
        `INSERT INTO orders (order_number, customer_id, customer_name, customer_mobile, shipping_address, shipping_city, shipping_state, shipping_pin_code, order_notes, subtotal_paise, discount_paise, reward_discount_paise, shipping_fee_paise, tax_paise, total_paise, coupon_code, points_redeemed, payment_method, payment_status, overall_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        orderNumber, userId, b.customer_name, b.customer_mobile, b.shipping_address,
        b.shipping_city, b.shipping_state, b.shipping_pin_code, b.order_notes,
        subtotalPaise, discountPaise, rewardDiscountPaise, shippingFeePaise, taxPaise, totalPaise,
        coupon ? coupon.code : null, pointsRedeemed, b.payment_method, paymentStatus, initialStatus
      );
    const newOrderId = Number(oInfo.lastInsertRowid);

    // Create per-seller suborders & immutable snapshots, decrement stock atomically
    let idx = 1;
    for (const grp of groups.values()) {
      const commPaise = Math.round(grp.grossPaise * (grp.commissionPercent / 100));
      const netPaise = grp.grossPaise - commPaise;
      const subNumber = `${orderNumber}-S${idx++}`;
      const subInfo = db
        .prepare(
          `INSERT INTO seller_orders (order_id, suborder_number, seller_id, gross_paise, commission_percent, commission_paise, net_earning_paise, status, estimated_delivery)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '4–6 business days')`
        )
        .run(newOrderId, subNumber, grp.sellerId, grp.grossPaise, grp.commissionPercent, commPaise, netPaise, initialStatus);
      const sellerOrderId = Number(subInfo.lastInsertRowid);

      for (const item of grp.items) {
        db.prepare(
          `INSERT INTO order_items (order_id, seller_order_id, product_id, seller_id, variant_label, product_name, product_sku, product_brand, product_image, unit_price_paise, quantity, line_total_paise)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          newOrderId, sellerOrderId, item.product_id, grp.sellerId,
          item.variant_name || '', item.name, item.sku, item.brand, item.primary_image || '',
          item.unitPricePaise, item.quantity, item.lineTotalPaise
        );

        // Atomic stock update guarding against negative stock
        const upd = db
          .prepare(`UPDATE products SET stock_quantity = stock_quantity - ?, sold_count = sold_count + ?, updated_at = datetime('now') WHERE id = ? AND stock_quantity >= ?`)
          .run(item.quantity, item.quantity, item.product_id, item.quantity);
        if (upd.changes === 0) {
          throw new AppError(409, `Stock changed for ${item.name}. Please update your cart.`);
        }
        if (item.variant_id) {
          db.prepare(`UPDATE product_variants SET stock_quantity = MAX(0, stock_quantity - ?) WHERE id = ?`).run(item.quantity, item.variant_id);
        }

        db.prepare(
          `INSERT INTO inventory_transactions (product_id, seller_id, change_qty, previous_qty, new_qty, reason, reference_id, created_by)
           VALUES (?, ?, ?, ?, ?, 'ORDER_PLACED', ?, ?)`
        ).run(item.product_id, grp.sellerId, -item.quantity, item.stock_quantity, item.stock_quantity - item.quantity, subNumber, userId);
      }

      db.prepare(
        `INSERT INTO order_status_history (order_id, seller_order_id, previous_status, new_status, changed_by, changed_by_role, notes)
         VALUES (?, ?, '', ?, ?, 'CUSTOMER', 'Order placed')`
      ).run(newOrderId, sellerOrderId, initialStatus, userId);

      if (paymentStatus === 'PAID') {
        appendLedgerEntry(grp.sellerId, sellerOrderId, null, 'SALE_CREDIT', grp.grossPaise, `Gross sale for ${subNumber}`);
        appendLedgerEntry(grp.sellerId, sellerOrderId, null, 'COMMISSION_DEBIT', -commPaise, `Platform commission (${grp.commissionPercent}%) for ${subNumber}`);
      }

      createNotification({
        userId: grp.sellerUserId,
        type: 'ORDER',
        title: 'New Order Received',
        message: `Suborder ${subNumber} has been placed for ${grp.firmName}.`,
        link: '/seller/orders',
      });
    }

    // Record payment record
    db.prepare(
      `INSERT INTO payments (order_id, provider, transaction_ref, amount_paise, status, paid_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      newOrderId,
      b.payment_method,
      generateCode('TXN'),
      totalPaise,
      paymentStatus,
      paymentStatus === 'PAID' ? new Date().toISOString() : null
    );

    if (coupon) {
      db.prepare(`UPDATE coupons SET used_count = used_count + 1 WHERE id = ?`).run(coupon.id);
      db.prepare(`INSERT INTO coupon_usage (coupon_id, user_id, order_id, discount_paise) VALUES (?, ?, ?, ?)`).run(
        coupon.id, userId, newOrderId, discountPaise
      );
    }

    if (pointsRedeemed > 0) {
      db.prepare(`UPDATE rewards_accounts SET points_balance = points_balance - ?, updated_at = datetime('now') WHERE user_id = ?`).run(pointsRedeemed, userId);
      db.prepare(
        `INSERT INTO rewards_transactions (user_id, points_delta, type, reference_id, description)
         VALUES (?, ?, 'REDEEM', ?, ?)`
      ).run(userId, -pointsRedeemed, orderNumber, `Redeemed on order ${orderNumber}`);
    }

    // Clear cart
    db.prepare(`DELETE FROM cart_items WHERE cart_id = ?`).run(cart.id);

    createNotification({
      userId,
      type: 'ORDER',
      title: 'Order Placed',
      message: `Your order ${orderNumber} is confirmed. Track progress anytime in your dashboard.`,
      link: `/customer/orders`,
    });

    return newOrderId;
  })();

  const order = hydrateOrder(db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId));
  sendSuccess(res, order, 'Order placed successfully.', 201);
}));

// Customer's own orders
router.get('/my', requireAuth, asyncHandler(async (req, res) => {
  const rows = db.prepare(`SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC`).all(req.user.id);
  sendSuccess(res, rows.map(hydrateOrder), 'Orders loaded');
}));

// Seller's own suborders
router.get('/seller/mine', requireAuth, requireRole('SELLER'), requireSellerProfile, asyncHandler(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT so.*, o.order_number, o.customer_name, o.customer_mobile, o.shipping_address,
        o.shipping_city, o.shipping_state, o.shipping_pin_code, o.payment_method, o.payment_status, o.order_notes
       FROM seller_orders so
       JOIN orders o ON o.id = so.order_id
       WHERE so.seller_id = ?
       ORDER BY so.id DESC`
    )
    .all(req.user.seller_id)
    .map((so) => ({
      ...so,
      items: db.prepare(`SELECT * FROM order_items WHERE seller_order_id = ? ORDER BY id ASC`).all(so.id),
      history: db.prepare(`SELECT * FROM order_status_history WHERE seller_order_id = ? ORDER BY id ASC`).all(so.id),
    }));
  sendSuccess(res, rows, 'Seller orders loaded');
}));

// Track order by order number (strict owner, seller involved, or Super Admin)
router.get('/track/:orderNumber', requireAuth, asyncHandler(async (req, res) => {
  const order = db.prepare(`SELECT * FROM orders WHERE order_number = ?`).get(req.params.orderNumber.toUpperCase());
  if (!order) throw new AppError(404, 'Order not found.');
  const hydrated = hydrateOrder(order);
  const allowed =
    req.user.role === 'SUPER_ADMIN' ||
    order.customer_id === req.user.id ||
    (req.user.role === 'SELLER' && hydrated.suborders.some((s) => s.seller_id === req.user.seller_id));
  if (!allowed) throw new AppError(403, 'You do not have access to this order.');
  sendSuccess(res, hydrated, 'Tracking details loaded');
}));

// Single order details (strict ownership)
router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(Number(req.params.id));
  if (!order) throw new AppError(404, 'Order not found.');
  const hydrated = hydrateOrder(order);
  const allowed =
    req.user.role === 'SUPER_ADMIN' ||
    order.customer_id === req.user.id ||
    (req.user.role === 'SELLER' && hydrated.suborders.some((s) => s.seller_id === req.user.seller_id));
  if (!allowed) throw new AppError(403, 'You do not have access to this order.');
  sendSuccess(res, hydrated, 'Order details loaded');
}));

// Customer cancel eligible order
router.post('/:id/cancel', requireAuth, validate(z.object({ reason: z.string().trim().max(300).optional().default('Cancelled by customer') })), asyncHandler(async (req, res) => {
  const orderId = Number(req.params.id);
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
  if (!order) throw new AppError(404, 'Order not found.');
  if (order.customer_id !== req.user.id && req.user.role !== 'SUPER_ADMIN') {
    throw new AppError(403, 'You cannot cancel another customer’s order.');
  }

  db.transaction(() => {
    const subs = db.prepare(`SELECT * FROM seller_orders WHERE order_id = ?`).all(orderId);
    const eligible = subs.every((s) => ['PENDING', 'CONFIRMED', 'PROCESSING'].includes(s.status));
    if (!eligible) {
      throw new AppError(400, 'Orders that have already been packed or shipped cannot be cancelled.');
    }

    for (const sub of subs) {
      db.prepare(`UPDATE seller_orders SET status = 'CANCELLED', rejection_reason = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.reason, sub.id);
      const items = db.prepare(`SELECT * FROM order_items WHERE seller_order_id = ?`).all(sub.id);
      for (const it of items) {
        const prod = db.prepare(`SELECT stock_quantity FROM products WHERE id = ?`).get(it.product_id);
        db.prepare(`UPDATE products SET stock_quantity = stock_quantity + ?, sold_count = MAX(0, sold_count - ?) WHERE id = ?`).run(it.quantity, it.quantity, it.product_id);
        db.prepare(
          `INSERT INTO inventory_transactions (product_id, seller_id, change_qty, previous_qty, new_qty, reason, reference_id, created_by)
           VALUES (?, ?, ?, ?, ?, 'ORDER_CANCELLED', ?, ?)`
        ).run(it.product_id, sub.seller_id, it.quantity, prod.stock_quantity, prod.stock_quantity + it.quantity, sub.suborder_number, req.user.id);
      }
      db.prepare(
        `INSERT INTO order_status_history (order_id, seller_order_id, previous_status, new_status, changed_by, changed_by_role, notes)
         VALUES (?, ?, ?, 'CANCELLED', ?, ?, ?)`
      ).run(orderId, sub.id, sub.status, req.user.id, req.user.role, req.body.reason);

      if (order.payment_status === 'PAID') {
        appendLedgerEntry(sub.seller_id, sub.id, null, 'REFUND_DEBIT', -sub.net_earning_paise, `Refund reversal for cancelled ${sub.suborder_number}`);
      }
    }

    db.prepare(`UPDATE orders SET overall_status = 'CANCELLED', payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUNDED' ELSE payment_status END, updated_at = datetime('now') WHERE id = ?`).run(orderId);
  })();

  sendSuccess(res, hydrateOrder(db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId)), 'Order cancelled and stock restored.');
}));

// Seller updates suborder fulfillment status (validated state machine!)
router.patch('/seller/:suborderId/status', requireAuth, requireRole('SELLER', 'SUPER_ADMIN'), validate(z.object({
  status: z.enum(['CONFIRMED', 'PROCESSING', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'REJECTED', 'RETURN_APPROVED', 'RETURNED', 'REFUNDED']),
  delivery_partner: z.string().trim().max(120).optional(),
  tracking_id: z.string().trim().max(120).optional(),
  estimated_delivery: z.string().trim().max(80).optional(),
  rejection_reason: z.string().trim().max(300).optional(),
  internal_notes: z.string().trim().max(400).optional(),
})), asyncHandler(async (req, res) => {
  const subId = Number(req.params.suborderId);
  const sub = db.prepare(`SELECT so.*, o.customer_id, o.order_number, o.payment_status, o.payment_method FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = ?`).get(subId);
  if (!sub) throw new AppError(404, 'Seller suborder not found.');
  if (req.user.role === 'SELLER' && sub.seller_id !== req.user.seller_id) {
    throw new AppError(403, 'You can only manage your own suborders.');
  }
  const b = req.body;
  if (!canTransitionOrderStatus(sub.status, b.status)) {
    throw new AppError(400, `Cannot transition order from ${sub.status} to ${b.status}.`);
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE seller_orders
       SET status = ?,
           delivery_partner = COALESCE(?, delivery_partner),
           tracking_id = COALESCE(?, tracking_id),
           estimated_delivery = COALESCE(?, estimated_delivery),
           rejection_reason = COALESCE(?, rejection_reason),
           internal_notes = COALESCE(?, internal_notes),
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(b.status, b.delivery_partner ?? null, b.tracking_id ?? null, b.estimated_delivery ?? null, b.rejection_reason ?? null, b.internal_notes ?? null, subId);

    db.prepare(
      `INSERT INTO order_status_history (order_id, seller_order_id, previous_status, new_status, changed_by, changed_by_role, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(sub.order_id, subId, sub.status, b.status, req.user.id, req.user.role, b.rejection_reason || b.internal_notes || `Updated to ${b.status}`);

    // Restore stock on rejection or refund/return completion
    if (['REJECTED', 'RETURNED'].includes(b.status)) {
      const items = db.prepare(`SELECT * FROM order_items WHERE seller_order_id = ?`).all(subId);
      for (const it of items) {
        const prod = db.prepare(`SELECT stock_quantity FROM products WHERE id = ?`).get(it.product_id);
        db.prepare(`UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?`).run(it.quantity, it.product_id);
        db.prepare(
          `INSERT INTO inventory_transactions (product_id, seller_id, change_qty, previous_qty, new_qty, reason, reference_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(it.product_id, sub.seller_id, it.quantity, prod.stock_quantity, prod.stock_quantity + it.quantity, b.status, sub.suborder_number, req.user.id);
      }
    }

    // COD settlement & Reward points on DELIVERED
    if (b.status === 'DELIVERED') {
      if (sub.payment_method === 'COD' && sub.payment_status !== 'PAID') {
        db.prepare(`UPDATE orders SET payment_status = 'PAID', updated_at = datetime('now') WHERE id = ?`).run(sub.order_id);
        db.prepare(`UPDATE payments SET status = 'PAID', paid_at = datetime('now') WHERE order_id = ?`).run(sub.order_id);
        appendLedgerEntry(sub.seller_id, subId, null, 'SALE_CREDIT', sub.gross_paise, `COD collected for ${sub.suborder_number}`);
        appendLedgerEntry(sub.seller_id, subId, null, 'COMMISSION_DEBIT', -sub.commission_paise, `Platform commission (${sub.commission_percent}%) for ${sub.suborder_number}`);
      }

      // Award purchase loyalty points once per suborder
      const dupReward = db.prepare(`SELECT id FROM rewards_transactions WHERE type = 'PURCHASE' AND reference_id = ?`).get(sub.suborder_number);
      if (!dupReward) {
        const ptsPer100 = getNumericSetting('points_per_100_inr', 2);
        const pts = Math.max(5, Math.floor((sub.gross_paise / 10000) * ptsPer100));
        db.prepare(
          `INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier)
           VALUES (?, ?, ?, 'BRONZE')
           ON CONFLICT(user_id) DO UPDATE SET points_balance = points_balance + ?, lifetime_earned = lifetime_earned + ?, updated_at = datetime('now')`
        ).run(sub.customer_id, pts, pts, pts, pts);
        const acct = db.prepare(`SELECT lifetime_earned FROM rewards_accounts WHERE user_id = ?`).get(sub.customer_id);
        db.prepare(`UPDATE rewards_accounts SET tier = ? WHERE user_id = ?`).run(computeTier(acct.lifetime_earned), sub.customer_id);
        db.prepare(
          `INSERT INTO rewards_transactions (user_id, points_delta, type, reference_id, description)
           VALUES (?, ?, 'PURCHASE', ?, ?)`
        ).run(sub.customer_id, pts, sub.suborder_number, `Earned on delivered order ${sub.suborder_number}`);
      }
    }

    recomputeParentStatus(sub.order_id);

    createNotification({
      userId: sub.customer_id,
      type: 'ORDER',
      title: `Order ${b.status.replace(/_/g, ' ')}`,
      message: `Suborder ${sub.suborder_number} is now ${b.status.replace(/_/g, ' ')}.${b.tracking_id ? ` Tracking: ${b.tracking_id}` : ''}`,
      link: '/customer/orders',
    });
  })();

  sendSuccess(res, hydrateOrder(db.prepare(`SELECT * FROM orders WHERE id = ?`).get(sub.order_id)), 'Order status updated.');
}));

export default router;
