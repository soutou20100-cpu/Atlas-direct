// ATLAS Direct — relevé serveur (GitHub Actions), observation pédagogique.
// 100 € fictifs, aucun compte financier, aucun ordre. Ne lit que des cotations publiques gratuites.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';

const Q = 15 * 60e3, DAY = 864e5, OBS_DAYS = 7, FRESH_S = 1800, TZ = 'Europe/Paris';
const SRC = {
  spot: 'https://xaus.com/api/v1/spot?compact=1',
  intra: s => `https://xaus.com/api/v1/intraday?symbol=${s}&hours=48`,
  gapi: s => `https://api.gold-api.com/price/${s}`,
};
const FILE = 'data/state.json';
const num = v => typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;

export function emptyState() { return { v: 1, obs: null, c: {}, runs: [], reports: [], bilan: null, btcIntra: null }; }

export function addPt(S, sym, t, p, org) {
  if (!(Number.isFinite(t) && Number.isFinite(p) && p > 0)) return false;
  const k = Math.floor(t / Q) * Q, b = S.c[k] || (S.c[k] = {}), x = b[sym];
  if (x && x.org === 'live' && org === 'src') return false;            // jamais écraser un relevé direct
  if (!x || (x.org === 'src' && org === 'live')) { b[sym] = { o: p, h: p, l: p, c: p, n: 1, t0: t, t1: t, org }; return true; }
  if (t === x.t0 || t === x.t1) return false;                          // même cotation déjà enregistrée
  if (t < x.t0) { x.o = p; x.t0 = t; } if (t > x.t1) { x.c = p; x.t1 = t; }
  x.h = Math.max(x.h, p); x.l = Math.min(x.l, p); x.n++; return true;
}

function parisParts(t) {
  const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(t)).forEach(x => p[x.type] = x.value);
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}
// fermeture hebdomadaire du marché de l'or (vendredi 17 h → dimanche 18 h, heure de New York)
export function goldClosed(t) {
  const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).forEach(x => p[x.type] = x.value);
  const h = +p.hour; return p.weekday === 'Sat' || (p.weekday === 'Fri' && h >= 17) || (p.weekday === 'Sun' && h < 18);
}
export function parisAt(y, m, d, h) { let g = Date.UTC(y, m - 1, d, h); for (let i = 0; i < 3; i++) { const p = parisParts(g); g -= Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Date.UTC(y, m - 1, d, h); } return g; }

// dernière cotation enregistrée au plus tard à t, dans la limite de `back` tranches de 15 min
export function closeAt(S, sym, t, back = 2) {
  for (let k = Math.floor((t - 1) / Q) * Q, i = 0; i < back; i++, k -= Q) { const b = S.c[k] && S.c[k][sym]; if (b && b.t1 <= t) return { p: b.c, t: b.t1, org: b.org }; }
  return null;
}
export const val = (k, px, bx, p0) => k === 'OR' ? 100 * px / p0.xau : k === 'BTC' ? 100 * bx / p0.btc : k === 'MIX' ? 50 * px / p0.xau + 50 * bx / p0.btc : 100;
const PF = ['OR', 'BTC', 'MIX', 'CASH'];

export function buildReports(S, now) {
  const o = S.obs; if (!o) return [];
  const out = [], p = parisParts(o.t0); let prev = null;
  for (let i = 0; i <= OBS_DAYS; i++) {
    const dd = new Date(Date.UTC(p.y, p.m - 1, p.d + i)), t = parisAt(dd.getUTCFullYear(), dd.getUTCMonth() + 1, dd.getUTCDate(), 19);
    if (t <= o.t0) continue; if (t > o.t0 + OBS_DAYS * DAY || t > now) break;
    let x = closeAt(S, 'xau', t); const b = closeAt(S, 'btc', t);
    if (!x && goldClosed(t)) { x = closeAt(S, 'xau', t, 4 * 96); if (x) x.closed = true; } // marché fermé : dernier cours avant la fermeture
    const r = { t, x, b, v: null };
    if (x && b) r.v = Object.fromEntries(PF.map(k => [k, val(k, x.p, b.p, o.p0)]));
    r.dx = x && prev && prev.x ? x.p / prev.x.p - 1 : null; r.db = b && prev && prev.b ? b.p / prev.b.p - 1 : null;
    out.push(r); prev = r;
  }
  return out;
}

function mdd(v) { let pk = -Infinity, m = 0; for (const x of v) { if (!Number.isFinite(x)) continue; if (x > pk) pk = x; m = Math.max(m, (pk - x) / pk); } return m; }
export function buildBilan(S) {
  const o = S.obs, end = o.t0 + OBS_DAYS * DAY, x = closeAt(S, 'xau', end, 4 * 96), b = closeAt(S, 'btc', end, 4 * 96);
  const ks = []; for (let k = Math.floor(o.t0 / Q) * Q; k < end; k += Q) ks.push(k);
  const cov = s => ({ live: ks.filter(k => S.c[k]?.[s]?.org === 'live').length, src: ks.filter(k => S.c[k]?.[s]?.org === 'src').length, n: ks.length });
  const pv = k => ks.map(q => { const X = S.c[q]?.xau, B = S.c[q]?.btc; return X && B ? val(k, X.c, B.c, o.p0) : NaN; });
  const out = { at: end, x, b, cov: { xau: cov('xau'), btc: cov('btc') }, pf: {} };
  PF.forEach(k => { const v = pv(k).filter(Number.isFinite); out.pf[k] = { fin: x && b ? val(k, x.p, b.p, o.p0) : null, mdd: mdd(pv(k)), lo: v.length ? Math.min(...v) : null, hi: v.length ? Math.max(...v) : null }; });
  return out;
}

