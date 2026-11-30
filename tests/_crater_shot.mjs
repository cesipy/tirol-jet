import puppeteer from 'puppeteer-core';
const OUT = process.argv[2] || '.', Q = process.argv[3] || '';
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'], defaultViewport: { width: 1280, height: 800 } });
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('pageerror', String(e).slice(0, 300)));
  page.on('console', m => { if (m.type() === 'error') console.log('console', m.text().slice(0, 300)); });
  await page.goto('http://127.0.0.1:8766/?autobomb&bombcam&bombfast=3&hud=0&q=high&tod=mid' + Q, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.bombs, { timeout: 120000, polling: 250 });
  await page.click('#btnFree');
  await new Promise(r => setTimeout(r, 40000));
  const views = [[150, 80, 170], [25, 10, 30], [40, 22, -45]];
  for (let v = 0; v < views.length; v++) {
    await page.evaluate(([ox, oy, oz]) => {
      const T = window.__tj, c = T.bombs.craters.find(c => c.used), y = T.bombs.triHeight(c.x, c.z);
      T.__camHook = () => { const cam = T.camera; cam.position.set(c.x + ox, y + oy, c.z + oz); cam.lookAt(c.x, y - 2, c.z); cam.updateMatrixWorld(); };
      if (!T.__hooked) { T.__hooked = 1; const r = T.render; T.render = () => { T.__camHook(); r(); }; }
    }, views[v]);
    await new Promise(r => setTimeout(r, 1500));
    await page.screenshot({ path: `${OUT}/crater_v${v}.png` });
  }
  console.log(await page.evaluate(() => __tj.bombs.craters.filter(c => c.used).length), 'craters');
} finally { await browser.close(); }
