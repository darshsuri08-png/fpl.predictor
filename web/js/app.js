import { loadData, fetchFPL, HOSTED } from './data.js';
import { buildModel, POS_NAME } from './model.js';
import { buildSquad, advise, lineup, SQUAD_COUNTS } from './optimizer.js';
import { runBacktest } from './backtest.js';
import { matchProbs, outcomeBacktest } from './matches.js';
import { loadOdds, seasonCode } from './odds.js';
import { applyStack } from './stack.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = x => (x == null || isNaN(x) ? '–' : x.toFixed(1));
const f2 = x => (x == null || isNaN(x) ? '–' : x.toFixed(2));
const money = x => '£' + x.toFixed(1) + 'm';
const pct = x => Math.round(x * 100) + '%';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DISCOUNT = 0.85;
const POS_LONG = { 1: 'Goalkeeper', 2: 'Defender', 3: 'Midfielder', 4: 'Forward' };
const TABS = ['best', 'myteam', 'fix', 'proj', 'news', 'acc'];

const S = { D: null, M: null, targets: [], team: loadTeam(), easeCuts: null, pLimit: 100 };

// ---------- helpers ----------
const P = id => S.D.players[id];
const T = id => S.D.teams[id];
const xpOf = (id, gw) => S.M.pred[id]?.xp[gw] ?? 0;
const weights = h => Array.from({ length: h }, (_, i) => Math.pow(DISCOUNT, i));
const horizonGWs = (start, h) => Array.from({ length: h }, (_, i) => start + i).filter(g => S.targets.includes(g));
const rangeText = gws => (gws.length > 1 ? `the next ${gws.length} gameweeks (GW${gws[0]}–${gws[gws.length - 1]})` : `GW${gws[0]}`);
const store = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
const read = k => { try { return localStorage.getItem(k); } catch { return null; } };

// Segmented controls (button groups that behave like radio buttons)
const segVal = id => { const b = $(id).querySelector('[aria-checked="true"]'); return b ? +b.dataset.v : 0; };
function setSeg(id, v) { $(id).querySelectorAll('button').forEach(b => { const on = b.dataset.v === String(v); b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }); }
function initSeg(id, onChange) {
  const el = $(id), btns = [...el.querySelectorAll('button')];
  setSeg(id, segVal(id));
  btns.forEach((b, i) => {
    b.type = 'button';
    b.onclick = () => { if (b.getAttribute('aria-checked') === 'true') return; setSeg(id, b.dataset.v); onChange && onChange(); };
    b.onkeydown = e => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const nb = btns[(i + d + btns.length) % btns.length]; nb.focus(); nb.click();
    };
  });
}

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function makePool(start, h) {
  const gws = horizonGWs(start, h);
  return Object.values(S.D.players).map(p => ({
    id: p.id, pos: p.pos, team: p.team, price: p.price, canSelect: p.canSelect,
    v: gws.map(g => xpOf(p.id, g)),
  }));
}

function fixturesText(pid, gw) {
  const d = S.M.pred[pid]?.detail[gw];
  if (!d || !d.fixtures || !d.fixtures.length) return 'No match';
  return d.fixtures.map(f => `${T(f.opp).short} (${f.home ? 'H' : 'A'})`).join(', ');
}

function easeClass(lf, la) {
  const e = lf - la, c = S.easeCuts;
  if (!c) return 'f3';
  return e >= c[3] ? 'f5' : e >= c[2] ? 'f4' : e >= c[1] ? 'f3' : e >= c[0] ? 'f2' : 'f1';
}

const isFlagged = p => p.status !== 'a' || (p.chance != null && p.chance < 100) || (p.news && p.news.trim());
function flagOf(p) {
  if (p.status === 'a' && (p.chance == null || p.chance >= 100)) return '';
  const c = p.chance == null ? (p.status === 'd' ? 50 : 0) : p.chance;
  return c >= 50 ? `<span class="flag" title="Doubtful">!</span>` : `<span class="flag out" title="Expected to miss">✕</span>`;
}
const warnIcon = p => (p.news ? ` <span class="warn" title="${esc(p.news)}">⚠</span>` : '');
const STATUS = { i: ['Injured', 'st-i'], d: ['Doubtful', 'st-d'], s: ['Suspended', 'st-s'], u: ['Unavailable', 'st-u'], n: ['Not available', 'st-u'], a: ['Fit, flagged', 'st-d'] };
const statusTag = p => { const [l, c] = STATUS[p.status] || ['Flagged', 'st-d']; return `<span class="st ${c}">${l}</span>`; };
const playerAttrs = (p, extra = '') => `data-pid="${p.id}" tabindex="0" role="button" aria-label="${esc(p.name)}${extra ? ', ' + esc(extra) : ''}. Show details"`;

// ---------- pitch ----------
function card(pp, gw, lu, mark) {
  const p = P(pp.id);
  const isC = lu && lu.captain.id === pp.id, isV = lu && lu.vice.id === pp.id;
  const badge = isC ? '<span class="badge">C</span>' : isV ? '<span class="badge v">V</span>' : '';
  return `<div class="pc ${mark || ''}" ${playerAttrs(p, `${f1(xpOf(pp.id, gw))} points${isC ? ', captain' : ''}`)}>${flagOf(p)}${badge}
    <div class="nm">${esc(p.name)}</div>
    <div class="fx">${esc(fixturesText(pp.id, gw))}</div>
    <div class="xp">${f1(xpOf(pp.id, gw))}</div>
    <div class="pr">${money(p.price)}</div></div>`;
}

function pitchHTML(lu, gw, marks = {}) {
  const rows = [1, 2, 3, 4].map(pos => lu.xi.filter(p => p.pos === pos).map(p => card(p, gw, lu, marks[p.id])).join(''));
  const hasIn = Object.values(marks).includes('in');
  return `<div class="pitch" role="group" aria-label="Starting eleven">${rows.map(r => `<div class="prow">${r}</div>`).join('')}</div>
    <div class="bench" role="group" aria-label="Substitutes"><div class="lbl">Bench, in the order they come on</div><div class="prow">${lu.bench.map(p => card(p, gw, null, marks[p.id])).join('')}</div></div>
    <div class="legend-row"><span><span class="k">C</span>Captain (double points)</span><span><span class="k v">V</span>Vice-captain</span><span><span class="k w">!</span>Injury doubt</span>${hasIn ? '<span><span class="k n"> </span>New signing</span>' : ''}<span>Numbers are predicted points</span></div>`;
}

// ---------- header ----------
function renderStatus() {
  const D = S.D, ev = D.events.find(e => e.id === D.nextGW);
  const el = $('deadline');
  if (!ev) { el.innerHTML = ''; return; }
  const dt = new Date(ev.deadline), ms = dt - Date.now();
  const when = dt.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5) % 24, m = Math.floor(ms / 6e4) % 60;
  const cd = ms <= 0 ? 'passed' : d >= 1 ? `${d}d ${h}h left` : `${h}h ${m}m left`;
  el.classList.toggle('soon', ms > 0 && ms < 864e5);
  el.innerHTML = `<b>GW${D.nextGW} deadline</b><span><span class="full">${when} · </span><span class="cd">${cd}</span></span>`;
  el.title = `Gameweek ${D.nextGW} deadline: ${when}. FPL data updated ${agoText(D.loadedAt)}.`;
  const age = $('data-age');
  if (age) age.textContent = `FPL data updated ${agoText(D.loadedAt)}${HOSTED ? ' (refreshed every few hours)' : ''}.`;
}

