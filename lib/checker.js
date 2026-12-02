'use strict';
const fs = require('fs');
const path = require('path');
const { IneligibleIndex } = require('./geo');
const { geocodeAddress } = require('./geocode');
const { downloadIneligibleAreas } = require('./usda');

// Geocoded points can be off by tens of meters (more in rural areas with sparse address ranges).
// Anything closer than this to a boundary is reported as "verify" instead of a confident answer.
const NEAR_BOUNDARY_M = Number(process.env.NEAR_BOUNDARY_M || 250);

const USDA_LOOKUP_URL =
  'https://eligibility.sc.egov.usda.gov/eligibility/welcomeAction.do?pageAction=sfp';

class Checker {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.index = null;
    this.meta = null;
  }

  load() {
    const file = path.join(this.dataDir, 'ineligible.geojson');
    const fc = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.index = new IneligibleIndex(fc);
    const metaFile = path.join(this.dataDir, 'meta.json');
    this.meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;
  }

  async refresh() {
    await downloadIneligibleAreas({ dataDir: this.dataDir });
    this.load();
  }

  classifyPoint(lon, lat) {
    const [x0, y0, x1, y1] = this.meta ? this.meta.bbox : this.index.coverage;
    if (lon < x0 || lon > x1 || lat < y0 || lat > y1) {
      return { status: 'out_of_coverage', label: 'Outside the area this tool covers (North Carolina)' };
    }
    const r = this.index.check(lon, lat);
    const near = r.distanceToBoundaryM !== null && r.distanceToBoundaryM < NEAR_BOUNDARY_M;
    let status, label;
    if (near) {
      status = 'near_boundary';
      label = 'Close to a USDA boundary. Verify on the official USDA site.';
    } else if (r.inIneligibleArea) {
      status = 'ineligible';
      label = 'Not in a USDA-eligible area';
    } else {
      status = 'eligible';
      label = 'In a USDA-eligible area';
    }
    return {
      status,
      label,
      insideIneligiblePolygon: r.inIneligibleArea,
      distanceToBoundaryM: r.distanceToBoundaryM,
    };
  }

  async checkAddress(address) {
    const candidates = await geocodeAddress(address);
    if (!candidates.length) {
      return { status: 'not_found', label: "Couldn't find that address. Check spelling or add the ZIP code.", address };
    }
    const results = candidates.slice(0, 3).map((c) => ({ ...c, ...this.classifyPoint(c.lon, c.lat) }));
    const best = results[0];
    const matchWarning = addressMismatch(address, best.matchedAddress);
    if (matchWarning && best.status !== 'out_of_coverage') {
      best.status = 'check_match';
      best.label = `The geocoder matched a different address: ${best.matchedAddress}. Check this result on the USDA site.`;
    }
    return { address, ...best, matchWarning, otherMatches: results.slice(1), ...this.footer() };
  }

  checkPoint(lon, lat) {
    return { lon, lat, ...this.classifyPoint(lon, lat), ...this.footer() };
  }

  footer() {
    return {
      usdaLookupUrl: USDA_LOOKUP_URL,
      dataFetchedAt: this.meta && this.meta.fetchedAt,
      usdaLatestEditDate: this.meta && this.meta.usdaLatestEditDate,
    };
  }
}

// The Census geocoder fuzzy-matches, e.g. "201 N Main St" -> "201 W MAIN ST". Flag cases where the
// house number, directional or street name the user typed doesn't appear in the matched address.
const DIRS = { N: 'N', NORTH: 'N', S: 'S', SOUTH: 'S', E: 'E', EAST: 'E', W: 'W', WEST: 'W',
  NE: 'NE', NW: 'NW', SE: 'SE', SW: 'SW' };
function streetPart(s) {
  const toks = String(s).toUpperCase().split(',')[0].replace(/[.#]/g, ' ').split(/\s+/).filter(Boolean);
  const num = /^\d+[A-Z]?$/.test(toks[0] || '') ? toks.shift() : null;
  const dirs = toks.filter((t) => DIRS[t]).map((t) => DIRS[t]);
  const words = toks.filter((t) => !DIRS[t]);
  return { num, dirs, name: words[0] || null };
}
function addressMismatch(input, matched) {
  if (!matched) return null;
  const a = streetPart(input), b = streetPart(matched);
  const problems = [];
  if (a.num && b.num && a.num !== b.num) problems.push('house number');
  if (a.name && b.name && a.name !== b.name) problems.push('street name');
  if (a.dirs.length && a.dirs.some((d) => !b.dirs.includes(d))) problems.push('street direction');
  return problems.length ? `Matched address differs in ${problems.join(', ')}` : null;
}

module.exports = { Checker, NEAR_BOUNDARY_M, addressMismatch };
