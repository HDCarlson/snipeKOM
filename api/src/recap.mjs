// Hosted year recap (snipekom.com/recap), behind a password.
// Fetching runs in steps (Lambda time limit): activity list -> PR details -> place names.
// Strava data lives under USER#id with the 7-day TTL, so disconnect/logout deletes it like everything else.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { userPk } from './auth.mjs';
import { sha256 } from './crypto.mjs';
import { DAY, nowSec } from './db.mjs';

export const RECAP_COOKIE = 'skrecap';
const CACHE_TTL = 7 * DAY;
const PAGE = 200;
const MAX_PAGES = 60;
const PLACE_TTL = 180 * DAY;
const STEP_MS = 14_000; // leave headroom under the 25 s Lambda timeout
const NOMINATIM = 'https://nominatim.openstreetmap.org/reverse';
const UA = 'snipeKOM-recap/1.0 (personal, non-commercial)';
const MAX_FAILS = 10;

// ---------- password ----------

export const recapEnabled = (config) => !!config.recapPassword;
const unlockToken = (config) =>
  createHmac('sha256', config.sessionSecret).update(`recap:${sha256(config.recapPassword)}`).digest('base64url');

export function isUnlocked(config, cookieValue) {
  if (!recapEnabled(config) || !cookieValue) return false;
  const a = Buffer.from(String(cookieValue)), b = Buffer.from(unlockToken(config));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Checks the password, with a per-client limit of MAX_FAILS wrong tries per 15 minutes. */
export async function tryUnlock(db, config, password, clientKey) {
  const pk = 'APP';
  const sk = `RECAPFAIL#${sha256(clientKey || 'unknown').slice(0, 16)}`;
  const fails = await db.get(pk, sk);
  if (fails && fails.n >= MAX_FAILS) return { ok: false, locked: true };
  const a = Buffer.from(sha256(String(password ?? ''))), b = Buffer.from(sha256(config.recapPassword));
  if (recapEnabled(config) && timingSafeEqual(a, b)) return { ok: true, token: unlockToken(config) };
  await db.put({ pk, sk, n: (fails?.n ?? 0) + 1, ttl: fails?.ttl ?? nowSec() + 15 * 60 });
  return { ok: false, locked: false };
}

// ---------- data ----------

export const placeKey = (latlng) => latlng.map((v) => (Math.round(v * 20) / 20).toFixed(2)).join(',');

const slimAct = (a) => ({
  id: a.id, name: a.name, sport_type: a.sport_type ?? a.type, start_date: a.start_date, start_date_local: a.start_date_local ?? a.start_date,
  distance: a.distance, moving_time: a.moving_time, total_elevation_gain: a.total_elevation_gain,
  kudos_count: a.kudos_count, athlete_count: a.athlete_count, start_latlng: a.start_latlng ?? [], average_speed: a.average_speed,
});

const RUNS = new Set(['Run', 'TrailRun', 'VirtualRun']);
export function effortCandidates(acts, year) {
  const runs = acts.filter((a) => RUNS.has(a.sport_type) && +a.start_date_local.slice(0, 4) === year);
  const pick = new Set();
  for (const d of [1609, 5000, 10000, 16093, 21097, 42195]) {
    runs.filter((r) => r.distance >= d).sort((a, b) => b.average_speed - a.average_speed).slice(0, 4).forEach((r) => pick.add(r.id));
  }
  [...runs].sort((a, b) => b.distance - a.distance).slice(0, 8).forEach((r) => pick.add(r.id));
  return [...pick].slice(0, 30);
}

let lastLookup = 0;
async function lookupPlace(lat, lng, fetchImpl) {
  const wait = lastLookup + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastLookup = Date.now();
  const url = `${NOMINATIM}?format=jsonv2&zoom=10&addressdetails=1&lat=${lat.toFixed(3)}&lon=${lng.toFixed(3)}`;
  const res = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' } });
  if (!res.ok) return null;
  const ad = (await res.json()).address ?? {};
  return {
    city: ad.city ?? ad.town ?? ad.village ?? ad.municipality ?? ad.hamlet ?? ad.county ?? null,
    region: ad.state ?? ad.region ?? ad.province ?? '',
    country: ad.country ?? '',
    cc: (ad.country_code ?? '').toLowerCase(),
  };
}

/** Profile photo as a data URL (so the PNG export isn't blocked by the CDN's CORS). */
async function photoDataUrl(url, fetchImpl) {
  if (!url || !/^https:\/\//.test(url)) return null;
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 300_000) return null;
    return `data:${res.headers.get('content-type') ?? 'image/jpeg'};base64,${buf.toString('base64')}`;
  } catch { return null; }
}

