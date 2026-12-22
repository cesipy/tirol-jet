// Combat polish logic: radio callout gate, gun lead solution (exact for the straight-flying rounds), missile salvo lock.
// Luftkampf (combat.js): wave spec incl. bomber / train / night waves, night visibility rule, wingman kills, train route +
// escape, searchlight lock rule, ace overshoot on a Cobra.
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: ctxMod } = await tryImport('ctx.js');
const { mod: mix } = await tryImport('audio/mix.js');
await tryImport('input.js');
const { mod: wpn, err } = await tryImport('weapons.js');
const { mod: cmb, err: cmbErr } = await tryImport('combat.js');
const { ctx, THREE } = ctxMod;
if (wpn) { ctx.gunLead = wpn.gunLead; ctx.salvo = wpn.salvo; }
const V = (x, y, z) => new THREE.Vector3(x, y, z);

test('radio gate: per-callout cooldown, unknown kinds refused', { skip: !mix?.makeRadioGate && 'no makeRadioGate' }, () => {
  const g = mix.makeRadioGate();
  assert.equal(g('fox2', 10), true);
  assert.equal(g('fox2', 10.5), false, 'second Fox Two of the same salvo is swallowed');
  assert.equal(g('splash', 10.5), true, 'other callouts are independent');
  assert.equal(g('fox2', 10 + mix.RADIO.fox2.cd + 0.01), true);
  assert.equal(g('bogus', 99), false);
  for (const k of ['fox2', 'splash', 'missile', 'winchester']) assert.ok(mix.RADIO[k]?.say && mix.RADIO[k].beeps.length, k);
  assert.ok(mix.RADIO.missile.pri > mix.RADIO.fox2.pri, 'missile warning pre-empts Fox Two');
});

test('radio curve: odd, monotonic, ±1 at the ends', { skip: !mix?.radioCurve && 'no radioCurve' }, () => {
  const c = mix.radioCurve(257, 3);
  assert.ok(Math.abs(c[0] + 1) < 1e-6 && Math.abs(c[256] - 1) < 1e-6 && Math.abs(c[128]) < 1e-6);
  for (let i = 1; i < c.length; i++) assert.ok(c[i] > c[i - 1]);
});

// plane flying east at 250 m/s, target 800 m ahead crossing north->south at 150 m/s
function scene(tgVel) {
  const plane = { alive: true, onGround: false, doomed: false, pos: V(0, 2000, 0), vel: V(250, 0, 0), fwd: V(1, 0, 0) };
  const tg = { pos: V(800, 2030, -120), vel: tgVel, alive: true, radius: 8, kind: 'drone', hit() {} };
  ctx.plane = plane; ctx.targets.length = 0; ctx.targets.push(tg); ctx.missiles = undefined;
  return { plane, tg };
}
test('gun lead: a round fired along the solution meets the target', { skip: (err || !wpn?._test) && (err || 'no _test hooks') }, () => {
  for (const vel of [V(0, 0, 150), V(-200, 30, 80), V(0, 0, 0)]) {
    const { plane, tg } = scene(vel);
    wpn._test.updateLead(plane);
    const L = ctx.gunLead;
    assert.ok(L.valid, 'solution for a target at 800 m');
    const dir = L.aim.clone().sub(plane.pos).normalize();
    const vb = dir.clone().multiplyScalar(950).add(plane.vel);
    const bullet = plane.pos.clone().addScaledVector(vb, L.tof), target = tg.pos.clone().addScaledVector(tg.vel, L.tof);
    assert.ok(bullet.distanceTo(target) < 0.5, `miss distance ${bullet.distanceTo(target).toFixed(2)} m for vel ${vel.toArray()}`);
    // the nose is pointed at the target, not the lead point: no SHOOT cue for a crossing target
    if (vel.lengthSq() > 0) assert.equal(L.shoot, false);
  }
  // nose on the solution → SHOOT
  const { plane } = scene(V(0, 0, 150));
  wpn._test.updateLead(plane); plane.fwd.copy(ctx.gunLead.aim).sub(plane.pos).normalize();
  wpn._test.updateLead(plane);
  assert.equal(ctx.gunLead.shoot, true);
  // out of range / behind: nothing
  const s2 = scene(V(0, 0, 0)); s2.tg.pos.set(1500, 2000, 0); wpn._test.updateLead(s2.plane); assert.equal(ctx.gunLead.valid, false, 'beyond 1.2 km');
  const s3 = scene(V(0, 0, 0)); s3.tg.pos.set(-600, 2000, 0); wpn._test.updateLead(s3.plane); assert.equal(ctx.gunLead.valid, false, 'behind');
});

