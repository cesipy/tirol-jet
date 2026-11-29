// Visual flight effects: wing-tip vapour trails (high G / high AoA), over-wing condensation,
// transonic vapour cone, afterburner glow light. Camera shake & speed FOV live in flight.js updateCamera.
// All geometry is pooled; update() does no allocations.
import { ctx, THREE } from './ctx.js';

const N = 90, LIFE = 1.3;
const TIPS = [new THREE.Vector3(-5.5, -0.22, 4.7), new THREE.Vector3(5.5, -0.22, 4.7)];
const NOZZLE = new THREE.Vector3(0, -0.3, 9);   // afterburner light position, jet-local (right, up, back)
const AB_GLOW = 2.5;                            // HDR gain of the afterburner halo at full afterburner (x1 at dry thrust): bloom only sees luminance > ~1.4
const trails = [];
const _p = new THREE.Vector3(), _d = new THREE.Vector3(), _c = new THREE.Vector3(), _s = new THREE.Vector3();
let sheets = [], cone, light, glowSprite, emitAcc = 0;

function makeTrail() {
  const pos = new Float32Array(N * 2 * 3), col = new Float32Array(N * 2 * 4);
  const idx = [];
  for (let i = 0; i < N - 1; i++) { const a = 2 * i; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('color', new THREE.BufferAttribute(col, 4).setUsage(THREE.DynamicDrawUsage));
  g.setIndex(idx);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true }));
  m.frustumCulled = false; m.visible = false; m.renderOrder = 5;
  ctx.scene.add(m);
  return { m, pos, col, pts: new Float32Array(N * 3), age: new Float32Array(N).fill(99), inten: new Float32Array(N), n: 0 };
}

function softTex() {
  const cv = document.createElement('canvas'); cv.width = 64; cv.height = 64;
  const x = cv.getContext('2d'), gr = x.createLinearGradient(0, 0, 0, 64);
  gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(0.5, 'rgba(255,255,255,0.35)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(cv); return t;
}
function radialTex(stops) {   // stops: [[offset 0..1, css colour], ...]
  const cv = document.createElement('canvas'); cv.width = cv.height = 64;
  const x = cv.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  for (const [o, c] of stops) gr.addColorStop(o, c);
  x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(cv);
}

export async function init() {
  for (let i = 0; i < 2; i++) trails.push(makeTrail());
  const jet = ctx.jet; if (!jet) return;
  // over-wing condensation sheets (leading edge opaque → trailing edge clear)
  const tex = softTex();
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, color: 0xf4f8ff });
  for (const sx of [-1, 1]) {
    const g = new THREE.BufferGeometry();
    // root LE, tip LE, tip TE, root TE (slightly above the upper skin)
    const v = [sx * 1.0, 0.05, -1.9, sx * 5.3, 0.05, 3.3, sx * 5.3, 0.35, 4.6, sx * 1.0, 0.4, 5.4];
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const m = new THREE.Mesh(g, mat); m.renderOrder = 4; jet.add(m); sheets.push(m);
  }
  // transonic vapour cone around the fuselage
  const cg = new THREE.CylinderGeometry(1.3, 4.2, 6, 24, 1, true).rotateX(Math.PI / 2);
  const cm = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, map: softTex() });
  cone = new THREE.Mesh(cg, cm); cone.position.set(0, 0, 0.5); cone.visible = false; cone.renderOrder = 4; jet.add(cone);
  // afterburner glow: sprite halo + a warm point light.
  // Halo: HDR colour (see update) with a peaked, roughly gaussian falloff = a hot core that blooms, without the hard-edged disc a linear falloff shows at gain > 1.
  const glowMap = radialTex([[0, 'rgba(255,190,110,1)'], [0.25, 'rgba(255,170,95,0.62)'], [0.5, 'rgba(255,145,65,0.2)'], [0.75, 'rgba(255,125,45,0.04)'], [1, 'rgba(255,120,40,0)']]);
  glowSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowMap, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0, fog: false }));
  glowSprite.position.set(0, -0.12, 7.6); glowSprite.scale.set(4, 4, 1); jet.add(glowSprite);
  // Light: lives in the scene root, NOT under the jet, and is never hidden: hiding the jet (cockpit view, crash) or switching quality must not
  // change the scene's light count, or every lit material recompiles (hitch). Only its intensity changes; its position follows the nozzle each frame.
  light = new THREE.PointLight(0xff8a40, 0, 70, 2); light.position.copy(NOZZLE); ctx.scene.add(light);
}

