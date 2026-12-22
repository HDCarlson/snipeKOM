import { api, ApiError } from './api.js';
import { createMap } from './map.js';
import { decode } from './polyline.js';
import * as F from './format.js';

const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AREA_KEY = 'snipekom:area';
const PB_KEEP_MS = 7 * 86400e3; // offer a Strava refresh once the browser copy is this old

const S = {
  me: null,
  settings: null,
  pbs: null,
  center: null,
  radius: 1500,
  search: null, // { id, params, gen, done }
  results: [],
  hasPbs: true,
  selected: null,
  filters: { cutoff: 110, minD: '', maxD: '', maxGrade: '', hideHeld: false },
  offlineUntil: 0, // out of Strava calls: work from typed PBs and saved segments until then
};
const offline = () => Date.now() < S.offlineUntil;
let map;
let searchGen = 0;
let queue = Promise.resolve();
const enqueue = (fn) => (queue = queue.then(fn).catch((e) => console.error(e)));
const units = () => S.settings?.units ?? 'imperial';

// ---------- colours ----------
// Trail palette: forest (today) → moss (a good day) → ochre (needs training) → rust (long shot).
function colorFor(r) {
  if (r.open || r.held) return '#2f5d3a';
  if (r.ratio == null) return '#9a9384';
  if (r.ratio <= 1) return '#2f5d3a';
  if (r.ratio <= 1.08) return '#7a9a3a';
  if (r.ratio <= 1.2) return '#c99a2e';
  return '#b4512b';
}
const mapColor = colorFor;
function verdict(r) {
  if (r.open) return 'Unclaimed';
  if (r.held) return 'Yours';
  if (r.ratio == null) return 'No PBs yet';
  if (r.ratio <= 1) return 'Gettable';
  if (r.ratio <= 1.08) return 'Close';
  if (r.ratio <= 1.2) return 'Stretch';
  return 'Long shot';
}
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty'];
const word = (n) => WORDS[n] ?? String(n);

