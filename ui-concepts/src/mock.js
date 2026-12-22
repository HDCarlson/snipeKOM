// Shared mock data + helpers for the UI concept renders. Sample data only (no Strava).

export const CENTER = [33.7756, -84.3963];
export const RADIUS = 1500;

const M_LAT = 111320, M_LNG = 111320 * Math.cos((CENTER[0] * Math.PI) / 180);

/** A street-grid-like route of `len` metres starting at an offset (metres east/north of centre). */
function path(east, north, bearing, len) {
  const pts = [];
  let x = east, y = north, dir = Math.round(bearing / 90) % 4, left = len, i = 0;
  const step = [[0, 1], [1, 0], [0, -1], [-1, 0]];
  const push = () => pts.push([CENTER[0] + y / M_LAT, CENTER[1] + x / M_LNG]);
  push();
  while (left > 0) {
    const leg = Math.min(left, 140 + ((Math.abs(east * 7 + north * 3 + i * 97) % 260)));
    const n = Math.max(2, Math.round(leg / 40));
    for (let k = 1; k <= n; k++) {
      x += step[dir][0] * (leg / n) + Math.sin(i + k) * 3;
      y += step[dir][1] * (leg / n) + Math.cos(i * 2 + k) * 3;
      push();
    }
    left -= leg; i++;
    // turn left/right, preferring to stay inside the search circle
    const r = Math.hypot(x, y);
    const options = [(dir + 1) % 4, (dir + 3) % 4];
    dir = r > RADIUS * 0.8
      ? options.sort((a, b) => Math.hypot(x + step[a][0] * 200, y + step[a][1] * 200) - Math.hypot(x + step[b][0] * 200, y + step[b][1] * 200))[0]
      : options[Math.abs(i + Math.round(east)) % 2];
  }
  return pts;
}

const raw = [
  { name: 'North Ave Dash', d: 420, g: 0.4, gain: 3, kom: null, pred: 78, flags: ['open'], p: [-200, -650, 90] },
  { name: 'Tech Parkway Climb', d: 650, g: 4.8, gain: 31, kom: 151, pred: 144, pr: 162, p: [-900, 250, 20] },
  { name: 'Ferst Drive Loop', d: 1450, g: 1.2, gain: 18, kom: 292, pred: 281, pr: 300, flags: ['starred'], p: [-500, 300, 120] },
  { name: 'Bobby Dodd Lap', d: 800, g: 0.0, gain: 2, kom: 140, pred: 141, pr: 140, flags: ['held'], p: [100, -100, 200] },
  { name: 'Spring St Sprint', d: 300, g: -0.5, gain: 0, kom: 46, pred: 47, flags: ['rough'], p: [700, -300, 0] },
  { name: 'Hemphill Ave Grind', d: 900, g: 3.9, gain: 35, kom: 178, pred: 185, pr: 199, p: [-1100, 600, 330] },
  { name: 'Piedmont Park Mile', d: 1609, g: 0.8, gain: 13, kom: 298, pred: 321, flags: ['pool'], p: [1100, 500, 30] },
  { name: '10th Street Hill', d: 380, g: 6.5, gain: 25, kom: 92, pred: 99, pr: 104, flags: ['rough'], p: [600, 700, 95] },
  { name: "Beltline Eastside Stretch", d: 2400, g: 0.3, gain: 7, kom: 432, pred: 491, flags: ["pool"], p: [900, -700, 0] },
  { name: 'Atlantic Station Loop', d: 3100, g: 0.9, gain: 28, kom: 580, pred: 680, pr: 702, p: [-700, 1100, 60] },
  { name: 'Freedom Parkway Rise', d: 1200, g: 2.7, gain: 32, kom: 220, pred: 270, flags: ['pool'], p: [1200, -1200, 300] },
  { name: 'Oakland Cemetery Hill', d: 500, g: 8.1, gain: 40, kom: 118, pred: 150, p: [300, -1300, 70] },
];

export const SEGMENTS = raw
  .map((s, i) => ({
    id: String(1000 + i),
    name: s.name,
    distance: s.d,
    avgGrade: s.g,
    elevGain: s.gain,
    kom: s.kom,
    predicted: s.pred,
    pr: s.pr ?? null,
    ratio: s.kom ? s.pred / s.kom : 0,
    gap: s.kom ? s.pred - s.kom : null,
    open: !s.kom,
    held: (s.flags ?? []).includes('held'),
    starred: (s.flags ?? []).includes('starred'),
    pool: (s.flags ?? []).includes('pool'),
    rough: (s.flags ?? []).includes('rough'),
    poly: path(s.p[0], s.p[1], s.p[2], s.d),
  }))
  .sort((a, b) => a.ratio - b.ratio);

