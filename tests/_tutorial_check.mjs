// Tutorial walk-through in headless Chrome: [URL=http://127.0.0.1:8766/] node tests/_tutorial_check.mjs [outDir]   (needs the game served over http)
// Flies the first steps with real keys, then helps the jet along (altitude / heading set directly) and checks every step ends.
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
const OUT = process.argv[2] || process.env.QA_OUT || '.';
mkdirSync(OUT, { recursive: true });
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'], defaultViewport: { width: 1280, height: 760 } });
let fail = 0;
const ok = (name, c, d = '') => { console.log(`${c ? '✔' : '✖'} ${name}${d ? ' — ' + d : ''}`); if (!c) fail++; };
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  await page.goto((process.env.URL || 'http://127.0.0.1:8766/') + '?tutorial&q=low&noautopause#free', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.tutorial, { timeout: 120000, polling: 250 });
  if (!(await page.evaluate(() => window.__tj.game.mode))) await page.click('#btnFree');
  const step = () => page.evaluate(() => window.__tj.tutorial.step());
  const until = (fn, ms = 60000, arg) => page.waitForFunction(fn, { timeout: ms, polling: 100 }, arg).then(() => true, () => false);
  const shot = n => page.screenshot({ path: `${OUT}/tut-${n}.png` });
  const card = () => page.evaluate(() => document.getElementById('tut').innerText.replace(/\s+/g, ' '));
  ok('tutorial starts at step 1', await until(() => window.__tj.tutorial.step() === 0, 20000), await card());
  await shot('1-throttle');
  await page.keyboard.down('ShiftLeft');
  ok('step 2 after full throttle', await until(() => window.__tj.tutorial.step() === 1, 20000));
  await until(() => window.__tj.plane.speed * 3.6 > 285, 40000);
  await shot('2-rotate'); console.log('  ', await card());
  await page.keyboard.down('KeyS');
  ok('step 3 after lift-off', await until(() => window.__tj.tutorial.step() === 2, 30000));
  await page.keyboard.press('KeyG', { delay: 150 });
  ok('step 4 after gear up', await until(() => window.__tj.tutorial.step() === 3, 20000));
  await page.keyboard.up('KeyS');
  await shot('4-climb'); console.log('  ', await card());
  await page.evaluate(() => { const T = window.__tj; T.plane.pos.y = T.tutorial.state.goal + 300; });
  ok('step 5 after the climb', await until(() => window.__tj.tutorial.step() === 4, 20000));
  await page.keyboard.down('KeyD'); await new Promise(r => setTimeout(r, 900)); await page.keyboard.up('KeyD');
  await page.keyboard.down('KeyS');
  const turned = await until(() => window.__tj.tutorial.step() === 5, 40000);
  await page.keyboard.up('KeyS');
  ok('step 6 after a 90° turn', turned, await card());
  // level the wings (test helper; bankHold: the autopilot would roll back to the bank of the turn), then the missile step: auto-lock on
  // the practice target ahead, X
  await page.evaluate(() => { const T = window.__tj, p = T.plane, h = Math.atan2(p.fwd.x, -p.fwd.z); p.bankHold = NaN; p.q.setFromEuler(new T.THREE.Euler(0, -h, 0, 'YXZ')); p.vel.set(Math.sin(h) * 200, 0, -Math.cos(h) * 200); p.pos.y += 400; T.tutorial.target.g.position.y = p.pos.y + 40; });
  await new Promise(r => setTimeout(r, 300));
  const tg = await page.evaluate(() => { const T = window.__tj, t = T.tutorial.target; return { on: t.on, inTargets: T.targets.includes(t.target), d: Math.round(t.g.position.distanceTo(T.plane.pos)) }; });
  ok('practice target placed ahead', tg.on && tg.inTargets && tg.d > 1500 && tg.d < 4500, JSON.stringify(tg));
  const locked = await until(() => { const T = window.__tj, L = T.missiles.lock; return L.locked && L.tgt === T.tutorial.target.target; }, 15000);
  await shot('6-lock'); console.log('  ', await card());
  ok('seeker locks the practice target by itself', locked);
  await page.keyboard.press('KeyX', { delay: 150 });
  ok('step 7 after the missile kill', await until(() => window.__tj.tutorial.step() === 6, 25000), await card());
  await page.evaluate(() => { const T = window.__tj, p = T.plane, h = Math.atan2(p.fwd.x, -p.fwd.z); p.bankHold = NaN; p.q.setFromEuler(new T.THREE.Euler(0, -h, 0, 'YXZ')); });
  await until(() => { const T = window.__tj; return T.tutorial.target.g.position.distanceTo(T.plane.pos) < 1100; }, 20000);
  await shot('7-gun'); console.log('  ', await card());
  await page.evaluate(() => { const T = window.__tj, p = T.plane, r = T.tutorial.target.g.position.clone().sub(p.pos).normalize(); p.q.setFromUnitVectors(new T.THREE.Vector3(0, 0, -1), r); });
  await page.keyboard.down('Space');
  const gun = await until(() => window.__tj.tutorial.step() === 7, 8000);
  await page.keyboard.up('Space');
  ok('step 8 after a gun kill', gun, await card());
  if (!gun) await page.evaluate(() => window.__tj.tutorial.next());
  await page.keyboard.press('KeyZ', { delay: 150 });
  ok('last step after flares', await until(() => window.__tj.tutorial.step() === 8, 10000));
  await new Promise(r => setTimeout(r, 400));
  await shot('9-done'); console.log('  ', await card());
  ok('practice target removed', await page.evaluate(() => !window.__tj.targets.includes(window.__tj.tutorial.target.target)));
  await page.click('#tut .go');
  ok('finished: card hidden, flag saved, drones may engage', await page.evaluate(() => document.getElementById('tut').hidden && !window.__tj.tutorialActive && window.__tj.save.get('hints.tutorialDone') === true));
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' || '));
} finally { await browser.close(); }
console.log(fail ? `tutorial: ${fail} FAILED` : 'tutorial: all passed');
process.exit(fail ? 1 : 0);
