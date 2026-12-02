'use strict';
// USDA eligible-area address checker. Zero dependencies; Node 18+.
//   node server.js            -> http://localhost:3000
// Env: PORT, NEAR_BOUNDARY_M (default 250), REFRESH_HOURS (default 24)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Checker } = require('./lib/checker');

const PORT = Number(process.env.PORT || 3000);
const REFRESH_HOURS = Number(process.env.REFRESH_HOURS || 24);
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const checker = new Checker(DATA_DIR);

// Basic per-IP rate limit so nobody uses this as a free bulk geocoder.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 30;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/check') {
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      if (rateLimited(ip)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' });
      const address = (url.searchParams.get('address') || '').trim();
      const lat = Number(url.searchParams.get('lat'));
      const lon = Number(url.searchParams.get('lon'));
      if (address) {
        if (address.length > 200) return send(res, 400, { error: 'Address too long' });
        return send(res, 200, await checker.checkAddress(address));
      }
      if (Number.isFinite(lat) && Number.isFinite(lon) && url.searchParams.has('lat')) {
        return send(res, 200, checker.checkPoint(lon, lat));
      }
      return send(res, 400, { error: 'Provide ?address= or ?lat=&lon=' });
    }
    if (url.pathname === '/api/meta') return send(res, 200, checker.meta || {});
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return send(res, 404, 'Not found', 'text/plain');
    }
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (err) {
    console.error(err);
    return send(res, 502, { error: 'Lookup failed. The geocoding service may be down; try again shortly.' });
  }
});

async function refreshIfStale() {
  const age = checker.meta ? Date.now() - Date.parse(checker.meta.fetchedAt) : Infinity;
  if (age < REFRESH_HOURS * 3600e3) return;
  try {
    await checker.refresh();
    console.log(`USDA data refreshed: ${checker.meta.polygonCount} polygons`);
  } catch (err) {
    // Keep serving the cached copy; data age is shown to users.
    console.error('USDA refresh failed, keeping cached data:', err.message);
  }
}

(async () => {
  const hasData = fs.existsSync(path.join(DATA_DIR, 'ineligible.geojson'));
  if (hasData) checker.load();
  else await checker.refresh();
  await refreshIfStale();
  setInterval(refreshIfStale, 3600e3).unref();
  server.listen(PORT, () => console.log(`USDA checker on http://localhost:${PORT}`));
})();
