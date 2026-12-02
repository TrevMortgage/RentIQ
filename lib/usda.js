'use strict';
// Downloads USDA Rural Development SFH/MFH ineligible-area polygons for the configured area
// from USDA's own live ArcGIS service (the same data behind eligibility.sc.egov.usda.gov).

const fs = require('fs');
const path = require('path');

const LAYER_URL =
  'https://rdgdwe.sc.egov.usda.gov/arcgis/rest/services/Eligibility/Eligibility/MapServer/4';
// North Carolina bounding box (lon/lat). Polygons that cross into SC/VA/TN/GA are included; that's fine.
const DEFAULT_BBOX = [-84.33, 33.84, -75.46, 36.59];
const PAGE = 200;

function queryUrl(bbox, extra) {
  const geom = JSON.stringify({
    xmin: bbox[0], ymin: bbox[1], xmax: bbox[2], ymax: bbox[3], spatialReference: { wkid: 4326 },
  });
  const p = new URLSearchParams({
    where: '1=1',
    geometry: geom,
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    ...extra,
  });
  return `${LAYER_URL}/query?${p}`;
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`USDA service HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`USDA service error: ${JSON.stringify(body.error)}`);
  return body;
}

async function downloadIneligibleAreas({ bbox = DEFAULT_BBOX, dataDir } = {}) {
  const { count } = await getJson(queryUrl(bbox, { returnCountOnly: 'true', f: 'json' }));
  if (!count) throw new Error('USDA service returned 0 polygons; refusing to overwrite cached data');

  const features = [];
  for (let offset = 0; offset < count; offset += PAGE) {
    const page = await getJson(queryUrl(bbox, {
      outFields: 'OBJECTID,EDIT_DATE,EFFECTIVE_DATE',
      outSR: '4326',
      orderByFields: 'OBJECTID',
      resultOffset: String(offset),
      resultRecordCount: String(PAGE),
      f: 'geojson',
    }));
    features.push(...page.features);
  }
  if (features.length !== count) {
    throw new Error(`Expected ${count} polygons, got ${features.length}; refusing to overwrite cached data`);
  }

  const latestEdit = Math.max(...features.map((f) => f.properties.EDIT_DATE || 0));
  const meta = {
    source: LAYER_URL,
    bbox,
    polygonCount: count,
    fetchedAt: new Date().toISOString(),
    usdaLatestEditDate: latestEdit ? new Date(latestEdit).toISOString() : null,
  };

  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = path.join(dataDir, 'ineligible.geojson.tmp');
    fs.writeFileSync(tmp, JSON.stringify({ type: 'FeatureCollection', features }));
    fs.renameSync(tmp, path.join(dataDir, 'ineligible.geojson'));
    fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify(meta, null, 2));
  }
  return { features, meta };
}

// Ask USDA's server directly whether a point is inside an ineligible polygon.
// Used for spot-check verification of the local index, not on the hot path.
async function serverSideCheck(lon, lat) {
  const p = new URLSearchParams({
    geometry: `${lon},${lat}`,
    geometryType: 'esriGeometryPoint',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    returnIdsOnly: 'true',
    f: 'json',
  });
  const body = await getJson(`${LAYER_URL}/query?${p}`);
  const ids = body.objectIds || [];
  return { inIneligibleArea: ids.length > 0, ids };
}

module.exports = { downloadIneligibleAreas, serverSideCheck, LAYER_URL, DEFAULT_BBOX };
