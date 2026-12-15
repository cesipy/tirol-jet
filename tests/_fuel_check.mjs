// Headless check of W4 (fuel, bingo, flameout, live mass, ground service at LOWI) and G5 (Landeprüfung).
//  free flight: full tanks + live mass → accelerated burn (ctx.fuel.fast) to BINGO (screenshot) → FUEL LOW → flameout (thrust 0)
//  → on the LOWI runway, stopped: refuel + rearm ('refuel'), settings (Treibstoff) + easy = unbegrenzt
//  → Landeprüfung ticket: spawn on the RWY 26 approach, scripted kinematic approach down the 3.5° path, flare, real touchdown +
//  braking to a full stop → graded debrief (A-D, criterion lines, XP, best grade saved; screenshot); fuel used in the logbook.
// node tests/_fuel_check.mjs [outDir]   (server: python3 -m http.server 8766 --bind 127.0.0.1)
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
const OUT = process.argv[2] || '.';
mkdirSync(OUT, { recursive: true });
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'], defaultViewport: { width: 1280, height: 800 } });
const fails = [], ok = (name, cond, detail = '') => { console.log(`${cond ? '✔' : '✖'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) fails.push(name); };
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.evaluateOnNewDocument(() => {
    if (sessionStorage.getItem('fc_seeded')) return; sessionStorage.setItem('fc_seeded', '1');
    localStorage.clear();
    localStorage.setItem('tiroljet.v1', JSON.stringify({ v: 1, settings: { quality: 'low', difficulty: 'normal', start: 'lowi' }, hints: { tutorialDone: true, gputipDismissed: true }, meta: { migrated: [] } }));
  });
  await page.goto('http://127.0.0.1:8766/?noautopause&novoice&lang=de', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.fuel && window.__tj.landing && window.__tj.logbook, { timeout: 120000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const G = fn => page.evaluate(fn);
  await G(() => { window.__ev = []; window.__tj.on('*', (d, n) => { if (n !== 'gunFire') window.__ev.push([n, d]); }); });
  const seen = n => page.evaluate(n => window.__ev.filter(e => e[0] === n).map(e => e[1]), n);
  // ticket on the menu
  ok('menu has the Landeprüfung ticket + Treibstoff setting', await G(() => !!document.getElementById('btnLanding') && !!document.getElementById('setFuel')));

  // ---- free flight: full tanks, live mass
  await page.click('#btnFree'); await frames(10);
  let st = await G(() => { const c = window.__tj; return { lim: c.fuel.limited(), fuel: c.fuel.state.fuel, mass: c.plane.mass, set: c.fuel.setting() }; });
  ok('free flight on normal: fuel limits on, full internal fuel, mass = empty + fuel + stores', st.lim && st.fuel > 4900 && st.mass > 18500 && st.mass < 20000 && st.set === 'real', JSON.stringify(st));
  // airborne high over the Wipptal, 25 km from LOWI, full reheat, burning 30x
  await G(() => {
    const c = window.__tj, p = c.plane, T = c.THREE, w = c.world, pl = w.place('Innsbruck').p;
    p.pos.set(pl.x, 3800, pl.z + 22000); p.q.setFromEuler(new T.Euler(0, 0, 0, 'YXZ'));   // heading north, towards Innsbruck
    p.fwd.set(0, 0, -1); p.up.set(0, 1, 0); p.right.set(1, 0, 0); p.vel.set(0, 0, -230); p.speed = 230;
    p.onGround = false; p.gear = false; p.gearPos = 0; p.airT = 30; p.throttle = 1; p.engine = 1.4;
    c.fuel.state.fuel = c.fuel.bingoKg() + 250; c.fuel.fast = 4;
  });
  await page.waitForFunction(() => window.__tj.fuel.state.bingo || !window.__tj.plane.alive, { timeout: 30000, polling: 50 }).catch(() => {});
  await G(() => { window.__tj.fuel.fast = 1; window.__tj.plane.throttle = 0.5; });
  await frames(12);
  st = await G(() => { const c = window.__tj; return { bingo: c.fuel.state.bingo, alive: c.plane.alive, warn: document.getElementById('warn').textContent, stats: document.getElementById('stats').innerText.replace(/\s+/g, ' ') }; });
  const bingoEv = await seen('bingo');
  ok('BINGO: event with distance + needed fuel, HUD annunciator + FUEL cell', st.bingo && bingoEv.length === 1 && bingoEv[0].dist > 15000 && bingoEv[0].need > 400 && /BINGO/.test(st.stats) && /FUEL/.test(st.stats) && /kg/.test(st.stats) && /min/.test(st.stats), JSON.stringify({ ...st, ev: bingoEv }));
  await page.waitForFunction(() => /BINGO/.test(document.getElementById('warn').textContent), { timeout: 3000, polling: 30 }).catch(() => {});
  await page.screenshot({ path: `${OUT}/hud_fuel_bingo.png` });
  // burn on: FUEL LOW, then flameout
  await G(() => { window.__tj.fuel.fast = 60; window.__tj.plane.throttle = 1; });
  await page.waitForFunction(() => window.__tj.fuel.state.out || !window.__tj.plane.alive, { timeout: 30000, polling: 50 }).catch(() => {});
  await G(() => { window.__tj.fuel.fast = 1; });
  await page.waitForFunction(() => window.__tj.plane.engine < 0.01, { timeout: 20000, polling: 100 }).catch(() => {});
  st = await G(() => { const c = window.__tj, p = c.plane; return { out: c.fuel.state.out, fl: p.flameout, eng: p.engine, thrust: p.thrust, alive: p.alive, fuel: c.fuel.state.fuel, mass: p.mass, stats: document.getElementById('stats').innerText.replace(/\s+/g, ' ') }; });
  ok('FUEL LOW + fuelOut events', (await seen('fuelLow')).length >= 1 && (await seen('fuelOut')).length === 1);
  ok('flameout: no fuel, engines spooled down, no thrust, still flying (glide)', st.out && st.fl && st.fuel === 0 && st.eng < 0.05 && st.thrust < 2000 && st.alive && /FLAMEOUT/.test(st.stats), JSON.stringify(st));
  ok('mass lighter with empty tanks (dry + stores incl. the 950 kg FAEB)', st.mass < 15000, `mass ${st.mass}`);
  await page.screenshot({ path: `${OUT}/hud_flameout.png` });

  // ---- ground service at LOWI: put the jet on the runway, stopped (as after a landing); fire a missile first
  const msl0 = await G(() => { const c = window.__tj; c.missiles.refill(); return c.missiles.stock; });
  await G(() => { const c = window.__tj; c.spawnPlane('free'); c.plane.alive = true; c.game.paused = false; window.__msl = c.missiles.stock; });
  await G(() => { const c = window.__tj; c.fuel.state.rounds = 20; });
  await page.waitForFunction(() => window.__tj.fuel.state.svc, { timeout: 5000, polling: 50 }).catch(() => {});
  await frames(30);
  const midMsg = await G(() => document.getElementById('msg').innerText.replace(/\s+/g, ' '));
  await page.waitForFunction(() => window.__ev.some(e => e[0] === 'refuel'), { timeout: 15000, polling: 100 }).catch(() => {});
  st = await G(() => { const c = window.__tj; return { fuel: c.fuel.state.fuel, rounds: c.fuel.state.rounds, fl: c.plane.flameout, out: c.fuel.state.out, bingo: c.fuel.state.bingo, msg: document.getElementById('msg').innerText.replace(/\s+/g, ' '), msl: c.missiles.stock }; });
  const rf = await seen('refuel');
  ok('service progress message while stopped on the runway', /Bodendienst LOWI/i.test(midMsg), midMsg);
  ok('refuel at LOWI: full tanks, gun + missiles full, flags cleared, event with kg', rf.length === 1 && rf[0].kg > 4900 && st.fuel > 4990 && st.rounds === 150 && !st.fl && !st.out && !st.bingo && st.msl === msl0 && /Betankt/i.test(st.msg), JSON.stringify({ ...st, rf }));
  await frames(60);
  ok('no second service while standing', (await seen('refuel')).length === 1);

  // ---- settings: Treibstoff switch + easy = unbegrenzt
  const set = await G(() => {
    const c = window.__tj, s = c.save; const out = {};
    s.set('settings.difficulty', 'easy'); c.game.difficulty = 'easy'; s.del('settings.fuel'); out.easy = c.fuel.limited();
    document.querySelector('#setFuel [data-v="real"]').click(); out.real = c.fuel.limited() && s.get('settings.fuel') === 'real';
    document.querySelector('#setFuel [data-v="unlimited"]').click(); out.unl = !c.fuel.limited();
    s.del('settings.fuel'); s.set('settings.difficulty', 'normal'); c.game.difficulty = 'normal'; out.normal = c.fuel.limited();
    return out;
  });
  ok('Treibstoff: easy = unbegrenzt, switch overrides, normal = realistisch', set.easy === false && set.real && set.unl && set.normal, JSON.stringify(set));

  // ---- Landeprüfung
  await G(() => window.__tj.openMenu());
  await frames(3);
  await page.click('#btnLanding'); await frames(5);
  st = await G(() => {
    const c = window.__tj, p = c.plane, R = c.world.RUNWAY, a = c.landing.approachState(p.pos);
    const hdg = (Math.atan2(p.fwd.x, -p.fwd.z) * 180 / Math.PI + 360) % 360;
    return { mode: c.game.mode, alt: p.pos.y, d: a.d, dev: a.dev, across: a.across, gear: p.gear, hdg, rwHdg: R.hdg, elev: R.elev, kmh: p.speed * 3.6, fuel: c.fuel.state.fuel, msg: document.getElementById('msg').innerText.replace(/\s+/g, ' ') };
  });
  ok('check ride start: 10 km east on the RWY 26 path at ~1,200 m, gear up, heading 26, briefing', st.mode === 'landing' && Math.abs(st.d - 10320) < 50 && st.alt > 1150 && st.alt < 1260 && Math.abs(st.dev) < 0.05 && !st.gear && Math.abs(((st.hdg - st.rwHdg - 180) + 540) % 360 - 180) < 1 && /Landeprüfung: Anflug Piste 26/i.test(st.msg) && st.fuel > 1490 && st.fuel <= 1500, JSON.stringify(st));
  await frames(20);
  await page.screenshot({ path: `${OUT}/landing_start.png` });
  // scripted approach: each frame (after main's step) put the jet on the 3.5° path, ~270 km/h, gear down, small errors; flare at 12 m,
  // release at ~1.2 m above the wheels with 1.1 m/s sink, then the real flight model touches down, B brakes to a stop
  await G(() => {
    const c = window.__tj, p = c.plane, T = c.THREE, R = c.world.RUNWAY, D = Math.PI / 180;
    const ux = (R.b.x - R.a.x) / R.length, uz = (R.b.z - R.a.z) / R.length, hdg = (R.hdg + 180) % 360;
    p.gear = true; p.gearPos = 1; c.ui?.openSheet?.(null);
    window.__ap = { on: true, t: 0, last: performance.now() };
    const step = () => {
      const ap = window.__ap; if (!ap.on) return;
      requestAnimationFrame(step);
      if (c.game.paused || !p.alive) return;
      const now = performance.now(), dt = Math.min(0.1, (now - ap.last) / 1000); ap.last = now;
      const a = c.landing.approachState(p.pos), v = 75;
      ap.t += dt; ap.d = a.d;
      const d = a.d - v * dt * (a.d > 1500 ? 6 : 1);                            // 6x real time down to 1.5 km, then real time
      const thr = R.length - 320;                         // PAPI along
      let hWheels = Math.tan(3.5 * D) * d;                // on the path
      hWheels += Math.sin(ap.t * 0.9) * Math.min(d, 4000) * Math.tan(0.12 * D);   // ±0.12° wobble
      let vy = -v * Math.tan(3.5 * D);
      if (hWheels < 12) { hWheels = Math.max(1.2, 12 * (Math.max(0, hWheels) / 12) ** 0.6); vy = -1.1; }
      const along = thr + d, across = 2.5 * Math.sin(ap.t * 0.5);
      p.pos.set(R.a.x + ux * along - uz * across, R.elev + 2.5 + hWheels, R.a.z + uz * along + ux * across);
      p.q.setFromEuler(new T.Euler((hWheels < 12 ? 5 : 2) * D, -hdg * D, 0, 'YXZ'));
      p.fwd.set(0, 0, -1).applyQuaternion(p.q); p.up.set(0, 1, 0).applyQuaternion(p.q); p.right.set(1, 0, 0).applyQuaternion(p.q);
      p.vel.set(-ux * v, vy, -uz * v); p.speed = v; p.throttle = 0.35; p.rates.set(0, 0, 0); p.ctl.pitch = p.ctl.roll = p.ctl.yaw = 0;
      if (hWheels <= 1.2 && d < 0) { p.vel.y = -1.1; p.throttle = 0; p.engine = 0.05; ap.on = false; }
    };
    requestAnimationFrame(step);
  });
  await page.waitForFunction(() => !window.__ap.on || !window.__tj.plane.alive, { timeout: 120000, polling: 100 }).catch(async e => { console.log('autopilot', await G(() => JSON.stringify({ ap: window.__ap, paused: window.__tj.game.paused, alive: window.__tj.plane.alive, menu: document.getElementById('menu').style.display }))); throw e; });
  await page.waitForFunction(() => window.__tj.plane.onGround || !window.__tj.plane.alive, { timeout: 20000, polling: 30 }).catch(() => {});
  await page.keyboard.down('KeyB');
  await page.waitForFunction(() => window.__tj.debrief.open || !window.__tj.plane.alive, { timeout: 90000, polling: 100 }).catch(() => {});
  await page.keyboard.up('KeyB');
  st = await G(() => { const c = window.__tj; return { open: c.debrief.open, last: c.debrief.last, alive: c.plane.alive, best: c.save.get('records.landingBest'), xp: c.save.get('xp'), text: document.getElementById('debrief').innerText.replace(/\s+/g, ' '), td: window.__ev.filter(e => e[0] === 'touchdown').map(e => e[1]) }; });
  const me = (await seen('modeEnd')).filter(e => e.mode === 'landing');
  ok('touchdown + full stop → graded check ride (modeEnd landing)', st.alive && me.length === 1 && /^[A-D]$/.test(me[0].result.grade) && me[0].result.lines.length === 7, JSON.stringify({ td: st.td, r: me[0]?.result && { grade: me[0].result.grade, score: me[0].result.score, lines: me[0].result.lines.map(l => `${l.k}:${l.value}:${l.s}`) } }));
  ok('scripted good approach grades A or B', ['A', 'B'].includes(me[0]?.result.grade), me[0]?.result.grade);
  ok('debrief card: Landeprüfung, grade, criterion lines, XP, fuel used', st.open && st.last?.end === 'checkride' && /Landeprüfung/i.test(st.text) && /Gleitpfad/i.test(st.text) && /Aufsetzpunkt/i.test(st.text) && /Sinkrate/i.test(st.text) && /\+\d+ XP/i.test(st.text) && st.last.xp > 0 && st.last.fuel > 0 && /Treibstoff/i.test(st.text), st.text.slice(0, 400));
  ok('best grade saved', st.best && st.best.grade === me[0]?.result.grade, JSON.stringify(st.best));
  ok('no Weiterfliegen after the check ride', await G(() => document.querySelector('#debrief [data-db="continue"]').hidden));
  await page.screenshot({ path: `${OUT}/landing_debrief.png` });
  // restart works for the mode
  await page.keyboard.press('Digit9'); await frames(10);
  st = await G(() => { const c = window.__tj, a = c.landing.approachState(c.plane.pos); return { mode: c.game.mode, d: a.d, done: c.game.done, open: c.debrief.open }; });
  ok('Neu starten (9) restarts the check ride', st.mode === 'landing' && Math.abs(st.d - 10320) < 60 && !st.done && !st.open, JSON.stringify(st));
  ok('no page errors', errors.length === 0, errors.slice(0, 5).join(' || '));
} catch (e) { ok('run', false, String(e.stack || e)); }
finally { await browser.close(); }
console.log(fails.length ? `fuel: ${fails.length} FAIL` : 'fuel: all pass');
process.exit(fails.length ? 1 : 0);
