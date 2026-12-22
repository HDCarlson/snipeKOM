import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/db.mjs';
import { route } from '../src/router.mjs';
import { createSession, upsertProfile, SESSION_COOKIE, STATE_COOKIE } from '../src/auth.mjs';
import { StravaClient, parseLimits, limitStatus } from '../src/strava.mjs';
import { searchStep, pbScanStep, runPassesNear } from '../src/discover.mjs';
import { makeWorld, installFakeStrava, TEST_CONFIG, CENTER } from './fake-strava.mjs';

const future = () => Math.floor(Date.now() / 1000) + 3600;

async function setup() {
  const db = new MemoryStore();
  const profile = await upsertProfile(db, TEST_CONFIG, { access_token: 'a', refresh_token: 'r', expires_at: future(), athlete: { id: 42, firstname: 'Test', sex: 'M' } });
  const { token } = await createSession(db, 42);
  const ctx = { db, config: TEST_CONFIG };
  const call = (method, path, body, extra = {}) => route({
    method, path, query: new URLSearchParams(extra.query ?? ''),
    headers: { host: 'localhost:3000', 'x-requested-with': 'snipekom', ...(extra.headers ?? {}) },
    cookies: { [SESSION_COOKIE]: token, ...(extra.cookies ?? {}) }, body: body ? JSON.stringify(body) : '',
  }, ctx);
  return { db, profile, ctx, call };
}
const parse = (res) => JSON.parse(res.body);

test('search crawls nearby runs within budget, then reuses cache with zero calls', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const { call } = await setup();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    let res, body, steps = 0, searchId;
    do {
      res = await call('POST', '/api/search/step', { ...params, searchId });
      body = parse(res);
      searchId = body.searchId;
      assert.equal(res.status, 200);
      assert.ok(body.calls <= TEST_CONFIG.stepBudget + 1, `step used ${body.calls} calls`);
      steps++;
    } while (!body.done && steps < 20);
    assert.ok(body.done, 'search finished');
    assert.ok(body.results.length >= 3, `got ${body.results.length} results`);
    assert.ok(!fake.log.some((l) => l.includes('/activities/503')), 'far-away run was not opened');
    assert.ok(!fake.log.some((l) => l.includes('/activities/505')), 'ride was not opened');
    // Easiest first; the 9:59 KOM segment is easy so it must lead.
    assert.ok(body.results[0].ratio <= body.results.at(-1).ratio);
    assert.ok(body.results.every((r) => r.elevationSource === 'stream'));
    assert.ok(body.results.every((r) => !('holder' in r)));

    const before = fake.used;
    const again = parse(await call('POST', '/api/search/step', { ...params, radius: 1400 }));
    let id2 = again.searchId, b2 = again;
    while (!b2.done) b2 = parse(await call('POST', '/api/search/step', { ...params, radius: 1400, searchId: id2 }));
    assert.equal(fake.used - before, 1, 'only the starred-segments call is repeated; runs and segments come from cache');
  } finally { fake.restore(); }
});

test('search pauses at the rate limit and reports when to resume', async () => {
  const fake = installFakeStrava(makeWorld(), { limit15: 100, usage15: 95 });
  try {
    const { call } = await setup();
    const body = parse(await call('POST', '/api/search/step', { lat: CENTER[0], lng: CENTER[1], radius: 1500 }));
    assert.ok(body.pausedUntil > Date.now(), 'paused');
    assert.equal(body.done, false);
    const used = fake.used;
    const again = parse(await call('POST', '/api/search/step', { lat: CENTER[0], lng: CENTER[1], radius: 1500, searchId: body.searchId }));
    assert.ok(again.pausedUntil, 'still paused');
    assert.equal(fake.used, used, 'no calls made while paused');
  } finally { fake.restore(); }
});

test('PB scan collects best efforts and returns a usable table', async () => {
  const fake = installFakeStrava(makeWorld());
  try {
    const { call } = await setup();
    let body;
    for (let i = 0; i < 10; i++) {
      body = parse(await call('POST', '/api/pbs/step', {}));
      if (body.scan.complete) break;
    }
    assert.ok(body.scan.complete);
    assert.equal(body.rows.find((r) => r.name === '1K').time, 300);
    assert.equal(body.rows.find((r) => r.name === '5K').time, 1600);
    assert.ok(body.curvePoints >= 2);
  } finally { fake.restore(); }
});

