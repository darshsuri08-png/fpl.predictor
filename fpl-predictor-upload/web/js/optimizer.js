// Squad optimiser and transfer advisor.
// A pool player is {id, pos, team, price, v: [expected points per GW in the horizon]}.
// Squad value = sum over horizon GWs of weight * (best legal XI + captain + small bench credit).

export const SQUAD_COUNTS = { 1: 2, 2: 5, 3: 5, 4: 3 };
const BENCH_W = 0.1, BENCH_GK_W = 0.02;
const FORMATIONS = [];
for (let d = 3; d <= 5; d++) for (let m = 2; m <= 5; m++) { const f = 10 - d - m; if (f >= 1 && f <= 3) FORMATIONS.push([d, m, f]); }

const desc = (a, b) => b - a;

function gwValue(squad, g) {
  const gk = [], df = [], md = [], fw = [];
  for (const p of squad) { const x = p.v[g]; if (p.pos === 1) gk.push(x); else if (p.pos === 2) df.push(x); else if (p.pos === 3) md.push(x); else fw.push(x); }
  gk.sort(desc); df.sort(desc); md.sort(desc); fw.sort(desc);
  const pre = a => { const r = [0]; for (const x of a) r.push(r[r.length - 1] + x); return r; };
  const pd = pre(df), pm = pre(md), pf = pre(fw);
  let best = -Infinity;
  for (const [d, m, f] of FORMATIONS) {
    if (d > df.length || m > md.length || f > fw.length) continue;
    const s = pd[d] + pm[m] + pf[f];
    if (s > best) best = s;
  }
  if (best === -Infinity) best = pd[df.length] + pm[md.length] + pf[fw.length];
  const outfield = pd[df.length] + pm[md.length] + pf[fw.length];
  const cap = Math.max(gk[0] || 0, df[0] || 0, md[0] || 0, fw[0] || 0);
  return (gk[0] || 0) + best + cap + BENCH_W * (outfield - best) + BENCH_GK_W * (gk[1] || 0);
}

export function squadValue(squad, weights) {
  let s = 0;
  for (let g = 0; g < weights.length; g++) if (weights[g]) s += weights[g] * gwValue(squad, g);
  return s;
}

export const playerScore = (p, weights) => weights.reduce((s, w, g) => s + w * p.v[g], 0);

// Detailed lineup for one GW: XI, bench order, captain, vice.
export function lineup(squad, g = 0) {
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of squad) by[p.pos].push(p);
  for (const k in by) by[k].sort((a, b) => b.v[g] - a.v[g]);
  let best = null;
  for (const [d, m, f] of FORMATIONS) {
    if (!by[1].length || d > by[2].length || m > by[3].length || f > by[4].length) continue;
    const xi = [by[1][0], ...by[2].slice(0, d), ...by[3].slice(0, m), ...by[4].slice(0, f)];
    const pts = xi.reduce((s, p) => s + p.v[g], 0);
    if (!best || pts > best.pts) best = { xi, pts, formation: `${d}-${m}-${f}` };
  }
  if (!best) return null;
  const inXI = new Set(best.xi.map(p => p.id));
  const benchGK = by[1].filter(p => !inXI.has(p.id));
  const benchOut = squad.filter(p => p.pos !== 1 && !inXI.has(p.id)).sort((a, b) => b.v[g] - a.v[g]);
  const byXp = [...best.xi].sort((a, b) => b.v[g] - a.v[g]);
  const captain = byXp[0], vice = byXp[1];
  return { ...best, bench: [...benchGK, ...benchOut], captain, vice, total: best.pts + captain.v[g] };
}

