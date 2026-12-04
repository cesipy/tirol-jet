// Per-pass breakdown of one frame (headless Chrome, GPU): calls / triangles / synced ms per renderer.render() call and per
// full-screen pass, plus the biggest visible meshes by triangles. node tests/_gfx_passes.mjs <q> [extra url params]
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
  await page.goto(`http://127.0.0.1:8766/?q=${Q}&hud=0${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  await page.click('#btnFree');
  await page.evaluate(() => {
    const T = window.__tj, p = T.plane, w = T.world.ll2world(47.268, 11.40), hdg = 75;
    T.quality.dynamicRes = false; T.quality.fpsCap = 0; T.perf.dyn.scale = 1; T.perf.renderScale = 1;
    window.__hold = () => { p.pos.set(w.x, T.world.heightAt(w.x, w.z) + 170, w.z);
      p.q.setFromEuler(new T.THREE.Euler(0, -hdg * Math.PI / 180, 0)); p.fwd.set(Math.sin(hdg * Math.PI / 180), 0, -Math.cos(hdg * Math.PI / 180));
      p.vel.copy(p.fwd).multiplyScalar(0.01); p.onGround = false; p.gear = false; p.rates.set(0, 0, 0); };
    const r0 = T.render; T.render = () => { window.__hold(); r0(); };
  });
  await sleep(8000);
  const out = await page.evaluate(async () => {
    const T = window.__tj, R = T.renderer, gl = R.getContext(), info = R.info.render, px = new Uint8Array(4);
    const sync = () => { const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); };
    const rows = [];
    const orig = R.render.bind(R);
    let label = '';
    R.render = (scene, cam) => {
      sync(); const c0 = info.calls, t0 = info.triangles, s = performance.now();
      orig(scene, cam); sync();
      const rt = R.getRenderTarget();
      const name = scene.isScene && scene.children.length === 1 && scene.children[0].material?.isShaderMaterial ? 'quad' : (scene === T.scene ? 'MAIN' : 'scene(' + scene.children.length + ')');
      rows.push([name + ' ' + (cam.isOrthographicCamera ? 'ortho' : 'persp') + ' rt=' + (rt ? rt.width + 'x' + rt.height : 'screen'), info.calls - c0, info.triangles - t0, +(performance.now() - s).toFixed(2)]);
    };
    // FullScreenQuad renders go through renderer.render too
    await new Promise(r => requestAnimationFrame(r));
    for (let k = 0; k < 3; k++) { rows.length = 0; await new Promise(r => requestAnimationFrame(r)); }
    R.render = orig;
    // biggest visible meshes
    const big = [];
    const frustum = new T.THREE.Frustum().setFromProjectionMatrix(new T.THREE.Matrix4().multiplyMatrices(T.camera.projectionMatrix, T.camera.matrixWorldInverse));
    T.scene.traverseVisible(o => {
      if (!o.isMesh || !o.geometry) return;
      const g = o.geometry, n = (g.index ? Math.min(g.index.count, g.drawRange.count) : Math.min(g.attributes.position.count, g.drawRange.count)) / 3;
      const inst = o.isInstancedMesh ? o.count : g.isInstancedBufferGeometry ? g.instanceCount : 1;
      let vis = true; if (o.frustumCulled) { if (!g.boundingSphere) g.computeBoundingSphere(); vis = frustum.intersectsObject(o); }
      if (vis) big.push([o.name || o.parent?.name || o.material?.type, Math.round(n * inst), o.castShadow ? 'cast' : '', o.material?.type]);
    });
    big.sort((a, b) => b[1] - a[1]);
    const agg = {}; for (const b of big) { const k = b[0] + '|' + b[3]; agg[k] = (agg[k] || 0) + b[1]; }
    return { rows, top: Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, 18), lod: T.world.lodStats };
  });
  for (const r of out.rows) console.log(r.join('\t'));
  console.log('--- visible meshes (tris, aggregated by name|material)'); for (const t of out.top) console.log(t.join('\t'));
  console.log('terrain LOD', out.lod);
} catch (e) { console.log('fatal', e); }
await browser.close();
