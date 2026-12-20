import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const SERVER_ROOT = path.resolve(__dirname, '..', '..');
export const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');

dotenv.config({ path: path.join(SERVER_ROOT, '.env') });
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

const runtimeJwtSecret = crypto.randomBytes(48).toString('hex');
const runtimeCookieSecret = crypto.randomBytes(32).toString('hex');

export function resolveSafeDatabasePath() {
  const configured = process.env.DATABASE_PATH?.trim();
  const defaultPath = path.join(SERVER_ROOT, 'database', 'bglcart.sqlite');
  if (!configured) return defaultPath;
  const resolved = path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(SERVER_ROOT, configured);
  const dbDir = path.join(SERVER_ROOT, 'database');
  if (!resolved.startsWith(dbDir + path.sep) && !resolved.startsWith(SERVER_ROOT + path.sep)) {
    return defaultPath;
  }
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }
  return resolved;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT || 3000),
  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',
  jwtSecret: process.env.JWT_SECRET?.trim() || runtimeJwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN?.trim() || '1d',
  cookieSecret: process.env.COOKIE_SECRET?.trim() || runtimeCookieSecret,
  databasePath: resolveSafeDatabasePath(),
  bcryptRounds: Math.min(14, Math.max(10, Number(process.env.BCRYPT_ROUNDS || 12))),
  aiApiKey: process.env.AI_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim() || '',
  razorpayKeyId: process.env.RAZORPAY_KEY_ID?.trim() || '',
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET?.trim() || '',
  adminPasswordOverride: process.env.ADMIN_PASSWORD?.trim() || '',
  uploadsDir: path.join(SERVER_ROOT, 'uploads'),
  clientDistDir: path.join(PROJECT_ROOT, 'client', 'dist'),
  clientRootDir: path.join(PROJECT_ROOT, 'client'),
};
