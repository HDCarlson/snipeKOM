// Turns Strava best efforts into a PB table the athlete can review and edit.

import { buildCurve, RIEGEL } from './predict.mjs';

const ALL_STD = [
  { name: '400m', distance: 400, wr: 43.03 },
  { name: '1/2 mile', distance: 805, wr: 100.91 },
  { name: '1K', distance: 1000, wr: 131.96 },
  { name: '1 mile', distance: 1609, wr: 223.13 },
  { name: '2 mile', distance: 3219, wr: 478.61 },
  { name: '5K', distance: 5000, wr: 755.36 },
  { name: '10K', distance: 10000, wr: 1571 },
  { name: '15K', distance: 15000, wr: 2465 },
  { name: '10 mile', distance: 16093, wr: 2664 },
  { name: '20K', distance: 20000, wr: 3321 },
  { name: 'Half-Marathon', distance: 21097, wr: 3450 },
  { name: '30K', distance: 30000, wr: 5207 },
  { name: 'Marathon', distance: 42195, wr: 7235 },
];

// Only PBs up to 10K are scanned: nearly all running segments are under 5 km, and each longer
// distance costs up to 3 more runs (Strava calls) per scan. Longer segments are extrapolated.
export const MAX_PB_DISTANCE = 10000;
export const STD = ALL_STD.filter((s) => s.distance <= MAX_PB_DISTANCE);

const RUN_TYPES = new Set(['Run', 'TrailRun', 'VirtualRun']);
export const isRun = (a) => RUN_TYPES.has(a.sport_type ?? a.type);

function stdFor(effort) {
  const byName = STD.find((s) => s.name.toLowerCase() === String(effort.name ?? '').toLowerCase());
  if (byName) return byName;
  return STD.find((s) => Math.abs(s.distance - effort.distance) / s.distance < 0.01) ?? null;
}

/** Slim best efforts from a detailed activity. */
export function effortsFromActivity(detail) {
  const out = [];
  for (const e of detail?.best_efforts ?? []) {
    const std = stdFor(e);
    if (!std || !(e.elapsed_time > 0)) continue;
    out.push({ distance: std.distance, time: e.elapsed_time, date: e.start_date, activityId: String(detail.id) });
  }
  return out;
}

/**
 * Chooses which runs to open (each costs one API call) to find PBs:
 * for each standard distance, the fastest few runs at least that long, plus the most recent runs.
 */
export function pickCandidateRuns(runs, { perDistance = 3, recent = 10, cap = 30 } = {}) {
  const ids = [];
  const add = (r) => { if (r && !ids.includes(r.id) && ids.length < cap) ids.push(r.id); };
  const recentFirst = [...runs].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  for (const std of STD) {
    runs
      .filter((r) => r.d >= std.distance * 0.99 && r.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, perDistance)
      .forEach(add);
  }
  recentFirst.slice(0, recent).forEach(add);
  return ids;
}

const MONTH_MS = 30.44 * 86400e3;

/**
 * Builds the PB table.
 * settings: { pbWindow: 'all'|3|6|12, overrides: {distance: seconds}, use: {distance: bool} }
 */
export function computePbs(efforts, settings = {}, now = Date.now()) {
  const months = settings.pbWindow && settings.pbWindow !== 'all' ? Number(settings.pbWindow) : null;
  const cutoff = months ? now - months * MONTH_MS : -Infinity;
  const best = new Map();
  let glitches = 0;
  for (const e of efforts) {
    if (Date.parse(e.date) < cutoff) continue;
    const std = STD.find((s) => s.distance === e.distance);
    if (!std) continue;
    if (e.time < std.wr * 0.98) { glitches++; continue; } // faster than the world record: GPS glitch
    const cur = best.get(e.distance);
    if (!cur || e.time < cur.time) best.set(e.distance, e);
  }

  const rows = STD.map((s) => {
    const fromStrava = best.get(s.distance) ?? null;
    const override = settings.overrides?.[s.distance] ?? null;
    return {
      name: s.name,
      distance: s.distance,
      strava: fromStrava && { time: fromStrava.time, date: fromStrava.date, activityId: fromStrava.activityId },
      manual: override,
      time: override ?? fromStrava?.time ?? null,
      source: override ? 'manual' : fromStrava ? 'strava' : null,
      suspicious: false,
    };
  });

  // A Strava PB far faster than your other PBs at nearby distances imply is likely a GPS glitch.
  // Use the median of those predictions (shorter and longer), so one soft PB (a slow long run
  // with stops) can't make a real race look like a glitch, and one glitch can't hide another.
  for (const row of rows) {
    if (row.source !== 'strava' || row.time == null) continue;
    const implied = [];
    for (const q of rows) {
      if (q === row || q.time == null) continue;
      const r = Math.min(row.distance, q.distance) / Math.max(row.distance, q.distance);
      if (r < 0.15) continue;
      implied.push(q.time * (row.distance / q.distance) ** RIEGEL);
    }
    implied.sort((x, y) => x - y);
    const n = implied.length;
    const expected = n ? (n % 2 ? implied[(n - 1) / 2] : (implied[n / 2 - 1] + implied[n / 2]) / 2) : NaN;
    row.suspicious = Number.isFinite(expected) && row.time < expected * 0.8;
  }
  for (const row of rows) {
    const explicit = settings.use?.[row.distance];
    row.used = row.time != null && (explicit ?? !row.suspicious);
  }

  const curve = buildCurve(rows.filter((r) => r.used).map((r) => ({ distance: r.distance, time: r.time })));
  return { rows, curve, glitches, window: months ? `${months}m` : 'all' };
}
