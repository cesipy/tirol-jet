// Boot, menu, game modes, main loop. Integration point for all modules.
import { ctx, THREE } from './ctx.js';
import { L } from './i18n.js';   // first: language (English default / German) applied to the static page text before anything looks at it
import './input.js';
import { initAudio, toggleAudio, updateAudio } from './audio.js';
import { world } from './world.js';
import { initSky, updateSky } from './sky.js';
import { plane, initFlight, resetPlane, stepPlane, updateCamera, setView, updateJetModel, headingTo, respawnAirborne, startOf, STARTS } from './flight.js';
import { initWeapons, updateWeapons, balloons } from './weapons.js';
import { initRace, updateRace, rings, race } from './race.js';
import { initLabels, updateLabels, drawHUD, updateStats, resizeHud, setMiniImage } from './hud.js';
import { perf, quality, initPerf } from './perf.js';   // sets ctx.quality before anything below reads it
import { save } from './save.js';                       // (imported by perf.js / hud.js first: ctx.save, migrated legacy keys)
perf.mark('html+scripts');

const $ = id => document.getElementById(id);

// ---- renderer
// MSAA only on 'high': with post-processing (graphics.js) the scene renders into a non-MSAA target + FXAA anyway, so a
// multisampled canvas only costs memory/bandwidth. pixelRatio from ctx.quality (Retina at 2.0 = 2.6x the pixels of 1.25).
const renderer = new THREE.WebGLRenderer({ antialias: quality.antialias, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(perf.outPR());
// Logarithmic depth per VERTEX for materials that opt in with the define TJ_VDEPTH (default stays three's per-fragment
// gl_FragDepth, which is exact but switches the GPU's early depth test off: every hidden facade / ridge is fully shaded
// and then thrown away). Per-vertex depth is exact at the vertices and reads slightly too far in between (~(dw/w)^2/4 of
// the depth), so only classes without large triangles near the camera opt in. ctx.vdepthOn(cls): ?vd=bld,ter,... picks
// classes for A/B runs, ?vd=0 none.
{
  const SC = THREE.ShaderChunk, wrap = (k, alt) => { SC[k] = '#ifdef TJ_VDEPTH\n' + alt + '\n#else\n' + SC[k] + '\n#endif'; };
  wrap('logdepthbuf_pars_vertex', '#ifdef USE_LOGDEPTHBUF\n\tuniform float logDepthBufFC;\n#endif');
  wrap('logdepthbuf_vertex', '#ifdef USE_LOGDEPTHBUF\n\tif ( projectionMatrix[ 2 ][ 3 ] == - 1.0 ) gl_Position.z = ( log2( max( 1e-6, 1.0 + gl_Position.w ) ) * logDepthBufFC - 1.0 ) * gl_Position.w;\n#endif');
  wrap('logdepthbuf_pars_fragment', '');
  wrap('logdepthbuf_fragment', '');
  // Reversed depth (?revz=0 = off): clip space 0..1 (EXT_clip_control: Chrome 122, Safari 17.4, Firefox 159) + a 32-bit float
  // depth buffer with depth = near / w. The hardware interpolates that exactly (it is linear on the screen), so NO material writes
  // gl_FragDepth any more: hidden surfaces are rejected before shading, and it is finer than the 24-bit logarithm (6 mm at
  // 100 km). Every perspective material goes through these chunks. Only perspective renders are reversed (wrapper below): the
  // shadow cascades and full-screen quads keep the usual -1..1 clip space. Without the extension: logarithmic depth as before.
  const gl = renderer.getContext(), cc = new URLSearchParams(location.search).get('revz') === '0' ? null : gl.getExtension('EXT_clip_control'), rev = !!cc;
  // for shaders that read / write the scene depth: tjW(d) = view depth in m (sky 1e6), tjD(w) = its inverse; uLogF = ctx.depthK(camera)
  SC.tj_depth = rev ? 'uniform float uLogF; float tjW(float d) { return d > 5e-7 ? uLogF / d : 1e6; } float tjD(float w) { return min(uLogF / w, 1.0); }'
    : 'uniform float uLogF; float tjW(float d) { return d >= 0.99999 ? 1e6 : exp2(d * uLogF) - 1.0; } float tjD(float w) { return clamp(log2(1.0 + w) / uLogF, 0.0, 0.99999); }';
  SC.tj_far_vertex = rev ? 'gl_Position.z = 0.0;' : 'gl_Position.z = gl_Position.w;';   // on the far plane (sky dome)
  ctx.revZ = rev; ctx.depthK = cam => rev ? cam.near : Math.log2(cam.far + 1);
  if (rev) {
    SC.logdepthbuf_pars_vertex = SC.logdepthbuf_pars_fragment = SC.logdepthbuf_fragment = '';
    SC.logdepthbuf_vertex = 'if ( projectionMatrix[ 2 ][ 3 ] == - 1.0 ) gl_Position.z = projectionMatrix[ 3 ][ 2 ] / ( projectionMatrix[ 2 ][ 2 ] - 1.0 );';   // = near
    const D = renderer.state.buffers.depth, setFunc = D.setFunc, render = renderer.render;
    const FLIP = { [THREE.LessDepth]: THREE.GreaterDepth, [THREE.LessEqualDepth]: THREE.GreaterEqualDepth, [THREE.GreaterDepth]: THREE.LessDepth, [THREE.GreaterEqualDepth]: THREE.LessEqualDepth };
    let on = false;
    D.setFunc = f => setFunc(on ? FLIP[f] ?? f : f);
    const set = v => { on = v; cc.clipControlEXT(cc.LOWER_LEFT_EXT, v ? cc.ZERO_TO_ONE_EXT : cc.NEGATIVE_ONE_TO_ONE_EXT); D.setClear(v ? 0 : 1); };
    renderer.render = function (s, c) {
      if (!c.isPerspectiveCamera || on) return render.call(this, s, c);
      set(true);
      try { if (!renderer.autoClear) { D.setMask(true); renderer.clearDepth(); } render.call(this, s, c); } finally { set(false); }   // (caller cleared to 1: RenderPass, PMREM)
    };
  }
  const vd = new URLSearchParams(location.search).get('vd'), VD_DEFAULT = ['bld'];
  const on = new Set(vd === null ? VD_DEFAULT : vd.split(','));
  ctx.vdepthOn = cls => !rev && on.has(cls);
}
renderer.setSize(innerWidth, innerHeight);
renderer.domElement.id = 'gl';
document.body.prepend(renderer.domElement);
// the browser lost the graphics card (driver restart, standby, out of memory): most geometry has left the CPU memory after its upload
// (perf.js), so the scene cannot be rebuilt in place - stop the flight, write the save and offer a reload (index.html tjFail)
let gpuLost = false;   // stays paused from then on, whatever is pressed (frame())
renderer.domElement.addEventListener('webglcontextlost', () => { gpuLost = ctx.game.paused = true; save.flush(); window.tjFail?.('gpu'); });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.5, 120000);
Object.assign(ctx, { renderer, scene, camera });
window.__tj = ctx;   // exposed for tests (tests/) and debugging in the browser console
// optional post-processing: a module may set ctx.render = () => {...} to replace the default render call
ctx.render = () => renderer.render(scene, camera);
ctx.onResize = [];
initPerf();

// ---- base orthophoto texture
const orthoImg = new Image();
const orthoTex = new THREE.Texture(orthoImg);
orthoTex.colorSpace = THREE.SRGBColorSpace;
const anisoOf = q => Math.min(q.anisotropy || 1, renderer.capabilities.getMaxAnisotropy());
orthoTex.anisotropy = anisoOf(quality);
ctx.orthoImg = orthoImg; ctx.orthoTex = orthoTex;
orthoImg.src = window.ORTHO;
await orthoImg.decode().catch(() => new Promise(res => { if (orthoImg.complete) res(); else orthoImg.onload = res; }));   // decode off the main thread
orthoTex.needsUpdate = true;
perf.mark('ortho decode');
setMiniImage(orthoImg);
scene.add(world.buildTerrain(orthoTex)); if (world.reliefMesh) scene.add(world.reliefMesh.group);
renderer.initTexture(orthoTex);   // upload now (behind the loading screen), not in the first frame
perf.mark('terrain mesh+upload');
ctx.onQualityChange.push((q, prev) => {
  if (anisoOf(q) !== orthoTex.anisotropy) { orthoTex.anisotropy = anisoOf(q); orthoTex.needsUpdate = true; }
});

// ---- modules
initSky();
perf.mark('sky');
initFlight();
initWeapons();
initRace();
initLabels();
perf.mark('core modules');
// optional modules (added by feature work); each exports init() and update(dt, now). All are fetched in parallel, then
// initialised in this order. DEFERRED ones (heavy geometry builds) are initialised after the menu is on screen, so the
// loading screen does not wait for them; they join the update loop (in list order) once ready.
const OPTIONAL = ['graphics', 'buildings', 'trees', 'missiles', 'effects', 'environment', 'bombs', 'blast', 'damage', 'photostream', 'groundmask', 'water', 'landmarks', 'threats', 'photomesh', 'airport', 'airtraffic', 'combat', 'airshow', 'wingman', 'ui', 'hangar', 'traffic', 'streetlife', 'weather', 'tutorial', 'fuel', 'landing', 'logbook', 'padlock'];
const DEFERRED = new Set(['buildings', 'trees']);
const optional = [];   // [{ name, m, update }] in OPTIONAL order
const fetchFailed = e => /Failed to fetch dynamically|Importing a module script failed|error loading dynamically/i.test(String(e));   // Chrome, Safari, Firefox
// a dropped connection must not cost a part of the game: try again (with a query, some browsers remember a URL that failed)
async function load(name) {
  for (let k = 0; ; k++) {
    try { return { m: await import(`./${name}.js${k ? `?retry=${k}` : ''}`) }; }
    catch (e) { if (k === 3 || !fetchFailed(e)) return { e }; }
    await new Promise(r => setTimeout(r, 500 * (k + 1) ** 2));
  }
}
const imports = new Map(OPTIONAL.map(n => [n, load(n)]));
const broken = [];   // modules that did not load or start: named in the menu (noteBroken)
async function initModule(name) {
  const { m, e } = await imports.get(name);
  if (e) { console.error(name, e); broken.push(name); return; }
  try { await m.init?.(); } catch (err) { console.error(name, err); broken.push(name); return; }
  perf.mark(name);
  const entry = { name, m, update: m.update };
  const at = optional.findIndex(o => OPTIONAL.indexOf(o.name) > OPTIONAL.indexOf(name));
  at < 0 ? optional.push(entry) : optional.splice(at, 0, entry);
}
for (const name of OPTIONAL) if (!DEFERRED.has(name)) await initModule(name);
// compile all shaders in parallel (KHR_parallel_shader_compile) instead of stalling the first frames. With post-processing
// (tone mapping set by graphics.js) the scene renders into a linear render target, so compile that program variant.
// Hidden objects (missiles, explosions, the jet + its afterburner light in the menu) are made visible for the compile so
// their programs - and the light count of every lit material - match what the game will draw later.
async function precompile() {
  const hidden = [];
  ctx.shadows?.scan?.();   // (shadows.js: the depth twins of all casters start compiling in parallel too)
  scene.traverse(o => { if (!o.visible) { hidden.push(o); o.visible = true; } });
  try {
    const rt = renderer.toneMapping !== THREE.NoToneMapping ? new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }) : null;
    const prevRT = renderer.getRenderTarget();
    if (rt) renderer.setRenderTarget(rt);
    const p = renderer.compileAsync(scene, camera);   // the synchronous part collects + compiles; then it only waits
    renderer.setRenderTarget(prevRT);
    for (const o of hidden) o.visible = false; hidden.length = 0;
    await Promise.race([p, new Promise(r => setTimeout(r, 8000))]);
    rt?.dispose();
  } catch (e) { console.warn('precompile', e); }
  finally { for (const o of hidden) o.visible = false; }
  // then draw everything once (8x8 corner of the real HDR target + shadow atlas): ANGLE creates the GPU pipeline state of a
  // program at its first draw - without this, the first missile / explosion / weather layer / combat unit stalls a frame
  const t = ctx.post?.sceneRT;
  if (t) perf.warmDraw(scene, () => {
    const prevRT = renderer.getRenderTarget(), vp = t.viewport.clone(), sc = t.scissor.clone(), st = t.scissorTest;
    t.viewport.set(0, 0, 8, 8); t.scissor.set(0, 0, 8, 8); t.scissorTest = true;
    try { renderer.setRenderTarget(t); renderer.render(scene, camera); } finally { t.viewport.copy(vp); t.scissor.copy(sc); t.scissorTest = st; renderer.setRenderTarget(prevRT); }
    ctx.shadows?.warm?.();
    ctx.post?.warm?.();
  });
}
await precompile();
perf.mark('shader compile');

