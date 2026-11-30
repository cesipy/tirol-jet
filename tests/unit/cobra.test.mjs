// Cobra manoeuvre (src/flight.js: controls.cobra = key K overrides the FCS α-limiter).
import { loadData, tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

loadData('terrain');
const { mod: ctxMod } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: wmod } = await tryImport('world.js');
const { mod: F, err } = await tryImport('flight.js');
const { THREE, DEG } = ctxMod; const world = wmod?.world;
const skip = (!world && 'world.js failed to import') || err || (!F?.flightStep && 'flight.js does not export flightStep yet') || undefined;

const seeded = (s = 1) => () => (s = (s * 16807) % 2147483647) / 2147483647;
const R = world?.RUNWAY;
const flatEnv = () => ({ heightAt: () => 0, wind: new THREE.Vector3(), turbulence: 0, runway: null, rand: seeded() });
const realEnv = () => ({ heightAt: world.heightAt, wind: new THREE.Vector3(), turbulence: 0, runway: R, rand: seeded() });
const C = (o = {}) => ({ pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0, gearToggle: false, cobra: false, ...o });
const DT = 1 / 60;
const finite = s => [s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.y, s.vel.z, s.q.x, s.q.y, s.q.z, s.q.w].every(Number.isFinite);

function airborne(alt = 1500, speed = 200, hdg = 90, throttle = 0.7) {
  const s = F.makeState();
  s.pos.set(0, alt, 0);
  s.q.setFromEuler(new THREE.Euler(0, -hdg * DEG, 0, 'YXZ'));
  const qbar = 0.5 * F.density(alt) * speed * speed, a0 = Math.max(0, (F.FM.mass * 9.81 / (qbar * F.FM.S) - F.FM.CL0) / F.FM.CLa);
  s.q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a0));
  s.vel.set(Math.sin(hdg * DEG), 0, -Math.cos(hdg * DEG)).multiplyScalar(speed);
  s.throttle = throttle; s.engine = throttle <= 0.9 ? 0.03 + 0.97 * throttle / 0.9 : 1; s.speed = speed;
  F.flightStep(s, C(), flatEnv(), 0);
  return s;
}

// level at 600 km/h, 1500 m: hold K 2.5 s, release, fly hands-off 4 s
function cobraRun(kmh = 600, alt = 1500, hold = 2.5) {
  const s = airborne(alt, kmh / 3.6, 90, 0.7), env = flatEnv(), v0 = s.speed, y0 = s.pos.y;
  let peak = 0, gmax = 0, yMin = y0, yMax = y0, rec = null, after = 0, crashed = null, active = false, vAtRelease = 0;
  for (let t = 0; t < hold + 4; t += DT) {
    const k = t < hold;
    const ev = F.flightStep(s, C({ cobra: k }), env, DT);
    if (ev.crashed) { crashed = ev.crashed; break; }
    if (k) { peak = Math.max(peak, s.aoa); active ||= s.cobra.active; vAtRelease = s.speed; }
    gmax = Math.max(gmax, Math.abs(s.gLoad));
    yMin = Math.min(yMin, s.pos.y); yMax = Math.max(yMax, s.pos.y);
    if (!k && rec === null && s.aoa < 15) rec = t - hold;
    if (!k && rec !== null && t - hold > rec + 0.3) after = Math.max(after, s.aoa);   // no wild re-pitch after the recovery
  }
  return { s, v0, peak, gmax, yMin: yMin - y0, yMax: yMax - y0, rec, after, crashed, active, vAtRelease, loss: 1 - vAtRelease / v0 };
}