test('cannon: aimed rounds hit a ground target at any frame rate, one behind a ridge is covered', { skip: (err || !wpn?._test?.bullets) && (err || 'no _test.bullets') }, () => {
  const had = { world: ctx.world, plane: ctx.plane, fx: ctx.fx, audio: ctx.audio, on: ctx.input.keys.Space }, B = wpn._test.bullets, own = B.splice(0);
  for (let i = 0; i < 40; i++) B.push({ m: { position: V(0, 0, 0), quaternion: { copy() {} }, visible: false }, v: V(0, 0, 0), life: 0 });
  ctx.fx = { impact() {} }; ctx.audio = { burst() {}, at() {} }; ctx.game.paused = false;
  const strafe = (dt, ridge) => {   // 15° dive at 230 m/s from 900 m, nose held on the target: rounds fired, hits
    let hits = 0, fired = 0; const off = ctx.on('gunFire', () => fired++), tg = { pos: V(0, 602, 0), vel: V(0, 0, 0), alive: true, radius: 5, kind: 'vehicle', hit() { hits++; } };
    ctx.world = { heightAt: (x, z) => (ridge && z > 20 && z < 60 ? 680 : 600), places: [] }; ctx.targets.length = 0; ctx.targets.push(tg);
    const dir = V(0, -Math.sin(0.2618), -Math.cos(0.2618)), P = { alive: true, onGround: false, doomed: false, pos: V(0, 602, 0).addScaledVector(dir, -900), vel: dir.clone().multiplyScalar(230), fwd: dir, right: V(1, 0, 0), q: {} };
    ctx.plane = P; for (const b of B) b.life = 0;
    for (let t = 0; t < 2.6; t += dt) { ctx.input.keys.Space = t < 1.5; if (t < 1.5) P.pos.addScaledVector(P.vel, dt); wpn.updateWeapons(dt, t); }
    off(); return { hits, fired };
  };
  try {
    for (const fps of [60, 30, 20, 10]) {
      const r = strafe(1 / fps); assert.ok(r.fired >= 18, `${fps} fps: ${r.fired} rounds in 1.5 s`); assert.equal(r.hits, r.fired, `${fps} fps: ${r.hits} of ${r.fired} aimed rounds hit`);
      assert.equal(strafe(1 / fps, true).hits, 0, `${fps} fps: no hits through the ridge`);
    }
  } finally { ctx.targets.length = 0; B.splice(0); B.push(...own); ctx.input.keys.Space = had.on; Object.assign(ctx, { world: had.world, plane: had.plane, fx: had.fx, audio: had.audio }); }
});

