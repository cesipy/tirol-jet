// Wingman "Falke 2": one allied Austrian Eurofighter flying a loose formation (fighting wing) on the player in Luftkampf
// (ctx.game.mode === 'combat' only; hidden and inert in every other mode). Optional module: export init() + update(dt, now).
//
// Life cycle: a combat game start (ctx.resetHooks) arms it ('wait'); once the player has been airborne for ~3 s it appears
// ~400 m behind the formation slot and closes up ('join', radio "schließe auf" -> "in Position"). Slot: ~180 m back,
// ~160 m right, 10 m high of the lead's horizontal track (right-rear quarter, ~240 m away). While the player is on the ground
// / dead it orbits overhead ('cap'). An enemy aircraft within 4 km of the wingman or the player -> 'engage': lead pursuit,
// cannon bursts (< 800 m, ~2° cone, line of fire clear of the player), own missiles (stock 4, 1.5-5 km, PN guidance + smoke
// trail, a per-shot hit probability: a missile that is not going to hit flies to an offset point and airbursts harmlessly).
// No enemy left -> 'rejoin' -> 'form'. Damage only through the target's own API: target.hit('wingman', dmg).
// ctx.wingman = { pos, vel, alive, hp, hit(dmg), callsign, state, active } (enemy AI may call ctx.wingman.hit(dmg)); it is
// NOT in ctx.targets, so the player's weapons never target it. Shot down: falling, smoking wreck + explosion, radio line,
// respawn at the next wave or after 60 s. Missiles refill at every new wave.
// Flight model: point mass with bank-to-turn (lift vector = turn acceleration + gravity, total load <= 7.5 g), speed from
// a lagged throttle (incl. airbrake), terrain look-ahead (min ~150 m AGL), map limits, separation from the player.
// Rendering: one Eurofighter (eurofighter.js buildJet, low LOD only, no shadow casting: 3 batched meshes + 3 plume batches +
// halo sprites), cannon tracers = 1 InstancedMesh, 4 pooled missiles (mesh + flare sprite), smoke = 1 Points ring buffer.
// All built hidden in init() (main.js precompile warms the shaders). No per-frame allocation in the simulation.
// HUD: friendly cyan diamond + callsign + distance (ctx.hudHooks, edge marker when off screen; respects ctx.hudHidden),
// minimap triangle (ctx.miniHooks). Radio: own captions through ctx.radioCaption (+ squelch burst).
// Pure helpers (formationSlot, isEnemyAir, selectTarget, fireClear, missileClear, terrainPull, stepFlight, pnAccel,
// missilePk) are exported for tests/unit/wingman.test.mjs.
import { ctx, THREE } from './ctx.js';
import { L } from './i18n.js';

