// Flight-model benchmark: runs the real flightStep() from src/flight.js headless on flat ground, zero wind.
//   cd tools/physics && node --import ./register.mjs bench.mjs [--json] [--set Cd0=0.035,rollRateMax=250d] [--flight=/abs/path/flight_variant.mjs]
//   --set    overrides exported FM constants before running (suffix d = degrees, e.g. aLim=26d)
//   --flight runs a modified copy of flight.js instead (its imports must point at src/ctx.js / src/jet.js)
// Each scenario flies the jet with a small autopilot that only uses the public controls
// (pitch / roll / yaw / throttleDelta / brake / airbrake), exactly like a player would.
import './setup.mjs';
const { THREE, DEG } = await import('../../src/ctx.js');
import { pathToFileURL } from 'node:url';
const arg = k => process.argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : undefined);
const flightPath = arg('flight');
const { flightStep, makeState, FM } = await import(flightPath ? pathToFileURL(flightPath).href : '../../src/flight.js');
for (const kv of (arg('set') || '').split(',').filter(Boolean)) {
  const [k, v] = kv.split('='); if (!(k in FM)) { console.error(`FM has no field ${k}`); process.exit(1); }
  FM[k] = v.endsWith('d') ? parseFloat(v) * DEG : parseFloat(v);
}

const V3 = THREE.Vector3, clamp = THREE.MathUtils.clamp;
const KMH = 3.6, DT = 1 / 60;

// ---------------------------------------------------------------- environment: flat ground at 0 m, no wind
let seed = 12345;
const rand = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ENV = { heightAt: () => 0, wind: new V3(), turbulence: 0, rand,
  runway: { a: new V3(0, 0, 0), b: new V3(0, 0, -6000), width: 45, length: 6000 } };

// ---------------------------------------------------------------- helpers
const engineFor = t => t <= 0.9 ? FM.idle + (1 - FM.idle) * t / 0.9 : 1 + (FM.abFactor - 1) * (t - 0.9) / 0.1;
const rho = h => 1.225 * Math.exp(-h / 8500);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function axes(s) { s.fwd.set(0, 0, -1).applyQuaternion(s.q); s.up.set(0, 1, 0).applyQuaternion(s.q); s.right.set(1, 0, 0).applyQuaternion(s.q); }

