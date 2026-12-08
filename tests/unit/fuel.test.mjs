// W4 fuel / bingo / live mass (src/fuel.js pure maths + flight.js state.mass / flameout) and G5 landing check grading (progress.js).
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: ctxMod } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: F } = await tryImport('flight.js');
const { mod: U } = await tryImport('fuel.js');
const { mod: P } = await tryImport('progress.js');
const { THREE, DEG } = ctxMod;

const flat = () => ({ heightAt: () => 0, wind: new THREE.Vector3(), turbulence: 0, runway: null, rand: () => 0.5 });
const C = (o = {}) => ({ pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0, gearToggle: false, ...o });
function airborne(alt, speed, throttle, mass) {
  const s = F.makeState();
  s.pos.set(0, alt, 0); s.mass = mass;
  const qbar = 0.5 * F.density(alt) * speed * speed, a0 = Math.max(0, (mass * 9.81 / (qbar * F.FM.S) - F.FM.CL0) / F.FM.CLa);
  s.q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), a0);
  s.vel.set(0, 0, -speed); s.throttle = throttle; s.engine = throttle <= 0.9 ? 0.03 + 0.97 * throttle / 0.9 : 1.5; s.speed = speed;
  return s;
}
// fly level-ish at throttle profile thr(t) on flat ground, burning fuel; returns seconds until the tank is dry (or tMax)
function endurance(thr, { alt = 600, speed = 230, tMax = 3600 } = {}) {
  const st = { missiles: 8, bombs: 6, rounds: 150 };
  let fuel = U.FUEL.internalKg, t = 0;
  const s = airborne(alt, speed, thr(0), U.massOf(fuel, st)), env = flat(), dt = 0.1;
  while (fuel > 0 && t < tMax) {
    s.throttle = thr(t); s.mass = U.massOf(fuel, st);
    // simple altitude hold so the profile stays low level
    const pitch = THREE.MathUtils.clamp((alt - s.pos.y) * 0.004 - s.vel.y * 0.03, -0.4, 0.4);
    const ev = F.flightStep(s, C({ pitch }), env, dt);
    assert.equal(ev.crashed, null, `crashed at t=${t.toFixed(0)}`);
    fuel -= U.fuelFlow(s.thrust, s.engine, s.mach) * dt; t += dt;
  }
  return t;
}

test('mass: empty + full internal fuel + stores (Typhoon-class numbers)', () => {
  const full = U.massOf(U.FUEL.internalKg, { missiles: 8, bombs: 6, rounds: 150 });
  assert.ok(full > 17500 && full < 19000, `full ${full}`);
  assert.equal(U.massOf(0, {}), U.FUEL.emptyKg);
  assert.equal(U.massOf(-50, {}), U.FUEL.emptyKg, 'negative fuel clamps');
  assert.ok(U.FUEL.emptyKg >= 10500 && U.FUEL.emptyKg <= 11500 && U.FUEL.internalKg >= 4500 && U.FUEL.internalKg <= 5200);
  assert.ok(Math.abs(U.storesKg({ missiles: 1 }) - U.FUEL.missileKg) < 1e-9 && Math.abs(U.storesKg({ rounds: 150 }) - 78) < 1);
});

test('fuel flow: idle floor, max dry ~2.6 kg/s static, reheat ~2.2x TSFC, Mach raises it, flamed-out = 0', () => {
  assert.equal(U.fuelFlow(0, 0), 0);
  assert.equal(U.fuelFlow(2000, F.FM.idle, 0), U.FUEL.idleFlow);
  const dry = U.fuelFlow(F.FM.thrustDry, 1, 0), ab = U.fuelFlow(F.FM.thrustDry * F.FM.abFactor, F.FM.abFactor, 0);
  assert.ok(dry > 2.3 && dry < 3, `dry ${dry}`);
  assert.ok(ab > 7.5 && ab < 10, `ab static ${ab}`);
  assert.ok(U.fuelFlow(F.FM.thrustDry, 1, 0.9) > dry * 1.4, 'ram drag: more at Mach 0.9');
});

test('endurance: full reheat at low level 3-5 min, max dry > 15 min, mixed flying 20-35 min', () => {
  const ab = endurance(() => 1, { tMax: 1200 });
  assert.ok(ab > 180 && ab < 320, `full AB ${(ab / 60).toFixed(1)} min`);
  const dry = endurance(() => 0.9, { tMax: 4000 });
  assert.ok(dry > 900, `max dry ${(dry / 60).toFixed(1)} min`);
  // mixed: per minute 30 s at 60 %, 27 s at 70 %, 3 s reheat (5 %; each further 5 % of reheat costs ~3-4 min)
  const mixed = endurance(t => ((t % 60) < 30 ? 0.6 : (t % 60) < 57 ? 0.7 : 1), { tMax: 4000 });
  assert.ok(mixed > 20 * 60 && mixed < 35 * 60, `mixed ${(mixed / 60).toFixed(1)} min`);
  console.log(`  endurance: full AB ${(ab / 60).toFixed(1)} min · max dry ${(dry / 60).toFixed(1)} min · mixed ${(mixed / 60).toFixed(1)} min`);
});

