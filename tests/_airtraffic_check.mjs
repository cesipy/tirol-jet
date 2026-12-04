// Headless check of airtraffic.js: no errors, terrain clearance, a full arrival / departure cycle (accelerated), screenshots.
// node tests/_airtraffic_check.mjs [outDir] [quality]
import puppeteer from 'puppeteer-core';
const OUT = process.argv[2] || '.', QL = process.argv[3] || 'medium';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'], defaultViewport: { width: 1280, height: 800 } });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).slice(0, 400)));
  page.on('console', async m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) { let t = m.text(); try { t += ' ' + (await Promise.all(m.args().map(a => a.evaluate(v => v?.stack || String(v))))).join(' '); } catch {} errors.push('console: ' + t.slice(0, 900)); console.log('ERR', t.slice(0, 900)); } if (m.type() === 'warning') console.log('warn', m.text().slice(0, 200)); });
  await page.goto(`http://127.0.0.1:8766/?q=${QL}&hud=0&tod=mid`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.airtraffic, { timeout: 60000, polling: 250 });
  await page.waitForFunction(() => window.__tj.deferredReady, { timeout: 120000, polling: 500 });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  console.log('clearance', JSON.stringify(await page.evaluate(() => __tj.airtraffic.minClearance())));
  console.log('stats0', JSON.stringify(await page.evaluate(() => __tj.airtraffic.stats())));
  await page.click('#btnFree');   // in game (bombs.js particles = tyre smoke only run in a game); player jet far away
  await sleep(500);
  await page.evaluate(() => { const p = __tj.plane; p.pos.set(-15000, 2600, -6000); __tj.hudHidden = true; document.body.classList.add('hud-off'); });
  // camera hook (after the modules: in the render wrapper)
  await page.evaluate(() => {
    const T = window.__tj;
    T.__cam = null;
    const r = T.render; T.render = () => { if (T.__cam) { T.__cam(T.camera); T.camera.updateMatrixWorld(); } r(); };
    T.airtraffic.cam = c => T.__cam?.(c);   // also before airtraffic renders (LOD, light facing)
  });
  const sky = async i => page.evaluate(async i => { const s = await import('/src/sky.js'); s.setTimeOfDay(i, 0); }, i);
  // --- 1: arrival on short final, chase camera beside the runway threshold
  const shotFinal = async (name, remain, cam) => {
    await page.evaluate((remain) => {
      const A = __tj.airtraffic;
      for (const f of A.flights.filter(f => f.kind === 'arr' || f.kind === 'ga')) { const i = A.flights.indexOf(f); A.flights.splice(i, 1); if (A.stands[f.stand] === f) A.stands[f.stand] = null; }
      window.__arr = A.spawnArrival({ remain });
    }, remain);
    await page.evaluate((cam) => {
      const T = __tj, f = window.__arr;
      T.__cam = c => {
        const p = f.pos, h = f.hdg, fx = Math.sin(h), fz = -Math.cos(h);
        if (cam === 'chase') { c.position.set(p.x - fx * 70 + fz * 25, p.y + 12, p.z - fz * 70 - fx * 25); c.lookAt(p.x + fx * 30, p.y + 2, p.z + fz * 30); }
        else if (cam === 'side') { c.position.set(p.x + fz * 90 + fx * 40, p.y + 4, p.z - fx * 90 + fz * 40); c.lookAt(p.x, p.y + 3, p.z); }
        else { const R = T.world.RUNWAY; c.position.set(R.b.x - 150, R.elev + 6, R.b.z + 90); c.lookAt(p.x, p.y + 3, p.z); }
      };
    }, cam);
  };
  await sky(2);
  await shotFinal('final', 1500, 'chase');
  await sleep(2500);
  console.log('arr', JSON.stringify(await page.evaluate(() => { const f = __arr; return { phase: f.plan[f.k]?.name, v: f.v, gear: f.gear, flaps: f.flaps, pitch: f.pitch * 57.3, agl: f.pos.y - __tj.world.RUNWAY.elev }; })));
  await page.screenshot({ path: `${OUT}/at_final_chase.png` });
  await page.evaluate(() => { const T = __tj, f = window.__arr; const R = T.world.RUNWAY; const d = R.b.clone().sub(R.a).setY(0).normalize(), n = { x: -d.z, z: d.x }, s = R.length - 520, t = 45; T.__cam = c => { c.position.set(R.a.x + d.x * s + n.x * t, R.elev + 5, R.a.z + d.z * s + n.z * t); c.lookAt(f.pos.x, f.pos.y + 3, f.pos.z); }; });
  await page.waitForFunction(() => __arr.plan[__arr.k]?.name === 'roll', { timeout: 60000, polling: 100 });
  await sleep(700);
  console.log('arr2', JSON.stringify(await page.evaluate(() => { const f = __arr; const R = __tj.world.RUNWAY, c = __tj.camera.position; return { phase: f.plan[f.k]?.name, v: f.v, rev: f.rev, pitch: f.pitch * 57.3, agl: f.pos.y - R.elev, pos: f.pos.toArray().map(Math.round), cam: c.toArray().map(Math.round), b: R.b.toArray().map(Math.round) }; })));
  await page.screenshot({ path: `${OUT}/at_touchdown.png` });
  // --- 2: night final
  await sky(1);
  await shotFinal('night', 2500, 'chase');
  await sleep(3000);
  await page.screenshot({ path: `${OUT}/at_final_night.png` });
  await page.evaluate(() => { const T = __tj, f = window.__arr; const R = T.world.RUNWAY; const d = R.b.clone().sub(R.a).setY(0).normalize(), n = { x: -d.z, z: d.x }, s = R.length - 150, t = 60; T.__cam = c => { c.position.set(R.a.x + d.x * s + n.x * t, R.elev + 4, R.a.z + d.z * s + n.z * t); c.lookAt(f.pos.x, f.pos.y + 3, f.pos.z); }; });
  await page.waitForFunction(() => __tj.airtraffic.flights.includes(__arr) && __arr.plan[__arr.k]?.name === 'app' && __arr.plan[0].path.len - __arr.s < 1300, { timeout: 60000, polling: 100 });
  await page.screenshot({ path: `${OUT}/at_final_night_ground.png` });
  // --- 3: taxi on the apron (fast-forward the landing until it taxis)
  await sky(2);
  await page.evaluate(() => { __tj.airtraffic.timeScale = 8; });
  await page.waitForFunction(() => { const f = __arr; return f.kind === 'park' || (f.plan[f.k]?.name === 'taxi' && f.s > 700); }, { timeout: 120000, polling: 200 });
  await page.evaluate(() => { __tj.airtraffic.timeScale = 1; const T = __tj, f = window.__arr;
    T.__cam = c => { const p = f.pos, h = f.hdg, fx = Math.sin(h), fz = -Math.cos(h); c.position.set(p.x + fx * 60 - fz * 45, p.y + 14, p.z + fz * 60 + fx * 45); c.lookAt(p.x, p.y + 3, p.z); }; });
  await sleep(2500);
  console.log('taxi', JSON.stringify(await page.evaluate(() => { const f = __arr; return { phase: f.plan?.[f.k]?.name, v: f.v, hdg: f.hdg * 57.3, kind: f.kind }; })));
  await page.screenshot({ path: `${OUT}/at_taxi.png` });
  // apron overview
  await page.evaluate(() => { const T = __tj, A = T.airtraffic; const p = A.stands.find(Boolean)?.pos || __arr.pos; T.__cam = c => { c.position.set(p.x - 150, p.y + 60, p.z - 170); c.lookAt(p.x + 60, p.y, p.z + 10); }; });
  await sleep(1500);
  await page.screenshot({ path: `${OUT}/at_apron.png` });
  // --- 4: departure: fast-forward a parked aircraft through push, taxi, take-off
  const dep = await page.evaluate(() => { const A = __tj.airtraffic; const p = A.flights.find(f => f.kind === 'park' && f !== __arr); window.__dep = A.startDeparture(p, 26); A.timeScale = 6; return !!window.__dep; });
  if (dep) {
    for (let k = 0; k < 240; k++) {
      if (await page.evaluate(() => { const f = __dep; return !__tj.airtraffic.flights.includes(f) || (f.plan[f.k]?.name === 'tko' && f.s > f.plan[f.k].path.sLof - 400); })) break;
      await sleep(1000);
      if (k % 10 === 9) console.log('dep wait', JSON.stringify(await page.evaluate(() => __tj.airtraffic.stats().flights.map(f => `${f.call}/${f.kind}/${f.phase}/${f.v}${f.rwy ? '/RWY' : ''}`))));
    }
    await page.evaluate(() => { __tj.airtraffic.timeScale = 1; const T = __tj, f = window.__dep;
      T.__cam = c => { const p = f.pos, h = f.hdg, fx = Math.sin(h), fz = -Math.cos(h); c.position.set(p.x - fx * 30 + fz * 80, p.y + 6, p.z - fz * 30 - fx * 80); c.lookAt(p.x, p.y + 3, p.z); }; });
    await sleep(5500);
    console.log('dep', JSON.stringify(await page.evaluate(() => { const f = __dep; return { phase: f.plan[f.k]?.name, v: f.v, pitch: f.pitch * 57.3, gear: f.gear, agl: f.pos.y - __tj.world.RUNWAY.elev }; })));
    await page.screenshot({ path: `${OUT}/at_takeoff.png` });
  }
  console.log('stats1', JSON.stringify(await page.evaluate(() => __tj.airtraffic.stats())));
  // --- perf: draw calls with / without the module's meshes
  await page.evaluate(() => { const T = __tj; T.__cam = c => { const R = T.world.RUNWAY; c.position.set(R.b.x + 400, R.elev + 120, R.b.z + 600); c.lookAt(R.a.x, R.elev, R.a.z); }; });
  await sleep(1500);
  const perf = await page.evaluate(async () => {
    const T = __tj, r = T.renderer, names = ['airtrafficNear', 'airtrafficFar', 'airtrafficLights'];
    const objs = names.map(n => T.scene.getObjectByName(n));
    const measure = async () => {
      let calls = 0, tris = 0, n = 0, ms = 0;
      for (let k = 0; k < 40; k++) { await new Promise(res => requestAnimationFrame(res)); calls += r.info.render.calls; tris += r.info.render.triangles; n++; }
      const m = T.perf.modAvg?.(); return { calls: calls / n, tris: Math.round(tris / n), mod: m?.airtraffic };
    };
    const on = await measure();
    objs.forEach(o => (o.visible = false));
    const off = await measure();
    objs.forEach(o => (o.visible = true));
    return { on, off, counts: objs.map(o => o.count ?? o.geometry.drawRange.count) };
  });
  console.log('perf', JSON.stringify(perf));
} finally {
  console.log('errors', errors.length ? errors.join('\n') : 'none');
  await browser.close();
}