test('salvo: press fires at once; holding locks up to 4 slots (slot 1 = that missile), release fires the rest', { skip: (err || !wpn?._test) && (err || 'no _test hooks') }, () => {
  const T = wpn._test, fired = [];
  const targets = [1, 2, 3, 4, 5].map(i => ({ pos: V(1000 * i, 0, 0), vel: V(0, 0, 0), alive: true, kind: 'drone', radius: 5, hit() {} }));
  let stock = 8;
  ctx.game.mode = 'free'; ctx.game.paused = false;
  ctx.plane = { alive: true, onGround: false, doomed: false };
  ctx.input.keys.KeyX = false;
  const lock = { tgt: targets[2], locked: true };
  ctx.missiles = { canUse: () => true, inView: () => targets, inCone: () => true, inKeep: t => t.alive, lock,
    get stock() { return stock; }, fire: (tg = null) => { fired.push(tg ? targets.indexOf(tg) : 'lock'); stock--; return true; } };
  const idx = () => ctx.salvo.targets.map(s => targets.indexOf(s.tg));
  T.salvoReset();
  // tap: the missile leaves on the press, nothing more on the release
  T.salvoPress('KeyX');
  assert.deepEqual(fired, ['lock'], 'no wait for the release');
  T.updateSalvo(0.1); T.salvoRelease('KeyX'); for (let t = 0; t < 1; t += 0.05) T.updateSalvo(0.05);
  assert.deepEqual(fired, ['lock']);
  fired.length = 0;
  // hold 3 s: slot 1 = the locked target (already engaged), then nose order
  T.salvoPress('KeyX');
  for (let t = 0; t < 3; t += 0.05) T.updateSalvo(0.05);
  assert.equal(ctx.salvo.active, true);
  assert.deepEqual(idx(), [2, 0, 1, 3]);
  targets[0].alive = false;   // a locked target dies → its slot is refilled
  for (let t = 0; t < 1; t += 0.05) T.updateSalvo(0.05);
  assert.deepEqual(idx(), [2, 1, 3, 4]);
  T.salvoRelease('KeyX');
  for (let t = 0; t < 1.5; t += 0.05) T.updateSalvo(0.05);
  assert.deepEqual(fired, ['lock', 1, 3, 4], 'one missile per slot, none twice at slot 1');
  // never more missiles than on board
  fired.length = 0; stock = 2; targets[0].alive = true;
  T.salvoPress('KeyX'); for (let t = 0; t < 3; t += 0.05) T.updateSalvo(0.05);
  assert.equal(ctx.salvo.targets.length, 2);
  T.salvoRelease('KeyX'); for (let t = 0; t < 1; t += 0.05) T.updateSalvo(0.05);
  assert.equal(fired.length, 2); assert.equal(stock, 0);
  ctx.game.mode = null; ctx.missiles = undefined;
});

// ---------------------------------------------------------------- combat.js (Luftkampf) in a flat stub world
const C = cmb?._test;
const skipC = (cmbErr || !C) && (cmbErr || 'no combat _test hooks');
async function combatWorld() {
  if (ctx.combat) return C;
  const W = 128, H = 100, WM = 33800, DM = 27040, GY = 600;
  ctx.world = {
    W, H, WM, DM, X0: -WM / 2, X1: WM / 2, Z0: -DM / 2, Z1: DM / 2, CORE_Z0: -DM / 2, inMap: (x, z, m = 0) => Math.abs(x) <= WM / 2 + m && Math.abs(z) <= DM / 2 + m,
    cell: WM / W, hts: new Float32Array(W * H).fill(GY), heightAt: () => GY, triHeight: () => GY, places: [],
    RUNWAY: { a: V(-1000, GY, 0), b: V(1000, GY, 0), width: 45 },
  };
  ctx.scene = new THREE.Scene(); ctx.camera = new THREE.PerspectiveCamera(60, 1.6, 1, 50000);
  ctx.statHooks ??= [];
  ctx.plane = { alive: true, onGround: false, doomed: false, airT: 20, pos: V(0, 2600, 0), vel: V(0, 0, -220), fwd: V(0, 0, -1), cobra: null };
  await cmb.init();
  ctx.timeOfDay = { nightFactor: 0, index: 2 };
  C.setNightSetter(null);
  return C;
}
const S0 = () => { C.resetAll('combat'); C.S.phase = 'fight'; C.S.sinceSpawn = 100; ctx.game.mode = 'combat'; ctx.game.paused = false; };
const placePlane = (x, y, z, vx = 0, vz = -220) => { const P = ctx.plane; P.pos.set(x, y, z); P.vel.set(vx, 0, vz); P.fwd.copy(P.vel).normalize(); P.alive = true; P.onGround = false; P.cobra = null; };

