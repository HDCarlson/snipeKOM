// Step-wise crawling of the athlete's own Strava data. Every function here does a
// bounded number of API calls per invocation (the "budget") and saves its progress,
// so the browser can call it repeatedly and pause cleanly at rate limits.
//
// Strava API Policy §6.2: Strava data is cached for at most 7 days (TTL on every item).

import { DAY, nowSec } from './db.mjs';
import { userPk } from './auth.mjs';
import { RateLimited, StravaError } from './strava.mjs';
import { isRun, effortsFromActivity, pickCandidateRuns } from './pbs.mjs';
import { decodePolyline, encodePolyline, decimate, bboxOf, circleBbox, bboxIntersects, within, haversine, geohash, geohashesCovering } from './geo.mjs';
import { elevationFromStreams } from './elevation.mjs';
import { randomToken } from './crypto.mjs';

export const CACHE_TTL = 7 * DAY;
export const MAX_SEGMENTS = 40;
export const MAX_RADIUS = 5000;
const RUN_PAGE = 200;
const MAX_PAGES = 10;
const LIST_REFRESH_MS = 6 * 3600e3;
const POLY_MARGIN = 300; // decimated run polylines are coarse, so be generous

const exp = () => nowSec() + CACHE_TTL;

// ---------- run list ----------

function slimRun(a) {
  const pts = decodePolyline(a.map?.summary_polyline ?? '');
  return {
    id: String(a.id),
    d: a.distance,
    t: a.moving_time,
    s: a.average_speed,
    date: a.start_date,
    bbox: bboxOf(pts),
    poly: pts.length ? encodePolyline(decimate(pts, 100)) : '',
  };
}

/** Makes sure we have the athlete's run list; fetches pages within budget. */
export async function ensureRunList({ db, client, uid, budget }) {
  const pk = userPk(uid);
  let meta = await db.get(pk, 'RUNLIST');
  if (!meta) meta = { pk, sk: 'RUNLIST', pages: 0, complete: false, newest: 0, fetchedAt: 0, ttl: exp() };

  const savePage = async (key, acts) => {
    const runs = acts.filter(isRun).map(slimRun);
    await db.put({ pk, sk: `RUNPAGE#${key}`, runs, ttl: meta.ttl });
    for (const a of acts) meta.newest = Math.max(meta.newest, Math.floor(Date.parse(a.start_date) / 1000));
  };

  try {
    while (!meta.complete && client.calls < budget) {
      const acts = await client.get('/athlete/activities', { per_page: RUN_PAGE, page: meta.pages + 1 });
      await savePage(String(meta.pages + 1).padStart(3, '0'), acts);
      meta.pages++;
      if (acts.length < RUN_PAGE || meta.pages >= MAX_PAGES) { meta.complete = true; meta.fetchedAt = Date.now(); }
    }
    if (meta.complete && Date.now() - meta.fetchedAt > LIST_REFRESH_MS && client.calls < budget) {
      const acts = await client.get('/athlete/activities', { per_page: RUN_PAGE, after: meta.newest });
      if (acts.length) await savePage(`new-${Date.now()}`, acts);
      meta.fetchedAt = Date.now();
    }
  } finally {
    await db.put(meta);
  }
  if (!meta.complete) return { complete: false, runs: [], pages: meta.pages };
  const pages = await db.query(pk, 'RUNPAGE#');
  const seen = new Set();
  const runs = pages.flatMap((p) => p.runs).filter((r) => !seen.has(r.id) && seen.add(r.id));
  return { complete: true, runs, pages: meta.pages };
}

// ---------- run details (best efforts + segment efforts) ----------

function slimSegmentRef(s) {
  return {
    id: String(s.id),
    name: s.name,
    type: s.activity_type,
    distance: s.distance,
    avgGrade: s.average_grade,
    start: s.start_latlng,
    end: s.end_latlng,
    hazardous: !!s.hazardous,
    private: !!s.private,
    city: s.city ?? null,
  };
}

/** One API call (unless cached): the run's best efforts and the segments it passed. */
export async function getRunDetail({ db, client, uid, id }) {
  const pk = userPk(uid);
  const cached = await db.get(pk, `RUN#${id}`);
  if (cached) return { ...cached, fromCache: true };
  const detail = await client.get(`/activities/${id}`, { include_all_efforts: true });
  const segMap = new Map();
  for (const e of detail.segment_efforts ?? []) {
    if (!e.segment) continue;
    const id = String(e.segment.id);
    const ref = segMap.get(id) ?? slimSegmentRef(e.segment);
    if (e.elapsed_time > 0 && !(ref.best <= e.elapsed_time)) ref.best = e.elapsed_time;
    segMap.set(id, ref);
  }
  const item = { pk, sk: `RUN#${id}`, efforts: effortsFromActivity(detail), segments: [...segMap.values()], ttl: exp() };
  await db.put(item);
  return { ...item, fromCache: false };
}

