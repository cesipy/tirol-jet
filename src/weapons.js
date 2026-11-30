// Cannon, balloon targets, explosions; weapon control: missile salvo lock, gun lead solution, cannon impact surfaces.
//
// ctx.salvo   (X / Enter: the press fires one missile at once, as before; keep holding > HOLD_T = salvo lock)
//   { holding, active, first, targets: [{ tg, t, fired }] (slot i = HUD number i + 1), lockT (progress to the next slot), max }
//   Slot 1 is the target the press-missile is already flying at (fired = true). While held the seeker sweeps the 30° cone
//   and adds the target closest to the nose every SLOT_T s (up to 4 slots, never more than missiles available); a target that
//   leaves the 35° keep cone, dies or is hidden by terrain drops out. Releasing ripples one missile at every slot not yet
//   fired, SALVO_GAP s apart (missiles.js fire(tg, force)). Needs missiles.js (ctx.missiles).
// ctx.gunLead { valid, tg, aim: Vector3 (world point 700 m out along the firing solution, same distance as the gun cross),
//   dist, tof, err (angle gun cross → solution, rad), hitR (target angular radius, rad), shoot }
//   Rounds leave at fwd·BULLET_V + plane velocity and fly straight (no gravity), so the solution is exact: aim the boresight
//   along R + (Vt − V)·tof with tof = |R + (Vt − V)·tof| / BULLET_V (solved exactly as a quadratic). Target: the missile lock if it is
//   within GUN_RANGE, else the target in range closest to the nose (≤ 25° off).
// ctx.fx.impact(pos, surface) (effects.js) is called where a round hits terrain ('ground'), water ('water') or a roof ('roof').
import { ctx, THREE } from './ctx.js';

