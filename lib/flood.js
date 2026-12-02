'use strict';
// FEMA National Flood Hazard Layer lookup (public ArcGIS service, no key). Fails soft: returns null on any error.
const URL_BASE = 'https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query';
const cache = new Map();

// Zones starting with A or V are Special Flood Hazard Areas: flood insurance is required with a federally backed mortgage.
function describe(zone, subtype, sfha) {
  if (!zone) return null;
  const z = String(zone).toUpperCase();
  const highRisk = sfha === 'T' || /^(A|V)/.test(z);
  let label;
  if (/^V/.test(z)) label = 'High-risk coastal flood zone';
  else if (/^A/.test(z)) label = 'High-risk flood zone (Special Flood Hazard Area)';
  else if (z === 'X' && /0\.2 PCT/i.test(subtype || '')) label = 'Moderate risk (0.2% annual chance)';
  else if (z === 'X') label = 'Minimal flood risk';
  else if (z === 'D') label = 'Undetermined risk';
  else label = 'Flood zone ' + z;
  return { zone: z, subtype: subtype || null, highRisk, label };
}

async function floodZone(lat, lng) {
  lat = Number(lat); lng = Number(lng);
  if (!isFinite(lat) || !isFinite(lng)) return null;
  const key = lat.toFixed(5) + ',' + lng.toFixed(5);
  if (cache.has(key)) return cache.get(key);
  const qs = new URLSearchParams({
    f: 'json', geometry: `${lng},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects', outFields: 'FLD_ZONE,ZONE_SUBTY,SFHA_TF', returnGeometry: 'false',
  });
  // FEMA's service is slow or flaky on a cold first request, so try twice.
  for (let attempt = 0; attempt < 2; attempt++) {
    const j = await query(qs, attempt === 0 ? 10000 : 15000);
    if (!j) continue;
    const a = j.features && j.features[0] && j.features[0].attributes;
    const out = a ? describe(a.FLD_ZONE, a.ZONE_SUBTY, a.SFHA_TF) : { zone: null, highRisk: false, label: 'No FEMA flood map at this point' };
    if (cache.size > 5000) cache.clear();
    cache.set(key, out);
    return out;
  }
  return null;
}

async function query(qs, timeoutMs) {
  try {
    const res = await fetch(`${URL_BASE}?${qs}`, { headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const j = await res.json();
    return j && !j.error ? j : null;
  } catch (_) { return null; }
}

module.exports = { floodZone, describe };