async function addEfforts(db, uid, efforts, scannedId) {
  const pk = userPk(uid);
  const st = (await db.get(pk, 'PBS')) ?? newPbState(uid);
  mergeEfforts(st, efforts, scannedId);
  await db.put(st);
}

function newPbState(uid) {
  return { pk: userPk(uid), sk: 'PBS', queue: null, scanned: [], efforts: [], complete: false, ttl: exp() };
}

function mergeEfforts(st, efforts, scannedId) {
  const key = (e) => `${e.activityId}:${e.distance}`;
  const have = new Set(st.efforts.map(key));
  for (const e of efforts) if (!have.has(key(e))) st.efforts.push(e);
  if (scannedId && !st.scanned.includes(scannedId)) st.scanned.push(scannedId);
}

// ---------- PB scan ----------

/**
 * PBs the browser kept from an earlier visit (auto-disconnect deletes them here). Lets a
 * returning athlete skip the scan; `savedAt` is when Strava was last scanned.
 */
export async function importPbs(db, uid, { efforts, savedAt }) {
  const st = newPbState(uid);
  st.efforts = efforts;
  st.queue = [];
  st.complete = true;
  st.imported = true;
  st.savedAt = savedAt;
  await db.put(st);
  return st;
}

export async function getPbState(db, uid) {
  return (await db.get(userPk(uid), 'PBS')) ?? null;
}

export async function pbScanStep({ db, client, uid, budget, restart = false }) {
  let st = restart ? null : await db.get(userPk(uid), 'PBS');
  if (!st) st = newPbState(uid);
  let pausedUntil = null;
  let list = { complete: false, runs: [] };
  try {
    list = await ensureRunList({ db, client, uid, budget });
    if (list.complete) {
      if (!st.queue) st.queue = pickCandidateRuns(list.runs).filter((id) => !st.scanned.includes(id));
      while (st.queue.length && client.calls < budget) {
        const id = st.queue[0];
        const d = await getRunDetail({ db, client, uid, id });
        mergeEfforts(st, d.efforts, id);
        st.queue.shift();
      }
      st.complete = st.queue.length === 0;
      if (st.complete && !st.savedAt) st.savedAt = Date.now();
    }
  } catch (e) {
    if (e instanceof RateLimited) pausedUntil = e.resetAt; else throw e;
  } finally {
    // Re-read efforts added concurrently by the search crawler, then save.
    const latest = await db.get(userPk(uid), 'PBS');
    if (latest && latest !== st && !restart) mergeEfforts(st, latest.efforts);
    await db.put(st);
  }
  return {
    state: st,
    progress: {
      runsListed: list.complete,
      scanned: st.scanned.length,
      total: st.scanned.length + (st.queue?.length ?? 0),
      complete: st.complete,
    },
    pausedUntil,
  };
}

// ---------- segments ----------
//
// Segment facts (route, KOM/QOM times, elevation) are public, so they are cached ONCE for all
// users under SEG#<id>/META, and indexed by area under GEO#<geohash5> (the shared pool).
// Neither item records who fetched or ran the segment. Per-athlete facts (your PR) stay under
// USER#<athlete>/SEG#<id>. Private segments never enter the shared items. Everything expires in 7 days,
// except the permanent area index AREA#<geohash5>/SEG#<id>: just the segment id and its start/end
// rounded to ~100 m (no name, route, times or athlete), so a segment anyone found is re-fetched
// from Strava when someone searches the area after its 7-day details have expired.

const sharedPk = (id) => `SEG#${id}`;

function publicSegment(s, elevation, ref) {
  return {
    id: String(s.id),
    name: s.name,
    type: s.activity_type ?? ref?.type ?? 'Run',
    distance: s.distance,
    avgGrade: s.average_grade,
    elevGain: s.total_elevation_gain ?? null,
    start: s.start_latlng,
    end: s.end_latlng,
    poly: s.map?.polyline ?? '',
    city: s.city ?? ref?.city ?? null,
    hazardous: !!s.hazardous,
    // KOM/QOM times only: the record holders' identities are never stored or shown (API Policy §2.3).
    xoms: s.xoms ? { kom: s.xoms.kom ?? null, qom: s.xoms.qom ?? null, overall: s.xoms.overall ?? null } : null,
    elevation,
    fetchedAt: Date.now(),
  };
}

