import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { db, dbState, inspectAndPreserveSuperAdmin } from '../../database/connection.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { slugify, isBcryptHash } from '../../utils/helpers.js';
import { signAuthToken, loadUserById } from '../../middleware/auth.js';
import { createNotification } from '../../services/notification.service.js';
import { getNumericSetting } from '../../services/settings.service.js';
import { logAdminActivity } from '../../services/audit.service.js';

function genReferralCode(prefix) {
  return `BGL${slugify(prefix).replace(/-/g, '').toUpperCase().slice(0, 4)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

export function getAuthStatus() {
  const state = inspectAndPreserveSuperAdmin();
  const adminRow = db.prepare(`SELECT id, username FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1`).get();
  return {
    databaseExistedBeforeBoot: dbState.existedBeforeBoot,
    adminExists: Boolean(adminRow),
    adminStatus: state.adminStatus,
    needsAdminSetup: !adminRow && !env.adminPasswordOverride,
    envOverrideActive: Boolean(env.adminPasswordOverride),
    aiAssistantEnabled: Boolean(env.aiApiKey),
    razorpayConfigured: Boolean(env.razorpayKeyId && env.razorpayKeySecret),
  };
}

export function setupInitialSuperAdmin(data) {
  const existing = db.prepare(`SELECT id FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1`).get();
  if (existing) {
    throw new AppError(409, 'A Super Admin account already exists and cannot be overwritten.');
  }
  if (env.adminPasswordOverride) {
    throw new AppError(403, 'Super Admin password is managed via server environment configuration.');
  }
  const hash = bcrypt.hashSync(data.password, env.bcryptRounds);
  const tx = db.transaction(() => {
    const stillExists = db.prepare(`SELECT id FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1`).get();
    if (stillExists) {
      throw new AppError(409, 'A Super Admin account already exists.');
    }
    const info = db
      .prepare(
        `INSERT INTO users (full_name, username, password_hash, role, status, referral_code)
         VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', ?)`
      )
      .run(data.full_name, data.username, hash, genReferralCode('ADM'));
    const userId = Number(info.lastInsertRowid);
    logAdminActivity({
      adminId: userId,
      action: 'ADMIN_ACCOUNT_INITIALIZED',
      entityType: 'users',
      entityId: userId,
      details: `Initial Super Admin claimed with login ID: ${data.username}`,
    });
    return userId;
  });

  const userId = tx();
  inspectAndPreserveSuperAdmin();
  const user = loadUserById(userId);
  const token = signAuthToken(user);
  return { user, token };
}

export function registerCustomer(data) {
  const existingMobile = db.prepare(`SELECT id FROM users WHERE mobile = ?`).get(data.mobile);
  if (existingMobile) {
    throw new AppError(409, 'An account with this mobile number already exists.');
  }
  if (data.email) {
    const existingEmail = db.prepare(`SELECT id FROM users WHERE LOWER(email) = LOWER(?)`).get(data.email);
    if (existingEmail) {
      throw new AppError(409, 'An account with this email address already exists.');
    }
  }

  let referrer = null;
  if (data.referral_code) {
    referrer = db
      .prepare(`SELECT id FROM users WHERE UPPER(referral_code) = UPPER(?)`)
      .get(data.referral_code);
  }

  const passwordHash = bcrypt.hashSync(data.password, env.bcryptRounds);
  const referralBonus = getNumericSetting('referral_bonus_points', 250);

  const userId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO users (full_name, username, mobile, email, password_hash, role, status, referral_code, referred_by)
         VALUES (?, ?, ?, ?, ?, 'CUSTOMER', 'ACTIVE', ?, ?)`
      )
      .run(
        data.full_name,
        `c_${data.mobile}`,
        data.mobile,
        data.email || null,
        passwordHash,
        genReferralCode(data.full_name),
        referrer ? referrer.id : null
      );
    const id = Number(info.lastInsertRowid);

    db.prepare(
      `INSERT INTO user_addresses (user_id, full_name, mobile, address_line, city, state, pin_code, label, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Home', 1)`
    ).run(id, data.full_name, data.mobile, data.address_line, data.city, data.state, data.pin_code);

    db.prepare(`INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier) VALUES (?, 0, 0, 'BRONZE')`).run(id);
    db.prepare(`INSERT INTO carts (user_id) VALUES (?)`).run(id);
    db.prepare(`INSERT INTO wishlists (user_id) VALUES (?)`).run(id);

    if (referrer && referrer.id !== id) {
      db.prepare(
        `INSERT INTO referrals (referrer_id, referred_user_id, referral_code, reward_points, status)
         VALUES (?, ?, ?, ?, 'CREDITED')`
      ).run(referrer.id, id, data.referral_code.toUpperCase(), referralBonus);

      db.prepare(
        `UPDATE rewards_accounts
         SET points_balance = points_balance + ?, lifetime_earned = lifetime_earned + ?, updated_at = datetime('now')
         WHERE user_id = ?`
      ).run(referralBonus, referralBonus, referrer.id);

      db.prepare(
        `INSERT INTO rewards_transactions (user_id, points_delta, type, reference_id, description)
         VALUES (?, ?, 'REFERRAL', ?, ?)`
      ).run(referrer.id, referralBonus, `REF-${id}`, `Referral reward for inviting ${data.full_name}`);

      createNotification({
        userId: referrer.id,
        type: 'REWARDS',
        title: 'Referral Points Credited',
        message: `You earned ${referralBonus} BGLCart reward points from ${data.full_name}'s signup.`,
        link: '/customer/rewards',
      });
    }

    createNotification({
      userId: id,
      type: 'ACCOUNT',
      title: 'Welcome to BGLCart',
      message: 'Your customer account is ready. Explore verified multi-vendor products and earn rewards.',
      link: '/shop',
    });

    return id;
  })();

  const user = loadUserById(userId);
  const token = signAuthToken(user);
  return { user, token };
}

