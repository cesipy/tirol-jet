// Airshow kit: Red-White-Red aerobatic smoke (key 1) and parachute illumination flares (key 2).
//
// Smoke: left wing tip red, tail white, right wing tip red (Austrian flag order). Emitted by DISTANCE flown (not per
// frame) as capsule-shaped camera-facing ribbon segments: each instance spans from the newly emitted point back to the
// previous one, so fast flight leaves no gaps and turn geometry reads as one continuous tube. All segments live in ONE
// GPU-animated instanced ring buffer (one draw call): position = p0 + drift·age (wind at emission), radius grows over
// ~25-40 s, opacity per segment is derived from the overlap count so the trail stays even (no beads at the joints).
// Lit by the sun with the sky.js atmosphere (ATMOS_GLSL / ATM_UNIFORMS: ambient, terrain shadow, aerial perspective), plus
// the warm light of burning illumination flares. Simulation time only advances while the game runs: in photo mode (O,
// game paused) the trails freeze in place.
//
// Illumination flares: each press of 2 drops one (stock STOCK per sortie, cooldown COOLDOWN s) from under the jet: short
// ballistic fall with drag, ignition, chute deploys, slow descent drifting with ctx.wind, burns ~20 s, sputters out.
// Light: a small FIXED pool of PointLights (always in the scene, intensity 0 when idle, so the light count - and every lit
// material's program - never changes) assigned each frame to the brightest / nearest burning flares, plus an HDR glow
// sprite, a smoke trail (same ring buffer, own region) and a faint parachute mesh. Never below the terrain.
//
// ctx.illumFlares = {
//   list,                      active flares [{pos: Vector3, t, life, radius}] (t = s since the drop, life = s until burnt out)
//   illuminates(pos) → bool    true if a burning flare is within its illumination radius (horizontal, × its intensity)
//   light(pos) → 0..1          illumination strength at pos
//   drop() → bool, stock, reset(),
//   smoke: { on, toggle(), set(bool) }
// };
// Keys: Digit1 smoke on/off, Digit2 drop a flare; both ignored in photo mode (1-4 = camera presets), in the menu / paused.
// HUD: 'SMK' when the smoke is on and the flare stock 'ILL n' under the altitude tape (hidden with H).
import { ctx, THREE } from './ctx.js';
import { L } from './i18n.js';
import { ATMOS_GLSL, ATM_UNIFORMS } from './sky.js';

const V3 = THREE.Vector3;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const rnd = (a, b) => a + Math.random() * (b - a);

// ---- tuning
export const STOCK = 8, COOLDOWN = 0.6;
export const FLARE = { ign: 0.6, ramp: 0.5, burn: 20, sput: 2.5, radius: 1800, deploy: 1.3, sink: 4, chuteFade: 3 };
const FLARE_LIFE = FLARE.ign + FLARE.burn + FLARE.sput;    // s from the drop until burnt out
const FLARE_POOL = 12, LIGHTS = 3, LIGHT_DIST = 2200, LIGHT_I = 1.6e5;
const FLARE_COL = new THREE.Color(0xffe2a8);                // magnesium white-yellow (hex = sRGB; THREE.Color stores it linear)
const SMOKE_LIFE = 32;                                      // s (± 3)
// smoke colours (linear): #ED2939 red, bright white
const RED = [0.846, 0.022, 0.041], WHITE = [0.93, 0.93, 0.93];
// emitters, jet-local (right, up, back) like effects.js: left wing tip, tail (behind the nozzle), right wing tip
const EMIT = [
  { p: new V3(-5.5, -0.25, 4.9), c: RED, r0: 0.9 },
  { p: new V3(0, -0.35, 10.2), c: WHITE, r0: 1.1 },
  { p: new V3(5.5, -0.25, 4.9), c: RED, r0: 0.9 },
];

