'use strict';
// RentIQ server. Zero dependencies; Node 18+.
//   RENTCAST_API_KEY=... node server.js   -> http://localhost:3000
// Env: PORT, RENTCAST_API_KEY, NEAR_BOUNDARY_M, REFRESH_HOURS

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Checker } = require('./lib/checker');
const rentcast = require('./lib/rentcast');

const PORT = Number(process.env.PORT || 3000);
const REFRESH_HOURS = Number(process.env.REFRESH_HOURS || 24);
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const usda = new Checker(DATA_DIR);

// Per-IP rate limits: property lookups cost money, so they are much tighter.
const hits = new Map();
function rateLimited(ip, bucket, maxPerMinute) {
  const k = `${bucket}:${ip}`;
  const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(k, arr);
  return arr.length > maxPerMinute;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  try {
    if (url.pathname === '/api/property') {
      // Temporary gate until accounts exist: set ACCESS_CODE in Render to keep strangers off your RentCast quota.
      if (process.env.ACCESS_CODE && req.headers['x-access-code'] !== process.env.ACCESS_CODE) {
        return send(res, 401, { error: 'access_code_required' });
      }
      if (rateLimited(ip, 'prop', 6)) return send(res, 429, { error: 'Too many lookups. Try again in a minute.' });
      const address = (url.searchParams.get('address') || '').trim();
      if (!address || address.length > 200) return send(res, 400, { error: 'Enter a full street address.' });
      const r = await rentcast.lookupProperty(address);
      if (!r.facts && !r.value && !r.rent) return send(res, 404, { error: "Couldn't find that address. Include city, state, and ZIP." });
      if (r.facts && r.facts.latitude) r.usda = usda.classifyPoint(r.facts.longitude, r.facts.latitude);
      return send(res, 200, r);
    }
    if (url.pathname === '/api/usda/check') {
      if (rateLimited(ip, 'usda', 30)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' });
      const address = (url.searchParams.get('address') || '').trim();
      if (!address || address.length > 200) return send(res, 400, { error: 'Provide ?address=' });
      return send(res, 200, await usda.checkAddress(address));
    }
    // Back-compat for the USDA page.
    if (url.pathname === '/api/check') {
      const address = (url.searchParams.get('address') || '').trim();
      if (!address) return send(res, 400, { error: 'Provide ?address=' });
      if (rateLimited(ip, 'usda', 30)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' });
      return send(res, 200, await usda.checkAddress(address));
    }
    if (url.pathname === '/api/meta') return send(res, 200, usda.meta || {});
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });

    let rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (rel === 'usda') rel = 'usda.html';
    // Share the underwriting engine with the browser.
    if (rel === 'underwrite.js') return send(res, 200, fs.readFileSync(path.join(__dirname, 'lib/underwrite.js')), MIME['.js']);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return send(res, 404, 'Not found', 'text/plain');
    }
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (err) {
    console.error(err);
    return send(res, 502, { error: 'Lookup failed. A data provider may be down; try again shortly.' });
  }
});

async function refreshIfStale() {
  const age = usda.meta ? Date.now() - Date.parse(usda.meta.fetchedAt) : Infinity;
  if (age < REFRESH_HOURS * 3600e3) return;
  try {
    await usda.refresh();
    console.log(`USDA data refreshed: ${usda.meta.polygonCount} polygons`);
  } catch (err) {
    console.error('USDA refresh failed, keeping cached data:', err.message);
  }
}

(async () => {
  if (fs.existsSync(path.join(DATA_DIR, 'ineligible.geojson'))) usda.load();
  else await usda.refresh();
  refreshIfStale();
  setInterval(refreshIfStale, 3600e3).unref();
  if (!process.env.RENTCAST_API_KEY) console.warn('RENTCAST_API_KEY not set: property lookups will fail.');
  server.listen(PORT, () => console.log(`RentIQ on http://localhost:${PORT}`));
})();
