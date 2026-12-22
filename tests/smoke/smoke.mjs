// Headless-Chrome smoke test + scripted screenshot tour for Tirol Jet.
//   node smoke/smoke.mjs [--shots] [--swiftshader] [--url http://127.0.0.1:8766/] [--out DIR]
// Default renderer: headless Chrome on the real GPU (ANGLE/Metal) – ~50 fps on an M1 and far less CPU than SwiftShader
// (which renders this scene at < 1 fps). Exactly ONE Chrome is launched and always closed, also on SIGINT/SIGTERM.
// Gameplay checks are frame-based (a few frames of input), not time-based; flight physics is tested in unit/flight.test.mjs.
// Needs the game served over http (tests/run.sh starts python3 -m http.server 8766 if needed).
// Reads game state through window.__tj (= ctx, exposed by main.js).
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const URL0 = opt('--url', 'http://127.0.0.1:8766/');
const OUT = opt('--out', process.env.QA_OUT || '/private/tmp/claude-501/-Users-cedric-Downloads-cedric-informatik-coding-github-absam-game/5ddf72d0-2157-481a-aea9-46124f9ea980/scratchpad/qa');
const SHOTS = args.includes('--shots'), GPU = !args.includes('--swiftshader');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
mkdirSync(OUT, { recursive: true });

const results = [];
const rec = (name, status, detail = '') => { results.push({ name, status, detail }); console.log(`${status === 'pass' ? '✔' : status === 'skip' ? '﹣' : status === 'warn' ? '⚠' : '✖'} ${name}${detail ? ' — ' + detail : ''}`); };
const check = (name, ok, detail) => rec(name, ok ? 'pass' : 'fail', detail);

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: GPU ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required']
    : ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-gl=angle', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1024, height: 640 },
});
const bye = async (code) => { try { await browser.close(); } catch {} process.exit(code); };
process.on('SIGINT', () => bye(130)); process.on('SIGTERM', () => bye(143));
process.on('unhandledRejection', e => { console.error('✖ smoke aborted:', e?.message || e); results.push({ name: 'smoke aborted', status: 'fail', detail: String(e?.message || e) }); writeFileSync(`${OUT}/smoke-results.json`, JSON.stringify({ results }, null, 1)); bye(1); });
// optional modules: read the list main.js actually imports (a missing optional module 404s by design)
import { readFileSync as _rf } from 'node:fs';
const OPT_NAMES = (() => { try { const m = _rf(new URL('../../src/main.js', import.meta.url), 'utf8').match(/OPTIONAL\s*=\s*\[([^\]]*)\]|for \(const name of \[([^\]]*)\]/); return (m[1] || m[2]).match(/[\w-]+/g); } catch { return ['graphics', 'buildings', 'trees', 'missiles', 'effects', 'environment', 'bombs']; } })();
const OPTIONAL = new RegExp(`/src/(${OPT_NAMES.join('|')})\\.js$`);