const V3 = THREE.Vector3;
const G = 9.81, N_MAX = 7.5, MIN_AGL = 150;
const CALLSIGN = 'Falke 2';
const SLOT = { back: 180, right: 160, up: 10 };
const ENGAGE_R = 4000, DISENGAGE_R = 9000, GUN_R = 800, GUN_CONE = 3 * Math.PI / 180, MSL_MIN = 1500, MSL_MAX = 5000;
const MSL_CONE = Math.cos(22 * Math.PI / 180), MSL_STOCK = 4, MSL_CD = 5, RESPAWN_T = 60, HP_MAX = 100;
const AIR_KINDS = ['fighter', 'ace', 'bomber', 'heli'];
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// =====================================================================================================================
// Pure helpers (exported for tests). Vectors: anything with x, y, z (THREE.Vector3).
// =====================================================================================================================
// formation slot on the lead's right-rear quarter, relative to its horizontal track (velocity; fwd when slow) -> out
export function formationSlot(leadPos, leadVel, leadFwd, out, back = SLOT.back, right = SLOT.right, up = SLOT.up) {
  let fx = leadVel.x, fz = leadVel.z;
  if (fx * fx + fz * fz < 400) { fx = leadFwd.x; fz = leadFwd.z; }
  let l = Math.hypot(fx, fz);
  if (l < 1e-6) { fx = 0; fz = -1; l = 1; }
  fx /= l; fz /= l;
  // right of a heading (fx, fz) in the x-east / z-south frame = (-fz, 0, fx)
  out.x = leadPos.x - fx * back - fz * right;
  out.y = leadPos.y + up;
  out.z = leadPos.z - fz * back + fx * right;
  return out;
}
export const isEnemyAir = t => !!t && t.alive && t.combat !== false && AIR_KINDS.includes(t.kind) && t !== ctx.wingman;
// nearest live enemy aircraft (to the wingman) that is within `range` of the wingman or of the player
export function selectTarget(list, from, playerPos, range = ENGAGE_R) {
  let best = null, bd = Infinity;
  const r2 = range * range;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!isEnemyAir(t)) continue;
    const dw = d2(t.pos, from), dp = playerPos ? d2(t.pos, playerPos) : Infinity;
    if (dw > r2 && dp > r2) continue;
    if (dw < bd) { bd = dw; best = t; }
  }
  return best;
}
function d2(a, b) { const x = a.x - b.x, y = a.y - b.y, z = a.z - b.z; return x * x + y * y + z * z; }
// may the gun fire along unit dir from `from`? false if the player is inside a cylinder of radius r around the line of fire
// (out to range + 400 m, the rounds keep flying) or within r of the muzzle
export function fireClear(from, dir, range, playerPos, r = 45) {
  if (!playerPos) return true;
  const px = playerPos.x - from.x, py = playerPos.y - from.y, pz = playerPos.z - from.z;
  const along = px * dir.x + py * dir.y + pz * dir.z;
  const dd = px * px + py * py + pz * pz;
  if (dd < r * r) return false;
  if (along < 0 || along > range + 400) return true;
  const lat2 = dd - along * along;
  const rr = r + along * 0.03;   // dispersion grows with distance
  return lat2 > rr * rr;
}
// missile launch: the player must not be near the path to the target (segment distance) nor in the seeker's cone in front
export function missileClear(from, tgPos, playerPos, r = 220) {
  if (!playerPos) return true;
  const dx = tgPos.x - from.x, dy = tgPos.y - from.y, dz = tgPos.z - from.z, L = Math.hypot(dx, dy, dz) || 1;
  const ux = dx / L, uy = dy / L, uz = dz / L;
  const px = playerPos.x - from.x, py = playerPos.y - from.y, pz = playerPos.z - from.z;
  const along = px * ux + py * uy + pz * uz, dd = px * px + py * py + pz * pz;
  if (dd < r * r) return false;
  if (along < 0) return true;
  if (along > L + 600) return true;
  const lat = Math.sqrt(Math.max(0, dd - along * along));
  if (lat < r) return false;
  return !(along < L && lat < along * Math.tan(12 * Math.PI / 180));   // not inside a 12° cone short of the target
}
// terrain look-ahead: the minimum flight-path sine (dir.y) that clears minAgl over the terrain ahead along the horizontal
// track (samples 1..10 s ahead: needed gradient + margin), plus a firm pull when already below minAgl. -1 = no constraint.
const LOOK = [1, 2, 3.5, 5, 7, 10];
export function terrainPull(pos, dir, V, heightAt, minAgl = MIN_AGL) {
  let hx = dir.x, hz = dir.z; const hl = Math.hypot(hx, hz);
  if (hl < 1e-6) { hx = 0; hz = 0; } else { hx /= hl; hz /= hl; }
  const sp = Math.max(V, 120);
  let grad = -Infinity;
  for (let i = 0; i < LOOK.length; i++) {
    const d = sp * LOOK[i];
    const c = heightAt(pos.x + hx * d, pos.z + hz * d) + minAgl - pos.y;
    if (c / d > grad) grad = c / d;
  }
  let minY = -1;
  if (grad > -2) { const g = grad + 0.08; minY = g / Math.sqrt(1 + g * g); }
  const c0 = heightAt(pos.x, pos.z) + minAgl - pos.y;
  if (c0 > 0) minY = Math.max(minY, clamp(0.15 + c0 / 350, 0.15, 0.95));
  return clamp(minY, -1, 0.95);
}
// point-mass flight step. s = { pos, vel, fdir (unit), upv (unit), V, thr, n } (mutated). des = desired unit direction
// (scratch: modified), nMax = load-factor limit, Vd = desired speed, s.tau = steering time constant (s, default 0.45). Total load factor (turn + 1 g support) <= nMax.
const _r = new V3(), _gp = new V3(), _L = new V3(), _m4 = new THREE.Matrix4(), _x = new V3(), _y = new V3(), _z = new V3();
export function stepFlight(s, des, nMax, Vd, dt, heightAt, minAgl = MIN_AGL) {
  nMax = Math.min(nMax, N_MAX);
  if (heightAt) {
    des.normalize();
    const minY = terrainPull(s.pos, s.fdir, s.V, heightAt, minAgl);
    if (des.y < minY) {
      const h = Math.hypot(des.x, des.z), k = Math.sqrt(1 - minY * minY);
      if (h > 1e-6) { des.x *= k / h; des.z *= k / h; } else { des.x = s.fdir.x; des.z = s.fdir.z; const l = Math.hypot(des.x, des.z) || 1; des.x *= k / l; des.z *= k / l; }
      des.y = minY;
      nMax = N_MAX;
    }
  }
  des.normalize();
  const f = s.fdir, dot = clamp(f.dot(des), -1, 1), ang = Math.acos(dot);
  _r.copy(des).addScaledVector(f, -dot);
  if (_r.lengthSq() < 1e-10) _r.copy(s.upv).addScaledVector(f, -s.upv.dot(f));   // straight ahead / reversal: pull through the lift vector
  if (_r.lengthSq() < 1e-10) _r.set(0, 1, 0).addScaledVector(f, -f.y);
  _r.normalize();
  _gp.set(0, G, 0).addScaledVector(f, -G * f.y);   // 1 g support, perpendicular to the flight path
  const rg = _r.dot(_gp), gp2 = _gp.lengthSq(), lim = nMax * G;
  const aMax = Math.max(0, -rg + Math.sqrt(Math.max(0, rg * rg - gp2 + lim * lim)));
  const a = Math.min(aMax, ang * s.V / (s.tau || 0.45));   // first-order approach of the desired direction (no bang-bang)
  const dAng = Math.min(ang, a / Math.max(s.V, 1) * dt);
  f.multiplyScalar(Math.cos(dAng)).addScaledVector(_r, Math.sin(dAng)).normalize();
  _L.copy(_r).multiplyScalar(a).add(_gp);
  s.n = _L.length() / G;
  // bank-to-turn: the lift vector is the aircraft's up axis
  if (_L.lengthSq() > 4) { _L.normalize(); s.upv.lerp(_L, 1 - Math.exp(-dt * 5)); }
  s.upv.addScaledVector(f, -s.upv.dot(f)).normalize();
  // speed: lagged throttle (negative = airbrake), drag ~ V², gravity along the path, induced drag with load
  const thrCmd = clamp(0.55 + (Vd - s.V) * 0.05, -0.6, 1.2);
  s.thr += (thrCmd - s.thr) * (1 - Math.exp(-dt / 1.1));
  const K = 26 / (340 * 340);
  const acc = 26 * Math.max(0, s.thr) - K * s.V * s.V * (1 + 2 * Math.max(0, -s.thr)) - G * f.y - 0.9 * Math.max(0, s.n - 1) * (s.V / 250);
  s.V = clamp(s.V + acc * dt, 110, 470);
  s.vel.copy(f).multiplyScalar(s.V);
  s.pos.addScaledVector(s.vel, dt);
  if (heightAt) { const floor = heightAt(s.pos.x, s.pos.z) + 40; if (s.pos.y < floor) { s.pos.y = floor; if (f.y < 0) { f.y = 0; f.normalize(); } } }
  return s;
}
// orientation quaternion (model faces -Z, up +Y) from fdir / upv -> q
export function attitude(s, q) {
  _z.copy(s.fdir).negate(); _x.crossVectors(s.fdir, s.upv).normalize(); _y.crossVectors(_x, s.fdir);
  _m4.makeBasis(_x, _y, _z); return q.setFromRotationMatrix(_m4);
}
// true proportional navigation: a = N · ω × V_m, ω = (r × v_rel) / |r|² -> out (m/s²)
const _rel = new V3(), _vr = new V3(), _om = new V3();
export function pnAccel(mPos, mVel, tPos, tVel, N, out) {
  _rel.copy(tPos).sub(mPos); _vr.copy(tVel).sub(mVel);
  const r2 = Math.max(_rel.lengthSq(), 1);
  _om.crossVectors(_rel, _vr).divideScalar(r2);
  return out.crossVectors(_om, mVel).multiplyScalar(N);
}
// formation keeping: desired velocity = lead velocity + position error x 0.3/s (capped at 110 m/s); far away (> 2.5 km)
// straight at the slot at high speed. Writes the unit direction into des; returns the shared FC {Vd, nMax, err}.
const FC = { Vd: 250, nMax: 4.5, err: 0 }, _fs = new V3(), _fe = new V3();
export function formationCommand(pos, leadPos, leadVel, leadFwd, des) {
  formationSlot(leadPos, leadVel, leadFwd, _fs);
  _fe.copy(_fs).sub(pos); const err = _fe.length();
  FC.err = err;
  if (err > 2500) { des.copy(_fe).normalize(); FC.Vd = 430; FC.nMax = 5; return FC; }
  _fe.multiplyScalar(0.3); const cl = _fe.length(); if (cl > 110) _fe.multiplyScalar(110 / cl);
  des.copy(leadVel).add(_fe);
  FC.Vd = clamp(des.length(), 130, 450); des.normalize(); FC.nMax = err > 400 ? 6 : 4.5;
  return FC;
}
// launch hit probability by target kind and range (m)
export function missilePk(kind, dist) {
  const base = kind === 'heli' ? 0.82 : kind === 'bomber' ? 0.85 : kind === 'ace' ? 0.55 : 0.72;
  return clamp(base - Math.max(0, dist - 2000) / 1000 * 0.06, 0.25, 0.95);
}

