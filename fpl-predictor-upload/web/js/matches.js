// Match outcome model: each side's goals ~ Poisson(expected goals from the team model), with a
// Dixon-Coles adjustment that corrects the low-score/draw cells (independent Poisson under-predicts draws).
import { buildModel } from './model.js';

// Draw adjustment: walk-forward log loss on 2026/27 kept improving to -0.2, but on ~100 matches;
// -0.13 sits between that and the long-run value typically found in published studies (~-0.1).
export const DC_RHO = -0.13;

const pois = (l, k) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };

export function matchProbs(lh, la, rho = DC_RHO, max = 10) {
  const m = [];
  let tot = 0;
  for (let h = 0; h <= max; h++) {
    m[h] = [];
    for (let a = 0; a <= max; a++) {
      let tau = 1;
      if (h === 0 && a === 0) tau = 1 - lh * la * rho;
      else if (h === 0 && a === 1) tau = 1 + lh * rho;
      else if (h === 1 && a === 0) tau = 1 + la * rho;
      else if (h === 1 && a === 1) tau = 1 - rho;
      const p = Math.max(0, pois(lh, h) * pois(la, a) * tau);
      m[h][a] = p; tot += p;
    }
  }
  let home = 0, draw = 0, away = 0, over25 = 0, btts = 0, csH = 0, csA = 0;
  const scores = [];
  for (let h = 0; h <= max; h++) for (let a = 0; a <= max; a++) {
    const p = m[h][a] / tot;
    if (h > a) home += p; else if (h === a) draw += p; else away += p;
    if (h + a > 2) over25 += p;
    if (h > 0 && a > 0) btts += p;
    if (a === 0) csH += p;
    if (h === 0) csA += p;
    scores.push({ h, a, p });
  }
  scores.sort((x, y) => y.p - x.p);
  return { home, draw, away, over25, btts, csH, csA, top: scores.slice(0, 5), lh, la };
}

// Walk-forward check of outcome predictions on finished matches (trained only on earlier GWs).
export function outcomeBacktest(D, { from = 4, rhos = [DC_RHO] } = {}) {
  const finished = D.fixtures.filter(f => f.done && f.event >= from && f.hs != null);
  const gws = [...new Set(finished.map(f => f.event))].sort((a, b) => a - b);
  const res = rhos.map(rho => ({ rho, n: 0, logloss: 0, brier: 0, favWins: 0, favN: 0, predDraw: 0, draws: 0 }));
  // base rates for a no-skill comparison (home/draw/away frequency)
  let bh = 0, bd = 0, ba = 0;
  for (const f of finished) { if (f.hs > f.as) bh++; else if (f.hs === f.as) bd++; else ba++; }
  const n = finished.length || 1;
  const base = [bh / n, bd / n, ba / n];
  let baseLL = 0;
  for (const t of gws) {
    const M = buildModel(D, { cutoff: t, targets: [] });
    for (const f of finished.filter(x => x.event === t)) {
      const lh = M.lamFx(f.id, f.h, f.a, true), la = M.lamFx(f.id, f.a, f.h, false);
      const outcome = f.hs > f.as ? 0 : f.hs === f.as ? 1 : 2;
      baseLL -= Math.log(base[outcome]);
      for (const r of res) {
        const p = matchProbs(lh, la, r.rho);
        const pv = [p.home, p.draw, p.away];
        r.n++;
        r.logloss -= Math.log(Math.max(1e-9, pv[outcome]));
        r.brier += pv.reduce((s, x, i) => s + (x - (i === outcome ? 1 : 0)) ** 2, 0);
        r.predDraw += p.draw; if (outcome === 1) r.draws++;
        // "favourite": the side the model gives the higher win chance, when it is above 45%
        const fav = p.home >= p.away ? 0 : 2;
        if (pv[fav] >= 0.45) { r.favN++; if (outcome === fav) r.favWins++; }
      }
    }
  }
  for (const r of res) { r.logloss /= r.n; r.brier /= r.n; r.predDraw /= r.n; r.drawRate = r.draws / r.n; }
  return { results: res, baseLogloss: baseLL / Math.max(1, res[0].n), matches: res[0].n, from: gws[0], to: gws[gws.length - 1] };
}