// airborne, wings level, heading north (-Z), trimmed α for 1 G, engine already spooled to `throttle`
function airState({ alt = 1000, speed = 200, gear = false, throttle = 0.7, gamma = 0 }) {
  const s = makeState();
  s.pos.set(0, alt, 0);
  const g = gear ? 1 : 0, qbar = 0.5 * rho(alt) * speed * speed;
  const a0 = clamp((FM.mass * FM.g * Math.cos(gamma) / (qbar * FM.S) - FM.CL0 - FM.CLflaps * g) / FM.CLa, 0, 0.35);
  s.q.setFromEuler(new THREE.Euler(gamma + a0, 0, 0, 'YXZ')); axes(s);
  s.vel.set(0, Math.sin(gamma), -Math.cos(gamma)).multiplyScalar(speed);
  s.throttle = throttle; s.engine = engineFor(throttle);
  s.gear = gear; s.gearPos = g; s.speed = speed;
  return s;
}
function groundState({ throttle = 1 }) {
  const s = makeState();
  s.pos.set(0, FM.gearH, -60); s.onGround = true; s.gHdg = 0; s.gPitch = 0; s.gSpeed = 0;
  s.q.identity(); axes(s);
  s.throttle = throttle; s.engine = FM.idle; s.gear = true; s.gearPos = 1; s.parkBrake = true;
  return s;
}
const bankOf = s => Math.atan2(-s.right.y, s.up.y);
const gammaOf = s => Math.asin(clamp(s.vel.y / Math.max(s.vel.length(), 1e-6), -1, 1));
const hdgOf = s => Math.atan2(s.vel.x, -s.vel.z);
// replica of the FBW "neutral stick" load factor (flight-path hold, bank compensated)
function nzHold(s) {
  const vh = s.vel.clone().normalize(), cosG = Math.sqrt(Math.max(0, 1 - vh.y * vh.y));
  const ld = s.up.clone().addScaledVector(vh, -s.up.dot(vh)).normalize(), cy = ld.y;
  const full = cosG / Math.max(cy, 0.5);
  return cy >= 0.5 ? full : THREE.MathUtils.lerp(1, full, smooth(0.15, 0.5, cy));
}
// stick deflection that commands load factor nz (inverse of the FBW stick shaping)
function stickFor(s, nz) {
  const h = nzHold(s);
  const pe = clamp(nz >= h ? (nz - h) / (FM.nzMax - h) : (nz - h) / (h - FM.nzMin), -1, 1);
  return Math.sign(pe) * Math.pow(Math.abs(pe), 1 / 1.4);
}
const C = () => ({ pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0 });
// limits watch across all scenarios
const peak = { g: 0, gMin: 9, aoa: 0, aoaNeg: 0 };
function step(s, c, dt = DT) {
  const ev = flightStep(s, c, ENV, dt);
  if (!s.onGround) { peak.g = Math.max(peak.g, s.gLoad); peak.gMin = Math.min(peak.gMin, s.gLoad); peak.aoa = Math.max(peak.aoa, s.aoa); peak.aoaNeg = Math.min(peak.aoaNeg, s.aoa); }
  return ev;
}
// level-flight / level-turn autopilot: holds altitude `alt` at bank `phi` (rad)
function levelAP(s, c, alt, phi = 0, extraNz = 0) {
  const bank = bankOf(s);
  c.roll = clamp((phi - bank) * 2.5 - s.rates.z * 0.25, -1, 1);
  const nzLevel = 1 / Math.max(Math.cos(bank), 0.12);
  c.pitch = stickFor(s, nzLevel + extraNz + clamp(0.004 * (alt - s.pos.y) - 0.04 * s.vel.y, -1.5, 1.5));
}

// ---------------------------------------------------------------- scenarios
const R = {};

function takeoff(throttle) {
  const s = groundState({ throttle }), c = C();
  for (let t = 0; t < 6; t += DT) { c.brake = 1; step(s, c); }        // run up on the brakes
  s.parkBrake = false; c.brake = 0;
  const x0 = s.pos.z; let vRot = null, vLof = null, dLof = null, d15 = null, t = 0, crash = null, maxPitch = 0;
  for (; t < 90; t += DT) {
    if (s.onGround) c.pitch = s.gSpeed * KMH > 250 ? 1 : 0;           // rotate at 250 km/h
    else {                                                            // initial climb: hold γ ≈ 10°
      const gm = gammaOf(s);
      c.pitch = stickFor(s, nzHold(s) + s.speed / FM.g * 1.2 * (10 * DEG - gm));
      c.roll = clamp(-bankOf(s) * 2.5, -1, 1);
    }
    const ev = step(s, c);
    if (ev.crashed) { crash = ev.crashed; break; }
    if (s.onGround && vRot === null && s.gPitch > 0.5 * DEG) vRot = s.gSpeed;
    maxPitch = Math.max(maxPitch, Math.asin(s.fwd.y) / DEG);
    if (ev.liftoff) { vLof = s.vel.length(); dLof = x0 - s.pos.z; }
    if (!s.onGround && d15 === null && s.pos.y - FM.gearH > 15) { d15 = x0 - s.pos.z; }
    if (d15 !== null && t > 2) break;
  }
  return { vRot, vLof, dLof, d15, crash, maxPitch };
}

function maxSpeed(alt, throttle) {
  const s = airState({ alt, speed: 240, throttle }), c = C();
  let last = s.speed, t = 0;
  for (; t < 900; t += DT) {
    levelAP(s, c, alt);
    const ev = step(s, c); if (ev.crashed) return { v: NaN, crash: ev.crashed };
    if (Math.abs(t % 10) < DT) { if (t > 20 && Math.abs(s.speed - last) < 0.25) break; last = s.speed; }
  }
  return { v: s.speed, mach: s.mach, t };
}

