// Grade-adjusted effort: turns a segment's elevation profile into a "flat-equivalent" distance.
//
// Cost curve: a GAP-style quadratic fitted to published grade-adjusted-pace data.
//   f(g) = 1 + 0.0298·g + 0.0018·g²   (g = grade in %, clamped to ±30)
// f(0) = 1, f(+10) ≈ 1.48, minimum ≈ 0.88 near −8% (gentle downhills are fastest),
// and steep downhills get slower again, as they do in real running.

export const MAX_GRADE = 30;

export function gradeFactor(gradePct) {
  const g = Math.max(-MAX_GRADE, Math.min(MAX_GRADE, Number(gradePct) || 0));
  return 1 + 0.0298 * g + 0.0018 * g * g;
}

/**
 * Flat-equivalent distance from distance/altitude streams (metres).
 * Altitude gets a light 3-point smoothing, then grade is measured over chunks of
 * at least `windowM` metres so GPS/DEM noise doesn't create fake steep pitches.
 */
export function flatEquivalent(distance, altitude, windowM = 20) {
  if (!Array.isArray(distance) || !Array.isArray(altitude)) return null;
  const n = Math.min(distance.length, altitude.length);
  if (n < 2) return null;
  const alt = Array.from({ length: n }, (_, i) =>
    (altitude[Math.max(0, i - 1)] + altitude[i] + altitude[Math.min(n - 1, i + 1)]) / 3);

  let flat = 0, total = 0, gain = 0, loss = 0, i = 0;
  while (i < n - 1) {
    let j = i + 1;
    while (j < n - 1 && distance[j] - distance[i] < windowM) j++;
    const d = distance[j] - distance[i];
    if (d > 0) {
      const dz = alt[j] - alt[i];
      flat += d * gradeFactor((dz / d) * 100);
      total += d;
      if (dz > 0) gain += dz; else loss -= dz;
    }
    i = j;
  }
  if (!total) return null;
  return { factor: flat / total, gain, loss, source: 'stream' };
}

/** Fallback when no elevation stream is available: use the segment's average grade. */
export function flatEquivalentFromGrade(avgGradePct) {
  return { factor: gradeFactor(avgGradePct), gain: null, loss: null, source: 'grade' };
}

/** Accepts Strava's streams response in either key_by_type (object) or array form. */
export function elevationFromStreams(streams, avgGradePct) {
  const get = (type) => (Array.isArray(streams) ? streams.find((s) => s.type === type) : streams?.[type])?.data;
  return flatEquivalent(get('distance'), get('altitude')) ?? flatEquivalentFromGrade(avgGradePct);
}
