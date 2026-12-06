// Data layer: loads the official FPL data and turns it into per-player, per-fixture match
// records that the model trains on.
//
// Two ways to get the data:
// - Local (server.ps1 on localhost): the server proxies the FPL API live, with a disk cache.
// - Hosted: a scheduled job (build-data.ps1) publishes a trimmed snapshot to data/fpl/ every few
//   hours, and every visitor reads those static files. Only team import calls FPL live, through
//   a small proxy at fpl/entry/... (functions/fpl/[[path]].js on Cloudflare Pages).
// Add ?static=1 to a localhost URL to try the hosted mode locally (after running build-data.ps1).

const API = 'fpl/';
const SNAP = 'data/fpl/';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
export const HOSTED = !LOCAL_HOSTS.includes(location.hostname) || new URLSearchParams(location.search).has('static');
let manifest = null;

async function loadManifest() {
  const res = await fetch(SNAP + 'manifest.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('The prediction data isn\'t available right now. Please try again in a few minutes.');
  manifest = await res.json();
  return manifest;
}
// bootstrap-static/ -> data/fpl/bootstrap-static.json?v=<snapshot version>
const snapUrl = path => `${SNAP}${path.replace(/\/$/, '').replace(/\//g, '-')}.json?v=${manifest.version}`;

async function getJSON(url) {
  let res;
  try { res = await fetch(url); }
  catch { throw new Error('Couldn\'t reach the server. Check your internet connection and try again.'); }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try { const j = await res.json(); if (j.error) msg = j.error; } catch { /* ignore */ }
    const err = new Error(msg); err.status = res.status; throw err;
  }
  return res.json();
}

export async function fetchFPL(path, fresh = false, ttl = 0) {
  // Hosted: shared data comes from the snapshot; a manager's own team goes through the live proxy.
  if (HOSTED) return getJSON(path.startsWith('entry/') ? API + path : snapUrl(path));
  const q = [fresh ? 'fresh=1' : '', ttl ? `ttl=${ttl}` : ''].filter(Boolean).join('&');
  return getJSON(API + path + (q ? '?' + q : ''));
}

