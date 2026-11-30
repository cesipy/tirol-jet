// Combat polish logic: radio callout gate, gun lead solution (exact for the straight-flying rounds), missile salvo lock.
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: ctxMod } = await tryImport('ctx.js');
const { mod: mix } = await tryImport('audio/mix.js');
await tryImport('input.js');
const { mod: wpn, err } = await tryImport('weapons.js');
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

await assertImports(test);