// =====================================================================================================================
// State
// =====================================================================================================================
const W = {
  state: 'off', alive: false, active: false, hp: HP_MAX, pos: new V3(), vel: new V3(), fdir: new V3(0, 0, -1), upv: new V3(0, 1, 0),
  V: 240, thr: 0.6, n: 1, tau: 0.45, prevBank: 0,
  tgt: null, scanT: 0, airT: 0, downT: 0, wave: 0, stock: MSL_STOCK, mslCd: 0, burstT: 0, burstCd: 0, tracerT: 0, gunsSaid: -99,
  inPos: false, hurtSaid: false, fv: new V3(), spin: 0, smokeT: 0, simT: 0, lastSplash: -99,
};
let model = null, animateJet = null, fakePlane = null, root = null;
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _des = new V3(), _q = new THREE.Quaternion();
const _air = [];
const radioQ = []; let radioT = 0;

function say(text) { if (radioQ.length < 4) radioQ.push(text); }
function updateRadio(dt) {
  if ((radioT -= dt) > 0 || !radioQ.length) return;
  const text = radioQ.shift(); radioT = 2.1;
  ctx.radioCaption = { text, kind: 'wingman', at: performance.now() };
  ctx.audio.burst?.(0.05, 2200, 'bandpass', 0.1);
}

function enemyAir() {
  const fn = ctx.combat?.enemyAir;
  if (typeof fn === 'function') { const l = fn(); if (Array.isArray(l)) return l; }
  _air.length = 0;
  const T = ctx.targets;
  for (let i = 0; i < T.length; i++) { const t = T[i]; if (t.alive && t.combat && AIR_KINDS.includes(t.kind)) _air.push(t); }
  return _air;
}
function losClear(a, b) {
  const h = ctx.world.heightAt;
  for (let k = 1; k < 8; k++) {
    const f = k / 8, x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f, z = a.z + (b.z - a.z) * f;
    if (h(x, z) > y) return false;
  }
  return true;
}

// =====================================================================================================================
// Effects: tracers (1 InstancedMesh), missiles (pooled), smoke (1 Points ring buffer)
// =====================================================================================================================
const NTR = 40, tracers = [];
let trMesh = null, trIdx = 0, trLive = 0;
const _tm = new THREE.Matrix4(), _ts = new V3(1, 1, 1), _t0 = new V3(0, 0, 0), _negZ = new V3(0, 0, -1), _tq = new THREE.Quaternion();
const ZERO_M = new THREE.Matrix4().makeScale(0, 0, 0);
function fireTracer(from, aim, tof, hit, tgt, dmg) {
  const tr = tracers[trIdx]; trIdx = (trIdx + 1) % NTR;
  tr.p.copy(from); tr.v.copy(aim).sub(from).divideScalar(Math.max(tof, 0.05));
  tr.on = true; tr.age = 0; tr.tof = tof; tr.life = tof + 0.5; tr.hit = hit; tr.tgt = tgt; tr.dmg = dmg;
  _tq.setFromUnitVectors(_negZ, _a.copy(tr.v).normalize()); tr.q.copy(_tq);
}
function updateTracers(dt) {
  if (!trMesh) return;
  let live = 0;
  for (let i = 0; i < NTR; i++) {
    const tr = tracers[i];
    if (!tr.on) continue;
    tr.age += dt; tr.p.addScaledVector(tr.v, dt);
    if (tr.hit && tr.age >= tr.tof) {
      tr.hit = false;
      if (tr.tgt?.alive) { const was = tr.tgt.alive; tr.tgt.hit?.('wingman', tr.dmg); if (was && !tr.tgt.alive) splash(); }
      tr.life = tr.age + 0.05;
    }
    if (tr.age >= tr.life || tr.p.y < ctx.world.heightAt(tr.p.x, tr.p.z)) { tr.on = false; trMesh.setMatrixAt(i, ZERO_M); continue; }
    _tm.compose(tr.p, tr.q, _ts); trMesh.setMatrixAt(i, _tm); live++;
  }
  if (live || trLive) trMesh.instanceMatrix.needsUpdate = true;
  trLive = live; trMesh.visible = live > 0;
}

