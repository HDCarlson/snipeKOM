// Feasibility spike: checks which Strava API data snipeKOM can actually get.
// Usage: node spike/spike.mjs   (reads ../.env, opens a browser for Strava login once)
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const TOKEN_FILE = path.join(here, '.token.json');
const REPORT_FILE = path.join(here, 'report.json');
const PORT = 8787;
const REDIRECT = `http://localhost:${PORT}/callback`;
const SCOPE = 'read,activity:read_all,profile:read_all';

// ---------- config ----------
async function loadEnv() {
  const file = path.join(root, '.env');
  if (!existsSync(file)) throw new Error('Missing .env: copy .env.example to .env and fill it in.');
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trimStart().startsWith('#')) process.env[m[1]] ??= m[2].replace(/^['"]|['"]$/g, '');
  }
  for (const k of ['STRAVA_CLIENT_ID', 'STRAVA_CLIENT_SECRET']) {
    if (!process.env[k]) throw new Error(`${k} is empty in .env`);
  }
}

// ---------- auth ----------
async function tokenRequest(params) {
  const res = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.STRAVA_CLIENT_ID,
      client_secret: process.env.STRAVA_CLIENT_SECRET,
      ...params,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${JSON.stringify(body)}`);
  await writeFile(TOKEN_FILE, JSON.stringify(body, null, 2));
  return body;
}

function loginViaBrowser() {
  const url = new URL('https://www.strava.com/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: process.env.STRAVA_CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: 'code',
    approval_prompt: 'auto',
    scope: SCOPE,
  });
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const u = new URL(req.url, `http://localhost:${PORT}`);
      if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const code = u.searchParams.get('code');
      if (!code) {
        res.end(`Strava login failed: ${u.searchParams.get('error') ?? 'no code'}. You can close this tab.`);
        server.close(); reject(new Error('OAuth denied')); return;
      }
      try {
        const tok = await tokenRequest({ code, grant_type: 'authorization_code' });
        res.end('snipeKOM spike: logged in. You can close this tab and go back to the terminal.');
        console.log(`Granted scope: ${u.searchParams.get('scope')}`);
        server.close(); resolve(tok);
      } catch (e) { res.end(String(e)); server.close(); reject(e); }
    });
    server.listen(PORT, () => {
      console.log(`\nOpen this URL to log in with Strava (opening your browser now):\n${url}\n`);
      const opener = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
      exec(opener);
    });
  });
}

async function getToken() {
  if (existsSync(TOKEN_FILE)) {
    const tok = JSON.parse(await readFile(TOKEN_FILE, 'utf8'));
    if (tok.expires_at * 1000 > Date.now() + 60_000) return tok;
    console.log('Refreshing saved token...');
    return tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh_token });
  }
  return loginViaBrowser();
}

// ---------- API ----------
const BASE = () => (process.env.STRAVA_API_BASE || 'https://www.strava.com/api/v3').replace(/\/$/, '');
let accessToken;
let lastLimits = {};

async function api(p) {
  const res = await fetch(BASE() + p, { headers: { Authorization: `Bearer ${accessToken}` } });
  lastLimits = {
    overall: `${res.headers.get('x-ratelimit-usage')} of ${res.headers.get('x-ratelimit-limit')}`,
    read: `${res.headers.get('x-readratelimit-usage')} of ${res.headers.get('x-readratelimit-limit')}`,
  };
  let body = null;
  try { body = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, body };
}

const isRun = (a) => ['Run', 'TrailRun', 'VirtualRun'].includes(a.sport_type ?? a.type);
const fmt = (s) => (s == null ? '-' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);

