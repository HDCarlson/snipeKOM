// Polyline encoding (Google format, as Strava uses) and small geo helpers.

export function decodePolyline(str, precision = 5) {
  const coords = [];
  if (!str) return coords;
  const factor = 10 ** precision;
  let index = 0, lat = 0, lng = 0;
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lng += delta;
    }
    coords.push([lat / factor, lng / factor]);
  }
  return coords;
}

function encodeValue(v) {
  v = v < 0 ? ~(v << 1) : v << 1;
  let s = '';
  while (v >= 0x20) {
    s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return s + String.fromCharCode(v + 63);
}

export function encodePolyline(points, precision = 5) {
  const f = 10 ** precision;
  let out = '', pLat = 0, pLng = 0;
  for (const [la, ln] of points) {
    const a = Math.round(la * f), b = Math.round(ln * f);
    out += encodeValue(a - pLat) + encodeValue(b - pLng);
    pLat = a; pLng = b;
  }
  return out;
}

/** Keep at most `max` evenly spaced points (always keeps first and last). */
export function decimate(points, max = 100) {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]);
}

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in metres between [lat, lng] pairs. */
export function haversine([lat1, lng1], [lat2, lng2]) {
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** [minLat, minLng, maxLat, maxLng] */
export function bboxOf(points) {
  if (!points.length) return null;
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const [la, ln] of points) {
    if (la < a) a = la; if (ln < b) b = ln; if (la > c) c = la; if (ln > d) d = ln;
  }
  return [a, b, c, d];
}

export function circleBbox([lat, lng], radius) {
  const dLat = radius / 111320;
  const dLng = radius / (111320 * Math.max(0.01, Math.cos(rad(lat))));
  return [lat - dLat, lng - dLng, lat + dLat, lng + dLng];
}

export function bboxIntersects(a, b) {
  return !!a && !!b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function within(point, center, radius) {
  return Array.isArray(point) && point.length === 2 && haversine(point, center) <= radius;
}

// ---------- geohash (for the shared segment pool's area index) ----------
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function geohash(lat, lng, precision = 5) {
  let latLo = -90, latHi = 90, lngLo = -180, lngHi = 180;
  let hash = '', bits = 0, ch = 0, even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (lng >= mid) { ch = (ch << 1) | 1; lngLo = mid; } else { ch <<= 1; lngHi = mid; }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) { ch = (ch << 1) | 1; latLo = mid; } else { ch <<= 1; latHi = mid; }
    }
    even = !even;
    if (++bits === 5) { hash += BASE32[ch]; bits = 0; ch = 0; }
  }
  return hash;
}

/** All precision-5 geohash cells (~4.9 km × 4.9 km) touching a circle's bounding box. */
export function geohashesCovering(center, radius, precision = 5) {
  const [a, b, c, d] = circleBbox(center, radius);
  const step = precision === 5 ? 0.02 : 0.005; // well under the cell size, so no cell is skipped
  const cells = new Set();
  for (let lat = a; lat <= c + step; lat += step) {
    for (let lng = b; lng <= d + step; lng += step) {
      cells.add(geohash(Math.min(lat, c), Math.min(lng, d), precision));
    }
  }
  return [...cells];
}
