// A/B GPU timing: the same fixed cameras on two servers (e.g. 8766 = working tree, 8767 = baseline copy), one page each in
// turn, several rounds; per camera the MIN over rounds of the median full-frame time (robust against other GPU load).
// node tests/_gfx_ab.mjs <q> <portA> <portB> [rounds] [extra url params]
import puppeteer from 'puppeteer-core';
const [Q = 'medium', PA = '8766', PB = '8767', ROUNDS = '2', EXTRA = ''] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CAMS = { valley: [47.27, 11.42, 170, 70, -4], absam: [47.285, 11.49, 760, 20, -14], low: [47.278, 11.47, 720, 60, -22] };
const best = {};
async function run(port) {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 600000,
    userDataDir: process.env.TJ_CHROME_PROFILE || (await import('node:os')).tmpdir() + '/tiroljet-gfx-profile',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-vsync', '--disable-frame-rate-limit'],
    defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
  try {
    const page = await browser.newPage();
    await page.setCacheEnabled(false);   // never a stale src/*.js from the persistent profile
    page.on('pageerror', e => console.log(port, 'pageerror', String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') console.log(port, 'console.error', m.text().slice(0, 400)); });
    await page.goto(`http://127.0.0.1:${port}/?q=${Q}&hud=0${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
    await page.waitForFunction(() => window.__tj && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
    await page.click('#btnFree');
    if (process.env.VAR) await page.evaluate(() => { window.__VAR = 1; });
    await page.evaluate(() => { const T = window.__tj; T.game.paused = true; T.quality.dynamicRes = false; T.perf.dyn.scale = 1; T.perf.renderScale = 1;
      T.photo = { active: true, updateCamera: () => window.__cam?.() }; document.getElementById('menu').style.display = 'none'; });
    for (const [cn, c] of Object.entries(CAMS)) {
      await page.evaluate(c => {
        const T = window.__tj, [lat, lon, agl, hdg, pitch] = c, w = T.world.ll2world(lat, lon), D = Math.PI / 180;
        const y = agl < 500 ? T.world.heightAt(w.x, w.z) + agl : agl;
        window.__cam = () => { T.camera.position.set(w.x, y, w.z); T.camera.rotation.set(pitch * D, -hdg * D, 0, 'YXZ'); T.camera.updateMatrixWorld(); };
      }, c);
      await sleep(9000);
      const r = await page.evaluate(async () => {
        const T = window.__tj, gl = T.renderer.getContext(), px = new Uint8Array(4);
        const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const bench = (n = 15) => { sync(); const ts = []; for (let i = 0; i < n; i++) { const t = performance.now(); T.render(); sync(); ts.push(performance.now() - t); }
          ts.sort((a, b) => a - b); return ts[n >> 1]; };
        await new Promise(r => requestAnimationFrame(r));
        const o = { full: 1e9, noBld: 1e9 }, isBld = x => !!x.geometry?.attributes?.bAttr;
        const frames = n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
        for (let k = 0; k < 4; k++) {
          if (window.__VAR) { T.quality.buildingDetail = 1; await frames(3); }
          o.full = Math.min(o.full, bench());
          if (window.__VAR) { T.quality.buildingDetail = 0; await frames(3); o.noBld = Math.min(o.noBld, bench()); continue; }
          const l = []; T.scene.traverse(x => { if (x.visible && isBld(x)) { x.visible = false; l.push(x); } });
          o.noBld = Math.min(o.noBld, bench()); l.forEach(x => x.visible = true);
        }
        const i = T.renderer.info.render; o.calls = i.calls; o.tris = i.triangles;
        return o;
      });
      const k = port + ' ' + cn, b = best[k] ||= { full: 1e9, noBld: 1e9 };
      b.full = Math.min(b.full, r.full); b.noBld = Math.min(b.noBld, r.noBld);
    }
  } finally { await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]); }
}
for (let i = 0; i < +ROUNDS; i++) { await run(PA); await run(PB); }
for (const [k, b] of Object.entries(best)) console.log(Q, k, 'full', b.full.toFixed(2), 'noBld', b.noBld.toFixed(2), 'bld', (b.full - b.noBld).toFixed(2));
process.exit(0);
