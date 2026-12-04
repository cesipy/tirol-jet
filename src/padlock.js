// Padlock / look-back view: lets the pilot SEE a bandit behind or beside the jet.
//
// Keys (hold): 3 = padlock - the view turns to the most relevant air threat: the bandit on the six (ctx.missiles.rear.tgt)
//   → the locked target (ctx.missiles.lock.tgt) → the nearest hostile air target ≤ 8 km; with no target it is a look back.
//   4 = look back over the shoulder (left; over the right shoulder when the head is already turned right).
//   While either key is held, dragging with the mouse / trackpad (button pressed) shifts the view further.
// Cockpit: the camera stays at the pilot's eye and only the head turns, within what a pilot can do: yaw ±160°, pitch
//   −30…+90°, ≤ 200°/s, with a little lag; a target outside those limits leaves the head at the limit ("LIMIT").
//   Looking more than ~70° off the nose moves the eye back to the pilot's head and shows the jet model,
//   so canopy, wings and fins frame the view backwards.
// Chase: the camera orbits the jet on the line target → jet (jet in the foreground, bandit beyond it), "target lock camera".
// Hook: flight.js updateCamera() calls ctx.padlock.apply(camera, dt, snap) after it has placed the normal camera, so every
//   module (frustum, LOD, photostream, shadows) sees the final camera. Photo mode / kill cam / ejection / crash cameras
//   are untouched (photo mode does not call updateCamera; the kill cam and ejection cameras run later in the frame).
// ctx.padlock = { mode: 'off'|'padlock'|'back', tgt, yaw, pitch (head, rad, cockpit), limited, active, apply(), state }
import { ctx, THREE } from './ctx.js';

const V3 = THREE.Vector3, D = Math.PI / 180;
const KEY_PAD = 'Digit3', KEY_BACK = 'Digit4';
const YAW_MAX = 160 * D, PITCH_MIN = -30 * D, PITCH_MAX = 90 * D;   // pilot head limits (harness, seat, neck)
const HEAD_RATE = 200 * D, HEAD_LAG = 0.07;                        // head turn rate, reaction lag (s)
const CHASE_RATE = 260 * D, CHASE_R = 34, CHASE_UP = 6;            // chase orbit: swing rate, distance, height above the jet line
const RANGE = 8000, KEEP = 10000;                                  // pick ≤ 8 km, keep ≤ 10 km
const AIR = { drone: true, fighter: true, ace: true, bomber: true, heli: true };
const BACK_YAW = 155 * D, BACK_PITCH = 12 * D;                     // "look back" glance
const SHOW_JET_YAW = 70 * D;                                       // cockpit: show the jet model when looking this far back

const S = {
  mode: 'off', tgt: null, yaw: 0, pitch: 0, fy: 0, fp: 0, limited: false, active: false,
  dragY: 0, dragP: 0, dragging: false, side: 1,
  cd: new V3(0, 0, -1), k: 0, chaseInit: false, jetShown: false,
};
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _up = new V3(), _m = new THREE.Matrix4();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _qi = new THREE.Quaternion(), _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _np = new V3(), _nq = new THREE.Quaternion();
const UP = new V3(0, 1, 0);
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

function allowed() {
  const g = ctx.game, p = ctx.plane;
  return !!(g.mode && !g.paused && p.alive && !ctx.photo?.active && ctx.eject?.phase !== 'ejected');
}
const ok = t => t && t.alive && t.pos && t.kind !== 'player' && t.kind !== 'flare' && t.kind !== 'chaff';
// rear bandit → locked target → nearest hostile air target ≤ 8 km
function pickTarget() {
  const m = ctx.missiles, p = ctx.plane.pos;
  if (ok(m?.rear?.tgt)) return m.rear.tgt;
  if (ok(m?.lock?.tgt) && m.lock.tgt.pos.distanceTo(p) < KEEP) return m.lock.tgt;
  let best = null, bd = RANGE;
  for (const t of ctx.targets || []) {
    if (!ok(t) || !AIR[t.kind]) continue;
    const d = t.pos.distanceTo(p); if (d < bd) { bd = d; best = t; }
  }
  return best;
}

