'use strict';
// Subscription tiers. Prices shown on the site come from here; what customers are actually charged
// comes from Stripe. Each Stripe price must carry the matching lookup key (e.g. "investor_year").
// Raising a price later: create the new price in Stripe and transfer the lookup key to it. Existing
// subscribers stay on their old price (founding-member pricing), new checkouts get the new one.

const PLANS = {
  free: {
    id: 'free', name: 'Free', rank: 0,
    price: { month: 0, year: 0 },
    analyses: { month: 1, year: 1 },
    strEstimates: 0, savedDeals: 1, market: false, pdf: false, brandedPdf: false,
  },
  starter: {
    id: 'starter', name: 'Starter', rank: 1,
    price: { month: 6.99, year: 76.99 },
    analyses: { month: 5, year: 6 },
    strEstimates: 0, savedDeals: 15, market: true, pdf: true, brandedPdf: false,
  },
  investor: {
    id: 'investor', name: 'Investor', rank: 2, popular: true,
    price: { month: 19.99, year: 219 },
    analyses: { month: 25, year: 30 },
    strEstimates: 5, savedDeals: null, market: true, pdf: true, brandedPdf: false,
  },
  pro: {
    id: 'pro', name: 'Pro', rank: 3,
    price: { month: 49, year: 539 },
    analyses: { month: 75, year: 85 },
    strEstimates: 20, savedDeals: null, market: true, pdf: true, brandedPdf: true,
  },
};
const PAID = ['starter', 'investor', 'pro'];
const INTERVALS = ['month', 'year'];

// Subscriptions in these states keep paid access. past_due = Stripe is still retrying the card.
const ACTIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);

const lookupKey = (plan, interval) => `${plan}_${interval}`;
function fromLookupKey(key) {
  const m = /^(starter|investor|pro)_(month|year)$/.exec(String(key || ''));
  return m ? { plan: m[1], interval: m[2] } : null;
}

// Allowances are monthly even on annual plans. The month window is anchored to the subscription's
// start date (a plan that started Jan 15 resets on the 15th). Free accounts use calendar months (UTC).
function addMonthsUTC(d, n) {
  const day = d.getUTCDate();
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}
function monthWindow(anchor, now = new Date()) {
  if (!anchor) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return { start, end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
  }
  const a = new Date(anchor);
  if (a > now) return { start: a, end: addMonthsUTC(a, 1) };
  let months = (now.getUTCFullYear() - a.getUTCFullYear()) * 12 + (now.getUTCMonth() - a.getUTCMonth());
  let start = addMonthsUTC(a, months);
  if (start > now) start = addMonthsUTC(a, --months);
  return { start, end: addMonthsUTC(a, months + 1) };
}

// Public catalog for the pricing page (no internals).
function catalog() {
  return ['free', ...PAID].map((id) => {
    const p = PLANS[id];
    return { id, name: p.name, popular: !!p.popular, price: p.price, analyses: p.analyses, strEstimates: p.strEstimates,
      savedDeals: p.savedDeals, market: p.market, pdf: p.pdf, brandedPdf: p.brandedPdf };
  });
}

module.exports = { PLANS, PAID, INTERVALS, ACTIVE_STATUSES, lookupKey, fromLookupKey, monthWindow, addMonthsUTC, catalog };
