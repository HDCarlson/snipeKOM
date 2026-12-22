// Predicts a runner's time for any distance from their PBs, then ranks segments.
// No machine learning: plain formulas (Strava API Policy §5.3).

import { gradeFactor } from './elevation.mjs';

export const RIEGEL = 1.06;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const localExp = (a, b) => clamp(Math.log(b.time / a.time) / Math.log(b.distance / a.distance), 1.02, 1.15);

/** Least-squares slope of log(time) vs log(distance), clamped to a sane range. */
export function fitExponent(points) {
  if (points.length < 2) return RIEGEL;
  const xs = points.map((p) => Math.log(p.distance));
  const ys = points.map((p) => Math.log(p.time));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den ? clamp(num / den, 1.02, 1.15) : RIEGEL;
}

/**
 * Builds the performance curve from PBs [{distance (m), time (s)}].
 * "Soft" PBs (a distance you've never raced hard) are lifted using longer PBs:
 * if you ran 5K in 25:00, your 1 mile can't really be slower than the 5K implies.
 * Only longer→shorter lifting is applied (a fast 400m says little about your 10K).
 */
export function buildCurve(pbs) {
  const byDist = new Map();
  for (const p of pbs) {
    if (!(p.distance > 0 && p.time > 0)) continue;
    const cur = byDist.get(p.distance);
    if (!cur || p.time < cur) byDist.set(p.distance, p.time);
  }
  const pts = [...byDist].map(([distance, time]) => ({ distance, time })).sort((a, b) => a.distance - b.distance);
  const points = pts.map((p) => {
    let time = p.time;
    for (const q of pts) {
      if (q.distance <= p.distance) continue;
      const r = p.distance / q.distance;
      if (r < 0.25) continue;
      time = Math.min(time, q.time * r ** RIEGEL);
    }
    return { distance: p.distance, time, lifted: time < p.time - 0.5 };
  });
  for (let i = points.length - 2; i >= 0; i--) {
    if (points[i].time >= points[i + 1].time) points[i].time = points[i + 1].time * 0.999;
  }
  return { points, exponent: fitExponent(points) };
}

/** Predicted time (s) to run `d` metres flat, with a confidence label. */
export function predictTime(curve, d) {
  const P = curve?.points ?? [];
  if (!P.length || !(d > 0)) return null;
  if (P.length === 1) return { time: P[0].time * (d / P[0].distance) ** RIEGEL, confidence: 'low' };

  const first = P[0], last = P[P.length - 1];
  let time, confidence;
  if (d < first.distance) {
    time = first.time * (d / first.distance) ** localExp(P[0], P[1]);
    confidence = d < first.distance / 2 ? 'low' : 'medium';
  } else if (d > last.distance) {
    const b = Math.max(localExp(P[P.length - 2], last), curve.exponent);
    time = last.time * (d / last.distance) ** b;
    confidence = d > last.distance * 2 ? 'low' : 'medium';
  } else {
    for (let i = 0; i < P.length - 1; i++) {
      if (d <= P[i + 1].distance) {
        const a = P[i], c = P[i + 1];
        const f = Math.log(d / a.distance) / Math.log(c.distance / a.distance);
        time = Math.exp(Math.log(a.time) + f * Math.log(c.time / a.time));
        break;
      }
    }
    confidence = 'high';
  }
  if (d < 400) confidence = 'low'; // sprints: aerobic PB curves extrapolate poorly
  return { time, confidence };
}

/** Parses Strava's xoms strings: "17s", "1:17", "1:02:03". */
export function parseXomTime(s) {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return s > 0 ? s : null;
  const str = String(s).trim();
  const sec = str.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (sec) return Number(sec[1]);
  const parts = str.split(':').map(Number);
  if (!parts.length || parts.some((x) => Number.isNaN(x))) return null;
  const total = parts.reduce((acc, p) => acc * 60 + p, 0);
  return total > 0 ? total : null;
}

/**
 * Scores one segment for the athlete.
 * ratio = predicted ÷ record: < 1 means the model thinks you'd take it; 0 means no record yet ("open").
 */
export function rankSegment(seg, curve, target = 'kom') {
  const hasXoms = !!seg.xoms;
  const targetTime = hasXoms ? parseXomTime(target === 'qom' ? seg.xoms.qom : seg.xoms.kom) : null;
  const open = hasXoms && !targetTime;
  const factor = seg.elevation?.factor ?? gradeFactor(seg.avgGrade ?? 0);
  const flatDistance = seg.distance * factor;
  const pred = predictTime(curve, flatDistance);
  const ratio = open ? 0 : pred && targetTime ? pred.time / targetTime : null;
  return {
    id: seg.id,
    name: seg.name,
    distance: seg.distance,
    avgGrade: seg.avgGrade,
    elevGain: seg.elevation?.gain ?? seg.elevGain ?? null,
    factor,
    flatDistance,
    elevationSource: seg.elevation?.source ?? 'grade',
    poly: seg.poly,
    start: seg.start,
    city: seg.city ?? null,
    starred: !!seg.starred,
    targetType: target,
    target: targetTime,
    open,
    predicted: pred?.time ?? null,
    confidence: pred?.confidence ?? null,
    ratio,
    gap: pred && targetTime ? pred.time - targetTime : null,
    pr: seg.pr ?? null,
    checkedAt: seg.fetchedAt ?? null,
    src: seg.src ?? null,
    held: !!(seg.pr && targetTime && seg.pr.time <= targetTime),
  };
}

export function rankSegments(segments, curve, target = 'kom') {
  return segments
    .map((s) => rankSegment(s, curve, target))
    .sort((a, b) => (a.ratio ?? Infinity) - (b.ratio ?? Infinity) || a.distance - b.distance);
}
