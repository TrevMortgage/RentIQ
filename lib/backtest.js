'use strict';
// Rent accuracy backtest: run each rent source against properties with a known, recent lease
// and report error per source. One property tells you nothing; 20-30 tell you which source to
// trust and whether a source runs systematically low or high in your market.

function parseRows(text) {
  // CSV/TSV lines: address | beds | baths | sqft | actual rent. Address may contain commas,
  // so read the four numbers from the end of the line.
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    // Drop $ and thousands separators ("$3,500") before splitting on commas.
    const line = raw.trim().replace(/\$/g, '').replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
    if (!line || /^address\b/i.test(line)) continue;
    const parts = line.split(/\t|,/).map((x) => x.trim());
    if (parts.length < 5) { out.push({ line, error: 'Need: address, beds, baths, sqft, rent' }); continue; }
    const nums = parts.slice(-4).map((x) => Number(x.replace(/[$,\s]/g, '')));
    const address = parts.slice(0, -4).join(', ');
    const [bedrooms, bathrooms, squareFootage, actual] = nums;
    if (!(actual > 300) || address.length < 8) { out.push({ line, error: 'Bad address or rent' }); continue; }
    out.push({ address, bedrooms: bedrooms || undefined, bathrooms: bathrooms || undefined,
      squareFootage: squareFootage || undefined, actual });
  }
  return out;
}

function stats(errs) {
  const e = errs.filter((x) => Number.isFinite(x));
  if (!e.length) return { n: 0 };
  const abs = e.map(Math.abs).sort((a, b) => a - b);
  const mid = (a) => a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  const r1 = (x) => Math.round(x * 10) / 10;
  return {
    n: e.length,
    medianAbsErrPct: r1(mid(abs)),
    meanBiasPct: r1(e.reduce((t, x) => t + x, 0) / e.length), // negative = source runs low
    within5Pct: Math.round(e.filter((x) => Math.abs(x) <= 5).length / e.length * 100),
    within10Pct: Math.round(e.filter((x) => Math.abs(x) <= 10).length / e.length * 100),
  };
}

// sources: { name: async (row) => number|null }
async function run(rows, sources) {
  const names = Object.keys(sources);
  const results = [];
  for (const row of rows) {
    if (row.error) { results.push(row); continue; }
    const r = { address: row.address, actual: row.actual, est: {}, errPct: {} };
    for (const n of names) {
      try { r.est[n] = await sources[n](row); } catch (e) { r.est[n] = null; r.errors = { ...(r.errors || {}), [n]: e.message.slice(0, 120) }; }
    }
    const got = names.map((n) => r.est[n]).filter((v) => v > 0);
    r.est.blend = got.length >= 2 ? Math.round(got.reduce((t, v) => t + v, 0) / got.length) : null;
    for (const n of [...names, 'blend']) {
      r.errPct[n] = r.est[n] > 0 ? Math.round((r.est[n] - row.actual) / row.actual * 1000) / 10 : null;
    }
    results.push(r);
  }
  const summary = {};
  for (const n of [...names, 'blend']) summary[n] = stats(results.map((r) => r.errPct && r.errPct[n]));
  return { summary, results };
}

module.exports = { parseRows, stats, run };
