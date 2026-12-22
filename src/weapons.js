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
// All legacy bursts (balloon pops, crash fireballs, missile / drone fallbacks: ctx.fx.explode) share ONE preallocated Points
// ring buffer animated on the GPU: explode() only writes n particles into typed arrays (no geometry / material / Vector3 per
// burst, no program churn) and marks the written range for a partial upload. Each particle's random direction / speed factor
// is drawn in the vertex shader from a hash of (vertex index, burst time), so the CPU loop only copies per-burst constants
// (no per-particle double math: no heap numbers even when explode() is still running in the interpreter).
// Same look as the old one-PointsMaterial-per-burst version: additive soft dots, per-burst colour + size (PointsMaterial size
// attenuation), opacity 1 → 0 over 1.8 s, direction normalize(U−0.5, U−0.3, U−0.5) · speed · (0.3 + U), and the old per-frame
// motion (v.y −= 4.905·dt; v *= 1 − 0.8·dt) in closed form: x(t) = x0 + v0·(1−e^(−kt))/k + (g/k)·(t − (1−e^(−kt))/k).
const EXP_MAX = 8192, EXP_LIFE = 1.8;
const ePos = new Float32Array(EXP_MAX * 3), eDat = new Float32Array(EXP_MAX * 3), eCol = new Float32Array(EXP_MAX * 3);
for (let i = 0; i < EXP_MAX; i++) eDat[3 * i] = -1e6;
const eAttrs = [new THREE.BufferAttribute(ePos, 3), new THREE.BufferAttribute(eDat, 3), new THREE.BufferAttribute(eCol, 3)];
for (const at of eAttrs) at.setUsage(THREE.DynamicDrawUsage);
const eGeo = new THREE.BufferGeometry();
eGeo.setAttribute('position', eAttrs[0]); eGeo.setAttribute('aDat', eAttrs[1]); eGeo.setAttribute('aCol', eAttrs[2]);
const eUni = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTime: { value: 0 }, uScale: { value: 400 }, map: { value: null } }]);
eUni.map.value = dotTex;
const eMat = new THREE.ShaderMaterial({
  uniforms: eUni, fog: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  vertexShader: /* glsl */`
    attribute vec3 aDat; attribute vec3 aCol;   // aDat: burst time, size, speed
    uniform float uTime, uScale;
    varying vec4 vC;
    #include <common>
    #include <fog_pars_vertex>
    #include <logdepthbuf_pars_vertex>
    uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
    float urnd(inout uint s) { s = pcg(s); return float(s >> 8u) * (1.0 / 16777216.0); }
    void main() {
      float age = uTime - aDat.x;
      if (age < 0.0 || age >= ${EXP_LIFE.toFixed(1)}) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
      uint sd = pcg(uint(gl_VertexID) ^ pcg(floatBitsToUint(aDat.x)));
      vec3 d = vec3(urnd(sd) - 0.5, urnd(sd) - 0.3, urnd(sd) - 0.5);
      float dl = length(d);
      vec3 v0 = (dl > 0.0 ? d / dl : vec3(0.0, 1.0, 0.0)) * aDat.z * (0.3 + urnd(sd));
      const float K = 0.8, G = -4.905;
      float e = (1.0 - exp(-K * age)) / K;
      vec3 p = position + v0 * e; p.y += G / K * (age - e);
      vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = aDat.y * uScale / -mvPosition.z;
      vC = vec4(aCol, max(0.0, 1.0 - age / ${EXP_LIFE.toFixed(1)}));
      #include <logdepthbuf_vertex>
      #include <fog_vertex>
    }`,
  fragmentShader: /* glsl */`
    uniform sampler2D map;
    varying vec4 vC;
    #include <common>
    #include <fog_pars_fragment>
    #include <logdepthbuf_pars_fragment>
    void main() {
      #include <logdepthbuf_fragment>
      gl_FragColor = vC * texture2D(map, vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y));
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      #include <fog_fragment>
    }`,
});
const ePts = new THREE.Points(eGeo, eMat);
ePts.frustumCulled = false; ePts.visible = false; ePts.name = 'fx-explode';
const _eSize = new THREE.Vector2(), _eCol = new THREE.Color();
ePts.onBeforeRender = r => { eUni.uScale.value = r.getPixelRatio() * (ctx.perf?.renderScale ?? 1) * r.getSize(_eSize).y * 0.5; };   // = PointsMaterial size attenuation
const eColors = new Map();   // hex -> linear rgb (Color.set converts sRGB -> linear, as PointsMaterial.color did)
let eHead = 0;
const eClk = { t: 0, until: -1 };   // object fields hold doubles in place (a module-level `let` double is re-boxed on every write)
const eRanges = eAttrs.map(() => [{ start: 0, count: 0 }, { start: 0, count: 0 }]);   // reused update-range records
function markRange(start, count) {   // partial upload; extends the last pending range when contiguous
  for (let a = 0; a < eAttrs.length; a++) {
    const at = eAttrs[a], n = at.itemSize, R = at.updateRanges, last = R[R.length - 1];
    if (last && last.start + last.count === start * n) last.count += count * n;
    else if (R.length < 2) { const r = eRanges[a][R.length]; r.start = start * n; r.count = count * n; R.push(r); }
    else { R.length = 0; const r = eRanges[a][0]; r.start = 0; r.count = EXP_MAX * n; R.push(r); }   // 3+ pieces in one frame: whole buffer
    at.needsUpdate = true;
  }
}
export function explode(p, n, size, color, speed) {
  n = Math.min(n | 0, EXP_MAX); if (n <= 0) return;
  let c = eColors.get(color);
  if (c === undefined) { _eCol.set(color); c = [_eCol.r, _eCol.g, _eCol.b]; if (eColors.size < 256) eColors.set(color, c); }
  const r = c[0], g = c[1], b = c[2], x = p.x, y = p.y, z = p.z, t = eClk.t, start = eHead;
  for (let i = 0; i < n; i++) {
    const k = 3 * eHead; eHead = eHead + 1 === EXP_MAX ? 0 : eHead + 1;
    ePos[k] = x; ePos[k + 1] = y; ePos[k + 2] = z;
    eDat[k] = t; eDat[k + 1] = size; eDat[k + 2] = speed;
    eCol[k] = r; eCol[k + 1] = g; eCol[k + 2] = b;
  }
  if (start + n <= EXP_MAX) markRange(start, n); else { markRange(start, EXP_MAX - start); markRange(0, n - (EXP_MAX - start)); }
  eClk.until = t + EXP_LIFE; ePts.visible = true;
  if (!ePts.parent) ctx.scene.add(ePts);
}
ctx.fx.explode = explode;
function updateExplosions(dt) {
  eClk.t += dt; eUni.uTime.value = eClk.t;
  if (ePts.visible && eClk.t > eClk.until) ePts.visible = false;
}

