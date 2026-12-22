// Performance: quality presets (ctx.quality), dynamic resolution, frame limiter, profiler overlay, boot timings.
// Imported by main.js BEFORE the renderer and the optional modules are created, so everything can read ctx.quality.
//
//   ctx.quality          live object (mutated in place on change – keep the reference): see PRESETS below for the fields
//   ctx.onQualityChange  [fn(q, prev)] – called after the level changed (prev = copy of the old values)
//   ctx.perf             { boot, mark(name), time(name, fn), setQuality(level), cycleQuality(), toggleOverlay(), yield(), ... }
// Keys: P or F3 = cycle quality · F2 or ` (backquote) = profiler overlay.  URL: ?q=low|medium|high forces a level (not saved).
// Level choice persists in localStorage 'tiroljet_quality' (only once the player picked one; otherwise auto-detect).
import { ctx } from './ctx.js';
import { save } from './save.js';
import { L } from './i18n.js';

export const LEVELS = ['low', 'medium', 'high', 'ultra'];
const LABEL = { low: L('Low', 'Niedrig'), medium: L('Medium', 'Mittel'), high: L('High', 'Hoch'), ultra: 'Ultra' };
// pixelRatio is a cap (min with devicePixelRatio). particles = budget fraction (missiles.js / bombs.js read it).
// 'ultra' (never auto-detected, for strong desktop cards): quality.name = 'ultra' but quality.level stays 'high', so every
// module's low / medium / high table keeps working; modules with an extra ultra step read quality.name (photostream.js rings,
// graphics.js TEX_R, trees.js radius / pool / LOD, buildings.js triangle budget). supersample: the scene renders at
// devicePixelRatio x 1.5 (capped by pixelRatio) and is scaled down = supersampling on 1080p / 1440p screens; dynamic
// resolution still backs off when the card cannot hold the frame rate.
export const PRESETS = {
  low: {
    pixelRatio: 1.0, antialias: false, fpsCap: 30, bloom: false, bloomRes: 0.25, shadows: false, shadowCascades: 0, shadowMapSize: 0,
    ao: false, aa: 'fxaa', msaa: 0,
    clouds: 'low', cloudSteps: 12, trees: true, treeRadius: 1500, treeMax: 15000,
    buildingDetail: 0, buildingLodDist: 4500, particles: 0.4, particlesMax: 6000,
    hiresPhotos: false, anisotropy: 2, terrainLod: 0.6, hudPixelRatio: 1,
  },
  medium: {
    pixelRatio: 1.25, antialias: false, fpsCap: 60, bloom: true, bloomRes: 0.5, shadows: true, shadowCascades: 2, shadowMapSize: 2048,
    ao: true, aa: 'smaa', msaa: 0,
    clouds: 'medium', cloudSteps: 18, trees: true, treeRadius: 3500, treeMax: 60000,
    buildingDetail: 1, buildingLodDist: 9000, particles: 0.7, particlesMax: 12000,
    hiresPhotos: true, anisotropy: 8, terrainLod: 1.0, hudPixelRatio: 1.5,
  },
  high: {
    pixelRatio: 2.0, antialias: false, fpsCap: 0, bloom: true, bloomRes: 1.0, shadows: true, shadowCascades: 3, shadowMapSize: 3072,
    ao: true, aa: 'smaa', msaa: 4,
    clouds: 'high', cloudSteps: 26, trees: true, treeRadius: 6000, treeMax: 150000,
    buildingDetail: 2, buildingLodDist: 16000, particles: 1, particlesMax: 22000,
    hiresPhotos: true, anisotropy: 16, terrainLod: 1.6, hudPixelRatio: 2,
  },
  ultra: {
    as: 'high', supersample: 1.5,
    pixelRatio: 2.0, antialias: false, fpsCap: 0, bloom: true, bloomRes: 1.0, shadows: true, shadowCascades: 3, shadowMapSize: 4096,
    ao: true, aa: 'smaa', msaa: 4,
    clouds: 'high', cloudSteps: 26, trees: true, treeRadius: 6000, treeMax: 130000,
    buildingDetail: 2, buildingLodDist: 24000, particles: 1, particlesMax: 30000,
    hiresPhotos: true, anisotropy: 16, terrainLod: 2.3, hudPixelRatio: 2,
  },
};
// settings that only take effect after a reload (unless a module handles them in an onQualityChange hook)
// (shadows, AO, bloom and anti-aliasing are applied live by graphics.js / postfx.js / shadows.js)
const RELOAD_KEYS = ['antialias', 'trees', 'treeRadius', 'treeMax', 'buildingDetail', 'hiresPhotos'];
const MIN_PR = 0.75;