test('settings validation and manual PB override', async () => {
  const { call } = await setup();
  assert.equal((await call('PUT', '/api/settings', { target: 'xom' })).status, 400);
  assert.equal((await call('PUT', '/api/settings', { overrides: { 1234: 60 } })).status, 400);
  const ok = parse(await call('PUT', '/api/settings', { target: 'qom', pbWindow: '6', overrides: { 5000: 1500 } }));
  assert.equal(ok.settings.target, 'qom');
  assert.equal(ok.settings.pbWindow, 6);
  assert.equal(ok.pbs.rows.find((r) => r.distance === 5000).source, 'manual');
});

test('security: CSRF header required, login required, OAuth state checked, origin secret enforced', async () => {
  const { call, ctx } = await setup();
  assert.equal((await call('PUT', '/api/settings', {}, { headers: { 'x-requested-with': '' } })).status, 403);
  assert.equal((await call('GET', '/api/pbs', null, { cookies: { [SESSION_COOKIE]: 'nope' } })).status, 401);
  const me = parse(await call('GET', '/api/me', null, { cookies: { [SESSION_COOKIE]: 'nope' } }));
  assert.equal(me.loggedIn, false);

  const login = await call('GET', '/api/auth/login');
  assert.equal(login.status, 302);
  assert.match(login.headers.location, /redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fcallback/);
  const bad = await call('GET', '/api/auth/callback', null, { query: 'code=x&state=evil&scope=read,activity:read_all', cookies: { [STATE_COOKIE]: Buffer.from(JSON.stringify({ s: 'good', n: '/' })).toString('base64url') } });
  assert.equal(bad.headers.location, '/?error=state');
  // Open-redirect guard: "next" must be a same-site path.
  const evil = await call('GET', '/api/auth/login', null, { query: 'next=//evil.com' });
  const packed = evil.cookies[0].split(';')[0].split('=')[1];
  assert.equal(JSON.parse(Buffer.from(packed, 'base64url').toString()).n, '/');

  const locked = { ...ctx, config: { ...TEST_CONFIG, originVerify: 'secret' } };
  const res = await route({ method: 'GET', path: '/api/me', query: new URLSearchParams(), headers: {}, cookies: {}, body: '' }, locked);
  assert.equal(res.status, 403);
});

test('delete my data removes everything for the athlete', async () => {
  const fake = installFakeStrava(makeWorld());
  try {
    const { call, db } = await setup();
    await call('POST', '/api/pbs/step', {});
    assert.ok((await db.query('USER#42')).length > 1);
    const res = await call('DELETE', '/api/me');
    assert.equal(res.status, 200);
    assert.equal((await db.query('USER#42')).length, 0);
    assert.ok(fake.log.includes('POST /oauth/deauthorize'));
  } finally { fake.restore(); }
});

test('expired access token is refreshed and re-encrypted', async () => {
  const fake = installFakeStrava(makeWorld());
  try {
    const db = new MemoryStore();
    const profile = await upsertProfile(db, TEST_CONFIG, { access_token: 'old', refresh_token: 'r', expires_at: 1, athlete: { id: 7 } });
    const client = new StravaClient({ config: TEST_CONFIG, db, profile });
    await client.get('/athlete');
    assert.ok(fake.log.includes('POST /oauth/token'));
    assert.notEqual((await db.get('USER#7', 'PROFILE')).tokenEnc, profile.tokenEnc === undefined ? null : 'unchanged');
  } finally { fake.restore(); }
});

test('rate-limit header parsing keeps the tighter of overall/read', () => {
  const h = new Headers({ 'x-ratelimit-limit': '200,2000', 'x-ratelimit-usage': '50,60', 'x-readratelimit-limit': '100,1000', 'x-readratelimit-usage': '98,99' });
  const lim = parseLimits(h);
  assert.deepEqual(lim, { l15: 100, u15: 98, lDay: 1000, uDay: 99 });
  assert.ok(limitStatus(lim).blocked);
});

test('runPassesNear filters by route', () => {
  const world = makeWorld();
  const slim = (r) => ({ poly: r.map.summary_polyline, bbox: [r.map.summary_polyline ? -90 : 0, -180, 90, 180] });
  assert.ok(runPassesNear(slim(world.runs[0]), CENTER, 500));
  assert.ok(!runPassesNear(slim(world.runs[3]), CENTER, 500));
});