/** The segment's route outline, fitted into a small SVG (like a trail-guide thumbnail). */
function routeSvg(poly, color, w = 84, h = 68, pad = 9) {
  const pts = decode(poly);
  if (pts.length < 2) return '';
  const k0 = Math.cos((pts[0][0] * Math.PI) / 180);
  const xs = pts.map((p) => p[1] * k0), ys = pts.map((p) => p[0]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const k = Math.min((w - pad * 2) / ((maxX - minX) || 1e-9), (h - pad * 2) / ((maxY - minY) || 1e-9));
  const ox = (w - (maxX - minX) * k) / 2, oy = (h - (maxY - minY) * k) / 2;
  const xy = xs.map((x, i) => [ox + (x - minX) * k, h - (oy + (ys[i] - minY) * k)]);
  const d = 'M' + xy.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(' L');
  const [sx, sy] = xy[0], [ex, ey] = xy[xy.length - 1];
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="4" fill="#fbf8f1" stroke="${color}" stroke-width="2"/><circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="3" fill="${color}"/></svg>`;
}

// ---------- boot ----------
async function init() {
  const params = new URLSearchParams(location.search);
  try {
    S.me = await api.get('/api/me');
  } catch {
    S.me = { loggedIn: false };
  }
  if (!S.me.loggedIn) return showLanding(params.get('error'));
  S.settings = S.me.settings;
  showMain();
  startConnectionWatch();

  const lat = Number(params.get('lat')), lng = Number(params.get('lng')), r = Number(params.get('r'));
  const saved = JSON.parse(localStorage.getItem(AREA_KEY) || 'null');
  if (Number.isFinite(lat) && Number.isFinite(lng) && params.has('lat')) {
    setArea([lat, lng], r >= 500 && r <= 5000 ? r : S.radius, true);
  } else if (saved?.center) {
    setArea(saved.center, saved.radius, true);
  }

  await loadPbs();
  if (params.has('lat') && S.center) startSearch();
}

function showLanding(error) {
  $('#landing').hidden = false;
  const msg = {
    denied: 'You cancelled the Strava connection.',
    state: 'That login link expired. Please try again.',
    timeout: 'snipeKOM disconnected from Strava after 15 minutes idle (or when you closed the tab) and deleted your data. Connect again to carry on.',
    scope: 'snipeKOM needs permission to read your activities to find your PBs and segments. Please tick that box on Strava.',
  }[error];
  if (msg) Object.assign($('#loginError'), { hidden: false, textContent: msg });
  const keep = new URLSearchParams(location.search);
  keep.delete('error');
  const next = location.pathname + (keep.toString() ? `?${keep}` : '');
  $('.btn-strava').href = `/api/auth/login?next=${encodeURIComponent(next)}`;
}

function showMain() {
  $('#main').hidden = false;
  const a = S.me.athlete;
  const chip = $('#userChip');
  chip.hidden = false;
  chip.innerHTML = `${a.profile && a.profile.startsWith('http') ? `<img src="${F.esc(a.profile)}" alt="">` : ''}
    <span class="name">${F.esc(a.firstname)}</span>
    <button id="openSettings" class="icon-btn" type="button" aria-label="Settings">⚙</button>`;
  $('#openSettings').onclick = openDrawer;

  map = createMap($('#map'), {
    onPick: (c) => setArea(c, S.radius, false),
    onSelect: (id) => select(id, false, true),
  });
  wireControls();
  renderRadius();
  renderTargetToggle();
  renderUnitLabels();
  renderResults();
}

// ---------- area ----------
function setArea(center, radius, fit) {
  S.center = center;
  S.radius = radius;
  $('#radius').value = radius;
  map.setArea(center, radius, fit);
  $('#centerLabel').textContent = `${center[0].toFixed(4)}, ${center[1].toFixed(4)}`;
  $('#searchBtn').disabled = false;
  renderRadius();
}

function renderRadius() {
  $('#radiusOut').textContent = F.fmtRadius(Number($('#radius').value), units());
}

function saveArea() {
  localStorage.setItem(AREA_KEY, JSON.stringify({ center: S.center, radius: S.radius }));
  const u = new URL(location.href);
  u.search = new URLSearchParams({ lat: S.center[0].toFixed(5), lng: S.center[1].toFixed(5), r: S.radius }).toString();
  history.replaceState(null, '', u);
}

// ---------- controls ----------
function wireControls() {
  $('#radius').oninput = (e) => {
    S.radius = Number(e.target.value);
    renderRadius();
    if (S.center) map.setArea(S.center, S.radius, false);
  };
  $('#locateBtn').onclick = () => {
    if (!navigator.geolocation) return alert('Your browser cannot share its location.');
    $('#locateBtn').textContent = '◎ Locating…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        $('#locateBtn').textContent = '◎ Use my location';
        setArea([pos.coords.latitude, pos.coords.longitude], S.radius, true);
      },
      () => {
        $('#locateBtn').textContent = '◎ Use my location';
        alert('Could not get your location. Tap the map instead.');
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };
  $('#searchBtn').onclick = () => {
    map.setArea(S.center, S.radius, true);
    startSearch();
  };
  $('#cutoff').oninput = (e) => {
    S.filters.cutoff = Number(e.target.value);
    $('#cutoffOut').textContent = `${S.filters.cutoff}%`;
    renderResults();
  };
  for (const id of ['minD', 'maxD', 'maxGrade']) {
    $(`#${id}`).oninput = (e) => { S.filters[id] = e.target.value; renderResults(); };
  }
  $('#hideHeld').onchange = (e) => { S.filters.hideHeld = e.target.checked; renderResults(); };
  document.querySelectorAll('.filters [data-target]').forEach((b) => {
    b.onclick = () => saveSettings({ target: b.dataset.target });
  });

  // drawer
  $('#closeDrawer').onclick = closeDrawer;
  $('#drawerBackdrop').onclick = closeDrawer;
  document.querySelectorAll('#unitsToggle [data-units]').forEach((b) => {
    b.onclick = () => saveSettings({ units: b.dataset.units });
  });
  $('#pbWindow').onchange = (e) => saveSettings({ pbWindow: e.target.value });
  $('#sharePool').onchange = (e) => saveSettings({ sharePool: e.target.checked });
  $('#savePbs').onclick = savePbTable;
  $('#rescanPbs').onclick = () => { closeDrawer(); enqueue(() => scanPbs(true)); };
  $('#logoutBtn').onclick = async () => {
    if (!confirm('Log out? This disconnects snipeKOM from Strava and deletes everything it stored about you. Your PBs stay saved in this browser for next time.')) return;
    await api.post('/api/auth/logout');
    localStorage.removeItem(AREA_KEY);
    location.href = '/';
  };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
}