const NM = 4, msls = [];
function launchMissile(tgt, dist) {
  const m = msls.find(x => !x.on); if (!m) return false;
  m.on = true; m.t = 0; m.tgt = tgt; m.sp = W.V + 20; m.passT = 0;
  m.pos.copy(W.pos).addScaledVector(W.upv, -1.2).addScaledVector(_a.crossVectors(W.fdir, W.upv).normalize(), Math.random() < 0.5 ? -2.5 : 2.5);
  m.prev.copy(m.pos); m.lastEmit.copy(m.pos); m.vel.copy(W.fdir).multiplyScalar(m.sp);
  m.willHit = Math.random() < missilePk(tgt.kind, dist);
  // a missile that is not going to hit guides to a point 35-70 m off the target (decoyed / out-manoeuvred) and airbursts
  m.off.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(35 + Math.random() * 35);
  m.mesh.visible = true; m.flare.visible = true;
  return true;
}
function missileEnd(m, burst) {
  m.on = false; m.mesh.visible = false; m.flare.visible = false; m.tgt = null;
  if (burst) ctx.fx.explode(m.pos, 18, 4, 0xffcc88, 28);
}
const _mt = new V3(), _ma = new V3(), _seg = new V3();
function updateMissiles(dt) {
  const h = ctx.world.heightAt;
  for (const m of msls) {
    if (!m.on) continue;
    m.t += dt; m.prev.copy(m.pos);
    // speed: 2.2 s boost, then drag
    if (m.t < 2.2) m.sp += 310 * dt; else m.sp -= (m.sp * m.sp * 2.2e-5 + G * m.vel.y / Math.max(m.sp, 1)) * dt;
    const tg = m.tgt, tgOk = tg && tg.alive;
    if (tgOk) {
      _mt.copy(tg.pos); if (!m.willHit) _mt.add(m.off);
      pnAccel(m.pos, m.vel, _mt, tg.vel || _t0, 4, _ma);
      // pure pursuit term early on (seeker settling), lateral only, 40 g limit
      _a.copy(_mt).sub(m.pos).normalize().multiplyScalar(m.sp).sub(m.vel).multiplyScalar(m.t < 0.4 ? 2 : 0.3); _ma.add(_a);
      _a.copy(m.vel).normalize(); _ma.addScaledVector(_a, -_ma.dot(_a));
      const al = _ma.length(); if (al > 40 * G) _ma.multiplyScalar(40 * G / al);
      m.vel.addScaledVector(_ma, dt);
    }
    m.vel.setLength(m.sp);
    m.pos.addScaledVector(m.vel, dt);
    // hit test (segment vs target sphere)
    if (tgOk) {
      _seg.copy(m.pos).sub(m.prev); const L = _seg.length();
      _a.copy(tg.pos).sub(m.prev); const t = L > 1e-6 ? clamp(_a.dot(_seg) / (L * L), 0, 1) : 0;
      _b.copy(m.prev).addScaledVector(_seg, t);
      const miss = _b.distanceTo(tg.pos);
      if (m.willHit && miss < (tg.radius || 8) + 6) {
        m.pos.copy(_b); const was = tg.alive;
        tg.hit?.('wingman', tg.kind === 'bomber' ? 140 : 100);
        if (was && !tg.alive) splash();
        missileEnd(m, false); continue;
      }
      // passing (range opening) or close to the offset point: proximity airburst (harmless)
      const closing = _a.copy(tg.pos).sub(m.pos).dot(m.vel) > 0;
      if (!closing && m.t > 1) { if ((m.passT += dt) > 0.15) { missileEnd(m, true); continue; } }
    } else if ((m.passT += dt) > 2) { missileEnd(m, true); continue; }
    if (m.pos.y < h(m.pos.x, m.pos.z)) { m.pos.y = h(m.pos.x, m.pos.z) + 2; missileEnd(m, true); continue; }
    if (m.t > 16 || m.sp < 180) { missileEnd(m, true); continue; }
    // visuals
    m.mesh.position.copy(m.pos); m.mesh.quaternion.setFromUnitVectors(_negZ, _a.copy(m.vel).normalize());
    _c.copy(m.pos).addScaledVector(_a, -1.8);
    m.flare.position.copy(_c);
    m.flare.scale.setScalar((2.6 + ctx.camera.position.distanceTo(_c) * 0.006) * (m.t < 2.2 ? 1.2 : 0.85) * (0.85 + Math.random() * 0.3));
    trail(m.lastEmit, _c, Math.max(9, m.sp * 0.012) / partQ(), m.t < 2.2 ? 0.6 : 0.45, 0.88, dt);
  }
}

