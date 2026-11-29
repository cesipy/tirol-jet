// Plane state, flight model, ground handling, crash detection, cameras.
//
// =====================================================================================================
// flightStep(state, controls, env, dt) -> events          (pure: no DOM / ctx access, no allocations)
// -----------------------------------------------------------------------------------------------------
// Point-mass + attitude model of a Eurofighter-like canard delta with a fly-by-wire control law.
//   state    — mutated in place. Use makeState() for a fresh one (ctx.plane is such a state). Fields:
//              pos, vel (THREE.Vector3, world m, m/s), q (THREE.Quaternion, body faces -Z),
//              rates (Vector3, body rad/s: x = pitch (+ nose up), y = yaw (+ nose left), z = roll about -Z),
//              throttle 0..1 (>0.9 = afterburner), engine (spooled thrust fraction, 1 = full dry, 1.5 = max AB),
//              gear (bool, commanded), gearPos 0..1 (animated, 1 = down & locked), airbrake 0..1,
//              onGround (bool), parkBrake (bool, released when throttle is advanced),
//              gHdg / gPitch / gSpeed (ground roll: heading rad, pitch rad, speed m/s along heading),
//              ctl {pitch, roll, yaw} (lagged stick), airT (s airborne), landRoll (bool, rolling out after a landing)
//              Outputs written every step: fwd, up, right, speed (airspeed m/s), aoa (deg), beta (deg),
//              gLoad (body-normal load factor), mach, vs (vertical speed m/s), stall (bool), thrust (N), brake (bool)
//   controls — { pitch, roll, yaw, throttleDelta, brake, airbrake } each in -1..1 (brake/airbrake 0..1),
//              pitch + = nose up, roll + = right wing down, yaw + = nose right, throttleDelta + = more throttle
//              (rate 0.5 / s at 1), brake = wheel brakes (on ground), airbrake = speed brake,
//              gearToggle (bool, optional — toggles gear once; refused on the ground)
//   env      — { heightAt(x, z) -> ground m, wind: Vector3 (air-mass velocity), turbulence 0..1,
//                runway?: {a, b, width, length} (Vector3 thresholds; lower rolling friction on it),
//                rand?: () => 0..1 (defaults to Math.random; pass a seeded one for deterministic tests) }
//   dt       — seconds (internally sub-stepped at <= 10 ms)
//   returns  — a shared events object (copy it if you keep it): { crashed: 'reason' | null,
//              touchdown: bool (wheels touched down after a real flight), landed: bool (stopped after a landing),
//              liftoff: bool }
// Tunables live in the exported FM object.
// =====================================================================================================
import { ctx, THREE, DEG } from './ctx.js';
import { buildJet, animateJet } from './jet.js';

const V3 = THREE.Vector3;
export const FM = {
  mass: 16000, S: 50, g: 9.81,
  CLa: 3.5, CL0: 0.05, CLflaps: 0.12,           // CLflaps: leading/trailing-edge flap scheduling with gear down
  aStall: 26 * DEG, aStallNeg: 17 * DEG,        // CLmax ≈ 1.6 at 26°
  Cd0: 0.04, k: 0.12, CdAirbrake: 0.07, CdGear: 0.025, CYb: 1.0,
  thrustDry: 120000, abFactor: 1.5, idle: 0.03, spoolTau: 0.9,
  aLim: 24 * DEG, aLimNeg: -10 * DEG, nzMax: 9, nzMin: -3,
  pitchRateMax: 0.62, rollRateMax: 250 * DEG, yawRateMax: 14 * DEG, Ka: 3.2, Kb: 2.6,
  tauPitch: 0.11, tauRoll: 0.08, tauYaw: 0.22,
  gearH: 2.5, gearTime: 4, tailStrike: 12 * DEG,
  muRoll: 0.015, muGrass: 0.06, muBrake: 0.45,
  maxSink: 4, maxBank: 15 * DEG,
};

const _f = new V3(), _u = new V3(), _r = new V3(), _va = new V3(), _vh = new V3(), _ld = new V3(), _sd = new V3();
const _F = new V3(), _a = new V3(), _w = new V3(), _fh = new V3(), _t = new V3();
const _q = new THREE.Quaternion(), _e = new THREE.Euler(0, 0, 0, 'YXZ');
const clamp = THREE.MathUtils.clamp;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const gauss = rnd => (rnd() + rnd() + rnd() + rnd() - 2) * 1.73;
const events = { crashed: null, touchdown: false, landed: false, liftoff: false };

