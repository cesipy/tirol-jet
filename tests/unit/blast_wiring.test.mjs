// bombs.js -> blast.js wiring: one ctx.blast call per GP impact (kind 'he'), one per cluster pattern (kind 'cluster' with the
// bomblet landing points), legacy visuals when blast.js is absent. Runs the real bombs.js on a flat stub terrain.
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: C } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: B, err } = await tryImport('bombs.js');
const { ctx, THREE } = C;
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const GROUND = 500;

// flat 6.4 km stub world, camera 300 m above the impact area
const Wn = 64;
ctx.world = { W: Wn, H: Wn, hts: new Float32Array(Wn * Wn).fill(GROUND), WM: Wn * 100, DM: Wn * 100, X0: -Wn * 50, Z0: -Wn * 50, X1: Wn * 50, Z1: Wn * 50, cell: 100, places: [], heightAt: () => GROUND, triHeight: () => GROUND };
ctx.scene = new THREE.Scene(); ctx.camera = new THREE.PerspectiveCamera(); ctx.camera.position.set(0, GROUND + 300, 400);
ctx.renderer = { domElement: { height: 720 } };
ctx.input = { onPress() {}, onRelease() {}, key: () => false };
ctx.statHooks ??= [];
ctx.plane = { alive: true, onGround: false, pos: V(0, 3000, 0), vel: V(200, 0, 0), q: new THREE.Quaternion(), fwd: V(1, 0, 0), up: V(0, 1, 0), right: V(0, 0, 1) };
ctx.game.mode = 'free'; ctx.game.paused = false;
ctx.render = () => {};
const soundCalls = [];
ctx.audio = { burst() {}, tone() {}, at: (p, kind, e) => { soundCalls.push(kind); return 0.9; } };
let ready = !!B?.init;
if (ready) try { await B.init(); } catch (e) { ready = false; console.log('bombs init failed under node:', e.message); }
const skip = err || (!ready && 'bombs.js init failed') || (!B?.blastOrFallback && 'no blastOrFallback export') || undefined;

const calls = [];
const stubBlast = (pos, opt) => { calls.push({ pos: { x: pos.x, y: pos.y, z: pos.z }, opt: { ...opt, points: opt.points?.map(p => ({ ...p })) } }); return 0.77; };
const flashes = () => ctx.scene.children.flatMap(g => g.children || []).filter(o => o.isSprite && o.visible).length;

test('pure helpers: surfaceAt (terrain normal / roof / water), blastOrFallback', { skip }, () => {
  const slope = (x, z) => 0.5 * x;   // 1:2 slope rising towards +x
  const s = B.surfaceAt({}, 0, 0, 0, slope);
  assert.equal(s.onRoof, false); assert.equal(s.onWater, false);
  assert.ok(s.normal.x < -0.4 && s.normal.y > 0.85 && Math.abs(Math.hypot(s.normal.x, s.normal.y, s.normal.z) - 1) < 1e-9);
  const roof = B.surfaceAt({ buildingTopAt: () => 12 }, 0, 12, 0, () => 0);
  assert.equal(roof.onRoof, true); assert.deepEqual(roof.normal, { x: 0, y: 1, z: 0 });
  const water = B.surfaceAt({ water: { isWater: () => true } }, 0, 0, 0, () => 0);
  assert.equal(water.onWater, true); assert.equal(water.onRoof, false);
  // fallback only without (or with a throwing) ctx.blast
  let fb = 0;
  assert.equal(B.blastOrFallback({ blast: () => 1.5 }, V(0, 0, 0), {}, () => fb++), 1.5); assert.equal(fb, 0);
  assert.equal(B.blastOrFallback({}, V(0, 0, 0), {}, () => fb++), -1); assert.equal(fb, 1);
  const warn = console.warn; console.warn = () => {};
  try { assert.equal(B.blastOrFallback({ blast: () => { throw new Error('x'); } }, V(0, 0, 0), {}, () => fb++), -1); } finally { console.warn = warn; }
  assert.equal(fb, 2);
});

test('GP impact: exactly one ctx.blast call, kind he, energy 1, sound delay passed, no bombs.js shake / legacy visuals', { skip }, () => {
  ctx.blast = stubBlast; calls.length = 0; soundCalls.length = 0;
  const craters0 = ctx.bombs.craters.filter(c => c.used).length;
  ctx.bombs.detonate(V(100, GROUND, 50), 1, 250);
  assert.equal(calls.length, 1);
  const { opt, pos } = calls[0];
  assert.equal(opt.kind, 'he'); assert.equal(opt.energy, 1); assert.equal(opt.sound, false, 'bombs.js plays the boom: no double sound');
  assert.equal(opt.delay, 0.9, 'blast.js shock synced to the delay ctx.audio.at returned');
  assert.equal(opt.onWater, false); assert.equal(opt.onRoof, false); assert.ok(opt.normal && Math.abs(opt.normal.y - 1) < 1e-9);
  assert.deepEqual(pos, { x: 100, y: GROUND, z: 50 });
  assert.deepEqual(soundCalls, ['bomb'], 'one boom from bombs.js');
  assert.equal(ctx.bombs.craters.filter(c => c.used).length, craters0 + 1, 'crater kept');
  assert.equal(flashes(), 0, 'no legacy flash sprite next to blast.js');
  // the unopened dispenser that hits the ground: half energy
  calls.length = 0; ctx.bombs.detonate(V(-200, GROUND, 0), 0.5, 200);
  assert.equal(calls.length, 1); assert.equal(calls[0].opt.energy, 0.5);
  // over water / on a roof
  ctx.water = { isWater: () => true, levelAt: () => GROUND };
  calls.length = 0; ctx.bombs.detonate(V(0, GROUND, 0), 1);
  assert.equal(calls[0].opt.onWater, true);
  ctx.water = undefined; ctx.buildingTopAt = () => GROUND + 10;
  calls.length = 0; ctx.bombs.detonate(V(0, GROUND + 10, 0), 1);
  assert.equal(calls[0].opt.onRoof, true);
  ctx.buildingTopAt = undefined;
});