function sustainedTurn(V, alt, throttle) {
  const s = airState({ alt, speed: V, throttle }), c = C();
  let nzT = 3, I = 0, hdgSum = 0, hdgPrev = hdgOf(s), gSum = 0, aSum = 0, n = 0, vSum = 0, hErr = 0;
  for (let t = 0; t < 150; t += DT) {
    // PI speed loop (pull harder if too fast) with anti-windup at the α-limited load factor
    const nzAvail = Math.min(FM.nzMax, 0.5 * rho(s.pos.y) * s.speed ** 2 * FM.S * (FM.CLa * FM.aLim + FM.CL0) / (FM.mass * FM.g)) - 0.3;
    const raw = 3 + 0.03 * I + 0.08 * (s.speed - V);
    if (!((raw >= nzAvail && s.speed > V) || (raw <= 1.05 && s.speed < V))) I += (s.speed - V) * DT;
    nzT = clamp(3 + 0.03 * I + 0.08 * (s.speed - V), 1.05, nzAvail);
    // pitch stick = load factor (speed loop); bank = flight-path / altitude hold
    const gT = clamp(0.004 * (alt - s.pos.y), -0.1, 0.1);
    const phi = clamp(Math.acos(1 / nzT) + 2 * (gammaOf(s) - gT), 0, 88 * DEG), bank = bankOf(s);
    c.roll = clamp((phi - bank) * 2.5 - s.rates.z * 0.25, -1, 1);
    c.pitch = stickFor(s, nzT);
    const ev = step(s, c); if (ev.crashed) return { crash: ev.crashed };
    const h = hdgOf(s); let d = h - hdgPrev; d = (d + 3 * Math.PI) % (2 * Math.PI) - Math.PI; hdgPrev = h;
    if (t > 120) { hdgSum += d; gSum += s.gLoad; aSum += s.aoa; vSum += s.speed; hErr = Math.max(hErr, Math.abs(s.pos.y - alt)); n++; }
  }
  return { rate: Math.abs(hdgSum) / (n * DT) / DEG, g: gSum / n, aoa: aSum / n, v: vSum / n, hErr };
}

function pull(V, alt, secs = 4) {
  const s = airState({ alt, speed: V, throttle: 1 }), c = C();
  let g = 0, a = 0;
  for (let t = 0; t < secs; t += DT) { c.pitch = 1; c.roll = clamp(-bankOf(s) * 2.5, -1, 1); const ev = step(s, c); if (ev.crashed) break; g = Math.max(g, s.gLoad); a = Math.max(a, s.aoa); }
  return { g, aoa: a };
}

function stall(gear) {
  const alt = 1500, s = airState({ alt, speed: 110, throttle: 0, gear }), c = C();
  let vLim = null, vMin = Infinity, vStallFlag = null;
  for (let t = 0; t < 120; t += DT) {
    levelAP(s, c, alt);
    const ev = step(s, c); if (ev.crashed) break;
    if (vLim === null && s.aoa >= FM.aLim / DEG - 0.7) vLim = s.speed;
    if (vStallFlag === null && s.stall) vStallFlag = s.speed;
    if (alt - s.pos.y > 30) break;                                    // can no longer hold 1 G level
    vMin = Math.min(vMin, s.speed);
  }
  return { vLim, vMin, vStallFlag };
}

// max climb rate at constant speed = specific excess power Ps = V·(dV/dt)/g in 1 G level flight
// (measured over 1 s of level flight with full AB at speed V, altitude alt)
function climb(V, alt = 1000) {
  const s = airState({ alt, speed: V, throttle: 1 }), c = C();
  for (let t = 0; t < 0.5; t += DT) { levelAP(s, c, alt); step(s, c); }
  const v0 = s.speed, h0 = s.pos.y; let t = 0;
  for (; t < 1; t += DT) { levelAP(s, c, alt); step(s, c); }
  const ps = (s.speed * s.speed - v0 * v0) / 2 / FM.g / t + (s.pos.y - h0) / t;
  return { ps, vs: Math.min(ps, V) };
}