export function makeState() {
  return {
    pos: new V3(), vel: new V3(), q: new THREE.Quaternion(), rates: new V3(), turb: new V3(),
    fwd: new V3(0, 0, -1), up: new V3(0, 1, 0), right: new V3(1, 0, 0),
    throttle: 0.7, engine: 0.75, gear: false, gearPos: 0, airbrake: 0,
    onGround: false, parkBrake: false, gHdg: 0, gPitch: 0, gSpeed: 0, airT: 0, landRoll: false,
    ctl: { pitch: 0, roll: 0, yaw: 0 }, bankHold: NaN, _pr: 0, _agl: 1e9,
    speed: 0, aoa: 0, beta: 0, gLoad: 1, mach: 0, vs: 0, stall: false, thrust: 0, brake: false,
  };
}

function axes(s) {
  s.fwd.set(0, 0, -1).applyQuaternion(s.q);
  s.up.set(0, 1, 0).applyQuaternion(s.q);
  s.right.set(1, 0, 0).applyQuaternion(s.q);
}
export const density = h => 1.225 * Math.exp(-h / 8500);
export const soundSpeed = h => 340.3 - 0.00371 * clamp(h, 0, 11000);

// lift coefficient vs angle of attack (rad), any angle. Lift acts along the component of body-up ⟂ airflow.
export function CLof(a, cl0) {
  const sg = a < 0 ? -1 : 1, aa = Math.abs(a), as = sg > 0 ? FM.aStall : FM.aStallNeg;
  const flat = 2.0 * Math.sin(aa) * Math.abs(Math.cos(aa));
  const cl = aa <= as ? FM.CLa * aa : Math.max(flat, FM.CLa * as - 2.2 * (aa - as));
  return sg * cl + cl0 * smooth(-0.6, 0, -aa + as);
}
const waveCd = M => 0.028 * smooth(0.85, 1.05, M) - 0.008 * smooth(1.15, 1.8, M) + 0.01 * smooth(1.6, 2.2, M);
// thrust (N) for spooled engine fraction e at density rho and Mach M
function thrustOf(e, rho, M) {
  const sig = rho / 1.225, ab = Math.max(0, e - 1) / (FM.abFactor - 1);
  const Mr = Math.min(M, 1.6);
  return FM.thrustDry * e * Math.pow(sig, 0.75) * (1 + (0.1 + 0.42 * ab) * Mr * Mr);
}

// aerodynamic + thrust force into _F (world, N), returns nothing; fills scratch values in `aero`
const aero = { V: 0, qbar: 0, alpha: 0, beta: 0, rho: 1.2, M: 0, CL: 0 };
function forces(s, env) {
  _va.copy(s.vel).sub(env.wind || _t.set(0, 0, 0));
  const V = _va.length(), h = s.pos.y, rho = density(h), M = V / soundSpeed(h), qbar = 0.5 * rho * V * V;
  const u = _va.dot(s.fwd), w = _va.dot(s.up), v = _va.dot(s.right);
  const alpha = V > 0.5 ? Math.atan2(-w, u) : 0, beta = V > 0.5 ? Math.asin(clamp(v / V, -1, 1)) : 0;
  aero.V = V; aero.qbar = qbar; aero.alpha = alpha; aero.beta = beta; aero.rho = rho; aero.M = M;
  _F.set(0, 0, 0);
  if (V > 0.5) {
    _vh.copy(_va).divideScalar(V);
    _ld.copy(s.up).addScaledVector(_vh, -s.up.dot(_vh)); if (_ld.lengthSq() < 1e-6) _ld.copy(s.up); _ld.normalize();
    _sd.copy(s.right).addScaledVector(_vh, -s.right.dot(_vh)); if (_sd.lengthSq() < 1e-6) _sd.copy(s.right); _sd.normalize();
    const CL = CLof(alpha, FM.CL0 + FM.CLflaps * s.gearPos);
    const aa = Math.abs(alpha), sa = Math.sin(Math.min(aa, Math.PI / 2));
    const sep = aa > 0.3 ? 1.8 * (sa * sa - 0.0873) : 0;
    const ge = 1 - 0.45 * smooth(11, 0, (s._agl ?? 1e9) - FM.gearH);   // ground effect: less induced drag within ~a span of the ground
    const CD = FM.Cd0 + waveCd(M) + ge * FM.k * (1 + 0.6 * smooth(0.5, 1.2, Math.abs(CL))) * CL * CL + sep + FM.CdAirbrake * s.airbrake + FM.CdGear * s.gearPos + 0.4 * beta * beta;
    const CY = -FM.CYb * clamp(beta, -0.5, 0.5);
    aero.CL = CL;
    const qS = qbar * FM.S;
    _F.addScaledVector(_ld, qS * CL).addScaledVector(_vh, -qS * CD).addScaledVector(_sd, qS * CY);
  } else { _ld.copy(s.up); _sd.copy(s.right); _vh.copy(s.fwd); aero.CL = 0; }
  s.thrust = thrustOf(s.engine, rho, M);
  _F.addScaledVector(s.fwd, s.thrust);
}

