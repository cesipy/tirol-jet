// First-flight tutorial ("Erstflug"): a compact card in the upper left that walks a new pilot through take-off, gear, a climb,
// a turn, a missile shot and a gun pass on a practice target, and flares - one step at a time. Each step waits until the player
// has done it (progress bar + a live status line: speed to go, altitude, where the target is), then ticks + chimes.
//   Runs automatically on the FIRST start of Freiflug (save 'hints.tutorialDone' unset; not under automation, so the smoke
//   tests keep their threats). Force it with ?tutorial (e.g. ?tutorial#free) or ctx.startTutorial() (starts Freiflug).
//   Skip all: Backspace or "Beenden" (marks it done). A step that takes longer than STUCK_T s offers "Weiter ›" (skip the step).
//   Crash: the current step starts again after the respawn.
//   Practice target ("Übungsziel"): a red-white balloon the tutorial owns, in ctx.targets (kind 'target') only during the
//   weapon steps; placed ahead of the jet with a clear line of sight and put ahead again when the player flies past it.
//   ctx.tutorialActive is true while it runs; threats.js / missiles.js / fuel.js hold their fire / fuel burn meanwhile.
//   ctx.tutorial = { state, steps, target, step(), skip(), next(), begin(), reset() } for tests.
import { ctx, THREE } from './ctx.js';
import { save } from './save.js';
import { L, de } from './i18n.js';

const DEG = Math.PI / 180, STUCK_T = 30;
let force = new URLSearchParams(location.search).has('tutorial');
const isDone = () => !!save.get('hints.tutorialDone', false);   // (save.js migrated 'tiroljet_tutorial_done')
const setDone = () => save.set('hints.tutorialDone', true);

const S = { active: false, i: -1, tick: 0, prog: 0, acc: 0, lastHdg: NaN, fired: false, flared: false, launched: false, goal: 0, alt0: 0,
  wasAlive: true, t: 0, stT: 0, st: '', skipOn: false };
const k = (...keys) => keys.map(x => `<kbd>${x}</kbd>`).join('');
const agl = p => p.pos.y - ctx.world.heightAt(p.pos.x, p.pos.z);
const hdgOf = p => Math.atan2(p.fwd.x, -p.fwd.z);
const pull = () => ctx.game.invert ? `${k('W')}/${k('↑')}` : `${k('S')}/${k('↓')}`;
const km = d => de ? (d / 1000).toFixed(1).replace('.', ',') + ' km' : (d / 1000).toFixed(1) + ' km';
const SPACE = L('Space', 'Leer');
const kmh = p => Math.round(p.speed * 3.6);