test('combat wave spec: bomber escort waves (3, 7, 11), alternating train / SAM-complex bosses, night ops, aces', { skip: skipC }, async () => {
  await combatWorld();
  for (const d of ['easy', 'normal', 'hard']) {
    ctx.game.difficulty = d;
    const maxAir = { easy: 2, normal: 2, hard: 3 }[d];
    for (let n = 1; n <= 24; n++) {
      const sp = C.waveSpec(n);
      assert.ok(sp.region, `wave ${n} region`);
      if (n % 4 === 3) {
        assert.ok(sp.bombers >= 1 && sp.bombers <= 3 && sp.leg && sp.leg.pts.length === 3, `wave ${n} is a bomber wave (${d})`);
        assert.ok(sp.escorts >= 1 && sp.escorts <= maxAir, `escorts within maxAir (${d}, wave ${n}: ${sp.escorts})`);
        assert.equal(sp.boss, null); assert.equal(sp.train, false);
      } else assert.equal(sp.bombers, 0, `no bombers on wave ${n}`);
      if (n % 8 === 4) assert.ok(sp.train && !sp.boss, `wave ${n}: armoured train`);
      if (n % 8 === 0) assert.ok(sp.boss && !sp.train, `wave ${n}: radar / SAM complex`);
      assert.equal(sp.night, n % 5 === 0, `wave ${n} night op`);
      assert.ok(sp.aces <= sp.fighters, 'aces come out of the fighter count');
    }
    assert.ok(C.waveSpec(6).aces >= 1 && C.waveSpec(5).aces === 0, 'aces now and then in later regular waves');
  }
  ctx.game.difficulty = 'hard'; assert.equal(C.waveSpec(3).bombers, 2, 'hard: two bombers already in wave 3');
  ctx.game.difficulty = 'easy'; assert.equal(C.waveSpec(3).bombers, 1);
  ctx.game.difficulty = 'normal';
  // the drop points are the remote valley sites, never a town
  for (let n = 3; n < 15; n += 4) assert.ok(['Wattener Lizum', 'Halltal', 'Gleirschtal'].includes(C.waveSpec(n).leg.site));
});

test('combat bomber wave: bombers fly their leg high above the terrain, escorts hold station until the player comes', { skip: skipC }, async () => {
  await combatWorld(); S0();
  placePlane(0, 2600, 9000);   // far away from the Karwendel leg
  C.startWave(3);
  const bombers = C.pool.bomber.filter(u => u.active), aces = C.pool.ace.filter(u => u.active);
  assert.equal(bombers.length, C.waveSpec(3).bombers); assert.equal(aces.length, C.waveSpec(3).escorts);
  assert.ok(aces.every(a => a.escort && bombers.includes(a.escort)));
  assert.ok(bombers.every(b => ctx.targets.includes(b.target) && b.target.name === 'BOMBER' && b.target.radius >= 15));
  const p0 = bombers[0].pos.clone();
  for (let i = 0; i < 400; i++) C.sim(0.05);   // 20 s
  const b = bombers[0];
  assert.ok(b.alive && b.active, 'still flying');
  assert.ok(b.pos.distanceTo(p0) > 20 * 120, `moved ${b.pos.distanceTo(p0).toFixed(0)} m`);
  assert.ok(b.pos.y - 600 >= 1350, `AGL ${(b.pos.y - 600).toFixed(0)}`);
  assert.ok(Math.abs(b.V - 140) < 10);
  assert.ok(aces.every(a => a.ai === 0 && a.pos.distanceTo(a.escort.pos) < 4000), 'escorts on station (CAP) next to the bomber');
  // damage: missiles count once per frame on a bomber; ~3 missiles
  C.S.frame = 1000; b.target.hit('missile'); b.target.hit('missile');
  assert.equal(b.hp, 360 - 120, 'direct hit + splash in one frame = one missile');
  assert.ok(aces.every(a => a.ai !== 0), 'escorts break off and engage once the bomber is hit');
  C.S.frame++; b.target.hit('missile'); C.S.frame++; b.target.hit('missile');
  assert.equal(b.alive, false); assert.equal(b.falling, true, 'burning wreck falls');
  for (let i = 0; i < 2000 && b.active; i++) C.sim(0.05);
  assert.equal(b.active, false, 'wreck hits the ground and returns to the pool');
});