function renderTargetToggle() {
  document.querySelectorAll('.filters [data-target]').forEach((b) => b.classList.toggle('on', b.dataset.target === S.settings.target));
  document.querySelectorAll('#unitsToggle [data-units]').forEach((b) => b.classList.toggle('on', b.dataset.units === S.settings.units));
  $('#pbWindow').value = String(S.settings.pbWindow);
  $('#sharePool').checked = S.settings.sharePool !== false;
}

function renderUnitLabels() {
  document.querySelectorAll('.filter-grid .unit').forEach((el) => { el.textContent = units() === 'imperial' ? '(mi)' : '(km)'; });
}

// ---------- step runner (pauses at Strava rate limits) ----------
const progress = {
  show(label) { $('#progress').hidden = false; $('#progressLabel').textContent = label; this.set(0.03, ''); },
  set(frac, text) { $('#progressBar').style.width = `${Math.round(Math.max(0.03, Math.min(1, frac)) * 100)}%`; $('#progressText').textContent = text; },
  hide() { $('#progress').hidden = true; },
};

async function waitUntil(ts, isCurrent, why = "Paused at Strava's rate limit") {
  const btn = $('#offlineBtn');
  btn.hidden = false;
  btn.onclick = () => goOffline(ts);
  try {
    while (Date.now() < ts && isCurrent()) {
      const s = Math.ceil((ts - Date.now()) / 1000);
      $('#progressText').textContent = `${why}. Carrying on in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}…`;
      await sleep(1000);
    }
  } finally { btn.hidden = true; }
}

/** Stop waiting for Strava: type PBs by hand and rank segments snipeKOM already has saved. */
function goOffline(until) {
  S.offlineUntil = Math.max(until, Date.now() + 60_000);
  progress.hide();
  openDrawer();
  $('#pbSaveMsg').textContent = 'snipeKOM is out of Strava calls for now. Type your PBs (e.g. 22:30 for 5K) and press Save PBs.';
  if (S.center) startSearch();
}

/** Leave offline mode: finish the PB scan and crawl your runs (pauses again if still out of calls). */
function goOnline() {
  S.offlineUntil = 0;
  if (S.pbs && !S.pbs.scan.complete) enqueue(() => scanPbs(false));
  startSearch();
}

async function runSteps(label, step, onData, isCurrent = () => true) {
  progress.show(label);
  S.running = (S.running ?? 0) + 1;
  try { await stepLoop(step, onData, isCurrent); } finally { S.running--; }
}

async function stepLoop(step, onData, isCurrent) {
  while (isCurrent()) {
    let data;
    try {
      data = await step();
    } catch (e) {
      if (e instanceof ApiError && e.status === 429 && e.body?.pausedUntil) { await waitUntil(e.body.pausedUntil, isCurrent); continue; }
      if (e instanceof ApiError && e.status === 503 && e.body?.pausedUntil) { await waitUntil(e.body.pausedUntil, isCurrent, 'Strava is having trouble'); continue; }
      if (e instanceof ApiError && e.status === 401) { signedOut(); return; }
      progress.set(1, `Something went wrong: ${e.message}`);
      throw e;
    }
    if (!isCurrent()) return;
    const { done, frac, text } = onData(data);
    progress.set(frac, text);
    if (data.pausedUntil) { await waitUntil(data.pausedUntil, isCurrent); continue; }
    if (done) { progress.hide(); return; }
  }
}

