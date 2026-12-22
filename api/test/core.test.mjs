import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeFactor, flatEquivalent, elevationFromStreams } from '../src/elevation.mjs';
import { buildCurve, predictTime, parseXomTime, rankSegments, fitExponent } from '../src/predict.mjs';
import { computePbs, pickCandidateRuns, effortsFromActivity, STD } from '../src/pbs.mjs';
import { encodePolyline, decodePolyline, haversine, decimate } from '../src/geo.mjs';

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

// ---------- elevation ----------
test('grade factor: flat is 1, uphill costs more, gentle downhill helps, steep downhill does not', () => {
  assert.equal(gradeFactor(0), 1);
  near(gradeFactor(10), 1.478, 0.001);
  assert.ok(gradeFactor(-8) < gradeFactor(-2));
  assert.ok(gradeFactor(-25) > gradeFactor(-8));
  assert.equal(gradeFactor(80), gradeFactor(30)); // clamped
});

test('flat profile gives factor 1; steady 5% climb gives f(5)', () => {
  const d = Array.from({ length: 101 }, (_, i) => i * 10);
  near(flatEquivalent(d, d.map(() => 100)).factor, 1, 1e-9);
  const climb = flatEquivalent(d, d.map((x) => 100 + x * 0.05));
  near(climb.factor, gradeFactor(5), 0.01);
  near(climb.gain, 50, 1);
});

test('rolling profile costs more than its average grade suggests', () => {
  const d = Array.from({ length: 201 }, (_, i) => i * 10); // 2 km
  const alt = d.map((x) => 100 + 20 * Math.sin(x / 150)); // net ~0
  const e = flatEquivalent(d, alt);
  assert.ok(e.factor > 1.0, `factor ${e.factor}`);
});

test('streams in array form and missing streams fall back to grade', () => {
  const arr = [{ type: 'distance', data: [0, 50, 100] }, { type: 'altitude', data: [10, 10, 10] }];
  assert.equal(elevationFromStreams(arr, 3).source, 'stream');
  const fb = elevationFromStreams(null, 4);
  assert.equal(fb.source, 'grade');
  near(fb.factor, gradeFactor(4), 1e-9);
});

// ---------- prediction ----------
const pbs = [
  { distance: 400, time: 80 },
  { distance: 1609, time: 6 * 60 + 30 },
  { distance: 5000, time: 22 * 60 },
  { distance: 10000, time: 46 * 60 },
];

test('predictions reproduce PBs exactly and are monotonic between them', () => {
  const curve = buildCurve(pbs);
  for (const p of curve.points) near(predictTime(curve, p.distance).time, p.time, 1e-6);
  let prev = 0;
  for (let d = 300; d <= 20000; d += 100) {
    const t = predictTime(curve, d).time;
    assert.ok(t > prev, `not monotonic at ${d}`);
    prev = t;
  }
});

test('confidence: inside PB range high, sprints low, far extrapolation low', () => {
  const curve = buildCurve(pbs);
  assert.equal(predictTime(curve, 3000).confidence, 'high');
  assert.equal(predictTime(curve, 300).confidence, 'low');
  assert.equal(predictTime(curve, 30000).confidence, 'low');
});

test('soft PB is lifted by a faster longer PB', () => {
  // A slow 5K (easy effort) next to a fast 10K: the 5K is lifted to what the 10K implies.
  const curve = buildCurve([{ distance: 5000, time: 30 * 60 }, { distance: 10000, time: 50 * 60 }]);
  const five = curve.points.find((p) => p.distance === 5000);
  assert.ok(five.lifted);
  near(five.time, 50 * 60 * 0.5 ** 1.06, 0.01);
  // A slow 10K is never "lifted" by a shorter PB.
  const c2 = buildCurve([{ distance: 5000, time: 25 * 60 }, { distance: 10000, time: 85 * 60 + 31 }]);
  assert.equal(c2.points.find((p) => p.distance === 10000).lifted, false);
});

test('fitExponent is clamped to a sane range', () => {
  assert.equal(fitExponent([{ distance: 1000, time: 100 }, { distance: 2000, time: 1000 }]), 1.15);
  assert.equal(fitExponent([{ distance: 1000 }]), 1.06);
});

test('parseXomTime handles Strava formats', () => {
  assert.equal(parseXomTime('17s'), 17);
  assert.equal(parseXomTime('1:17'), 77);
  assert.equal(parseXomTime('1:02:03'), 3723);
  assert.equal(parseXomTime(null), null);
  assert.equal(parseXomTime('abc'), null);
});

test('ranking: easier segments first, open QOM at top, held flagged', () => {
  const curve = buildCurve(pbs);
  const segs = [
    { id: 'hard', name: 'Hard', distance: 1000, avgGrade: 0, xoms: { kom: '2:40', qom: '3:10' }, elevation: { factor: 1, source: 'stream' } },
    { id: 'easy', name: 'Easy', distance: 1000, avgGrade: 0, xoms: { kom: '5:00', qom: null }, elevation: { factor: 1, source: 'stream' }, pr: { time: 290 } },
    { id: 'hill', name: 'Hill', distance: 1000, avgGrade: 8, xoms: { kom: '5:00', qom: '6:00' } },
  ];
  const kom = rankSegments(segs, curve, 'kom');
  assert.deepEqual(kom.map((r) => r.id), ['easy', 'hill', 'hard']);
  assert.ok(kom[0].ratio < 1 && kom[0].held);
  assert.ok(kom[1].ratio > kom[0].ratio, 'hill should be harder than the flat segment with the same record');
  const qom = rankSegments(segs, curve, 'qom');
  assert.equal(qom[0].id, 'easy');
  assert.ok(qom[0].open && qom[0].ratio === 0);
});

