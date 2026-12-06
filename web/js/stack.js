// Learned correction layer, trained on past seasons. research.js tried a full ridge regression that
// re-weights every part of the prediction (appearance, goals, assists, clean sheet, ...) and adds this
// week's transfers in/out and penalty/set-piece duty. Tested on 2026/27, only the "being sold" signal
// helped; the rest is kept here for research, and the app uses txFactor/applyStack below.
import { STACK_WEIGHTS } from './stack-weights.js';

export const FEATS = ['app', 'goals', 'assists', 'cs', 'gc', 'saves', 'dc', 'bonus', 'cards', 'txOut', 'txIn', 'pen', 'setPiece'];
export const N_BASE = 9;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Net transfers this week relative to ownership: -1 = being sold off heavily, +1 = being bought heavily.
export function txSignal(tx) {
  if (!tx) return 0;
  const r = tx.bal / (tx.sel + 20000);
  return clamp(Math.sign(r) * Math.log1p(Math.abs(r) * 10) / Math.log(11), -1, 1);
}

export function features(d, xp, tx, p) {
  if (!d) return null;
  const s = txSignal(tx), m90 = (d.mins || 0) / 90;
  return [d.app, d.goals, d.assists, d.cs, d.gc, d.saves, d.dc, d.bonus, d.cards,
    xp * Math.min(0, s), xp * Math.max(0, s),
    p.penOrder === 1 ? m90 : 0, (p.cornerOrder === 1 || p.fkOrder === 1) ? m90 : 0];
}

export function prior() { return FEATS.map((_, i) => (i < N_BASE ? 1 : 0)); }

export function predict(W, pos, f) {
  if (!f || !W || !W[pos]) return null;
  let s = 0;
  for (let i = 0; i < f.length; i++) s += W[pos][i] * f[i];
  return Math.max(0, s);
}

// Ridge regression pulled toward the prior: minimise |y - Xw|^2 + lambda * n * |w - w0|^2
export function fitRidge(X, y, lambda, w0 = prior()) {
  const k = w0.length, n = X.length;
  const A = Array.from({ length: k }, () => new Array(k).fill(0)), b = new Array(k).fill(0);
  for (let r = 0; r < n; r++) {
    const x = X[r];
    for (let i = 0; i < k; i++) { b[i] += x[i] * y[r]; for (let j = i; j < k; j++) A[i][j] += x[i] * x[j]; }
  }
  for (let i = 0; i < k; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i];
  // scale the penalty by each feature's spread so rarely-non-zero features aren't over-penalised
  for (let i = 0; i < k; i++) { const pen = lambda * Math.max(A[i][i], 1e-6); A[i][i] += pen; b[i] += pen * w0[i]; }
  return solve(A, b);
}

function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

// What survived testing: the model's own parts are left as they are, and a player who is being sold
// by a large share of his owners this week has his prediction cut (often a knock or a lost place the
// official flags haven't caught yet). Factor for one player: 1 + weight[pos] * signal (signal < 0 only).
export function txFactor(tx, pos, W = STACK_WEIGHTS) {
  if (!W || !W.txOut || !tx) return 1;
  const s = txSignal(tx);
  return s < 0 ? Math.max(0, 1 + W.txOut[pos] * s) : 1;
}

// Apply to a model run in place. Players with an official injury flag already have their chances cut
// by the flag, so (live) the transfer signal is only used for unflagged players.
const PARTS = ['app', 'goals', 'assists', 'cs', 'gc', 'saves', 'dc', 'bonus', 'cards', 'mins', 'xg', 'xa'];
export function applyStack(M, D, { live = true, W = STACK_WEIGHTS } = {}) {
  if (!W || !D.tx) return M;
  for (const p of Object.values(D.players)) {
    const pr = M.pred[p.id]; if (!pr) continue;
    if (live && (p.status !== 'a' || (p.chance != null && p.chance < 100))) continue;
    for (const gw of M.targets) {
      const tx = D.tx[gw] && D.tx[gw][p.id];
      const k = txFactor(tx, p.pos, W);
      if (k >= 0.999) continue;
      const d = pr.detail[gw];
      d.txCut = pr.xp[gw] * (1 - k);
      d.txSignal = txSignal(tx);
      pr.xp[gw] *= k;
      for (const key of PARTS) d[key] *= k;
      for (const fx of d.fixtures || []) { fx.xp *= k; fx.xg *= k; fx.xa *= k; fx.mins *= k; }
    }
  }
  return M;
}