function agoText(t) {
  const m = Math.max(0, Math.round((Date.now() - t.getTime()) / 6e4));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return t.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// ---------- player details ----------
let lastFocus = null;
function openModal(id) {
  lastFocus = document.activeElement;
  $(id).classList.remove('hidden');
  document.body.classList.add('modal-open');
  $(id).querySelector('.modal-x')?.focus();
}
function closeModals() {
  const open = document.querySelector('.modal:not(.hidden)');
  if (!open) return;
  document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
  document.body.classList.remove('modal-open');
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}

function openPlayer(pid) {
  const p = P(pid), r = S.M.pred[pid];
  if (!p || !r) return;
  const g = S.D.nextGW, d = r.detail[g] || {};
  const gws = horizonGWs(g, 5);
  const maxXp = Math.max(1, ...gws.map(gg => r.xp[gg] || 0));
  const comp = [
    ['Playing time', d.app], ['Goals', d.goals], ['Assists', d.assists], ['Clean sheet', d.cs],
    ['Goals conceded', d.gc], ['Saves', d.saves], ['Defensive actions', d.dc], ['Bonus points', d.bonus], ['Yellow cards', d.cards],
  ].filter(([, v]) => v != null && Math.abs(v) >= 0.05);
  const maxC = Math.max(0.5, ...comp.map(([, v]) => Math.abs(v)));
  const inSquad = S.team.ids.includes(pid);
  const last = p.past && p.past.length ? p.past[p.past.length - 1] : null;
  const playChance = (r.p60 ?? 0) * (r.avail[g] ?? 1);

  $('modal-body').innerHTML = `
    <div class="pm-head"><h2 id="modal-title">${esc(p.name)}</h2>${`${p.first} ${p.second}`.trim() !== p.name ? `<div class="muted small">${esc(p.first)} ${esc(p.second)}</div>` : ''}
      <div class="sub"><span>${esc(T(p.team).name)}</span><span>${POS_LONG[p.pos]}</span><span>${money(p.price)}</span><span>Owned by ${p.selected.toFixed(1)}%</span></div></div>
    ${p.news ? `<div class="pm-news">${statusTag(p)} ${esc(p.news)}${p.chance != null ? ` <b>(${p.chance}% chance of playing)</b>` : ''}</div>` : ''}
    <div class="pm-big"><b>${f1(r.xp[g])}</b><span>predicted points in GW${g}<br><span class="muted">${esc(fixturesText(pid, g))}</span></span></div>
    <div class="pm-sec"><h3>Next ${gws.length} gameweeks</h3>
      ${gws.map(gg => `<div class="hbar"><span>GW${gg} · ${esc(fixturesText(pid, gg))}</span><span class="b"><i style="width:${(100 * (r.xp[gg] || 0) / maxXp).toFixed(0)}%"></i></span><span class="v">${f1(r.xp[gg])}</span></div>`).join('')}
    </div>
    <div class="pm-sec"><h3>Where the GW${g} points come from</h3>
      ${comp.length ? comp.map(([k, v]) => `<div class="hbar"><span>${k}</span><span class="b"><i class="${v < 0 ? 'neg' : ''}" style="width:${(100 * Math.abs(v) / maxC).toFixed(0)}%"></i></span><span class="v">${v < 0 ? '' : '+'}${f1(v)}</span></div>`).join('') : `<p class="muted small">${d.fixtures && d.fixtures.length ? 'Not expected to play, so no points are predicted.' : 'No match this gameweek.'}</p>`}
      ${d.txCut >= 0.05 ? `<p class="muted small">Includes a cut of ${f1(d.txCut)} pts because many managers are selling him this week. In past seasons that often meant a knock or lost place before any official news.</p>` : ''}
    </div>
    <div class="pm-sec"><h3>Key numbers for GW${g}</h3>
      <div class="kv">
        <div><b>${pct(playChance)}</b><span>Chance he plays 60+ minutes</span></div>
        <div><b>${Math.round(d.mins || 0)}</b><span>Expected minutes</span></div>
        ${p.pos !== 1 ? `<div><b>${pct(1 - Math.exp(-(d.xg || 0)))}</b><span>Chance he scores</span></div><div><b>${pct(1 - Math.exp(-(d.xa || 0)))}</b><span>Chance of an assist</span></div>` : ''}
        ${p.pos <= 3 ? `<div><b>${pct(d.csProb || 0)}</b><span>Team clean-sheet chance</span></div>` : ''}
      </div>
    </div>
    <div class="pm-sec"><h3>Record</h3>
      <div class="kv">
        <div><b>${p.totalPoints}</b><span>Points this season</span></div>
        <div><b>${p.form.toFixed(1)}</b><span>Form (avg pts, last 30 days)</span></div>
        <div><b>${p.minutes}</b><span>Minutes this season</span></div>
        ${last ? `<div><b>${last.pts}</b><span>Points in ${esc(last.season)} (${p.pos <= 2 ? `${last.cs} clean sheets` : `${last.g} goals, ${last.a} assists`})</span></div>` : '<div><b>–</b><span>No previous Premier League season</span></div>'}
      </div>
    </div>
    <div class="pm-actions"><button class="btn ${inSquad ? 'ghost' : ''}" id="pm-squad">${inSquad ? 'Remove from my team' : 'Add to my team'}</button><button class="btn ghost" id="pm-close">Close</button></div>`;
  $('pm-squad').onclick = () => {
    closeModals();
    if (inSquad) { S.team.ids = S.team.ids.filter(i => i !== pid); saveTeam(); renderSquad(); toast(`Removed ${p.name} from your team`); }
    else { S.team.manual = true; addPlayer(pid, true); }
  };
  $('pm-close').onclick = closeModals;
  openModal('modal');
}

// ---------- Best team ----------
function initBest() {
  $('best-gw').innerHTML = S.targets.map(g => `<option value="${g}">GW${g}${g === S.D.nextGW ? ' (next)' : ''}</option>`).join('');
  $('best-gw').onchange = () => { renderTopPicks(); runBest(); };
  initSeg('best-h', runBest);
  initSeg('top-pos', renderTopPicks);
  $('best-budget').onchange = () => {
    const b = +$('best-budget').value;
    if (!(b >= 80 && b <= 120)) { $('best-budget').value = '100.0'; toast('Budget must be between £80m and £120m'); }
    runBest();
  };
  if (!read('fpl.welcomed')) $('welcome').classList.remove('hidden');
  const done = () => { $('welcome').classList.add('hidden'); store('fpl.welcomed', '1'); };
  $('welcome-close').onclick = done;
  $('welcome').querySelector('a').addEventListener('click', done);
}

async function runBest() {
  const gw = +$('best-gw').value, h = segVal('best-h') || 1, budget = +$('best-budget').value || 100;
  const out = $('best-out');
  out.innerHTML = '<div class="card"><div class="inline-loading"><div class="spinner"></div>Finding the best team…</div></div>';
  await sleep(20);
  const gws = horizonGWs(gw, h);
  const res = buildSquad(makePool(gw, h), { budget, weights: weights(gws.length) });
  if (!res) { out.innerHTML = '<div class="card msg-err">No legal squad fits that budget. Try a higher budget.</div>'; return; }
  const lu = lineup(res.squad, 0);
  const horizonTotal = gws.reduce((s, g, i) => s + lineup(res.squad, i).total, 0);
  out.innerHTML = `
    <div class="hero">
      <div class="big"><b>${f1(lu.total)}</b><span>predicted points in GW${gw}</span></div>
      <div class="facts">
        <div>Captain<b>${esc(P(lu.captain.id).name)}</b></div>
        <div>Vice-captain<b>${esc(P(lu.vice.id).name)}</b></div>
        <div>Formation<b>${lu.formation}</b></div>
        <div>Squad cost<b>${money(res.cost)}</b></div>
        ${gws.length > 1 ? `<div>GW${gws[0]}–${gws[gws.length - 1]} total<b>${f1(horizonTotal)} pts</b></div>` : ''}
      </div>
      <div class="note">${gws.length > 1 ? `Picked to do well across ${rangeText(gws)}, not just one week.` : 'Best for this one gameweek, like a Free Hit. For a squad to keep, choose "3 weeks".'} Tap a player to see why.</div>
    </div>
    ${pitchHTML(lu, gw)}`;
}

function renderTopPicks() {
  const gw = +$('best-gw').value, pos = segVal('top-pos') || 3;
  const list = Object.values(S.D.players).filter(p => p.pos === pos && p.canSelect)
    .map(p => ({ p, x: xpOf(p.id, gw) })).sort((a, b) => b.x - a.x).slice(0, 10);
  $('best-top').innerHTML = list.map(({ p, x }, i) => `<div class="prow-item" ${playerAttrs(p, `${f1(x)} points`)}>
      <span class="rk">${i + 1}</span>
      <span class="who"><b>${esc(p.name)}${warnIcon(p)}</b><span>${esc(T(p.team).short)} · ${esc(fixturesText(p.id, gw))}</span></span>
      <span class="price">${money(p.price)}</span><span class="pts">${f1(x)}</span></div>`).join('');
}

// ---------- My team ----------
function loadTeam() {
  try { return JSON.parse(localStorage.getItem('fpl.team')) || { ids: [], bank: 0, ft: 1 }; } catch { return { ids: [], bank: 0, ft: 1 }; }
}
function saveTeam() { store('fpl.team', JSON.stringify(S.team)); }
function teamMsg(text, cls = '') { $('team-msg').innerHTML = text ? `<p class="${cls}" style="margin:10px 0 0">${text}</p>` : ''; }

// Accent- and case-free text, so "odegaard" finds Ødegaard and "nunez" finds Núñez.
const FOLD = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ł: 'l', ı: 'i', ð: 'd', þ: 'th' };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[øæœßđłıðþ]/g, c => FOLD[c]);

// Why a player can't go into the squad right now (null if they can).
function addBlock(p) {
  const ids = S.team.ids;
  if (ids.includes(p.id)) return 'Already in your squad';
  if (ids.length >= 15) return 'Squad is full';
  if (ids.filter(i => P(i).pos === p.pos).length >= SQUAD_COUNTS[p.pos]) return `You have ${SQUAD_COUNTS[p.pos]} ${POS_LONG[p.pos].toLowerCase()}s`;
  if (ids.filter(i => P(i).team === p.team).length >= 3) return `3 ${T(p.team).short} players already`;
  return null;
}

