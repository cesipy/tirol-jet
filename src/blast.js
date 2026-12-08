// Bomb explosion visuals: flash + scene light, ground shock ring / light pool / grass ripples / water foam, condensation
// shell, fireball (lit from inside) -> billowing smoke column with a mushroom cap for heavy bombs, earth fountain with
// ballistic debris (bounce, landing dust, smoke trails), sparks / embers, burning debris spots, lens dirt flare, camera
// shake + FOV punch delayed by the sound travel time.
// Optional module (auto-loaded by main.js): export init() + update(dt, now).
//
// API (visuals only: no damage, craters, scorch decals or target hits - the caller keeps those):
//   ctx.blast(pos, opt) -> delay (s) until the shock / sound reaches the camera
//     pos   {x,y,z} detonation point (ground / roof / water surface)
//     opt.energy  1 = Mk-82 class (default he/guided 1, cluster 0.15 per bomblet, practice 0.05); 2-4 = heavy (mushroom cap)
//     opt.kind    'he' (default) | 'guided' (delayed fuse: more dirt, less fire) | 'cluster' | 'practice'
//                 | 'faeb' (fuel-air bomb, energy FAEB.energy: whiteout through ctx.post.flash, warm terrain / building flash
//                   (sky.js atmBlast uniform), ~600 m fireball, 3 km shock dome, 2.1 km terrain-following dust ring, ~2.5 km
//                   white-grey thermal plume with a glowing core + condensation rings (~60 s); sizes in faeb.js FAEB)
//     opt.onWater bool (default: ctx.water.isWater + height test)   opt.onRoof bool (no earth fountain, roof debris)
//     opt.normal  {x,y,z} surface normal (default: from the terrain) - tilts the ejecta cone
//     opt.delay   sound delay the caller got from ctx.audio.at (default distance / 340 m/s)
//     opt.sound   true = also play ctx.audio.at(pos, 'bomb' | 'secondary', energy) here (default false: the caller does it)
//     cluster:    no points/count = ONE bomblet pop at pos; opt.points = [{x,y,z}, ...] or opt.count + opt.radius = a
//                 pattern of pops around pos over opt.spread s (default 0.5)
//   ctx.blast.reset()  clears everything (also on every game reset);  ctx.blast.stats() -> live counts
//   ctx.blast.cam = {p:[x,y,z], look:[x,y,z]} | null   debug camera (applied in update, for screenshots)
// All objects are pooled and created in init() (hidden): main.js precompile / perf.warmDraw build their programs at boot.
import { ctx, THREE } from './ctx.js';
import { ATMOS_GLSL, ATM_UNIFORMS } from './sky.js';
import { FAEB, shockRadius, shockArrival, whiteout, flashPeak } from './faeb.js';

const V3 = THREE.Vector3;
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const night = () => clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
const C_SOUND = 340;

// ---- pool sizes
const FAST_CAP = 6144, SLOW_CAP = 3072;        // puffs: short-lived (fire, dirt, sparks, dust) / long-lived (columns, markers)
const DISCS = 5, SHELLS = 3, FLASHES = 8, ROCKS = 72, HOTS = 28, COLUMNS = 16, SPOTS = 40, PENDING = 96, SHAKES = 8;
const HOT_HDR = 7.0;                           // emissive gain of fresh fire (linear HDR -> bloom)

// ---- temporaries / state
const _a = new V3(), _b = new V3(), _n = new V3(), _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new V3(), _e = new THREE.Euler();
const _col = new THREE.Color();
let simT = 0, partQ = 1, group, inited = false;

// =====================================================================
// Terrain (exact rendered triangles, same as bombs.js / damage.js)
// =====================================================================
function triHeight(x, z) {
  const w = ctx.world, W = w.W, H = w.H, hts = w.hts;
  let fi = (x - w.X0) / w.cell - 0.5, fj = (z - w.Z0) / w.cell - 0.5;
  fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
  const h00 = hts[k], h10 = hts[k + 1], h01 = hts[k + W], h11 = hts[k + W + 1];
  return a + b <= 1 ? h00 + a * (h10 - h00) + b * (h01 - h00) : h11 + (1 - a) * (h01 - h11) + (1 - b) * (h10 - h11);
}
function terrainNormal(x, z, out) {
  const gx = triHeight(x + 3, z) - triHeight(x - 3, z), gz = triHeight(x, z + 3) - triHeight(x, z - 3);
  return out.set(-gx / 6, 1, -gz / 6).normalize();
}
function waterAt(x, z, y) {
  const w = ctx.water;
  if (!w?.isWater || !w.isWater(x, z)) return null;
  const l = w.levelAt?.(x, z);
  if (l == null || y > l + 4) return null;
  return l;
}

// =====================================================================
// Textures (canvas, built once)
// =====================================================================
function canvas(w, h = w) { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d')]; }
// 2x2 atlas of billowy puffs: alpha = density, red = "inner light" (brighter where dense lobes bulge towards the viewer)
function puffAtlas() {
  const N = 256, H = N / 2, [c, x] = canvas(N);
  for (let q = 0; q < 4; q++) {
    const ox = (q & 1) * H, oy = (q >> 1) * H, m = H / 2;
    x.save(); x.beginPath(); x.rect(ox, oy, H, H); x.clip();
    for (let i = 0; i < 26; i++) {
      const a = Math.random() * 6.283, r = Math.pow(Math.random(), 0.7) * H * 0.24, px = ox + m + Math.cos(a) * r, py = oy + m + Math.sin(a) * r;
      const rr = rnd(0.12, 0.24) * H, l = Math.round(rnd(150, 255));
      const g = x.createRadialGradient(px - rr * 0.25, py - rr * 0.25, 0, px, py, rr);
      g.addColorStop(0, `rgba(${l},${l},${l},0.42)`); g.addColorStop(0.6, `rgba(${l - 60},${l - 60},${l - 60},0.22)`); g.addColorStop(1, 'rgba(90,90,90,0)');
      x.fillStyle = g; x.fillRect(ox, oy, H, H);
    }
    // soft round mask (no hard quad edges; transparent border = no atlas bleeding)
    x.globalCompositeOperation = 'destination-in';
    const e = x.createRadialGradient(ox + m, oy + m, H * 0.12, ox + m, oy + m, H * 0.47);
    e.addColorStop(0, 'rgba(0,0,0,1)'); e.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = e; x.fillRect(ox, oy, H, H);
    x.restore();
  }
  const t = new THREE.CanvasTexture(c); t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}
function glowTex(stops) {
  const [c, x] = canvas(128);
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64); stops.forEach(([o, s]) => g.addColorStop(o, s));
  x.fillStyle = g; x.fillRect(0, 0, 128, 128); return new THREE.CanvasTexture(c);
}
// lens dirt: smudges, rings and specks (luminance only, multiplied with the flare colour)
function dirtTex() {
  const [c, x] = canvas(512, 320);
  x.fillStyle = '#000'; x.fillRect(0, 0, 512, 320);
  x.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 70; i++) {
    const px = rnd(0, 512), py = rnd(0, 320), r = rnd(6, 46), l = rnd(0.04, 0.16);
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, `rgba(255,255,255,${l})`); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.beginPath(); x.arc(px, py, r, 0, 6.283); x.fill();
  }
  for (let i = 0; i < 14; i++) {   // hexagonal-ish bokeh rings
    const px = rnd(0, 512), py = rnd(0, 320), r = rnd(10, 26);
    x.strokeStyle = `rgba(255,255,255,${rnd(0.05, 0.12)})`; x.lineWidth = rnd(1.5, 3); x.beginPath(); x.arc(px, py, r, 0, 6.283); x.stroke();
    x.fillStyle = `rgba(255,255,255,${rnd(0.03, 0.06)})`; x.fill();
  }
  for (let i = 0; i < 260; i++) { x.fillStyle = `rgba(255,255,255,${rnd(0.08, 0.35)})`; x.fillRect(rnd(0, 512), rnd(0, 320), rnd(0.8, 2.2), rnd(0.8, 2.2)); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.NoColorSpace; return t;
}