test('bingo: reserve at the field, grows with distance at cruise flow; minutes left', () => {
  assert.equal(U.bingoFuel(0), U.FUEL.reserveKg);
  const b30 = U.bingoFuel(30000), b110 = U.bingoFuel(110000);
  assert.ok(b30 > 550 && b30 < 800, `30 km ${b30}`);
  assert.ok(b110 > 1100 && b110 < 1600, `Munich ${b110}`);
  assert.ok(Math.abs(b110 - U.FUEL.reserveKg - 110000 * U.FUEL.routeK / U.FUEL.cruiseV * U.FUEL.cruiseFlow) < 1e-6);
  assert.equal(U.minutesLeft(600, 1), 10);
  assert.equal(U.minutesLeft(600, 0), Infinity);
});

test('limits: realistic on normal / hard, unlimited on easy, the setting wins, never in race / tutorial / menu', () => {
  assert.equal(U.limitsOn(undefined, 'normal', 'free'), true);
  assert.equal(U.limitsOn(undefined, 'hard', 'combat'), true);
  assert.equal(U.limitsOn(undefined, 'easy', 'free'), false);
  assert.equal(U.limitsOn('real', 'easy', 'free'), true);
  assert.equal(U.limitsOn('unlimited', 'hard', 'landing'), false);
  assert.equal(U.limitsOn('real', 'hard', 'race'), false);
  assert.equal(U.limitsOn('real', 'hard', 'free', true), false);
  assert.equal(U.limitsOn('real', 'hard', null), false);
});

test('flight model: flameout spools the engines to 0 thrust (glide); a heavier jet accelerates less', () => {
  const s = airborne(1500, 200, 0.7, 16000); s.flameout = true;
  F.flightStep(s, C(), flat(), 5);
  assert.ok(s.engine < 0.01 && s.thrust < 500, `engine ${s.engine} thrust ${s.thrust}`);
  const light = airborne(1500, 150, 1, 13000), heavy = airborne(1500, 150, 1, 19000);
  for (let i = 0; i < 60; i++) { F.flightStep(light, C(), flat(), 0.1); F.flightStep(heavy, C(), flat(), 0.1); }
  assert.ok(light.speed > heavy.speed + 5, `light ${light.speed.toFixed(1)} heavy ${heavy.speed.toFixed(1)}`);
  assert.equal(F.makeState().mass, F.FM.mass, 'default mass = FM.mass (no fuel module)');
});

// ---------------------------------------------------------------- landing check ride (G5)
const perfect = { gsRms: 0.15, clRms: 4, spdDev: 6, sink: 1.1, past: 350, tdOff: 1.5, stopped: true, cross: 0 };
test('check ride: perfect approach = A and full XP; crash = D 0', () => {
  const r = P.checkRideGrade(perfect);
  assert.equal(r.grade, 'A'); assert.equal(r.score, 1); assert.equal(r.pts, P.CHECK.xp);
  assert.equal(r.lines.length, 7); assert.ok(r.lines.every(l => l.s === 1 && l.name && l.value));
  const c = P.checkRideGrade({ ...perfect, crashed: true });
  assert.equal(c.grade, 'D'); assert.equal(c.pts, 0);
  assert.equal(P.xpFor('modeEnd', { mode: 'landing', result: r }), P.CHECK.xp);
});
test('check ride: each criterion costs its weight; grades B / C / D', () => {
  const w = k => P.CHECK[k][2];
  assert.equal(P.checkRideGrade({ ...perfect, stopped: false }).score, +(1 - w('stop')).toFixed(3));
  assert.equal(P.checkRideGrade({ ...perfect, gsRms: 2 }).score, +(1 - w('gs')).toFixed(3));
  assert.equal(P.checkRideGrade({ ...perfect, sink: 3.9 }).grade, 'B');                                      // hard but intact: −~0.19
  assert.equal(P.checkRideGrade({ ...perfect, gsRms: 1, spdDev: 50, sink: 3 }).grade, 'C');
  assert.equal(P.checkRideGrade({ gsRms: 1.5, clRms: 90, spdDev: 70, sink: 3.8, past: 1500, tdOff: 18, stopped: false }).grade, 'D');
  assert.equal(P.checkRideGrade({}).grade, 'D', 'missing data scores 0, no NaN');
  assert.ok(Number.isFinite(P.checkRideGrade({}).score));
});
test('check ride: touchdown zone and crosswind allowance', () => {
  assert.equal(P.tdzScore(-20), 0); assert.equal(P.tdzScore(320), 1);
  assert.ok(P.tdzScore(75) > 0.6 && P.tdzScore(75) < 1);
  assert.ok(Math.abs(P.tdzScore(900) - 0.6) < 1e-9); assert.ok(P.tdzScore(1400) < 0.4);
  const calm = P.checkRideGrade({ ...perfect, clRms: 30, tdOff: 8 }), windy = P.checkRideGrade({ ...perfect, clRms: 30, tdOff: 8, cross: 8 });
  assert.ok(windy.score > calm.score, 'a crosswind widens the centreline tolerance');
});
test('LOWI constants: field 581 m, RWY 26 PAPI 3.5°, 08 3°', () => {
  assert.equal(P.LOWI_ELEV, 581); assert.equal(P.PAPI_26, 3.5); assert.equal(P.PAPI_08, 3); assert.equal(P.PAPI_DIST, 320);
  // the start of the check ride (10 km out) sits ~630 m above the runway on that path: ~1,200 m ASL
  const h = Math.tan(P.PAPI_26 * DEG) * (10000 + P.PAPI_DIST);
  assert.ok(P.LOWI_ELEV + h > 1150 && P.LOWI_ELEV + h < 1260);
});

await assertImports(test);
