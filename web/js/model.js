// Expected-points model.
//
// 1. Team strength: attack/defence ratings fitted to every finished match, using a blend of
//    expected goals (xG) and actual goals, weighted toward recent games and shrunk toward average.
// 2. Player rates: per-90 xG, xA, bonus, saves, cards and defensive-contribution hit-rate, weighted to
//    recent games and shrunk toward a position/price prior (so small samples don't run wild).
// 3. Minutes: probability of playing / playing 60+ from recent team matches, times availability
//    from the official injury/suspension flags.
// 4. Each fixture is scored with the official FPL scoring rules (read live from the API), adjusting
//    attack for opponent defence, clean sheets / goals conceded / saves via Poisson on the opponent's
//    expected goals. Double gameweeks sum both fixtures; blanks score 0.

export const POS_NAME = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };
const DC_THRESHOLD = { 1: Infinity, 2: 10, 3: 12, 4: 12 };
const DEFAULT_SCORING = {
  goals_scored: { GKP: 10, DEF: 6, MID: 5, FWD: 4 }, assists: 3,
  clean_sheets: { GKP: 4, DEF: 4, MID: 1, FWD: 0 }, goals_conceded: { GKP: -1, DEF: -1, MID: 0, FWD: 0 },
  saves: 1, yellow_cards: -1, defensive_contribution: { GKP: 0, DEF: 2, MID: 2, FWD: 2 },
};

export const PARAMS = {
  xgBlend: 0.7,        // weight on xG (vs actual goals) when rating teams
  teamHalfLife: 12,    // GWs
  teamPrior: 3,        // pseudo-matches of "average" per team
  rateHalfLife: 8,     // GWs, for player per-90 rates
  ratePrior: 4,        // 90s of prior for xG/xA
  minsHalfLife: 0.8,   // matches, for minutes model (tuned on 2023/24-2025/26, confirmed on 2026/27)
  minsWindow: 8,       // most recent team matches considered
  useHistory: true,    // use the player's previous 5 PL seasons as prior evidence
  histWeight: 0.1,     // one past-season 90 counts as this fraction of a current-season 90 (price already encodes most of it)
  histDecay: 0.6,      // each older season counts this much less
  histCap: 12,         // max 90s of evidence history can contribute (current season takes over)
  dcDispersion: 1.0,   // variance/mean of per-match defensive actions (1 = Poisson; best fit to 2026/27 data)
  totalAlpha: 0.4,     // 1 = raw; <1 shrinks extreme match goal totals toward the league average (backtested)
  teamHist: 0.5,       // 0..1 strength of the previous-season team prior (0 = off)
  minsHist: 1,         // pseudo-matches of last season's minutes share added to the minutes model
  minsHistFade: 4,     // ...fading as this season's matches accumulate
  minsHistNoApp: 0.35, // for players yet to play this season: fraction of last season's minutes share
  // Penalty / set-piece taker boosts: tested on 3 past seasons and 2026/27 with no measurable gain
  // (a taker's xG and xA already include his penalties and set pieces), so they are off.
  penXg: 0,            // extra xG per 90 in the starting estimate for a club's first-choice penalty taker
  cornerXa: 0,         // extra xA per 90 in the starting estimate for the first-choice corner/free-kick taker
  oddsWeight: 0.5,     // 0..1 weight on bookmaker-implied expected goals for a match (when odds are known)
};

function lgamma(x) {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, t = x + 5.5; t -= (x + 0.5) * Math.log(t);
  let s = 1.000000000190015;
  for (const c of g) s += c / ++y;
  return -t + Math.log(2.5066282746310005 * s / x);
}
// P(X >= thr) where X ~ negative binomial with given mean and variance = mean * disp
function nbTail(mean, thr, disp) {
  if (mean <= 0) return 0;
  if (disp <= 1.0001) { let p = Math.exp(-mean), c = 0; for (let k = 0; k < thr; k++) { c += p; p *= mean / (k + 1); } return 1 - c; }
  const r = mean / (disp - 1), q = r / (r + mean);
  let c = 0;
  for (let k = 0; k < thr; k++) c += Math.exp(lgamma(k + r) - lgamma(r) - lgamma(k + 1) + r * Math.log(q) + k * Math.log(1 - q));
  return Math.max(0, 1 - c);
}

