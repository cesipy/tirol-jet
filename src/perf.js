// Performance: quality presets (ctx.quality), dynamic resolution, frame limiter, profiler overlay, boot timings.
// Imported by main.js BEFORE the renderer and the optional modules are created, so everything can read ctx.quality.
//
//   ctx.quality          live object (mutated in place on change – keep the reference): see PRESETS below for the fields
//   ctx.onQualityChange  [fn(q, prev)] – called after the level changed (prev = copy of the old values)
//   ctx.perf             { boot, mark(name), time(name, fn), setQuality(level), cycleQuality(), toggleOverlay(), yield(), ... }
// Keys: P or F3 = cycle quality · F2 or ` (backquote) = profiler overlay.  URL: ?q=low|medium|high forces a level (not saved).
// Level choice persists in localStorage 'tiroljet_quality' (only once the player picked one; otherwise auto-detect).
import { ctx } from './ctx.js';

export const LEVELS = ['low', 'medium', 'high'];
const LABEL = { low: 'Niedrig', medium: 'Mittel', high: 'Hoch' };
const STORE = 'tiroljet_quality';
// pixelRatio is a cap (min with devicePixelRatio). particles = budget fraction (missiles.js / bombs.js read it).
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
};
// settings that only take effect after a reload (unless a module handles them in an onQualityChange hook)
// (shadows, AO, bloom and anti-aliasing are applied live by graphics.js / postfx.js / shadows.js)
const RELOAD_KEYS = ['antialias', 'trees', 'treeRadius', 'treeMax', 'buildingDetail', 'hiresPhotos'];
const MIN_PR = 0.75;

// ------------------------------------------------------------------ detection
function gpuName() {
  try {
    const c = document.createElement('canvas'), gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return r;
  } catch (e) { return ''; }
}
// conservative: never auto-picks 'high' (opt-in). M1 Pro @ Retina -> medium (pixel ratio 1.25 instead of 2 = 2.6x fewer pixels)
export function detectLevel(gpu = gpuName()) {
  const g = gpu.toLowerCase(), cores = navigator.hardwareConcurrency || 4;
  if (/swiftshader|llvmpipe|software|basic render|microsoft basic/.test(g)) return 'low';
  if (/apple m\d/.test(g) || g === 'apple gpu' || /apple/.test(g)) return cores <= 4 ? 'low' : 'medium';
  if (/intel/.test(g)) return 'low';                         // Intel Iris / UHD Macs
  if (/radeon|amd|nvidia|geforce|rtx|gtx/.test(g)) return cores <= 4 ? 'low' : 'medium';
  return cores <= 4 ? 'low' : 'medium';
}

// ------------------------------------------------------------------ quality object
const dpr = () => window.devicePixelRatio || 1;
const fromLevel = level => {
  const p = PRESETS[level] || PRESETS.medium;
  return { level, label: LABEL[level], ...p, pixelRatio: Math.min(dpr(), p.pixelRatio) };
};
const gpu = gpuName();
const urlQ = new URLSearchParams(location.search).get('q');
let saved = null; try { saved = localStorage.getItem(STORE); } catch (e) { /* private mode */ }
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
const yieldNow = () => new Promise(r => {
  const done = () => { sliceT = performance.now(); r(); };
  if (window.scheduler?.yield) window.scheduler.yield().then(done); else setTimeout(done, 0);
});