// =====================================================================
// Puffs: GPU-animated instanced billboards in two ring buffers (fast / slow), one shared program.
// p(t) = p0 + v0·(1-e^(-k t))/k + wind·wf·t + ½·acc·t²·ŷ ; size s0 -> s1 (ease-out); heat cools white -> orange -> red -> smoke
// sparks (stretch > 0) are velocity-aligned streaks. Lighting: sun (wrap) + sky / ground ambient on a pseudo-sphere normal.
// =====================================================================
// Lighting and aerial perspective are evaluated per vertex (4 per puff; corner normals of a pseudo-sphere) and interpolated:
// the fragment shader is 2 texture taps + a few MADs, so a screen full of smoke stays cheap.
const ATM_VS = `
#ifdef USE_FOG
#define ATM_U
${ATMOS_GLSL}
#endif`;
const PUFF_VS = /* glsl */`
attribute vec3 iPos, iVel; attribute vec4 iT, iCol, iPhy, iExt;
uniform float uTime, uHot; uniform vec3 uWind;
varying vec2 vUv; varying vec4 vCol; varying float vRot, vSpark; varying vec2 vCell, vCell2;
varying vec3 vAmb, vSun, vHot, vFogT, vFogS; varying float vHeat;
#include <common>
${ATM_VS}
#include <logdepthbuf_pars_vertex>
void main() {
  float age = uTime - iT.x, t = age / iT.y;
  if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float k = max(iPhy.x, 0.001), e = exp(-k * age);
  vec3 p = iPos + iVel * ((1.0 - e) / k) + uWind * (iExt.y * age);
  p.y += 0.5 * iPhy.y * age * age;
  float sz = iT.z + (iT.w - iT.z) * (1.0 - exp(-3.0 * t)) / 0.9502;
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vec2 c = position.xy;
  if (iExt.x > 0.0) {   // spark / dirt streak: stretched along the screen-space velocity
    vec3 v = iVel * e + uWind * iExt.y; v.y += iPhy.y * age;
    vec2 d = (mat3(modelViewMatrix) * v).xy; float L = length(d);
    vec2 dir = L > 1e-3 ? d / L : vec2(1.0, 0.0);
    mvPosition.xy += dir * c.x * (sz + L * iExt.x) + vec2(-dir.y, dir.x) * c.y * sz;
    vRot = 0.0; vSpark = 1.0;
  } else {
    float r = iExt.w * 6.2832 + age * iExt.z, cr = cos(r), sr = sin(r);
    mvPosition.xy += vec2(cr * c.x - sr * c.y, sr * c.x + cr * c.y) * sz;
    vRot = r; vSpark = 0.0;
  }
  gl_Position = projectionMatrix * mvPosition;
  vUv = c;
  float cool = iPhy.w > 0.0 ? clamp(age / iPhy.w, 0.0, 1.0) : 1.0;
  vHeat = iPhy.z * pow(1.0 - cool, 1.6);
  // heat: white-hot -> orange -> deep red (the fragment weights it by density: lit from inside)
  vec3 hot = mix(vec3(1.0, 0.86, 0.62), vec3(1.0, 0.42, 0.09), clamp(cool * 2.2, 0.0, 1.0));
  vHot = mix(hot, vec3(0.55, 0.09, 0.015), smoothstep(0.45, 1.0, cool)) * uHot * vHeat;
  float fin = clamp(age / max(0.05, iT.y * 0.03), 0.0, 1.0);
  vCol = vec4(iCol.rgb, iCol.a * fin * (1.0 - smoothstep(0.45, 1.0, t)) * mix(1.0, 0.7, t));
  float s = fract(iExt.w * 7.31);
  vCell = vec2(step(0.5, s), step(0.25, fract(s * 2.0))) * 0.5;
  vCell2 = vec2(0.5) - vCell;
  // corner normal of a pseudo-sphere facing the camera (view space) -> world
  vec2 nq = c * 1.4;
  vec3 nw = normalize(vec3(nq * 0.85, 0.35 + sqrt(max(0.0, 1.0 - dot(nq, nq))))) * mat3(viewMatrix);
#ifdef USE_FOG
  vec3 wp = (modelMatrix * vec4(p, 1.0)).xyz;
  vAmb = mix(atmAmbGround * 1.6, atmAmbSky, 0.55 + 0.45 * nw.y);
  float wrap = clamp(dot(nw, atmSun) * 0.65 + 0.35, 0.0, 1.0) * smoothstep(-0.12, 0.05, atmSun.y + 0.05);
  vSun = atmSunCol * wrap * mix(0.15, 1.0, atmSunVis(wp));   // terrain shadow (low sun): smoke in a shaded valley stays dark
  vec3 off = wp - cameraPosition;
  vFogS = atmApply(vec3(0.0), cameraPosition, off); vFogT = atmApply(vec3(1.0), cameraPosition, off) - vFogS;
#else
  vAmb = vec3(0.35); vSun = vec3(clamp(nw.y * 0.65 + 0.35, 0.0, 1.0)); vFogS = vec3(0.0); vFogT = vec3(1.0);
#endif
  #include <logdepthbuf_vertex>
}`;
const PUFF_FS = /* glsl */`
uniform sampler2D uTex;
varying vec2 vUv; varying vec4 vCol; varying float vRot, vSpark; varying vec2 vCell, vCell2;
varying vec3 vAmb, vSun, vHot, vFogT, vFogS; varying float vHeat;
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float d, inner = 1.0;
  if (vSpark > 0.5) { d = exp(-dot(vUv, vUv) * 14.0); }
  else {
    float cr = cos(vRot), sr = sin(vRot);
    vec2 ru = vec2(cr * vUv.x - sr * vUv.y, sr * vUv.x + cr * vUv.y);
    vec4 a = texture2D(uTex, vCell + clamp(ru + 0.5, 0.0, 1.0) * 0.5);
    vec4 b = texture2D(uTex, vCell2 + clamp(vec2(-ru.y, ru.x) * 0.8 + 0.5, 0.0, 1.0) * 0.5);   // second lobe set: billowing
    d = smoothstep(0.04, 0.7, a.a * (0.45 + 1.1 * b.a)); inner = a.r;
  }
  float al = vCol.a * d;
  if (al < 0.003) discard;
  vec3 col = vCol.rgb * (vAmb * (0.7 + 0.6 * inner) + vSun * (0.25 + inner)) + vHot * (0.3 + 0.9 * d * inner);
  col = col * vFogT + vFogS;
  gl_FragColor = vec4(col * al, al * (1.0 - 0.75 * clamp(vHeat, 0.0, 1.0)));
}`;
let puffMat, puffTex;
const ATTRS = [['iPos', 3], ['iVel', 3], ['iT', 4], ['iCol', 4], ['iPhy', 4], ['iExt', 4]];
function makePool(cap, order) {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  const pool = { cap, head: 0, start: 0, n: 0, geo, attrs: [], arr: {} };
  for (const [name, sz] of ATTRS) {
    const arr = new Float32Array(cap * sz);
    if (name === 'iT') for (let i = 0; i < cap; i++) { arr[4 * i] = -1e6; arr[4 * i + 1] = 1; }
    const at = new THREE.InstancedBufferAttribute(arr, sz); at.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute(name, at); pool.attrs.push(at); pool.arr[name] = arr;
  }
  geo.instanceCount = 0;   // nothing until the first puff (warmDraw draws one)
  const mesh = new THREE.Mesh(geo, puffMat); mesh.frustumCulled = false; mesh.renderOrder = order;
  pool.mesh = mesh; group.add(mesh);
  return pool;
}
let FAST, SLOW;
// emit one puff. delay = start in the future (s). stretch > 0 = spark streak (seconds of motion blur)
function puff(P, x, y, z, vx, vy, vz, delay, life, s0, s1, r, g, b, a, drag, acc, heat, coolT, stretch = 0, wind = 1, spin = 0) {
  const i = P.head; P.head = (P.head + 1) % P.cap; P.n++;
  const A = P.arr; let k = 3 * i;
  A.iPos[k] = x; A.iPos[k + 1] = y; A.iPos[k + 2] = z; A.iVel[k] = vx; A.iVel[k + 1] = vy; A.iVel[k + 2] = vz;
  k = 4 * i;
  A.iT[k] = simT + delay; A.iT[k + 1] = life; A.iT[k + 2] = s0; A.iT[k + 3] = s1;
  A.iCol[k] = r; A.iCol[k + 1] = g; A.iCol[k + 2] = b; A.iCol[k + 3] = a;
  A.iPhy[k] = drag; A.iPhy[k + 1] = acc; A.iPhy[k + 2] = heat; A.iPhy[k + 3] = coolT;
  A.iExt[k] = stretch; A.iExt[k + 1] = wind; A.iExt[k + 2] = spin || rnd(-0.25, 0.25); A.iExt[k + 3] = Math.random();
  if (P.geo.instanceCount === 0) P.geo.instanceCount = P.cap;
}
const q = () => partQ >= 1 || Math.random() < partQ;   // quality thinning
function flush(P) {
  if (!P.n) return;
  for (const at of P.attrs) {
    at.clearUpdateRanges();
    const s = at.itemSize;
    if (P.n < P.cap) {
      if (P.start + P.n <= P.cap) at.addUpdateRange(P.start * s, P.n * s);
      else { at.addUpdateRange(P.start * s, (P.cap - P.start) * s); at.addUpdateRange(0, (P.n - (P.cap - P.start)) * s); }
    }
    at.needsUpdate = true;
  }
  P.start = P.head; P.n = 0;
}
function clearPool(P) { const T = P.arr.iT; for (let i = 0; i < P.cap; i++) T[4 * i] = -1e6; P.n = P.cap; P.start = 0; flush(P); P.head = P.start = 0; P.geo.instanceCount = 0; }

// =====================================================================
// Ground disc: draped grid with light pool, shock ring, dust skirt, grass ripples, water foam (one material clone each)
// =====================================================================
const DISC_N = 40;
const DISC_VS = /* glsl */`
varying vec2 vL; varying vec3 vFogT, vFogS, vLit;
#include <common>
${ATM_VS}
#include <logdepthbuf_pars_vertex>
void main() {
  vL = position.xz;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
#ifdef USE_FOG
  vec3 off = (modelMatrix * vec4(position, 1.0)).xyz - cameraPosition;
  vFogS = atmApply(vec3(0.0), cameraPosition, off); vFogT = atmApply(vec3(1.0), cameraPosition, off) - vFogS;
  vLit = atmAmbSky * 1.1 + atmSunCol * clamp(atmSun.y * 2.5, 0.0, 1.0) * 0.8;   // dust is lit like the ground
#else
  vFogS = vec3(0.0); vFogT = vec3(1.0); vLit = vec3(1.0);
#endif
  #include <logdepthbuf_vertex>
}`;
const DISC_FS = /* glsl */`
uniform float uShock, uW, uRing, uDust, uRip, uFlash, uLR, uRmax, uWater, uFoam, uAge;
uniform vec3 uLCol;
varying vec2 vL; varying vec3 vFogT, vFogS, vLit;
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float r = length(vL), ang = atan(vL.y, vL.x);
  float jag = 1.0 + 0.02 * sin(ang * 7.0 + 1.3) + 0.015 * sin(ang * 13.0 + 4.1);   // the front is not a perfect circle
  float x = (r * jag - uShock) / uW;
  float ring = exp(-x * x);
  float behind = smoothstep(uW * 0.5, -uW * 4.0, r * jag - uShock);
  // grass / dust ripples trailing the front
  float rip = sin((uShock - r * jag) * 0.32) * behind * (1.0 - smoothstep(uW * 2.0, uW * 22.0, uShock - r * jag));
  float edge = 1.0 - smoothstep(0.82 * uRmax, uRmax, r);
  vec3 add = vec3(1.0, 0.97, 0.9) * ring * uRing;
  float a = (ring * 0.55 + behind * 0.2) * uDust + rip * uRip;
  vec3 dust = mix(vec3(0.42, 0.37, 0.30), vec3(0.85, 0.9, 0.95), uWater) * vLit;
  // water: bright foam ring + white boil inside
  float foam = uWater * uFoam * (0.55 * exp(-pow((r - uShock * 0.92) / (uW * 1.6), 2.0)) + 0.5 * (1.0 - smoothstep(0.0, uShock * 0.45 + 8.0, r)));
  a += foam;
  add += uLCol * uFlash * exp(-r * r / (uLR * uLR));
  a = clamp(a, 0.0, 0.9) * edge; add *= edge;
  vec3 pre = dust * max(a, 0.0) + add;
  if (dot(pre, vec3(1.0)) + a < 0.002) discard;
  pre = pre * vFogT + vFogS * max(a, 0.0);
  gl_FragColor = vec4(pre, max(a, 0.0));
}`;
const discs = [];
function discGeometry() {
  const g = new THREE.BufferGeometry(), n = DISC_N + 1, idx = [];
  for (let j = 0; j < DISC_N; j++) for (let i = 0; i < DISC_N; i++) { const a = j * n + i, b = a + 1, c = a + n, d = c + 1; idx.push(a, c, b, b, c, d); }
  const pa = new THREE.BufferAttribute(new Float32Array(n * n * 3), 3); pa.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pa); g.setIndex(idx);
  return g;
}
// drape: grid of half-size R around (cx, cz); flat at y = flatY when given (water / roof)
function drapeDisc(D, cx, cy, cz, R, flatY) {
  const g = D.m.geometry, n = DISC_N + 1, pos = g.attributes.position.array;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const u = (i / DISC_N * 2 - 1) * R, v = (j / DISC_N * 2 - 1) * R, k = 3 * (j * n + i);
    pos[k] = u; pos[k + 2] = v;
    pos[k + 1] = flatY != null ? flatY - cy : triHeight(cx + u, cz + v) - cy + 1.6;
  }
  g.attributes.position.needsUpdate = true;
  g.boundingSphere = g.boundingSphere || new THREE.Sphere(); g.boundingSphere.center.set(0, 0, 0); g.boundingSphere.radius = R * 1.5;
  D.m.position.set(cx, cy, cz); D.m.updateMatrix(); D.m.updateMatrixWorld();
}

// =====================================================================
// Condensation shell (hemisphere, fresnel rim) - big blasts only
// =====================================================================
const SHELL_VS = /* glsl */`
varying vec3 vN, vV;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - wp.xyz);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const SHELL_FS = /* glsl */`
uniform float uA;
varying vec3 vN, vV;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float a = uA * (pow(f, 3.0) * 0.9 + 0.06);
#ifdef USE_FOG
  vec3 c = atmAmbSky * 1.6 + atmSunCol * 0.9 + vec3(0.4);
