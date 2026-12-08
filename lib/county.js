'use strict';
// County property records for North Carolina, used to cross-check RentCast's facts.
//
// What's actually published (checked Dec 2026):
// - NC OneMap statewide parcels (all 100 counties): tax value (land/building/total), year built,
//   use code, acreage, last sale date. No bedrooms, bathrooms, or square footage.
// - Union County (Property_Tax_Live): heated living area, year built, quality, condition, by parcel.
// - Mecklenburg: no public service exposes beds/baths/sq ft (Polaris shows them to people only).
//
// Matching: a geocoded point can sit on the neighbor's lot, so the site address must start with the house number
// within 250 m. No match means no record (never a neighbor's). Owner names are never requested.

const ONEMAP = 'https://services.nconemap.gov/secure/rest/services/NC1Map_Parcels/MapServer/1/query';
const UNION = 'https://atlas.unioncountync.gov/server/rest/services/Property_Tax_Live/Residential_Costing_Layer/MapServer/1/query';
const cache = new Map();
const TTL = 7 * 86400e3;

async function arcgis(url, params, timeout = 20000) {
  const qs = new URLSearchParams({ f: 'json', returnGeometry: 'false', ...params });
  const res = await fetch(`${url}?${qs}`, { headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'ArcGIS error');
  return (j.features || []).map((f) => f.attributes);
}

const houseNumber = (address) => { const m = /^\s*(\d+[A-Za-z]?)\b/.exec(String(address || '')); return m ? m[1].toUpperCase() : null; };
const num = (v) => (v == null || v === '' || Number(v) === 0 ? null : Number(v));

// Pure: Union structure rows -> main building summary. Exported for tests.
// Uses the latest tax year, dedupes rows per structure, and treats the largest structure as the house.
function summarizeUnion(rows) {
  if (!rows || !rows.length) return null;
  const year = Math.max(...rows.map((r) => Number(r.Tax_year) || 0));
  const byId = new Map();
  for (const r of rows) if ((Number(r.Tax_year) || 0) === year && !byId.has(r.structure_id)) byId.set(r.structure_id, r);
  const structs = [...byId.values()].filter((r) => r.gross_living_area > 0).sort((a, b) => b.gross_living_area - a.gross_living_area);
  if (!structs.length) return null;
  const main = structs[0];
  return {
    livingArea: Math.round(main.gross_living_area), yearBuilt: num(main.year_built), quality: main.quality_description || null,
    condition: main.condition_description || null, style: main.structure_style || null, structures: structs.length, taxYear: year,
  };
}

async function countyRecord({ latitude, longitude, address }) {
  const hn = houseNumber(address);
  if (!latitude || !longitude || !hn) return null;
  const key = `${Number(latitude).toFixed(5)},${Number(longitude).toFixed(5)},${hn}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;

  const rows = await arcgis(ONEMAP, {
    geometry: `${longitude},${latitude}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
    distance: '250', units: 'esriSRUnit_Meter', where: `siteadd LIKE '${hn.replace(/[^0-9A-Z]/g, '')} %'`,
    outFields: 'parno,siteadd,improvval,landval,parval,parvaltype,structyear,parusedesc,gisacres,saledate,cntyname,stcntyfips,reviseyear,sourceagnt',
  });
  let value = null;
  if (rows.length === 1) {
    const r = rows[0];
    value = {
      parcelId: r.parno, county: r.cntyname, fips: r.stcntyfips, siteAddress: r.siteadd,
      taxValue: { land: num(r.landval), building: num(r.improvval), total: num(r.parval), type: r.parvaltype || null },
      yearBuilt: num(r.structyear), use: r.parusedesc || null, acres: r.gisacres ? Math.round(r.gisacres * 100) / 100 : null,
      lastSaleDate: r.saledate ? new Date(r.saledate).toISOString().slice(0, 10) : null,
      recordYear: r.reviseyear || null, source: r.sourceagnt || `${r.cntyname} County`,
      building: null, publishesSize: false,
    };
    if (r.stcntyfips === '37179' && r.parno) {
      try {
        const u = summarizeUnion(await arcgis(UNION, {
          where: `parcel_number='${String(r.parno).replace(/'/g, '')}'`,
          outFields: 'parcel_number,Tax_year,structure_id,structure_style,gross_living_area,year_built,quality_description,condition_description',
        }));
        if (u) { value.building = u; value.publishesSize = true; }
      } catch (e) { console.error('union county:', e.message); }
    }
  } else if (rows.length > 1) {
    value = { ambiguous: true, count: rows.length };
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { countyRecord, summarizeUnion, houseNumber };
