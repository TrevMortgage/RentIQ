'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { monthWindow, fromLookupKey, PLANS } = require('../lib/plans');
const { entitlement, addressKey } = require('../lib/billing');
const stripe = require('../lib/stripe');

const iso = (d) => d.toISOString().slice(0, 10);

test('allowance window: calendar month for free, anchored month for paid (also on annual plans)', () => {
  const free = monthWindow(null, new Date('2026-12-04T10:00:00Z'));
  assert.deepStrictEqual([iso(free.start), iso(free.end)], ['2026-12-01', '2027-01-01']);
  // Annual plan started Jan 31: monthly windows clamp to month end (Feb 28) and keep the 31st anchor.
  const a = new Date('2026-01-31T15:00:00Z');
  assert.deepStrictEqual([iso(monthWindow(a, new Date('2026-02-10T00:00:00Z')).start), iso(monthWindow(a, new Date('2026-02-10T00:00:00Z')).end)], ['2026-01-31', '2026-02-28']);
  assert.deepStrictEqual([iso(monthWindow(a, new Date('2026-03-15T00:00:00Z')).start), iso(monthWindow(a, new Date('2026-03-15T00:00:00Z')).end)], ['2026-02-28', '2026-03-31']);
  const w = monthWindow(new Date('2026-06-15T12:00:00Z'), new Date('2026-12-15T11:59:00Z'));
  assert.deepStrictEqual([iso(w.start), iso(w.end)], ['2026-11-15', '2026-12-15']);
});

test('entitlement: best active subscription wins; canceled falls back to free; annual gets the bonus', () => {
  const lead = { id: 1, email: 'a@b.com' };
  assert.strictEqual(entitlement(lead, []).plan.id, 'free');
  assert.strictEqual(entitlement(lead, []).limit, 1);
  const subs = [
    { plan: 'starter', billing_interval: 'month', status: 'canceled', current_period_start: new Date() },
    { plan: 'investor', billing_interval: 'year', status: 'active', current_period_start: new Date('2026-11-20T00:00:00Z') },
  ];
  const e = entitlement(lead, subs, new Date('2026-12-04T00:00:00Z'));
  assert.strictEqual(e.plan.id, 'investor');
  assert.strictEqual(e.limit, 30);
  assert.strictEqual(iso(e.window.start), '2026-11-20');
  assert.strictEqual(entitlement(lead, [{ plan: 'starter', billing_interval: 'month', status: 'past_due' }]).limit, 5);
  assert.strictEqual(entitlement(lead, [{ plan: 'pro', billing_interval: 'month', status: 'unpaid' }]).plan.id, 'free');
  process.env.OWNER_EMAILS = 'Owner@Example.com';
  assert.strictEqual(entitlement({ email: 'owner@example.com' }, []).limit, null);
  delete process.env.OWNER_EMAILS;
});

test('plans: confirmed prices and allowances', () => {
  assert.deepStrictEqual([PLANS.starter.price, PLANS.investor.price, PLANS.pro.price],
    [{ month: 6.99, year: 76.99 }, { month: 19.99, year: 219 }, { month: 49, year: 539 }]);
  assert.deepStrictEqual([PLANS.free.analyses.month, PLANS.starter.analyses, PLANS.investor.analyses, PLANS.pro.analyses],
    [1, { month: 5, year: 6 }, { month: 25, year: 30 }, { month: 75, year: 85 }]);
  assert.deepStrictEqual(fromLookupKey('investor_year'), { plan: 'investor', interval: 'year' });
  assert.strictEqual(fromLookupKey('free_month'), null);
});

test('address key: same property typed differently matches', () => {
  assert.strictEqual(addressKey('3038 Windsor Meadow Lane, Matthews, North Carolina 28105'), addressKey('3038 windsor meadow ln matthews nc 28105'));
});

test('webhook signature: valid accepted; tampered, wrong secret, or stale rejected', () => {
  const secret = 'whsec_test', body = JSON.stringify({ id: 'evt_1', type: 'x' });
  const t = Math.floor(Date.now() / 1000);
  const sig = (b, s = secret, ts = t) => `t=${ts},v1=${crypto.createHmac('sha256', s).update(`${ts}.${b}`).digest('hex')}`;
  assert.strictEqual(stripe.verifyWebhook(body, sig(body), secret).id, 'evt_1');
  assert.strictEqual(stripe.verifyWebhook(body + ' ', sig(body), secret), null);
  assert.strictEqual(stripe.verifyWebhook(body, sig(body, 'whsec_other'), secret), null);
  assert.strictEqual(stripe.verifyWebhook(body, sig(body, secret, t - 600), secret), null);
  assert.strictEqual(stripe.verifyWebhook(body, 'garbage', secret), null);
});

test('stripe form encoding and subscription normalization across API versions', () => {
  const enc = new URLSearchParams(stripe.encode({ line_items: [{ price: 'p_1', quantity: 1 }], metadata: { lead_id: 7 }, skip: undefined })).toString();
  assert.strictEqual(enc, 'line_items%5B0%5D%5Bprice%5D=p_1&line_items%5B0%5D%5Bquantity%5D=1&metadata%5Blead_id%5D=7');
  const newer = stripe.summarize({ id: 's', customer: 'c', status: 'active', metadata: { lead_id: '7' }, items: { data: [
    { current_period_start: 1764547200, current_period_end: 1767225600, price: { id: 'p', lookup_key: 'starter_month', unit_amount: 699, recurring: { interval: 'month' } } }] } });
  assert.strictEqual(newer.lookupKey, 'starter_month');
  assert.strictEqual(newer.leadId, 7);
  assert.ok(newer.currentPeriodStart instanceof Date);
});
