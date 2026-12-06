// Walk-forward backtest: for each past gameweek t, train ONLY on gameweeks before t, predict t,
// and compare to what actually happened. No injury news is used (we don't have historical flags),
// so live predictions should do somewhat better than this.
import { buildModel } from './model.js';
import { buildSquad, lineup } from './optimizer.js';
import { setGameweek, restorePrices } from './hist.js';
import { applyStack } from './stack.js';

function pearson(x, y) {
  const n = x.length; if (n < 3) return NaN;
  const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxy / Math.sqrt(sxx * syy);
}
function ranks(a) {
  const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]);
  const r = new Array(a.length);
  for (let i = 0; i < idx.length;) {
    let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1; for (let k = i; k <= j; k++) r[idx[k][1]] = avg; i = j + 1;
  }
  return r;
}
const spearman = (x, y) => pearson(ranks(x), ranks(y));
const mean = a => a.reduce((s, v) => s + v, 0) / (a.length || 1);

function metrics(pred, act) {
  const err = pred.map((p, i) => p - act[i]);
  const order = pred.map((p, i) => i).sort((i, j) => pred[j] - pred[i]);
  const top = k => mean(order.slice(0, k).map(i => act[i]));
  return {
    mae: mean(err.map(Math.abs)), rmse: Math.sqrt(mean(err.map(e => e * e))),
    r: pearson(pred, act), rho: spearman(pred, act), bias: mean(err), top20: top(20), top50: top(50),
  };
}

export async function runBacktest(D, { from, to, onProgress = () => {}, withTeams = true, params } = {}) {
  const finished = D.events.filter(e => e.finished).map(e => e.id);
  const last = to ?? Math.max(...finished);
  const first = from ?? Math.min(2, last);
  const rows = [];
  const all = { model: [[], []], form: [[], []], ppg: [[], []] };

  for (let t = first; t <= last; t++) {
    if (!D.actual[t]) continue;
    onProgress(`Backtesting GW${t}…`);
    await new Promise(r => setTimeout(r, 0));
    setGameweek(D, t); // prices as they were at that deadline, not today's
    const M = applyStack(buildModel(D, { cutoff: t, targets: [t], useAvailability: false, params }), D, { live: false });
    const ids = [], pm = [], pf = [], pp = [], act = [];
    for (const p of Object.values(D.players)) {
      const recs = (D.records[p.id] || []).filter(r => r.gw < t);
      const fi = recs.findIndex(r => r.min > 0);
      if (fi < 0) continue; // only players who had already appeared
      const since = recs.slice(fi).filter(r => r.team != null);
      const apps = recs.filter(r => r.min > 0);
      const last4 = since.slice(-4);
      ids.push(p.id);
      pm.push(M.pred[p.id].xp[t] || 0);
      pf.push(last4.length ? mean(last4.map(r => r.pts)) : 0);
      pp.push(apps.length ? apps.reduce((s, r) => s + r.pts, 0) / apps.length : 0);
      act.push(D.actual[t][p.id] ?? 0);
    }
    const row = { gw: t, n: ids.length, model: metrics(pm, act), form: metrics(pf, act), ppg: metrics(pp, act) };
    for (const [k, arr] of [['model', pm], ['form', pf], ['ppg', pp]]) { all[k][0].push(...arr); all[k][1].push(...act); }

    if (withTeams) {
      const pool = Object.values(D.players).map(p => ({ id: p.id, pos: p.pos, team: p.team, price: p.price, canSelect: true, v: [M.pred[p.id].xp[t] || 0] }));
      const res = buildSquad(pool, { budget: 100, weights: [1] });
      if (res) {
        const lu = lineup(res.squad, 0);
        const actOf = id => D.actual[t][id] ?? 0;
        row.team = {
          predicted: lu.total,
          actual: lu.xi.reduce((s, p) => s + actOf(p.id), 0) + actOf(lu.captain.id),
          avg: D.events.find(e => e.id === t)?.avg, high: D.events.find(e => e.id === t)?.high,
          captain: D.players[lu.captain.id].name, captainPts: actOf(lu.captain.id) * 2,
        };
      }
    }
    rows.push(row);
  }
  restorePrices(D);
  const overall = { model: metrics(...all.model), form: metrics(...all.form), ppg: metrics(...all.ppg) };
  return { rows, overall };
}
