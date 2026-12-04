// Headless check of the padlock / look-back view (padlock.js). node tests/_padlock_check.mjs [outDir]
import puppeteer from 'puppeteer-core';
const OUT = process.argv[2] || '.';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'], defaultViewport: { width: 1024, height: 640 } });
const fails = [], ok = (name, cond, detail = '') => { console.log(`${cond ? '✔' : '✖'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) fails.push(name); };
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.goto('http://127.0.0.1:8766/?q=low', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.combat && window.__tj.padlock, { timeout: 120000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  await page.click('#btnCombat');
  await frames(5);
  const airborne = (hdg, agl, spd = 200) => page.evaluate((hdg, agl, spd) => {
    const T = window.__tj, p = T.plane, THREE = T.THREE;
    p.pos.set(-6000, 0, -7000); p.pos.y = T.world.heightAt(p.pos.x, p.pos.z) + agl;
    p.q.setFromEuler(new THREE.Euler(0, -hdg * Math.PI / 180, 0)); p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false;
    p.fwd.set(Math.sin(hdg * Math.PI / 180), 0, -Math.cos(hdg * Math.PI / 180));
    p.vel.copy(p.fwd).multiplyScalar(spd); p.throttle = 0.75; p.engine = 0.8; p.rates.set(0, 0, 0); p.airT = 10;
    T.game.difficulty = 'easy'; if (T.player) T.player.health = 100;
  }, hdg, agl, spd);
  // keep one bandit at (back, right, up) metres relative to the jet
  const hold = (back, right, up) => page.evaluate((back, right, up) => {
    const T = window.__tj, c = T.combat, p = T.plane;
    let f = c.pool.fighter.find(u => u.active && u.alive) || c.spawnFighter();
    for (const u of c.units) if (u !== f && u.active && u.alive && u.kind === 'fighter') u.pos.y = -1e5;   // only one near
    f.pos.copy(p.pos).addScaledVector(p.fwd, -back).addScaledVector(p.right, right).addScaledVector(p.up, up);
    f.fdir.copy(p.fwd); f.pfdir.copy(f.fdir); f.V = 200; f.vel.copy(f.fdir).multiplyScalar(200); f.upv.copy(p.up);
    f.warnT = 99; f.burst = 0; c.state.sinceSpawn = 0; if (T.player) T.player.health = 100;
  }, back, right, up);
  const run = async (n, back, right, up) => { for (let i = 0; i < n; i++) { await hold(back, right, up); await frames(1); } };
  const probe = () => page.evaluate(() => {
    const T = window.__tj, P = T.padlock, f = T.combat.pool.fighter.find(u => u.active && u.alive);
    const s = f ? T.toScreen(f.target.pos) : null;
    return { mode: P.mode, tgt: P.tgt?.kind, yaw: Math.round(P.yaw * 180 / Math.PI), pitch: Math.round(P.pitch * 180 / Math.PI), limited: P.limited, k: +P.state.k.toFixed(2),
      view: T.game.view, jetVis: T.jet.visible, alive: T.plane.alive, scr: s && { x: Math.round(s.x), y: Math.round(s.y), behind: s.behind }, rear: T.missiles.rear?.tgt?.kind || null };
  });
  const inView = s => s.scr && !s.scr.behind && s.scr.x > 0 && s.scr.x < 1024 && s.scr.y > 0 && s.scr.y < 640;
  const D = OUT;

  await airborne(90, 1500);
  await page.evaluate(() => { __tj.combat.state.phase = 'fight'; });
  // ---- cockpit padlock: bandit 300 m behind, 80 m right, 40 m up (~165° off the nose → beyond the 160° yaw limit? no: atan(80/300) → ~165°)
  await page.keyboard.press('c'); await frames(3);
  await run(20, 300, 120, 40);
  let s = await probe();
  ok('cockpit view, bandit not visible ahead', s.view === 'cockpit' && !inView(s), JSON.stringify(s));
  await page.screenshot({ path: `${D}/0_cockpit_forward.png` });
  await page.keyboard.down('Digit3');
  await run(90, 300, 120, 40);
  s = await probe();
  ok('padlock: bandit in view (cockpit)', s.mode === 'padlock' && inView(s), JSON.stringify(s));
  await page.screenshot({ path: `${D}/1_cockpit_padlock.png` });
  // dead astern → head stops at the 160° limit
  await run(60, 400, 0, 0);
  s = await probe();
  ok('padlock: dead astern → yaw at limit', Math.abs(Math.abs(s.yaw) - 160) <= 2 && s.limited, JSON.stringify(s));
  await page.screenshot({ path: `${D}/2_cockpit_padlock_limit.png` });
  await page.keyboard.up('Digit3');
  await run(60, 300, 120, 40);
  s = await probe();
  ok('release: head back to the front', s.mode === 'off' && Math.abs(s.yaw) < 2 && !s.jetVis, JSON.stringify(s));
  // ---- look back (4) in the cockpit
  await page.keyboard.down('Digit4');
  await run(60, 300, -120, 30);
  s = await probe();
  ok('look back (cockpit)', s.mode === 'back' && Math.abs(s.yaw) > 140, JSON.stringify(s));
  await page.screenshot({ path: `${D}/3_cockpit_lookback.png` });
  await page.keyboard.up('Digit4');
  await run(60, 300, 120, 40);
  // ---- chase view padlock
  await page.keyboard.press('c'); await frames(3);
  await run(30, 300, 120, 40);
  s = await probe();
  await page.screenshot({ path: `${D}/4_chase_forward.png` });
  ok('chase, bandit not in view', s.view === 'chase' && !inView(s), JSON.stringify(s));
  await page.keyboard.down('Digit3');
  await run(90, 300, 120, 40);
  s = await probe();
  ok('padlock: bandit in view (chase orbit)', s.mode === 'padlock' && inView(s) && s.k === 1, JSON.stringify(s));
  await page.screenshot({ path: `${D}/5_chase_padlock.png` });
  await page.keyboard.up('Digit3');
  await run(70, 300, 120, 40);
  s = await probe();
  ok('chase release: back behind the jet', s.k === 0, JSON.stringify(s));
  await page.keyboard.down('Digit4');
  await run(70, 300, 120, 40);
  await page.screenshot({ path: `${D}/6_chase_lookback.png` });
  await page.keyboard.up('Digit4');
  await run(70, 300, 120, 40);
  // ---- photo mode: keys ignored
  await page.keyboard.press('o'); await frames(3);
  await page.keyboard.down('Digit3'); await frames(10);
  s = await probe();
  ok('photo mode: padlock off', s.mode === 'off', JSON.stringify(s));
  await page.keyboard.up('Digit3'); await page.keyboard.press('Escape'); await frames(3);
  ok('no console errors', errors.length === 0, errors.join('\n'));
} catch (e) { console.error(e); fails.push('exception'); }
await browser.close();
console.log(fails.length ? `FAILED: ${fails.join(', ')}` : 'ALL OK');
process.exit(fails.length ? 1 : 0);