// ------------------------------------------------------------------ detection
function gpuName() {
  try {
    const o = { powerPreference: 'high-performance' };   // same wish as the game's renderer (main.js): on a two-GPU machine name the card the game gets
    const c = document.createElement('canvas'), gl = c.getContext('webgl2', o) || c.getContext('webgl', o);
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return r;
  } catch (e) { return ''; }
}
// Auto level from the unmasked GPU name (WEBGL_debug_renderer_info; Chrome/Edge on Windows report the ANGLE D3D11 string,
// e.g. "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)"; Firefox buckets names "..., or similar";
// Linux: Mesa strings). M1 Pro @ Retina -> medium (pixel ratio 1.25 instead of 2 = 2.6x fewer pixels). 'high' only for
// clearly fast desktop-class GPUs; mid-range ones stay medium on screens with > ~5 M physical pixels (4K / 5K).
//   low:    software renderers, mobile GPUs, Intel UHD/HD/Iris Plus, MX / GT / GTX ≤ 1050, older AMD APUs, ≤ 4 cores on Apple
//   medium: Apple Silicon, Iris Xe / Arc iGPU, Arc A3xx, GTX 1060-1080 / 16xx, RTX xx50, RX 5500-6650 / 4xx-5xx / Vega, 680M/780M/890M
//   high:   RTX ≥ xx60 (≥ xx70 on 4K+), RX 6700+ / 7700+ / 9060+, Arc A7xx / B5xx+
export function detectLevel(gpu = gpuName(), env = {}) {
  const g = String(gpu || '').toLowerCase();
  const cores = env.cores ?? (globalThis.navigator?.hardwareConcurrency || 4);
  const scr = globalThis.screen, pixels = env.pixels ?? Math.round((scr?.width || innerWidth) * (scr?.height || innerHeight) * dpr() * dpr());
  const big = pixels > 5.2e6;                                 // 4K / 5K panels: every level costs ~2x the pixels of 1440p
  const ifBig = (hi, lo) => big ? lo : hi;
  if (!g) return cores <= 2 ? 'low' : 'medium';
  if (/swiftshader|llvmpipe|lavapipe|softpipe|software|basic render/.test(g)) return 'low';
  if (/adreno|mali|powervr|immortalis|xclipse|apple a\d+ gpu|videocore/.test(g)) return 'low';   // phones / tablets / Pi
  if (/apple/.test(g)) return cores <= 4 ? 'low' : 'medium';  // Apple Silicon (M1 ... M4): medium; 'high' is opt-in
  let m;
  if (/nvidia|geforce|quadro|rtx|gtx|tesla/.test(g)) {
    if ((m = g.match(/rtx\s*(\d{2})(\d{2})/))) {              // RTX 2060 ... 5090 (laptop names too)
      const tier = +m[2];
      if (tier <= 50) return 'medium';                       // RTX 2050 / 3050 / 4050 / 5050
      return tier >= 70 ? 'high' : ifBig('high', 'medium');
    }
    if (/rtx\s*a?\d{3,4}|quadro rtx|rtx a\d/.test(g)) return 'high';   // workstation RTX (A2000 ... A6000, RTX 4000 Ada)
    if ((m = g.match(/gtx\s*(\d{3,4})/))) {
      const n = +m[1];
      if (n >= 1600 || (n >= 1060 && n < 1100) || n === 980 || n === 970) return 'medium';   // 16xx, 1060-1080, 970/980
      return 'low';                                          // 1050, 9xx-, 7xx
    }
    if (/\bmx\s*\d|\bgt\s*\d|\bgt\d/.test(g)) return 'low';  // MX laptop chips, GT 710/1030
    return cores <= 2 ? 'low' : 'medium';
  }
  if (/radeon|amd|\bati\b/.test(g)) {
    if ((m = g.match(/rx\s*(\d{4})/))) {                     // RX 5500 ... 9070
      const n = +m[1], gen = Math.floor(n / 1000), tier = Math.floor(n / 100) % 10;
      if (gen >= 9) return Math.floor(n / 10) % 10 >= 6 ? 'high' : 'medium';   // RX 9060 / 9070 (tier = 3rd digit)
      if (gen >= 6 && tier >= 7) return tier >= 8 ? 'high' : ifBig('high', 'medium');   // 6700 / 7700 (xt), 6800+ / 7800+
      return tier >= 5 || gen >= 6 ? 'medium' : 'low';       // 5500 / 5700 / 6400-6600 / 7600
    }
    if (/rx\s*(4|5)\d0|vega\s*(56|64)|radeon vii|r9\s|pro\s*(5|w5|w6|w7)/.test(g)) return 'medium';   // Polaris, Vega, Mac Pro / iMac
    if (/\b(6[89]|7[6-8]|8[0-9])0m\b/.test(g)) return 'medium';   // RDNA2/3 APUs: 680M, 760M/780M, 880M/890M
    return 'low';                                           // "Radeon(TM) Graphics", Vega 3-11 APUs, older
  }
  if (/intel/.test(g)) {
    if ((m = g.match(/arc\(tm\)\s*(a|b)(\d{3})|arc\s*(a|b)(\d{3})/))) {
      const n = +(m[2] || m[4]);
      return n >= 700 || (m[1] || m[3]) === 'b' ? 'high' : 'medium';   // A7xx / B5xx+ high, A3xx / A5xx medium
    }
    if (/arc|xe\b|xe graphics|iris\(r\) xe|iris xe/.test(g)) return cores <= 4 ? 'low' : 'medium';   // Xe / Arc iGPUs
    return 'low';                                           // UHD / HD / Iris Plus (Intel Macs)
  }
  return cores <= 4 ? 'low' : 'medium';
}

