// Past seasons (2022/23 onwards) rebuilt from the public gameweek-by-gameweek archive
// (github.com/vaastav/Fantasy-Premier-League, saved in web/data/hist), in the same shape as the
// live data, so the model can be tested and tuned on ~150 extra gameweeks.
import { parseCSV, attachOdds } from './odds.js';

export const HIST_SEASONS = ['2022-23', '2023-24', '2024-25', '2025-26'];
const POS = { GK: 1, GKP: 1, DEF: 2, MID: 3, FWD: 4, AM: 3 };
const num = v => (v == null || v === '' ? 0 : +v);
const bool = v => v === 'True' || v === 'true' || v === true;

function scoringFor(startYear) {
  const modern = startYear >= 2025; // defensive contributions and 10-pt keeper goals arrived in 2025/26
  return {
    goals_scored: { GKP: modern ? 10 : 6, DEF: 6, MID: 5, FWD: 4 }, assists: 3,
    clean_sheets: { GKP: 4, DEF: 4, MID: 1, FWD: 0 }, goals_conceded: { GKP: -1, DEF: -1, MID: 0, FWD: 0 },
    saves: 1, yellow_cards: -1, defensive_contribution: modern ? { GKP: 0, DEF: 2, MID: 2, FWD: 2 } : { GKP: 0, DEF: 0, MID: 0, FWD: 0 },
  };
}

const cache = {};
async function getCSV(url) {
  if (!cache[url]) cache[url] = fetch(url).then(r => { if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.text(); }).then(parseCSV);
  return cache[url];
}

// Season totals by player code (stable across seasons), for the "past seasons" prior.
async function seasonTotals(season) {
  const [rows, raw] = await Promise.all([getCSV(`data/hist/${season}/merged_gw.csv`), getCSV(`data/hist/${season}/players_raw.csv`)]);
  const codeOf = {};
  for (const p of raw) codeOf[p.id] = p.code;
  const startYear = parseInt(season, 10);
  const tot = {};
  for (const r of rows) {
    const code = codeOf[r.element]; if (!code) continue;
    const t = tot[code] || (tot[code] = { season, startYear, min: 0, starts: 0, pts: 0, g: 0, a: 0, xg: 0, xa: 0, bonus: 0, yc: 0, sv: 0, dc: 0, xgc: 0, cs: 0 });
    t.min += num(r.minutes); t.starts += num(r.starts); t.pts += num(r.total_points); t.g += num(r.goals_scored); t.a += num(r.assists);
    t.xg += num(r.expected_goals); t.xa += num(r.expected_assists); t.bonus += num(r.bonus); t.yc += num(r.yellow_cards);
    t.sv += num(r.saves); t.dc += num(r.defensive_contribution); t.xgc += num(r.expected_goals_conceded); t.cs += num(r.clean_sheets);
  }
  for (const t of Object.values(tot)) { t.hasXG = startYear >= 2022; t.hasDC = startYear >= 2025; }
  return tot;
}

