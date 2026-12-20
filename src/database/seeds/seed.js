import bcrypt from 'bcryptjs';
import { db } from '../connection.js';
import { env } from '../../config/env.js';
import { slugify } from '../../utils/helpers.js';

const PRODUCT_MEDIA = {
  hero: '/assets/images/hero_bglcart_showcase_1797757491687.jpg',
  speaker: '/assets/images/prod_wireless_speaker_1797757491280.jpg',
  pourover: '/assets/images/prod_ceramic_pourover_1797757490987.jpg',
  linen: '/assets/images/prod_linen_throw_1797757491699.jpg',
  headphones: '/assets/images/prod_studio_headphones_1797757491620.jpg',
  serum: '/assets/images/prod_botanical_serum_1797757491634.jpg',
};

function daysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Idempotent marketplace seed routine.
 * STRICT RULE: NEVER creates, duplicates, resets, or modifies any SUPER_ADMIN record.
 */
export function seedMarketplace() {
  const settingsCount = db.prepare(`SELECT COUNT(*) AS count FROM platform_settings`).get().count;
  if (settingsCount === 0) {
    const ins = db.prepare(`INSERT OR IGNORE INTO platform_settings (key, value) VALUES (?, ?)`);
    const defaults = [
      ['platform_name', 'BGLCart'],
      ['tagline', 'THE FUTURE OF SHOPPING.'],
      ['default_commission_percent', '10'],
      ['flat_shipping_fee_paise', '9900'],
      ['free_shipping_threshold_paise', '249900'],
      ['tax_percent', '12'],
      ['points_per_100_inr', '2'],
      ['point_value_paise', '100'],
      ['min_redeem_points', '50'],
      ['max_redeem_percent', '20'],
      ['referral_bonus_points', '250'],
      ['review_bonus_points', '25'],
      ['return_policy', 'Easy 7-day replacement or refund on eligible items in original packaging.'],
      ['auto_approve_products', 'false'],
    ];
    for (const [k, v] of defaults) ins.run(k, v);
  }

  const catCount = db.prepare(`SELECT COUNT(*) AS count FROM categories`).get().count;
  if (catCount > 0) return;

  const tx = db.transaction(() => {
    const insCat = db.prepare(
      `INSERT INTO categories (name, slug, description, icon_name, display_order) VALUES (?, ?, ?, ?, ?)`
    );
    const catAudio = Number(insCat.run('Audio & Electronics', 'audio-electronics', 'Studio speakers, ANC headphones, and smart desk audio.', 'Headphones', 1).lastInsertRowid);
    const catKitchen = Number(insCat.run('Kitchen & Craft', 'kitchen-craft', 'Stoneware brewing vessels, kettles, and tableware.', 'Coffee', 2).lastInsertRowid);
    const catHome = Number(insCat.run('Home & Living', 'home-living', 'Belgian linen textiles, ambient lamps, and interior objects.', 'Home', 3).lastInsertRowid);
    const catCare = Number(insCat.run('Personal Care', 'personal-care', 'Botanical formulations, serums, and apothecary goods.', 'Sparkles', 4).lastInsertRowid);
    const catTech = Number(insCat.run('Smartphones & Gear', 'smartphones-gear', 'Everyday mobile tech, power docks, and travel gear.', 'Smartphone', 5).lastInsertRowid);

    // Demo non-admin accounts only (SUPER_ADMIN is NEVER seeded here)
    const insUser = db.prepare(
      `INSERT INTO users (full_name, username, mobile, email, password_hash, role, status, referral_code)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
    );
    const customerHash = bcrypt.hashSync('Customer@123', 10);
    const sellerHash = bcrypt.hashSync('Seller@123', 10);

    const cust1 = Number(insUser.run('Aarav Sharma', 'aarav', '9876543210', 'aarav@bglcart.in', customerHash, 'CUSTOMER', 'BGLAARAV').lastInsertRowid);
    const cust2 = Number(insUser.run('Meera Nair', 'meera', '9876543211', 'meera@bglcart.in', customerHash, 'CUSTOMER', 'BGLMEERA').lastInsertRowid);

    const sellU1 = Number(insUser.run('Kenji Sato', 'sora_audio', '9811001101', 'sora@bglcart.in', sellerHash, 'SELLER', 'BGLSORA1').lastInsertRowid);
    const sellU2 = Number(insUser.run('Ananya Verma', 'kanso_home', '9811001102', 'kanso@bglcart.in', sellerHash, 'SELLER', 'BGLKANSO').lastInsertRowid);
    const sellU3 = Number(insUser.run('Rohan Kulkarni', 'neroli_lab', '9811001103', 'neroli@bglcart.in', sellerHash, 'SELLER', 'BGLNEROL').lastInsertRowid);
    const sellU4 = Number(insUser.run('Priya Menon', 'terra_studio', '9811001104', 'terra@bglcart.in', sellerHash, 'SELLER', 'BGLTERRA').lastInsertRowid);

    // Reward accounts for customers
    db.prepare(`INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier) VALUES (?, 480, 680, 'BRONZE')`).run(cust1);
    db.prepare(`INSERT INTO rewards_accounts (user_id, points_balance, lifetime_earned, tier) VALUES (?, 1620, 1820, 'SILVER')`).run(cust2);

    // Addresses
    db.prepare(
      `INSERT INTO user_addresses (user_id, full_name, mobile, address_line, city, state, pin_code, label, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Home', 1)`
    ).run(cust1, 'Aarav Sharma', '9876543210', '42 Indiranagar 100ft Road, Apt 6B', 'Bengaluru', 'Karnataka', '560038');
    db.prepare(
      `INSERT INTO user_addresses (user_id, full_name, mobile, address_line, city, state, pin_code, label, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Home', 1)`
    ).run(cust2, 'Meera Nair', '9876543211', '18 Marine Drive, Sea View Residency', 'Mumbai', 'Maharashtra', '400020');

    // Sellers (3 Approved, 1 Pending application for Admin review)
    const insSeller = db.prepare(
      `INSERT INTO sellers (user_id, firm_name, store_slug, owner_name, mobile, email, address, city, state, pin_code, gstin, business_description, business_category, logo_url, banner_url, commission_percent, verification_status, account_status, rating_avg, rating_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
    );
    const s1 = Number(insSeller.run(
      sellU1, 'Sora Acoustic Lab', 'sora-acoustic-lab', 'Kenji Sato', '9811001101', 'sora@bglcart.in',
      '14 Koramangala Industrial Layout', 'Bengaluru', 'Karnataka', '560034', '29AABCS1429B1Z1',
      'Reference-grade wireless desktop speakers, studio headphones, and acoustic hardware engineered in small batches.',
      'Audio & Electronics', PRODUCT_MEDIA.speaker, PRODUCT_MEDIA.hero, 10, 'APPROVED', 4.9, 142
    ).lastInsertRowid);
    const s2 = Number(insSeller.run(
      sellU2, 'Kanso Living Goods', 'kanso-living-goods', 'Ananya Verma', '9811001102', 'kanso@bglcart.in',
      '88 Hauz Khas Village Lane 2', 'New Delhi', 'Delhi', '110016', '07AABCK9210D1Z5',
      'Architectural stoneware coffee gear, woven flax linens, and calm minimalist objects built to last decades.',
      'Home & Living', PRODUCT_MEDIA.pourover, PRODUCT_MEDIA.linen, 12, 'APPROVED', 4.8, 96
    ).lastInsertRowid);
    const s3 = Number(insSeller.run(
      sellU3, 'Neroli Botanicals', 'neroli-botanicals', 'Rohan Kulkarni', '9811001103', 'neroli@bglcart.in',
      '215 Kala Ghoda Heritage Row', 'Mumbai', 'Maharashtra', '400001', '27AABCN5102R1Z8',
      'Cold-pressed botanical skincare serums and apothecary cleansers formulated without synthetic fragrance.',
      'Personal Care', PRODUCT_MEDIA.serum, PRODUCT_MEDIA.hero, 10, 'APPROVED', 4.7, 81
    ).lastInsertRowid);
    insSeller.run(
      sellU4, 'Atelier Terra Studio', 'atelier-terra-studio', 'Priya Menon', '9811001104', 'terra@bglcart.in',
      '64 Jubilee Hills Road 36', 'Hyderabad', 'Telangana', '500033', '36AABCT8841M1Z2',
      'Wheel-thrown sculptural planters, ceramic pendant lamps, and architectural vessels.',
      'Home & Living', '', '', 10, 'PENDING', 0, 0
    );

    // Products (prices strictly in integer paise INR)
    const insProd = db.prepare(
      `INSERT INTO products (seller_id, category_id, name, slug, brand, sku, description, highlights_json, specifications_json, price_paise, discount_price_paise, stock_quantity, low_stock_threshold, warranty, return_policy, weight_grams, dimensions, approval_status, status, is_featured, is_trending, sold_count, rating_avg, review_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
    );
    const insImg = db.prepare(
      `INSERT INTO product_images (product_id, image_url, alt_text, is_primary, display_order) VALUES (?, ?, ?, ?, ?)`
    );
    const insVar = db.prepare(
      `INSERT INTO product_variants (product_id, variant_name, color, size, sku_suffix, price_paise_delta, stock_quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    const p1 = Number(insProd.run(
      s1, catAudio, 'Walnut Reference Desktop Speaker', slugify('Walnut Reference Desktop Speaker'), 'Sora Audio', 'SORA-SPK-01',
      'Omnidirectional wireless speaker sculpted from oiled American walnut with a machined anodized aluminum control dial. Supports Bluetooth 5.3, Lossless USB-C DAC input, and stereo pairing.',
      JSON.stringify(['360-degree balanced acoustic chamber', '24-bit USB-C & Bluetooth 5.3', 'Machined aluminum rotary control', '18-hour battery playback']),
      JSON.stringify({ Output: '60W RMS', Drivers: 'Dual 2.75" + Passive Radiator', Connectivity: 'BT 5.3 / USB-C / AUX', Weight: '1.4 kg', Enclosure: 'Solid Walnut & Alloy' }),
      1499900, 1249900, 22, 5, '2 Year Manufacturer Warranty', '7-Day Easy Replacement', 1400, '16 × 16 × 11 cm', 'APPROVED', 1, 1, 48, 4.9, 2
    ).lastInsertRowid);
    insImg.run(p1, PRODUCT_MEDIA.speaker, 'Walnut Reference Desktop Speaker', 1, 0);
    insVar.run(p1, 'Dark Walnut / Graphite', 'Dark Walnut', 'Standard', 'WAL', 0, 12);
    insVar.run(p1, 'Smoked Oak / Silver', 'Smoked Oak', 'Standard', 'OAK', 50000, 10);

    const p2 = Number(insProd.run(
      s1, catAudio, 'Studio Monitor Wireless Headphones', slugify('Studio Monitor Wireless Headphones'), 'Sora Audio', 'SORA-HDP-02',
      'Closed-back wireless reference headphones featuring stainless steel yokes, memory-foam leather ear cushions, hybrid adaptive ANC, and 42-hour battery runtime.',
      JSON.stringify(['45mm neodymium planar drivers', 'Hybrid adaptive ANC up to 42dB', '42 hours playback with fast charge', 'Replaceable stitched earpads']),
      JSON.stringify({ Driver: '45mm Dynamic Neodymium', Battery: '42 hrs (ANC Off) / 32 hrs (On)', Charging: 'USB-C Fast Charge', Impedance: '32 Ohms', Weight: '285 g' }),
      1999900, 1699900, 4, 5, '2 Year Comprehensive Warranty', '7-Day Replacement', 285, '20 × 17 × 8 cm', 'APPROVED', 1, 1, 61, 4.8, 1
    ).lastInsertRowid);
    insImg.run(p2, PRODUCT_MEDIA.headphones, 'Studio Monitor Wireless Headphones', 1, 0);
    insVar.run(p2, 'Matte Obsidian', 'Obsidian', 'Standard', 'OBS', 0, 4);

    const p3 = Number(insProd.run(
      s2, catKitchen, 'Stoneware Pour-Over Coffee Set', slugify('Stoneware Pour-Over Coffee Set'), 'Kanso', 'KAN-COF-01',
      'Hand-thrown speckled stoneware cone dripper paired with a 600ml heat-retaining carafe and removable walnut collar for clean slow-pour extraction.',
      JSON.stringify(['Lead-free matte speckled stoneware', 'Removable oiled walnut grip collar', 'Fits V60 size 02 paper filters', 'Dishwasher safe carafe']),
      JSON.stringify({ Capacity: '600 ml', Material: 'High-fire Stoneware & Walnut', Filter: 'Size 02 Cone', Origin: 'Hand-crafted Studio Batch' }),
      449900, 369900, 28, 6, '1 Year Craftsmanship Guarantee', '7-Day Damage Replacement', 920, '14 × 14 × 19 cm', 'APPROVED', 1, 1, 74, 4.8, 2
    ).lastInsertRowid);
    insImg.run(p3, PRODUCT_MEDIA.pourover, 'Stoneware Pour-Over Coffee Set', 1, 0);
    insVar.run(p3, 'Raw Oat / Walnut', 'Oat', '600 ml', 'OAT', 0, 18);
    insVar.run(p3, 'Charcoal Slate / Ash', 'Charcoal', '600 ml', 'CHR', 20000, 10);

    const p4 = Number(insProd.run(
      s2, catHome, 'Belgian Flax Linen Throw Blanket', slugify('Belgian Flax Linen Throw Blanket'), 'Kanso', 'KAN-LIN-04',
      'Woven from heavy 260gsm organic Belgian flax in alternating oat and slate charcoal bands. Enzyme stonewashed for an effortless drape and breathable year-round comfort.',
      JSON.stringify(['100% European certified flax linen', '260gsm heavyweight breathable weave', 'Pre-washed for immediate softness', 'Fade-resistant yarn-dyed stripes']),
      JSON.stringify({ Fabric: '100% Belgian Flax Linen', GSM: '260 gsm', Dimensions: '140 × 200 cm', Care: 'Cold Gentle Wash' }),
      699900, 589900, 15, 5, '6 Months Weave Warranty', '10-Day Easy Return', 1100, '140 × 200 cm', 'APPROVED', 1, 0, 39, 4.7, 1
    ).lastInsertRowid);
    insImg.run(p4, PRODUCT_MEDIA.linen, 'Belgian Flax Linen Throw Blanket', 1, 0);

    const p5 = Number(insProd.run(
      s3, catCare, 'Botanical Renewal Facial Serum', slugify('Botanical Renewal Facial Serum'), 'Neroli', 'NER-SRM-01',
      'Lightweight 30ml botanical oil concentrate blending cold-pressed rosehip, sea buckthorn, sugarcane squalane, and neroli distillate to restore radiance and barrier hydration.',
      JSON.stringify(['Cold-pressed active botanical oils', 'Dermatologically tested non-comedogenic', 'Zero synthetic fragrance or parabens', 'UV-protective frosted glass bottle']),
      JSON.stringify({ Volume: '30 ml', KeyActives: 'Rosehip, Squalane, Neroli', SkinType: 'All Skin Types', ShelfLife: '24 Months' }),
      289900, 229900, 36, 8, 'N/A (Seal Guarantee)', 'Non-returnable once unsealed', 140, '4 × 4 × 11 cm', 'APPROVED', 1, 1, 89, 4.8, 1
    ).lastInsertRowid);
    insImg.run(p5, PRODUCT_MEDIA.serum, 'Botanical Renewal Facial Serum', 1, 0);

    const p6 = Number(insProd.run(
      s2, catHome, 'Architectural Table Collection Edit', slugify('Architectural Table Collection Edit'), 'Kanso', 'KAN-SET-09',
      'Curated shelf centerpiece bundle combining our stoneware vessel, woven oat textile accent, and brass study lamp silhouette for refined minimalist interiors.',
      JSON.stringify(['Complete 3-piece designer bundle', 'Curated neutral limestone palette', 'Gift-ready sustainable packaging']),
      JSON.stringify({ Pieces: '3 Coordinated Objects', Materials: 'Stoneware, Linen, Brushed Brass', BoxWeight: '3.2 kg' }),
      1199900, 999900, 3, 4, '1 Year Studio Guarantee', '7-Day Easy Return', 3200, '42 × 28 × 22 cm', 'APPROVED', 1, 0, 17, 4.6, 0
    ).lastInsertRowid);
    insImg.run(p6, PRODUCT_MEDIA.hero, 'Architectural Table Collection Edit', 1, 0);

    const p7 = Number(insProd.run(
      s1, catTech, 'Sora Nova 5G Smartphone (128GB)', slugify('Sora Nova 5G Smartphone 128GB'), 'Sora Mobile', 'SORA-PHN-05',
      'Clean Android flagship-killer featuring a 50MP OIS Sony camera sensor, 120Hz AMOLED display, 5000mAh fast-charging battery, and IP64 dust and splash resistance.',
      JSON.stringify(['50MP OIS Sony IMX882 main camera', '6.67" 120Hz FHD+ AMOLED display', '5000mAh battery with 67W charging', 'IP64 emerald matte glass body']),
      JSON.stringify({ Processor: 'Snapdragon 7s Gen 2', RAM: '8 GB LPDDR5', Storage: '128 GB UFS 3.1', Camera: '50MP OIS + 8MP UW', Battery: '5000 mAh', Display: '120Hz AMOLED' }),
      1899900, 1749900, 19, 5, '1 Year Device Warranty', '7-Day Service Replacement', 188, '16.2 × 7.5 × 0.8 cm', 'APPROVED', 1, 1, 112, 4.7, 1
    ).lastInsertRowid);
    insImg.run(p7, PRODUCT_MEDIA.speaker, 'Sora Nova 5G Smartphone', 1, 0);
    insVar.run(p7, 'Emerald Slate / 8+128GB', 'Emerald', '128GB', 'EM128', 0, 11);
    insVar.run(p7, 'Obsidian / 8+256GB', 'Obsidian', '256GB', 'OB256', 200000, 8);

    const p8 = Number(insProd.run(
      s1, catTech, 'Vertex Cam Pro 5G (128GB)', slugify('Vertex Cam Pro 5G 128GB'), 'Vertex', 'VTX-PHN-08',
      'Camera-focused mid-range smartphone under ₹20,000 tuned with natural color science, optical image stabilization, 32MP portrait selfie lens, and stereo speakers.',
      JSON.stringify(['64MP OIS Nightography camera', '32MP 4K front portrait lens', 'Clean zero-bloat UI experience', 'Stereo Dolby Atmos speakers']),
      JSON.stringify({ Processor: 'Dimensity 7300', RAM: '8 GB', Storage: '128 GB', Camera: '64MP OIS + 12MP UW', Battery: '5200 mAh', Display: '120Hz OLED' }),
      1949900, 1849900, 14, 4, '1 Year Warranty', '7-Day Replacement', 192, '16.3 × 7.5 × 0.79 cm', 'APPROVED', 0, 1, 86, 4.8, 0
    ).lastInsertRowid);
    insImg.run(p8, PRODUCT_MEDIA.headphones, 'Vertex Cam Pro 5G', 1, 0);

    // One pending product waiting for Super Admin moderation
    insProd.run(
      s3, catCare, 'Night Recovery Bakuchiol Oil', slugify('Night Recovery Bakuchiol Oil'), 'Neroli', 'NER-BAK-09',
      'Plant-based retinol alternative overnight facial oil infused with cold-pressed bakuchiol and blue tansy.',
      JSON.stringify(['Gentle plant retinol alternative', 'Calming blue tansy extract']),
      JSON.stringify({ Volume: '30 ml', Usage: 'PM Routine' }),
      319900, null, 20, 5, 'Seal Guarantee', 'Non-returnable once opened', 135, '4 × 4 × 11 cm', 'PENDING', 0, 0, 0, 0, 0
    );

    // Banners
    db.prepare(`INSERT INTO banners (title, subtitle, cta_text, cta_link, image_url, placement, is_active, display_order) VALUES (?, ?, ?, ?, ?, 'HERO', 1, 1)`).run(
      'Curated hardware, ceramics & everyday essentials.',
      'Independent multi-vendor marketplace engineered for verified quality, transparent fulfillment, and direct-from-maker pricing.',
      'Explore Collection',
      '/shop',
      PRODUCT_MEDIA.hero
    );

    // Coupons (values in integer paise for FIXED, integer percent for PERCENT)
    db.prepare(
      `INSERT INTO coupons (code, description, discount_type, discount_value, min_cart_paise, max_discount_paise, usage_limit, used_count, is_active, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run('BGL10', '10% off orders above ₹1,500', 'PERCENT', 10, 150000, 250000, 1000, 2, '2029-12-31T23:59:59.000Z');
    db.prepare(
      `INSERT INTO coupons (code, description, discount_type, discount_value, min_cart_paise, max_discount_paise, usage_limit, used_count, is_active, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run('EMERALD500', 'Flat ₹500 off orders above ₹5,000', 'FIXED', 50000, 500000, 50000, 500, 1, '2029-12-31T23:59:59.000Z');

    // Flash sale
    const fsId = Number(db.prepare(
      `INSERT INTO flash_sales (title, starts_at, ends_at, is_active) VALUES (?, ?, ?, 1)`
    ).run('Emerald Vault Flash Edit', daysAgo(1), new Date(Date.now() + 7 * 86400000).toISOString()).lastInsertRowid);
    db.prepare(`INSERT INTO flash_sale_products (flash_sale_id, product_id, sale_price_paise) VALUES (?, ?, ?)`).run(fsId, p1, 1149900);
    db.prepare(`INSERT INTO flash_sale_products (flash_sale_id, product_id, sale_price_paise) VALUES (?, ?, ?)`).run(fsId, p3, 329900);

    // Reviews
    const insRev = db.prepare(
      `INSERT INTO product_reviews (product_id, user_id, rating, title, comment, verified_purchase, status, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 'APPROVED', ?)`
    );
    insRev.run(p1, cust1, 5, 'Reference clarity', 'Remarkably balanced soundstage with zero distortion at higher volumes. Walnut enclosure looks sublime.', daysAgo(10));
    insRev.run(p1, cust2, 5, 'Solid build', 'Machined top dial feels genuinely premium. Effortless USB-C connection.', daysAgo(4));
    insRev.run(p2, cust1, 5, 'All-day comfort', 'Neutral tuning perfect for mastering and focused work.', daysAgo(7));
    insRev.run(p3, cust2, 5, 'Great thermal retention', 'Carafe keeps pour-over hot and pours cleanly without dripping.', daysAgo(9));
    insRev.run(p3, cust1, 4, 'Elegant everyday ceramic', 'Speckled glaze matches modern kitchens beautifully.', daysAgo(3));
    insRev.run(p4, cust2, 5, 'Heavy organic drape', 'Breathable linen weave softens gracefully after the first wash.', daysAgo(6));
    insRev.run(p5, cust1, 5, 'Fast absorbing', 'Subtle neroli note and deeply hydrating under moisturizer.', daysAgo(2));
    insRev.run(p7, cust1, 5, 'Best camera under ₹20k', 'Sharp daylight and low-light OIS captures with clean software.', daysAgo(1));

    // Historical Multi-Vendor Orders (realistic INR paise + seller ledger!)
    const ordersSeed = [
      {
        num: 'BGL-261128-A101', cust: cust1, name: 'Aarav Sharma', mobile: '9876543210',
        addr: '42 Indiranagar 100ft Road, Apt 6B', city: 'Bengaluru', state: 'Karnataka', pin: '560038',
        method: 'RAZORPAY_TEST', payStatus: 'PAID', status: 'DELIVERED', days: 21,
        groups: [
          { sellerId: s1, pct: 10, items: [{ pId: p1, name: 'Walnut Reference Desktop Speaker', sku: 'SORA-SPK-01', brand: 'Sora Audio', img: PRODUCT_MEDIA.speaker, price: 1249900, qty: 1 }] },
          { sellerId: s2, pct: 12, items: [{ pId: p3, name: 'Stoneware Pour-Over Coffee Set', sku: 'KAN-COF-01', brand: 'Kanso', img: PRODUCT_MEDIA.pourover, price: 369900, qty: 1 }] },
        ],
      },
      {
        num: 'BGL-261204-B204', cust: cust2, name: 'Meera Nair', mobile: '9876543211',
        addr: '18 Marine Drive, Sea View Residency', city: 'Mumbai', state: 'Maharashtra', pin: '400020',
        method: 'UPI_TEST', payStatus: 'PAID', status: 'DELIVERED', days: 15,
        groups: [
          { sellerId: s2, pct: 12, items: [{ pId: p4, name: 'Belgian Flax Linen Throw Blanket', sku: 'KAN-LIN-04', brand: 'Kanso', img: PRODUCT_MEDIA.linen, price: 589900, qty: 2 }] },
          { sellerId: s3, pct: 10, items: [{ pId: p5, name: 'Botanical Renewal Facial Serum', sku: 'NER-SRM-01', brand: 'Neroli', img: PRODUCT_MEDIA.serum, price: 229900, qty: 2 }] },
        ],
      },
      {
        num: 'BGL-261211-C309', cust: cust1, name: 'Aarav Sharma', mobile: '9876543210',
        addr: '42 Indiranagar 100ft Road, Apt 6B', city: 'Bengaluru', state: 'Karnataka', pin: '560038',
        method: 'RAZORPAY_TEST', payStatus: 'PAID', status: 'SHIPPED', days: 8,
        groups: [
          { sellerId: s1, pct: 10, items: [{ pId: p2, name: 'Studio Monitor Wireless Headphones', sku: 'SORA-HDP-02', brand: 'Sora Audio', img: PRODUCT_MEDIA.headphones, price: 1699900, qty: 1 }] },
        ],
      },
      {
        num: 'BGL-261216-D412', cust: cust2, name: 'Meera Nair', mobile: '9876543211',
        addr: '18 Marine Drive, Sea View Residency', city: 'Mumbai', state: 'Maharashtra', pin: '400020',
        method: 'COD', payStatus: 'PENDING', status: 'PROCESSING', days: 3,
        groups: [
          { sellerId: s1, pct: 10, items: [{ pId: p7, name: 'Sora Nova 5G Smartphone (128GB)', sku: 'SORA-PHN-05', brand: 'Sora Mobile', img: PRODUCT_MEDIA.speaker, price: 1749900, qty: 1 }] },
          { sellerId: s2, pct: 12, items: [{ pId: p6, name: 'Architectural Table Collection Edit', sku: 'KAN-SET-09', brand: 'Kanso', img: PRODUCT_MEDIA.hero, price: 999900, qty: 1 }] },
        ],
      },
      {
        num: 'BGL-261219-E518', cust: cust1, name: 'Aarav Sharma', mobile: '9876543210',
        addr: '42 Indiranagar 100ft Road, Apt 6B', city: 'Bengaluru', state: 'Karnataka', pin: '560038',
        method: 'UPI_TEST', payStatus: 'PAID', status: 'CONFIRMED', days: 1,
        groups: [
          { sellerId: s3, pct: 10, items: [{ pId: p5, name: 'Botanical Renewal Facial Serum', sku: 'NER-SRM-01', brand: 'Neroli', img: PRODUCT_MEDIA.serum, price: 229900, qty: 1 }] },
        ],
      },
    ];

    const ledgerBalance = { [s1]: 0, [s2]: 0, [s3]: 0 };

    const insOrder = db.prepare(
      `INSERT INTO orders (order_number, customer_id, customer_name, customer_mobile, shipping_address, shipping_city, shipping_state, shipping_pin_code, subtotal_paise, discount_paise, reward_discount_paise, shipping_fee_paise, tax_paise, total_paise, payment_method, payment_status, overall_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insSub = db.prepare(
      `INSERT INTO seller_orders (order_id, suborder_number, seller_id, gross_paise, commission_percent, commission_paise, net_earning_paise, status, delivery_partner, tracking_id, estimated_delivery, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insItem = db.prepare(
      `INSERT INTO order_items (order_id, seller_order_id, product_id, seller_id, product_name, product_sku, product_brand, product_image, unit_price_paise, quantity, line_total_paise)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insHist = db.prepare(
      `INSERT INTO order_status_history (order_id, seller_order_id, previous_status, new_status, changed_by, changed_by_role, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insPay = db.prepare(
      `INSERT INTO payments (order_id, provider, transaction_ref, amount_paise, status, paid_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insLedger = db.prepare(
      `INSERT INTO seller_ledger (seller_id, seller_order_id, payout_id, entry_type, amount_paise, balance_after_paise, description, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const o of ordersSeed) {
      const subtotal = o.groups.reduce((sum, g) => sum + g.items.reduce((a, i) => a + i.price * i.qty, 0), 0);
      const shipping = subtotal >= 249900 ? 0 : 9900;
      const tax = Math.round(subtotal * 0.12);
      const total = subtotal + shipping + tax;
      const ts = daysAgo(o.days);
      const orderId = Number(insOrder.run(
        o.num, o.cust, o.name, o.mobile, o.addr, o.city, o.state, o.pin,
        subtotal, shipping, tax, total, o.method, o.payStatus, o.status, ts, ts
      ).lastInsertRowid);

      o.groups.forEach((g, idx) => {
        const gross = g.items.reduce((a, i) => a + i.price * i.qty, 0);
        const comm = Math.round(gross * (g.pct / 100));
        const net = gross - comm;
        const subNum = `${o.num}-S${idx + 1}`;
        const partner = ['SHIPPED', 'DELIVERED'].includes(o.status) ? 'BlueDart Air Express' : '';
        const tracking = ['SHIPPED', 'DELIVERED'].includes(o.status) ? `BD${100040 + orderId * 13 + idx}` : '';
        const subId = Number(insSub.run(
          orderId, subNum, g.sellerId, gross, g.pct, comm, net, o.status, partner, tracking,
          o.status === 'DELIVERED' ? 'Delivered' : '3–5 business days', ts, ts
        ).lastInsertRowid);

        for (const item of g.items) {
          insItem.run(orderId, subId, item.pId, g.sellerId, item.name, item.sku, item.brand, item.img, item.price, item.qty, item.price * item.qty);
        }

        insHist.run(orderId, subId, '', 'PENDING', o.cust, 'CUSTOMER', 'Order placed', ts);
        if (o.status !== 'PENDING') {
          insHist.run(orderId, subId, 'PENDING', o.status, null, 'SELLER', `Updated to ${o.status}`, ts);
        }

        if (o.payStatus === 'PAID') {
          ledgerBalance[g.sellerId] += gross;
          insLedger.run(g.sellerId, subId, null, 'SALE_CREDIT', gross, ledgerBalance[g.sellerId], `Gross sale for ${subNum}`, ts);
          ledgerBalance[g.sellerId] -= comm;
          insLedger.run(g.sellerId, subId, null, 'COMMISSION_DEBIT', -comm, ledgerBalance[g.sellerId], `Platform commission (${g.pct}%) for ${subNum}`, ts);
        }
      });

      insPay.run(orderId, o.method, `TXN-${o.num}`, total, o.payStatus, o.payStatus === 'PAID' ? ts : null, ts);
    }

    // Seed one paid payout for s1 and one pending payout request for s2
    const pOut1 = Number(db.prepare(
      `INSERT INTO seller_payouts (seller_id, amount_paise, status, bank_reference, notes, requested_at, processed_at)
       VALUES (?, 500000, 'PAID', 'NEFT-882410', 'Monthly settlement batch', ?, ?)`
    ).run(s1, daysAgo(6), daysAgo(5)).lastInsertRowid);
    ledgerBalance[s1] -= 500000;
    insLedger.run(s1, null, pOut1, 'PAYOUT_DEBIT', -500000, ledgerBalance[s1], 'Payout settled via NEFT-882410', daysAgo(5));

    db.prepare(
      `INSERT INTO seller_payouts (seller_id, amount_paise, status, bank_reference, notes, requested_at)
       VALUES (?, 250000, 'REQUESTED', '', 'Restock batch payout request', ?)`
    ).run(s2, daysAgo(2));

    // Seed notifications & one support ticket
    db.prepare(
      `INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, 'ORDER', 'Order Shipped', 'Order BGL-261211-C309 has been dispatched via BlueDart Air Express.', '/customer/orders')`
    ).run(cust1);
    db.prepare(
      `INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, 'REWARDS', 'Emerald Points Credited', 'You earned 125 reward points on your recent delivered purchase.', '/customer/rewards')`
    ).run(cust2);

    const tId = Number(db.prepare(
      `INSERT INTO support_tickets (ticket_number, user_id, category, priority, status, subject) VALUES ('TKT-261215-01', ?, 'GENERAL', 'LOW', 'OPEN', 'Extended warranty inquiry for Walnut Speaker')`
    ).run(cust1).lastInsertRowid);
    db.prepare(
      `INSERT INTO support_messages (ticket_id, sender_id, sender_role, message) VALUES (?, ?, 'CUSTOMER', 'Hello BGLCart team, can I extend the 2-year warranty on Sora-SPK-01?')`
    ).run(tId, cust1);
  });

  tx();
}
