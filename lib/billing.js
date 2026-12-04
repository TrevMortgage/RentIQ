'use strict';
// Plan entitlements: which plan an account is on right now and its current allowance window.
const { PLANS, ACTIVE_STATUSES, monthWindow } = require('./plans');

const ownerEmails = () => new Set(String(process.env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean));

// subs: rows from db.subscriptionsForLead. Picks the best active subscription.
function entitlement(lead, subs = [], now = new Date()) {
  if (lead && ownerEmails().has(String(lead.email || '').toLowerCase())) {
    // You and your staff: unlimited. Not for comping agents or referral partners (RESPA Section 8).
    return { plan: PLANS.pro, interval: 'month', status: 'owner', owner: true, limit: null, window: monthWindow(null, now), sub: null };
  }
  const active = subs
    .filter((s) => ACTIVE_STATUSES.has(s.status) && PLANS[s.plan])
    .sort((a, b) => PLANS[b.plan].rank - PLANS[a.plan].rank)[0];
  if (active) {
    const plan = PLANS[active.plan], interval = active.billing_interval === 'year' ? 'year' : 'month';
    return {
      plan, interval, status: active.status, limit: plan.analyses[interval], sub: active,
      window: monthWindow(active.current_period_start || null, now),
    };
  }
  return { plan: PLANS.free, interval: 'month', status: 'free', limit: PLANS.free.analyses.month, window: monthWindow(null, now), sub: null };
}

// Typed address -> key used to recognize repeat analyses of the same property.
function addressKey(s) {
  return String(s || '').toLowerCase()
    .replace(/[.,#]/g, ' ')
    .replace(/\b(street)\b/g, 'st').replace(/\b(lane)\b/g, 'ln').replace(/\b(road)\b/g, 'rd').replace(/\b(drive)\b/g, 'dr')
    .replace(/\b(avenue)\b/g, 'ave').replace(/\b(court)\b/g, 'ct').replace(/\b(circle)\b/g, 'cir').replace(/\b(boulevard)\b/g, 'blvd')
    .replace(/\b(north carolina)\b/g, 'nc')
    .replace(/\s+/g, ' ').trim();
}

module.exports = { entitlement, addressKey, ownerEmails };
