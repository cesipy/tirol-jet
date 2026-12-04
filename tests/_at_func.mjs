// airtraffic functional checks (q=low): go-around when the player sits on the runway, collision = crash, quality caps
import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'], defaultViewport: { width: 1024, height: 640 } });
const errors = [];
const ok = (n, c, d = '') => console.log(`${c ? '✔' : '✖'} ${n} ${d}`);
try {
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(String(e).slice(0, 300)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text().slice(0, 300)); });
  await page.goto('http://127.0.0.1:8766/?q=low', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.airtraffic && window.__tj.deferredReady, { timeout: 120000, polling: 250 });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let st = await page.evaluate(() => ({ n: __tj.airtraffic.flights.length, act: __tj.airtraffic.flights.filter(f => f.kind !== 'park').length, cast: __tj.scene.getObjectByName('airtrafficNear').castShadow, targets: __tj.targets.length }));
  ok('low: <= 2 active, no shadow casting', st.act <= 2 && !st.cast, JSON.stringify(st));
  await page.click('#btnFree'); await sleep(500);
  // player parked on the runway; arrival on 3 km final
  await page.evaluate(() => {
    const T = __tj, R = T.world.RUNWAY, p = T.plane, A = T.airtraffic;
    const m = R.a.clone().lerp(R.b, 0.5); p.pos.set(m.x, R.elev + 3, m.z); p.vel.set(0, 0, 0); p.onGround = true; p.throttle = 0;
    for (const f of A.flights.filter(f => f.kind === 'arr')) A.flights.splice(A.flights.indexOf(f), 1);
    window.__f = A.spawnArrival({ remain: 3600 });
  });
  await sleep(4000);
  st = await page.evaluate(() => ({ kind: __f.kind, phase: __f.plan[__f.k]?.name, cap: __tj.radioCaption?.text, alive: __tj.plane.alive, inTargets: __tj.targets.some(t => t === __f) }));
  ok('go-around with the player on the runway', st.kind === 'ga' && st.phase === 'ga', JSON.stringify(st));
  // collision: put the player into a parked airliner
  await page.evaluate(() => { const T = __tj, f = T.airtraffic.flights.find(f => f.kind === 'park'); T.plane.pos.set(f.pos.x, f.pos.y + 3.5, f.pos.z); });
  await sleep(500);
  st = await page.evaluate(() => ({ alive: __tj.plane.alive, msg: document.getElementById('msg').textContent }));
  ok('collision with an airliner = crash', !st.alive && /Collision/.test(st.msg), JSON.stringify(st));
  ok('never in ctx.targets', !(await page.evaluate(() => __tj.targets.some(t => __tj.airtraffic.flights.some(f => f === t || f.pos === t.pos)))));
  await page.evaluate(() => __tj.perf.setQuality('high', { msg: false }));
  await sleep(300);
  ok('high: shadows on', await page.evaluate(() => __tj.scene.getObjectByName('airtrafficNear').castShadow));
} finally {
  console.log('errors', errors.length ? errors.join('\n') : 'none');
  await browser.close();
}
