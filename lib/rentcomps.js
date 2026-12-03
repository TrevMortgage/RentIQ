'use strict';
// Second opinion on long-term rent, built from actual rental listings near the subject
// (RentCast /listings/rental/long-term), filtered to homes that look like the subject.
// This is a different method from RentCast's rent AVM: we pick the comps and show every one,
// so a user can see exactly why the number is what it is.

const MI = 3958.8;
function distanceMi(a, b) {
  const r = (d) => d * Math.PI / 180;
  const dLat = r(b.latitude - a.latitude), dLng = r(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.latitude)) * Math.cos(r(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * MI * Math.asin(Math.sqrt(h));
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

const HOUSE = new Set(['Single Family', 'Townhouse', 'Manufactured']);
const sameKind = (a, b) => !a || !b || a === b || (HOUSE.has(a) && HOUSE.has(b) && (a === 'Single Family') === (b === 'Single Family'));

// Pure: listings + subject -> estimate. Exported for tests.
// Size matters more than bedroom count for rent in suburban single-family, and rent per sqft falls
// as homes get bigger, so we keep comps within +/-25% of the subject's size and scale by $/sqft.
function estimateFromListings(listings, subject, { now = Date.now(), maxAgeDays = 365 } = {}) {
  const s = subject;
  if (!s || !s.latitude || !s.longitude) return { estimate: null, reason: 'no_location' };
  const rows = [];
  for (const l of listings || []) {
    if (!l || !(l.price > 300) || !l.latitude || !l.longitude) continue;
    if (s.formattedAddress && l.formattedAddress === s.formattedAddress) continue;
    const seen = Date.parse(l.removedDate || l.lastSeenDate || l.listedDate || '');
    const ageDays = Number.isFinite(seen) ? (now - seen) / 86400e3 : null;
    if (ageDays != null && ageDays > maxAgeDays) continue;
    rows.push({
      address: l.formattedAddress, price: l.price, bedrooms: l.bedrooms, bathrooms: l.bathrooms,
      squareFootage: l.squareFootage, propertyType: l.propertyType, status: l.status,
      listedDate: l.listedDate, removedDate: l.removedDate, daysOnMarket: l.daysOnMarket,
      latitude: l.latitude, longitude: l.longitude,
      distanceMi: Math.round(distanceMi(s, l) * 100) / 100, ageDays: ageDays == null ? null : Math.round(ageDays),
    });
  }

  const tiers = [
    { radius: 2, sizeBand: 0.25, bedBand: 1 },
    { radius: 4, sizeBand: 0.25, bedBand: 1 },
    { radius: 6, sizeBand: 0.35, bedBand: 1 },
  ];
  let picked = [], tier = null;
  for (const t of tiers) {
    picked = rows.filter((c) => c.distanceMi <= t.radius && sameKind(s.propertyType, c.propertyType)
      && (s.bedrooms == null || c.bedrooms == null || Math.abs(c.bedrooms - s.bedrooms) <= t.bedBand)
      && (!s.squareFootage || (c.squareFootage && Math.abs(c.squareFootage - s.squareFootage) / s.squareFootage <= t.sizeBand)));
    tier = t;
    if (picked.length >= 5) break;
  }
  if (picked.length < 3) return { estimate: null, reason: 'too_few_comps', count: picked.length, candidates: rows.length };

  // Weight closer, fresher, closer-in-size comps more.
  const w = (c) => 1 / (0.25 + c.distanceMi) * (c.ageDays == null ? 0.7 : c.ageDays <= 120 ? 1 : 0.6)
    * (s.squareFootage && c.squareFootage ? 1 / (0.1 + Math.abs(c.squareFootage - s.squareFootage) / s.squareFootage) : 1);
  picked.forEach((c) => { c.weight = w(c); });
  picked.sort((a, b) => b.weight - a.weight);
  const comps = picked.slice(0, 12);

  let estimate, method, low, high;
  const withSize = comps.filter((c) => c.squareFootage);
  if (s.squareFootage && withSize.length >= 3) {
    const ppsf = withSize.map((c) => c.price / c.squareFootage).sort((a, b) => a - b);
    const tw = withSize.reduce((t, c) => t + c.weight, 0);
    const wppsf = withSize.reduce((t, c) => t + c.weight * c.price / c.squareFootage, 0) / tw;
    estimate = wppsf * s.squareFootage;
    method = 'weighted rent per sq ft';
    low = quantile(ppsf, 0.25) * s.squareFootage; high = quantile(ppsf, 0.75) * s.squareFootage;
  } else {
    const prices = comps.map((c) => c.price).sort((a, b) => a - b);
    estimate = quantile(prices, 0.5); low = quantile(prices, 0.25); high = quantile(prices, 0.75);
    method = 'median rent';
  }
  const r5 = (x) => Math.round(x / 5) * 5;
  comps.forEach((c) => { delete c.weight; });
  return {
    estimate: r5(estimate), low: r5(low), high: r5(high), method,
    count: comps.length, candidates: rows.length,
    criteria: { radiusMi: tier.radius, sizeBandPct: tier.sizeBand * 100, bedBand: tier.bedBand },
    comps,
  };
}

// One RentCast call (cached): active + recently removed listings within 6 miles.
async function rentCompsCheck(rentcast, subject) {
  const r = await rentcast.get('/listings/rental/long-term', {
    latitude: Number(subject.latitude).toFixed(4), longitude: Number(subject.longitude).toFixed(4),
    radius: 6, limit: 500,
  });
  const out = estimateFromListings(r.data || [], subject);
  out.source = 'RentCast rental listings';
  out.fetchedAt = new Date(r.fetchedAt).toISOString();
  return out;
}

module.exports = { estimateFromListings, rentCompsCheck, distanceMi };
