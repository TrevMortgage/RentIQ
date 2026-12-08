'use strict';
// RentIQ server. Node 18+. Only dependency: pg (used when DATABASE_URL is set).
//   RENTCAST_API_KEY=... [DATABASE_URL=postgres://...] node server.js   -> http://localhost:3000
// Env: PORT, RENTCAST_API_KEY, DATABASE_URL, ADMIN_PASSWORD, ACCESS_CODE, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
//      LEAD_WEBHOOK_URL (optional: POSTs new leads/finance requests as JSON, e.g. to Zapier -> your CRM)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Checker } = require('./lib/checker');
const rentcast = require('./lib/rentcast');
const db = require('./lib/db');
const compliance = require('./config/compliance');

const PORT = Number(process.env.PORT || 3000);
const REFRESH_HOURS = Number(process.env.REFRESH_HOURS || 24);
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const usda = new Checker(DATA_DIR);
const { floodZone } = require('./lib/flood');
const mailer = require('./lib/mailer');
const rentcomps = require('./lib/rentcomps');
const hud = require('./lib/hud');
const backtest = require('./lib/backtest');
const county = require('./lib/county');
const plans = require('./lib/plans');
const billing = require('./lib/billing');
const stripe = require('./lib/stripe');
// Anti-abuse: signed-out analyses per network per month, and new free accounts per network per 30 days.
const ANON_PER_IP = Number(process.env.ANON_ANALYSES_PER_IP || 3);
const SIGNUPS_PER_IP = Number(process.env.SIGNUPS_PER_IP || 3);
// Base URL for links in emails. Never derived from the request's Host header (that would let anyone forge links).
const APP_URL = (process.env.APP_URL || 'https://rentiqapp.com').replace(/\/$/, '');