// ---- smoke particles (missile trails, wreck smoke)
const NP = 2400;
let pPts = null, pGeo = null, pMat = null, pHead = 0, pLo = NP, pHi = -1, pLast = -1e9, pUsed = 0;
const pPos = new Float32Array(NP * 3), pData = new Float32Array(NP * 4), pCol = new Float32Array(NP * 4);
for (let i = 0; i < NP; i++) pData[4 * i] = -1e6;
const partQ = () => { const p = ctx.quality?.particles; return typeof p === 'number' ? clamp(p, 0.3, 1) : 0.7; };
function emit(x, y, z, birth, life, s0, s1, c, a) {
  const cap = Math.max(256, Math.round(NP * partQ()));
  if (pHead >= cap) pHead = 0;
  const i = pHead++;
  if (i < pLo) pLo = i; if (i > pHi) pHi = i; if (i + 1 > pUsed) pUsed = i + 1;
  pPos[3 * i] = x; pPos[3 * i + 1] = y; pPos[3 * i + 2] = z;
  pData[4 * i] = birth; pData[4 * i + 1] = life; pData[4 * i + 2] = s0; pData[4 * i + 3] = s1;
  pCol[4 * i] = c; pCol[4 * i + 1] = c; pCol[4 * i + 2] = c * 1.02; pCol[4 * i + 3] = a;
  if (birth + life > pLast) pLast = birth + life;
}
// puffs every `step` m from last (updated) to p
function trail(last, p, step, a, c, dt) {
  const dx = p.x - last.x, dy = p.y - last.y, dz = p.z - last.z, sl = Math.hypot(dx, dy, dz);
  if (sl > 3000) { last.copy(p); return; }
  if (sl < step) return;
  const n = Math.floor(sl / step);
  for (let i = 1; i <= n; i++) {
    const f = i * step / sl;
    emit(last.x + dx * f, last.y + dy * f, last.z + dz * f, W.simT - dt * (1 - f), 3.6 + Math.random() * 1.6, 1.5, 9 + Math.random() * 5, c, a);
  }
  last.x += dx * n * step / sl; last.y += dy * n * step / sl; last.z += dz * n * step / sl;
}
const P_ATTR = ['position', 'aData', 'aCol'];
function flushParticles() {
  if (!pGeo) return;
  if (pHi >= pLo) {
    for (let j = 0; j < 3; j++) {
      const at = pGeo.attributes[P_ATTR[j]], k = at.itemSize; at.clearUpdateRanges(); at.addUpdateRange(pLo * k, (pHi - pLo + 1) * k); at.needsUpdate = true;
    }
    pLo = NP; pHi = -1;
  }
  const live = W.simT < pLast;
  if (!live && pUsed) { pUsed = 0; pHead = 0; }
  pGeo.setDrawRange(0, pUsed); pPts.visible = live && pUsed > 0;
  pMat.uniforms.uTime.value = W.simT;
  const r = ctx.renderer;
  if (r) pMat.uniforms.uPx.value = ctx.camera.projectionMatrix.elements[5] * r.domElement.height * (ctx.perf?.renderScale ?? 1) * 0.5;
  if (ctx.wind) pMat.uniforms.uWind.value.copy(ctx.wind).multiplyScalar(0.8);
}
function softTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,0.9)'); g.addColorStop(0.45, 'rgba(255,255,255,0.45)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
function buildParticles(tex) {
  pGeo = new THREE.BufferGeometry();
  const mk = (arr, n) => { const a = new THREE.BufferAttribute(arr, n); a.setUsage(THREE.DynamicDrawUsage); return a; };
  pGeo.setAttribute('position', mk(pPos, 3)); pGeo.setAttribute('aData', mk(pData, 4)); pGeo.setAttribute('aCol', mk(pCol, 4));
  pGeo.boundingSphere = new THREE.Sphere(new V3(), 1e7);
  const uniforms = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTime: { value: 0 }, uPx: { value: 500 }, uWind: { value: new V3() }, uTex: { value: null } }]);
  uniforms.uTex.value = tex;
  pMat = new THREE.ShaderMaterial({
    uniforms, fog: true, transparent: true, depthWrite: false,
    vertexShader: /* glsl */`
      attribute vec4 aData; attribute vec4 aCol;
      uniform float uTime, uPx; uniform vec3 uWind;
      varying vec4 vCol;
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      void main() {
        float age = uTime - aData.x, t = age / aData.y;
        if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
        vec3 p = position + uWind * age + vec3(0.0, 1.2 * age, 0.0);
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        float sz = aData.z + (aData.w - aData.z) * (1.0 - exp(-4.0 * t));
        gl_PointSize = min(sz * uPx / max(-mvPosition.z, 0.5), 256.0);
        vCol = vec4(aCol.rgb, aCol.a * pow(1.0 - t, 1.5));
        #include <logdepthbuf_vertex>
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uTex;
      varying vec4 vCol;
      #include <common>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        float a = vCol.a * texture2D(uTex, gl_PointCoord).a;
        if (a < 0.004) discard;
        gl_FragColor = vec4(vCol.rgb, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  });
  pPts = new THREE.Points(pGeo, pMat); pPts.frustumCulled = false; pPts.renderOrder = 5; pPts.visible = false; pPts.name = 'wingman-smoke';
  root.add(pPts);
}

// =====================================================================================================================
// Life cycle
// =====================================================================================================================
function hideAll() {
  W.alive = false; W.active = false; W.tgt = null;
  if (model) model.visible = false;
  for (const m of msls) if (m.on) missileEnd(m, false);
  for (let i = 0; i < NTR; i++) { tracers[i].on = false; trMesh?.setMatrixAt(i, ZERO_M); }
  if (trMesh) { trMesh.instanceMatrix.needsUpdate = true; trMesh.visible = false; }
}
function reset(mode) {
  hideAll();
  radioQ.length = 0; radioT = 0;
  W.state = mode === 'combat' ? 'wait' : 'off';
  W.airT = 0; W.downT = 0; W.stock = MSL_STOCK; W.wave = ctx.combat?.state?.wave || 0; W.hp = HP_MAX;
}
// appear behind the formation slot (back + extra), matching the lead's velocity
function spawn(extraBack, line) {
  const P = ctx.plane;
  formationSlot(P.pos, P.vel, P.fwd, W.pos, SLOT.back + extraBack, SLOT.right + 40, SLOT.up - 20);
  const h = ctx.world.heightAt(W.pos.x, W.pos.z);
  if (W.pos.y < h + MIN_AGL) W.pos.y = h + MIN_AGL;
  W.fdir.copy(P.vel).normalize(); if (!(W.fdir.lengthSq() > 0.5)) W.fdir.copy(P.fwd);
  W.upv.set(0, 1, 0).addScaledVector(W.fdir, -W.fdir.y).normalize();
  W.V = clamp(P.vel.length(), 150, 400); W.vel.copy(W.fdir).multiplyScalar(W.V); W.thr = 0.8; W.n = 1;
  W.alive = true; W.active = true; W.hp = HP_MAX; W.state = 'join'; W.inPos = false; W.hurtSaid = false; W.tgt = null;
  W.mslCd = 3; W.burstT = 0; W.burstCd = 0;
  W.stock = MSL_STOCK;
  model.visible = true; attitude(W, model.quaternion); model.position.copy(W.pos);
  say(line);
}
function splash() {
  if (W.simT - W.lastSplash < 1.5) return;
  W.lastSplash = W.simT;
  say(Math.random() < 0.5 ? 'FALKE 2: SPLASH ONE!' : L('FALKE 2: SPLASH — BANDIT IN FLAMES!', 'FALKE 2: SPLASH — BANDIT BRENNT!'));
}
function hit(dmg) {
  if (!W.alive || W.state === 'down' || ctx.game.mode !== 'combat') return;
  W.hp -= Math.max(0, +dmg || 10);
  ctx.fx.explode(W.pos, 6, 4, 0xffdd88, 22);
  if (W.hp <= 0) { shotDown(); return; }
  if (W.hp < 55 && !W.hurtSaid) { W.hurtSaid = true; say(L('FALKE 2: I\'M HIT — STAYING IN THE FIGHT!', 'FALKE 2: BIN GETROFFEN — BLEIBE DRAN!')); }
}
function shotDown() {
  W.alive = false; W.state = 'down'; W.downT = RESPAWN_T; W.tgt = null; W.hp = 0;
  W.fv.copy(W.vel).multiplyScalar(0.75); W.spin = (Math.random() < 0.5 ? -1 : 1) * (2 + Math.random() * 2);
  if (ctx.missiles?.boom) ctx.missiles.boom(W.pos, 1.1); else ctx.fx.explode(W.pos, 60, 8, 0xffaa55, 90);
  radioQ.length = 0;
  say(L('FALKE 2: HIT — EJECTING! FALKE 2 IS OUT.', 'FALKE 2: GETROFFEN — STEIGE AUS! FALKE 2 IST RAUS.'));
}
function fallStep(dt) {
  const h = ctx.world.heightAt;
  W.fv.y -= G * dt; W.fv.multiplyScalar(1 - dt * 0.08);
  W.pos.addScaledVector(W.fv, dt); W.vel.copy(W.fv);
  model.position.copy(W.pos); model.rotateZ(W.spin * dt); model.rotateX(W.spin * 0.15 * dt);
  if ((W.smokeT -= dt) <= 0) {
    W.smokeT = 0.04 / partQ();
    emit(W.pos.x, W.pos.y, W.pos.z, W.simT, 5 + Math.random() * 2, 4, 22 + Math.random() * 10, 0.1, 0.75);
  }
  const g = h(W.pos.x, W.pos.z);
  if (W.pos.y < g + 2) {
    W.pos.y = g + 2;
    if (ctx.missiles?.boom) ctx.missiles.boom(W.pos, 0.9, true); else ctx.fx.explode(W.pos, 60, 8, 0xffaa55, 90);
    model.visible = false; W.active = false;
  }
}

// =====================================================================================================================
// Behaviour
// =====================================================================================================================
function think(dt) {
  const P = ctx.plane, w = ctx.world, h = w.heightAt;
  const lead = P.alive && !P.onGround;
  // ---- target scan (4 Hz)
  if ((W.scanT -= dt) <= 0) {
    W.scanT = 0.25;
    const list = enemyAir();
    if (W.tgt && (!W.tgt.alive || W.tgt.pos.distanceTo(P.pos) > DISENGAGE_R)) W.tgt = null;
    const t = selectTarget(list, W.pos, P.alive ? P.pos : null, ENGAGE_R);
    if (t && (!W.tgt || t.pos.distanceToSquared(W.pos) < W.tgt.pos.distanceToSquared(W.pos) * 0.5)) {
      if (!W.tgt) say(t.kind === 'heli' ? L('FALKE 2: HELO IN THE VALLEY — ENGAGING!', 'FALKE 2: HELI IM TAL — ENGAGING!') : 'FALKE 2: BANDIT — ENGAGING!');
      W.tgt = t;
    }
    if (W.tgt) W.state = 'engage';
    else if (W.state === 'engage') { W.state = 'rejoin'; W.inPos = false; say(W.simT - W.lastSplash < 3 ? L('FALKE 2: AIRSPACE CLEAR — REJOINING.', 'FALKE 2: LUFTRAUM FREI — REJOINING.') : 'FALKE 2: REJOINING.'); }
  }
  const des = _des; let nMax = 4, Vd = 250; W.tau = 0.45;
  if (W.state === 'engage' && W.tgt) {
    const tg = W.tgt, tv = tg.vel || _t0;
    _a.copy(tg.pos).sub(W.pos); const dist = _a.length();
    // lead pursuit: gun solution inside 1.2 km, otherwise a partial lead
    const tof = dist < 1200 ? dist / (1050 + W.V * 0.5) : clamp(dist / Math.max(W.V, 150), 0, 2.5) * 0.5;
    _b.copy(tg.pos).addScaledVector(tv, tof);
    des.copy(_b).sub(W.pos).normalize();
    nMax = dist < 3500 ? N_MAX : 5.5; W.tau = dist < 1500 ? 0.16 : 0.3;
    Vd = dist > 1500 ? 420 : clamp(tv.length() + 30 + (dist - 500) * 0.08, 200, 380);
    weapons(dt, tg, dist, tof);
  } else if (lead) {
    // formation: lead velocity + position error correction
    const fc = formationCommand(W.pos, P.pos, P.vel, P.fwd, des);
    const err = fc.err; Vd = fc.Vd; nMax = fc.nMax;
    if (W.state === 'wait' || W.state === 'cap') W.state = 'rejoin';
    if (err < 60 && !W.inPos) { W.inPos = true; W.state = 'form'; say('FALKE 2: IN POSITION.'); }
    else if (err > 600 && W.state === 'form') { W.state = 'rejoin'; W.inPos = false; }
  } else {
    // player on the ground / dead: orbit overhead (combat air patrol) ~2.5 km around the lead, well above it
    W.state = 'cap'; W.inPos = false;
    _c.copy(P.pos); _a.copy(W.pos).sub(_c).setY(0);
    const r = _a.length() || 1; _a.divideScalar(r);
    const alt = Math.max(P.pos.y + 1200, 2600);
    des.set(-_a.z, 0, _a.x).multiplyScalar(1).addScaledVector(_a, clamp((2500 - r) / 1500, -1, 1));
    des.y = clamp((alt - W.pos.y) / 1500, -0.3, 0.3); des.normalize();
    Vd = 230; nMax = 3;
  }
  // separation from the player (never collide)
  if (P.alive) {
    _a.copy(W.pos).sub(P.pos); const d = _a.length();
    if (d < 140 && d > 1e-3) { des.addScaledVector(_a, (140 - d) / (40 * d)); nMax = N_MAX; }
  }
  // map limits + ceiling
  const m = 2500, hx = w.WM / 2 - m, hz = w.DM / 2 - m, mx0 = (w.X0 + w.X1) / 2, mz0 = (w.Z0 + w.Z1) / 2;
  if (W.pos.x - mx0 > hx) des.x -= 1; if (W.pos.x - mx0 < -hx) des.x += 1;
  if (W.pos.z - mz0 > hz) des.z -= 1; if (W.pos.z - mz0 < -hz) des.z += 1;
  if (W.pos.y > 7000) des.y = Math.min(des.y, -0.2);
  if (des.lengthSq() < 1e-8) des.copy(W.fdir);
  stepFlight(W, des, nMax, Vd, dt, h, MIN_AGL);
}
function weapons(dt, tg, dist, tof) {
  const P = ctx.plane, pp = P.alive ? P.pos : null;
  // ---- missiles
  W.mslCd -= dt;
  if (W.stock > 0 && W.mslCd <= 0 && dist >= MSL_MIN && dist <= MSL_MAX) {
    _d.copy(tg.pos).sub(W.pos).divideScalar(dist);
    let chased = false; for (const m of msls) if (m.on && m.tgt === tg) chased = true;
    if (!chased && _d.dot(W.fdir) > MSL_CONE && missileClear(W.pos, tg.pos, pp) && losClear(W.pos, tg.pos)) {
      if (launchMissile(tg, dist)) {
        W.stock--; W.mslCd = MSL_CD;
        ctx.audio.at?.(W.pos, 'launch', 0.8);
        say('FALKE 2: FOX TWO!');
        if (!W.stock) say(L('FALKE 2: WINCHESTER — GUNS ONLY.', 'FALKE 2: WINCHESTER — NUR NOCH KANONE.'));
      }
    }
  }
  // ---- cannon bursts
  W.burstCd -= dt;
  if (W.burstT > 0) W.burstT -= dt;
  if (dist > GUN_R) return;
  _b.copy(tg.pos).addScaledVector(tg.vel || _t0, tof);    // gun aim point
  _d.copy(_b).sub(W.pos); const dAim = _d.length(); _d.divideScalar(dAim || 1);
  const err = Math.acos(clamp(_d.dot(W.fdir), -1, 1));
  const clear = fireClear(W.pos, W.fdir, dist, pp);
  if (W.burstT <= 0 && W.burstCd <= 0 && err < GUN_CONE && clear) {
    W.burstT = 0.7 + Math.random() * 0.4; W.burstCd = W.burstT + 1.2 + Math.random();
    if (W.simT - W.gunsSaid > 12) { W.gunsSaid = W.simT; say('FALKE 2: GUNS, GUNS!'); }
    ctx.audio.at?.(W.pos, 'impact', 1.2);   // (no cannon sound kind in audio.js: a short crack per burst)
  }
  if (W.burstT > 0 && clear && err < GUN_CONE * 2.5) {
    if ((W.tracerT -= dt) <= 0) {
      W.tracerT = 0.06;
      const pHit = 0.4 * clamp(1 - err / (GUN_CONE * 2.5), 0, 1) * clamp(1.2 - dist / GUN_R, 0.2, 1);
      const hitIt = Math.random() < pHit && losClear(W.pos, tg.pos);
      _c.copy(W.pos).addScaledVector(W.fdir, 9);
      _a.copy(W.pos).addScaledVector(W.fdir, dAim);   // along the gun line (bore-sighted)
      if (hitIt) _a.copy(_b);
      else _a.x += (Math.random() - 0.5) * 30, _a.y += (Math.random() - 0.5) * 30, _a.z += (Math.random() - 0.5) * 30;
      fireTracer(_c, _a, Math.max(0.1, dAim / 1050), hitIt, tg, 8);
    }
  } else W.burstT = 0;
}

// =====================================================================================================================
// HUD / minimap
// =====================================================================================================================
const FRIEND = '#6FF0D8';
const _cs = new V3();
const lab = { d: -1, s: '' };
function drawHud(hx, w, h) {
  const g = ctx.game;
  if (g.mode !== 'combat' || g.paused || ctx.hudHidden || !W.alive || !model?.visible || ctx.photo?.active) return;
  const cam = ctx.camera; if (!cam) return;
  _cs.copy(W.pos).applyMatrix4(cam.matrixWorldInverse);
  const dist = _cs.length(), behind = _cs.z > 0;
  _a.copy(_cs).applyMatrix4(cam.projectionMatrix);
  let x = (_a.x + 1) / 2 * w, y = (1 - _a.y) / 2 * h;
  const halo = ctx.hudStyle?.halo || 'rgba(24,12,4,0.55)', font = ctx.hudStyle?.font || 'sans-serif';
  const km = Math.round(dist / 10);
  if (km !== lab.d) { lab.d = km; lab.s = dist < 1000 ? `${Math.round(dist / 10) * 10} m` : `${(dist / 1000).toFixed(1)} km`; }
  const mg = 36, off = behind || x < mg || x > w - mg || y < mg || y > h - mg;
  hx.lineJoin = 'round';
  if (off) {
    // edge marker: direction in camera space
    let dx = _cs.x, dy = -_cs.y; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
    const kx = (w / 2 - mg) / Math.max(Math.abs(dx), 1e-3), ky = (h / 2 - mg) / Math.max(Math.abs(dy), 1e-3), k = Math.min(kx, ky);
    x = w / 2 + dx * k; y = h / 2 + dy * k;
    hx.save(); hx.translate(x, y); hx.rotate(Math.atan2(dy, dx));
    hx.beginPath(); hx.moveTo(9, 0); hx.lineTo(-5, -6); hx.lineTo(-5, 6); hx.closePath();
    hx.lineWidth = 4; hx.strokeStyle = halo; hx.stroke(); hx.fillStyle = FRIEND; hx.fill(); hx.restore();
    hx.font = `800 11px ${font}`; hx.textAlign = 'center'; hx.textBaseline = 'middle';
    hx.lineWidth = 3; hx.strokeStyle = halo; hx.strokeText('F2', x - dx * 18, y - dy * 18); hx.fillStyle = FRIEND; hx.fillText('F2', x - dx * 18, y - dy * 18);
    return;
  }
  const r = 7;
  hx.beginPath(); hx.moveTo(x, y - r); hx.lineTo(x + r, y); hx.lineTo(x, y + r); hx.lineTo(x - r, y); hx.closePath();
  hx.lineWidth = 4; hx.strokeStyle = halo; hx.stroke(); hx.lineWidth = 1.8; hx.strokeStyle = FRIEND; hx.stroke();
  hx.font = `800 12px ${font}`; hx.textAlign = 'center'; hx.textBaseline = 'alphabetic';
  hx.lineWidth = 3; hx.strokeStyle = halo; hx.fillStyle = FRIEND;
  const name = W.state === 'engage' ? 'FALKE 2 ⚔' : 'FALKE 2';
  hx.strokeText(name, x, y - r - 5); hx.fillText(name, x, y - r - 5);
  hx.font = `700 11px ${font}`; hx.textBaseline = 'top';
  hx.strokeText(lab.s, x, y + r + 4); hx.fillText(lab.s, x, y + r + 4);
}
function drawMini(mx, toMini) {
  if (ctx.game.mode !== 'combat' || !W.alive || !model?.visible) return;
  const [x, y] = toMini(W.pos);
  mx.save(); mx.translate(x, y); mx.rotate(Math.atan2(W.vel.x, -W.vel.z));
  mx.beginPath(); mx.moveTo(0, -6); mx.lineTo(5, 5); mx.lineTo(0, 2.5); mx.lineTo(-5, 5); mx.closePath();
  mx.fillStyle = FRIEND; mx.fill(); mx.lineWidth = 1.2; mx.strokeStyle = ctx.hudStyle?.night || '#0C1527'; mx.stroke();
  mx.restore();
}

// =====================================================================================================================
// Module API
// =====================================================================================================================
export async function init() {
  root = new THREE.Group(); root.name = 'wingman'; ctx.scene.add(root);
  // the player's Eurofighter, low LOD only (the high level is discarded: the wingman is never closer than ~150 m)
  const ef = await import('./eurofighter.js');
  animateJet = ef.animateJet;
  model = ef.buildJet();
  const u = model.userData, lod = u.lod;
  if (lod?.isLOD && lod.levels.length > 1) {
    const hi = lod.levels[0].object, lo = lod.levels[lod.levels.length - 1].object;
    const hiMats = new Set(); hi.traverse(o => { if (o.isMesh) hiMats.add(o.material); });
    u.batches = (u.batches || []).filter(b => !hiMats.has(b.mat));
    hi.traverse(o => { if (o.isMesh) o.geometry?.dispose?.(); });
    model.remove(lod); lod.remove(lo); lo.visible = true; model.add(lo);
    const empty = { slats: [], flaps: [], canards: [], rudder: [], airbrake: [], gears: [], wheels: [], doors: [], bays: [], petals: [], faces: [], strobes: [] };
    u.hi = empty; u.lod = null;
  }
  model.traverse(o => { if (o.isMesh) { o.castShadow = false; } });
  model.name = 'wingman-jet'; model.visible = false; root.add(model);
  fakePlane = { throttle: 0.6, engine: 0.6, gear: false, gearPos: 0, airbrake: 0, aoa: 3, onGround: false, gSpeed: 0, ctl: { pitch: 0, roll: 0, yaw: 0 } };
  // tracers: one instanced mesh
  const trMat = new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(1.0, 0.7, 0.3).multiplyScalar(6), fog: false });
  trMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.35, 0.35, 16), trMat, NTR);
  trMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage); trMesh.frustumCulled = false; trMesh.visible = false; trMesh.name = 'wingman-tracers';
  for (let i = 0; i < NTR; i++) { trMesh.setMatrixAt(i, ZERO_M); tracers.push({ p: new V3(), v: new V3(), q: new THREE.Quaternion(), on: false, age: 0, tof: 0, life: 0, hit: false, tgt: null, dmg: 0 }); }
  root.add(trMesh);
  // missiles
  const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js');
  const fin = k => new THREE.BoxGeometry(0.01, 0.42, 0.32).translate(0, 0.16, 1.3).rotateZ(k * Math.PI / 2 + Math.PI / 4);
  const mGeo = mergeGeometries([new THREE.CylinderGeometry(0.064, 0.064, 2.95, 8).rotateX(Math.PI / 2), new THREE.ConeGeometry(0.064, 0.32, 8).rotateX(-Math.PI / 2).translate(0, 0, -1.63), fin(0), fin(1), fin(2), fin(3)]
    .map(g => g.index ? g.toNonIndexed() : g));
  const mMat = new THREE.MeshStandardMaterial({ color: 0xd8d8d2, roughness: 0.5, metalness: 0.2 });
  const tex = softTexture();
  const flareMat = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color().setRGB(1.0, 0.68, 0.34).multiplyScalar(5), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  for (let i = 0; i < NM; i++) {
    const mesh = new THREE.Mesh(mGeo, mMat); mesh.visible = false; root.add(mesh);
    const flare = new THREE.Sprite(flareMat); flare.visible = false; root.add(flare);
    msls.push({ mesh, flare, pos: new V3(), prev: new V3(), vel: new V3(), off: new V3(), lastEmit: new V3(), on: false, t: 0, sp: 0, tgt: null, willHit: false, passT: 0 });
  }
  buildParticles(tex);
  ctx.wingman = {
    pos: W.pos, vel: W.vel, callsign: CALLSIGN, hit,
    get alive() { return W.alive; }, get hp() { return Math.max(0, W.hp); }, get state() { return W.state; }, get active() { return W.active; },
    get stock() { return W.stock; }, get target() { return W.tgt; }, radius: 9,
  };
  ctx.resetHooks.push(reset);
  ctx.hudHooks.push(drawHud);
  ctx.miniHooks.push(drawMini);
}

const JETCAM = typeof location !== 'undefined' && /jetcam/.test(location.search || '');
export function update(dt, now) {
  void now;
  if (!model) return;
  const g = ctx.game;
  if (g.mode !== 'combat') { if (W.state !== 'off') { hideAll(); W.state = 'off'; } if (pPts?.visible) pPts.visible = false; return; }
  if (g.paused || !(dt > 0)) return;
  W.simT += dt;
  const P = ctx.plane, h = ctx.world.heightAt;
  // waves: refill missiles; a downed wingman comes back with the next wave
  const wave = ctx.combat?.state?.wave || 0;
  const newWave = wave !== W.wave; W.wave = wave;
  if (newWave && W.alive) W.stock = MSL_STOCK;
  const airborne = P.alive && !P.onGround && P.pos.y - h(P.pos.x, P.pos.z) > 40;
  W.airT = airborne ? W.airT + dt : 0;
  if (W.state === 'wait') {
    if (W.airT > 3) spawn(240, L('FALKE 2: LEAD, FALKE 2 — JOINING UP.', 'FALKE 2: LEAD, FALKE 2 — SCHLIESSE AUF.'));
  } else if (W.state === 'down') {
    if (W.active) fallStep(dt);
    W.downT -= dt;
    if ((W.downT <= 0 || newWave) && !W.active && W.airT > 2) spawn(500, L('FALKE 2: REPLACEMENT JET AIRBORNE — JOINING UP.', 'FALKE 2: ERSATZMASCHINE IN DER LUFT — SCHLIESSE AUF.'));
    else if (newWave) W.downT = 0;   // respawn as soon as the player is airborne
  } else if (W.alive) {
    // player respawned far away: the wingman joins up again instead of a long chase across the map
    if (airborne && !W.tgt && W.pos.distanceToSquared(P.pos) > 7000 * 7000) spawn(400, L('FALKE 2: JOINING UP.', 'FALKE 2: SCHLIESSE AUF.'));
    think(dt);
    attitude(W, model.quaternion); model.position.copy(W.pos);
    if (animateJet && !JETCAM) {
      const fp = fakePlane, bank = Math.atan2(-W.upv.dot(_a.crossVectors(W.fdir, _b.set(0, 1, 0)).normalize()), W.upv.y);
      const rr = (bank - W.prevBank) / dt; W.prevBank = bank;
      fp.throttle = clamp(W.thr, 0, 1); fp.engine = W.thr > 1 ? 1 + (W.thr - 1) * 2.5 : Math.max(0.15, W.thr);
      fp.airbrake = clamp(-W.thr, 0, 1); fp.aoa = 2 + W.n * 1.4;
      fp.ctl.pitch = clamp((W.n - 1) / 7, -0.3, 1); fp.ctl.roll = clamp(rr * 0.6, -1, 1); fp.ctl.yaw = 0;
      animateJet(model, fp, dt);
    }
  }
  updateTracers(dt); updateMissiles(dt); updateRadio(dt); flushParticles();
}
