import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/db.mjs';
import { route } from '../src/router.mjs';
import { createSession, upsertProfile, SESSION_COOKIE } from '../src/auth.mjs';
import { disconnect } from '../src/connection.mjs';
import { RECAP_COOKIE } from '../src/recap.mjs';
import { makeWorld, installFakeStrava, TEST_CONFIG } from './fake-strava.mjs';

const CONFIG = { ...TEST_CONFIG, recapPassword: 'open sesame' };

async function setup(config = CONFIG) {
  const db = new MemoryStore();
  await upsertProfile(db, config, { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, athlete: { id: 42, firstname: 'Test', sex: 'M' } });
  const { token } = await createSession(db, 42);
  const ctx = { db, config };
  const jar = { [SESSION_COOKIE]: token };
  const call = async (method, path, body, headers = {}) => {
    const res = await route({
      method, path, query: new URLSearchParams(),
      headers: { host: 'localhost:3000', 'x-requested-with': 'snipekom', 'x-forwarded-for': '203.0.113.9', ...headers },
      cookies: { ...jar }, body: body ? JSON.stringify(body) : '',
    }, ctx);
    for (const c of res.cookies ?? []) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: res.status, body: JSON.parse(res.body) };
  };
  return { db, call, jar };
}

function worldWithDates() {
  const world = makeWorld();
  for (const r of world.runs) {
    r.start_date_local = r.start_date;
    r.start_latlng = [33.7756, -84.3963];
    r.total_elevation_gain = 10;
  }
  for (const d of Object.values(world.details)) for (const e of d.best_efforts) { e.start_date_local = e.start_date; e.pr_rank = 1; }
  return world;
}

test('recap is locked until the password is given, and wrong tries are limited', async () => {
  const { call } = await setup();
  assert.deepEqual((await call('GET', '/api/recap/status')).body, { enabled: true, unlocked: false, loggedIn: false });
  assert.equal((await call('POST', '/api/recap/step', { year: 2026 })).status, 403);
  assert.equal((await call('POST', '/api/recap/unlock', { password: 'nope' })).status, 401);
  const ok = await call('POST', '/api/recap/unlock', { password: 'open sesame' });
  assert.equal(ok.status, 200);
  const st = (await call('GET', '/api/recap/status')).body;
  assert.equal(st.unlocked, true);
  assert.equal(st.loggedIn, true);
});

test('recap unlock locks out after 10 wrong passwords', async () => {
  const { call } = await setup();
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/recap/unlock', { password: `x${i}` })).status, 401);
  assert.equal((await call('POST', '/api/recap/unlock', { password: 'open sesame' })).status, 429);
});

test('recap is off when no password is configured, and a forged cookie does nothing', async () => {
  const { call, jar } = await setup({ ...TEST_CONFIG, recapPassword: '' });
  assert.equal((await call('GET', '/api/recap/status')).body.enabled, false);
  assert.equal((await call('POST', '/api/recap/unlock', { password: '' })).status, 404);
  jar[RECAP_COOKIE] = 'forged';
  assert.equal((await call('POST', '/api/recap/step', { year: 2026 })).status, 403);
});

test('recap steps through activities, PRs and places, then disconnect deletes it', async () => {
  const fake = installFakeStrava(worldWithDates());
  try {
    const { call, db } = await setup();
    await call('POST', '/api/recap/unlock', { password: 'open sesame' });
    let out, steps = 0;
    do { out = await call('POST', '/api/recap/step', { year: 2026 }); steps++; } while (out.status === 200 && !out.body.done && steps < 20);
    assert.equal(out.status, 200);
    assert.ok(out.body.done);
    const d = out.body.data;
    assert.ok(d.activities.length >= 12);
    assert.ok(d.efforts.length > 0, 'PR efforts fetched');
    assert.equal(d.athlete.firstname, 'Test');
    assert.deepEqual(d.friends, []);

    // Second load in the same week costs no Strava calls.
    const before = fake.used;
    const again = await call('POST', '/api/recap/step', { year: 2026 });
    assert.ok(again.body.done);
    assert.ok(fake.used - before <= 1, 'cached (at most the photo fetch)');

    await disconnect(db, CONFIG, 42);
    assert.equal((await db.query('USER#42', 'RECAP')).length, 0, 'recap data deleted on disconnect');
  } finally { fake.restore(); }
});

test('recap rejects bad years', async () => {
  const { call } = await setup();
  await call('POST', '/api/recap/unlock', { password: 'open sesame' });
  assert.equal((await call('POST', '/api/recap/step', { year: 1999 })).status, 400);
  assert.equal((await call('POST', '/api/recap/step', { year: 'x' })).status, 400);
});

test('user tally keeps one item per person with initials only', async () => {
  const { recordUser, listUsers, initials } = await import('../src/usercount.mjs');
  const db = new MemoryStore();
  await recordUser(db, CONFIG, { id: 42, firstname: 'alex', lastname: 'Rivera', profile: 'https://x/y.jpg' });
  await recordUser(db, CONFIG, { id: 42, firstname: 'Alex', lastname: 'Rivera' });
  await recordUser(db, CONFIG, { id: 7, firstname: 'Émile', lastname: '' });
  assert.deepEqual(await listUsers(db), { count: 2, initials: ['AR', 'É'] });
  const items = await db.query('USERCOUNT');
  assert.ok(items.every((i) => Object.keys(i).sort().join() === 'initials,pk,sk'), 'nothing but initials stored');
  assert.ok(items.every((i) => i.sk.length === 24 && !['U#42', 'U#7'].includes(i.sk)), 'hashed key, not the raw athlete id');
  await disconnect(db, CONFIG, 42);
  assert.equal((await listUsers(db)).count, 2, 'survives disconnect');
  assert.equal(initials({}), '?');
});
