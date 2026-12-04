'use strict';
// Minimal Stripe client (no SDK). Env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.
// Card details never touch this server: Stripe Checkout and the Billing Portal are hosted by Stripe.
const crypto = require('crypto');

const API = 'https://api.stripe.com/v1';

function configured() { return !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET); }

// Stripe expects form encoding with bracketed keys: line_items[0][price]=...
function encode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === 'object' ? encode(item, `${key}[${i}]`, out) : out.push([`${key}[${i}]`, String(item)])));
    else if (typeof v === 'object') encode(v, key, out);
    else out.push([key, String(v)]);
  }
  return out;
}

async function call(method, path, params, { idempotencyKey } = {}) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  const body = params && method !== 'GET' ? new URLSearchParams(encode(params)).toString() : undefined;
  const qs = params && method === 'GET' ? '?' + new URLSearchParams(encode(params)).toString() : '';
  const res = await fetch(`${API}${path}${qs}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Accept-Encoding': 'identity',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body, signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(`Stripe ${method} ${path}: ${(json.error && json.error.message) || res.status}`);
    e.status = res.status; e.stripe = json.error;
    throw e;
  }
  return json;
}

// Verify the Stripe-Signature header (HMAC-SHA256 of "timestamp.payload"). Rejects replays older than 5 minutes.
function verifyWebhook(rawBody, header, secret = process.env.STRIPE_WEBHOOK_SECRET, toleranceSec = 300, now = Date.now()) {
  if (!secret || !header) return null;
  const parts = Object.create(null);
  const sigs = [];
  for (const kv of String(header).split(',')) {
    const i = kv.indexOf('=');
    if (i < 0) continue;
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    if (k === 'v1') sigs.push(v); else parts[k] = v;
  }
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(now / 1000 - t) > toleranceSec) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const ok = sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
  if (!ok) return null;
  try { return JSON.parse(rawBody); } catch { return null; }
}

// Price IDs by lookup key ("starter_month" ...). Cached for 10 minutes.
let priceCache = { at: 0, map: null };
async function pricesByLookupKey(keys) {
  if (priceCache.map && Date.now() - priceCache.at < 600e3) return priceCache.map;
  const r = await call('GET', '/prices', { active: 'true', limit: 100, lookup_keys: keys });
  const map = {};
  for (const p of r.data || []) if (p.lookup_key) map[p.lookup_key] = p;
  priceCache = { at: Date.now(), map };
  return map;
}

// Normalize a subscription object across Stripe API versions (newer versions moved the billing
// period onto the subscription item).
function summarize(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const price = item && item.price || {};
  const ts = (x) => (x ? new Date(x * 1000) : null);
  return {
    id: sub.id, customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer && sub.customer.id,
    status: sub.status, priceId: price.id || null, lookupKey: price.lookup_key || null,
    interval: price.recurring && price.recurring.interval || null, unitAmount: price.unit_amount ?? null,
    currentPeriodStart: ts(sub.current_period_start ?? (item && item.current_period_start)),
    currentPeriodEnd: ts(sub.current_period_end ?? (item && item.current_period_end)),
    startDate: ts(sub.start_date), cancelAtPeriodEnd: !!sub.cancel_at_period_end,
    leadId: sub.metadata && sub.metadata.lead_id ? Number(sub.metadata.lead_id) : null,
  };
}

module.exports = { configured, call, encode, verifyWebhook, pricesByLookupKey, summarize };
