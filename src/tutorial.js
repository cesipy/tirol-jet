// First-flight tutorial ("Erstflug"): a compact card in the upper left that walks a new pilot through take-off, gear, a turn
// and the weapons, one step at a time. Each step waits until the player has done it (progress bar), then ticks + chimes.
//   Runs automatically on the FIRST start of Freiflug (localStorage 'tiroljet_tutorial_done' unset; not under automation, so
//   the smoke tests keep their threats). Force it with ?tutorial (e.g. ?tutorial#free) or ctx.startTutorial() (starts Freiflug).
//   Skip: Backspace or the "Überspringen" button (marks it done). Crash: the current step starts again after the respawn.
//   ctx.tutorialActive is true while it runs; threats.js / missiles.js may use it to hold their fire (guards are optional).
//   ctx.tutorial = { state, step(), skip(), next() } for tests.
import { ctx } from './ctx.js';

const KEY = 'tiroljet_tutorial_done';
const DEG = Math.PI / 180;
let force = new URLSearchParams(location.search).has('tutorial');
const isDone = () => { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } };
const setDone = () => { try { localStorage.setItem(KEY, '1'); } catch (e) { /* private mode */ } };

const S = { active: false, i: -1, tick: 0, prog: 0, acc: 0, lastHdg: NaN, fired: false, wasAlive: true, t: 0 };
const k = (...keys) => keys.map(x => `<kbd>${x}</kbd>`).join('');
const agl = p => p.pos.y - ctx.world.heightAt(p.pos.x, p.pos.z);
const hdgOf = p => Math.atan2(p.fwd.x, -p.fwd.z);
const pull = () => ctx.game.invert ? `${k('W')}/${k('↑')}` : `${k('S')}/${k('↓')}`;

// check(p, dt) -> progress 0..1 (>= 1 = done). hint: 'stats' (#stats cluster glow), 'speed' / 'heading' (HUD canvas glow)
const STEPS = [
  { de: 'Schub geben', en: 'Throttle up', hint: 'stats',
    body: () => `Halte ${k('⇧')} oder ${k('R')} bis Vollgas — die Parkbremse löst sich.<i>Hold Shift or R to full throttle (afterburner).</i>`,
    check: p => !p.onGround ? 1 : Math.min(1, p.throttle / 0.9 - 1e-3) + (p.throttle > 0.9 ? 1 : 0) },
  { de: 'Abheben', en: 'Rotate & lift off', hint: 'speed',
    body: () => `Bei ~280 km/h mit ${pull()} die Nase heben.<i>At ~280 km/h pull back to raise the nose.</i>`,
    check: p => p.onGround ? 0.7 * Math.min(1, p.speed * 3.6 / 280) : 0.7 + 0.3 * Math.min(1, agl(p) / 30) + (agl(p) > 30 ? 1 : 0) },
  { de: 'Fahrwerk ein', en: 'Gear up', hint: 'stats',
    body: () => `Drücke ${k('G')} — das Fahrwerk fährt ein.<i>Press G to retract the landing gear.</i>`,
    check: p => p.gear ? 0 : 1 - p.gearPos + (p.gearPos < 0.05 ? 1 : 0) },
  { de: 'Kurven fliegen', en: 'Make a turn', hint: 'heading',
    body: () => `Mit ${k('A')}/${k('D')} rollen, mit ${pull()} ziehen — dreh um 90°.<i>Roll with A/D, pull to turn: change heading by 90°.</i>`,
    enter: p => { S.acc = 0; S.lastHdg = hdgOf(p); },
    check: p => {
      const h = hdgOf(p); let d = h - S.lastHdg; S.lastHdg = h;
      d = (d + Math.PI * 3) % (Math.PI * 2) - Math.PI; S.acc += d;
      return Math.abs(S.acc) / (90 * DEG);
    } },
  { de: 'Waffen', en: 'Weapons', next: true,
    body: () => `<span class="tut-grid"><span>${k('Leer')} Kanone</span><span>${k('X')} Rakete</span><span>${k('Tab')}/${k('Y')} Ziel wählen</span>`
      + `<span>${k('V')} Bombe</span><span>${k('Z')} Täuschkörper</span></span>Feuere einmal die Kanone.<i>Fire the cannon once (Space).</i>`,
    enter: () => { S.fired = false; },
    check: () => S.fired ? 1 : 0 },
  { de: 'Fertig', en: 'Ready — viel Spaß!', next: true, last: true,
    body: () => `<span class="tut-grid"><span>${k('T')} Tageszeit</span><span>${k('.')} Wetter</span><span>${k('H')} HUD aus</span>`
      + `<span>${k('O')} Fotomodus</span><span>${k('Esc')} Menü</span></span>Alle Tasten im Menü unter <b>Steuerung</b>.<i>All keys: menu → Steuerung.</i>`,
    check: () => S.t > 14 ? 1 : 0 },
];

