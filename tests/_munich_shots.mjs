// Fixed-camera screenshots over Munich (buildings A/B): waits until the Bavarian building tiles / cells around each
// camera are built, then saves <outDir>/<tag>_<view>.png and prints the resident building triangles per view.
// node tests/_munich_shots.mjs <outDir> <tag> [q=medium] [views=marienplatz,maxvorstadt,overview] [extra url params]
// view = [lat, lon, metres above the terrain, heading deg, pitch deg]
import puppeteer from 'puppeteer-core';
const [OUT = '.', TAG = 'shot', Q = 'medium', VIEWS = 'marienplatz,maxvorstadt,overview', EXTRA = ''] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ALL = {
  marienplatz: [48.1356, 11.5790, 55, 305, -6],     // low over the Marienplatz / Tal: Altes + Neues Rathaus, Frauenkirche
  maxvorstadt: [48.1462, 11.5640, 170, 20, -32],    // Maxvorstadt perimeter blocks with courtyards
  overview: [48.1200, 11.5760, 900, 350, -22],       // higher overview over the centre
  schwabing: [48.1560, 11.5780, 180, 330, -30],
  courtyard: [48.1462, 11.5790, 110, 35, -38],      // Bayerische Staatsbibliothek (Ludwigstrasse): LoD2 courtyard, hipped roof
  olympiapark: [48.1680, 11.5440, 260, 20, -24],    // Olympiastadion / Olympiaturm / BMW Vierzylinder
  edge: [48.0640, 11.6620, 320, 10, -26],           // Ottobrunn (OSM) -> Neuperlach (LoD2): coverage seam at UTM N 5328 km
  overview1500: [48.1050, 11.5760, 1500, 355, -24], // high overview over the city, ~1,500 m above the terrain
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 600000,
  userDataDir: (await import('node:os')).tmpdir() + '/tiroljet-munich-shots',
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 } });
try {
  const page = await browser.newPage();
  for (const pg of await browser.pages()) if (pg !== page) await pg.close();
  await page.bringToFront();
  await page.setCacheEnabled(false);
  page.on('pageerror', e => console.log('pageerror', String(e.stack || e).split('\n').slice(0, 4).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) console.log('console.error', m.text().slice(0, 300)); });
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
    for (let calm = 0; Date.now() - t0 < 90000 && calm < 4;) {
      await sleep(1000);
      const busy = await page.evaluate(() => { const T = window.__tj, R = T.buildings?.region;
        return !!R?.job || R?.list?.some(t => t.state === 1 || t.state === 2) || !!T.world.streamBusy?.(); });
      calm = busy ? 0 : calm + 1;
    }
    await sleep(2500);
    await page.screenshot({ path: `${OUT}/${TAG}_${name}.png` });
    const st = await page.evaluate(() => { const T = window.__tj, S = T.buildings?.region?.stats; if (!S) return null;
      const by = {}; T.scene.traverse(o => { if (!o.geometry?.attributes?.bAttr) return; const k = o.userData.variant + (o.userData.fine ? 'F' : '') + (o.visible ? '+' : '');
        by[k] = (by[k] || 0) + Math.round(o.geometry.index.count / 3000); });   // k tris per variant (F = fine LoD2 cell, + = visible)
      return { tris: S.tris, furnTris: S.furnTris, resident: S.resident, kTris: by }; });
    console.log(TAG, name, Math.round((Date.now() - t0) / 1000) + ' s', JSON.stringify(st));
    if (name === 'courtyard') console.log('  collisions', await page.evaluate(() => {   // courtyard centre free, wing roof solid
      const T = window.__tj, B = T.buildings, w = T.world, P = (a, b) => w.ll2world(a, b);
      const c = P(48.147668, 11.580747), wing = P(48.14705, 11.58075), g = w.heightAt(c.x, c.z);
      const hit = (p, y) => B.regionHit(p.x, y, p.z);
      return JSON.stringify({ topCourtyard: B.topAt(c.x, c.z), courtyardHit5m: hit(c, g + 5), topWing: +(B.topAt(wing.x, wing.z) - g).toFixed(1), wingHit5m: hit(wing, g + 5) });
    }));
  }
} catch (e) { console.log('fatal', e); }
await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
