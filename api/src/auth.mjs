// Sessions (opaque cookie → hashed DB key) and athlete profiles.

import { encrypt, randomToken, sha256 } from './crypto.mjs';
import { DAY, nowSec } from './db.mjs';
import { slimTokens } from './strava.mjs';

export const SCOPE = 'read,activity:read_all,profile:read_all';
export const SESSION_COOKIE = 'sk_session';
export const STATE_COOKIE = 'sk_oauth_state';
const SESSION_DAYS = 30;
const PROFILE_DAYS = 90;

export const userPk = (athleteId) => `USER#${athleteId}`;

export function cookie(name, value, config, { maxAge } = {}) {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAge != null) parts.push(`Max-Age=${maxAge}`);
  if (config.secureCookies) parts.push('Secure');
  return parts.join('; ');
}

export async function createSession(db, athleteId) {
  const token = randomToken();
  await db.put({ pk: `SESSION#${sha256(token)}`, sk: 'S', athleteId, ttl: nowSec() + SESSION_DAYS * DAY });
  return { token, maxAge: SESSION_DAYS * DAY };
}

export async function sessionAthlete(db, token) {
  if (!token) return null;
  const s = await db.get(`SESSION#${sha256(token)}`, 'S');
  return s?.athleteId ?? null;
}

export async function destroySession(db, token) {
  if (token) await db.delete(`SESSION#${sha256(token)}`, 'S');
}

export function slimAthlete(a) {
  return {
    id: a.id,
    firstname: a.firstname ?? '',
    lastname: a.lastname ?? '',
    created_at: a.created_at ?? null,
    profile: a.profile_medium ?? a.profile ?? null,
    sex: a.sex ?? null,
    measurement_preference: a.measurement_preference ?? null,
  };
}

export function defaultSettings(athlete) {
  return {
    target: athlete.sex === 'F' ? 'qom' : 'kom',
    units: athlete.measurement_preference === 'meters' ? 'metric' : 'imperial',
    pbWindow: 'all',
    overrides: {},
    use: {},
  };
}

export async function getProfile(db, athleteId) {
  return db.get(userPk(athleteId), 'PROFILE');
}

/** Creates or updates a profile from an OAuth token response (which includes a summary athlete). */
export async function upsertProfile(db, config, tokenResponse, detailedAthlete = null) {
  const a = { ...tokenResponse.athlete, ...(detailedAthlete ?? {}) };
  const existing = await getProfile(db, a.id);
  const athlete = slimAthlete(a);
  const profile = {
    pk: userPk(a.id),
    sk: 'PROFILE',
    athleteId: a.id,
    athlete,
    athleteAt: Date.now(),
    tokenEnc: encrypt(slimTokens(tokenResponse), config.sessionSecret),
    settings: existing?.settings ?? defaultSettings(athlete),
    createdAt: existing?.createdAt ?? Date.now(),
    ttl: nowSec() + PROFILE_DAYS * DAY,
  };
  await db.put(profile);
  return profile;
}

export function touchProfile(profile) {
  profile.ttl = nowSec() + PROFILE_DAYS * DAY;
}
