// Fixed-camera screenshots of the ground between buildings (groundmask.js A/B): waits until the building tiles / cells, the
// terrain and the photo rings around each camera have settled, then saves <outDir>/<tag>_<view>.png.
// node tests/_ground_shots.mjs <outDir> <tag> [q=medium] [views=marienplatz,maxvorstadt,ibkaltstadt] [extra url params]
// view = [lat, lon, metres above the terrain, heading deg, pitch deg]. A/B: extra 'gm=0' switches the ground mask off.
import puppeteer from 'puppeteer-core';
const [OUT = '.', TAG = 'shot', Q = 'medium', VIEWS = 'marienplatz,maxvorstadt,ibkaltstadt', EXTRA = ''] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ALL = {
  marienplatz: [48.1372, 11.5745, 90, 110, -30],     // Kaufingerstraße -> Marienplatz, looking down the pedestrian zone
  marienlow: [48.1356, 11.5790, 55, 305, -12],       // low over the Tal towards the Rathaus
  maxvorstadt: [48.1462, 11.5640, 170, 20, -32],     // Maxvorstadt perimeter blocks with courtyards
  maxdown: [48.1475, 11.5660, 140, 0, -60],          // steeply down onto Maxvorstadt streets / courtyards
  ibkaltstadt: [47.2700, 11.3935, 110, 175, -32],    // Innsbruck old town (Herzog-Friedrich-Straße, Goldenes Dachl)
  ibkdown: [47.2682, 11.3930, 120, 160, -60],
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 600000,
  userDataDir: (await import('node:os')).tmpdir() + '/tiroljet-ground-shots',
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 } });
try {
  const page = await browser.newPage();
  for (const pg of await browser.pages()) if (pg !== page) await pg.close();
  await page.bringToFront();
  await page.setCacheEnabled(false);
  page.on('pageerror', e => console.log('pageerror', String(e.stack || e).split('\n').slice(0, 4).join(' | ')));
  page.on('console', m => { if ((m.type() === 'error' || m.type() === 'warning') && !/Failed to load resource/.test(m.text())) console.log('console.' + m.type(), m.text().slice(0, 300)); });
  await page.goto(`http://127.0.0.1:${process.env.PORT || 8766}/?q=${Q}&hud=0&noautopause${EXTRA ? '&' + EXTRA : ''}`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  await page.click('#btnFree');
  await sleep(1500);
  await page.evaluate(() => { const T = window.__tj; T.game.paused = true; document.getElementById('menu').style.display = 'none';
    T.photo = { active: true, updateCamera: () => window.__shotCam?.() }; });
  for (const name of VIEWS.split(',')) {
    const c = ALL[name]; if (!c) { console.log('no view', name); continue; }
    await page.evaluate(c => {
      const T = window.__tj, [lat, lon, agl, hdg, pitch] = c, p = T.world.ll2world(lat, lon), D = Math.PI / 180, y = T.world.heightAt(p.x, p.z) + agl;
      window.__shotCam = () => { T.camera.position.set(p.x, y, p.z); T.camera.rotation.set(pitch * D, -hdg * D, 0, 'YXZ'); T.camera.updateMatrixWorld(); };
    }, c);
    const t0 = Date.now();
    for (let calm = 0; Date.now() - t0 < 120000 && calm < 4;) {
      await sleep(1000);
      const busy = await page.evaluate(() => { const T = window.__tj, R = T.buildings?.region, P = T.photostream, G = T.groundmask;
        const ps = P && P.rings.some(r => r.kind === 'photo' && r.ready < r.n * r.n * 0.7);
        return !!R?.job || R?.list?.some(t => t.state === 1 || t.state === 2) || !!T.world.streamBusy?.() || ps || !!G?.busy?.(); });
      calm = busy ? 0 : calm + 1;
    }
    await sleep(2500);
    await page.screenshot({ path: `${OUT}/${TAG}_${name}.png` });
    const st = await page.evaluate(() => JSON.stringify(window.__tj.groundmask?.stats || null));
    console.log(TAG, name, Math.round((Date.now() - t0) / 1000) + ' s', st);
  }
} catch (e) { console.log('fatal', e); }
await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