function athleteStats(s) {
  const stats = s.athlete_segment_stats;
  return {
    pr: stats?.pr_elapsed_time ? { time: stats.pr_elapsed_time, date: stats.pr_date ?? null, count: stats.effort_count ?? null } : null,
    starred: !!s.starred,
  };
}

/** Merges shared facts with what we know about this athlete on the segment. */
function forAthlete(pub, mine, ref) {
  const best = ref?.best;
  let pr = mine?.pr ?? null;
  if (best && !(pr && pr.time <= best)) pr = { time: best, date: null, count: pr?.count ?? null };
  return { ...pub, pr, starred: !!(mine?.starred || ref?.src === 'star'), src: ref?.src ?? null };
}

/**
 * Returns the segment for this athlete. Costs 0 calls when any user loaded it in the last
 * 7 days; otherwise 2 (detail + elevation stream), after which it is shared with everyone
 * (unless it is private) and, if `contribute` is on, added to the area pool.
 */
export async function loadSegment({ db, client, uid, ref, contribute = true, cacheOnly = false }) {
  const pk = userPk(uid);
  const [shared, mine] = await Promise.all([db.get(sharedPk(ref.id), 'META'), db.get(pk, `SEG#${ref.id}`)]);
  if (mine?.unavailable || shared?.unavailable) return null;
  if (shared) {
    if (contribute && !shared.private) await addToPool(db, shared);
    return forAthlete(shared, mine, ref);
  }
  if (mine?.private) return forAthlete(mine, mine, ref);
  if (cacheOnly) return null;

  let detail;
  try {
    detail = await client.get(`/segments/${ref.id}`);
  } catch (e) {
    if (e instanceof StravaError && [403, 404].includes(e.status)) {
      await db.put({ pk, sk: `SEG#${ref.id}`, unavailable: true, ttl: nowSec() + DAY });
      await forgetArea(db, ref);
      return null;
    }
    throw e;
  }
  let streams = null;
  try {
    streams = await client.get(`/segments/${ref.id}/streams`, { keys: 'distance,altitude', key_by_type: true });
  } catch (e) {
    if (!(e instanceof StravaError)) throw e; // fall back to average grade
  }
  const pub = publicSegment(detail, elevationFromStreams(streams, detail.average_grade), ref);
  const stats = athleteStats(detail);
  if (detail.private) {
    // A private segment stays with this athlete only.
    await forgetArea(db, ref);
    await db.put({ pk, sk: `SEG#${ref.id}`, ...pub, ...stats, private: true, ttl: exp() });
  } else {
    await db.put({ pk: sharedPk(ref.id), sk: 'META', ...pub, ttl: exp() });
    await db.put({ pk, sk: `SEG#${ref.id}`, ...stats, ttl: exp() });
    // Refreshing a segment someone already shared reveals nothing new, so it goes back in the pool.
    if (contribute || ref.src === 'pool') await addToPool(db, pub);
  }
  return forAthlete(pub, stats, ref);
}

/** Reads an already-loaded segment for this athlete without calling Strava. */
async function cachedForAthlete(db, uid, id, ref) {
  const [shared, mine] = await Promise.all([db.get(sharedPk(id), 'META'), db.get(userPk(uid), `SEG#${id}`)]);
  if (mine?.unavailable) return null;
  if (mine?.private) return forAthlete(mine, mine, ref);
  return shared ? forAthlete(shared, mine, ref) : null;
}

const round3 = (p) => (Array.isArray(p) ? [Math.round(p[0] * 1e3) / 1e3, Math.round(p[1] * 1e3) / 1e3] : null);
const AREA_SLACK = 160; // rounding to 3 decimals moves a point by up to ~80 m

/** Area index entry: public segment facts only, no athlete. */
async function addToPool(db, seg) {
  if (seg.type !== 'Run' || seg.hazardous || !Array.isArray(seg.start)) return;
  const cell = geohash(seg.start[0], seg.start[1], 5);
  const [existing, known] = await Promise.all([db.get(`GEO#${cell}`, `SEG#${seg.id}`), db.get(`AREA#${cell}`, `SEG#${seg.id}`)]);
  // Permanent: the segment exists here (no TTL).
  if (!known) await db.put({ pk: `AREA#${cell}`, sk: `SEG#${seg.id}`, id: seg.id, at: round3(seg.start), atEnd: round3(seg.end) });
  if (existing) return;
  await db.put({
    pk: `GEO#${cell}`, sk: `SEG#${seg.id}`,
    id: seg.id, name: seg.name, type: 'Run', distance: seg.distance, avgGrade: seg.avgGrade,
    start: seg.start, end: seg.end, city: seg.city ?? null, hazardous: false,
    ttl: Math.floor(seg.fetchedAt / 1000) + CACHE_TTL,
  });
}