// desired head yaw / pitch (rad, jet frame) → filtered, then rate-limited head motion
function headStep(dt, wantY, wantP) {
  const a = 1 - Math.exp(-dt / HEAD_LAG);
  S.fy += (wantY - S.fy) * a; S.fp += (wantP - S.fp) * a;
  const ey = S.fy - S.yaw, ep = S.fp - S.pitch, L = Math.hypot(ey, ep);
  if (L < 1e-5) { S.yaw = S.fy; S.pitch = S.fp; return; }
  const step = Math.min(L, HEAD_RATE * dt, L * (1 - Math.exp(-dt * 14)) + 4 * D * dt);
  S.yaw += ey / L * step; S.pitch += ep / L * step;
}

function update(dt, snap) {
  const p = ctx.plane, key = ctx.input.key;
  const on = allowed();
  const padKey = on && key(KEY_PAD), backKey = on && key(KEY_BACK);
  if (padKey) {
    if (!ok(S.tgt) || S.tgt.pos.distanceTo(p.pos) > KEEP) S.tgt = pickTarget();
    else if (S.tgt !== ctx.missiles?.rear?.tgt && ok(ctx.missiles?.rear?.tgt)) S.tgt = ctx.missiles.rear.tgt;   // a bandit on the six wins
  } else S.tgt = null;
  const prev = S.mode;
  S.mode = padKey && S.tgt ? 'padlock' : (padKey || backKey) ? 'back' : 'off';
  S.active = S.mode !== 'off';
  if (!S.active) { S.dragY = 0; S.dragP = 0; }
  if (S.mode === 'back' && prev !== 'back') S.side = Math.abs(S.yaw) > 20 * D ? Math.sign(S.yaw) : 1;   // glance over the left shoulder unless already turned right
  if (snap) { S.yaw = S.pitch = S.fy = S.fp = 0; S.chaseInit = false; S.k = 0; }   // respawn / reset: head straight ahead
  if (ctx.game.paused) dt = 0;
  // desired direction in the jet frame (also used by the chase orbit)
  let wy = 0, wp = 0; S.limited = false;
  if (S.mode === 'padlock') {
    _a.copy(S.tgt.pos).sub(p.pos).applyQuaternion(_qi.copy(p.q).invert());
    wy = Math.atan2(-_a.x, -_a.z); wp = Math.atan2(_a.y, Math.hypot(_a.x, _a.z));
  } else if (S.mode === 'back') {
    wy = S.side * BACK_YAW; wp = BACK_PITCH;
  }
  if (S.active) { wy = wrap(wy + S.dragY); wp += S.dragP; }
  S.wantY = wy; S.wantP = wp;
  // head limits: beyond ±160° stay on the side the head is already turned to
  let hy = wy;
  if (Math.abs(hy) > YAW_MAX) { const side = Math.abs(S.yaw) > 60 * D ? Math.sign(S.yaw) : Math.sign(hy) || 1; hy = side * YAW_MAX; S.limited = S.mode === 'padlock'; }
  const hp = clamp(wp, PITCH_MIN, PITCH_MAX); if (hp !== wp && S.mode === 'padlock') S.limited = true;
  headStep(dt, hy, hp);
}

// cockpit: insert the head rotation between the jet attitude and the shake: cam = q · head · (q⁻¹ · cam)
function applyCockpit(cam) {
  const p = ctx.plane;
  if (Math.abs(S.yaw) < 1e-4 && Math.abs(S.pitch) < 1e-4) return;
  _e.set(S.pitch, S.yaw, 0, 'YXZ'); _q.setFromEuler(_e);
  _q2.copy(_qi.copy(p.q).invert()).multiply(cam.quaternion);          // shake (jet frame)
  cam.quaternion.copy(p.q).multiply(_q).multiply(_q2);
  // the forward eye point (flight.js cockpitEye) sits ~0.6 m ahead of the pilot model's helmet; turning round, the eye moves
  // back to the real head and leans out to the side it looks to (helmet / headrest are then inside the 0.5 m near plane)
  const ay = Math.abs(S.yaw), w = smooth(40 * D, 110 * D, ay), side = Math.sign(S.yaw);
  _a.set(side * 0.13 * w, -0.1 * w + 0.05 * Math.max(0, Math.sin(S.pitch)), 0.64 * w).applyQuaternion(p.q);
  cam.position.add(_a);
}