export const PBS = [
  { name: '400m', time: 70 }, { name: '1K', time: 205 }, { name: '1 mile', time: 340 },
  { name: '5K', time: 1205 }, { name: '10K', time: 2510 },
];

export const STATS = {
  found: SEGMENTS.length,
  gettable: SEGMENTS.filter((s) => s.open || s.ratio <= 1).length,
  held: SEGMENTS.filter((s) => s.held).length,
};

// ---------- formatting ----------
export function fmtTime(s) {
  if (s == null) return '–';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
export const fmtDist = (m) => `${(m / 1609.344).toFixed(2)} mi`;
export const fmtGap = (g) => (g == null ? '–' : `${g <= 0 ? '−' : '+'}${Math.abs(Math.round(g))}s`);
export const pct = (r) => `${Math.round(r * 100)}%`;
export const pace = (m, s) => { const p = (s / m) * 1609.344; return `${Math.floor(p / 60)}:${String(Math.round(p % 60)).padStart(2, '0')}/mi`; };

/** Verdict words for a ratio. */
export function verdict(s) {
  if (s.open) return 'Unclaimed';
  if (s.held) return 'Yours';
  if (s.ratio <= 1) return 'Gettable';
  if (s.ratio <= 1.1) return 'Close';
  if (s.ratio <= 1.2) return 'Stretch';
  return 'Long shot';
}

/** Colour along a palette by ratio (0.9 → first, 1.3 → last). */
export function colorFor(s, palette = ['#16a34a', '#84cc16', '#f59e0b', '#ef4444']) {
  if (s.open || s.held) return palette[0];
  const t = Math.max(0, Math.min(1, (s.ratio - 0.92) / 0.36));
  return palette[Math.min(palette.length - 1, Math.floor(t * palette.length))];
}

/** Synthetic elevation profile as an SVG path (for card sparklines). */
export function profilePath(s, w = 120, h = 32) {
  const n = 24, pts = [];
  let y = 0;
  for (let i = 0; i <= n; i++) {
    y += s.avgGrade * 0.6 + Math.sin(i * 1.3 + s.distance) * 0.9;
    pts.push(y);
  }
  const min = Math.min(...pts), max = Math.max(...pts), span = Math.max(max - min, 18); // flat stays flat
  const xy = pts.map((v, i) => [(i / n) * w, h - 2 - ((v - min) / span) * (h - 6)]);
  return { line: 'M' + xy.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L'), area: `M0 ${h} L` + xy.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L') + ` L${w} ${h} Z` };
}

/** The snipeKOM mark, recolourable. */
export function logoMark({ ring = '#FF6A1F', ink = '#1B1F24', flag = ring, size = 32 } = {}) {
  return `<svg viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true">
    <circle cx="32" cy="32" r="22" fill="none" stroke="${ring}" stroke-width="5"/>
    <g stroke="${ink}" stroke-width="5" stroke-linecap="round"><line x1="32" y1="3" x2="32" y2="14"/><line x1="32" y1="50" x2="32" y2="61"/><line x1="3" y1="32" x2="14" y2="32"/><line x1="50" y1="32" x2="61" y2="32"/></g>
    <path d="M18 43 L29 27 L34 34 L38.5 28.5 L47 43 Z" fill="${ink}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/>
    <line x1="29" y1="27" x2="29" y2="17" stroke="${ink}" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M29.5 17 L37 19.8 L29.5 22.6 Z" fill="${flag}"/></svg>`;
}
export function wordmark({ ink = '#1B1F24', accent = '#FF6A1F', font = "'Segoe UI', system-ui, sans-serif", weight = 800, size = 22 } = {}) {
  return `<span style="font-family:${font};font-weight:${weight};font-size:${size}px;letter-spacing:-0.5px;color:${ink}">snipe<span style="color:${accent}">KOM</span></span>`;
}

