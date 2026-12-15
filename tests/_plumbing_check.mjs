// Headless check of the plumbing bundle: legacy tiroljet_* keys migrated into the 'tiroljet.v1' save, event bus traffic, crash ->
// debrief card + logbook entry, a real landing (touchdown grade, full stop on the runway) -> debrief + XP, Flugbuch sheet, settings
// export / import, hangar lock hint (rank / medal rule). Screenshots: debrief (crash + landing), Flugbuch sheet, hangar lock hint.
// node tests/_plumbing_check.mjs [outDir]   (server: python3 -m http.server 8766 --bind 127.0.0.1)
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
  // a pre-save-system player: legacy keys only (fresh profile -> no tiroljet.v1 yet). Set once (not on reloads).
  await page.evaluateOnNewDocument(() => {
    if (sessionStorage.getItem('pc_seeded')) return; sessionStorage.setItem('pc_seeded', '1');
    localStorage.clear();
    const L = { tiroljet_tutorial_done: '1', tiroljet_best: '251.3', tiroljet_combat_best: '4200', tiroljet_minizoom: '1', tiroljet_livery: 'retro',
      tiroljet_invert: '0', tiroljet_sound: '1', tiroljet_difficulty: 'easy', tiroljet_killcam: '0', tiroljet_quality: 'low', tiroljet_weather: 'clear', tiroljet_gputip: '0' };
    for (const [k, v] of Object.entries(L)) localStorage.setItem(k, v);
  });
  await page.goto('http://127.0.0.1:8766/?noautopause&lang=de', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.ui && window.__tj.logbook, { timeout: 120000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const S = (p, d) => page.evaluate((p, d) => window.__tj.save.get(p, d), p, d);

  // ---- migration
  const mig = await page.evaluate(() => { const s = window.__tj.save; return { q: s.get('settings.quality'), best: s.get('records.raceBest'), cbest: s.get('records.combatBest'),
    zoom: s.get('settings.minizoom'), liv: s.get('livery.id'), diff: s.get('settings.difficulty'), killcam: s.get('settings.killcam'), tut: s.get('hints.tutorialDone'),
    migrated: s.data.meta.migrated.length, medal: s.get('medals.race'), unl: s.get('unlocks.liveries'), oldKept: localStorage.getItem('tiroljet_best'),
    perf: window.__tj.quality.level, mapRange: window.__tj.minimap.range, gameDiff: window.__tj.game.difficulty }; });
  ok('legacy keys migrated into tiroljet.v1', mig.q === 'low' && mig.best === 251.3 && mig.cbest === 4200 && mig.zoom === 1 && mig.diff === 'easy' && mig.killcam === false && mig.tut === true && mig.migrated === 12, JSON.stringify(mig));
  ok('modules read the migrated values', mig.perf === 'low' && mig.mapRange === 25000 && mig.gameDiff === 'easy');
  ok('old keys kept', mig.oldKept === '251.3');
  ok('silver race time -> medals.race, retro (picked before the rank rules) kept unlocked', mig.medal === 'silver' && mig.unl.includes('retro') && !mig.unl.includes('gold'), JSON.stringify(mig.unl));
  await page.waitForFunction(() => !!localStorage.getItem('tiroljet.v1'), { timeout: 5000 }).catch(() => {});
  ok('profile written to localStorage', !!(await page.evaluate(() => localStorage.getItem('tiroljet.v1'))));
  ok('menu shows rank + XP bar', await page.$eval('#rankBar', e => !e.hidden && /Rekrut/.test(e.textContent)));

  // ---- bus traffic recorder
  await page.evaluate(() => { window.__ev = []; window.__tj.on('*', (d, n) => { if (n !== 'gunFire') window.__ev.push(n); }); });

  // ---- free flight: shoot, crash -> debrief
  await page.click('#btnFree'); await frames(10);
  const pose = o => page.evaluate(o => {
    const c = window.__tj, T = c.THREE, p = c.plane, w = c.world, D = Math.PI / 180;
    const R = w.RUNWAY; let x, z, y;
    if (o.runway) { const ux = (R.b.x - R.a.x) / R.length, uz = (R.b.z - R.a.z) / R.length; x = R.a.x + ux * o.along; z = R.a.z + uz * o.along; y = w.heightAt(x, z) + o.h; o.hdg = R.hdg; }
    else { const pl = w.place(o.at).p; x = pl.x; z = pl.z; y = w.heightAt(x, z) + o.agl; }
    p.pos.set(x, y, z);
    p.q.setFromEuler(new T.Euler((o.pitch || 0) * D, -(o.hdg || 0) * D, 0, 'YXZ'));
    p.fwd.set(0, 0, -1).applyQuaternion(p.q); p.up.set(0, 1, 0).applyQuaternion(p.q); p.right.set(1, 0, 0).applyQuaternion(p.q);
    const h = new T.Vector3(p.fwd.x, 0, p.fwd.z).normalize();
    p.vel.copy(h).multiplyScalar(o.speed); p.vel.y = o.vy ?? 0; p.speed = o.speed;
    p.onGround = false; p.gear = !!o.gear; p.gearPos = o.gear ? 1 : 0; p.alive = true; p.airT = 30;
    p.throttle = o.throttle ?? 0.7; p.engine = Math.max(p.throttle, 0.3);
    p.rates?.set(0, 0, 0); if (p.ctl) p.ctl.pitch = p.ctl.roll = p.ctl.yaw = 0;
    c.game.paused = false;
  }, o);
  await pose({ at: 'Innsbruck', agl: 1500, hdg: 80, speed: 220 });
  await page.keyboard.down('Space'); await frames(20); await page.keyboard.up('Space');
  await page.keyboard.press('KeyX'); await frames(10);
  await pose({ at: 'Innsbruck', agl: 60, hdg: 0, pitch: -40, speed: 200 });
  await page.waitForFunction(() => window.__tj.debrief.open, { timeout: 30000, polling: 100 }).catch(() => {});
  let st = await page.evaluate(() => ({ open: window.__tj.debrief.open, paused: window.__tj.game.paused, log: window.__tj.save.get('logbook', []).length, last: window.__tj.debrief.last, text: document.getElementById('debrief').innerText }));
  ok('crash -> debrief card, game paused', st.open && st.paused, st.text.replace(/\s+/g, ' ').slice(0, 160));
  ok('crash filed in the logbook', st.log === 1 && st.last?.end === 'crash' && st.last.gun[0] >= 3 && st.last.msl[0] === 1, JSON.stringify(st.last));
  ok('debrief shows stats + buttons', /Nachbesprechung/i.test(st.text) && /Max G/i.test(st.text) && /Weiterfliegen/i.test(st.text) && /XP/.test(st.text));
  await page.screenshot({ path: `${OUT}/debrief_crash.png` });
  await page.keyboard.press('Enter'); await frames(5);
  await page.waitForFunction(() => window.__tj.plane.alive && !window.__tj.game.paused, { timeout: 20000, polling: 100 }).catch(() => {});
  ok('Weiterfliegen: card closed, respawned', await page.evaluate(() => !window.__tj.debrief.open && window.__tj.plane.alive));
  await frames(10);

  // ---- landing on RWY 08: short final, gear down, idle; then brakes to a full stop -> landing debrief with grade + XP
  const xp0 = await S('xp', 0);
  await page.evaluate(() => { const F = window.__tj.debrief.flight; if (F) { F.t = 120; F.airborne = true; } });   // a "real" flight (>= 45 s)
  await pose({ runway: true, along: 420, h: 4.2, pitch: 3, speed: 72, vy: -1.0, gear: true, throttle: 0 });
  await page.waitForFunction(() => window.__tj.plane.onGround || !window.__tj.plane.alive, { timeout: 20000, polling: 50 });
  await page.keyboard.down('KeyB');
  await page.waitForFunction(() => window.__tj.debrief.open || !window.__tj.plane.alive, { timeout: 60000, polling: 100 }).catch(() => {});
  await page.keyboard.up('KeyB');
  st = await page.evaluate(() => ({ open: window.__tj.debrief.open, last: window.__tj.debrief.last, alive: window.__tj.plane.alive, text: document.getElementById('debrief').innerText }));
  const xp1 = await S('xp', 0);
  ok('full stop on the runway -> landing debrief', st.open && st.last?.end === 'landed', st.text.replace(/\s+/g, ' ').slice(0, 200));
  ok('landing graded, XP earned + shown', st.last?.landings?.length === 1 && /^[A-D]$/.test(st.last.landings[0].grade) && xp1 > xp0 && /\+\d+ XP/.test(st.text), `xp ${xp0} -> ${xp1}, ${JSON.stringify(st.last?.landings)}`);
  await page.screenshot({ path: `${OUT}/debrief_landing.png` });
  ok('logbook grew', (await S('logbook', [])).length === 2);
  const evs = await page.evaluate(() => [...new Set(window.__ev)]);
  ok('bus events seen', ['modeStart', 'launch', 'crash', 'liftoff', 'touchdown', 'landed'].every(n => evs.includes(n)) || ['modeStart', 'launch', 'crash', 'touchdown', 'landed'].every(n => evs.includes(n)), evs.join(','));

  // ---- Menü button -> Flugbuch sheet
  await page.click('#debrief [data-db="menu"]'); await frames(4);
  ok('Menü button opens the menu', await page.$eval('#menu', e => e.style.display === 'flex'));
  await page.click('#btnLogbook'); await frames(4);
  const lb = await page.$eval('#sheetLogbook', e => ({ hidden: e.hidden, rows: e.querySelectorAll('.lb-t tr').length - 1, text: e.innerText }));
  ok('Flugbuch sheet lists the flights + totals', !lb.hidden && lb.rows === 2 && /Flüge/i.test(lb.text) && /Absturz/i.test(lb.text) && /Gelandet/i.test(lb.text), `rows ${lb.rows}`);
  await page.screenshot({ path: `${OUT}/flugbuch.png` });
  await page.keyboard.press('Escape'); await frames(2);

  // ---- export / import round trip (through the API the buttons use)
  const rt = await page.evaluate(() => { const s = window.__tj.save, j = s.exportJSON(), xp = s.get('xp'); s.set('xp', 1); const okI = s.importJSON(j); return { okI, back: s.get('xp') === xp, bad: s.importJSON('{"v":7}') }; });
  ok('export -> import restores the profile, bad files refused', rt.okI && rt.back && rt.bad === false, JSON.stringify(rt));
  await page.click('#btnSettings'); await frames(2);
  ok('settings sheet has Export / Import', await page.evaluate(() => !!document.getElementById('saveExport') && !!document.getElementById('saveImport') && !!document.getElementById('saveFile')));
  await page.keyboard.press('Escape'); await frames(2);

  // ---- view + time of day persisted
  await page.click('#resume'); await frames(4);
  await page.keyboard.press('KeyC'); await page.keyboard.press('KeyT'); await frames(4);
  const per = await page.evaluate(() => ({ view: window.__tj.save.get('settings.view'), tod: window.__tj.save.get('settings.tod'), gv: window.__tj.game.view }));
  ok('view (C) and time of day (T) saved', per.view === per.gv && typeof per.tod === 'string', JSON.stringify(per));
  await page.keyboard.press('KeyC'); await frames(2);

  // ---- hangar: lock hint on a rank / medal livery
  await page.keyboard.press('Escape'); await frames(4);
  await page.evaluate(() => window.__tj.openHangar?.());
  await page.waitForFunction(() => document.querySelector('#hangar .hg-card.locked'), { timeout: 20000 }).catch(() => {});
  await frames(30);
  const hg = await page.evaluate(() => [...document.querySelectorAll('#hangar .hg-card.locked')].map(c => c.dataset.id + ': ' + c.querySelector('.lk').innerText.replace(/\s+/g, ' ')));
  ok('hangar shows lock conditions (rank / medal, XP missing)', hg.some(t => /^gold: .*Hauptmann.*Gold/.test(t)) && hg.some(t => /XP/.test(t)) && !hg.some(t => t.startsWith('retro')), hg.join(' | '));
  const el = await page.$('#hangar .hg-card.locked[data-id="gold"]');
  await el?.click(); await frames(10);
  await page.screenshot({ path: `${OUT}/hangar_locks.png` });
  await page.evaluate(() => window.__tj.closeHangar?.()); await frames(4);

  // ---- ring race finish (jump to the last ring): debrief with time + medal; a gold time unlocks "Goldenes Dachl" (announced)
  await page.evaluate(() => document.getElementById('btnRace').click()); await frames(10);
  await page.evaluate(async () => {
    const R = await import('/src/race.js'), c = window.__tj, r = R.rings[R.rings.length - 1];
    R.race.idx = R.rings.length - 1; c.game.t = 195;
    c.plane.pos.copy(r.p); c.plane.onGround = false; c.plane.gear = false; c.plane.gearPos = 0; c.plane.vel.set(0, 0, -200); c.plane.alive = true;
  });
  await page.waitForFunction(() => window.__tj.debrief.open, { timeout: 20000, polling: 100 }).catch(() => {});
  st = await page.evaluate(() => ({ open: window.__tj.debrief.open, last: window.__tj.debrief.last, text: document.getElementById('debrief').innerText, medal: window.__tj.save.get('medals.race'), gold: window.__tj.liveryUnlocked('gold') }));
  ok('race finish -> debrief with time + gold medal', st.open && st.last?.end === 'race' && st.last.medal === 'gold' && st.medal === 'gold', st.text.replace(/\s+/g, ' ').slice(0, 220));
  ok('gold time unlocks Goldenes Dachl, announced on the card', st.gold && /Freigeschaltet/i.test(st.text) && /Goldenes Dachl/i.test(st.text));
  await page.screenshot({ path: `${OUT}/debrief_race.png` });
  await page.keyboard.press('Escape'); await frames(4);

  // ---- reload: everything comes back from tiroljet.v1
  await page.evaluate(() => window.__tj.save.flush());
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.logbook, { timeout: 120000, polling: 250 });
  const after = await page.evaluate(() => ({ log: window.__tj.save.get('logbook', []).length, xp: window.__tj.save.get('xp'), q: window.__tj.quality.level, rank: document.getElementById('rankBar').textContent }));
  ok('reload keeps logbook, XP, settings', after.log === 3 && after.xp > xp1 && after.q === 'low', JSON.stringify(after));
  ok('no page errors', errors.length === 0, errors.slice(0, 5).join(' || '));
} catch (e) { ok('run', false, String(e.stack || e)); }
finally { await browser.close(); }
console.log(fails.length ? `plumbing: ${fails.length} FAIL` : 'plumbing: all pass');
process.exit(fails.length ? 1 : 0);
