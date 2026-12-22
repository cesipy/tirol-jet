// Visual flight effects: wing-tip + canard-tip vapour trails (high G / high AoA), over-wing condensation,
// transonic vapour cone, afterburner glow light. Camera shake & speed FOV live in flight.js updateCamera.
// Also: cannon impact effects (ctx.fx.impact) and the ejection sequence (ctx.eject).
// All geometry is pooled; update() does no allocations.
//
// Supersonic shock cone: when Mach rises through 1.0 (makeBoomDetector from audio/mix.js with audio.js' parameters and gating,
// so it fires on the same frame as ctx.audio's sonic boom) a white condensation bell pops out around the canopy / wing roots,
// expands backwards and outwards and fades in ~0.8 s. Stronger low down and in humid weather (fog, rain, snow), weaker high up.
// ctx.fx.shockCone(strength = 1, hold) triggers it by hand (debug / photo mode; hold = 0..1 freezes it at that phase).
//
// ctx.fx.impact(pos, surface)  surface 'ground' (dust + sparks), 'roof' (sparks + grey dust), 'water' (spray column + mist).
//   Particles go through bombs.js' GPU ring buffer (ctx.bombs.emit); without bombs.js the legacy ctx.fx.explode is used.
// ctx.eject = { phase: 'idle' | 'doomed' | 'ejected', t (s in this phase), window: EJECT_WINDOW, doom() → bool, eject() }
//   threats.js calls doom() when integrity reaches 0: plane.doomed = true (flight.js: dead stick, the jet rolls into a
//   descending spiral, weapons safe), a 3 s EJECT prompt (hud.js). J fires the seat (E stays rudder): canopy jettison, rocket seat, drogue
//   delay, parachute (≈ 6 m/s sink, drifts with ctx.wind); the camera follows the pilot while the empty jet spirals in.
//   No J within the window → ctx.crash('Shot down!') as before. The sequence ends at the respawn.
import { ctx, THREE } from './ctx.js';
import { setView } from './flight.js';
import { makeBoomDetector } from './audio/mix.js';
import { ATM_UNIFORMS } from './sky.js';
import { PREMULT } from './smoke.js';

const NEW = new URLSearchParams(globalThis.location?.search || '').get('jetfx') !== '0';   // ?jetfx=0: the old white vapour, no heat haze (A-B)
const N = 90, LIFE = 1.3;
// wing tips, then canard tips (jet-local: right, up, back)
const TIPS = [new THREE.Vector3(-5.5, -0.22, 4.7), new THREE.Vector3(5.5, -0.22, 4.7), new THREE.Vector3(-2.12, -0.2, -4.25), new THREE.Vector3(2.12, -0.2, -4.25)];
const NOZZLE = new THREE.Vector3(0, -0.3, 9);   // afterburner light position, jet-local (right, up, back)
const AB_GLOW = 2.5;                            // HDR gain of the afterburner halo at full afterburner (x1 at dry thrust): bloom only sees luminance > ~1.4
const trails = [];
const _p = new THREE.Vector3(), _d = new THREE.Vector3(), _c = new THREE.Vector3(), _s = new THREE.Vector3(), _f = new THREE.Vector3();
let sheets = [], cone, light, glowSprite, emitAcc = 0;

// Vapour lit by the sun and the sky (it was constant white, also at dusk) with a soft edge and torn by noise. One program,
// uMode: 0 = tip vortex ribbon (uv.x -1..1 across), 1 = condensation over the wing (uv = span, chord), 2 = transonic cone.
const VAP_VS = /* glsl */`
attribute vec4 color; varying vec2 vUv; varying vec3 vP; varying float vA;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv; vP = position; vA = color.a;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const VAP_FS = /* glsl */`
uniform float uMode, uA, uT; varying vec2 vUv; varying vec3 vP; varying float vA;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float a = uA, n = 0.5;
#ifdef USE_FOG
  #define VN(q) dot(texture2D(atmNoise, q).gba, vec3(0.45, 0.33, 0.22))
#else
  #define VN(q) 0.5
#endif
  if (uMode < 0.5) { n = VN(vP.xz * 0.035 + vP.y * 0.021); float e = 1.0 - vUv.x * vUv.x; a *= vA * e * e * smoothstep(0.18, 0.62, n + 0.5 * vA); }
  else if (uMode < 1.5) {   // born just behind the leading edge, torn into streaks towards the trailing edge, thin at root and tip
    n = VN(vec2(vUv.x * 1.3, vUv.y * 0.35 - uT * 1.7)) * 0.6 + VN(vec2(vUv.x * 3.1 + 0.3, vUv.y * 0.5 - uT * 2.6)) * 0.4;
    a *= smoothstep(0.0, 0.10, vUv.y) * pow(max(1.0 - vUv.y, 0.0), 1.3) * smoothstep(0.0, 0.12, vUv.x) * smoothstep(1.0, 0.82, vUv.x) * smoothstep(0.22, 0.78, n + 0.25 * (1.0 - vUv.y) * uA) * 1.5;
  } else { n = VN(vec2(vUv.x * 2.0, vUv.y * 0.3 + uT * 1.1)); a *= smoothstep(1.0, 0.86, vUv.y) * vUv.y * vUv.y * smoothstep(0.2, 0.7, n + 0.2); }
  if (a < 0.003) discard;
#ifdef USE_FOG
  vec3 c = min(atmAmbSky * 1.25 + atmSunCol * atmSunVis(cameraPosition) * (0.35 + 0.5 * n), vec3(1.2));   // (below the bloom threshold: vapour, not a light)
#else
  vec3 c = vec3(1.0);