// ---------- auto-disconnect ----------
// The server disconnects Strava after 15 minutes without activity, or about a minute
// after the tab closes (a reload or the Strava login redirect comes back in time).
const HEARTBEAT_MS = 4 * 60_000;
let lastInteraction = Date.now();

function signedOut() { location.href = '/?error=timeout'; }

function startConnectionWatch() {
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    addEventListener(ev, () => { lastInteraction = Date.now(); }, { passive: true, capture: true });
  }
  setInterval(async () => {
    // Keep the connection while you're using the page or a search is still running/paused.
    if (Date.now() - lastInteraction > HEARTBEAT_MS && !S.running) return;
    try { await api.post('/api/ping'); } catch (e) { if (e instanceof ApiError && e.status === 401) signedOut(); }
  }, HEARTBEAT_MS);
  addEventListener('pagehide', () => {
    fetch('/api/auth/closing', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'x-requested-with': 'snipekom' } }).catch(() => {});
  });
  // Coming back from the back/forward cache: the connection may have ended meanwhile.
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
}

// ---------- PBs ----------
// snipeKOM disconnects from Strava and deletes your data after each visit, so this browser keeps
// your PB efforts and settings (keyed by athlete) and restores them on login: no rescan needed.
const localKey = () => `snipekom:pbs:${S.me.athlete.id}`;
function readLocal() {
  try { return JSON.parse(localStorage.getItem(localKey()) || 'null'); } catch { return null; }
}
function writeLocal(patch) {
  try { localStorage.setItem(localKey(), JSON.stringify({ ...readLocal(), ...patch })); } catch { /* storage full or blocked */ }
}
const refreshDue = () => !!S.pbs?.scan.savedAt && Date.now() - S.pbs.scan.savedAt > PB_KEEP_MS;

async function loadPbs() {
  S.pbs = await api.get('/api/pbs');
  if (!S.pbs.scan.complete) {
    const local = readLocal();
    if (local?.settings) await saveSettings(pickSettings(local.settings), false).catch(() => {});
    if (local?.efforts && local.savedAt) {
      try {
        S.pbs = await api.post('/api/pbs/import', { efforts: local.efforts, savedAt: local.savedAt });
      } catch { /* bad copy: fall back to a scan */ }
    }
  }
  renderPbs();
  keepPbs();
  if (!S.pbs.scan.complete) await enqueue(() => scanPbs(false));
}

function pickSettings(s) {
  const { target, units, pbWindow, overrides, use, sharePool } = s;
  return Object.fromEntries(Object.entries({ target, units, pbWindow, overrides, use, sharePool }).filter(([, v]) => v !== undefined));
}

function keepPbs() {
  if (S.pbs?.scan.complete && S.pbs.efforts && S.pbs.scan.savedAt) writeLocal({ efforts: S.pbs.efforts, savedAt: S.pbs.scan.savedAt });
}

async function scanPbs(restart) {
  if (offline()) return;
  let first = restart;
  await runSteps('Finding your PBs', () => {
    const body = first ? { restart: true } : {};
    first = false;
    return api.post('/api/pbs/step', body);
  }, (data) => {
    S.pbs = data;
    renderPbs();
    const t = data.scan.total;
    return {
      done: data.scan.complete,
      frac: t ? data.scan.scanned / t : 0.05,
      text: t ? `Checked ${data.scan.scanned} of ${t} runs for best efforts` : 'Reading your run list…',
    };
  }, () => !offline());
  keepPbs();
  if (S.search?.done) rerank();
}

