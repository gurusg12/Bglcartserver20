import { Router } from 'express';
import { asyncHandler } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { findProductByIdOrSlug } from '../products/product.repository.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  const raw = String(req.query.ids || '').trim();
  if (!raw) return sendSuccess(res, [], 'Comparison products');
  const ids = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 4);
  const products = ids
    .map((id) => findProductByIdOrSlug(id))
    .filter((p) => p && p.approval_status === 'APPROVED' && p.status === 'ACTIVE');
  sendSuccess(res, products, 'Comparison products loaded');
}));

export default router;
