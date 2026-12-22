// Flight statistics, debrief card ("Nachbesprechung"), logbook ("Flugbuch"), XP / ranks / livery unlocks (optional module).
//  · Collects per flight from the ctx bus (ARCHITECTURE.md "Event bus") + a per-frame sample: duration, max g, max Mach, lowest
//    AGL above 50 km/h (airborne), shots / hits (gun, missiles, bombs), kills, balloons, sites, rings, landings (touchdown grade),
//    crash cause / ejection, XP earned.
//  · A flight ends on crash (free / race), ejection, race finish, combat end (modeEnd) and a full stop on the runway after a flight
//    (free / race). Then the debrief card is shown (game paused): Weiterfliegen (Enter) / Neu starten (9) / Menü (Esc).
//    Combat: crashes do not end the flight (3 jets); combat.js' card rows come as the modeEnd `section` and are shown inside it.
//    A flight left via a new mode / restart (bus 'modeQuit') is filed silently when it lasted > 20 s.
//  · Save profile (save.js): logbook (last 200 flights), stats (totals), xp, medals.race, unlocks via ctx.unlockLivery.
//  · ctx.debrief = { open, show(), hide(), flight (live record), last (last finished entry) }
//    ctx.logbook = { entries(), totals(), renderSheet(), menuOpened(), finish(kind, extra), rank() }
import { ctx } from './ctx.js';
import { save } from './save.js';
import { rankOf, rankName, xpFor, landingGrade, raceMedal, betterMedal, earnedUnlocks, MEDAL_NAME, CHECK_TEXT } from './progress.js';
import { L, de } from './i18n.js';