// ---- DOM
const CSS = `
#tut { position: fixed; top: 74px; left: 18px; width: 248px; z-index: 4; pointer-events: auto; color: var(--cream, #E6DCC4);
  background: linear-gradient(180deg, rgba(20,33,58,.92), rgba(12,21,39,.94)); border: 1px solid rgba(201,164,92,.75); border-radius: 5px;
  box-shadow: inset 0 0 0 3px rgba(12,21,39,.6), inset 0 0 0 4px rgba(201,164,92,.22), 0 8px 24px rgba(7,12,23,.45);
  padding: 9px 12px 10px; font: 14px/1.35 var(--serif, Georgia, serif); transition: opacity .25s, transform .25s; }
#tut[hidden] { display: none; }
#tut.off { opacity: 0; transform: translateY(-6px); pointer-events: none; }
#tut .hd { display: flex; align-items: baseline; gap: 8px; }
#tut .no { font: 900 24px/1 var(--disp, sans-serif); color: var(--red-hi, #E2283F); min-width: 18px; }
#tut .ti { font: 800 17px/1 var(--disp, sans-serif); letter-spacing: .12em; text-transform: uppercase; }
#tut .en { display: block; font: italic 13px/1.1 var(--serif, serif); color: var(--amber, #FFC86B); letter-spacing: 0; text-transform: none; margin-top: 2px; }
#tut .of { margin-left: auto; font: 700 10px/1 var(--disp, sans-serif); letter-spacing: .22em; color: var(--brass, #C9A45C); }
#tut .bd { margin: 7px 0 8px; }
#tut .bd i { display: block; font-size: 12.5px; color: rgba(230,220,196,.62); margin-top: 3px; }
#tut kbd { font: 600 10.5px/1 ui-monospace, Menlo, monospace; padding: 2px 5px; margin: 0 1px; border: 1px solid rgba(243,233,210,.35);
  border-radius: 3px; color: #F3E9D2; background: rgba(12,21,39,.55); box-shadow: none; min-width: 0; vertical-align: 1px; }
#tut .tut-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 3px 10px; margin-bottom: 5px; font-size: 13px; }
#tut .bar { height: 4px; background: rgba(243,233,210,.16); border-radius: 2px; overflow: hidden; }
#tut .bar b { display: block; height: 100%; width: 0; background: var(--amber, #FFC86B); transition: width .15s; }
#tut .ft { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
#tut button { font: 800 11px/1 var(--disp, sans-serif); letter-spacing: .18em; text-transform: uppercase; cursor: pointer; border-radius: 3px;
  padding: 5px 9px 4px; color: var(--cream, #E6DCC4); background: transparent; border: 1px solid rgba(201,164,92,.55); }
#tut button:hover { border-color: var(--brass, #C9A45C); background: rgba(201,164,92,.12); }
#tut button.go { margin-left: auto; background: var(--red, #C8102E); border-color: var(--red, #C8102E); }
#tut button.go:hover { background: var(--red-hi, #E2283F); }
#tut .sk kbd { margin-left: 5px; }
#tut.done .bar b { background: #7CE07A; }
#tut .ok { display: none; font: 900 15px/1 var(--disp, sans-serif); letter-spacing: .16em; color: #7CE07A; text-transform: uppercase; }
#tut.done .ok { display: inline; }
#tut.done .no { color: #7CE07A; }
body.hud-off #tut, body:has(#menu[style*="flex"]) #tut { display: none !important; }
@keyframes tutGlow { 0%, 100% { box-shadow: 0 0 0 1px rgba(255,200,107,.35), 0 0 6px rgba(255,200,107,.2); } 50% { box-shadow: 0 0 0 2px rgba(255,200,107,.95), 0 0 22px rgba(255,200,107,.55); } }
body.tut-stats #stats { animation: tutGlow 1.2s ease-in-out infinite; }
`;
let card = null, el = {};
function buildDom() {
  const st = document.createElement('style'); st.id = 'tutStyle'; st.textContent = CSS; document.head.appendChild(st);
  card = document.createElement('div'); card.id = 'tut'; card.hidden = true;
  card.innerHTML = `<div class="hd"><span class="no"></span><span class="ti"></span><span class="of"></span></div>
    <div class="bd"></div><div class="bar"><b></b></div>
    <div class="ft"><span class="ok">✓ Geschafft</span><button class="sk">Überspringen<kbd>⌫</kbd></button><button class="go">Weiter ›</button></div>`;
  document.body.appendChild(card);
  for (const c of ['no', 'ti', 'of', 'bd', 'ok', 'sk', 'go']) el[c] = card.querySelector('.' + c);
  el.bar = card.querySelector('.bar b');
  // buttons must not keep the focus (Space = cannon would "click" them again)
  for (const b of [el.sk, el.go]) b.addEventListener('mousedown', e => e.preventDefault());
  el.sk.onclick = () => finish();
  el.go.onclick = () => next();
}