test('combat night rule: ground units hidden at night unless flare-lit / close, 3 s grace', { skip: skipC }, async () => {
  await combatWorld(); S0();
  placePlane(0, 2600, 0);
  C.startWave(2);   // convoy in the Gleirschtal + heli
  const v = C.pool.vehicle.find(u => u.active);
  assert.ok(v);
  const step = () => { v.nvT = 0; C.nightStep(v, 0.01); };
  step(); assert.equal(v.hidden, false, 'day: visible'); assert.ok(ctx.targets.includes(v.target));
  ctx.timeOfDay.nightFactor = 0.9;
  step(); assert.equal(v.hidden, true, 'night, no flare, far: hidden');
  assert.ok(!ctx.targets.includes(v.target), 'not in ctx.targets (no lock / cycling / gun lead)');
  assert.ok(!C.enemyAir().includes(v.target));
  // a parachute flare (other module) lights it
  ctx.illumFlares = { illuminates: p => p.distanceTo(v.pos) < 800, light: () => 1, list: [] };
  step(); assert.equal(v.hidden, false, 'flare-lit'); assert.ok(ctx.targets.includes(v.target));
  // flare gone: stays revealed for the grace period, then hidden again
  ctx.illumFlares = undefined;
  C.S.simT += 2.5; step(); assert.equal(v.hidden, false, 'grace period (no flicker)');
  C.S.simT += 1.0; step(); assert.equal(v.hidden, true, 'hidden again after 3 s');
  assert.ok(!ctx.targets.includes(v.target));
  // a broken foreign module must not throw
  ctx.illumFlares = { illuminates() { throw new Error('boom'); } };
  step(); assert.equal(v.hidden, true); ctx.illumFlares = undefined;
  // close visual range
  placePlane(v.pos.x + 600, v.pos.y + 500, v.pos.z);
  step(); assert.equal(v.hidden, false, 'within ~1.2 km: seen');
  placePlane(0, 2600, 0); C.S.simT += 3.1; step(); assert.equal(v.hidden, true);
  // flak fire gives a hidden flak away
  const aa = C.pool.aa.find(u => u.active && u.convoy);
  aa.nvT = 0; C.nightStep(aa, 0.01); assert.equal(aa.hidden, true);
  C.reveal(aa, 3); assert.equal(aa.hidden, false); assert.ok(ctx.targets.includes(aa.target));
  // air units are never hidden; dusk (0.4) does not hide
  ctx.timeOfDay.nightFactor = 0.4; step(); assert.equal(v.hidden, false);
  ctx.timeOfDay.nightFactor = 0;
});

test('combat night op: forces blue hour through the sky setter, restores it after the wave', { skip: skipC }, async () => {
  await combatWorld(); S0();
  const calls = [];
  C.setNightSetter((w, secs) => { calls.push([w, secs]); });
  ctx.timeOfDay.nightFactor = 0; ctx.timeOfDay.index = 2;
  C.startWave(5);
  assert.deepEqual(calls[0], ['blue', 8]);
  for (const u of C.units) if (u.active && u.alive) C.damage(u, 'missile', 999);
  C.S.t = 5; C.S.fighterQueue = 0;
  C.sim(0.05);
  assert.equal(C.S.phase, 'clear');
  assert.deepEqual(calls[1], [2, 8], 'previous time of day restored');
  C.setNightSetter(null);
});

test('combat wingman: hit(\'wingman\') kills count for the wave, half score, ROTTE in the feed, no kill cam', { skip: skipC }, async () => {
  await combatWorld(); S0();
  placePlane(0, 2600, 0);
  C.S.wave = 1;
  const f = C.spawnFighter(1, null);
  assert.ok(C.enemyAir().includes(f.target), 'enemyAir lists the live bandit');
  const s0 = C.S.score;
  f.target.hit('wingman', 40); assert.equal(f.hp, 60, 'wingman damage applies normally');
  f.target.hit('wingman', 999);
  assert.equal(f.alive, false);
  assert.equal(C.S.score - s0, 150, 'half of the 300 points');
  assert.equal(C.S.kills.fighter, 0); assert.equal(C.S.wingKills, 1);
  assert.equal(C.cam.on, false, 'no kill cam for the wingman');
  assert.match(cmbFeed(), /ROTTE|FALKE 2/);
  assert.ok(!C.enemyAir().includes(f.target));
  // the player's own missile kill: full points + kill cam
  const g = C.spawnFighter(1, null);
  const s1 = C.S.score; C.S.frame += 5;
  g.target.hit('missile');
  assert.equal(C.S.score - s1, 300); assert.equal(C.cam.on, true);
  C.cam.on = false; ctx.timeScale = 1;
  // an ace counts as ASS
  const a = C.spawnFighter(1, null, 'ace');
  assert.equal(a.target.name, 'ASS'); assert.equal(a.hp, 170);
  C.S.frame += 5; a.target.hit('missile'); a.target.hit('missile');
  assert.equal(a.alive, true, 'an ace survives one missile');
});
test('combat wingman: a bandit can go for ctx.wingman and its rounds call wingman.hit(dmg)', { skip: skipC }, async () => {
  await combatWorld(); S0();
  ctx.game.difficulty = 'hard';
  placePlane(0, 2600, 6000, 0, -220);   // player far behind
  let dmg = 0;
  ctx.wingman = { alive: true, pos: V(0, 2600, 0), vel: V(0, 0, -220), hit: d => { dmg += d; } };
  const f = C.spawnFighter(1, null);
  f.pos.set(0, 2600, 450); f.fdir.set(0, 0, -1); f.pfdir.copy(f.fdir); f.V = 240; f.vel.set(0, 0, -240); f.ai = 1;
  f.tgtW = true; f.tgtT = 100; f.losT = 0; f.burstCd = 0;
  for (let i = 0; i < 400 && dmg === 0; i++) { ctx.wingman.pos.addScaledVector(ctx.wingman.vel, 0.02); ctx.plane.pos.addScaledVector(ctx.plane.vel, 0.02); C.sim(0.02); }
  assert.equal(f.tgtW, true);
  assert.ok(dmg > 0, 'wingman took hits');
  ctx.wingman.alive = false; C.sim(0.02);
  assert.equal(f.tgtW, false, 'back on the player once the wingman is down');
  ctx.wingman = undefined; ctx.game.difficulty = 'normal';
});
const cmbFeed = () => ctx.combat.feed.map(e => e.text).join(' | ');

