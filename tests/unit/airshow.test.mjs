// airshow.js: illumination-flare falloff (illuminates / light), stock + cooldown, key guards (photo mode / paused),
// and a headless init() run (smoke ring buffer fills, flares stay above the terrain, the light pool never changes size).
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: ctxMod } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: air, err } = await tryImport('airshow.js');
const { ctx, THREE } = ctxMod;
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const skip = err || undefined;
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function fakePlane() {
  return { alive: true, doomed: false, onGround: false, speed: 250, pos: V(0, 2000, 0), vel: V(250, 0, 0), q: new THREE.Quaternion(),
    up: V(0, 1, 0), right: V(0, 0, 1), fwd: V(1, 0, 0) };
}
function running() { ctx.game.mode = 'free'; ctx.game.paused = false; ctx.photo = { active: false }; ctx.plane = fakePlane(); ctx.eject = null; }

test('flare intensity envelope: dark while falling, ramps, burns, sputters out', { skip }, () => {
  const { flareStrength: S, FLARE } = air, life = FLARE.ign + FLARE.burn + FLARE.sput;
  assert.equal(S(0, life), 0);
  assert.equal(S(FLARE.ign - 0.01, life), 0, 'not lit before ignition');
  assert.ok(S(FLARE.ign + FLARE.ramp / 2, life) > 0.3 && S(FLARE.ign + FLARE.ramp / 2, life) < 0.7);
  assert.equal(S(10, life), 1);
  const a = S(life - FLARE.sput * 0.7, life), b = S(life - FLARE.sput * 0.2, life);
  assert.ok(a < 1 && b < a && b > 0, 'sputter fades monotonically');
  assert.equal(S(life, life), 0); assert.equal(S(life + 5, life), 0);
});

test('illumination falloff: radius × intensity, horizontal only, smooth to 0 at the edge', { skip }, () => {
  const { flareLightAt, lightAt, illuminatesAt } = air;
  const f = { pos: V(1000, 1500, -500), t: 10, life: 23.1, radius: 1800 };
  assert.ok(near(flareLightAt(f, 1000, -500), 1), 'full under the flare');
  assert.ok(near(flareLightAt(f, 1000 + 900, -500), 0.5625), 'half radius: (1 - 0.25)²');
  assert.ok(flareLightAt(f, 1000, -500 + 1790) > 0 && flareLightAt(f, 1000, -500 + 1790) < 0.01, 'tiny just inside the edge');
  assert.equal(flareLightAt(f, 1000 + 1810, -500), 0, 'nothing outside the radius');
  // the height difference does not matter (ground targets under a high flare)
  assert.equal(lightAt([f], V(1300, 600, -500)), lightAt([f], V(1300, 3000, -500)));
  // monotonic with distance
  let prev = 2;
  for (let d = 0; d < 1800; d += 100) { const l = lightAt([f], V(1000 + d, 0, -500)); assert.ok(l <= prev); prev = l; }
  // illuminates() agrees with light() > 0
  for (const d of [0, 500, 1200, 1799, 1801, 2500]) assert.equal(illuminatesAt([f], V(1000 + d, 0, -500)), lightAt([f], V(1000 + d, 0, -500)) > 0, `d=${d}`);
  // not yet ignited / burnt out / sputtering: radius shrinks with the intensity
  assert.equal(illuminatesAt([{ ...f, t: 0.2 }], V(1000, 0, -500)), false, 'falling, not lit yet');
  assert.equal(illuminatesAt([{ ...f, t: 30 }], V(1000, 0, -500)), false, 'burnt out');
  const sp = { ...f, t: f.life - 1.0 }, s = air.flareStrength(sp.t, sp.life);
  assert.ok(s > 0 && s < 0.5);
  assert.equal(illuminatesAt([sp], V(1000 + 1800 * s + 5, 0, -500)), false, 'sputtering flare lights a smaller circle');
  assert.equal(illuminatesAt([sp], V(1000 + 1800 * s - 50, 0, -500)), true);
  // two flares combine as 1 - Π(1 - lᵢ), never above 1
  const g = { ...f, pos: V(1000 + 900, 1500, -500) };
  const p = V(1000 + 450, 0, -500), l1 = lightAt([f], p), l2 = lightAt([g], p), l12 = lightAt([f, g], p);
  assert.ok(near(l12, 1 - (1 - l1) * (1 - l2)) && l12 > Math.max(l1, l2) && l12 <= 1);
  assert.equal(lightAt([], p), 0); assert.equal(illuminatesAt([], p), false);
});

