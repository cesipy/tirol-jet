// Map streaming measurements (headless Chrome on the real GPU): boot time to menu, JS heap, GPU memory counters,
// optional fixed-camera screenshots and a long low-level run (Innsbruck -> Munich) with frame-time stats.
//   node tests/_map_measure.mjs <outDir> <tag> [--shots=a,b,...] [--run] [--q=medium]
import puppeteer from 'puppeteer-core';
const [OUT = '.', TAG = 'm'] = process.argv.slice(2);
const arg = k => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const Q = arg('q') || 'medium', SHOTS = arg('shots') ? arg('shots').split(',') : [], RUN = process.argv.includes('--run');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 900000,
  userDataDir: (await import('node:os')).tmpdir() + '/tiroljet-map-measure',
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = { tag: TAG, q: Q };
let errors = [];
// fixed cameras [lat, lon, altitude m (absolute), heading, pitch]
const CAMS = {
  airport: [47.252, 11.315, 900, 70, -12], absam: [47.285, 11.49, 760, 20, -14], valley: [47.268, 11.36, 900, 80, -6],
  munich: [48.105, 11.53, 900, 35, -8], munich2: [48.16, 11.60, 700, 250, -10], starnberg: [47.93, 11.30, 1500, 10, -10],
  walchensee: [47.55, 11.27, 1700, 20, -9], kochel: [47.62, 11.33, 1500, 350, -10], mittenwald: [47.40, 11.25, 1600, 0, -8],
  border: [47.38, 11.30, 2200, 340, -12], alt3000: [47.55, 11.42, 3000, 0, -14], alt3000b: [47.90, 11.45, 3000, 340, -14], toelz: [47.74, 11.50, 1100, 0, -9], north: [47.70, 11.40, 9000, 0, -14],
};
try {
  const page = await browser.newPage();
  for (const pg of await browser.pages()) if (pg !== page) await pg.close();   // a hidden tab gets no rAF (the game would stall)
  await page.bringToFront();
  await page.setCacheEnabled(false);
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.goto(`http://127.0.0.1:${process.env.PORT || 8766}/?q=${Q}&hud=0${arg('extra') ? '&' + arg('extra') : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading'), { timeout: +(process.env.BOOT_TIMEOUT || 60000), polling: 50 });
  res.menuMs = Math.round(await page.evaluate(() => performance.now()));
  res.boot = await page.evaluate(() => __tj.perf.boot.map(([n, t]) => `${n}:${t}`).join(' '));
  await page.waitForFunction(() => window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  res.deferredMs = Math.round(await page.evaluate(() => performance.now()));
  await sleep(2000);
  const mem = () => page.evaluate(() => { try { window.gc?.(); } catch {} const m = performance.memory, i = __tj.renderer.info.memory;
    return { heapMB: +(m.usedJSHeapSize / 1048576).toFixed(1), totalMB: +(m.totalJSHeapSize / 1048576).toFixed(1), geos: i.geometries, tex: i.textures,
      terrain: __tj.world.terrainStats?.() }; });
  res.memMenu = await mem();
  await page.click('#btnFree');
  await sleep(1500);
  if (SHOTS.length) {
    await page.evaluate(() => { const T = window.__tj; T.game.paused = true; document.getElementById('menu').style.display = 'none';
      T.photo = { active: true, updateCamera: () => window.__shotCam?.() }; });
    for (const name of SHOTS) {
      const c = CAMS[name]; if (!c) { console.log('no cam', name); continue; }
      await page.evaluate(c => {
        const T = window.__tj, [lat, lon, alt, hdg, pitch] = c, p = T.world.ll2world(lat, lon), D = Math.PI / 180;
        window.__shotCam = () => { T.camera.position.set(p.x, alt, p.z); T.camera.rotation.set(pitch * D, -hdg * D, 0, 'YXZ'); T.camera.updateMatrixWorld(); };
      }, c);
      const t0 = Date.now(); let st = null;
      while (Date.now() - t0 < 30000) {
        await sleep(1000);
        st = await page.evaluate(() => { const P = window.__tj.photostream; const S = window.__tj.world.streamBusy?.() || 0;
          if (!P?.rings?.length) return { done: !S };
          const rs = P.rings.map(r => r.ready / (r.n * r.n)); return { done: !S && rs.every(x => x > 0.85), rs: rs.map(x => +x.toFixed(2)) }; });
        if (st.done && Date.now() - t0 > 5000) break;
      }
      await sleep(3000);
      await page.screenshot({ path: `${OUT}/${TAG}_${name}.png` });
      (res.shots ||= {})[name] = Math.round((Date.now() - t0) / 1000);
    }
    res.memShots = await mem();
    await page.evaluate(() => { window.__tj.photo = null; window.__tj.game.paused = false; });
  }
  if (RUN) {
    // low-level run north at 300 m/s, ~150 m above the max terrain ahead (Innsbruck -> Zirl -> Seefeld -> Mittenwald -> Walchensee -> ... -> Munich)
    await page.evaluate(() => { const T = window.__tj; T.quality.dynamicRes = false; });
    const route = await page.evaluate(() => {
      const T = window.__tj, W = T.world, L = [[47.262, 11.36], [47.275, 11.25], [47.33, 11.19], [47.44, 11.26], [47.56, 11.30], [47.70, 11.40], [47.85, 11.45], [48.00, 11.50], [48.137, 11.575]];
      return L.map(([a, b]) => { const p = W.ll2world(a, b); return [p.x, p.z]; });
    });
    res.route = route.length;
    await page.evaluate(route => {
      const T = window.__tj, p = T.plane, W = T.world, V = 300, AGL = 150;
      let seg = 0, s = 0; const segLen = k => Math.hypot(route[k + 1][0] - route[k][0], route[k + 1][1] - route[k][1]);
      p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false; p.throttle = 1; p.engine = 1; p.airT = 10; p.invuln = 1e9;
      window.__fr = []; window.__run = { done: false, t: 0, heap: [] };
      let last = performance.now(), lastY = null;
      const step = t => { try { step0(t); } catch (e) { window.__run.err = String(e.stack || e); window.__run.done = true; } };
      const step0 = t => {
        const dt = Math.min(0.1, (t - last) / 1000); window.__fr.push(t - last); last = t;
        s += V * dt; while (seg < route.length - 1 && s > segLen(seg)) { s -= segLen(seg); seg++; }
        if (seg >= route.length - 1) { window.__run.done = true; return; }
        const a = route[seg], b = route[seg + 1], L = segLen(seg), f = s / L, x = a[0] + (b[0] - a[0]) * f, z = a[1] + (b[1] - a[1]) * f;
        const dx = (b[0] - a[0]) / L, dz = (b[1] - a[1]) / L;
        let g = -1e9; for (let k = 0; k <= 8; k++) { const qx = x + dx * k * 250, qz = z + dz * k * 250; g = Math.max(g, W.heightAt(qx, qz), T.buildingTopAt?.(qx, qz) ?? -1e9); }
        const y = lastY === null ? g + AGL : lastY + Math.max(-60 * dt, Math.min(150 * dt, g + AGL - lastY)); lastY = Math.max(y, W.heightAt(x, z) + 60);
        p.pos.set(x, lastY, z); p.fwd.set(dx, 0, dz); p.vel.set(dx * V, 0, dz * V); p.rates.set(0, 0, 0);
        p.q.setFromEuler(new T.THREE.Euler(0, Math.atan2(-dx, -dz), 0)); p.alive = true;
        window.__run.t += dt; window.__run.seg = seg; if (window.__fr.length % 120 === 0) window.__run.heap.push(+(performance.memory.usedJSHeapSize / 1048576).toFixed(1));
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      // keep the physics from overriding: wrap plane step via a hook if available
    }, route);
    const t0 = Date.now();
    page.on('error', e => console.error('PAGE CRASH', String(e)));
    while (Date.now() - t0 < 900000) {
      await sleep(5000);
      const probe = page.evaluate(() => 1);
      if (await Promise.race([probe, sleep(20000).then(() => 'hang')]) === 'hang') {   // main thread stuck: where?
        const c = await page.createCDPSession(); await c.send('Debugger.enable');
        const paused = new Promise(r => c.once('Debugger.paused', r)); await c.send('Debugger.pause');
        const ev = await Promise.race([paused, sleep(10000).then(() => null)]);
        res.hang = ev ? ev.callFrames.slice(0, 12).map(f => `${f.functionName || '?'} ${f.url.split('/').pop()}:${f.location.lineNumber + 1}`) : 'no pause';
        console.error('HANG', JSON.stringify(res.hang)); break;
      }
      const st = await page.evaluate(() => { const T = window.__tj, p = T.plane.pos, ll = T.world.world2ll(p.x, p.z), R = T.buildings?.region?.stats;
        return { done: window.__run.done, t: +window.__run.t.toFixed(0), lat: +ll.lat.toFixed(3), heap: +(performance.memory.usedJSHeapSize / 1048576).toFixed(0),
          geos: T.renderer.info.memory.geometries, tex: T.renderer.info.memory.textures, full: T.world.stream.full, bt: R ? +(R.tris / 1e6).toFixed(2) : 0, cells: R?.resident, ph: T.chunkPhotos?.loaded }; });
      if (process.env.VERBOSE) console.error(JSON.stringify(st));
      (res.progress ||= []).push(st);
      if (st.done) break;
    }
    console.error('run loop exit after', Math.round((Date.now() - t0) / 1000), 's');
    Object.assign(res, await page.evaluate(() => {
      const fr = window.__fr.slice(30).sort((a, b) => a - b), n = fr.length, avg = fr.reduce((s, v) => s + v, 0) / n;
      return { runFrames: n, runSec: +window.__run.t.toFixed(0), frameAvg: +avg.toFixed(2), p50: +fr[n >> 1].toFixed(2), p95: +fr[Math.floor(n * .95)].toFixed(2),
        p99: +fr[Math.floor(n * .99)].toFixed(2), max: +fr[n - 1].toFixed(2), over33: fr.filter(x => x > 33).length, over50: fr.filter(x => x > 50).length,
        err: window.__run.err, seg: window.__run.seg, heapMax: Math.max(...window.__run.heap), heapSeries: window.__run.heap.filter((_, i) => i % 5 === 0).join(' '), alive: window.__tj.plane.alive };
    }));
    res.memRun = await mem();
  }
} catch (e) { res.fatal = String(e.stack || e).split('\n')[0]; }
res.errors = errors;
console.log(JSON.stringify(res, null, 1));
await browser.close();