// path-hold check: neutral stick, level, constant throttle – how far does the flight path drift?
function pathHold(V, alt, throttle) {
  const s = airState({ alt, speed: V, throttle }), c = C();
  for (let t = 0; t < 10; t += DT) { c.roll = clamp(-bankOf(s) * 2.5, -1, 1); step(s, c); }
  return { gamma: gammaOf(s) / DEG, dh: s.pos.y - alt };
}

function rollRate(V, alt) {
  const s = airState({ alt, speed: V, throttle: 0.85 }), c = C();
  let pk = 0, ang = 0, t360 = null;
  for (let t = 0; t < 5; t += DT) {
    c.roll = 1; c.pitch = 0;
    step(s, c);
    pk = Math.max(pk, Math.abs(s.rates.z));
    ang += Math.abs(s.rates.z) * DT;
    if (t360 === null && ang >= 2 * Math.PI) t360 = t;
  }
  return { peak: pk / DEG, t360 };
}

function bleed(V0, alt, nz, throttle) {
  const s = airState({ alt, speed: V0, throttle }), c = C();
  const phi = Math.acos(1 / nz); let v5 = null, gS = 0, n = 0;
  for (let t = 0; t < 10; t += DT) {
    // roll in first (1 s) then pull nz
    levelAP(s, c, alt, phi);
    const bank = bankOf(s); c.pitch = stickFor(s, Math.min(nz, 1 / Math.max(Math.cos(bank), 0.14)));
    const ev = step(s, c); if (ev.crashed) return { crash: ev.crashed };
    if (t > 2) { gS += s.gLoad; n++; }
    if (v5 === null && t >= 2) v5 = s.speed;
  }
  return { rate: (v5 - s.speed) * KMH / 8, g: gS / n, vEnd: s.speed };
}

function approach(V) {
  const alt = 600, s = airState({ alt, speed: V, throttle: 0.5, gear: true }), c = C();
  let aS = 0, thS = 0, n = 0;
  for (let t = 0; t < 60; t += DT) {
    levelAP(s, c, alt);
    c.throttleDelta = clamp(0.3 * (V - s.speed), -1, 1);
    step(s, c);
    if (t > 45) { aS += s.aoa; thS += s.throttle; n++; }
  }
  return { aoa: aS / n, throttle: thS / n };
}

// pilot holds the sink rate and 260 km/h (autothrottle) down to touchdown, then brakes + idle
function landing(V, sink) {
  const gT = -Math.asin(sink / V);
  const s = airState({ alt: FM.gearH + sink * 6, speed: V, gear: true, throttle: 0.2, gamma: gT });   // ≥ 6 s of final (touchdown needs airT > 3 s)
  s.pos.z = -800;
  const c = C(); let td = null, crash = null, x0 = null, t = 0, vTd = null, sinkTd = null;
  for (; t < 90; t += DT) {
    if (!s.onGround) {
      c.pitch = stickFor(s, nzHold(s) + s.speed / FM.g * 2 * (gT - gammaOf(s)));
      c.roll = clamp(-bankOf(s) * 2.5, -1, 1);
      c.throttleDelta = clamp(0.3 * (V - s.speed), -1, 1);
      sinkTd = -s.vel.y;
    } else { c.pitch = 0; c.roll = 0; c.brake = 1; c.throttleDelta = -1; }
    const ev = step(s, c);
    if (ev.crashed) { crash = ev.crashed; break; }
    if (ev.touchdown) { td = true; x0 = s.pos.z; vTd = s.gSpeed; }
    if (ev.landed) break;
  }
  return { td, crash, roll: x0 !== null && !crash && !s.landRoll ? x0 - s.pos.z : null, vTd, sinkTd };
}