function renderPbs() {
  const card = $('#pbCard');
  const rows = (S.pbs?.rows ?? []).filter((r) => r.used);
  const windowLabel = S.settings.pbWindow === 'all' ? 'all time' : `last ${S.settings.pbWindow} months`;
  card.innerHTML = `
    <h2><span>Your PBs <span class="muted small">(${windowLabel})</span></span> <button class="linkish" type="button" id="editPbs">Edit</button></h2>
    ${rows.length
      ? `<ul class="pb-list">${rows.map((r) => `<li>${F.esc(r.name)} <b>${F.fmtTime(r.time)}</b>${r.source === 'manual' ? ' ✎' : ''}</li>`).join('')}</ul>`
      : `<p class="muted small">${S.pbs?.scan.complete ? 'No PBs found yet. Add a few by hand with Edit to get predictions.' : 'Looking through your runs…'}</p>`}
    ${refreshDue()
      ? `<p class="muted small refresh-note">From Strava on ${F.fmtDate(new Date(S.pbs.scan.savedAt).toISOString())}. <button class="linkish" type="button" id="refreshPbs">Refresh from Strava</button></p>`
      : ''}`;
  $('#editPbs').onclick = openDrawer;
  const refresh = document.getElementById('refreshPbs');
  if (refresh) refresh.onclick = () => enqueue(() => scanPbs(true));
  const rescan = $('#rescanPbs');
  const lock = S.pbs?.scan.complete && !refreshDue() && S.pbs.scan.savedAt;
  rescan.disabled = !!lock;
  rescan.title = lock ? `Available from ${F.fmtDate(new Date(S.pbs.scan.savedAt + PB_KEEP_MS).toISOString())} (saves Strava calls). Type a new PB above instead.` : '';
  renderPbTable();
}

function renderPbTable() {
  const tbody = $('#pbRows');
  tbody.innerHTML = (S.pbs?.rows ?? []).map((r) => {
    const value = r.manual ? F.fmtTime(r.manual) : '';
    const from = r.source === 'manual'
      ? 'you'
      : r.strava ? `<a href="https://www.strava.com/activities/${F.esc(r.strava.activityId)}" target="_blank" rel="noopener">${F.fmtDate(r.strava.date)}</a>` : '–';
    return `<tr data-d="${r.distance}" data-default="${r.time != null && !r.suspicious}">
      <td>${F.esc(r.name)}${r.suspicious ? '<span class="flag">Looks like a GPS glitch</span>' : ''}</td>
      <td><input type="text" inputmode="numeric" placeholder="${r.strava ? F.fmtTime(r.strava.time) : 'mm:ss'}" value="${value}" aria-label="${F.esc(r.name)} time"></td>
      <td class="from">${from}</td>
      <td><input type="checkbox" ${r.used ? 'checked' : ''} ${r.time == null ? 'disabled' : ''} aria-label="Use ${F.esc(r.name)}"></td>
    </tr>`;
  }).join('');
}

async function savePbTable() {
  const overrides = {}, use = {};
  let bad = false;
  for (const tr of document.querySelectorAll('#pbRows tr')) {
    const d = tr.dataset.d;
    const input = tr.querySelector('input[type=text]');
    const t = F.parseTime(input.value);
    input.classList.toggle('invalid', Number.isNaN(t));
    if (Number.isNaN(t)) bad = true;
    else if (t) overrides[d] = t;
    const cb = tr.querySelector('input[type=checkbox]');
    const def = tr.dataset.default === 'true' || !!t;
    if (!cb.disabled && cb.checked !== def) use[d] = cb.checked;
  }
  if (bad) { $('#pbSaveMsg').textContent = 'Use mm:ss or h:mm:ss, e.g. 22:30.'; return; }
  await saveSettings({ overrides, use });
  $('#pbSaveMsg').textContent = 'Saved. Predictions updated.';
}

// ---------- settings ----------
async function saveSettings(patch, keep = true) {
  const out = await api.put('/api/settings', patch);
  S.settings = out.settings;
  S.pbs = { ...S.pbs, ...out.pbs };
  if (keep) writeLocal({ settings: pickSettings(S.settings) });
  renderTargetToggle();
  renderUnitLabels();
  renderRadius();
  renderPbs();
  rerank();
}