function teamCounts(squad) { const c = {}; for (const p of squad) c[p.team] = (c[p.team] || 0) + 1; return c; }
const cost = squad => squad.reduce((s, p) => s + p.price, 0);

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Best 15-man squad within budget (wildcard / free-hit style).
export function buildSquad(pool, { budget = 100, weights = [1], lock = [], ban = [], maxPerTeam = 3, seed = 7 } = {}) {
  const banned = new Set(ban), locked = new Set(lock);
  const avail = pool.filter(p => (p.canSelect !== false && !banned.has(p.id)) || locked.has(p.id));
  const score = new Map(avail.map(p => [p.id, playerScore(p, weights)]));
  const cands = {}, pairC = {};
  for (const pos of [1, 2, 3, 4]) {
    const all = avail.filter(p => p.pos === pos);
    const top = [...all].sort((a, b) => score.get(b.id) - score.get(a.id));
    const cheap = [...all].sort((a, b) => a.price - b.price || score.get(b.id) - score.get(a.id));
    const n = pos === 1 ? 14 : pos === 4 ? 30 : 45;
    cands[pos] = [...new Set([...top.slice(0, n), ...cheap.slice(0, 8)])];
    pairC[pos] = [...new Set([...top.slice(0, pos === 1 ? 8 : 22), ...cheap.slice(0, 5)])];
  }

  const fill = (squad, rand) => {
    const counts = teamCounts(squad);
    const have = { 1: 0, 2: 0, 3: 0, 4: 0 };
    squad.forEach(p => have[p.pos]++);
    const ids = new Set(squad.map(p => p.id));
    for (const pos of [1, 2, 3, 4]) {
      const list = [...cands[pos]].sort((a, b) => a.price - b.price + (rand ? (rand() - 0.5) * 1.0 : 0));
      for (const c of list) {
        if (have[pos] >= SQUAD_COUNTS[pos]) break;
        if (ids.has(c.id) || (counts[c.team] || 0) >= maxPerTeam) continue;
        squad.push(c); ids.add(c.id); counts[c.team] = (counts[c.team] || 0) + 1; have[pos]++;
      }
      if (have[pos] < SQUAD_COUNTS[pos]) return null;
    }
    return squad;
  };

  const improve = squad => {
    let cur = squadValue(squad, weights);
    for (let iter = 0; iter < 200; iter++) {
      const spent = cost(squad), counts = teamCounts(squad), ids = new Set(squad.map(p => p.id));
      let bestGain = 1e-6, move = null;
      for (let i = 0; i < squad.length; i++) {
        const o = squad[i]; if (locked.has(o.id)) continue;
        const spend = budget - spent + o.price + 1e-9;
        for (const c of cands[o.pos]) {
          if (ids.has(c.id) || c.price > spend) continue;
          if (c.team !== o.team && (counts[c.team] || 0) >= maxPerTeam) continue;
          squad[i] = c; const v = squadValue(squad, weights); squad[i] = o;
          if (v - cur > bestGain) { bestGain = v - cur; move = [[i, c]]; }
        }
      }
      if (!move) {
        for (let i = 0; i < squad.length; i++) for (let j = i + 1; j < squad.length; j++) {
          const o1 = squad[i], o2 = squad[j];
          if (locked.has(o1.id) || locked.has(o2.id)) continue;
          const spend = budget - spent + o1.price + o2.price + 1e-9;
          const cnt = { ...counts }; cnt[o1.team]--; cnt[o2.team]--;
          for (const c1 of pairC[o1.pos]) {
            if (ids.has(c1.id) || c1.price > spend || (cnt[c1.team] || 0) >= maxPerTeam) continue;
            cnt[c1.team] = (cnt[c1.team] || 0) + 1;
            for (const c2 of pairC[o2.pos]) {
              if (c2 === c1 || ids.has(c2.id) || c1.price + c2.price > spend || (cnt[c2.team] || 0) >= maxPerTeam) continue;
              squad[i] = c1; squad[j] = c2; const v = squadValue(squad, weights); squad[i] = o1; squad[j] = o2;
              if (v - cur > bestGain) { bestGain = v - cur; move = [[i, c1], [j, c2]]; }
            }
            cnt[c1.team]--;
          }
        }
      }
      if (!move) break;
      for (const [i, c] of move) squad[i] = c;
      cur += bestGain;
    }
    return cur;
  };

  const lockedPlayers = avail.filter(p => locked.has(p.id));
  const start = fill([...lockedPlayers], null);
  if (!start || cost(start) > budget + 1e-9) return null;
  let best = start, bestV = improve(start);
  const rand = rng(seed);
  for (let r = 0; r < 4; r++) {
    // perturb: drop 4 random unlocked players, refill semi-randomly, re-optimise
    const sq = [...best];
    const free = sq.map((p, i) => i).filter(i => !locked.has(sq[i].id));
    for (let k = 0; k < 4 && free.length; k++) free.splice(Math.floor(rand() * free.length), 1);
    const keepIdx = new Set(free);
    const kept = sq.filter((p, i) => keepIdx.has(i) || locked.has(p.id));
    const filled = fill(kept, rand);
    if (!filled || cost(filled) > budget + 1e-9) continue;
    const v = improve(filled);
    if (v > bestV + 1e-9) { best = filled; bestV = v; }
  }
  return { squad: best, value: bestV, cost: cost(best) };
}