export async function loadData(progress = () => {}, fresh = false) {
  if (HOSTED) return loadSnapshot(progress);
  progress('Loading players and fixtures…');
  const [bootstrap, fixtures] = await Promise.all([
    fetchFPL('bootstrap-static/', fresh),
    fetchFPL('fixtures/', fresh),
  ]);
  const gws = [...new Set(fixtures.filter(f => f.event && (f.finished || f.finished_provisional)).map(f => f.event))]
    .sort((a, b) => a - b);
  // Finished gameweeks never change, so cache them for 30 days; the in-progress one for 15 minutes.
  const finished = new Set(bootstrap.events.filter(e => e.finished && e.data_checked !== false).map(e => e.id));
  const LONG = 2592000;
  const ttlOf = gw => (finished.has(gw) ? LONG : 0);
  progress(`Downloading match data for ${gws.length} gameweeks (first run can take ~30s)…`);
  const pre = async (list, f, ttl) => {
    if (!list.length) return;
    const qs = `paths=${encodeURIComponent(list.map(g => `event/${g}/live/`).join('|'))}${f ? '&fresh=1' : ''}${ttl ? `&ttl=${ttl}` : ''}`;
    try { await fetch(`fpl-prefetch?${qs}`); } catch { /* fall back to one-by-one */ }
  };
  await Promise.all([pre(gws.filter(g => finished.has(g)), false, LONG), pre(gws.filter(g => !finished.has(g)), fresh, 0)]);
  const live = {};
  let done = 0;
  const queue = [...gws];
  const worker = async () => {
    while (queue.length) {
      const gw = queue.shift();
      live[gw] = await fetchFPL(`event/${gw}/live/`, fresh && !finished.has(gw), ttlOf(gw));
      done++;
      progress(`Loading match data… ${done}/${gws.length} gameweeks`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  progress('Preparing data…');
  const D = prepare(bootstrap, fixtures, live);
  await loadHistory(D, progress, fresh);
  return D;
}

// Hosted mode: everything comes from the published snapshot (a handful of static files).
async function loadSnapshot(progress) {
  progress('Loading players and fixtures…');
  await loadManifest();
  const [bootstrap, fixtures] = await Promise.all([fetchFPL('bootstrap-static/'), fetchFPL('fixtures/')]);
  const gws = manifest.gameweeks || [];
  const live = {};
  let done = 0;
  const queue = [...gws];
  const worker = async () => {
    while (queue.length) {
      const gw = queue.shift();
      live[gw] = await fetchFPL(`event/${gw}/live/`);
      done++;
      progress(`Loading match data… ${done}/${gws.length} gameweeks`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  progress('Preparing data…');
  const asOf = new Date(manifest.updated);
  const D = prepare(bootstrap, fixtures, live, asOf);
  D.snapshot = { updated: asOf, version: manifest.version };
  progress('Loading 5 seasons of player history…');
  try {
    applyHistory(D, await fetchFPL('history/'), Object.keys(D.players).map(Number));
    D.hasHistory = true;
  } catch (e) { D.hasHistory = false; D.historyError = e.message; }
  return D;
}

// Past seasons and per-gameweek transfers/prices from element-summary data ({"<id>": {history_past, history}}).
function applyHistory(D, bundle, ids, key = id => String(id)) {
  for (const id of ids) {
    const s = bundle[key(id)];
    if (!s || !D.players[id]) continue;
    if (s.history_past) D.players[id].past = parsePast(s.history_past);
    // each past gameweek's transfers and price, as they stood at that deadline (used by the backtest)
    for (const h of s.history || []) {
      if (!(D.tx[h.round] ||= {})[id]) D.tx[h.round][id] = { bal: h.transfers_balance, sel: h.selected };
      (D.priceAt[h.round] ||= {})[id] = h.value / 10;
    }
  }
}

// Previous 5 Premier League seasons for every player (season totals from the official API).
// Past seasons never change, so this is cached for a week; first run takes ~1 minute.
export async function loadHistory(D, progress = () => {}, fresh = false) {
  const ids = Object.keys(D.players).map(Number);
  const CHUNK = 60;
  let done = 0;
  const chunks = [];
  for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK));
  const run = async chunk => {
    const res = await fetch(`fpl-bundle?ttl=604800${fresh ? '&fresh=1' : ''}`, {
      method: 'POST', body: chunk.map(id => `element-summary/${id}/`).join('\n'),
    });
    if (!res.ok) throw new Error(`history download failed (${res.status})`);
    applyHistory(D, await res.json(), chunk, id => `element-summary/${id}/`);
    done += chunk.length;
    progress(`Loading 5 seasons of player history… ${Math.min(done, ids.length)}/${ids.length} players`);
  };
  // two chunks in flight: the server handles one request at a time, so keep the queue short
  const queue = [...chunks];
  const worker = async () => { while (queue.length) await run(queue.shift()); };
  try {
    await Promise.all([worker(), worker()]);
    D.hasHistory = true;
  } catch (e) {
    D.hasHistory = false;
    D.historyError = e.message;
  }
}

function parsePast(hp) {
  return hp.slice(-5).map(s => {
    const xg = num(s.expected_goals), xa = num(s.expected_assists);
    const startYear = parseInt(s.season_name, 10);
    return {
      season: s.season_name, startYear, min: s.minutes, starts: s.starts, pts: s.total_points,
      g: s.goals_scored, a: s.assists, xg, xa, hasXG: startYear >= 2022 && (xg > 0 || xa > 0 || s.minutes < 300),
      bonus: s.bonus, yc: s.yellow_cards, sv: s.saves, dc: num(s.defensive_contribution), xgc: num(s.expected_goals_conceded),
      hasDC: startYear >= 2024, cs: s.clean_sheets,
    };
  });
}

const num = v => (v == null || v === '' ? 0 : +v);
const clampNum = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// asOf: when the data was downloaded (the snapshot time when hosted), used to scale this week's transfers.
export function prepare(bootstrap, fixtures, live, asOf = new Date()) {
  const teams = {};
  for (const t of bootstrap.teams) teams[t.id] = { id: t.id, name: t.name, short: t.short_name, code: t.code };

  const players = {};
  for (const e of bootstrap.elements) {
    players[e.id] = {
      id: e.id, name: e.web_name, first: e.first_name, second: e.second_name,
      team: e.team, pos: e.element_type, price: e.now_cost / 10,
      status: e.status, chance: e.chance_of_playing_next_round, news: e.news || '', newsAdded: e.news_added,
      selected: num(e.selected_by_percent), totalPoints: e.total_points, form: num(e.form),
      ppg: num(e.points_per_game), minutes: e.minutes,
      canSelect: e.can_select !== false && !e.removed && e.status !== 'u',
      penOrder: e.penalties_order, cornerOrder: e.corners_and_indirect_freekicks_order, fkOrder: e.direct_freekicks_order,
      txIn: e.transfers_in_event, txOut: e.transfers_out_event,
    };
  }

  const fx = fixtures.map(f => ({
    id: f.id, event: f.event, h: f.team_h, a: f.team_a, hs: f.team_h_score, as: f.team_a_score,
    done: !!(f.finished || f.finished_provisional), started: !!f.started, kickoff: f.kickoff_time,
  }));
  const fxById = {};
  for (const f of fx) fxById[f.id] = f;

  const records = {};   // pid -> [{gw, fid, team, opp, home, min, xg, xa, g, a, dc, sv, bonus, yc, pts, t}]
  const actual = {};    // gw -> {pid: total_points}
  const teamMatch = {}; // fid -> {xgH, xgA}

  for (const [gwStr, lj] of Object.entries(live)) {
    const gw = +gwStr;
    actual[gw] = {};
    const gwFixtures = fx.filter(f => f.event === gw);
    for (const el of lj.elements) {
      const p = players[el.id];
      if (!p) continue;
      const s = el.stats;
      actual[gw][el.id] = s.total_points;
      const parts = (el.explain || []).map(x => ({
        fid: x.fixture,
        min: (x.stats.find(st => st.identifier === 'minutes') || { value: 0 }).value,
      }));
      const totalMin = parts.reduce((a, b) => a + b.min, 0);
      const share = part => (parts.length <= 1 ? 1 : totalMin > 0 ? part.min / totalMin : 1 / parts.length);
      const mk = (f, part) => {
        const sh = part ? share(part) : 0;
        const inTeam = f.h === p.team || f.a === p.team;
        const home = inTeam ? f.h === p.team : null;
        return {
          gw, fid: f.id, t: f.kickoff ? Date.parse(f.kickoff) : gw,
          team: inTeam ? p.team : null, opp: inTeam ? (home ? f.a : f.h) : null, home,
          min: part ? part.min : 0,
          xg: num(s.expected_goals) * sh, xa: num(s.expected_assists) * sh,
          g: s.goals_scored * sh, a: s.assists * sh, dc: s.defensive_contribution * sh,
          sv: s.saves * sh, bonus: s.bonus * sh, yc: s.yellow_cards * sh, pts: s.total_points * sh,
        };
      };
      const recs = records[el.id] || (records[el.id] = []);
      const covered = new Set();
      for (const part of parts) {
        const f = fxById[part.fid];
        if (!f || !f.done) continue;
        recs.push(mk(f, part));
        covered.add(f.id);
      }
      // Fixtures the player's club played in this GW where the player did not feature.
      for (const f of gwFixtures) {
        if (!f.done || covered.has(f.id)) continue;
        if (f.h === p.team || f.a === p.team) recs.push(mk(f, null));
      }
    }
  }

  for (const recs of Object.values(records)) {
    recs.sort((a, b) => a.t - b.t);
    for (const r of recs) {
      if (r.team == null || r.min <= 0) continue;
      const tm = teamMatch[r.fid] || (teamMatch[r.fid] = { xgH: 0, xgA: 0 });
      if (r.home) tm.xgH += r.xg; else tm.xgA += r.xg;
    }
  }

  const events = bootstrap.events.map(e => ({
    id: e.id, name: e.name, deadline: e.deadline_time, finished: e.finished,
    isCurrent: e.is_current, isNext: e.is_next, avg: e.average_entry_score, high: e.highest_score,
  }));
  const current = events.find(e => e.isCurrent);
  const next = events.find(e => e.isNext);
  const nextGW = next ? next.id : current ? current.id : 1;

  // This week's transfers so far, scaled up to a full week (the window opens at the previous deadline).
  const tx = {};
  if (next) {
    const prevDl = current ? Date.parse(current.deadline) : Date.parse(next.deadline) - 7 * 864e5;
    const frac = clampNum((asOf.getTime() - prevDl) / (Date.parse(next.deadline) - prevDl), 0.15, 1);
    const total = bootstrap.total_players || 0;
    tx[next.id] = {};
    for (const p of Object.values(players)) {
      tx[next.id][p.id] = { bal: ((p.txIn || 0) - (p.txOut || 0)) / frac, sel: p.selected / 100 * total, live: true };
    }
  }

  return {
    teams, players, fixtures: fx, records, actual, teamMatch, events, tx, priceAt: {},
    currentGW: current ? current.id : 0, nextGW,
    scoring: bootstrap.game_config && bootstrap.game_config.scoring,
    rules: bootstrap.game_config && bootstrap.game_config.rules,
    loadedAt: asOf,
  };
}