// ---------- helpers ----------
const hits = new Map();
function rateLimited(ip, bucket, maxPerMinute) {
  const k = `${bucket}:${ip}`;
  const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(k, arr);
  return arr.length > maxPerMinute;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(req, name, value, maxAgeDays) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(maxAgeDays * 86400)}${secure}`;
}

function send(res, code, body, type = 'application/json', headers = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readJson(req, limit = 32 * 1024) {
  if (!/application\/json/.test(req.headers['content-type'] || '')) throw httpError(415, 'Expected JSON');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw httpError(413, 'Request too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw httpError(400, 'Invalid JSON'); }
}

function httpError(status, message, extra) { const e = new Error(message); e.status = status; e.extra = extra; return e; }

async function readRaw(req, limit = 512 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw httpError(413, 'Request too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const clean = (s, max = 200) => String(s ?? '').trim().slice(0, max);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : null;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Optional: forward lead events to a webhook (Zapier/Make -> CRM). Failures never block the user.
function notify(event, payload) {
  console.log(`[lead] ${event}`, JSON.stringify({ email: payload.email, id: payload.id }));
  if (!process.env.LEAD_WEBHOOK_URL) return;
  fetch(process.env.LEAD_WEBHOOK_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, at: new Date().toISOString(), ...payload }),
    signal: AbortSignal.timeout(10000),
  }).catch((e) => console.error('lead webhook failed:', e.message));
}

const csvCell = (v) => {
  const s = v == null ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s; // block spreadsheet formula injection
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const toCsv = (rows) => rows.length
  ? [Object.keys(rows[0]).join(','), ...rows.map((r) => Object.values(r).map(csvCell).join(','))].join('\n')
  : '';

// ---------- request context ----------
async function context(req, res) {
  const cookies = parseCookies(req);
  const setCookies = [];
  let visitorId = cookies.rq_vid;
  if (!visitorId || !/^[A-Za-z0-9_-]{16,64}$/.test(visitorId)) {
    visitorId = crypto.randomBytes(16).toString('base64url');
    setCookies.push(cookie(req, 'rq_vid', visitorId, 365));
  }
  const lead = db.enabled() ? await db.leadForSession(cookies.rq_session) : null;
  if (setCookies.length) res.setHeader('Set-Cookie', setCookies);
  return {
    ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(),
    visitorId, lead, sessionToken: cookies.rq_session,
  };
}

async function entitlementFor(ctx) {
  if (ctx._ent) return ctx._ent;
  const subs = ctx.lead && db.enabled() ? await db.subscriptionsForLead(ctx.lead.id) : [];
  ctx._ent = billing.entitlement(ctx.lead, subs);
  return ctx._ent;
}
const who = (ctx) => ({ leadId: ctx.lead && ctx.lead.id, visitorId: ctx.visitorId });

async function usageFor(ctx) {
  const ent = await entitlementFor(ctx);
  const used = db.enabled() ? await db.analysesUsed(who(ctx), ent.window.start) : 0;
  return { used, limit: ent.limit, resetsAt: ent.window.end.toISOString() };
}

function requirePlanFeature(ent, feature, message) {
  if (!ent.plan[feature]) throw httpError(402, message, { error: 'upgrade_required', feature, plan: ent.plan.id });
}

// Re-read a subscription from Stripe (never trust event order) and mirror it locally.
async function syncSubscription(subId, leadIdHint) {
  const s = stripe.summarize(await stripe.call('GET', `/subscriptions/${subId}`));
  const pk = plans.fromLookupKey(s.lookupKey);
  if (!pk) { console.error(`[billing] subscription ${s.id} has price ${s.priceId} with no RentIQ lookup key; ignored`); return; }
  let leadId = leadIdHint || s.leadId;
  if (!leadId) { const l = await db.leadByCustomer(s.customerId); leadId = l && l.id; }
  if (leadId) await db.setStripeCustomer(leadId, s.customerId);
  await db.upsertSubscription({ ...s, ...pk, leadId: leadId || null });
  console.log(`[billing] ${s.id} lead=${leadId} ${pk.plan}/${pk.interval} ${s.status}`);
}

function requireLead(ctx) {
  if (!db.enabled()) throw httpError(503, 'Accounts are not set up yet.');
  if (!ctx.lead) throw httpError(401, 'signup_required');
}

// ---------- API routes ----------
async function api(req, res, url, ctx) {
  const p = url.pathname;

  if (p === '/api/me' && req.method === 'GET') {
    const ent = await entitlementFor(ctx);
    const usage = db.enabled() ? await usageFor(ctx) : null;
    return send(res, 200, {
      plan: { id: ent.plan.id, name: ent.plan.name, interval: ent.interval, status: ent.status, owner: !!ent.owner,
        cancelAtPeriodEnd: !!(ent.sub && ent.sub.cancel_at_period_end),
        renewsAt: ent.sub && ent.sub.current_period_end, features: { market: ent.plan.market, pdf: ent.plan.pdf, savedDeals: ent.plan.savedDeals } },
      usage,
      billingEnabled: db.enabled() && stripe.configured(),
      strLive: process.env.STR_LIVE === '1',
      plans: plans.catalog(),
      accountsEnabled: db.enabled(),
      emailLogin: db.enabled() && mailer.configured(),
      lead: ctx.lead && { name: ctx.lead.name, email: ctx.lead.email },
      consentText: compliance.contactConsentText,
      footerHtml: compliance.footerHtml,
      privacyPolicyUrl: compliance.privacyPolicyUrl,
    });
  }

  if (p === '/api/signup' && req.method === 'POST') {
    if (!db.enabled()) throw httpError(503, 'Accounts are not set up yet.');
    if (rateLimited(ctx.ip, 'signup', 5)) throw httpError(429, 'Too many attempts. Try again in a minute.');
    const b = await readJson(req);
    const name = clean(b.name, 100), email = clean(b.email, 200).toLowerCase();
    const phone = b.phone ? normPhone(b.phone) : null;
    if (name.length < 2) throw httpError(400, 'Please enter your name.');
    if (!EMAIL_RE.test(email)) throw httpError(400, 'Please enter a valid email.');
    if (b.phone && !phone) throw httpError(400, 'Please enter a 10-digit US phone number.');
    if (b.contactConsent && !phone) throw httpError(400, 'Add a phone number to agree to calls and texts.');
    const source = clean(b.source, 50) || 'signup';
    if (ctx.ip && (await db.signupsFromIp(ctx.ip)) >= SIGNUPS_PER_IP && !(await db.leadByEmail(email))) {
      throw httpError(429, 'Too many new accounts from this network this month. Log in to an existing account instead.');
    }
    const lead = await db.createLead({
      name, email, phone, contactConsent: !!b.contactConsent, consentText: compliance.contactConsentText,
      source, ip: ctx.ip, userAgent: clean(req.headers['user-agent'], 300),
    });
    if (!lead) {
      // Email already has an account. Already signed in as that account: nothing to do.
      if (ctx.lead && ctx.lead.email.toLowerCase() === email) return send(res, 200, { ok: true, lead: { name: ctx.lead.name, email: ctx.lead.email } });
      // Otherwise the owner must prove the address: email a sign-in link.
      const linkSent = await sendSignInLink(email);
      return send(res, 409, { error: 'account_exists', linkSent });
    }
    const token = await db.createSession(lead.id);
    res.setHeader('Set-Cookie', cookie(req, 'rq_session', token, 180));
    notify('lead.created', {
      id: lead.id, name: lead.name, email: lead.email, phone: lead.phone, contactConsent: lead.contact_consent, source,
    });
    return send(res, 200, { ok: true, lead: { name: lead.name, email: lead.email } });
  }

  if (p === '/api/login' && req.method === 'POST') {
    if (!db.enabled()) throw httpError(503, 'Accounts are not set up yet.');
    if (!mailer.configured()) throw httpError(503, 'email_login_unavailable');
    if (rateLimited(ctx.ip, 'login', 5)) throw httpError(429, 'Too many attempts. Try again in a minute.');
    const b = await readJson(req);
    const email = clean(b.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email)) throw httpError(400, 'Please enter a valid email.');
    await sendSignInLink(email);
    // Same answer whether or not the email has an account, so the form can't be used to find out who signed up.
    return send(res, 200, { ok: true });
  }

  if (p === '/api/auth' && req.method === 'POST') {
    if (!db.enabled()) throw httpError(503, 'Accounts are not set up yet.');
    if (rateLimited(ctx.ip, 'auth', 10)) throw httpError(429, 'Too many attempts. Try again in a minute.');
    const b = await readJson(req);
    const lead = await db.consumeLoginToken(clean(b.token, 100));
    if (!lead) throw httpError(400, 'This sign-in link has expired or was already used. Request a new one.');
    const token = await db.createSession(lead.id);
    res.setHeader('Set-Cookie', cookie(req, 'rq_session', token, 180));
    notify('lead.returned', { id: lead.id, name: lead.name, email: lead.email, source: 'sign-in link' });
    return send(res, 200, { ok: true, lead: { name: lead.name, email: lead.email } });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    if (db.enabled()) await db.deleteSession(ctx.sessionToken);
    res.setHeader('Set-Cookie', cookie(req, 'rq_session', '', 0));
    return send(res, 200, { ok: true });
  }

  if (p === '/api/property' && req.method === 'GET') {
    // Pre-launch gate: set ACCESS_CODE to keep strangers off your RentCast quota.
    if (process.env.ACCESS_CODE && !safeEqual(req.headers['x-access-code'] || '', process.env.ACCESS_CODE)) {
      throw httpError(401, 'access_code_required');
    }
    if (rateLimited(ctx.ip, 'prop', 6)) throw httpError(429, 'Too many lookups. Try again in a minute.');
    const address = clean(url.searchParams.get('address'), 200);
    if (address.length < 8) throw httpError(400, 'Enter a full street address.');
    // Plan metering: one analysis = one property per monthly window. Re-opening or correcting a
    // property already analyzed this window is free. Checked before any RentCast call is made.
    const inputKey = billing.addressKey(address);
    let ent = null, alreadyCounted = true;
    if (db.enabled()) {
      ent = await entitlementFor(ctx);
      alreadyCounted = await db.analyzedInWindow(who(ctx), ent.window.start, [inputKey]);
      if (!alreadyCounted && ent.limit != null) {
        const resetsAt = ent.window.end.toISOString();
        if (!ctx.lead && ctx.ip && (await db.anonAnalysesByIp(ctx.ip, ent.window.start)) >= ANON_PER_IP) {
          throw httpError(401, 'signup_required', { reason: 'free_used', resetsAt });
        }
        const used = await db.analysesUsed(who(ctx), ent.window.start);
        if (used >= ent.limit) {
          if (!ctx.lead) throw httpError(401, 'signup_required', { reason: 'free_used', resetsAt });
          throw httpError(402, 'limit_reached', { plan: ent.plan.id, interval: ent.interval, used, limit: ent.limit, resetsAt });
        }
      }
    }
    // Optional corrections to the public record; they re-run the value and rent estimates.
    const q = (k) => url.searchParams.get(k);
    const overrides = { bedrooms: q('beds'), bathrooms: q('baths'), squareFootage: q('sqft'), propertyType: q('type') };
    const r = await rentcast.lookupProperty(address, { overrides });
    if (!r.facts && !r.value && !r.rent) throw httpError(404, "Couldn't find that address. Include city, state, and ZIP.");
    if (db.enabled()) {
      await db.recordLookup(ctx.visitorId, ctx.lead && ctx.lead.id, address);
      if (!alreadyCounted) {
        await db.recordAnalysis({ leadId: ctx.lead && ctx.lead.id, visitorId: ctx.visitorId, ip: ctx.ip, inputKey,
          addressKey: billing.addressKey(r.facts && r.facts.formattedAddress || address), plan: ent.plan.id });
      }
      r.usage = await usageFor(ctx);
    }
    if (r.facts && r.facts.latitude) r.usda = usda.classifyPoint(r.facts.longitude, r.facts.latitude);
    return send(res, 200, r);
  }

  if (p === '/api/deals' && req.method === 'GET') {
    requireLead(ctx);
    return send(res, 200, { deals: await db.listDeals(ctx.lead.id) });
  }
  if (p === '/api/deals' && req.method === 'POST') {
    requireLead(ctx);
    const b = await readJson(req, 256 * 1024);
    if (!b.inputs || typeof b.inputs !== 'object') throw httpError(400, 'Missing deal inputs');
    const ent = await entitlementFor(ctx);
    const existing = Number(b.id) && await db.getDeal(ctx.lead.id, Number(b.id));
    if (!existing && ent.plan.savedDeals != null && (await db.countDeals(ctx.lead.id)) >= ent.plan.savedDeals) {
      throw httpError(402, `Your ${ent.plan.name} plan saves up to ${ent.plan.savedDeals} deal${ent.plan.savedDeals === 1 ? '' : 's'}. Delete one or upgrade.`,
        { error: 'upgrade_required', feature: 'savedDeals', plan: ent.plan.id });
    }
    const id = await db.saveDeal(ctx.lead.id, {
      id: Number(b.id) || null, address: clean(b.address, 200), inputs: b.inputs,
      property: b.property || null, summary: b.summary || null,
    });
    return send(res, 200, { id });
  }
  const dealMatch = p.match(/^\/api\/deals\/(\d+)$/);
  if (dealMatch) {
    requireLead(ctx);
    const id = Number(dealMatch[1]);
    if (req.method === 'GET') {
      const d = await db.getDeal(ctx.lead.id, id);
      return d ? send(res, 200, d) : send(res, 404, { error: 'Not found' });
    }
    if (req.method === 'DELETE') { await db.deleteDeal(ctx.lead.id, id); return send(res, 200, { ok: true }); }
  }

  if (p === '/api/finance' && req.method === 'POST') {
    requireLead(ctx);
    if (rateLimited(ctx.ip, 'finance', 5)) throw httpError(429, 'Too many requests. Try again in a minute.');
    const b = await readJson(req, 256 * 1024);
    const details = {
      experience: clean(b.experience, 50), propertiesOwned: clean(b.propertiesOwned, 20), timeline: clean(b.timeline, 50),
      preapproved: clean(b.preapproved, 20), bestTime: clean(b.bestTime, 50), notes: clean(b.notes, 1000),
    };
    // Only attach a deal the requester owns; otherwise save the snapshot they sent.
    let deal = b.dealId ? await db.getDeal(ctx.lead.id, Number(b.dealId)) : null;
    if (!deal && b.deal && b.deal.inputs) {
      const id = await db.saveDeal(ctx.lead.id, { address: clean(b.deal.address, 200), inputs: b.deal.inputs,
        property: b.deal.property || null, summary: b.deal.summary || null });
      deal = await db.getDeal(ctx.lead.id, id);
    }
    const dealId = deal ? Number(deal.id) : null;
    const fr = await db.createFinanceRequest(ctx.lead.id, { dealId, strategy: clean(b.strategy, 30), details });
    notify('finance.requested', {
      id: fr.id, leadId: ctx.lead.id, name: ctx.lead.name, email: ctx.lead.email, phone: ctx.lead.phone,
      contactConsent: ctx.lead.contact_consent, strategy: clean(b.strategy, 30), details,
      address: deal && deal.address, summary: deal && deal.summary,
    });
    return send(res, 200, { ok: true, id: fr.id, dealId });
  }

  if (p === '/api/market' && req.method === 'GET') {
    if (process.env.ACCESS_CODE && !safeEqual(req.headers['x-access-code'] || '', process.env.ACCESS_CODE)) {
      throw httpError(401, 'access_code_required');
    }
    // Costs a RentCast call per new zip, so only signed-in users get it once accounts are on.
    if (db.enabled() && !ctx.lead) throw httpError(401, 'signup_required');
    if (db.enabled()) requirePlanFeature(await entitlementFor(ctx), 'market', 'ZIP market trends are included with Starter and up.');
    if (rateLimited(ctx.ip, 'market', 6)) throw httpError(429, 'Too many requests. Try again in a minute.');
    const zip = String(url.searchParams.get('zip') || '');
    if (!/^\d{5}$/.test(zip)) throw httpError(400, 'Provide a 5-digit ZIP code.');
    const m = await rentcast.marketStats(zip);
    return m ? send(res, 200, m) : send(res, 404, { error: 'No market data for that ZIP.' });
  }
  // ---------- billing ----------
  if (p === '/api/stripe/webhook' && req.method === 'POST') {
    if (!db.enabled() || !stripe.configured()) throw httpError(503, 'Billing not configured');
    const raw = await readRaw(req);
    const event = stripe.verifyWebhook(raw, req.headers['stripe-signature']);
    if (!event) throw httpError(400, 'Invalid signature');
    if (!(await db.claimStripeEvent(event.id, event.type))) return send(res, 200, { received: true, duplicate: true });
    try {
      const o = event.data && event.data.object || {};
      if (event.type === 'checkout.session.completed' && o.mode === 'subscription') {
        const leadId = Number(o.client_reference_id) || null;
        if (leadId && o.customer) await db.setStripeCustomer(leadId, o.customer);
        if (o.subscription) await syncSubscription(o.subscription, leadId);
      } else if (event.type.startsWith('customer.subscription.')) {
        await syncSubscription(o.id);
      } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
        const subId = o.subscription || (o.parent && o.parent.subscription_details && o.parent.subscription_details.subscription);
        if (subId) await syncSubscription(typeof subId === 'string' ? subId : subId.id);
      }
    } catch (err) {
      await db.releaseStripeEvent(event.id); // let Stripe retry
      throw err;
    }
    return send(res, 200, { received: true });
  }

  if (p === '/api/billing/checkout' && req.method === 'POST') {
    requireLead(ctx);
    if (!stripe.configured()) throw httpError(503, 'Subscriptions are not open yet.');
    if (rateLimited(ctx.ip, 'checkout', 10)) throw httpError(429, 'Too many requests. Try again in a minute.');
    const b = await readJson(req);
    const plan = plans.PAID.includes(b.plan) ? b.plan : null;
    const interval = plans.INTERVALS.includes(b.interval) ? b.interval : null;
    if (!plan || !interval) throw httpError(400, 'Choose a plan.');
    const lead = await db.leadById(ctx.lead.id);
    const ent = await entitlementFor(ctx);
    // Already subscribed: plan changes and cancellations happen in Stripe's billing portal (prorated).
    if (ent.sub && lead.stripe_customer_id) {
      const portal = await stripe.call('POST', '/billing_portal/sessions', { customer: lead.stripe_customer_id, return_url: `${APP_URL}/?billing=portal` });
      return send(res, 200, { url: portal.url, portal: true });
    }
    const keys = plans.PAID.flatMap((pl) => plans.INTERVALS.map((iv) => plans.lookupKey(pl, iv)));
    const price = (await stripe.pricesByLookupKey(keys))[plans.lookupKey(plan, interval)];
    if (!price) throw httpError(503, 'That plan is not available yet.');
    let customer = lead.stripe_customer_id;
    if (!customer) {
      const c = await stripe.call('POST', '/customers', { email: lead.email, name: lead.name, metadata: { lead_id: lead.id } },
        { idempotencyKey: `rentiq-customer-${lead.id}` });
      customer = c.id;
      await db.setStripeCustomer(lead.id, customer);
    }
    const tax = process.env.STRIPE_AUTOMATIC_TAX === '1';
    const session = await stripe.call('POST', '/checkout/sessions', {
      mode: 'subscription', customer, client_reference_id: String(lead.id),
      line_items: [{ price: price.id, quantity: 1 }],
      subscription_data: { metadata: { lead_id: lead.id } },
      allow_promotion_codes: 'true',
      success_url: `${APP_URL}/?billing=success`, cancel_url: `${APP_URL}/?billing=cancel#pricing`,
      ...(tax ? { automatic_tax: { enabled: 'true' }, customer_update: { address: 'auto', name: 'auto' }, billing_address_collection: 'required' } : {}),
      ...(process.env.STRIPE_REQUIRE_TOS === '1' ? { consent_collection: { terms_of_service: 'required' } } : {}),
    });
    return send(res, 200, { url: session.url });
  }

  if (p === '/api/billing/portal' && req.method === 'POST') {
    requireLead(ctx);
    if (!stripe.configured()) throw httpError(503, 'Subscriptions are not open yet.');
    const lead = await db.leadById(ctx.lead.id);
    if (!lead.stripe_customer_id) throw httpError(400, 'No billing account yet.');
    const portal = await stripe.call('POST', '/billing_portal/sessions', { customer: lead.stripe_customer_id, return_url: `${APP_URL}/?billing=portal` });
    return send(res, 200, { url: portal.url });
  }

  // Rent cross-checks: our own listing-comps estimate (1 cached RentCast call) + HUD SAFMR (free).
  if (p === '/api/rentcheck' && req.method === 'GET') {
    if (process.env.ACCESS_CODE && !safeEqual(req.headers['x-access-code'] || '', process.env.ACCESS_CODE)) {
      throw httpError(401, 'access_code_required');
    }
    if (rateLimited(ctx.ip, 'rentcheck', 8)) throw httpError(429, 'Too many requests. Try again in a minute.');
    // Part of an analysis, not a standalone product: require one in the last day.
    if (db.enabled() && !(await db.recentAnalysis(who(ctx)))) throw httpError(403, 'Run an analysis first.');
    const q = (k) => url.searchParams.get(k);
    const lat = Number(q('lat')), lng = Number(q('lng'));
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || !lat || !lng) throw httpError(400, 'Provide lat and lng.');
    const o = rentcast.cleanOverrides({ bedrooms: q('beds'), bathrooms: q('baths'), squareFootage: q('sqft'), propertyType: q('type') });
    const zip = /^\d{5}$/.test(q('zip') || '') ? q('zip') : null;
    const subject = { latitude: lat, longitude: lng, formattedAddress: clean(q('address'), 200), ...o };
    const [comps, fmr] = await Promise.all([
      rentcomps.rentCompsCheck(rentcast, subject).catch((e) => { console.error('rentcomps', e.message); return { estimate: null, reason: 'unavailable' }; }),
      hud.safmr({ ...subject, zipCode: zip }).catch((e) => { console.error('hud', e.message); return null; }),
    ]);
    return send(res, 200, { comps, hud: fmr, hudConfigured: hud.configured() });
  }
  // County tax record (NC only; free public data). Part of an analysis, like the rent cross-check.
  if (p === '/api/county' && req.method === 'GET') {
    if (rateLimited(ctx.ip, 'county', 12)) throw httpError(429, 'Too many requests. Try again in a minute.');
    if (db.enabled() && !(await db.recentAnalysis(who(ctx)))) throw httpError(403, 'Run an analysis first.');
    const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
    const state = clean(url.searchParams.get('state'), 2).toUpperCase();
    if (state !== 'NC') return send(res, 200, { record: null, reason: 'unsupported_state' });
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || !lat || !lng) throw httpError(400, 'Provide lat and lng.');
    try {
      const record = await county.countyRecord({ latitude: lat, longitude: lng, address: clean(url.searchParams.get('address'), 200) });
      return send(res, 200, { record });
    } catch (e) {
      console.error('county:', e.message);
      return send(res, 200, { record: null, reason: 'unavailable' });
    }
  }
  if (p === '/api/flood' && req.method === 'GET') {
    if (rateLimited(ctx.ip, 'flood', 20)) throw httpError(429, 'Too many requests. Try again in a minute.');
    const z = await floodZone(url.searchParams.get('lat'), url.searchParams.get('lng'));
    return send(res, 200, z || { zone: null, unavailable: true, label: 'Flood data unavailable right now' });
  }

  if (p === '/api/usda/check' || p === '/api/check') {
    if (rateLimited(ctx.ip, 'usda', 30)) throw httpError(429, 'Too many requests. Try again in a minute.');
    const address = clean(url.searchParams.get('address'), 200);
    if (!address) throw httpError(400, 'Provide ?address=');
    return send(res, 200, await usda.checkAddress(address));
  }
  if (p === '/api/meta') return send(res, 200, usda.meta || {});

  return send(res, 404, { error: 'Not found' });
}