#endif
  gl_FragColor = vec4(c, a);
  #include <fog_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);
}`;
const vapourMat = mode => new THREE.ShaderMaterial({ ...PREMULT, side: THREE.DoubleSide, vertexShader: VAP_VS, fragmentShader: VAP_FS,
  uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uMode: { value: mode }, uA: { value: mode ? 0 : 1 }, uT: { value: 0 } }]) });
function white(g) { const n = g.attributes.position.count; g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(4 * n).fill(1), 4)); return g; }

// Heat haze: the final pass (postfx.js FINAL_FS) reads the picture through a flickering lens in a screen-space capsule behind
// the nozzles. Only pixels farther away than the jet stream move, and only towards such pixels: the jet itself stays sharp.
// Costs one branch per pixel outside the capsule. The hook replaces one line of FINAL_FS before it is compiled; if that line
// changes, there is simply no haze.
const HZ_LINE = 'vec2 sUv = min(vUv * uUV, uUVMax);', HZ = { uHzA: { value: new THREE.Vector4() }, uHzB: { value: new THREE.Vector4() }, uHzS: { value: 0 }, uHzT: { value: 0 } };
let hazeOn = false;
function initHaze() {
  const F = ctx.post?.final; if (!NEW || !F?.fragmentShader?.includes(HZ_LINE)) return;
  F.fragmentShader = F.fragmentShader.replace('void main() {', `uniform vec4 uHzA, uHzB; uniform float uHzS, uHzT; uniform sampler2D atmNoise;   // xy = screen position, z = radius, w = distance