// =====================================================================================================================
// Pure logic (exported for the unit tests)
// =====================================================================================================================
// burn intensity 0..1 of a flare t s after the drop, life = s until burnt out: ignition ramp, steady burn, sputter
export function flareStrength(t, life = FLARE_LIFE) {
  const { ign, ramp, sput } = FLARE;
  if (t < ign || t >= life) return 0;
  if (t < ign + ramp) return (t - ign) / ramp;
  const s0 = life - sput;
  if (t < s0) return 1;
  return Math.pow(1 - (t - s0) / sput, 1.5);
}
// illumination of one flare at pos: radius × intensity, smooth (1 - x²)² horizontal falloff; 0 outside
export function flareLightAt(f, x, z) {
  const s = flareStrength(f.t, f.life);
  if (s <= 0) return 0;
  const R = (f.radius || FLARE.radius) * s, dx = x - f.pos.x, dz = z - f.pos.z, d2 = dx * dx + dz * dz;
  if (d2 >= R * R) return 0;
  const k = 1 - d2 / (R * R);
  return s * k * k;
}
// combined illumination 0..1 of a list of flares (1 - Π(1 - lᵢ))
export function lightAt(list, pos) {
  let dark = 1;
  for (let i = 0; i < list.length; i++) dark *= 1 - flareLightAt(list[i], pos.x, pos.z);
  return 1 - dark;
}
export function illuminatesAt(list, pos) {
  for (let i = 0; i < list.length; i++) if (flareLightAt(list[i], pos.x, pos.z) > 0) return true;
  return false;
}
// stock + cooldown gate. tryDrop(now) → true (and uses one) if a flare may leave now
export function makeLauncher(stock = STOCK, cooldown = COOLDOWN) {
  const L = {
    stock, max: stock, cooldown, last: -1e9,
    tryDrop(now) {
      if (L.stock <= 0 || now - L.last < L.cooldown) return false;
      L.stock--; L.last = now; return true;
    },
    reset() { L.stock = L.max; L.last = -1e9; },
  };
  return L;
}

// =====================================================================================================================
// State
// =====================================================================================================================
let inited = false, simT = 0, prevAlive = true;
const launcher = makeLauncher();
const list = [];               // active (not burnt out) flares, the public list
const pool = [];               // all flare slots (incl. a burnt-out one whose chute is still fading)
const smoke = {
  on: false,
  toggle() { smoke.set(!smoke.on); return smoke.on; },
  set(v, quiet) {
    v = !!v; if (v === smoke.on) return;
    smoke.on = v;
    for (const e of emitters) e.has = false;
    if (quiet) return;
    ctx.showMsg?.(v ? L('<span style="font-size:22px">Smoke ON · <b style="color:#ED2939">Red</b>-White-<b style="color:#ED2939">Red</b></span>', '<span style="font-size:22px">Rauch AN · <b style="color:#ED2939">Rot</b>-Weiß-<b style="color:#ED2939">Rot</b></span>')
      : L('<span style="font-size:22px">Smoke OFF</span>', '<span style="font-size:22px">Rauch AUS · smoke off</span>'), 1.6);
    try { ctx.audio?.burst?.(v ? 0.7 : 0.25, v ? 3200 : 1800, 'highpass', v ? 0.07 : 0.04); } catch (err) { /* no audio */ }
  },
};
const emitters = EMIT.map(() => ({ has: false, last: new V3(), lastT: 0, vel: new V3() }));

function gameRunning() { const g = ctx.game; return !!(g && g.mode && !g.paused); }
function planeReady() { const p = ctx.plane; return !!(p && p.alive && !p.doomed && ctx.eject?.phase !== 'ejected'); }

// key handler (exported for the tests): photo mode uses 1-4 as camera presets; nothing in the menu / paused
export function onKey(code, e) {
  if (code !== 'Digit1' && code !== 'Digit2') return false;
  if (e?.tjHandled) return false;
  const tg = e?.target?.tagName; if (tg === 'INPUT' || tg === 'SELECT' || tg === 'TEXTAREA') return false;
  if (ctx.photo?.active || !gameRunning()) return false;
  if (code === 'Digit1') { if (!smoke.on && !planeReady()) return false; smoke.toggle(); return true; }
  return drop();
}

export function drop() {
  if (!gameRunning() || !planeReady()) return false;
  if (launcher.stock <= 0) { ctx.showMsg?.(L('No illumination flares left', 'Keine Leuchtkörper mehr · no illum flares left'), 1.4); return false; }
  if (!launcher.tryDrop(simT)) return false;
  spawnFlare(ctx.plane);
  try { ctx.audio?.burst?.(0.09, 700, 'bandpass', 0.16); } catch (err) { /* no audio */ }
  return true;
}

function resetAll() {
  launcher.reset();
  for (const f of pool) killFlare(f, true);
  list.length = 0;
  smoke.set(false, true);
}

export const api = {
  list,
  illuminates: pos => illuminatesAt(list, pos),
  light: pos => lightAt(list, pos),
  drop,
  get stock() { return launcher.stock; },
  reset: resetAll,
  smoke,
};
export const _test = { launcher, setSimT: t => { simT = t; }, get simT() { return simT; } };

