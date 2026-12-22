// A local fake Strava (OAuth + API) with made-up data, for trying the UI without
// touching the real Strava API or your account.
//
//   node scripts/fake-strava-server.mjs            (listens on :4010)
//   STRAVA_API_BASE=http://localhost:4010/api/v3 STRAVA_OAUTH_BASE=http://localhost:4010 npm run dev

import { createServer } from 'node:http';
import { makeWorld, installFakeStrava, CENTER } from '../api/test/fake-strava.mjs';

const PORT = Number(process.env.FAKE_PORT || 4010);
const world = makeWorld({ runCount: 16, segmentsPerRun: 4 });
const names = ['Techwood Dash', 'Park Loop Climb', 'Bridge Sprint', 'Old Mill Hill', 'River Path Flyer', 'Library Steps', 'North Ave Drag', 'Campus Cruise', 'Water Tower Grind', 'Greenway Mile'];
Object.values(world.segments).forEach((s, i) => {
  s.name = names[i % names.length] + (i >= names.length ? ` ${Math.floor(i / names.length) + 1}` : '');
  s.xoms.kom = ['1:05', '2:10', '0:58', '3:40', '4:59', '1:30', '2:45', '6:10', '1:50', '7:30'][i % 10];
  s.xoms.qom = i % 3 === 0 ? null : s.xoms.kom.replace(/^(\d+)/, (m) => String(Number(m) + 1));
  s.distance = 300 + ((i * 377) % 1600);
  s.average_grade = ((i * 7) % 11) - 3;
});
// Give the fake athlete realistic best efforts.
for (const d of Object.values(world.details)) {
  d.best_efforts = [
    ['400m', 400, 88], ['1/2 mile', 805, 190], ['1K', 1000, 240], ['1 mile', 1609, 400],
    ['2 mile', 3219, 850], ['5K', 5000, 1350], ['10K', 10000, 2850],
  ].map(([name, distance, t]) => ({ name, distance, elapsed_time: t + (d.id % 5) * 3, start_date: '2026-11-01T08:00:00Z' }));
}

const fake = installFakeStrava(world, { limit15: 100000 });

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === '/oauth/authorize') {
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.search = new URLSearchParams({ code: 'fake-code', state: url.searchParams.get('state') ?? '', scope: 'read,activity:read_all,profile:read_all' });
    res.writeHead(302, { location: back.toString() }).end();
    return;
  }
  let body = '';
  for await (const c of req) body += c;
  const out = await fetch(`https://strava.test${url.pathname}${url.search}`, { method: req.method, body: body || undefined });
  const headers = Object.fromEntries(out.headers);
  res.writeHead(out.status, headers).end(await out.text());
}).listen(PORT, () => console.log(`Fake Strava on http://localhost:${PORT} (centre ${CENTER.join(', ')}); calls so far: ${fake.log.length}`));
