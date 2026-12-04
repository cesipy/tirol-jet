// Graphics profiling run (headless Chrome, GPU, uncapped): flies low + fast down the Inn valley near Innsbruck / Absam and
// collects frame / CPU / GPU ms, draw calls, triangles, per-module ms. Optional fixed-camera screenshots.
//   node tests/_gfx_profile.mjs <q=medium|high> <outDir> <tag> [--shots] [--extra=urlparams]
import puppeteer from 'puppeteer-core';
const [Q = 'medium', OUT = '.', TAG = 'run'] = process.argv.slice(2);
const SHOTS = process.argv.includes('--shots'), NOFLY = process.argv.includes('--nofly');
const EXTRA = (process.argv.find(a => a.startsWith('--extra=')) || '').slice(8);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 600000,
  userDataDir: process.env.TJ_CHROME_PROFILE || (await import('node:os')).tmpdir() + '/tiroljet-gfx-profile',
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-vsync', '--disable-frame-rate-limit', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = { q: Q, tag: TAG };
try {
  const page = await browser.newPage();
  await page.setCacheEnabled(false);   // never a stale src/*.js from the persistent profile
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.goto(`http://127.0.0.1:${process.env.PORT || 8766}/?q=${Q}&hud=0${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  res.gpu = await page.evaluate(() => __tj.quality.gpu);
  await page.click('#btnFree');
  if (process.env.RINGS) await page.evaluate(async (n, q) => {   // A/B: only the n coarsest photo rings (same shader)
    const T = window.__tj, C = T.photostream.CONFIG[q]; C.photo = C.photo.slice(0, n);
    T.perf.setQuality('low', { save: false, msg: false }); await new Promise(r => setTimeout(r, 300)); T.perf.setQuality(q, { save: false, msg: false });
  }, +process.env.RINGS, Q);
  await page.evaluate(() => {
    const T = window.__tj; T.quality.fpsCap = 0; T.quality.dynamicRes = false; T.perf.dyn.scale = 1; T.perf.renderScale = 1;
    // GPU timer around ctx.render (EXT_disjoint_timer_query_webgl2), results collected asynchronously
    const gl = T.renderer.getContext(), ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const G = window.__gpuT = { ext: !!ext, list: [], pending: [] };
    const r0 = T.render;
    T.render = () => {
      let q = null;
      if (ext && G.pending.length < 6) { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); }
      r0();
      if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); G.pending.push(q); }
      for (let i = G.pending.length - 1; i >= 0; i--) {
        const p = G.pending[i];
        if (gl.getQueryParameter(p, gl.QUERY_RESULT_AVAILABLE)) {
          if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) G.list.push(gl.getQueryParameter(p, gl.QUERY_RESULT) / 1e6);
          gl.deleteQuery(p); G.pending.splice(i, 1);
        }
      }
    };
  });
  // low, fast flight east down the Inn valley (Innsbruck west -> Absam / Hall), y clamped ~170 m AGL
  const fly = (lat, lon, hdg, agl, spd) => page.evaluate((lat, lon, hdg, agl, spd) => {
    const T = window.__tj, p = T.plane, THREE = T.THREE, w = T.world.ll2world(lat, lon);
    p.pos.set(w.x, T.world.heightAt(w.x, w.z) + agl, w.z);
    p.q.setFromEuler(new THREE.Euler(0, -hdg * Math.PI / 180, 0)); p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false;
    p.fwd.set(Math.sin(hdg * Math.PI / 180), 0, -Math.cos(hdg * Math.PI / 180));
    p.vel.copy(p.fwd).multiplyScalar(spd); p.throttle = 1; p.engine = 1; p.rates.set(0, 0, 0); p.airT = 10;
  }, lat, lon, hdg, agl, spd);
  const hold = agl => page.evaluate(agl => { const T = window.__tj, p = T.plane; if (!p.alive) return 0;
    const g = Math.max(T.world.heightAt(p.pos.x, p.pos.z), T.world.heightAt(p.pos.x + p.vel.x * 2, p.pos.z + p.vel.z * 2));
    p.pos.y += (g + agl - p.pos.y) * 0.5; p.vel.y = 0; p.rates.set(0, 0, 0); return 1; }, agl);
  if (!NOFLY) {
    await fly(47.262, 11.30, 75, 170, 260);
    for (let i = 0; i < 12; i++) { await hold(170); await sleep(250); }   // warm-up (streaming)
    await page.evaluate(() => { window.__gpuT.list.length = 0; window.__fr = []; window.__mods = {}; window.__info = [];
      let last = performance.now();
      window.__frl = []; let up0 = __tj.photostream?.stats.uploaded || 0;
      const f = t => { if (!window.__frOn) return; window.__fr.push(t - last);
        const up = __tj.photostream?.stats.uploaded || 0; window.__frl.push([+(t - last).toFixed(1), up - up0]); up0 = up; last = t;
        const i = __tj.renderer.info.render; window.__info.push([i.calls, i.triangles]); requestAnimationFrame(f); };
      window.__frOn = true; requestAnimationFrame(f);
      window.__modT = setInterval(() => { for (const [n, ms] of __tj.perf.modAvg()) (window.__mods[n] ||= []).push(ms); }, 500);
    });
    for (let i = 0; i < 60; i++) { await hold(170); await sleep(250); }   // 15 s measured
    Object.assign(res, await page.evaluate(() => {
      window.__frOn = false; clearInterval(window.__modT);
      const fr = window.__fr.slice(2).sort((a, b) => a - b), n = fr.length, avg = a => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
      const g = window.__gpuT.list.slice().sort((a, b) => a - b);
      const mods = Object.fromEntries(Object.entries(window.__mods).map(([k, v]) => [k, +avg(v).toFixed(2)]).sort((a, b) => b[1] - a[1]));
      const S = __tj.perf.stats;
      return { frames: n, frameAvg: +avg(fr).toFixed(2), frameP50: +fr[n >> 1].toFixed(2), frameP95: +fr[Math.floor(n * 0.95)].toFixed(2), frameMax: +fr[n - 1].toFixed(2),
        gpuAvg: g.length ? +avg(g).toFixed(2) : null, gpuP95: g.length ? +g[Math.floor(g.length * 0.95)].toFixed(2) : null, gpuN: g.length,
        cpuUpdate: +S.updateMs.toFixed(2), cpuRender: +S.renderMs.toFixed(2),
        calls: Math.round(avg(window.__info.map(x => x[0]))), tris: Math.round(avg(window.__info.map(x => x[1]))),
        spikes: (() => { const l = window.__frl.slice(2), sp = l.filter(x => x[0] > 25); const upAll = l.reduce((a, x) => a + x[1], 0);
          return { n: sp.length, of: l.length, upPerFrame: +(upAll / l.length).toFixed(2), upInSpikes: +(sp.reduce((a, x) => a + x[1], 0) / Math.max(1, sp.length)).toFixed(2),
            seq: l.slice(100, 160).map(x => x[0]).join(' ') }; })(),
        pr: __tj.renderer.getPixelRatio(), buffer: [__tj.renderer.domElement.width, __tj.renderer.domElement.height], alive: __tj.plane.alive, mods };
    }));
  }
  if (SHOTS) {
    // fixed cameras [lat, lon, altitude m (absolute), heading, pitch]
    const CAMS = {
      valley: [47.268, 11.36, 900, 80, -6],        // over Innsbruck, east along the Inn towards Absam / Hall, low
      absam: [47.285, 11.49, 760, 20, -14],        // Absam slopes + Bettelwurf, close range (detail)
      rock: [47.31, 11.47, 2350, 330, -10],         // Bettelwurf / Karwendel rock faces up close
      wide: [47.24, 11.25, 2600, 60, -4],           // wide view: aerial perspective, clouds
      low: [47.278, 11.47, 720, 60, -22],           // ~120 m over the fields between Rum and Absam (photo sharpness up close)
    };
    // the camera is driven through the photo-mode hook (main.js calls ctx.photo.updateCamera BEFORE the module updates),
    // so photostream / buildings / trees stream around the shot camera, not around the paused jet
    await page.evaluate(() => { const T = window.__tj; T.game.paused = true; document.getElementById('menu').style.display = 'none';
      window.__photo0 = T.photo; T.photo = { active: true, updateCamera: () => window.__shotCam?.() }; });
    for (const [name, c] of Object.entries(CAMS)) {
      await page.evaluate(c => {
        const T = window.__tj, [lat, lon, alt, hdg, pitch] = c, p = T.world.ll2world(lat, lon), D = Math.PI / 180;
        window.__shotCam = () => { T.camera.position.set(p.x, alt, p.z); T.camera.rotation.set(pitch * D, -hdg * D, 0, 'YXZ'); T.camera.updateMatrixWorld(); };
      }, c);
      // settle: photo / elevation rings loaded (or 30 s), then 3 s for fades + exposure
      const t0 = Date.now();
      let st = null;
      while (Date.now() - t0 < 30000) {
        await sleep(1000);
        st = await page.evaluate(() => { const P = window.__tj.photostream; if (!P?.rings?.length) return { done: true };
          const rs = P.rings.map(r => r.ready / (r.n * r.n)); return { done: rs.every(x => x > 0.85), rs: rs.map(x => +x.toFixed(2)) }; });
        if (st.done && Date.now() - t0 > 4000) break;
      }
      await sleep(3000);
      (res.shots ||= {})[name] = { rings: st?.rs, secs: Math.round((Date.now() - t0) / 1000) };
      await page.screenshot({ path: `${OUT}/${TAG}_${Q}_${name}.png` });
    }
  }
  res.errors = errors;
} catch (e) { res.fatal = String(e); }
console.log(JSON.stringify(res, null, 1));
await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
