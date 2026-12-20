import crypto from 'crypto';

export function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90);
}

export function toPaise(rupees) {
  const num = Number(rupees);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100);
}

export function fromPaise(paise) {
  const num = Number(paise);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num) / 100;
}

export function formatINR(paise) {
  const amount = fromPaise(paise);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: amount % 1 === 0 ? 0 : 2,
  }).format(amount);
}

export function isSafeUrl(raw) {
  if (!raw) return true;
  const val = String(raw).trim();
  if (!val) return true;
  if (val.startsWith('/')) return !val.startsWith('//');
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function generateCode(prefix, bytes = 3) {
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  return `${prefix}-${d}-${crypto.randomBytes(bytes).toString('hex').toUpperCase()}`;
}

export function safeJsonParse(str, fallback = {}) {
  if (typeof str !== 'string') return str ?? fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function sendSuccess(res, data = null, message = 'OK', statusCode = 200, meta = undefined) {
  const body = { success: true, message, data };
  if (meta !== undefined) body.meta = meta;
  return res.status(statusCode).json(body);
}

export function isBcryptHash(val) {
  return typeof val === 'string' && /^\$2[aby]\$\d{2}\$.{53}$/.test(val);
}

export const ORDER_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'PROCESSING', 'REJECTED', 'CANCELLED'],
  CONFIRMED: ['PROCESSING', 'PACKED', 'CANCELLED', 'REJECTED'],
  PROCESSING: ['PACKED', 'SHIPPED', 'CANCELLED'],
  PACKED: ['SHIPPED', 'OUT_FOR_DELIVERY', 'CANCELLED'],
  SHIPPED: ['OUT_FOR_DELIVERY', 'DELIVERED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'RETURN_REQUESTED'],
  DELIVERED: ['RETURN_REQUESTED'],
  RETURN_REQUESTED: ['RETURN_APPROVED', 'DELIVERED'],
  RETURN_APPROVED: ['RETURNED', 'REFUNDED'],
  RETURNED: ['REFUNDED'],
  REFUNDED: [],
  CANCELLED: ['REFUNDED'],
  REJECTED: ['REFUNDED'],
};

export function canTransitionOrderStatus(fromStatus, toStatus) {
  const allowed = ORDER_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

export function computeTier(totalPointsEarned) {
  if (totalPointsEarned >= 10000) return 'EMERALD';
  if (totalPointsEarned >= 4000) return 'GOLD';
  if (totalPointsEarned >= 1500) return 'SILVER';
  return 'BRONZE';
}