function addMatches() {
  const q = fold($('add-player').value.trim()), pos = segVal('add-pos'), g = S.D.nextGW;
  const need = pos => S.team.ids.filter(i => P(i).pos === pos).length < SQUAD_COUNTS[pos];
  let list = Object.values(S.D.players).filter(p => p.canSelect && (!pos || p.pos === pos));
  if (!q) {
    // No search yet: best picks for the positions still to fill
    if (!pos) list = list.filter(p => need(p.pos));
    list = list.filter(p => !addBlock(p));
    return { q, rows: list.map(p => ({ p, rank: 0, xp: xpOf(p.id, g) })).sort((a, b) => b.xp - a.xp).slice(0, 8) };
  }
  const words = q.split(/\s+/);
  const rows = [];
  for (const p of list) {
    if (!S.searchKey[p.id]) S.searchKey[p.id] = fold(`${p.name} ${p.first} ${p.second} ${T(p.team).name} ${T(p.team).short}`);
    const key = S.searchKey[p.id], tokens = key.split(/[\s.'-]+/);
    // Each word must start a word in the name/club, or (3+ letters) appear anywhere in it
    if (!words.every(w => tokens.some(t => t.startsWith(w)) || (w.length >= 3 && key.includes(w)))) continue;
    const web = fold(p.name);
    const rank = web.startsWith(q) ? 0 : tokens.some(t => t.startsWith(words[0])) ? 1 : 2;
    rows.push({ p, rank, blocked: addBlock(p) ? 1 : 0, xp: xpOf(p.id, g) });
  }
  rows.sort((a, b) => a.rank - b.rank || a.blocked - b.blocked || b.xp - a.xp);
  return { q, rows: rows.slice(0, 10), total: rows.length };
}

function renderAddResults() {
  if ($('squad-editor').classList.contains('hidden')) return;
  const { q, rows, total } = addMatches(), g = S.D.nextGW;
  $('add-hint').textContent = q
    ? (rows.length ? `${total > rows.length ? `Top ${rows.length} of ${total} matches` : `${rows.length} ${rows.length === 1 ? 'match' : 'matches'}`}. Press Enter or tap Add.` : '')
    : 'Best picks for the positions you still need. Or search above.';
  $('add-results').innerHTML = rows.length ? rows.map(({ p, xp }) => {
    const why = addBlock(p);
    return `<div class="add-row${why ? ' blocked' : ''}" role="listitem">
      <span class="who" ${playerAttrs(p)}><b>${esc(p.name)}${warnIcon(p)}</b><span>${T(p.team).short} · ${POS_NAME[p.pos]} · ${money(p.price)}</span>${why ? `<em>${esc(why)}</em>` : ''}</span>
      <span class="pts" title="Predicted points next gameweek">${f1(xp)}</span>
      <button class="btn sm${why ? ' ghost' : ''}" data-add="${p.id}" ${why ? 'disabled' : ''} aria-label="Add ${esc(p.name)}">${why ? 'Add' : '+ Add'}</button>
    </div>`;
  }).join('') : `<div class="empty" style="padding:20px 10px"><b>No players found</b>Check the spelling, or try their club name. Only players in this season's FPL game are listed.</div>`;
  $('add-results').querySelectorAll('[data-add]').forEach(b => b.onclick = () => {
    addPlayer(+b.dataset.add);
    $('add-player').value = '';
    renderAddResults();
    if (!$('squad-editor').classList.contains('hidden')) $('add-player').focus();
  });
}

function initMyTeam() {
  S.searchKey = {};
  $('add-player').addEventListener('input', renderAddResults);
  $('add-player').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const first = $('add-results').querySelector('[data-add]:not([disabled])');
    if (first) first.click();
    else if ($('add-player').value.trim()) teamMsg('None of those players can be added. See the reason under each name.', 'msg-err');
  });
  initSeg('add-pos', renderAddResults);
  $('import-form').addEventListener('submit', e => { e.preventDefault(); importTeam(); });
  $('build-manual').onclick = () => { S.team.manual = true; saveTeam(); renderSquad(); $('add-player').focus(); };
  $('clear-team').onclick = () => {
    if (S.team.manual && S.team.ids.length && !confirm('Start again? This clears the players you picked.')) return;
    S.team = { ids: [], bank: 0, ft: 1, entryId: S.team.entryId };
    saveTeam(); $('advice').innerHTML = ''; teamMsg(''); renderSquad();
    $('team-id').focus();
  };
  $('bank').value = (S.team.bank || 0).toFixed(1);
  $('ft').value = String(S.team.ft ?? 1);
  if (S.team.entryId) $('team-id').value = S.team.entryId;
  $('bank').onchange = () => { S.team.bank = Math.max(0, +$('bank').value || 0); saveTeam(); scheduleAnalyse(); };
  $('ft').onchange = () => { S.team.ft = +$('ft').value; saveTeam(); scheduleAnalyse(); };
  initSeg('team-h', () => { renderSquad(); scheduleAnalyse(); });
  S.team.ids = S.team.ids.filter(id => S.D.players[id]);
  renderSquad();
  if (S.team.ids.length === 15) analyse();
}

let analyseTimer;
function scheduleAnalyse() { clearTimeout(analyseTimer); analyseTimer = setTimeout(analyse, 250); }

function addPlayer(id, fromModal = false) {
  const ids = S.team.ids, p = P(id);
  const fail = m => { teamMsg(m, 'msg-err'); if (fromModal) toast(m); };
  if (ids.includes(id)) return fail(`${p.name} is already in your squad.`);
  if (ids.length >= 15) return fail('Your squad already has 15 players. Remove one first.');
  if (ids.filter(i => P(i).pos === p.pos).length >= SQUAD_COUNTS[p.pos]) return fail(`You already have ${SQUAD_COUNTS[p.pos]} ${POS_LONG[p.pos].toLowerCase()}s.`);
  if (ids.filter(i => P(i).team === p.team).length >= 3) return fail(`You can only have 3 players from ${T(p.team).name}.`);
  if (!S.team.ids.length) S.team.manual = true;
  ids.push(id); saveTeam(); renderSquad(); teamMsg('');
  toast(`Added ${p.name} (${ids.length}/15)`);
  if (ids.length === 15) analyse();
}

// The squad as optimiser players, with predicted points for each gameweek in gws.
const squadPool = (ids, gws) => ids.map(P).filter(Boolean).map(p => ({ id: p.id, pos: p.pos, team: p.team, price: p.price, v: gws.map(g => xpOf(p.id, g)) }));

// Predicted points for the current squad (best line-up + captain), shown at the top of My team.
function teamProjectionHTML(ids) {
  if (ids.length !== 15) return `<div class="team-proj pending"><b>${ids.length}/15</b><span>Pick all 15 players to see how many points your team is predicted to score.</span></div>`;
  const g = S.D.nextGW, h = segVal('team-h') || 3, gws = horizonGWs(g, h);
  const squad = squadPool(ids, gws);
  const lus = gws.map((_, i) => lineup(squad, i));
  const lu = lus[0];
  if (!lu) return '';
  const total = lus.reduce((s, l) => s + (l ? l.total : 0), 0);
  return `<div class="team-proj">
      <div class="tp main"><b>${f1(lu.total)}</b><span>predicted points in GW${g}</span></div>
      ${gws.length > 1 ? `<div class="tp"><b>${f1(total)}</b><span>GW${gws[0]}–${gws[gws.length - 1]} total</span></div>` : ''}
      <div class="tp"><b>${esc(P(lu.captain.id).name)}</b><span>best captain</span></div>
      <div class="tp hide-sm"><b>${lu.formation}</b><span>best formation</span></div>
    </div>
    <p class="muted small tp-note">Assumes you pick your best line-up and captain each week.</p>`;
}

function squadAlertsHTML() {
  const flagged = S.team.ids.map(P).filter(p => p && isFlagged(p));
  if (!flagged.length) return '';
  return `<div class="card alerts"><b>${plural(flagged.length, 'player')} in your squad ${flagged.length === 1 ? 'has' : 'have'} injury or team news</b><ul>${flagged.map(p => `<li>${statusTag(p)} <b>${esc(p.name)}</b>${p.chance != null ? ` (${p.chance}% chance of playing)` : ''}: ${esc(p.news || 'no details')}</li>`).join('')}</ul></div>`;
}

function renderSquad() {
  const ids = [...S.team.ids].sort((a, b) => P(a).pos - P(b).pos || P(b).price - P(a).price);
  const started = ids.length > 0 || !!S.team.manual;
  $('mt-start').classList.toggle('hidden', started);
  $('mt-main').classList.toggle('hidden', !started);
  if (S.inited) renderNews();
  if (!started) return;
  const g = S.D.nextGW, h = segVal('team-h') || 3, gws = horizonGWs(g, h);
  const cost = ids.reduce((s, id) => s + P(id).price, 0);
  const need = [1, 2, 3, 4].map(pos => SQUAD_COUNTS[pos] - ids.filter(i => P(i).pos === pos).length)
    .map((n, i) => (n > 0 ? `${n} ${POS_LONG[i + 1].toLowerCase()}${n > 1 ? 's' : ''}` : '')).filter(Boolean);
  $('team-name').textContent = S.team.name || 'Your squad';
  $('team-sum').textContent = `${ids.length} of 15 players · squad value ${money(cost)}${S.team.entryId && !S.team.manual ? ` · team ID ${S.team.entryId}` : ''}`;
  $('squad-alerts').innerHTML = squadAlertsHTML();
  $('team-proj').innerHTML = teamProjectionHTML(ids);
  const full = ids.length === 15;
  $('squad-editor').classList.toggle('hidden', full);
  $('squad-need').textContent = full ? '' : `${ids.length} of 15 picked. Still need ${need.join(', ')}. Max 3 players per club.`;
  renderAddResults();
  $('squad-count').textContent = `${ids.length} players · ${money(cost)}`;
  if (!full) $('squad-box').open = true;
  if (!ids.length) { $('squad-list').innerHTML = '<p class="muted">No players yet. Search for a player above, or tap any player in the app and choose "Add to my team".</p>'; }
  else {
    $('squad-list').innerHTML = [1, 2, 3, 4].map(pos => {
      const list = ids.filter(id => P(id).pos === pos);
      if (!list.length) return '';
      return `<div class="squad-group"><h4>${POS_LONG[pos]}s</h4>${list.map(id => {
        const p = P(id);
        return `<div class="sq" ${playerAttrs(p)}><span class="who"><b>${esc(p.name)}${warnIcon(p)}</b><span>${T(p.team).short} · ${esc(fixturesText(id, g))}</span></span>
          <span class="price">${money(p.price)}</span>
          <span class="pts" title="Predicted points: next gameweek / next ${gws.length}">${f1(xpOf(id, g))}${gws.length > 1 ? `<span class="muted small"> / ${f1(gws.reduce((s, gg) => s + xpOf(id, gg), 0))}</span>` : ''}</span>
          <button class="x" data-rm="${id}" aria-label="Remove ${esc(p.name)}" title="Remove">×</button></div>`;
      }).join('')}</div>`;
    }).join('') + `<p class="muted small" style="margin-top:10px">Points shown: next gameweek${gws.length > 1 ? ` / next ${gws.length} gameweeks` : ''}.</p>`;
  }
  $('squad-list').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => {
    const p = P(+b.dataset.rm);
    S.team.ids = S.team.ids.filter(i => i !== +b.dataset.rm); S.team.manual = true; saveTeam(); renderSquad();
    $('advice').innerHTML = ''; toast(`Removed ${p.name}`);
  });
  if (!full) $('advice').innerHTML = '';
}

function estimateFreeTransfers(history) {
  const chips = {};
  for (const c of history.chips || []) chips[c.event] = c.name;
  const cur = [...(history.current || [])].sort((a, b) => a.event - b.event);
  let ft = 0;
  cur.forEach((h, i) => {
    if (i === 0) { ft = 1; return; }
    const chip = chips[h.event];
    if (chip !== 'wildcard' && chip !== 'freehit') ft = Math.max(0, ft - h.event_transfers);
    ft = Math.min(5, ft + 1);
  });
  return Math.max(1, ft);
}