// Previous-season evidence as down-weighted pseudo-observations: {field: [sum, n90]}
function historyEvidence(p, prm) {
  const ev = { xg: [0, 0], xa: [0, 0], bonus: [0, 0], yc: [0, 0], sv: [0, 0], dcHit: [0, 0] };
  if (!prm.useHistory || !p.past || !p.past.length) return ev;
  const latest = Math.max(...p.past.map(s => s.startYear));
  for (const s of p.past) {
    if (!s.min) continue;
    const w = prm.histWeight * Math.pow(prm.histDecay, latest - s.startYear);
    const n90 = s.min / 90;
    if (s.hasXG) { ev.xg[0] += w * s.xg; ev.xg[1] += w * n90; ev.xa[0] += w * s.xa; ev.xa[1] += w * n90; }
    else { ev.xg[0] += 0.5 * w * s.g; ev.xg[1] += 0.5 * w * n90; ev.xa[0] += 0.5 * w * s.a / 1.15; ev.xa[1] += 0.5 * w * n90; }
    ev.bonus[0] += w * s.bonus; ev.bonus[1] += w * n90;
    ev.yc[0] += w * s.yc; ev.yc[1] += w * n90;
    ev.sv[0] += w * s.sv; ev.sv[1] += w * n90;
    if (s.hasDC && s.min >= 450) {
      const thr = DC_THRESHOLD[p.pos];
      if (thr !== Infinity) {
        const hit = nbTail(s.dc / n90, thr, prm.dcDispersion);
        ev.dcHit[0] += w * n90 * hit; ev.dcHit[1] += w * n90;
      }
    }
  }
  for (const k in ev) {
    if (ev[k][1] > prm.histCap) { const f = prm.histCap / ev[k][1]; ev[k][0] *= f; ev[k][1] *= f; }
  }
  return ev;
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function expFloorDiv(lambda, k) {
  // E[floor(X/k)] for X ~ Poisson(lambda)
  let p = Math.exp(-lambda), s = 0;
  for (let n = 1; n <= 40; n++) { p *= lambda / n; s += Math.floor(n / k) * p; }
  return s;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseNewsDate(news, ref) {
  const m = /(?:expected back|until)\s+(\d{1,2})\s+([A-Za-z]{3})/i.exec(news || '');
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  if (mon == null) return null;
  const refD = new Date(ref);
  let d = new Date(Date.UTC(refD.getUTCFullYear(), mon, +m[1]));
  if (d - refD < -120 * 864e5) d = new Date(Date.UTC(refD.getUTCFullYear() + 1, mon, +m[1]));
  return d;
}

// Probability the player is available for a fixture kicking off at `when`, `k` gameweeks after the next one.
export function availability(p, k, when, now = Date.now()) {
  if (!p.canSelect || p.status === 'u' || p.status === 'n') return 0;
  if (p.status === 'a' && (p.chance == null || p.chance >= 100)) return 1;
  const c = p.chance == null ? (p.status === 'd' ? 0.5 : p.status === 'a' ? 1 : 0) : p.chance / 100;
  const back = parseNewsDate(p.news, now);
  if (back && back.getTime() < now - 864e5) {
    // the return date has passed but the flag hasn't been cleared: genuinely uncertain
    return k === 0 ? Math.max(c, 0.25) : c + (1 - c) * (1 - Math.pow(0.5, k + 1));
  }
  // FPL's "chance of playing next round" already accounts for the next fixture
  if (k === 0) return c;
  if (back && when) {
    const day = new Date(when); day.setUTCHours(0, 0, 0, 0);
    if (day.getTime() >= back.getTime()) return p.status === 's' ? 1 : Math.max(c, 0.8);
    return c;
  }
  if (k === 0) return c;
  if (p.status === 's') return 1;
  if (p.status === 'd' || p.status === 'a') return c + (1 - c) * (1 - Math.pow(0.4, k));
  return c + (1 - c) * (1 - Math.pow(0.75, k)); // injured, no return date
}

// Team strength prior from the CURRENT squad's previous-season output (captures transfers and
// promoted sides, whose players mostly have no PL minutes). Softened by `strength` (0..1).
function teamHistoryPrior(D, teamIds, strength) {
  const att = {}, defN = {}, defD = {};
  teamIds.forEach(t => { att[t] = 0; defN[t] = 0; defD[t] = 0; });
  for (const p of Object.values(D.players)) {
    const s = p.past && p.past[p.past.length - 1];
    if (!s || s.startYear < 2022 || !s.min) continue;
    att[p.team] += s.xg + 0.3 * s.xa;
    if (p.pos <= 2 && s.min >= 900) { defN[p.team] += s.xgc; defD[p.team] += s.min / 90; }
  }
  const vals = teamIds.map(t => att[t]);
  const meanAtt = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (!(meanAtt > 0)) return null; // no previous-season data at all
  const leagueXgc = teamIds.reduce((s, t) => s + defN[t], 0) / Math.max(1, teamIds.reduce((s, t) => s + defD[t], 0));
  const A = {}, Dd = {};
  for (const t of teamIds) {
    const a = clamp(att[t] / meanAtt, 0.4, 2.2);
    // little PL defensive history (promoted sides) -> assume weaker than average
    const d = defD[t] > 20 ? clamp((defN[t] / defD[t]) / leagueXgc, 0.6, 1.6) : 1.25;
    A[t] = Math.pow(a, strength); Dd[t] = Math.pow(d, strength);
  }
  return { A, D: Dd };
}

export function buildModel(D, opt = {}) {
  const cutoff = opt.cutoff ?? Infinity;            // train only on gameweeks < cutoff
  const useAvail = opt.useAvailability ?? true;
  const targets = opt.targets || [];
  const prm = { ...PARAMS, ...(opt.params || {}) };
  const sc = D.scoring || DEFAULT_SCORING;
  const P = D.players;

  // ---- training records ----
  const recsBy = {};
  let L = 0;
  for (const [pid, arr] of Object.entries(D.records)) {
    const a = arr.filter(r => r.gw < cutoff);
    if (a.length) { recsBy[pid] = a; for (const r of a) if (r.gw > L) L = r.gw; }
  }
  const W = (gw, hl) => Math.pow(0.5, (L - gw) / hl);

  // ---- team ratings ----
  const teamIds = Object.keys(D.teams).map(Number);
  const BL = prm.xgBlend;
  const matches = D.fixtures
    .filter(f => f.done && f.event && f.event < cutoff && D.teamMatch[f.id] && f.hs != null)
    .map(f => {
      const tm = D.teamMatch[f.id];
      return { h: f.h, a: f.a, sh: BL * tm.xgH + (1 - BL) * f.hs, sa: BL * tm.xgA + (1 - BL) * f.as, w: W(f.event, prm.teamHalfLife) };
    });
  let sw = 0, sh = 0, sa = 0;
  for (const m of matches) { sw += m.w; sh += m.w * m.sh; sa += m.w * m.sa; }
  const mu = sw ? (sh + sa) / (2 * sw) : 1.35;
  const H = sw ? clamp(Math.sqrt(sh / Math.max(sa, 1e-9)), 1, 1.25) : 1.1;
  const A = {}, Df = {};
  teamIds.forEach(t => { A[t] = 1; Df[t] = 1; });
  const K = prm.teamPrior;
  const TP = prm.teamHist ? teamHistoryPrior(D, teamIds, prm.teamHist) : null;
  for (let it = 0; it < 60; it++) {
    const nA = {}, dA = {}, nD = {}, dD = {};
    teamIds.forEach(t => {
      dA[t] = dD[t] = K * mu;
      nA[t] = K * mu * (TP ? TP.A[t] : 1); nD[t] = K * mu * (TP ? TP.D[t] : 1);
    });
    for (const m of matches) {
      nA[m.h] += m.w * m.sh; dA[m.h] += m.w * mu * Df[m.a] * H;
      nA[m.a] += m.w * m.sa; dA[m.a] += m.w * mu * Df[m.h] / H;
      nD[m.h] += m.w * m.sa; dD[m.h] += m.w * mu * A[m.a] / H;
      nD[m.a] += m.w * m.sh; dD[m.a] += m.w * mu * A[m.h] * H;
    }
    let ga = 0, gd = 0;
    teamIds.forEach(t => { A[t] = nA[t] / dA[t]; Df[t] = nD[t] / dD[t]; ga += Math.log(A[t]); gd += Math.log(Df[t]); });
    ga = Math.exp(ga / teamIds.length); gd = Math.exp(gd / teamIds.length);
    teamIds.forEach(t => { A[t] /= ga; Df[t] /= gd; });
  }
  // Raw multiplicative rates overshoot when two extreme teams meet (e.g. two leaky defences), so the
  // match total is pulled toward the league average while keeping each side's share of it.
  const rawLam = (t, o, home) => mu * A[t] * Df[o] * (home ? H : 1 / H);
  const lam = (t, o, home) => {
    const a = rawLam(t, o, home), b = rawLam(o, t, !home);
    if (prm.totalAlpha === 1) return a;
    const T = a + b, avg = 2 * mu;
    return (a / T) * avg * Math.pow(T / avg, prm.totalAlpha);
  };
  // Same, for a specific fixture: blended with the bookmakers' implied expected goals when available.
  const oddsLam = D.oddsLam || {};
  const fixtureHome = {};
  for (const f of D.fixtures) fixtureHome[f.id] = f.h;
  const lamFx = (fid, t, o, home) => {
    const base = lam(t, o, home);
    const ol = prm.oddsWeight > 0 && fid != null ? oddsLam[fid] : null;
    if (!ol) return base;
    const ov = t === fixtureHome[fid] ? ol.lh : ol.la;
    return Math.exp((1 - prm.oddsWeight) * Math.log(base) + prm.oddsWeight * Math.log(ov));
  };

  // ---- league-wide calibration and position priors ----
  const agg = {};
  for (const pos of [1, 2, 3, 4]) agg[pos] = { min: 0, xg: 0, xa: 0, g: 0, a: 0, bonus: 0, yc: 0, sv: 0, dcHit: 0, n60: 0, priceMin: 0 };
  for (const [pid, recs] of Object.entries(recsBy)) {
    const p = P[pid]; if (!p) continue;
    const s = agg[p.pos];
    for (const r of recs) {
      if (r.min <= 0) continue;
      s.min += r.min; s.xg += r.xg; s.xa += r.xa; s.g += r.g; s.a += r.a; s.bonus += r.bonus; s.yc += r.yc; s.sv += r.sv;
      s.priceMin += p.price * r.min;
      if (r.min >= 60) { s.n60++; if (r.dc >= DC_THRESHOLD[p.pos]) s.dcHit++; }
    }
  }
  let tXg = 0, tG = 0, tXa = 0, tA = 0;
  for (const s of Object.values(agg)) { tXg += s.xg; tG += s.g; tXa += s.xa; tA += s.a; }
  const gF = tXg > 20 ? clamp(tG / tXg, 0.85, 1.2) : 1.0;
  const aF = tXa > 20 ? clamp(tA / tXa, 0.9, 1.5) : 1.15;
  const prior = {};
  const defaults = { 1: [0.0, 0.01, 0.12, 0.05, 2.8, 0], 2: [0.05, 0.05, 0.15, 0.12, 0, 0.3], 3: [0.13, 0.12, 0.2, 0.12, 0, 0.12], 4: [0.35, 0.1, 0.3, 0.1, 0, 0.05] };
  for (const pos of [1, 2, 3, 4]) {
    const s = agg[pos], n90 = s.min / 90, d = defaults[pos];
    const ok = n90 > 50;
    prior[pos] = {
      xg90: ok ? s.xg / n90 : d[0], xa90: ok ? s.xa / n90 : d[1], bonus90: ok ? s.bonus / n90 : d[2],
      yc90: ok ? s.yc / n90 : d[3], sv90: ok ? s.sv / n90 : d[4], dc: s.n60 > 30 ? s.dcHit / s.n60 : d[5],
      price: s.min > 0 ? s.priceMin / s.min : { 1: 4.8, 2: 5, 3: 6.5, 4: 7 }[pos],
    };
  }
  const avgCS = Math.exp(-mu);

  // ---- per-player rates & minutes ----
  const rateOf = (recs, field, pri, k, hl, ev) => {
    let n = k * pri + (ev ? ev[0] : 0), d = k + (ev ? ev[1] : 0);
    for (const r of recs) if (r.min > 0) { const w = W(r.gw, hl); n += w * r[field]; d += w * r.min / 90; }
    return n / d;
  };

  const out = {};
  const deadlineOf = {};
  for (const e of D.events) deadlineOf[e.id] = e.deadline;
  const firstTarget = targets.length ? Math.min(...targets) : D.nextGW;
  const fixturesBy = {};
  for (const f of D.fixtures) {
    if (!f.event || !targets.includes(f.event)) continue;
    const when = f.kickoff || deadlineOf[f.event];
    (fixturesBy[f.h + ':' + f.event] ||= []).push({ opp: f.a, home: true, fid: f.id, when });
    (fixturesBy[f.a + ':' + f.event] ||= []).push({ opp: f.h, home: false, fid: f.id, when });
  }

  for (const p of Object.values(P)) {
    const recs = recsBy[p.id] || [];
    const pr = prior[p.pos];
    const pScale = clamp(Math.pow(p.price / pr.price, 1.6), 0.35, 3);
    const hl = prm.rateHalfLife;
    const ev = historyEvidence(p, prm);
    const penAdd = p.penOrder === 1 ? prm.penXg : 0;
    const spAdd = p.cornerOrder === 1 || p.fkOrder === 1 ? prm.cornerXa : 0;
    const xg90 = rateOf(recs, 'xg', pr.xg90 * pScale + penAdd, prm.ratePrior, hl, ev.xg);
    const xa90 = rateOf(recs, 'xa', pr.xa90 * pScale + spAdd, prm.ratePrior, hl, ev.xa);
    const bonus90 = rateOf(recs, 'bonus', pr.bonus90 * Math.sqrt(pScale), 8, hl, ev.bonus);
    const yc90 = rateOf(recs, 'yc', pr.yc90, 10, hl, ev.yc);
    const sv90 = p.pos === 1 ? rateOf(recs, 'sv', pr.sv90, 6, hl, ev.sv) : 0;
    let dcN = 3 * pr.dc + ev.dcHit[0], dcD = 3 + ev.dcHit[1];
    for (const r of recs) if (r.min >= 60) { const w = W(r.gw, hl); dcD += w; if (r.dc >= DC_THRESHOLD[p.pos]) dcN += w; }
    const pDC = p.pos === 1 ? 0 : dcN / dcD;

    // minutes: recent matches since first appearance
    const firstApp = recs.findIndex(r => r.min > 0);
    // last season's share of minutes/starts as a weak prior (helps early in the season)
    const last = prm.useHistory && p.past && p.past.length ? p.past[p.past.length - 1] : null;
    const lastOk = last && last.startYear >= 2022 && last.min > 0;
    const pAnyPrior = lastOk ? clamp(last.min / (38 * 75), 0, 1) : 0;
    const p60Prior = lastOk ? clamp(last.starts / 38, 0, 1) * 0.9 : 0;
    let pAny, p60, mpg;
    if (firstApp < 0) {
      pAny = Math.max(0.06, prm.minsHistNoApp * pAnyPrior);
      p60 = Math.max(0.03, prm.minsHistNoApp * p60Prior);
      mpg = 60 + 25 * p60Prior;
    }
    else {
      let since = recs.slice(firstApp);
      // A player who is flagged right now missed his latest games because of that issue, not selection:
      // drop those trailing 0-minute games so his minutes when fit aren't understated.
      const flagged = useAvail && (p.status !== 'a' || (p.chance != null && p.chance < 100));
      if (flagged) {
        let end = since.length;
        while (end > 1 && since[end - 1].min === 0) end--;
        since = since.slice(0, end);
      }
      const win = since.slice(-prm.minsWindow);
      const km = lastOk ? prm.minsHist / (1 + recs.length / prm.minsHistFade) : 0;
      let wS = km, wA = km * pAnyPrior, w60 = km * p60Prior, wM = 0;
      win.forEach((r, i) => {
        const w = Math.pow(0.5, (win.length - 1 - i) / prm.minsHalfLife);
        wS += w; if (r.min > 0) { wA += w; wM += w * r.min; } if (r.min >= 60) w60 += w;
      });
      // light shrink so one cameo doesn't make a nailed starter
      pAny = (wA + 0.15) / (wS + 0.3); p60 = (w60 + 0.1) / (wS + 0.3);
      const wAct = wA - km * pAnyPrior;
      mpg = wAct > 0 ? wM / wAct : 60;
    }

    const res = { id: p.id, xp: {}, detail: {}, pAny, p60, mpg, xg90, xa90, pDC, bonus90, sv90, avail: {} };
    for (const gw of targets) {
      const fl = fixturesBy[p.team + ':' + gw] || [];
      const k = Math.max(0, gw - firstTarget);
      res.avail[gw] = useAvail ? (fl.length ? Math.max(...fl.map(fx => availability(p, k, fx.when))) : availability(p, k, deadlineOf[gw])) : 1;
      let total = 0;
      const comp = { app: 0, goals: 0, assists: 0, cs: 0, gc: 0, saves: 0, dc: 0, bonus: 0, cards: 0, mins: 0, xg: 0, xa: 0, csProb: 0 };
      for (const fx of fl) {
        const lf = lamFx(fx.fid, p.team, fx.opp, fx.home), la = lamFx(fx.fid, fx.opp, p.team, !fx.home);
        // fixture multipliers relative to the player's own team average (equal to D_opp*home and A_opp*home when totalAlpha = 1)
        const attMult = lf / (mu * A[p.team]);
        const defMult = la / (mu * Df[p.team]);
        const av = useAvail ? availability(p, k, fx.when) : 1;
        const a1 = av * pAny, a60 = av * p60, mins = a1 * mpg;
        const xg = xg90 * mins / 90 * attMult * gF;
        const xa = xa90 * mins / 90 * attMult * aF;
        const cs = Math.exp(-la);
        const pn = POS_NAME[p.pos];
        const c = {
          app: a1 + a60,
          goals: sc.goals_scored[pn] * xg,
          assists: sc.assists * xa,
          cs: sc.clean_sheets[pn] * a60 * cs,
          gc: sc.goals_conceded[pn] * a60 * expFloorDiv(la, 2),
          saves: p.pos === 1 ? sc.saves * a60 * expFloorDiv(sv90 * defMult, 3) : 0,
          dc: (sc.defensive_contribution[pn] || 0) * a60 * pDC,
          bonus: bonus90 * mins / 90 * (0.5 + 0.5 * (p.pos <= 2 ? cs / avgCS : attMult)),
          cards: sc.yellow_cards * yc90 * mins / 90,
        };
        let t = 0;
        for (const key in c) { comp[key] += c[key]; t += c[key]; }
        comp.mins += mins; comp.xg += xg; comp.xa += xa; comp.csProb = Math.max(comp.csProb, cs);
        total += t;
        (comp.fixtures ||= []).push({ opp: fx.opp, home: fx.home, fid: fx.fid, lf, la, xp: t, xg, xa, mins });
      }
      res.xp[gw] = total;
      res.detail[gw] = comp;
    }
    out[p.id] = res;
  }

  return { pred: out, teams: { A, D: Df, mu, H }, lam, lamFx, gF, aF, prior, targets, cutoff, lastGW: L };
}
