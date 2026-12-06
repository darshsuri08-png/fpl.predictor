// Research harness (not used by the app's pages): walk-forward predictions over whole seasons,
// accuracy metrics, parameter search and training of the learned layer. Run from the browser console:
//   const R = await import('./js/research.js'); await R.loadAll(); ...
import { buildModel } from './model.js';
import { loadSeason, setGameweek, restorePrices, HIST_SEASONS } from './hist.js';
import { features, fitRidge, predict, prior } from './stack.js';

export const S = { seasons: {} };

export async function loadAll(list = HIST_SEASONS) {
  for (const s of list) if (!S.seasons[s]) S.seasons[s] = await loadSeason(s);
  return Object.fromEntries(Object.entries(S.seasons).map(([k, D]) => [k, { players: Object.keys(D.players).length, gws: Object.keys(D.actual).length, odds: D.oddsN }]));
}

// One row per player per gameweek, predicted using only earlier gameweeks.
export async function collect(D, { from = 2, to, params, every = 1 } = {}) {
  const gws = Object.keys(D.actual).map(Number).filter(g => D.events.find(e => e.id === g && e.finished));
  const last = to ?? Math.max(...gws);
  const rows = [];
  for (let t = from; t <= last; t += every) {
    if (!D.actual[t]) continue;
    setGameweek(D, t);
    const M = buildModel(D, { cutoff: t, targets: [t], useAvailability: false, params });
    for (const p of Object.values(D.players)) {
      if (p.canSelect === false) continue;
      let appeared = false, played = false;
      for (const r of D.records[p.id] || []) { if (r.gw < t && r.min > 0) appeared = true; if (r.gw === t && r.min > 0) played = true; }
      if (!appeared) continue;
      const pr = M.pred[p.id], d = pr.detail[t];
      const tx = D.tx && D.tx[t] && D.tx[t][p.id];
      rows.push({ gw: t, id: p.id, pos: p.pos, xp: pr.xp[t] || 0, act: D.actual[t][p.id] ?? 0, played, f: features(d, pr.xp[t] || 0, tx, p) });
    }
    await new Promise(r => setTimeout(r, 0));
  }
  restorePrices(D);
  return rows;
}

const mean = a => a.reduce((s, v) => s + v, 0) / (a.length || 1);
function ranks(a) {
  const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), r = new Array(a.length);
  for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1; i = j + 1; }
  return r;
}
function pearson(x, y) {
  const n = x.length, mx = mean(x), my = mean(y); let a = 0, b = 0, c = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; a += dx * dy; b += dx * dx; c += dy * dy; }
  return a / Math.sqrt(b * c);
}

// Metrics in the same terms as the app: within-2 and pair-order are over players who played.
export function evaluate(rows, pred = r => r.xp) {
  const byGw = {};
  for (const r of rows) (byGw[r.gw] ||= []).push(r);
  let n = 0, ae = 0, np = 0, aep = 0, w2 = 0, conc = 0, pairs = 0;
  const rho = [], top20 = [];
  for (const g of Object.values(byGw)) {
    const P = g.map(pred), A = g.map(r => r.act);
    for (let i = 0; i < g.length; i++) {
      const e = Math.abs(P[i] - A[i]); n++; ae += e;
      if (g[i].played) { np++; aep += e; if (e <= 2) w2++; }
    }
    const pl = g.map((r, i) => i).filter(i => g[i].played);
    for (let x = 0; x < pl.length; x++) for (let y = x + 1; y < pl.length; y++) {
      const i = pl[x], j = pl[y]; if (A[i] === A[j]) continue;
      pairs++; const s = (P[i] - P[j]) * (A[i] - A[j]); if (s > 0) conc++; else if (s === 0) conc += 0.5;
    }
    rho.push(pearson(ranks(P), ranks(A)));
    const order = P.map((v, i) => i).sort((i, j) => P[j] - P[i]);
    top20.push(mean(order.slice(0, 20).map(i => A[i])));
  }
  const f = (x, d = 3) => +x.toFixed(d);
  return { n, mae: f(ae / n), maePlayed: f(aep / np), within2: f(100 * w2 / np, 1), pairOrder: f(100 * conc / pairs, 1), rho: f(mean(rho)), top20: f(mean(top20), 2) };
}

// Train the learned layer on a set of rows, one weight vector per position.
export function train(rows, lambda = 0.05) {
  const W = {};
  for (const pos of [1, 2, 3, 4]) {
    const rs = rows.filter(r => r.pos === pos && r.f);
    W[pos] = rs.length > 200 ? fitRidge(rs.map(r => r.f), rs.map(r => r.act), lambda).map(v => +v.toFixed(4)) : prior();
  }
  return W;
}
export const stackPred = W => r => (r.f ? predict(W, r.pos, r.f) : r.xp);

// Background runner: start a long job and poll S.job from the console.
export function run(fn) {
  S.job = { running: true, log: [], result: null, error: null, t0: Date.now() };
  const log = m => { S.job.log.push(`${((Date.now() - S.job.t0) / 1000).toFixed(0)}s ${m}`); };
  fn(log).then(r => { S.job.result = r; }).catch(e => { S.job.error = String(e && e.stack || e); }).finally(() => { S.job.running = false; });
  return 'started';
}