// =====================================================================================================================
// Smoke / flare-smoke ring buffer (GPU)
// =====================================================================================================================
const ATM_VS = `
#ifdef USE_FOG
#define ATM_U
${ATMOS_GLSL}
#endif`;
const SMOKE_VS = /* glsl */`
attribute vec3 iPos, iSeg; attribute vec4 iVel, iT, iCol;
uniform float uTime; uniform vec4 uFl[${LIGHTS}]; uniform vec3 uFlCol;
varying vec4 vCol; varying vec3 vSL, vAmb, vSunC, vFogT, vFogS, vGlow; varying vec4 vGeo; varying vec2 vNz;
#include <common>
${ATM_VS}
#include <logdepthbuf_pars_vertex>
void main() {
  float age = uTime - iT.x, t = age / iT.y;
  if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 a = iPos + iVel.xyz * age, b = a + iSeg;
  float L = length(iSeg);
  float r = iT.z + (iT.w - iT.z) * (1.0 - exp(-4.0 * t)) / 0.98168;
  // closest distance camera - segment axis: fade out (and drop the quad) when the camera is inside / next to the smoke
  vec3 ca = cameraPosition - a;
  float h = L > 1e-3 ? clamp(dot(ca, iSeg) / (L * L), 0.0, 1.0) : 0.0;
  float dc = length(ca - iSeg * h) - r;
  if (dc < 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  // camera-facing frame: n across the ribbon, e along it (in the image plane), v towards the camera
  vec3 mid = a + 0.5 * iSeg, v = normalize(cameraPosition - mid);
  vec3 n = cross(iSeg, v); float ln = length(n);
  if (ln < 1e-3 + 0.02 * L) { n = normalize(cross(v, abs(v.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))); }
  else n /= ln;
  vec3 e = cross(n, v);
  if (dot(e, iSeg) < 0.0) e = -e;
  float Lp = max(dot(iSeg, e), 0.0);
  vec2 c = position.xy;
  float endB = step(0.0, c.x);
  vec3 wp = mix(a, b, endB) + e * (c.x * 2.0 * r) + n * (c.y * 2.0 * r);
  vec4 mv = modelViewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mv;
  vGeo = vec4(endB * Lp + c.x * 2.0 * r, c.y * 2.0, Lp, r);
  float fin = clamp(age / 0.25, 0.0, 1.0);
  float near = smoothstep(1.0, 9.0, dc);   // chase camera: 7 m above / 30 m behind the jet, i.e. right over the fresh trail
  float A = iCol.a * fin * near * (1.0 - smoothstep(0.55, 1.0, t)) * mix(1.0, 0.42, sqrt(t));
  vCol = vec4(iCol.rgb, A);
  vNz = vec2(iVel.w * 7.13, fract(iVel.w * 3.7) + age * 0.015);
  vSL.z = max(L, 0.25 * r);   // world length of the segment (packed: vSL.xy = sun along / across, set below)
  // flare light (warm, inverse square with a 30 m core)
  vec3 fl = vec3(0.0);
  for (int i = 0; i < ${LIGHTS}; i++) { vec3 d = uFl[i].xyz - mid; fl += uFl[i].w * 900.0 / (dot(d, d) + 900.0); }
  vGlow = uFlCol * fl;
#ifdef USE_FOG
  vSL.xy = vec2(dot(atmSun, e), dot(atmSun, n));
  vAmb = mix(atmAmbGround * 1.6, atmAmbSky, 0.6 + 0.4 * clamp(n.y * c.y * 2.0, -1.0, 1.0));
  float vis = mix(0.15, 1.0, atmSunVis(mid)) * smoothstep(-0.12, 0.05, atmSun.y + 0.05);
  vSunC = atmSunCol * vis * (0.55 + 0.45 * clamp(-dot(atmSun, v), 0.0, 1.0));   // forward scattering: brighter against the sun
  vec3 off = mid - cameraPosition;
  vFogS = atmApply(vec3(0.0), cameraPosition, off); vFogT = atmApply(vec3(1.0), cameraPosition, off) - vFogS;
#else
  vSL.xy = vec2(0.0, 0.7); vAmb = vec3(0.35); vSunC = vec3(0.8); vFogS = vec3(0.0); vFogT = vec3(1.0);
#endif
  #include <logdepthbuf_vertex>
}`;
const SMOKE_FS = /* glsl */`
uniform sampler2D uTex;
varying vec4 vCol; varying vec3 vSL, vAmb, vSunC, vFogT, vFogS, vGlow; varying vec4 vGeo; varying vec2 vNz;
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float s = vGeo.x, y = vGeo.y, Lp = vGeo.z, r = vGeo.w;
  // along the trail: the segment's share of the optical depth = (its length inside a ±r window around s) / 2r. Neighbouring
  // segments (spacing = their length) then sum to exactly 1 seen from the side (even trail, no beads at the joints), and
  // seen end-on the segments stacked in depth add up to the real (denser) depth of the tube.
  float ov = min(s + r, Lp) - max(s - r, 0.0);
  float frac = Lp > 1e-4 ? clamp(ov / Lp, 0.0, 1.0) : step(abs(s), r);
  float w = frac * vSL.z / (2.0 * r);
  if (w <= 0.0) discard;
  float dx = (s < 0.0 ? s : max(s - Lp, 0.0)) / r;     // signed: < 0 behind end a, > 0 past end b (lighting normal only)
  float d2 = min(dx * dx + y * y, 1.0);
  float prof = max(1.0 - y * y, 0.0); prof *= sqrt(prof);
  float nz = texture2D(uTex, vec2(s / (2.2 * r) + vNz.x, y * 0.35 + vNz.y)).r;
  float dens = clamp(vCol.a * prof * mix(0.45, 1.35, nz), 0.0, 0.98);
  float al = 1.0 - pow(1.0 - dens, w);
  if (al < 0.002) discard;
  vec3 N = vec3(dx * 0.85, y * 0.9, sqrt(max(0.06, 1.0 - d2)));
  float wrap = clamp(dot(normalize(N), vec3(vSL.xy, 0.4)) * 0.55 + 0.45, 0.0, 1.0);
  vec3 col = vCol.rgb * (vAmb * (0.75 + 0.4 * nz) + vSunC * wrap) + vGlow * mix(vCol.rgb, vec3(1.0), 0.5) * (0.6 + 0.4 * nz);
  col = col * vFogT + vFogS;
  gl_FragColor = vec4(col * al, al);
}`;
const ATTRS = [['iPos', 3], ['iSeg', 3], ['iVel', 4], ['iT', 4], ['iCol', 4]];
let smokeMat, geo, CAP = 0, rings = null, flU = null;
function makeRing(start, cap) { return { start, cap, head: 0, dStart: 0, dN: 0 }; }
const A = {};
function emitSeg(R, x, y, z, sx, sy, sz, vx, vy, vz, life, r0, r1, c, alpha) {
  const i = R.start + R.head; R.head = (R.head + 1) % R.cap;
  if (R.dN < R.cap) R.dN++;
  let k = 3 * i;
  A.iPos[k] = x; A.iPos[k + 1] = y; A.iPos[k + 2] = z; A.iSeg[k] = sx; A.iSeg[k + 1] = sy; A.iSeg[k + 2] = sz;
  k = 4 * i;
  A.iVel[k] = vx; A.iVel[k + 1] = vy; A.iVel[k + 2] = vz; A.iVel[k + 3] = Math.random();
  A.iT[k] = simT; A.iT[k + 1] = life; A.iT[k + 2] = r0; A.iT[k + 3] = r1;
  A.iCol[k] = c[0]; A.iCol[k + 1] = c[1]; A.iCol[k + 2] = c[2]; A.iCol[k + 3] = alpha;
  if (geo.instanceCount === 0) geo.instanceCount = CAP;
}
function flush() {
  if (!rings.smoke.dN && !rings.flare.dN) return;
  for (const name in A) {
    const at = geo.attributes[name], sz = at.itemSize;
    at.clearUpdateRanges();
    for (const key of ['smoke', 'flare']) {
      const R = rings[key]; if (!R.dN) continue;
      if (R.dN >= R.cap) { at.addUpdateRange(R.start * sz, R.cap * sz); continue; }
      const s0 = R.dStart;
      if (s0 + R.dN <= R.cap) at.addUpdateRange((R.start + s0) * sz, R.dN * sz);
      else { at.addUpdateRange((R.start + s0) * sz, (R.cap - s0) * sz); at.addUpdateRange(R.start * sz, (R.dN - (R.cap - s0)) * sz); }
    }
    at.needsUpdate = true;
  }
  for (const key of ['smoke', 'flare']) { const R = rings[key]; R.dStart = R.head; R.dN = 0; }
}
function noiseTex() {
  const N = 128, cv = document.createElement('canvas'); cv.width = cv.height = N;
  const x = cv.getContext('2d');
  x.fillStyle = 'rgb(96,96,96)'; x.fillRect(0, 0, N, N);
  for (let i = 0; i < 90; i++) {
    const px = Math.random() * N, py = Math.random() * N, r = rnd(6, 26), l = Math.random() < 0.5 ? 255 : 0, a = rnd(0.12, 0.3);
    for (const ox of [-N, 0, N]) for (const oy of [-N, 0, N]) {   // tileable
      const g = x.createRadialGradient(px + ox, py + oy, 0, px + ox, py + oy, r);
      g.addColorStop(0, `rgba(${l},${l},${l},${a})`); g.addColorStop(1, `rgba(${l},${l},${l},0)`);
      x.fillStyle = g; x.fillRect(px + ox - r, py + oy - r, 2 * r, 2 * r);
    }
  }
  const t = new THREE.CanvasTexture(cv); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.NoColorSpace;
  return t;
}
let rate = 50;   // smoke segments per second and emitter that fill the ring in SMOKE_LIFE
function buildSmoke() {
  const q = ctx.quality || {};
  const max = typeof q.particlesMax === 'number' ? q.particlesMax : 12000;
  const smokeCap = clamp(Math.round(max * 0.4 / 256) * 256, 2048, 8192), flareCap = max < 8000 ? 512 : 768;
  CAP = smokeCap + flareCap;
  rings = { smoke: makeRing(0, smokeCap), flare: makeRing(smokeCap, flareCap) };
  rate = smokeCap * 0.92 / (EMIT.length * (SMOKE_LIFE + 3));
  geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  for (const [name, sz] of ATTRS) {
    const arr = new Float32Array(CAP * sz);
    if (name === 'iT') for (let i = 0; i < CAP; i++) { arr[4 * i] = -1e6; arr[4 * i + 1] = 1; }
    const at = new THREE.InstancedBufferAttribute(arr, sz); at.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute(name, at); A[name] = arr;
  }
  geo.instanceCount = 0;   // nothing until the first segment (perf.warmDraw draws one)
  flU = Array.from({ length: LIGHTS }, () => new THREE.Vector4(0, -1e5, 0, 0));
  smokeMat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTime: { value: 0 }, uTex: { value: null } }]),
    vertexShader: SMOKE_VS, fragmentShader: SMOKE_FS, fog: true, transparent: true, depthWrite: false,
    side: THREE.DoubleSide,   // e is flipped to point along the segment, which mirrors the quad's winding: never cull
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  smokeMat.uniforms.uTex.value = noiseTex();
  smokeMat.uniforms.uFl = { value: flU };
  smokeMat.uniforms.uFlCol = { value: new THREE.Vector3(FLARE_COL.r, FLARE_COL.g, FLARE_COL.b) };
  Object.assign(smokeMat.uniforms, ATM_UNIFORMS);   // shared objects (sky.js updates them)
  const mesh = new THREE.Mesh(geo, smokeMat);
  mesh.frustumCulled = false; mesh.renderOrder = 5; mesh.name = 'airshow-smoke';
  ctx.scene.add(mesh);
}

