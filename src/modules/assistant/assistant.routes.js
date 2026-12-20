import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../database/connection.js';
import { env } from '../../config/env.js';
import { asyncHandler } from '../../utils/errors.js';
import { sendSuccess, formatINR } from '../../utils/helpers.js';
import { validate } from '../../middleware/validate.js';
import { mapProductRow } from '../products/product.repository.js';

const router = Router();

function extractBudgetPaise(text) {
  const cleaned = text.replace(/,/g, '');
  const match = cleaned.match(/(?:under|below|max|upto|up to|less than|within|₹|rs\.?)\s*(\d+(?:\.\d+)?)\s*(k)?/i);
  if (!match) return null;
  let num = Number(match[1]);
  if (match[2] && match[2].toLowerCase() === 'k') num *= 1000;
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100);
}

const STOPWORDS = new Set([
  'find', 'show', 'me', 'a', 'an', 'the', 'good', 'best', 'with', 'for', 'under', 'below', 'above',
  'in', 'on', 'of', 'to', 'and', 'or', 'looking', 'want', 'need', 'buy', 'recommend', 'suggest',
  'compare', 'rs', 'inr', 'rupees', 'price', 'budget', 'around', 'less', 'than', 'within',
]);

router.post('/query', validate(z.object({
  prompt: z.string().trim().min(2).max(500),
})), asyncHandler(async (req, res) => {
  const prompt = req.body.prompt;
  const maxPricePaise = extractBudgetPaise(prompt);

  const rawRows = db
    .prepare(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug,
        s.firm_name AS seller_name, s.store_slug AS seller_slug, s.verification_status AS seller_verified,
        s.rating_avg AS seller_rating, s.city AS seller_city
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN sellers s ON s.id = p.seller_id
       WHERE p.approval_status = 'APPROVED' AND p.status = 'ACTIVE' AND s.verification_status = 'APPROVED' AND s.account_status = 'ACTIVE'`
    )
    .all()
    .map(mapProductRow);

  const tokens = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const scored = rawRows
    .filter((p) => (maxPricePaise ? p.effective_price_paise <= maxPricePaise : true))
    .map((p) => {
      const haystack = `${p.name} ${p.brand} ${p.category_name} ${p.description} ${p.highlights.join(' ')} ${JSON.stringify(p.specifications)}`.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (haystack.includes(t)) score += 3;
        if (p.name.toLowerCase().includes(t) || p.category_name.toLowerCase().includes(t)) score += 4;
      }
      if (prompt.toLowerCase().includes('camera') && haystack.includes('camera')) score += 6;
      if (prompt.toLowerCase().includes('smartphone') && haystack.includes('smartphone')) score += 6;
      if (prompt.toLowerCase().includes('phone') && haystack.includes('smartphone')) score += 6;
      score += Number(p.rating_avg || 0) * 0.5;
      return { product: p, score };
    })
    .sort((a, b) => b.score - a.score);

  const matches = scored.filter((s) => (tokens.length > 0 ? s.score >= 3 : true)).slice(0, 4).map((s) => s.product);
  const selected = matches.length > 0 ? matches : scored.slice(0, 3).map((s) => s.product);

  let summary = '';
  let usedLiveAi = false;

  if (selected.length === 0) {
    summary = `No verified products matched "${prompt}"${maxPricePaise ? ` under ${formatINR(maxPricePaise)}` : ''} in our live SQLite catalogue. Try raising your budget or exploring all categories.`;
  } else {
    const compactCatalogue = selected.map((p) => ({
      name: p.name,
      brand: p.brand,
      seller: p.seller_name,
      price: formatINR(p.effective_price_paise),
      rating: p.rating_avg,
      stock: p.stock_quantity,
      specs: p.specifications,
    }));

    // Optional live Gemini call strictly grounded on real SQLite products (zero hallucinated products)
    if (env.aiApiKey) {
      try {
        const aiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.aiApiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `You are BGLCart Shopping Assistant. Summarize and compare ONLY these real database products matching the customer's query "${prompt}". Never invent products, prices, or specs. Keep it concise (3-4 sentences).\n\nProducts JSON:\n${JSON.stringify(compactCatalogue)}`,
                }],
              }],
            }),
          }
        );
        if (aiRes.ok) {
          const data = await aiRes.json();
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            summary = text.trim();
            usedLiveAi = true;
          }
        }
      } catch {
        // Gracefully fall through to deterministic grounded explanation
      }
    }

    if (!summary) {
      const budgetNote = maxPricePaise ? ` within ${formatINR(maxPricePaise)}` : '';
      const names = selected.map((p) => `${p.name} (${formatINR(p.effective_price_paise)}, ${p.rating_avg}★)`).join('; ');
      summary = `Found ${selected.length} verified match${selected.length > 1 ? 'es' : ''}${budgetNote} from the live BGLCart database: ${names}. Use the product links below to inspect full specifications, seller ratings, and side-by-side comparison.`;
    }
  }

  sendSuccess(res, {
    prompt,
    budget_paise: maxPricePaise,
    summary,
    ai_powered: usedLiveAi,
    products: selected,
  }, 'Assistant response ready');
}));

export default router;
