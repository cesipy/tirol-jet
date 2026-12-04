// Boot, menu, game modes, main loop. Integration point for all modules.
import { ctx, THREE } from './ctx.js';
import './input.js';
import { initAudio, toggleAudio, updateAudio } from './audio.js';
import { world } from './world.js';
import { initSky, updateSky } from './sky.js';
import { plane, initFlight, resetPlane, stepPlane, updateCamera, setView, updateJetModel, headingTo, respawnAirborne } from './flight.js';
import { initWeapons, updateWeapons, balloons } from './weapons.js';
import { initRace, updateRace, rings, race } from './race.js';
import { initLabels, updateLabels, drawHUD, updateStats, resizeHud, setMiniImage } from './hud.js';
import { perf, quality, initPerf } from './perf.js';   // sets ctx.quality before anything below reads it
perf.mark('html+scripts');

const $ = id => document.getElementById(id);

// ---- renderer
// MSAA only on 'high': with post-processing (graphics.js) the scene renders into a non-MSAA target + FXAA anyway, so a
// multisampled canvas only costs memory/bandwidth. pixelRatio from ctx.quality (Retina at 2.0 = 2.6x the pixels of 1.25).
const renderer = new THREE.WebGLRenderer({ antialias: quality.antialias, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(quality.pixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.domElement.id = 'gl';
document.body.prepend(renderer.domElement);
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
scene.add(world.buildTerrain(orthoTex));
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
const OPTIONAL = ['graphics', 'buildings', 'trees', 'missiles', 'effects', 'environment', 'bombs', 'blast', 'damage', 'photostream', 'water', 'threats', 'photomesh', 'airport', 'airtraffic', 'combat', 'airshow', 'wingman', 'ui', 'hangar', 'traffic', 'weather', 'tutorial', 'padlock'];
const DEFERRED = new Set(['buildings', 'trees']);
const optional = [];   // [{ name, m, update }] in OPTIONAL order
const imports = new Map(OPTIONAL.map(n => [n, import(`./${n}.js`).then(m => ({ m }), e => ({ e }))]));
const missing = e => String(e).includes('Failed to fetch dynamically imported module') || String(e).includes('Importing a module script failed');
async function initModule(name) {
  const { m, e } = await imports.get(name);
  if (e) { if (!missing(e)) console.error(name, e); return; }
  try { await m.init?.(); } catch (err) { console.error(name, err); return; }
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
    const prevRT = renderer.getRenderTarget(), vp = t.viewport.clone();
    t.viewport.set(0, 0, 8, 8); t.scissor.set(0, 0, 8, 8); t.scissorTest = true;
    try { renderer.setRenderTarget(t); renderer.render(scene, camera); } finally { t.viewport.copy(vp); t.scissorTest = false; renderer.setRenderTarget(prevRT); }
    ctx.shadows?.warm?.();
    ctx.post?.warm?.();
  });
}
await precompile();
perf.mark('shader compile');

// ---- game state
const game = ctx.game;
ctx.SPAWN = { pos: world.ll2world(47.262, 11.300).setY(1150), hdg: 82 };
ctx.fmt = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const msgEl = $('msg'), warnEl = $('warn');
ctx.showMsg = (t, secs) => { msgEl.innerHTML = t; game.msgT = secs; };
ctx.missionText = () => {
  if (game.mode === 'race') return `Ring ${Math.min(race.idx + 1, rings.length)} / ${rings.length} · ${ctx.fmt(game.t)}`;
  if (game.mode === 'free') return `🎈 ${game.score} / ${balloons.length} · ${ctx.fmt(game.t)}`;
  if (game.mode === 'combat') return ctx.combat?.missionText?.() || '';
  return '';
};
// start position: a module may set ctx.spawnPlane = (mode) => {...}; default = airborne west of Innsbruck
ctx.spawnPlane = ctx.spawnPlane || (() => resetPlane(ctx.SPAWN.pos, ctx.SPAWN.hdg));

function startGame(mode) {
  game.mode = mode; game.t = 0; game.done = false;
  ctx.resetHooks.forEach(f => f(mode));
  ctx.spawnPlane(mode);
  ctx.timeScale = 1;
  ctx.showMsg(mode === 'race' ? 'Los geht\'s — fly through the rings!' : mode === 'combat' ? 'Alarmstart! Feindkräfte im Anflug — Übung Alpenschild' : 'Los geht\'s — pop the balloons, hunt the drones!', 3);
  ctx.ui?.openSheet?.(null);
  game.paused = false; $('menu').style.display = 'none';
}
function respawn() {
  if (game.mode === 'race' && race.lastSafe) {
    const r = race.lastSafe, nx = rings[race.idx] || r;
    resetPlane(r.p, nx === r ? ctx.SPAWN.hdg : headingTo(r.p, nx.p), 190);
  } else if (game.mode === 'free') {
    // free flight: back in the air at the last safe spot (~10-15 s before the crash); the runway only if there is none (crash during take-off)
    if (!respawnAirborne()) ctx.spawnPlane(game.mode);
    ctx.showMsg('Neuer Versuch', 2);
  } else if (game.mode === 'combat') {
    // combat: no respawn after the last jet (debrief card, Esc -> menu); otherwise a replacement jet in the air
    if (game.done) return;
    if (!respawnAirborne()) ctx.spawnPlane(game.mode);
  } else ctx.spawnPlane(game.mode);
}
function openMenu() {
  ctx.ui?.menuOpened?.();   // ui.js: leaves photo mode, shows the Hangar button if a module registered ctx.openHangar
  game.paused = true;
  $('menu').style.display = 'flex';
  $('resume').style.display = game.mode && !game.done ? 'block' : 'none';
  const best = localStorage.getItem('tiroljet_best');
  const cbest = +localStorage.getItem('tiroljet_combat_best') || 0;
  $('best').textContent = [best ? `🏆 Best Ring Race time: ${ctx.fmt(+best)}` : '', cbest ? `⚔ Luftkampf best: ${cbest.toLocaleString('de-AT')}` : ''].filter(Boolean).join(' · ');
}
const resume = () => { initAudio(); ctx.ui?.openSheet?.(null); game.paused = false; $('menu').style.display = 'none'; };
$('btnFree').onclick = () => { initAudio(); startGame('free'); };
$('btnRace').onclick = () => { initAudio(); startGame('race'); };
if ($('btnCombat')) $('btnCombat').onclick = () => { initAudio(); startGame('combat'); };
$('resume').onclick = resume;
ctx.input.onPress((code, e) => {
  if (e?.tjHandled) return;   // ui.js consumed it (Escape closing photo mode or a menu sheet)
  if (ctx.photo?.active && (code === 'KeyC' || code === 'KeyI')) return;
  if (code === 'Escape') { game.paused ? (game.mode && !game.done && resume()) : openMenu(); }
  if (code === 'KeyC') setView(game.view === 'chase' ? 'cockpit' : 'chase');
  if (code === 'KeyI') { game.invert = !game.invert; try { localStorage.setItem('tiroljet_invert', game.invert ? '1' : '0'); } catch (err) { /* private mode */ } ctx.showMsg(game.invert ? 'Pitch inverted: W / ↑ = nose up' : 'Pitch normal: W / ↑ = nose down', 2); }
  if (code === 'KeyM') ctx.showMsg(toggleAudio() ? 'Sound on' : 'Sound off', 1.2);
});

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
  const rdt = Math.min(clock.getDelta(), 0.05), now = clock.elapsedTime, dt = rdt * (ctx.timeScale ?? 1);
  if (!game.paused && game.mode) {
    if (!game.done) game.t += dt;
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
    o.update(dt, now);
    ta = performance.now(); perf.addTime(o.name, ta - tb); tb = ta;
  }
  updateAudio();
  world.updateTerrainLod(camera.position, quality.terrainLod);   // after the modules: debug cameras may move the camera
  { const tu = performance.now(); if (perf.pumpPreupload()) perf.addTime('preupload', performance.now() - tu); }   // budgeted geometry uploads

  if (game.msgT > 0 && (game.msgT -= rdt) <= 0) msgEl.innerHTML = '';
  let warn = ctx.warning?.() || '';
  if (!warn && plane.alive && !game.paused && game.mode) {
    if (plane.danger) warn = 'PULL UP';
    else if (plane.stall) warn = 'STALL';
    else if (plane.out) warn = 'LEAVING AREA – TURNING BACK';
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
$('loading').remove();
perf.mark('menu shown');
if (location.hash === '#race' || location.hash === '#free' || location.hash === '#combat') startGame(location.hash.slice(1)); else openMenu();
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
  await precompile();
  perf.mark('deferred ready');
  perf.holdDynRes(3);   // let the hitches of the deferred builds pass before judging the frame rate
  ctx.deferredReady = true;
})();