// =====================================================================================================================
// Flares
// =====================================================================================================================
let glowTex, lights = [];
const FL_LIN = FLARE_COL;
function makeGlowTex() {
  const N = 128, cv = document.createElement('canvas'); cv.width = cv.height = N;
  const x = cv.getContext('2d'), g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [o, c] of [[0, 'rgba(255,255,255,1)'], [0.06, 'rgba(255,250,235,0.95)'], [0.16, 'rgba(255,226,168,0.45)'], [0.4, 'rgba(255,205,140,0.1)'], [0.7, 'rgba(255,190,120,0.025)'], [1, 'rgba(255,180,110,0)']]) g.addColorStop(o, c);
  x.fillStyle = g; x.fillRect(0, 0, N, N);
  return new THREE.CanvasTexture(cv);
}
function makeFlareSlot() {
  const f = { pos: new V3(), vel: new V3(), t: 0, life: FLARE_LIFE, radius: FLARE.radius, on: false, active: false, s: 0, flick: 1,
    ground: false, lit: false, smokeT: 0, lastSmoke: new V3(), lastSmokeT: 0, hasSmoke: false, sprite: null, chute: null, seed: Math.random() * 100 };
  if (chuteGeo && ctx.scene) {
    f.sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
    f.sprite.visible = false; f.sprite.renderOrder = 8; ctx.scene.add(f.sprite);
    f.chute = new THREE.Mesh(chuteGeo, chuteMat.clone()); f.chute.visible = false; ctx.scene.add(f.chute);
  }
  return f;
}
let chuteGeo = null, chuteMat = null;
function buildFlares() {
  glowTex = makeGlowTex();
  // parachute: shallow translucent dome (open at the bottom), 7.5 m above the flare
  const g = new THREE.SphereGeometry(2.6, 12, 4, 0, Math.PI * 2, 0, Math.PI * 0.42);
  g.scale(1, 0.75, 1);
  chuteGeo = g;
  chuteMat = new THREE.MeshLambertMaterial({ color: 0xe9e4d8, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false });
  for (let i = 0; i < FLARE_POOL; i++) pool.push(makeFlareSlot());
  // lights: ALWAYS in the scene (never added / removed / hidden: a changing light count recompiles every lit material)
  for (let i = 0; i < LIGHTS; i++) {
    const l = new THREE.PointLight(FLARE_COL, 0, LIGHT_DIST, 2); l.castShadow = false; l.position.set(0, -1e5, 0);
    ctx.scene.add(l); lights.push({ l, f: null });
  }
}
function spawnFlare(p) {
  let f = pool.find(s => !s.on);
  if (!f) { f = pool.reduce((o, s) => (s.t > o.t ? s : o), pool[0]); }
  if (!f) { f = makeFlareSlot(); pool.push(f); }
  killFlare(f, true);
  f.on = true; f.active = true; f.t = 0; f.ground = false; f.hasSmoke = false; f.smokeT = 0; f.seed = Math.random() * 100;
  f.life = FLARE_LIFE; f.radius = FLARE.radius;
  // from under the fuselage, pushed down / slightly sideways by the ejector
  f.pos.copy(p.pos);
  if (p.up) f.pos.addScaledVector(p.up, -1.6);
  f.vel.copy(p.vel || f.vel.set(0, 0, 0));
  if (p.up) f.vel.addScaledVector(p.up, -9);
  if (p.right) f.vel.addScaledVector(p.right, rnd(-1.5, 1.5));
  if (!list.includes(f)) list.push(f);
}
function killFlare(f, hard) {
  f.active = false; f.s = 0;
  const i = list.indexOf(f); if (i >= 0) list.splice(i, 1);
  if (hard) { f.on = false; if (f.sprite) f.sprite.visible = false; if (f.chute) f.chute.visible = false; }
}
const _w = new V3(), _d = new V3(), _seg = new V3();
function stepFlare(f, dt) {
  f.t += dt;
  const w = ctx.wind || _w.set(0, 0, 0);
  const gY = ctx.world?.heightAt ? ctx.world.heightAt(f.pos.x, f.pos.z) : -1e9;
  if (!f.ground) {
    if (f.t < FLARE.deploy) {
      // ballistic: high drag (light canister), gravity
      const k = 1.1;
      f.vel.x += (w.x - f.vel.x) * k * dt; f.vel.z += (w.z - f.vel.z) * k * dt; f.vel.y += (w.y - f.vel.y) * k * dt - 9.81 * dt;
    } else {
      // under the chute: relax towards the air mass + sink rate (chute opening shock in ~0.5 s)
      const k = 1 - Math.exp(-dt * (f.t < FLARE.deploy + 0.8 ? 4 : 1.6));
      f.vel.x += (w.x - f.vel.x) * k; f.vel.z += (w.z - f.vel.z) * k; f.vel.y += (w.y * 0.3 - FLARE.sink - f.vel.y) * k;
    }
    f.pos.addScaledVector(f.vel, dt);
    if (f.pos.y < gY + 1.2) { f.pos.y = gY + 1.2; f.vel.set(0, 0, 0); f.ground = true; }
  } else if (gY > -1e8) f.pos.y = gY + 1.2;
  const s = flareStrength(f.t, f.life);
  // flicker: magnesium burns unsteadily, strongly when sputtering
  const sput = f.t > f.life - FLARE.sput;
  f.flick = sput ? (Math.random() < 0.35 ? 0.25 : 1) * (0.7 + 0.3 * Math.random())
    : 0.88 + 0.07 * Math.sin(f.t * 37 + f.seed) + 0.05 * Math.sin(f.t * 91 + f.seed * 2);
  f.s = s;
  if (f.active && f.t >= f.life) killFlare(f, false);
  if (!f.active && f.t >= f.life + FLARE.chuteFade) { killFlare(f, true); return; }
  // smoke trail (drifts with the wind, rises a little; the flare sinks away below it): continuous segments
  if (rings && f.active && s > 0.05) {
    const sx = f.pos.x, sy = f.pos.y + 0.8, sz = f.pos.z;
    const vx = w.x * 0.95, vy = 0.5 + w.y * 0.3, vz = w.z * 0.95;
    if (!f.hasSmoke) { f.hasSmoke = true; f.lastSmoke.set(sx, sy, sz); f.lastSmokeT = simT; }
    else if ((f.smokeT += dt) >= 0.2) {
      f.smokeT = 0;
      const age = simT - f.lastSmokeT;
      _seg.set(f.lastSmoke.x + vx * age - sx, f.lastSmoke.y + vy * age - sy, f.lastSmoke.z + vz * age - sz);
      if (_seg.lengthSq() < 300 * 300)
        emitSeg(rings.flare, sx, sy, sz, _seg.x, _seg.y, _seg.z, vx, vy, vz, rnd(9, 12), 0.7, 7.5, [0.8, 0.78, 0.75], 0.5 * Math.min(1, s * 1.5));
      f.lastSmoke.set(sx, sy, sz); f.lastSmokeT = simT;
    }
  }
}
function drawFlare(f, cam, night) {
  if (!f.sprite) return;
  const dist = cam.position.distanceTo(f.pos);
  const s = f.s * f.flick;
  f.sprite.visible = s > 0.01;
  if (f.sprite.visible) {
    f.sprite.position.copy(f.pos);
    // world size ~14 m, but never smaller than ~1.1° on screen (far flares stay visible points of light)
    f.sprite.scale.setScalar(Math.max(14, dist * 0.02) * (0.7 + 0.3 * s));
    const gain = (5 + 13 * night) * s;
    f.sprite.material.color.setRGB(FL_LIN.r * gain, FL_LIN.g * gain, FL_LIN.b * gain);
  }
  // chute: opens at deploy, collapses on the ground, fades after burn-out
  const ch = f.chute, open = f.t - FLARE.deploy;
  ch.visible = open > 0 && !f.ground;
  if (ch.visible) {
    const k = Math.min(1, open / 0.6);
    ch.position.set(f.pos.x, f.pos.y + 7.5, f.pos.z);
    ch.scale.set(0.25 + 0.75 * k, 0.4 + 0.6 * k, 0.25 + 0.75 * k);
    ch.rotation.z = 0.08 * Math.sin(f.t * 0.9 + f.seed); ch.rotation.x = 0.08 * Math.cos(f.t * 0.7 + f.seed);
    ch.material.opacity = 0.6 * (f.active ? 1 : clamp(1 - (f.t - f.life) / FLARE.chuteFade, 0, 1));
  }
}
// give the fixed light pool to the brightest / nearest burning flares
function assignLights(cam, night) {
  for (const L of lights) L.f = null;
  for (const f of list) f.lit = false;
  for (let k = 0; k < lights.length; k++) {
    let best = null, bs = 0;
    for (const f of list) {
      if (f.s <= 0.01 || f.lit) continue;
      const d = cam.position.distanceTo(f.pos), sc = f.s / (1 + (d / 2500) ** 2);
      if (sc > bs) { bs = sc; best = f; }
    }
    lights[k].f = best; if (best) best.lit = true;
  }
  const I = LIGHT_I * (0.3 + 0.7 * night);
  for (let k = 0; k < lights.length; k++) {
    const { l, f } = lights[k], u = flU[k];
    if (!f) { l.intensity = 0; u.w = 0; continue; }
    l.position.copy(f.pos); l.position.y += 1;
    l.intensity = I * f.s * f.flick;
    u.set(f.pos.x, f.pos.y, f.pos.z, (1.2 + 2.5 * night) * f.s * f.flick);
  }
}

