// Headless check of combat mode (one Chrome, 1024x640, GPU). node tests/_combat_check.mjs [outDir]
import puppeteer from 'puppeteer-core';
const OUT = process.argv[2] || '.';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'], defaultViewport: { width: 1024, height: 640 } });
const bye = async c => { try { await browser.close(); } catch {} process.exit(c); };
process.on('SIGINT', () => bye(130));
const fails = [], ok = (name, cond, detail = '') => { console.log(`${cond ? '✔' : '✖'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) fails.push(name); };
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.goto('http://127.0.0.1:8766/?q=low&lang=de', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.combat, { timeout: 120000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  ok('combat ticket present', await page.$('#btnCombat') !== null);
  await page.screenshot({ path: `${OUT}/combat_menu.png` });
  await page.click('#btnCombat');
  await frames(5);
  let st = await page.evaluate(() => ({ mode: __tj.game.mode, phase: __tj.combat.state.phase, mt: __tj.missionText() }));
  ok('mode combat, waiting for take-off', st.mode === 'combat' && st.phase === 'wait', JSON.stringify(st));
  // put the jet into the air (straight and level, 1500 m above the valley, heading east)
  const airborne = (x, z, agl, hdg, spd = 230) => page.evaluate((x, z, agl, hdg, spd) => {
    const T = window.__tj, p = T.plane, THREE = T.THREE;
    p.pos.set(x ?? p.pos.x, 0, z ?? p.pos.z); p.pos.y = T.world.heightAt(p.pos.x, p.pos.z) + agl;
    p.q.setFromEuler(new THREE.Euler(0, -hdg * Math.PI / 180, 0)); p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false;
    p.fwd.set(Math.sin(hdg * Math.PI / 180), 0, -Math.cos(hdg * Math.PI / 180));
    p.vel.copy(p.fwd).multiplyScalar(spd); p.throttle = 0.75; p.engine = 0.8; p.rates.set(0, 0, 0); p.airT = 10;
  }, x, z, agl, hdg, spd);
  await airborne(null, null, 1500, 80);
  await sleep(3500);
  st = await page.evaluate(() => ({ phase: __tj.combat.state.phase, wave: __tj.combat.state.wave, msg: document.getElementById('msg').textContent, units: __tj.combat.units.filter(u => u.active).map(u => u.kind) }));
  ok('wave 1 started with banner', st.wave === 1 && /Welle 1/i.test(st.msg), JSON.stringify(st));
  await page.screenshot({ path: `${OUT}/combat_wave_banner.png` });
  // fast-forward the combat sim: fighters spawn, everyone stays above terrain / away from towns
  await page.evaluate(() => { __tj.combat.setFast(6); __tj.game.difficulty = 'easy'; });
  await sleep(5000);
  const geo = () => page.evaluate(() => {
    const T = window.__tj, h = T.world.heightAt, towns = T.world.places.filter(p => p.cls !== 'peak');
    let minAglAir = 1e9, minAglHeli = 1e9, ground = 0, maxGroundErr = 0, minTown = 1e9, out = 0;
    for (const u of T.combat.units) {
      if (!u.active || !u.alive) continue;
      const agl = u.pos.y - h(u.pos.x, u.pos.z);
      if (u.kind === 'fighter') minAglAir = Math.min(minAglAir, agl);
      else if (u.kind === 'heli') minAglHeli = Math.min(minAglHeli, agl);
      else { ground++; maxGroundErr = Math.max(maxGroundErr, Math.abs(agl)); }
      if (u.kind !== 'fighter') for (const t of towns) minTown = Math.min(minTown, Math.hypot(t.p.x - u.pos.x, t.p.z - u.pos.z));
      if (Math.abs(u.pos.x) > T.world.WM / 2 || Math.abs(u.pos.z) > T.world.DM / 2) out++;
    }
    return { minAglAir: Math.round(minAglAir), minAglHeli: Math.round(minAglHeli), ground, maxGroundErr: +maxGroundErr.toFixed(2), minTown: Math.round(minTown), out,
      active: T.combat.units.filter(u => u.active && u.alive).map(u => u.kind + u.idx).join(','), ai: T.combat.state.aiMs.toFixed(3), aiMax: T.combat.state.aiMax.toFixed(2), alive: T.plane.alive, hp: T.player?.health };
  });
  let g = await geo();
  ok('units above terrain / on map / away from towns (wave 1)', g.minAglAir > 50 && g.minAglHeli > 10 && g.minTown >= 800 && g.out === 0, JSON.stringify(g));
  // --- dogfight screenshot: a Bandit 350 m ahead, crossing
  await page.evaluate(() => __tj.combat.setFast(1));
  await airborne(-6000, -7000, 1400, 0);
  for (let i = 0; i < 30; i++) {   // let the chase camera settle, Bandit held 260 m ahead in a right turn
    await page.evaluate(() => {
      const T = window.__tj, c = T.combat, p = T.plane;
      let f = c.pool.fighter.find(u => u.active && u.alive) || c.spawnFighter();
      f.pos.copy(p.pos).addScaledVector(p.fwd, 260).addScaledVector(p.right, 45).addScaledVector(p.up, 18);
      f.fdir.copy(p.fwd).addScaledVector(p.right, 0.35).normalize(); f.pfdir.copy(f.fdir); f.V = 230; f.vel.copy(f.fdir).multiplyScalar(230);
      f.upv.copy(p.up).addScaledVector(p.right, 0.9).normalize(); c.state.sinceSpawn = 0;
    });
    await frames(1);
  }
  await page.screenshot({ path: `${OUT}/combat_dogfight.png` });
  // --- missile kill through the real weapon chain: lock + fire at a Bandit 1.6 km ahead
  await page.evaluate(() => {
    const T = window.__tj, c = T.combat, p = T.plane;
    const f = c.pool.fighter.find(u => u.active && u.alive) || c.spawnFighter();
    f.pos.copy(p.pos).addScaledVector(p.fwd, 1600); f.pos.y += 40; f.fdir.copy(p.fwd); f.pfdir.copy(f.fdir); f.V = 170; f.vel.copy(f.fdir).multiplyScalar(170);
    f.warnT = 0; f.flares = 0; window.__cmbF = f;
  });
  await sleep(300);
  let lock = false;
  for (let i = 0; i < 40 && !lock; i++) {
    await page.evaluate(() => { const f = window.__cmbF, p = __tj.plane; f.pos.copy(p.pos).addScaledVector(p.fwd, 1500); f.pos.y += 30; f.fdir.copy(p.fwd); f.vel.copy(p.vel).multiplyScalar(0.7); });
    lock = await page.evaluate(() => __tj.missiles.lock.locked && __tj.missiles.lock.tgt === window.__cmbF.target);
    await sleep(100);
  }
  ok('missiles.js locks a Bandit', lock);
  await page.evaluate(() => __tj.missiles.fire());
  let killed = false, slow = false;
  for (let i = 0; i < 60 && !killed; i++) {
    const r = await page.evaluate(() => ({ k: !window.__cmbF.alive, ts: __tj.timeScale }));
    killed = r.k; if (r.ts < 1) slow = true;
    await sleep(80);
  }
  await sleep(150);
  const fd = await page.evaluate(() => ({ feed: __tj.combat.feed.map(e => e.text), score: __tj.combat.state.score, ts: __tj.timeScale, cam: __tj.combat.killCam.on }));
  ok('missile kill registers in the kill feed', killed && fd.feed.some(t => /MSL/.test(t) && /BANDIT/.test(t)), JSON.stringify(fd));
  ok('kill cam slow motion ran', slow || fd.cam, `timeScale seen < 1: ${slow}`);
  await sleep(1600);
  ok('timeScale back to 1', await page.evaluate(() => __tj.timeScale === 1));
  // --- cannon hits on a Bandit
  const gun = await page.evaluate(() => { const c = __tj.combat, f = c.spawnFighter(); if (!f) return 'no fighter'; const hp0 = f.hp; f.target.hit('gun'); f.target.hit('gun'); return { hp0, hp: f.hp, alive: f.alive }; });
  ok('cannon needs several hits on a Bandit', gun.alive && gun.hp < gun.hp0, JSON.stringify(gun));
  // --- clear wave 1 and jump to the convoy wave
  await page.evaluate(() => __tj.combat.killAll('gun'));
  await sleep(1500);
  st = await page.evaluate(() => ({ phase: __tj.combat.state.phase, score: __tj.combat.state.score, feed: __tj.combat.feed.length }));
  ok('wave cleared after all kills', st.phase === 'clear', JSON.stringify(st));
  await page.evaluate(() => __tj.combat.startWave(2));
  await sleep(3800);
  g = await geo();
  ok('convoy wave: vehicles on the ground, far from towns', g.ground >= 4 && g.maxGroundErr < 1.5 && g.minTown >= 800, JSON.stringify(g));
  // strafing run: jet 1.4 km behind the convoy at 250 m AGL, nose on it
  const cv = await page.evaluate(() => { const v = __tj.combat.convoys[0].list.find(u => u.kind === 'aa'); return { x: v.pos.x, z: v.pos.z, s: v.s }; });
  const hdgTo = await page.evaluate(cv => { const T = __tj, v = T.combat.convoys[0].list[0]; const r = T.combat.routes.gleirsch; return null; }, cv);
  void hdgTo;
  await page.evaluate(cv => {
    const T = window.__tj, p = T.plane, THREE = T.THREE;
    const x = cv.x - 750, z = cv.z + 150; p.pos.set(x, T.world.heightAt(x, z) + 260, z);
    const d = new THREE.Vector3(cv.x - x, 0, cv.z - z).normalize(), hdg = Math.atan2(d.x, -d.z);
    p.q.setFromEuler(new THREE.Euler(-0.12, -hdg, 0, 'YXZ')); p.fwd.copy(d); p.vel.copy(d).multiplyScalar(200); p.vel.y = -20; p.rates.set(0, 0, 0);
    T.combat.state.sinceSpawn = 99;
  }, cv);
  await page.keyboard.down('Space');
  await sleep(1400);
  await page.screenshot({ path: `${OUT}/combat_convoy_strafe.png` });
  await page.keyboard.up('Space');
  const aa = await page.evaluate(() => ({ tracers: __tj.combat.tracers.filter(t => t.on).length, int: __tj.combatIntensity, gunHits: __tj.combat.state.gunHits }));
  ok('flak fires at the jet; combat intensity > 0', aa.tracers > 0 && aa.int > 0, JSON.stringify(aa));
  // --- wave 4 (n % 8 == 4): the armoured train on the Unterinntalbahn (since 48ac488), not the radar / SAM complex
  await page.evaluate(() => __tj.combat.startWave(4));
  await frames(5);
  const tr = await page.evaluate(() => { const c = __tj.combat; return { cars: c.units.filter(u => u.active && u.alive && u.train).map(u => u.variant || u.kind).join(','), loco: !!c.train?.loco?.alive, q: c.state.fighterQueue }; });
  ok('wave 4: armoured train (loco + flak / SAM / radar cars) + escort queued', tr.loco && /loco/.test(tr.cars) && /radar/.test(tr.cars) && tr.cars.split(',').length >= 6 && tr.q >= 1, JSON.stringify(tr));
  await page.evaluate(() => { const c = __tj.combat; c.train.loco.target.hit('bomb', 999); });
  let bf = await page.evaluate(() => __tj.combat.feed.map(e => e.text));
  ok('loco destroyed: train stopped in feed', bf.some(t => /PANZERZUG GESTOPPT/.test(t)), bf.slice(-3).join(' | '));
  // --- boss wave (n % 8 == 0): radar + SAM + flak complex
  await page.evaluate(() => __tj.combat.startWave(8));
  await frames(5);
  const boss = await page.evaluate(() => { const c = __tj.combat; return { kinds: c.units.filter(u => u.active && u.alive && u.boss && !u.train).map(u => u.kind).join(','), q: c.state.fighterQueue, name: c.state.bossName }; });
  ok('boss wave: radar + SAM + flak + escort queued', /radar/.test(boss.kinds) && /sam/.test(boss.kinds) && boss.q === 2, JSON.stringify(boss));
  g = await geo();
  ok('boss wave units above ground / away from towns', g.maxGroundErr < 1.5 && g.minTown >= 800, JSON.stringify(g));
  await page.evaluate(() => { const c = __tj.combat; for (const u of c.units) if (u.boss && !u.train && u.alive) u.target.hit('bomb', 999); });
  bf = await page.evaluate(() => __tj.combat.feed.map(e => e.text));
  ok('boss destroyed bonus in feed', bf.some(t => /STELLUNG/.test(t)), bf.slice(-3).join(' | '));
  // --- 3 losses -> debrief
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => __tj.crash('test loss'));
    await sleep(i < 2 ? 3600 : 3200);
    if (i < 2) await airborne(null, null, 1500, 80);
  }
  // the card: logbook.js' Nachbesprechung with the combat rows as a section (combat.js' own overlay only without logbook.js)
  const over = await page.evaluate(() => ({ over: __tj.combat.state.over, done: __tj.game.done, losses: __tj.combat.state.losses,
    overlay: __tj.debrief ? (__tj.debrief.open && /Punkte/i.test(document.getElementById('debrief').innerText) ? 'block' : 'none') : getComputedStyle(document.getElementById('combatDebrief')).display,
    best: __tj.save.get('records.combatBest'), logged: __tj.debrief?.last?.end }));
  ok('game over after 3 losses with debrief card', over.over && over.done && over.overlay === 'block', JSON.stringify(over));
  await page.screenshot({ path: `${OUT}/combat_debrief.png` });
  await page.keyboard.press('Escape'); await frames(3);
  ok('Esc opens the menu', await page.evaluate(() => document.getElementById('menu').style.display === 'flex' && getComputedStyle(document.getElementById('combatDebrief')).display === 'none' && !__tj.debrief?.open));
  g = await geo();
  console.log('AI ms/frame (EMA, max):', g.ai, g.aiMax);
  ok('no page errors', errors.length === 0, errors.slice(0, 6).join(' || '));
} catch (e) { console.error('✖ aborted', e); fails.push('aborted'); }
console.log(fails.length ? `FAIL (${fails.length}): ${fails.join(', ')}` : 'ALL PASS');
await bye(fails.length ? 1 : 0);