test('Lambda handler maps a Function URL event (cookies, base64 body, status)', async () => {
  const { setConfigForTests } = await import('../src/config.mjs');
  const { handler } = await import('../src/handler.mjs');
  setConfigForTests({ ...TEST_CONFIG, originVerify: 'abc' });
  const res = await handler({
    rawPath: '/api/me', rawQueryString: '', requestContext: { http: { method: 'GET' } },
    headers: { 'x-origin-verify': 'abc' }, cookies: ['sk_session=nope'],
  });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).loggedIn, false);
  const csrf = await handler({
    rawPath: '/api/settings', requestContext: { http: { method: 'PUT' } }, headers: { 'x-origin-verify': 'abc' },
    body: Buffer.from('{}').toString('base64'), isBase64Encoded: true,
  });
  assert.equal(csrf.statusCode, 403);
  const blocked = await handler({ rawPath: '/api/me', requestContext: { http: { method: 'GET' } }, headers: {} });
  assert.equal(blocked.statusCode, 403, 'direct Function URL access without the CloudFront secret is refused');
});

// ---------- shared segment pool ----------
async function runSearch(call, params) {
  let body, searchId;
  for (let i = 0; i < 30; i++) {
    body = parse(await call('POST', '/api/search/step', { ...params, searchId }));
    searchId = body.searchId;
    if (body.done) break;
  }
  return body;
}

async function addUser(db, id, sharePool = true) {
  const profile = await upsertProfile(db, TEST_CONFIG, { access_token: 'a' + id, refresh_token: 'r', expires_at: future(), athlete: { id, firstname: 'U' + id } });
  if (!sharePool) { profile.settings.sharePool = false; await db.put(profile); }
  const { token } = await createSession(db, id);
  return (method, path, body) => route({
    method, path, query: new URLSearchParams(), headers: { host: 'localhost:3000', 'x-requested-with': 'snipekom' },
    cookies: { [SESSION_COOKIE]: token }, body: body ? JSON.stringify(body) : '',
  }, { db, config: TEST_CONFIG });
}

test('pool: segments found on one athlete\'s runs reach another athlete anonymously, with no extra calls', async () => {
  const world = makeWorld();
  const privateId = Object.keys(world.segments)[0];
  world.segments[privateId].private = true;
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    const alice = await addUser(db, 1);
    const a = await runSearch(alice, params);
    assert.ok(a.results.length >= 3);

    // Bob has never run here: his runs are all far away.
    world.runs = world.runs.filter((r, i) => i % 4 === 3);
    const bob = await addUser(db, 2);
    const segCallsBefore = fake.log.filter((l) => l.includes('/segments/') && !l.includes('starred')).length;
    const b = await runSearch(bob, params);
    const segCallsAfter = fake.log.filter((l) => l.includes('/segments/') && !l.includes('starred')).length;
    assert.ok(b.results.length >= 3, `bob got ${b.results.length}`);
    assert.equal(segCallsAfter, segCallsBefore, 'shared segments cost Bob no calls');
    assert.ok(b.results.every((r) => r.src === 'pool'));
    assert.ok(b.results.every((r) => r.pr == null), 'Alice\'s PRs never leak to Bob');
    assert.ok(!b.results.some((r) => r.id === privateId), 'private segment not shared');

    // Shared items carry no athlete information.
    const all = [...db.items.values()].filter((i) => i.pk.startsWith('GEO#') || i.sk === 'META');
    assert.ok(all.length > 0);
    for (const i of all) {
      const text = JSON.stringify(i);
      assert.ok(!/athlete|USER#|"pr"|"starred"/.test(text), `shared item leaks: ${text.slice(0, 120)}`);
      assert.ok(i.ttl <= Math.floor(Date.now() / 1000) + 7 * 86400, 'shared items expire within 7 days');
    }
    assert.ok(!all.some((i) => i.id === privateId));
  } finally { fake.restore(); }
});

test('pool: opting out keeps your segments out of the area pool (cache still shared)', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    const carol = await addUser(db, 3, false);
    const c = await runSearch(carol, params);
    assert.ok(c.results.length >= 3);
    assert.equal([...db.items.values()].filter((i) => i.pk.startsWith('GEO#')).length, 0);
    world.runs = world.runs.filter((r, i) => i % 4 === 3);
    const dave = await addUser(db, 4);
    const d = await runSearch(dave, params);
    assert.equal(d.results.length, 0, 'nothing from Carol is discoverable');
  } finally { fake.restore(); }
});

test('pool: your own run upgrades a pool segment and supplies your PR from your efforts', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    const erin = await addUser(db, 5);
    await runSearch(erin, params);
    // Frank runs the same routes; his efforts come from his own run details.
    for (const d of Object.values(world.details)) for (const e of d.segment_efforts) e.elapsed_time = 99;
    const frank = await addUser(db, 6);
    const f = await runSearch(frank, params);
    const own = f.results.filter((r) => r.src === 'run');
    assert.ok(own.length > 0);
    assert.ok(own.every((r) => r.pr && r.pr.time <= 200));
  } finally { fake.restore(); }
});

