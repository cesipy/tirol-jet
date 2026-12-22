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
//              mass (kg, default FM.mass; fuel.js keeps it live), flameout (bool: engines out, thrust spools to 0)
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
//
// Cobra / AoA-limiter override (controls.cobra, key K in the game):
//   While controls.cobra is held the FCS pitch α-limiter (aLim, nzMax) is switched out and the FCS itself commands the nose up
//   (no stick needed) at up to FM.cobraRate towards FM.cobraAoa (~88°). Past the stall the lift collapses (CLof post-stall branch)
//   and the separated-flow drag (`sep` in forces) rises like a flat plate, so the jet decelerates hard while the flight path
//   stays roughly level / slightly climbing. Entry only in the speed window FM.cobraVmin..cobraVmax, gear up, airborne, and only
//   if the dynamic pressure keeps the peak normal force ≤ FM.cobraNz (so ~700 km/h at low level is the real upper limit);
//   otherwise state.cobra.block says why ('GND' | 'GEAR' | 'SLOW' | 'FAST'). Roll authority is cut at high α, mild wing rock.
//   Release (or FM.cobraMaxT, or speed < FM.cobraVabort) → recovery: the FCS drives the nose down at up to FM.cobraRecRate
//   towards an unloaded α (FM.cobraRecAoa), then hands back to the normal law. A held key after an automatic end must be
//   released before the next entry. State: state.cobra = { active, aoa (deg), t (s in the manoeuvre), rec, block, ... }.
// =====================================================================================================
import { ctx, THREE, DEG } from './ctx.js';
import { L } from './i18n.js';
import { buildJet, animateJet } from './eurofighter.js';   // Eurofighter Typhoon (jet.js = simpler fallback model)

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
  // Cobra (see header): speed window (m/s), peak-normal-force limit (G), target / recovery α, pitch rates (rad/s), max duration
  cobraVmin: 250 / 3.6, cobraVmax: 750 / 3.6, cobraVabort: 110 / 3.6, cobraNz: 10, cobraCN: 1.8,
  cobraAoa: 88 * DEG, cobraRate: 1.5, cobraK: 4, cobraRecAoa: 8 * DEG, cobraRecRate: 1.6, cobraMaxT: 4, cobraRock: 0.14,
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
    flown: false, tdSink: 0,   // really flown (> 3 s in the air) since the last full stop · sink rate at touchdown (worst of a bounce, m/s)
    ctl: { pitch: 0, roll: 0, yaw: 0 }, bankHold: NaN, _pr: 0, _agl: 1e9,
    speed: 0, aoa: 0, beta: 0, gLoad: 1, mach: 0, vs: 0, stall: false, thrust: 0, brake: false,
    cobra: { active: false, aoa: 0, t: 0, rec: false, block: '', latch: false, phi0: 0 },
    mass: FM.mass, flameout: false,   // live mass (kg; fuel.js: empty + fuel + stores) · engines out (no fuel): spool down to 0 thrust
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
  const tgt = s.flameout ? 0 : s.throttle <= 0.9 ? FM.idle + (1 - FM.idle) * s.throttle / 0.9 : 1 + (FM.abFactor - 1) * (s.throttle - 0.9) / 0.1;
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

const slopeAt = (env, x, z) => Math.abs(env.heightAt(x + 10, z) - env.heightAt(x - 10, z)) / 20 + Math.abs(env.heightAt(x, z + 10) - env.heightAt(x, z - 10)) / 20;