// ---------- admin ----------
function adminAuthorized(req) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw || pw.length < 12) return false; // admin disabled unless a strong password is set
  const m = (req.headers.authorization || '').match(/^Basic (.+)$/);
  if (!m) return false;
  const [user, pass] = Buffer.from(m[1], 'base64').toString().split(/:(.*)/s);
  return user === 'admin' && safeEqual(pass || '', pw);
}

// Emails a one-time sign-in link if the address has an account. Returns whether an email was sent.
const linkSentAt = new Map();
async function sendSignInLink(email) {
  if (!mailer.configured()) return false;
  const last = linkSentAt.get(email) || 0;
  if (Date.now() - last < 60e3) return true; // at most one link per address per minute
  linkSentAt.set(email, Date.now());
  if (linkSentAt.size > 10000) linkSentAt.clear();
  const lead = await db.leadByEmail(email);
  if (!lead) return false;
  const token = await db.createLoginToken(lead.id);
  try {
    await mailer.send({ to: lead.email, ...mailer.signInEmail({ name: lead.name, link: `${APP_URL}/auth?token=${token}` }) });
    return true;
  } catch (err) {
    console.error('sign-in email failed:', err.message);
    return false;
  }
}

async function admin(req, res, url) {
  if (!adminAuthorized(req)) {
    // Don't reveal whether a password is configured.
    return send(res, 401, 'Admin login required.',
      'text/plain', { 'WWW-Authenticate': 'Basic realm="RentIQ admin"' });
  }
  // Rent accuracy test: doesn't need the database. ~4 RentCast calls per new property (cached after).
  if (url.pathname === '/admin/backtest' && req.method === 'GET') {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'admin-backtest.html')), 'text/html; charset=utf-8');
  }
  if (url.pathname === '/admin/backtest' && req.method === 'POST') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) throw httpError(415, 'JSON only');
    const b = await readJson(req, 64 * 1024);
    const rows = backtest.parseRows(b.text).slice(0, 25);
    if (!rows.length) throw httpError(400, 'Paste at least one row.');
    const looked = new Map();
    const look = async (row) => {
      if (!looked.has(row.address)) {
        looked.set(row.address, rentcast.lookupProperty(row.address, { overrides: row }));
      }
      return looked.get(row.address);
    };
    const subj = async (row) => {
      const p = await look(row);
      const f = p.facts || {};
      return { ...f, ...rentcast.cleanOverrides(row) };
    };
    const sources = {
      rentcast: async (row) => { const p = await look(row); return p.rent && p.rent.estimate; },
      listings: async (row) => { const s = await subj(row); return s.latitude ? (await rentcomps.rentCompsCheck(rentcast, s)).estimate : null; },
    };
    if (hud.configured()) sources.hudFloor = async (row) => { const s = await subj(row); const h = await hud.safmr(s); return h && h.rent; };
    return send(res, 200, await backtest.run(rows, sources));
  }
  if (!db.enabled()) return send(res, 503, 'Database not configured (set DATABASE_URL).', 'text/plain');
  if (url.pathname === '/admin/leads.csv') {
    return send(res, 200, toCsv(await db.adminLeads()), 'text/csv', { 'Content-Disposition': 'attachment; filename="rentiq-leads.csv"' });
  }
  if (url.pathname === '/admin/finance.csv') {
    const rows = (await db.adminFinanceRequests()).map((r) => ({ ...r, details: JSON.stringify(r.details), summary: JSON.stringify(r.summary) }));
    return send(res, 200, toCsv(rows), 'text/csv', { 'Content-Disposition': 'attachment; filename="rentiq-finance-requests.csv"' });
  }
  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html')), 'text/html; charset=utf-8');
  }
  if (url.pathname === '/admin/data') {
    return send(res, 200, { leads: await db.adminLeads(), finance: await db.adminFinanceRequests(), subscriptions: await db.adminSubscriptions() });
  }
  return send(res, 404, 'Not found', 'text/plain');
}

