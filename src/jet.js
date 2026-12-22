// Eurofighter-style canard-delta jet. Faces -Z, up +Y, ~16 m long, origin ≈ centre of gravity.
// Returns a Group; group.userData holds animated parts (see animateJet).
// Wheels touch the ground 2.5 m below the origin (FM.gearH in flight.js).
import { ctx, THREE } from './ctx.js';

const C_TOP = new THREE.Color(0x6f7880), C_BOT = new THREE.Color(0xaab2b9);   // two-tone air-superiority grey

// Afterburner glows are HDR (linear, before tone mapping): the bloom pass (graphics.js) only picks up luminance above ~1.4, so
// animateJet scales these colours with the afterburner level - x1 at dry thrust (unchanged look, no bloom) up to K_* at full afterburner.
const C_FLAME = new THREE.Color(0xff8a30), C_CORE = new THREE.Color(0xbfe0ff), C_DIA = new THREE.Color(0xffe0b0);   // base (x1) colours
// (the additive layers - flame cone, core, diamonds, effects.js glow sprite - already stack to luminance ~4 at the nozzle, so the gains stay small:
// at 3-5x the plume washes out to a white blob)
const K_FLAME = 1.5, K_CORE = 2, K_DIA = 2, K_FACE = 4.5;   // gain at full afterburner: flame / blue-white core / shock diamonds / turbine face

// vertex colours by surface normal: darker grey on top, lighter underneath
function twoTone(geo) {
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const n = geo.attributes.normal, col = new Float32Array(n.count * 3), c = new THREE.Color();
  for (let i = 0; i < n.count; i++) {
    const t = THREE.MathUtils.smoothstep(n.getY(i), -0.35, 0.35);
    c.copy(C_BOT).lerp(C_TOP, t); col[3 * i] = c.r; col[3 * i + 1] = c.g; col[3 * i + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}
// planform polygon in (x, z) → thin slab in the XZ plane (top at y = +t/2)
function slab(pts, t) {
  const s = new THREE.Shape(); s.moveTo(pts[0][0], -pts[0][1]); for (const p of pts.slice(1)) s.lineTo(p[0], -p[1]);
  const g = new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: true, bevelThickness: t * 0.35, bevelSize: t * 0.35, bevelSegments: 1 });
  g.rotateX(-Math.PI / 2); g.translate(0, -t / 2, 0);   // shape y → -z
  return g;
}
// profile polygon in (z, y) → thin fin in the YZ plane
function fin(pts, t) {
  const s = new THREE.Shape(); s.moveTo(-pts[0][0], pts[0][1]); for (const p of pts.slice(1)) s.lineTo(-p[0], p[1]);
  const g = new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: true, bevelThickness: t * 0.3, bevelSize: t * 0.3, bevelSegments: 1 });
  g.translate(0, 0, -t / 2); g.rotateY(Math.PI / 2);    // shape x → -z ... rotateY(90°): x→-z, z→x
  return g;
}

function decalTexture(draw) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 128;
  draw(cv.getContext('2d'), 128);
  const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