function onRunway(env, p) {
  const R = env.runway; if (!R) return false;
  const dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
  const rx = p.x - R.a.x, rz = p.z - R.a.z, along = rx * ux + rz * uz, across = Math.abs(-rx * uz + rz * ux);
  return along > -60 && along < L + 60 && across < R.width / 2 + 8;
}

function common(s, c, h) {
  // engine / throttle
  s.throttle = clamp(s.throttle + (c.throttleDelta || 0) * 0.5 * h, 0, 1);
  if ((c.throttleDelta || 0) > 0) s.parkBrake = false;
  const tgt = s.throttle <= 0.9 ? FM.idle + (1 - FM.idle) * s.throttle / 0.9 : 1 + (FM.abFactor - 1) * (s.throttle - 0.9) / 0.1;
  s.engine += (tgt - s.engine) * (1 - Math.exp(-h / (tgt > 1.05 && s.engine > 0.95 ? 0.35 : FM.spoolTau)));
  // surfaces
  const ab = clamp(c.airbrake || 0, 0, 1);
  s.airbrake += clamp(ab - s.airbrake, -1.5 * h, 1.5 * h);
  s.gearPos += clamp((s.gear ? 1 : 0) - s.gearPos, -h / FM.gearTime, h / FM.gearTime);
  // stick lag (keyboard → smooth stick): ramp in fast, centre faster
  const lag = (cur, want, up, down) => cur + clamp(want - cur, -(Math.abs(want) < Math.abs(cur) ? down : up) * h, (Math.abs(want) < Math.abs(cur) ? down : up) * h);
  s.ctl.pitch = lag(s.ctl.pitch, clamp(c.pitch || 0, -1, 1), 2.6, 6);
  s.ctl.roll = lag(s.ctl.roll, clamp(c.roll || 0, -1, 1), 4, 12);
  s.ctl.yaw = lag(s.ctl.yaw, clamp(c.yaw || 0, -1, 1), 3, 6);
}