#else
  vec3 c = vec3(1.3);
#endif
  gl_FragColor = vec4(c, a);
  #include <fog_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);
}`;
const shells = [];

// =====================================================================
// FAEB shock dome: translucent hemisphere riding the shock front (faeb.js shockRadius) up to FAEB.domeR. Premultiplied
// blending: a bright fresnel rim with a darker band just inside it (the refraction "shadow" line of a shock seen against the
// sky), faint moving schlieren streaks over the face, a dusty foot where it meets the ground.
// =====================================================================
const DOME_VS = /* glsl */`
varying vec3 vN, vV, vP;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vP = position;
  vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - wp.xyz);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const DOME_FS = /* glsl */`
uniform float uA, uT;
varying vec3 vN, vV, vP;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float rim = pow(f, 3.0);
  float band = smoothstep(0.55, 0.75, f) * (1.0 - smoothstep(0.8, 0.93, f));        // dark refraction band inside the rim
  float sch = 0.5 + 0.5 * sin(vP.y * 31.0 - uT * 22.0 + 2.0 * sin(vP.x * 17.0) + 2.0 * sin(vP.z * 13.0));
  float foot = 1.0 - smoothstep(0.0, 0.18, vP.y);
#ifdef USE_FOG
  vec3 lit = atmAmbSky * 1.5 + atmSunCol * 0.85 + vec3(0.25);
#else
  vec3 lit = vec3(1.3);
#endif
  vec3 dust = vec3(0.55, 0.49, 0.40) * lit;
  float aB = uA * (rim * (0.8 + 0.35 * sch) + 0.035 + foot * 0.35);                 // bright, additive-ish part
  float aD = uA * band * 0.32;                                                        // darkening part (no colour)
  vec3 c = mix(lit, dust, foot);
  gl_FragColor = vec4(c, aB);
  #include <fog_fragment>
  float a = clamp(aB + aD, 0.0, 0.85);
  gl_FragColor = vec4(gl_FragColor.rgb * aB, a);
}`;
let dome = null;
const DM = { on: false, t: 0 };
// FAEB whiteout state (drives ctx.post.flash) and the terrain-following dust ring emitter
const WO = { on: false, t: 0, peak: 0 };
const RING = { on: false, t: 0, x: 0, y: 0, z: 0, acc: 0 };

