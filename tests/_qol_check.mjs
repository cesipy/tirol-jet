// Headless check of the quality-of-life features: free-flight start over Munich (hold until streaming settles), moving-map zoom
// 8 / 25 / 80 km (screenshots of the map), auto-pause on blur, quick restart (key 9), Shift+Tab / Shift+I keep the throttle,
// M persists the sound. node tests/_qol_check.mjs [outDir]   (server: python3 -m http.server 8766 --bind 127.0.0.1)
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
  await page.evaluateOnNewDocument(() => { localStorage.setItem('tiroljet_tutorial_done', '1'); localStorage.setItem('tiroljet_start', 'muc'); localStorage.removeItem('tiroljet_minizoom'); });
  await page.goto('http://127.0.0.1:8766/?q=low', { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.ui, { timeout: 120000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const st = () => page.evaluate(() => { const T = window.__tj, p = T.plane, ll = T.world.world2ll(p.pos.x, p.pos.z);
    return { mode: T.game.mode, paused: T.game.paused, menu: document.getElementById('menu').style.display, hold: !!T.startHold(), lat: +ll.lat.toFixed(3), lon: +ll.lon.toFixed(3),
      agl: Math.round(p.pos.y - T.world.heightAt(p.pos.x, p.pos.z)), hdg: Math.round((Math.atan2(p.fwd.x, -p.fwd.z) * 180 / Math.PI + 360) % 360), alive: p.alive,
      onGround: p.onGround, thr: +p.throttle.toFixed(3), pending: T.streaming.pending(), start: T.game.start, t: +T.game.t.toFixed(1) }; });

  // ---- Munich start: holds behind #holdScreen, then flies south ~1000 m AGL
  ok('start setting restored from localStorage', (await st()).start === 'muc');
  const t0 = Date.now();
  await page.click('#btnFree');
  await frames(3);
  let s = await st();
  ok('Munich start holds (paused, hold screen) while streaming', s.paused && s.hold && await page.$eval('#holdScreen', e => !e.hidden), JSON.stringify(s));
  await page.waitForFunction(() => !window.__tj.startHold(), { timeout: 30000, polling: 200 });
  s = await st();
  ok('hold ends, game runs', !s.paused && s.mode === 'free', `${((Date.now() - t0) / 1000).toFixed(1)} s, pending ${s.pending}, ${JSON.stringify(await page.evaluate(() => window.__tj.lastHold))}`);
  ok('spawned over Munich, ~1000 m AGL, heading south', Math.abs(s.lat - 48.16) < 0.03 && Math.abs(s.lon - 11.575) < 0.03 && s.agl > 800 && s.agl < 1200 && Math.abs(s.hdg - 180) < 5, JSON.stringify(s));
  await frames(30);
  await page.screenshot({ path: `${OUT}/qol_munich_start.png` });

  // ---- minimap zoom: key 5 cycles 8 -> 25 -> 80 -> 8 km, persisted
  const clip = await page.$eval('#minimap', e => { const r = e.getBoundingClientRect(); return { x: r.x - 4, y: r.y - 4, width: r.width + 8, height: r.height + 8 }; });
  for (const km of [8, 25, 80]) {
    const r = await page.evaluate(() => window.__tj.minimap.range);
    ok(`minimap range ${km} km`, r === km * 1000, `range ${r}`);
    await frames(6);
    await page.screenshot({ path: `${OUT}/qol_minimap_${km}km.png`, clip });
    await page.keyboard.press('Digit5'); await frames(2);
  }
  ok('minimap back to 8 km after 3 presses', await page.evaluate(() => window.__tj.minimap.range) === 8000);
  await page.keyboard.press('Digit5');
  ok('minimap zoom persisted (save profile)', await page.evaluate(() => window.__tj.save.get('settings.minizoom')) === 1);
  await page.evaluate(() => window.__tj.minimap.setZoom(0));

  // ---- Shift+Tab / Shift+I leave the throttle alone (hold Shift a few frames first)
  let thr0 = (await st()).thr;
  await page.keyboard.down('ShiftLeft'); await frames(8); await page.keyboard.press('Tab'); await frames(8); await page.keyboard.up('ShiftLeft'); await frames(2);
  ok('Shift+Tab keeps the throttle', Math.abs((await st()).thr - thr0) < 0.005, `${thr0} -> ${(await st()).thr}`);
  const inv0 = await page.evaluate(() => window.__tj.game.invert);
  thr0 = (await st()).thr;
  await page.keyboard.press('KeyI'); await frames(2);
  ok('plain I does not invert', await page.evaluate(() => window.__tj.game.invert) === inv0);
  await page.keyboard.down('ShiftLeft'); await frames(4); await page.keyboard.press('KeyI'); await frames(4); await page.keyboard.up('ShiftLeft'); await frames(2);
  ok('Shift+I inverts + message, throttle kept', await page.evaluate(() => window.__tj.game.invert) !== inv0 && /Pitch/.test(await page.$eval('#msg', e => e.textContent)) && Math.abs((await st()).thr - thr0) < 0.005);
  await page.keyboard.down('ShiftLeft'); await page.keyboard.press('KeyI'); await page.keyboard.up('ShiftLeft');   // back

  // ---- M persists sound
  await page.keyboard.press('KeyM'); await frames(2);
  const snd = await page.evaluate(() => [window.__tj.save.get('settings.sound'), window.__tj.audio.on, document.getElementById('setSound').getAttribute('aria-pressed')]);
  ok('M writes settings.sound + menu switch in sync', snd[0] === !!snd[1] && snd[2] === String(snd[1]), JSON.stringify(snd));
  await page.keyboard.press('KeyM');

  // ---- auto-pause on blur
  await page.evaluate(() => window.dispatchEvent(new Event('blur'))); await frames(2);
  s = await st();
  ok('blur in flight opens the pause menu', s.paused && s.menu === 'flex' && await page.$eval('#restart', e => e.style.display) === 'block');
  await page.screenshot({ path: `${OUT}/qol_pause_menu.png` });
  await page.click('#resume'); await frames(2);
  await page.keyboard.press('KeyO'); await frames(2);   // photo mode: no auto-pause
  await page.evaluate(() => window.dispatchEvent(new Event('blur'))); await frames(2);
  ok('blur in photo mode does not open the menu', (await st()).menu === 'none');
  await page.keyboard.press('KeyO'); await frames(2);

  // ---- restart: 9 asks, 9 again restarts (game time resets, back over Munich)
  await frames(60);
  const tBefore = (await st()).t;
  await page.keyboard.press('Digit9'); await frames(2);
  ok('first 9 only asks', (await st()).t >= tBefore && /Neu starten|Restart/.test(await page.$eval('#msg', e => e.textContent)));
  await page.keyboard.press('Digit9'); await frames(2);
  s = await st();
  ok('second 9 restarts the mode', s.mode === 'free' && s.t < 0.5 && (s.hold || !s.paused), JSON.stringify(s));
  await page.waitForFunction(() => !window.__tj.startHold(), { timeout: 30000, polling: 200 });
  // restart from the pause menu, LOWI start
  await page.evaluate(() => window.__tj.ui.setStart('lowi'));
  await page.keyboard.press('Escape'); await frames(2);
  await page.click('#restart'); await frames(3);
  s = await st();
  ok('menu restart with LOWI start -> on the runway', s.onGround && !s.paused && s.menu === 'none', JSON.stringify(s));

  // ---- streaming note toggles with the pending count (hysteresis)
  const note = await page.evaluate(() => ({ ...window.__tj.streaming.note }));
  ok('streaming note state readable', typeof note.on === 'boolean', JSON.stringify(note));
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' || '));
} catch (e) { console.error(e); fails.push('exception'); }
finally { await browser.close(); }
console.log(fails.length ? `FAIL: ${fails.join(', ')}` : 'ALL OK');
process.exit(fails.length ? 1 : 0);