test('bombImpact: a hit also counts for combat units, drones and balloons inside the blast, not only for the ground sites', { skip }, () => {
  ctx.blast = stubBlast; const seen = [], off = ctx.on('bombImpact', d => seen.push(d.hit)), P = V(1500, GROUND, 1500), had = ctx.targets.slice();
  const drop = t => { ctx.targets.length = 0; if (t) ctx.targets.push({ alive: true, radius: 5, hit() {}, ...t }); ctx.bombs.detonate(P.clone(), 1, 250); return seen.pop(); };
  try {
    assert.equal(drop(null), false, 'open field');
    assert.equal(drop({ kind: 'vehicle', pos: V(1540, GROUND, 1500) }), true, 'convoy vehicle 40 m away');
    assert.equal(drop({ kind: 'balloon', pos: V(1500, GROUND + 60, 1500) }), true, 'balloon 60 m above');
    assert.equal(drop({ kind: 'vehicle', pos: V(1900, GROUND, 1500) }), false, '400 m away');
    assert.equal(drop({ kind: 'flare', pos: V(1510, GROUND, 1500) }), false, 'a flare is no target');
    assert.equal(drop({ kind: 'vehicle', pos: V(1540, GROUND, 1500), alive: false }), false, 'already destroyed');
    // fuel-air bomb: the same rule as the kills (faeb.js): helicopters low above the ground, never fast jets
    const faeb = t => { ctx.targets.length = 0; ctx.targets.push({ alive: true, radius: 5, combat: true, hit() {}, ...t }); ctx.bombs.detonateFaeb(P.clone()); return seen.pop(); };
    assert.equal(faeb({ kind: 'vehicle', pos: V(1900, GROUND, 1500) }), true, 'fuel-air bomb: vehicle 400 m away');
    assert.equal(faeb({ kind: 'heli', pos: V(1900, GROUND + 100, 1500) }), true, 'fuel-air bomb: low helicopter');
    assert.equal(faeb({ kind: 'bomber', pos: V(1900, GROUND + 200, 1500) }), false, 'fuel-air bomb: a bomber passing 200 m above is not destroyed, so no hit');
    for (let i = 0; i < 6; i++) B.update(1 / 60, i / 60);   // (their craters follow a few frames later: not in the next test)
  } finally { off(); ctx.targets.length = 0; ctx.targets.push(...had); }
});

test('cluster: one ctx.blast call for the whole pattern (points + spread), every bomblet still makes its crater', { skip }, () => {
  ctx.blast = stubBlast; calls.length = 0;
  ctx.game.mode = 'free';
  const used0 = ctx.bombs.craters.filter(c => c.used).length;
  // dispenser released 1500 m up, flying east at 200 m/s; it opens 2.4 s before impact
  const p0 = V(-1500, GROUND + 1500, 0), v0 = V(200, 0, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(V(0, 0, -1), v0.clone().normalize());
  assert.ok(ctx.bombs.spawnBomb(p0, v0, q, null, true));
  for (let i = 0; i < 60 * 40 && (ctx.bombs.bombs.some(b => b.alive) || ctx.bombs.subs.some(s => s.alive)); i++) B.update(1 / 60, i / 60);
  const n = ctx.bombs.craters.filter(c => c.used).length - used0;
  assert.ok(n >= 12 && n <= 16, `12-16 bomblet craters, got ${n}`);
  assert.equal(calls.length, 1, 'one pattern call, not one per bomblet');
  const { opt } = calls[0];
  assert.equal(opt.kind, 'cluster'); assert.equal(opt.sound, false);
  assert.equal(opt.points.length, n, 'one point per bomblet');
  assert.equal(opt.count, n);
  assert.ok(opt.spread > 0 && opt.spread <= 1.2, `spread ${opt.spread}`);
  for (const p of opt.points) assert.ok(Math.abs(p.y - GROUND) < 1e-6, 'points on the ground');
  // the predicted points are where the bomblets actually landed (craters), within a few metres
  const cr = ctx.bombs.craters.filter(c => c.used).slice(-n);
  for (const p of opt.points) assert.ok(cr.some(c => Math.hypot(c.x - p.x, c.z - p.z) < 6), `point ${p.x.toFixed(1)},${p.z.toFixed(1)} has a crater`);
});

test('fallback: without ctx.blast the legacy visuals run (no throw) and nothing calls blast', { skip }, () => {
  ctx.blast = undefined; calls.length = 0;
  for (let i = 0; i < 120; i++) B.update(1 / 60, i / 60);   // let earlier sprites fade
  assert.equal(flashes(), 0);
  ctx.bombs.detonate(V(300, GROUND, -300), 1, 250);
  assert.ok(flashes() > 0, 'legacy flash sprite shown');
  const p0 = V(1000, GROUND + 1500, 0), v0 = V(200, 0, 0);
  ctx.bombs.spawnBomb(p0, v0, new THREE.Quaternion(), null, true);
  for (let i = 0; i < 60 * 40 && (ctx.bombs.bombs.some(b => b.alive) || ctx.bombs.subs.some(s => s.alive)); i++) B.update(1 / 60, i / 60);
  assert.equal(calls.length, 0);
});

await assertImports(test);
