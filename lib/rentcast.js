'use strict';
// RentCast sale-listings client. Key comes from RENTCAST_API_KEY (Render env var in production).
// Docs: https://developers.rentcast.io/reference/sale-listings  (max 500 listings per call)
// Every call counts against the monthly quota, so callers should pass a hard maxCalls.

const BASE = 'https://api.rentcast.io/v1/listings/sale';
const PAGE = 500;

async function fetchSaleListings(query, { maxCalls = 5, apiKey = process.env.RENTCAST_API_KEY } = {}) {
  if (!apiKey) throw new Error('RENTCAST_API_KEY is not set');
  const listings = [];
  let calls = 0;
  let total = null;
  for (let offset = 0; calls < maxCalls; offset += PAGE) {
    const p = new URLSearchParams({ ...query, status: 'Active', limit: String(PAGE), offset: String(offset) });
    if (offset === 0) p.set('includeTotalCount', 'true');
    const res = await fetch(`${BASE}?${p}`, {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(120000),
    });
    calls++;
    if (!res.ok) throw new Error(`RentCast HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    if (offset === 0) total = Number(res.headers.get('x-total-count')) || null;
    const page = await res.json();
    listings.push(...page);
    if (page.length < PAGE) break;
  }
  return { listings, calls, total, complete: total === null || listings.length >= total };
}

module.exports = { fetchSaleListings };