vec2 heatHaze(vec2 uv) {
  vec2 as = vec2(uAspect, 1.0), a = (uv - uHzA.xy) * as, ba = (uHzB.xy - uHzA.xy) * as;
  float k = clamp(dot(a, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0), r = mix(uHzA.z, uHzB.z, k), m = length(a - ba * k) / r;
  if (m >= 1.0) return uv;
  float zp = mix(uHzA.w, uHzB.w, k), z0 = tjW(textureLod(tDepth, min(uv * uUV, uUVMax), 0.0).x);
  if (z0 < zp + 1.0) return uv;
  float w = (1.0 - m * m); w *= w * (1.0 - 0.75 * k) * uHzS;
  vec2 q = (uv - uHzA.xy) * as / uHzA.z * 0.05;
  vec2 n = textureLod(atmNoise, q + vec2(uHzT * 0.9, uHzT * 1.3), 0.0).gb + textureLod(atmNoise, q * 2.1 - vec2(uHzT * 1.7, uHzT * 0.8), 0.0).ba - 1.0;
  vec2 t = clamp(uv + n * w * r / as, 0.0, 1.0);
  return tjW(textureLod(tDepth, min(t * uUV, uUVMax), 0.0).x) < zp + 1.0 ? uv : t;
}
void main() {`).replace(HZ_LINE, 'vec2 sUv = min((uHzS > 0.0 ? heatHaze(vUv) : vUv) * uUV, uUVMax);');
  Object.assign(F.uniforms, HZ, { atmNoise: ATM_UNIFORMS.atmNoise }); F.needsUpdate = true; hazeOn = true;
}
function updateHaze(live, eng, ab) {
  if (!hazeOn) return;
  const p = ctx.plane, cam = ctx.camera, lvl = ctx.quality?.level ?? ctx.quality;
  HZ.uHzS.value = 0;
  if (!live || lvl === 'low' || ctx.jet?.visible === false || eng < 0.3) return;
  cam.updateMatrixWorld();
  const f = 0.5 / Math.tan(cam.fov * Math.PI / 360), at = (o, z, r) => {
    _p.set(0, -0.1, z).applyQuaternion(p.q).add(p.pos).applyMatrix4(cam.matrixWorldInverse); const d = -_p.z; if (d < 4) return 0;
    _p.applyMatrix4(cam.projectionMatrix); o.set(_p.x * 0.5 + 0.5, _p.y * 0.5 + 0.5, r / d * f, d); return d; };
  const da = at(HZ.uHzA.value, 8.4, 1.1); if (!da || da > 160) return;
  let L = 11 + 7 * ab; while (L > 1 && !at(HZ.uHzB.value, 8.4 + L, 1.1 + 0.09 * L)) L -= 1.5;   // (the chase camera sits in the jet stream: end it in front of the lens)
  if (L <= 1) return;
  HZ.uHzS.value = (0.045 * Math.min(1, eng) + 0.05 * ab) * (1 - THREE.MathUtils.smoothstep(da, 70, 160));
}

function makeTrail() {
  const pos = new Float32Array(N * 2 * 3), col = new Float32Array(N * 2 * 4);
  const idx = [];
  for (let i = 0; i < N - 1; i++) { const a = 2 * i; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('color', new THREE.BufferAttribute(col, 4).setUsage(THREE.DynamicDrawUsage));
  g.setIndex(idx);
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(N * 4).map((_, i) => i % 4 === 0 ? -1 : i % 4 === 2 ? 1 : 0), 2));
  const m = new THREE.Mesh(g, NEW ? (trails[0]?.m.material ?? vapourMat(0)) : new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true }));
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

// weapons.js explode() creates + disposes one PointsMaterial per burst: its program is compiled on the first explosion
// (a ~30-50 ms hitch) and released again when the last burst has faded, so the next one compiles it again. A hidden
// permanent Points with the same program parameters keeps it alive and lets main.js pre-compile it behind the menu.
function warmExplodeProgram() {
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute([0, -1e5, 0], 3));
  const m = new THREE.PointsMaterial({ size: 8, map: softTex(), color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const p = new THREE.Points(g, m); p.visible = false; p.frustumCulled = false; p.name = 'fx-warm-points';
  ctx.scene.add(p);
}

export async function init() {
  for (let i = 0; i < TIPS.length; i++) trails.push(makeTrail());
  ctx.fx.impact = impact;
  ctx.fx.shockCone = triggerShock;
  warmExplodeProgram();
  initEject();
  initHaze();
  const jet = ctx.jet; if (!jet) return;
  initShock(jet);
  // over-wing condensation sheets (leading edge opaque → trailing edge clear)
  const tex = softTex();
  const mat = NEW ? vapourMat(1) : new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, color: 0xf4f8ff });
  for (const sx of [-1, 1]) {
    const g = new THREE.BufferGeometry();
    // root LE, tip LE, tip TE, root TE (slightly above the upper skin)
    const v = [sx * 1.0, 0.05, -1.9, sx * 5.3, 0.05, 3.3, sx * 5.3, 0.35, 4.6, sx * 1.0, 0.4, 5.4];
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const m = new THREE.Mesh(white(g), mat); m.renderOrder = 4; jet.add(m); sheets.push(m);
  }
  // transonic vapour cone around the fuselage
  const cg = new THREE.CylinderGeometry(1.3, 4.2, 6, 24, 1, true).rotateX(Math.PI / 2);
  const cm = NEW ? vapourMat(2) : new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, map: softTex() });
  cone = new THREE.Mesh(white(cg), cm); cone.position.set(0, 0, 0.5); cone.visible = false; cone.renderOrder = 4; jet.add(cone);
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
  _p.copy(tipLocal).applyQuaternion(plane.q).add(plane.pos);
  // discontinuity (respawn, teleport, replay jump): a segment far longer than one emission step at Mach 2 -> start a new trail
  if (tr.n && Math.hypot(_p.x - tr.pts[0], _p.y - tr.pts[1], _p.z - tr.pts[2]) > 60) tr.n = 0;
  if (emit) {
    // shift (newest at index 0)
    tr.pts.copyWithin(3, 0, (N - 1) * 3); tr.age.copyWithin(1, 0, N - 1); tr.inten.copyWithin(1, 0, N - 1);
    tr.pts[0] = _p.x; tr.pts[1] = _p.y; tr.pts[2] = _p.z; tr.age[0] = 0; tr.inten[0] = inten;
    tr.n = Math.min(N, tr.n + 1);
  } else if (tr.n) {
    // keep the head attached to the wing tip between emissions
    tr.pts[0] = _p.x; tr.pts[1] = _p.y; tr.pts[2] = _p.z; tr.inten[0] = inten;
  }
  let alive = false, cut = tr.n;
  const w = ctx.wind;
  cam.getWorldDirection(_f);
  const cp = cam.position;
  for (let i = 0; i < N; i++) {
    const k = i * 3, j = i * 6, c = i * 8;
    if (i < tr.n && i < cut) {
      // the chase camera flies in the jet's own wake: from the first point that is close to the camera or behind its view
      // plane on, the rest of the ribbon is not drawn (a segment crossing the near plane projects to a screen-filling wedge)
      const dx = tr.pts[k] - cp.x, dy = tr.pts[k + 1] - cp.y, dz = tr.pts[k + 2] - cp.z;
      if (dx * _f.x + dy * _f.y + dz * _f.z < 8 || dx * dx + dy * dy + dz * dz < 18 * 18) cut = i;
    }
    if (i >= tr.n || i >= cut) {   // unused / cut tail: collapse onto the last drawn pair (zeros would stretch a triangle to the world origin)
      tr.col[c + 3] = tr.col[c + 7] = 0;
      const last = Math.min(tr.n, cut) - 1;
      if (last >= 0) { for (let q = 0; q < 6; q++) tr.pos[j + q] = tr.pts[last * 3 + (q % 3)]; } else tr.pos.fill(0, j, j + 6);
      continue;
    }
    if (i > 0 && w) { tr.pts[k] += w.x * dt; tr.pts[k + 1] += w.y * dt; tr.pts[k + 2] += w.z * dt; }
    // ribbon direction & camera-facing side vector
    const a = Math.max(0, i - 1), b = Math.min(tr.n - 1, i + 1);
    _d.set(tr.pts[b * 3] - tr.pts[a * 3], tr.pts[b * 3 + 1] - tr.pts[a * 3 + 1], tr.pts[b * 3 + 2] - tr.pts[a * 3 + 2]);
    _c.set(cp.x - tr.pts[k], cp.y - tr.pts[k + 1], cp.z - tr.pts[k + 2]);
    const camD = _c.length();
    _s.crossVectors(_d, _c); const l = _s.length();
    const t = tr.age[i] / LIFE, half = Math.min(NEW ? 0.14 + Math.sqrt(t) * 0.75 : 0.25 + t * 1.4, camD * 0.012);   // width cap: <= ~1.4 deg on screen
    if (l > 1e-6) _s.multiplyScalar(half / l); else _s.set(0, half, 0);
    tr.pos[j] = tr.pts[k] + _s.x; tr.pos[j + 1] = tr.pts[k + 1] + _s.y; tr.pos[j + 2] = tr.pts[k + 2] + _s.z;
    tr.pos[j + 3] = tr.pts[k] - _s.x; tr.pos[j + 4] = tr.pts[k + 1] - _s.y; tr.pos[j + 5] = tr.pts[k + 2] - _s.z;
    // fade out right next to the camera: in a hard pull the lagging chase camera sits in the jet's own wake, and a ribbon
    // passing within a few metres would fill the screen with a white wedge
    const al = Math.max(0, 1 - t) * tr.inten[i] * 0.75 * Math.min(1, i / 2 + 0.3) * THREE.MathUtils.smoothstep(camD, 18, 45);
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
  updateShock(dt);   // also while paused: a cone triggered in photo mode still plays / holds
  updateHaze(live, p.engine ?? 0, Math.max(0, Math.min(1, ((p.engine ?? 0) - 1.02) / 0.48)));   // (paused too: the photo camera moves)
  if (g.paused && g.mode) return;
  HZ.uHzT.value = now % 100;
  if (shockWatch.step(p, g, dt)) triggerShock(shockStrength(p));
  updateEject(dt);
  const agl = live ? p.pos.y - ctx.world.heightAt(p.pos.x, p.pos.z) : 1e9;
  // vapour intensity: G and AoA driven; thinner air → less condensation; nothing on the ground
  const humid = 1 - 0.6 * THREE.MathUtils.smoothstep(p.pos.y, 3000, 10000);
  const vap = live && !p.onGround && p.speed > 70
    ? Math.min(1, Math.max(THREE.MathUtils.smoothstep(p.gLoad, 3.8, 7), THREE.MathUtils.smoothstep(p.aoa, 13, 21)) * humid) : 0;
  emitAcc += dt;
  const emit = emitAcc > 1 / 75; if (emit) emitAcc = 0;
  // canard tips: thinner vortices that need a harder pull (≈ 5 g on) than the wing tips
  const vapC = live && !p.onGround && p.speed > 90 ? 0.8 * THREE.MathUtils.smoothstep(p.gLoad, 5, 8) * humid : 0;
  for (let i = 0; i < trails.length; i++) {
    const v = i < 2 ? vap : vapC;
    updateTrail(trails[i], TIPS[i], v, dt, emit && (v > 0 || trails[i].n > 0), p, ctx.camera);
  }
  if (!sheets.length) return;
  // over-wing condensation flickers with G
  const sv = live && !p.onGround ? THREE.MathUtils.smoothstep(p.gLoad, 5, 8.5) * humid : 0;
  if (NEW) { const U = sheets[0].material.uniforms; U.uA.value = sv * 0.75; U.uT.value = now % 100; }
  else sheets[0].material.opacity = sv * (0.28 + 0.08 * Math.sin(now * 40));
  for (const s of sheets) s.visible = sv > 0.01;
  // transonic cone: M 0.96..1.04 at low/mid altitude
  const m = p.mach || 0, cv = live ? Math.max(0, 1 - Math.abs(m - 1.0) / 0.045) * (1 - THREE.MathUtils.smoothstep(p.pos.y, 2500, 8000)) : 0;
  cone.visible = cv > 0.01; 
  if (NEW) { cone.material.uniforms.uA.value = cv * 0.5; cone.material.uniforms.uT.value = now % 100; } else cone.material.opacity = cv * (0.22 + 0.05 * Math.sin(now * 33));
  // afterburner glow (brighter in dim light / close to the ground). The halo colour is HDR (linear, before tone mapping): the bloom
  // pass only picks up luminance above ~1.4, so the gain ramps with the afterburner level (x1 at dry thrust = no bloom, AB_GLOW at full AB).
  const ab = live ? Math.max(0, Math.min(1, ((p.engine ?? 0) - 1.02) / 0.48)) : 0;
  const flick = 0.85 + 0.15 * Math.sin(now * 53) * Math.sin(now * 31);
  if (NEW) {   // (the plume itself is bright now: the halo only stands for the light scattered in the air, strong in the dark)
    const nf = Math.max(0, Math.min(1, ctx.timeOfDay?.nightFactor || 0));
    glowSprite.material.opacity = ab * (0.10 + 0.5 * nf) * flick; glowSprite.material.color.setScalar(1 + ab * nf); glowSprite.scale.setScalar(3 + ab * 3);
  } else {
    glowSprite.material.opacity = ab * 0.85 * flick + (live ? Math.min(1, p.engine || 0) * 0.08 : 0);
    glowSprite.material.color.setScalar(1 + (AB_GLOW - 1) * ab);
    glowSprite.scale.setScalar(3 + ab * 3);
  }
  // point light: always in the scene (see init), so "off" means intensity 0 - afterburner off, jet hidden (cockpit view / crash) or low
  // quality (ctx.quality from the perf module). It follows the nozzle in world space (plane pose = jet pose this frame).
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.level;
  const useLight = lvl !== 'low' && ctx.jet?.visible !== false;
  light.position.copy(NOZZLE).applyQuaternion(p.q).add(p.pos);
  light.intensity = useLight ? ab * 260 * flick * (agl < 120 ? 1.5 : 1) : 0;
}

// =====================================================================================================================
// Supersonic shock cone (Mach 1 crossing)
// =====================================================================================================================
// Same detection as audio.js' sonic boom: makeBoomDetector() (on 1.0, re-arm below 0.97), stepped only in a live, unpaused game,
// not on the ground, with mach 0 for a dead plane, and reset on a teleport / respawn jump (> 64 m in one frame).
export function makeShockWatch(det = makeBoomDetector()) {
  let px = 0, py = 0, pz = 0, seen = false;
  return {
    det,
    reset() { det.reset(); seen = false; },
    step(p, game, dt) {
      if (!p || !game?.mode || game.paused) return false;
      const moved = Math.hypot(p.pos.x - px, p.pos.y - py, p.pos.z - pz); px = p.pos.x; py = p.pos.y; pz = p.pos.z;
      if (!seen || moved > 400 * Math.max(dt, 0.016) * 10) det.reset();
      seen = true;
      return !p.onGround && det.step(p.alive !== false ? p.mach || 0 : 0);
    },
  };
}
const shockWatch = makeShockWatch();
// visibility: the transonic cone's altitude fade (full below 2.5 km, gone by 8 km - a faint floor so the event still reads up high)
// times humidity (weather.js: fog sea, rain, snow, overcast = moist; Föhn = dry)
export function shockStrength(p, wx = ctx.weather?.state) {
  const ss = THREE.MathUtils.smoothstep;
  const alt = 0.12 + 0.88 * (1 - ss(p.pos.y, 2500, 8000));
  let wet = 0.8;
  if (wx) wet = Math.min(1.25, Math.max(0.45, 0.8 + 0.4 * Math.max(wx.fog || 0, wx.rain || 0, wx.snowfall || 0, wx.deckFog || 0) + 0.15 * (wx.grey || 0) - 0.3 * ss(wx.wFoehn ?? 1, 1, 3.2)));
  return alt * wet;
}
const SHOCK_DUR = 0.85;
// two shells: a narrow bell from the canopy, a wide one around the wing roots (jet-local z0 = start, len, r0 -> r1)
const SHOCK_SHELLS = [{ z0: -3.6, len: 6.5, r0: 0.9, r1: 3.4, a: 0.7, d: 0.06 }, { z0: -0.6, len: 8.5, r0: 1.6, r1: 6.6, a: 1, d: 0 }];
const SHOCK = { t: 99, s: 0, hold: -1, n: 0, meshes: [] };   // n = triggers so far (debug)
const SHOCK_VS = /* glsl */`
uniform float uT; uniform vec4 uShape;   // z0, len, r0, r1
varying vec3 vN, vV; varying vec2 vUv;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  // uv.x = angle around the axis, uv.y = 0 front .. 1 back. The bell expands outwards and stretches backwards with age.
  float s = uv.y, e = 1.0 - (1.0 - uT) * (1.0 - uT);
  float r = (uShape.z + (uShape.w - uShape.z) * (1.0 - pow(1.0 - s, 2.2))) * (1.0 + 0.55 * e + 0.25 * e * s);
  float a = uv.x * 6.2831853;
  vec3 p = vec3(cos(a) * r, sin(a) * r * 0.86, uShape.x + s * uShape.y * (1.0 + 0.6 * e) + 2.5 * e);
  // outward normal of the surface of revolution (dr/dz slope)
  float dr = (uShape.w - uShape.z) * 2.2 * pow(1.0 - s, 1.2) / (uShape.y * (1.0 + 0.6 * e));
  vec3 nl = normalize(vec3(cos(a), sin(a) / 0.86, -dr));
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vN = normalize(mat3(modelMatrix) * nl); vV = normalize(cameraPosition - wp.xyz); vUv = uv;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const SHOCK_FS = /* glsl */`
uniform float uA, uT, uSeed;
varying vec3 vN, vV; varying vec2 vUv;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
float shkHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
// value noise, periodic in x (period P cells: seamless around the cone)
float shkNoise(vec2 p, float P) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, P), x1 = mod(i.x + 1.0, P);
  return mix(mix(shkHash(vec2(x0, i.y)), shkHash(vec2(x1, i.y)), f.x), mix(shkHash(vec2(x0, i.y + 1.0)), shkHash(vec2(x1, i.y + 1.0)), f.x), f.y);
}
void main() {
  #include <logdepthbuf_fragment>
  float s = vUv.y;
  // thin shell: brighter where the view grazes it (fresnel), a faint veil face-on
  float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float rim = pow(f, 2.5) * 0.85 + 0.12;
  // crisp shock front, wispy trailing edge that dissolves forward as the cone ages
  float front = smoothstep(0.0, 0.06 + 0.25 * uT, s);
  float back = 1.0 - smoothstep(0.25 - 0.15 * uT, 0.95 - 0.35 * uT, s);
  // streamwise streaks + patchy noise (periodic around the axis: no seam)
  vec2 q = vec2(vUv.x * 24.0, s * 3.0 - uT * 2.5 + uSeed);
  float n = shkNoise(q, 24.0) * 0.6 + shkNoise(vec2(q.x * 2.0, q.y * 2.3 + 7.0), 48.0) * 0.4;
  float a = uA * rim * front * back * smoothstep(0.15, 0.75, n + 0.25 - 0.35 * uT);
#ifdef USE_FOG
  vec3 c = atmAmbSky * 1.5 + atmSunCol * 0.85 + vec3(0.35);
#else
  vec3 c = vec3(1.2);
#endif
  c = min(c, vec3(1.3));   // stays below the bloom threshold: vapour, not a light
  gl_FragColor = vec4(c, a);
  #include <fog_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);   // premultiplied
}`;
function initShock(jet) {
  // unit lathe grid: uv only matters (the vertex shader builds the bell); 48 around x 16 along
  const geo = new THREE.PlaneGeometry(1, 1, 48, 16);
  const base = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uA: { value: 0 }, uT: { value: 0 }, uSeed: { value: 0 }, uShape: { value: new THREE.Vector4() } }]),
    vertexShader: SHOCK_VS, fragmentShader: SHOCK_FS, fog: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  SHOCK_SHELLS.forEach((sh, i) => {
    const mat = i ? base.clone() : base;
    mat.uniforms.uShape.value.set(sh.z0, sh.len, sh.r0, sh.r1);
    const m = new THREE.Mesh(geo, mat);
    m.visible = false; m.frustumCulled = false; m.renderOrder = 4; m.name = 'fx-shock-cone';
    m.userData.shell = sh;
    jet.add(m); SHOCK.meshes.push(m);
  });
}
function triggerShock(strength = 1, hold) {
  SHOCK.s = Math.max(0, +strength || 0); SHOCK.t = 0; SHOCK.n++;
  SHOCK.hold = typeof hold === 'number' ? THREE.MathUtils.clamp(hold, 0, 1) : hold === true ? 0.22 : -1;
  for (const m of SHOCK.meshes) m.material.uniforms.uSeed.value = Math.random() * 50;
  updateShock(0);
}
triggerShock.clear = () => { SHOCK.t = 99; SHOCK.hold = -1; updateShock(0); };
triggerShock.state = SHOCK;
function updateShock(dt) {
  if (!SHOCK.meshes.length) return;
  if (SHOCK.hold < 0) SHOCK.t += dt / SHOCK_DUR;
  const t = SHOCK.hold >= 0 ? SHOCK.hold : SHOCK.t, on = t < 1 && SHOCK.s > 0;
  for (const m of SHOCK.meshes) {
    m.visible = on;
    if (!on) continue;
    const sh = m.userData.shell, tt = THREE.MathUtils.clamp((t - sh.d) / (1 - sh.d), 0, 1);
    // pops in within ~50 ms, then fades (ease-out)
    const env = t < sh.d ? 0 : THREE.MathUtils.smoothstep(tt, 0, 0.06) * Math.pow(1 - tt, 1.6);
    const U = m.material.uniforms;
    U.uT.value = tt; U.uA.value = Math.min(1.25, SHOCK.s) * sh.a * env * 0.72;
  }
}