const CAP = 200;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const nf = (v, d = 0) => (+v || 0).toLocaleString(de ? 'de-AT' : 'en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const MODE_NAME = { free: L('Free flight', 'Freiflug'), race: L('Ring race', 'Ring-Rennen'), combat: L('Air combat', 'Luftkampf'), landing: L('Landing check', 'Landeprüfung') };
const CAUSE_DE = {
  'CRASHED!': 'Bodenberührung', 'Shot down!': 'Abgeschossen', 'Jet lost': 'Maschine verloren', 'Hit a building!': 'Gebäude gerammt',
  'Hit a bridge!': 'Brücke gerammt', 'Wing-tip strike!': 'Flügelspitze aufgesetzt', 'Tail strike!': 'Heck aufgesetzt', 'Nose-gear collapse!': 'Bugfahrwerk gebrochen',
  'Landed on rough terrain!': 'Im Gelände gelandet', 'Ran off the runway!': 'Von der Piste abgekommen', 'Wing-tip hit the ground!': 'Flügelspitze am Boden',
  'Belly landing – gear was up!': 'Bauchlandung – Fahrwerk eingefahren', 'Gear not locked – belly landing!': 'Bauchlandung – Fahrwerk nicht verriegelt',
};
function causeDe(c = '') {   // (crash causes are stored in English: shown as they are in English, translated in German)
  if (!de) return c === 'CRASHED!' ? 'Hit the ground' : c || 'Crash';
  if (CAUSE_DE[c]) return CAUSE_DE[c];
  const hard = c.match(/^Hard landing! \(sink ([\d.]+) m\/s\)/); if (hard) return `Harte Landung (Sinkrate ${nf(+hard[1], 1)} m/s)`;
  const col = c.match(/^Collision with (.*?)!?$/); if (col) return `Kollision mit ${col[1]}`;
  return c || 'Absturz';
}
const END = { crash: L('Crash', 'Absturz'), eject: L('Ejected', 'Ausgestiegen'), landed: L('Landed', 'Gelandet'), race: L('Finish', 'Ziel erreicht'), combat: L('Mission over', 'Einsatz beendet'), quit: L('Aborted', 'Abgebrochen'), checkride: L('Landing check', 'Landeprüfung') };

// ------------------------------------------------------------------ flight record
let F = null;
function newFlight() {
  const P = ctx.plane, g = ctx.game;
  F = { mode: g.mode, date: new Date().toISOString(), t: 0, maxG: 1, maxMach: 0, minAgl: Infinity, airborne: !!P && !P.onGround,
    gun: [0, 0], msl: [0, 0], bmb: [0, 0], kills: 0, balloons: 0, sites: 0, rings: 0, locks: 0, damage: 0, crashes: 0,
    landings: [], td: null, lastBomb: null, xp: 0, xpLog: [], ended: false, fuel0: ctx.fuel?.total ?? 0 };
  return F;
}
function addXp(n, why) {
  if (!(n > 0) || !F) return;
  F.xp += n; F.xpLog.push([why, n]);
  save.set('xp', (+save.get('xp', 0) || 0) + n);
}
const live = () => F && !F.ended && ctx.game.mode;

// ------------------------------------------------------------------ bus subscriptions
function subscribe() {
  const on = ctx.on;
  on('modeStart', () => { hide(); pend = null; newFlight(); });
  on('modeQuit', () => { if (live() && F.t > 20) finish('quit', {}, false); });
  on('gunFire', () => { if (live()) F.gun[0]++; });
  on('gunHit', () => { if (live()) F.gun[1]++; });
  on('launch', () => { if (live()) F.msl[0]++; });
  on('missileHit', () => { if (live()) F.msl[1]++; });
  on('bombDrop', () => { if (live()) F.bmb[0]++; });
  on('bombImpact', d => { if (!live()) return; if (d.hit) F.bmb[1]++; F.lastBomb = d; });
  on('lock', () => { if (live()) F.locks++; });
  on('damage', d => { if (live()) F.damage += d.amount || 0; });
  on('kill', d => {
    if (!live() || d.by === 'wingman') return;
    if (d.what === 'balloon') F.balloons++; else F.kills++;
    addXp(xpFor('kill', d), d.what);
  });
  on('siteDestroyed', d => {
    if (!live() || d.by === 'wingman') return;
    F.sites++;
    const b = F.lastBomb, bullseye = d.by === 'bomb' && b && b.site === d.name && b.miss != null && b.miss <= 10;
    addXp(xpFor('siteDestroyed', { ...d, bullseye }), bullseye ? 'Volltreffer' : 'Stellung');
  });
  on('ring', d => { if (!live()) return; F.rings++; addXp(xpFor('ring', d), 'Ring'); });
  on('liftoff', () => { if (live()) F.airborne = true; });
  on('touchdown', d => { if (live()) F.td = d; });
  on('landed', d => {
    if (!live()) return;
    const td = F.td || {}, gr = landingGrade(td.sink, td.offset, d.onRunway && td.onRunway !== false);
    const L = { grade: gr.grade, pts: gr.pts, text: gr.text, sink: +(td.sink || 0).toFixed(2), off: +(td.offset || 0).toFixed(1), rw: !!d.onRunway };
    // XP only for a real flight since the last landing (>= 45 s in the air): no touch-and-stop farming
    const real = F.airborne && (F.t - (F.lastLandT ?? -1e9)) > 45;
    F.landings.push(L); F.lastLandT = F.t; F.td = null;
    if (real && F.mode !== 'landing') addXp(gr.pts, 'Landung ' + gr.grade);   // (landing check: graded by landing.js -> modeEnd)
    // a full stop on the runway after a flight ends it (not in combat: landing there = rearm)
    if (real && d.onRunway && (F.mode === 'free' || F.mode === 'race')) finish('landed', { landing: L });
  });
  on('eject', () => { if (live()) finish('eject', {}, true, 4); });
  on('crash', d => {
    if (!live()) return;
    if (F.mode === 'combat') { F.crashes++; return; }   // 3 jets per sortie: the flight ends with modeEnd
    finish('crash', { cause: d.cause }, true, 2.2);
  });
  on('modeEnd', d => {
    if (!live()) return;
    if (d.mode === 'race') {
      const t = d.result?.time, m = raceMedal(t);
      const prev = save.get('medals.race', null), best = betterMedal(prev, m);
      if (best !== prev) save.set('medals.race', best);
      addXp(xpFor('modeEnd', d), m ? 'Ziel · ' + MEDAL_NAME[m] : 'Ziel');
      finish('race', { raceTime: t, record: !!d.result?.record, medal: m }, true, 1.2);
    } else if (d.mode === 'combat') {
      finish('combat', { score: d.result?.score, record: !!d.result?.record, waves: d.result?.waves, section: d.section || '' }, true, 2.2);
    } else if (d.mode === 'landing') {
      const r = d.result || {};
      addXp(xpFor('modeEnd', d), 'Landeprüfung ' + (r.grade || ''));
      finish('checkride', { check: { grade: r.grade, score: r.score, lines: (r.lines || []).map(({ k, value, s }) => ({ k, value, s })) }, record: !!r.record, section: d.section || '' }, true, 1.2);
    }
  });
  on('saveImported', () => renderRank());
}

// ------------------------------------------------------------------ end of a flight
let pend = null;   // { at (ms), entry } card waiting for the crash camera etc.
function finish(kind, extra = {}, card = true, delay = 1) {
  if (!F || F.ended) return null;
  F.ended = true;
  const e = {
    d: F.date, mode: F.mode, end: kind, dur: Math.round(F.t), maxG: +F.maxG.toFixed(1), maxMach: +F.maxMach.toFixed(2),
    minAgl: Number.isFinite(F.minAgl) ? Math.round(F.minAgl) : null, gun: F.gun, msl: F.msl, bmb: F.bmb,
    kills: F.kills, balloons: F.balloons, sites: F.sites, rings: F.rings, landings: F.landings.map(({ grade, pts, sink, off, rw }) => ({ grade, pts, sink, off, rw })),
    crashes: F.crashes, xp: F.xp, fuel: Math.round((ctx.fuel?.total ?? 0) - F.fuel0), ...extra,
  };
  if (kind === 'crash') e.cause = extra.cause;
  const section = e.section; delete e.section;
  // logbook + totals
  save.update('logbook', l => { l.push(e); if (l.length > CAP) l.splice(0, l.length - CAP); }, []);
  const st = save.get('stats', {}) || {};
  const add = (k, v) => { st[k] = (st[k] || 0) + (v || 0); };
  add('flights', 1); add('time', e.dur); add('kills', e.kills); add('balloons', e.balloons); add('sites', e.sites); add('rings', e.rings);
  add('landings', e.landings.length); add('crashes', (kind === 'crash' ? 1 : 0) + e.crashes); add('ejects', kind === 'eject' ? 1 : 0); add('xp', e.xp); add('fuel', e.fuel);
  st.maxMach = Math.max(st.maxMach || 0, e.maxMach); st.maxG = Math.max(st.maxG || 0, e.maxG);
  save.set('stats', st);
  // rank change + unlocks
  const xp = +save.get('xp', 0) || 0, before = rankOf(xp - e.xp), after = rankOf(xp);
  const unlocked = checkUnlocks();
  const view = { e, section, xp, before, after, unlocked };
  ctx.debrief.last = e;
  if (card && !ctx.tutorialActive) pend = { at: performance.now() + delay * 1000, view };
  return e;
}
// unlock every livery whose rule (progress.js) is met; returns the newly unlocked names
function checkUnlocks() {
  const out = [];
  for (const id of earnedUnlocks({ xp: +save.get('xp', 0) || 0, raceMedal: save.get('medals.race', null) })) {
    if (ctx.liveryUnlocked?.(id)) continue;
    if (ctx.unlockLivery?.(id)) out.push(ctx.liveries?.find(l => l.id === id)?.name || id);
  }
  return out;
}

// ------------------------------------------------------------------ debrief card
const CSS = `
#debrief { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%) rotate(-.4deg); z-index: 20; min-width: 460px; max-width: min(760px, 94vw);
  max-height: 92vh; overflow: auto; padding: 0 0 16px; color: var(--cream, #E6DCC4); background: linear-gradient(180deg, #1C2842, #131D33);
  box-shadow: inset 0 0 0 1px rgba(201,164,92,.5), 0 18px 40px rgba(0,0,0,.55); border-radius: 3px; font-family: var(--disp, "Big Shoulders Display", sans-serif); }
#debrief[hidden] { display: none; }
#debrief .db-strip { display: flex; justify-content: space-between; background: #C8102E; padding: 6px 18px 5px; font: 700 12px/1.2 var(--disp); letter-spacing: .3em; text-transform: uppercase; }
#debrief .db-head { padding: 14px 22px 4px; }
#debrief .db-title { font: 900 52px/.92 var(--disp); text-transform: uppercase; letter-spacing: .02em; }
#debrief .db-sub { font: italic 400 19px var(--serif, serif); color: var(--amber, #FFC86B); margin-top: 6px; }
#debrief .db-grid { display: grid; grid-template-columns: repeat(4, auto); margin: 10px 8px 4px; }
#debrief .db-cell { padding: 4px 14px; border-left: 1px solid rgba(201,164,92,.25); }
#debrief .db-cell b { display: block; font: 700 10px/1.4 var(--disp); letter-spacing: .24em; color: var(--brass, #C9A45C); text-transform: uppercase; }
#debrief .db-cell span { font: 800 26px/1 var(--disp); }
#debrief .db-cell small { font: 600 13px var(--disp); color: var(--muted, #A8987A); margin-left: 4px; }
#debrief .db-xp { display: flex; align-items: center; gap: 16px; margin: 10px 22px 0; padding: 10px 0 0; border-top: 1px solid rgba(201,164,92,.3); }
#debrief .db-xp .plus { font: 900 34px/1 var(--disp); color: var(--brass, #C9A45C); white-space: nowrap; }
#debrief .db-xp .rk { flex: 1; font: 700 13px/1.3 var(--disp); letter-spacing: .18em; text-transform: uppercase; }
#debrief .db-xp .rk em { font: italic 400 15px var(--serif, serif); letter-spacing: 0; text-transform: none; color: var(--amber, #FFC86B); }
.xpbar { height: 6px; margin-top: 5px; border-radius: 3px; background: rgba(230,220,196,.15); overflow: hidden; }
.xpbar i { display: block; height: 100%; background: linear-gradient(90deg, #C9A45C, #FFC86B); }
#debrief .db-news { margin: 8px 22px 0; font: italic 400 16px var(--serif, serif); color: var(--cream, #E6DCC4); }
#debrief .db-news b { font: 800 12px var(--disp); letter-spacing: .24em; text-transform: uppercase; color: #E2283F; font-style: normal; margin-right: 8px; }
#debrief .db-btns { display: flex; gap: 10px; margin: 14px 22px 0; }
#debrief .db-btns button { all: unset; cursor: pointer; padding: 7px 14px 6px; border-radius: 2px; font: 800 14px/1 var(--disp); letter-spacing: .24em; text-transform: uppercase;
  box-shadow: inset 0 0 0 1.5px var(--brass, #C9A45C); color: var(--cream, #E6DCC4); }
#debrief .db-btns button.pri { background: var(--brass, #C9A45C); color: var(--char, #1A2236); }
#debrief .db-btns button:hover, #debrief .db-btns button:focus-visible { transform: translateY(-2px); }
#debrief .db-btns kbd { margin-left: 8px; font-size: 11px; }
#debrief .db-btns button[hidden] { display: none; }
`;
let card = null, cardView = null, tabbed = false, shownAt = 0;   // tabbed: the player moved the focus with Tab
function buildCard() {
  if (!$('debrief-style')) { const st = document.createElement('style'); st.id = 'debrief-style'; st.textContent = CSS; document.head.appendChild(st); }
  card = document.createElement('div'); card.id = 'debrief'; card.hidden = true; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', L('Debrief', 'Nachbesprechung'));
  document.body.appendChild(card);
  card.addEventListener('click', e => {
    const b = e.target.closest('[data-db]'); if (!b) return;
    act(b.dataset.db);
  });
  card.addEventListener('keydown', e => { if (e.key === 'Tab') tabbed = true; });
}
const cellH = (l, v, small = '') => `<div class="db-cell"><b>${l}</b><span>${v}</span>${small ? `<small>${small}</small>` : ''}</div>`;
const ratio = ([s, h]) => (s ? `${Math.min(h, s)}/${s}` : '–');
function subtitle(e) {
  if (e.end === 'crash') return causeDe(e.cause);
  if (e.end === 'eject') return L('Pilot safe under the canopy – jet lost.', 'Pilot sicher am Schirm – Maschine verloren.');
  if (e.end === 'landed') { const L = e.landing || e.landings[e.landings.length - 1]; return L ? (de ? `Note ${L.grade} · ${L.text || ''} · Sinkrate ${nf(L.sink, 1)} m/s · ${nf(Math.abs(L.off), 1)} m neben der Mittellinie` : `Grade ${L.grade} · ${L.text || ''} · sink rate ${nf(L.sink, 1)} m/s · ${nf(Math.abs(L.off), 1)} m off the centreline`) : END.landed; }
  if (e.end === 'race') return de ? `Zeit ${ctx.fmt?.(e.raceTime) || nf(e.raceTime, 1)}${e.record ? ' · neuer Rekord!' : ''}${e.medal ? ` · ${MEDAL_NAME[e.medal]}-Medaille` : ''}`
    : `Time ${ctx.fmt?.(e.raceTime) || nf(e.raceTime, 1)}${e.record ? ' · new record!' : ''}${e.medal ? ` · ${MEDAL_NAME[e.medal]} medal` : ''}`;
  if (e.end === 'checkride') return `${L('Grade', 'Note')} ${e.check?.grade || '–'} · ${CHECK_TEXT[e.check?.grade] || ''}`;
  if (e.end === 'combat') return e.crashes >= 3 ? L('Three jets lost — alert flight returning to Innsbruck.', 'Drei Maschinen verloren — Alarmrotte zurück nach Innsbruck.') : L('Exercise Alpenschild complete.', 'Übung Alpenschild beendet.');
  return '';
}
function render(v) {
  const { e, section, xp, before, after, unlocked } = v, r = after;
  const promo = after.i > before.i;
  const g = [cellH(L('Flight time', 'Flugzeit'), ctx.fmt ? ctx.fmt(e.dur) : e.dur + ' s'), cellH('Max G', nf(e.maxG, 1)), cellH('Max Mach', nf(e.maxMach, 2)), cellH(L('Lowest AGL', 'Tiefster AGL'), e.minAgl == null ? '–' : nf(e.minAgl), e.minAgl == null ? '' : 'm')];
  const w = [cellH(L('Gun', 'Kanone'), ratio(e.gun)), cellH(L('Missiles', 'Raketen'), ratio(e.msl)), cellH(L('Bombs', 'Bomben'), ratio(e.bmb)), cellH(L('Kills', 'Abschüsse'), e.kills)];
  const x = [];
  if (e.mode === 'free' || e.balloons) x.push(cellH(L('Balloons', 'Ballons'), e.balloons));
  if (e.mode === 'race' || e.rings) x.push(cellH(L('Rings', 'Ringe'), e.rings));
  if (e.sites) x.push(cellH(L('Sites', 'Stellungen'), e.sites));
  if (e.landings.length) { const L = e.landings[e.landings.length - 1]; x.push(cellH(de ? 'Landung' : 'Landing', L.grade, `${nf(L.sink, 1)} m/s`)); }
  if (e.mode === 'combat') x.push(cellH(L('Losses', 'Verluste'), e.crashes));
  if (e.fuel > 0) x.push(cellH(L('Fuel', 'Treibstoff'), nf(e.fuel), 'kg'));
  card.innerHTML =
    `<div class="db-strip"><span>${L('Debrief', 'Nachbesprechung')}</span><span>${esc(MODE_NAME[e.mode] || L('Flight', 'Flug'))}</span></div>` +
    `<div class="db-head"><div class="db-title">${esc(END[e.end] || L('Flight over', 'Flug beendet'))}</div><div class="db-sub">${esc(subtitle(e))}</div></div>` +
    `<div class="db-grid">${g.join('')}</div><div class="db-grid">${w.join('')}</div>${x.length ? `<div class="db-grid">${x.join('')}</div>` : ''}` +
    (section ? `<div class="db-section">${section}</div>` : '') +
    `<div class="db-xp"><div class="plus">+${nf(e.xp)} XP</div><div class="rk">${esc(rankName(r.name))} <em>· ${nf(xp)} XP${r.next ? L(` · ${nf(r.need - xp)} to ${esc(rankName(r.next))}`, ` · noch ${nf(r.need - xp)} bis ${esc(r.next)}`) : ''}</em><div class="xpbar"><i style="width:${(r.frac * 100).toFixed(1)}%"></i></div></div></div>` +
    (promo ? `<div class="db-news"><b>${L('Promotion', 'Beförderung')}</b>${esc(rankName(before.name))} → ${esc(rankName(after.name))}</div>` : '') +
    (unlocked.length ? L(`<div class="db-news"><b>Unlocked</b>Livery ${unlocked.map(esc).join(', ')} – in the hangar</div>`, `<div class="db-news"><b>Freigeschaltet</b>Lackierung ${unlocked.map(esc).join(', ')} – im Hangar</div>`) : '') +
    `<div class="db-btns"><button type="button" class="pri" data-db="continue"${canContinue(e) ? '' : ' hidden'}>${L('Resume', 'Weiterfliegen')}<kbd>⏎</kbd></button>` +
    `<button type="button" data-db="restart">${L('Restart', 'Neu starten')}<kbd>9</kbd></button><button type="button" data-db="menu">${L('Menu', 'Menü')}<kbd>Esc</kbd></button></div>`;
}
const canContinue = e => !(e.end === 'combat' || e.end === 'checkride');
function show(v) {
  if (!card) return;
  cardView = v; tabbed = false; shownAt = performance.now(); render(v);
  card.hidden = false;
  ctx.game.paused = true; ctx.showMsg?.('', 0);   // (the race / crash message would sit behind the card)
  ctx.ui?.openSheet?.(null);
  card.querySelector('[data-db]:not([hidden])')?.focus({ preventScroll: true });
}
function hide() { if (card) card.hidden = true; cardView = null; }
function act(what) {
  const v = cardView; if (!v) return;
  hide();
  if (what === 'continue') {
    if (!canContinue(v.e)) return;
    ctx.game.paused = false;   // (update() starts the next flight once the jet flies again: at once after a landing, after the respawn else)
  } else if (what === 'restart') ctx.restartGame?.();
  else ctx.openMenu?.();
}

// ------------------------------------------------------------------ menu: rank bar + Flugbuch sheet
function renderRank() {
  const el = $('rankBar'); if (!el) return;
  const xp = +save.get('xp', 0) || 0, r = rankOf(xp);
  el.innerHTML = `<span class="rk-name">${esc(rankName(r.name))}</span><span class="rk-xp">${nf(xp)} XP${r.next ? ` · ${esc(rankName(r.next))} ${L('at', 'bei')} ${nf(r.need)}` : ''}</span><span class="xpbar"><i style="width:${(r.frac * 100).toFixed(1)}%"></i></span>`;
  el.hidden = false;
}
const DATE = d => { const x = new Date(d); return Number.isNaN(+x) ? '' : `${String(x.getDate()).padStart(2, '0')}.${String(x.getMonth() + 1).padStart(2, '0')}. ${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`; };
function renderSheet() {
  const box = $('logbookBody'); if (!box) return;
  const l = save.get('logbook', []) || [], st = save.get('stats', {}) || {}, xp = +save.get('xp', 0) || 0, r = rankOf(xp);
  const medal = save.get('medals.race', null), best = save.get('records.raceBest', null), cbest = save.get('records.combatBest', null), lbest = save.get('records.landingBest', null);
  const hrs = (st.time || 0) / 3600;
  const tot = [[L('Flights', 'Flüge'), nf(st.flights)], [L('Flight hours', 'Flugstunden'), nf(hrs, 1)], [L('Kills', 'Abschüsse'), nf(st.kills)], [L('Landings', 'Landungen'), nf(st.landings)], [L('Crashes', 'Abstürze'), nf(st.crashes)], ['Max Mach', nf(st.maxMach, 2)], [L('Fuel t', 'Treibstoff t'), nf((st.fuel || 0) / 1000, 1)]];
  const rows = l.slice(-40).reverse().map(e => {
    const L = e.landings?.[e.landings.length - 1];
    const what = e.end === 'crash' ? causeDe(e.cause) : e.end === 'race' ? `${ctx.fmt?.(e.raceTime) || ''}${e.medal ? ' · ' + MEDAL_NAME[e.medal] : ''}` : e.end === 'combat' ? `${nf(e.score)} ${de ? 'Pkt' : 'pts'}` : e.end === 'landed' && L ? `${de ? 'Note' : 'Grade'} ${L.grade}` : e.end === 'checkride' ? `${de ? 'Note' : 'Grade'} ${e.check?.grade || '–'}` : '';
    return `<tr><td>${DATE(e.d)}</td><td>${esc(MODE_NAME[e.mode] || e.mode)}</td><td>${ctx.fmt ? ctx.fmt(e.dur).replace(/\.\d$/, '') : e.dur + ' s'}</td><td><b>${esc(END[e.end] || e.end)}</b> <em>${esc(what)}</em></td><td>${e.kills || 0}${e.balloons ? ` <em>+${e.balloons} 🎈</em>` : ''}</td><td>${nf(e.maxMach, 2)}</td><td>+${nf(e.xp)}</td></tr>`;
  }).join('');
  box.innerHTML =
    `<div class="lb-rank"><b>${esc(rankName(r.name))}</b> <span>${nf(xp)} XP${r.next ? ` · ${esc(rankName(r.next))} ${L('at', 'bei')} ${nf(r.need)}` : ''}</span><span class="xpbar"><i style="width:${(r.frac * 100).toFixed(1)}%"></i></span></div>` +
    `<div class="lb-tot">${tot.map(([k, v]) => `<div><b>${k}</b><span>${v}</span></div>`).join('')}</div>` +
    `<p class="note">${[best ? L(`Ring race best time ${ctx.fmt?.(+best)}`, `Ring-Rennen Bestzeit ${ctx.fmt?.(+best)}`) : '', medal ? L(`Medal ${MEDAL_NAME[medal]}`, `Medaille ${MEDAL_NAME[medal]}`) : '', cbest ? L(`Air combat best score ${nf(cbest)}`, `Luftkampf Bestwert ${nf(cbest)}`) : '', lbest ? L(`Landing check best grade ${esc(lbest.grade)}`, `Landeprüfung Bestnote ${esc(lbest.grade)}`) : ''].filter(Boolean).join(' · ') || L('No records yet.', 'Noch keine Rekorde.')}</p>` +
    (rows ? L(`<table class="lb-t"><tr><th>Date</th><th>Mode</th><th>Duration</th><th>End</th><th>Kills</th><th>Mach</th><th>XP</th></tr>${rows}</table>`, `<table class="lb-t"><tr><th>Datum</th><th>Modus</th><th>Dauer</th><th>Ende</th><th>Absch.</th><th>Mach</th><th>XP</th></tr>${rows}</table>`)
      : L('<p class="note">No flights logged yet – after a landing, a crash or a race the flight shows up here.</p>', '<p class="note">Noch keine Flüge eingetragen – nach einer Landung, einem Absturz oder einem Rennen steht der Flug hier.</p>')) +
    (l.length > 40 ? L(`<p class="note">… ${l.length - 40} older flights in the save file (max. ${CAP}).</p>`, `<p class="note">… ${l.length - 40} ältere Flüge im Spielstand (max. ${CAP}).</p>`) : '');
}

// ------------------------------------------------------------------ init / update
export function init() {
  if (typeof document === 'undefined' || !document.body) return;
  buildCard();
  ctx.debrief = { get open() { return !!cardView; }, show: v => show(v || pend?.view), hide, get flight() { return F; }, last: null };
  ctx.logbook = { entries: () => save.get('logbook', []), totals: () => save.get('stats', {}), renderSheet, menuOpened: renderRank, finish, rank: () => rankOf(+save.get('xp', 0) || 0), checkUnlocks };
  subscribe();
  // rules may already be met by an imported / migrated profile (e.g. an old gold race time)
  const rb = +save.get('records.raceBest', 0); if (rb > 0) { const m = betterMedal(save.get('medals.race', null), raceMedal(rb)); if (m) save.set('medals.race', m); }
  checkUnlocks();
  ctx.resetHooks.push(() => { hide(); pend = null; });
  ctx.input.onPress((code, e) => {
    if (!cardView) return;
    if (code === 'Escape') { act('menu'); if (e) e.tjHandled = true; }
    else if (code === 'Digit9') { act('restart'); if (e) e.tjHandled = true; }
    else if (code === 'Enter' || code === 'NumpadEnter' || code === 'Space') {
      // the focused button. All three fire weapons in flight: a press just as the card opens must not start a new mission
      const b = (tabbed || performance.now() - shownAt > 800) && document.activeElement?.closest?.('#debrief [data-db]');
      e?.preventDefault?.(); if (b) act(b.dataset.db); else if (code !== 'Space' && canContinue(cardView.e)) act('continue');
      ctx.input.keys[code] = false; if (e) e.tjHandled = true;   // (still held: not the cannon)
    }
  });
  renderRank();
}
export function update(dt) {
  const g = ctx.game, P = ctx.plane;
  if (!g.mode || !P) return;
  // next flight: after the respawn (crash / eject) or when the player flies on after a landing / race finish
  if ((!F || F.ended) && P.alive && !P.doomed && !g.paused && !pend && !cardView && (ctx.eject?.phase || 'idle') === 'idle' && !((g.mode === 'combat' || g.mode === 'landing') && g.done)) newFlight();
  if (pend && performance.now() >= pend.at && !ctx.hangar?.open && !ctx.photo?.active) {
    const menuOpen = $('menu')?.style.display !== 'none';
    if (!menuOpen) { const v = pend.view; pend = null; show(v); }
  }
  if (!F || F.ended || g.paused || !P.alive || ctx.eject?.phase === 'ejected') return;
  F.t += dt;
  if (P.gLoad > F.maxG && P.gLoad < 15) F.maxG = P.gLoad;
  if (P.mach > F.maxMach) F.maxMach = P.mach;
  if (!P.onGround) {
    F.airborne = true;
    if (P.speed > 50 / 3.6) { const agl = P.pos.y - ctx.world.heightAt(P.pos.x, P.pos.z); if (agl < F.minAgl) F.minAgl = Math.max(0, agl); }
  }
}
export const _test = { newFlight, finish, get F() { return F; } };
