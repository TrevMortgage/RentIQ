'use strict';
// US Census Bureau geocoder: free, no key. It interpolates along street address ranges,
// so results are approximate (often tens of meters, sometimes more). That's why the
// checker flags anything near a boundary for manual verification.

const CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';

async function geocodeAddress(address) {
  const p = new URLSearchParams({ address, benchmark: 'Public_AR_Current', format: 'json' });
  const res = await fetch(`${CENSUS_URL}?${p}`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Geocoder HTTP ${res.status}`);
  const body = await res.json();
  const matches = (body.result && body.result.addressMatches) || [];
  return matches.map((m) => ({
    matchedAddress: m.matchedAddress,
    lon: m.coordinates.x,
    lat: m.coordinates.y,
    source: 'census',
  }));
}

module.exports = { geocodeAddress };