// =====================================================================================================================
// Cannon impacts
// =====================================================================================================================
const rr = (a, b) => a + Math.random() * (b - a);
function impact(pos, surface) {
  const E = ctx.bombs?.emit;
  if (!E) { ctx.fx.explode(pos, 8, 8, surface === 'water' ? 0xffffff : 0xc8b89a, 15); return; }
  const d = ctx.camera.position.distanceTo(pos);
  if (d > 4000) return;   // a few pixels at most
  const x = pos.x, y = pos.y, z = pos.z;
  if (surface === 'water') {
    for (let i = 0; i < 7; i++)   // spray column
      E(x + rr(-0.6, 0.6), y + 0.2, z + rr(-0.6, 0.6), rr(-1.8, 1.8), rr(9, 22), rr(-1.8, 1.8), rr(0.8, 1.5), rr(1, 1.6), rr(4, 7), 0.86, 0.89, 0.92, 0.85, 0, 0, 0.7, -9.8);
    for (let i = 0; i < 4; i++) {   // mist spreading over the surface
      const a = rr(0, 6.283), v = rr(3, 7);
      E(x, y + 0.4, z, Math.cos(a) * v, rr(0.5, 1.5), Math.sin(a) * v, rr(1.6, 2.6), 1.5, rr(5, 8), 0.82, 0.85, 0.88, 0.4, 0, 0, 1.2, 0);
    }
    return;
  }
  const roof = surface === 'roof';
  for (let i = 0; i < (roof ? 5 : 3); i++) {   // sparks (white-hot → orange)
    const v = rr(14, 34);
    E(x, y + 0.3, z, rr(-0.8, 0.8) * v, rr(0.3, 1) * v, rr(-0.8, 0.8) * v, rr(0.25, 0.55), 1.4, 0.6, 0.3, 0.12, 0.05, 1, 1, 3, 0.4, -9.8);
  }
  const l = roof ? 0.42 : 0.36;   // dust: soil brown on the ground, grey plaster / tiles on roofs; a dirt spurt + a slower cloud
  E(x, y + 0.5, z, rr(-1, 1), rr(12, 20), rr(-1, 1), rr(0.9, 1.4), 1.5, rr(6, 9), roof ? l : l * 1.15, l, roof ? l : l * 0.78, 0.75, 0, 0, 1.2, -9);
  for (let i = 0; i < 3; i++)
    E(x + rr(-0.8, 0.8), y + 0.5, z + rr(-0.8, 0.8), rr(-3, 3), rr(3, 8), rr(-3, 3), rr(1.4, 2.6), 2, rr(8, 13), roof ? l : l * 1.15, l, roof ? l : l * 0.78, 0.6, 0, 0, 1.5, -2);
}