// ---------------------------------------------------------------- run
const t0 = performance.now();
const toAB = takeoff(1), toDry = takeoff(0.9);
const vmax = { d1: maxSpeed(1000, 0.9), a1: maxSpeed(1000, 1), d5: maxSpeed(5000, 0.9), a5: maxSpeed(5000, 1) };
const turn = sustainedTurn(600 / KMH, 1000, 1), turnDry = sustainedTurn(600 / KMH, 1000, 0.9);
const pullHi = pull(800 / KMH, 3000), pullLo = pull(350 / KMH, 3000, 6), pullVhi = pull(1100 / KMH, 1000, 3);
const stUp = stall(false), stDn = stall(true);
const cl600 = climb(600 / KMH), cl900 = climb(900 / KMH), cl1100 = climb(1100 / KMH);
const hold260 = pathHold(260 / KMH, 1000, 0.55), hold600 = pathHold(600 / KMH, 1000, 0.9);
const turn900 = sustainedTurn(900 / KMH, 1000, 1);
const roll600 = rollRate(600 / KMH, 3000), roll300 = rollRate(300 / KMH, 3000);
const bl = bleed(850 / KMH, 1000, 7, 1), blDry = bleed(850 / KMH, 1000, 7, 0.9);
const appr = approach(260 / KMH);
const landOk = landing(260 / KMH, 3), landHard = landing(260 / KMH, 8);
const ms = performance.now() - t0;

const rows = [];
const f = (v, d = 0) => v === null || v === undefined || Number.isNaN(v) ? '—' : (+v).toFixed(d);
// target [lo, hi]; OK inside, ~ within ±20 % of the range, ! outside
function row(metric, sim, lo, hi, unit = '', d = 0, note = '') {
  let st = '!';
  if (typeof sim === 'number' && !Number.isNaN(sim)) {
    if (sim >= lo && sim <= hi) st = 'OK';
    else if (sim >= lo * 0.8 && sim <= hi * 1.2) st = '~';
  }
  const tgt = lo === hi ? `${lo}` : hi >= 1e8 ? `> ${lo}` : lo <= -1e8 ? `< ${hi}` : `${lo}–${hi}`;
  rows.push([metric, `${f(sim, d)} ${unit}`.trim(), `${tgt} ${unit}`.trim(), st, note]);
}
function rowBool(metric, ok, simTxt, tgtTxt, note = '') { rows.push([metric, simTxt, tgtTxt, ok ? 'OK' : '!', note]); }

