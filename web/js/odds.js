// Bookmaker odds from football-data.co.uk (free, no key). Each match's 1X2 and over/under 2.5 odds are
// turned into the expected goals for each side that best reproduce those prices (Poisson with the
// same low-score correction the Fixtures tab uses). The model blends these with its own team ratings.
import { DC_RHO } from './matches.js';

export function parseCSV(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return [];
  const split = l => {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (q) { if (c === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map(l => { const v = split(l), o = {}; head.forEach((h, i) => { o[h] = v[i]; }); return o; });
}

// football-data.co.uk name -> FPL name (only the ones that differ)
const FD_NAME = { 'Man United': 'Man Utd', 'Sheffield United': 'Sheffield Utd', 'Tottenham': 'Spurs', "Nott'm Forest": "Nott'm Forest" };
export const fdToFpl = n => FD_NAME[n] || n;

const num = v => (v == null || v === '' ? NaN : +v);

// Margin-free probabilities from a row: prefer the market average, then Bet365, then the best price.
function rowProbs(r) {
  const pick = (...sets) => {
    for (const s of sets) { const v = s.map(k => num(r[k])); if (v.every(x => x > 1)) return v; }
    return null;
  };
  const x = pick(['AvgH', 'AvgD', 'AvgA'], ['B365H', 'B365D', 'B365A'], ['PSH', 'PSD', 'PSA'], ['MaxH', 'MaxD', 'MaxA']);
  if (!x) return null;
  const inv = x.map(v => 1 / v), s = inv[0] + inv[1] + inv[2];
  const ou = pick(['Avg>2.5', 'Avg<2.5'], ['B365>2.5', 'B365<2.5'], ['P>2.5', 'P<2.5'], ['Max>2.5', 'Max<2.5']);
  const over = ou ? (1 / ou[0]) / (1 / ou[0] + 1 / ou[1]) : null;
  return { h: inv[0] / s, d: inv[1] / s, a: inv[2] / s, over };
}

// Find (lh, la) whose score distribution matches the market's home/draw/away (and over 2.5 if given).
function quickProbs(lh, la, rho = DC_RHO, max = 10) {
  const ph = [Math.exp(-lh)], pa = [Math.exp(-la)];
  for (let k = 1; k <= max; k++) { ph[k] = ph[k - 1] * lh / k; pa[k] = pa[k - 1] * la / k; }
  let home = 0, draw = 0, away = 0, over25 = 0, tot = 0;
  for (let h = 0; h <= max; h++) for (let a = 0; a <= max; a++) {
    let tau = 1;
    if (h === 0 && a === 0) tau = 1 - lh * la * rho;
    else if (h === 0 && a === 1) tau = 1 + lh * rho;
    else if (h === 1 && a === 0) tau = 1 + la * rho;
    else if (h === 1 && a === 1) tau = 1 - rho;
    const p = Math.max(0, ph[h] * pa[a] * tau);
    tot += p;
    if (h > a) home += p; else if (h === a) draw += p; else away += p;
    if (h + a > 2) over25 += p;
  }
  return { home: home / tot, draw: draw / tot, away: away / tot, over25: over25 / tot };
}

export function impliedLambdas(pr) {
  const loss = (lh, la) => {
    const m = quickProbs(lh, la);
    let e = (m.home - pr.h) ** 2 + (m.draw - pr.d) ** 2 + (m.away - pr.a) ** 2;
    if (pr.over != null) e += (m.over25 - pr.over) ** 2;
    return e;
  };
  let lh = 1.45, la = 1.2, best = loss(lh, la), step = 0.4;
  while (step > 0.004) {
    let moved = false;
    for (const [dh, da] of [[step, 0], [-step, 0], [0, step], [0, -step], [step, -step], [-step, step], [step, step], [-step, -step]]) {
      const h = lh + dh, a = la + da;
      if (h < 0.05 || a < 0.05 || h > 6 || a > 6) continue;
      const e = loss(h, a);
      if (e < best) { best = e; lh = h; la = a; moved = true; }
    }
    if (!moved) step /= 2;
  }
  return { lh, la, err: best };
}

// Attach odds-implied expected goals to D.fixtures as D.oddsLam[fixtureId] = {lh, la}.
// Each home/away pairing happens once a season, so matching on the two teams is enough.
export function attachOdds(D, rows) {
  const byName = {};
  for (const t of Object.values(D.teams)) byName[t.name] = t.id;
  // FPL sometimes uses the full name ("Hull City", "Ipswich Town") where the odds site doesn't
  const teamId = n => { const b = fdToFpl(n); for (const c of [b, b + ' City', b + ' Town', b + ' United']) if (byName[c]) return byName[c]; return null; };
  const fxByPair = {};
  for (const f of D.fixtures) fxByPair[f.h + ':' + f.a] = f;
  D.oddsLam = D.oddsLam || {};
  let n = 0;
  for (const r of rows) {
    if (r.Div && r.Div !== 'E0') continue;
    const h = teamId(r.HomeTeam), a = teamId(r.AwayTeam);
    if (!h || !a) continue;
    const f = fxByPair[h + ':' + a];
    if (!f) continue;
    const pr = rowProbs(r);
    if (!pr) continue;
    D.oddsLam[f.id] = impliedLambdas(pr);
    n++;
  }
  return n;
}

// Live: this season's results file plus the upcoming fixtures list, through the local server.
export async function loadOdds(D, seasonCode) {
  const get = async url => { const r = await fetch(url); if (!r.ok) throw new Error(`odds ${r.status}`); return parseCSV(await r.text()); };
  let n = 0;
  try { n += attachOdds(D, await get(`odds/E0_${seasonCode}.csv`)); } catch { /* past odds are optional */ }
  try { n += attachOdds(D, await get('odds/fixtures.csv')); D.hasOdds = true; } catch (e) { D.hasOdds = false; D.oddsError = e.message; }
  return n;
}

// "2026/27" season code for football-data.co.uk, from the first fixture's kickoff date.
export function seasonCode(D) {
  const ks = D.fixtures.map(f => f.kickoff).filter(Boolean).sort();
  const y = ks.length ? new Date(ks[0]).getUTCFullYear() : new Date().getUTCFullYear();
  return String(y % 100).padStart(2, '0') + String((y + 1) % 100).padStart(2, '0');
}