// ---- game state
const game = ctx.game;
if (save.get('settings.view') === 'cockpit') game.view = 'cockpit';   // chase / cockpit view (C) is remembered
ctx.SPAWN = { pos: world.ll2world(47.262, 11.300).setY(1150), hdg: 82 };
ctx.fmt = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const msgEl = $('msg'), warnEl = $('warn');
ctx.showMsg = (t, secs) => { msgEl.innerHTML = t; game.msgT = secs; };
ctx.missionText = () => {
  if (game.mode === 'race') return `Ring ${Math.min(race.idx + 1, rings.length)} / ${rings.length} · ${ctx.fmt(game.t)}`;
  if (game.mode === 'free') return `🎈 ${game.score} / ${balloons.length} · ${ctx.fmt(game.t)}`;
  if (game.mode === 'combat') return ctx.combat?.missionText?.() || '';
  if (game.mode === 'landing') return ctx.landing?.missionText?.() || '';
  return '';
};
// start position: a module may set ctx.spawnPlane = (mode) => {...}; default = airborne west of Innsbruck
ctx.spawnPlane = ctx.spawnPlane || (() => resetPlane(ctx.SPAWN.pos, ctx.SPAWN.hdg));

// start hold: an airborne start far from the boot area (free flight from Munich) waits behind #holdScreen until the streamed
// terrain / photos / buildings around the spawn have arrived (ctx.streaming.pending() = 0 for a moment, hud.js), at most HOLD_MAX s
const HOLD_MAX = 12, holdEl = $('holdScreen');
let hold = null;
function endHold(unpause) {
  if (!hold) return;
  const h = hold; hold = null; holdEl.hidden = true;
  const R = ctx.buildings?.region; if (R && h.bldBudget) R.budget = h.bldBudget;
  if (unpause) { game.paused = false; ctx.showMsg(h.msg, 3); }
}
function startGame(mode) {
  endHold(false);
  if (game.mode) ctx.emit('modeQuit', { mode: game.mode, t: game.t, done: game.done });   // (logbook.js files an unfinished flight)
  game.mode = mode; game.t = 0; game.done = false;
  for (const f of ctx.resetHooks) { try { f(mode); } catch (e) { ctx.fail('reset hook', e); } }
  ctx.emit('modeStart', { mode, start: startOf(mode) });
  ctx.spawnPlane(mode);
  ctx.timeScale = 1;
  const start = startOf(mode);
  const msg = start !== 'lowi' ? L(`Approach ${STARTS[start].name}<br><span style="font-size:20px">Heading south – towards the Alps</span>`, `Anflug ${STARTS[start].name}<br><span style="font-size:20px">Kurs Süd – Richtung Alpen</span>`)
    : ctx.tutorialActive ? L('Your first flight<br><span style="font-size:20px">Follow the steps on the card at the top left</span>', 'Dein erster Flug<br><span style="font-size:20px">Folge den Schritten auf der Karte links oben</span>')
    : mode === 'landing' ? (ctx.landing?.briefing?.() || L('Landing check: approach runway 26', 'Landeprüfung: Anflug Piste 26'))
    : mode === 'race' ? L('Let\'s go — fly through the rings!', 'Los geht\'s — fly through the rings!') : mode === 'combat' ? L('Scramble! Hostiles inbound — Exercise Alpenschild', 'Alarmstart! Feindkräfte im Anflug — Übung Alpenschild') : L('Let\'s go — pop the balloons, hunt the drones!', 'Los geht\'s — pop the balloons, hunt the drones!');
  ctx.ui?.openSheet?.(null);
  $('menu').style.display = 'none';
  if (start === 'lowi') { ctx.showMsg(msg, mode === 'landing' ? 7 : 3); game.paused = false; return; }
  // far from where the menu streamed: build the terrain around the jet now, then hold (paused) while photos / buildings arrive
  world.updateTerrainLod(plane.pos, quality.terrainLod, Infinity);
  game.paused = true; holdEl.hidden = false; ctx.showMsg('', 0);
  hold = { t: 0, quiet: 0, msg };
  // nothing is drawn behind the hold screen: let buildings.js prepare / build the Munich tiles with a bigger per-frame budget
  const R = ctx.buildings?.region; if (R?.budget) { hold.bldBudget = R.budget; R.budget = Math.max(R.budget, 12); }
  perf.holdDynRes?.(4);
}
function updateHold() {   // wall-clock time (the frame dt is capped at 100 ms, slow loading frames would stretch the hold)
  if (!hold) return;
  const now = performance.now() / 1000, d = Math.min(now - (hold.last ?? now), 0.5); hold.last = now;
  hold.t += d;
  const busy = !ctx.deferredReady || (ctx.streaming?.pending() ?? 0) > 0;
  hold.quiet = busy ? 0 : hold.quiet + d;
  if ((hold.t > 1 && hold.quiet > 0.4) || hold.t > HOLD_MAX) { hold.timedOut = hold.t > HOLD_MAX; ctx.lastHold = { t: +hold.t.toFixed(1), timedOut: hold.timedOut }; endHold(true); }
}
ctx.startHold = () => hold;   // tests
function respawn() {
  if (game.mode === 'race' && race.lastSafe) {
    const r = race.lastSafe, nx = rings[race.idx] || r;
    resetPlane(r.p, nx === r ? ctx.SPAWN.hdg : headingTo(r.p, nx.p), 190);
  } else if (game.mode === 'free') {
    // free flight: back in the air at the last safe spot (~10-15 s before the crash); the runway only if there is none (crash during take-off)
    if (!respawnAirborne()) ctx.spawnPlane(game.mode);
    ctx.showMsg(L('New attempt', 'Neuer Versuch'), 2);
  } else if (game.mode === 'combat') {
    // combat: no respawn after the last jet (debrief card, Esc -> menu); otherwise a replacement jet in the air
    if (game.done) return;
    if (!respawnAirborne()) ctx.spawnPlane(game.mode);
  } else ctx.spawnPlane(game.mode);
}
// only these missions end the flight itself; after the race finish or the last balloon (game.done) the jet flies on and can be resumed
const flightOver = () => game.done && (game.mode === 'combat' || game.mode === 'landing');
ctx.openMenu = () => openMenu();   // (logbook.js debrief: Menü)
function openMenu() {
  endHold(false);   // (a start still loading: the menu's Weiterfliegen continues from the spawn)
  ctx.ui?.menuOpened?.();   // ui.js: leaves photo mode, shows the Hangar button if a module registered ctx.openHangar
  game.paused = true;
  $('menu').style.display = 'flex';
  $('resume').style.display = game.mode && !flightOver() ? 'block' : 'none';
  $('restart').style.display = game.mode ? 'block' : 'none';
  const best = save.get('records.raceBest');
  const cbest = +save.get('records.combatBest', 0) || 0;
  ctx.logbook?.menuOpened?.();   // logbook.js: rank + XP bar
  $('best').textContent = [best ? `🏆 Best Ring Race time: ${ctx.fmt(+best)}` : '', cbest ? L(`⚔ Air combat best: ${cbest.toLocaleString('en-US')}`, `⚔ Luftkampf best: ${cbest.toLocaleString('de-AT')}`) : ''].filter(Boolean).join(' · ');
}
const resume = () => { initAudio(); ctx.ui?.openSheet?.(null); game.paused = false; $('menu').style.display = 'none'; };
$('btnFree').onclick = () => { initAudio(); startGame('free'); };
$('btnRace').onclick = () => { initAudio(); startGame('race'); };
if ($('btnCombat')) $('btnCombat').onclick = () => { initAudio(); startGame('combat'); };
if ($('btnLanding')) $('btnLanding').onclick = () => { initAudio(); startGame('landing'); };
$('resume').onclick = resume;
// quick restart: the current mode from its start (pause menu button, race finish / combat debrief, key 9). In flight 9 asks first
// (a second 9 within 2.5 s), in the menu or after the end of a mission it restarts at once.
ctx.restartGame = () => { if (!game.mode) return; initAudio(); startGame(game.mode); };
$('restart').onclick = ctx.restartGame;
let restartAsk = 0;
function restartKey() {
  if (!game.mode || ctx.photo?.active || ctx.hangar?.open || hold) return;
  const menuOpen = $('menu').style.display !== 'none';
  if (menuOpen || game.done || performance.now() < restartAsk) { restartAsk = 0; ctx.restartGame(); return; }
  restartAsk = performance.now() + 2500;
  ctx.showMsg(L('Restart?<br><span style="font-size:20px">Press <kbd>9</kbd> again</span>', 'Neu starten?<br><span style="font-size:20px">Nochmal <kbd>9</kbd> drücken</span>'), 2.5);
}
ctx.input.onPress((code, e) => {
  if (e?.tjHandled) return;   // ui.js consumed it (Escape closing photo mode or a menu sheet)
  if (ctx.photo?.active && (code === 'KeyC' || code === 'KeyI')) return;
  if (code === 'Escape') { game.paused && !hold ? (game.mode && !flightOver() && resume()) : openMenu(); }
  if (code === 'KeyC' && game.mode && !game.paused) { setView(game.view === 'chase' ? 'cockpit' : 'chase'); save.set('settings.view', game.view); }
  // Shift+I (plain I sits next to U / O / P and was too easy to hit mid-flight); flight.js keeps Shift from moving the throttle
  if (code === 'KeyI' && e?.shiftKey) { game.invert = !game.invert; save.set('settings.invert', game.invert); ctx.showMsg(game.invert ? L('Pitch inverted<br><span style="font-size:20px">W / ↑ = nose up · ⇧I</span>', 'Pitch invertiert<br><span style="font-size:20px">W / ↑ = Nase hoch · ⇧I</span>') : L('Pitch normal<br><span style="font-size:20px">W / ↑ = nose down · ⇧I</span>', 'Pitch normal<br><span style="font-size:20px">W / ↑ = Nase runter · ⇧I</span>'), 2); }
  if (code === 'KeyM') { const on = toggleAudio(); save.set('settings.sound', on); ctx.showMsg(on ? L('Sound on', 'Ton an') : L('Sound off', 'Ton aus'), 1.2); }   // ui.js syncs the menu switch
  if (code === 'Digit9') restartKey();
});
// auto-pause: the window / tab loses focus during a flight -> pause menu, so the jet does not fly on unattended
// (not while paused: menu, photo mode, hangar, a start still loading; not after the end of the flight). ?noautopause disables.
const AUTOPAUSE = !new URLSearchParams(location.search).has('noautopause');
function autoPause() {
  if (!AUTOPAUSE || !game.mode || game.paused || flightOver() || hold || ctx.photo?.active || ctx.hangar?.open) return;
  openMenu();
}
addEventListener('blur', autoPause);
document.addEventListener('visibilitychange', () => { if (document.hidden) autoPause(); });

