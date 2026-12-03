'use strict';
// HUD Small Area Fair Market Rents (SAFMR) by ZIP and bedroom count: a free, government
// sanity check on rent. FMRs are set near the 40th percentile of gross rent (rent plus
// utilities) for standard-quality units, so treat them as a floor, not as market rent for a
// large or updated home. Needs a free token from https://www.huduser.gov/portal/dataset/fmr-api.html
// stored in the HUD_API_TOKEN env var. Off when the token is missing.
//
// County FIPS comes from the Census geocoder (free, no key).

const HUD = 'https://www.huduser.gov/hudapi/public/fmr';
const CENSUS = 'https://geocoding.geo.census.gov/geocoder/geographies/coordinates';
const BED_KEYS = ['Efficiency', 'One-Bedroom', 'Two-Bedroom', 'Three-Bedroom', 'Four-Bedroom'];
const cache = new Map();
const DAY = 86400e3;

function configured() { return !!process.env.HUD_API_TOKEN; }

async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  if (value) cache.set(key, { at: Date.now(), value });
  return value;
}

async function countyFips(lat, lng) {
  const key = `fips:${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  return cached(key, 30 * DAY, async () => {
    const qs = new URLSearchParams({ x: lng, y: lat, benchmark: 'Public_AR_Current', vintage: 'Current_Current', layers: 'Counties', format: 'json' });
    const res = await fetch(`${CENSUS}?${qs}`, { headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const j = await res.json();
    const c = j && j.result && j.result.geographies && j.result.geographies.Counties && j.result.geographies.Counties[0];
    return c ? { fips: c.GEOID, name: c.NAME } : null;
  });
}

// Pure: HUD fmr/data response + zip + beds -> one number. Exported for tests.
// Small-area counties return data.basicdata as an array of ZIP rows (plus one "MSA level" row);
// other counties return a single object.
function pickRent(body, zip, bedrooms) {
  const d = body && body.data;
  if (!d || !d.basicdata) return null;
  const rows = Array.isArray(d.basicdata) ? d.basicdata : [d.basicdata];
  const smallArea = String(d.smallarea_status) === '1';
  let row = smallArea ? rows.find((r) => String(r.zip_code) === String(zip)) : null;
  let level = row ? 'zip' : null;
  if (!row) { row = rows.find((r) => r.zip_code === 'MSA level') || rows[0]; level = smallArea ? 'metro' : 'county'; }
  if (!row) return null;
  const beds = Math.max(0, Math.min(4, Math.round(Number(bedrooms) || 0)));
  const val = Number(row[BED_KEYS[beds]]);
  if (!Number.isFinite(val) || val <= 0) return null;
  // HUD: each bedroom above 4 adds 15% to the 4-bedroom FMR.
  const extra = Math.max(0, Math.round(Number(bedrooms) || 0) - 4);
  return {
    rent: Math.round(val * (1 + 0.15 * extra)), bedrooms: beds + extra, level,
    year: d.year, area: d.metro_name || d.area_name || d.county_name || null,
    byBedrooms: BED_KEYS.map((k, i) => ({ bedrooms: i, rent: Number(row[k]) || null })),
  };
}

async function safmr({ latitude, longitude, zipCode, bedrooms }) {
  if (!configured() || !latitude || !longitude) return null;
  const county = await countyFips(latitude, longitude);
  if (!county) return null;
  const body = await cached(`hud:${county.fips}`, 7 * DAY, async () => {
    const res = await fetch(`${HUD}/data/${county.fips}99999`, {
      headers: { Authorization: `Bearer ${process.env.HUD_API_TOKEN}`, Accept: 'application/json', 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) { console.error(`HUD FMR HTTP ${res.status} for ${county.fips}`); return null; }
    return res.json();
  });
  const r = pickRent(body, zipCode, bedrooms);
  return r && { ...r, county: county.name, source: 'HUD Small Area Fair Market Rent' };
}

module.exports = { configured, countyFips, safmr, pickRent };