test('Cobra at 600 km/h: K held 2.5 s → AoA ≥ 70°, ≥ 35 % speed loss, bounded altitude, ≤ 10 G; recovers < 15° within 2 s', { skip }, () => {
  const r = cobraRun();
  console.log(`  cobra: peak AoA ${r.peak.toFixed(0)}°, speed ${(r.v0 * 3.6).toFixed(0)} → ${(r.vAtRelease * 3.6).toFixed(0)} km/h (−${(r.loss * 100).toFixed(0)} %), ` +
    `alt ${r.yMin.toFixed(0)}/+${r.yMax.toFixed(0)} m, peak ${r.gmax.toFixed(1)} G, recovery to < 15° in ${r.rec?.toFixed(2)} s, max AoA after ${r.after.toFixed(0)}°`);
  assert.ok(!r.crashed, r.crashed); assert.ok(finite(r.s), 'state finite'); assert.ok(r.active, 'cobra engaged');
  assert.ok(r.peak >= 70, `peak AoA ${r.peak.toFixed(0)}°`);
  assert.ok(r.loss >= 0.35, `speed loss ${(r.loss * 100).toFixed(0)} %`);
  assert.ok(r.yMax < 250 && r.yMin > -250, `altitude change ${r.yMin.toFixed(0)} / +${r.yMax.toFixed(0)} m`);
  assert.ok(r.gmax <= 10.5, `peak G ${r.gmax.toFixed(1)}`);
  assert.ok(r.rec !== null && r.rec <= 2, `AoA < 15° ${r.rec?.toFixed(2)} s after release`);
  assert.ok(r.after < 26, `AoA after recovery ${r.after.toFixed(0)}° (no re-pitch / oscillation)`);
  assert.equal(r.s.cobra.active, false); assert.equal(r.s.stall, false);
});

test('Cobra state is exposed on the plane (active, aoa, t)', { skip }, () => {
  const s = airborne(1500, 160, 90, 0.7);
  for (let t = 0; t < 1; t += DT) F.flightStep(s, C({ cobra: true }), flatEnv(), DT);
  assert.equal(s.cobra.active, true); assert.ok(s.cobra.t > 0.9 && s.cobra.t < 1.1, `t ${s.cobra.t}`);
  assert.ok(Math.abs(s.cobra.aoa - s.aoa) < 1e-6 && s.cobra.aoa > 40, `aoa ${s.cobra.aoa.toFixed(0)}°`);
});

test('K does nothing on the ground (runway) and with gear down', { skip }, () => {
  const g = F.makeState(), dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz);
  g.pos.set(R.a.x + dx / L * 70, 0, R.a.z + dz / L * 70); g.pos.y = world.heightAt(g.pos.x, g.pos.z) + F.FM.gearH;
  g.onGround = true; g.gHdg = Math.atan2(dx, -dz); g.q.setFromEuler(new THREE.Euler(0, -g.gHdg, 0, 'YXZ'));
  g.throttle = 1; g.engine = 1.5; g.gear = true; g.gearPos = 1;
  let maxP = 0;
  for (let t = 0; t < 8; t += DT) { const ev = F.flightStep(g, C({ cobra: true }), realEnv(), DT); assert.ok(!ev.crashed, ev.crashed); maxP = Math.max(maxP, g.gPitch); if (!g.onGround) break; }
  assert.equal(g.cobra.active, false); assert.ok(maxP < 1e-6, 'nose stays down'); assert.equal(g.cobra.block, g.onGround ? 'GND' : g.cobra.block);

  const s = airborne(1500, 110, 90, 0.6); s.gear = true; s.gearPos = 1;
  let peak = 0;
  for (let t = 0; t < 2.5; t += DT) { F.flightStep(s, C({ cobra: true }), flatEnv(), DT); peak = Math.max(peak, s.aoa); }
  assert.equal(s.cobra.active, false); assert.equal(s.cobra.block, 'GEAR'); assert.ok(peak < 20, `AoA with gear down ${peak.toFixed(0)}°`);
});

