export const M_PER_MI = 1609.344;
export const FT_PER_M = 3.28084;
const pad = (n) => String(n).padStart(2, '0');

export function fmtTime(s) {
  if (s == null || !Number.isFinite(s)) return '–';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** "5:23" / "1:02:03" / "83" → seconds; '' → null; invalid → NaN */
export function parseTime(str) {
  const t = String(str ?? '').trim();
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN;
  return t.split(':').map(Number).reduce((a, p) => a * 60 + p, 0);
}

export function fmtGap(s) {
  if (s == null) return '–';
  const sign = s < 0 ? '−' : '+';
  const a = Math.abs(Math.round(s));
  return a >= 60 ? `${sign}${fmtTime(a)}` : `${sign}${a}s`;
}

export function fmtDist(m, units) {
  if (m == null) return '–';
  if (units === 'imperial') {
    const mi = m / M_PER_MI;
    return mi < 0.1 ? `${Math.round(m * FT_PER_M)} ft` : `${mi.toFixed(mi < 10 ? 2 : 1)} mi`;
  }
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
}

export const fmtElev = (m, units) => (m == null ? '–' : units === 'imperial' ? `${Math.round(m * FT_PER_M)} ft` : `${Math.round(m)} m`);

export function fmtPace(m, s, units) {
  if (!m || !s) return '–';
  const per = units === 'imperial' ? M_PER_MI : 1000;
  return `${fmtTime((s / m) * per)} /${units === 'imperial' ? 'mi' : 'km'}`;
}

export const fmtRadius = (m, units) => (units === 'imperial' ? `${(m / M_PER_MI).toFixed(2)} mi` : `${(m / 1000).toFixed(2)} km`);

export const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Distance in the user's units ↔ metres, for filter inputs. */
export const toUserDist = (m, units) => (units === 'imperial' ? m / M_PER_MI : m / 1000);
export const fromUserDist = (v, units) => (units === 'imperial' ? v * M_PER_MI : v * 1000);
