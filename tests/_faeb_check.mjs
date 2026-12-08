// Headless check of the FAEB (fuel-air explosive bomb) in combat mode, real GPU (Metal), medium quality.
//  N cycles GP -> CLU -> FAEB (HUD "BMB 1/1 FAEB") · live mass +950 kg · FAEB released (ctx.bombs.drop, CCIP solution
//  aligned on the armoured train of wave 4) · impact countdown · BLAST DANGER (warn + HUD) when the jet is put within 2.7 km
//  · units inside 1.3 km destroyed (by: 'faeb'), outside alive · shock front reaches the jet ('faebShock', jolt, no damage
//  beyond 1.1 km) · screenshots from ~4 km (flash, whiteout, dome, plume at ~3 / 10 / 20 / 40 s) + a GP blast for comparison ·
//  synced full-frame render ms (baseline / GP at 3 s / FAEB plume at 3, 10, 20 s) · no frame spike right after the burst
//  (crater / scorch spread over the next frames, HUD glyphs pre-warmed) · refill at LOWI restores 1 FAEB.
// node tests/_faeb_check.mjs [outDir]   (server: python3 -m http.server 8766 --bind 127.0.0.1)
// env: TJ_Q (default medium), TJ_TOD (default dusk)
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
const OUT = process.argv[2] || '.';
mkdirSync(OUT, { recursive: true });
const Q = process.env.TJ_Q || 'medium', TOD = process.env.TJ_TOD || 'dusk';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'], defaultViewport: { width: 1280, height: 800 } });
const bye = async c => { try { await browser.close(); } catch {} process.exit(c); };
process.on('SIGINT', () => bye(130));
const fails = [], ok = (name, cond, detail = '') => { console.log(`${cond ? '✔' : '✖'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) fails.push(name); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e.stack || e).split('\n').slice(0, 3).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 300)); });
  await page.evaluateOnNewDocument(() => {
    if (sessionStorage.getItem('fb_seeded')) return; sessionStorage.setItem('fb_seeded', '1');
    localStorage.clear();
    localStorage.setItem('tiroljet.v1', JSON.stringify({ v: 1, settings: { difficulty: 'easy', start: 'lowi', fuel: 'real', killcam: false }, hints: { tutorialDone: true, gputipDismissed: true }, meta: { migrated: [] } }));
  });
  await page.goto(`http://127.0.0.1:8766/?q=${Q}&tod=${TOD}&noautopause&novoice`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__tj && !document.getElementById('loading') && window.__tj.combat && window.__tj.bombs && window.__tj.blast && window.__tj.deferredReady, { timeout: 180000, polling: 250 });
  const frames = n => page.evaluate(n => new Promise(r => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const G = (fn, ...a) => page.evaluate(fn, ...a);
  await G(() => { window.__ev = []; window.__tj.on('*', (d, n) => { if (n !== 'gunFire') window.__ev.push([n, d]); }); });
  await page.click('#btnCombat'); await frames(5);
  // test-only: enemy fire cannot down the jet (only the FAEB shock may hurt it), no dynamic resolution (stable timings)
  await G(() => {
    const T = window.__tj, dmg = T.player.damage.bind(T.player);
    T.player.damage = (a, src, p) => (src === 'faeb' ? dmg(a, src, p) : undefined);
    T.quality.dynamicRes = false; T.perf.renderScale = 1; if (T.perf.dyn) T.perf.dyn.scale = 1;
  });
  const airborne = (x, y, z, hdg, spd) => G((x, y, z, hdg, spd) => {
    const T = window.__tj, p = T.plane, THREE = T.THREE, D = Math.PI / 180;
    p.pos.set(x, y, z); p.q.setFromEuler(new THREE.Euler(0, -hdg * D, 0, 'YXZ'));
    p.fwd.set(Math.sin(hdg * D), 0, -Math.cos(hdg * D)); p.up.set(0, 1, 0); p.right.set(Math.cos(hdg * D), 0, Math.sin(hdg * D));
    p.vel.copy(p.fwd).multiplyScalar(spd); p.speed = spd; p.onGround = false; p.gear = false; p.gearPos = 0; p.parkBrake = false;
    p.throttle = 0.75; p.engine = 0.8; p.rates.set(0, 0, 0); p.airT = 30;
  }, x, y, z, hdg, spd);
  { const p = await G(() => { const p = window.__tj.plane.pos; return [p.x, p.z]; }); const h = await G((x, z) => window.__tj.world.heightAt(x, z), p[0], p[1]); await airborne(p[0], h + 1500, p[1], 80, 230); }
  await sleep(1500);

  // ---- N cycles the payload, HUD indicator, mass
  const mode0 = await G(() => window.__tj.bombs.mode);
  await page.keyboard.press('n'); await frames(2);
  const mode1 = await G(() => window.__tj.bombs.mode);
  await page.keyboard.press('n');
  await page.waitForFunction(() => /FAEB/.test(document.getElementById('stats').innerText), { timeout: 3000, polling: 50 }).catch(() => {});
  let st = await G(() => { const T = window.__tj; return { mode: T.bombs.mode, stock: T.bombs.faebStock, stats: document.getElementById('stats').innerText.replace(/\s+/g, ' '), mass: T.plane.mass }; });
  ok('N cycles GP -> CLU -> FAEB; HUD "BMB 1/1 FAEB"', mode0 === 'GP' && mode1 === 'CLU' && st.mode === 'FAEB' && /BMB\s*1\/1 FAEB/.test(st.stats), JSON.stringify({ mode0, mode1, ...st }));
  const mass0 = st.mass;

  // ---- wave 4: the armoured train (8 cars, 22 m pitch), no fighters
  await G(() => { const c = window.__tj.combat; c.startWave(4); c.state.fighterQueue = 0; c.state.aceQueue = 0; });
  await sleep(2500);
  st = await G(() => { const c = window.__tj.combat, t = c.train; return { cars: c.units.filter(u => u.active && u.alive && u.train).length, v: t?.v, loco: !!t?.loco }; });
  ok('wave 4: armoured train on the rails', st.cars >= 6 && st.loco, JSON.stringify(st));

  // ---- camera for the screenshots: debug camera ~2.3 km to the side of the aim point (set before the burst: whiteout
  // and sound are camera-relative). Aim point A: ~1,210 m ahead of where the loco will be at impact (the last cars outside 1.3 km).
  const plan = await G(() => {
    const T = window.__tj, c = T.combat, loco = c.train.loco, v = loco.vel.clone(); v.y = 0;
    const dir = v.lengthSq() > 0.01 ? v.clone().normalize() : new T.THREE.Vector3(-1, 0, 0);
    const hdg = Math.atan2(dir.x, -dir.z) * 180 / Math.PI;
    return { dir: [dir.x, dir.z], hdg, loco: [loco.pos.x, loco.pos.y, loco.pos.z], v: loco.vel.length() };
  });
  // jet on the train's track direction, 1300 m above the ground at the aim point, 220 m/s, CCIP solution on A (in-page,
  // synchronous: release state -> predictImpact with the FAEB drag -> shift the jet; then ctx.bombs.drop() = key V)
  const drop = await G(plan => {
    const T = window.__tj, B = T.bombs, p = T.plane, THREE = T.THREE, V3 = THREE.Vector3, D = Math.PI / 180;
    const dir = new V3(plan.dir[0], 0, plan.dir[1]), loco = T.combat.train.loco;
    const rp = new V3(), rv = new V3(), re = new V3(), out = new V3();
    let tti = 12, A = new V3();
    for (let it = 0; it < 6; it++) {
      A.copy(loco.pos).addScaledVector(loco.vel, tti).addScaledVector(dir, 1210); A.y = T.world.heightAt(A.x, A.z);
      if (it === 0) { p.pos.copy(A).addScaledVector(dir, -2400); p.pos.y = A.y + 1300; }
      p.q.setFromEuler(new THREE.Euler(0, -plan.hdg * D, 0, 'YXZ'));
      p.fwd.copy(dir); p.up.set(0, 1, 0); p.right.set(Math.cos(plan.hdg * D), 0, Math.sin(plan.hdg * D));
      p.vel.copy(dir).multiplyScalar(220); p.speed = 220; p.rates.set(0, 0, 0); p.onGround = false; p.airT = 30;
      B.releaseState(p, rp, rv, re, true);
      tti = B.predictImpact(rp, rv, out, re, 60, B.FAEB.dragK);
      p.pos.x += A.x - out.x; p.pos.z += A.z - out.z;
    }
    B.releaseState(p, rp, rv, re, true); tti = B.predictImpact(rp, rv, out, re, 60, B.FAEB.dragK);
    window.__A = A.clone();
    window.__faeb = { t0: null, hitShock: null, snap: null };
    // snapshot of every unit at the moment of the burst (bombImpact is emitted before the kills)
    T.on('bombImpact', d => {
      if (!d.faeb) return;
      window.__faeb.t0 = T.blast.now;
      window.__faeb.snap = T.combat.units.filter(u => u.active && (u.alive || u.wreckT > 0)).map(u => ({
        id: u.kind + u.idx + (u.ci ?? ''), kind: u.kind, alive: u.alive, inTunnel: !!u.inTunnel, d: u.pos.distanceTo(d.pos), agl: u.pos.y - T.world.heightAt(u.pos.x, u.pos.z), ref: u }));
    });
    // first-burst hitch: ctx.blast CPU time + the frame intervals right after the burst (shader links would show here)
    T.blast = new Proxy(T.blast, { apply(f, th, a) { const t = performance.now(), r = f(...a); if (a[1]?.kind === 'faeb') window.__faeb.blastMs = performance.now() - t; return r; } });
    window.__fd = []; window.__fdPre = [];
    { let last = performance.now(); const f = () => { const n = performance.now(), F = window.__faeb;
      if (F.t0 == null) { window.__fdPre.push(n - last); if (window.__fdPre.length > 60) window.__fdPre.shift(); }
      else if (!T.game.paused && window.__fd.length < 8) window.__fd.push(n - last);
      last = n; if (window.__fd.length < 8) requestAnimationFrame(f); }; requestAnimationFrame(f); }
    T.on('faebShock', d => { window.__faeb.hitShock = { ...d, jolt: T.flightFx.state.shake, turb: T.flightFx.state.turb, now: T.blast.now }; });
    const m0 = p.mass;
    B.drop();
    const fb = B.bombs.find(b => b.alive && b.faeb);
    return { tti, err: Math.hypot(out.x - A.x, out.z - A.z), dropped: !!fb, stock: B.faebStock, A: [A.x, A.y, A.z], m0 };
  }, plan);
  ok('FAEB released on the CCIP solution', drop.dropped && drop.stock === 0 && drop.err < 5 && drop.tti > 8, JSON.stringify(drop));
  await frames(10);
  st = await G(() => { const T = window.__tj; return { tti: T.bombs.faeb.tti, mass: T.plane.mass, stats: document.getElementById('stats').innerText.replace(/\s+/g, ' ') }; });
  ok('impact countdown running; mass -950 kg; HUD 0/1 FAEB', st.tti > 5 && st.tti < drop.tti && Math.abs(mass0 - st.mass - 950) < 30 && /0\/1 FAEB/.test(st.stats), JSON.stringify({ ...st, mass0 }));

  // screenshot camera: ~4 km from the aim point (perpendicular to the track), 500 m above it (above the local ground too)
  await G(() => {
    const T = window.__tj, A = window.__A, dir = T.bombs.faeb.last ? T.bombs.faeb.last.vel.clone().setY(0).normalize() : new T.THREE.Vector3(1, 0, 0);
    const side = new T.THREE.Vector3(-dir.z, 0, dir.x);
    let best = null;
    for (const s of [1, -1]) {
      const x = A.x + side.x * 3900 * s - dir.x * 900, z = A.z + side.z * 3900 * s - dir.z * 900, g = T.world.heightAt(x, z);
      if (!best || g < best.g) best = { x, z, g };
    }
    T.blast.cam = { p: [best.x, Math.max(best.g + 120, A.y + 500), best.z], look: [A.x, A.y + 950, A.z] };
  });
  // render cost: N synced full frames (ctx.render + 1-pixel readback), median ms
  const renderMs = () => G(() => {
    const T = window.__tj, gl = T.renderer.getContext(), px = new Uint8Array(4), ts = [];
    for (let i = 0; i < 24; i++) { const t = performance.now(); T.render(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); ts.push(performance.now() - t); }
    ts.sort((a, b) => a - b); return +ts[12].toFixed(2);
  });
  const ms = {};
  await frames(20);
  ms.baseline = await renderMs();
  // GP comparison: one Mk-82 blast.js explosion near the aim point (visuals only), 3 s later
  await G(() => { const T = window.__tj, A = window.__A; window.__gp0 = T.blast.now; T.blast({ x: A.x, y: A.y, z: A.z }, { kind: 'he', energy: 1 }); });
  await page.waitForFunction(() => window.__tj.blast.now - window.__gp0 >= 3, { timeout: 20000, polling: 'raf' });
  await G(() => { window.__tj.game.paused = true; }); await frames(3);
  ms.gp3 = await renderMs();
  await page.screenshot({ path: `${OUT}/gp_3s.png` });
  await G(() => { window.__tj.game.paused = false; });
  // jet into the danger zone ~3 s before impact: 2.6 km short of the impact, 500 m up, 150 m/s along the track (the shock
  // meets it ~1.6 km out: inside the danger radius, outside the 1.1 km damage radius)
  await page.waitForFunction(() => { const f = window.__tj.bombs.faeb; return f.tti >= 0 && f.tti < 3.2; }, { timeout: 30000, polling: 'raf' });
  await G(() => {
    const T = window.__tj, p = T.plane, b = T.bombs.bombs.find(b => b.alive && b.faeb), dir = b.vel.clone().setY(0).normalize(), D = 180 / Math.PI;
    const hdg = Math.atan2(dir.x, -dir.z) * D;
    p.pos.copy(b.impact).addScaledVector(dir, -2600); p.pos.y = b.impact.y + 500;
    p.q.setFromEuler(new T.THREE.Euler(0, -hdg / D, 0, 'YXZ')); p.fwd.copy(dir); p.vel.copy(dir).multiplyScalar(150); p.speed = 150; p.rates.set(0, 0, 0);
    T.blast.reset();   // clear the GP comparison smoke (render cost of the FAEB alone)
    // test-only: the train's SAM car may fire at the jet out here (its MISSILE warning outranks BLAST DANGER): its missiles go
    // unguided, and enemy fire cannot doom the jet (only the FAEB shock may hurt it)
    if (T.eject) T.eject.doom = () => {};
    const unguide = () => { for (const m of T.combat.emsl) if (m.on) m.guided = false; if (!window.__noSam) requestAnimationFrame(unguide); }; unguide();
    T.player.reset();
  });
  await page.waitForFunction(() => /BLAST DANGER/.test(document.getElementById('warn').textContent), { timeout: 3000, polling: 30 }).catch(() => {});
  st = await G(() => ({ w: window.__tj.warning?.(), msl: window.__tj.combat.emsl.filter(m => m.on).map(m => m.guided), danger: window.__tj.bombs.faeb.danger, dist: window.__tj.bombs.faeb.dangerDist, warn: document.getElementById('warn').textContent, tti: window.__tj.bombs.faeb.tti }));
  // (#warn shows one line: a missile / SAM lock warning from the train's SAM car outranks BLAST DANGER by design)
  ok('BLAST DANGER while within 2.7 km of the predicted impact (warning + HUD)', st.danger && st.dist < 2700 && (/BLAST DANGER/.test(st.warn) || /^(MISSILE|SAM LOCK)$/.test(st.w)), JSON.stringify(st));
  await page.screenshot({ path: `${OUT}/danger_hud.png` });   // (debug camera: HUD text over the side view)

  // detonation sequence: the page pauses itself right when blast.now - t0 crosses each mark
  const marks = [['flash', 0.12], ['whiteout', 0.3], ['dome', 0.75], ['dome_late', 1.3], ['mushroom_3s', 3], ['mushroom_10s', 10], ['mushroom_20s', 20], ['mushroom_40s', 40]];
  await G(marks => {
    const T = window.__tj; window.__marks = marks.map(m => m[1]); window.__hit = -1;
    const f = () => {
      const F = window.__faeb;
      if (F.t0 != null && window.__marks.length && !T.game.paused && T.blast.now - F.t0 >= window.__marks[0]) { T.game.paused = true; window.__hit = T.blast.now - F.t0; window.__marks.shift(); }
      if (window.__marks.length) requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  }, marks);
  const wo = {}; let st10 = null;
  for (const [name, t] of marks) {
    await page.waitForFunction(() => window.__tj.game.paused, { timeout: 60000, polling: 'raf' });
    await frames(2);
    const info = await G(() => ({ at: +window.__hit.toFixed(2), flash: window.__tj.post.flash.gain, veil: window.__tj.post.flash.veil, st: window.__tj.blast.stats() }));
    wo[name] = info;
    if (t >= 3) ms['faeb' + t] = await renderMs();
    await page.screenshot({ path: `${OUT}/faeb_${name}.png` });
    console.log(`  shot ${name} at +${info.at}s  exposure gain ${info.flash.toFixed(2)} veil ${info.veil.toFixed(2)}  puffs fast ${info.st.fast} slow ${info.st.slow} dome ${info.st.dome}`);
    if (name === 'mushroom_10s') {   // shock long past the jet: record its state, then climb away (no terrain in the next 30 s)
      st10 = await G(() => ({ danger: window.__tj.bombs.faeb.danger, alive: window.__tj.plane.alive }));
      await G(() => { const p = window.__tj.plane; p.pos.y += 2500; });
    }
    if (name === 'dome') {   // kills + shock checks (sim frozen)
      const r = await G(() => {
        const F = window.__faeb, FA = window.__tj.bombs.FAEB;
        const rows = F.snap.filter(u => u.alive && !u.inTunnel).map(u => {
          const inside = u.d < FA.killR && (u.kind !== 'heli' || u.agl < FA.heliAgl) && u.kind !== 'fighter' && u.kind !== 'ace' && u.kind !== 'bomber';
          return { id: u.id, d: Math.round(u.d), inside, dead: !u.ref.alive };
        });
        const kills = window.__ev.filter(e => e[0] === 'kill' && e[1].by === 'faeb').length;
        return { rows, kills, feed: window.__tj.combat.feed.map(e => e.text).slice(-3), cap: window.__tj.radioCaption?.text };
      });
      const inside = r.rows.filter(x => x.inside), outside = r.rows.filter(x => !x.inside);
      ok('units inside 1.3 km destroyed', inside.length > 0 && inside.every(x => x.dead), JSON.stringify(inside));
      ok('units outside 1.3 km untouched (incl. ground units just outside)', outside.some(x => x.d < 2500) && outside.every(x => !x.dead), JSON.stringify(outside.slice(0, 8)));
      ok("kill events by: 'faeb' = units inside; feed / caption 'FAEB — Volltreffer'", r.kills === inside.length && r.feed.some(t => /FAEB/.test(t)) && /FAEB — Volltreffer/.test(r.cap || ''), JSON.stringify({ kills: r.kills, feed: r.feed, cap: r.cap }));
    }
    await G(() => { window.__tj.game.paused = false; });
  }
  ok('whiteout: exposure spike near 0.3 s, gone after the decay', wo.whiteout.flash > 2 && wo.flash.flash > 1.05 && wo.mushroom_3s.flash < 1.05, JSON.stringify({ flash: wo.flash.flash, wo: wo.whiteout.flash, d: wo.dome.flash, m3: wo.mushroom_3s.flash }));
  ok('dome visible during the first ~8 s (3 km), plume lingers at 20 s and 40 s', wo.dome.st.dome && wo.mushroom_3s.st.dome && !wo.mushroom_10s.st.dome && wo.mushroom_20s.st.slow > 150 && wo.mushroom_40s.st.slow > 100,
    JSON.stringify({ d: wo.dome.st.dome, d3: wo.mushroom_3s.st.dome, d10: wo.mushroom_10s.st.dome, slow20: wo.mushroom_20s.st.slow, slow40: wo.mushroom_40s.st.slow }));
  const sh = await G(() => window.__faeb.hitShock);
  ok('shock front reached the jet: shake + buffet, no damage beyond 1.1 km', !!sh && sh.dist > 1100 && sh.dist < 2700 && sh.jolt > 0.002 && sh.turb > 0.05 && sh.dmg === 0, JSON.stringify(sh));
  st = st10;
  ok('BLAST DANGER cleared after the shock passed; jet alive', !st.danger && st.alive, JSON.stringify(st));

  // ---- frame time
  console.log('render ms (median of 24 synced frames, q=' + Q + '):', JSON.stringify(ms));
  ok('FAEB plume render cost close to a GP explosion (≤ GP + 3 ms at 3 s)', ms.faeb3 <= ms.gp3 + 3, JSON.stringify(ms));
  const hitch = await G(() => { const pre = [...window.__fdPre].sort((a, b) => a - b); return { blastMs: +(window.__faeb.blastMs || 0).toFixed(2), after: window.__fd.map(x => +x.toFixed(1)), preMedian: +pre[pre.length >> 1].toFixed(1), preMax: +pre[pre.length - 1].toFixed(1) }; });
  console.log('first FAEB burst: ctx.blast CPU ms + frame intervals (ms) right after vs before:', JSON.stringify(hitch));
  ok('no hitch on the first FAEB (frames after the burst < 1.6x the median before, ≤ 27 ms)', Math.max(...hitch.after.slice(0, 6)) < Math.max(27, 1.6 * hitch.preMedian), JSON.stringify(hitch));

  // ---- refill at LOWI: stop on the runway -> ground service -> 1/1 FAEB again
  // (the respawn already refills everything: take 300 kg of fuel so the ground service has work, else 'refuel' never comes)
  await G(() => { window.__noSam = true; const T = window.__tj; T.blast.cam = null; window.__ev.length = 0; T.spawnPlane('combat'); T.plane.alive = true; T.game.paused = false; T.fuel.state.fuel -= 300; });
  await page.waitForFunction(() => window.__ev.some(e => e[0] === 'refuel'), { timeout: 25000, polling: 100 }).catch(() => {});
  await frames(5);
  st = await G(() => { const T = window.__tj; return { refuel: window.__ev.some(e => e[0] === 'refuel'), stock: T.bombs.faebStock, mass: T.plane.mass, stats: document.getElementById('stats').innerText.replace(/\s+/g, ' ') }; });
  ok('LOWI ground service restores 1 FAEB (+950 kg)', st.refuel && st.stock === 1 && /1\/1 FAEB/.test(st.stats), JSON.stringify(st));
  ok('no page errors', errors.length === 0, errors.slice(0, 6).join(' || '));
} catch (e) { console.error('✖ aborted', e); fails.push('aborted'); }
console.log(fails.length ? `FAIL (${fails.length}): ${fails.join(', ')}` : 'ALL PASS');
await bye(fails.length ? 1 : 0);