function airStep(s, c, env, h) {
  axes(s); s._agl = s.pos.y - env.heightAt(s.pos.x, s.pos.z); forces(s, env);
  const { V, qbar, alpha, beta } = aero, m = s.mass || FM.mass, W = m * FM.g;
  _a.copy(_F).divideScalar(m); _a.y -= FM.g;
  s.gLoad = (_F.dot(s.up)) / W;
  // ---- fly-by-wire pitch: G command with neutral stick = flight-path hold (bank compensated), α limiter
  // (γ = climb angle, φ = bank: _ld.y = cos γ · cos φ; the path stays straight with n · cos φ = cos γ)
  const Vc = Math.max(V, 20), cosG = Math.sqrt(Math.max(0, 1 - _vh.y * _vh.y)), cosB = _ld.y / Math.max(cosG, 1e-3);
  const holdFull = cosG / Math.max(cosB, 0.5);
  const nzHold = cosB >= 0.5 ? holdFull : THREE.MathUtils.lerp(cosG, holdFull, smooth(0.15, 0.5, cosB));
  const p = s.ctl.pitch, pe = Math.sign(p) * Math.pow(Math.abs(p), 1.4);
  const nzCmd = pe >= 0 ? nzHold + pe * (FM.nzMax - nzHold) : nzHold + pe * (nzHold - FM.nzMin);
  const cl0 = FM.CL0 + FM.CLflaps * s.gearPos;
  const CLreq = (nzCmd * W - s.thrust * Math.sin(alpha) * (1 - Math.abs(pe))) / Math.max(qbar * FM.S, 1);
  const aReq = clamp((CLreq - cl0) / FM.CLa, FM.aLimNeg, FM.aLim);
  const wv = clamp(_a.dot(_ld) / Vc, -1.2, 1.2);                     // velocity-vector pitch rotation rate
  const wl = clamp(_a.dot(_sd) / Vc, -1.2, 1.2);                     // velocity-vector lateral rotation rate
  const auth = clamp(qbar / 2500, 0.06, 1), authY = clamp(qbar / 4000, 0.04, 1);
  const pmax = FM.pitchRateMax * auth;
  let qCmd = clamp(wv + FM.Ka * (aReq - alpha), -pmax, pmax);
  // ---- Cobra: α-limiter override (see header)
  const cb = s.cobra, want = !!c.cobra;
  if (!want) cb.latch = false;
  const cnG = qbar * FM.S * FM.cobraCN / W;                           // peak normal load if the jet were at the worst post-stall α
  if (cb.active && (!want || cb.t > FM.cobraMaxT || V < FM.cobraVabort || cnG > FM.cobraNz * 1.08 || s.gearPos > 0.05)) {
    cb.active = false; cb.rec = true; cb.latch = want;
  }
  cb.block = '';
  if (!cb.active && want && !cb.latch) {
    cb.block = s.gearPos > 0.05 ? 'GEAR' : V < FM.cobraVmin ? 'SLOW' : V > FM.cobraVmax || cnG > FM.cobraNz ? 'FAST' : '';
    if (!cb.block) { cb.active = true; cb.rec = false; cb.t = 0; cb.phi0 = Math.asin(clamp(-s.right.y, -1, 1)); }
  }
  const cob = cb.active || cb.rec;
  if (cb.active) {
    cb.t += h;
    qCmd = clamp(wv + FM.cobraK * (FM.cobraAoa - alpha), -0.5, FM.cobraRate * clamp(qbar / 2000, 0.4, 1));
  } else if (cb.rec) {
    qCmd = Math.min(qCmd, clamp(wv + FM.cobraK * (FM.cobraRecAoa - alpha), -FM.cobraRecRate, pmax));
    if (alpha < FM.cobraRecAoa + 5 * DEG) cb.rec = false;
  }
  cb.aoa = alpha / DEG;
  // ---- roll about the velocity vector, rate scaled by dynamic pressure and reduced at high α (much more in the post-stall regime)
  const rl = s.ctl.roll, pCmd = Math.sign(rl) * Math.pow(Math.abs(rl), 1.5) * FM.rollRateMax * clamp(qbar / 7000, 0.12, 1) * (1 - 0.6 * smooth(0.26, 0.45, Math.abs(alpha)))
    * (1 - 0.7 * smooth(0.6, 1.2, Math.abs(alpha)));
  // FBW bank-angle hold with neutral roll stick (captures the bank when the stick is centred; snaps wings level < 6°)
  const phi = Math.atan2(-s.right.y, s.up.y);
  let pHold = 0;
  if (cob) {
    // post-stall: hold the wing tilt from the entry (right-wing height; the body-up axis is near horizontal) + mild wing rock
    s.bankHold = NaN;
    if (Math.abs(rl) > 0.02) cb.phi0 = Math.asin(clamp(-s.right.y, -1, 1));
    else pHold = clamp(2.2 * (cb.phi0 - Math.asin(clamp(-s.right.y, -1, 1))), -0.8, 0.8) * clamp(qbar / 3000, 0.3, 1);
    if (cb.active) pHold += FM.cobraRock * smooth(0.5, 1.1, alpha) * Math.sin(cb.t * 5.7) * Math.sin(cb.t * 1.3 + 0.6);
  } else if (Math.abs(rl) > 0.02 || Math.abs(s.fwd.y) > 0.9) s.bankHold = NaN;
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
  s.airT += h; if (s.airT > 3) s.flown = true;
  s.speed = V; s.aoa = alpha / DEG; s.beta = beta / DEG; s.mach = aero.M; s.vs = s.vel.y;
  // STALL = at the α limit and the wing no longer holds the flight path: the path bends down, or the jet already sinks and the wing cannot
  // bend it up again (a hard pull that only misses the commanded g is not one); FCS-managed post-stall: no STALL warning
  s.stall = !cb.active && ((alpha > FM.aLim - 1.5 * DEG && s.gLoad < nzHold + (s.vs < -3 ? 0.3 : -0.05) && V < 140 && !cb.rec) || V < 50);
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
    if (sink > FM.maxSink) return crashOut(s, `Hard landing! (sink ${sink.toFixed(1)} m/s)`);
    if (bank > FM.maxBank) return crashOut(s, 'Wing-tip strike!');
    if (pitch > 16 * DEG) return crashOut(s, 'Tail strike!');
    if (pitch < -6 * DEG) return crashOut(s, 'Nose-gear collapse!');
    if (slopeAt(env, s.pos.x, s.pos.z) > 0.14) return crashOut(s, 'Landed on rough terrain!');
    _fh.set(s.fwd.x, 0, s.fwd.z); if (_fh.lengthSq() < 1e-6) _fh.set(0, 0, -1); _fh.normalize();
    s.onGround = true;
    s.gHdg = Math.atan2(_fh.x, -_fh.z);
    s.gPitch = clamp(pitch, 0, FM.tailStrike);
    s.gSpeed = Math.max(0, s.vel.x * _fh.x + s.vel.z * _fh.z);
    s.pos.y = gh + FM.gearH; s.vel.y = 0; s.rates.set(0, 0, 0); s._pr = 0; s.bankHold = NaN;
    // a landing that bounces is still one landing: every contact after a real flight counts, graded with the hardest one
    if (s.flown) { s.tdSink = s.airT > 3 ? sink : Math.max(sink, s.tdSink); events.touchdown = true; s.landRoll = true; }
    s.airT = 0;
    return;
  }
  if (s.pos.y - 1.1 <= gh || tipLow <= gh) {
    const sink = -s.vel.y;
    if (tipLow <= gh && s.pos.y - 1.1 > gh) return crashOut(s, 'Wing-tip hit the ground!');
    // "belly landing" only if it was one: slow, wings level, sinking gently onto flat ground (not a climbing jet that meets a slope)
    const belly = s.gearPos < 0.95 && sink > -0.5 && sink < 6 && bank < 20 * DEG && pitch > -6 * DEG && pitch < 16 * DEG && V < 120 && slopeAt(env, s.pos.x, s.pos.z) < 0.14;
    return crashOut(s, belly ? (s.gearPos > 0.05 ? 'Gear not locked – belly landing!' : 'Belly landing – gear was up!') : 'CRASHED!');
  }
}
function crashOut(s, reason) { events.crashed = reason; return true; }