// ---------- static ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json' };
function serveStatic(req, res, url) {
  let rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (rel === 'usda') rel = 'usda.html';
  if (rel === 'auth') rel = 'auth.html';
  if (rel === 'admin.html' || rel === 'admin-backtest.html') return send(res, 404, 'Not found', 'text/plain');
  if (rel === 'underwrite.js') return send(res, 200, fs.readFileSync(path.join(__dirname, 'lib/underwrite.js')), MIME['.js']);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return send(res, 404, 'Not found', 'text/plain');
  }
  const ext = path.extname(file);
  // HTML revalidates every time so deploys show up at once; images and text files can be cached for a day.
  const cache = ext === '.html' ? 'no-cache' : 'public, max-age=86400';
  return send(res, 200, fs.readFileSync(file), MIME[ext] || 'application/octet-stream', { 'Cache-Control': cache });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, db: db.enabled() });
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await admin(req, res, url);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url, await context(req, res));
    return serveStatic(req, res, url);
  } catch (err) {
    if (err.status) return send(res, err.status, { error: err.message, ...(err.extra || {}) });
    console.error(err);
    return send(res, 502, { error: 'Something went wrong. A data provider may be down; try again shortly.' });
  }
});

async function refreshIfStale() {
  const age = usda.meta ? Date.now() - Date.parse(usda.meta.fetchedAt) : Infinity;
  if (age < REFRESH_HOURS * 3600e3) return;
  try {
    await usda.refresh();
    console.log(`USDA data refreshed: ${usda.meta.polygonCount} polygons`);
  } catch (err) {
    console.error('USDA refresh failed, keeping cached data:', err.message);
  }
}

(async () => {
  if (fs.existsSync(path.join(DATA_DIR, 'ineligible.geojson'))) usda.load();
  else await usda.refresh();
  refreshIfStale();
  setInterval(refreshIfStale, 3600e3).unref();
  try {
    if (await db.init()) console.log('Database connected; accounts and lead capture enabled.');
    else console.warn('DATABASE_URL not set: accounts, saved deals and lead capture are disabled.');
  } catch (err) {
    console.error('Database connection failed; continuing without accounts:', err.message);
  }
  if (!process.env.RENTCAST_API_KEY) console.warn('RENTCAST_API_KEY not set: property lookups will fail.');
  server.listen(PORT, () => console.log(`RentIQ on http://localhost:${PORT}`));
})();