// ---------- map ----------
const ESRI = (name) => `https://server.arcgisonline.com/ArcGIS/rest/services/${name}/MapServer/tile/{z}/{y}/{x}`;
export const TILES = {
  osm: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap' },
  voyager: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap' },
  light: { url: ESRI('Canvas/World_Light_Gray_Base'), attr: 'Tiles © Esri', native: 16 },
  dark: { url: ESRI('Canvas/World_Dark_Gray_Base'), attr: 'Tiles © Esri', native: 16 },
  topo: { url: ESRI('World_Topo_Map'), attr: 'Tiles © Esri' },
  street: { url: ESRI('World_Street_Map'), attr: 'Tiles © Esri' },
  imagery: { url: ESRI('World_Imagery'), attr: 'Tiles © Esri' },
};

/**
 * Leaflet map with the search circle and coloured segments.
 * opts: tiles, ring {color, fill, dash}, palette, weight, padding [x,y], selected (id), crosshair, filter (css)
 */
export function makeMap(el, opts = {}) {
  const map = L.map(el, { zoomControl: opts.zoomControl ?? false, attributionControl: true, zoomSnap: 1 });
  const t = TILES[opts.tiles ?? 'osm'];
  L.tileLayer(t.url, { maxZoom: 19, maxNativeZoom: t.native ?? 19, attribution: t.attr }).addTo(map);
  if (opts.filter) el.querySelector('.leaflet-tile-pane').style.filter = opts.filter;
  const ring = opts.ring ?? {};
  const circle = L.circle(CENTER, { radius: RADIUS, color: ring.color ?? '#FF6A1F', weight: ring.weight ?? 2, dashArray: ring.dash ?? null, fillColor: ring.fill ?? ring.color ?? '#FF6A1F', fillOpacity: ring.fillOpacity ?? 0.06 }).addTo(map);
  for (const r of opts.extraRings ?? []) L.circle(CENTER, { radius: r, color: ring.color ?? '#FF6A1F', weight: 1, opacity: 0.5, fill: false, dashArray: '2 6' }).addTo(map);
  if (opts.crosshair) {
    L.marker(CENTER, { icon: L.divIcon({ className: '', html: opts.crosshair, iconSize: [40, 40], iconAnchor: [20, 20] }) }).addTo(map);
  }
  for (const s of SEGMENTS) {
    const c = colorFor(s, opts.palette);
    const sel = opts.selected === s.id;
    if (opts.halo) L.polyline(s.poly, { color: opts.halo, weight: (opts.weight ?? 5) + 4, opacity: 0.9 }).addTo(map);
    L.polyline(s.poly, { color: c, weight: sel ? (opts.weight ?? 5) + 3 : opts.weight ?? 5, opacity: sel ? 1 : opts.opacity ?? 0.9, lineCap: 'round' }).addTo(map);
    if (opts.startDots) L.circleMarker(s.poly[0], { radius: 4, color: '#fff', weight: 2, fillColor: c, fillOpacity: 1 }).addTo(map);
  }
  const pad = opts.padding ?? [20, 20];
  const mobile = innerWidth < 600;
  const tl = mobile ? opts.mPadTL ?? [16, 70] : opts.padTL ?? pad;
  const br = mobile ? opts.mPadBR ?? [16, Math.round(innerHeight * 0.55)] : opts.padBR ?? pad;
  map.fitBounds(L.latLng(CENTER).toBounds(RADIUS * 2), { paddingTopLeft: tl, paddingBottomRight: br });
  return map;
}

/** Route thumbnail: the segment's polyline fitted into a w×h SVG. */
export function routeSvg(s, { w = 96, h = 64, color = '#FF6A1F', bg = 'none', width = 3, pad = 8 } = {}) {
  const lats = s.poly.map((p) => p[0]), lngs = s.poly.map((p) => p[1]);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const sx = (maxLng - minLng) * Math.cos((CENTER[0] * Math.PI) / 180), sy = maxLat - minLat;
  const k = Math.min((w - pad * 2) / (sx || 1e-9), (h - pad * 2) / (sy || 1e-9));
  const ox = (w - sx * k) / 2, oy = (h - sy * k) / 2;
  const pts = s.poly.map(([la, ln]) => [ox + (ln - minLng) * Math.cos((CENTER[0] * Math.PI) / 180) * k, h - (oy + (la - minLat) * k)]);
  const d = 'M' + pts.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L');
  const [ex, ey] = pts[pts.length - 1];
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${bg}"/><path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="${width + 1}" fill="#fff" stroke="${color}" stroke-width="2"/><circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="${width}" fill="${color}"/></svg>`;
}