async function importTeam() {
  const id = ($('team-id').value || '').trim();
  const err = m => { $('team-id').setAttribute('aria-invalid', 'true'); toast(m); showImportError(m); };
  if (!/^\d{1,10}$/.test(id)) return err('Your team ID is a number, e.g. 1234567.');
  const gw = S.D.currentGW;
  if (!gw) return err('The season hasn\'t started yet, so there\'s no team to load. Pick your players yourself instead.');
  $('team-id').removeAttribute('aria-invalid');
  const btn = $('team-import'); btn.disabled = true; btn.textContent = 'Loading…';
  try {
    const [entry, history] = await Promise.all([fetchFPL(`entry/${id}/`, true), fetchFPL(`entry/${id}/history/`, true)]);
    let picks = await fetchFPL(`entry/${id}/event/${gw}/picks/`, true);
    if (picks.active_chip === 'freehit' && gw > 1) picks = await fetchFPL(`entry/${id}/event/${gw - 1}/picks/`, true);
    S.team = {
      ids: picks.picks.map(p => p.element).filter(e => S.D.players[e]), bank: (picks.entry_history?.bank ?? 0) / 10,
      ft: estimateFreeTransfers(history), entryId: id, name: entry.name, manual: false,
    };
    saveTeam();
    $('bank').value = S.team.bank.toFixed(1);
    $('ft').value = String(S.team.ft);
    showImportError('');
    renderSquad();
    teamMsg(`Loaded <b>${esc(entry.name)}</b>. Free transfers are our best guess from your history, so check them above. Transfers you've already made for GW${S.D.nextGW} won't show until the deadline passes.`, 'muted');
    analyse();
  } catch (e) {
    err(e.status === 404 ? 'We couldn\'t find that team. Check the ID and try again.' : e.message);
  } finally { btn.disabled = false; btn.textContent = 'Load my team'; }
}
function showImportError(m) {
  let el = $('import-err');
  if (!el) { el = document.createElement('p'); el.id = 'import-err'; el.className = 'msg-err small'; el.setAttribute('role', 'alert'); $('import-form').after(el); }
  el.textContent = m;
}

// Every move worth showing, our pick first, then the rest by net points (after any -4 hits).
function adviceCandidates(A, ft) {
  const hitsFor = n => 4 * Math.max(0, n - ft);
  const list = [], seen = new Set();
  const push = (moves, gain) => {
    const n = moves ? moves.out.length : 0;
    const key = moves ? moves.out.map(p => p.id).sort().join(',') + '>' + moves.in.map(p => p.id).sort().join(',') : 'save';
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ n, moves, gain, hits: hitsFor(n) });
  };
  push(A.best.moves, A.best.gain);
  A.options.forEach(o => push(o.moves, o.gain));
  A.singles.forEach(s => push(s, s.gain));
  A.doubles.forEach(d => push(d, d.gain));
  const [first, ...rest] = list;
  rest.sort((a, b) => (b.gain - b.hits) - (a.gain - a.hits));
  return [first, ...rest];
}

async function analyse() {
  const out = $('advice');
  if (S.team.ids.length !== 15) return;
  S.team.bank = +$('bank').value || 0; S.team.ft = +$('ft').value; saveTeam();
  out.innerHTML = '<div class="card"><div class="inline-loading"><div class="spinner"></div>Checking every possible transfer…</div></div>';
  await sleep(30);
  const g = S.D.nextGW, h = segVal('team-h') || 3, gws = horizonGWs(g, h), w = weights(gws.length);
  const pool = makePool(g, h);
  const A = advise(pool, S.team.ids, { bank: S.team.bank, freeTransfers: S.team.ft, weights: w });
  const token = {};
  S.adv = { A, g, gws, ft: S.team.ft, bank: S.team.bank, cands: adviceCandidates(A, S.team.ft), idx: 0, state: 'show', wc: null, token };
  renderAdvice();

  await sleep(20);
  const budget = S.team.bank + A.squad.reduce((s, p) => s + p.price, 0);
  const wc = buildSquad(pool, { budget, weights: w });
  if (S.adv.token !== token) return; // a newer analysis replaced this one
  S.adv.wc = wc ? { squad: wc.squad, diff: wc.value - A.V0, budget } : 'none';
  fillWildcard();
}

function fillWildcard() {
  const box = $('wc-box'), V = S.adv;
  if (!box || !V || !V.wc) return;
  if (V.wc === 'none') { box.remove(); return; }
  const { diff, budget, squad } = V.wc;
  box.innerHTML = `<h2>Should you use a wildcard?</h2>
    <p>${diff > 12 ? '<b>Worth considering.</b> ' : '<b>Probably not.</b> '}The best squad you could build with your ${money(budget)} is predicted to score <b>${f1(diff)} more points</b> than your current squad over ${rangeText(V.gws)}.
    ${diff > 12 ? 'That is a big gap. If you still have a wildcard, now could be a good time.' : 'That is too small to justify a wildcard. Normal transfers will do.'}</p>
    <details><summary class="small good" style="font-weight:650">Show the wildcard squad</summary><div style="margin-top:10px">${pitchHTML(lineup(squad, 0), V.g)}</div></details>`;
}

const moveListHTML = m => m.out.map((o, i) => `<div class="move"><span class="o">Sell <b>${esc(P(o.id).name)}</b> ${money(o.price)}</span><span class="arrow" aria-hidden="true">→</span><span class="i">Buy <b ${playerAttrs(P(m.in[i].id))}>${esc(P(m.in[i].id).name)}</b> ${T(P(m.in[i].id).team).short} · ${money(m.in[i].price)}</span></div>`).join('');
const spentOn = m => (m ? m.in.reduce((s, p) => s + p.price, 0) - m.out.reduce((s, p) => s + p.price, 0) : 0);

