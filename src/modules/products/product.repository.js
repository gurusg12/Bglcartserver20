import { db } from '../../database/connection.js';
import { safeJsonParse } from '../../utils/helpers.js';

export function mapProductRow(row) {
  if (!row) return null;
  const images = db
    .prepare(`SELECT id, image_url, alt_text, is_primary, display_order FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, display_order ASC, id ASC`)
    .all(row.id);
  const variants = db
    .prepare(`SELECT id, variant_name, color, size, sku_suffix, price_paise_delta, stock_quantity FROM product_variants WHERE product_id = ? ORDER BY id ASC`)
    .all(row.id);
  const flash = db
    .prepare(
      `SELECT fsp.sale_price_paise, fs.title AS flash_title, fs.ends_at
       FROM flash_sale_products fsp
       JOIN flash_sales fs ON fs.id = fsp.flash_sale_id
       WHERE fsp.product_id = ? AND fs.is_active = 1 AND fs.ends_at > datetime('now')
       ORDER BY fsp.sale_price_paise ASC LIMIT 1`
    )
    .get(row.id);

  const effectivePricePaise = flash
    ? flash.sale_price_paise
    : row.discount_price_paise !== null && row.discount_price_paise < row.price_paise
      ? row.discount_price_paise
      : row.price_paise;

  const discountPercent =
    row.price_paise > 0 && effectivePricePaise < row.price_paise
      ? Math.round(((row.price_paise - effectivePricePaise) / row.price_paise) * 100)
      : 0;

  return {
    ...row,
    highlights: safeJsonParse(row.highlights_json, []),
    specifications: safeJsonParse(row.specifications_json, {}),
    primary_image: images[0]?.image_url || '',
    images,
    variants,
    flash_sale: flash || null,
    effective_price_paise: effectivePricePaise,
    discount_percent: discountPercent,
    in_stock: row.stock_quantity > 0,
  };
}

export function findProducts(filters = {}) {
  const conditions = [];
  const params = [];

  if (filters.publicOnly) {
    conditions.push(`p.approval_status = 'APPROVED' AND p.status = 'ACTIVE' AND s.verification_status = 'APPROVED' AND s.account_status = 'ACTIVE'`);
  }
  if (filters.sellerId) {
    conditions.push(`p.seller_id = ?`);
    params.push(Number(filters.sellerId));
  }
  if (filters.category) {
    conditions.push(`(c.slug = ? OR CAST(c.id AS TEXT) = ?)`);
    params.push(filters.category, String(filters.category));
  }
  if (filters.brand) {
    conditions.push(`LOWER(p.brand) = LOWER(?)`);
    params.push(filters.brand);
  }
  if (filters.sellerSlug) {
    conditions.push(`s.store_slug = ?`);
    params.push(filters.sellerSlug);
  }
  if (filters.search) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(`(p.name LIKE ? OR p.brand LIKE ? OR p.sku LIKE ? OR p.description LIKE ? OR c.name LIKE ?)`);
    params.push(q, q, q, q, q);
  }
  if (filters.minPricePaise !== undefined && filters.minPricePaise !== null && filters.minPricePaise !== '') {
    conditions.push(`COALESCE(p.discount_price_paise, p.price_paise) >= ?`);
    params.push(Number(filters.minPricePaise));
  }
  if (filters.maxPricePaise !== undefined && filters.maxPricePaise !== null && filters.maxPricePaise !== '') {
    conditions.push(`COALESCE(p.discount_price_paise, p.price_paise) <= ?`);
    params.push(Number(filters.maxPricePaise));
  }
  if (filters.minRating) {
    conditions.push(`p.rating_avg >= ?`);
    params.push(Number(filters.minRating));
  }
  if (filters.inStockOnly) {
    conditions.push(`p.stock_quantity > 0`);
  }
  if (filters.discountedOnly) {
    conditions.push(`p.discount_price_paise IS NOT NULL AND p.discount_price_paise < p.price_paise`);
  }
  if (filters.featuredOnly) {
    conditions.push(`p.is_featured = 1`);
  }
  if (filters.trendingOnly) {
    conditions.push(`p.is_trending = 1`);
  }
  if (filters.approvalStatus) {
    conditions.push(`p.approval_status = ?`);
    params.push(filters.approvalStatus);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const sortMap = {
    price_asc: 'COALESCE(p.discount_price_paise, p.price_paise) ASC',
    price_desc: 'COALESCE(p.discount_price_paise, p.price_paise) DESC',
    popularity: 'p.sold_count DESC, p.rating_avg DESC',
    rating: 'p.rating_avg DESC, p.review_count DESC',
    newest: 'p.created_at DESC, p.id DESC',
  };
  const orderBy = sortMap[filters.sort] || sortMap.popularity;
  const limit = Math.min(100, Math.max(1, Number(filters.limit || 24)));
  const offset = Math.max(0, (Math.max(1, Number(filters.page || 1)) - 1) * limit);

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM products p
       JOIN sellers s ON s.id = p.seller_id
       JOIN categories c ON c.id = p.category_id
       ${whereSql}`
    )
    .get(...params);

  const rows = db
    .prepare(
      `SELECT p.*,
        c.name AS category_name, c.slug AS category_slug,
        s.firm_name AS seller_name, s.store_slug AS seller_slug, s.verification_status AS seller_verified,
        s.rating_avg AS seller_rating, s.city AS seller_city
       FROM products p
       JOIN sellers s ON s.id = p.seller_id
       JOIN categories c ON c.id = p.category_id
       ${whereSql}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  return {
    items: rows.map(mapProductRow),
    total: totalRow.count,
    page: Math.max(1, Number(filters.page || 1)),
    limit,
  };
}

export function findProductByIdOrSlug(idOrSlug) {
  const isNumeric = /^\d+$/.test(String(idOrSlug));
  const row = db
    .prepare(
      `SELECT p.*,
        c.name AS category_name, c.slug AS category_slug,
        s.firm_name AS seller_name, s.store_slug AS seller_slug, s.verification_status AS seller_verified,
        s.rating_avg AS seller_rating, s.city AS seller_city, s.business_description AS seller_description
       FROM products p
       JOIN sellers s ON s.id = p.seller_id
       JOIN categories c ON c.id = p.category_id
       WHERE ${isNumeric ? 'p.id = ?' : 'p.slug = ?'}`
    )
    .get(isNumeric ? Number(idOrSlug) : String(idOrSlug));
  return mapProductRow(row);
}

export function getProductFacets() {
  const brands = db
    .prepare(`SELECT DISTINCT brand FROM products WHERE approval_status = 'APPROVED' AND status = 'ACTIVE' ORDER BY brand ASC`)
    .all()
    .map((r) => r.brand);
  const sellers = db
    .prepare(`SELECT id, firm_name, store_slug FROM sellers WHERE verification_status = 'APPROVED' AND account_status = 'ACTIVE' ORDER BY firm_name ASC`)
    .all();
  return { brands, sellers };
}