// ------------------------------------------------------------------ page helpers
async function open(hash = '', query = '') {
  const page = await browser.newPage();
  const errors = [], warnings = [];
  page.on('pageerror', e => errors.push('pageerror: ' + (e.stack || e.message || e).toString().split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => {
    const t = m.text();
    if (m.type() === 'error') { if (/Failed to load resource/.test(t) && OPTIONAL.test(m.location()?.url || '')) return; errors.push('console.error: ' + t.slice(0, 400) + (m.location()?.url ? ' @' + m.location().url.split('/').pop() : '')); }
    else if (m.type() === 'warning' && !/GPU stall|swiftshader|Automatic fallback|WebGL-/.test(t)) warnings.push(t.slice(0, 300));
  });
  page.on('requestfailed', r => { if (!/favicon/.test(r.url()) && !OPTIONAL.test(r.url())) errors.push('requestfailed: ' + r.url() + ' ' + (r.failure()?.errorText || '')); });
  page.on('response', r => { if (r.status() >= 400 && !/favicon/.test(r.url()) && !OPTIONAL.test(r.url())) errors.push(`HTTP ${r.status()} ${r.url()}`); });
  const t0 = Date.now();
  await page.goto(URL0 + query + hash, { waitUntil: 'load', timeout: 180000 });
  try { await page.waitForFunction(() => window.__tj && !document.getElementById('loading'), { timeout: 90000, polling: 250 }); }
  catch (e) {
    const where = await page.evaluate(() => ({ tj: !!window.__tj, loading: document.getElementById('loading')?.textContent || null })).catch(() => ({}));
    rec(`load ${query}${hash || '(menu)'}`, 'fail', `game did not finish booting in 90 s (__tj=${where.tj}, loading="${where.loading}") – errors: ${errors.slice(0, 5).join(' || ') || 'none captured'}`);
    await page.close().catch(() => {});
    throw new Error('boot failed');
  }
  const loadMs = Date.now() - t0;
  await frames(page, 3);
  return { page, errors, warnings, loadMs };
}
const frames = (page, n = 1) => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
// wait until game time advanced by `secs` (sim seconds; main.js caps dt at 100 ms, so very slow renderers run slow-mo)
const simWait = (page, secs, timeout = 240000) => page.evaluate((secs) => new Promise(r => {
  const g = window.__tj.game, t0 = g.t, s0 = performance.now(); let last = performance.now(), acc = 0;
  const f = () => {
    const now = performance.now();
    // game.t stops when paused/done; fall back to the wall clock, at most 0.1 s per frame
    if (g.paused || g.done) acc += Math.min((now - last) / 1000, 0.1); last = now;
    if (g.t - t0 + acc >= secs || now - s0 > 200000) r(g.t - t0 + acc); else requestAnimationFrame(f);
  };
  requestAnimationFrame(f);
}), secs);
// hold a key for n rendered frames (each frame advances the sim by min(real dt, 100 ms))
async function hold(page, code, n = 8) { await page.keyboard.down(code); await frames(page, n); await page.keyboard.up(code); await frames(page, 1); }
async function press(page, code) { await page.keyboard.down(code); await frames(page, 2); await page.keyboard.up(code); await frames(page, 2); }
const st = page => page.evaluate(() => {
  const c = window.__tj, p = c.plane;
  return {
    mode: c.game.mode, paused: c.game.paused, view: c.game.view, alive: p.alive, onGround: !!p.onGround, gear: p.gear, gearPos: p.gearPos,
    speed: p.speed ?? p.vel.length(), gs: p.vel.length(), throttle: p.throttle, alt: p.pos.y, fwdY: p.fwd.y, upY: p.up.y, rightY: p.right.y,
    t: c.game.t, stats: document.getElementById('stats').innerText, mission: document.getElementById('mission').innerText,
    msg: document.getElementById('msg').innerText, warn: document.getElementById('warn').innerText,
    menu: getComputedStyle(document.getElementById('menu')).display,
    tod: c.timeOfDay ? JSON.parse(JSON.stringify(c.timeOfDay, (k, v) => typeof v === 'number' ? +v.toFixed(3) : (v && typeof v === 'object' && v.isColor) ? '#' + v.getHexString() : v)) : null,
    sunInt: c.sunLight?.intensity, nTargets: c.targets.length,
  };
});
// render once and read back the WebGL canvas in the same task (no preserveDrawingBuffer needed)
const pixelStats = page => page.evaluate(() => {
  const c = window.__tj; c.render();
  const src = c.renderer.domElement, w = 160, h = 90, cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const x = cv.getContext('2d'); x.drawImage(src, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data; let s = 0, s2 = 0, mn = 255, mx = 0; const bins = new Set();
  let clipped = 0, black = 0;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; s += l; s2 += l * l; mn = Math.min(mn, l); mx = Math.max(mx, l);
    bins.add((d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4));
    if (d[i] > 250 && d[i + 1] > 250 && d[i + 2] > 250) clipped++; if (l < 6) black++;
  }
  const n = d.length / 4, mean = s / n;
  return { mean: +mean.toFixed(1), std: +Math.sqrt(s2 / n - mean * mean).toFixed(1), min: Math.round(mn), max: Math.round(mx), colours: bins.size, clipped: +(clipped / n * 100).toFixed(1), black: +(black / n * 100).toFixed(1) };
});
const renderInfo = page => page.evaluate(() => {
  const c = window.__tj, info = c.renderer.info, ar = info.autoReset;
  info.autoReset = false; info.reset(); const t0 = performance.now(); c.render(); c.renderer.getContext().finish?.(); const ms = performance.now() - t0;
  const r = { calls: info.render.calls, tris: info.render.triangles, points: info.render.points, lines: info.render.lines, geometries: info.memory.geometries, textures: info.memory.textures, programs: info.programs?.length, renderMs: +ms.toFixed(1) };
  info.autoReset = ar;
  let objects = 0, meshes = 0, visible = 0; c.scene.traverse(o => { objects++; if (o.isMesh || o.isPoints || o.isSprite) { meshes++; if (o.visible) visible++; } });
  return { ...r, objects, renderables: meshes, visibleRenderables: visible, pixelRatio: c.renderer.getPixelRatio() };
});
// GPU-synchronous frame cost: render N frames back-to-back, each followed by a 1-pixel readPixels (forces GPU sync)
const gpuCost = (page, n = 12) => page.evaluate(n => {
  const c = window.__tj, gl = c.renderer.getContext(), px = new Uint8Array(4);
  c.render(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const t0 = performance.now(); for (let i = 0; i < n; i++) { c.render(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
  const all = (performance.now() - t0) / n;
  // same without post-processing (plain scene render) for comparison; warm up first (direct-to-screen = other shader variants)
  c.renderer.setRenderTarget(null); c.renderer.render(c.scene, c.camera); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const t1 = performance.now(); for (let i = 0; i < n; i++) { c.renderer.setRenderTarget(null); c.renderer.render(c.scene, c.camera); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
  const scene = (performance.now() - t1) / n;
  return { frameMs: +all.toFixed(2), sceneOnlyMs: +scene.toFixed(2), postMs: +(all - scene).toFixed(2) };
}, n);
// which objects cost the triangles: group visible meshes in the frustum by a guessed owner
const breakdown = page => page.evaluate(() => {
  const c = window.__tj, T = c.THREE, cam = c.camera, fr = new T.Frustum().setFromProjectionMatrix(new T.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  const chunks = new Set(c.world.chunks), out = {};
  c.scene.traverseVisible(o => {
    if (!(o.isMesh || o.isPoints || o.isSprite || o.isLine)) return;
    if (o.frustumCulled && o.geometry?.boundingSphere && !fr.intersectsObject(o)) return;
    const g = o.geometry, idx = g?.index ? g.index.count : g?.attributes?.position?.count || 0;
    let tris = o.isMesh ? idx / 3 : 0; if (g?.isInstancedBufferGeometry) tris *= g.instanceCount || 1; if (o.isInstancedMesh) tris *= o.count;
    let k = chunks.has(o) ? 'terrain' : o.material?.type || 'other';
    for (let p = o; p; p = p.parent) if (p.name) { k = p.name + ':' + k; break; }
    if (o.isInstancedMesh) k = 'instanced:' + k;
    const e = out[k] ??= { calls: 0, tris: 0 }; e.calls++; e.tris += Math.round(tris);
  });
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1].tris - a[1].tris).slice(0, 12));
});
const fps = (page, ms = 5000) => page.evaluate(ms => new Promise(r => {
  let n = 0, worst = 0, last = performance.now(); const t0 = last;
  const f = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; n++; if (now - t0 < ms) requestAnimationFrame(f); else r({ fps: +(n / ((now - t0) / 1000)).toFixed(1), worstFrameMs: Math.round(worst) }); };
  requestAnimationFrame(f);
}), ms);
const heap = page => page.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null);
async function shot(page, name) { const p = `${OUT}/${name}.png`; await page.screenshot({ path: p }); return p; }

// place the jet: world x,z (or a place name), altitude above ground, heading/pitch/bank (deg), speed (m/s). Pauses physics.
const pose = (page, o) => page.evaluate(o => {
  const c = window.__tj, T = c.THREE, p = c.plane, w = c.world, D = Math.PI / 180;
  let x = o.x, z = o.z;
  if (o.at) { const pl = w.place(o.at); x = pl.p.x + (o.dx || 0); z = pl.p.z + (o.dz || 0); }
  const y = o.alt ?? (w.heightAt(x, z) + (o.agl ?? 300));
  p.pos.set(x, y, z);
  p.q.setFromEuler(new T.Euler((o.pitch || 0) * D, -(o.hdg || 0) * D, -(o.bank || 0) * D, 'YXZ'));
  p.fwd.set(0, 0, -1).applyQuaternion(p.q); p.up.set(0, 1, 0).applyQuaternion(p.q); p.right.set(1, 0, 0).applyQuaternion(p.q);
  p.vel.copy(p.fwd).multiplyScalar(o.speed ?? 200); p.speed = o.speed ?? 200;
  p.onGround = false; if ('gear' in p) { p.gear = !!o.gear; p.gearPos = o.gear ? 1 : 0; } p.alive = true;
  if (o.throttle !== undefined) { p.throttle = o.throttle; if ('engine' in p) p.engine = o.throttle > 0.9 ? 1.3 : o.throttle; }
  p.rates?.set(0, 0, 0); if (p.ctl) p.ctl.pitch = p.ctl.roll = p.ctl.yaw = 0;
  if (o.view && c.game.view !== o.view) { c.game.paused = false; document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC' })); }   // (C works in flight only)
  c.game.paused = !o.run; c.game.msgT = 0; document.getElementById('msg').innerHTML = '';
  if (c.jet) c.jet.visible = c.game.view === 'chase';
  return { x: Math.round(x), z: Math.round(z), y: Math.round(y) };
}, o);
// heading (deg) from the camera towards the sun, and sun elevation
const sunDir = page => page.evaluate(() => {
  const c = window.__tj, s = c.sunLight; if (!s) return null;
  const d = s.position.clone().sub(s.target.position).normalize();
  return { hdg: (Math.atan2(d.x, -d.z) * 180 / Math.PI + 360) % 360, el: Math.asin(d.y) * 180 / Math.PI };
});

const summary = { started: new Date().toISOString(), gpu: GPU, url: URL0, perf: {}, scenes: {} };

try {
// ================================================================== 1. menu
{
  const { page, errors, warnings, loadMs } = await open('');
  const s = await st(page);
  check('menu: loads without errors', errors.length === 0, errors.join(' || ') || `load ${loadMs} ms`);
  if (warnings.length) rec('menu: console warnings', 'warn', warnings.slice(0, 4).join(' || '));
  check('menu: menu visible, no game mode', s.menu !== 'none' && !s.mode, `menu=${s.menu} mode=${s.mode}`);
  const px = await pixelStats(page);
  check('menu: canvas renders non-trivial image', px.std > 8 && px.colours > 40, JSON.stringify(px));
  const f = await fps(page, 5000); summary.perf.menu = { ...f, ...(await renderInfo(page)), heapMB: await heap(page), loadMs };
  rec('menu: perf', 'pass', JSON.stringify(summary.perf.menu));
  const opt = await page.evaluate(async (OPT_NAMES) => {
    const out = {}; for (const n of OPT_NAMES) { const r = await fetch(`src/${n}.js`, { method: 'HEAD' }); out[n] = r.ok; } return out;
  }, OPT_NAMES);
  summary.modules = opt; rec('optional modules present', 'pass', Object.entries(opt).map(([k, v]) => `${k}:${v ? 'y' : '-'}`).join(' '));
  await shot(page, '01-menu');
  // menu button flow: click Free Flight
  await page.click('#btnFree'); await frames(page, 5);
  const s2 = await st(page);
  check('menu: "Free Flight" button starts free mode', s2.mode === 'free' && s2.menu === 'none' && !s2.paused, JSON.stringify({ mode: s2.mode, menu: s2.menu, paused: s2.paused }));
  check('menu: no errors after starting via button', errors.length === 0, errors.join(' || '));
  await page.close();
}

// ================================================================== 2. #free – controls
{
  const { page, errors, loadMs } = await open('#free');
  let s = await st(page);
  check('free: game starts in free mode, plane alive', s.mode === 'free' && s.alive && !s.paused, JSON.stringify({ mode: s.mode, alive: s.alive }));
  check('free: HUD instrument panel populated (AGL/THR)', /AGL/.test(s.stats) && /THR/.test(s.stats), s.stats.replace(/\n/g, ' | ').slice(0, 200));
  rec('free: spawn', 'pass', s.onGround ? `on the ground (runway), gear ${s.gear}` : `airborne at ${Math.round(s.alt)} m`);
  await shot(page, '02-free-spawn');
  const fr = await fps(page, 5000); summary.perf.runway = { ...fr, ...(await renderInfo(page)), heapMB: await heap(page), loadMs };
  summary.perf.runway.gpu = await gpuCost(page); summary.perf.runway.breakdown = await breakdown(page);
  rec('free: perf at spawn', 'pass', JSON.stringify(summary.perf.runway));

  // throttle up (Shift) → throttle and speed increase
  const s0 = await st(page);
  await hold(page, 'ShiftLeft', 30); await frames(page, 20);
  s = await st(page);
  check('free: Shift raises throttle', s.throttle > s0.throttle + 0.1, `throttle ${s0.throttle.toFixed(2)} → ${s.throttle.toFixed(2)}`);
  check('free: speed increases with throttle', s.gs > s0.gs + 0.1, `ground speed ${s0.gs.toFixed(1)} → ${s.gs.toFixed(1)} m/s`);
  check('free: no errors during throttle-up', errors.length === 0, errors.join(' || '));

  // G on the ground: refused (if a gear model exists)
  if (s.onGround && s.gear !== undefined) {
    await press(page, 'KeyG'); s = await st(page);
    check('free: G on the ground keeps gear down', s.gear === true, `gear=${s.gear} msg="${s.msg}"`);
  }
  // put the jet in the air for the in-flight checks
  await pose(page, { at: 'Innsbruck', dx: -4000, agl: 900, hdg: 80, speed: 200, throttle: 0.7, run: true, gear: true });
  await frames(page, 10);
  s = await st(page);
  check('free: airborne after pose', !s.onGround && s.alive, JSON.stringify({ onGround: s.onGround, alive: s.alive, alt: Math.round(s.alt) }));
  if (s.gear !== undefined) {
    await press(page, 'KeyG'); await frames(page, 4); const g1 = await st(page);
    check('free: G raises gear in the air', g1.gear === false, `gear ${s.gear} → ${g1.gear}, gearPos ${g1.gearPos?.toFixed?.(2)}`);
    await press(page, 'KeyG'); await frames(page, 4); const g2 = await st(page);
    check('free: G again lowers gear', g2.gear === true, `gear → ${g2.gear}`);
    await press(page, 'KeyG');
  } else rec('free: gear toggle', 'skip', 'plane.gear not implemented');

  // pitch: S = nose up (non-inverted default)
  s = await st(page);
  await hold(page, 'KeyS', 20); const sp = await st(page);
  check('free: S pitches nose up', sp.fwdY > s.fwdY + 0.03, `fwd.y ${s.fwdY.toFixed(3)} → ${sp.fwdY.toFixed(3)}`);
  await hold(page, 'KeyW', 15);
  // roll: D = right wing down → right.y decreases
  s = await st(page); await hold(page, 'KeyD', 10); const sr = await st(page);
  check('free: D rolls right', sr.rightY < s.rightY - 0.05, `right.y ${s.rightY.toFixed(2)} → ${sr.rightY.toFixed(2)}`);
  await hold(page, 'KeyA', 10);

  // cannon
  const bullets = () => page.evaluate(() => { let n = 0; window.__tj.scene.traverse(o => { if (o.isMesh && o.visible && o.geometry?.parameters?.depth === 14) n++; }); return n; });
  await page.keyboard.down('Space'); await frames(page, 6); const nb = await bullets(); await page.keyboard.up('Space');
  check('free: Space fires cannon (visible tracers)', nb > 0, `${nb} tracers in flight`);

  // missile
  const msl = () => page.evaluate(() => { const m = window.__tj.missiles; return m ? m.missiles.filter(x => x.alive).length : null; });
  const statMsl = () => page.evaluate(() => (document.getElementById('stats').innerText.match(/MSL\s*(\d+)/) || [])[1]);
  if (await msl() !== null) {
    const before = await statMsl(); await press(page, 'KeyX'); await frames(page, 4);
    const after = await statMsl(), alive = await msl();
    check('free: X launches a missile', alive > 0 || (+after < +before), `stock ${before} → ${after}, in flight ${alive}`);
  } else rec('free: missile', 'skip', 'ctx.missiles not present');

  // bombs (V)
  const hasBombs = await page.evaluate(() => !!window.__tj.bombs);
  if (hasBombs) {
    const b0 = await page.evaluate(() => JSON.stringify(Object.keys(window.__tj.bombs)));
    const st0 = await st(page); await press(page, 'KeyV'); await frames(page, 6); const st1 = await st(page);
    const n = await page.evaluate(() => { const b = window.__tj.bombs; const arr = b.bombs || b.list || []; return Array.isArray(arr) ? arr.filter(x => x.alive).length : -1; });
    check('free: V drops a bomb', n > 0 || st0.stats !== st1.stats, `bombs alive ${n}; api ${b0}`);
  } else rec('free: bomb (V)', 'skip', 'ctx.bombs not present (bombs.js not loaded yet)');

  // time of day
  {
    const t0 = await st(page); await press(page, 'KeyT'); await frames(page, 4); const t1 = await st(page);
    const changed = JSON.stringify(t0.tod) !== JSON.stringify(t1.tod) || t0.sunInt !== t1.sunInt;
    if (t0.tod === null && t0.sunInt === t1.sunInt) rec('free: T time of day', 'skip', 'ctx.timeOfDay not present and sun unchanged');
    else check('free: T changes time of day', changed, `${JSON.stringify(t0.tod)} → ${JSON.stringify(t1.tod)} sun ${t0.sunInt} → ${t1.sunInt} msg "${t1.msg}"`);
    if (changed) await shot(page, '03-after-T');
  }
  // view
  { const v0 = (await st(page)).view; await press(page, 'KeyC'); const v1 = (await st(page)).view; check('free: C toggles chase/cockpit view', v0 !== v1, `${v0} → ${v1}`); await shot(page, '04-view-' + v1); await press(page, 'KeyC'); }
  // Esc menu
  { await press(page, 'Escape'); const a = await st(page); check('free: Esc opens pause menu', a.paused && a.menu !== 'none', `paused=${a.paused} menu=${a.menu}`);
    const resumeVisible = await page.evaluate(() => getComputedStyle(document.getElementById('resume')).display !== 'none');
    check('free: pause menu offers Resume', resumeVisible, '');
    await shot(page, '05-pause-menu');
    await press(page, 'Escape'); const b = await st(page); check('free: Esc again resumes', !b.paused && b.menu === 'none', `paused=${b.paused} menu=${b.menu}`); }
  // crash + respawn
  {
    await pose(page, { at: 'Innsbruck', agl: 40, hdg: 0, pitch: -40, speed: 200, run: true });
    await frames(page, 40); const c1 = await st(page);
    check('free: diving into the ground crashes', !c1.alive || /CRASH|💥/i.test(c1.msg), `alive=${c1.alive} msg="${c1.msg}"`);
    await shot(page, '06-crash');
    // logbook.js: the crash debrief card pauses the game; Weiterfliegen (Enter) lets the respawn happen
    await page.waitForFunction(() => window.__tj.plane.alive || window.__tj.debrief?.open, { timeout: 60000, polling: 200 }).catch(() => {});
    const db = await page.evaluate(() => !!window.__tj.debrief?.open);
    if (db) { await shot(page, '06b-debrief'); await press(page, 'Enter'); }
    check('free: crash shows the debrief card (logbook.js)', db || !(await page.evaluate(() => !!window.__tj.debrief)), `open=${db}`);
    await page.waitForFunction(() => window.__tj.plane.alive, { timeout: 60000, polling: 200 }).catch(() => {});
    const c2 = await st(page); check('free: respawns after crash', c2.alive, `alive=${c2.alive} onGround=${c2.onGround}`);
  }
  check('free: no page errors during control tests', errors.length === 0, errors.slice(0, 6).join(' || '));
  summary.perf.freeHeapMB = await heap(page);
  await page.close();
}

// ================================================================== 3. #race
{
  const { page, errors } = await open('#race');
  const s = await st(page);
  check('race: starts in race mode', s.mode === 'race' && s.alive, `mode=${s.mode}`);
  check('race: mission shows ring counter', /Ring\s*1\s*\/\s*\d+/i.test(s.mission), s.mission.replace(/\n/g, ' | '));
  await frames(page, 10);
  await shot(page, '07-race-start');
  check('race: no errors', errors.length === 0, errors.join(' || '));
  await page.close();
}

// ================================================================== 4. screenshot tour (critique material)
if (SHOTS) {
  const { page, errors } = await open('#free');
  const tour = async (name, o, wait = 0.6) => {
    const at = await pose(page, o); await frames(page, 20); if (o.run) await simWait(page, wait);
    const p = await shot(page, name); const px = await pixelStats(page); const ri = await renderInfo(page); ri.gpu = await gpuCost(page, 6);
    summary.scenes[name] = { at, px, ri, breakdown: await breakdown(page) }; rec(`shot ${name}`, 'pass', `${p} ${JSON.stringify(px)} calls=${ri.calls} tris=${ri.tris} gpu=${ri.gpu.frameMs}ms (post ${ri.gpu.postMs})`);
  };
  await frames(page, 10);
  {
    const p = await shot(page, '10-runway-start'); const ri = await renderInfo(page); summary.scenes['10-runway-start'] = { ri, px: await pixelStats(page) };
    rec('shot 10-runway-start', 'pass', `${p} calls=${ri.calls} tris=${ri.tris}`);
  }
  const R = await page.evaluate(() => { const r = window.__tj.world.RUNWAY; return { ax: r.a.x, az: r.a.z, bx: r.b.x, bz: r.b.z, hdg: r.hdg, elev: r.elev }; });
  await tour('11-climbout-innsbruck', { x: R.bx + 1500, z: R.bz - 300, alt: R.elev + 450, hdg: R.hdg, pitch: 12, speed: 140, gear: false });
  await tour('12-lowpass-absam', { at: 'Absam', dx: -2500, dz: 600, agl: 120, hdg: 70, pitch: -2, speed: 220 });
  await tour('13-gnadenwald-slopes', { at: 'Gnadenwald', dx: -1500, dz: 1800, agl: 200, hdg: 30, pitch: 0, bank: 25, speed: 200 });
  await tour('14-nordkette-ridge', { at: 'Hafelekar', dx: -3000, dz: 1500, alt: 2550, hdg: 70, pitch: -3, speed: 220 });
  await tour('15-innsbruck-city-low', { at: 'Innsbruck', dx: -2500, dz: 400, agl: 160, hdg: 85, pitch: -3, speed: 180 });
  await tour('16-labels-vs-photo', { at: 'Hall', dx: -6000, dz: 4500, agl: 1600, hdg: 50, pitch: -14, speed: 200 });
  const sun = await sunDir(page);
  if (sun) await tour('17-sun-glare', { at: 'Innsbruck', dx: 0, dz: 0, alt: 1500, hdg: sun.hdg, pitch: Math.min(25, Math.max(0, sun.el - 3)), speed: 200 });
  summary.sun = sun;
  await tour('18-cockpit', { at: 'Innsbruck', dx: -5000, agl: 700, hdg: 85, pitch: -4, speed: 200, view: 'cockpit' });
  await pose(page, { view: 'chase', at: 'Innsbruck', agl: 2000 }); await frames(page, 3);
  // time of day: press T a few times and capture each state
  for (let k = 1; k <= 3; k++) {
    await page.keyboard.press('KeyT'); await frames(page, 6);
    const tod = await page.evaluate(() => window.__tj.timeOfDay ? JSON.stringify(window.__tj.timeOfDay, (k, v) => typeof v === 'number' ? +v.toFixed(2) : v).slice(0, 160) : null);
    await tour(`19-tod-${k}`, { at: 'Absam', dx: -5000, dz: 3000, agl: 900, hdg: 60, pitch: -6, speed: 200 });
    summary.scenes[`19-tod-${k}`].tod = tod;
  }
  await page.close();

  // missile lock: missiles.js test hook (?msltest) parks a drone in front and auto-fires
  const m = await open('#free', '?msltest');
  if (await m.page.evaluate(() => !!window.__tj.missiles)) {
    await pose(m.page, { at: 'Innsbruck', dx: -3000, agl: 900, hdg: 80, speed: 200, run: true, throttle: 0.7 });
    await m.page.evaluate(() => { window.__tj.game.paused = false; });
    await simWait(m.page, 1.4); await shot(m.page, '20-missile-lock');
    await simWait(m.page, 0.9); await shot(m.page, '21-missile-launch');
    await simWait(m.page, 2.0); await shot(m.page, '22-missile-impact');
    const lk = await m.page.evaluate(() => { const L = window.__tj.missiles.lock; return { tgt: L.tgt?.kind || null, locked: L.locked }; });
    rec('shot missile sequence', 'pass', JSON.stringify(lk));
  } else rec('shot missile sequence', 'skip', 'no ctx.missiles');
  await m.page.close();
  // bomb impact: bombs.js test hook drops a stick of 4 onto site 6 (SAM Rinn) and parks the camera next to it
  const bp = await open('#free', '?autobomb=6&bombcam');
  if (await bp.page.evaluate(() => !!window.__tj.bombs)) {
    await simWait(bp.page, 13.5); await shot(bp.page, '23-bomb-impact');
    await simWait(bp.page, 4); await shot(bp.page, '24-bomb-aftermath');
    const site = await bp.page.evaluate(() => { const s = window.__tj.bombs.sites[6]; return s ? { name: s.name, alive: s.alive ?? s.target?.alive, hp: s.hp } : null; });
    rec('shot bomb impact', 'pass', JSON.stringify(site));
  } else rec('shot bomb impact', 'skip', 'no ctx.bombs');
  m.errors.push(...bp.errors);
  await bp.page.close();
  check('tour: no errors', errors.length === 0 && m.errors.length === 0, [...errors, ...m.errors].slice(0, 6).join(' || '));
}

} catch (e) { if (e.message !== 'boot failed') rec('smoke aborted', 'fail', String(e.stack || e).split('\n').slice(0, 3).join(' | ')); }
await browser.close();
summary.results = results;
writeFileSync(`${OUT}/smoke-results.json`, JSON.stringify(summary, null, 1));
const fails = results.filter(r => r.status === 'fail').length, pass = results.filter(r => r.status === 'pass').length, skips = results.filter(r => r.status === 'skip').length;
console.log(`\nsmoke: ${pass} pass, ${fails} fail, ${skips} skip  → ${OUT}/smoke-results.json`);
process.exit(fails ? 1 : 0);