// ------------------------------------------------------------------ frame pacing / dynamic resolution
const dyn = { pr: quality.pixelRatio, ema: 16.7, cpu: 4, over: 0, under: 0, hold: 6, upWait: 4, lastUp: -1e9, changes: 0 };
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
function setPR(pr) {
  const r = ctx.renderer; if (!r) return;
  pr = Math.round(pr * 1000) / 1000;
  if (Math.abs(r.getPixelRatio() - pr) < 1e-3) return;
  r.setPixelRatio(pr);
  r.setSize(innerWidth, innerHeight);
  for (const f of ctx.onResize || []) { try { f(); } catch (e) { console.warn('onResize', e); } }
}
function dynStep(interval, cap) {
  const budget = 1000 / (cap > 0 ? cap : 60);
  dyn.ema += (Math.min(interval, budget * 2) - dyn.ema) * 0.08;   // clamped: single hitches (uploads, GC) must not trigger it
  dyn.cpu += (stats.cpuLast - dyn.cpu) * 0.08;
  const sec = interval / 1000, now = performance.now();
  if ((dyn.hold -= sec) > 0) return;
  const target = quality.pixelRatio, floor = Math.min(MIN_PR, target);
  const step = dyn.pr > 1.25 ? 0.25 : 0.125;
  // too slow (> ~18 ms at 60 fps) for 0.75 s -> lower the resolution
  // (only if the GPU is the likely bottleneck: when the JS work alone eats the budget, fewer pixels would not help)
  if (dyn.ema > budget * 1.12 && dyn.cpu < budget * 0.8) { dyn.over += sec; dyn.under = 0; } else { dyn.over = 0; }
  if (dyn.over > 1.25 && dyn.pr > floor + 1e-3) {
    dyn.pr = Math.max(floor, dyn.pr - step); setPR(dyn.pr); dyn.changes++;
    if (now - dyn.lastUp < 5000) dyn.upWait = Math.min(60, dyn.upWait * 2);   // the last raise did not hold: back off
    dyn.over = 0; dyn.hold = 1.5; dyn.ema = budget; return;
  }
  // headroom: clearly fast (< ~12 ms) or vsync-locked with a light CPU load -> probe one step up
  const fast = dyn.ema < budget * 0.72 || (dyn.ema < budget * 1.04 && dyn.cpu < budget * 0.45);
  if (fast && dyn.pr < target - 1e-3) dyn.under += sec; else dyn.under = 0;
  if (dyn.under > dyn.upWait) {
    dyn.pr = Math.min(target, dyn.pr + step); setPR(dyn.pr); dyn.changes++;
    dyn.lastUp = now; dyn.under = 0; dyn.hold = 1.5;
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

// ------------------------------------------------------------------ quality changes
function setQuality(level, { save = true, msg = true } = {}) {
  if (!LEVELS.includes(level)) return;
  const prev = { ...quality };
  Object.assign(quality, fromLevel(level), { auto: false });
  if (save) { try { localStorage.setItem(STORE, level); } catch (e) { /* ignore */ } }
  // live: pixel ratio (restart dynamic resolution at the new target), frame cap, terrain LOD, particle budget, anisotropy
  dyn.pr = quality.pixelRatio; dyn.hold = 2; dyn.upWait = 4; dyn.over = dyn.under = 0;
  setPR(dyn.pr);
  for (const f of ctx.onQualityChange) { try { f(quality, prev); } catch (e) { console.warn('onQualityChange', e); } }
  syncMenu();
  if (msg) {
    const reload = RELOAD_KEYS.some(k => prev[k] !== quality[k]);
    ctx.showMsg?.(`Grafik: <b>${quality.label}</b> · ${quality.pixelRatio.toFixed(2)}× · Bloom ${quality.bloom ? 'an' : 'aus'}` +
      (reload ? '<br><small>Bäume, Gebäude, Fotos &amp; Kantenglättung: nach Neuladen (⌘R)</small>' : ''), 2.6);
  }
  if (overlay) drawOverlay();
}
const cycleQuality = () => setQuality(LEVELS[(LEVELS.indexOf(quality.level) + 1) % LEVELS.length]);

// menu selector: <select id="quality"> (values low|medium|high) or buttons with data-level
let menuEl = null;
function syncMenu() {
  if (!menuEl) return;
  if (menuEl.tagName === 'SELECT') menuEl.value = quality.level;
  else for (const b of menuEl.querySelectorAll('[data-level]')) b.classList.toggle('on', b.dataset.level === quality.level);
}
function hookMenu() {
  menuEl = document.getElementById('quality');
  if (!menuEl) return;
  if (menuEl.tagName === 'SELECT') {
    menuEl.addEventListener('change', () => setQuality(menuEl.value));
    // keep arrow keys / letters inside the select from reaching the game
    menuEl.addEventListener('keydown', e => e.stopPropagation());
  } else menuEl.addEventListener('click', e => { const b = e.target.closest('[data-level]'); if (b) setQuality(b.dataset.level); });
  menuEl.title = `GPU: ${gpu || 'unbekannt'} · auto: ${detectLevel(gpu)}`;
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
    `quality ${q.level}${q.auto ? ' (auto)' : ''}  pr ${r ? r.getPixelRatio().toFixed(3) : '?'} / ${q.pixelRatio}  dpr ${dpr()}`,
    db ? `buffer ${db.x}×${db.y}  dynres ${q.dynamicRes ? 'on' : 'off'} (${dyn.changes} changes, ema ${f1(dyn.ema)})` : '',
    w?.lodStats ? `terrain LOD 1/2/4: ${w.lodStats.join(' / ')}` : '',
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
  dyn.pr = quality.pixelRatio;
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
  shouldYield, yield: yieldNow, holdDynRes: secs => { dyn.hold = Math.max(dyn.hold, secs); dyn.over = dyn.under = 0; }, stats, dyn, modAvg: () => modAvg, detectLevel, PRESETS,
};
ctx.perf = perf;
