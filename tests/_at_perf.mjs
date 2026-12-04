import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'], defaultViewport: { width: 1280, height: 800 } });
try {
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:8766/?q=high', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.airtraffic && window.__tj.deferredReady, { timeout: 120000, polling: 250 });
  await page.click('#btnFree'); await new Promise(r => setTimeout(r, 1500));
  console.log(await page.evaluate(async () => {
    const T = __tj, m = await import('/src/airtraffic.js'), R = T.world.RUNWAY;
    T.airtraffic.spawnArrival({ remain: 2000 });
    // camera over the apron (all aircraft near)
    T.airtraffic.cam = c => { c.position.set(R.b.x - 300, R.elev + 80, R.b.z + 500); c.lookAt(R.b.x - 800, R.elev, R.b.z + 250); };
    await new Promise(r => setTimeout(r, 1000));
    const n = 2000, t0 = performance.now(); for (let i = 0; i < n; i++) m.update(1 / 60, i / 60); const ms = (performance.now() - t0) / n;
    const r = T.renderer, objs = ['airtrafficNear', 'airtrafficFar', 'airtrafficLights'].map(k => T.scene.getObjectByName(k));
    const meas = async () => { let c = 0, tr = 0, dt = 0, last = performance.now(); for (let k = 0; k < 60; k++) { await new Promise(res => requestAnimationFrame(res)); c += r.info.render.calls; tr += r.info.render.triangles; const now = performance.now(); dt += now - last; last = now; } return { calls: c / 60, tris: Math.round(tr / 60), frame: +(dt / 60).toFixed(2) }; };
    const on = await meas(); objs.forEach(o => (o.visible = false)); const off = await meas(); objs.forEach(o => (o.visible = true));
    return JSON.stringify({ cpuMsPerUpdate: +ms.toFixed(4), on, off, counts: objs.map(o => o.count ?? o.geometry.drawRange.count), active: T.airtraffic.flights.length, nearTris: objs[0].geometry.index.count / 3, farTris: objs[1].geometry.index.count / 3 });
  }));
} finally { await browser.close(); }
