// GPU cost attribution (headless Chrome, GPU): from a fixed low camera over the Inn valley, renders the full frame
// (ctx.render) N times back-to-back with a sync and reports ms/frame, then the same with one feature switched off.
// node tests/_gfx_bench.mjs <q> [extra url params]
// env: TJ_CAMS=valley,absam,munich (default valley,absam; munich waits for the Bavarian building / terrain streaming and
//      reports the building job's per-frame ms while it streams: regMs max / frames > 6 ms), TJ_PORT (default 8766)
// extra 'ab=1': dynamic-resolution A/B at renderScale 0.5 (scene-target scissor on / off: clear + MSAA resolve)
// extra 'bld=1': building breakdown (variants incl. 'furn' = chimneys / rooftop units, materials, shadow casting)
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
  await page.goto(`http://127.0.0.1:${process.env.TJ_PORT || 8766}/?q=${Q}&hud=0${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  await page.click('#btnFree');
  const ALL = { valley: [47.27, 11.42, 170, 70, -4], absam: [47.285, 11.49, 760, 20, -14], munich: [48.1374, 11.5755, 260, 200, -12] };
  const CAMS = Object.fromEntries((process.env.TJ_CAMS || 'valley,absam').split(',').map(k => [k, ALL[k]]));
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
    if (cn === 'munich') {   // far from the start: wait until the building / terrain streaming has settled
      await page.evaluate(() => { const R = window.__tj.buildings?.region, S = window.__regMs = { max: 0, over3: 0, over6: 0, n: 0 }; if (R) R.stats.stepMax = 0;
        const f = () => { const ms = R?.stats.ms || 0; S.max = Math.max(S.max, ms); if (ms > 6) S.over6++; if (ms > 3) S.over3++; S.n++; if (!S.stop) requestAnimationFrame(f); }; f(); });
      for (let i = 0, calm = 0; i < 120 && calm < 4; i++) {
        await sleep(1000);
        const busy = await page.evaluate(() => { const R = window.__tj.buildings?.region; return !!R?.job || R?.list?.some(t => t.state === 1 || t.state === 2); });
        calm = busy ? 0 : calm + 1;
      }
      await sleep(3000);
      console.log(Q, cn, 'regMs', await page.evaluate(() => { const S = window.__regMs; S.stop = true; const R = window.__tj.buildings?.region; return JSON.stringify({ max: +S.max.toFixed(1), over3: S.over3, over6: S.over6, frames: S.n, stepMax: +(R?.stats.stepMax || 0).toFixed(1), stepKind: R?.stats.stepKind }); }));
    }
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
      { // sky A/B: after the opaque geometry with depth test (current) vs first, full screen, no depth test (old)
        let sky = null; T.scene.traverse(o => { if (o.isMesh && o.material?.uniforms?.wxFog && o.geometry?.parameters?.radius >= 1e4) sky = o; });
        if (sky) { const ro = sky.renderOrder;
          for (let k = 0; k < 2; k++) {
            sky.renderOrder = -10; sky.material.depthTest = false; bench(3); out.skyFirst = Math.min(out.skyFirst ?? 1e9, bench(24));
            sky.renderOrder = ro; sky.material.depthTest = true; bench(3); out.skyLast = Math.min(out.skyLast ?? 1e9, bench(24)); } }
      }
      if (location.search.includes('ab=1')) {   // dynamic resolution at 0.5: scissor A/B
        const P = T.post, set = sc => { P.opt.scissor = sc; P.applyScale(P.scale, true); };
        T.perf.renderScale = 0.5;
        for (let k = 0; k < 2; k++) for (const [n, sc] of [['rs05', true], ['rs05_noScissor', false]]) {
          set(sc); bench(4); const v = bench(24); out[n] = Math.min(out[n] ?? 1e9, v); }
        set(true); T.perf.renderScale = 1;
        out.msaa = P.sceneRT.samples;
      }
      if (location.search.includes('bld=1')) {
        const B = []; T.scene.traverse(o => { if (isBld(o)) B.push(o); });
        const vis = v => B.filter(o => o.visible && o.userData.variant === v);
        out.bldVisible = ['near', 'mid', 'small', 'far', 'furn'].map(v => v + ':' + vis(v).length + '/' + Math.round(vis(v).reduce((s, o) => s + o.geometry.index.count / 3, 0) / 1000) + 'k');
        out.bldTris = T.buildings?.region?.stats && { tris: T.buildings.region.stats.tris, furnTris: T.buildings.region.stats.furnTris };
        for (const v of ['near', 'mid', 'small', 'far', 'furn']) { u = hide(o => isBld(o) && o.userData.variant === v); out['no_' + v] = bench(); u(); }
        const basic = new T.THREE.MeshBasicMaterial({ color: 0x888888 }), saved = B.map(o => o.material);
        B.forEach(o => o.material = basic); out.bldBasicMat = bench(); B.forEach((o, i) => o.material = saved[i]);
        const tryMat = (name, m) => { B.forEach(o => o.material = m); bench(3); out[name] = bench(); B.forEach((o, i) => o.material = saved[i]); };
        tryMat('bldStdPlain', new T.THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }));
        tryMat('bldLambert', new T.THREE.MeshLambertMaterial({ vertexColors: true }));
        tryMat('bldBasicVC', new T.THREE.MeshBasicMaterial({ vertexColors: true }));
        const bldMat = () => saved.find(m => /^tirol-buildings-v\d+$/.test(m.customProgramCacheKey()));
        { const m0 = bldMat(), mx = m0.clone(); const ob = m0.onBeforeCompile;
          mx.onBeforeCompile = (sh, r) => { ob(sh, r); sh.fragmentShader = sh.fragmentShader.replace('#include <envmap_physical_pars_fragment>', '').replace('#include <lights_fragment_maps>', ''); };
          mx.customProgramCacheKey = () => 'xx-noenv'; tryMat('bldNoEnv', mx); }
        { const m0 = bldMat(), mx = m0.clone(); const ob = m0.onBeforeCompile;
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