/**
 * One step of building the recap. Returns { done, progress } or, when finished,
 * { done: true, data } with everything the browser needs to compute the story.
 */
export async function recapStep({ db, client, uid, profile, year, budget, fetchImpl = fetch, now = Date.now }) {
  const pk = userPk(uid);
  const started = now();
  const exp = () => nowSec() + CACHE_TTL;
  let meta = await db.get(pk, 'RECAP');
  if (!meta || now() - meta.startedAt > CACHE_TTL * 1000) meta = { pk, sk: 'RECAP', pages: 0, complete: false, startedAt: now(), ttl: exp() };

  try {
    // 1. Activity list.
    while (!meta.complete && client.calls < budget) {
      const batch = await client.get('/athlete/activities', { per_page: PAGE, page: meta.pages + 1 });
      meta.pages++;
      await db.put({ pk, sk: `RECAPACTS#${String(meta.pages).padStart(3, '0')}`, acts: batch.map(slimAct), ttl: meta.ttl });
      if (batch.length < PAGE || meta.pages >= MAX_PAGES) meta.complete = true;
    }
    if (!meta.complete) return { done: false, progress: { stage: 'Loading your activities', done: meta.pages * PAGE, total: 0 } };

    const acts = (await db.query(pk, 'RECAPACTS#')).flatMap((p) => p.acts);

    // 2. Best efforts for the year's PR candidates.
    const effKey = `RECAPEFF#${year}`;
    const eff = (await db.get(pk, effKey)) ?? { pk, sk: effKey, byActivity: {}, ttl: meta.ttl };
    const todo = effortCandidates(acts, year).filter((id) => !(id in eff.byActivity));
    try {
      for (const id of todo) {
        if (client.calls >= budget || now() - started > STEP_MS) break;
        const d = await client.get(`/activities/${id}`, { include_all_efforts: false });
        eff.byActivity[id] = (d.best_efforts ?? []).map((e) => ({
          name: e.name, distance: e.distance, elapsed_time: e.elapsed_time, start_date_local: e.start_date_local, pr_rank: e.pr_rank ?? null,
        }));
      }
    } finally {
      await db.put(eff);
    }
    const left = effortCandidates(acts, year).filter((id) => !(id in eff.byActivity)).length;
    if (left) return { done: false, progress: { stage: 'Checking your PRs', done: todo.length - left, total: todo.length } };

    // 3. Place names (shared cache, no athlete info), at most 1 lookup per second.
    const keys = new Map();
    for (const a of acts) if (+a.start_date_local.slice(0, 4) === year && a.start_latlng?.length) keys.set(placeKey(a.start_latlng), a.start_latlng);
    const places = {};
    const missing = [];
    for (const [k, ll] of keys) {
      const hit = await db.get(`PLACE#${k}`, 'P');
      if (hit) places[k] = hit.place;
      else missing.push([k, ll]);
    }
    let looked = 0;
    for (const [k, [lat, lng]] of missing) {
      if (now() - started > STEP_MS) break;
      const place = await lookupPlace(lat, lng, fetchImpl).catch(() => null);
      looked++;
      places[k] = place ?? { city: null, region: '', country: '', cc: '' };
      await db.put({ pk: `PLACE#${k}`, sk: 'P', place: places[k], ttl: nowSec() + (place ? PLACE_TTL : DAY) });
    }
    if (looked < missing.length) return { done: false, progress: { stage: 'Finding the places you went', done: keys.size - missing.length + looked, total: keys.size } };

    const a = profile.athlete ?? {};
    const photo = await photoDataUrl(a.profile, fetchImpl);
    return {
      done: true,
      data: {
        athlete: { id: uid, firstname: a.firstname, lastname: a.lastname, measurement_preference: a.measurement_preference, created_at: a.created_at, photo },
        activities: acts,
        efforts: Object.values(eff.byActivity).flat(),
        places,
        friends: [],
      },
    };
  } finally {
    await db.put(meta);
  }
}