async function getJ(u, fetchImpl) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
  try { const r = await fetchImpl(u, { signal: ctl.signal, headers: { 'user-agent': 'atlas-direct-observation (pedagogique)' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(to); }
}

export async function step(S, now, fetchImpl = fetch) {
  const run = { at: now, xau: null, btc: null, g2: {}, err: [] };
  try {
    const j = await getJ(SRC.spot, fetchImpl), p = num(j.spot_usd_oz ?? j.xau?.price), ta = Date.parse(j.price_as_of || j.data_state?.as_of), tb = Date.parse(j.updated_at), b = num(j.btc_usd);
    const stale = !!j.stale || (j.data_state && j.data_state.status !== 'fresh');
    if (Number.isFinite(p) && p > 0 && Number.isFinite(ta)) run.xau = { p, t: ta, stale, src: 'xaus.com' };
    // le drapeau « stale » de xaus.com concerne son prix de l'or ; dans ce cas le bitcoin est pris chez gold-api.com (heure explicite)
    if (Number.isFinite(b) && b > 0 && Number.isFinite(tb) && !j.stale) run.btc = { p: b, t: tb, stale: false, src: 'xaus.com' };
  } catch (e) { run.err.push('xaus.com : ' + (e.name === 'AbortError' ? 'délai dépassé' : e.message)); }
  for (const s of ['XAU', 'BTC']) {
    try { const j = await getJ(SRC.gapi(s), fetchImpl), p = num(j.price), t = Date.parse(j.updatedAt); if (Number.isFinite(p) && p > 0 && Number.isFinite(t)) run.g2[s] = { p, t, src: 'gold-api.com' }; }
    catch (e) { run.err.push('gold-api.com ' + s + ' : ' + (e.name === 'AbortError' ? 'délai dépassé' : e.message)); }
  }
  if (!run.xau && run.g2.XAU) run.xau = { ...run.g2.XAU, backup: true };
  if (!run.btc && run.g2.BTC) run.btc = { ...run.g2.BTC, backup: true };
  const fresh = q => q && !q.stale && (now - q.t) / 1e3 <= FRESH_S;

  // démarrage : uniquement avec deux cotations fraîches
  if (!S.obs && fresh(run.xau) && fresh(run.btc))
    S.obs = { t0: now, p0: { xau: run.xau.p, xt: run.xau.t, xs: run.xau.src, btc: run.btc.p, bt: run.btc.t, bs: run.btc.src } };

  const end = S.obs ? S.obs.t0 + OBS_DAYS * DAY : Infinity;
  if (fresh(run.xau) && run.xau.t <= end) addPt(S, 'xau', run.xau.t, run.xau.p, 'live');
  if (fresh(run.btc) && run.btc.t <= end) addPt(S, 'btc', run.btc.t, run.btc.p, 'live');

  // rattrapage : points de 5 min enregistrés par la source, marqués « récupérés »
  if (S.obs && !S.bilan) for (const s of ['xau', 'btc']) {
    if (s === 'btc' && S.btcIntra === false) continue;
    try {
      const j = await getJ(SRC.intra(s), fetchImpl);
      if (!j || String(j.symbol).toLowerCase() !== s || !Array.isArray(j.points)) { if (s === 'btc') S.btcIntra = false; continue; }
      if (s === 'btc') S.btcIntra = true;
      for (const pt of j.points) { const t = num(pt.t) * 1e3; if (t >= S.obs.t0 - Q && t <= end && !(s === 'xau' && goldClosed(t))) addPt(S, s, t, num(pt.p), 'src'); }
    } catch (e) { if (s === 'btc' && /HTTP 4/.test(e.message)) S.btcIntra = false; }
  }

  S.reports = buildReports(S, Math.min(now, end));
  if (S.obs && now >= end && !S.bilan) S.bilan = buildBilan(S);
  S.last = run; S.runs.unshift({ at: now, x: run.xau ? Math.round((now - run.xau.t) / 1e3) : null, b: run.btc ? Math.round((now - run.btc.t) / 1e3) : null, err: run.err.slice(0, 3) });
  S.runs = S.runs.slice(0, 900);
  // ne garder que l'observation (+1 jour avant) pour limiter la taille
  const lim = S.obs ? S.obs.t0 - DAY : now - 2 * DAY; for (const k in S.c) if (+k < lim) delete S.c[k];
  S.updated = now;
  return S;
}

export function toCsv(S) {
  const L = ['debut_tranche_utc;actif;ouverture;haut;bas;cloture;nb_releves;origine'];
  Object.keys(S.c).map(Number).sort((a, b) => a - b).forEach(k => ['xau', 'btc'].forEach(s => { const b = S.c[k][s]; if (b) L.push([new Date(k).toISOString(), s, b.o, b.h, b.l, b.c, b.n, b.org === 'live' ? 'releve_serveur' : 'recupere_source'].join(';')); }));
  return L.join('\n') + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync('data', { recursive: true });
  let S = emptyState();
  if (process.env.RESTART !== 'true' && existsSync(FILE)) { try { const s = JSON.parse(readFileSync(FILE, 'utf8')); if (s && s.v === 1) S = s; } catch {} }
  await step(S, Date.now());
  writeFileSync(FILE, JSON.stringify(S));
  writeFileSync('data/cotations.csv', toCsv(S));
  const r = S.runs[0];
  console.log(`Relevé ${new Date(r.at).toISOString()} · or ${S.last.xau ? S.last.xau.p : '—'} (${r.x ?? '—'} s) · bitcoin ${S.last.btc ? S.last.btc.p : '—'} (${r.b ?? '—'} s)${r.err.length ? ' · ' + r.err.join(' ; ') : ''}`);
  if (!S.last.xau && !S.last.btc) process.exitCode = 0; // un échec n'arrête pas l'observation
}