function verdictHTML(V) {
  const { A, g, gws, ft } = V, range = rangeText(gws), b = V.cands[V.idx], ours = V.idx === 0;
  const net = b.gain - b.hits, count = V.cands.length;
  const eyebrow = ours ? `Our advice for GW${g}` : `Another option · ${V.idx + 1} of ${count}`;
  const nav = `<div class="adv-actions">
      ${b.n ? `<button class="btn" data-act="accept">Accept ${b.n === 1 ? 'transfer' : `${b.n} transfers`}</button>` : ''}
      ${count > 1 ? `<button class="btn ghost" data-act="next">${b.n ? 'Suggest another' : 'Suggest a transfer anyway'}</button>` : ''}
      ${!ours ? '<button class="btn ghost" data-act="ours">Back to our pick</button>' : ''}
      <button class="btn ghost" data-act="reject">${b.n ? 'Reject' : 'Dismiss'}</button>
    </div>`;
  if (b.n === 0) {
    const s = A.singles[0];
    return `<div class="card verdict roll"><div class="eyebrow">${eyebrow}</div><div class="big">${ft === 0 ? 'No transfers this week' : 'Save your free transfer this week'}</div>
      <p>${ours ? 'No transfer improves your team by enough to be worth using it now.' : 'Keeping your team as it is.'}${ft === 0 ? ' You have no free transfers left this week, so any move would cost 4 points. You get 1 free transfer next week.' : ft < 5 ? ` If you save it, you'll have <b>${plural(Math.min(5, ft + 1), 'free transfer')}</b> next week.` : ''}</p>
      ${ours && s ? `<p class="why">The best move available, ${esc(P(s.out[0].id).name)} → ${esc(P(s.in[0].id).name)}, would only add ${f1(s.gain)} points over ${range}.</p>` : ''}
      ${nav}</div>`;
  }
  const spent = spentOn(b.moves);
  const left = V.bank - spent;
  return `<div class="card verdict${ours ? '' : ' alt'}"><div class="eyebrow">${eyebrow}</div><div class="big">Make ${plural(b.n, 'transfer')}</div>
    ${moveListHTML(b.moves)}
    <p><span class="gain-pill${net < 0 ? ' neg' : ''}">${net >= 0 ? '+' : '−'}${f1(Math.abs(net))} points</span> predicted over ${range}${b.hits ? `, after the −${b.hits} point hit` : ''}.</p>
    <p class="why">${b.hits ? `You only have ${plural(ft, 'free transfer')}, so this costs a ${b.hits}-point hit.` : b.n === ft ? `Uses your ${ft === 1 ? 'free transfer' : `${ft} free transfers`}.` : `Uses ${b.n} of your ${ft} free transfers.`}
      ${left < -0.05 ? '' : ` You'll have ${money(Math.max(0, left))} left in the bank.`}${!ours && net < (V.cands[0].gain - V.cands[0].hits) ? ' Our first pick is predicted to score more.' : ''}</p>
    ${nav}</div>`;
}

function renderAdvice() {
  const V = S.adv, out = $('advice');
  if (!V || !out) return;
  const { A, g, gws } = V, range = rangeText(gws);
  const current = () => squadPool(S.team.ids, gws);
  let top, lu, marks = {}, title, full = V.state === 'show';

  if (V.state === 'accepted') {
    const m = V.accepted.moves;
    m.in.forEach(p => { marks[p.id] = 'in'; });
    top = `<div class="card verdict done"><div class="eyebrow">Done</div><div class="big">${V.accepted.n === 1 ? 'Transfer' : 'Transfers'} added to your team</div>
      ${moveListHTML(m)}
      <p class="why">Your squad, points and line-up on this page now include ${m.in.map(p => `<b>${esc(P(p.id).name)}</b>`).join(' and ')}.
        This app can't change your real FPL team, so make the same ${V.accepted.n === 1 ? 'transfer' : 'transfers'} on the FPL website or app before the deadline.</p>
      <div class="adv-actions"><button class="btn" data-act="again">Get new advice</button><button class="btn ghost" data-act="undo">Undo</button></div></div>`;
    lu = lineup(current(), 0);
    title = `Your best line-up for GW${g}`;
  } else if (V.state === 'rejected') {
    top = `<div class="card adv-off"><div><b>Advice hidden.</b> <span class="muted">Your team hasn't changed.</span></div>
      <div class="adv-actions"><button class="btn ghost sm" data-act="show">Show advice again</button>${V.cands.length > 1 ? '<button class="btn ghost sm" data-act="next">Suggest something else</button>' : ''}</div></div>`;
    lu = lineup(current(), 0);
    title = `Your best line-up for GW${g}`;
  } else {
    const b = V.cands[V.idx];
    let after = [...A.squad];
    if (b.moves) {
      const outIds = new Set(b.moves.out.map(p => p.id));
      after = after.filter(p => !outIds.has(p.id)).concat(b.moves.in);
      b.moves.in.forEach(p => { marks[p.id] = 'in'; });
    }
    top = verdictHTML(V);
    lu = lineup(after, 0);
    title = `Your best line-up for GW${g}${b.moves ? ` (if you make ${b.n === 1 ? 'this transfer' : 'these transfers'})` : ''}`;
  }

  const optCard = o => {
    const net = o.gain - o.hits;
    const t = o.n === 0 ? 'Save transfer' : o.n === 1 ? 'Best single transfer' : 'Best two transfers';
    return `<div class="opt ${o === A.best ? 'best' : ''}"><div class="t">${t}${o === A.best ? ' ✓' : ''}</div>
      <div class="net ${net >= 0 ? 'good' : 'bad'}">${o.n === 0 ? '0.0' : (net >= 0 ? '+' : '') + f1(net)} pts</div>
      <div class="small muted">${o.n === 0 ? 'Keep the transfer for later' : o.hits ? `+${f1(o.gain)} gained, −${o.hits} hit` : 'No points hit'}</div>
      ${o.moves ? o.moves.out.map((x, i) => `<div class="swap"><span class="o">${esc(P(x.id).name)}</span> → <span class="i">${esc(P(o.moves.in[i].id).name)}</span></div>`).join('') : ''}</div>`;
  };

  out.innerHTML = `
    ${top}
    ${lu ? `<div class="advice-sec">
      <h2>${title}</h2>
      <p class="muted">Predicted <b>${f1(lu.total)} points</b> · captain <b>${esc(P(lu.captain.id).name)}</b> · vice-captain ${esc(P(lu.vice.id).name)} · ${lu.formation}</p>
      ${pitchHTML(lu, g, marks)}
    </div>` : ''}
    ${full ? `<div class="advice-sec">
      <h2>Your options compared</h2>
      <p class="muted small">Points gained over ${range}, after any −4 hits. Later weeks count slightly less because predictions further ahead are less certain.</p>
      <div class="opt-grid">${A.options.map(optCard).join('')}</div>
    </div>
    <details class="card collapsible advice-sec">
      <summary><h2>Other transfers worth considering</h2></summary>
      <h3>Single transfers</h3>
      <div class="table-wrap"><table class="data"><thead><tr><th>Sell</th><th>Buy</th><th class="n hide-sm">Price</th><th class="hide-sm">Next match</th><th class="n">Gain</th></tr></thead><tbody>
        ${A.singles.map(s => `<tr data-pid="${s.in[0].id}"><td>${esc(P(s.out[0].id).name)}</td><td><b>${esc(P(s.in[0].id).name)}</b> <span class="pos-tag">${T(P(s.in[0].id).team).short}</span></td><td class="n hide-sm">${money(s.in[0].price)}</td><td class="small hide-sm">${esc(fixturesText(s.in[0].id, g))}</td><td class="n ${s.gain >= 0 ? 'good' : 'bad'}"><b>${s.gain >= 0 ? '+' : ''}${f1(s.gain)}</b></td></tr>`).join('')}</tbody></table></div>
      <h3 style="margin-top:16px">Pairs of transfers <span class="muted small">(gains before any −4 hit)</span></h3>
      <div class="table-wrap"><table class="data"><thead><tr><th>Sell</th><th>Buy</th><th class="n">Gain</th></tr></thead><tbody>
        ${A.doubles.map(d => `<tr><td>${d.out.map(o => esc(P(o.id).name)).join(' + ')}</td><td><b>${d.in.map(i => esc(P(i.id).name)).join(' + ')}</b></td><td class="n ${d.gain >= 0 ? 'good' : 'bad'}"><b>${d.gain >= 0 ? '+' : ''}${f1(d.gain)}</b></td></tr>`).join('')}</tbody></table></div>
    </details>
    <div class="card" id="wc-box"><h2>Should you use a wildcard?</h2><div class="inline-loading" style="padding:10px 0"><div class="spinner"></div>Working it out…</div></div>
    <p class="footnote">Sale prices use current prices. In FPL you only get half of any price rise since you bought a player, so your real budget may be slightly lower.</p>` : ''}`;
  if (full) fillWildcard();
  out.querySelectorAll('[data-act]').forEach(btn => { btn.onclick = () => adviceAction(btn.dataset.act); });
}

function adviceAction(act) {
  const V = S.adv;
  if (!V) return;
  const top = () => $('advice').scrollIntoView({ block: 'start', behavior: 'smooth' });
  if (act === 'next') { V.idx = V.state === 'rejected' && V.idx === 0 ? 1 : (V.idx + 1) % V.cands.length; V.state = 'show'; renderAdvice(); top(); return; }
  if (act === 'ours') { V.idx = 0; V.state = 'show'; renderAdvice(); return; }
  if (act === 'show') { V.state = 'show'; renderAdvice(); return; }
  if (act === 'reject') { V.state = 'rejected'; renderAdvice(); toast('Advice hidden'); return; }
  if (act === 'again') { S.undo = null; analyse(); return; }
  if (act === 'accept') {
    const b = V.cands[V.idx];
    if (!b || !b.moves) return;
    S.undo = { ids: [...S.team.ids], bank: S.team.bank, ft: S.team.ft, manual: S.team.manual };
    const outIds = new Set(b.moves.out.map(p => p.id));
    S.team.ids = S.team.ids.filter(id => !outIds.has(id)).concat(b.moves.in.map(p => p.id));
    S.team.bank = Math.max(0, Math.round((S.team.bank - spentOn(b.moves)) * 10) / 10);
    S.team.ft = Math.max(0, S.team.ft - b.n);
    S.team.manual = true;
    saveTeam();
    $('bank').value = S.team.bank.toFixed(1); $('ft').value = String(S.team.ft);
    V.state = 'accepted'; V.accepted = b;
    renderSquad(); renderAdvice(); top();
    toast(`Done: ${b.moves.in.map(p => P(p.id).name).join(' and ')} added to your team`);
    return;
  }
  if (act === 'undo' && S.undo) {
    Object.assign(S.team, S.undo); S.undo = null;
    saveTeam();
    $('bank').value = S.team.bank.toFixed(1); $('ft').value = String(S.team.ft);
    V.state = 'show';
    renderSquad(); renderAdvice(); toast('Transfer undone');
  }
}

// ---------- Fixtures ----------
function initFixtures() {
  // Every gameweek of the season: past ones show results, later ones the predicted chances.
  const cur = S.D.events.find(e => e.id === S.D.currentGW);
  const gws = S.D.events.map(e => e.id).sort((a, b) => a - b);
  const label = g => g === S.D.nextGW ? ' (next)' : g === S.D.currentGW && cur && !cur.finished ? ' (playing now)' : g < S.D.nextGW ? ' (played)' : '';
  $('fix-gw').innerHTML = gws.map(g => `<option value="${g}" ${g === S.D.nextGW ? 'selected' : ''}>Gameweek ${g}${label(g)}</option>`).join('');
  $('fix-gw').onchange = renderFixtures;
  const step = d => { const s = $('fix-gw'), i = s.selectedIndex + d; if (i >= 0 && i < s.options.length) { s.selectedIndex = i; renderFixtures(); } };
  $('fix-prev').onclick = () => step(-1);
  $('fix-next').onclick = () => step(1);
  $('fix-all').onclick = () => {
    const rows = [...$('fix-list').querySelectorAll('details.mrow')];
    const open = !rows.every(d => d.open);
    rows.forEach(d => { d.open = open; });
    syncFixAll();
  };
  $('fix-list').addEventListener('toggle', syncFixAll, true);
  $('fdr-box').open = read('fpl.fdrOpen') === '1';
  $('fdr-box').addEventListener('toggle', () => store('fpl.fdrOpen', $('fdr-box').open ? '1' : '0'));
  renderFixtures();
  renderFDR();
}

function syncFixAll() {
  const rows = [...$('fix-list').querySelectorAll('details.mrow')];
  $('fix-all').hidden = !rows.length;
  const allOpen = rows.length && rows.every(d => d.open);
  $('fix-all').textContent = allOpen ? 'Close all' : 'Open all';
  $('fix-all').setAttribute('aria-expanded', allOpen ? 'true' : 'false');
}

function scorerRows(teamId, fid, gw) {
  const list = [];
  for (const p of Object.values(S.D.players)) {
    if (p.team !== teamId || p.pos === 1) continue;
    const fx = S.M.pred[p.id]?.detail[gw]?.fixtures?.find(f => f.fid === fid);
    if (fx) list.push({ p, goal: 1 - Math.exp(-fx.xg), xp: fx.xp });
  }
  return { scorers: [...list].sort((a, b) => b.goal - a.goal).slice(0, 3), picks: [...list].sort((a, b) => b.xp - a.xp).slice(0, 2) };
}

// One match as a single row; tapping it opens the details underneath.
function matchRow(f, gw) {
  const H = T(f.h), A = T(f.a);
  const time = f.kickoff ? new Date(f.kickoff).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'TBC';
  const nm = t => `<span class="nm"><span class="full">${esc(t.name)}</span><span class="abbr">${esc(t.short)}</span></span>`;
  const names = `<span class="mh">${nm(H)}</span>`;
  const namesA = `<span class="ma">${nm(A)}</span>`;
  if (f.done) {
    return `<div class="mrow done" aria-label="${esc(H.name)} ${f.hs}, ${esc(A.name)} ${f.as}, full time">
      <span class="mt">FT</span>${names}<span class="ms final">${f.hs} – ${f.as}</span>${namesA}<span class="mx"></span></div>`;
  }
  const p = matchProbs(S.M.lamFx(f.id, f.h, f.a, true), S.M.lamFx(f.id, f.a, f.h, false));
  const withPlayers = S.targets.includes(gw);
  const side = team => {
    const { scorers, picks } = scorerRows(team.id, f.id, gw);
    return `<div><h4>Most likely ${esc(team.short)} scorers</h4>${scorers.map(s => `<div class="r" ${playerAttrs(s.p)}><span>${esc(s.p.name)}</span><span>${pct(s.goal)}</span></div>`).join('')}
      <h4 style="margin-top:8px">Best ${esc(team.short)} FPL picks</h4>${picks.map(s => `<div class="r" ${playerAttrs(s.p)}><span>${esc(s.p.name)}</span><span>${f1(s.xp)} pts</span></div>`).join('')}</div>`;
  };
  const fav = p.home > p.away ? H : A, favP = Math.max(p.home, p.away);
  const verdict = Math.abs(p.home - p.away) < 0.08 ? 'Too close to call' : `${esc(fav.name)} ${favP >= 0.6 ? 'big favourites' : favP >= 0.45 ? 'favourites' : 'slight favourites'}`;
  // Thin win/draw/loss strip under the row so the favourite shows even when closed
  const strip = `<span class="mstrip" aria-hidden="true"><i class="ph" style="width:${p.home * 100}%"></i><i class="pd" style="width:${p.draw * 100}%"></i><i class="pa" style="width:${p.away * 100}%"></i></span>`;
  return `<details class="mrow">
    <summary aria-label="${esc(H.name)} versus ${esc(A.name)}, ${time}. ${esc(H.name)} win ${pct(p.home)}, draw ${pct(p.draw)}, ${esc(A.name)} win ${pct(p.away)}.">
      <span class="mt">${f.started ? '<b class="bad">Live</b>' : time}</span>
      <span class="mh">${nm(H)}<b class="wp h${p.home > p.away ? ' fav' : ''}" title="${esc(H.name)} win">${pct(p.home)}</b></span>
      <span class="ms draw" title="Draw"><small>draw</small>${pct(p.draw)}</span>
      <span class="ma"><b class="wp a${p.away > p.home ? ' fav' : ''}" title="${esc(A.name)} win">${pct(p.away)}</b>${nm(A)}</span>
      <span class="mx" aria-hidden="true"></span>${strip}
    </summary>
    <div class="mbody">
      <p class="mverdict"><b>${verdict}</b> <span class="muted small">· expected goals ${esc(H.short)} ${f1(p.lh)} – ${f1(p.la)} ${esc(A.short)}</span></p>
      <div class="probbar" role="img" aria-label="${esc(H.name)} win ${pct(p.home)}, draw ${pct(p.draw)}, ${esc(A.name)} win ${pct(p.away)}">
        <i class="ph" style="width:${p.home * 100}%">${p.home >= 0.12 ? pct(p.home) : ''}</i><i class="pd" style="width:${p.draw * 100}%">${p.draw >= 0.12 ? pct(p.draw) : ''}</i><i class="pa" style="width:${p.away * 100}%">${p.away >= 0.12 ? pct(p.away) : ''}</i></div>
      <div class="problbl"><span>${esc(H.short)} win</span><span>Draw</span><span>${esc(A.short)} win</span></div>
      <div class="mstats">
        <div><b>${p.top.slice(0, 3).map(s => `${s.h}-${s.a}`).join(', ')}</b><span>Most likely scores</span></div>
        <div><b>${pct(p.csH)} / ${pct(p.csA)}</b><span>Clean sheet ${esc(H.short)} / ${esc(A.short)}</span></div>
        <div><b>${pct(p.over25)}</b><span>3 or more goals</span></div>
        <div><b>${pct(p.btts)}</b><span>Both teams score</span></div>
      </div>
      ${withPlayers ? `<div class="scorers">${side(H)}${side(A)}</div>` : ''}
      ${S.D.oddsLam && S.D.oddsLam[f.id] ? '<p class="odds-note">Includes the bookmakers\' odds for this match.</p>' : ''}
    </div>
  </details>`;
}

function fixtureListHTML(list, gw) {
  if (!list.length) return '<div class="card empty"><b>No matches</b>Nothing is scheduled for this gameweek yet.</div>';
  const days = [];
  for (const f of list) {
    const day = f.kickoff ? new Date(f.kickoff).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }) : 'Date to be confirmed';
    if (!days.length || days[days.length - 1].day !== day) days.push({ day, items: [] });
    days[days.length - 1].items.push(f);
  }
  return days.map(d => `<h3 class="fix-day">${d.day}</h3><div class="card mlist">${d.items.map(f => matchRow(f, gw)).join('')}</div>`).join('');
}

function renderFixtures() {
  const gw = +$('fix-gw').value, s = $('fix-gw');
  $('fix-prev').disabled = s.selectedIndex <= 0;
  $('fix-next').disabled = s.selectedIndex >= s.options.length - 1;
  const list = S.D.fixtures.filter(f => f.event === gw).sort((a, b) => (a.kickoff || '').localeCompare(b.kickoff || '') || a.id - b.id);
  const far = list.some(f => !f.done) && !S.targets.includes(gw);
  $('fix-list').innerHTML = (far ? `<p class="far-note">This gameweek is further ahead than the player predictions (GW${S.targets[0]}–${S.targets[S.targets.length - 1]}), so likely scorers aren't shown. Win chances use each team's current strength.</p>` : '')
    + fixtureListHTML(list, gw);
  syncFixAll();
  const open = list.filter(f => !f.done);
  if (!open.length) $('fix-summary').innerHTML = '';
  else {
    const cs = [], goals = [];
    for (const f of open) {
      const p = matchProbs(S.M.lamFx(f.id, f.h, f.a, true), S.M.lamFx(f.id, f.a, f.h, false));
      cs.push({ t: T(f.h), v: p.csH, vs: `${T(f.a).short} (H)` }, { t: T(f.a), v: p.csA, vs: `${T(f.h).short} (A)` });
      goals.push({ label: `${T(f.h).short} v ${T(f.a).short}`, v: p.lh + p.la });
    }
    cs.sort((a, b) => b.v - a.v); goals.sort((a, b) => b.v - a.v);
    $('fix-summary').innerHTML = `<h3 class="fix-day">This gameweek at a glance</h3>
      <div class="card rank-list"><h3>Best clean-sheet chances</h3><p class="muted small">Good for picking defenders and keepers</p>${cs.slice(0, 5).map(c => `<div class="r"><span><b>${esc(c.t.name)}</b> <span class="muted small">vs ${c.vs}</span></span><span>${pct(c.v)}</span></div>`).join('')}</div>
      <div class="card rank-list"><h3>Most goals expected</h3><p class="muted small">Good for picking attackers and captains</p>${goals.slice(0, 5).map(g => `<div class="r"><span><b>${esc(g.label)}</b></span><span>${f1(g.v)} goals</span></div>`).join('')}</div>`;
  }
  if (!S.outcomeAcc) {
    $('fix-acc').textContent = '';
    setTimeout(() => {
      try { S.outcomeAcc = outcomeBacktest(S.D, { from: 4 }); } catch (e) { S.outcomeAcc = { error: e.message }; }
      renderFixtureAcc();
    }, 50);
  } else renderFixtureAcc();
}

function renderFixtureAcc() {
  const a = S.outcomeAcc;
  if (!a || a.error || !a.matches) { $('fix-acc').textContent = ''; return; }
  const r = a.results[0];
  $('fix-acc').innerHTML = `<b>How reliable is this?</b> Across ${a.matches} matches this season, each predicted before it was played, the favourite won
    ${r.favWins} of ${r.favN} times (${pct(r.favWins / Math.max(1, r.favN))}). We predicted ${pct(r.predDraw)} of games would be draws, and ${pct(r.drawRate)} were.
    "3 or more goals" and "both teams score" are much harder to predict, so treat them as rough guides.`;
}

// ---------- Players ----------
const PCOLS = [
  { k: 'name', l: 'Player' }, { k: 'price', l: 'Price', n: 1 },
  { k: 'sel', l: 'Owned', n: 1, t: '% of FPL managers who own him', sm: 1 }, { k: 'mins', l: 'Mins', n: 1, t: 'Expected minutes next gameweek', sm: 1 },
  { k: 'x1', l: 'Next GW', n: 1, t: 'Predicted points next gameweek' }, { k: 'x3', l: 'Next 3', n: 1, t: 'Predicted points over the next 3 gameweeks', sm: 1 },
  { k: 'x5', l: 'Next 5', n: 1, t: 'Predicted points over the next 5 gameweeks' }, { k: 'val', l: 'Pts / £m', n: 1, t: 'Next-5 points divided by price: value for money', sm: 1 },
  { k: 'fx', l: 'Next 5 opponents' },
];
let psort = { k: 'x1', dir: -1 };
const P_STEP = 25;

function initProj() {
  $('p-team').innerHTML = '<option value="">All teams</option>' + Object.values(S.D.teams).sort((a, b) => a.name.localeCompare(b.name)).map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
  // Changing a filter opens the table again if it was closed
  const refilter = () => { S.pLimit = P_STEP; $('p-box').open = true; renderProj(); };
  ['p-search', 'p-team', 'p-price'].forEach(id => $(id).addEventListener('input', refilter));
  initSeg('p-pos', refilter);
  S.pLimit = P_STEP;
  $('p-box').open = read('fpl.pOpen') !== '0';
  $('p-box').addEventListener('toggle', () => store('fpl.pOpen', $('p-box').open ? '1' : '0'));
  renderProj();
}

function renderProj() {
  const g = S.D.nextGW, q = $('p-search').value.trim().toLowerCase(), pos = segVal('p-pos'), team = +$('p-team').value, maxP = +$('p-price').value;
  const g3 = horizonGWs(g, 3), g5 = horizonGWs(g, 5);
  let rows = Object.values(S.D.players).filter(p => p.canSelect
    && (!q || `${p.name} ${p.first} ${p.second}`.toLowerCase().includes(q))
    && (!pos || p.pos === pos) && (!team || p.team === team) && (!maxP || p.price <= maxP + 1e-9))
    .map(p => {
      const r = S.M.pred[p.id], x5 = g5.reduce((s, gg) => s + xpOf(p.id, gg), 0);
      return { p, name: p.name, team: T(p.team).short, pos: p.pos, price: p.price, sel: p.selected, mins: r.detail[g]?.mins ?? 0,
        x1: xpOf(p.id, g), x3: g3.reduce((s, gg) => s + xpOf(p.id, gg), 0), x5, val: x5 / p.price };
    });
  rows.sort((a, b) => { const x = a[psort.k], y = b[psort.k]; return (typeof x === 'string' ? x.localeCompare(y) : x - y) * psort.dir; });
  const total = rows.length;
  rows = rows.slice(0, S.pLimit);
  $('p-count').textContent = total ? `${rows.length < total ? `top ${rows.length} of ${total}` : plural(total, 'player')}, by ${{ name: 'name', price: 'price', sel: 'ownership', mins: 'expected minutes', x1: 'points next gameweek', x3: 'points over the next 3', x5: 'points over the next 5', val: 'value for money' }[psort.k]}` : 'no players match';
  const fx5 = pid => g5.map(gg => {
    const d = S.M.pred[pid].detail[gg];
    if (!d.fixtures || !d.fixtures.length) return '<span class="chip f3">—</span>';
    return d.fixtures.map(f => `<span class="chip ${easeClass(f.lf, f.la)}">${T(f.opp).short}${f.home ? '' : ' (a)'}</span>`).join('');
  }).join('');
  $('p-table').innerHTML = `<thead><tr>${PCOLS.map(c => `<th class="${c.n ? 'n ' : ''}${c.sm ? 'hide-sm ' : ''}${c.k !== 'fx' ? 'sortable' : ''} ${psort.k === c.k ? 'sorted' + (psort.dir > 0 ? ' asc' : '') : ''}" data-k="${c.k}" ${c.t ? `title="${c.t}"` : ''} ${c.k !== 'fx' ? `tabindex="0" aria-sort="${psort.k === c.k ? (psort.dir > 0 ? 'ascending' : 'descending') : 'none'}"` : ''}>${c.l}</th>`).join('')}</tr></thead>
    <tbody>${rows.length ? rows.map(r => `<tr data-pid="${r.p.id}">
      <td><b>${esc(r.name)}</b>${warnIcon(r.p)} <span class="pos-tag">${r.team} · ${POS_NAME[r.pos]}</span></td>
      <td class="n">£${r.price.toFixed(1)}</td><td class="n hide-sm">${r.sel.toFixed(1)}%</td><td class="n hide-sm">${Math.round(r.mins)}</td>
      <td class="n"><span class="pts">${f1(r.x1)}</span></td><td class="n hide-sm">${f1(r.x3)}</td><td class="n">${f1(r.x5)}</td><td class="n hide-sm">${f2(r.val)}</td><td>${fx5(r.p.id)}</td></tr>`).join('')
      : `<tr><td colspan="${PCOLS.length}"><div class="empty"><b>No players match</b>Try a different name, position or price.</div></td></tr>`}</tbody>`;
  const sortBy = th => { const k = th.dataset.k; psort = { k, dir: psort.k === k ? -psort.dir : (k === 'name' ? 1 : -1) }; renderProj(); };
  $('p-table').querySelectorAll('th.sortable').forEach(th => { th.onclick = () => sortBy(th); th.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sortBy(th); } }; });
  const more = total > rows.length, less = rows.length > P_STEP;
  $('p-more').innerHTML = (more ? `<button class="btn ghost sm" id="p-more-btn">Show ${Math.min(P_STEP, total - rows.length)} more</button><button class="btn ghost sm" id="p-all-btn">Show all ${total}</button>` : '')
    + (less ? `<button class="btn ghost sm" id="p-less-btn">Show fewer</button>` : '');
  if ($('p-more-btn')) $('p-more-btn').onclick = () => { S.pLimit += P_STEP; renderProj(); };
  if ($('p-all-btn')) $('p-all-btn').onclick = () => { S.pLimit = total; renderProj(); };
  if ($('p-less-btn')) $('p-less-btn').onclick = () => { S.pLimit = P_STEP; renderProj(); $('p-box').scrollIntoView({ block: 'start', behavior: 'smooth' }); };
}

function renderFDR() {
  const gws = horizonGWs(S.D.nextGW, 6);
  const rows = Object.values(S.D.teams).map(t => {
    let ease = 0, n = 0;
    const cells = gws.map(g => {
      const fl = S.D.fixtures.filter(f => f.event === g && (f.h === t.id || f.a === t.id));
      if (!fl.length) return '<td><span class="chip f3">No match</span></td>';
      return '<td style="padding:4px">' + fl.map(f => {
        const home = f.h === t.id, opp = home ? f.a : f.h;
        const lf = S.M.lamFx(f.id, t.id, opp, home), la = S.M.lamFx(f.id, opp, t.id, !home);
        ease += lf - la; n++;
        return `<div class="chip ${easeClass(lf, la)}" title="${esc(t.name)} ${home ? 'v' : 'at'} ${esc(T(opp).name)}: predicted ${f1(lf)}–${f1(la)}">${T(opp).short} ${home ? '(H)' : '(A)'}<br><span class="small">${f1(lf)}–${f1(la)}</span></div>`;
      }).join('') + '</td>';
    });
    return { t, ease: n ? ease / n : -9, html: cells.join('') };
  }).sort((a, b) => b.ease - a.ease);
  $('fdr').innerHTML = `<thead><tr><th>Team</th>${gws.map(g => `<th style="text-align:center">GW${g}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr><td>${esc(r.t.name)}</td>${r.html}</tr>`).join('')}</tbody>`;
}

// ---------- Injuries ----------
function initNews() {
  $('n-team').innerHTML = '<option value="">All teams</option>' + Object.values(S.D.teams).sort((a, b) => a.name.localeCompare(b.name)).map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
  ['n-team', 'n-own', 'n-only'].forEach(id => $(id).addEventListener('input', renderNews));
  initSeg('n-pos', renderNews);
  renderNews();
}

function renderNews() {
  const g = S.D.nextGW, pos = segVal('n-pos'), team = +$('n-team').value, own = +$('n-own').value, mine = $('n-only').checked;
  const squad = new Set(S.team.ids);
  $('n-own').disabled = mine;
  const flagged = Object.values(S.D.players).filter(p => isFlagged(p) && p.status !== 'u');
  const list = flagged.filter(p => (!pos || p.pos === pos) && (!team || p.team === team) && (mine ? squad.has(p.id) : p.selected >= own))
    .sort((a, b) => b.selected - a.selected);
  const cnt = s => flagged.filter(p => p.status === s).length;
  $('news-summary').innerHTML = `
    <div class="stat"><div class="v bad">${cnt('i')}</div><div class="l">Injured</div></div>
    <div class="stat"><div class="v warn">${cnt('d')}</div><div class="l">Doubtful</div></div>
    <div class="stat"><div class="v bad">${cnt('s')}</div><div class="l">Suspended</div></div>
    <div class="stat"><div class="v">${S.team.ids.filter(id => isFlagged(P(id))).length}</div><div class="l">In your team</div></div>`;
  const when = d => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
  $('news-list').innerHTML = list.length ? list.map(p => {
    const r = S.M.pred[p.id], a2 = r.avail[g + 2];
    return `<div class="ncard" ${playerAttrs(p, STATUS[p.status]?.[0] || 'flagged')}>
      <div class="top-row"><div class="who"><b>${esc(p.name)}</b>${squad.has(p.id) ? '<span class="mine">In your team</span>' : ''}<span>${esc(T(p.team).name)} · ${POS_LONG[p.pos]} · owned by ${p.selected.toFixed(1)}%</span></div>${statusTag(p)}</div>
      <div class="txt">${esc(p.news) || '<span class="muted">No details given</span>'}</div>
      <div class="meta">${p.chance != null ? `<span>FPL chance GW${g}: <b>${p.chance}%</b></span>` : ''}${a2 != null ? `<span>Our estimate GW${g + 2}: <b>${pct(a2)}</b></span>` : ''}<span>Predicted GW${g}: <b>${f1(r.xp[g])} pts</b></span>${p.newsAdded ? `<span>Updated ${when(p.newsAdded)}</span>` : ''}</div>
    </div>`;
  }).join('') : `<div class="card empty"><b>${mine && !S.team.ids.length ? 'No team loaded' : 'No flagged players'}</b>${mine && !S.team.ids.length ? 'Load your team on the My team page to see news about your players.' : 'Nobody matches these filters. Good news!'}</div>`;
}

// ---------- Accuracy ----------
async function runAcc() {
  if (S.accRunning || S.backtest) return;
  S.accRunning = true;
  $('acc-out').innerHTML = '<div class="card"><div class="inline-loading"><div class="spinner"></div><span id="acc-prog">Checking past gameweeks…</span></div></div>';
  try {
    const res = await runBacktest(S.D, { onProgress: m => { const el = $('acc-prog'); if (el) el.textContent = m.replace('Backtesting', 'Checking'); } });
    S.backtest = res;
    renderAcc(res);
  } catch (e) {
    $('acc-out').innerHTML = `<div class="card msg-err">Could not run the check: ${esc(e.message)}</div>`;
  } finally { S.accRunning = false; }
}

function renderAcc(res) {
  const o = res.overall, rows = res.rows;
  const teamRows = rows.filter(r => r.team);
  const avg = k => teamRows.reduce((s, r) => s + (r.team[k] || 0), 0) / Math.max(1, teamRows.length);
  const wins = teamRows.filter(r => r.team.actual > (r.team.avg || 0)).length;
  const first = rows[0]?.gw, last = rows[rows.length - 1]?.gw;

  const W = 720, Hh = 220, pad = 30, bw = (W - pad * 2) / Math.max(1, teamRows.length);
  const maxV = Math.max(10, ...teamRows.map(r => Math.max(r.team.actual, r.team.avg || 0)));
  const y = v => Hh - 20 - (v / maxV) * (Hh - 40);
  const bars = teamRows.map((r, i) => {
    const x = pad + i * bw;
    return `<rect x="${x + bw * 0.15}" y="${y(r.team.actual)}" width="${bw * 0.34}" height="${Hh - 20 - y(r.team.actual)}" fill="var(--accent)" rx="2"><title>Our team, GW${r.gw}: ${r.team.actual} pts</title></rect>
      <rect x="${x + bw * 0.51}" y="${y(r.team.avg || 0)}" width="${bw * 0.34}" height="${Hh - 20 - y(r.team.avg || 0)}" fill="var(--muted)" opacity=".55" rx="2"><title>Average manager, GW${r.gw}: ${r.team.avg} pts</title></rect>
      <text x="${x + bw / 2}" y="${Hh - 5}" text-anchor="middle" font-size="11" fill="var(--muted)">GW${r.gw}</text>
      <text x="${x + bw * 0.32}" y="${y(r.team.actual) - 4}" text-anchor="middle" font-size="10" fill="var(--text)">${r.team.actual}</text>`;
  }).join('');

  const wk = k => rows.reduce((s, r) => s + r[k].top20, 0) / Math.max(1, rows.length); // per-week top 20, averaged
  const meth = [['model', 'This model'], ['form', 'Recent form (last 4 games)'], ['ppg', 'Season points per game']];
  $('acc-out').innerHTML = `
    <div class="acc-cards">
      <div class="acc-card"><div class="q">Would its team beat other managers?</div><div class="a">Won ${wins} of ${teamRows.length} weeks</div>
        <p>A team picked by the model each week averaged <b>${f1(avg('actual'))} points</b>. The average FPL manager scored ${f1(avg('avg'))}.</p></div>
      <div class="acc-card"><div class="q">Does it pick the right players?</div><div class="a">${wk('model') > wk('form') ? 'Yes, better than form' : 'About the same as form'}</div>
        <p>Each week, its top 20 players scored <b>${f1(wk('model'))} points</b> on average. The 20 players in the best recent form scored ${f1(wk('form'))}.</p></div>
      <div class="acc-card"><div class="q">How close are the predictions?</div><div class="a">Within ~${f1(o.model.mae)} pts</div>
        <p>That's the average miss per player per week. Guessing from recent form misses by ${f1(o.form.mae)}. Football is unpredictable, so use it as a strong guide, not a guarantee.</p></div>
    </div>
    <div class="card"><h2>Model's team vs the average manager</h2>
      <div style="overflow-x:auto"><svg class="chart" viewBox="0 0 ${W} ${Hh}" style="min-width:520px" role="img" aria-label="Model team points versus the average manager by gameweek"><line x1="${pad}" x2="${W - pad}" y1="${Hh - 20}" y2="${Hh - 20}" stroke="var(--border)"/>${bars}</svg></div>
      <div class="legend"><span><i style="background:var(--accent)"></i>Team picked by the model (actual points it scored)</span><span><i style="background:var(--muted);opacity:.55"></i>Average FPL manager</span></div>
      <p class="muted small" style="margin-top:8px">The model picks a fresh £100m team each week (like a Free Hit), with no injury news, because FPL doesn't keep old injury flags. Real use includes injury news, so it should do a little better.</p></div>
    <details class="card collapsible"><summary><h2>Technical details</h2><span class="muted small">for stats fans</span></summary>
      <p class="small">GW${first}–GW${last}, ${rows.reduce((s, r) => s + r.n, 0).toLocaleString()} player predictions. <b>Rank correlation</b> (0 = random, 1 = perfect order) measures how well it ranks players. <b>Average error</b> is the average miss in points.</p>
      <div class="table-wrap"><table class="data"><thead><tr><th>Method</th><th class="n">Rank correlation</th><th class="n">Average error</th><th class="n">Top-20 avg pts</th></tr></thead><tbody>
        ${meth.map(([k, l]) => `<tr><td><b>${l}</b></td><td class="n">${f2(o[k].rho)}</td><td class="n">${f2(o[k].mae)}</td><td class="n">${f2(wk(k))}</td></tr>`).join('')}</tbody></table></div>
      <h3 style="margin-top:16px">By gameweek</h3>
      <div class="table-wrap"><table class="data"><thead><tr><th>GW</th><th class="n">Rank corr. (model / form)</th><th class="n">Avg error (model / form)</th><th class="n">Model team</th><th class="n">Avg manager</th><th>Its captain (pts)</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td>GW${r.gw}</td><td class="n">${f2(r.model.rho)} / ${f2(r.form.rho)}</td><td class="n">${f2(r.model.mae)} / ${f2(r.form.mae)}</td><td class="n"><b>${r.team ? r.team.actual : '–'}</b></td><td class="n">${r.team?.avg ?? '–'}</td><td>${r.team ? `${esc(r.team.captain)} (${r.team.captainPts})` : ''}</td></tr>`).join('')}</tbody></table></div>
    </details>`;
}

// ---------- chrome ----------
function showTab(name, { push = true, focus = false } = {}) {
  if (!TABS.includes(name)) name = 'best';
  document.querySelectorAll('.tabs button').forEach(x => { const on = x.dataset.tab === name; x.setAttribute('aria-selected', String(on)); x.tabIndex = on ? 0 : -1; });
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('hidden', t.id !== 'tab-' + name));
  store('fpl.tab', name);
  if (push && location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
  const titles = { best: 'Best team', myteam: 'My team', fix: 'Fixtures', proj: 'Players', news: 'Injuries', acc: 'Accuracy' };
  document.title = `${titles[name]} · FPL Predictor`;
  if (focus) { window.scrollTo({ top: 0 }); $('main').focus({ preventScroll: true }); }
  if (name === 'acc' && S.D) runAcc();
}

function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  const dark = t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.querySelector('meta[name="theme-color"]').content = dark ? '#151c19' : '#0b7a4b';
}