// Transfer advice for an existing 15-man squad.
export function advise(pool, squadIds, { bank = 0, freeTransfers = 1, weights = [1], hit = 4, maxPerTeam = 3, sellPrice = {} } = {}) {
  const byId = new Map(pool.map(p => [p.id, p]));
  const squad = squadIds.map(id => byId.get(id)).filter(Boolean);
  if (squad.length !== 15) throw new Error('Need a full 15-player squad.');
  const sell = p => sellPrice[p.id] ?? p.price;
  const V0 = squadValue(squad, weights);
  const ids = new Set(squad.map(p => p.id));
  const counts = teamCounts(squad);
  const buyable = pool.filter(p => p.canSelect !== false && !ids.has(p.id));
  const score = new Map(buyable.map(p => [p.id, playerScore(p, weights)]));

  const singles = [];
  for (let i = 0; i < 15; i++) {
    const o = squad[i], spend = bank + sell(o) + 1e-9;
    for (const c of buyable) {
      if (c.pos !== o.pos || c.price > spend) continue;
      if (c.team !== o.team && (counts[c.team] || 0) >= maxPerTeam) continue;
      squad[i] = c; const v = squadValue(squad, weights); squad[i] = o;
      singles.push({ out: [o], in: [c], gain: v - V0 });
    }
  }
  singles.sort((a, b) => b.gain - a.gain);

  const pairC = {};
  for (const pos of [1, 2, 3, 4]) {
    pairC[pos] = buyable.filter(p => p.pos === pos).sort((a, b) => score.get(b.id) - score.get(a.id)).slice(0, pos === 1 ? 8 : 30);
  }
  const doubles = [];
  for (let i = 0; i < 15; i++) for (let j = i + 1; j < 15; j++) {
    const o1 = squad[i], o2 = squad[j];
    const spend = bank + sell(o1) + sell(o2) + 1e-9;
    const cnt = { ...counts }; cnt[o1.team]--; cnt[o2.team]--;
    let bestPair = null;
    for (const c1 of pairC[o1.pos]) {
      if (c1.price > spend || (cnt[c1.team] || 0) >= maxPerTeam) continue;
      cnt[c1.team] = (cnt[c1.team] || 0) + 1;
      for (const c2 of pairC[o2.pos]) {
        if (c2 === c1 || c1.price + c2.price > spend || (cnt[c2.team] || 0) >= maxPerTeam) continue;
        squad[i] = c1; squad[j] = c2; const v = squadValue(squad, weights); squad[i] = o1; squad[j] = o2;
        if (!bestPair || v - V0 > bestPair.gain) bestPair = { out: [o1, o2], in: [c1, c2], gain: v - V0 };
      }
      cnt[c1.team]--;
    }
    if (bestPair) doubles.push(bestPair);
  }
  doubles.sort((a, b) => b.gain - a.gain);

  const hitsFor = n => hit * Math.max(0, n - freeTransfers);
  // Saving a free transfer has real value later (max 5 banked); approx 1 pt.
  const rollValue = freeTransfers < 5 ? 1.0 : 0;
  const options = [{ n: 0, moves: null, gain: 0, hits: 0, net: rollValue, label: 'Roll the transfer' }];
  if (singles[0]) options.push({ n: 1, moves: singles[0], gain: singles[0].gain, hits: hitsFor(1), net: singles[0].gain - hitsFor(1) + (freeTransfers >= 2 ? rollValue * 0.5 : 0), label: '1 transfer' });
  if (doubles[0]) options.push({ n: 2, moves: doubles[0], gain: doubles[0].gain, hits: hitsFor(2), net: doubles[0].gain - hitsFor(2), label: '2 transfers' });
  const best = options.reduce((a, b) => (b.net > a.net + 0.05 ? b : a));

  // de-duplicate single suggestions by the incoming player for a readable list
  const seen = new Set(), topSingles = [];
  for (const s of singles) { const k = s.in[0].id; if (seen.has(k)) continue; seen.add(k); topSingles.push(s); if (topSingles.length >= 10) break; }
  const seen2 = new Set(), topDoubles = [];
  for (const d of doubles) { const k = d.in.map(p => p.id).sort().join(','); if (seen2.has(k)) continue; seen2.add(k); topDoubles.push(d); if (topDoubles.length >= 6) break; }

  return { V0, options, best, singles: topSingles, doubles: topDoubles, squad };
}