// =====================================================================================================================
// Ejection: doomed jet → seat → parachute
// =====================================================================================================================
const EJECT_WINDOW = 3, JET_LOST_T = 10, DEPLOY_T = 1.4, DEPLOY_DUR = 1.2, ROCKET_T = 0.35, ROCKET_ACC = 120;
const K_SEAT = 0.0037, K_CHUTE = 9.81 / 36, K_CANOPY = 0.004;   // drag 0.5·ρ·Cd·A/m per metre: seat + pilot, open chute (6 m/s sink), canopy
const V3 = THREE.Vector3;
const EJ = { phase: 'idle', t: 0, deploy: 0, landed: false, deadSeen: false, glass: [], camPos: new V3(), camQ: new THREE.Quaternion(), camInit: false,
  seat: { pos: new V3(), vel: new V3(), w: new V3(), free: false }, canopy: { pos: new V3(), vel: new V3(), w: new V3() },
  pilot: { pos: new V3(), vel: new V3(), up: new V3(0, 1, 0), yaw: 0 } };
let ejGroup, canopyMesh, seatMesh, pilotMesh, chuteMesh, linesMesh, rocketSprite;
const _ea = new V3(), _eb = new V3(), _em = new THREE.Matrix4(), _eq = new THREE.Quaternion(), _eu = new V3(0, 1, 0);