// ------------------------------------------------------------------ quality object
const dpr = () => window.devicePixelRatio || 1;
const fromLevel = level => {
  const p = PRESETS[level] || PRESETS.medium;
  const { as, ...f } = p, name = PRESETS[level] ? level : 'medium';
  return { supersample: 1, ...f, level: as || name, name, label: LABEL[name], pixelRatio: Math.min(dpr() * (p.supersample || 1), p.pixelRatio) };
};
const gpu = gpuName();
const urlQ = new URLSearchParams(location.search).get('q');
const saved = save.get('settings.quality', null);   // (save.js migrated the old 'tiroljet_quality' key)
const level0 = LEVELS.includes(urlQ) ? urlQ : LEVELS.includes(saved) ? saved : detectLevel(gpu);
export const quality = Object.assign(fromLevel(level0), {
  auto: !LEVELS.includes(urlQ) && !LEVELS.includes(saved), gpu, devicePixelRatio: dpr(), dynamicRes: true,
});
ctx.quality = quality;
ctx.onQualityChange = ctx.onQualityChange || [];

// ------------------------------------------------------------------ boot timings + cooperative yielding
let lastMark = 0;   // performance.now() counts from navigation start: the first mark includes HTML + data scripts + three.js
const boot = [];   // [name, ms since previous mark]
function mark(name) { const t = performance.now(); boot.push([name, Math.round(t - lastMark)]); lastMark = t; return t; }
// long init loops can `if (ctx.perf.shouldYield()) await ctx.perf.yield();` to keep the page responsive
let sliceT = performance.now();
const shouldYield = (budgetMs = 12) => performance.now() - sliceT > budgetMs;
// (setTimeout, not scheduler.yield(): that one resumes the loop before the next frame is drawn, the picture stuttered for seconds
// after the start while water.js was building)
const yieldNow = () => new Promise(r => setTimeout(() => { sliceT = performance.now(); r(); }, 0));

// ------------------------------------------------------------------ frame pacing / dynamic resolution
// Dynamic resolution, two tiers:
//  fine:   perf.renderScale (read by postfx.js every frame: viewport sub-rectangles of the scene / cloud / AO targets, no
//          reallocation), steps of 1/16 of the base, free.
//  coarse: the renderer's pixel ratio itself (dyn.base: canvas, MSAA buffers, bloom, final pass, SMAA all shrink). Once the
//          fine scale falls below REBASE_LO the base is moved so that the same effective ratio sits at scale REBASE_AT: one
//          reallocation (a single hitch), then fine steps again. On the way up (scale 1, base < quality.pixelRatio) the base
//          grows by 1/16 of quality.pixelRatio at a time (scale stays 1), only with clear headroom (growBase).
//          At an effective 0.75 on a 3840x1818 canvas that is ~3.5 ms/frame less than scaling the viewport alone (M1 Pro):
//          the full-size output passes, MSAA storage and the bloom chain no longer run at the full canvas size.
// dyn.pr = effective pixel ratio = dyn.base x scale.
const SCALE_STEP = 1 / 16, REBASE_LO = 0.7, REBASE_AT = 0.85;
const dyn = { pr: quality.pixelRatio, base: quality.pixelRatio, scale: 1, ema: 16.7, cpu: 4, over: 0, under: 0, hold: 6, upWait: 4, lastUp: -1e9, changes: 0, rebases: 0 };
let lastFrameT = 0, lastRenderT = 0, frameN = 0, hiddenReset = true;
const stats = { fps: 0, frameMs: 0, updateMs: 0, renderMs: 0, cpuLast: 4, skipped: 0 };
const modT = new Map();   // name -> accumulated ms in the current window
let modAvg = [];          // [[name, ms/frame], ...] of the last window
let winFrames = 0, winT = performance.now(), winUpd = 0, winRen = 0, winInt = 0;
document.addEventListener('visibilitychange', () => { hiddenReset = true; });