function airStep(s, c, env, h) {
  axes(s); s._agl = s.pos.y - env.heightAt(s.pos.x, s.pos.z); forces(s, env);
  const { V, qbar, alpha, beta } = aero, m = FM.mass, W = m * FM.g;
  _a.copy(_F).divideScalar(m); _a.y -= FM.g;
  s.gLoad = (_F.dot(s.up)) / W;
  // ---- fly-by-wire pitch: G command with neutral stick = flight-path hold (bank compensated), α limiter
  const Vc = Math.max(V, 20), cosG = Math.sqrt(Math.max(0, 1 - _vh.y * _vh.y)), cy = _ld.y;
  const holdFull = cosG / Math.max(cy, 0.5);
  const nzHold = cy >= 0.5 ? holdFull : THREE.MathUtils.lerp(1, holdFull, smooth(0.15, 0.5, cy));
  const p = s.ctl.pitch, pe = Math.sign(p) * Math.pow(Math.abs(p), 1.4);
  const nzCmd = pe >= 0 ? nzHold + pe * (FM.nzMax - nzHold) : nzHold + pe * (nzHold - FM.nzMin);
  const cl0 = FM.CL0 + FM.CLflaps * s.gearPos;
  const CLreq = (nzCmd * W - s.thrust * Math.sin(alpha) * (1 - Math.abs(pe))) / Math.max(qbar * FM.S, 1);
  const aReq = clamp((CLreq - cl0) / FM.CLa, FM.aLimNeg, FM.aLim);
  const wv = clamp(_a.dot(_ld) / Vc, -1.2, 1.2);                     // velocity-vector pitch rotation rate
  const wl = clamp(_a.dot(_sd) / Vc, -1.2, 1.2);                     // velocity-vector lateral rotation rate
  const auth = clamp(qbar / 2500, 0.06, 1), authY = clamp(qbar / 4000, 0.04, 1);
  const pmax = FM.pitchRateMax * auth;
  const qCmd = clamp(wv + FM.Ka * (aReq - alpha), -pmax, pmax);
  // ---- roll about the velocity vector, rate scaled by dynamic pressure and reduced at high α
  const rl = s.ctl.roll, pCmd = Math.sign(rl) * Math.pow(Math.abs(rl), 1.5) * FM.rollRateMax * clamp(qbar / 7000, 0.12, 1) * (1 - 0.6 * smooth(0.26, 0.45, Math.abs(alpha)));
  // FBW bank-angle hold with neutral roll stick (captures the bank when the stick is centred; snaps wings level < 6°)
  const phi = Math.atan2(-s.right.y, s.up.y);
  let pHold = 0;
  if (Math.abs(rl) > 0.02 || Math.abs(s.fwd.y) > 0.9) s.bankHold = NaN;
  else {
    if (Number.isNaN(s.bankHold ?? NaN)) s.bankHold = Math.abs(phi) < 6 * DEG ? 0 : phi;
    let e = s.bankHold - phi; e -= Math.round(e / (2 * Math.PI)) * 2 * Math.PI;
    pHold = clamp(2.2 * e, -0.8, 0.8) * clamp(qbar / 3000, 0.15, 1);
  }
  // ---- yaw: turn coordination + weathervane + rudder
  const rCmd = clamp(-wl - FM.Kb * beta * authY - s.ctl.yaw * FM.yawRateMax * authY, -0.6, 0.6);
  // velocity direction in body axes (for stability-axis roll)
  const vbx = _vh.dot(s.right), vby = _vh.dot(s.up), vbz = -_vh.dot(s.fwd);
  const k1 = 1 - Math.exp(-h / FM.tauPitch), k2 = 1 - Math.exp(-h / FM.tauRoll), k3 = 1 - Math.exp(-h / FM.tauYaw);
  const r = s.rates;
  // roll part is applied about the velocity vector; pitch/yaw follow their commands
  s._pr = (s._pr || 0) + (pCmd + pHold - (s._pr || 0)) * k2;
  r.x += (qCmd - r.x) * k1;
  r.y += (rCmd - r.y) * k3;
  // turbulence: Ornstein-Uhlenbeck rate disturbances
  const tb = env.turbulence || 0;
  if (tb > 0) {
    const rnd = env.rand || Math.random, d = Math.exp(-h / 0.6), sq = Math.sqrt(1 - d * d) * tb;
    s.turb.x = s.turb.x * d + gauss(rnd) * 0.07 * sq;
    s.turb.y = s.turb.y * d + gauss(rnd) * 0.04 * sq;
    s.turb.z = s.turb.z * d + gauss(rnd) * 0.16 * sq;
  } else s.turb.multiplyScalar(Math.exp(-h / 0.3));
  const pr = s._pr + s.turb.z;
  _w.set(r.x + s.turb.x + pr * vbx, r.y + s.turb.y + pr * vby, pr * vbz);
  r.z = pr;
  const ang = _w.length();
  if (ang > 1e-9) { _q.setFromAxisAngle(_t.copy(_w).divideScalar(ang), ang * h); s.q.multiply(_q).normalize(); }
  // translation
  s.vel.addScaledVector(_a, h);
  s.pos.addScaledVector(s.vel, h);
  s.airT += h;
  s.speed = V; s.aoa = alpha / DEG; s.beta = beta / DEG; s.mach = aero.M; s.vs = s.vel.y;
  s.stall = (alpha > FM.aLim - 1.5 * DEG && s.gLoad < nzCmd - 0.4 && V < 140) || V < 50;
  s.brake = false;
  // ---- ground contact
  axes(s);
  const gh = env.heightAt(s.pos.x, s.pos.z);
  const bank = Math.asin(clamp(Math.abs(s.right.y), 0, 1)), pitch = Math.asin(clamp(s.fwd.y, -1, 1));
  const tipLow = s.pos.y - Math.abs(s.right.y) * 5.5 + 0.2;
  const noseX = s.pos.x + s.fwd.x * 8, noseZ = s.pos.z + s.fwd.z * 8, noseY = s.pos.y + s.fwd.y * 8;
  if (noseY < env.heightAt(noseX, noseZ) + 0.3 && !(s.gearPos > 0.95 && Math.abs(pitch) < 0.3 && s.pos.y - FM.gearH > gh - 0.5)) return crashOut(s, 'CRASHED!');
  if (s.gearPos > 0.95 && s.pos.y - FM.gearH <= gh && tipLow > gh) {
    const sink = -s.vel.y;
    const slope = Math.abs(env.heightAt(s.pos.x + 10, s.pos.z) - env.heightAt(s.pos.x - 10, s.pos.z)) / 20 +
      Math.abs(env.heightAt(s.pos.x, s.pos.z + 10) - env.heightAt(s.pos.x, s.pos.z - 10)) / 20;
    if (sink > FM.maxSink) return crashOut(s, `Hard landing! (sink ${sink.toFixed(1)} m/s)`);
    if (bank > FM.maxBank) return crashOut(s, 'Wing-tip strike!');
    if (pitch > 16 * DEG) return crashOut(s, 'Tail strike!');
    if (pitch < -6 * DEG) return crashOut(s, 'Nose-gear collapse!');
    if (slope > 0.14) return crashOut(s, 'Landed on rough terrain!');
    _fh.set(s.fwd.x, 0, s.fwd.z); if (_fh.lengthSq() < 1e-6) _fh.set(0, 0, -1); _fh.normalize();
    s.onGround = true;
    s.gHdg = Math.atan2(_fh.x, -_fh.z);
    s.gPitch = clamp(pitch, 0, FM.tailStrike);
    s.gSpeed = Math.max(0, s.vel.x * _fh.x + s.vel.z * _fh.z);
    s.pos.y = gh + FM.gearH; s.vel.y = 0; s.rates.set(0, 0, 0); s._pr = 0; s.bankHold = NaN;
    if (s.airT > 3) { events.touchdown = true; s.landRoll = true; }
    s.airT = 0;
    return;
  }
  if (s.pos.y - 1.1 <= gh || tipLow <= gh) {
    const sink = -s.vel.y;
    if (tipLow <= gh && s.pos.y - 1.1 > gh) return crashOut(s, 'Wing-tip hit the ground!');
    return crashOut(s, s.gearPos < 0.95 && sink < 6 && bank < 20 * DEG ? (s.gearPos > 0.05 ? 'Gear not locked – belly landing!' : 'Belly landing – gear was up!') : 'CRASHED!');
  }
}
function crashOut(s, reason) { events.crashed = reason; return true; }