function groundStep(s, c, env, h) {
  const m = s.mass || FM.mass, W = m * FM.g;
  const cb = s.cobra; cb.active = cb.rec = false; cb.t = 0; cb.block = c.cobra ? 'GND' : ''; cb.latch = !!c.cobra;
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
  if (s.landRoll && nv < 0.5) { s.landRoll = s.flown = false; events.landed = true; }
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
const controls = { pitch: 0, roll: 0, yaw: 0, throttleDelta: 0, brake: 0, airbrake: 0, gearToggle: false, cobra: false };
let cobraPress = false;
// Shift is a throttle key, but also the modifier of Shift+Tab (previous target, missiles.js) and Shift+I (invert pitch, main.js):
// such a combo puts the throttle back to where it was when Shift went down, and Shift moves no throttle until it is released
const SHIFT_COMBOS = ['Tab', 'KeyI'];
const shiftHold = { thr: 0, park: false, t: 0, down: false, combo: false };
const isShift = code => code === 'ShiftLeft' || code === 'ShiftRight';
const env = { heightAt: null, wind: null, turbulence: 0, runway: null };

// boundary autopilot target: where the jet would be in `ahead` m, pulled into the map rectangle b {X0, X1, Z0, Z1} shrunk by
// `inset` m. So the jet turns back just enough at an edge (south-ish at Munich's north edge, not 180° back to Innsbruck)
const _rp = { x: 0, z: 0 };
export function returnPoint(px, pz, fx, fz, b, inset, ahead, out = { x: 0, z: 0 }) {
  const fl = Math.hypot(fx, fz) || 1;
  const into = (v, lo, hi) => lo > hi ? (lo + hi) / 2 : clamp(v, lo, hi);
  out.x = into(px + fx / fl * ahead, b.X0 + inset, b.X1 - inset);
  out.z = into(pz + fz / fl * ahead, b.Z0 + inset, b.Z1 - inset);
  return out;
}
export const headingTo = (from, to) => Math.atan2(to.x - from.x, -(to.z - from.z)) / DEG;
export const headingOf = v => (Math.atan2(v.x, -v.z) / DEG + 360) % 360;

// External jolts (bombs.js FAEB shock front): extra camera shake (rad, decays ~0.45 s), a turbulence boost added to env.turbulence
// (decays ~1.2 s) and a one-off velocity / body-rate impulse. ctx.flightFx = { buffet(shake, turb), impulse(dv, p, y, r), state }
const jolt = { shake: 0, turb: 0 };
ctx.flightFx = {
  buffet(shake = 0, turb = 0) { jolt.shake = Math.min(0.08, Math.max(jolt.shake, shake)); jolt.turb = Math.min(1, Math.max(jolt.turb, turb)); },
  impulse(dv, pitch = 0, yaw = 0, roll = 0) {   // dv: world m/s (Vector3-like); rates rad/s about the body axes
    if (!plane.alive || plane.onGround) return;
    if (dv) { plane.vel.x += dv.x; plane.vel.y += dv.y; plane.vel.z += dv.z; }
    plane.rates.x += pitch; plane.rates.y += yaw; plane._pr = (plane._pr || 0) + roll;
  },
  state: jolt,
};
function clearState(s) {
  jolt.shake = jolt.turb = 0;
  s.rates.set(0, 0, 0); s.turb.set(0, 0, 0); s._pr = 0; s.bankHold = NaN; s._agl = 1e9;
  s.ctl.pitch = s.ctl.roll = s.ctl.yaw = 0;
  s.airT = 0; s.landRoll = s.flown = false; s.tdSink = 0; s.stall = false; s.danger = false; s.out = false; s.alive = true; s.doomed = false;
  Object.assign(s.cobra, { active: false, aoa: 0, t: 0, rec: false, block: '', latch: false, phi0: 0 });
}
// spawn in the air at pos with heading (deg)
export function resetPlane(pos, hdg, speed = 200) {
  clearState(plane);
  plane.pos.copy(pos);
  plane.q.setFromEuler(_e.set(0, -hdg * DEG, 0));
  // trim angle of attack for 1 G so the jet doesn't pitch on spawn
  const qbar = 0.5 * density(pos.y) * speed * speed, a0 = clamp(((plane.mass || FM.mass) * FM.g / (qbar * FM.S) - FM.CL0) / FM.CLa, 0, 0.3);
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

// free-flight start points (menu Einstellungen → Start, ctx.game.start, localStorage tiroljet_start): LOWI = runway 08 threshold,
// München = airborne ~1,000 m above Schwabing, heading south towards the Alps. The tutorial always starts on the runway.
export const STARTS = {
  lowi: { name: L('LOWI (Runway 08)', 'LOWI (Piste 08)') },
  muc: { name: L('Munich', 'München'), lat: 48.165, lon: 11.575, agl: 1000, hdg: 180, speed: 190 },
};
export function startPos(id, out = new V3()) {
  const S = STARTS[id]; if (!S?.lat) return null;
  const p = ctx.world.ll2world(S.lat, S.lon);
  return out.set(p.x, ctx.world.heightAt(p.x, p.z) + S.agl, p.z);
}
export const startOf = mode => mode === 'free' && STARTS[ctx.game.start]?.lat && !ctx.tutorialActive ? ctx.game.start : 'lowi';
export function spawnStart(mode) {
  const id = startOf(mode);
  if (id === 'lowi') return spawnOnRunway();
  resetPlane(startPos(id, _t), STARTS[id].hdg, STARTS[id].speed);
}

export function initFlight() {
  jet = buildJet(); jet.visible = false; ctx.scene.add(jet); ctx.jet = jet;
  baseFov = ctx.camera.fov;
  ctx.spawnPlane = mode => spawnStart(mode);
  buildWreck();   // pooled crash-site meshes: built now so main.js pre-compiles their shaders behind the loading screen
  ctx.resetHooks.push(() => { clearWreck(); safeBuf.length = 0; safeClock = safeAcc = 0; gearPress = cobraPress = false; });   // new game: no wreck, no remembered spots, no pending keys
  ctx.input.onPress((code, e) => {
    if (ctx.game.mode && !ctx.game.paused) { if (code === 'KeyG') gearPress = true; else if (code === 'KeyK') cobraPress = true; }   // (pressed in the menu: nothing on resume)
    const sh = shiftHold;
    if (isShift(code) && !sh.down) Object.assign(sh, { down: true, combo: false, thr: plane.throttle, park: plane.parkBrake, t: performance.now() });
    if (SHIFT_COMBOS.includes(code) && e?.shiftKey) {
      if (sh.down && !sh.combo && performance.now() - sh.t < 1500) { plane.throttle = sh.thr; plane.parkBrake = sh.park; }
      sh.combo = true;
    }
  });
  ctx.input.onRelease(code => { if (isShift(code) && !ctx.input.key('ShiftLeft', 'ShiftRight')) shiftHold.down = shiftHold.combo = false; });
  ctx.hudHooks?.push(drawCobraCue);
  const fmt = (k, v) => `<span class="k">${k}</span>${v}`;
  ctx.statHooks?.push(
    () => {
      const g = plane.gLoad, col = g > 8 ? '#ff5040' : g > 6 ? '#ffd040' : '';
      const a = plane.onGround && plane.gSpeed < 10 ? 0 : Math.round(plane.aoa) || 0;   // (parked: the wind alone would show an angle)
      return fmt('G', col ? `<b style="color:${col}">${g.toFixed(1)}</b>` : g.toFixed(1)) + ` &nbsp;<span class="k">AoA</span>${a}°`;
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

// =====================================================================================================
// crash: explosion + burning wreck (pooled, built in initFlight), crash camera, free-mode respawn at the last safe spot
// =====================================================================================================
const rr = (a, b) => a + Math.random() * (b - a);
const UP = new V3(0, 1, 0), _cp = new V3(), _cl = new V3(), _sp = new V3(), _cm = new THREE.Matrix4(), _cq = new THREE.Quaternion();
const surfAt = (x, z) => Math.max(ctx.world.heightAt(x, z), ctx.buildingTopAt?.(x, z) ?? -Infinity);   // terrain or building roof

// ---- free mode: remember safe airborne spots; after a crash come back to one of them, ~10-15 s before the crash
const SAFE = { n: 8, every: 2, agl: 300, minAgl: 250, back: 10, speed: 550 / 3.6 };   // ring size · s between samples · AGL (m) that counts as safe · min respawn AGL · s back · m/s
const safeBuf = [];   // newest last: { p: Vector3, hdg (deg), t (flight seconds) }
let safeClock = 0, safeAcc = 0;
function sampleSafe(dt) {
  if (plane.onGround) { safeBuf.length = 0; safeClock = safeAcc = 0; return; }   // runway: a crash during take-off restarts on the runway
  if (ctx.game.mode === 'race') return;                                          // race mode respawns at its last ring
  safeClock += dt;
  if ((safeAcc += dt) < SAFE.every) return;
  safeAcc = 0;
  if (plane.out || plane.pos.y - ctx.world.heightAt(plane.pos.x, plane.pos.z) < SAFE.agl) return;
  const v = Math.hypot(plane.vel.x, plane.vel.z) > 40 ? plane.vel : plane.fwd;
  const s = safeBuf.length >= SAFE.n ? safeBuf.shift() : { p: new V3(), hdg: 0, t: 0 };
  s.p.copy(plane.pos); s.hdg = headingOf(v); s.t = safeClock; safeBuf.push(s);
}
const altOf = s => Math.max(s.p.y, ctx.world.heightAt(s.p.x, s.p.z) + SAFE.minAgl);
function pathClear(s) {   // the 1.5 km straight ahead of a respawn spot stay >= 120 m below the jet
  const y = altOf(s), dx = Math.sin(s.hdg * DEG), dz = -Math.cos(s.hdg * DEG);
  for (let d = 150; d <= 1500; d += 150) if (ctx.world.heightAt(s.p.x + dx * d, s.p.z + dz * d) > y - 120) return false;
  return true;
}
// Free mode after a crash: back into the air at the newest remembered spot that is >= 10 s old (else the oldest one), heading of that
// sample, gear up, wings level, 550 km/h, 70 % throttle. false = no usable spot (crash during take-off): the caller uses the runway.
export function respawnAirborne() {
  let pick = null;
  for (let i = safeBuf.length - 1; i >= 0 && !pick; i--) if (safeClock - safeBuf[i].t >= SAFE.back && pathClear(safeBuf[i])) pick = safeBuf[i];
  for (let i = 0; i < safeBuf.length && !pick; i++) if (pathClear(safeBuf[i])) pick = safeBuf[i];
  if (!pick) return false;
  const hdg = pick.hdg;
  _sp.set(pick.p.x, altOf(pick), pick.p.z);
  resetPlane(_sp, hdg, SAFE.speed);
  safeBuf.length = 0; safeBuf.push({ p: _sp.clone(), hdg, t: safeClock }); safeAcc = 0;   // crashing again right away comes back here
  return true;
}

// ---- burning wreck: charred hull + thrown-out chunks (a few dark meshes), with flames and a smoke column from bombs.js' GPU particle
// ring buffer (ctx.bombs.emit: HDR flame tongues that cool to smoke, the same look as burning target sites and ground fires).
// A crash on the ground leaves the hull where it hit. A jet that is destroyed in the air (threats.js: "Shot down!") lets the burning
// hull fall on and explode a second time where it lands. The meshes are pooled and built once in initFlight (so main.js pre-compiles them).
const WRECK_LIFE = 60;   // s after the hull came to rest until the chunks are removed (flames die down after ~25 s, smoke after ~40 s)
const wreck = { t: -1, tf: 0, air: false, accF: 0, accS: 0, ang0: 0, pos: new V3() };   // t = s since the crash (-1: no wreck), tf = s since the hull came to rest
const CHUNKS = [[10, 1.4, 2.8], [6.5, 0.25, 2.4], [5.5, 0.25, 2.2], [3, 0.5, 1.3], [2.4, 0.5, 1.5], [1.8, 0.4, 1], [1.5, 0.3, 0.9], [1.2, 1.2, 1.2], [1, 0.3, 1.6]];   // box sizes: hull first, then thrown-out pieces
const chunks = [];
let hullMat = null;
function buildWreck() {
  const box = new THREE.BoxGeometry(1, 1, 1);   // one shared geometry, scaled per chunk
  hullMat = new THREE.MeshStandardMaterial({ color: 0x1a1816, roughness: 0.95, metalness: 0.2, emissive: 0xff4a10, emissiveIntensity: 0 });   // glows a little while it burns
  const mats = [new THREE.MeshStandardMaterial({ color: 0x1d1b19, roughness: 0.95, metalness: 0.15 }), new THREE.MeshStandardMaterial({ color: 0x383b3e, roughness: 0.75, metalness: 0.5 })];
  CHUNKS.forEach(([x, y, z], i) => {
    const m = new THREE.Mesh(box, i ? mats[i % 2] : hullMat); m.scale.set(x, y, z); m.visible = false; ctx.scene.add(m);
    chunks.push({ m, v: new V3(), w: new V3(), rest: true, drag: 0.3, h: 0.5 * y + 0.15, smokeT: 0 });
  });
}
function clearWreck() {
  wreck.t = -1;
  for (const c of chunks) c.m.visible = false;
}
// the hull comes to rest: half-buried on the surface, long axis along its direction of travel
function layHull(c, vx, vz) {
  const m = c.m, hv = Math.hypot(vx, vz) || 1;
  m.position.y = surfAt(m.position.x, m.position.z) + 0.3; c.rest = true;
  m.rotation.set(rr(-0.12, 0.12), Math.atan2(-vz / hv, vx / hv) + rr(-0.3, 0.3), rr(-0.12, 0.12));
}
function startWreck() {
  const w = wreck, p = plane.pos, vx = plane.vel.x, vz = plane.vel.z, g = surfAt(p.x, p.z), air = p.y - g > 12;
  w.t = 0; w.tf = 0; w.air = air; w.accF = w.accS = 0;
  w.pos.set(p.x, air ? p.y : g, p.z);
  // fireball, flash, shock ring and smoke from missiles.js (the legacy additive points alone are nearly invisible after tone mapping)
  _cp.set(p.x, Math.max(p.y, g + 3), p.z);
  if (ctx.missiles?.boom) ctx.missiles.boom(_cp, 2.5, !air);
  else { ctx.fx.explode(_cp, 160, 30, 0xff8833, 120); ctx.fx.explode(_cp, 80, 50, 0x555555, 50); }
  chunks.forEach((c, i) => {
    const m = c.m; m.visible = true; c.smokeT = 0; c.rest = false;
    if (!i) {
      m.position.set(p.x, Math.max(p.y, g), p.z); c.drag = 0.06;
      if (!air) { layHull(c, vx, vz); return; }   // crash on the ground: the hull stays where it hit
      c.v.copy(plane.vel).multiplyScalar(0.7); c.w.set(rr(-0.6, 0.6), rr(-0.3, 0.3), rr(-1, 1)); m.quaternion.copy(plane.q);   // shot down: it carries on and falls
      return;
    }
    const s = rr(10, 32);   // the rest is thrown out and tumbles
    m.position.set(p.x + rr(-2, 2), Math.max(p.y, g) + rr(1.5, 3.5), p.z + rr(-2, 2));
    c.v.set(0.25 * vx + rr(-1, 1) * s, rr(0.3, 1) * s + 3, 0.25 * vz + rr(-1, 1) * s); c.drag = 0.3;
    c.w.set(rr(-7, 7), rr(-7, 7), rr(-7, 7)); m.rotation.set(rr(0, 6.28), rr(0, 6.28), rr(0, 6.28));
  });
  // crash camera: starts where the chase / cockpit camera is (position and orientation), then swings round to the wreck
  const cam = ctx.camera, dx = cam.position.x - p.x, dz = cam.position.z - p.z;
  basePos.copy(cam.position);
  w.ang0 = dx * dx + dz * dz > 64 ? Math.atan2(dz, dx) : Math.atan2(-vz, -vx);
}
function updateWreck(dt) {
  const w = wreck; if (w.t < 0) return;
  const hull = chunks[0], emit = ctx.bombs?.emit;
  w.t += dt; if (hull.rest) w.tf += dt;
  if (w.tf > WRECK_LIFE || w.t > 240) { clearWreck(); return; }
  const fire = 1 - smooth(8, 24, w.tf), smoke = 1 - smooth(14, 38, w.tf);   // burns on while the hull falls, dies down ~8 s after it came to rest
  hullMat.emissiveIntensity = 0.9 * fire;
  // thrown-out pieces (and a falling hull): ballistic, smoking while they fly, bouncing, then lying where they landed
  for (const c of chunks) {
    const m = c.m; if (c.rest || !m.visible) continue;
    c.v.y -= 9.81 * dt; c.v.multiplyScalar(1 - c.drag * dt);
    m.position.addScaledVector(c.v, dt);
    m.rotation.x += c.w.x * dt; m.rotation.y += c.w.y * dt; m.rotation.z += c.w.z * dt;
    if (emit && (c.smokeT -= dt) <= 0) { c.smokeT = 0.05; emit(m.position.x, m.position.y, m.position.z, 0, 1, 0, rr(1.2, 2.2), 1.5, 7, 0.16, 0.15, 0.14, 0.55, 1, 0.25, 1, 0.4); }
    const gy = surfAt(m.position.x, m.position.z) + c.h;
    if (m.position.y >= gy) continue;
    m.position.y = gy;
    if (c === hull) { layHull(c, c.v.x, c.v.z); if (w.air) ctx.missiles?.boom?.(m.position, 1.4, true); }   // the burning hull hits the ground: second explosion
    else if (c.v.lengthSq() < 30) c.rest = true;
    else { c.v.y = Math.abs(c.v.y) * 0.25; c.v.x *= 0.5; c.v.z *= 0.5; c.w.multiplyScalar(0.5); }
  }
  if (!emit) return;
  // flames (HDR tongues: white-hot, orange, dark) and a dark smoke column at the hull; both stronger at night (same parameters as bombs.js wreckage)
  const hp = hull.m.position, nf = clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
  w.accF += dt * 30 * fire * (1 + 0.5 * nf);
  while (w.accF >= 1) {
    w.accF -= 1;
    const life = rr(0.7, 1.4);
    emit(hp.x + rr(-3, 3), hp.y + 0.5, hp.z + rr(-3, 3), rr(-1.5, 1.5), rr(5, 11), rr(-1.5, 1.5), life, rr(3, 5), rr(7, 12) * (1 + 0.3 * nf),
      0.1, 0.09, 0.085, 0.9, 1, life * (0.55 + 0.25 * nf), 0.6, 1.5);
  }
  w.accS += dt * 7 * smoke;
  while (w.accS >= 1) {
    w.accS -= 1;
    const l = rr(0.06, 0.12);
    emit(hp.x + rr(-4, 4), hp.y + 4, hp.z + rr(-4, 4), rr(-1.5, 1.5), rr(9, 14), rr(-1.5, 1.5), rr(14, 20), rr(10, 15), rr(55, 90),
      l, l * 0.97, l * 0.94, 0.7 * Math.min(1, smoke * 1.3), 0, 0, 0.04, 0.35);
  }
}

export function crash(reason = 'CRASHED!') {
  if (!plane.alive) return;   // several modules report impacts (environment.js, water.js): only the first one counts
  plane.alive = false; plane.deadT = 3; jet.visible = false;
  startWreck();
  if (ctx.audio.at) ctx.audio.at(plane.pos, 'crash'); else ctx.audio.burst(1.6, 500, 'lowpass', 1.0);
  ctx.showMsg(`💥 ${reason}<br><span style="font-size:20px">respawning…</span>`, 3);
  const w = ctx.world;
  ctx.emit('crash', { cause: reason, mode: ctx.game.mode, ejected: ctx.eject?.phase === 'ejected', speed: plane.speed, agl: plane.pos.y - (w ? w.heightAt(plane.pos.x, plane.pos.z) : 0) });
}
// position relative to world.RUNWAY: along (m from threshold a), across (signed m from the centreline), on (on the paved strip)
export function runwayPos(p, R = ctx.world?.RUNWAY) {
  if (!R) return { along: NaN, across: NaN, on: false };
  const dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
  const rx = p.x - R.a.x, rz = p.z - R.a.z, along = rx * ux + rz * uz, across = -rx * uz + rz * ux;
  return { along, across, on: along > -60 && along < L + 60 && Math.abs(across) < R.width / 2 + 8 };
}
ctx.crash = crash;

export function stepPlane(dt) {
  const { key } = ctx.input, world = ctx.world;
  const s = (a, b) => (key(...a) ? 1 : 0) - (key(...b) ? 1 : 0);
  let pitch = s(['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']); if (ctx.game.invert) pitch = -pitch;
  controls.pitch = pitch;
  controls.roll = s(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']);
  controls.yaw = s(['KeyE'], ['KeyQ']);
  controls.throttleDelta = (key('KeyR') || (!shiftHold.combo && key('ShiftLeft', 'ShiftRight')) ? 1 : 0) - (key('KeyF') ? 1 : 0);
  const b = key('KeyB') ? 1 : 0;
  controls.brake = b; controls.airbrake = b;
  controls.gearToggle = gearPress;
  controls.cobra = key('KeyK') && !ctx.photo?.active && !ctx.game.paused;
  if (gearPress && plane.onGround) ctx.showMsg('Gear can’t be raised on the ground', 1.2);
  gearPress = false;

  // leaving the map: autopilot banks back towards the nearest point inside it (ahead of the jet, see returnPoint)
  const lim = 1800;
  plane.out = !plane.onGround && !world.inMap(plane.pos.x, plane.pos.z, -lim);
  if (plane.out) {
    const rp = returnPoint(plane.pos.x, plane.pos.z, plane.fwd.x, plane.fwd.z, world, lim + 3000, 6000, _rp);
    const want = headingTo(plane.pos, _t.set(rp.x, 0, rp.z)), diff = ((want - headingOf(plane.fwd) + 540) % 360) - 180;
    const bank = Math.atan2(-plane.right.y, plane.up.y), tgt = clamp(diff, -1, 1) * Math.min(Math.abs(diff) * 2, 55) * DEG;
    controls.roll = clamp((tgt - bank) * 2.5, -1, 1);
    controls.pitch = Math.max(controls.pitch, Math.abs(diff) > 5 ? 0.25 : 0);
  }

  // integrity 0 (effects.js ejection sequence): the stick is dead, the burning jet rolls off into a descending spiral
  if (plane.doomed) {
    controls.roll = plane.doomRoll || 1; controls.pitch = -0.35; controls.yaw = 0.5 * (plane.doomRoll || 1);
    controls.throttleDelta = -1; controls.brake = controls.airbrake = 0; controls.gearToggle = false; controls.cobra = false;
  }
  if (plane.out) controls.cobra = false;   // the boundary autopilot has the stick

  env.heightAt = world.heightAt; env.wind = ctx.wind; env.turbulence = Math.min(1, (ctx.turbulence || 0) + jolt.turb); env.runway = world.RUNWAY;
  jolt.turb *= Math.exp(-dt / 1.2);
  const ev = flightStep(plane, controls, env, dt);
  if (ev.crashed) { crash(ev.crashed); return; }
  // a bounce can touch down and lift off within one frame: report the two in the order they happened (the last one is the state now)
  const lift = () => { if (ev.liftoff) ctx.emit('liftoff', { speed: plane.gSpeed || plane.speed, ...runwayPos(plane.pos) }); };
  if (plane.onGround) lift();
  if (ev.touchdown) {
    ctx.showMsg('Touchdown – brake with B', 2);   // the touchdown chirp is synthesised by audio.js
    const r = runwayPos(plane.pos);
    ctx.emit('touchdown', { sink: plane.tdSink ?? 0, offset: r.across, along: r.along, onRunway: r.on, speed: plane.gSpeed });
  }
  if (!plane.onGround) lift();
  if (ev.landed) {
    ctx.showMsg('Landed – nice!', 4);
    const r = runwayPos(plane.pos);
    ctx.emit('landed', { onRunway: r.on, offset: r.across, along: r.along });
  }
  if (cobraPress && plane.cobra.block) ctx.showMsg(COBRA_MSG[plane.cobra.block], 1.6);
  cobraPress = false;
  sampleSafe(dt);

  plane.danger = false;
  if (!plane.onGround) {
    const horizon = plane.gear ? 3 : 4, clear = plane.gear ? 0 : 60;
    for (let t = 1; t <= horizon; t++) {
      const px = plane.pos.x + plane.vel.x * t, py = plane.pos.y + plane.vel.y * t, pz = plane.pos.z + plane.vel.z * t;
      if (py < world.heightAt(px, pz) + clear + (plane.gear ? FM.gearH - 2 : 0)) { plane.danger = !plane.gear || plane.vel.y < -7; break; }
    }
  }
}

// ---- Cobra HUD cue: 'COBRA 87°' under the flight-path area while the α-limiter is overridden / recovering, or why K is refused
const COBRA_MSG = {
  GND: 'Cobra: only in the air', GEAR: 'Cobra: gear up first',
  SLOW: `Cobra: too slow (min ${Math.round(FM.cobraVmin * 3.6)} km/h)`, FAST: `Cobra: too fast – slow down (max ~${Math.round(FM.cobraVmax * 3.6)} km/h, less down low)`,
};
const COBRA_TAG = { GND: 'GND', GEAR: 'GEAR', SLOW: 'TOO SLOW', FAST: 'TOO FAST' };
function drawCobraCue(hx, w, h) {
  const cb = plane.cobra;
  if (ctx.hudHidden || ctx.game.paused || !ctx.game.mode || !plane.alive || ctx.photo?.active || plane.doomed) return;
  if (!cb.active && !cb.rec && !cb.block) return;
  const S = ctx.hudStyle || {}, y = h / 2 + Math.min(170, h * 0.2);
  const txt = cb.block ? `COBRA · ${COBRA_TAG[cb.block]}` : `${cb.active ? 'COBRA' : 'RECOVER'}  α ${Math.round(cb.aoa)}°`;
  hx.font = `600 22px ${S.font || 'sans-serif'}`; hx.textAlign = 'center'; hx.textBaseline = 'middle';
  hx.lineWidth = 4; hx.strokeStyle = S.halo || 'rgba(0,0,0,0.5)'; hx.strokeText(txt, w / 2, y);
  hx.fillStyle = cb.block ? (S.red || '#ff5a48') : (S.amber || '#ffd891'); hx.fillText(txt, w / 2, y);
}

// ---- cameras (with G / speed / runway-roll shake and speed-dependent field of view)
const camOff = new V3(0, 7, 30), camQ = new THREE.Quaternion(), baseQ = new THREE.Quaternion(), tilt = new THREE.Quaternion().setFromAxisAngle(new V3(1, 0, 0), -0.1);
const basePos = new V3(), _ct = new V3(), _se = new THREE.Euler(), _sq = new THREE.Quaternion(), cockpitEye = new V3(0, 1.12, -4.0);
let baseFov = 65, shakeT = 0, fovNow = 0;
// Crash camera. main.js only calls updateCamera while the plane is alive, so updateJetModel drives this one while it is down: it starts
// where the chase / cockpit camera was (startWreck), pulls back from ~55 m to ~125 m and drifts slowly round the wreck. On the ground it
// climbs out of the tree canopy (trees are up to ~31 m) and looks down from 45 -> 90 m up; for an explosion in the air (shot down) it
// stays close to the burst's height so the debris is seen against the sky.
function crashCamera(dt) {
  const w = wreck, t = Math.max(0, w.t), k = smooth(0, 3, t), a = w.ang0 + 0.12 * t, R = 55 + 70 * k;
  const tx = w.pos.x + Math.cos(a) * R, tz = w.pos.z + Math.sin(a) * R;
  _ct.set(tx, Math.max(w.pos.y + (w.air ? 10 + 12 * k : 45 + 45 * k), surfAt(tx, tz) + 35), tz);
  basePos.lerp(_ct, 1 - Math.exp(-dt * 3));
  ctx.camera.position.copy(basePos);
  _cm.lookAt(basePos, _cl.set(w.pos.x, w.pos.y + 6, w.pos.z), UP);
  ctx.camera.quaternion.slerp(_cq.setFromRotationMatrix(_cm), 1 - Math.exp(-dt * 5));   // from the chase view's attitude (incl. bank) to looking at the wreck
}
export function updateCamera(dt, snap) {
  const camera = ctx.camera;
  if (!plane.alive && wreck.t >= 0) { crashCamera(dt); return; }
  // shake amplitude (rad)
  const agl = plane.pos.y - ctx.world.heightAt(plane.pos.x, plane.pos.z);
  let amp = 0.0045 * smooth(3.5, 9, plane.gLoad) + 0.002 * smooth(0.85, 1.1, plane.mach) * smooth(1.35, 0.95, plane.mach)
    + 0.0012 * smooth(0.6, 1.3, plane.mach) * smooth(600, 50, agl) + 0.0018 * (plane.stall ? 1 : 0);
  if (plane.onGround) amp += 0.0028 * smooth(2, 70, plane.gSpeed);
  if (plane.cobra.active || plane.cobra.rec) amp += 0.004 * smooth(20, 60, Math.abs(plane.aoa)) * smooth(15, 60, plane.speed);   // post-stall buffet
  amp += jolt.shake; jolt.shake *= Math.exp(-dt / 0.45);   // blast shock (ctx.flightFx.buffet)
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
    ctx.padlock?.apply(camera, dt, snap);   // padlock.js: head turn (padlock / look back)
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
  ctx.padlock?.apply(camera, dt, snap);   // padlock.js: target-lock orbit / look back
}
export function setView(v) { ctx.game.view = v; jet.visible = v === 'chase' && plane.alive; }
export function updateJetModel(dt) {
  jet.position.copy(plane.pos); jet.quaternion.copy(plane.q); animateJet(jet, plane, dt);
  // the wreck keeps burning after the respawn; while the plane is down the crash camera runs from here (frozen while paused)
  if (ctx.game.mode) { const d = ctx.game.paused ? 0 : dt; updateWreck(d); if (!plane.alive) updateCamera(d); }
}