// call at the top of each rAF callback; returns false if this frame should be skipped (hidden tab / frame cap)
function beginFrame(t = performance.now()) {
  if (document.visibilityState === 'hidden') { hiddenReset = true; return false; }
  const g = ctx.game;
  const menu = !!(g && g.paused);
  const cap = menu ? 30 : quality.fpsCap;
  if (cap > 0 && !hiddenReset && t - lastRenderT < 1000 / cap - 2) { stats.skipped++; return false; }
  const interval = hiddenReset ? 0 : t - lastRenderT;
  lastRenderT = t; frameN++;
  if (interval > 0 && interval < 250) {
    stats.frameMs += (interval - stats.frameMs) * 0.05;
    winInt += interval;
    if (!menu && quality.dynamicRes) dynStep(interval, cap);
  }
  hiddenReset = false;
  ctx.renderer?.info?.reset();
  return true;
}
// The canvas itself stays at the screen's own resolution (outPR): postfx.js renders at basePR and its last pass (UPSCALE_FS)
// brings the picture up to the canvas, edge-aware and sharpened, instead of the browser stretching it. Not on 'low' (canvas = basePR).
const UPSCALE = !['up', 'post'].some(k => new URLSearchParams(location.search).get(k) === '0');   // ?up=0: the browser stretches, as before
const outPR = base => !UPSCALE || quality.level === 'low' ? base : Math.max(base, Math.min(dpr(), 2));
let basePR = quality.pixelRatio, curOut = outPR(basePR);
function syncScale() { perf.basePR = basePR; perf.fineScale = dyn.scale; perf.renderScale = basePR * dyn.scale / curOut; }
function setPR(pr) {
  const r = ctx.renderer; if (!r) return;
  pr = Math.round(pr * 1000) / 1000;
  const out = outPR(pr);
  if (Math.abs(basePR - pr) < 1e-3 && Math.abs(r.getPixelRatio() - out) < 1e-3) return;
  basePR = pr; curOut = out; syncScale();
  if (Math.abs(r.getPixelRatio() - out) >= 1e-3) { r.setPixelRatio(out); r.setSize(innerWidth, innerHeight); }
  for (const f of ctx.onResize || []) { try { f(); } catch (e) { console.warn('onResize', e); } }
}
function setScale(sc) {
  sc = Math.round(Math.max(0.25, Math.min(1, sc)) * 1000) / 1000;
  dyn.scale = sc; dyn.pr = dyn.base * sc; syncScale();
}
// coarse tier: new base pixel ratio for the effective ratio `eff` (kept), fine scale = eff / base
function rebase(eff) {
  const q = quality.pixelRatio;
  let base = Math.min(q, Math.max(MIN_PR, eff / REBASE_AT));
  if (eff <= MIN_PR + 1e-3) base = Math.min(q, MIN_PR);   // at the floor: no sub-rectangle at all
  base = Math.round(base * 1000) / 1000;
  if (Math.abs(base - dyn.base) < 1e-3) return false;
  dyn.base = base; setPR(base); setScale(eff / base); dyn.rebases++;
  return true;
}
// coarse tier, way up: one small step of the base (<= 1/16 of quality.pixelRatio), fine scale 1
function growBase() {
  const q = quality.pixelRatio, base = Math.round(Math.min(q, dyn.base + q * SCALE_STEP) * 1000) / 1000;
  if (Math.abs(base - dyn.base) < 1e-3) return false;
  dyn.base = base; setPR(base); setScale(1); dyn.rebases++;
  return true;
}
function dynStep(interval, cap) {
  const budget = 1000 / (cap > 0 ? cap : 60);
  dyn.ema += (Math.min(interval, budget * 2) - dyn.ema) * 0.08;   // clamped: single hitches (uploads, GC) must not trigger it
  dyn.cpu += (stats.cpuLast - dyn.cpu) * 0.08;
  const sec = interval / 1000, now = performance.now();
  if ((dyn.hold -= sec) > 0) return;
  const floor = Math.min(1, MIN_PR / dyn.base);
  // too slow (> ~18 ms at 60 fps) for 1.5 s -> one small step down
  // (only if the GPU is the likely bottleneck: when the JS work alone eats the budget, fewer pixels would not help)
  if (dyn.ema > budget * 1.12 && dyn.cpu < budget * 0.8) { dyn.over += sec; dyn.under = 0; } else { dyn.over = 0; }
  if (dyn.over > 1.5 && dyn.scale > floor + 1e-3) {
    setScale(Math.max(floor, dyn.scale - SCALE_STEP)); dyn.changes++;
    if (dyn.scale < REBASE_LO || dyn.scale <= floor + 1e-3) rebase(dyn.pr);
    if (now - dyn.lastUp < 8000) dyn.upWait = Math.min(60, dyn.upWait * 2);   // the last raise did not hold: back off (anti-churn)
    dyn.over = 0; dyn.hold = 2; dyn.ema = budget * 1.06; return;
  }
  // headroom: clearly fast (< ~12 ms) or vsync-locked with a light CPU load -> probe one step up
  const fast = dyn.ema < budget * 0.72 || (dyn.ema < budget * 1.04 && dyn.cpu < budget * 0.45);
  const room = dyn.scale < 1 - 1e-3 || dyn.base < quality.pixelRatio - 1e-3;
  if (fast && room) dyn.under += sec; else dyn.under = 0;
  if (dyn.under > dyn.upWait) {
    if (dyn.scale < 1 - 1e-3) setScale(Math.min(1, dyn.scale + SCALE_STEP));
    else {
      // canvas at its base: grow the base by at most 1/16 of the target, scale stays 1 (no jump to eff / REBASE_AT: that
      // jumped straight back to the full ratio and oscillated, each swing a 20-60 ms reallocation). A coarse step costs a
      // reallocation, so it also wants clear headroom: a fast frame interval, or (vsync-locked, the interval says nothing)
      // twice the usual wait.
      if (dyn.ema >= budget * 0.6 && dyn.under < dyn.upWait * 2) return;
      growBase();
    }
    dyn.changes++;
    dyn.lastUp = now; dyn.under = 0; dyn.hold = 2;
  }
}
// main.js calls this at the end of a rendered frame with its own measurements
function endFrame(updateMs, renderMs) {
  stats.cpuLast = updateMs + renderMs;
  winUpd += updateMs; winRen += renderMs; winFrames++;
  const now = performance.now();
  if (now - winT >= 500) {
    const k = 1 / winFrames;
    stats.fps = winFrames / ((now - winT) / 1000);
    stats.updateMs = winUpd * k; stats.renderMs = winRen * k;
    modAvg = [...modT].map(([n, ms]) => [n, ms * k]).sort((a, b) => b[1] - a[1]);
    modT.clear(); winUpd = winRen = winInt = 0; winFrames = 0; winT = now;
    if (overlay) drawOverlay();
  }
}
const addTime = (name, ms) => modT.set(name, (modT.get(name) || 0) + ms);
function time(name, fn) { const t = performance.now(); try { return fn(); } finally { addTime(name, performance.now() - t); } }

