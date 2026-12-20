import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

const ALLOWED_MIME = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/avif', '.avif'],
]);

const ALLOWED_FOLDERS = new Set(['products', 'sellers', 'reviews', 'users']);

export function createImageUploader(folderName) {
  const safeFolder = ALLOWED_FOLDERS.has(folderName) ? folderName : 'products';
  const targetDir = path.join(env.uploadsDir, safeFolder);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      cb(null, targetDir);
    },
    filename(_req, file, cb) {
      const ext = ALLOWED_MIME.get(file.mimetype) || '.jpg';
      const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      cb(null, unique);
    },
  });

  return multer({
    storage,
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: 6,
    },
    fileFilter(_req, file, cb) {
      const extFromMime = ALLOWED_MIME.get(file.mimetype);
      const originalExt = path.extname(file.originalname || '').toLowerCase();
      const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif']);
      if (!extFromMime || (originalExt && !validExts.has(originalExt))) {
        return cb(new AppError(400, 'Only JPG, PNG, WebP, and AVIF image files are allowed.'));
      }
      cb(null, true);
    },
  });
}
