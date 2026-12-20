import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { asyncHandler, AppError } from '../../utils/errors.js';
import { sendSuccess, slugify } from '../../utils/helpers.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { logAdminActivity } from '../../services/audit.service.js';

const router = Router();

const categorySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional().default(''),
  icon_name: z.string().trim().max(40).optional().default('Package'),
  display_order: z.number().int().min(0).max(999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

router.get('/', asyncHandler(async (_req, res) => {
  const rows = db
    .prepare(
      `SELECT c.*,
        (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.approval_status = 'APPROVED' AND p.status = 'ACTIVE') AS product_count
       FROM categories c
       ORDER BY c.display_order ASC, c.name ASC`
    )
    .all();
  sendSuccess(res, rows, 'Categories loaded');
}));

router.post('/', requireAuth, requireRole('SUPER_ADMIN'), validate(categorySchema), asyncHandler(async (req, res) => {
  const { name, description, icon_name, display_order, is_active } = req.body;
  const slug = slugify(name);
  const existing = db.prepare(`SELECT id FROM categories WHERE slug = ? OR LOWER(name) = LOWER(?)`).get(slug, name);
  if (existing) throw new AppError(409, 'Category already exists.');
  const info = db
    .prepare(`INSERT INTO categories (name, slug, description, icon_name, display_order, is_active) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(name, slug, description, icon_name, display_order, is_active ? 1 : 0);
  const created = db.prepare(`SELECT * FROM categories WHERE id = ?`).get(info.lastInsertRowid);
  logAdminActivity({ adminId: req.user.id, action: 'CATEGORY_CREATED', entityType: 'categories', entityId: created.id, details: name });
  sendSuccess(res, created, 'Category created.', 201);
}));

router.put('/:id', requireAuth, requireRole('SUPER_ADMIN'), validate(categorySchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare(`SELECT * FROM categories WHERE id = ?`).get(id);
  if (!existing) throw new AppError(404, 'Category not found.');
  const { name, description, icon_name, display_order, is_active } = req.body;
  db.prepare(
    `UPDATE categories SET name = ?, slug = ?, description = ?, icon_name = ?, display_order = ?, is_active = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(name, slugify(name), description, icon_name, display_order, is_active ? 1 : 0, id);
  const updated = db.prepare(`SELECT * FROM categories WHERE id = ?`).get(id);
  logAdminActivity({ adminId: req.user.id, action: 'CATEGORY_UPDATED', entityType: 'categories', entityId: id, details: name });
  sendSuccess(res, updated, 'Category updated.');
}));

router.delete('/:id', requireAuth, requireRole('SUPER_ADMIN'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const count = db.prepare(`SELECT COUNT(*) AS count FROM products WHERE category_id = ?`).get(id).count;
  if (count > 0) throw new AppError(400, 'Cannot delete a category that has products assigned.');
  db.prepare(`DELETE FROM categories WHERE id = ?`).run(id);
  logAdminActivity({ adminId: req.user.id, action: 'CATEGORY_DELETED', entityType: 'categories', entityId: id, details: '' });
  sendSuccess(res, null, 'Category removed.');
}));

export default router;