function openDrawer() {
  $('#drawer').hidden = false;
  $('#drawerBackdrop').hidden = false;
  $('#pbSaveMsg').textContent = '';
}
function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawerBackdrop').hidden = true;
}

// ---------- search ----------
function startSearch() {
  if (!S.center) return;
  const gen = ++searchGen;
  S.search = { id: null, gen, done: false, params: { lat: S.center[0], lng: S.center[1], radius: S.radius } };
  S.results = [];
  S.selected = null;
  saveArea();
  renderResults();
  if (offline()) {
    S.search.cacheOnly = true;
    enqueue(async () => {
      if (gen !== searchGen) return;
      const data = await api.post('/api/search/step', { ...S.search.params, cacheOnly: true });
      if (gen === searchGen) applySearchData(data);
    });
    return;
  }
  enqueue(() => runSteps('Finding segments on your runs', () => api.post('/api/search/step', { ...S.search.params, searchId: S.search.id }), (data) => {
    applySearchData(data);
    const p = data.progress;
    const runFrac = p.runsTotal ? p.runsCrawled / p.runsTotal : 0;
    const segFrac = p.segmentsFound ? p.segmentsLoaded / p.segmentsFound : 0;
    return {
      done: data.done,
      frac: data.done ? 1 : 0.05 + runFrac * 0.55 + segFrac * 0.4,
      text: p.runsListed
        ? `Checked ${p.runsCrawled} of ${p.runsTotal} runs that pass through here · ${p.segmentsLoaded} of ${p.segmentsFound} segments loaded`
        : 'Reading your run list…',
    };
  }, () => gen === searchGen));
}

function applySearchData(data) {
  S.search.id = data.searchId;
  S.search.done = data.done;
  S.search.cacheOnly = !!data.cacheOnly;
  S.results = data.results;
  S.hasPbs = data.hasPbs;
  renderResults();
}

/** Re-score a finished search after PB/settings changes: costs no Strava calls. */
async function rerank() {
  if (!S.search?.done) return;
  const gen = S.search.gen;
  const data = await api.post('/api/search/step', { ...S.search.params, searchId: S.search.id, cacheOnly: !!S.search.cacheOnly });
  if (gen === searchGen) applySearchData(data);
}

function bindOnline() {
  const b = document.getElementById('goOnline');
  if (b) b.onclick = goOnline;
}

function filtered() {
  const f = S.filters, u = units();
  const minD = f.minD !== '' ? F.fromUserDist(Number(f.minD), u) : null;
  const maxD = f.maxD !== '' ? F.fromUserDist(Number(f.maxD), u) : null;
  const maxG = f.maxGrade !== '' ? Number(f.maxGrade) : null;
  return S.results.filter((r) =>
    (r.ratio == null || r.ratio <= f.cutoff / 100)
    && (minD == null || r.distance >= minD)
    && (maxD == null || r.distance <= maxD)
    && (maxG == null || (r.avgGrade ?? 0) <= maxG)
    && !(f.hideHeld && r.held));
}