function initChrome() {
  const tabs = [...document.querySelectorAll('.tabs button')];
  tabs.forEach((b, i) => {
    b.onclick = () => showTab(b.dataset.tab, { focus: true });
    b.onkeydown = e => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault(); const nb = tabs[(i + d + tabs.length) % tabs.length]; nb.focus(); nb.click();
    };
  });
  window.addEventListener('hashchange', () => { const h = location.hash.slice(1); if (TABS.includes(h)) showTab(h, { push: false, focus: true }); });
  $('help-btn').onclick = () => openModal('help');
  $('modal-x').onclick = closeModals;
  document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeModals);
  document.querySelectorAll('.modal').forEach(m => m.addEventListener('click', e => { if (e.target === m) closeModals(); }));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeModals();
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-pid][tabindex]') && S.M) { e.preventDefault(); openPlayer(+e.target.dataset.pid); }
  });
  document.addEventListener('click', e => {
    if (e.target.closest('button, a, input, select, summary, .modal')) return;
    const el = e.target.closest('[data-pid]');
    if (el && S.M) openPlayer(+el.dataset.pid);
  });
  applyTheme(read('fpl.theme'));
  $('theme-btn').onclick = () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    store('fpl.theme', next); applyTheme(next);
  };
  $('refresh').onclick = () => boot(true);
  setInterval(() => { if (S.D) renderStatus(); }, 30000);
}

