'use strict';
// Pull active sale listings from RentCast and tag each with its USDA area status.
//   RENTCAST_API_KEY=... node scripts/pull-listings.js --city Taylorsville [--max-calls 2] > out.csv
//   RENTCAST_API_KEY=... node scripts/pull-listings.js --zip 28681
// Uses RentCast's lat/long directly (no geocoding), so there is no address-matching error.
const path = require('path');
const { Checker } = require('../lib/checker');
const { fetchSaleListings } = require('../lib/rentcast');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), [])
);
const query = { state: 'NC' };
if (args.city) query.city = args.city;
if (args.zip) query.zipCode = args.zip;
if (!args.city && !args.zip) {
  console.error('Pass --city or --zip (statewide pulls cost ~50-80 calls; use --statewide to allow)');
  if (!('statewide' in args)) process.exit(2);
}
const maxCalls = Number(args['max-calls'] || 2);

const cols = ['status_usda', 'distance_to_boundary_m', 'formattedAddress', 'price', 'bedrooms', 'bathrooms',
  'squareFootage', 'propertyType', 'daysOnMarket', 'mlsName', 'mlsNumber', 'listingOffice', 'listingAgent',
  'latitude', 'longitude', 'lastSeenDate'];
const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

(async () => {
  const checker = new Checker(path.join(__dirname, '../data'));
  checker.load();
  const { listings, calls, total, complete } = await fetchSaleListings(query, { maxCalls });
  console.error(`RentCast: ${listings.length} listings (total ${total ?? '?'}), ${calls} API call(s)${complete ? '' : ' — INCOMPLETE, raise --max-calls'}`);
  const counts = {};
  console.log(cols.join(','));
  for (const l of listings) {
    let r = { status: 'no_location' };
    if (Number.isFinite(l.latitude) && Number.isFinite(l.longitude)) r = checker.classifyPoint(l.longitude, l.latitude);
    counts[r.status] = (counts[r.status] || 0) + 1;
    console.log([r.status, r.distanceToBoundaryM, l.formattedAddress, l.price, l.bedrooms, l.bathrooms,
      l.squareFootage, l.propertyType, l.daysOnMarket, l.mlsName, l.mlsNumber,
      l.listingOffice && l.listingOffice.name, l.listingAgent && l.listingAgent.name,
      l.latitude, l.longitude, l.lastSeenDate].map(cell).join(','));
  }
  console.error('USDA status counts:', counts);
})().catch((e) => { console.error(e.message); process.exit(1); });