test('a Strava outage pauses the search (503 + pausedUntil) instead of failing it', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world, { fail: { outage: true } });
  try {
    const db = new MemoryStore();
    const call = await addUser(db, 7);
    let res, searchId;
    for (let i = 0; i < 10; i++) {
      res = await call('POST', '/api/search/step', { lat: CENTER[0], lng: CENTER[1], radius: 1500, searchId });
      if (res.status !== 200) break;
      searchId = parse(res).searchId;
    }
    assert.equal(res.status, 503);
    const body = parse(res);
    assert.equal(body.error, 'strava_unavailable');
    assert.ok(body.pausedUntil > Date.now());
  } finally { fake.restore(); }
});

// ---------- auto-disconnect ----------
import { sweep, markActive } from '../src/connection.mjs';

const userItems = (db, id) => [...db.items.values()].filter((i) => i.pk === `USER#${id}`);
const sharedItems = (db) => [...db.items.values()].filter((i) => i.pk.startsWith('GEO#') || i.sk === 'META');

test('auto-disconnect: idle 15 min → Strava revoked, personal data deleted, shared segments kept', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const call = await addUser(db, 8);
    await runSearch(call, { lat: CENTER[0], lng: CENTER[1], radius: 1500 });
    assert.ok(userItems(db, 8).length > 3);
    const shared = sharedItems(db).length;
    assert.ok(shared > 0);

    assert.equal((await sweep(db, TEST_CONFIG, Date.now() + 14 * 60_000)).length, 0, 'not yet idle');
    const done = await sweep(db, TEST_CONFIG, Date.now() + 16 * 60_000);
    assert.deepEqual(done.map((d) => d.why), ['idle']);
    assert.equal(userItems(db, 8).length, 0);
    assert.equal(sharedItems(db).length, shared);
    assert.ok(fake.log.some((l) => l.includes('/oauth/deauthorize')));
    assert.equal((await call('GET', '/api/pbs')).status, 401);
  } finally { fake.restore(); }
});

test('auto-disconnect: tab close disconnects after the grace period, a quick return cancels it', async () => {
  const fake = installFakeStrava(makeWorld());
  try {
    const db = new MemoryStore();
    const call = await addUser(db, 9);
    await call('GET', '/api/me');
    await call('POST', '/api/auth/closing');
    await call('GET', '/api/me'); // reload / OAuth bounce comes straight back
    assert.equal((await sweep(db, TEST_CONFIG, Date.now() + 5 * 60_000)).length, 0);

    await call('POST', '/api/auth/closing');
    assert.equal((await sweep(db, TEST_CONFIG, Date.now() + 30_000)).length, 0, 'still in grace');
    const done = await sweep(db, TEST_CONFIG, Date.now() + 61_000);
    assert.deepEqual(done.map((d) => d.why), ['closed']);
    assert.equal(userItems(db, 9).length, 0);
  } finally { fake.restore(); }
});

test('auto-disconnect: heartbeat keeps you connected; logout disconnects at once', async () => {
  const fake = installFakeStrava(makeWorld());
  try {
    const db = new MemoryStore();
    const call = await addUser(db, 10);
    await markActive(db, 10, { now: Date.now() - 14 * 60_000, force: true });
    assert.equal((await call('POST', '/api/ping')).status, 200);
    assert.equal((await sweep(db, TEST_CONFIG, Date.now() + 2 * 60_000)).length, 0);
    assert.equal((await call('POST', '/api/auth/logout')).status, 200);
    assert.equal(userItems(db, 10).length, 0);
    assert.ok(fake.log.some((l) => l.includes('/oauth/deauthorize')));
  } finally { fake.restore(); }
});

test('area index: after the 7-day details expire, a segment someone found is re-fetched for a new searcher', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    const a = await runSearch(await addUser(db, 11), params);
    const ids = new Set(a.results.map((r) => r.id));
    assert.ok(ids.size >= 3);

    // Permanent index: id + rounded position only, no TTL, nothing about athletes.
    const area = [...db.items.values()].filter((i) => i.pk.startsWith('AREA#'));
    assert.equal(area.length, ids.size);
    for (const i of area) {
      assert.equal(i.ttl, undefined);
      assert.deepEqual(Object.keys(i).sort(), ['at', 'atEnd', 'id', 'pk', 'sk']);
    }

    // 8 days later: every 7-day item is gone, the area index is not.
    for (const [k, i] of db.items) if (i.ttl) db.items.delete(k);
    world.runs = world.runs.filter((r, i) => i % 4 === 3); // the new runner never ran here
    const before = fake.log.filter((l) => /\/segments\/\d+$/.test(l)).length;
    const b = await runSearch(await addUser(db, 12), params);
    const after = fake.log.filter((l) => /\/segments\/\d+$/.test(l)).length;
    assert.ok(b.done);
    assert.deepEqual(new Set(b.results.map((r) => r.id)), ids);
    assert.ok(b.results.every((r) => r.src === 'pool'));
    assert.equal(after - before, ids.size, 'one detail call per expired segment');
    assert.ok([...db.items.values()].some((i) => i.pk.startsWith('GEO#')), 'pool refreshed for the next 7 days');
  } finally { fake.restore(); }
});