test('ctx-style API: illuminates / light read the live list', { skip }, () => {
  const { api } = air;
  api.list.push({ pos: V(0, 1200, 0), t: 5, life: 23.1, radius: 1800 });
  assert.equal(api.illuminates(V(300, 700, 400)), true);
  assert.ok(api.light(V(0, 700, 0)) > 0.99);
  assert.equal(api.illuminates(V(5000, 700, 0)), false);
  api.list.length = 0;
  assert.equal(api.illuminates(V(0, 700, 0)), false);
});

test('launcher: stock and cooldown', { skip }, () => {
  const L = air.makeLauncher(8, 0.6);
  assert.equal(L.tryDrop(10), true); assert.equal(L.stock, 7);
  assert.equal(L.tryDrop(10.3), false, 'cooldown'); assert.equal(L.stock, 7);
  assert.equal(L.tryDrop(10.61), true);
  for (let t = 20; t < 40; t += 1) L.tryDrop(t);
  assert.equal(L.stock, 0);
  assert.equal(L.tryDrop(100), false, 'empty');
  L.reset(); assert.equal(L.stock, 8); assert.equal(L.tryDrop(100), true, 'no cooldown left over after a reset');
});

test('drop(): uses one flare from the stock, respects the cooldown, reset() restocks and clears', { skip }, () => {
  const { api, _test } = air;
  running(); api.reset(); _test.setSimT(50);
  assert.equal(api.stock, air.STOCK);
  assert.equal(api.drop(), true); assert.equal(api.stock, air.STOCK - 1); assert.equal(api.list.length, 1);
  const f = api.list[0];
  assert.ok(f.pos.y < 2000 && f.t === 0 && f.life > 20 && f.radius >= 1500, 'starts under the jet, API fields present');
  assert.equal(api.drop(), false, 'cooldown'); assert.equal(api.stock, air.STOCK - 1);
  _test.setSimT(50 + air.COOLDOWN + 0.01);
  assert.equal(api.drop(), true); assert.equal(api.stock, air.STOCK - 2);
  ctx.game.paused = true; _test.setSimT(60);
  assert.equal(api.drop(), false, 'not while paused');
  ctx.game.paused = false; ctx.plane.alive = false;
  assert.equal(api.drop(), false, 'not without a jet');
  ctx.plane.alive = true;
  api.reset();
  assert.equal(api.stock, air.STOCK); assert.equal(api.list.length, 0); assert.equal(api.smoke.on, false);
});

test('keys: Digit1 toggles the smoke, ignored in photo mode / paused / menu; Digit2 drops (same guards)', { skip }, () => {
  const { api, onKey, _test } = air;
  running(); api.reset(); _test.setSimT(100);
  ctx.photo = { active: true };
  assert.equal(onKey('Digit1'), false); assert.equal(api.smoke.on, false, 'photo mode: 1 is a camera preset');
  assert.equal(onKey('Digit2'), false); assert.equal(api.stock, air.STOCK, 'photo mode: no flare');
  ctx.photo = { active: false }; ctx.game.paused = true;
  onKey('Digit1'); assert.equal(api.smoke.on, false, 'paused');
  ctx.game.paused = false; ctx.game.mode = null;
  onKey('Digit1'); assert.equal(api.smoke.on, false, 'menu (no game)');
  ctx.game.mode = 'combat';
  onKey('Digit1', { tjHandled: true }); assert.equal(api.smoke.on, false, 'consumed by another handler');
  onKey('Digit1', { target: { tagName: 'SELECT' } }); assert.equal(api.smoke.on, false, 'typing in a form control');
  assert.equal(onKey('Digit1'), true); assert.equal(api.smoke.on, true);
  ctx.photo = { active: true }; onKey('Digit1'); assert.equal(api.smoke.on, true, 'photo mode cannot switch it off either');
  ctx.photo = { active: false }; onKey('Digit1'); assert.equal(api.smoke.on, false);
  api.smoke.toggle(); assert.equal(api.smoke.on, true); api.smoke.set(false); assert.equal(api.smoke.on, false);
  assert.equal(onKey('Digit2'), true); assert.equal(api.stock, air.STOCK - 1);
  assert.equal(onKey('Digit3'), false);
  api.reset();
});