// ---- explosions / particles
const dotTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32); g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
})();
const explosions = [];
export function explode(p, n, size, color, speed) {
  const pos = new Float32Array(n * 3), vel = [];
  for (let i = 0; i < n; i++) {
    pos[3 * i] = p.x; pos[3 * i + 1] = p.y; pos[3 * i + 2] = p.z;
    vel.push(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(speed * (0.3 + Math.random())));
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({ size, map: dotTex, color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const pts = new THREE.Points(g, m); ctx.scene.add(pts);
  explosions.push({ pts, vel, life: 0, max: 1.8 });
}
ctx.fx.explode = explode;
function updateExplosions(dt) {
  for (let e = explosions.length - 1; e >= 0; e--) {
    const ex = explosions[e]; ex.life += dt;
    const a = ex.pts.geometry.attributes.position;
    for (let i = 0; i < ex.vel.length; i++) {
      ex.vel[i].y -= 9.81 * dt * 0.5; ex.vel[i].multiplyScalar(1 - dt * 0.8);
      a.array[3 * i] += ex.vel[i].x * dt; a.array[3 * i + 1] += ex.vel[i].y * dt; a.array[3 * i + 2] += ex.vel[i].z * dt;
    }
    a.needsUpdate = true;
    ex.pts.material.opacity = Math.max(0, 1 - ex.life / ex.max);
    if (ex.life > ex.max) { ctx.scene.remove(ex.pts); ex.pts.geometry.dispose(); ex.pts.material.dispose(); explosions.splice(e, 1); }
  }
}

// ---- balloons (targets in free-flight mode). Other modules can read `targets`.
export const balloons = [];
const balloonGroup = new THREE.Group();
function spawnBalloons() {
  balloonGroup.clear(); balloons.length = 0;
  const { world } = ctx;
  const towns = world.places.filter(p => p.cls !== 'peak');
  const colors = [0xe8322b, 0xf2c12e, 0x2fa3e8, 0x3fcf5a, 0xe85ad0, 0xff8a1c];
  for (let n = 0; n < 30; n++) {
    const t = towns[n % towns.length];
    const p = t.p.clone().add(new THREE.Vector3((Math.random() - 0.5) * 3000, 0, (Math.random() - 0.5) * 3000));
    p.y = world.heightAt(p.x, p.z) + 120 + Math.random() * 380;
    const g = new THREE.Group();
    const ball = new THREE.Mesh(new THREE.SphereGeometry(11, 20, 14), new THREE.MeshStandardMaterial({ color: colors[n % colors.length], roughness: 0.5 }));
    ball.scale.y = 1.2; g.add(ball);
    const bk = new THREE.Mesh(new THREE.BoxGeometry(3, 2.5, 3), new THREE.MeshStandardMaterial({ color: 0x7a5530 })); bk.position.y = -19; g.add(bk);
    g.position.copy(p); balloonGroup.add(g);
    const bl = { g, base: p.clone(), phase: Math.random() * 6, alive: true, color: colors[n % colors.length] };
    bl.target = { pos: g.position, vel: new THREE.Vector3(), radius: 14, alive: true, kind: 'balloon', hit: () => popBalloon(bl) };
    balloons.push(bl); ctx.targets.push(bl.target);
  }
}
export function popBalloon(bl) {
  if (!bl.alive) return;
  bl.alive = false; bl.target.alive = false; bl.g.visible = false;
  explode(bl.g.position, 70, 14, bl.color, 60);
  if (ctx.audio.at) ctx.audio.at(bl.g.position, 'pop'); else ctx.audio.burst(0.5, 900, 'lowpass', 0.8);
  ctx.audio.tone(700, 1200, 0.15, 0.12);
  const game = ctx.game; game.score++;
  if (game.score === balloons.length) { game.done = true; ctx.showMsg(`🎈 All balloons popped!<br><span style="font-size:22px">Time ${ctx.fmt(game.t)}</span>`, 6); }
  else ctx.showMsg(`🎈 ${game.score} / ${balloons.length}`, 1);
}

// ---- cannon
const BULLET_V = 950, GUN_RANGE = 1200, LEAD_COS = Math.cos(25 * 3.14159265 / 180);
const bulletGeo = new THREE.BoxGeometry(0.35, 0.35, 14);
const bulletMat = new THREE.MeshBasicMaterial({ color: 0xffe066, fog: false });
const bullets = [];
let fireCd = 0, gunSide = 1;

// ---- missile salvo lock
const HOLD_T = 0.3, SLOT_T = 0.35, SALVO_MAX = 4, SALVO_GAP = 0.15;
const FIRE_KEYS = ['KeyX', 'Enter', 'NumpadEnter'];
export const salvo = { holding: false, active: false, holdT: 0, lockT: 0, first: null, targets: [], queue: [], gapT: 0, max: SALVO_MAX };
function salvoReset() { salvo.holding = salvo.active = false; salvo.holdT = salvo.lockT = 0; salvo.first = null; salvo.targets.length = 0; salvo.queue.length = 0; }
const salvoOk = () => { const g = ctx.game, m = ctx.missiles; return !!(m && g.mode && !g.paused && m.canUse()); };
function salvoPress(code, e) {
  if (!FIRE_KEYS.includes(code) || !ctx.missiles) return;
  const g = ctx.game; if (!g.mode || g.paused) return;
  e?.preventDefault?.();
  if (salvo.holding) return;
  salvo.holding = true; salvo.active = false; salvo.holdT = 0; salvo.lockT = 0; salvo.targets.length = 0;
  // fire right away (no wait for the release); remember what that missile homes on: it becomes salvo slot 1
  const m = ctx.missiles, lk = m.lock;
  const tg = lk?.locked && lk.tgt?.alive ? lk.tgt : null;
  salvo.first = m.fire() ? tg : null;
}
function salvoRelease(code) {
  if (!FIRE_KEYS.includes(code) || !salvo.holding) return;
  if (FIRE_KEYS.some(k => k !== code && ctx.input.keys[k])) return;   // another fire key is still down
  const was = salvo.active, list = salvo.targets.filter(s => !s.fired).map(s => s.tg);
  salvo.holding = salvo.active = false; salvo.targets.length = 0; salvo.lockT = 0; salvo.first = null;
  const g = ctx.game; if (!ctx.missiles || !g.mode || g.paused) return;
  if (!was || !list.length) return;   // a tap: its missile already left on the press
  salvo.queue.push(...list); salvo.gapT = SALVO_GAP;
}
function updateSalvo(dt) {
  const m = ctx.missiles;
  // ripple launch
  if (salvo.queue.length) {
    if (!salvoOk()) salvo.queue.length = 0;
    else if ((salvo.gapT -= dt) <= 0) { const tg = salvo.queue.shift(); if (tg.alive) m.fire(tg, true); salvo.gapT = SALVO_GAP; }
  }
  if (!salvo.holding) return;
  if (!salvoOk()) { salvo.active = false; salvo.targets.length = 0; return; }
  salvo.holdT += dt;
  if (salvo.holdT < HOLD_T) return;
  if (!salvo.active) {
    salvo.active = true; salvo.lockT = 0; ctx.audio.tone(600, 900, 0.08, 0.05, 'square');
    if (salvo.first?.alive) salvo.targets.push({ tg: salvo.first, t: 1, fired: true });   // slot 1: already engaged by the press-missile
  }
  // keep: alive, inside the keep cone, line of sight (missiles.js inKeep)
  for (let i = salvo.targets.length - 1; i >= 0; i--) {
    const s = salvo.targets[i]; s.t += dt;
    if (!s.tg.alive || (!s.fired && !m.inKeep(s.tg))) { salvo.targets.splice(i, 1); ctx.audio.tone(500, 300, 0.08, 0.04, 'square'); }
  }
  let nFired = 0; for (const s of salvo.targets) if (s.fired) nFired++;
  const cap = Math.min(SALVO_MAX, m.stock + nFired);
  if (salvo.targets.length >= cap) { salvo.lockT = 0; return; }
  // next slot: current missile lock first, then the target in the seeker cone closest to the nose
  let best = null;
  const primary = m.lock?.tgt;
  if (primary && primary.alive && primary.kind !== 'flare' && !salvo.targets.some(s => s.tg === primary) && m.inCone(primary)) best = primary;
  else for (const tg of m.inView()) if (tg.alive && tg.kind !== 'flare' && !salvo.targets.some(s => s.tg === tg) && m.inCone(tg)) { best = tg; break; }   // inView: nose-first order
  if (!best) { salvo.lockT = Math.max(0, salvo.lockT - dt / SLOT_T); return; }
  salvo.lockT += dt / SLOT_T;
  if (salvo.lockT >= 1) {
    salvo.lockT = 0; salvo.targets.push({ tg: best, t: 0, fired: false });
    const k = salvo.targets.length;
    ctx.audio.tone(900 + 160 * k, 900 + 160 * k, 0.07, 0.06, 'square');
  }
}

// ---- gun lead (LCOS-style) solution, exact for the straight-flying rounds
export const gunLead = { valid: false, tg: null, aim: new THREE.Vector3(), dist: 0, tof: 0, err: 0, hitR: 0, shoot: false };
const _R = new THREE.Vector3(), _Vr = new THREE.Vector3(), _L = new THREE.Vector3();
function leadTarget(plane) {
  const lk = ctx.missiles?.lock?.tgt;
  if (lk && lk.alive && lk.pos.distanceTo(plane.pos) < GUN_RANGE) return lk;
  let best = null, bc = LEAD_COS;
  for (const tg of ctx.targets) {
    if (!tg.alive || tg.kind === 'flare') continue;
    _R.copy(tg.pos).sub(plane.pos); const d = _R.length();
    if (d > GUN_RANGE || d < 30) continue;
    const c = _R.dot(plane.fwd) / d;
    if (c > bc) { bc = c; best = tg; }
  }
  return best;
}
function updateLead(plane) {
  gunLead.valid = false; gunLead.shoot = false; gunLead.tg = null;
  if (!plane.alive || plane.onGround || plane.doomed) return;
  const tg = leadTarget(plane); if (!tg) return;
  _R.copy(tg.pos).sub(plane.pos);
  _Vr.copy(tg.vel || _L.set(0, 0, 0)).sub(plane.vel);
  // |R + Vr·t| = BULLET_V·t  →  (Vr² − Vb²) t² + 2 (R·Vr) t + R² = 0, smallest positive root (Vr ≪ Vb: always one)
  const a = _Vr.lengthSq() - BULLET_V * BULLET_V, b = 2 * _R.dot(_Vr), c = _R.lengthSq(), disc = b * b - 4 * a * c;
  if (disc < 0 || a >= 0) return;
  const tof = (-b - Math.sqrt(disc)) / (2 * a);   // a < 0: this is the positive root
  if (!(tof > 0)) return;
  _L.copy(_R).addScaledVector(_Vr, tof);
  const D = _L.length(); if (D < 1) return;
  _L.divideScalar(D);
  if (_L.dot(plane.fwd) < 0.5) return;   // solution more than 60° off the nose: nothing useful to show
  gunLead.valid = true; gunLead.tg = tg; gunLead.tof = tof; gunLead.dist = _R.length();
  gunLead.aim.copy(plane.pos).addScaledVector(_L, 700);
  gunLead.err = Math.acos(THREE.MathUtils.clamp(_L.dot(plane.fwd), -1, 1));
  gunLead.hitR = Math.atan((tg.radius || 5) / D);
  gunLead.shoot = gunLead.err < gunLead.hitR + 0.004;
}

export function initWeapons() {
  ctx.scene.add(balloonGroup);
  ctx.salvo = salvo; ctx.gunLead = gunLead;
  ctx.input.onPress(salvoPress);
  ctx.input.onRelease?.(salvoRelease);
  ctx.resetHooks.push(salvoReset);
  for (let i = 0; i < 90; i++) { const m = new THREE.Mesh(bulletGeo, bulletMat); m.visible = false; ctx.scene.add(m); bullets.push({ m, v: new THREE.Vector3(), life: 0 }); }
  ctx.resetHooks.push(mode => {
    balloonGroup.visible = mode === 'free';
    ctx.game.score = 0;
    for (let i = ctx.targets.length - 1; i >= 0; i--) if (ctx.targets[i].kind === 'balloon') ctx.targets.splice(i, 1);
    if (mode === 'free') spawnBalloons(); else { balloonGroup.clear(); balloons.length = 0; }
  });
  ctx.miniHooks.push((mx, toMini) => {
    if (ctx.game.mode !== 'free') return;
    mx.fillStyle = '#ff5a5a';
    for (const b of balloons) if (b.alive) { const [a, c] = toMini(b.g.position); mx.beginPath(); mx.arc(a, c, 2.5, 0, 7); mx.fill(); }
  });
}

const segP = new THREE.Vector3(), d = new THREE.Vector3(), tmp = new THREE.Vector3(), hitP = new THREE.Vector3();
// round vs water (water.js), terrain and roofs along the segment flown this frame; spawns the impact effect. → hit?
function surfaceHit(p, prev) {
  const world = ctx.world, wat = ctx.water;
  const g = world.heightAt(p.x, p.z);
  const wet = wat?.ready && wat.isWater(p.x, p.z), lvl = wet ? wat.levelAt(p.x, p.z) : -Infinity;
  const floor = Math.max(g, lvl);
  let surface = null;
  if (p.y < floor) surface = lvl >= g ? 'water' : 'ground';
  else if (ctx.buildingHit && p.y - g < 70 && ctx.buildingHit(p)) surface = 'roof';
  if (!surface) return false;
  // back up to the surface crossing (the round moves ~16 m per frame)
  if (surface === 'roof') hitP.copy(p);
  else { const h0 = prev.y - floor, h1 = p.y - floor, f = h0 > 0 ? h0 / (h0 - h1) : 0; hitP.lerpVectors(prev, p, f); hitP.y = floor; }
  if (ctx.fx.impact) ctx.fx.impact(hitP, surface);
  else explode(hitP, 8, 8, surface === 'water' ? 0xffffff : 0xc8b89a, 15);
  if (surface !== 'water') ctx.audio.at?.(hitP, 'impact', 0.4);
  return true;
}
export function updateWeapons(dt, now) {
  const { plane, game, world, input } = ctx;
  updateExplosions(dt);
  for (const b of balloons) if (b.alive) { b.g.position.y = b.base.y + Math.sin(now * 0.8 + b.phase) * 6; b.g.rotation.y += dt * 0.2; }
  if (game.paused) return;
  if (!plane.alive && salvo.holding) salvoReset();
  updateSalvo(dt);
  updateLead(plane);
  fireCd -= dt;
  if (plane.alive && !plane.doomed && input.key('Space') && fireCd <= 0) {
    fireCd = 0.06; gunSide = -gunSide;
    const b = bullets.find(b => b.life <= 0);
    if (b) {
      b.life = 2.2;
      b.m.position.copy(plane.pos).addScaledVector(plane.right, gunSide * 1.4).addScaledVector(plane.fwd, 4);
      b.m.quaternion.copy(plane.q);
      b.v.copy(plane.fwd).multiplyScalar(BULLET_V).add(plane.vel);
      b.m.visible = true;
      ctx.audio.burst(0.07, 1500, 'bandpass', 0.35);
    }
  }
  for (const b of bullets) {
    if (b.life <= 0) continue;
    b.life -= dt;
    segP.copy(b.m.position);
    b.m.position.addScaledVector(b.v, dt);
    if (b.life <= 0) { b.m.visible = false; continue; }
    if (surfaceHit(b.m.position, segP)) { b.life = 0; b.m.visible = false; continue; }
    d.copy(b.m.position).sub(segP); const len = d.length(); d.divideScalar(len);
    for (const tg of ctx.targets) {
      if (!tg.alive) continue;
      const c = tg.pos, t = THREE.MathUtils.clamp(tmp.copy(c).sub(segP).dot(d), 0, len);
      if (tmp.copy(segP).addScaledVector(d, t).distanceTo(c) < tg.radius + 4) { tg.hit('gun'); ctx.audio.at?.(tg.pos, 'impact'); b.life = 0; b.m.visible = false; break; }
    }
  }
}
// pure-logic entry points for the unit tests (tests/unit/combat.test.mjs)
export const _test = { salvoPress, salvoRelease, updateSalvo, updateLead, salvoReset };
