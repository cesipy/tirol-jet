// Flight model (src/flight.js flightStep) against rough Eurofighter-class numbers.
import { loadData, tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

loadData('terrain');
const { mod: ctxMod } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: wmod } = await tryImport('world.js');
const { mod: F, err } = await tryImport('flight.js');
const { THREE, DEG } = ctxMod; const world = wmod?.world;
const skip = (!world && 'world.js failed to import') || err || (!F?.flightStep && 'flight.js does not export flightStep yet') || (!F?.makeState && 'no makeState') || undefined;

// seeded RNG for deterministic turbulence
const seeded = (s = 1) => () => (s = (s * 16807) % 2147483647) / 2147483647;
const R = world?.RUNWAY;
const flatEnv = (extra = {}) => ({ heightAt: () => 0, wind: new THREE.Vector3(), turbulence: 0, runway: null, rand: seeded(), ...extra });
const realEnv = (extra = {}) => ({ heightAt: world.heightAt, wind: new THREE.Vector3(), turbulence: 0, runway: R, rand: seeded(), ...extra });
const C = (o = {}) => ({ pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0, gearToggle: false, ...o });
const DT = 1 / 60;
const finite = s => [s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.y, s.vel.z, s.q.x, s.q.y, s.q.z, s.q.w].every(Number.isFinite);

function airborne(alt = 1500, speed = 200, hdg = 90, throttle = 0.7) {
  const s = F.makeState();
  s.pos.set(0, alt, 0);
  const e = new THREE.Euler(0, -hdg * DEG, 0, 'YXZ'); s.q.setFromEuler(e);
  const qbar = 0.5 * F.density(alt) * speed * speed, a0 = Math.max(0, (F.FM.mass * 9.81 / (qbar * F.FM.S) - F.FM.CL0) / F.FM.CLa);
  s.q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a0));
  s.vel.set(Math.sin(hdg * DEG), 0, -Math.cos(hdg * DEG)).multiplyScalar(speed);
  s.throttle = throttle; s.engine = throttle <= 0.9 ? 0.03 + 0.97 * throttle / 0.9 : 1; s.speed = speed;
  F.flightStep(s, C(), flatEnv(), 0);
  return s;
}
function onRunway() {
  const s = F.makeState(), dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz);
  s.pos.set(R.a.x + dx / L * 70, 0, R.a.z + dz / L * 70); s.pos.y = world.heightAt(s.pos.x, s.pos.z) + F.FM.gearH;
  s.onGround = true; s.gHdg = Math.atan2(dx, -dz); s.q.setFromEuler(new THREE.Euler(0, -s.gHdg, 0, 'YXZ'));
  s.throttle = 0; s.engine = F.FM.idle; s.gear = true; s.gearPos = 1; s.parkBrake = true;
  return s;
}
const run = (s, ctl, env, secs, stop) => {
  for (let t = 0; t < secs; t += DT) {
    const c = typeof ctl === 'function' ? ctl(s, t) : ctl;
    const ev = F.flightStep(s, c, env, DT);
    if (ev.crashed) return { t, crashed: ev.crashed };
    if (stop && stop(s, ev, t)) return { t, ev: { ...ev } };
  }
  return { t: secs };
};

test('trimmed level flight holds altitude and speed hands-off (FBW flight-path hold)', { skip }, () => {
  const s = airborne(1500, 200, 90, 0.7), y0 = s.pos.y;
  const r = run(s, C(), flatEnv(), 30);
  assert.ok(!r.crashed, r.crashed); assert.ok(finite(s), 'state finite');
  assert.ok(Math.abs(s.pos.y - y0) < 120, `altitude drift ${(s.pos.y - y0).toFixed(0)} m in 30 s`);
  assert.ok(Math.abs(s.gLoad - 1) < 0.2, `steady G ${s.gLoad.toFixed(2)}`);
  console.log(`  trim: 30 s hands-off Δalt ${(s.pos.y - y0).toFixed(1)} m, speed ${s.speed.toFixed(0)} m/s at 70 % throttle`);
});