function initEject() {
  ejGroup = new THREE.Group(); ejGroup.visible = false; ctx.scene.add(ejGroup);
  const dark = new THREE.MeshStandardMaterial({ color: 0x2b2d30, roughness: 0.7, metalness: 0.3 });
  const suit = new THREE.MeshStandardMaterial({ color: 0x4d5a3c, roughness: 0.85 });
  const helmet = new THREE.MeshStandardMaterial({ color: 0xe8e6de, roughness: 0.4 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x9fb0be, roughness: 0.08, metalness: 0.5, transparent: true, opacity: 0.45, side: THREE.DoubleSide });
  // canopy: half shell along z with a dark frame rim
  canopyMesh = new THREE.Group();
  canopyMesh.add(new THREE.Mesh(new THREE.CylinderGeometry(0.48, 0.48, 3.1, 14, 1, true, -Math.PI / 2, Math.PI).rotateX(Math.PI / 2), glass));
  canopyMesh.add(new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.06, 3.1), dark));
  // seat (separates when the chute opens)
  seatMesh = new THREE.Group();
  seatMesh.add(new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.95, 0.16).translate(0, 0.45, 0.22), dark));
  seatMesh.add(new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.24, 0.24).translate(0, 1.0, 0.2), dark));
  seatMesh.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.1, 0.5).translate(0, 0, 0), dark));
  // pilot (sitting while in the seat, hanging under the chute later: same mesh)
  pilotMesh = new THREE.Group();
  pilotMesh.add(new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.42, 4, 8).translate(0, 0.45, 0), suit));
  pilotMesh.add(new THREE.Mesh(new THREE.SphereGeometry(0.15, 12, 8).translate(0, 0.95, 0), helmet));
  for (const sx of [-1, 1]) pilotMesh.add(new THREE.Mesh(new THREE.CapsuleGeometry(0.07, 0.5, 3, 6).translate(sx * 0.1, -0.1, 0), suit));
  // parachute: orange / white gores, open at the bottom; rigging lines to the harness
  const cg = new THREE.SphereGeometry(4.2, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2.3).scale(1, 0.62, 1);
  const col = new Float32Array(cg.attributes.position.count * 3), pa = cg.attributes.position;
  for (let i = 0; i < pa.count; i++) {
    const gore = Math.floor(((Math.atan2(pa.getZ(i), pa.getX(i)) + Math.PI) / (Math.PI * 2)) * 16 + 0.5) % 2;
    const c = gore ? [0.95, 0.42, 0.08] : [0.93, 0.92, 0.88]; col.set(c, i * 3);
  }
  cg.setAttribute('color', new THREE.BufferAttribute(col, 3));
  chuteMesh = new THREE.Mesh(cg, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide }));
  const lp = [];
  for (let k = 0; k < 12; k++) { const a = k / 12 * Math.PI * 2; lp.push(0, 1.0, 0, Math.cos(a) * 4.0, 7.2, Math.sin(a) * 4.0); }
  const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
  linesMesh = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x3a3a3a, transparent: true, opacity: 0.7 }));
  const rTex = radialTex([[0, 'rgba(255,240,210,1)'], [0.3, 'rgba(255,170,80,0.6)'], [1, 'rgba(255,110,30,0)']]);
  rocketSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: rTex, color: new THREE.Color(4, 2.6, 1.4), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
  rocketSprite.scale.set(2.4, 2.4, 1);
  ejGroup.add(canopyMesh, seatMesh, pilotMesh, chuteMesh, linesMesh, rocketSprite);
  for (const o of ejGroup.children) o.visible = false;
  ctx.eject = { get phase() { return EJ.phase; }, get t() { return EJ.t; }, window: EJECT_WINDOW, doom, eject, state: EJ };
  ctx.input.onPress(code => { if (code === 'KeyJ' && EJ.phase === 'doomed' && !ctx.game.paused) eject(); });   // own key: E is rudder
  ctx.resetHooks.push(endEject);
  // master caution (main.js flashes + beeps it): EJECT during the window; threats.js stays quiet while doomed
  const prevWarn = ctx.warning;
  ctx.warning = () => (EJ.phase === 'doomed' && ctx.plane.alive ? 'EJECT · J' : '') || prevWarn?.() || '';
}
function jetGlass(show) {
  const jet = ctx.jet; if (!jet) return;
  if (!EJ.glass.length) jet.traverse(o => { if (o.isMesh && o.material?.isMeshPhysicalMaterial && o.material.transparent && o.material.clearcoat > 0) EJ.glass.push(o); });
  for (const m of EJ.glass) m.visible = show;
}
function doom() {
  const p = ctx.plane, g = ctx.game;
  if (!g.mode || !p.alive || p.onGround || p.doomed || EJ.phase !== 'idle') return false;
  p.doomed = true; p.doomRoll = Math.random() < 0.5 ? -1 : 1;
  EJ.phase = 'doomed'; EJ.t = 0;
  ctx.showMsg('', 0.01);   // the EJECT box (hud.js) + master caution carry the prompt
  ctx.audio.tone(700, 700, 0.5, 0.1, 'square');
  return true;
}
function eject() {
  const p = ctx.plane;
  if (EJ.phase !== 'doomed' || !p.alive) return;
  EJ.phase = 'ejected'; EJ.t = 0; EJ.deploy = 0; EJ.landed = false; EJ.deadSeen = false; EJ.camInit = false;
  if (ctx.game.view === 'cockpit') setView('chase');
  jetGlass(false);
  // canopy jettison: thrown up and back, tumbling
  const c = EJ.canopy;
  c.pos.set(0, 0.85, -3.4).applyQuaternion(p.q).add(p.pos);
  c.vel.copy(p.vel).addScaledVector(p.up, 16).addScaledVector(p.right, rr(-3, 3));
  c.w.set(rr(2, 4), rr(-1, 1), rr(-2, 2));
  canopyMesh.position.copy(c.pos); canopyMesh.quaternion.copy(p.q); canopyMesh.visible = true;
  // seat + pilot leave the cockpit along the jet's up axis
  const s = EJ.seat;
  s.pos.set(0, 0.35, -3.25).applyQuaternion(p.q).add(p.pos);
  s.vel.copy(p.vel).addScaledVector(p.up, 18); s.free = false; s.w.set(rr(-1, 1), rr(-1, 1), rr(-1, 1));
  EJ.pilot.up.copy(p.up); EJ.pilot.yaw = Math.atan2(-p.fwd.x, -p.fwd.z);
  seatMesh.quaternion.copy(p.q); seatMesh.visible = pilotMesh.visible = rocketSprite.visible = true;
  chuteMesh.visible = linesMesh.visible = false; chuteMesh.scale.setScalar(0.01);
  ejGroup.visible = true;
  ctx.audio.burst(0.12, 2400, 'highpass', 0.6);                    // canopy charge
  ctx.audio.burst(0.6, 900, 'bandpass', 0.5); ctx.audio.tone(180, 90, 0.5, 0.12, 'sawtooth');   // seat rocket
  ctx.showMsg('🪂 EJECT EJECT', 2);
  ctx.emit('eject', { speed: p.speed, alt: p.pos.y });
}
function endEject() {
  if (EJ.phase === 'idle' && !ejGroup?.visible) return;
  EJ.phase = 'idle'; EJ.t = 0;
  if (ctx.plane) ctx.plane.doomed = false;
  if (ejGroup) { ejGroup.visible = false; for (const o of ejGroup.children) o.visible = false; }
  jetGlass(true);
}
// drag towards the air mass, clamped so a big k·v·dt can never reverse the motion
function drag(v, k, dt) {
  const w = ctx.wind;
  _ea.set(v.x - (w?.x || 0), v.y - (w?.y || 0), v.z - (w?.z || 0));
  const s = _ea.length(); if (s < 1e-4) return;
  const dv = Math.min(k * s * s * dt, s);
  v.addScaledVector(_ea, -dv / s);
}
function updateEject(dt) {
  const p = ctx.plane, g = ctx.game;
  if (EJ.phase === 'idle') return;
  if (!g.mode) { endEject(); return; }
  EJ.t += dt;
  if (EJ.phase === 'doomed') {
    if (!p.alive) { EJ.phase = 'idle'; p.doomed = false; return; }   // hit the ground before ejecting
    if (EJ.t >= EJECT_WINDOW) { EJ.phase = 'idle'; p.doomed = false; ctx.crash('Shot down!'); }
    return;
  }
  // ---- ejected
  p.danger = false; p.stall = false;   // nobody on board: no PULL UP / STALL for the empty jet
  if (p.alive && !p.doomed) { endEject(); return; }   // respawned
  if (p.alive && EJ.t > JET_LOST_T) { p.doomed = false; ctx.crash('Jet lost'); }   // still spiralling high up: it breaks up
  if (!p.alive && !EJ.deadSeen) {   // the empty jet is down: keep watching the pilot a little longer before the respawn
    EJ.deadSeen = true; p.deadT = Math.max(p.deadT, 6);
    ctx.showMsg('🪂 Pilot ejected safely<br><span style="font-size:20px">jet lost – replacement on the way…</span>', 5);
  }
  const h = ctx.world.heightAt;
  const c = EJ.canopy;
  if (canopyMesh.visible) {
    c.vel.y -= 9.81 * dt; drag(c.vel, K_CANOPY, dt); c.pos.addScaledVector(c.vel, dt);
    canopyMesh.position.copy(c.pos); canopyMesh.rotation.x += c.w.x * dt; canopyMesh.rotation.y += c.w.y * dt; canopyMesh.rotation.z += c.w.z * dt;
    if (c.pos.y < h(c.pos.x, c.pos.z)) canopyMesh.visible = false;
  }
  const s = EJ.seat, pl = EJ.pilot, E = ctx.bombs?.emit;
  if (!s.free) {
    // seat + pilot: rocket, then drag; the chute opens after DEPLOY_T once the speed has bled off (or at the latest 3 s)
    if (EJ.t < ROCKET_T) {
      s.vel.addScaledVector(pl.up, ROCKET_ACC * dt);
      rocketSprite.position.copy(s.pos).addScaledVector(pl.up, -0.6);
      if (E) for (let i = 0; i < 3; i++) E(s.pos.x, s.pos.y - 0.5, s.pos.z, rr(-2, 2), rr(-2, 2), rr(-2, 2), rr(1.5, 2.5), 0.8, rr(3, 5), 0.85, 0.85, 0.86, 0.55, 0.4, 0.15, 1.5, 0);
    } else rocketSprite.visible = false;
    s.vel.y -= 9.81 * dt; drag(s.vel, K_SEAT, dt); s.pos.addScaledVector(s.vel, dt);
    seatMesh.position.copy(s.pos); pilotMesh.position.copy(s.pos).addScaledVector(pl.up, 0.25); pilotMesh.quaternion.copy(seatMesh.quaternion);
    seatMesh.rotation.x += s.w.x * dt * 0.3; seatMesh.rotation.z += s.w.z * dt * 0.3;
    pl.pos.copy(s.pos); pl.vel.copy(s.vel);
    const spd = s.vel.length();
    if (EJ.t > DEPLOY_T && (spd < 110 || EJ.t > 3)) {
      s.free = true; chuteMesh.visible = linesMesh.visible = true;
      s.vel.addScaledVector(pl.up, -4); s.w.set(rr(-3, 3), rr(-3, 3), rr(-3, 3));
      ctx.audio.burst(0.5, 500, 'lowpass', 0.4);   // canopy snatch
    }
  } else {
    // seat tumbles away
    if (seatMesh.visible) {
      s.vel.y -= 9.81 * dt; drag(s.vel, K_SEAT * 0.6, dt); s.pos.addScaledVector(s.vel, dt);
      seatMesh.position.copy(s.pos); seatMesh.rotation.x += s.w.x * dt; seatMesh.rotation.y += s.w.y * dt; seatMesh.rotation.z += s.w.z * dt;
      if (s.pos.y < h(s.pos.x, s.pos.z)) seatMesh.visible = false;
    }
    // pilot under the chute
    EJ.deploy = Math.min(1, EJ.deploy + dt / DEPLOY_DUR);
    const k = K_SEAT + (K_CHUTE - K_SEAT) * EJ.deploy * EJ.deploy;
    const gy = h(pl.pos.x, pl.pos.z);
    if (!EJ.landed) {
      pl.vel.y -= 9.81 * dt; drag(pl.vel, k, dt); pl.pos.addScaledVector(pl.vel, dt);
      if (pl.pos.y <= gy + 0.9) { pl.pos.y = gy + 0.9; pl.vel.set(0, 0, 0); EJ.landed = true; EJ.landT = EJ.t; }
    }
    pl.yaw += dt * 0.15;
    const sway = Math.sin(EJ.t * 1.3) * 0.08 * EJ.deploy;
    _eq.setFromAxisAngle(_eu, pl.yaw); pilotMesh.quaternion.copy(_eq); pilotMesh.rotateZ(sway);
    pilotMesh.position.copy(pl.pos);
    // the chute inflates (wide first, then tall), collapses beside the pilot after landing
    const inf = EJ.deploy, col = EJ.landed ? Math.min(1, (EJ.t - EJ.landT) / 2) : 0;
    chuteMesh.scale.set(0.15 + 0.85 * inf, (0.05 + 0.95 * inf * inf) * (1 - 0.9 * col), 0.15 + 0.85 * inf);
    chuteMesh.position.copy(pl.pos); chuteMesh.position.y += 7.2 * (1 - 0.85 * col); chuteMesh.position.x += 3 * col;
    chuteMesh.quaternion.copy(pilotMesh.quaternion);
    linesMesh.position.copy(pl.pos); linesMesh.quaternion.copy(pilotMesh.quaternion);
    linesMesh.scale.set(inf, (0.1 + 0.9 * inf) * (1 - 0.85 * col), inf);
  }
  ejectCamera(dt);
}
// chase camera on the pilot: starts where the jet camera was, swings out to the side, keeps the chute in frame
function ejectCamera(dt) {
  const cam = ctx.camera, pl = EJ.pilot, w = ctx.wind;
  // own position + attitude state: flight.js rewrites the camera every frame (chase on the empty jet / crash camera)
  if (!EJ.camInit) { EJ.camPos.copy(cam.position); EJ.camQ.copy(cam.quaternion); EJ.camInit = true; }
  const R = 16 + 10 * EJ.deploy, a = pl.yaw + 2.2 + EJ.t * 0.08;
  _eb.set(pl.pos.x + Math.sin(a) * R - (w?.x || 0) * 0.5, pl.pos.y + 2 + 3 * EJ.deploy, pl.pos.z + Math.cos(a) * R - (w?.z || 0) * 0.5);
  _eb.y = Math.max(_eb.y, ctx.world.heightAt(_eb.x, _eb.z) + 3);
  // follow tightly while the seat is fast, softly under the chute
  EJ.camPos.lerp(_eb, 1 - Math.exp(-dt * (EJ.seat.free ? 2.5 : 6)));
  if (!EJ.seat.free) EJ.camPos.addScaledVector(EJ.seat.vel, dt);
  cam.position.copy(EJ.camPos);
  _ea.copy(pl.pos); _ea.y += 2.5 * EJ.deploy;
  _em.lookAt(cam.position, _ea, _eu);
  EJ.camQ.slerp(_eq.setFromRotationMatrix(_em), 1 - Math.exp(-dt * 6));
  cam.quaternion.copy(EJ.camQ);
  cam.updateMatrixWorld();
}