function updateTrail(tr, tipLocal, inten, dt, emit, plane, cam) {
  // age points
  for (let i = 0; i < tr.n; i++) tr.age[i] += dt;
  if (emit) {
    // shift (newest at index 0)
    tr.pts.copyWithin(3, 0, (N - 1) * 3); tr.age.copyWithin(1, 0, N - 1); tr.inten.copyWithin(1, 0, N - 1);
    _p.copy(tipLocal).applyQuaternion(plane.q).add(plane.pos);
    tr.pts[0] = _p.x; tr.pts[1] = _p.y; tr.pts[2] = _p.z; tr.age[0] = 0; tr.inten[0] = inten;
    tr.n = Math.min(N, tr.n + 1);
  } else if (tr.n) {
    // keep the head attached to the wing tip between emissions
    _p.copy(tipLocal).applyQuaternion(plane.q).add(plane.pos);
    tr.pts[0] = _p.x; tr.pts[1] = _p.y; tr.pts[2] = _p.z; tr.inten[0] = inten;
  }
  let alive = false;
  const w = ctx.wind;
  for (let i = 0; i < N; i++) {
    const k = i * 3, j = i * 6, c = i * 8;
    if (i >= tr.n) { tr.col[c + 3] = tr.col[c + 7] = 0; tr.pos.fill(0, j, j + 6); continue; }
    if (i > 0 && w) { tr.pts[k] += w.x * dt; tr.pts[k + 1] += w.y * dt; tr.pts[k + 2] += w.z * dt; }
    // ribbon direction & camera-facing side vector
    const a = Math.max(0, i - 1), b = Math.min(tr.n - 1, i + 1);
    _d.set(tr.pts[b * 3] - tr.pts[a * 3], tr.pts[b * 3 + 1] - tr.pts[a * 3 + 1], tr.pts[b * 3 + 2] - tr.pts[a * 3 + 2]);
    _c.set(cam.x - tr.pts[k], cam.y - tr.pts[k + 1], cam.z - tr.pts[k + 2]);
    _s.crossVectors(_d, _c); const l = _s.length();
    const t = tr.age[i] / LIFE, half = 0.25 + t * 1.4;
    if (l > 1e-6) _s.multiplyScalar(half / l); else _s.set(0, half, 0);
    tr.pos[j] = tr.pts[k] + _s.x; tr.pos[j + 1] = tr.pts[k + 1] + _s.y; tr.pos[j + 2] = tr.pts[k + 2] + _s.z;
    tr.pos[j + 3] = tr.pts[k] - _s.x; tr.pos[j + 4] = tr.pts[k + 1] - _s.y; tr.pos[j + 5] = tr.pts[k + 2] - _s.z;
    const al = Math.max(0, 1 - t) * tr.inten[i] * 0.75 * Math.min(1, i / 2 + 0.3);
    if (al > 0.002) alive = true;
    tr.col[c] = tr.col[c + 1] = tr.col[c + 2] = tr.col[c + 4] = tr.col[c + 5] = tr.col[c + 6] = 1;   // vapour stays <= 1: never reaches the bloom threshold (~1.4)
    tr.col[c + 3] = tr.col[c + 7] = al;
  }
  tr.m.visible = alive;
  if (alive) { tr.m.geometry.attributes.position.needsUpdate = true; tr.m.geometry.attributes.color.needsUpdate = true; }
  else tr.n = 0;
}

export function update(dt, now) {
  const p = ctx.plane, g = ctx.game, live = !!(g.mode && p.alive);
  if (!trails.length) return;
  if (g.paused && g.mode) return;
  const agl = live ? p.pos.y - ctx.world.heightAt(p.pos.x, p.pos.z) : 1e9;
  // vapour intensity: G and AoA driven; thinner air → less condensation; nothing on the ground
  const humid = 1 - 0.6 * THREE.MathUtils.smoothstep(p.pos.y, 3000, 10000);
  const vap = live && !p.onGround && p.speed > 70
    ? Math.min(1, Math.max(THREE.MathUtils.smoothstep(p.gLoad, 3.8, 7), THREE.MathUtils.smoothstep(p.aoa, 13, 21)) * humid) : 0;
  emitAcc += dt;
  const emit = emitAcc > 1 / 75; if (emit) emitAcc = 0;
  for (let i = 0; i < 2; i++) updateTrail(trails[i], TIPS[i], vap, dt, emit && (vap > 0 || trails[i].n > 0), p, ctx.camera.position);
  if (!sheets.length) return;
  // over-wing condensation flickers with G
  const sv = live && !p.onGround ? THREE.MathUtils.smoothstep(p.gLoad, 5, 8.5) * humid : 0;
  sheets[0].material.opacity = sv * (0.28 + 0.08 * Math.sin(now * 40));
  for (const s of sheets) s.visible = sv > 0.01;
  // transonic cone: M 0.96..1.04 at low/mid altitude
  const m = p.mach || 0, cv = live ? Math.max(0, 1 - Math.abs(m - 1.0) / 0.045) * (1 - THREE.MathUtils.smoothstep(p.pos.y, 2500, 8000)) : 0;
  cone.visible = cv > 0.01; cone.material.opacity = cv * (0.22 + 0.05 * Math.sin(now * 33));
  // afterburner glow (brighter in dim light / close to the ground). The halo colour is HDR (linear, before tone mapping): the bloom
  // pass only picks up luminance above ~1.4, so the gain ramps with the afterburner level (x1 at dry thrust = no bloom, AB_GLOW at full AB).
  const ab = live ? Math.max(0, Math.min(1, ((p.engine ?? 0) - 1.02) / 0.48)) : 0;
  const flick = 0.85 + 0.15 * Math.sin(now * 53) * Math.sin(now * 31);
  glowSprite.material.opacity = ab * 0.85 * flick + (live ? Math.min(1, p.engine || 0) * 0.08 : 0);
  glowSprite.material.color.setScalar(1 + (AB_GLOW - 1) * ab);
  glowSprite.scale.setScalar(3 + ab * 3);
  // point light: always in the scene (see init), so "off" means intensity 0 - afterburner off, jet hidden (cockpit view / crash) or low
  // quality (ctx.quality from the perf module). It follows the nozzle in world space (plane pose = jet pose this frame).
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.level;
  const useLight = lvl !== 'low' && ctx.jet?.visible !== false;
  light.position.copy(NOZZLE).applyQuaternion(p.q).add(p.pos);
  light.intensity = useLight ? ab * 260 * flick * (agl < 120 ? 1.5 : 1) : 0;
}