test('max G pull is limited to ~9 G and reaches ≥ 7 G at 250 m/s', { skip }, () => {
  const s = airborne(2000, 250, 90, 0.9); let gmax = 0;
  run(s, C({ pitch: 1 }), flatEnv(), 3, st => { gmax = Math.max(gmax, st.gLoad); });
  assert.ok(gmax <= 9.5, `peak G ${gmax.toFixed(2)} ≤ 9.5`); assert.ok(gmax >= 7, `peak G ${gmax.toFixed(2)} ≥ 7`);
});

test('roll rate ≈ 150–280 °/s at 200 m/s', { skip }, () => {
  const s = airborne(2000, 200); let maxr = 0;
  run(s, C({ roll: 1 }), flatEnv(), 1.5, st => { maxr = Math.max(maxr, Math.abs(st.rates.z) / DEG); });
  assert.ok(maxr > 150 && maxr < 280, `roll rate ${maxr.toFixed(0)} °/s`);
});

test('dry vs afterburner top speed and Mach at 1500 m / 9000 m are plausible', { skip }, () => {
  const top = (alt, thr) => { const s = airborne(alt, 250, 90, thr); run(s, C(), flatEnv(), 150); return s; };
  const dry = top(1500, 0.9), ab = top(1500, 1.0), hi = top(9000, 1.0);
  console.log(`  top speed: dry@1500 M${dry.mach.toFixed(2)} (${(dry.speed * 3.6).toFixed(0)} km/h)  AB@1500 M${ab.mach.toFixed(2)}  AB@9000 M${hi.mach.toFixed(2)}`);
  assert.ok(dry.mach > 0.75 && dry.mach < 1.15, `dry top Mach at 1500 m ${dry.mach.toFixed(2)} (EF-2000 supercruise only at altitude)`);
  assert.ok(ab.mach > dry.mach + 0.05, 'afterburner faster than dry');
  assert.ok(ab.mach < 1.45, `AB Mach at 1500 m ${ab.mach.toFixed(2)} (real limit ~1.2 low level)`);
  assert.ok(hi.mach > ab.mach - 0.1, `high altitude AB Mach ${hi.mach.toFixed(2)} not lower than low level`);
});

test('stall: idle, nose held up at low speed → stall flag, no NaN', { skip }, () => {
  const s = airborne(3000, 120, 90, 0); let stalled = false;
  run(s, C({ pitch: 1, throttleDelta: -1 }), flatEnv(), 40, st => (stalled ||= st.stall, false));
  assert.ok(stalled, 'stall flag set at some point'); assert.ok(finite(s));
});

test('take-off from Innsbruck 26 → 08 threshold: lift-off within the 2000 m runway at 65–100 m/s', { skip }, () => {
  const s = onRunway(), x0 = s.pos.clone(); let lift = null;
  const r = run(s, (st) => C({ throttleDelta: 1, pitch: st.speed > 75 ? 0.6 : 0 }), realEnv(), 60, (st, ev) => { if (ev.liftoff) lift = { d: st.pos.distanceTo(x0), v: st.speed }; return !!lift; });
  assert.ok(!r.crashed, `crashed: ${r.crashed}`);
  assert.ok(lift, 'lifted off within 60 s');
  console.log(`  take-off: roll ${lift.d.toFixed(0)} m, lift-off ${lift.v.toFixed(0)} m/s (${(lift.v * 1.944).toFixed(0)} kt) after ${r.t.toFixed(1)} s`);
  assert.ok(lift.d < 1900, `ground roll ${lift.d.toFixed(0)} m`);
  assert.ok(lift.v > 65 && lift.v < 100, `lift-off speed ${lift.v.toFixed(0)} m/s`);
});

test('park brake holds at idle; throttle releases it', { skip }, () => {
  const s = onRunway(), x0 = s.pos.clone();
  run(s, C(), realEnv(), 5); assert.ok(s.pos.distanceTo(x0) < 0.5, `rolled ${s.pos.distanceTo(x0).toFixed(2)} m with park brake`);
  run(s, C({ throttleDelta: 1 }), realEnv(), 5); assert.ok(s.gSpeed > 3, `moving after throttle-up (${s.gSpeed.toFixed(1)} m/s)`);
});