// ------------------------------------------------------------------ geometry pre-upload
// three.js uploads a geometry's buffers the first time the object passes frustum culling. Large meshes that exist long
// before they are seen (building cells, terrain LOD index buffers) would otherwise all upload in the frame the camera turns
// towards them (10-20 MB in one frame when rolling / yawing quickly). preupload(obj) queues the object; pumpPreupload()
// (main loop, once per frame) uploads at most ~UPLOAD_BYTES per frame (at least one object) by drawing the queued
// objects with a trivial override material into a 1x1 target (no culling, temporarily visible).
const UPLOAD_BYTES = 3e6;
const upQ = [], upDone = new WeakSet();
let upHead = 0, up = null;
// (arrays may already be freed after their upload: count 0)
const geoBytes = g => { let b = g.index?.array?.byteLength || 0; for (const k in g.attributes) b += g.attributes[k].array?.byteLength || 0; return b; };
// (disposed while still in the queue, e.g. a terrain chunk left behind: nothing to upload any more, its arrays may be gone already)
const upGone = e => { upDone.add(e.target); e.target.removeEventListener('dispose', upGone); };
function preupload(obj) { const g = obj?.geometry; if (!g || upDone.has(g)) return; upQ.push(obj); g.addEventListener('dispose', upGone); }
const _upList = [], _upSaved = [];
function pumpPreupload(budget = UPLOAD_BYTES) {
  if (upHead >= upQ.length) { if (upHead) { upQ.length = 0; upHead = 0; } return 0; }
  const r = ctx.renderer, T = ctx.THREE; if (!r) return 0;
  if (!up) {
    up = { scene: new T.Scene(), cam: new T.OrthographicCamera(-1, 1, 1, -1, 0, 1), rt: new T.WebGLRenderTarget(1, 1, { depthBuffer: false }) };
    up.scene.overrideMaterial = new T.MeshBasicMaterial({ colorWrite: false, depthTest: false, depthWrite: false });
    up.scene.matrixWorldAutoUpdate = false; up.cam.layers.enableAll(); up.cam.matrixAutoUpdate = false;
  }
  let bytes = 0;
  while (upHead < upQ.length && (!_upList.length || bytes < budget)) {
    const o = upQ[upHead++], g = o.geometry;
    if (!g || upDone.has(g)) continue;
    upDone.add(g); g.removeEventListener('dispose', upGone); bytes += geoBytes(g); _upList.push(o);
  }
  if (!_upList.length) return 0;
  for (const o of _upList) { _upSaved.push(o.visible, o.frustumCulled); o.visible = true; o.frustumCulled = false; }
  const prevRT = r.getRenderTarget(), prevAuto = r.autoClear;
  up.scene.children = _upList;   // proxy: the objects keep their real parent
  try { r.autoClear = false; r.setRenderTarget(up.rt); r.render(up.scene, up.cam); }
  catch (e) { console.warn('preupload', e); }
  finally {
    for (let k = 0; k < _upList.length; k++) { _upList[k].visible = _upSaved[2 * k]; _upList[k].frustumCulled = _upSaved[2 * k + 1]; }
    up.scene.children = []; _upList.length = 0; _upSaved.length = 0;
    r.setRenderTarget(prevRT); r.autoClear = prevAuto;
  }
  return bytes;
}

