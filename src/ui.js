// Menu sheets (Steuerung / Einstellungen), persisted settings, weak-GPU tip, HUD toggle (H) and photo mode (O).
//
//   ctx.ui     { openSheet(name|null), menuOpened(), settings, tipShown() }
//   ctx.photo  { active, enter(), exit(), save(), updateCamera(dt) }  — main.js calls updateCamera instead of the chase
//              camera while active (game.paused = true, so the simulation and all weapons are frozen)
//   ctx.hudHidden  true while H has the HUD switched off (CSS class body.hud-off; #msg / #warn stay visible)
// Settings in the save profile (save.js, 'tiroljet.v1'; migrated from the old tiroljet_* keys): settings.difficulty (easy|normal|hard
// -> ctx.game.difficulty), settings.invert, settings.sound (false = off; also written by main.js on M), settings.killcam (shared with
// combat.js), settings.fuel ('real' | 'unlimited'; unset = by difficulty, fuel.js), hints.gputipDismissed, settings.start (free-flight start point: 'lowi' | 'muc' -> ctx.game.start, flight.js STARTS).
// Spielstand row of the settings sheet: export (download .json) / import (file picker -> save.importJSON -> reload).
// Key handlers here run before main.js's (optional modules are initialised first); a handled Escape sets e.tjHandled.
import { ctx, THREE } from './ctx.js';
import { toggleAudio } from './audio.js';
import { setView } from './flight.js';
import { save, downloadSave, importSaveFile } from './save.js';
import { L } from './i18n.js';

const $ = id => document.getElementById(id);
const DIFFS = ['easy', 'normal', 'hard'], STARTS = ['lowi', 'muc'];