export function applyAsSeller(data) {
  const existingUser = db
    .prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR mobile = ?`)
    .get(data.username, data.mobile);
  if (existingUser) {
    throw new AppError(409, 'Username or mobile number is already registered.');
  }

  let slug = slugify(data.firm_name);
  const existingSlug = db.prepare(`SELECT id FROM sellers WHERE store_slug = ?`).get(slug);
  if (existingSlug) {
    slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
  }

  const passwordHash = bcrypt.hashSync(data.password, env.bcryptRounds);
  const defaultCommission = getNumericSetting('default_commission_percent', 10);

  const userId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO users (full_name, username, mobile, email, password_hash, role, status, referral_code)
         VALUES (?, ?, ?, ?, ?, 'SELLER', 'ACTIVE', ?)`
      )
      .run(data.owner_name, data.username, data.mobile, data.email || null, passwordHash, genReferralCode(data.firm_name));
    const uId = Number(info.lastInsertRowid);

    db.prepare(
      `INSERT INTO sellers (user_id, firm_name, store_slug, owner_name, mobile, email, address, city, state, pin_code, gstin, business_category, business_description, commission_percent, verification_status, account_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'ACTIVE')`
    ).run(
      uId, data.firm_name, slug, data.owner_name, data.mobile, data.email || '',
      data.address, data.city, data.state, data.pin_code, data.gstin || '',
      data.business_category || 'General', data.business_description || '', defaultCommission
    );

    createNotification({
      userId: uId,
      type: 'SELLER',
      title: 'Application Submitted',
      message: `Your storefront "${data.firm_name}" is pending Super Admin verification.`,
      link: '/seller/dashboard',
    });

    return uId;
  })();

  const user = loadUserById(userId);
  const token = signAuthToken(user);
  return { user, token };
}

export function loginUser({ identifier, password, expected_role }) {
  const user = db
    .prepare(
      `SELECT * FROM users
       WHERE LOWER(username) = LOWER(?) OR mobile = ? OR LOWER(email) = LOWER(?)
       LIMIT 1`
    )
    .get(identifier, identifier, identifier);

  if (!user) {
    throw new AppError(401, 'Invalid login credentials.');
  }

  if (expected_role && user.role !== expected_role) {
    throw new AppError(403, `This account is registered as ${user.role}, not ${expected_role}.`);
  }

  if (user.status !== 'ACTIVE') {
    throw new AppError(403, 'This account is suspended. Please contact platform support.');
  }

  let validPassword = false;
  if (user.role === 'SUPER_ADMIN' && env.adminPasswordOverride) {
    const a = Buffer.from(password, 'utf8');
    const b = Buffer.from(env.adminPasswordOverride, 'utf8');
    validPassword = a.length === b.length && crypto.timingSafeEqual(a, b);
  } else if (isBcryptHash(user.password_hash)) {
    validPassword = bcrypt.compareSync(password, user.password_hash);
  } else if (user.password_hash && password === user.password_hash) {
    // One-time safe upgrade if plaintext exists
    const upgraded = bcrypt.hashSync(password, env.bcryptRounds);
    db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(upgraded, user.id);
    validPassword = true;
  }

  if (!validPassword) {
    throw new AppError(401, 'Invalid login credentials.');
  }

  const profile = loadUserById(user.id);
  const token = signAuthToken(profile);
  return { user: profile, token };
}

export function changePassword(userId, currentPassword, newPassword) {
  const row = db.prepare(`SELECT id, password_hash FROM users WHERE id = ?`).get(userId);
  if (!row || !bcrypt.compareSync(currentPassword, row.password_hash)) {
    throw new AppError(400, 'Current password is incorrect.');
  }
  const hash = bcrypt.hashSync(newPassword, env.bcryptRounds);
  db.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(hash, userId);
}

export function updateProfile(userId, data) {
  if (data.email) {
    const dup = db.prepare(`SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?`).get(data.email, userId);
    if (dup) throw new AppError(409, 'Email is already in use.');
  }
  if (data.mobile) {
    const dup = db.prepare(`SELECT id FROM users WHERE mobile = ? AND id != ?`).get(data.mobile, userId);
    if (dup) throw new AppError(409, 'Mobile number is already in use.');
  }
  db.prepare(
    `UPDATE users SET full_name = ?, email = COALESCE(?, email), mobile = COALESCE(?, mobile), updated_at = datetime('now')
     WHERE id = ?`
  ).run(data.full_name, data.email || null, data.mobile || null, userId);
  return loadUserById(userId);
}
