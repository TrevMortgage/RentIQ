'use strict';
// RentCast API client with an on-disk cache so repeat lookups don't burn quota.
// Key: RENTCAST_API_KEY env var. Docs: https://developers.rentcast.io
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const BASE = 'https://api.rentcast.io/v1';
const CACHE_DIR = process.env.RENTIQ_CACHE_DIR || path.join(__dirname, '..', 'data', 'cache');
const CACHE_DAYS = Number(process.env.RENTCAST_CACHE_DAYS || 30);

let callsThisProcess = 0;

async function get(endpoint, params, { apiKey = process.env.RENTCAST_API_KEY, useCache = true } = {}) {
  if (!apiKey) throw new Error('RENTCAST_API_KEY is not set');
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const url = `${BASE}${endpoint}?${qs}`;
  const key = crypto.createHash('sha1').update(url).digest('hex');
  const file = path.join(CACHE_DIR, `${key}.json`);

  // Postgres cache when available (survives redeploys); local files otherwise.
  if (useCache && db.enabled()) {
    const cached = await db.cacheGet(key, CACHE_DAYS);
    if (cached) return { ...cached, fromCache: true };
  } else if (useCache && fs.existsSync(file)) {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() - cached.fetchedAt < CACHE_DAYS * 86400e3) return { ...cached, fromCache: true };
  }

  const res = await fetch(url, {
    // identity: some proxies mishandle compressed responses; payloads are small.
    headers: { 'X-Api-Key': apiKey, Accept: 'application/json', 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(60000),
  });
  callsThisProcess++;
  const text = await res.text();
  // 404 = no record; 400 = RentCast couldn't parse/locate the address. Neither is cached.
  if (res.status === 404 || res.status === 400) {
    return { data: null, fetchedAt: Date.now(), fromCache: false, notFound: true, message: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(`RentCast ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`);
  const entry = { url: url.replace(BASE, ''), fetchedAt: Date.now(), data: JSON.parse(text), totalCount: res.headers.get('x-total-count') };
  if (db.enabled()) await db.cachePut(key, entry);
  else { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(entry)); }
  return { ...entry, fromCache: false };
}

// Latest-year value from RentCast's {"2023": {...}, "2024": {...}} maps.
function latest(map, field) {
  if (!map) return null;
  const years = Object.keys(map).sort();
  return years.length ? { year: Number(years[years.length - 1]), value: map[years[years.length - 1]][field] } : null;
}

// One address -> property facts + value estimate + long-term rent estimate (up to 3 API calls, cached).
async function lookupProperty(address, opts = {}) {
  const prop = await get('/properties', { address }, opts);
  const p = Array.isArray(prop.data) ? prop.data[0] : prop.data;
  const facts = p ? {
    formattedAddress: p.formattedAddress, latitude: p.latitude, longitude: p.longitude,
    county: p.county, propertyType: p.propertyType, bedrooms: p.bedrooms, bathrooms: p.bathrooms,
    squareFootage: p.squareFootage, lotSize: p.lotSize, yearBuilt: p.yearBuilt,
    hoaMo: p.hoa && p.hoa.fee, lastSalePrice: p.lastSalePrice, lastSaleDate: p.lastSaleDate,
    propertyTax: latest(p.propertyTaxes, 'total'), assessedValue: latest(p.taxAssessments, 'value'),
  } : null;

  // Pass known attributes so the AVMs pick better comps.
  const attrs = facts ? {
    propertyType: facts.propertyType, bedrooms: facts.bedrooms, bathrooms: facts.bathrooms,
    squareFootage: facts.squareFootage,
  } : {};
  const [value, rent] = await Promise.all([
    get('/avm/value', { address, ...attrs, compCount: 10 }, opts),
    get('/avm/rent/long-term', { address, ...attrs, compCount: 10 }, opts),
  ]);
  const comps = (list, priceKey = 'price') => (list || []).map((c) => ({
    address: c.formattedAddress, price: c[priceKey], bedrooms: c.bedrooms, bathrooms: c.bathrooms,
    squareFootage: c.squareFootage, distanceMi: c.distance, daysOld: c.daysOld, status: c.status,
    listingType: c.listingType, correlation: c.correlation,
  }));
  return {
    address,
    facts,
    value: value.data && { estimate: value.data.price, low: value.data.priceRangeLow, high: value.data.priceRangeHigh,
      comps: comps(value.data.comparables) },
    rent: rent.data && { estimate: rent.data.rent, low: rent.data.rentRangeLow, high: rent.data.rentRangeHigh,
      comps: comps(rent.data.comparables) },
    source: 'RentCast',
    fetchedAt: new Date(Math.min(prop.fetchedAt, value.fetchedAt, rent.fetchedAt)).toISOString(),
    apiCallsUsed: [prop, value, rent].filter((x) => !x.fromCache).length,
  };
}

async function fetchSaleListings(query, { maxCalls = 5, ...opts } = {}) {
  const listings = [];
  let calls = 0, total = null;
  for (let offset = 0; calls < maxCalls; offset += 500) {
    const r = await get('/listings/sale', { ...query, status: 'Active', limit: 500, offset,
      includeTotalCount: offset === 0 ? 'true' : undefined }, opts);
    if (!r.fromCache) calls++;
    if (offset === 0) total = Number(r.totalCount) || null;
    listings.push(...(r.data || []));
    if (!r.data || r.data.length < 500) break;
  }
  return { listings, calls, total, complete: total === null || listings.length >= total };
}

module.exports = { get, lookupProperty, fetchSaleListings, callCount: () => callsThisProcess };