function resize() {
  renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  resizeHud(); ctx.onResize.forEach(f => f());
}
addEventListener('resize', resize); resize();

// ---- main loop
// perf.beginFrame: skips frames when the tab is hidden, caps the rate (quality.fpsCap; 30 fps while the menu is open, so a
// 120 Hz ProMotion display does not render twice as often as needed), resets renderer.info and drives dynamic resolution.
const clock = new THREE.Clock();
const menuCentre = world.place('Absam').p;
let warnT = 0, warnTxt = '';
function frame(tRaf) {
  requestAnimationFrame(frame);
  if (!perf.beginFrame(tRaf)) return;
  const t0 = performance.now();
  // ctx.timeScale (combat kill cam slow motion) scales the simulation dt; UI timers (messages, warning beeps, stats) use real time
  // cap 0.1 s: real speed down to 10 fps (flight.js steps at 10 ms, missiles.js / combat.js split long frames), a long hitch does not jump
  const rdt = Math.min(clock.getDelta(), 0.1), now = clock.elapsedTime, dt = rdt * (ctx.timeScale ?? 1);
  updateHold(); if (gpuLost) game.paused = true;
  if (!game.paused && game.mode) {
    const lined = game.mode === 'race' && game.t === 0 && plane.onGround && plane.gSpeed < 0.5;   // the race clock starts when the jet rolls
    if (!game.done && !lined) game.t += dt;
    if (plane.alive) stepPlane(dt);
    else if ((plane.deadT -= dt) <= 0) respawn();
  }
  updateWeapons(dt, now);
  updateRace(now);
  updateJetModel(dt);
  if (ctx.photo?.active) ctx.photo.updateCamera(rdt);   // photo mode (ui.js): free orbit camera, simulation paused
  else if (game.mode && plane.alive) updateCamera(dt);
  else if (!game.mode) { // menu fly-by
    const a = now * 0.03, c = menuCentre;
    camera.position.set(c.x + Math.sin(a) * 9000, 2600, c.z + Math.cos(a) * 9000);
    camera.lookAt(c.x, 900, c.z);
  }
  camera.updateMatrixWorld();
  let ta = performance.now();
  perf.addTime('core', ta - t0);
  updateSky();
  let tb = performance.now(); perf.addTime('sky', tb - ta);
  for (const o of optional) {
    if (!o.update) continue;
    try { o.update(dt, now); } catch (e) { ctx.fail(o.name, e); }
    ta = performance.now(); perf.addTime(o.name, ta - tb); tb = ta;
  }
  updateAudio();
  world.updateTerrainLod(camera.position, quality.terrainLod);   // after the modules: debug cameras may move the camera
  { const tu = performance.now(); if (perf.pumpPreupload()) perf.addTime('preupload', performance.now() - tu); }   // budgeted geometry uploads

  if (game.msgT > 0 && (game.msgT -= rdt) <= 0) msgEl.innerHTML = '';
  let warn = '';
  try { warn = ctx.warning?.() || ''; } catch (e) { ctx.fail('warning', e); }
  if (plane.alive && !game.paused && game.mode) {
    // the ground comes first: PULL UP beats every other caution except EJECT (effects.js) and GEAR on a normal approach
    if (plane.danger && !warn.startsWith('EJECT') && !(warn === 'GEAR' && plane.vel.y > -8)) warn = 'PULL UP';
    else if (!warn && plane.stall) warn = 'STALL';
    else if (!warn && plane.out) warn = 'LEAVING AREA – TURNING BACK';
  }
  if (warn && !warn.startsWith('LEAVING') && (warnT -= rdt) <= 0) { ctx.audio.tone(950, 950, 0.18, 0.1, 'square'); warnT = 0.45; }
  const wt = warn && (Math.floor(now * 3) % 2 || warn.startsWith('LEAVING')) ? warn : '';
  if (wt !== warnTxt) warnEl.textContent = warnTxt = wt;   // no DOM write unless it changed

  const t1 = performance.now();
  perf.addTime('misc', t1 - tb);
  ctx.render();
  const t2 = performance.now();
  drawHUD(); updateStats(rdt); updateLabels();
  const t3 = performance.now();
  perf.addTime('render', t2 - t1); perf.addTime('hud', t3 - t2);
  perf.endFrame(t1 - t0 + t3 - t2, t2 - t1);
}
// parts that did not load (after the retries) or did not start: say so in the menu instead of offering a mission without enemies
function noteBroken() {
  if (!broken.length) return;
  for (const [id, m] of [['btnCombat', 'combat'], ['btnLanding', 'landing']]) if (broken.includes(m) && $(id)) { $(id).disabled = true; $(id).style.opacity = 0.4; }
  let el = $('loadNote');
  if (!el) {
    el = document.createElement('div'); el.id = 'loadNote'; el.className = 'tip'; $('best')?.after(el);
    el.addEventListener('click', e => { if (e.target.closest('button')) { save.flush(); location.reload(); } });
  }
  el.innerHTML = `<b>${L('Incomplete', 'Unvollständig')}</b> <span>${L('Parts of the game could not be loaded', 'Teile des Spiels konnten nicht geladen werden')} (${broken.join(', ')})</span><button type="button">${L('Reload', 'Neu laden')}</button>`;
}
noteBroken();
$('loading').remove();
perf.mark('menu shown');
if (['#race', '#free', '#combat', '#landing'].includes(location.hash)) startGame(location.hash.slice(1)); else openMenu();
requestAnimationFrame(frame);
// deferred heavy modules: start once a few frames of the menu are on screen; each one's shaders are compiled
// in parallel before its meshes are drawn for the first time
(async () => {
  await new Promise(r => { let n = 0; const f = () => (++n >= 5 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
  for (const name of OPTIONAL) {
    if (!DEFERRED.has(name)) continue;
    await new Promise(r => setTimeout(r, 0));
    await initModule(name);
  }
  noteBroken();
  await precompile();
  perf.dropStubs();
  perf.mark('deferred ready');
  perf.holdDynRes(3);   // let the hitches of the deferred builds pass before judging the frame rate
  ctx.deferredReady = true;
})();
