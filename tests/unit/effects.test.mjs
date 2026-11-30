// effects.js supersonic shock cone: fires exactly once per Mach-1 upward crossing, on the same frame as audio.js' sonic boom
// (same makeBoomDetector + gating), never on the way down / on the ground / paused; pooled hidden meshes; ctx.fx.shockCone().
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: C } = await tryImport('ctx.js');
const { mod: mix } = await tryImport('audio/mix.js');
await tryImport('input.js');
const { mod: FX, err } = await tryImport('effects.js');
const { ctx, THREE } = C;
const skip = err || (!FX?.makeShockWatch && 'no makeShockWatch export') || undefined;

const plane = (o = {}) => ({ pos: new THREE.Vector3(0, 1000, 0), mach: 0.9, alive: true, onGround: false, ...o });
const GAME = { mode: 'free', paused: false };
const DT = 1 / 60;
// run a mach profile through a watch; returns the frame indices that fired
function run(w, machs, extra = () => ({}), game = GAME) {
  const p = plane(), fired = [];
  machs.forEach((m, i) => { Object.assign(p, { mach: m }, extra(i)); p.pos.x += 5; if (w.step(p, typeof game === 'function' ? game(i) : game, DT)) fired.push(i); });
  return fired;
}
const ramp = (a, b, n) => Array.from({ length: n }, (_, i) => a + (b - a) * i / (n - 1));

test('fires exactly once per upward Mach-1 crossing, not on the way down', { skip }, () => {
  const w = FX.makeShockWatch();
  const prof = [...ramp(0.9, 1.1, 40), ...ramp(1.1, 1.1, 30), ...ramp(1.1, 0.9, 40), ...ramp(0.9, 1.2, 40)];
  const f = run(w, prof);
  assert.equal(f.length, 2, `two crossings -> two cones, got ${f}`);
  assert.ok(prof[f[0]] >= 1 && prof[f[0] - 1] < 1, 'first fires on the frame Mach reaches 1.0');
  assert.ok(f[1] >= 110, 'second only after the re-arm and the next climb through 1.0');
  // hovering around 1.0 (above the 0.97 re-arm): only one
  const w2 = FX.makeShockWatch();
  assert.equal(run(w2, [0.98, 1.0, 0.99, 1.01, 0.985, 1.02, 0.99, 1.0]).length, 1);
  // decelerating through 1.0 from supersonic (detector already used): nothing
  const w3 = FX.makeShockWatch();
  run(w3, [0.9, 1.3]);
  assert.equal(run(w3, ramp(1.3, 0.8, 60)).length, 0);
});

test('not on the ground, not paused / in the menu, not when dead', { skip }, () => {
  const prof = ramp(0.9, 1.1, 30);
  assert.equal(run(FX.makeShockWatch(), prof, () => ({ onGround: true })).length, 0, 'on the ground');
  assert.equal(run(FX.makeShockWatch(), prof, () => ({}), { mode: 'free', paused: true }).length, 0, 'paused');
  assert.equal(run(FX.makeShockWatch(), prof, () => ({}), { mode: null, paused: false }).length, 0, 'menu');
  assert.equal(run(FX.makeShockWatch(), prof, () => ({ alive: false })).length, 0, 'dead plane');
});

test('same frames as audio.js sonic boom gating (makeBoomDetector parity)', { skip: skip || (!mix?.makeBoomDetector && 'no mix') }, () => {
  // reference = audio.js update(): reset on a > 64 m jump, step only off the ground, mach 0 when dead
  const det = mix.makeBoomDetector(), pp = { x: 0, y: 0, z: 0 };
  const audio = (p, g) => {
    if (!(g.mode && !g.paused)) return false;
    const moved = Math.hypot(p.pos.x - pp.x, p.pos.y - pp.y, p.pos.z - pp.z); pp.x = p.pos.x; pp.y = p.pos.y; pp.z = p.pos.z;
    if (moved > 400 * Math.max(DT, 0.016) * 10) det.reset();
    return !p.onGround && det.step(p.alive !== false ? p.mach : 0);
  };
  const w = FX.makeShockWatch();
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const p = plane(); let m = 0.9, a = [], b = [];
  for (let i = 0; i < 4000; i++) {
    m = Math.max(0, m + (rnd() - 0.48) * 0.02);
    p.mach = m; p.onGround = rnd() < 0.02; p.alive = rnd() > 0.01; p.pos.x += rnd() < 0.005 ? 5000 : 5;   // occasional respawn jump
    const g = { mode: 'free', paused: rnd() < 0.03 };
    if (audio(p, g)) a.push(i);
    if (w.step(p, g, DT)) b.push(i);
  }
  assert.ok(a.length > 3, `profile crosses Mach 1 several times (${a.length})`);
  assert.deepEqual(b, a);
});

test('strength: weaker high up (transonic cone fade), stronger humid, weaker in Föhn', { skip }, () => {
  const s = (y, wx) => FX.shockStrength(plane({ pos: new THREE.Vector3(0, y, 0) }), wx);
  assert.ok(s(1000) > s(5000) && s(5000) > s(9000) && s(9000) > 0);
  assert.ok(s(1000, { fog: 1 }) > s(1000, {}) && s(1000, { wFoehn: 3.2 }) < s(1000, {}));
});

test('effects init: pooled hidden shock meshes on the jet, ctx.fx.shockCone triggers / holds / clears; update fires once', { skip }, async () => {
  ctx.scene = new THREE.Scene(); ctx.camera = new THREE.PerspectiveCamera(); ctx.camera.position.set(0, 1010, 30);
  ctx.jet = new THREE.Group(); ctx.scene.add(ctx.jet);
  ctx.input = { onPress() {}, onRelease() {}, key: () => false };
  ctx.world = { heightAt: () => 0 };
  const p = Object.assign(plane(), { q: new THREE.Quaternion(), gLoad: 1, aoa: 2, speed: 300, engine: 1, vel: new THREE.Vector3(300, 0, 0) });
  ctx.plane = p; ctx.game.mode = 'free'; ctx.game.paused = false;
  await FX.init();
  const shells = ctx.jet.children.filter(o => o.name === 'fx-shock-cone');
  assert.ok(shells.length >= 1 && shells.every(o => !o.visible), 'built hidden in init (precompile warms them)');
  assert.equal(typeof ctx.fx.shockCone, 'function');
  const S = ctx.fx.shockCone.state, n0 = S.n;
  for (const m of ramp(0.9, 1.1, 40)) { p.mach = m; p.pos.x += 5; FX.update(DT, 0); }
  assert.equal(S.n - n0, 1, 'one cone for the crossing');
  assert.ok(shells.some(o => o.visible), 'visible right after the crossing');
  for (let i = 0; i < 70; i++) { p.pos.x += 5; FX.update(DT, 0); }
  assert.ok(shells.every(o => !o.visible), 'gone after ~1 s');
  assert.equal(S.n - n0, 1, 'no re-trigger while supersonic');
  // manual trigger, hold (photo mode, game paused), clear
  ctx.game.paused = true;
  ctx.fx.shockCone(1, 0.3);
  for (let i = 0; i < 120; i++) FX.update(DT, 0);
  assert.ok(shells.some(o => o.visible), 'held while paused');
  ctx.fx.shockCone.clear();
  assert.ok(shells.every(o => !o.visible));
  ctx.game.paused = false;
});

await assertImports(test);