test('headless init + update: smoke fills the ring buffer, flares stay above the terrain, fixed light pool', { skip }, async () => {
  const { api, _test } = air;
  ctx.scene = new THREE.Scene(); ctx.camera = new THREE.PerspectiveCamera(); ctx.camera.position.set(-300, 2100, 200);
  ctx.world = { heightAt: () => 1950 };   // a ridge just below the jet: flares must land on it, not sink through
  ctx.quality = { particlesMax: 12000, particles: 0.7 };
  ctx.wind = V(5, 0, -2);
  await air.init();
  assert.equal(ctx.illumFlares, api);
  const lights = () => ctx.scene.children.filter(o => o.isPointLight).length;
  const nL = lights();
  assert.ok(nL >= 1 && nL <= 4, `small fixed light pool (${nL})`);
  const smokeMesh = ctx.scene.children.find(o => o.name === 'airshow-smoke');
  assert.ok(smokeMesh && smokeMesh.geometry.instanceCount === 0, 'built hidden / empty at init');
  running(); api.reset(); _test.setSimT(200);
  const p = ctx.plane;
  api.smoke.set(true, true);
  const step = n => { for (let i = 0; i < n; i++) { p.pos.addScaledVector(p.vel, 1 / 60); air.update(1 / 60); } };
  step(60);
  const g = smokeMesh.geometry, T = g.attributes.iT.array, S = g.attributes.iSeg.array;
  let born = 0, maxSeg = 0;
  for (let i = 0; i < g.instanceCount; i++) if (T[4 * i] > 199) { born++; maxSeg = Math.max(maxSeg, Math.hypot(S[3 * i], S[3 * i + 1], S[3 * i + 2])); }
  // 3 emitters × 250 m in 1 s, spaced by distance: no gaps (segments chain end to start), none absurdly long
  assert.ok(born > 3 * 250 / 26 && born < 3 * 250 / 2, `segments emitted: ${born}`);
  assert.ok(maxSeg <= 26, `longest segment ${maxSeg.toFixed(1)} m`);
  assert.ok(api.drop());
  step(60 * 15);
  assert.equal(api.list.length, 1);
  const f = api.list[0];
  assert.ok(f.pos.y >= 1950 + 1, `flare above the terrain (${f.pos.y.toFixed(1)})`);
  assert.ok(api.illuminates(V(f.pos.x + 500, 1950, f.pos.z)), 'burning flare lights the ground around it');
  assert.ok(ctx.scene.children.some(o => o.isPointLight && o.intensity > 0), 'a light is assigned');
  // pause (photo mode): nothing moves
  ctx.game.paused = true; const y0 = f.pos.y, t0 = f.t; step(60);
  assert.equal(f.pos.y, y0); assert.equal(f.t, t0);
  ctx.game.paused = false;
  step(60 * 12);
  assert.equal(api.list.length, 0, 'burnt out after ~23 s');
  assert.ok(ctx.scene.children.filter(o => o.isPointLight).every(l => l.intensity === 0), 'lights idle at intensity 0');
  assert.equal(lights(), nL, 'light count never changes');
  api.reset();
  assert.equal(api.smoke.on, false);
});

await assertImports(test);