// ---- practice target
const T = { g: null, target: null, on: false, dead: false, by: '', pass: 1200, dist: 3200, lift: 40 };
const _r = new THREE.Vector3();
function buildTarget() {
  const g = new THREE.Group();
  const red = new THREE.MeshStandardMaterial({ color: 0xd8202a, roughness: 0.5 }), white = new THREE.MeshStandardMaterial({ color: 0xf4f0e6, roughness: 0.5 });
  const ball = new THREE.Mesh(new THREE.SphereGeometry(16, 24, 16), red); ball.scale.y = 1.15; g.add(ball);
  const band = new THREE.Mesh(new THREE.CylinderGeometry(16.3, 16.3, 7, 28, 1, true), white); g.add(band);   // red-white-red
  const bk = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 4), new THREE.MeshStandardMaterial({ color: 0x7a5530 })); bk.position.y = -25; g.add(bk);
  g.visible = false; ctx.scene.add(g);
  T.g = g;
  T.target = { pos: g.position, vel: new THREE.Vector3(), radius: 20, alive: false, kind: 'target', name: L('Practice target', 'Übungsziel'), hit: src => hitTarget(src) };
}
function hitTarget(src) {
  if (!T.on || T.dead) return;
  T.dead = true; T.by = src; T.target.alive = false; T.g.visible = false;
  ctx.fx.explode(T.g.position, 80, 16, 0xe8322b, 70);
  if (ctx.audio.at) ctx.audio.at(T.g.position, 'pop'); else ctx.audio.burst(0.5, 900, 'lowpass', 0.8);
}
// ahead of the jet at its level or above, in the first direction (0, ±17°, ±34°) whose terrain stays below the sight line
function placeTarget() {
  const p = ctx.plane, W = ctx.world;
  let fx = p.fwd.x, fz = p.fwd.z; const l = Math.hypot(fx, fz);
  if (l < 0.2) { fx = 0; fz = -1; } else { fx /= l; fz /= l; }
  let best = null;
  for (const a of [0, 0.3, -0.3, 0.6, -0.6]) {
    const c = Math.cos(a), s = Math.sin(a), dx = fx * c - fz * s, dz = fx * s + fz * c;
    let top = -1e9;
    for (let i = 1; i <= 12; i++) top = Math.max(top, W.heightAt(p.pos.x + dx * T.dist * i / 12, p.pos.z + dz * T.dist * i / 12));
    const x = p.pos.x + dx * T.dist, z = p.pos.z + dz * T.dist, y = Math.max(p.pos.y + T.lift, W.heightAt(x, z) + 250);
    if (top + 80 < p.pos.y) { best = { x, y, z }; break; }
    if (!best || top < best.top) best = { x, z, y: Math.max(y, top + 200), top };
  }
  T.g.position.set(best.x, best.y, best.z);
  T.g.visible = true; T.dead = false; T.by = ''; T.target.alive = true;
  if (!T.on) { T.on = true; ctx.targets.push(T.target); }
}
function clearTarget() {
  if (!T.g) return;
  const i = ctx.targets.indexOf(T.target); if (i >= 0) ctx.targets.splice(i, 1);
  T.on = false; T.dead = false; T.target.alive = false; T.g.visible = false;
}
function useTarget(dist, pass, radius, lift) {
  if (!T.g) buildTarget();
  T.dist = dist; T.pass = pass; T.lift = lift; T.target.radius = radius;
  placeTarget();
}
// passed it or lost it: put it ahead again
function keepTarget(p) {
  if (!T.on || T.dead) return;
  const d = _r.copy(T.g.position).sub(p.pos).length(), ahead = _r.dot(p.fwd);
  if (d > 9000 || (ahead < 0 && d > T.pass)) placeTarget();
}
// "2,3 km · links" - where the target is, seen from the cockpit
function whereTarget(p) {
  const d = _r.copy(T.g.position).sub(p.pos).length();
  const a = Math.atan2(_r.dot(p.right), _r.dot(p.fwd)) / DEG;
  const dir = Math.abs(a) < 20 ? L('ahead', 'voraus') : Math.abs(a) > 130 ? L('behind you', 'hinter dir') : a < 0 ? L('← left', '← links') : L('right →', 'rechts →');
  return `${L('Target', 'Ziel')} ${km(d)} · ${dir}`;
}