// ------------------------------------------------------------------ sheets
let openName = null;
const sheets = {};
function openSheet(name) {
  openName = sheets[name] ? name : null;
  for (const [n, el] of Object.entries(sheets)) el.hidden = n !== openName;
  if (openName === 'settings') syncSettings();
  if (openName === 'logbook') ctx.logbook?.renderSheet?.();
  if (openName) sheets[openName].querySelector('.x')?.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ settings
function syncSettings() {
  const g = ctx.game;
  for (const b of document.querySelectorAll('#setDifficulty [data-v]')) b.classList.toggle('on', b.dataset.v === (g.difficulty || 'normal'));
  for (const b of document.querySelectorAll('#setStart [data-v]')) b.classList.toggle('on', b.dataset.v === (g.start || 'lowi'));
  const fuel = ctx.fuel?.setting?.() || (save.get('settings.fuel') ?? (g.difficulty === 'easy' ? 'unlimited' : 'real'));
  for (const b of document.querySelectorAll('#setFuel [data-v]')) b.classList.toggle('on', b.dataset.v === fuel);
  const ks = ctx.combat?.state;
  $('setKillcam')?.setAttribute('aria-pressed', String(ks ? !!ks.killcam : save.get('settings.killcam', true) !== false));
  $('setInvert')?.setAttribute('aria-pressed', String(!!g.invert));
  $('setSound')?.setAttribute('aria-pressed', String(ctx.audio.on !== false));
}
function setDifficulty(v) {
  if (!DIFFS.includes(v)) return;
  ctx.game.difficulty = v; save.set('settings.difficulty', v);
  save.del('settings.fuel');   // the difficulty picks the fuel default again (easy: unbegrenzt); the Treibstoff switch overrides it
  syncSettings();
}
// Treibstoff: 'real' (fuel burns, bingo, refuel at LOWI) | 'unlimited'; settings.fuel, read by fuel.js
function setFuel(v) {
  if (v !== 'real' && v !== 'unlimited') return;
  save.set('settings.fuel', v); syncSettings();
}
function setStart(v) {
  if (!STARTS.includes(v)) return;
  ctx.game.start = v; save.set('settings.start', v); syncSettings();
}
function setKillcam(on) {
  const s = ctx.combat?.state; if (s) s.killcam = on;   // combat.js reads the same key at init; the menu pauses (kill cam already stopped)
  save.set('settings.killcam', !!on); syncSettings();
}
function setInvert(on) { ctx.game.invert = on; save.set('settings.invert', !!on); syncSettings(); }
function setSound(on) { if ((ctx.audio.on !== false) !== on) toggleAudio(); save.set('settings.sound', !!on); syncSettings(); }
// Spielstand: export = download the profile as .json; import = pick a file, replace the profile, reload (every module re-reads it)
function saveNote(t) { const el = $('saveNote'); if (el) el.textContent = t; }
async function importPicked(file) {
  if (!file) return;
  let ok = false; try { ok = await importSaveFile(file); } catch (e) { ok = false; }
  if (!ok) { saveNote(L('File is not a Tirol Jet save file', 'Datei ist kein Tirol-Jet-Spielstand')); return; }
  saveNote(L('Save file loaded – restarting…', 'Spielstand geladen – Neustart…'));
  setTimeout(() => location.reload(), 600);
}

// ------------------------------------------------------------------ weak-GPU tip
// wanted when perf.js's GPU detection says 'low' (but a saved / chosen level is higher), or the first 10 s of flying averaged
// > 30 ms per frame. Only shown while the level is not 'low' yet; × (or picking Niedrig) dismisses it for good.
const tip = { want: false, measT: 0, measN: 0, done: false, last: 0 };
const tipDismissed = () => !!save.get('hints.gputipDismissed', false);
function showTips() {
  const on = tip.want && !tipDismissed() && ctx.quality?.level !== 'low';
  for (const el of document.querySelectorAll('.gpuTip')) el.hidden = !on;
}
function dismissTip() { save.set('hints.gputipDismissed', true); showTips(); }

// ------------------------------------------------------------------ HUD toggle
function setHud(hidden) { ctx.hudHidden = hidden; document.body.classList.toggle('hud-off', hidden); }

// ------------------------------------------------------------------ photo mode
const PRESETS = [   // [yaw offset from the jet's heading (deg, 180 = behind), elevation (deg), distance (m), fov]
  [180, 8, 34, 50],    // 1 chase
  [95, 4, 28, 45],     // 2 side
  [20, -3, 26, 55],    // 3 low front
  [200, 55, 90, 40],   // 4 high above
];
const ph = { active: false, yaw: 0, pitch: 0.15, dist: 40, fov: 50, off: new THREE.Vector3(), prevView: 'chase', drag: null, statusT: 0 };
const _v = new THREE.Vector3(), _f = new THREE.Vector3(), _r = new THREE.Vector3(), _t = new THREE.Vector3();
const barEl = () => $('photoBar');
function jetHeading() { _f.set(0, 0, -1).applyQuaternion(ctx.plane.q); return Math.atan2(_f.x, _f.z); }   // yaw of the nose (atan2(x, z))
function enterPhoto() {
  const g = ctx.game, P = ctx.plane;
  if (ph.active || !g.mode || g.paused || !P?.alive) return;
  ph.active = true; g.paused = true; ph.prevView = g.view;
  if (g.view !== 'chase') setView('chase');
  // start from the current camera position relative to the jet
  _v.subVectors(ctx.camera.position, P.pos);
  ph.dist = THREE.MathUtils.clamp(_v.length(), 12, 400);
  ph.yaw = Math.atan2(_v.x, _v.z); ph.pitch = Math.asin(THREE.MathUtils.clamp(_v.y / (ph.dist || 1), -0.95, 0.95));
  ph.fov = 50; ph.off.set(0, 0, 0);
  document.body.classList.add('photo');
  const b = barEl(); if (b) b.hidden = false;
  status('');
}
function exitPhoto() {
  if (!ph.active) return;
  ph.active = false; ph.drag = null;
  document.body.classList.remove('photo', 'dragging');
  const b = barEl(); if (b) b.hidden = true;
  if (ph.prevView !== ctx.game.view) setView(ph.prevView);
  ctx.game.paused = false;
}
function applyPreset(i) {
  const p = PRESETS[i]; if (!p) return;
  ph.yaw = jetHeading() + p[0] * Math.PI / 180; ph.pitch = p[1] * Math.PI / 180; ph.dist = p[2]; ph.fov = p[3]; ph.off.set(0, 0, 0);
}
function status(t) {
  const st = barEl()?.querySelector('.st'); if (!st) return;
  if (!st.dataset.help) st.dataset.help = st.innerHTML;
  st.innerHTML = t || st.dataset.help; ph.statusT = t ? 2.5 : 0;
}
function photoName() {
  const P = ctx.plane, w = ctx.world;
  let near = null, nd = Infinity;
  for (const p of w?.places || []) { const d = Math.hypot(p.p.x - P.pos.x, p.p.z - P.pos.z); if (d < nd) { nd = d; near = p; } }
  const place = String(near?.n || 'tirol').replace(/<[^>]*>/g, '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  const d = new Date(), z = n => String(n).padStart(2, '0');
  return `tirol-jet-${place || 'tirol'}-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.png`;
}
function savePhoto() {
  if (!ph.active) return;
  const name = photoName();
  // the WebGL drawing buffer is only valid right after a render (no preserveDrawingBuffer): render, then read it at once
  ctx.render();
  ctx.renderer.domElement.toBlob(blob => {
    if (!blob) { status(L('Photo failed', 'Foto fehlgeschlagen')); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    status(L(`Saved: ${name}`, `Gespeichert: ${name}`));
  }, 'image/png');
  const fl = $('photoFlash');
  if (fl) { fl.style.transition = 'none'; fl.style.opacity = '0.7'; requestAnimationFrame(() => { fl.style.transition = ''; fl.style.opacity = '0'; }); }
  ctx.audio.tone?.(1800, 900, 0.06, 0.05, 'triangle', true);   // shutter (the game is paused: past the gate)
}
function updatePhotoCamera(dt) {
  const cam = ctx.camera, P = ctx.plane, keys = ctx.input.keys;
  // WASD / QE move the orbit centre (camera-relative, horizontal), Shift = faster
  const sp = (keys.ShiftLeft || keys.ShiftRight ? 120 : 30) * Math.max(1, ph.dist / 60) * dt;
  _f.set(-Math.sin(ph.yaw), 0, -Math.cos(ph.yaw));   // from the camera towards the centre
  _r.set(-_f.z, 0, _f.x);
  if (keys.KeyW) ph.off.addScaledVector(_f, sp);
  if (keys.KeyS) ph.off.addScaledVector(_f, -sp);
  if (keys.KeyD) ph.off.addScaledVector(_r, sp);
  if (keys.KeyA) ph.off.addScaledVector(_r, -sp);
  if (keys.KeyE) ph.off.y += sp;
  if (keys.KeyQ) ph.off.y -= sp;
  if (keys.ArrowLeft) ph.yaw -= dt * 1.2;
  if (keys.ArrowRight) ph.yaw += dt * 1.2;
  if (keys.ArrowUp) ph.pitch = Math.min(1.45, ph.pitch + dt * 0.8);
  if (keys.ArrowDown) ph.pitch = Math.max(-1.2, ph.pitch - dt * 0.8);
  _t.copy(P.pos).add(ph.off);
  const cp = Math.cos(ph.pitch);
  cam.position.set(_t.x + Math.sin(ph.yaw) * cp * ph.dist, _t.y + Math.sin(ph.pitch) * ph.dist, _t.z + Math.cos(ph.yaw) * cp * ph.dist);
  const ground = ctx.world?.heightAt?.(cam.position.x, cam.position.z);
  if (Number.isFinite(ground) && cam.position.y < ground + 2) cam.position.y = ground + 2;
  cam.up.set(0, 1, 0);
  cam.lookAt(_t);
  if (cam.fov !== ph.fov) { cam.fov = ph.fov; cam.updateProjectionMatrix(); }
  if (ph.statusT > 0 && (ph.statusT -= dt) <= 0) status('');
}
function hookPointer() {
  const cv = ctx.renderer.domElement;
  cv.addEventListener('pointerdown', e => {
    if (!ph.active) return;
    ph.drag = { x: e.clientX, y: e.clientY }; cv.setPointerCapture?.(e.pointerId); document.body.classList.add('dragging');
  });
  cv.addEventListener('pointermove', e => {
    if (!ph.active || !ph.drag) return;
    const dx = e.clientX - ph.drag.x, dy = e.clientY - ph.drag.y; ph.drag.x = e.clientX; ph.drag.y = e.clientY;
    ph.yaw -= dx * 0.006; ph.pitch = THREE.MathUtils.clamp(ph.pitch + dy * 0.005, -1.2, 1.45);
  });
  const up = () => { ph.drag = null; document.body.classList.remove('dragging'); };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', e => {
    if (!ph.active) return;
    e.preventDefault();
    if (e.altKey) ph.fov = THREE.MathUtils.clamp(ph.fov * Math.exp(e.deltaY * 0.001), 15, 90);   // Alt + wheel = lens
    else ph.dist = THREE.MathUtils.clamp(ph.dist * Math.exp(e.deltaY * 0.0015), 8, 2500);
  }, { passive: false });
}

// ------------------------------------------------------------------ init / update
export function init() {
  const g = ctx.game;
  // persisted settings
  const d = save.get('settings.difficulty'); if (DIFFS.includes(d)) g.difficulty = d; else g.difficulty ??= 'normal';
  if (save.get('settings.invert') === true) g.invert = true;
  const st = save.get('settings.start'); g.start = STARTS.includes(st) ? st : (g.start || 'lowi');
  if (save.get('settings.sound') === false && ctx.audio.on !== false) toggleAudio();

  sheets.controls = $('sheetControls'); sheets.settings = $('sheetSettings'); sheets.logbook = $('sheetLogbook');
  for (const k of Object.keys(sheets)) if (!sheets[k]) delete sheets[k];
  $('btnControls')?.addEventListener('click', () => openSheet('controls'));
  $('btnSettings')?.addEventListener('click', () => openSheet('settings'));
  $('btnHangar')?.addEventListener('click', () => { openSheet(null); ctx.openHangar?.(); });
  for (const el of Object.values(sheets)) {
    el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) openSheet(null); });   // backdrop or ×
    // keys typed inside a sheet stay there (Escape still reaches the game handlers, which close the sheet)
    el.addEventListener('keydown', e => { if (e.key !== 'Escape') e.stopPropagation(); });
  }
  $('setDifficulty')?.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setDifficulty(b.dataset.v); });
  $('setStart')?.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setStart(b.dataset.v); });
  $('setFuel')?.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setFuel(b.dataset.v); });
  $('setKillcam')?.addEventListener('click', e => setKillcam(e.currentTarget.getAttribute('aria-pressed') !== 'true'));
  $('setInvert')?.addEventListener('click', e => setInvert(e.currentTarget.getAttribute('aria-pressed') !== 'true'));
  $('setSound')?.addEventListener('click', e => setSound(e.currentTarget.getAttribute('aria-pressed') !== 'true'));
  $('saveExport')?.addEventListener('click', () => { downloadSave(); saveNote(L('Exported', 'Exportiert')); });
  $('saveImport')?.addEventListener('click', () => $('saveFile')?.click());
  $('saveFile')?.addEventListener('change', e => { importPicked(e.target.files?.[0]); e.target.value = ''; });
  $('btnLogbook')?.addEventListener('click', () => openSheet('logbook'));
  for (const el of document.querySelectorAll('.gpuTip')) el.addEventListener('click', e => {
    const b = e.target.closest('[data-tip]'); if (!b) return;
    if (b.dataset.tip === 'close') dismissTip(); else openSheet('settings');
  });
  $('quality')?.addEventListener('change', () => { if ($('quality').value === 'low') dismissTip(); });
  ctx.onQualityChange?.push(() => showTips());
  tip.want = ctx.perf?.detectLevel?.(ctx.quality?.gpu || '') === 'low' || new URLSearchParams(location.search).has('gputip');   // ?gputip = preview
  showTips();

  const bar = barEl();
  bar?.addEventListener('click', e => { const b = e.target.closest('[data-photo]'); if (!b) return; b.dataset.photo === 'save' ? savePhoto() : exitPhoto(); });
  hookPointer();

  ctx.input.onPress((code, e) => {
    if (e?.target?.tagName === 'SELECT' || e?.target?.tagName === 'INPUT') return;
    if (code === 'Escape') {
      if (ph.active) { exitPhoto(); if (e) e.tjHandled = true; }
      else if (openName) { openSheet(null); if (e) e.tjHandled = true; }
      return;
    }
    if (ph.active) {
      if (code === 'KeyO') exitPhoto();
      else if (code === 'Enter' || code === 'NumpadEnter') { e?.preventDefault?.(); savePhoto(); }
      else if (/^Digit[1-4]$/.test(code)) applyPreset(+code.slice(5) - 1);
      return;
    }
    if (code === 'KeyO') enterPhoto();
    if (code === 'KeyH' && ctx.game.mode && !ctx.game.paused) { setHud(!ctx.hudHidden); ctx.showMsg(`<span style="font-size:22px">HUD ${ctx.hudHidden ? L('off · H', 'aus · H') : L('on', 'an')}</span>`, 1.2); }
    if (code === 'KeyI' || code === 'KeyU' || code === 'KeyM') setTimeout(syncSettings, 0);   // main.js / combat.js toggle after this handler
  });
  ctx.resetHooks.push(() => { if (ph.active) exitPhoto(); });

  ctx.photo = { get active() { return ph.active; }, enter: enterPhoto, exit: exitPhoto, save: savePhoto, preset: applyPreset, updateCamera: updatePhotoCamera, state: ph };
  ctx.ui = { openSheet, menuOpened, syncSettings, setStart, get sheet() { return openName; }, tip, showTips };
}
// main.js calls this whenever the menu is (re)opened
function menuOpened() {
  if (ph.active) exitPhoto();
  const hb = $('btnHangar'); if (hb) hb.hidden = typeof ctx.openHangar !== 'function';
  showTips();
}
export function update() {
  const g = ctx.game, now = performance.now();
  const hb = $('btnHangar');
  if (hb && hb.hidden === (typeof ctx.openHangar === 'function')) hb.hidden = typeof ctx.openHangar !== 'function';   // a late module may add it
  // frame-time probe over the first 10 s of real flying (real time, unpaused, not capped by the menu)
  const dtR = tip.last ? now - tip.last : 0; tip.last = now;
  if (!tip.done && g.mode && !g.paused && dtR > 0 && dtR < 250) {
    tip.measT += dtR; tip.measN++;
    if (tip.measT >= 10000) {
      tip.done = true;
      if (tip.measT / tip.measN > 30 && ctx.quality?.level !== 'low') { tip.want = true; showTips(); }
    }
  }
}