row('Take-off roll, AB (brake release → lift-off)', toAB.dLof, 300, 700, 'm', 0, toAB.crash || '');
row('  lift-off speed, AB', toAB.vLof * KMH, 260, 300, 'km/h');
row('  distance to 15 m (50 ft), AB', toAB.d15, 450, 1000, 'm');
row('Take-off roll, dry (MIL)', toDry.dLof, 500, 1100, 'm', 0, toDry.crash || '');
row('  lift-off speed, dry', toDry.vLof * KMH, 260, 300, 'km/h');
row('Max level speed, dry, 1000 m', vmax.d1.v * KMH, 1050, 1250, 'km/h', 0, `M${f(vmax.d1.mach, 2)}`);
row('Max level speed, AB, 1000 m', vmax.a1.v * KMH, 1300, 1480, 'km/h', 0, `M${f(vmax.a1.mach, 2)}`);
row('Max level speed, dry, 5000 m', vmax.d5.v * KMH, 1050, 1300, 'km/h', 0, `M${f(vmax.d5.mach, 2)}`);
row('Max level speed, AB, 5000 m', vmax.a5.v * KMH, 1500, 1900, 'km/h', 0, `M${f(vmax.a5.mach, 2)}`);
row('Sustained turn 600 km/h 1000 m, AB', turn.rate, 15, 22, '°/s', 1, `${f(turn.g, 1)} G, α ${f(turn.aoa, 0)}°, ${f(turn.v * KMH)} km/h ±${f(turn.hErr, 0)} m`);
row('Sustained turn 600 km/h 1000 m, dry', turnDry.rate, 11, 17, '°/s', 1, `${f(turnDry.g, 1)} G, α ${f(turnDry.aoa, 0)}°, ${f(turnDry.v * KMH)} km/h ±${f(turnDry.hErr, 0)} m`);
row('Max G (full pull, 800 km/h 3000 m)', pullHi.g, 8.5, 9.3, 'G', 2, `α ${f(pullHi.aoa, 1)}°`);
row('Max G (full pull, 1100 km/h 1000 m)', pullVhi.g, 8.5, 9.3, 'G', 2);
row('α limit (full pull, 350 km/h)', pullLo.aoa, 24, 30, '°', 1, `${f(pullLo.g, 1)} G`);
row('1 G min speed (α-limit), gear up', stUp.vLim * KMH, 190, 240, 'km/h', 0, `can't hold level < ${f(stUp.vMin * KMH)} km/h; STALL flag ${f(stUp.vStallFlag * KMH)}`);
row('1 G min speed (α-limit), gear down', stDn.vLim * KMH, 180, 230, 'km/h', 0, `can't hold level < ${f(stDn.vMin * KMH)} km/h; STALL flag ${f(stDn.vStallFlag * KMH)}`);
row('Approach AoA at 260 km/h, gear down', appr.aoa, 10, 15, '°', 1, `throttle ${f(appr.throttle * 100)} %`);
row('Max climb rate (Ps) at 600 km/h, 1000 m, AB', cl600.ps, 167, 260, 'm/s', 0, `> V means vertical climb while still accelerating`);
row('Max climb rate (Ps) at 900 km/h, 1000 m, AB', cl900.ps, 230, 320, 'm/s', 0);
row('Max climb rate (Ps) at 1100 km/h, 1000 m, AB', cl1100.ps, 250, 320, 'm/s', 0);
row('Sustained turn 900 km/h 1000 m, AB', turn900.g, 7.5, 9, 'G', 1, `${f(turn900.rate, 1)} °/s, α ${f(turn900.aoa, 0)}°`);
row('Neutral-stick path drift, 260 km/h, 55 % thr, 10 s', hold260.gamma, -2, 2, '° γ', 1, `Δh ${f(hold260.dh)} m`);
row('Neutral-stick path drift, 600 km/h, 90 % thr, 10 s', hold600.gamma, -1, 1, '° γ', 1, `Δh ${f(hold600.dh)} m`);
row('Roll rate 600 km/h (peak)', roll600.peak, 230, 280, '°/s', 0, `360° in ${f(roll600.t360, 2)} s`);
row('Roll rate 300 km/h (peak)', roll300.peak, 100, 200, '°/s', 0);
row('Speed bleed, 7 G level turn from 850 km/h, AB', bl.rate, -20, 10, 'km/h/s', 1, `avg ${f(bl.g, 1)} G`);
row('Speed bleed, 7 G level turn from 850 km/h, dry', blDry.rate, 5, 25, 'km/h/s', 1, `avg ${f(blDry.g, 1)} G`);
rowBool('Landing 260 km/h, −3 m/s', !!landOk.td && !landOk.crash, landOk.crash || `touchdown at ${f(landOk.sinkTd, 1)} m/s sink ✓`, 'no crash');
row('  landing roll (wheel brakes, no chute)', landOk.roll, 600, 1100, 'm');
rowBool('Landing 260 km/h, −8 m/s', !!landHard.crash, landHard.crash || 'no crash!', 'crash');
row('Peak G over all scenarios', peak.g, 0, 9.5, 'G', 2);
row('Peak α over all scenarios', peak.aoa, 0, 30, '°', 1);

if (process.argv.includes('--json')) { console.log(JSON.stringify({ rows, peak }, null, 1)); process.exit(0); }
const W = [0, 1, 2, 3].map(i => Math.max(...rows.map(r => r[i].length), ['metric', 'sim', 'target', ''][i].length));
const line = r => `${r[0].padEnd(W[0])} | ${r[1].padStart(W[1])} | ${r[2].padStart(W[2])} | ${r[3].padEnd(2)}${r[4] ? '  ' + r[4] : ''}`;
console.log(line(['metric', 'sim', 'target', '', '']));
console.log('-'.repeat(W[0] + W[1] + W[2] + 12));
for (const r of rows) console.log(line(r));
console.log(`\nFM: mass ${FM.mass} kg, S ${FM.S} m², CLa ${FM.CLa}, Cd0 ${FM.Cd0}, k ${FM.k}, thrustDry ${FM.thrustDry} N ×${FM.abFactor} AB  ·  ${(ms / 1000).toFixed(1)} s`);
