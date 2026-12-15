// Landeprüfung (landing check ride), game mode 'landing'. Optional module (init / update).
//  · Start: airborne 10 km east of the RWY 26 threshold on the extended centreline, on the 3.5° PAPI glide path (~1,200 m ASL),
//    heading 26, gear up, 320 km/h, reduced fuel (fuel.js FUEL.landingFuel). Briefing message + tower caption.
//  · Sampled on the way down (progress.js CHECK): glide path deviation vs the PAPI angle (elevation angle of the jet seen from the
//    PAPI, 8 km .. 0.4 km before it), centreline offset on the last 5 km, airspeed vs 270 km/h on the last 3 km; touchdown
//    (flight.js 'touchdown': sink rate, offset, point past the threshold, crosswind); full stop ('landed' on the runway).
//  · Then progress.js checkRideGrade → bus 'modeEnd' {mode:'landing', result, section} → logbook.js debrief card (A-D +
//    per-criterion lines), XP (score × 500), best grade in the save profile (records.landingBest {grade, score}).
//    A touch-and-go clears the touchdown (go-around: fly the circuit and land again); a crash restarts the approach.
//  · Hard difficulty: gusty Föhn crosswind near the runway (environment.js clamp raised, more gusts) while the mode runs.
//  · HUD: guidance line (GS deviation, centreline offset, distance) under the flight-path area.
//  · ctx.landing = { state, spawn(), missionText(), result() }.
import { ctx, THREE, DEG } from './ctx.js';
import { save } from './save.js';
import { L, de } from './i18n.js';
import { resetPlane, runwayPos, FM } from './flight.js';
import { checkRideGrade, CHECK, CHECK_TEXT, PAPI_26, PAPI_DIST } from './progress.js';

export const START = { dist: 10000, speed: 320 / 3.6, throttle: 0.42 };   // m east of the RWY 26 threshold, m/s
const S = { active: false, done: false, gs: [0, 0], cl: [0, 0], spd: [0, 0], td: null, result: null, env: null, gsNow: NaN, d: NaN, across: NaN };
const _p = new THREE.Vector3(), _n = new THREE.Vector3();

// approach geometry from world.RUNWAY: a = 08 threshold (west), b = 26 threshold (east)
function geo() {
  const R = ctx.world.RUNWAY, L = R.length, ux = (R.b.x - R.a.x) / L, uz = (R.b.z - R.a.z) / L;
  return { R, L, ux, uz };
}
// state of the jet on the RWY 26 approach: d = horizontal m before the PAPI (east of it), along / across (runwayPos), gs (deg)
export function approachState(pos, R = ctx.world.RUNWAY) {
  const rp = runwayPos(pos, R), d = rp.along - (R.length - PAPI_DIST);
  const gs = Math.atan2(pos.y - FM.gearH - R.elev, Math.max(1, d)) / DEG;
  return { d, along: rp.along, across: rp.across, gs, dev: gs - PAPI_26, past: R.length - rp.along };
}
export function spawn() {
  const { R, ux, uz } = geo();
  const d = START.dist + PAPI_DIST;   // from the PAPI
  _p.set(R.b.x + ux * START.dist, 0, R.b.z + uz * START.dist);
  _p.y = R.elev + FM.gearH + Math.tan(PAPI_26 * DEG) * d;
  resetPlane(_p, (R.hdg + 180) % 360, START.speed);
  const P = ctx.plane; P.throttle = START.throttle; P.engine = 0.5;
}
function clear() { S.gs = [0, 0]; S.cl = [0, 0]; S.spd = [0, 0]; S.td = null; S.result = null; S.done = false; }

// gusty Föhn on hard: environment.js clamps the wind near the runway to ~3 m/s; raise the clamp and the gusts while the mode runs
function setWind(on) {
  const E = ctx.env?.ENV; if (!E) return;
  if (on && !S.env) { S.env = { max: E.runway.max, gust: E.gust.base }; E.runway.max = 8; E.gust.base *= 2.2; }
  else if (!on && S.env) { E.runway.max = S.env.max; E.gust.base = S.env.gust; S.env = null; }
}