export function buildJet() {
  const g = new THREE.Group();
  const body = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, metalness: 0.35, roughness: 0.55 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3a3f45, metalness: 0.55, roughness: 0.5 });
  const black = new THREE.MeshStandardMaterial({ color: 0x15171a, metalness: 0.2, roughness: 0.8 });
  const metal = new THREE.MeshStandardMaterial({ color: 0x8a8580, metalness: 0.9, roughness: 0.35 });
  const radome = new THREE.MeshStandardMaterial({ color: 0x5d646b, metalness: 0.2, roughness: 0.6 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x9ab8d0, metalness: 0.3, roughness: 0.05, transparent: true, opacity: 0.32, depthWrite: false });
  const frame = new THREE.MeshStandardMaterial({ color: 0x2d3136, metalness: 0.5, roughness: 0.5 });
  const tire = new THREE.MeshStandardMaterial({ color: 0x1b1b1b, roughness: 0.9 });
  const white = new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.6 });
  const suit = new THREE.MeshStandardMaterial({ color: 0x4b5a3c, roughness: 0.9 });
  const visor = new THREE.MeshStandardMaterial({ color: 0x302010, metalness: 0.8, roughness: 0.15 });
  const add = (geo, mat, f, parent = g) => { const m = new THREE.Mesh(geo, mat); f && f(m); parent.add(m); return m; };
  const tone = geo => twoTone(geo);

  // ---- fuselage (lathe, slightly flattened & widened), radome, spine, chin intake, engine bays
  const prof = [[0, -8.55], [0.12, -8.3], [0.3, -7.8], [0.48, -7.0], [0.62, -6.1], [0.74, -5.2], [0.82, -4.2], [0.88, -3.0],
    [0.95, -1.5], [1.0, 0], [1.02, 2], [0.98, 4], [0.92, 5.5], [0.86, 6.4]].map(([r, z]) => new THREE.Vector2(r, z));
  const fus = new THREE.LatheGeometry(prof, 28); fus.rotateX(Math.PI / 2); fus.scale(1.12, 0.95, 1);
  add(tone(fus), body);
  add(new THREE.ConeGeometry(0.3, 1.0, 20).rotateX(-Math.PI / 2).translate(0, 0, -8.05), radome);
  add(new THREE.CylinderGeometry(0.018, 0.018, 1.1, 6).rotateX(Math.PI / 2).translate(0, 0, -9.0), metal);   // pitot
  // dorsal spine behind the canopy, blending into the fin
  add(tone(new THREE.CylinderGeometry(0.42, 0.55, 8.2, 16, 1).rotateX(Math.PI / 2).scale(1, 0.75, 1).translate(0, 0.72, 0.9)), body);
  // engine bays (wider rear fuselage) + twin nozzles
  for (const sx of [-1, 1]) add(tone(new THREE.CylinderGeometry(0.62, 0.66, 6.2, 18).rotateX(Math.PI / 2).translate(sx * 0.56, -0.12, 3.6)), body);
  // chin intake with dark mouth and splitter
  const intake = new THREE.BoxGeometry(1.75, 0.82, 5.0, 1, 1, 1);
  { const p = intake.attributes.position; for (let i = 0; i < p.count; i++) if (p.getZ(i) < 0 && p.getY(i) < 0) p.setZ(i, p.getZ(i) + 0.45); }  // raked lower lip
  add(tone(intake.translate(0, -0.95, -0.4)), body);
  add(new THREE.PlaneGeometry(1.55, 0.62).rotateX(-0.45).translate(0, -0.96, -2.82), black);
  add(new THREE.BoxGeometry(0.05, 0.66, 0.5).translate(0, -0.95, -2.8), dark);
  // ---- cranked delta wing (root at the fuselage side), wing-tip DASS pods with nav lights
  const wingPts = [[0.8, -2.6], [3.2, 0.55], [5.45, 3.35], [5.45, 4.55], [3.3, 5.0], [0.8, 5.55]];
  for (const sx of [-1, 1]) {
    const pts = wingPts.map(([x, z]) => [x * sx, z]);
    if (sx < 0) pts.reverse();
    add(tone(slab(pts, 0.16)), body, m => m.position.y = -0.25);
    add(tone(new THREE.CylinderGeometry(0.13, 0.13, 2.1, 10).rotateX(Math.PI / 2).translate(sx * 5.52, -0.25, 3.8)), body);
    add(new THREE.ConeGeometry(0.13, 0.6, 10).rotateX(-Math.PI / 2).translate(sx * 5.52, -0.25, 2.45), dark);
    add(new THREE.SphereGeometry(0.07, 8, 6).translate(sx * 5.52, -0.12, 3.2), new THREE.MeshBasicMaterial({ color: sx < 0 ? 0xff2020 : 0x20ff40 }));
  }
  // ---- control surfaces: flaperons (inner/outer), canards, rudder, dorsal airbrake
  const flaps = [];
  const teZ = x => 5.55 + (Math.abs(x) - 0.8) / (5.45 - 0.8) * (4.55 - 5.55);   // trailing-edge z at span x (approx)
  for (const sx of [-1, 1]) for (const [x0, x1] of [[1.1, 3.2], [3.3, 5.35]]) {
    const xa = sx * x0, xb = sx * x1, za = teZ(x0) - 0.75, zb = teZ(x1) - 0.75;
    const hinge = new THREE.Group(); hinge.position.set((xa + xb) / 2, -0.25, (za + zb) / 2);
    hinge.rotation.y = -sx * Math.atan2(zb - za, Math.abs(xb - xa));
    const len = Math.hypot(xb - xa, zb - za);
    const m = add(tone(new THREE.BoxGeometry(len, 0.1, 0.75).translate(0, 0, 0.375)), body, null, hinge);
    m.userData.side = sx; m.userData.outer = x0 > 3; flaps.push(m); g.add(hinge);
  }
  const canards = [];
  for (const sx of [-1, 1]) {
    const piv = new THREE.Group(); piv.position.set(sx * 0.82, 0.05, -4.55); g.add(piv);
    const pts = [[0, -1.0], [1.55 , 0.55], [1.55, 0.95], [0, 0.7]].map(([x, z]) => [x * sx, z]);
    if (sx < 0) pts.reverse();
    canards.push(add(tone(slab(pts, 0.08)), body, null, piv));
  }
  // single fin with rudder, Austrian red-white-red flag
  add(tone(fin([[2.4, 0.55], [5.9, 4.25], [6.85, 4.25], [6.6, 0.55]], 0.14)), body, m => m.position.y = 0.3);
  const rudPiv = new THREE.Group(); rudPiv.position.set(0, 1.15, 6.05); g.add(rudPiv);
  const rudder = add(tone(new THREE.BoxGeometry(0.12, 2.0, 0.62).translate(0, 1.0, 0.31)), body, null, rudPiv);
  const flagTex = decalTexture((x, s) => { x.fillStyle = '#c8102e'; x.fillRect(0, 0, s, s); x.fillStyle = '#fff'; x.fillRect(0, s / 3, s, s / 3); });
  for (const sx of [-1, 1]) add(new THREE.PlaneGeometry(1.1, 0.75), new THREE.MeshStandardMaterial({ map: flagTex, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: ctx.revZ ? 2 : -2 }),
    m => { m.rotation.y = sx * Math.PI / 2; m.position.set(sx * 0.125, 3.15, 5.9); });
  const abPiv = new THREE.Group(); abPiv.position.set(0, 1.12, -1.1); g.add(abPiv);
  const airbrake = add(tone(new THREE.BoxGeometry(0.75, 0.06, 1.5).translate(0, 0, 0.75)), body, null, abPiv);
  // Austrian roundel (red disc, white downward triangle) on wings and intake sides
  const roundTex = decalTexture((x, s) => {
    x.clearRect(0, 0, s, s); x.fillStyle = '#fff'; x.beginPath(); x.arc(s / 2, s / 2, s / 2 - 1, 0, 7); x.fill();
    x.fillStyle = '#c8102e'; x.beginPath(); x.arc(s / 2, s / 2, s / 2 - 7, 0, 7); x.fill();
    const r = s / 2 - 15; x.fillStyle = '#fff'; x.beginPath();
    for (let k = 0; k < 3; k++) { const a = Math.PI / 2 + k * 2 * Math.PI / 3; x.lineTo(s / 2 + Math.cos(a) * r, s / 2 + Math.sin(a) * r); }
    x.fill();
  });
  const roundMat = new THREE.MeshStandardMaterial({ map: roundTex, transparent: true, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: ctx.revZ ? 2 : -2, depthWrite: false });
  for (const sx of [-1, 1]) {
    add(new THREE.PlaneGeometry(1.3, 1.3), roundMat, m => { m.rotation.x = -Math.PI / 2; m.rotation.z = Math.PI; m.position.set(sx * 3.7, -0.1, 3.6); });  // top, triangle tip toward tail
    add(new THREE.PlaneGeometry(1.3, 1.3), roundMat, m => { m.rotation.x = Math.PI / 2; m.position.set(sx * 3.7, -0.4, 3.6); });                         // underside
    add(new THREE.PlaneGeometry(0.8, 0.8), roundMat, m => { m.rotation.y = sx * Math.PI / 2; m.position.set(sx * 0.89, -0.95, -0.6); });                 // intake side
  }
  // ---- cockpit: bubble canopy with frame, ejection seat, pilot
  add(new THREE.SphereGeometry(1, 24, 14, 0, Math.PI * 2, 0, Math.PI / 2).scale(0.5, 0.68, 1.65).translate(0, 0.62, -4.25), glass, m => m.renderOrder = 2);
  add(new THREE.TorusGeometry(0.5, 0.035, 6, 20, Math.PI).scale(1, 1.36, 1).translate(0, 0.62, -4.05), frame);
  add(new THREE.BoxGeometry(0.9, 0.06, 3.2).translate(0, 0.62, -4.25), frame);
  add(new THREE.BoxGeometry(0.5, 0.75, 0.25).translate(0, 0.7, -3.5), dark);                 // seat back
  add(new THREE.BoxGeometry(0.46, 0.55, 0.42).translate(0, 0.62, -3.78), suit);              // torso
  add(new THREE.SphereGeometry(0.16, 14, 10).translate(0, 1.02, -3.82), white);              // helmet
  add(new THREE.SphereGeometry(0.135, 12, 8, -Math.PI * 0.8, Math.PI * 0.6, Math.PI * 0.35, Math.PI * 0.35).translate(0, 1.02, -3.85), visor);
  add(new THREE.BoxGeometry(0.7, 0.25, 0.4).translate(0, 0.7, -5.05), black);                // coaming / HUD
  // ---- nozzles: dark petals + glowing turbine face
  const nozzleFaces = [], flames = [];
  const flameMat = new THREE.MeshBasicMaterial({ color: C_FLAME, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, side: THREE.DoubleSide });
  const coreMat = new THREE.MeshBasicMaterial({ color: C_CORE, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  const diamondMat = new THREE.MeshBasicMaterial({ color: C_DIA, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  const faceGeo = new THREE.CircleGeometry(0.42, 18);
  const flameGeo = new THREE.ConeGeometry(0.42, 5, 16, 1, true).translate(0, 2.5, 0).rotateX(Math.PI / 2);
  const coreGeo = new THREE.ConeGeometry(0.28, 2.6, 14, 1, true).translate(0, 1.3, 0).rotateX(Math.PI / 2);
  const diaGeo = new THREE.SphereGeometry(0.2, 10, 6).scale(1, 1, 1.7);
  for (const sx of [-1, 1]) {
    const x = sx * 0.56;
    add(new THREE.CylinderGeometry(0.5, 0.6, 1.05, 18, 1, true).rotateX(Math.PI / 2).translate(x, -0.12, 6.95), metal, m => m.material.side = THREE.DoubleSide);
    add(new THREE.CylinderGeometry(0.47, 0.47, 0.5, 18, 1, true).rotateX(Math.PI / 2).translate(x, -0.12, 6.6), black, m => m.material.side = THREE.DoubleSide);
    const face = add(faceGeo, new THREE.MeshBasicMaterial({ color: 0x331100 }), m => m.position.set(x, -0.12, 6.7));
    nozzleFaces.push(face);
    const fg = new THREE.Group(); fg.position.set(x, -0.12, 7.4); g.add(fg);
    const flame = add(flameGeo, flameMat, null, fg), core = add(coreGeo, coreMat, null, fg);
    const dias = [0, 1, 2].map(k => add(diaGeo, diamondMat, m => m.position.z = 1.0 + k * 1.15, fg));
    flames.push({ fg, flame, core, dias, phase: sx * 1.7 });
  }
  // ---- pylons + inboard IRIS-T style missiles (outboard rails are added by missiles.js at x = ±4.6)
  const mslWhite = new THREE.MeshStandardMaterial({ color: 0xdcdcd6, roughness: 0.5 });
  for (const sx of [-1, 1]) {
    add(new THREE.BoxGeometry(0.14, 0.4, 2.0).translate(sx * 2.5, -0.5, 2.0), dark);
    const msl = new THREE.Group(); msl.position.set(sx * 2.5, -0.78, 1.7); g.add(msl);
    add(new THREE.CylinderGeometry(0.065, 0.065, 2.7, 10).rotateX(Math.PI / 2), mslWhite, null, msl);
    add(new THREE.ConeGeometry(0.065, 0.3, 10).rotateX(-Math.PI / 2).translate(0, 0, -1.5), dark, null, msl);
    for (let k = 0; k < 4; k++) add(new THREE.BoxGeometry(0.01, 0.34, 0.3).translate(0, 0.12, 1.15), dark, m => m.rotation.z = k * Math.PI / 2 + Math.PI / 4, msl);
  }
  // ---- landing gear: nose (retracts forward) and mains (retract inwards); door panels
  const gears = [];
  const strut = (len, r) => new THREE.CylinderGeometry(r, r, len, 8).translate(0, -len / 2, 0);
  const wheel = (r, w) => new THREE.CylinderGeometry(r, r, w, 16).rotateZ(Math.PI / 2);
  {
    const piv = new THREE.Group(); piv.position.set(0, -0.7, -5.0); g.add(piv);
    add(strut(1.5, 0.07), metal, null, piv);
    add(wheel(0.3, 0.2), tire, m => m.position.set(0, -1.5, 0.05), piv);
    add(new THREE.BoxGeometry(0.05, 0.6, 0.9).translate(0, -0.3, 0), dark, m => m.position.x = 0.35, piv);
    gears.push({ piv, axis: 'x', up: -Math.PI / 2 });
  }
  for (const sx of [-1, 1]) {
    const piv = new THREE.Group(); piv.position.set(sx * 1.35, -0.4, 1.6); g.add(piv);
    add(strut(1.7, 0.09), metal, null, piv);
    add(wheel(0.42, 0.26), tire, m => m.position.set(sx * 0.12, -1.7, 0), piv);
    add(new THREE.BoxGeometry(0.05, 0.9, 1.0).translate(0, -0.45, 0), dark, m => m.position.x = sx * 0.3, piv);
    gears.push({ piv, axis: 'z', up: -sx * Math.PI / 2 });
  }
  // ---- formation light strips / small details
  add(new THREE.BoxGeometry(0.04, 0.12, 0.9).translate(0.95, 0.05, -1.8), new THREE.MeshBasicMaterial({ color: 0x6aff9a }));
  add(new THREE.BoxGeometry(0.04, 0.12, 0.9).translate(-0.95, 0.05, -1.8), new THREE.MeshBasicMaterial({ color: 0x6aff9a }));

  g.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = o.material !== glass; } });
  for (const f of flames) f.fg.traverse(o => { o.castShadow = false; o.receiveShadow = false; });
  g.userData = { flames, nozzleFaces, flaps, canards, rudder, airbrake, gears, t: 0 };
  return g;
}

