import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { isBcryptHash } from '../utils/helpers.js';

const dbExistedBeforeBoot = fs.existsSync(env.databasePath);
const dbDir = path.dirname(env.databasePath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

export const db = new Database(env.databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

export const dbState = {
  existedBeforeBoot: dbExistedBeforeBoot,
  path: env.databasePath,
  adminStatus: 'unchecked',
  adminId: null,
  adminUsername: null,
};

export function inspectAndPreserveSuperAdmin() {
  const hasUsersTable = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
    .get();

  if (!hasUsersTable) {
    dbState.adminStatus = 'missing_db_needs_setup';
    return dbState;
  }

  const columns = db.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name);
  const roleCol = columns.includes('role') ? 'role' : null;
  const userCol = columns.includes('username') ? 'username' : null;

  let admin = null;
  if (roleCol) {
    admin = db.prepare(`SELECT * FROM users WHERE UPPER(role) = 'SUPER_ADMIN' ORDER BY id ASC LIMIT 1`).get();
  }
  if (!admin && userCol) {
    admin = db.prepare(`SELECT * FROM users WHERE LOWER(username) = 'admin' LIMIT 1`).get();
  }

  if (!admin) {
    dbState.adminStatus = dbExistedBeforeBoot ? 'missing_admin_record' : 'missing_db_needs_setup';
    return dbState;
  }

  dbState.adminId = admin.id;
  dbState.adminUsername = admin.username || 'admin';

  const passField = columns.includes('password_hash')
    ? 'password_hash'
    : columns.includes('password')
      ? 'password'
      : null;

  if (passField && admin[passField] && !isBcryptHash(admin[passField])) {
    // One-time controlled migration from plaintext password to bcrypt hash without altering credentials or ID
    const hashed = bcrypt.hashSync(String(admin[passField]), env.bcryptRounds);
    db.prepare(`UPDATE users SET ${passField} = ? WHERE id = ?`).run(hashed, admin.id);
    dbState.adminStatus = 'migrated_plaintext_to_bcrypt';
  } else {
    dbState.adminStatus = 'preserved';
  }

  return dbState;
}