function sample(dt) {
  const P = ctx.plane, a = approachState(P.pos);
  S.gsNow = a.dev; S.d = a.d; S.across = a.across;
  if (P.onGround || S.td) return;
  const toThr = a.along - ctx.world.RUNWAY.length;   // m before the threshold
  if (a.d > 400 && a.d < 8000 && Math.abs(a.across) < 2000) { S.gs[0] += a.dev * a.dev * dt; S.gs[1] += dt; }
  if (toThr > 0 && toThr < 5000) { S.cl[0] += a.across * a.across * dt; S.cl[1] += dt; }
  if (toThr > 0 && toThr < 3000) { S.spd[0] += Math.abs(P.speed * 3.6 - CHECK.vApp) * dt; S.spd[1] += dt; }
}
const rms = ([s, t]) => (t > 0.5 ? Math.sqrt(s / t) : NaN);
export function result(stopped, crashed = false) {
  const td = S.td || {};
  return checkRideGrade({ gsRms: rms(S.gs), clRms: rms(S.cl), spdDev: S.spd[1] > 0.5 ? S.spd[0] / S.spd[1] : NaN,
    sink: td.sink, past: td.past, tdOff: td.offset, cross: td.cross, stopped, crashed });
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
function sectionHtml(r, best, prevBest) {
  const bar = s => `<span style="display:inline-block;width:70px;height:6px;border-radius:3px;background:rgba(230,220,196,.15);vertical-align:middle;margin-right:8px"><i style="display:block;height:100%;width:${Math.round(s * 100)}%;border-radius:3px;background:${s >= 0.8 ? '#7dd87a' : s >= 0.5 ? '#FFC86B' : '#E2283F'}"></i></span>`;
  const rows = r.lines.map(l => `<tr><td style="padding:3px 14px 3px 0;font:600 14px var(--disp);letter-spacing:.06em">${esc(l.name)}</td><td style="padding:3px 14px 3px 0;font:800 16px var(--disp)">${esc(l.value)}</td><td>${bar(l.s)}<span style="font:600 12px var(--disp);color:var(--muted,#A8987A)">${Math.round(l.s * 100)} %</span></td></tr>`).join('');
  const cross = S.td && Number.isFinite(S.td.cross) ? (de ? ` · Seitenwind ${Math.abs(S.td.cross).toFixed(1).replace('.', ',')} m/s` : ` · crosswind ${Math.abs(S.td.cross).toFixed(1)} m/s`) : '';
  return `<div style="display:flex;align-items:center;gap:18px;margin:12px 22px 4px"><div style="font:900 64px/0.9 var(--disp);color:var(--amber,#FFC86B);border:2px solid currentColor;border-radius:3px;padding:4px 14px 0">${r.grade}</div>` +
    `<div><div style="font:800 20px var(--disp);letter-spacing:.12em;text-transform:uppercase">${esc(CHECK_TEXT[r.grade])}</div>` +
    `<div style="font:italic 400 15px var(--serif,serif);color:var(--muted,#A8987A)">${L('Score', 'Wertung')} ${Math.round(r.score * 100)} / 100${cross}${best ? ` · ${L('Best grade', 'Bestnote')} ${esc(best.grade)}${prevBest && best !== prevBest ? L(' (new)', ' (neu)') : ''}` : ''}</div></div></div>` +
    `<table style="margin:4px 22px 0;border-collapse:collapse">${rows}</table>`;
}
function finishRide(stopped) {
  if (S.done) return;
  S.done = true;
  const r = result(stopped); S.result = r;
  const prev = save.get('records.landingBest', null);
  const better = !prev || r.score > (+prev.score || 0);
  const best = better ? { grade: r.grade, score: r.score } : prev;
  if (better) save.set('records.landingBest', best);
  ctx.game.done = true;
  ctx.showMsg(L(`Landing check: grade ${r.grade}<br><span style="font-size:20px">${CHECK_TEXT[r.grade]}</span>`, `Landeprüfung: Note ${r.grade}<br><span style="font-size:20px">${CHECK_TEXT[r.grade]}</span>`), 3);
  ctx.emit('modeEnd', { mode: 'landing', section: sectionHtml(r, best, better ? prev : best), result: { ...r, best, record: better, prevBest: prev } });
}

// ---- HUD guidance line
function drawHud(hx, w, h) {
  const g = ctx.game, P = ctx.plane;
  if (g.mode !== 'landing' || S.done || ctx.hudHidden || g.paused || !P.alive || ctx.photo?.active || P.onGround) return;
  if (!(S.d > 0 && S.d < 15000)) return;
  const st = ctx.hudStyle || {}, y = h / 2 + Math.min(200, h * 0.24);
  const dev = S.gsNow, ac = S.across;
  const txt = `GS ${dev >= 0 ? '+' : ''}${dev.toFixed(1)}° ${dev > 0.25 ? '▼' : dev < -0.25 ? '▲' : '●'}   LOC ${Math.abs(ac).toFixed(0)} m ${ac > 3 ? '◀' : ac < -3 ? '▶' : '●'}   ${(S.d / 1000).toFixed(1)} km`;
  hx.font = `600 18px ${st.font || 'sans-serif'}`; hx.textAlign = 'center'; hx.textBaseline = 'middle';
  hx.lineWidth = 4; hx.strokeStyle = st.halo || 'rgba(0,0,0,0.5)'; hx.strokeText(txt, w / 2, y);
  hx.fillStyle = Math.abs(dev) > 0.7 || Math.abs(ac) > 60 ? (st.red || '#ff5a48') : (st.amber || '#ffd891'); hx.fillText(txt, w / 2, y);
}
function missionText() {
  const P = ctx.plane;
  if (S.done && S.result) return L(`Landing check · grade ${S.result.grade}`, `Landeprüfung · Note ${S.result.grade}`);
  const kmh = Math.round(P.speed * 3.6);
  return L(`Landing check · Runway 26 · ${Number.isFinite(S.d) && S.d > 0 ? (S.d / 1000).toFixed(1) + ' km · ' : ''}${kmh} km/h`, `Landeprüfung · Piste 26 · ${Number.isFinite(S.d) && S.d > 0 ? (S.d / 1000).toFixed(1).replace('.', ',') + ' km · ' : ''}${kmh} km/h`);
}
export function briefing() {
  const best = save.get('records.landingBest', null);
  return L(`Landing check: approach runway 26<br><span style="font-size:20px">Gear down (G) · PAPI 3.5° · ${CHECK.vApp} km/h · touch down past the threshold, stop on the runway (B)${best ? ` · best grade ${best.grade}` : ''}</span>`, `Landeprüfung: Anflug Piste 26<br><span style="font-size:20px">Fahrwerk raus (G) · PAPI 3,5° · ${CHECK.vApp} km/h · aufsetzen nach der Schwelle, auf der Piste anhalten (B)${best ? ` · Bestnote ${best.grade}` : ''}</span>`);
}

export function init() {
  const prevSpawn = ctx.spawnPlane;
  ctx.spawnPlane = mode => (mode === 'landing' ? spawn() : prevSpawn?.(mode));
  ctx.landing = { state: S, spawn, missionText, result: () => S.result, briefing, approachState };
  ctx.resetHooks.push(mode => {
    clear(); S.active = mode === 'landing';
    setWind(S.active && ctx.game.difficulty === 'hard');
    if (S.active) setTimeout(() => { if (ctx.game.mode === 'landing') ctx.radioCaption = { text: L('Tower: Edelweiss 1, runway 26, wind ' + windText() + ', cleared to land.', 'Tower: Edelweiss 1, Piste 26, Wind ' + windText() + ', frei zur Landung.'), kind: 'tower', at: performance.now() }; }, 3500);
  });
  ctx.hudHooks.push(drawHud);
  ctx.on('touchdown', d => {
    if (ctx.game.mode !== 'landing' || S.done) return;
    const { R, ux, uz } = geo();
    _n.set(-uz, 0, ux);   // runway normal
    S.td = { sink: d.sink, offset: d.offset, past: R.length - d.along, cross: ctx.wind ? ctx.wind.dot(_n) : 0, onRunway: d.onRunway };
  });
  ctx.on('liftoff', () => { if (ctx.game.mode === 'landing' && !S.done) S.td = null; });   // touch-and-go: fly around and land again
  ctx.on('landed', d => { if (ctx.game.mode === 'landing' && S.td) finishRide(!!d.onRunway); });
  ctx.on('crash', () => { if (ctx.game.mode === 'landing') { clear(); } });   // main.js respawns: a new approach
}
function windText() {
  const w = ctx.wind; if (!w) return L('calm', 'ruhig');
  const sp = Math.hypot(w.x, w.z); if (sp < 1) return L('calm', 'ruhig');
  const from = (Math.atan2(-w.x, w.z) / DEG + 360) % 360;
  return `${String(Math.round(from / 10) * 10 || 360).padStart(3, '0')} ${L('degrees', 'Grad')}, ${Math.round(sp * 1.944)} ${L('knots', 'Knoten')}`;
}
export function update(dt) {
  const g = ctx.game;
  if (g.mode !== 'landing' || g.paused || !ctx.plane.alive || S.done) return;
  sample(dt);
}
export const _test = { S, sample, finishRide, clear };
