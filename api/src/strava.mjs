// Strava API client: token refresh, app-wide rate-limit tracking, call counting.

import { encrypt, decrypt } from './crypto.mjs';
import { DAY, nowSec } from './db.mjs';

export class RateLimited extends Error {
  constructor(resetAt) { super('Strava rate limit reached'); this.resetAt = resetAt; }
}
export class StravaAuthError extends Error {
  constructor(msg = 'Strava authorization is no longer valid') { super(msg); }
}
export class StravaError extends Error {
  constructor(status, body) {
    super(`Strava API error ${status}`);
    this.status = status;
    this.body = typeof body === 'string' ? body.slice(0, 200) : body; // outage pages are huge HTML
  }
}

const RESERVE = 3; // keep a few requests spare in every window

/** Strava's limits reset at :00/:15/:30/:45 (UTC) and at midnight UTC. */
export function windowResets(now = Date.now()) {
  const d = new Date(now);
  const quarter = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(),
    Math.floor(d.getUTCMinutes() / 15) * 15 + 15);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return { quarter, day };
}

/** Reads both the overall and read-only limit headers and keeps the tighter one. */
export function parseLimits(headers) {
  const pair = (name) => headers.get(name)?.split(',').map(Number);
  const candidates = [
    [pair('x-ratelimit-limit'), pair('x-ratelimit-usage')],
    [pair('x-readratelimit-limit'), pair('x-readratelimit-usage')],
  ].filter(([l, u]) => l?.length === 2 && u?.length === 2);
  if (!candidates.length) return null;
  const pick = (idx) => candidates.reduce((best, [l, u]) => (!best || l[idx] - u[idx] < best.l - best.u ? { l: l[idx], u: u[idx] } : best), null);
  const q = pick(0), day = pick(1);
  return { l15: q.l, u15: q.u, lDay: day.l, uDay: day.u };
}

/** Given limits observed at time `at`, are we out of budget, and until when? */
export function limitStatus(lim, at = Date.now()) {
  if (!lim) return { blocked: false };
  const { quarter, day } = windowResets(at);
  if (lim.uDay >= lim.lDay - RESERVE) return { blocked: true, resetAt: day };
  if (lim.u15 >= lim.l15 - RESERVE) return { blocked: true, resetAt: quarter };
  return { blocked: false };
}

export async function tokenRequest(config, params) {
  const res = await fetch(`${config.oauthBase}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (params.grant_type === 'refresh_token') throw new StravaAuthError('Token refresh failed');
    throw new StravaError(res.status, body);
  }
  return body;
}

export async function deauthorize(config, accessToken) {
  try {
    await fetch(`${config.oauthBase}${config.revokePath}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: accessToken }),
    });
  } catch { /* best effort */ }
}

export const slimTokens = (t) => ({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at });

export class StravaClient {
  constructor({ config, db, profile }) {
    this.config = config;
    this.db = db;
    this.profile = profile;
    this.calls = 0;
    this.lim = null;
    this.limAt = 0;
  }

  async accessToken() {
    let tok = decrypt(this.profile.tokenEnc, this.config.sessionSecret);
    if (tok.expires_at * 1000 < Date.now() + 60_000) {
      tok = slimTokens(await tokenRequest(this.config, { grant_type: 'refresh_token', refresh_token: tok.refresh_token }));
      this.profile.tokenEnc = encrypt(tok, this.config.sessionSecret);
      await this.db.put(this.profile);
    }
    return tok.access_token;
  }

  async checkBudget() {
    let lim = this.lim, at = this.limAt;
    if (!lim) {
      const stored = await this.db.get('APP', 'LIMITS');
      if (stored) { lim = stored.lim; at = stored.at; }
    }
    const st = limitStatus(lim, at);
    if (st.blocked && st.resetAt > Date.now()) throw new RateLimited(st.resetAt);
  }

  async get(path, query) {
    await this.checkBudget();
    const url = new URL(this.config.apiBase + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v != null) url.searchParams.set(k, String(v));
    const token = await this.accessToken();
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    this.calls++;

    const lim = parseLimits(res.headers);
    if (lim) {
      this.lim = lim;
      this.limAt = Date.now();
      await this.db.put({ pk: 'APP', sk: 'LIMITS', lim, at: this.limAt, ttl: nowSec() + DAY });
    }
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }

    if (res.status === 429) throw new RateLimited(limitStatus(lim).resetAt ?? windowResets().quarter);
    if (res.status === 401 && body?.errors?.some((e) => e.field === 'access_token' || e.resource === 'Athlete')) {
      throw new StravaAuthError();
    }
    if (!res.ok) throw new StravaError(res.status, body);
    return body;
  }
}
