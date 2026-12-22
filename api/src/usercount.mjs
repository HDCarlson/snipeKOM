// Lifetime unique-user tally. One permanent item per person: initials only.
// The key is an HMAC of the athlete id (not reversible without the server secret), so the
// same person is counted once without storing their Strava id. Lives outside USER#…, so
// disconnect/logout doesn't remove it. Disclosed on /privacy.html.

import { createHmac } from 'node:crypto';

export const USERS_PK = 'USERCOUNT';

export function initials(athlete) {
  const pick = (s) => (String(s ?? '').trim().match(/\p{L}/u)?.[0] ?? '').toUpperCase();
  return (pick(athlete?.firstname) + pick(athlete?.lastname)) || '?';
}

export async function recordUser(db, config, athlete) {
  const key = createHmac('sha256', config.sessionSecret).update(`user:${athlete.id}`).digest('base64url').slice(0, 22);
  await db.put({ pk: USERS_PK, sk: `U#${key}`, initials: initials(athlete) });
}

export async function listUsers(db) {
  const items = await db.query(USERS_PK, 'U#');
  return { count: items.length, initials: items.map((i) => i.initials).sort() };
}
