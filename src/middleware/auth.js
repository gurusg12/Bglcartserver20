import jwt from 'jsonwebtoken';
import { db } from '../database/connection.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

export function signAuthToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn }
  );
}

export function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, source: 'header' };
  }
  const cookieToken = req.cookies?.bgl_token;
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), source: 'cookie' };
  }
  return { token: null, source: null };
}

export function loadUserById(userId) {
  const row = db
    .prepare(
      `SELECT
        u.id, u.full_name, u.username, u.mobile, u.email, u.role, u.status,
        u.avatar_url, u.referral_code, u.created_at,
        s.id AS seller_id, s.firm_name, s.store_slug, s.verification_status,
        s.account_status AS seller_account_status, s.commission_percent
      FROM users u
      LEFT JOIN sellers s ON s.user_id = u.id
      WHERE u.id = ?`
    )
    .get(userId);
  if (!row) return null;
  return row;
}

export function optionalAuth(req, _res, next) {
  const { token, source } = extractToken(req);
  if (!token) return next();
  try {
    const decoded = jwt.verify(token, env.jwtSecret);
    const user = loadUserById(Number(decoded.sub));
    if (user && user.status === 'ACTIVE') {
      req.user = user;
      req.authSource = source;
    }
  } catch {
    // Ignore expired/invalid token on optional auth routes
  }
  next();
}

export function requireAuth(req, _res, next) {
  const { token, source } = extractToken(req);
  if (!token) {
    return next(new AppError(401, 'Authentication required. Please sign in.'));
  }

  // CSRF defense for cookie-authenticated state-changing requests
  if (source === 'cookie' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const requestedWith = req.headers['x-requested-with'];
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    let originOk = false;
    if (origin && host) {
      try {
        originOk = new URL(origin).host === host;
      } catch {
        originOk = false;
      }
    }
    if (!originOk && !requestedWith) {
      return next(new AppError(403, 'Request verification failed.'));
    }
  }

  try {
    const decoded = jwt.verify(token, env.jwtSecret);
    const user = loadUserById(Number(decoded.sub));
    if (!user) {
      return next(new AppError(401, 'Account not found.'));
    }
    if (user.status !== 'ACTIVE') {
      return next(new AppError(403, 'Your account has been suspended. Please contact support.'));
    }
    req.user = user;
    req.authSource = source;
    next();
  } catch {
    return next(new AppError(401, 'Session expired or invalid. Please sign in again.'));
  }
}

export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'Authentication required.'));
    }
    if (!roles.includes(req.user.role)) {
      return next(new AppError(403, 'You do not have permission to access this resource.'));
    }
    next();
  };
}

export function requireSellerProfile(req, _res, next) {
  if (!req.user || req.user.role !== 'SELLER' || !req.user.seller_id) {
    return next(new AppError(403, 'Seller account required.'));
  }
  if (req.user.seller_account_status === 'SUSPENDED') {
    return next(new AppError(403, 'Your seller storefront is currently suspended.'));
  }
  next();
}
