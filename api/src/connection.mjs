// Auto-disconnect: Strava counts every athlete who has authorized the app against its
// athlete limit until they deauthorize. To keep slots free, connections are short-lived:
//   - idle for IDLE_MS (no API request, no heartbeat) → disconnected
//   - tab closed (pagehide beacon) and not back within CLOSE_GRACE_MS → disconnected
// A scheduled sweep (every minute) does the disconnecting. Disconnecting revokes the
// Strava authorization and deletes everything stored under the athlete; anonymous shared
// segment items stay (they hold nothing about the athlete).

import { decrypt } from './crypto.mjs';
import { StravaClient, deauthorize } from './strava.mjs';
import { getProfile, userPk } from './auth.mjs';

const ACTIVE_PK = 'ACTIVE';
const WRITE_EVERY_MS = 30_000; // don't rewrite lastSeen on every request

const idleMs = (config) => config.idleMs ?? 15 * 60_000;
const graceMs = (config) => config.closeGraceMs ?? 60_000;

/** Record activity. `closing` marks a tab close; any later activity clears it. */
export async function markActive(db, athleteId, { closing = false, now = Date.now(), force = false } = {}) {
  const sk = `USER#${athleteId}`;
  const cur = await db.get(ACTIVE_PK, sk);
  if (!closing && !force && cur && !cur.closingAt && now - cur.lastSeen < WRITE_EVERY_MS) return cur;
  const item = {
    pk: ACTIVE_PK, sk, athleteId,
    lastSeen: closing ? (cur?.lastSeen ?? now) : now,
    closingAt: closing ? now : null,
  };
  await db.put(item);
  return item;
}

/** Revoke Strava access and delete the athlete's data. */
export async function disconnect(db, config, athleteId, profile = null) {
  profile ??= await getProfile(db, athleteId);
  if (profile?.tokenEnc) {
    try {
      // Refresh first if needed: revoking with an expired token wouldn't free the slot.
      const token = await new StravaClient({ config, db, profile }).accessToken();
      await deauthorize(config, token);
    } catch {
      try { await deauthorize(config, decrypt(profile.tokenEnc, config.sessionSecret).access_token); } catch { /* best effort */ }
    }
  }
  await db.deleteAll(userPk(athleteId));
  await db.delete(ACTIVE_PK, `USER#${athleteId}`);
}

export function shouldDisconnect(item, config, now = Date.now()) {
  if (now - item.lastSeen >= idleMs(config)) return 'idle';
  if (item.closingAt && now - item.closingAt >= graceMs(config)) return 'closed';
  return null;
}

/** Scheduled sweep. Returns the athletes disconnected. */
export async function sweep(db, config, now = Date.now()) {
  const done = [];
  for (const item of await db.query(ACTIVE_PK, 'USER#')) {
    const why = shouldDisconnect(item, config, now);
    if (!why) continue;
    await disconnect(db, config, item.athleteId);
    done.push({ athleteId: item.athleteId, why });
  }
  if (done.length) console.log('auto-disconnect', done.map((d) => d.why).join(','));
  return done;
}