test('gear: refuses to retract on the ground; retracts in the air in ≈ gearTime', { skip }, () => {
  const g = onRunway(); F.flightStep(g, C({ gearToggle: true }), realEnv(), DT); assert.equal(g.gear, true, 'gear stays down on the ground');
  const s = airborne(1500, 150); s.gear = true; s.gearPos = 1;
  F.flightStep(s, C({ gearToggle: true }), flatEnv(), DT); assert.equal(s.gear, false, 'gear up commanded');
  run(s, C(), flatEnv(), F.FM.gearTime + 0.2); assert.ok(s.gearPos < 0.01, `gearPos ${s.gearPos.toFixed(2)} after gearTime`);
});

test('landing: 3° approach at ~75 m/s, gear down → touchdown, then brakes stop the jet on the runway', { skip }, () => {
  // start 2.5 km before the 08 threshold, on the extended centreline, 3° glide path
  const s = F.makeState(), dir = R.b.clone().sub(R.a).normalize(), hdg = Math.atan2(dir.x, -dir.z) / DEG;
  const st = R.a.clone().addScaledVector(dir, -2500); st.y = R.elev + 2500 * Math.tan(3 * DEG) + 20;
  Object.assign(s, airborne(st.y, 78, hdg, 0.45)); s.pos.copy(st); s.gear = true; s.gearPos = 1;
  let td = null, landed = null;
  const r = run(s, (p) => {
    const agl = p.pos.y - world.heightAt(p.pos.x, p.pos.z);
    // simple autopilot: hold -4 m/s sink until flare at 8 m, then -1.5 m/s; brake after touchdown
    const wantVs = agl > 8 ? -4 : -1.2;
    return C({ pitch: p.onGround ? 0 : THREE.MathUtils.clamp((wantVs - p.vel.y) * 0.25, -1, 1), throttleDelta: p.onGround ? -1 : THREE.MathUtils.clamp((76 - p.speed) * 0.4 - (p.throttle - 0.5) * 0.5, -1, 1), brake: p.onGround ? 1 : 0, airbrake: p.onGround ? 1 : 0 });
  }, realEnv(), 120, (p, ev) => { if (ev.touchdown) td = { v: p.speed, x: p.pos.clone() }; if (ev.landed) landed = p.pos.clone(); return !!landed; });
  assert.ok(!r.crashed, `crashed: ${r.crashed}`);
  assert.ok(td, 'touched down'); assert.ok(landed, 'came to a stop');
  const roll = td.x.distanceTo(landed);
  console.log(`  landing: touchdown ${td.v.toFixed(0)} m/s (${(td.v * 1.944).toFixed(0)} kt), roll-out ${roll.toFixed(0)} m`);
  assert.ok(td.v < 90, `touchdown speed ${td.v.toFixed(0)} m/s (autothrottle should hold ~76)`);
  assert.ok(roll < 1800, `landing roll ${roll.toFixed(0)} m`);
});

test('hard landing (8 m/s sink) is a crash', { skip }, () => {
  const s = airborne(R.elev + 30, 80, R.hdg, 0.3); s.pos.copy(R.a.clone().lerp(R.b, 0.3)); s.pos.y = R.elev + 6; s.gear = true; s.gearPos = 1; s.vel.y = -8;
  const r = run(s, C(), realEnv(), 3);
  assert.match(String(r.crashed), /Hard landing|CRASH/i);
});

test('belly landing with gear up is a crash', { skip }, () => {
  const s = airborne(R.elev + 5, 80, R.hdg, 0.3); s.pos.copy(R.a.clone().lerp(R.b, 0.3)); s.pos.y = R.elev + 3; s.vel.y = -2;
  const r = run(s, C(), realEnv(), 3);
  assert.ok(r.crashed, 'crash expected');
});