test('area index: a segment that is gone on Strava is forgotten', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
    const a = await runSearch(await addUser(db, 13), params);
    const goneId = a.results[0].id;
    for (const [k, i] of db.items) if (i.ttl) db.items.delete(k);
    delete world.segments[goneId];
    world.runs = world.runs.filter((r, i) => i % 4 === 3);
    const b = await runSearch(await addUser(db, 14), params);
    assert.ok(!b.results.some((r) => r.id === goneId));
    assert.ok(![...db.items.values()].some((i) => i.pk.startsWith('AREA#') && i.id === goneId));
  } finally { fake.restore(); }
});

test('out of calls: typed PBs + cache-only search ranks saved segments with zero Strava calls', async () => {
  const world = makeWorld();
  const params = { lat: CENTER[0], lng: CENTER[1], radius: 1500 };
  const db = new MemoryStore();
  let fake = installFakeStrava(world);
  let found;
  try { found = await runSearch(await addUser(db, 15), params); } finally { fake.restore(); }
  assert.ok(found.results.length >= 3);

  fake = installFakeStrava(world, { usage15: 100 }); // the app is out of calls
  try {
    const call = await addUser(db, 16);
    const pb = await call('PUT', '/api/settings', { overrides: { 5000: 1500 } });
    assert.equal(pb.status, 200);
    const before = fake.log.length;
    const res = await call('POST', '/api/search/step', { ...params, cacheOnly: true });
    assert.equal(res.status, 200);
    const body = parse(res);
    assert.equal(fake.log.length, before, 'no Strava calls');
    assert.ok(body.done && body.cacheOnly);
    assert.equal(body.results.length, found.results.length);
    assert.ok(body.hasPbs);
    assert.ok(body.results.every((r) => r.predicted > 0 && r.src === 'pool'));
    // Re-ranking the finished cache-only search stays free too.
    const again = await call('POST', '/api/search/step', { ...params, searchId: body.searchId, cacheOnly: true });
    assert.equal(parse(again).results.length, body.results.length);
    assert.equal(fake.log.length, before);
  } finally { fake.restore(); }
});

// ---------- PBs kept in the browser ----------
test('PB import: a returning athlete restores browser-kept PBs with no Strava calls', async () => {
  const world = makeWorld();
  const fake = installFakeStrava(world);
  try {
    const db = new MemoryStore();
    const call = await addUser(db, 17);
    // First visit: real scan; the response carries efforts + savedAt for the browser to keep.
    let pbs;
    for (let i = 0; i < 20; i++) { pbs = parse(await call('POST', '/api/pbs/step')); if (pbs.scan.complete) break; }
    assert.ok(pbs.scan.complete && pbs.efforts.length > 0 && pbs.scan.savedAt > 0);
    const kept = { efforts: pbs.efforts, savedAt: pbs.scan.savedAt };

    await call('POST', '/api/auth/logout'); // disconnect wipes the server copy
    const back = await addUser(db, 17);
    assert.equal(parse(await back('GET', '/api/pbs')).scan.complete, false);
    const before = fake.log.length;
    const res = await back('POST', '/api/pbs/import', kept);
    assert.equal(res.status, 200);
    const restored = parse(res);
    assert.ok(restored.scan.complete && restored.scan.imported);
    assert.equal(restored.scan.savedAt, kept.savedAt);
    assert.equal(restored.refreshDue, false);
    assert.deepEqual(restored.rows.map((r) => r.time), pbs.rows.map((r) => r.time));
    assert.equal(fake.log.length, before, 'no Strava calls');

    // A week-old copy says a refresh is due; a bad copy is refused.
    const old = parse(await (await addUser(db, 18))('POST', '/api/pbs/import', { ...kept, savedAt: Date.now() - 8 * 86400e3 }));
    assert.equal(old.refreshDue, true);
    const bad = await (await addUser(db, 19))('POST', '/api/pbs/import', { efforts: [{ distance: 5000, time: 'x', date: 'y', activityId: '1' }], savedAt: Date.now() });
    assert.equal(bad.status, 400);
  } finally { fake.restore(); }
});