function renderResults() {
  const list = $('#results');
  const summary = $('#summary');
  const label = S.settings.target === 'qom' ? 'QOM' : 'KOM';
  const subline = $('#subline');
  if (!S.search) {
    summary.textContent = '';
    subline.textContent = '';
    list.innerHTML = `<li class="empty">Tap the map (or use your location), set a radius, and hit <b>Find segments</b>.</li>`;
    map?.showSegments([], mapColor);
    return;
  }
  const offlineNote = S.search.cacheOnly
    ? `<li class="empty offline-note">Showing segments snipeKOM already has saved for this area${offline() ? `: Strava's call limit resets at ${new Date(S.offlineUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}. <button class="linkish" type="button" id="goOnline">Search my runs too</button></li>`
    : '';
  const rows = filtered();
  const gettable = S.results.filter((r) => r.open || (r.ratio != null && r.ratio <= 1)).length;
  const n = S.results.length;
  summary.innerHTML = n
    ? `${word(n)} segment${n === 1 ? '' : 's'} near here. <em>${gettable ? `${word(gettable)} ${gettable === 1 ? 'is' : 'are'} within reach.` : 'None within reach yet.'}</em>`
    : '';
  subline.textContent = n
    ? `Your pace curve, adjusted for every metre of up and down.${rows.length < n ? ` Showing ${rows.length} of ${n}.` : ''}`
    : '';
  map.showSegments(rows, mapColor);

  if (!rows.length) {
    list.innerHTML = offlineNote + (S.search.done
      ? `<li class="empty">${S.results.length ? 'Nothing matches these filters. Try raising the cutoff.' : S.search.cacheOnly ? 'No saved segments here yet.' : "No segments found on your runs here. Try a bigger radius, or a place you've run."}</li>`
      : `<li class="empty">Looking…</li>`);
    bindOnline();
    return;
  }

  const u = units();
  list.innerHTML = offlineNote + (S.hasPbs ? '' : `<li class="empty">Add some PBs (Edit, above) to get predictions.</li>`) + rows.map((r) => {
    const c = colorFor(r);
    const stamps = [
      r.open ? `<span class="stamp forest">No ${label} yet</span>` : '',
      r.held ? '<span class="stamp forest">Yours</span>' : '',
      r.src === 'pool' ? '<span class="stamp" title="Found by another snipeKOM runner">Not run yet</span>' : '',
      r.starred ? '<span class="stamp ochre">★ Starred</span>' : '',
      r.confidence === 'low' ? '<span class="stamp rust" title="Short or far from your PB distances">Rough estimate</span>' : '',
      r.elevationSource === 'grade' ? '<span class="stamp" title="No elevation profile: used the average grade">Avg grade only</span>' : '',
    ].join('');
    const gapCls = r.gap == null ? '' : r.gap <= 0 ? 'good' : 'bad';
    const climb = r.elevGain != null ? ` · ${F.fmtElev(r.elevGain, u)} of climbing` : '';
    return `<li class="seg${S.selected === r.id ? ' selected' : ''}" data-id="${F.esc(r.id)}" style="--c:${c}">
      <div class="thumb">${routeSvg(r.poly, c)}</div>
      <h3 class="seg-name">${F.esc(r.name)}${stamps}</h3>
      <div class="grade"><b>${r.open ? '—' : r.ratio == null ? '?' : `${Math.round(r.ratio * 100)}%`}</b><small>${verdict(r)}</small></div>
      <div class="seg-meta">${F.fmtDist(r.distance, u)} · ${(r.avgGrade ?? 0).toFixed(1)}% average${climb}</div>
      <div class="seg-times">
        <span${r.checkedAt ? ` title="${label} checked ${F.fmtDate(new Date(r.checkedAt).toISOString())}"` : ''}>${label} <b>${r.open ? 'none yet' : F.fmtTime(r.target)}</b></span>
        <span>You, predicted <b>${F.fmtTime(r.predicted)}</b></span>
        ${r.open ? '' : `<span>Gap <b class="${gapCls}">${F.fmtGap(r.gap)}</b></span>`}
        ${r.pr ? `<span>Your best <b>${F.fmtTime(r.pr.time)}</b></span>` : ''}
        ${r.target ? `<span>Needs <b>${F.fmtPace(r.distance, r.target, u)}</b></span>` : ''}
        <a class="strava-link" href="https://www.strava.com/segments/${F.esc(r.id)}" target="_blank" rel="noopener">Strava ↗</a>
      </div>
    </li>`;
  }).join('');

  list.querySelectorAll('.seg').forEach((li) => {
    li.onclick = (e) => { if (!e.target.closest('a')) select(li.dataset.id, true, false); };
  });
  bindOnline();
  if (S.selected) map.highlight(S.selected, false);
}

function select(id, fly, scroll) {
  S.selected = S.selected === id && fly ? null : id;
  document.querySelectorAll('.seg').forEach((li) => li.classList.toggle('selected', li.dataset.id === S.selected));
  map.highlight(S.selected, fly && !!S.selected);
  if (scroll && S.selected) document.querySelector(`.seg[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

init();