function groundStep(s, c, env, h) {
  const m = FM.mass, W = m * FM.g;
  // steering: nose wheel (Q/E, and A/D at low speed) + rudder at speed
  const Vg = s.gSpeed, low = clamp(1 - Vg / 35, 0, 1);
  const steer = clamp(s.ctl.yaw + s.ctl.roll * low, -1, 1);
  const nws = Math.min(Vg / 16, 0.5) * clamp(1 - Vg / 50, 0.08, 1);
  s.gHdg += steer * (nws + 0.05 * clamp(aero.qbar / 3000, 0, 1)) * h;
  // rotation: elevator authority grows with dynamic pressure; nose settles back without stick
  const auth = clamp((aero.qbar - 1000) / 1600, 0, 1);
  const pTgt = clamp(s.ctl.pitch, 0, 1) * FM.tailStrike * auth;
  s.gPitch += clamp(pTgt - s.gPitch, -5 * DEG * h, 6 * DEG * h);
  _e.set(s.gPitch, -s.gHdg, 0); s.q.setFromEuler(_e); axes(s);
  _fh.set(Math.sin(s.gHdg), 0, -Math.cos(s.gHdg));
  s.vel.copy(_fh).multiplyScalar(Vg);
  s._agl = FM.gearH; forces(s, env);
  const N = Math.max(0, W - _F.y);
  const along = _F.dot(_fh);
  const rw = onRunway(env, s.pos), mu = rw ? FM.muRoll : FM.muGrass;
  s.brake = !!(c.brake > 0.5 || s.parkBrake);
  const resist = mu * N + (s.brake ? FM.muBrake * N : 0);
  let nv;
  if (Vg < 0.05 && Math.abs(along) <= resist) nv = 0;
  else { nv = Vg + (along - resist * Math.sign(Vg || along)) / m * h; if (nv < 0) nv = 0; }
  const dPitch = (pTgt - s.gPitch) > 0 ? 1 : 0;
  s.gSpeed = nv;
  s.pos.addScaledVector(_fh, nv * h);
  const gh = env.heightAt(s.pos.x, s.pos.z);
  s.pos.y = gh + FM.gearH;
  s.vel.copy(_fh).multiplyScalar(nv);
  s.speed = aero.V; s.aoa = aero.alpha / DEG; s.beta = aero.beta / DEG; s.mach = aero.M; s.vs = 0;
  s.gLoad = (N + _F.y) / W; s.stall = false; s.rates.set(dPitch * 6 * DEG * auth, 0, 0); s._pr = 0;
  // terrain check (taxiing off the runway onto slopes / into obstacles)
  const ahead = env.heightAt(s.pos.x + _fh.x * 8, s.pos.z + _fh.z * 8);
  if (nv > 6 && Math.abs(ahead - gh) / 8 > 0.15) return crashOut(s, rw ? 'CRASHED!' : 'Ran off the runway!');
  // stopped after landing
  if (s.landRoll && nv < 0.5) { s.landRoll = false; events.landed = true; }
  // lift-off
  if (_F.y > W * 1.002) {
    s.onGround = false; s.airT = 0; s.landRoll = false;
    s.vel.y = (_F.y - W) / m * h; s.rates.x = 2 * DEG;
    events.liftoff = true;
  }
}