test('combat ace: a Cobra / hard braking right in front commits the pursuer to an overshoot (no instant speed match)', { skip: skipC }, async () => {
  await combatWorld(); S0();
  placePlane(0, 2600, 0, 0, -120);
  const a = C.spawnFighter(1, null, 'ace');
  a.pos.set(0, 2600, 450); a.fdir.set(0, 0, -1); a.pfdir.copy(a.fdir); a.V = 260; a.vel.set(0, 0, -260); a.ai = 1; a.evadeT = 0; a.overT = 0;
  ctx.plane.cobra = { active: true, aoa: 80, t: 0.5 };
  C.sim(0.02);
  assert.ok(a.overT > 0, 'overshoot committed');
  const v0 = a.V;
  for (let i = 0; i < 25; i++) C.sim(0.02);
  assert.ok(a.V > v0 - 25, `speed bleeds slowly (${v0.toFixed(0)} -> ${a.V.toFixed(0)} m/s)`);
  assert.ok(a.pos.z - ctx.plane.pos.z < 350, 'kept closing on the braking player (no instant speed match)');
  ctx.plane.cobra = null;
});

test('combat train: cars follow the Unterinntalbahn with correct spacing + heading; escapes into the tunnel, loco kill stops it', { skip: skipC }, async () => {
  await combatWorld(); S0();
  placePlane(0, 2600, 0);
  C.S.wave = 4;
  const T = C.spawnTrain(4);
  assert.equal(T.cars.length, 8); assert.ok(T.loco && T.radar);
  assert.deepEqual(T.cars.map(u => u.name), ['LOK', 'FLAKWAGEN', 'PANZERWAGEN', 'SAM-WAGEN', 'GÜTERWAGEN', 'RADARWAGEN', 'FLAKWAGEN', 'GÜTERWAGEN']);
  for (let i = 0; i < 200; i++) C.trainStep(T, 0.05);
  assert.ok(T.v > 5, 'train speeds up');
  for (let i = 1; i < T.cars.length; i++) {
    const a = T.cars[i - 1], b = T.cars[i], d = a.pos.distanceTo(b.pos);
    assert.ok(Math.abs(d - 22) < 1.5, `car ${i} spacing ${d.toFixed(1)} m`);
    const fwd = V(0, 0, -1).applyEuler(b.g.rotation), to = a.pos.clone().sub(b.pos).normalize();
    assert.ok(fwd.dot(to) > 0.97, `car ${i} faces the car ahead`);
  }
  // countdown + escape: the loco reaches the tunnel portal -> wave failed, every car gone, no life lost
  const lives = C.S.losses;
  assert.ok(C.trainLeft(T) > 4000);
  T.s = T.route.L - 30;
  for (let i = 0; i < 100 && !T.escaped; i++) C.trainStep(T, 0.1);
  assert.equal(T.escaped, true); assert.equal(C.S.waveFailed, true); assert.equal(C.S.losses, lives);
  assert.ok(T.cars.every(u => !u.active) && T.cars.every(u => !ctx.targets.includes(u.target)));
  // a fresh train: killing the loco brakes it to a stop, it never escapes
  C.S.waveFailed = false;
  const T2 = C.spawnTrain(4);
  for (let i = 0; i < 100; i++) C.trainStep(T2, 0.05);
  C.S.frame += 5; T2.loco.target.hit('bomb', 999);
  assert.equal(T2.loco.alive, false);
  for (let i = 0; i < 600; i++) C.trainStep(T2, 0.05);
  assert.equal(T2.v, 0, 'stopped'); assert.equal(T2.escaped, false);
  const s = T2.s; for (let i = 0; i < 50; i++) C.trainStep(T2, 0.1); assert.equal(T2.s, s);
});