function computeEaseCuts() {
  const vals = [];
  for (const f of S.D.fixtures) {
    if (!S.targets.includes(f.event)) continue;
    const a = S.M.lamFx(f.id, f.h, f.a, true), b = S.M.lamFx(f.id, f.a, f.h, false);
    vals.push(a - b, b - a);
  }
  vals.sort((a, b) => a - b);
  const q = x => vals[Math.floor(x * (vals.length - 1))] ?? 0;
  S.easeCuts = [q(0.2), q(0.4), q(0.6), q(0.8)];
}

// Loading progress: map the data loader's messages onto one bar.
function progress(msg) {
  $('loading-msg').textContent = msg;
  const m = /(\d+)\/(\d+)/.exec(msg), frac = m ? +m[1] / Math.max(1, +m[2]) : 0;
  let p = 5;
  if (/match data/i.test(msg)) p = 8 + 30 * frac;
  else if (/history/i.test(msg)) p = 40 + 50 * frac;
  else if (/Preparing/i.test(msg)) p = 38;
  else if (/odds/i.test(msg)) p = 92;
  else if (/predictions/i.test(msg)) p = 96;
  $('loading-bar').style.width = Math.max(5, Math.min(100, p)) + '%';
}

async function boot(fresh = false) {
  const first = !S.inited;
  if (first) {
    $('loading').classList.remove('hidden');
    document.querySelectorAll('.tab').forEach(t => t.classList.add('hidden'));
  } else { $('refresh').classList.add('spin'); $('refresh').disabled = true; toast('Getting the latest FPL data…'); }
  try {
    const before = S.D && S.D.snapshot && S.D.snapshot.version;
    const D = await loadData(first ? progress : () => {}, fresh);
    if (!first && HOSTED && D.snapshot && D.snapshot.version === before) {
      // Nothing new published since this page loaded
      toast(`You already have the latest data (updated ${agoText(S.D.loadedAt)}). It refreshes every few hours.`);
      renderStatus();
      return;
    }
    S.D = D;
    const last = S.D.events.length ? Math.max(...S.D.events.map(e => e.id)) : 38;
    S.targets = Array.from({ length: 8 }, (_, i) => S.D.nextGW + i).filter(g => g <= last);
    if (first) progress('Loading bookmaker odds…');
    try { await loadOdds(S.D, seasonCode(S.D)); } catch { S.D.hasOdds = false; }
    if (first) progress('Working out predictions…');
    await sleep(10);
    S.M = applyStack(buildModel(S.D, { targets: S.targets }), S.D);
    computeEaseCuts();
    renderStatus();
    $('loading').classList.add('hidden');
    if (first) {
      initBest(); initMyTeam(); initFixtures(); initProj(); initNews();
      S.inited = true;
      const h = location.hash.slice(1);
      showTab(TABS.includes(h) ? h : (read('fpl.tab') || 'best'));
    } else {
      S.outcomeAcc = null; S.backtest = null; $('acc-out').innerHTML = '';
      renderProj(); renderFDR(); renderSquad(); renderNews(); renderFixtures();
      if (S.team.ids.length === 15) analyse();
      if (!$('tab-acc').classList.contains('hidden')) runAcc();
      toast('Updated with the latest FPL data');
    }
    renderTopPicks();
    runBest();
  } catch (e) {
    if (first) $('loading').innerHTML = `<div class="empty"><b>We couldn't load the FPL data</b>${esc(e.message)}</div><button class="btn" onclick="location.reload()">Try again</button>`;
    else toast('Couldn\'t refresh: ' + e.message);
  } finally { $('refresh').classList.remove('spin'); $('refresh').disabled = false; }
}

initChrome();
boot();