/**
 * Segments any snipeKOM user has found near here. `fresh` were loaded in the last 7 days
 * (0 API calls); `stale` are known from the permanent area index and cost 2 calls to re-fetch.
 */
export async function poolSegments(db, center, radius) {
  const cells = geohashesCovering(center, radius, 5);
  const [geo, area] = await Promise.all([
    Promise.all(cells.map((c) => db.query(`GEO#${c}`, 'SEG#'))).then((x) => x.flat()),
    Promise.all(cells.map((c) => db.query(`AREA#${c}`, 'SEG#'))).then((x) => x.flat()),
  ]);
  const fresh = geo.filter((r) => within(r.start, center, radius) || within(r.end, center, radius));
  const have = new Set(geo.map((r) => r.id));
  const stale = area
    .filter((a) => !have.has(a.id) && (within(a.at, center, radius + AREA_SLACK) || within(a.atEnd, center, radius + AREA_SLACK)))
    .map((a) => ({ id: a.id, type: 'Run', hazardous: false, start: a.at, end: a.atEnd, stale: true, areaCell: a.pk.slice(5) }));
  return { fresh, stale };
}

/** The segment is gone or private on Strava: forget it in the permanent index. */
async function forgetArea(db, ref) {
  if (ref?.areaCell) await db.delete(`AREA#${ref.areaCell}`, `SEG#${ref.id}`);
}

// ---------- search ----------

export function validateSearch({ lat, lng, radius }) {
  lat = Number(lat); lng = Number(lng); radius = Number(radius);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) throw new Error('Invalid location');
  if (!(radius >= 100 && radius <= MAX_RADIUS)) throw new Error(`Radius must be 100–${MAX_RADIUS} m`);
  return { lat, lng, radius };
}

export function runPassesNear(run, center, radius) {
  if (!run.poly || !bboxIntersects(run.bbox, circleBbox(center, radius + POLY_MARGIN))) return false;
  return decodePolyline(run.poly).some((p) => haversine(p, center) <= radius + POLY_MARGIN);
}

const segInCircle = (ref, center, radius) =>
  ref.type === 'Run' && !ref.hazardous && (within(ref.start, center, radius) || within(ref.end, center, radius));

/**
 * One crawl step for a search. Order of work: load found segments first (so results
 * appear quickly), then open more runs, newest first, that pass through the circle.
 * Stops at MAX_SEGMENTS, when runs run out, or when the last 10 runs added < 3 new segments.
 */
/**
 * Cache-only search (no Strava calls, e.g. when the app is out of API calls): segments any
 * snipeKOM runner loaded here in the last 7 days, plus this athlete's own cached segments.
 */
async function cacheOnlySearch(db, uid, st, center, radius, contribute) {
  const pool = await poolSegments(db, center, radius);
  const mine = (await db.query(userPk(uid), 'SEG#')).filter((m) => !m.unavailable);
  const refs = pool.fresh.map((r) => ({ ...r, src: 'pool' }));
  for (const m of mine) {
    const id = m.sk.slice(4);
    const pub = m.private ? m : await db.get(sharedPk(id), 'META');
    if (pub && segInCircle(pub, center, radius)) refs.push({ id, type: 'Run', start: pub.start, end: pub.end, src: m.starred ? 'star' : 'run' });
  }
  for (const ref of refs) {
    if (st.refs[ref.id] && st.refs[ref.id].src !== 'pool') continue;
    st.refs[ref.id] = ref;
    if (st.loaded.includes(ref.id)) continue;
    const seg = await loadSegment({ db, client: null, uid, ref, contribute, cacheOnly: true });
    if (seg) st.loaded.push(ref.id);
  }
  st.cacheOnly = true;
  st.poolDone = true;
  st.done = true;
}