export async function loadSeason(season, { withOdds = true } = {}) {
  const base = `data/hist/${season}/`;
  const [rows, fixturesCsv, teamsCsv, raw] = await Promise.all([
    getCSV(base + 'merged_gw.csv'), getCSV(base + 'fixtures.csv'), getCSV(base + 'teams.csv'), getCSV(base + 'players_raw.csv'),
  ]);
  const startYear = parseInt(season, 10);

  const teams = {};
  for (const t of teamsCsv) teams[+t.id] = { id: +t.id, name: t.name, short: t.short_name, code: +t.code };

  const fixtures = fixturesCsv.filter(f => f.event).map(f => ({
    id: +f.id, event: +f.event, h: +f.team_h, a: +f.team_a,
    hs: f.team_h_score === '' ? null : num(f.team_h_score), as: f.team_a_score === '' ? null : num(f.team_a_score),
    done: bool(f.finished), started: true, kickoff: f.kickoff_time,
  }));
  const fxById = {};
  for (const f of fixtures) fxById[f.id] = f;

  // earlier seasons' totals for each player (by code), newest last, like the live API
  const prev = HIST_SEASONS.filter(s => parseInt(s, 10) < startYear);
  const prevTot = await Promise.all(prev.map(seasonTotals));

  const players = {};
  for (const p of raw) {
    const past = prevTot.map(t => t[p.code]).filter(Boolean);
    players[+p.id] = {
      id: +p.id, code: +p.code, name: p.web_name, team: +p.team, pos: +p.element_type, price: num(p.now_cost) / 10,
      status: 'a', chance: null, news: '', canSelect: true, past,
      penOrder: p.penalties_order === '' ? null : num(p.penalties_order),
      cornerOrder: p.corners_and_indirect_freekicks_order === '' ? null : num(p.corners_and_indirect_freekicks_order),
      fkOrder: p.direct_freekicks_order === '' ? null : num(p.direct_freekicks_order),
    };
  }

  const records = {}, actual = {}, teamMatch = {}, tx = {}, teamAt = {}, priceAt = {};
  for (const r of rows) {
    const pid = +r.element, gw = +(r.round || r.GW), f = fxById[+r.fixture];
    const p = players[pid];
    if (!p || !f) continue;
    if (POS[r.position]) p.pos = POS[r.position];
    const home = bool(r.was_home);
    const team = home ? f.h : f.a;
    const rec = {
      gw, fid: f.id, t: Date.parse(r.kickoff_time) || gw, team, opp: home ? f.a : f.h, home,
      min: num(r.minutes), xg: num(r.expected_goals), xa: num(r.expected_assists), g: num(r.goals_scored), a: num(r.assists),
      dc: num(r.defensive_contribution), sv: num(r.saves), bonus: num(r.bonus), yc: num(r.yellow_cards), pts: num(r.total_points),
    };
    (records[pid] ||= []).push(rec);
    (actual[gw] ||= {})[pid] = (actual[gw][pid] || 0) + rec.pts;
    // known before the deadline of that gameweek: the player's club, price and the week's transfers
    (teamAt[gw] ||= {})[pid] = team;
    (priceAt[gw] ||= {})[pid] = num(r.value) / 10;
    if (!(tx[gw] ||= {})[pid]) tx[gw][pid] = { bal: num(r.transfers_balance), sel: num(r.selected) };
    if (rec.min > 0) {
      const tm = teamMatch[f.id] || (teamMatch[f.id] = { xgH: 0, xgA: 0 });
      if (home) tm.xgH += rec.xg; else tm.xgA += rec.xg;
    }
  }
  for (const recs of Object.values(records)) recs.sort((a, b) => a.t - b.t);

  const evIds = [...new Set(fixtures.map(f => f.event))].sort((a, b) => a - b);
  const events = evIds.map(id => {
    const ks = fixtures.filter(f => f.event === id).map(f => f.kickoff).sort();
    return { id, name: `Gameweek ${id}`, deadline: ks[0], finished: true };
  });

  const D = {
    season, startYear, teams, players, fixtures, records, actual, teamMatch, events, tx, teamAt, priceAt,
    currentGW: Math.max(...evIds), nextGW: Math.max(...evIds) + 1, scoring: scoringFor(startYear), hasHistory: prev.length > 0,
  };
  if (withOdds) {
    const code = String(startYear % 100).padStart(2, '0') + String((startYear + 1) % 100).padStart(2, '0');
    try { D.oddsN = attachOdds(D, await getCSV(`data/odds/E0_${code}.csv`)); } catch { D.oddsN = 0; }
  }
  return D;
}

// Point the season's players at their club and price as of gameweek t (players move clubs mid-season).
// For the live season only the price is reset (and restored afterwards with restorePrices).
export function setGameweek(D, t) {
  const pa = (D.priceAt && D.priceAt[t]) || {};
  if (!D.teamAt) {
    for (const p of Object.values(D.players)) {
      if (p.nowPrice == null) p.nowPrice = p.price;
      p.price = pa[p.id] ?? p.nowPrice;
    }
    return;
  }
  const ta = D.teamAt[t] || {};
  for (const p of Object.values(D.players)) {
    if (ta[p.id] != null) p.team = ta[p.id];
    if (pa[p.id] != null) p.price = pa[p.id];
    p.canSelect = ta[p.id] != null;
  }
}
export function restorePrices(D) {
  for (const p of Object.values(D.players)) if (p.nowPrice != null) p.price = p.nowPrice;
}