function render() {
  const st = STEPS[S.i];
  el.no.textContent = S.i + 1;
  el.ti.innerHTML = `${st.de}<span class="en">${st.en}</span>`;
  el.of.textContent = `${S.i + 1} / ${STEPS.length}`;
  el.bd.innerHTML = st.body();
  el.go.style.display = st.next ? '' : 'none';
  el.go.textContent = st.last ? 'Los geht\'s ›' : 'Weiter ›';
  el.sk.style.display = st.last ? 'none' : '';
  card.classList.remove('done');
  el.bar.style.width = '0%';
  document.body.classList.toggle('tut-stats', st.hint === 'stats');
}
function enter(i) {
  S.i = i; S.tick = 0; S.prog = 0; S.t = 0;
  STEPS[i].enter?.(ctx.plane);
  render();
}
function chime() {
  const a = ctx.audio; if (!a?.tone) return;
  a.tone(880, 880, 0.12, 0.07, 'sine');
  setTimeout(() => a.tone(1320, 1320, 0.22, 0.07, 'sine'), 110);
}
function begin() {
  if (!card) buildDom();
  S.active = true; ctx.tutorialActive = true; S.wasAlive = true;
  card.hidden = false; card.classList.remove('off');
  enter(0);
}
function stop() {
  S.active = false; ctx.tutorialActive = false; S.i = -1;
  document.body.classList.remove('tut-stats');
  if (card) card.hidden = true;
}
function finish() { setDone(); stop(); }
function next() {
  if (!S.active) return;
  if (S.i >= STEPS.length - 1) return finish();
  enter(S.i + 1);
}
function succeed() {
  S.tick = 0.9; card.classList.add('done'); el.bar.style.width = '100%';
  chime();
}