export function flightStep(s, c, env, dt) {
  events.crashed = null; events.touchdown = false; events.landed = false; events.liftoff = false;
  if (c.gearToggle && !s.onGround) s.gear = !s.gear;
  if (s.onGround) s.gear = true;
  const n = Math.max(1, Math.ceil(dt / 0.01)), h = dt / n;
  for (let i = 0; i < n; i++) {
    common(s, c, h);
    if (s.onGround) groundStep(s, c, env, h); else airStep(s, c, env, h);
    if (events.crashed) break;
  }
  axes(s);
  return events;
}

// =====================================================================================================
// game glue: ctx.plane, spawning, keyboard → controls, crash, HUD lines, cameras
// =====================================================================================================
export const plane = Object.assign(makeState(), { alive: true, deadT: 0, danger: false, out: false });
ctx.plane = plane;
let jet, gearPress = false;
const controls = { pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0, gearToggle: false };
const env = { heightAt: null, wind: null, turbulence: 0, runway: null };

export const headingTo = (from, to) => Math.atan2(to.x - from.x, -(to.z - from.z)) / DEG;
export const headingOf = v => (Math.atan2(v.x, -v.z) / DEG + 360) % 360;

function clearState(s) {
  s.rates.set(0, 0, 0); s.turb.set(0, 0, 0); s._pr = 0; s.bankHold = NaN; s._agl = 1e9;
  s.ctl.pitch = s.ctl.roll = s.ctl.yaw = 0;
  s.airT = 0; s.landRoll = false; s.stall = false; s.danger = false; s.out = false; s.alive = true;
}
// spawn in the air at pos with heading (deg)
export function resetPlane(pos, hdg, speed = 200) {
  clearState(plane);
  plane.pos.copy(pos);
  plane.q.setFromEuler(_e.set(0, -hdg * DEG, 0));
  // trim angle of attack for 1 G so the jet doesn't pitch on spawn
  const qbar = 0.5 * density(pos.y) * speed * speed, a0 = clamp((FM.mass * FM.g / (qbar * FM.S) - FM.CL0) / FM.CLa, 0, 0.3);
  plane.q.multiply(_q.setFromAxisAngle(_t.set(1, 0, 0), a0));
  axes(plane);
  plane.vel.set(Math.sin(hdg * DEG), 0, -Math.cos(hdg * DEG)).multiplyScalar(speed);
  plane.speed = speed; plane.throttle = 0.7; plane.engine = 0.75;
  plane.onGround = false; plane.gear = false; plane.gearPos = 0; plane.airbrake = 0; plane.parkBrake = false;
  plane.gLoad = 1; plane.aoa = a0 / DEG;
  if (jet) jet.visible = ctx.game.view === 'chase';
  updateCamera(0, true);
}
// spawn on the runway threshold (west end → east), idle, gear down, brakes set
export function spawnOnRunway() {
  const R = ctx.world.RUNWAY;
  clearState(plane);
  const dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz);
  plane.pos.set(R.a.x + dx / L * 70, 0, R.a.z + dz / L * 70);
  plane.pos.y = ctx.world.heightAt(plane.pos.x, plane.pos.z) + FM.gearH;
  plane.onGround = true; plane.gHdg = Math.atan2(dx, -dz); plane.gPitch = 0; plane.gSpeed = 0;
  plane.q.setFromEuler(_e.set(0, -plane.gHdg, 0)); axes(plane);
  plane.vel.set(0, 0, 0); plane.speed = 0;
  plane.throttle = 0; plane.engine = FM.idle; plane.gear = true; plane.gearPos = 1; plane.airbrake = 0; plane.parkBrake = true;
  plane.gLoad = 1; plane.aoa = 0;
  if (jet) jet.visible = ctx.game.view === 'chase';
  updateCamera(0, true);
}