test('outside the speed window K is refused (too slow / too fast); a fast entry engages once slowed down', { skip }, () => {
  const slow = airborne(1500, 200 / 3.6, 90, 0.9);
  F.flightStep(slow, C({ cobra: true }), flatEnv(), DT);
  assert.equal(slow.cobra.active, false); assert.equal(slow.cobra.block, 'SLOW');
  const fast = airborne(500, 900 / 3.6, 90, 0.7); let gmax = 0;
  for (let t = 0; t < 1; t += DT) { F.flightStep(fast, C({ cobra: true }), flatEnv(), DT); gmax = Math.max(gmax, fast.gLoad); }
  assert.equal(fast.cobra.active, false); assert.equal(fast.cobra.block, 'FAST'); assert.ok(gmax < 2, `no pull while refused (${gmax.toFixed(1)} G)`);
  // 720 km/h low down is over the dynamic-pressure limit; with idle + airbrake it slows and the held key then engages, ≤ 10.5 G
  const s = airborne(800, 720 / 3.6, 90, 0.7); let engaged = null; gmax = 0;
  for (let t = 0; t < 20 && !engaged; t += DT) {
    F.flightStep(s, C({ cobra: true, throttleDelta: -1, airbrake: 1 }), flatEnv(), DT);
    if (s.cobra.active) engaged = s.speed * 3.6;
  }
  assert.ok(engaged, 'engaged after slowing down');
  for (let t = 0; t < 2; t += DT) { F.flightStep(s, C({ cobra: true }), flatEnv(), DT); gmax = Math.max(gmax, s.gLoad); }
  console.log(`  cobra: refused above the limit, engaged at ${engaged.toFixed(0)} km/h at 800 m, peak ${gmax.toFixed(1)} G`);
  assert.ok(gmax <= 10.5, `peak G ${gmax.toFixed(1)}`);
});

test('holding K forever ends by itself (time / speed limit), the jet recovers and needs a re-press', { skip }, () => {
  const s = airborne(2500, 450 / 3.6, 90, 0.7), env = flatEnv(); let ended = null;
  for (let t = 0; t < 10; t += DT) { F.flightStep(s, C({ cobra: true }), env, DT); if (ended === null && !s.cobra.active && t > 0.1) ended = t; }
  assert.ok(ended !== null && ended <= F.FM.cobraMaxT + 0.1, `auto end at ${ended?.toFixed(2)} s`);
  assert.equal(s.cobra.active, false); assert.ok(s.aoa < 30, `AoA ${s.aoa.toFixed(0)}° 10 s later`); assert.ok(finite(s));
  F.flightStep(s, C(), env, DT); F.flightStep(s, C({ cobra: true }), env, DT);
  assert.ok(s.cobra.active || s.cobra.block, 're-press is evaluated again');
});

test('normal flight is unchanged without K: full pull stays ≤ 24° AoA / 9.5 G', { skip }, () => {
  const s = airborne(2000, 160, 90, 0.9); let amax = 0, gmax = 0;
  for (let t = 0; t < 3; t += DT) { F.flightStep(s, C({ pitch: 1 }), flatEnv(), DT); amax = Math.max(amax, s.aoa); gmax = Math.max(gmax, s.gLoad); }
  assert.ok(amax < 26, `AoA ${amax.toFixed(1)}°`); assert.ok(gmax < 9.5, `G ${gmax.toFixed(1)}`); assert.equal(s.cobra.active, false);
});

test('roll stick in the cobra: much reduced roll rate, still finite', { skip }, () => {
  const s = airborne(1500, 160, 90, 0.7);
  for (let t = 0; t < 1.2; t += DT) F.flightStep(s, C({ cobra: true }), flatEnv(), DT);
  let maxr = 0;
  for (let t = 0; t < 0.8; t += DT) { F.flightStep(s, C({ cobra: true, roll: 1 }), flatEnv(), DT); maxr = Math.max(maxr, Math.abs(s.rates.z) / DEG); }
  assert.ok(maxr < 80, `roll rate ${maxr.toFixed(0)} °/s at α ${s.aoa.toFixed(0)}°`); assert.ok(finite(s));
});

await assertImports(test);
