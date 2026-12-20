import { Router } from 'express';
import { db } from '../database/connection.js';
import { sendSuccess } from '../utils/helpers.js';
import { getAllSettings } from '../services/settings.service.js';
import authRoutes from '../modules/auth/auth.routes.js';
import categoryRoutes from '../modules/categories/category.routes.js';
import productRoutes from '../modules/products/product.routes.js';
import sellerRoutes from '../modules/sellers/seller.routes.js';
import cartRoutes from '../modules/cart/cart.routes.js';
import wishlistRoutes from '../modules/wishlist/wishlist.routes.js';
import orderRoutes from '../modules/orders/order.routes.js';
import paymentRoutes from '../modules/payments/payment.routes.js';
import reviewRoutes from '../modules/reviews/review.routes.js';
import couponRoutes from '../modules/coupons/coupon.routes.js';
import notificationRoutes from '../modules/notifications/notification.routes.js';
import rewardRoutes from '../modules/rewards/reward.routes.js';
import supportRoutes from '../modules/support/support.routes.js';
import comparisonRoutes from '../modules/comparisons/comparison.routes.js';
import assistantRoutes from '../modules/assistant/assistant.routes.js';
import adminRoutes from '../modules/admin/admin.routes.js';
import userRoutes from '../modules/users/user.routes.js';

const router = Router();

router.get('/health', (_req, res) => {
  sendSuccess(res, { status: 'healthy', service: 'BGLCart API v1' }, 'OK');
});

router.get('/settings/public', (_req, res) => {
  const s = getAllSettings();
  const banners = db.prepare(`SELECT * FROM banners WHERE is_active = 1 ORDER BY display_order ASC`).all();
  sendSuccess(res, {
    platform_name: s.platform_name || 'BGLCart',
    tagline: s.tagline || 'THE FUTURE OF SHOPPING.',
    flat_shipping_fee_paise: Number(s.flat_shipping_fee_paise || 9900),
    free_shipping_threshold_paise: Number(s.free_shipping_threshold_paise || 249900),
    tax_percent: Number(s.tax_percent || 12),
    return_policy: s.return_policy || '',
    banners,
  }, 'Public settings loaded');
});

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/categories', categoryRoutes);
router.use('/products', productRoutes);
router.use('/sellers', sellerRoutes);
router.use('/cart', cartRoutes);
router.use('/wishlist', wishlistRoutes);
router.use('/orders', orderRoutes);
router.use('/payments', paymentRoutes);
router.use('/reviews', reviewRoutes);
router.use('/coupons', couponRoutes);
router.use('/notifications', notificationRoutes);
router.use('/rewards', rewardRoutes);
router.use('/support', supportRoutes);
router.use('/compare', comparisonRoutes);
router.use('/assistant', assistantRoutes);
router.use('/admin', adminRoutes);

export default router;