// ---- balloons (targets in free-flight mode). Other modules can read `targets`.
export const balloons = [];
const balloonGroup = new THREE.Group();
// geometry and materials are shared by all balloons and kept for the next game (30 new ones per start piled up on the GPU)
const BALLOON_COL = [0xe8322b, 0xf2c12e, 0x2fa3e8, 0x3fcf5a, 0xe85ad0, 0xff8a1c];
let balloonKit = null;
const kit = () => (balloonKit ??= {
  ball: new THREE.SphereGeometry(11, 20, 14), basket: new THREE.BoxGeometry(3, 2.5, 3), wood: new THREE.MeshStandardMaterial({ color: 0x7a5530 }),
  skin: BALLOON_COL.map(color => new THREE.MeshStandardMaterial({ color, roughness: 0.5 })),
});
function spawnBalloons() {
  balloonGroup.clear(); balloons.length = 0;
  const { world } = ctx;
  const towns = world.places.filter(p => p.cls !== 'peak');
  const K = kit(), colors = BALLOON_COL;
  for (let n = 0; n < 30; n++) {
    const t = towns[n % towns.length];
    const p = t.p.clone().add(new THREE.Vector3((Math.random() - 0.5) * 3000, 0, (Math.random() - 0.5) * 3000));
    p.y = world.heightAt(p.x, p.z) + 120 + Math.random() * 380;
    const g = new THREE.Group();
    const ball = new THREE.Mesh(K.ball, K.skin[n % colors.length]);
    ball.scale.y = 1.2; g.add(ball);
    const bk = new THREE.Mesh(K.basket, K.wood); bk.position.y = -19; g.add(bk);
    g.position.copy(p); balloonGroup.add(g);
    const bl = { g, base: p.clone(), phase: Math.random() * 6, alive: true, color: colors[n % colors.length] };
    bl.target = { pos: g.position, vel: new THREE.Vector3(), radius: 14, alive: true, kind: 'balloon', hit: src => popBalloon(bl, src) };
    balloons.push(bl); ctx.targets.push(bl.target);
  }
}
export function popBalloon(bl, src = 'gun') {
  if (!bl.alive) return;
  bl.alive = false; bl.target.alive = false; bl.g.visible = false;
  ctx.emit('kill', { what: 'balloon', by: src });
  explode(bl.g.position, 70, 14, bl.color, 60);
  if (ctx.audio.at) ctx.audio.at(bl.g.position, 'pop'); else ctx.audio.burst(0.5, 900, 'lowpass', 0.8);
  ctx.audio.tone(700, 1200, 0.15, 0.12);
  const game = ctx.game; game.score++;
  if (game.score === balloons.length) { game.done = true; ctx.showMsg(`🎈 All balloons popped!<br><span style="font-size:22px">Time ${ctx.fmt(game.t)}</span>`, 6); ctx.emit('modeEnd', { mode: 'free', result: { balloons: game.score, time: game.t } }); }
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
  const tg = lk?.locked && lk.tgt?.alive ? lk.tgt : null, ots = !!m.otsReady?.();   // OTS: that missile flies at the bandit behind
  salvo.first = m.fire() && !ots ? tg : null;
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
  ctx.scene.add(ePts);   // hidden until the first burst (main.js precompile makes hidden objects visible: program ready at boot)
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
const levelAt = (x, z) => { const wat = ctx.water; return wat?.ready && wat.isWater(x, z) ? wat.levelAt(x, z) : -Infinity; };
// round vs water (water.js), terrain and roofs along the segment flown in this step → 'water' | 'ground' | 'roof' | null, hitP = where
function surfaceHit(p, prev) {
  const world = ctx.world, g = world.heightAt(p.x, p.z), lvl = levelAt(p.x, p.z);
  if (p.y >= Math.max(g, lvl)) { if (!(ctx.buildingHit && p.y - g < 70 && ctx.buildingHit(p))) return null; hitP.copy(p); return 'roof'; }
  // back up to the surface crossing (a round moves 20-40 m per step): halve the segment
  let lo = 0, hi = 1;
  for (let i = 0; i < 6; i++) { const f = (lo + hi) / 2; hitP.lerpVectors(prev, p, f); if (hitP.y < Math.max(world.heightAt(hitP.x, hitP.z), levelAt(hitP.x, hitP.z))) hi = f; else lo = f; }
  hitP.lerpVectors(prev, p, hi); hitP.y = Math.max(world.heightAt(hitP.x, hitP.z), levelAt(hitP.x, hitP.z));
  return lvl >= g ? 'water' : 'ground';
}
function surfaceFx(surface) {
  if (ctx.fx.impact) ctx.fx.impact(hitP, surface);
  else explode(hitP, 8, 8, surface === 'water' ? 0xffffff : 0xc8b89a, 15);
  if (surface !== 'water') ctx.audio.at?.(hitP, 'impact', 0.4);
}
export function updateWeapons(dt, now) {
  const { plane, game } = ctx;
  updateExplosions(dt);
  for (const b of balloons) if (b.alive) { b.g.position.y = b.base.y + Math.sin(now * 0.8 + b.phase) * 6; b.g.rotation.y += dt * 0.2; }
  if (game.paused) return;
  if (!plane.alive && salvo.holding) salvoReset();
  updateSalvo(dt);
  updateLead(plane);
  // below 30 fps in shorter steps: the rate of fire stays, and the rounds do not jump over what they should hit
  const n = Math.max(1, Math.ceil(dt / 0.034));
  for (let i = 0; i < n; i++) gunStep(dt / n);
}
function gunStep(dt) {
  const { plane, input } = ctx;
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
      ctx.emit('gunFire');
    }
  }
  for (const b of bullets) {
    if (b.life <= 0) continue;
    b.life -= dt;
    segP.copy(b.m.position);
    b.m.position.addScaledVector(b.v, dt);
    if (b.life <= 0) { b.m.visible = false; continue; }
    const surface = surfaceHit(b.m.position, segP);
    d.copy(b.m.position).sub(segP); let len = d.length(); d.divideScalar(len);
    if (surface) len = Math.min(len, segP.distanceTo(hitP));   // a target in front of the ground comes first, one behind it is covered
    for (const tg of ctx.targets) {
      if (!tg.alive) continue;
      const c = tg.pos, t = THREE.MathUtils.clamp(tmp.copy(c).sub(segP).dot(d), 0, len);
      if (tmp.copy(segP).addScaledVector(d, t).distanceTo(c) < tg.radius + 4) { const was = tg.alive; tg.hit('gun'); ctx.emit('gunHit', { what: tg.kind, kill: was && !tg.alive }); ctx.audio.at?.(tg.pos, 'impact'); b.life = 0; b.m.visible = false; break; }
    }
    if (surface && b.life > 0) { surfaceFx(surface); b.life = 0; b.m.visible = false; }
  }
}
// pure-logic entry points for the unit tests (tests/unit/combat.test.mjs)
export const _test = { salvoPress, salvoRelease, updateSalvo, updateLead, salvoReset, bullets };
