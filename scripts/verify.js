'use strict';
// Accuracy check: compares the local checker against USDA's own server for random points
// across NC (biased toward points near boundaries, where errors would show up).
//   node scripts/verify.js [count]
const path = require('path');
const fs = require('fs');
const { IneligibleIndex } = require('../lib/geo');
const { serverSideCheck } = require('../lib/usda');

const N = Number(process.argv[2] || 300);
const fc = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/ineligible.geojson'), 'utf8'));
const index = new IneligibleIndex(fc);

function randomPoints(n) {
  const pts = [];
  // Half uniform across NC, half jittered around polygon vertices (boundary stress test).
  for (let i = 0; i < n / 2; i++) pts.push([-84.3 + Math.random() * 8.8, 33.9 + Math.random() * 2.6]);
  while (pts.length < n) {
    const it = index.items[Math.floor(Math.random() * index.items.length)];
    const ring = it.rings[0];
    const [x, y] = ring[Math.floor(Math.random() * ring.length)];
    pts.push([x + (Math.random() - 0.5) * 0.004, y + (Math.random() - 0.5) * 0.004]); // ~±200 m
  }
  return pts;
}

(async () => {
  let agree = 0, disagree = [];
  const pts = randomPoints(N);
  for (let i = 0; i < pts.length; i += 10) {
    await Promise.all(pts.slice(i, i + 10).map(async ([lon, lat]) => {
      const local = index.check(lon, lat);
      const remote = await serverSideCheck(lon, lat);
      if (local.inIneligibleArea === remote.inIneligibleArea) agree++;
      else disagree.push({ lon, lat, local: local.inIneligibleArea, usda: remote.inIneligibleArea, distM: local.distanceToBoundaryM });
    }));
  }
  console.log(`Agreement with USDA server: ${agree}/${pts.length}`);
  if (disagree.length) console.log('Disagreements:', disagree);
  process.exit(disagree.length ? 1 : 0);
})();
