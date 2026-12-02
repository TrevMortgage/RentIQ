'use strict';
// Check a list of addresses from a CSV file. The file needs a column named "address".
//   NODE_USE_ENV_PROXY=1 node scripts/batch.js input.csv > output.csv
// Output adds: status, matched_address, lat, lon, distance_to_boundary_m, match_warning.
// This is the same check that listings will go through once a listing feed exists.
const fs = require('fs');
const path = require('path');
const { Checker } = require('../lib/checker');

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const csvCell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('Usage: node scripts/batch.js input.csv > output.csv'); process.exit(2); }
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const header = rows.shift();
  const col = header.findIndex((h) => h.trim().toLowerCase() === 'address');
  if (col < 0) { console.error('CSV needs a column named "address"'); process.exit(2); }

  const checker = new Checker(path.join(__dirname, '../data'));
  checker.load();
  const extra = ['status', 'matched_address', 'lat', 'lon', 'distance_to_boundary_m', 'match_warning'];
  console.log([...header, ...extra].map(csvCell).join(','));
  for (const r of rows) {
    let out;
    try {
      const x = await checker.checkAddress(r[col]);
      out = [x.status, x.matchedAddress, x.lat, x.lon, x.distanceToBoundaryM, x.matchWarning];
    } catch (e) {
      out = ['error', '', '', '', '', e.message];
    }
    console.log([...r, ...out].map(csvCell).join(','));
  }
})();