test('fuzz: 5 min of random stick + turbulence + gusty wind never yields NaN and stays inside Mach 2.5', { skip }, () => {
  const rnd = seeded(42), s = airborne(4000, 220, 90, 0.8), wind = new THREE.Vector3(), env = flatEnv({ heightAt: () => -1e4, wind, turbulence: 1, rand: seeded(7) });
  let c = C(), maxM = 0;
  for (let t = 0; t < 300; t += DT) {
    if (rnd() < 0.03) c = C({ pitch: rnd() * 2 - 1, roll: rnd() * 2 - 1, yaw: rnd() * 2 - 1, throttleDelta: rnd() * 2 - 1, airbrake: rnd() < 0.2 ? 1 : 0, gearToggle: rnd() < 0.01 });
    wind.set(Math.sin(t) * 15, Math.sin(t * 3.1) * 5, Math.cos(t * 0.7) * 15);
    F.flightStep(s, c, env, rnd() < 0.05 ? 0.05 : DT);   // occasional long frames (main.js caps dt at 0.05)
    assert.ok(finite(s), `NaN at t=${t.toFixed(2)}`);
    maxM = Math.max(maxM, s.mach);
  }
  assert.ok(maxM < 2.5, `max Mach ${maxM.toFixed(2)}`);
});

test('performance: flightStep < 40 µs per 60 Hz frame', { skip }, () => {
  const s = airborne(2000, 200), env = flatEnv(), c = C({ pitch: 0.3, roll: 0.2 });
  for (let i = 0; i < 2000; i++) F.flightStep(s, c, env, DT);
  const t0 = performance.now(); for (let i = 0; i < 20000; i++) F.flightStep(s, i % 600 < 300 ? c : C(), env, DT);
  const us = (performance.now() - t0) / 20000 * 1000;
  console.log(`  flightStep ${us.toFixed(1)} µs/frame`);
  assert.ok(us < 40, `${us.toFixed(1)} µs`);
});

// boundary autopilot (flight.js stepPlane): steer to the nearest point inside the map ahead of the jet, not to the world origin
test('returnPoint: boundary autopilot turns back just enough at the map edge', { skip: skip || (!F?.returnPoint && 'no returnPoint') }, () => {
  const b = { X0: world.X0, X1: world.X1, Z0: world.Z0, Z1: world.Z1 }, inset = 4800, hdg = (px, pz, q) => (Math.atan2(q.x - px, -(q.z - pz)) / DEG + 360) % 360;
  // north edge (north of Munich), flying north-east: target lies east-south-east, nowhere near the Innsbruck heading (~180°)
  const px = 8000, pz = world.Z0 + 1000, d = Math.SQRT1_2;
  const q = F.returnPoint(px, pz, d, -d, b, inset, 6000);
  assert.ok(world.inMap(q.x, q.z, -inset + 1), 'target inside the shrunk map');
  const h = hdg(px, pz, q);
  assert.ok(h > 90 && h < 150, `heading to target ${h.toFixed(0)}° (want a turn to ~SE, not back to Innsbruck)`);
  // straight out over the north edge: straight back south (same x)
  const q2 = F.returnPoint(px, pz, 0, -1, b, inset, 6000);
  assert.equal(q2.x, px); assert.equal(q2.z, world.Z0 + inset);
  // west edge flying west-north-west: turns back in to the north-east, keeping its northward progress (the origin is at ~150°)
  const q3 = F.returnPoint(world.X0 + 500, -40000, -0.9, -0.44, b, inset, 6000), h3 = hdg(world.X0 + 500, -40000, q3);
  assert.ok(h3 > 0 && h3 < 90, `west edge heading ${h3.toFixed(0)}°`);
  // a point well inside the map stays where the jet is heading
  const q4 = F.returnPoint(0, -50000, 1, 0, b, inset, 6000);
  assert.deepEqual([q4.x, q4.z], [6000, -50000]);
  // a rectangle narrower than 2 × inset: the middle (no NaN, no inverted clamp)
  const q5 = F.returnPoint(0, 0, 1, 0, { X0: -1000, X1: 1000, Z0: -1000, Z1: 1000 }, 4800, 6000);
  assert.deepEqual([q5.x, q5.z], [0, 0]);
});

await assertImports(test);