// ---- HUD hints (canvas): pulsing bracket on the speed / heading tape, dashed leader from the card
const tapeOffset = w => Math.min(400, Math.max(200, w * 0.25));   // mirror hud.js layout (tapeOffset, tapeHalfH, hdgHalfW, HDG_Y)
const tapeHalfH = h => Math.min(140, h * 0.14);
const hdgHalfW = w => Math.min(240, w * 0.19);
function hudHint(hx, w, h) {
  if (!S.active || ctx.game.paused || ctx.hudHidden || !ctx.plane.alive || ctx.photo?.active) return;
  const hint = STEPS[S.i]?.hint;
  if (hint !== 'speed' && hint !== 'heading') return;
  let x0, y0, x1, y1;
  if (hint === 'speed') { const xs = w / 2 - tapeOffset(w), H = tapeHalfH(h); x0 = xs - 78; x1 = xs + 30; y0 = h / 2 - H - 8; y1 = h / 2 + H + 8; }
  else { const hw = hdgHalfW(w); x0 = w / 2 - hw - 10; x1 = w / 2 + hw + 10; y0 = 12; y1 = 62; }
  const a = 0.55 + 0.45 * Math.sin(performance.now() / 190), amb = ctx.hudStyle?.amber || '#FFC86B';
  hx.globalAlpha = a; hx.strokeStyle = amb; hx.lineWidth = 2; hx.shadowColor = amb; hx.shadowBlur = 12;
  const c = 12;   // corner brackets
  hx.beginPath();
  hx.moveTo(x0, y0 + c); hx.lineTo(x0, y0); hx.lineTo(x0 + c, y0);
  hx.moveTo(x1 - c, y0); hx.lineTo(x1, y0); hx.lineTo(x1, y0 + c);
  hx.moveTo(x1, y1 - c); hx.lineTo(x1, y1); hx.lineTo(x1 - c, y1);
  hx.moveTo(x0 + c, y1); hx.lineTo(x0, y1); hx.lineTo(x0, y1 - c);
  hx.stroke();
  // leader from the card's right / bottom edge to the bracket
  const r = card.getBoundingClientRect();
  if (r.width) {
    const sx = hint === 'speed' ? r.left + r.width * 0.75 : r.right, sy = hint === 'speed' ? r.bottom : r.top + 24;
    const ex = hint === 'speed' ? (x0 + x1) / 2 : x0 - 4, ey = hint === 'speed' ? y0 - 4 : (y0 + y1) / 2;
    const qx = hint === 'speed' ? ex : ex - 40, qy = sy;   // control point: the leader ends pointing into the bracket
    hx.shadowBlur = 0; hx.globalAlpha = 0.5 + 0.3 * a; hx.setLineDash([5, 5]); hx.lineDashOffset = -performance.now() / 40;
    hx.beginPath(); hx.moveTo(sx, sy); hx.quadraticCurveTo(qx, qy, ex, ey); hx.stroke();
    hx.setLineDash([]);
    const ang = Math.atan2(ey - qy, ex - qx);
    hx.beginPath(); hx.moveTo(ex, ey); hx.lineTo(ex - 9 * Math.cos(ang - 0.45), ey - 9 * Math.sin(ang - 0.45));
    hx.moveTo(ex, ey); hx.lineTo(ex - 9 * Math.cos(ang + 0.45), ey - 9 * Math.sin(ang + 0.45)); hx.stroke();
  }
}

export function init() {
  ctx.tutorialActive = false;
  ctx.resetHooks.push(mode => {
    if (mode === 'free' && (force || (!isDone() && !navigator.webdriver))) { force = false; begin(); }
    else stop();
  });
  ctx.hudHooks.push(hudHint);
  ctx.input.onPress((code, e) => {
    if (!S.active || ctx.game.paused) return;
    if (code === 'Backspace') { e?.preventDefault?.(); finish(); return; }
    if (code === 'Space' && ctx.plane.alive && !ctx.plane.onGround) S.fired = true;
  });
  ctx.startTutorial = () => {
    force = true;
    const b = document.getElementById('btnFree');
    if (b) b.click(); else { ctx.spawnPlane?.('free'); force = false; begin(); }
  };
  ctx.tutorial = { state: S, steps: STEPS, step: () => S.i, skip: finish, next, begin, reset: () => { try { localStorage.removeItem(KEY); } catch (e) { /* */ } } };
}

export function update(dt) {
  if (!S.active) return;
  const { game, plane } = ctx;
  if (game.mode !== 'free') return stop();
  const paused = game.paused || !!ctx.photo?.active;
  card.classList.toggle('off', paused);
  if (paused) return;
  // crash: hold the card, then restart the current step once the replacement jet is up
  if (!plane.alive) {
    if (S.wasAlive) { S.wasAlive = false; card.classList.remove('done'); el.bd.innerHTML = 'Kein Problem — gleich nochmal.<i>Crashed. This step starts again after the respawn.</i>'; el.bar.style.width = '0%'; }
    return;
  }
  if (!S.wasAlive) { S.wasAlive = true; enter(plane.onGround ? 0 : S.i); }   // back on the runway (crash during take-off): from step 1
  S.t += dt;
  if (S.tick > 0) { if ((S.tick -= dt) <= 0) next(); return; }
  const p = STEPS[S.i].check(plane, dt);
  if (p >= 1) return succeed();
  const pc = Math.round(Math.max(0, Math.min(1, p)) * 100);
  if (pc !== S.prog) { S.prog = pc; el.bar.style.width = pc + '%'; }
}
