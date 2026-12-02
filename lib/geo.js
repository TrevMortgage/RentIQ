'use strict';
// Point-in-polygon and distance-to-boundary checks against USDA ineligible-area polygons.
// No dependencies. Coordinates are GeoJSON [lon, lat] in WGS84.

const EARTH_R = 6371008.8; // meters

function polygonsOf(geometry) {
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

function bboxOf(rings) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return [minX, minY, maxX, maxY];
}

// Even-odd ray casting over all rings, so holes are handled correctly.
function pointInRings(lon, lat, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

// Distance in meters from a point to the nearest edge of any ring, using a local
// equirectangular projection centered on the point (accurate to well under 1% at these distances).
function distanceToRingsMeters(lon, lat, rings) {
  const kx = (Math.PI / 180) * EARTH_R * Math.cos((lat * Math.PI) / 180);
  const ky = (Math.PI / 180) * EARTH_R;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const ax = (ring[i][0] - lon) * kx, ay = (ring[i][1] - lat) * ky;
      const bx = (ring[i + 1][0] - lon) * kx, by = (ring[i + 1][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t * dx, py = ay + t * dy;
      const d = Math.sqrt(px * px + py * py);
      if (d < best) best = d;
    }
  }
  return best;
}

class IneligibleIndex {
  constructor(featureCollection) {
    this.items = [];
    for (const f of featureCollection.features) {
      for (const rings of polygonsOf(f.geometry)) {
        this.items.push({ id: f.properties && f.properties.OBJECTID, rings, bbox: bboxOf(rings) });
      }
    }
    const all = this.items.map((i) => i.bbox);
    this.coverage = [
      Math.min(...all.map((b) => b[0])), Math.min(...all.map((b) => b[1])),
      Math.max(...all.map((b) => b[2])), Math.max(...all.map((b) => b[3])),
    ];
  }

  // Returns { inIneligibleArea, polygonId, distanceToBoundaryM }.
  // distanceToBoundaryM considers only polygons whose bbox is within `searchM` of the point.
  check(lon, lat, searchM = 2000) {
    const degLat = searchM / 111320;
    const degLon = searchM / (111320 * Math.cos((lat * Math.PI) / 180));
    let polygonId = null;
    let nearest = Infinity;
    for (const it of this.items) {
      const [x0, y0, x1, y1] = it.bbox;
      if (lon < x0 - degLon || lon > x1 + degLon || lat < y0 - degLat || lat > y1 + degLat) continue;
      if (polygonId === null && lon >= x0 && lon <= x1 && lat >= y0 && lat <= y1 && pointInRings(lon, lat, it.rings)) {
        polygonId = it.id;
      }
      const d = distanceToRingsMeters(lon, lat, it.rings);
      if (d < nearest) nearest = d;
    }
    return {
      inIneligibleArea: polygonId !== null,
      polygonId,
      distanceToBoundaryM: Number.isFinite(nearest) ? Math.round(nearest) : null,
    };
  }
}

module.exports = { IneligibleIndex, pointInRings, distanceToRingsMeters };
