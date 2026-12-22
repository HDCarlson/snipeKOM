// HTTP routes. Transport-agnostic: the Lambda handler and the dev server both call route().
//
// req: { method, path, query: URLSearchParams, headers: {lowercase: value}, cookies: {name: value}, body: string }
// res: { status, headers, cookies: [setCookie...], body }

import {
  SCOPE, SESSION_COOKIE, STATE_COOKIE, cookie, createSession, sessionAthlete, destroySession,
  getProfile, upsertProfile, touchProfile, userPk,
} from './auth.mjs';
import { randomToken, decrypt } from './crypto.mjs';
import { StravaClient, StravaAuthError, StravaError, RateLimited, tokenRequest, deauthorize } from './strava.mjs';
import { computePbs, STD } from './pbs.mjs';
import { rankSegments } from './predict.mjs';
import { pbScanStep, getPbState, searchStep, importPbs } from './discover.mjs';
import { markActive, disconnect } from './connection.mjs';
import { recordUser } from './usercount.mjs';
import { RECAP_COOKIE, recapEnabled, isUnlocked, tryUnlock, recapStep } from './recap.mjs';

const json = (status, body, extra = {}) => ({
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra.headers },
  cookies: extra.cookies ?? [],
  body: JSON.stringify(body),
});
const redirect = (location, cookies = []) => ({ status: 302, headers: { location, 'cache-control': 'no-store' }, cookies, body: '' });

class HttpError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code; }
}