// check(p, dt) -> progress 0..1 (>= 1 = done). status(p) -> live line under the text (what to do right now).
// hint: 'stats' (#stats cluster glow), 'speed' / 'heading' / 'alt' (HUD canvas brackets). enter / leave: step set-up.
const STEPS = [
  { de: 'Schub geben', en: 'Throttle up', hint: 'stats',
    body: () => L(`Hold ${k('⇧')} or ${k('R')} until full throttle — the parking brake releases.`,
      `Halte ${k('⇧')} oder ${k('R')} bis Vollgas — die Parkbremse löst sich.<i>Hold Shift or R to full throttle (afterburner).</i>`),
    status: p => S.t > 8 && p.throttle < 0.5 ? L('<b>Hold</b> the key, do not tap it', 'Taste <b>halten</b>, nicht tippen') : `${L('Throttle', 'Schub')} ${Math.round(p.throttle * 100)} %`,
    check: p => !p.onGround ? 1 : Math.min(1, p.throttle / 0.9 - 1e-3) + (p.throttle > 0.9 ? 1 : 0) },
  { de: 'Abheben', en: 'Rotate & lift off', hint: 'speed',
    body: () => L(`At about 280 km/h pull back with ${pull()} to raise the nose.`,
      `Bei ~280 km/h mit ${pull()} die Nase heben.<i>At ~280 km/h pull back to raise the nose.</i>`),
    status: p => !p.onGround ? L('Airborne — keep climbing', 'Abgehoben — weiter steigen') : p.throttle < 0.9 ? L(`More throttle: hold ${k('⇧')}`, `Mehr Schub: ${k('⇧')} halten`)
      : kmh(p) < 280 ? `${kmh(p)} / 280 km/h` : L(`<b>Pull now!</b> ${pull()}`, `<b>Jetzt ziehen!</b> ${pull()}`),
    check: p => p.onGround ? 0.7 * Math.min(1, p.speed * 3.6 / 280) : 0.7 + 0.3 * Math.min(1, agl(p) / 30) + (agl(p) > 30 ? 1 : 0) },
  { de: 'Fahrwerk ein', en: 'Gear up', hint: 'stats',
    body: () => L(`Press ${k('G')} to retract the landing gear.`,
      `Drücke ${k('G')} — das Fahrwerk fährt ein.<i>Press G to retract the landing gear.</i>`),
    status: p => p.gear ? '' : L('Retracting …', 'Fährt ein …'),
    check: p => p.gear ? 0 : 1 - p.gearPos + (p.gearPos < 0.05 ? 1 : 0) },
  { de: 'Steigen', en: 'Climb', hint: 'alt',
    body: () => L(`Climb to <b>${S.goal} m</b>: hold the nose about 15° above the horizon with ${pull()}. Your altitude is on the right of the HUD.`,
      `Steig auf <b>${S.goal} m</b>: Nase mit ${pull()} etwa 15° über den Horizont. Die Höhe steht rechts im HUD.<i>Climb to ${S.goal} m; altitude is on the right.</i>`),
    enter: p => { S.alt0 = p.pos.y; S.goal = Math.ceil((p.pos.y + 450) / 100) * 100; },
    status: p => kmh(p) < 235 ? L('<b>Too slow</b> — lower the nose, full throttle', '<b>Zu langsam</b> — Nase senken, Vollgas')
      : p.vs < -3 ? `${Math.round(p.pos.y)} / ${S.goal} m · ${L('nose up', 'Nase hoch')}` : `${Math.round(p.pos.y)} / ${S.goal} m`,
    check: p => p.pos.y >= S.goal ? 1 : Math.max(0, (p.pos.y - S.alt0) / (S.goal - S.alt0)) * 0.99 },
  { de: 'Kurven fliegen', en: 'Make a turn', hint: 'heading',
    body: () => L(`First roll into a bank with ${k('A')}/${k('D')}, then pull with ${pull()} — turn through 90°.`,
      `Erst mit ${k('A')}/${k('D')} in Schräglage rollen, dann mit ${pull()} ziehen — dreh um 90°.<i>Roll with A/D, then pull: change heading by 90°.</i>`),
    enter: p => { S.acc = 0; S.lastHdg = hdgOf(p); },
    status: p => agl(p) < 250 ? L('<b>Too low</b> — climb first', '<b>Zu tief</b> — erst steigen') : `${Math.min(90, Math.round(Math.abs(S.acc) / DEG))}° / 90°`,
    check: p => {
      const h = hdgOf(p); let d = h - S.lastHdg; S.lastHdg = h;
      d = (d + Math.PI * 3) % (Math.PI * 2) - Math.PI; S.acc += d;
      return Math.abs(S.acc) / (90 * DEG);
    } },
  { de: 'Rakete', en: 'Missile shot', target: true,
    body: () => L(`A red and white <b>practice target</b> floats ahead of you. Point the nose at it, wait for <b>LOCK</b>, then press ${k('X')}. ${k('Tab')} switches targets.`,
      `Vor dir schwebt ein rot-weißes <b>Übungsziel</b>. Nase drauf, auf <b>LOCK</b> warten, dann ${k('X')}.`
      + `<i>Point at the practice target, wait for LOCK, fire with X. ${k('Tab')} switches targets.</i>`),
    enter: () => { S.launched = false; useTarget(3200, 1200, 20, 40); },
    status: p => {
      const lk = ctx.missiles?.lock, mine = lk?.tgt === T.target;
      if (S.launched && mine) return L('Fox Two — missile away', 'Fox Two — Rakete unterwegs');
      if (mine && lk.locked) return L(`<b>LOCK</b> — press ${k('X')} now`, `<b>LOCK</b> — jetzt ${k('X')}`);
      if (mine && lk.vis) return L('Locking … keep the nose on it', 'Aufschalten … Nase drauf halten');
      if (lk?.tgt && !mine && Math.abs(Math.atan2(_r.copy(T.g.position).sub(p.pos).dot(p.right), _r.dot(p.fwd))) < 30 * DEG) return L(`Other target selected — press ${k('Tab')}`, `Anderes Ziel gewählt — ${k('Tab')} drücken`);
      return whereTarget(p);
    },
    check: () => {
      if (T.dead) return 1;
      const lk = ctx.missiles?.lock, mine = lk?.tgt === T.target;
      return S.launched ? 0.8 : mine && lk.locked ? 0.6 : mine && lk.vis ? 0.15 + 0.4 * Math.min(1, lk.t) : 0.05;
    } },
  { de: 'Kanone', en: 'Guns', target: true,
    body: () => L(`A new target. Close in, aim with the cross in the middle of the screen and fire short bursts with ${k(SPACE)} (range about 1 km).`,
      `Neues Ziel. Flieg näher ran, ziel mit dem Kreuz in der Bildmitte und feuere mit ${k(SPACE)} kurze Stöße.`
      + `<i>Close in, aim with the gun cross, fire short bursts with Space (range ~1 km).</i>`),
    enter: () => { S.fired = false; useTarget(2200, 450, 26, 0); },
    status: p => {
      if (T.dead) return '';
      const d = _r.copy(T.g.position).sub(p.pos).length(), on = _r.dot(p.fwd) / d > Math.cos(6 * DEG);
      return d < 1200 && on ? `<b>${L('Fire!', 'Feuer!')}</b> ${k(SPACE)} · ${km(d)}` : d < 1200 ? `${km(d)} · ${L('cross on the target', 'Kreuz aufs Ziel')}` : whereTarget(p);
    },
    check: () => {
      if (T.dead && T.by === 'gun') return 1;
      if (T.dead) { placeTarget(); ctx.showMsg(`<span style="font-size:22px">${L('With the cannon this time', 'Diesmal mit der Kanone')}</span>`, 1.5); }
      return S.fired ? 0.3 : 0;
    } },
  { de: 'Täuschkörper', en: 'Flares', hint: 'stats',
    body: () => L(`Enemy missiles are shaken off with ${k('Z')}: drop flares and chaff, then turn away hard. Try it once.`,
      `Gegnerische Raketen lenkst du mit ${k('Z')} ab: Täuschkörper werfen und hart wegkurven. Probier es einmal.`
      + `<i>Press Z to drop flares and chaff, then turn hard.</i>`),
    enter: () => { S.flared = false; },
    check: () => S.flared ? 1 : 0 },
  { de: 'Fertig', en: L('Ready — have fun!', 'Ready — viel Spaß!'), next: true, last: true,
    body: () => L(`<span class="tut-grid"><span>${k('B')} Brakes</span><span>${k('C')} Cockpit</span><span>${k('V')} Bomb</span><span>${k('O')} Photo mode</span></span>`
      + `From now on the drones fight back. In the menu: <b>Landing check</b>, <b>Air combat</b> and every key under <b>Controls</b>.`,
      `<span class="tut-grid"><span>${k('B')} Bremse</span><span>${k('C')} Cockpit</span><span>${k('V')} Bombe</span><span>${k('O')} Fotomodus</span></span>`
      + `Ab jetzt wehren sich die Drohnen. Im Menü: <b>Landeprüfung</b>, <b>Luftkampf</b> und alle Tasten unter <b>Steuerung</b>.`
      + `<i>The drones now fight back. All keys: menu → Steuerung.</i>`),
    check: () => S.t > 25 ? 1 : 0 },
];

