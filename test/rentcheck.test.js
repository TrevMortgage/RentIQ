'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { estimateFromListings } = require('../lib/rentcomps');
const { pickRent } = require('../lib/hud');
const { cleanOverrides } = require('../lib/rentcast');

const NOW = Date.parse('2026-12-01');
const subject = { latitude: 35.1372, longitude: -80.7048, bedrooms: 4, bathrooms: 3, squareFootage: 3500, propertyType: 'Single Family' };
const L = (i, o) => ({ formattedAddress: `${i} Test St`, price: 3000, bedrooms: 4, bathrooms: 3, squareFootage: 3400,
  propertyType: 'Single Family', latitude: 35.1372 + i * 0.002, longitude: -80.7048, lastSeenDate: '2026-11-01', ...o });

test('listing comps: filters out wrong size/type/stale and scales by $/sqft', () => {
  const listings = [
    L(1, { price: 3200, squareFootage: 3500 }), L(2, { price: 3100, squareFootage: 3300 }), L(3, { price: 3300, squareFootage: 3700 }),
    L(4, { price: 2950, squareFootage: 3200 }), L(5, { price: 3400, squareFootage: 3800 }),
    L(6, { price: 1500, squareFootage: 1200, bedrooms: 2 }),            // too small
    L(7, { price: 1800, propertyType: 'Apartment' }),                    // wrong kind
    L(8, { price: 9000, lastSeenDate: '2024-01-01' }),                   // stale
  ];
  const r = estimateFromListings(listings, subject, { now: NOW });
  assert.strictEqual(r.count, 5);
  assert.ok(r.estimate > 3000 && r.estimate < 3400, String(r.estimate));
  assert.ok(r.low <= r.estimate && r.estimate <= r.high + 50);
  assert.ok(!r.comps.some((c) => c.price === 1500 || c.price === 1800 || c.price === 9000));
});

test('listing comps: too few similar homes -> no estimate, not a bad one', () => {
  const r = estimateFromListings([L(1), L(2, { squareFootage: 1500 })], subject, { now: NOW });
  assert.strictEqual(r.estimate, null);
  assert.strictEqual(r.reason, 'too_few_comps');
});

test('HUD SAFMR: picks ZIP row and bedroom column; >4 beds adds 15% per bedroom', () => {
  const body = { data: { smallarea_status: '1', year: '2026', metro_name: 'Charlotte', basicdata: [
    { zip_code: 'MSA level', 'Four-Bedroom': 2400, 'Three-Bedroom': 1900 },
    { zip_code: '28105', 'Four-Bedroom': 2780, 'Three-Bedroom': 2210 },
  ] } };
  assert.strictEqual(pickRent(body, '28105', 4).rent, 2780);
  assert.strictEqual(pickRent(body, '28105', 4).level, 'zip');
  assert.strictEqual(pickRent(body, '28105', 5).rent, Math.round(2780 * 1.15));
  assert.strictEqual(pickRent(body, '99999', 3).rent, 1900);
  assert.strictEqual(pickRent(body, '99999', 3).level, 'metro');
  assert.strictEqual(pickRent({ data: { smallarea_status: 0, basicdata: { 'Two-Bedroom': '1500.0' } } }, '1', 2).rent, 1500);
});

test('fact overrides: validates and drops junk', () => {
  assert.deepStrictEqual(cleanOverrides({ bedrooms: '4', bathrooms: '3.4', squareFootage: '3500', propertyType: 'Single Family' }),
    { bedrooms: 4, bathrooms: 3.5, squareFootage: 3500, propertyType: 'Single Family' });
  assert.deepStrictEqual(cleanOverrides({ bedrooms: '-1', squareFootage: '50', propertyType: 'Castle', bathrooms: '' }), {});
  assert.deepStrictEqual(cleanOverrides(undefined), {});
});

const backtest = require('../lib/backtest');
test('backtest: parses rows with commas in address and scores each source', async () => {
  const rows = backtest.parseRows('address,beds,baths,sqft,rent\n3038 Windsor Meadow Ln, Matthews, NC 28105, 4, 2.5, 3500, $3,500\n1 Main St, Charlotte, NC 28202\t3\t2\t1800\t2000\nbad line');
  assert.strictEqual(rows[0].address, '3038 Windsor Meadow Ln, Matthews, NC 28105');
  assert.strictEqual(rows[0].squareFootage, 3500);
  assert.strictEqual(rows[0].actual, 3500);
  assert.strictEqual(rows[1].actual, 2000);
  assert.ok(rows[2].error);
  const r = await backtest.run(rows, { a: async (x) => x.actual * 0.9, b: async () => null });
  assert.strictEqual(r.summary.a.n, 2);
  assert.strictEqual(r.summary.a.meanBiasPct, -10);
  assert.strictEqual(r.summary.a.within10Pct, 100);
  assert.strictEqual(r.summary.b.n, 0);
  assert.strictEqual(r.summary.blend.n, 0); // needs 2+ sources
});

const { summarizeUnion, houseNumber } = require('../lib/county');
test('county: house number parsing and Union building summary (latest year, deduped, largest structure)', () => {
  assert.strictEqual(houseNumber('3038 Windsor Meadow Ln, Matthews, NC'), '3038');
  assert.strictEqual(houseNumber('Windsor Meadow Ln'), null);
  const rows = [
    { Tax_year: 2026, structure_id: 1, gross_living_area: 2000, year_built: 1996 },
    { Tax_year: 2027, structure_id: 2, gross_living_area: 1104, year_built: 1996, quality_description: 'Fair' },
    { Tax_year: 2027, structure_id: 3, gross_living_area: 2961, year_built: 1990, quality_description: 'Average Plus' },
    { Tax_year: 2027, structure_id: 3, gross_living_area: 2961, year_built: 1990, quality_description: 'Average Plus' },
  ];
  const u = summarizeUnion(rows);
  assert.deepStrictEqual([u.livingArea, u.yearBuilt, u.structures, u.taxYear, u.quality], [2961, 1990, 2, 2027, 'Average Plus']);
  assert.strictEqual(summarizeUnion([]), null);
});
