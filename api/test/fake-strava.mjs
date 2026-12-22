// A fake Strava API for tests: no network, no real account. Install with installFakeStrava().

import { encodePolyline } from '../src/geo.mjs';

export const CENTER = [33.7756, -84.3963];
const off = ([lat, lng], dLat, dLng) => [lat + dLat, lng + dLng];

export function makeWorld({ runCount = 12, segmentsPerRun = 3 } = {}) {
  const segments = {};
  const runs = [];
  const details = {};
  let segId = 1000;
  for (let i = 0; i < runCount; i++) {
    const near = i % 4 !== 3; // every 4th run is far away
    const base = near ? CENTER : off(CENTER, 1, 1);
    const path = [base, off(base, 0.005, 0), off(base, 0.005, 0.005)];
    const id = 500 + i;
    runs.push({
      id, sport_type: i === 5 ? 'Ride' : 'Run', distance: 5000 + i * 100, moving_time: 1500, average_speed: 3.3,
      start_date: new Date(Date.UTC(2026, 11, 20 - i)).toISOString(), map: { summary_polyline: encodePolyline(path) },
    });
    const efforts = [];
    for (let k = 0; k < segmentsPerRun; k++) {
      const sid = near && k < 2 ? 1000 + k + (i % 3) * 2 : segId++ + 5000; // overlapping nearby segments
      const start = near ? off(CENTER, 0.001 * k, 0) : off(CENTER, 1, 1);
      segments[sid] ??= {
        id: sid, name: `Seg ${sid}`, activity_type: 'Run', distance: 400 + k * 300, average_grade: k, start_latlng: start,
        end_latlng: off(start, 0.002, 0), hazardous: false, total_elevation_gain: 5 * k, map: { polyline: encodePolyline([start, off(start, 0.002, 0)]) },
        xoms: { kom: k === 2 ? '9:59' : '1:30', qom: null, overall: '1:30' }, athlete_segment_stats: { pr_elapsed_time: 200, effort_count: 2 },
      };
      efforts.push({ segment: segments[sid] });
    }
    details[id] = {
      id, segment_efforts: efforts,
      best_efforts: [{ name: '1K', distance: 1000, elapsed_time: 300 + i, start_date: runs[i].start_date }, { name: '5K', distance: 5000, elapsed_time: 1600 + i, start_date: runs[i].start_date }],
    };
  }
  return { runs, details, segments };
}

export function installFakeStrava(world, { limit15 = 100, usage15 = 0, fail = {} } = {}) {
  const log = [];
  let used = usage15;
  const original = globalThis.fetch;
  globalThis.fetch = async (input, opts = {}) => {
    const url = new URL(String(input));
    log.push(`${opts.method ?? 'GET'} ${url.pathname}`);
    const reply = (status, body) => {
      used++;
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'x-ratelimit-limit': `${limit15 * 2},2000`, 'x-ratelimit-usage': `${used},${used}`, 'x-readratelimit-limit': `${limit15},1000`, 'x-readratelimit-usage': `${used},${used}` },
      });
    };
    if (url.pathname === '/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'r2', expires_at: Math.floor(Date.now() / 1000) + 21600, athlete: { id: 42, firstname: 'Test', sex: 'M' } }), { status: 200 });
    }
    if (used >= limit15) return reply(429, { message: 'Rate Limit Exceeded' });
    const p = url.pathname.replace(/^\/api\/v3/, '');
    if (fail.outage && /^\/segments\/\d+$/.test(p)) {
      used++;
      return new Response('<html><title>Strava is temporarily unavailable</title>' + 'x'.repeat(5000) + '</html>', { status: 597, headers: { 'content-type': 'text/html' } });
    }
    if (p === '/athlete') return reply(200, { id: 42, firstname: 'Test', sex: 'M', measurement_preference: 'feet' });
    if (p === '/athlete/activities') {
      if (url.searchParams.get('after')) return reply(200, []);
      const page = Number(url.searchParams.get('page') ?? 1);
      return reply(200, page === 1 ? world.runs : []);
    }
    if (p === '/segments/starred') return reply(200, []);
    let m;
    if ((m = p.match(/^\/activities\/(\d+)$/))) return reply(200, world.details[m[1]]);
    if ((m = p.match(/^\/segments\/(\d+)\/streams$/))) {
      if (fail.streams) return reply(404, { message: 'Not Found' });
      return reply(200, { distance: { data: [0, 100, 200, 300, 400] }, altitude: { data: [10, 11, 12, 13, 14] } });
    }
    if ((m = p.match(/^\/segments\/(\d+)$/))) {
      const s = world.segments[m[1]];
      return s ? reply(200, s) : reply(404, { message: 'Not Found' });
    }
    return reply(404, { message: 'Not Found' });
  };
  return { log, restore: () => { globalThis.fetch = original; }, get used() { return used; } };
}

export const TEST_CONFIG = {
  clientId: '1', clientSecret: 's', sessionSecret: 'test-secret', apiBase: 'https://strava.test/api/v3',
  oauthBase: 'https://strava.test', revokePath: '/oauth/deauthorize', originVerify: '', publicUrl: '',
  secureCookies: false, stepBudget: 12,
};