// ---- DOM
const CSS = `
#tut { position: fixed; top: 74px; left: 18px; width: 262px; z-index: 4; pointer-events: auto; color: var(--cream, #E6DCC4);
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
#tut .bd { margin: 7px 0 6px; }
#tut .st { min-height: 18px; margin: 0 0 6px; font: 700 12.5px/1.4 var(--disp, sans-serif); letter-spacing: .06em; color: var(--amber, #FFC86B); }
#tut .st:empty { display: none; }
#tut .st b { color: #fff; }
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
const NEXT = L('Next ›', 'Weiter ›');
function buildDom() {
  const st = document.createElement('style'); st.id = 'tutStyle'; st.textContent = CSS; document.head.appendChild(st);
  card = document.createElement('div'); card.id = 'tut'; card.hidden = true;
  card.innerHTML = `<div class="hd"><span class="no"></span><span class="ti"></span><span class="of"></span></div>
    <div class="bd"></div><div class="st"></div><div class="bar"><b></b></div>
    <div class="ft"><span class="ok">✓ ${L('Done', 'Geschafft')}</span><button class="sk" title="${L('End the tutorial', 'Tutorial beenden')}">${L('End', 'Beenden')}<kbd>⌫</kbd></button><button class="go">${NEXT}</button></div>`;
  document.body.appendChild(card);
  for (const c of ['no', 'ti', 'of', 'bd', 'st', 'ok', 'sk', 'go']) el[c] = card.querySelector('.' + c);
  el.bar = card.querySelector('.bar b');
  // buttons must not keep the focus (Space = cannon would "click" them again)
  for (const b of [el.sk, el.go]) b.addEventListener('mousedown', e => e.preventDefault());
  el.sk.onclick = () => finish();
  el.go.onclick = () => next();
}

function render() {
  const st = STEPS[S.i];
  el.no.textContent = S.i + 1;
  el.ti.innerHTML = de ? `${st.de}<span class="en">${st.en}</span>` : st.en;   // German: English subtitle, as before
  el.of.textContent = `${S.i + 1} / ${STEPS.length}`;
  el.bd.innerHTML = st.body();
  el.st.innerHTML = S.st = '';
  S.skipOn = !!st.next;
  el.go.style.display = st.next ? '' : 'none';
  el.go.textContent = st.last ? L('Let\'s go ›', 'Los geht\'s ›') : NEXT; el.go.title = '';
  el.sk.style.display = st.last ? 'none' : '';
  card.classList.remove('done');
  el.bar.style.width = '0%';
  document.body.classList.toggle('tut-stats', st.hint === 'stats');
}
function enter(i) {
  S.i = i; S.tick = 0; S.prog = 0; S.t = 0; S.stT = 0;
  if (!STEPS[i].target) clearTarget();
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
  clearTarget();
  if (card) card.hidden = true;
}
function finish() { setDone(); stop(); }
function next() {
  if (!S.active) return;
  if (S.i >= STEPS.length - 1) return finish();
  enter(S.i + 1);
}
function succeed() {
  S.tick = 0.9; card.classList.add('done'); el.bar.style.width = '100%'; el.st.innerHTML = S.st = '';
  chime();
}

// ---- HUD hints (canvas): pulsing bracket on the speed / heading tape, dashed leader from the card
const tapeOffset = w => Math.min(400, Math.max(200, w * 0.25));   // mirror hud.js layout (tapeOffset, tapeHalfH, hdgHalfW, HDG_Y)
const tapeHalfH = h => Math.min(140, h * 0.14);
const hdgHalfW = w => Math.min(240, w * 0.19);
function hudHint(hx, w, h) {
  if (!S.active || ctx.game.paused || ctx.hudHidden || !ctx.plane.alive || ctx.photo?.active) return;
  const hint = STEPS[S.i]?.hint;
  if (STEPS[S.i]?.target) return targetArrow(hx, w, h);
  if (hint !== 'speed' && hint !== 'heading' && hint !== 'alt') return;
  let x0, y0, x1, y1;
  if (hint === 'alt') { const xa = w / 2 + tapeOffset(w), H = tapeHalfH(h); x0 = xa - 30; x1 = xa + 78; y0 = h / 2 - H - 8; y1 = h / 2 + H + 8; }
  else if (hint === 'speed') { const xs = w / 2 - tapeOffset(w), H = tapeHalfH(h); x0 = xs - 78; x1 = xs + 30; y0 = h / 2 - H - 8; y1 = h / 2 + H + 8; }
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
  if (r.width && hint !== 'alt') {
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

// practice target outside the view: a pulsing arrow on a circle round the gun cross that points towards it
function targetArrow(hx, w, h) {
  if (!T.on || T.dead) return;
  const s = ctx.toScreen?.(T.g.position);
  if (!s || (!s.behind && s.x > 30 && s.x < w - 30 && s.y > 30 && s.y < h - 30)) return;
  const p = ctx.plane; _r.copy(T.g.position).sub(p.pos);
  const ang = Math.atan2(-_r.dot(p.up), _r.dot(p.right)), R = Math.min(w, h) * 0.3, c = Math.cos(ang), sn = Math.sin(ang);
  const x = w / 2 + c * R, y = h / 2 + sn * R, amb = ctx.hudStyle?.amber || '#FFC86B';
  hx.save();
  hx.globalAlpha = 0.6 + 0.4 * Math.sin(performance.now() / 190); hx.fillStyle = amb; hx.shadowColor = amb; hx.shadowBlur = 10;
  hx.translate(x, y); hx.rotate(ang);
  hx.beginPath(); hx.moveTo(18, 0); hx.lineTo(-8, -11); hx.lineTo(-2, 0); hx.lineTo(-8, 11); hx.closePath(); hx.fill();
  hx.restore();
  hx.save(); hx.globalAlpha = 0.9; hx.fillStyle = amb; hx.font = `700 12px ${ctx.hudStyle?.font || 'sans-serif'}`; hx.textAlign = 'center'; hx.textBaseline = 'middle';
  hx.fillText(L('TARGET', 'ZIEL'), w / 2 + c * (R - 30), h / 2 + sn * (R - 30)); hx.restore();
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
    if (code === 'KeyZ' && ctx.plane.alive && !ctx.plane.onGround) S.flared = true;
  });
  ctx.on('launch', () => { if (S.active && ctx.missiles?.lock?.tgt === T.target) S.launched = true; });
  ctx.miniHooks.push((mx, toMini) => {
    if (!S.active || !T.on || T.dead) return;
    const [a, c] = toMini(T.g.position);
    mx.strokeStyle = '#fff'; mx.fillStyle = '#e2283f'; mx.lineWidth = 1.5;
    mx.beginPath(); mx.arc(a, c, 4, 0, 7); mx.fill(); mx.stroke();
  });
  ctx.startTutorial = () => {
    force = true;
    const b = document.getElementById('btnFree');
    if (b) b.click(); else { ctx.spawnPlane?.('free'); force = false; begin(); }
  };
  ctx.tutorial = { state: S, steps: STEPS, target: T, step: () => S.i, skip: finish, next, begin, reset: () => save.set('hints.tutorialDone', false) };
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
    if (S.wasAlive) { S.wasAlive = false; card.classList.remove('done'); el.bd.innerHTML = L('No problem — this step starts again after the respawn.', 'Kein Problem — gleich nochmal.<i>Crashed. This step starts again after the respawn.</i>'); el.st.innerHTML = S.st = ''; el.bar.style.width = '0%'; }
    return;
  }
  if (!S.wasAlive) { S.wasAlive = true; enter(plane.onGround ? 0 : S.i); }   // back on the runway (crash during take-off): from step 1
  S.t += dt;
  if (S.tick > 0) { if ((S.tick -= dt) <= 0) next(); return; }
  const st = STEPS[S.i];
  if (st.target) keepTarget(plane);
  const p = st.check(plane, dt);
  if (p >= 1) return succeed();
  if (st.status && (S.stT -= dt) <= 0) {   // live line, 5 Hz
    S.stT = 0.2;
    const t = st.status(plane) || '';
    if (t !== S.st) el.st.innerHTML = S.st = t;
  }
  if (!S.skipOn && S.t > STUCK_T) { S.skipOn = true; el.go.style.display = ''; el.go.textContent = NEXT; el.go.title = L('Skip this step', 'Diesen Schritt überspringen'); }
  const pc = Math.round(Math.max(0, Math.min(1, p)) * 100);
  if (pc !== S.prog) { S.prog = pc; el.bar.style.width = pc + '%'; }
}