// ------------------------------------------------------------------ pipeline warm-up
// renderer.compileAsync() only links programs. ANGLE (Metal / D3D) builds the GPU pipeline state of a program at its FIRST
// DRAW with a given target format / blend / vertex layout: 10-100 ms stalls when a missile, explosion, weather layer or
// combat unit first appears. warmDraw(scene, draw) makes every object drawable for one call of draw() - hidden objects and
// all LOD levels visible, no frustum culling, empty instanced / ranged buffers drawn with one element - and restores it.
// draw() renders into tiny viewports of the real targets (main.js: HDR scene target + shadow atlas). Large geometry that is
// not uploaded yet (> maxBytes) is skipped: its material variants are the ones on screen anyway (terrain, building cells).
function warmDraw(scene, draw, maxBytes = 1.5e6) {
  const undo = [];
  const set = (o, k, v) => { undo.push(o, k, o[k]); o[k] = v; };
  scene.traverse(o => {
    if (o.isLOD) set(o, 'autoUpdate', false);
    if (!o.visible) set(o, 'visible', true);
    const g = o.geometry;
    if (!g || !(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
    if (!o.isSprite && geoBytes(g) > maxBytes && !upDone.has(g)) { set(o, 'visible', false); return; }
    if (o.frustumCulled) set(o, 'frustumCulled', false);
    if (o.isInstancedMesh && o.count === 0) set(o, 'count', 1);
    if (g.isInstancedBufferGeometry && g.instanceCount === 0) set(g, 'instanceCount', 1);
    if (g.drawRange.count === 0) { undo.push(g.drawRange, 'count', 0); g.drawRange.count = 3; }
  });
  try { draw(); } catch (e) { console.warn('warmDraw', e); }
  finally { for (let i = undo.length - 3; i >= 0; i -= 3) undo[i][undo[i + 1]] = undo[i + 2]; }
}

// Modules that build their meshes while the game already runs (water, traffic, street life) put a one-triangle stand-in with the
// final material + attribute layout into the scene in init(): precompile() then links its programs and builds its pipelines
// behind the loading screen (these were 30-170 ms frames ~10 s after the start). The material must live on, the stand-in goes
// after the last precompile. ?warm=0 = off. attrs / inst: name -> item size (per vertex / per instance, float32 like the real buffers).
const stubs = [], warmOff = new URLSearchParams(location.search).get('warm') === '0';
function stub(Cls, mat, attrs, inst = null, cast = false) {
  if (warmOff) return;
  const T = ctx.THREE, g = inst ? new T.InstancedBufferGeometry() : new T.BufferGeometry();
  for (const k in attrs) g.setAttribute(k, new T.BufferAttribute(new Float32Array(3 * attrs[k]), attrs[k]));
  for (const k in inst) g.setAttribute(k, new T.InstancedBufferAttribute(new Float32Array(inst[k]), inst[k]));
  if (inst) g.instanceCount = 1;
  if (Cls !== T.Points) g.setIndex([0, 1, Cls === T.LineSegments ? 1 : 2]);
  g.boundingSphere = new T.Sphere();
  const o = Cls === T.InstancedMesh ? new Cls(g, mat, 1) : new Cls(g, mat);
  if (cast) { o.castShadow = true; o.receiveShadow = true; }
  o.visible = false; o.name = 'stub'; stubs.push(o); ctx.scene.add(o);
}
function dropStubs() { for (const o of stubs) { ctx.scene.remove(o); o.geometry.dispose(); o.dispose?.(); } stubs.length = 0; }
// a big data texture in slices of ~1.5 MB per frame (one 20 MB upload = one long frame), then the CPU copy goes
async function uploadSliced(tex, bytes = 1.5e6) {
  if (warmOff) { tex.onUpdate = () => { tex.image.data = null; }; return; }
  const r = ctx.renderer, gl = r.getContext(), { data, width, height } = tex.image, n = data.length / (width * height), step = Math.max(1, Math.floor(bytes / (width * n * data.BYTES_PER_ELEMENT)));
  tex.source.dataReady = false; tex.needsUpdate = true; r.initTexture(tex);   // storage only
  const type = data instanceof Float32Array ? gl.FLOAT : gl.UNSIGNED_BYTE;   // (RGBA textures only)
  for (let y = 0; y < height; y += step) {
    r.state.bindTexture(gl.TEXTURE_2D, r.properties.get(tex).__webglTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, width, Math.min(step, height - y), gl.RGBA, type, data, y * width * n);
    await new Promise(q => requestAnimationFrame(q));
  }
  tex.source.dataReady = true; tex.image.data = null;
}

// ------------------------------------------------------------------ quality changes
function setQuality(level, { save: store = true, msg = true } = {}) {
  if (!LEVELS.includes(level)) return;
  const prev = { ...quality };
  Object.assign(quality, fromLevel(level), { auto: false });
  if (store) save.set('settings.quality', level);
  // live: pixel ratio (restart dynamic resolution at the new target), frame cap, terrain LOD, particle budget, anisotropy
  dyn.hold = 2; dyn.upWait = 4; dyn.over = dyn.under = 0;
  dyn.base = quality.pixelRatio; setScale(1); setPR(quality.pixelRatio);
  for (const f of ctx.onQualityChange) { try { f(quality, prev); } catch (e) { console.warn('onQualityChange', e); } }
  syncMenu();
  if (msg) {
    const reload = RELOAD_KEYS.some(k => prev[k] !== quality[k]);
    ctx.showMsg?.(L(`Graphics: <b>${quality.label}</b> · ${quality.pixelRatio.toFixed(2)}× · Bloom ${quality.bloom ? 'on' : 'off'}`, `Grafik: <b>${quality.label}</b> · ${quality.pixelRatio.toFixed(2)}× · Bloom ${quality.bloom ? 'an' : 'aus'}`) +
      (reload ? L('<br><small>Trees, buildings, photos &amp; anti-aliasing: after a reload (⌘R)</small>', '<br><small>Bäume, Gebäude, Fotos &amp; Kantenglättung: nach Neuladen (⌘R)</small>') : ''), 2.6);
  }
  if (overlay) drawOverlay();
}
const cycleQuality = () => setQuality(LEVELS[(LEVELS.indexOf(quality.name) + 1) % LEVELS.length]);

// menu selector: <select id="quality"> (values low|medium|high) or buttons with data-level
let menuEl = null;
function syncMenu() {
  if (!menuEl) return;
  if (menuEl.tagName === 'SELECT') menuEl.value = quality.name;
  else for (const b of menuEl.querySelectorAll('[data-level]')) b.classList.toggle('on', b.dataset.level === quality.name);
}
function hookMenu() {
  menuEl = document.getElementById('quality');
  if (!menuEl) return;
  if (menuEl.tagName === 'SELECT') {
    menuEl.addEventListener('change', () => setQuality(menuEl.value));
    // keep arrow keys / letters inside the select from reaching the game
    menuEl.addEventListener('keydown', e => e.stopPropagation());
  } else menuEl.addEventListener('click', e => { const b = e.target.closest('[data-level]'); if (b) setQuality(b.dataset.level); });
  menuEl.title = `GPU: ${gpu || L('unknown', 'unbekannt')} · auto: ${detectLevel(gpu)}`;
  // settings sheet: the graphics card the browser gave the game. Linux laptops / desktops with an Intel or AMD iGPU next to an
  // NVIDIA card: Chrome and Firefox ignore powerPreference there and render on the iGPU unless started with PRIME offload (README).
  const info = document.getElementById('gpuInfo');
  if (info) {
    const m = gpu.match(/^ANGLE \(([^,]*),\s*([^,]*)/), name = (m ? m[2] : gpu).replace(/\s*(Direct3D|OpenGL|\(0x|\/PCIe).*$/i, '').trim();
    const soft = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render/i.test(gpu);
    const linuxIgpu = /linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent) && !soft && !/nvidia|geforce|quadro|rtx|gtx/i.test(gpu);
    info.textContent = !gpu ? L('Graphics card: unknown', 'Grafikkarte: unbekannt') : soft ? L(`Software renderer (${name}) – turn on hardware acceleration in the browser`, `Software-Renderer (${name}) – Hardwarebeschleunigung im Browser einschalten`)
      : L(`Graphics card: ${name}`, `Grafikkarte: ${name}`) + (linuxIgpu ? L(' · NVIDIA card installed? See README', ' · NVIDIA-Karte eingebaut? Siehe README') : '');
    info.title = gpu;
  }
  syncMenu();
}

// ------------------------------------------------------------------ profiler overlay
let overlay = null;
function toggleOverlay(on = !overlay) {
  if (on && !overlay) {
    overlay = document.createElement('pre');
    overlay.id = 'perf';
    overlay.style.cssText = 'position:fixed;left:12px;top:12px;z-index:1000;margin:0;padding:8px 10px;pointer-events:none;' +
      'font:11px/1.35 ui-monospace,Menlo,monospace;color:#e8f0e0;background:rgba(10,14,24,.78);border-radius:6px;white-space:pre;min-width:250px';
    document.body.appendChild(overlay);
    drawOverlay();
  } else if (!on && overlay) { overlay.remove(); overlay = null; }
}
const f1 = v => (v ?? 0).toFixed(1), fK = v => v >= 1e6 ? (v / 1e6).toFixed(2) + ' M' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' k' : String(v);
function drawOverlay() {
  if (!overlay) return;
  const r = ctx.renderer, info = r?.info, q = quality, w = ctx.world;
  const db = r ? r.getDrawingBufferSize(_v2) : null;
  const lines = [
    `FPS ${f1(stats.fps)}   frame ${f1(stats.frameMs)} ms   (cap ${ctx.game?.paused ? '30 menu' : q.fpsCap || 'off'})`,
    `CPU update ${f1(stats.updateMs)} ms · render ${f1(stats.renderMs)} ms`,
    info ? `calls ${info.render.calls}  tris ${fK(info.render.triangles)}  pts ${fK(info.render.points)}` : '',
    info ? `geo ${info.memory.geometries}  tex ${info.memory.textures}  programs ${info.programs?.length ?? '?'}` : '',
    `quality ${q.name}${q.auto ? ' (auto)' : ''}  pr ${basePR.toFixed(3)} -> ${curOut.toFixed(2)} x ${dyn.scale.toFixed(3)} / ${q.pixelRatio}  dpr ${dpr()}`,
    db ? `buffer ${db.x}×${db.y}  dynres ${q.dynamicRes ? 'on' : 'off'} (${dyn.changes} changes, ${dyn.rebases} rebases, ema ${f1(dyn.ema)})` : '',
    w?.lodStats ? `terrain LOD 1/2/4/8: ${w.lodStats.join(' / ')} (full ${w.stream?.full ?? '-'})` : '',
    '— per frame (ms) —',
    ...modAvg.slice(0, 14).map(([n, ms]) => `${n.padEnd(12)} ${ms.toFixed(2).padStart(6)}`),
  ];
  if (boot.length) lines.push('— boot (ms) —', boot.map(([n, ms]) => `${n} ${ms}`).join(' · ').replace(/(.{1,60})( · |$)/g, '$1\n').trimEnd());
  overlay.textContent = lines.filter(Boolean).join('\n');
}
let _v2 = null;

// ------------------------------------------------------------------ init (after the renderer exists)
export function initPerf() {
  _v2 = new ctx.THREE.Vector2();
  ctx.renderer.info.autoReset = false;   // reset once per frame in beginFrame(): counts every composer pass, not just the last
  setScale(1);
  hookMenu();
  ctx.input?.onPress((code, e) => {
    if (e?.target?.tagName === 'SELECT' || e?.target?.tagName === 'INPUT') return;
    if (code === 'F2' || code === 'Backquote') { e?.preventDefault?.(); toggleOverlay(); }
    if (code === 'F3' || code === 'KeyP') { e?.preventDefault?.(); cycleQuality(); }
  });
  if (new URLSearchParams(location.search).get('perf') === '1') toggleOverlay(true);
}

export const perf = {
  quality, boot, mark, time, addTime, beginFrame, endFrame, setQuality, cycleQuality, toggleOverlay, setPixelRatio: setPR,
  // renderScale = rendered / canvas height (point sizes), basePR = pixel ratio of the pipeline's targets, fineScale = drawn part of them
  renderScale: basePR / curOut, basePR, fineScale: 1, outPR: () => curOut, renderPR: () => basePR * dyn.scale,
  shouldYield, yield: yieldNow, preupload, pumpPreupload, warmDraw, stub, dropStubs, uploadSliced, holdDynRes: secs => { dyn.hold = Math.max(dyn.hold, secs); dyn.over = dyn.under = 0; }, stats, dyn, modAvg: () => modAvg, detectLevel, PRESETS,
};
ctx.perf = perf;