// =====================================================================================================================
// HUD
// =====================================================================================================================
function drawHud(hx, w, h) {
  const g = ctx.game, p = ctx.plane;
  if (ctx.hudHidden || ctx.photo?.active || !g.mode || g.paused || !p?.alive || ctx.eject?.phase === 'ejected') return;
  const st = ctx.hudStyle || {}, amber = st.amber || '#FFD891', dim = st.amberDim || 'rgba(255,216,145,0.5)', halo = st.halo || 'rgba(24,12,4,0.55)';
  const off = clamp(w * 0.25, 200, 400), H = Math.min(140, h * 0.14);   // mirror hud.js tapeOffset / tapeHalfH
  const x = w / 2 + off + 4, y = h / 2 + H + 20;
  hx.font = `900 13px ${st.font || 'sans-serif'}`; hx.textAlign = 'left'; hx.textBaseline = 'middle'; hx.lineWidth = 3;
  const txt = (s, xx, col) => { hx.strokeStyle = halo; hx.strokeText(s, xx, y); hx.fillStyle = col; hx.fillText(s, xx, y); return xx + hx.measureText(s).width + 10; };
  let xx = x;
  if (smoke.on) {
    // tiny red-white-red flag bar + SMK
    hx.fillStyle = halo; hx.fillRect(xx - 1, y - 6, 14, 12);
    hx.fillStyle = '#ED2939'; hx.fillRect(xx, y - 5, 12, 3.4); hx.fillRect(xx, y + 1.6, 12, 3.4);
    hx.fillStyle = '#FFFFFF'; hx.fillRect(xx, y - 1.6, 12, 3.2);
    xx = txt('SMK', xx + 17, amber);
  }
  let burning = false; for (const f of list) if (f.s > 0.05) burning = true;
  txt(`ILL ${launcher.stock}`, xx, launcher.stock === 0 ? (st.red || '#FF5A48') : burning ? amber : dim);
}

