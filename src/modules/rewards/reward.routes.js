import { Router } from 'express';
import { db } from '../../database/connection.js';
import { asyncHandler } from '../../utils/errors.js';
import { sendSuccess, computeTier } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { getNumericSetting } from '../../services/settings.service.js';

const router = Router();

router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  let account = db.prepare(`SELECT * FROM rewards_accounts WHERE user_id = ?`).get(req.user.id);
  if (!account) {
    db.prepare(`INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier) VALUES (?, 0, 0, 'BRONZE')`).run(req.user.id);
    account = db.prepare(`SELECT * FROM rewards_accounts WHERE user_id = ?`).get(req.user.id);
  }
  const tier = computeTier(account.lifetime_earned);
  if (tier !== account.tier) {
    db.prepare(`UPDATE rewards_accounts SET tier = ? WHERE user_id = ?`).run(tier, req.user.id);
    account.tier = tier;
  }

  const transactions = db
    .prepare(`SELECT * FROM rewards_transactions WHERE user_id = ? ORDER BY id DESC LIMIT 50`)
    .all(req.user.id);
  const referrals = db
    .prepare(
      `SELECT r.*, u.full_name AS referred_name
       FROM referrals r
       JOIN users u ON u.id = r.referred_user_id
       WHERE r.referrer_id = ?
       ORDER BY r.id DESC`
    )
    .all(req.user.id);

  sendSuccess(res, {
    account,
    referral_code: req.user.referral_code,
    point_value_paise: getNumericSetting('point_value_paise', 100),
    min_redeem_points: getNumericSetting('min_redeem_points', 50),
    max_redeem_percent: getNumericSetting('max_redeem_percent', 20),
    referral_bonus_points: getNumericSetting('referral_bonus_points', 250),
    transactions,
    referrals,
  }, 'Rewards loaded');
}));

export default router;