// ---------- PBs ----------
const efforts = [
  { distance: 400, time: 134, date: '2026-12-01T10:00:00Z', activityId: '1' },
  { distance: 400, time: 30, date: '2026-12-01T10:00:00Z', activityId: '2' }, // faster than WR: glitch
  { distance: 1000, time: 343, date: '2026-12-01T10:00:00Z', activityId: '1' },
  { distance: 5000, time: 1814, date: '2025-01-01T10:00:00Z', activityId: '3' }, // old
  { distance: 10000, time: 5131, date: '2026-12-01T10:00:00Z', activityId: '1' },
];
const NOW = Date.parse('2026-12-21T00:00:00Z');

test('computePbs drops WR-beating glitches and applies the time window', () => {
  const all = computePbs(efforts, { pbWindow: 'all' }, NOW);
  assert.equal(all.glitches, 1);
  assert.equal(all.rows.find((r) => r.distance === 400).time, 134);
  assert.equal(all.rows.find((r) => r.distance === 5000).time, 1814);
  const recent = computePbs(efforts, { pbWindow: 6 }, NOW);
  assert.equal(recent.rows.find((r) => r.distance === 5000).time, null);
});

test('manual overrides win and "use" toggles exclude rows from the curve', () => {
  const out = computePbs(efforts, { pbWindow: 'all', overrides: { 5000: 1500 }, use: { 400: false } }, NOW);
  const five = out.rows.find((r) => r.distance === 5000);
  assert.equal(five.time, 1500);
  assert.equal(five.source, 'manual');
  assert.ok(!out.curve.points.some((p) => p.distance === 400));
});

test('suspiciously fast short PB is flagged and unused by default', () => {
  const e = [
    { distance: 1000, time: 150, date: '2026-12-01T10:00:00Z', activityId: '9' }, // 2:30 1K
    { distance: 5000, time: 1800, date: '2026-12-01T10:00:00Z', activityId: '9' }, // 30:00 5K
  ];
  const out = computePbs(e, {}, NOW);
  const k = out.rows.find((r) => r.distance === 1000);
  assert.ok(k.suspicious && !k.used);
  const forced = computePbs(e, { use: { 1000: true } }, NOW);
  assert.ok(forced.rows.find((r) => r.distance === 1000).used);
});

test('pickCandidateRuns prefers fast runs per distance plus recent runs, capped', () => {
  const runs = Array.from({ length: 60 }, (_, i) => ({
    id: String(i), d: 3000 + i * 300, s: 2.5 + (i % 7) * 0.1, date: new Date(NOW - i * 86400e3).toISOString(),
  }));
  const ids = pickCandidateRuns(runs);
  assert.ok(ids.length <= 30);
  assert.ok(ids.includes('0'), 'most recent run included');
  assert.equal(new Set(ids).size, ids.length);
});

test('effortsFromActivity maps Strava best efforts by name', () => {
  const out = effortsFromActivity({ id: 5, best_efforts: [{ name: '1 mile', distance: 1609.3, elapsed_time: 562, start_date: 'x' }, { name: 'weird', distance: 123, elapsed_time: 9 }] });
  assert.deepEqual(out, [{ distance: 1609, time: 562, date: 'x', activityId: '5' }]);
});

// ---------- geo ----------
test('polyline round-trips and decimate keeps endpoints', () => {
  const pts = [[33.77, -84.39], [33.7712, -84.3905], [33.7731, -84.392]];
  const back = decodePolyline(encodePolyline(pts));
  back.forEach((p, i) => { near(p[0], pts[i][0], 1e-5); near(p[1], pts[i][1], 1e-5); });
  const many = Array.from({ length: 500 }, (_, i) => [i, i]);
  const d = decimate(many, 50);
  assert.equal(d.length, 50);
  assert.deepEqual(d[0], [0, 0]);
  assert.deepEqual(d[49], [499, 499]);
  near(haversine([0, 0], [0, 1]), 111195, 50);
});

test('a slow longer run does not make real shorter PBs look like glitches', () => {
  const d = '2026-12-01T10:00:00Z', old = '2025-08-01T10:00:00Z';
  const e = [
    { distance: 1000, time: 211, date: d, activityId: '1' },
    { distance: 1609, time: 345, date: d, activityId: '1' },
    { distance: 3219, time: 764, date: d, activityId: '2' },
    { distance: 5000, time: 1217, date: d, activityId: '2' },
    { distance: 10000, time: 3600, date: old, activityId: '4' }, // easy 10K with stops
  ];
  const out = computePbs(e, {}, NOW);
  for (const r of out.rows.filter((x) => x.time != null)) assert.ok(!r.suspicious, `${r.name} flagged`);
  // A real GPS spike among them is still caught.
  const spiked = computePbs([...e, { distance: 805, time: 130, date: d, activityId: '5' }], {}, NOW);
  assert.ok(spiked.rows.find((r) => r.distance === 805).suspicious);
});

test('PB scan stops at 10K', () => {
  assert.ok(STD.every((s) => s.distance <= 10000));
  assert.ok(STD.some((s) => s.distance === 10000));
  const out = computePbs([{ distance: 21097, time: 5391, date: '2026-12-01T10:00:00Z', activityId: '1' }], {}, NOW);
  assert.ok(!out.rows.some((r) => r.distance > 10000));
});