// per-frame animation of the model from plane state (throttle/engine, gear, control surfaces, airbrake)
const _col = new THREE.Color(), _cold = new THREE.Color(0x331100), _hot = new THREE.Color(0xff7a20);
export function animateJet(jet, plane, dt) {
  const u = jet.userData; u.t += dt;
  const eng = plane.engine ?? (plane.throttle > 0.9 ? 1 + (plane.throttle - 0.9) * 5 : plane.throttle);
  const ab = Math.max(0, Math.min(1, (eng - 1.02) / 0.48));
  const dry = Math.min(1, eng);
  const gain = k => 1 + (k - 1) * ab;   // HDR gain: 1 at dry thrust → k at full afterburner
  for (const f of u.flames) {
    const flick = 1 + 0.12 * Math.sin(u.t * 47 + f.phase) + 0.08 * Math.sin(u.t * 83 + f.phase * 2);
    const len = ab > 0 ? (0.55 + 0.6 * ab) * flick : 0.12 + dry * 0.18;
    f.flame.scale.set(1, 1, len); f.core.scale.set(1, 1, ab > 0 ? (0.7 + 0.5 * ab) * flick : 0.3 + dry * 0.3);
    f.flame.material.opacity = ab > 0 ? 0.55 + 0.3 * ab : 0.12 + 0.18 * dry;
    f.flame.material.color.copy(C_FLAME).multiplyScalar(gain(K_FLAME));   // (materials are shared by both nozzles)
    f.core.material.color.copy(C_CORE).multiplyScalar(gain(K_CORE));
    f.flame.visible = f.core.visible = eng > 0.06;
    for (const d of f.dias) { d.visible = ab > 0.15; d.scale.setScalar(0.6 + 0.5 * ab * flick); d.material.color.copy(C_DIA).multiplyScalar(gain(K_DIA)); }
  }
  _col.copy(_cold).lerp(_hot, Math.min(1, dry * 0.5 + ab * 0.5)).multiplyScalar(gain(K_FACE));   // turbine face: blooms under afterburner
  for (const n of u.nozzleFaces) n.material.color.copy(_col);
  // control surfaces (ctl = lagged stick, deflections in rad)
  const c = plane.ctl || { pitch: 0, roll: 0, yaw: 0 };
  for (const cn of u.canards) cn.rotation.x = c.pitch * 0.3;
  for (const f of u.flaps) f.rotation.x = -c.pitch * 0.25 * (f.userData.outer ? 0.7 : 1) + - f.userData.side * c.roll * 0.35 + (plane.gearPos || 0) * (f.userData.outer ? 0 : 0.15);
  u.rudder.rotation.y = c.yaw * 0.4;
  u.airbrake.rotation.x = -(plane.airbrake || 0) * 0.85;
  // gear: 0 = up, 1 = down; legs hidden when stowed
  const gp = plane.gearPos ?? (plane.gear ? 1 : 0), k = 1 - gp;
  for (const gr of u.gears) { gr.piv.rotation[gr.axis] = gr.up * k; gr.piv.visible = gp > 0.02; }
}