// =====================================================================
// Lens dirt + streak overlay (full-screen quad drawn in the HDR scene pass -> tone mapped + bloomed)
// =====================================================================
const LENS_VS = /* glsl */`
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const LENS_FS = /* glsl */`
uniform sampler2D uDirt; uniform vec2 uP; uniform float uI, uAspect; uniform vec3 uC;
varying vec2 vUv;
void main() {
  vec2 d = (vUv - uP) * vec2(uAspect, 1.0);
  float r = length(d);
  float dirt = texture2D(uDirt, vUv).r;
  vec3 c = uC * uI * (dirt * (0.6 * exp(-r * 1.6) + 0.12)            // dirt lit by the flash, strongest near it
         + 0.9 * exp(-abs(d.y) * 160.0) * exp(-abs(d.x) * 1.8)       // anamorphic streak
         + 0.25 * exp(-r * 9.0));                                     // veiling glare
  gl_FragColor = vec4(c, 0.0);
}`;
let lens, lensU;

// =====================================================================
// Pools: flashes (sprites), debris (instanced), columns, burning spots, pending pops, shakes
// =====================================================================
const flashes = [];
let flashTex, light, lightT = 99, lightI0 = 0, lightPos = new V3(), lightTail = 0.18, lightTailT = 1 / 1.4, lightEnd = 3;
let rocks, hots;
const rockS = [], hotS = [];   // state per instance
const columns = [], spots = [], pending = [], shakes = [];
let lensT = 99, lensI0 = 0;
const lensP = new V3();

function makeFlashes() {
  flashTex = glowTex([[0, 'rgba(255,255,255,1)'], [0.12, 'rgba(255,240,210,0.9)'], [0.35, 'rgba(255,170,80,0.35)'], [0.7, 'rgba(255,110,30,0.08)'], [1, 'rgba(255,80,0,0)']]);
  for (let i = 0; i < FLASHES; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: flashTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
    sp.visible = false; sp.renderOrder = 8; group.add(sp);
    flashes.push({ sp, t: 0, life: 1, size: 1, i0: 1, grow: 1 });
  }
}
let flashIdx = 0;
function flash(x, y, z, size, life, i0, grow = 0.6) {
  const f = flashes[flashIdx]; flashIdx = (flashIdx + 1) % FLASHES;
  f.sp.position.set(x, y, z); f.sp.visible = true; f.t = 0; f.life = life; f.size = size; f.i0 = i0; f.grow = grow;
  f.sp.scale.setScalar(size * 0.4); f.sp.material.color.setScalar(i0);
}

function makeDebris() {
  // irregular rock: squashed icosahedron with jittered vertices
  const rg = new THREE.IcosahedronGeometry(0.6, 0);
  const p = rg.attributes.position;
  for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * rnd(0.7, 1.3), p.getY(i) * rnd(0.5, 0.9), p.getZ(i) * rnd(0.7, 1.3));
  rg.computeVertexNormals();
  rocks = new THREE.InstancedMesh(rg, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0 }), ROCKS);
  hots = new THREE.InstancedMesh(new THREE.BoxGeometry(0.9, 0.5, 0.7), new THREE.MeshBasicMaterial({ color: 0xffffff }), HOTS);
  for (const [im, S, n] of [[rocks, rockS, ROCKS], [hots, hotS, HOTS]]) {
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < n; i++) {
      im.setMatrixAt(i, _m.makeScale(0, 0, 0)); im.setColorAt(i, _col.setRGB(0.3, 0.27, 0.22));
      S.push({ on: false, p: new V3(), v: new V3(), rot: new V3(), w: new V3(), s: 1, life: 0, bounced: false, rest: false, trail: false, trailT: 0, heat: 0, burn: false, sx: 1, sy: 1, sz: 1 });
    }
    im.instanceColor.setUsage(THREE.DynamicDrawUsage);
    im.count = 0; im.frustumCulled = false; group.add(im);
  }
}
let rockIdx = 0, hotIdx = 0;
function throwChunk(hot, x, y, z, vx, vy, vz, s, r, g, b, trail) {
  const S = hot ? hotS : rockS, im = hot ? hots : rocks;
  const i = hot ? hotIdx : rockIdx;
  if (hot) hotIdx = (hotIdx + 1) % HOTS; else rockIdx = (rockIdx + 1) % ROCKS;
  const d = S[i];
  d.on = true; d.p.set(x, y, z); d.v.set(vx, vy, vz); d.rot.set(rnd(0, 6), rnd(0, 6), rnd(0, 6)); d.w.set(rnd(-9, 9), rnd(-9, 9), rnd(-9, 9));
  d.s = s; d.sx = s * rnd(0.7, 1.4); d.sy = s * rnd(0.5, 1); d.sz = s * rnd(0.7, 1.4);
  d.life = hot ? rnd(25, 40) : rnd(30, 50); d.bounced = false; d.rest = false; d.trail = trail; d.trailT = 0; d.heat = hot ? 1 : 0; d.burn = hot && Math.random() < 0.6;
  im.setColorAt(i, hot ? _col.setRGB(9, 3.2, 0.7) : _col.setRGB(r, g, b));
  im.count = hot ? HOTS : ROCKS;
}

function addColumn(kind, x, y, z, dur, size, rate, r, g, b, a = 1) {
  let c = columns.find(c => !c.on);
  if (!c) { c = columns[0]; for (const o of columns) if (o.t / o.dur > c.t / c.dur) c = o; }   // replace the oldest
  Object.assign(c, { on: true, kind, x, y, z, t: 0, dur, size, rate, r, g, b, a, acc: 0 });
}
function addSpot(x, y, z, dur, size) {
  let s = spots.find(s => !s.on);
  if (!s) { s = spots[0]; for (const o of spots) if (o.t / o.dur > s.t / s.dur) s = o; }
  Object.assign(s, { on: true, x, y, z, t: 0, dur, size, acc: 0, sacc: 0 });
}
function addPending(t, x, y, z, e) {
  const s = pending.find(p => !p.on); if (!s) return false;
  s.on = true; s.t = t; s.x = x; s.y = y; s.z = z; s.e = e; return true;
}

// =====================================================================
// Camera: shake (smooth noise) + FOV punch, applied only around the render call
// =====================================================================
const shSaveP = new V3(), shSaveQ = new THREE.Quaternion();
let shNow = 0, fovNow = 0, shPhase = 0;
function wrapRender() {
  const inner = ctx.render;
  const wrapped = () => {
    const cam = ctx.camera;
    if (shNow < 0.005 && fovNow < 0.01) return inner();
    shSaveP.copy(cam.position); shSaveQ.copy(cam.quaternion);
    const fov0 = cam.fov, t = shPhase;
    const n1 = Math.sin(t * 37.1) * 0.6 + Math.sin(t * 61.7 + 1.3) * 0.4, n2 = Math.sin(t * 43.3 + 2.1) * 0.6 + Math.sin(t * 71.9) * 0.4,
      n3 = Math.sin(t * 29.3 + 0.7) * 0.5 + Math.sin(t * 53.9 + 3.1) * 0.5;
    cam.position.x += n1 * shNow * 0.35; cam.position.y += n2 * shNow * 0.5; cam.position.z += n3 * shNow * 0.35;
    cam.quaternion.multiply(_q.setFromEuler(_e.set(n2 * 0.006 * shNow, n3 * 0.004 * shNow, n1 * 0.007 * shNow)));
    cam.updateMatrixWorld();
    if (fovNow > 0.01) { cam.fov = fov0 * (1 + fovNow); cam.updateProjectionMatrix(); }
    try { inner(); } finally {
      cam.position.copy(shSaveP); cam.quaternion.copy(shSaveQ); cam.updateMatrixWorld();
      if (cam.fov !== fov0) { cam.fov = fov0; cam.updateProjectionMatrix(); }
    }
  };
  for (const k of Object.keys(inner)) if (k.startsWith('__')) wrapped[k] = inner[k];   // keep other wrappers' markers (bombs.js)
  wrapped.__blastShake = true;
  ctx.render = wrapped;
}
function addShake(delay, amp, fov) {
  let s = shakes.find(s => !s.on);
  if (!s) { s = shakes[0]; for (const o of shakes) if (o.t > s.t) s = o; }
  s.on = true; s.t = -delay; s.amp = amp; s.fov = fov;
}
function updateShake(dt) {
  shNow = 0; fovNow = 0; shPhase += dt;
  for (const s of shakes) {
    if (!s.on) continue;
    s.t += dt; if (s.t < 0) continue;
    const a = s.amp * (Math.exp(-s.t * 5.5) + 0.25 * Math.exp(-s.t * 1.2));   // sharp jolt + rumble
    // FOV punch: wider for ~0.1 s, then a short overshoot back
    const f = s.fov * (s.t < 0.06 ? s.t / 0.06 : Math.exp(-(s.t - 0.06) * 9) * Math.cos((s.t - 0.06) * 14));
    shNow += a; fovNow += f;
    if (a < 0.01 && s.t > 0.5) s.on = false;
  }
  fovNow = clamp(fovNow, -0.03, 0.09); shNow = Math.min(shNow, 6);
  if (!ctx.render.__blastShake) wrapRender();
}

// =====================================================================
// The blast
// =====================================================================
const BIN = { x: 0, y: 0, z: 0 };
function blast(pos, opt = {}) {
  if (!inited || !pos) return 0;
  const kind = opt.kind || 'he';
  if (kind === 'cluster' && (opt.points || opt.count)) return clusterPattern(pos, opt);
  const E = Math.max(0.01, opt.energy ?? (kind === 'cluster' ? 0.15 : kind === 'practice' ? 0.05 : 1));
  const x = pos.x, z = pos.z;
  let y = pos.y;
  const wl = opt.onWater === false ? null : opt.onWater ? (ctx.water?.levelAt?.(x, z) ?? y) : waterAt(x, z, y);
  const onWater = wl != null, onRoof = !onWater && !!opt.onRoof;
  if (onWater) y = wl;
  const gY = onWater ? wl : triHeight(x, z);
  if (opt.normal) _n.set(opt.normal.x, opt.normal.y, opt.normal.z).normalize(); else if (onWater || onRoof) _n.set(0, 1, 0); else terrainNormal(x, z, _n);
  const cam = ctx.camera.position, dist = Math.hypot(cam.x - x, cam.y - y, cam.z - z), nf = night();
  const isF = kind === 'faeb';
  // sound
  let delay = opt.delay;
  if (opt.sound && ctx.audio.at) {
    BIN.x = x; BIN.y = y; BIN.z = z;
    const d = isF ? ctx.audio.at(BIN, 'faeb', 1, { delay: Math.min(shockArrival(dist), 12) })
      : ctx.audio.at(BIN, kind === 'practice' || kind === 'cluster' ? 'secondary' : 'bomb', kind === 'practice' ? 0.25 : E);
    if (delay == null && d >= 0) delay = d;
  }
  if (!(delay >= 0)) delay = Math.min(isF ? shockArrival(dist) : dist / C_SOUND, 12);

  if (isF) {
    faeb(x, y, z, gY, E, onWater, onRoof, dist, nf);
    // camera: heavy shake + FOV punch when the shock front arrives (the jet itself gets its buffet from bombs.js / flight.js)
    const range = FAEB.effectR, inner = FAEB.dmgR;
    if (dist < range) addShake(delay, 5.5 * (1 - dist / range) ** 1.5 + (dist < inner ? 3 * (1 - dist / inner) : 0), dist < 1500 ? 0.08 * (1 - dist / 1500) : 0);
    return delay;
  }

  if (kind === 'practice') practice(x, y, z, E, onWater);
  else if (kind === 'cluster') pop(x, y, z, E, onWater, onRoof);
  else heavy(x, y, z, gY, E, kind, onWater, onRoof, dist, nf);

  // camera: shake + FOV punch when the shock arrives (scaled by energy and distance)
  const ek = Math.sqrt(E), range = 2600 * ek + 150;
  if (dist < range) {
    const fall = (1 - dist / range) ** 2;
    const amp = (kind === 'practice' ? 0.2 : 1) * (3.2 * ek * fall + (dist < 500 * ek ? 3.5 * ek * (1 - dist / (500 * ek)) : 0));
    const fov = dist < 600 * ek && kind !== 'practice' ? 0.07 * Math.min(1.5, ek) * (1 - dist / (600 * ek)) : 0;
    addShake(delay, amp, fov);
  }
  return delay;
}

// ---- HE / guided (also the big blasts)
function heavy(x, y, z, gY, E, kind, onWater, onRoof, dist, nf) {
  const k3 = Math.cbrt(E), ek = Math.sqrt(E), guided = kind === 'guided';
  const fireK = guided ? 0.85 : 1, dirtK = onRoof ? 0 : guided ? 1.35 : 1;
  const F = FAST, S = SLOW;
  // --- flash: white core + wide warm glare, scene light, lens flare
  flash(x, y + 4 * k3, z, 70 * k3 * (1 + 0.5 * nf), 0.22, 9 * (1 + 0.8 * nf), 0.5);
  flash(x, y + 10 * k3, z, 200 * k3 * (1 + 0.4 * nf), 0.5, 1.3 * (1 + 1.0 * nf), 0.3);
  if (lightT > 0.35 || dist < ctx.camera.position.distanceTo(lightPos)) {
    lightPos.set(x, y + 12 * k3, z); lightT = 0; lightI0 = 6e5 * E * (0.35 + 1.65 * nf); lightTail = 0.18; lightTailT = 1 / 1.4; lightEnd = 3;
  }
  startLens(x, y + 6 * k3, z, E, dist, nf);
  // --- ground disc: light pool + shock ring + dust skirt + ripples (+ foam)
  const D = discs.find(d => !d.on) || discs.reduce((a, b) => (a.t > b.t ? a : b));
  const R = 240 * ek + 60;
  drapeDisc(D, x, gY, z, R, onWater ? gY + 0.4 : null);
  Object.assign(D, { on: true, t: 0, E, R, water: onWater ? 1 : 0, life: onWater ? 9 : 1.6, faeb: false });
  D.m.visible = true;
  // --- condensation shell (bigger blasts; humid / visible mostly close)
  if (E >= 0.6 && partQ > 0.5) {
    const s = shells.find(s => !s.on) || shells[0];
    s.on = true; s.t = 0; s.E = E; s.m.position.set(x, y, z); s.m.visible = true; s.m.scale.setScalar(1);
  }
  const wf = 1;
  // --- fireball: hot puffs settling on a hemisphere, cooling into dark smoke and rising
  const Rf = 27 * k3 * fireK;
  const nFire = Math.round(52 * fireK * Math.min(2.2, ek));
  for (let i = 0; i < nFire; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.05, 1), rnd(-1, 1)).normalize();
    const kd = rnd(2.2, 3.5), rr = Rf * rnd(0.12, 0.8);
    const vx = _a.x * rr * kd, vy = _a.y * rr * kd + rnd(2, 8), vz = _a.z * rr * kd;
    const dark = onWater ? rnd(0.55, 0.7) : rnd(0.05, 0.09);
    puff(F, x, y + 2, z, vx, vy, vz, rnd(0, 0.04), rnd(7, 13) * (onWater ? 0.6 : 1), 0.45 * Rf, Rf * rnd(1.1, 1.6), dark, dark * 0.95, dark * 0.9, 0.95, kd, rnd(1.2, 2.4), 1, rnd(0.9, 1.8) * Math.min(1.6, k3), 0, wf);
  }
  // rising fireball -> mushroom cap + stem (heavy bombs), a small rising cap otherwise
  const cap = onWater ? 0 : clamp((E - 0.5) / 1.5, 0, 1);
  const H = (45 + 80 * cap) * k3, rc = (13 + 20 * cap) * k3;
  const nCap = onWater ? 0 : Math.round((10 + 26 * cap) * Math.min(2, ek));
  for (let i = 0; i < nCap; i++) {
    if (!q()) continue;
    const a = (i / nCap) * 6.283 + rnd(-0.2, 0.2), kd = rnd(0.9, 1.2), tr = rc * rnd(0.6, 1.1);
    const tx = Math.cos(a) * tr, tz = Math.sin(a) * tr, ty = H + rnd(-0.2, 0.25) * rc;
    const dark = rnd(0.1, 0.15);
    puff(F, x + rnd(-2, 2), y + 3, z + rnd(-2, 2), tx * kd, ty * kd, tz * kd, rnd(0.03, 0.12), rnd(14, 22), 10 * k3, rc * rnd(1.3, 1.9), dark, dark * 0.94, dark * 0.88, 0.92,
      kd, 0.6 + 0.6 * cap, 1, rnd(1.4, 2.6) * (0.7 + 0.5 * cap), 0, wf, rnd(-0.4, 0.4));
  }
  const nStem = onWater ? 0 : Math.round((9 + 14 * cap) * Math.min(2, ek));
  for (let i = 0; i < nStem; i++) {
    if (!q()) continue;
    const h = H * (0.05 + 0.85 * i / Math.max(1, nStem - 1)) * rnd(0.9, 1.1), kd = rnd(0.8, 1.1), dark = rnd(0.1, 0.15);
    puff(F, x, y + 2, z, rnd(-3, 3), h * kd, rnd(-3, 3), rnd(0, 0.1), rnd(12, 20), 7 * k3, rc * rnd(0.8, 1.2), dark, dark * 0.95, dark * 0.9, 0.9, kd, 0.5, 0.7, rnd(0.8, 1.6), 0, wf);
  }
  // --- earth fountain: dirt cone (streaks + puffs) along the surface normal, base surge ring
  if (!onWater && dirtK > 0) {
    const nD = Math.round(70 * dirtK * Math.min(2.2, ek));
    for (let i = 0; i < nD; i++) {
      if (!q()) continue;
      _a.set(rnd(-0.42, 0.42), 1, rnd(-0.42, 0.42)).normalize(); _a.lerp(_n, 0.35).normalize();
      const sp = rnd(35, 125) * Math.sqrt(ek) * dirtK ** 0.5, l = rnd(0.16, 0.3), streak = i % 3 === 0;
      puff(F, x, y + 1, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0, 0.05), rnd(2.5, 5), streak ? 1.5 : 4, streak ? rnd(4, 8) : rnd(13, 28) * k3,
        l * 1.1, l * 0.95, l * 0.75, streak ? 1 : 0.85, streak ? 0.35 : 0.9, -9.8, 0, 0, streak ? 0.05 : 0, 0.5);
    }
    // base surge: dust rolling outwards along the ground
    const nB = Math.round(40 * Math.min(2, ek));
    for (let i = 0; i < nB; i++) {
      if (!q()) continue;
      const a = i / nB * 6.283 + rnd(-0.1, 0.1), sp = rnd(45, 85) * ek, l = rnd(0.42, 0.55);
      puff(F, x, y + 3, z, Math.cos(a) * sp, rnd(1, 6), Math.sin(a) * sp, rnd(0.05, 0.25), rnd(9, 15), 10 * k3, rnd(35, 55) * k3, l, l * 0.92, l * 0.78, 0.5, 1.4, 0.15, 0, 0, 0, 1);
    }
  }
  if (onWater) {   // water column + spray ring + mist
    const nW = Math.round(80 * Math.min(2, ek));
    for (let i = 0; i < nW; i++) {
      if (!q()) continue;
      _a.set(rnd(-0.28, 0.28), 1, rnd(-0.28, 0.28)).normalize();
      const sp = rnd(40, 120) * Math.sqrt(ek), streak = i % 2 === 0;
      puff(F, x, y, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0, 0.08), rnd(3, 6), streak ? 2 : 5, streak ? 5 : rnd(16, 30) * k3, 0.92, 0.95, 1, streak ? 0.9 : 0.7, 0.5, -9.8, 0, 0, streak ? 0.04 : 0, 0.4);
    }
    const nR = Math.round(48 * Math.min(2, ek));
    for (let i = 0; i < nR; i++) {
      if (!q()) continue;
      const a = i / nR * 6.283, sp = rnd(40, 70) * ek;
      puff(F, x, y + 1, z, Math.cos(a) * sp, rnd(6, 16), Math.sin(a) * sp, rnd(0, 0.1), rnd(3, 6), 4, rnd(14, 24) * k3, 0.9, 0.93, 0.97, 0.7, 1.5, -4, 0, 0, 0, 1);
    }
    addColumn('steam', x, y, z, 25, 18 * k3, 1.2, 0.85, 0.87, 0.9, 0.5);
  }
  // --- sparks / embers (HDR streaks, ballistic)
  const nS = Math.round(55 * Math.min(2, ek));
  for (let i = 0; i < nS; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.15, 1.3), rnd(-1, 1)).normalize();
    const sp = rnd(50, 170);
    puff(F, x, y + 2, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0, 0.06), rnd(1.2, 3), 0.5, 0.25, 0.25, 0.1, 0.04, 1, 0.45, -9.8, 1.6, rnd(1.5, 3), 0.025, 0.2);
  }
  // --- debris chunks: rocks (dirt / rock / roof tiles), some trailing smoke, a few glowing that start fires where they land
  if (!onWater) {
    const nR = Math.round((onRoof ? 26 : 32) * Math.min(2, ek) * (0.5 + 0.5 * partQ));
    for (let i = 0; i < nR; i++) {
      _a.set(rnd(-0.6, 0.6), 1, rnd(-0.6, 0.6)).normalize(); _a.lerp(_n, 0.3).normalize();
      const sp = rnd(25, 85) * Math.sqrt(ek), s = rnd(0.35, 1.5) * (i < 4 ? 1.6 : 1);
      let r, g, b;
      if (onRoof && i % 2) { r = rnd(0.35, 0.5); g = rnd(0.13, 0.2); b = rnd(0.08, 0.12); }   // roof tiles
      else { const l = rnd(0.12, 0.28); r = l * 1.1; g = l; b = l * 0.82; }
      throwChunk(false, x, y + 1.5, z, _a.x * sp, _a.y * sp, _a.z * sp, s, r, g, b, i % 4 === 0);
    }
    const nH = Math.round(7 * Math.min(2, ek));
    for (let i = 0; i < nH; i++) {
      _a.set(rnd(-1, 1), rnd(0.6, 1.5), rnd(-1, 1)).normalize();
      const sp = rnd(30, 70) * Math.sqrt(ek);
      throwChunk(true, x, y + 2, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0.5, 1.1), 0, 0, 0, true);
    }
    // a couple of burning spots right at the crater rim
    for (let i = 0; i < 2 + Math.round(2 * ek); i++) {
      const a = rnd(0, 6.283), r = rnd(6, 18) * k3, px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
      addSpot(px, triHeight(px, pz), pz, rnd(20, 45), rnd(0.8, 1.4));
    }
  }
  // --- lingering smoke column (60-120 s), drifting with the wind
  if (!onWater) addColumn('smoke', x, y, z, rnd(65, 110) * Math.min(1.3, 0.75 + 0.25 * ek), 16 * k3, 2.8 * Math.min(2, ek), 0.12, 0.115, 0.11);
}

// ---- FAEB (fuel-air explosive, faeb.js): whiteout + terrain flash, shock dome + dust ring, ~400 m fireball, ~1.7 km plume (~55 s)
function viewFactor(x, y, z) {   // 1 = centre of the screen .. 0 = off screen / behind
  const cam = ctx.camera;
  _v4.set(x, y, z, 1).applyMatrix4(cam.matrixWorldInverse).applyMatrix4(cam.projectionMatrix);
  if (_v4.w <= 0) return 0;
  return 1 - smooth(0.3, 1.4, Math.max(Math.abs(_v4.x / _v4.w), Math.abs(_v4.y / _v4.w)));
}
function faeb(x, y, z, gY, E, onWater, onRoof, dist, nf) {
  const F = FAST, S = SLOW, Rf = FAEB.fireR, k = Rf / 400;   // k: puff / flash size scale (tuned at fireR 400)
  const nk = c => Math.round(c / k ** 1.5);   // bigger puffs -> fewer of them (same overdraw budget)
  // --- flash: blinding core + huge warm glare, long-burning scene light, lens flare, whiteout through the post pipeline,
  // warm flash on terrain / buildings through the shared atmBlast uniform (no extra scene light: no program rebuild)
  flash(x, y + 60 * k, z, 1100 * k * (1 + 0.4 * nf), 0.6, 16 * (1 + 0.8 * nf), 0.7);
  flash(x, y + 150 * k, z, 3400 * k * (1 + 0.3 * nf), 1.8, 2.6 * (1 + 1.0 * nf), 0.35);
  lightPos.set(x, y + 120, z); lightT = 0; lightI0 = 6e5 * E * (0.35 + 1.65 * nf); lightTail = 0.3; lightTailT = 3.5; lightEnd = 12;
  startLens(x, y + 80, z, E, dist, nf);
  Object.assign(GLOW, { on: true, t: 0, x, y: y + 0.35 * Rf, z, r: 900 * k });
  _b.set(x, y + 80, z);
  WO.on = true; WO.t = 0; WO.peak = flashPeak(dist, viewFactor(x, y + 80, z), terrainOccluded(_b));
  // --- ground disc (shock ring, light pool, dust skirt) out to the dust ring, the dome itself, the dust ring emitter
  const D = discs.find(d => !d.on) || discs.reduce((a, b) => (a.t > b.t ? a : b));
  const R = FAEB.ringR * 1.1;
  drapeDisc(D, x, gY, z, R, onWater ? gY + 0.4 : null);
  Object.assign(D, { on: true, t: 0, E, R, water: onWater ? 1 : 0, life: shockArrival(FAEB.ringR) + 0.6, faeb: true });
  D.m.visible = true;
  DM.on = true; DM.t = 0; dome.position.set(x, gY - 3, z); dome.scale.setScalar(1); dome.visible = true;
  dome.material.uniforms.uA.value = 0;
  Object.assign(RING, { on: !onWater, t: 0, x, y: gY, z, acc: 0 });
  // --- fireball (~Rf): a white-hot core (HDR, short) inside the burning fuel-air cloud (white-yellow -> orange -> lit grey smoke)
  for (let i = 0, n = nk(40); i < n; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.1, 0.8), rnd(-1, 1)).normalize();
    const kd = rnd(2, 3), rr = Rf * rnd(0.05, 0.45), l = rnd(0.5, 0.6);
    puff(F, x, y + 20, z, _a.x * rr * kd, _a.y * rr * kd * 0.8 + rnd(10, 25), _a.z * rr * kd, rnd(0, 0.05), rnd(5, 8), 80 * k, rnd(230, 320) * k,
      l, l * 0.96, l * 0.9, 0.95, kd, rnd(2, 4), rnd(2.6, 3.4), rnd(1.4, 2.4), 0, 0.6);
  }
  for (let i = 0, n = nk(140); i < n; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.05, 0.7), rnd(-1, 1)).normalize();
    const kd = rnd(1.6, 2.6), rr = Rf * rnd(0.3, 0.85), l = rnd(0.4, 0.52);
    puff(F, x + _a.x * 20, y + 8, z + _a.z * 20, _a.x * rr * kd, _a.y * rr * kd + rnd(6, 18), _a.z * rr * kd, rnd(0, 0.08), rnd(10, 16), 60 * k, rnd(180, 260) * k,
      l, l * 0.96, l * 0.9, 0.95, kd, rnd(1, 2.5), rnd(1.6, 2.4), rnd(2.5, 4), 0, 1);
  }
  // --- thermal plume: cap (torus + filled top) and stem rise on the same exponential profile H·(1 − e^(−k t)) + ½·acc·t², so
  // the stem stays attached to the cap; cap top ≈ FAEB.plumeH at the end, cap ≈ FAEB.capW wide; long-lived -> SLOW pool.
  // Bright lit white-grey outside, a warm orange-red glowing core for the first ~10 s (inner puffs keep their heat longer).
  const life = FAEB.plumeLife, kc = 0.16, accC = 0.2;
  const H0 = FAEB.plumeH - 150 * k - 0.5 * accC * life * life;   // cap centre ≈ plumeH − ½ puff at the end of its life
  const rc = FAEB.capW / 2 - 140 * k;
  const nCap = nk(260);
  for (let i = 0; i < nCap; i++) {
    if (!q()) continue;
    const inner = i % 4 === 0, a = (i / nCap) * 6.283 + rnd(-0.15, 0.15);
    const tr = inner ? rc * rnd(0, 0.5) : rc * rnd(0.55, 1.05), dy = inner ? rnd(0.02, 0.1) * H0 : rnd(-0.07, 0.05) * H0;
    const l = inner ? rnd(0.5, 0.62) : rnd(0.62, 0.78), heat = inner ? rnd(0.8, 1.2) : rnd(0.5, 0.9), coolT = inner ? rnd(9, 14) : rnd(3, 5);
    puff(S, x + Math.cos(a) * 30, y + 20, z + Math.sin(a) * 30, Math.cos(a) * tr * kc, (H0 + dy) * kc, Math.sin(a) * tr * kc, rnd(0.05, 0.4), life * rnd(0.92, 1.05),
      rnd(80, 120) * k, rnd(220, 300) * k, l, l * 0.985, l * 0.965, 0.92, kc, accC * rnd(0.85, 1.15), heat, coolT, 0, rnd(1.4, 2), rnd(-0.15, 0.15));
  }
  const nStem = nk(190);
  for (let i = 0; i < nStem; i++) {
    if (!q()) continue;
    const f = 0.02 + 0.84 * i / (nStem - 1), l = 0.48 + 0.16 * f + rnd(-0.03, 0.03);   // dusty at the foot, lighter grey up the stem
    const sa = rnd(0, 6.283), so = rnd(0, 60) * k * (1 - 0.5 * f);   // ~(250-350)·k m thick column (wider foot)
    puff(S, x + Math.cos(sa) * so, y + 10, z + Math.sin(sa) * so, Math.cos(sa) * so * kc, H0 * f * kc, Math.sin(sa) * so * kc, rnd(0.05, 0.3), life * rnd(0.8, 0.95), 60 * k, rnd(240, 340) * k * (0.75 + 0.35 * f),
      l, l * (0.93 + 0.05 * f), l * (0.84 + 0.12 * f), 0.9, kc, accC * f, f < 0.4 ? 1.0 : 0.6, rnd(2.5, 4.5), 0, 0.9 + 1.1 * f);
  }
  // --- condensation rings: two thin white collars around the rising column (humid air lifted into the low-pressure wake)
  // (dense ring of wide, faint puffs: reads as a soft band, not a string of beads; not quality-thinned: few puffs)
  for (const [fH, rk, dl] of [[0.55, 1.15, 0.6], [0.78, 1.0, 1.4]]) {
    const n = 72;
    for (let i = 0; i < n; i++) {
      const a = i / n * 6.283 + rnd(-0.03, 0.03), r = rc * rk * rnd(0.97, 1.03), ca = Math.cos(a), sa = Math.sin(a);
      puff(S, x + ca * 30, y + 20, z + sa * 30, ca * r * kc, H0 * fH * kc + rnd(-1, 1), sa * r * kc, dl + rnd(0, 0.15), rnd(14, 20), 40 * k, rnd(120, 160) * k,
        0.95, 0.97, 1.0, 0.15, kc, accC * fH, 0, 0, 0, 0.9 + 1.1 * fH, rnd(-0.05, 0.05));
    }
  }
  // --- base surge: dust rolling out along the ground behind the shock (~(500-850)·k m)
  if (!onWater) for (let i = 0, n = nk(140); i < n; i++) {
    if (!q()) continue;
    const a = i / n * 6.283 + rnd(-0.05, 0.05), sp = rnd(220, 380) * k, l = rnd(0.5, 0.62);
    puff(F, x, y + 6, z, Math.cos(a) * sp, rnd(1, 10), Math.sin(a) * sp, rnd(0.05, 0.4), rnd(14, 22), 40 * k, rnd(140, 220) * k, l, l * 0.93, l * 0.82, 0.5, 0.45, 0.1, 0, 0, 0, 1);
  }
  // --- sparks / embers
  for (let i = 0; i < 110; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.15, 1.3), rnd(-1, 1)).normalize();
    const sp = rnd(100, 300);
    puff(F, x, y + 6, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0, 0.08), rnd(1.5, 3.5), 0.9, 0.45, 0.25, 0.1, 0.04, 1, 0.4, -9.8, 1.8, rnd(1.5, 3), 0.03, 0.2);
  }
  // --- debris + burning spots around the crater rim
  if (!onWater) {
    for (let i = 0; i < Math.round(40 * (0.5 + 0.5 * partQ)); i++) {
      _a.set(rnd(-0.7, 0.7), 1, rnd(-0.7, 0.7)).normalize(); _a.lerp(_n, 0.3).normalize();
      const sp = rnd(40, 140), l = rnd(0.12, 0.28);
      throwChunk(false, x + rnd(-40, 40), y + 2, z + rnd(-40, 40), _a.x * sp, _a.y * sp, _a.z * sp, rnd(0.4, 1.6), l * 1.1, l, l * 0.82, i % 4 === 0);
    }
    for (let i = 0; i < 14; i++) {
      _a.set(rnd(-1, 1), rnd(0.5, 1.4), rnd(-1, 1)).normalize();
      const sp = rnd(40, 110);
      throwChunk(true, x, y + 3, z, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0.5, 1.1), 0, 0, 0, true);
    }
    for (let i = 0; i < 12; i++) {
      const a = rnd(0, 6.283), r = rnd(30, 0.55 * FAEB.craterD), px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
      addSpot(px, triHeight(px, pz), pz, rnd(30, 60), rnd(1.4, 2.4));
    }
    addColumn('smoke', x, gY, z, 100, 60, 5, 0.3, 0.29, 0.28);
  } else addColumn('steam', x, y, z, 30, 60, 2, 0.85, 0.87, 0.9, 0.5);
}
function updateDome(dt) {
  if (!DM.on) return;
  DM.t += dt;
  const R = shockRadius(DM.t);
  if (R >= FAEB.domeR) { DM.on = false; dome.visible = false; return; }
  dome.scale.set(R, R * 0.92, R);
  const U = dome.material.uniforms; U.uT.value = DM.t;
  U.uA.value = 0.6 * Math.min(1, DM.t * 25) * (1 - smooth(0.45 * FAEB.domeR, FAEB.domeR, R));
}
// ground-hugging dust ring: puffs spawned on the terrain under the shock front every ~0.09 s until it reaches the dome radius
function updateRing(dt) {
  if (!RING.on) return;
  RING.t += dt;
  const R = shockRadius(RING.t);
  if (R > FAEB.ringR) { RING.on = false; return; }
  if ((RING.acc += dt) < 0.14 || R < 80) return;
  RING.acc = 0;
  const n = Math.round(clamp(R / 25, 12, 80)), ph = rnd(0, 6.283), sk = (0.7 + 0.6 * R / FAEB.ringR) * FAEB.ringR / 1400;
  for (let i = 0; i < n; i++) {
    if (!q()) continue;
    const a = ph + i / n * 6.283 + rnd(-0.05, 0.05), ca = Math.cos(a), sa = Math.sin(a), px = RING.x + ca * R, pz = RING.z + sa * R;
    const gy = triHeight(px, pz), l = rnd(0.48, 0.6), sp = rnd(25, 50);
    puff(FAST, px, gy + rnd(4, 10), pz, ca * sp, rnd(2, 7), sa * sp, 0, rnd(7, 11), 20, rnd(60, 100) * sk, l, l * 0.93, l * 0.8, 0.5, 0.9, 0.12, 0, 0, 0, 1);
  }
}
// warm flash on terrain / buildings (sky.js atmBlast / atmBlastCol, read by the terrain, photo-mesh and building shaders):
// ~0.15 s rise, ~1 s decay of the flash, then a faint fireball glow for a few s; atmBlastCol = 0 when off (shader early-out)
const GLOW = { on: false, t: 0, x: 0, y: 0, z: 0, r: 900 };
function updateGlow(dt) {
  if (!GLOW.on) return;
  GLOW.t += dt;
  const t = GLOW.t, U = ATM_UNIFORMS, nf = night();
  if (t > 8) { GLOW.on = false; U.atmBlastCol.value.set(0, 0, 0); return; }
  const I = (t < 0.15 ? t / 0.15 : Math.exp(-(t - 0.15) / 0.9)) * 6 + 0.5 * Math.exp(-t / 2.5) * (1 - smooth(6, 8, t));
  const w = Math.exp(-t * 3);   // white-yellow at the peak -> orange
  U.atmBlast.value.set(GLOW.x, GLOW.y, GLOW.z, GLOW.r);
  U.atmBlastCol.value.set(1, 0.62 + 0.3 * w, 0.3 + 0.45 * w).multiplyScalar(I * (1 + 1.5 * nf));
}
// whiteout: exposure gain + veil in the final post pass (ctx.post.flash), auto exposure held until the flash has decayed
function updateWhiteout(dt) {
  if (!WO.on) return;
  WO.t += dt;
  const w = whiteout(WO.t, WO.peak), P = ctx.post?.flash;
  if (P) { P.gain = 1 + 7 * w; P.veil = 0.5 * w; P.hold = 1 - smooth(1.8, 3.2, WO.t); }
  if (WO.t > 3.2) { WO.on = false; if (P) { P.gain = 1; P.veil = 0; P.hold = 0; } }
}

// ---- one cluster bomblet: sharp pop, sparks, a fist of dirt, small smoke
function pop(x, y, z, E, onWater, onRoof) {
  const k3 = 1.35 * Math.cbrt(E / 0.15), F = FAST, nf = night();
  flash(x, y + 6 * k3, z, 20 * k3 * (1 + 0.4 * nf), 0.14, 7 * (1 + 0.8 * nf), 0.4);
  if (lightT > 0.2 && lightEnd <= 3) { lightPos.set(x, y + 5, z); lightT = 0; lightI0 = 1.2e5 * k3 * (0.35 + 1.65 * nf); lightTail = 0.18; lightTailT = 1 / 1.4; }
  for (let i = 0; i < 14; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.1, 1), rnd(-1, 1)).normalize();
    const kd = rnd(3, 4.5), rr = 4.5 * k3 * rnd(0.3, 1);
    const dark = onWater ? 0.7 : rnd(0.08, 0.13);
    puff(F, x, y + 1, z, _a.x * rr * kd, _a.y * rr * kd + 2, _a.z * rr * kd, 0, rnd(6, 11), 2, 8 * k3 * rnd(1, 1.6), dark, dark * 0.95, dark * 0.9, 0.92, kd, 0.9, 1, rnd(0.4, 0.8));
  }
  for (let i = 0; i < 14; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.2, 1.2), rnd(-1, 1)).normalize();
    const sp = rnd(40, 120);
    puff(F, x, y + 1, z, _a.x * sp, _a.y * sp, _a.z * sp, 0, rnd(0.6, 1.6), 0.4, 0.2, 0.25, 0.1, 0.04, 1, 0.5, -9.8, 1.6, rnd(1, 2), 0.02, 0.2);
  }
  if (!onRoof) for (let i = 0; i < 9; i++) {
    if (!q()) continue;
    _a.set(rnd(-0.5, 0.5), 1, rnd(-0.5, 0.5)).normalize();
    const sp = rnd(18, 45) * k3, l = onWater ? 0.9 : rnd(0.18, 0.3);
    puff(F, x, y + 0.5, z, _a.x * sp, _a.y * sp, _a.z * sp, 0, rnd(1.8, 3.2), 1.5, rnd(5, 10), l * 1.1, l, onWater ? 1 : l * 0.8, 0.85, 0.9, -9.8, 0, 0, i % 3 ? 0 : 0.04, 0.5);
  }
  const l = onWater ? 0.85 : 0.42;
  for (let i = 0; i < 6; i++) {
    if (!q()) continue;
    const a = rnd(0, 6.283), sp = rnd(8, 20);
    puff(F, x, y + 1.5, z, Math.cos(a) * sp, rnd(1, 4), Math.sin(a) * sp, rnd(0.05, 0.2), rnd(6, 10), 4, rnd(12, 20) * k3, l, l * 0.93, l * 0.8, 0.45, 1.2, 0.2, 0, 0);
  }
  puff(SLOW, x, y + 4, z, rnd(-1, 1), rnd(2, 4), rnd(-1, 1), 0.3, rnd(18, 30), 6, rnd(24, 38), 0.15, 0.145, 0.14, 0.6, 0.3, 0.15, 0, 0, 0, 1);
  if (!onWater && !onRoof && Math.random() < 0.35) {
    _a.set(rnd(-1, 1), rnd(0.7, 1.4), rnd(-1, 1)).normalize();
    throwChunk(Math.random() < 0.3, x, y + 1, z, _a.x * 30, _a.y * 30, _a.z * 30, rnd(0.3, 0.6), 0.2, 0.18, 0.15, false);
  }
}
function clusterPattern(pos, opt) {
  const pts = opt.points, n = pts ? pts.length : Math.max(1, opt.count | 0), R = opt.radius ?? 100, spread = opt.spread ?? 0.5;
  const E = opt.energy ?? 0.15;
  const cam = ctx.camera.position;
  for (let i = 0; i < n; i++) {
    let px, py, pz;
    if (pts) { px = pts[i].x; py = pts[i].y; pz = pts[i].z; }
    else { const a = rnd(0, 6.283), r = R * Math.sqrt(Math.random()); px = pos.x + Math.cos(a) * r; pz = pos.z + Math.sin(a) * r; py = triHeight(px, pz); }
    const t = rnd(0, spread);
    if (t < 0.01) blast(BIN_set(px, py, pz), { kind: 'cluster', energy: E, delay: undefined });
    else addPending(t, px, py, pz, E);
  }
  // one shake for the whole pattern (the pops themselves shake a little each)
  const d = Math.hypot(cam.x - pos.x, cam.y - pos.y, cam.z - pos.z);
  if (opt.sound && ctx.audio.at) ctx.audio.at(pos, 'bomb', 0.6);
  return opt.delay ?? Math.min(d / C_SOUND, 12);
}
const BIN2 = { x: 0, y: 0, z: 0 };
function BIN_set(x, y, z) { BIN2.x = x; BIN2.y = y; BIN2.z = z; return BIN2; }

// ---- practice bomb: small white spotting charge + coloured marker smoke
function practice(x, y, z, E, onWater) {
  const F = FAST, nf = night();
  flash(x, y + 1.5, z, 14 * (1 + 0.5 * nf), 0.12, 4 * (1 + 0.8 * nf), 0.4);
  for (let i = 0; i < 14; i++) {
    if (!q()) continue;
    _a.set(rnd(-1, 1), rnd(0.2, 1.2), rnd(-1, 1)).normalize();
    const kd = rnd(2, 3.5), rr = rnd(3, 8);
    puff(F, x, y + 1, z, _a.x * rr * kd, _a.y * rr * kd, _a.z * rr * kd, 0, rnd(6, 11), 2, rnd(10, 18), 0.9, 0.9, 0.88, 0.85, kd, 0.6, 0, 0);
  }
  for (let i = 0; i < 6; i++) {
    if (!q()) continue;
    _a.set(rnd(-0.4, 0.4), 1, rnd(-0.4, 0.4)).normalize();
    const sp = rnd(10, 25), l = onWater ? 0.9 : 0.35;
    puff(F, x, y + 0.5, z, _a.x * sp, _a.y * sp, _a.z * sp, 0, rnd(1.5, 2.5), 1, rnd(3, 6), l * 1.1, l, l * 0.85, 0.7, 0.8, -9.8, 0, 0);
  }
  const mk = opt_marker[(markerIdx++) % opt_marker.length];
  addColumn('marker', x, y, z, 50, 6, 4, mk[0], mk[1], mk[2], 0.7);
}
const opt_marker = [[0.95, 0.42, 0.12], [0.85, 0.2, 0.14], [0.95, 0.7, 0.2]];
let markerIdx = 0;

// ---- lens flare: only when the blast is in front of the camera and not hidden behind terrain
function startLens(x, y, z, E, dist, nf) {
  lensP.set(x, y, z); lensT = 0;
  lensI0 = Math.min(3.5, 2.2 * Math.sqrt(E) * (1 + 1.4 * nf) * Math.min(1, 1800 / (dist + 300)));
}
function terrainOccluded(p) {
  const c = ctx.camera.position;
  for (let i = 1; i < 12; i++) {
    const t = i / 12, px = c.x + (p.x - c.x) * t, py = c.y + (p.y - c.y) * t, pz = c.z + (p.z - c.z) * t;
    if (triHeight(px, pz) > py + 2) return true;
  }
  return false;
}

// =====================================================================
// Per-frame updates
// =====================================================================
function updateColumns(dt) {
  for (const c of columns) {
    if (!c.on) continue;
    c.t += dt;
    if (c.t >= c.dur) { c.on = false; continue; }
    const k = c.t / c.dur, fade = (1 - k) ** 1.3;
    c.acc += dt * c.rate * (c.kind === 'smoke' ? 0.35 + 0.65 * fade : 1) * partQ;
    while (c.acc >= 1) {
      c.acc -= 1;
      if (c.kind === 'marker') {
        const s = c.size * rnd(0.8, 1.3);
        puff(SLOW, c.x + rnd(-1, 1), c.y + 0.5, c.z + rnd(-1, 1), rnd(-1, 1), rnd(1.5, 3.5), rnd(-1, 1), 0, rnd(14, 22), s * 0.4, s * rnd(3.5, 5), c.r, c.g, c.b, c.a * (0.4 + 0.6 * fade), 0.6, 0.12, 0, 0, 0, rnd(1.4, 2.2));
      } else if (c.kind === 'steam') {
        puff(SLOW, c.x + rnd(-6, 6), c.y + 2, c.z + rnd(-6, 6), rnd(-1, 1), rnd(3, 6), rnd(-1, 1), 0, rnd(10, 16), c.size * 0.6, c.size * 2.2, c.r, c.g, c.b, c.a * fade, 0.4, 0.3, 0, 0, 0, 1);
      } else {   // dark oily smoke: buoyant, billowing, thinning and greyer with time
        // (a wind factor > 1: the puffs rise into faster upper air, so the column leans and spreads downwind)
        const s = c.size * rnd(0.8, 1.25) * (0.7 + 0.3 * fade), g = c.r + 0.1 * k, hot = c.t < 6 ? 0.35 * (1 - c.t / 6) : 0;
        puff(SLOW, c.x + rnd(-6, 6), c.y + rnd(2, 14), c.z + rnd(-6, 6), rnd(-5, 5), rnd(4, 12) * (0.5 + 0.5 * fade), rnd(-5, 5), rnd(0, 0.4), rnd(28, 52), s * rnd(0.6, 1.1), s * rnd(4, 7),
          g, g * 0.96, g * 0.92, 0.85 * (0.5 + 0.5 * fade), 0.2, 0.3, hot, 2.5, 0, rnd(1.6, 2.6), rnd(-0.12, 0.12));
      }
    }
  }
}
function updateSpots(dt) {
  for (const s of spots) {
    if (!s.on) continue;
    s.t += dt;
    if (s.t >= s.dur) { s.on = false; continue; }
    const f = 1 - s.t / s.dur;
    s.acc += dt * 7 * f * partQ; s.sacc += dt * 0.9 * partQ;
    while (s.acc >= 1) {   // flames: hot, short
      s.acc -= 1;
      puff(FAST, s.x + rnd(-1.5, 1.5), s.y + 0.3, s.z + rnd(-1.5, 1.5), rnd(-0.6, 0.6), rnd(2.5, 5), rnd(-0.6, 0.6), 0, rnd(0.6, 1.1), 1.2 * s.size, rnd(2, 3.5) * s.size,
        0.12, 0.1, 0.09, 0.8, 0.6, 1.2, 0.8 + 0.4 * f, rnd(0.45, 0.8), 0, 0.3);
    }
    while (s.sacc >= 1) {
      s.sacc -= 1;
      puff(SLOW, s.x, s.y + 2, s.z, rnd(-0.5, 0.5), rnd(2, 4), rnd(-0.5, 0.5), 0, rnd(12, 20), 3 * s.size, rnd(14, 22) * s.size, 0.16, 0.155, 0.15, 0.4 * (0.4 + 0.6 * f), 0.3, 0.3, 0, 0, 0, 1);
    }
  }
}
function updateChunks(dt, hot) {
  const S = hot ? hotS : rockS, im = hot ? hots : rocks;
  let any = false, dirtyCol = false;
  for (let i = 0; i < S.length; i++) {
    const d = S[i];
    if (!d.on) continue;
    any = true;
    d.life -= dt;
    let sink = d.life < 4 ? (4 - d.life) * 0.25 : 0;
    if (d.life <= 0) { d.on = false; im.setMatrixAt(i, _m.makeScale(0, 0, 0)); continue; }
    if (!d.rest) {
      d.v.y -= 9.81 * dt; d.v.multiplyScalar(1 - 0.12 * dt);
      d.p.addScaledVector(d.v, dt);
      d.rot.addScaledVector(d.w, dt);
      if (d.trail && (d.trailT -= dt) <= 0) {
        d.trailT = 0.045;
        if (hot) puff(FAST, d.p.x, d.p.y, d.p.z, 0, 0.5, 0, 0, rnd(1.2, 2.2), 0.8, 4, 0.12, 0.11, 0.1, 0.6, 1, 0.4, 0.8, 0.3, 0, 0.6);
        else puff(FAST, d.p.x, d.p.y, d.p.z, 0, 0, 0, 0, rnd(0.8, 1.6), 0.8, 3.5, 0.32, 0.29, 0.24, 0.45, 1, 0.2, 0, 0, 0, 0.6);
      }
      const g = triHeight(d.p.x, d.p.z);
      if (d.p.y < g + 0.3 * d.s) {
        d.p.y = g + 0.3 * d.s;
        const vin = -d.v.y;
        if (vin > 4) {   // landing dust
          const l = 0.4;
          for (let j = 0; j < 2; j++) puff(FAST, d.p.x, g + 0.6, d.p.z, rnd(-3, 3) + d.v.x * 0.1, rnd(1, 3), rnd(-3, 3) + d.v.z * 0.1, 0, rnd(2, 4), 1.2 * d.s, rnd(5, 9) * d.s, l, l * 0.92, l * 0.78, 0.55, 1.5, 0.1, 0, 0);
        }
        if (!d.bounced && vin > 6) { d.bounced = true; d.v.y = vin * 0.3; d.v.x *= 0.45; d.v.z *= 0.45; d.w.multiplyScalar(0.5); }
        else {
          d.rest = true; d.trail = false;
          if (hot && d.burn) addSpot(d.p.x, g, d.p.z, rnd(15, 35), rnd(0.4, 0.8));
        }
      }
    }
    if (hot && d.heat > 0) {   // glowing chunk cools: HDR orange -> charred
      d.heat = Math.max(0, d.heat - dt / (d.burn ? 14 : 5));
      const h = d.heat * d.heat;
      im.setColorAt(i, _col.setRGB(0.05 + 9 * h, 0.04 + 3.2 * h * h, 0.03 + 0.7 * h * h * h)); dirtyCol = true;
    }
    _m.compose(_s.set(d.p.x, d.p.y - sink, d.p.z), _q.setFromEuler(_e.set(d.rot.x, d.rot.y, d.rot.z)), _b.set(d.sx, d.sy, d.sz));
    im.setMatrixAt(i, _m);
  }
  if (any) { im.instanceMatrix.needsUpdate = true; if (dirtyCol) im.instanceColor.needsUpdate = true; }
  else if (im.count) { im.count = 0; }
}
function updateDiscs(dt) {
  for (const D of discs) {
    if (!D.on) continue;
    D.t += dt;
    const t = D.t, k = t / D.life, U = D.m.material.uniforms, ek = Math.sqrt(D.E);
    if (k >= 1) { D.on = false; D.m.visible = false; continue; }
    // shock front: very fast at first, slowing towards the speed of sound
    const shock = D.faeb ? shockRadius(t) : shockR(t, D.E);
    U.uShock.value = shock; U.uW.value = D.faeb ? 6 + shock * 0.03 : 1.5 + shock * 0.028; U.uAge.value = t; U.uRmax.value = D.R;
    const ringFade = D.faeb ? Math.max(0, 1 - t / D.life) ** 1.2 * (1 - smooth(D.R * 0.8, D.R, shock))
      : Math.max(0, 1 - t / 0.75) ** 1.5 * (1 - smooth(D.R * 0.75, D.R, shock));
    U.uRing.value = (D.water ? 0.4 : 0.14) * (1 + 0.6 * night()) * ringFade * Math.min(1, t / 0.03);
    U.uDust.value = (D.water ? 0.2 : 1) * ringFade;
    U.uRip.value = D.water ? 0 : 0.09 * ringFade;
    U.uFlash.value = (5 * Math.exp(-t * 16) + 1.2 * Math.exp(-t * 3) * (0.8 + 0.2 * Math.sin(t * 40))) * (0.4 + 2.6 * night()) * ek;
    U.uLR.value = (D.faeb ? 420 : 45 * Math.cbrt(D.E)) * (1 + 0.6 * night());
    U.uFoam.value = D.water ? Math.min(1, t * 6) * (1 - k) ** 0.7 : 0;
    U.uWater.value = D.water;
  }
}
// shock front radius: very fast at first, slowing towards the speed of sound
const shockR = (t, E) => C_SOUND * t + 45 * Math.sqrt(E) * (1 - Math.exp(-t * 10));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function updateShells(dt) {
  for (const s of shells) {
    if (!s.on) continue;
    s.t += dt;
    const life = 0.14 + 0.08 * Math.sqrt(s.E), k = s.t / life;
    if (k >= 1) { s.on = false; s.m.visible = false; continue; }
    const r = 0.9 * shockR(s.t, s.E);
    s.m.scale.set(r, r * 0.75, r);
    s.m.material.uniforms.uA.value = 0.3 * Math.min(1, s.t * 30) * (1 - k) ** 1.5 * Math.min(1, s.E);
  }
}
function updateFlashes(dt) {
  for (const f of flashes) {
    if (!f.sp.visible) continue;
    f.t += dt; const k = f.t / f.life;
    if (k >= 1) { f.sp.visible = false; continue; }
    f.sp.scale.setScalar(f.size * (0.4 + f.grow * Math.sqrt(k) + 0.6 * Math.min(1, f.t * 40)));
    f.sp.material.color.setScalar(f.i0 * (1 - k) ** 2);
  }
}
const _v4 = new THREE.Vector4();
function updateLens(dt) {
  lensT += dt;
  const I = lensI0 * Math.exp(-lensT * 7) * (lensT < 0.02 ? lensT / 0.02 : 1);
  if (I < 0.01) { lens.visible = false; return; }
  const cam = ctx.camera;
  _v4.set(lensP.x, lensP.y, lensP.z, 1).applyMatrix4(cam.matrixWorldInverse).applyMatrix4(cam.projectionMatrix);
  if (_v4.w <= 0) { lens.visible = false; return; }
  const sx = _v4.x / _v4.w, sy = _v4.y / _v4.w;
  const inView = 1 - smooth(0.9, 1.6, Math.max(Math.abs(sx), Math.abs(sy)));
  if (inView <= 0 || (lensT < 0.05 && terrainOccluded(lensP))) { if (lensT < 0.05) lensI0 = 0; lens.visible = false; return; }
  lensU.uP.value.set(sx * 0.5 + 0.5, sy * 0.5 + 0.5);
  lensU.uI.value = I * inView;
  lensU.uAspect.value = cam.aspect;
  lens.visible = true;
}
function updateLight(dt) {
  lightT += dt;
  if (lightT > lightEnd) { light.intensity = 0; lightEnd = 3; return; }
  const t = lightT, fl = 0.75 + 0.25 * Math.sin(t * 47) * Math.sin(t * 23 + 1);
  light.position.copy(lightPos); light.position.y += 10 * Math.min(1, t);
  light.intensity = lightI0 * (Math.exp(-t * 14) + lightTail * Math.exp(-t / lightTailT) * fl) * (lightEnd > 3 ? 1 - smooth(lightEnd * 0.6, lightEnd, t) : 1);
  const w = Math.exp(-t * 6);
  light.color.setRGB(1, 0.55 + 0.4 * w, 0.25 + 0.6 * w);
}
function updatePending(dt) {
  for (const p of pending) {
    if (!p.on) continue;
    if ((p.t -= dt) <= 0) { p.on = false; blast(BIN_set(p.x, p.y, p.z), { kind: 'cluster', energy: p.e }); }
  }
}

function reset() {
  if (!inited) return;
  clearPool(FAST); clearPool(SLOW);
  for (const c of columns) c.on = false; for (const s of spots) s.on = false; for (const p of pending) p.on = false; for (const s of shakes) s.on = false;
  for (const D of discs) { D.on = false; D.m.visible = false; }
  for (const s of shells) { s.on = false; s.m.visible = false; }
  for (const f of flashes) f.sp.visible = false;
  for (const [S, im] of [[rockS, rocks], [hotS, hots]]) { S.forEach((d, i) => { d.on = false; im.setMatrixAt(i, _m.makeScale(0, 0, 0)); }); im.instanceMatrix.needsUpdate = true; im.count = 0; }
  lightT = 99; light.intensity = 0; lightEnd = 3; lensI0 = 0; lens.visible = false;
  DM.on = false; dome.visible = false; RING.on = false;
  if (GLOW.on) { GLOW.on = false; ATM_UNIFORMS.atmBlastCol.value.set(0, 0, 0); }
  if (WO.on) { WO.on = false; const P = ctx.post?.flash; if (P) { P.gain = 1; P.veil = 0; P.hold = 0; } }
}
function stats() {
  const live = P => { let n = 0; const T = P.arr.iT; for (let i = 0; i < P.cap; i++) { const a = simT - T[4 * i]; if (a >= 0 && a < T[4 * i + 1]) n++; } return n; };
  return { fast: live(FAST), slow: live(SLOW), dome: DM.on, whiteout: WO.on ? whiteout(WO.t, WO.peak) : 0, columns: columns.filter(c => c.on).length, spots: spots.filter(s => s.on).length,
    rocks: rockS.filter(d => d.on).length, hots: hotS.filter(d => d.on).length, discs: discs.filter(d => d.on).length, t: simT };
}

// =====================================================================
export async function init() {
  group = new THREE.Group(); group.name = 'blast';
  ctx.scene.add(group);
  puffTex = puffAtlas();
  puffMat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTime: { value: 0 }, uWind: { value: new V3(1, 0, 0.5) }, uTex: { value: null }, uHot: { value: HOT_HDR } }]),
    vertexShader: PUFF_VS, fragmentShader: PUFF_FS, fog: true, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  puffMat.uniforms.uTex.value = puffTex;
  Object.assign(puffMat.uniforms, ATM_UNIFORMS);   // shared objects (sky.js updates them); no fog chunks -> sky.js does not inject
  SLOW = makePool(SLOW_CAP, 5); FAST = makePool(FAST_CAP, 6);
  // ground discs
  const discBase = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uShock: { value: 0 }, uW: { value: 4 }, uRing: { value: 0 }, uDust: { value: 0 }, uRip: { value: 0 }, uFlash: { value: 0 }, uLR: { value: 40 },
      uRmax: { value: 300 }, uWater: { value: 0 }, uFoam: { value: 0 }, uAge: { value: 0 }, uLCol: { value: new THREE.Color(1, 0.62, 0.3) } }]),
    vertexShader: DISC_VS, fragmentShader: DISC_FS, fog: true, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  for (let i = 0; i < DISCS; i++) {
    const mat = i ? discBase.clone() : discBase;
    Object.assign(mat.uniforms, ATM_UNIFORMS);
    const m = new THREE.Mesh(discGeometry(), mat); m.visible = false; m.renderOrder = 4; m.matrixAutoUpdate = false; m.frustumCulled = true;
    group.add(m); discs.push({ m, on: false, t: 0, E: 1, R: 300, water: 0, life: 1 });
  }
  // condensation shells
  const shellGeo = new THREE.SphereGeometry(1, 32, 12, 0, Math.PI * 2, 0, Math.PI / 2);
  const shellBase = new THREE.ShaderMaterial({ uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uA: { value: 0 } }]), vertexShader: SHELL_VS, fragmentShader: SHELL_FS,
    fog: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor });
  for (let i = 0; i < SHELLS; i++) {
    const m = new THREE.Mesh(shellGeo, i ? shellBase.clone() : shellBase); m.visible = false; m.renderOrder = 7; group.add(m);
    shells.push({ m, on: false, t: 0, E: 1 });
  }
  // FAEB shock dome (one, hidden until used -> compiled by main.js precompile)
  dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 16, 0, Math.PI * 2, 0, Math.PI / 2),
    new THREE.ShaderMaterial({ uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uA: { value: 0 }, uT: { value: 0 } }]), vertexShader: DOME_VS, fragmentShader: DOME_FS,
      fog: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor }));
  dome.visible = false; dome.renderOrder = 7; dome.frustumCulled = false; group.add(dome);
  makeFlashes();
  makeDebris();
  // lens overlay
  lensU = { uDirt: { value: dirtTex() }, uP: { value: new THREE.Vector2(0.5, 0.5) }, uI: { value: 0 }, uAspect: { value: 1.6 }, uC: { value: new THREE.Color(1.0, 0.72, 0.42) } };
  lens = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ uniforms: lensU, vertexShader: LENS_VS, fragmentShader: LENS_FS,
    transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending }));
  lens.frustumCulled = false; lens.renderOrder = 1000; lens.visible = false; group.add(lens);
  // scene light: always in the scene (a changing light count would recompile every lit material), off = intensity 0
  light = new THREE.PointLight(0xffc080, 0, 3200, 2); light.castShadow = false; group.add(light);
  for (let i = 0; i < COLUMNS; i++) columns.push({ on: false, t: 0, dur: 1 });
  for (let i = 0; i < SPOTS; i++) spots.push({ on: false, t: 0, dur: 1 });
  for (let i = 0; i < PENDING; i++) pending.push({ on: false, t: 0, x: 0, y: 0, z: 0, e: 0 });
  for (let i = 0; i < SHAKES; i++) shakes.push({ on: false, t: 0, amp: 0, fov: 0 });
  inited = true;
  blast.reset = reset; blast.stats = stats; blast.cam = null;
  Object.defineProperty(blast, 'now', { get: () => simT });
  ctx.blast = blast;
  // warm the JIT (first real blast would otherwise cost ~2 ms more): one of each kind far below the map, then clear
  const far = { x: 0, y: -9000, z: 0 };
  for (const kind of ['he', 'cluster', 'practice', 'faeb']) blast(far, { kind, onWater: false, delay: 0 });
  blast(far, { kind: 'he', onWater: true, delay: 0 });
  for (let i = 0; i < 3; i++) { simT += 0.05; step(0.05); }
  for (let i = 0; i < 3; i++) { simT += 0.3; step(0.3); }   // (FAEB dust ring / dome paths)
  simT = 0;
  reset();
  ctx.resetHooks.push(reset);
}

const _look = new V3();
export function update(dt) {
  if (!inited) return;
  const g = ctx.game, cam = ctx.camera;
  const run = !g.paused;
  const sdt = run ? dt : 0;
  if (blast.cam) {   // debug camera (screenshots)
    cam.position.fromArray(blast.cam.p); cam.lookAt(_look.fromArray(blast.cam.look)); cam.updateMatrixWorld();
  }
  updateShake(sdt);
  if (!run) return;
  simT += sdt;
  const q0 = ctx.quality?.particles;
  partQ = typeof q0 === 'number' ? clamp(q0, 0.35, 1) : 1;
  const U = puffMat.uniforms;
  U.uTime.value = simT;
  // smoke drifts with the air mass (low-passed so a gust does not jerk the whole column)
  const uw = U.uWind.value, kw = 1 - Math.exp(-sdt / 8), wd = ctx.wind;
  uw.x += ((wd ? wd.x * 0.9 : 0) + 1.2 - uw.x) * kw; uw.y += ((wd ? wd.y * 0.3 : 0) - uw.y) * kw; uw.z += ((wd ? wd.z * 0.9 : 0) + 0.6 - uw.z) * kw;
  U.uHot.value = HOT_HDR * (1 + 0.8 * night());
  step(sdt);
}
function step(sdt) {
  updatePending(sdt);
  updateColumns(sdt);
  updateSpots(sdt);
  updateChunks(sdt, false);
  updateChunks(sdt, true);
  updateDiscs(sdt);
  updateShells(sdt);
  updateDome(sdt);
  updateRing(sdt);
  updateWhiteout(sdt);
  updateGlow(sdt);
  updateFlashes(sdt);
  updateLight(sdt);
  updateLens(sdt);
  flush(FAST); flush(SLOW);
}