export async function searchStep({ db, client, uid, params, searchId, budget, contribute = true, cacheOnly = false }) {
  const pk = userPk(uid);
  const { lat, lng, radius } = validateSearch(params);
  const center = [lat, lng];
  let st = searchId ? await db.get(pk, `SEARCH#${searchId}`) : null;
  if (!st || st.lat !== lat || st.lng !== lng || st.radius !== radius) {
    st = {
      pk, sk: '', id: randomToken(9), lat, lng, radius,
      queue: null, crawled: 0, refs: {}, own: 0, loaded: [], pending: [], later: [], recentNew: [],
      starredDone: false, poolDone: false, done: false,
    };
    st.sk = `SEARCH#${st.id}`;
  }
  st.later ??= []; // searches saved before the area index existed
  st.ttl = nowSec() + DAY;

  let pausedUntil = null;
  if (cacheOnly && !st.done) {
    await cacheOnlySearch(db, uid, st, center, radius, contribute);
    await db.put(st);
  }
  try {
    if (!st.done) {
      const list = await ensureRunList({ db, client, uid, budget });
      if (list.complete && !st.queue) {
        st.queue = list.runs
          .filter((r) => runPassesNear(r, center, radius))
          .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
          .map((r) => r.id);
      }
      const addRef = (ref, src) => {
        const have = st.refs[ref.id];
        if (have) {
          // Upgrade a pool segment once we see it on this athlete's own runs/stars.
          if (have.src === 'pool' && src !== 'pool') {
            have.src = src; st.own++;
            const i = st.later.indexOf(ref.id); // it's yours now: load it with your own segments
            if (i >= 0) { st.later.splice(i, 1); st.pending.push(ref.id); }
          }
          if (ref.best && !(have.best <= ref.best)) have.best = ref.best;
          return false;
        }
        st.refs[ref.id] = { ...ref, src };
        // Stale pool segments cost 2 calls each: fetch them after your own runs are crawled.
        (ref.stale ? st.later : st.pending).push(ref.id);
        if (src !== 'pool') st.own++;
        return true;
      };
      if (st.queue && !st.poolDone) {
        const pool = await poolSegments(db, center, radius);
        for (const ref of pool.fresh) addRef(ref, 'pool');
        for (const ref of pool.stale.slice(0, MAX_SEGMENTS)) addRef(ref, 'pool');
        st.poolDone = true;
      }
      if (st.queue && !st.starredDone && client.calls < budget) {
        const starred = await client.get('/segments/starred', { per_page: 200 });
        for (const s of starred) {
          const ref = slimSegmentRef(s);
          if (segInCircle(ref, center, radius)) addRef(ref, 'star');
        }
        st.starredDone = true;
      }
      while (st.queue && client.calls < budget) {
        if (st.pending.length) {
          const id = st.pending[0];
          const ref = st.refs[id];
          const seg = await loadSegment({ db, client, uid, ref, contribute });
          // A re-fetched pool segment's real position decides whether it's in the circle.
          if (seg && (!ref.stale || ref.src !== 'pool' || segInCircle(seg, center, radius))) st.loaded.push(id);
          st.pending.shift();
          continue;
        }
        const enough = st.own >= MAX_SEGMENTS;
        const stale = st.recentNew.length >= 10 && st.recentNew.slice(-10).reduce((a, b) => a + b, 0) < 3;
        if (!st.queue.length || enough || stale) {
          // Own runs done: re-fetch segments other runners found here whose details expired.
          if (st.later.length) { st.pending.push(st.later.shift()); continue; }
          st.done = true; break;
        }
        const runId = st.queue[0];
        const run = await getRunDetail({ db, client, uid, id: runId });
        if (!run.fromCache) await addEfforts(db, uid, run.efforts, runId);
        let added = 0;
        for (const ref of run.segments) {
          if (st.own >= MAX_SEGMENTS) break;
          if (segInCircle(ref, center, radius) && addRef(ref, 'run')) added++;
        }
        st.recentNew.push(added);
        st.crawled++;
        st.queue.shift();
      }
      if (st.queue && !st.queue.length && !st.pending.length && !st.later?.length) st.done = true;
    }
  } catch (e) {
    if (e instanceof RateLimited) pausedUntil = e.resetAt; else throw e;
  } finally {
    await db.put(st);
  }

  const segments = (await Promise.all(st.loaded.map((id) => cachedForAthlete(db, uid, id, st.refs[id])))).filter(Boolean);
  return {
    searchId: st.id,
    done: st.done,
    cacheOnly: !!st.cacheOnly,
    pausedUntil,
    progress: {
      runsListed: !!st.queue,
      runsCrawled: st.crawled,
      runsTotal: st.crawled + (st.queue?.length ?? 0),
      segmentsFound: Object.keys(st.refs).length,
      segmentsLoaded: segments.length,
    },
    segments,
  };
}