// chase: orbit the jet; cd = unit direction camera → jet, rotated at a limited rate (shortest arc, over the top when opposite)
function applyChase(cam, dt) {
  const p = ctx.plane;
  _np.copy(cam.position); _nq.copy(cam.quaternion);                     // the normal chase camera
  const normalDir = _b.copy(p.pos).sub(_np).normalize();
  if (!S.chaseInit) { S.cd.copy(normalDir); S.chaseInit = true; S.k = 0; }
  // wanted direction
  let want;
  if (S.active) {
    _e.set(S.wantP, S.wantY, 0, 'YXZ'); _q.setFromEuler(_e);
    want = _c.set(0, 0, -1).applyQuaternion(_q).applyQuaternion(p.q);
    if (S.mode === 'back') want.addScaledVector(p.up, -0.15).normalize();   // a little from above
  } else want = normalDir;
  const ang = S.cd.angleTo(want);
  if (ang > 1e-4) {
    const step = Math.min(ang, CHASE_RATE * dt, ang * (1 - Math.exp(-dt * 6)) + 3 * D * dt);
    _d.crossVectors(S.cd, want);
    if (_d.lengthSq() < 1e-8) _d.crossVectors(S.cd, p.up);   // opposite: swing over the top
    if (_d.lengthSq() < 1e-8) _d.set(1, 0, 0);
    _d.normalize(); S.cd.applyAxisAngle(_d, step).normalize();
  }
  // blend weight: in when active; out only once the orbit is back behind the jet (never lerps through the jet)
  if (S.active) S.k = Math.min(1, S.k + dt / 0.25);
  else if (S.cd.angleTo(normalDir) < 25 * D) S.k = Math.max(0, S.k - dt / 0.3);
  if (S.k <= 0) { S.cd.copy(normalDir); return; }
  // orbit camera: behind the jet on the line towards the target, slightly above, looking along cd
  _up.copy(p.up).multiplyScalar(0.6).addScaledVector(UP, 0.4).normalize();
  _a.copy(p.pos).addScaledVector(S.cd, -CHASE_R).addScaledVector(_up, CHASE_UP);
  const th = ctx.world.heightAt(_a.x, _a.z) + 4; if (_a.y < th) _a.y = th;
  _c.copy(_a).add(_d.copy(S.cd).multiplyScalar(1000)).addScaledVector(_up, CHASE_UP * 4);   // keep the jet a little below centre
  if (Math.abs(S.cd.dot(_up)) > 0.98) _up.copy(p.fwd);
  _m.lookAt(_a, _c, _up); _q.setFromRotationMatrix(_m);
  const k = S.k * S.k * (3 - 2 * S.k);
  cam.position.copy(_np).lerp(_a, k);
  cam.quaternion.copy(_nq).slerp(_q, k);
}

function apply(cam, dt, snap) {
  if (!ctx.game || !ctx.plane) return;
  update(dt, snap);
  const cockpit = ctx.game.view === 'cockpit';
  if (cockpit) { S.chaseInit = false; S.k = 0; applyCockpit(cam); }
  else applyChase(cam, ctx.game.paused ? 0 : dt);
  // cockpit looking back: show the jet so wings, fins and the tail frame the view
  const jet = ctx.jet, show = cockpit && ctx.plane.alive && Math.abs(S.yaw) > SHOW_JET_YAW;
  if (jet && show !== S.jetShown) { S.jetShown = show; jet.visible = show || ctx.game.view === 'chase' && ctx.plane.alive; }
}