test('combat searchlights: lock rule (in the beam or < 2.5 km, both with line of sight), pooled beams only at night', { skip: skipC }, async () => {
  await combatWorld(); S0();
  const o = V(0, 600, 0), up = V(0, 1, 0);
  assert.equal(C.searchlightSees(o, up, V(1500, 1500, 0), true), true, 'close + visible');
  assert.equal(C.searchlightSees(o, up, V(1500, 1500, 0), false), false, 'terrain masked');
  assert.equal(C.searchlightSees(o, up, V(0, 600 + 2550, 0), true), true, 'inside the beam at 2.55 km');
  assert.equal(C.searchlightSees(o, up, V(1500, 600 + 2200, 0), true), false, 'beside the beam beyond 2.5 km');
  assert.equal(C.searchlightSees(o, up, V(0, 600 + 3500, 0), true), false, 'beyond the beam');
  // a convoy flak at night: beam assigned, locks on the player within 2.5 km
  placePlane(0, 2600, 0);
  C.startWave(2);
  const aa = C.pool.aa.find(u => u.active && u.convoy);
  ctx.timeOfDay.nightFactor = 0;
  C.searchlightStep(aa, 0.05); assert.equal(aa.sl, null, 'no beam by day');
  ctx.timeOfDay.nightFactor = 0.9;
  C.searchlightStep(aa, 0.05);
  assert.ok(aa.sl && aa.sl.b.m.visible, 'beam on at night'); assert.equal(aa.sl.lock, false);
  placePlane(aa.pos.x + 1200, aa.pos.y + 1200, aa.pos.z); aa.los = true; C.sim(0.01); aa.los = true;
  C.searchlightStep(aa, 0.05); assert.equal(aa.sl.lock, true, 'locked');
  aa.los = false; placePlane(0, 2600, 0);
  for (let i = 0; i < 40; i++) C.searchlightStep(aa, 0.05);
  assert.equal(aa.sl.lock, true, 'holds the lock for a moment');
  for (let i = 0; i < 40; i++) C.searchlightStep(aa, 0.05);
  assert.equal(aa.sl.lock, false, 'lost');
  const used = C.beams.filter(b => b.u).length;
  C.damage(aa, 'missile', 999); assert.equal(aa.sl, null, 'dead flak frees its beam');
  assert.equal(C.beams.filter(b => b.u).length, used - 1);
  assert.equal(C.beams.length, 8, 'fixed pool, no lights added');
  ctx.timeOfDay.nightFactor = 0;
});

test('combat record: never written over a better one that another tab has saved', { skip: skipC || !C?.saveBest }, async () => {
  const { save } = await import('../../src/save.js'), S = C.S, had = { best: S.best, score: S.score, rec: save.get('records.combatBest') };
  try {
    save.set('records.combatBest', 1000); S.best = 1000;
    save.set('records.combatBest', 5000);   // (the other tab: save.js adopts its profile)
    S.score = 2000; C.saveBest(); assert.equal(save.get('records.combatBest'), 5000); assert.equal(S.best, 5000);
    S.score = 6000; C.saveBest(); assert.equal(save.get('records.combatBest'), 6000);
  } finally { S.best = had.best; S.score = had.score; save.set('records.combatBest', had.rec ?? 0); }
});

await assertImports(test);