export function initFlight() {
  jet = buildJet(); jet.visible = false; ctx.scene.add(jet); ctx.jet = jet;
  baseFov = ctx.camera.fov;
  ctx.spawnPlane = () => spawnOnRunway();
  ctx.input.onPress(code => { if (code === 'KeyG') gearPress = true; });
  const fmt = (k, v) => `<span class="k">${k}</span>${v}`;
  ctx.statHooks?.push(
    () => {
      const g = plane.gLoad, col = g > 8 ? '#ff5040' : g > 6 ? '#ffd040' : '';
      return fmt('G', col ? `<b style="color:${col}">${g.toFixed(1)}</b>` : g.toFixed(1)) + ` &nbsp;<span class="k">AoA</span>${plane.aoa.toFixed(0)}°`;
    },
    () => fmt('M', plane.mach.toFixed(2)) + ` &nbsp;<span class="k">VS</span>${plane.vs >= 0 ? '+' : ''}${Math.round(plane.vs)} m/s`,
    () => {
      const t = [];
      if (plane.gearPos > 0.99) t.push('<b style="color:#7dff7a">GEAR DOWN</b>');
      else if (plane.gearPos > 0.01) t.push('<b style="color:#ffd040">GEAR ' + (plane.gear ? '▼' : '▲') + '</b>');
      if (plane.onGround && plane.brake) t.push(`<b style="color:#ff6050">${plane.parkBrake ? 'PARK BRAKE' : 'BRAKE'}</b>`);
      if (plane.airbrake > 0.05) t.push('<b style="color:#ffb040">AIRBRAKE</b>');
      return t.join(' ');
    });
  const prevWarn = ctx.warning;
  ctx.warning = () => {
    const w = prevWarn?.(); if (w) return w;
    if (!plane.alive || plane.onGround || !ctx.game.mode) return '';
    const agl = plane.pos.y - ctx.world.heightAt(plane.pos.x, plane.pos.z);
    if (!plane.gear && agl < 300 && plane.speed < 95 && plane.vs < -1) return 'GEAR';
    return '';
  };
}

export function crash(reason = 'CRASHED!') {
  plane.alive = false; plane.deadT = 3; jet.visible = false;
  ctx.fx.explode(plane.pos, 160, 30, 0xff8833, 120); ctx.fx.explode(plane.pos, 80, 50, 0x555555, 50);
  ctx.audio.burst(1.6, 500, 'lowpass', 1.0);
  ctx.showMsg(`💥 ${reason}<br><span style="font-size:20px">respawning…</span>`, 3);
}
ctx.crash = crash;