// ---- HUD: target box + range, head-direction marker, nose / horizon hint
let HS = null;
function style() { const s = ctx.hudStyle || {}; HS = { font: s.font || 'sans-serif', amber: s.amber || '#FFD891', dim: s.amberDim || 'rgba(255,216,145,0.5)', red: s.red || '#FF5A48', halo: s.halo || 'rgba(24,12,4,0.55)' }; }
function stroke(hx, col, lw = 1.6) { hx.lineWidth = lw + 2.5; hx.strokeStyle = HS.halo; hx.stroke(); hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke(); }
function text(hx, s, x, y, col, size = 14, align = 'center') {
  hx.font = `600 ${size}px ${HS.font}`; hx.textAlign = align; hx.textBaseline = 'middle';
  hx.lineWidth = 3.5; hx.strokeStyle = HS.halo; hx.strokeText(s, x, y); hx.fillStyle = col; hx.fillText(s, x, y);
}
// screen-edge arrow towards a world point that is off screen / behind
function edgeArrow(hx, w, h, sc, label, col) {
  let dx = sc.x - w / 2, dy = sc.y - h / 2;
  if (sc.behind) { dx = -dx; dy = -dy; }
  const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
  const mx = w / 2 - 46, my = h / 2 - 46, s = Math.min(mx / Math.abs(dx || 1e-6), my / Math.abs(dy || 1e-6));
  const x = w / 2 + dx * s, y = h / 2 + dy * s, a = Math.atan2(dy, dx);
  hx.beginPath(); hx.moveTo(x + Math.cos(a) * 14, y + Math.sin(a) * 14);
  hx.lineTo(x + Math.cos(a + 2.5) * 11, y + Math.sin(a + 2.5) * 11); hx.lineTo(x + Math.cos(a - 2.5) * 11, y + Math.sin(a - 2.5) * 11); hx.closePath();
  stroke(hx, col, 2);
  text(hx, label, x - dx * 26, y - dy * 22, col, 12);
}
const onScreen = (sc, w, h) => !sc.behind && sc.x > 20 && sc.x < w - 20 && sc.y > 20 && sc.y < h - 20;
function drawHud(hx, w, h) {
  if (!ctx.game?.mode || ctx.hudHidden || ctx.game.paused || ctx.photo?.active || !ctx.plane.alive || ctx.eject?.phase === 'ejected') return;
  if (ctx.combat?.killCam?.on) return;
  const cockpit = ctx.game.view === 'cockpit';
  const turned = cockpit ? Math.hypot(S.yaw, S.pitch) > 3 * D : S.k > 0.05;
  if (!S.active && !turned) return;
  if (!HS || HS.src !== ctx.hudStyle) { style(); HS.src = ctx.hudStyle; }
  const p = ctx.plane, T = ctx.toScreen;
  // target box + range
  if (S.mode === 'padlock' && ok(S.tgt)) {
    const sc = T(S.tgt.pos), d = S.tgt.pos.distanceTo(p.pos), col = S.tgt === ctx.missiles?.rear?.tgt ? HS.red : HS.amber;
    const rng = d < 1000 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(1)} km`;
    if (onScreen(sc, w, h)) {
      const r = Math.max(13, Math.min(60, (S.tgt.radius || 10) * h / (2 * Math.tan(ctx.camera.fov * D / 2) * Math.max(1, sc.dist)) * 1.3));
      hx.beginPath();
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {   // corner brackets
        hx.moveTo(sc.x + sx * r, sc.y + sy * (r - 6)); hx.lineTo(sc.x + sx * r, sc.y + sy * r); hx.lineTo(sc.x + sx * (r - 6), sc.y + sy * r);
      }
      stroke(hx, col, 2);
      text(hx, rng, sc.x, sc.y + r + 12, col, 14);
      text(hx, (S.tgt.kind || '').toUpperCase(), sc.x, sc.y - r - 11, col, 12);
    } else edgeArrow(hx, w, h, sc, rng, col);
  }
  // nose + horizon hint
  _a.copy(p.pos).addScaledVector(p.fwd, 2000);
  const ns = T(_a);
  if (onScreen(ns, w, h)) {   // small "W" waterline symbol where the nose points
    hx.beginPath(); hx.moveTo(ns.x - 18, ns.y); hx.lineTo(ns.x - 8, ns.y); hx.lineTo(ns.x - 4, ns.y + 6); hx.lineTo(ns.x, ns.y);
    hx.lineTo(ns.x + 4, ns.y + 6); hx.lineTo(ns.x + 8, ns.y); hx.lineTo(ns.x + 18, ns.y); stroke(hx, HS.dim, 1.5);
  } else edgeArrow(hx, w, h, ns, 'NOSE', HS.dim);
  const cam = ctx.camera;
  _b.set(0, 0, -1).applyQuaternion(cam.quaternion); _b.y = 0;
  if (_b.lengthSq() > 1e-4) {
    _b.normalize(); _c.set(-_b.z, 0, _b.x);
    _a.copy(cam.position).addScaledVector(_b, 20000).addScaledVector(_c, -9000); const h1 = T(_a), x1 = h1.x, y1 = h1.y, b1 = h1.behind;
    _a.copy(cam.position).addScaledVector(_b, 20000).addScaledVector(_c, 9000); const h2 = T(_a);
    if (!b1 && !h2.behind) {
      hx.save(); hx.setLineDash([14, 10]); hx.beginPath(); hx.moveTo(x1, y1); hx.lineTo(h2.x, h2.y); stroke(hx, HS.dim, 1.2); hx.restore();
    }
  }
  // head-direction marker: top view of the jet (nose up) with the view wedge; pitch bar on the right
  const R = 34, cx = 20 + R, cy = Math.min(h - 215, h / 2 + 90);   // left edge, between the target list and the data panel
  let vy, vp;
  if (cockpit) { vy = S.yaw; vp = S.pitch; }
  else { _a.copy(S.cd).applyQuaternion(_qi.copy(p.q).invert()); vy = Math.atan2(-_a.x, -_a.z); vp = Math.atan2(_a.y, Math.hypot(_a.x, _a.z)); }
  hx.beginPath(); hx.arc(cx, cy, R, 0, Math.PI * 2); stroke(hx, HS.dim, 1.2);
  hx.beginPath();   // jet silhouette
  hx.moveTo(cx, cy - 12); hx.lineTo(cx + 9, cy + 6); hx.lineTo(cx + 3, cy + 5); hx.lineTo(cx + 4, cy + 11); hx.lineTo(cx - 4, cy + 11);
  hx.lineTo(cx - 3, cy + 5); hx.lineTo(cx - 9, cy + 6); hx.closePath(); stroke(hx, HS.amber, 1.4);
  const a0 = -Math.PI / 2 - vy, fw = 0.42;   // screen angle of the view (nose = up, yaw left = counter-clockwise)
  hx.beginPath(); hx.moveTo(cx + Math.cos(a0 - fw) * 15, cy + Math.sin(a0 - fw) * 15); hx.arc(cx, cy, R - 3, a0 - fw, a0 + fw);
  hx.lineTo(cx + Math.cos(a0 + fw) * 15, cy + Math.sin(a0 + fw) * 15); stroke(hx, S.limited ? HS.red : HS.amber, 2);
  if (S.mode === 'padlock' && ok(S.tgt)) {   // target bearing dot on the ring
    _a.copy(S.tgt.pos).sub(p.pos).applyQuaternion(_qi.copy(p.q).invert());
    const ta = -Math.PI / 2 - Math.atan2(-_a.x, -_a.z);
    hx.beginPath(); hx.arc(cx + Math.cos(ta) * R, cy + Math.sin(ta) * R, 3.5, 0, Math.PI * 2); stroke(hx, HS.red, 2);
  }
  const bx = cx + R + 16, bt = cy - R, bh = 2 * R, pv = y => bt + bh * (PITCH_MAX - y) / (PITCH_MAX - PITCH_MIN);
  hx.beginPath(); hx.moveTo(bx, bt); hx.lineTo(bx, bt + bh); hx.moveTo(bx - 4, pv(0)); hx.lineTo(bx + 4, pv(0)); stroke(hx, HS.dim, 1.2);
  const py = pv(clamp(vp, PITCH_MIN, PITCH_MAX));
  hx.beginPath(); hx.moveTo(bx - 7, py - 4); hx.lineTo(bx - 1, py); hx.lineTo(bx - 7, py + 4); stroke(hx, HS.amber, 1.6);
  const label = S.mode === 'padlock' ? (S.limited ? 'PADLOCK · LIMIT' : 'PADLOCK') : S.mode === 'back' ? 'LOOK BACK' : '';
  if (label) text(hx, label, cx - R, cy - R - 14, S.limited ? HS.red : HS.amber, 13, 'left');
  const deg = Math.round(Math.abs(vy) / D);
  text(hx, `${deg}°${deg ? (vy > 0 ? ' L' : ' R') : ''}`, cx - R, cy + R + 13, HS.dim, 12, 'left');
}

// ---- mouse / trackpad drag-to-look while a look key is held
function initDrag() {
  const el = ctx.renderer?.domElement || document.querySelector('canvas');
  if (!el) return;
  el.addEventListener('pointerdown', e => { if (S.active) { S.dragging = true; e.preventDefault(); } });
  addEventListener('pointerup', () => { S.dragging = false; });
  addEventListener('pointermove', e => {
    if (!S.dragging || !S.active) return;
    S.dragY = clamp(S.dragY - e.movementX * 0.25 * D, -Math.PI, Math.PI);
    S.dragP = clamp(S.dragP - e.movementY * 0.25 * D, -PITCH_MAX, PITCH_MAX);
  });
}

export function init() {
  ctx.padlock = {
    get mode() { return S.mode; }, get tgt() { return S.tgt; }, get yaw() { return S.yaw; }, get pitch() { return S.pitch; },
    get limited() { return S.limited; }, get active() { return S.active; }, apply, state: S, keys: { padlock: KEY_PAD, back: KEY_BACK },
  };
  (ctx.hudHooks ||= []).push(drawHud);
  initDrag();
}
