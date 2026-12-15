// How fast do the streamed photo rings fill in low, fast flight? Bavaria (DOP) vs Tyrol (basemap.at).
//   [PORT=8766] node tests/_photo_stream_measure.mjs [routes=bavaria,tirol] [q=medium] [speed m/s=250] [seconds=40] [extra url params]
// Per route: the jet is held level at 300 m above the terrain on a fixed heading (state set every 0.25 s); once a second
// the share of ready slots per photo ring is read. Prints the mean share over the run (after 8 s settling) per ring, tiles/s
// and failures. HTTP cache off (first-visit behaviour).
import puppeteer from 'puppeteer-core';
const [ROUTES = 'bavaria,tirol', Q = 'medium', SPEED = '250', SECS = '40', EXTRA = ''] = process.argv.slice(2);
const ALL = {   // [lat, lon, heading deg]
  bavaria: [47.76, 11.56, 5],      // Bad Tölz -> north towards Munich
  munich: [48.06, 11.57, 0],       // into the city from the south
  tirol: [47.265, 11.25, 78],      // Zirl -> east along the Inn valley over Innsbruck
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', protocolTimeout: 600000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'], defaultViewport: { width: 1280, height: 720 } });
try {
  for (const name of ROUTES.split(',')) {
    const R = ALL[name]; if (!R) { console.log('unknown route', name); continue; }
    const page = await browser.newPage();
    await page.setCacheEnabled(false);
    page.on('pageerror', e => console.log('pageerror', String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
    await page.evaluateOnNewDocument(() => localStorage.setItem('tiroljet_tutorial_done', '1'));
    await page.goto(`http://127.0.0.1:${process.env.PORT || 8766}/?q=${Q}&noautopause${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
    await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.ui && window.__tj.photostream, { timeout: 120000, polling: 250 });
    await page.click('#btnFree');
    await sleep(1500);
    await page.evaluate(([lat, lon, hdg], speed) => {
      const T = window.__tj, p = T.plane, w = T.world, s = w.ll2world(lat, lon), h = hdg * Math.PI / 180;
      const st = { x: s.x, z: s.z, t0: performance.now() };
      window.__hold = () => {
        const t = (performance.now() - st.t0) / 1000, x = st.x + Math.sin(h) * speed * t, z = st.z - Math.cos(h) * speed * t;
        p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false; p.throttle = 0.8;
        p.pos.set(x, w.heightAt(x, z) + 300, z); p.q.setFromEuler(new T.THREE.Euler(0, -h, 0, 'YXZ'));
        p.vel.set(Math.sin(h) * speed, 0, -Math.cos(h) * speed); p.rates?.set(0, 0, 0);
      };
      window.__holdI = setInterval(window.__hold, 100); window.__hold();
    }, R, +SPEED);
    const rows = [];
    for (let t = 1; t <= +SECS; t++) {
      await sleep(1000);
      rows.push(await page.evaluate(() => { const P = window.__tj.photostream, S = P.stats; return { alive: window.__tj.plane.alive, loaded: S.loaded, failed: S.failed, dop: S.dop,
        rings: P.rings.filter(r => r.kind === 'photo').map(r => { let n = 0; for (let s = 0; s < r.state.length; s++) if (r.state[s] === 3) n++; return [r.z, n / r.state.length]; }) }; }));
    }
    const use = rows.slice(8), zs = rows[0].rings.map(r => r[0]);
    const mean = k => (use.reduce((a, r) => a + r.rings[k][1], 0) / use.length * 100).toFixed(0) + ' %';
    const min = k => (Math.min(...use.map(r => r.rings[k][1])) * 100).toFixed(0) + ' %';
    const last = rows.at(-1), first = rows[7];
    console.log(`${name} (${Q}, ${SPEED} m/s): ` + zs.map((z, k) => `z${z} ready ${mean(k)} (min ${min(k)})`).join(' · ') +
      ` · ${((last.loaded - first.loaded) / use.length).toFixed(1)} tiles/s · failed ${last.failed} · DOP tiles ${last.dop} · alive ${last.alive}`);
    await page.screenshot({ path: `${process.env.QA_OUT || '.'}/stream_${name}_${process.env.TAG || 'run'}.png` });
    await page.close();
  }
} finally { await browser.close(); }