// =====================================================================================================================
// init / update
// =====================================================================================================================
export async function init() {
  if (inited) return;
  inited = true;
  buildSmoke();
  buildFlares();
  ctx.illumFlares = api;
  ctx.input?.onPress?.(onKey);
  ctx.resetHooks.push(() => resetAll());
  ctx.hudHooks.push(drawHud);
}

const _tip = new V3(), _air = new V3();
function emitSmoke(p) {
  if (!smoke.on || !planeReady() || p.onGround && (p.speed || 0) < 2) { for (const e of emitters) e.has = false; return; }
  const w = ctx.wind || _w.set(0, 0, 0);
  const spd = _air.copy(p.vel).sub(w).length();
  const sp = clamp(spd / rate, 2.5, 25);
  for (let i = 0; i < EMIT.length; i++) {
    const E = EMIT[i], S = emitters[i];
    _tip.copy(E.p).applyQuaternion(p.q).add(p.pos);
    if (!S.has) { S.has = true; S.last.copy(_tip); S.lastT = simT; S.vel.copy(w); continue; }
    // the last emitted point has drifted since its emission
    _d.copy(S.last).addScaledVector(S.vel, simT - S.lastT);
    let d = _d.distanceTo(_tip);
    if (d > 400) { S.last.copy(_tip); S.lastT = simT; continue; }   // teleport / respawn
    while (d >= sp) {
      const k = sp / d;
      const nx = _d.x + (_tip.x - _d.x) * k, ny = _d.y + (_tip.y - _d.y) * k, nz = _d.z + (_tip.z - _d.z) * k;
      const vx = w.x * 0.95 + rnd(-0.15, 0.15), vy = w.y * 0.5 + rnd(-0.1, 0.05), vz = w.z * 0.95 + rnd(-0.15, 0.15);
      emitSeg(rings.smoke, nx, ny, nz, _d.x - nx, _d.y - ny, _d.z - nz, vx, vy, vz, SMOKE_LIFE + rnd(-3, 3), E.r0, rnd(13, 17), E.c, 0.9);
      _d.set(nx, ny, nz); S.vel.set(vx, vy, vz); d -= sp;
    }
    S.last.copy(_d); S.lastT = simT;
  }
}

export function update(dt) {
  if (!inited) return;
  const g = ctx.game, p = ctx.plane, cam = ctx.camera;
  if (g.paused) return;   // photo mode / menu: everything freezes in place (GPU time = simT)
  simT += dt;
  smokeMat.uniforms.uTime.value = simT;
  // sortie bookkeeping: a new jet (respawn) gets a full flare stock; smoke off when the jet is lost
  const alive = !!p?.alive && !p.doomed;
  if (alive && !prevAlive) launcher.reset();
  if (!alive && prevAlive && smoke.on) smoke.set(false, true);
  prevAlive = alive;
  if (g.mode && p) emitSmoke(p);
  const night = clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
  for (const f of pool) if (f.on) stepFlare(f, dt);
  for (const f of pool) if (f.on) drawFlare(f, cam, night);
  assignLights(cam, night);
  flush();
}
