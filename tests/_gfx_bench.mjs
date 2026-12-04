// GPU cost attribution (headless Chrome, GPU): from a fixed low camera over the Inn valley, renders the full frame
// (ctx.render) N times back-to-back with a sync and reports ms/frame, then the same with one feature switched off.
// node tests/_gfx_bench.mjs <q> [extra url params]
import puppeteer from 'puppeteer-core';
const [Q = 'medium', EXTRA = ''] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 600000,
  userDataDir: process.env.TJ_CHROME_PROFILE || (await import('node:os')).tmpdir() + '/tiroljet-gfx-profile',
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-vsync', '--disable-frame-rate-limit'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  const page = await browser.newPage();
  await page.setCacheEnabled(false);   // never a stale src/*.js from the persistent profile
  page.on('pageerror', e => console.log('pageerror', String(e).slice(0, 300)));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log('console.' + m.type(), m.text().slice(0, 400)); });
  await page.goto(`http://127.0.0.1:8766/?q=${Q}&hud=0${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  await page.click('#btnFree');
  const CAMS = { valley: [47.27, 11.42, 170, 70, -4], absam: [47.285, 11.49, 760, 20, -14] };
  for (const [cn, c] of Object.entries(CAMS)) {
    await page.evaluate(c => {
      const T = window.__tj, [lat, lon, agl, hdg, pitch] = c, w = T.world.ll2world(lat, lon), D = Math.PI / 180, p = T.plane;
      const y = agl < 500 ? T.world.heightAt(w.x, w.z) + agl : agl;
      T.quality.dynamicRes = false; T.quality.fpsCap = 0; T.perf.dyn.scale = 1; T.perf.renderScale = 1;
      p.pos.set(w.x, y - 30, w.z - 80); p.vel.set(0, 0, -0.01); p.onGround = false; p.alive = true;
      window.__cam = () => { T.camera.position.set(w.x, y, w.z); T.camera.rotation.set(pitch * D, -hdg * D, 0, 'YXZ'); T.camera.updateMatrixWorld(); };
      if (!window.__r0) { window.__r0 = T.render; T.render = () => { window.__cam(); window.__r0(); }; }
    }, c);
    await sleep(8000);
    const res = await page.evaluate(async () => {
      const T = window.__tj, R = T.renderer, gl = R.getContext(), px = new Uint8Array(4), q = T.quality;
      const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const bench = (n = 12) => { window.__cam(); sync(); const ts = [];
        for (let i = 0; i < n; i++) { const t = performance.now(); T.render(); sync(); ts.push(performance.now() - t); }
        ts.sort((a, b) => a - b); return +ts[n >> 1].toFixed(2); };
      const hide = pred => { const l = []; T.scene.traverse(o => { if (o.visible && pred(o)) { o.visible = false; l.push(o); } }); return () => l.forEach(o => o.visible = true); };
      const isTree = o => o.userData?.shadowLayer === 'trees', isBld = o => !!o.geometry?.attributes?.bAttr, isTer = o => T.world.chunks.includes(o);
      const out = {};
      await new Promise(r => requestAnimationFrame(r));
      out.full = bench();
      out.full2 = bench();
      let u;
      T.shadows.configure({ ...q, shadows: false }); out.noShadows = bench(); T.shadows.configure(q);
      T.post.configure({ ...q, ao: false }); out.noAO = bench(); T.post.configure(q);
      T.post.configure({ ...q, bloom: false }); out.noBloom = bench(); T.post.configure(q);
      T.post.configure({ ...q, aa: 'fxaa' }); out.fxaa = bench(); T.post.configure(q);
      for (const m of T.terrainExt.materials.values()) m.uniforms.detOn.value = 0; out.noDetail = bench(); for (const m of T.terrainExt.materials.values()) m.uniforms.detOn.value = 1;
      u = hide(isTree); out.noTrees = bench(); u();
      u = hide(isBld); out.noBuildings = bench(); u();
      u = hide(isTer); out.noTerrain = bench(); u();
      const sz = R.getSize(new T.THREE.Vector2()), pr = R.getPixelRatio();
      T.perf.renderScale = 0.5; out.halfRes = bench(); T.perf.renderScale = 1;
      out.again = bench();
      if (location.search.includes('bld=1')) {
        const B = []; T.scene.traverse(o => { if (isBld(o)) B.push(o); });
        const vis = v => B.filter(o => o.visible && o.userData.variant === v);
        out.bldVisible = ['near', 'small', 'far'].map(v => v + ':' + vis(v).length + '/' + Math.round(vis(v).reduce((s, o) => s + o.geometry.index.count / 3, 0) / 1000) + 'k');
        for (const v of ['near', 'small', 'far']) { u = hide(o => isBld(o) && o.userData.variant === v); out['no_' + v] = bench(); u(); }
        const basic = new T.THREE.MeshBasicMaterial({ color: 0x888888 }), saved = B.map(o => o.material);
        B.forEach(o => o.material = basic); out.bldBasicMat = bench(); B.forEach((o, i) => o.material = saved[i]);
        const tryMat = (name, m) => { B.forEach(o => o.material = m); bench(3); out[name] = bench(); B.forEach((o, i) => o.material = saved[i]); };
        tryMat('bldStdPlain', new T.THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }));
        tryMat('bldLambert', new T.THREE.MeshLambertMaterial({ vertexColors: true }));
        tryMat('bldBasicVC', new T.THREE.MeshBasicMaterial({ vertexColors: true }));
        { const m0 = saved.find(m => m.customProgramCacheKey().endsWith('v2')), mx = m0.clone(); const ob = m0.onBeforeCompile;
          mx.onBeforeCompile = (sh, r) => { ob(sh, r); sh.fragmentShader = sh.fragmentShader.replace('#include <envmap_physical_pars_fragment>', '').replace('#include <lights_fragment_maps>', ''); };
          mx.customProgramCacheKey = () => 'xx-noenv'; tryMat('bldNoEnv', mx); }
        { const m0 = saved.find(m => m.customProgramCacheKey().endsWith('v2')), mx = m0.clone(); const ob = m0.onBeforeCompile;
          mx.onBeforeCompile = (sh, r) => { ob(sh, r); sh.fragmentShader = sh.fragmentShader.replace(/if \(part < 0\.5\) \{/, 'if (part < 0.5 && detail > 0.0) {'); };
          mx.customProgramCacheKey = () => 'xx-branch'; tryMat('bldBranch', mx); }
        B.forEach(o => o.castShadow = false); T.shadows.scan(); out.bldNoCast = bench(); B.forEach(o => o.castShadow = true); T.shadows.scan();
        T.perf.renderScale = 0.5; u = hide(isBld); out.halfResNoBld = bench(); u(); T.perf.renderScale = 1;
      }
      return out;
    });
    console.log(Q, cn, JSON.stringify(res));
    await page.screenshot({ path: `${process.env.TJ_OUT || '.'}/bench_${Q}_${cn}.png` });
  }
} catch (e) { console.log('fatal', e); }
await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