// ---------- checks ----------
async function main() {
  await loadEnv();
  accessToken = (await getToken()).access_token;
  const report = { base: BASE(), checkedAt: new Date().toISOString(), checks: {} };
  const ok = (name, pass, detail) => {
    report.checks[name] = { pass, ...detail };
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail.note ? ' - ' + detail.note : ''}`);
  };

  // 1. Athlete
  const me = await api('/athlete');
  ok('athlete profile', me.ok, { status: me.status, note: me.ok ? `units=${me.body.measurement_preference}, sex=${me.body.sex ?? '?'}` : JSON.stringify(me.body) });
  if (!me.ok) return finish(report);

  // 2. Activities list
  const acts = await api('/athlete/activities?per_page=100');
  const runs = acts.ok ? acts.body.filter(isRun) : [];
  ok('list activities', acts.ok && runs.length > 0, { status: acts.status, runs: runs.length, note: `${runs.length} runs in the latest 100 activities; summary_polyline ${runs[0]?.map?.summary_polyline ? 'present' : 'missing'}` });

  // 3. Activity detail with best efforts + segment efforts (try up to 5 runs to find segments)
  let segmentEffort = null;
  let detailChecked = false;
  for (const run of runs.slice(0, 5)) {
    const d = await api(`/activities/${run.id}?include_all_efforts=true`);
    if (!detailChecked) {
      detailChecked = true;
      const be = d.body?.best_efforts ?? [];
      ok('activity best_efforts', d.ok && be.length > 0, { status: d.status, note: be.map((e) => `${e.name} ${fmt(e.elapsed_time)}`).join(', ') || 'none on this run' });
    }
    const se = d.body?.segment_efforts ?? [];
    if (se.length) {
      segmentEffort = se[0];
      ok('activity segment_efforts', true, { status: d.status, note: `${se.length} segment efforts on run ${run.id}` });
      break;
    }
  }
  if (!segmentEffort) {
    ok('activity segment_efforts', false, { note: 'no segment efforts found on the 5 latest runs' });
    return finish(report);
  }

  // 4. Segment detail: xoms (KOM/QOM)
  const segId = segmentEffort.segment.id;
  const seg = await api(`/segments/${segId}`);
  const x = seg.body?.xoms;
  ok('segment xoms (KOM/QOM)', seg.ok && !!(x?.kom || x?.qom || x?.overall), {
    status: seg.status,
    segment: { id: segId, name: seg.body?.name, distance: seg.body?.distance, avg_grade: seg.body?.average_grade, total_elevation_gain: seg.body?.total_elevation_gain },
    xomsKeys: x ? Object.keys(x) : [],
    note: x ? `"${seg.body.name}": kom=${x.kom ?? '-'} qom=${x.qom ?? '-'} overall=${x.overall ?? '-'}` : 'no xoms field',
  });
  ok('segment athlete PR', !!seg.body?.athlete_segment_stats, { note: seg.body?.athlete_segment_stats ? `your PR ${fmt(seg.body.athlete_segment_stats.pr_elapsed_time)}, efforts ${seg.body.athlete_segment_stats.effort_count}` : 'missing' });

  // 5. Segment streams (elevation profile)
  const st = await api(`/segments/${segId}/streams?keys=distance,altitude&key_by_type=true`);
  const alt = Array.isArray(st.body) ? st.body.find((s) => s.type === 'altitude') : st.body?.altitude;
  ok('segment elevation stream', st.ok && !!alt?.data?.length, { status: st.status, note: alt ? `${alt.data.length} altitude points` : JSON.stringify(st.body)?.slice(0, 200) });

  // 6. Explore (expected blocked since Sep 2026)
  const [lat, lng] = seg.body?.start_latlng ?? [0, 0];
  const ex = await api(`/segments/explore?bounds=${lat - 0.02},${lng - 0.02},${lat + 0.02},${lng + 0.02}&activity_type=running`);
  ok('segments/explore (area search)', ex.ok, { status: ex.status, note: ex.ok ? `${ex.body?.segments?.length ?? 0} segments returned` : `blocked: ${JSON.stringify(ex.body)?.slice(0, 200)}` });

  // 7. Starred segments
  const star = await api('/segments/starred?per_page=50');
  ok('starred segments', star.ok, { status: star.status, note: star.ok ? `${star.body.length} starred` : JSON.stringify(star.body)?.slice(0, 200) });

  finish(report);
}

async function finish(report) {
  report.rateLimits = lastLimits;
  console.log(`\nRate limits after this run: overall ${lastLimits.overall} | read ${lastLimits.read}`);
  await writeFile(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log(`Report saved to ${REPORT_FILE}`);
}

main().catch((e) => { console.error('\nERROR:', e.message); process.exitCode = 1; });