export function stepPlane(dt) {
  const { key } = ctx.input, world = ctx.world;
  const s = (a, b) => (key(...a) ? 1 : 0) - (key(...b) ? 1 : 0);
  let pitch = s(['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']); if (ctx.game.invert) pitch = -pitch;
  controls.pitch = pitch;
  controls.roll = s(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']);
  controls.yaw = s(['KeyE'], ['KeyQ']);
  controls.throttleDelta = s(['ShiftLeft', 'ShiftRight', 'KeyR'], ['KeyF']);
  const b = key('KeyB') ? 1 : 0;
  controls.brake = b; controls.airbrake = b;
  controls.gearToggle = gearPress;
  if (gearPress && plane.onGround) ctx.showMsg('Gear can’t be raised on the ground', 1.2);
  gearPress = false;

  // leaving the map: autopilot banks back towards the centre
  const lim = 1800;
  plane.out = !plane.onGround && (Math.abs(plane.pos.x) > world.WM / 2 - lim || Math.abs(plane.pos.z) > world.DM / 2 - lim);
  if (plane.out) {
    const want = headingTo(plane.pos, _t.set(0, 0, 0)), diff = ((want - headingOf(plane.fwd) + 540) % 360) - 180;
    const bank = Math.atan2(-plane.right.y, plane.up.y), tgt = clamp(diff, -1, 1) * Math.min(Math.abs(diff) * 2, 55) * DEG;
    controls.roll = clamp((tgt - bank) * 2.5, -1, 1);
    controls.pitch = Math.max(controls.pitch, Math.abs(diff) > 5 ? 0.25 : 0);
  }

  env.heightAt = world.heightAt; env.wind = ctx.wind; env.turbulence = ctx.turbulence || 0; env.runway = world.RUNWAY;
  const ev = flightStep(plane, controls, env, dt);
  if (ev.crashed) { crash(ev.crashed); return; }
  if (ev.touchdown) { ctx.audio.burst(0.35, 2400, 'bandpass', 0.35); ctx.showMsg('Touchdown – brake with B', 2); }
  if (ev.landed) ctx.showMsg('Landed – nice!', 4);

  plane.danger = false;
  if (!plane.onGround) {
    const horizon = plane.gear ? 3 : 4, clear = plane.gear ? 0 : 60;
    for (let t = 1; t <= horizon; t++) {
      const px = plane.pos.x + plane.vel.x * t, py = plane.pos.y + plane.vel.y * t, pz = plane.pos.z + plane.vel.z * t;
      if (py < world.heightAt(px, pz) + clear + (plane.gear ? FM.gearH - 2 : 0)) { plane.danger = !plane.gear || plane.vel.y < -7; break; }
    }
  }
}

// ---- cameras (with G / speed / runway-roll shake and speed-dependent field of view)
const camOff = new V3(0, 7, 30), camQ = new THREE.Quaternion(), baseQ = new THREE.Quaternion(), tilt = new THREE.Quaternion().setFromAxisAngle(new V3(1, 0, 0), -0.1);
const basePos = new V3(), _ct = new V3(), _se = new THREE.Euler(), _sq = new THREE.Quaternion(), cockpitEye = new V3(0, 1.12, -4.0);
let baseFov = 65, shakeT = 0, fovNow = 0;
export function updateCamera(dt, snap) {
  const camera = ctx.camera;
  // shake amplitude (rad)
  const agl = plane.pos.y - ctx.world.heightAt(plane.pos.x, plane.pos.z);
  let amp = 0.0045 * smooth(3.5, 9, plane.gLoad) + 0.002 * smooth(0.85, 1.1, plane.mach) * smooth(1.35, 0.95, plane.mach)
    + 0.0012 * smooth(0.6, 1.3, plane.mach) * smooth(600, 50, agl) + 0.0018 * (plane.stall ? 1 : 0);
  if (plane.onGround) amp += 0.0028 * smooth(2, 70, plane.gSpeed);
  shakeT += dt;
  const t = shakeT;
  _se.set(amp * (Math.sin(t * 37.1) * 0.6 + Math.sin(t * 23.3 + 1) * 0.4), amp * (Math.sin(t * 29.7 + 2) * 0.6 + Math.sin(t * 17.9) * 0.4), amp * 0.5 * Math.sin(t * 31.3 + 4), 'YXZ');
  _sq.setFromEuler(_se);
  // field of view widens with speed
  const fovT = baseFov + 9 * smooth(0.45, 1.25, plane.mach);
  fovNow = snap || !fovNow ? fovT : fovNow + (fovT - fovNow) * (1 - Math.exp(-dt * 2));
  if (Math.abs(camera.fov - fovNow) > 0.01) { camera.fov = fovNow; camera.updateProjectionMatrix(); }

  if (ctx.game.view === 'cockpit') {
    camera.position.copy(_ct.copy(cockpitEye).applyQuaternion(plane.q).add(plane.pos));
    camera.quaternion.copy(plane.q).multiply(_sq);
    return;
  }
  const target = _ct.copy(camOff).applyQuaternion(plane.q).add(plane.pos);
  const th = ctx.world.heightAt(target.x, target.z) + 4; if (target.y < th) target.y = th;
  camQ.copy(plane.q).multiply(tilt);
  if (snap) { basePos.copy(target); baseQ.copy(camQ); }
  else {
    basePos.lerp(target, 1 - Math.exp(-dt * 10));
    baseQ.slerp(camQ, 1 - Math.exp(-dt * 7));
  }
  camera.position.copy(basePos);
  camera.quaternion.copy(baseQ).multiply(_sq);
}
export function setView(v) { ctx.game.view = v; jet.visible = v === 'chase' && plane.alive; }
export function updateJetModel(dt) { jet.position.copy(plane.pos); jet.quaternion.copy(plane.q); animateJet(jet, plane, dt); }