function baseUrl(req, config) {
  if (config.publicUrl) return config.publicUrl;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

function parseBody(req) {
  if (!req.body) return {};
  try { return JSON.parse(req.body); } catch { throw new HttpError(400, 'bad_json'); }
}

async function requireUser(req, ctx) {
  const athleteId = await sessionAthlete(ctx.db, req.cookies[SESSION_COOKIE]);
  if (!athleteId) throw new HttpError(401, 'not_logged_in');
  const profile = await getProfile(ctx.db, athleteId);
  if (!profile) throw new HttpError(401, 'not_logged_in');
  await markActive(ctx.db, athleteId);
  return { athleteId, profile, client: new StravaClient({ config: ctx.config, db: ctx.db, profile }) };
}

function pbView(state, settings) {
  const { rows, curve, glitches, window } = computePbs(state?.efforts ?? [], settings);
  return {
    rows,
    curvePoints: curve.points.length,
    exponent: curve.exponent,
    glitches,
    window,
    // Raw efforts once the scan is done, so the browser can keep a copy between visits.
    efforts: state?.complete ? state.efforts : undefined,
    scan: {
      savedAt: state?.savedAt ?? null,
      imported: !!state?.imported,
      complete: !!state?.complete,
      scanned: state?.scanned?.length ?? 0,
      total: (state?.scanned?.length ?? 0) + (state?.queue?.length ?? 0),
    },
    curve,
  };
}

function validateSettings(input, current) {
  const s = structuredClone(current);
  if (input.target !== undefined) {
    if (!['kom', 'qom'].includes(input.target)) throw new HttpError(400, 'bad_target');
    s.target = input.target;
  }
  if (input.units !== undefined) {
    if (!['imperial', 'metric'].includes(input.units)) throw new HttpError(400, 'bad_units');
    s.units = input.units;
  }
  if (input.pbWindow !== undefined) {
    if (!['all', 3, 6, 12, '3', '6', '12'].includes(input.pbWindow)) throw new HttpError(400, 'bad_window');
    s.pbWindow = input.pbWindow === 'all' ? 'all' : Number(input.pbWindow);
  }
  if (input.sharePool !== undefined) {
    if (typeof input.sharePool !== 'boolean') throw new HttpError(400, 'bad_share');
    s.sharePool = input.sharePool;
  }
  const valid = new Set(STD.map((x) => String(x.distance)));
  if (input.overrides !== undefined) {
    s.overrides = {};
    for (const [d, t] of Object.entries(input.overrides ?? {})) {
      if (!valid.has(String(d))) throw new HttpError(400, 'bad_distance');
      if (t == null || t === '') continue;
      const sec = Number(t);
      if (!(sec > 0 && sec < 86400)) throw new HttpError(400, 'bad_time');
      s.overrides[d] = sec;
    }
  }
  if (input.use !== undefined) {
    s.use = {};
    for (const [d, v] of Object.entries(input.use ?? {})) {
      if (!valid.has(String(d))) throw new HttpError(400, 'bad_distance');
      if (typeof v === 'boolean') s.use[d] = v;
    }
  }
  return s;
}

// ---------- handlers ----------

// Only same-site relative paths ("/..." but not "//host") may be used as a post-login destination.
const safeNext = (n) => (typeof n === 'string' && /^\/(?![\/\\])[^\s]*$/.test(n) ? n : '/');
const packState = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function unpackState(v) {
  try { return JSON.parse(Buffer.from(String(v), 'base64url').toString('utf8')); } catch { return {}; }
}

async function login(req, ctx) {
  const state = randomToken(16);
  const next = safeNext(req.query.get('next'));
  const url = new URL(`${ctx.config.oauthBase}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: ctx.config.clientId,
    redirect_uri: `${baseUrl(req, ctx.config)}/api/auth/callback`,
    response_type: 'code',
    approval_prompt: 'auto',
    scope: SCOPE,
    state,
  });
  return redirect(url.toString(), [cookie(STATE_COOKIE, packState({ s: state, n: next }), ctx.config, { maxAge: 600 })]);
}

async function callback(req, ctx) {
  const clearState = cookie(STATE_COOKIE, '', ctx.config, { maxAge: 0 });
  const q = req.query;
  if (q.get('error')) return redirect('/?error=denied', [clearState]);
  const saved = unpackState(req.cookies[STATE_COOKIE]);
  if (!q.get('state') || q.get('state') !== saved.s) return redirect('/?error=state', [clearState]);
  const granted = (q.get('scope') ?? '').split(',');
  if (!granted.includes('activity:read_all') && !granted.includes('activity:read')) return redirect('/?error=scope', [clearState]);

  const tok = await tokenRequest(ctx.config, { code: q.get('code'), grant_type: 'authorization_code' });
  let profile = await upsertProfile(ctx.db, ctx.config, tok);
  // Units/sex live on the detailed athlete (needs profile:read_all). One extra call at login.
  try {
    const detailed = await new StravaClient({ config: ctx.config, db: ctx.db, profile }).get('/athlete');
    profile = await upsertProfile(ctx.db, ctx.config, tok, detailed);
  } catch (e) {
    if (!(e instanceof StravaError || e instanceof RateLimited)) throw e;
  }
  await recordUser(ctx.db, ctx.config, profile.athlete).catch((e) => console.warn('user tally failed', e.message));
  const { token, maxAge } = await createSession(ctx.db, profile.athleteId);
  await markActive(ctx.db, profile.athleteId, { force: true });
  return redirect(safeNext(saved.n), [clearState, cookie(SESSION_COOKIE, token, ctx.config, { maxAge })]);
}

async function me(req, ctx) {
  const athleteId = await sessionAthlete(ctx.db, req.cookies[SESSION_COOKIE]);
  const profile = athleteId && (await getProfile(ctx.db, athleteId));
  if (!profile) return json(200, { loggedIn: false });
  touchProfile(profile);
  await ctx.db.put(profile);
  await markActive(ctx.db, athleteId);
  return json(200, { loggedIn: true, athlete: profile.athlete, settings: profile.settings });
}

/**
 * Log out = disconnect from Strava and delete everything stored about the athlete
 * (frees the app's athlete slot). DELETE /api/me does the same.
 */
async function logout(req, ctx) {
  const athleteId = await sessionAthlete(ctx.db, req.cookies[SESSION_COOKIE]);
  if (athleteId) await disconnect(ctx.db, ctx.config, athleteId);
  await destroySession(ctx.db, req.cookies[SESSION_COOKIE]);
  return json(200, { ok: true }, { cookies: [cookie(SESSION_COOKIE, '', ctx.config, { maxAge: 0 })] });
}

async function deleteMe(req, ctx) {
  await requireUser(req, ctx);
  return logout(req, ctx);
}

/** Heartbeat while the user is active or a crawl is running. */
async function ping(req, ctx) {
  await requireUser(req, ctx);
  return json(200, { ok: true });
}

/** Tab closing: disconnect unless the athlete is back within the grace period. */
async function closing(req, ctx) {
  const athleteId = await sessionAthlete(ctx.db, req.cookies[SESSION_COOKIE]);
  if (athleteId && (await getProfile(ctx.db, athleteId))) await markActive(ctx.db, athleteId, { closing: true });
  return json(200, { ok: true });
}

async function putSettings(req, ctx) {
  const { profile, athleteId } = await requireUser(req, ctx);
  profile.settings = validateSettings(parseBody(req), profile.settings);
  await ctx.db.put(profile);
  const { curve, ...view } = pbView(await getPbState(ctx.db, athleteId), profile.settings);
  return json(200, { settings: profile.settings, pbs: view });
}

async function getPbs(req, ctx) {
  const { profile, athleteId } = await requireUser(req, ctx);
  const { curve, ...view } = pbView(await getPbState(ctx.db, athleteId), profile.settings);
  return json(200, view);
}

async function pbStep(req, ctx) {
  const { profile, athleteId, client } = await requireUser(req, ctx);
  const { restart } = parseBody(req);
  const out = await pbScanStep({ db: ctx.db, client, uid: athleteId, budget: ctx.config.stepBudget, restart: !!restart });
  const { curve, ...view } = pbView(out.state, profile.settings);
  return json(200, { ...view, pausedUntil: out.pausedUntil, calls: client.calls });
}

const MAX_IMPORT = 400;
const PB_KEEP_MS = 7 * 86400e3;

function validateImport(body) {
  const { efforts, savedAt } = body ?? {};
  if (!Array.isArray(efforts) || efforts.length > MAX_IMPORT) throw new HttpError(400, 'bad_import');
  const valid = new Set(STD.map((x) => x.distance));
  const out = [];
  for (const e of efforts) {
    if (!e || !valid.has(e.distance)) continue; // e.g. distances no longer scanned
    const ok = Number.isFinite(e.time) && e.time > 0 && e.time < 1e6
      && typeof e.date === 'string' && e.date.length <= 40 && !Number.isNaN(Date.parse(e.date))
      && /^\d{1,20}$/.test(String(e.activityId));
    if (!ok) throw new HttpError(400, 'bad_import');
    out.push({ distance: e.distance, time: e.time, date: e.date, activityId: String(e.activityId) });
  }
  if (!Number.isFinite(savedAt) || savedAt > Date.now() + 60_000) throw new HttpError(400, 'bad_import');
  return { efforts: out, savedAt };
}

/** Restore PBs the browser kept. Never replaces a finished scan from this connection. */
async function pbImport(req, ctx) {
  const { profile, athleteId } = await requireUser(req, ctx);
  let state = await getPbState(ctx.db, athleteId);
  if (!state?.complete) state = await importPbs(ctx.db, athleteId, validateImport(parseBody(req)));
  const { curve, ...view } = pbView(state, profile.settings);
  return json(200, { ...view, refreshDue: Date.now() - (state.savedAt ?? 0) > PB_KEEP_MS });
}

async function searchStepRoute(req, ctx) {
  const { profile, athleteId, client } = await requireUser(req, ctx);
  const body = parseBody(req);
  let out;
  try {
    out = await searchStep({
      db: ctx.db, client, uid: athleteId, params: body, searchId: body.searchId, budget: ctx.config.stepBudget,
      contribute: profile.settings.sharePool !== false, cacheOnly: body.cacheOnly === true,
    });
  } catch (e) {
    if (e.message === 'Invalid location' || e.message.startsWith('Radius')) throw new HttpError(400, 'bad_search', e.message);
    throw e;
  }
  const { curve } = pbView(await getPbState(ctx.db, athleteId), profile.settings);
  const results = rankSegments(out.segments, curve, profile.settings.target);
  return json(200, {
    searchId: out.searchId, done: out.done, cacheOnly: out.cacheOnly, pausedUntil: out.pausedUntil, progress: out.progress,
    results, hasPbs: curve.points.length > 0, calls: client.calls,
  });
}

// ---------- year recap (password-protected) ----------

async function recapStatus(req, ctx) {
  const unlocked = isUnlocked(ctx.config, req.cookies[RECAP_COOKIE]);
  if (!unlocked) return json(200, { enabled: recapEnabled(ctx.config), unlocked: false, loggedIn: false });
  const athleteId = await sessionAthlete(ctx.db, req.cookies[SESSION_COOKIE]);
  const profile = athleteId && (await getProfile(ctx.db, athleteId));
  if (profile) await markActive(ctx.db, athleteId);
  return json(200, { enabled: true, unlocked: true, loggedIn: !!profile, athlete: profile ? { firstname: profile.athlete.firstname } : null });
}

async function recapUnlock(req, ctx) {
  if (!recapEnabled(ctx.config)) throw new HttpError(404, 'not_found');
  const { password } = parseBody(req);
  const client = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  const out = await tryUnlock(ctx.db, ctx.config, password, client);
  if (out.locked) throw new HttpError(429, 'too_many_tries', 'Too many wrong passwords. Try again in 15 minutes.');
  if (!out.ok) throw new HttpError(401, 'wrong_password', 'Wrong password.');
  return json(200, { ok: true }, { cookies: [cookie(RECAP_COOKIE, out.token, ctx.config, { maxAge: 30 * 86400 })] });
}

async function recapStepRoute(req, ctx) {
  if (!isUnlocked(ctx.config, req.cookies[RECAP_COOKIE])) throw new HttpError(403, 'locked');
  const { athleteId, profile, client } = await requireUser(req, ctx);
  const year = Number(parseBody(req).year);
  if (!Number.isInteger(year) || year < 2009 || year > new Date().getFullYear()) throw new HttpError(400, 'bad_year');
  const out = await recapStep({ db: ctx.db, client, uid: athleteId, profile, year, budget: ctx.config.stepBudget });
  return json(200, out);
}

const ROUTES = {
  'GET /api/auth/login': login,
  'GET /api/auth/callback': callback,
  'POST /api/auth/logout': logout,
  'GET /api/me': me,
  'DELETE /api/me': deleteMe,
  'POST /api/ping': ping,
  'POST /api/auth/closing': closing,
  'PUT /api/settings': putSettings,
  'GET /api/pbs': getPbs,
  'POST /api/pbs/step': pbStep,
  'POST /api/pbs/import': pbImport,
  'POST /api/search/step': searchStepRoute,
  'GET /api/recap/status': recapStatus,
  'POST /api/recap/unlock': recapUnlock,
  'POST /api/recap/step': recapStepRoute,
};

export async function route(req, ctx) {
  try {
    if (ctx.config.originVerify && req.headers['x-origin-verify'] !== ctx.config.originVerify) {
      throw new HttpError(403, 'forbidden');
    }
    const handler = ROUTES[`${req.method} ${req.path}`];
    if (!handler) throw new HttpError(404, 'not_found');
    // CSRF: state-changing calls must carry a custom header (forces a CORS preflight cross-site).
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'snipekom') throw new HttpError(403, 'csrf');
    return await handler(req, ctx);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.code, message: e.message });
    if (e instanceof StravaAuthError) return json(401, { error: 'strava_auth', message: 'Please reconnect Strava.' });
    if (e instanceof RateLimited) return json(429, { error: 'rate_limited', pausedUntil: e.resetAt });
    if (e instanceof StravaError && e.status >= 500) {
      console.warn('Strava unavailable', e.status);
      return json(503, { error: 'strava_unavailable', message: 'Strava is having trouble. Retrying shortly.', pausedUntil: Date.now() + 60_000 });
    }
    console.error('Unhandled error', e);
    return json(500, { error: 'server_error' });
  }
}

