// Fair-weather cumulus, second generation (graphics.js VolClouds draws them; `?cumulus=0` = the first generation there).
//  · shape: a cloud is a pseudo distance field in metres: coverage excess e(x, z) over the threshold minus the parabola of the
//    height above a common flat base = domes (a coverage maximum becomes an ellipsoid as tall as it is wide), over its gradient
//  · CloudMap bakes e, |grad e| and the height below which other clouds shade the air into a 1024^2 map around the camera, so
//    the march reads ONE texel per step, crosses clear air in long safe steps and gets cloud-on-cloud shadows for free
//  · the surface is displaced by round billows (1 - F1^2 of tileable Worley noise: convex caps, no cones) in two volumes'
//    channels, generated on the GPU at boot
import { THREE } from './ctx.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { ATMOS_GLSL, ATM_UNIFORMS, SUN_DIR, cuCovAt, cuThr, cuMix } from './sky.js';

const VS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const mat = (fragmentShader, uniforms, defines = {}) => new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader, uniforms, defines, depthTest: false, depthWrite: false });

// ---- noise volume: R = billows (4 / 8 / 16 cells per tile), G = fine billows (8 / 16 / 32 cells)
const NOISE_FS = /* glsl */`
precision highp int;
uniform float uZ; varying vec2 vUv;
uvec3 pcg(uvec3 v) { v = v * 1664525u + 1013904223u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; v ^= v >> 16u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; return v; }
float cap(vec3 p, int f, uint seed) {
  p *= float(f); ivec3 c = ivec3(floor(p)); p -= vec3(c); float m = 9.0;
  for (int k = -1; k <= 1; k++) for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    ivec3 o = ivec3(i, j, k); vec3 r = vec3(pcg(uvec3((c + o) & (f - 1)) + seed) >> 8u) * (1.0 / 16777216.0);
    r += vec3(o) - p; m = min(m, dot(r, r));
  }
  return 1.0 - min(m * 1.15, 1.0);
}
void main() {
  vec3 p = vec3(vUv, uZ);
  float r = cap(p, 4, 11u) * 0.46 + cap(p, 8, 23u) * 0.33 + cap(p, 16, 37u) * 0.21;
  float g = cap(p, 8, 51u) * 0.52 + cap(p, 16, 67u) * 0.30 + cap(p, 32, 83u) * 0.18;
  gl_FragColor = vec4(clamp((vec2(r, g) - 0.2) / 0.75, 0.0, 1.0), 0.0, 1.0);
}`;
export function makeCloudNoise(renderer, N = 128) {
  const rt = new THREE.WebGL3DRenderTarget(N, N, N, { format: THREE.RGFormat, type: THREE.UnsignedByteType, depthBuffer: false }), t = rt.texture;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = false;
  const q = new FullScreenQuad(mat(NOISE_FS, { uZ: { value: 0 } })), prev = renderer.getRenderTarget();
  for (let z = 0; z < N; z++) { t.generateMipmaps = z === N - 1; q.material.uniforms.uZ.value = (z + 0.5) / N; renderer.setRenderTarget(rt, z); q.render(renderer); }
  renderer.setRenderTarget(prev); q.material.dispose(); q.dispose();
  return t;
}

// ---- the map: R = coverage + ridge term (threshold not subtracted), G = |gradient| per metre, B = shade height
// (m above the base: air below it lies in the shadow of clouds further towards the sun), A = flatness of the dome
const SIZE = 112000;
const MAP_GLSL = /* glsl */`
#define cuK (1.6 * atmCloud.z)
vec2 cuDrift() { return atmCirrus.z * vec2(4.5, -1.5); }`;
const CRUMB = /[?&]crumbs=1/.test(globalThis.location?.search || '') ? '0.0' : '0.03';   // ?crumbs=1 = keep the scraps
const SHAPE_FS = /* glsl */`
#define CRUMB ${CRUMB}
uniform vec2 uC; varying vec2 vUv;
${ATMOS_GLSL}
${MAP_GLSL}
float f(vec2 q) { return atmCuCov(q, 0.0) + atmCuRidge(q); }
void main() {
  vec2 q = (vUv - 0.5) * ${SIZE}.0 + uC - cuDrift();
  const float E = 70.0; float c = f(q);
  vec2 g = vec2(f(q + vec2(E, 0.0)) - f(q - vec2(E, 0.0)), f(q + vec2(0.0, E)) - f(q - vec2(0.0, E))) / (2.0 * E);
  // flatness of the dome (1 = as tall as wide): turrets and low shoulders inside one cloud instead of a single loaf
  // (only slow noise: where it changed within a few hundred metres it drew spires out of the domes)
  vec4 n = textureLod(atmNoise, (q + cuDrift()) / 61000.0 + 0.37, 0.0);
  // small clouds stay flat (no towers of 200 m width). Decided by the highest coverage nearby, not at the point itself: the
  // steepness must not change inside one cloud, or its dome becomes a cone with a tip
  float big = c;
  for (int i = 0; i < 6; i++) { float a = float(i) * 1.0472; big = max(big, max(f(q + 380.0 * vec2(cos(a), sin(a))), f(q + 800.0 * vec2(cos(a + 0.52), sin(a + 0.52))) - 0.006)); }
  float small = mix(3.4, 1.0, smoothstep(0.0, 0.05, big - atmCuThr()));
  // scraps: M = mean coverage excess within ~900 m (smooth, so nothing is cut). Where it is tiny a peak just above the threshold
  // is a lone crumb, not a cloud: it sinks below the threshold
  float M = max(c - atmCuThr(), 0.0);
  for (int i = 0; i < 12; i++) { float a = float(i) * 2.39996, r = 900.0 * sqrt((float(i) + 0.5) / 12.0); M += max(f(q + r * vec2(cos(a), sin(a))) - atmCuThr(), 0.0); }
  c -= CRUMB * (1.0 - smoothstep(0.001, 0.014, M / 13.0));
  gl_FragColor = vec4(c, length(g), 0.0, small * mix(2.4, 0.62, smoothstep(0.25, 0.75, n.r * 0.6 + n.g * 0.4)));
}`;
const SHADE_FS = /* glsl */`
uniform sampler2D tShape; varying vec2 vUv;
${ATMOS_GLSL}
${MAP_GLSL}
void main() {
  vec4 m = texture2D(tShape, vUv);
  vec3 L = normalize(vec3(atmSun.x, max(atmSun.y, 0.05), atmSun.z));
  float thr = atmCuThr(), s = 0.0, t = 150.0;
  for (int i = 0; i < 20; i++) {
    vec4 o = texture2D(tShape, vUv + L.xz * t / ${SIZE}.0); float e = o.r - thr;
    if (e > 0.0) s = max(s, cuK * sqrt(e / o.a) * 0.85 - 60.0 - L.y * t);
    t *= 1.27; if (L.y * t > atmCloud.z) break;
  }
  gl_FragColor = vec4(m.rg, s, m.a);
}`;
export class CloudMap {
  constructor(res = 1024) {
    const o = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this.shape = new THREE.WebGLRenderTarget(res, res, o); this.maps = [0, 1].map(() => new THREE.WebGLRenderTarget(res, res, o));
    this.i = 0; this.res = res; this.job = null; this.key = null; this.c = new THREE.Vector2(); this.t = 0;
    this.m1 = mat(SHAPE_FS, { ...ATM_UNIFORMS, uC: { value: new THREE.Vector2() } }, { ATM_U: '' });
    this.m2 = mat(SHADE_FS, { ...ATM_UNIFORMS, tShape: { value: this.shape.texture } }, { ATM_U: '' });
    this.quad = new FullScreenQuad(this.m1);
    this.uniforms = { tMap: { value: this.maps[0].texture }, uMapC: { value: new THREE.Vector2() } };
  }
  pass(renderer, m, rt, k, n) {   // strip k of n
    const h = this.res / n; rt.scissorTest = true; rt.scissor.set(0, k * h, this.res, h);
    this.quad.material = m; renderer.setRenderTarget(rt); this.quad.render(renderer);
  }
  // keeps the map centred on the camera and its light current. A rebuild is spread over 8 frames into the back map; at once
  // only when there is nothing usable (start, teleport, instant change of the time of day)
  update(renderer, pos) {
    const U = ATM_UNIFORMS, d = U.atmCirrus.value.z, fx = pos.x + d * 4.5, fz = pos.z - d * 1.5, C = U.atmCloud.value, texel = SIZE / this.res;
    const key = [SUN_DIR.x, SUN_DIR.y, SUN_DIR.z, C.x, C.z / 5000, C.y / 5000, U.atmWx.value.w], o = this.key;
    const off = o ? Math.max(Math.abs(fx - this.c.x), Math.abs(fz - this.c.y)) : 1e9, dk = o ? Math.max(...key.map((v, i) => Math.abs(v - o[i]))) : 1;
    const now = off > 12000 || dk > 0.15;
    if (!this.job || now) {
      if (!now && off < 3000 && dk < 0.004 && d - this.t < 8) return;
      this.job = { k: 0, key, t: d, x: Math.round(fx / texel) * texel, z: Math.round(fz / texel) * texel };
      this.m1.uniforms.uC.value.set(this.job.x, this.job.z);
    }
    const j = this.job, back = this.maps[this.i ^ 1], prev = renderer.getRenderTarget();
    if (now) { this.pass(renderer, this.m1, this.shape, 0, 1); this.pass(renderer, this.m2, back, 0, 1); j.k = 8; }
    else { j.k < 4 ? this.pass(renderer, this.m1, this.shape, j.k, 4) : this.pass(renderer, this.m2, back, j.k - 4, 4); j.k++; }
    renderer.setRenderTarget(prev);
    if (j.k < 8) return;
    this.i ^= 1; this.key = j.key; this.t = j.t; this.c.set(j.x, j.z); this.job = null;
    this.uniforms.tMap.value = back.texture; this.uniforms.uMapC.value.copy(this.c);
  }
}

// ---- the march. Two targets: premultiplied radiance + alpha (aerial perspective applied), alpha-weighted distance (km)
export const CUMULUS_FS = /* glsl */`
precision highp sampler3D;
layout(location = 1) out highp vec4 gDist;
uniform sampler3D tVol; uniform sampler2D tMap; uniform vec2 uMapC;
uniform mat4 uProjInv, uCamWorld;
uniform vec3 uCamPos; uniform vec2 uJit;   // uJit: sub-pixel offset of this frame's rays (uv)
uniform float uPix, uFrame;
varying vec2 vUv;
${ATMOS_GLSL}
${MAP_GLSL}
#define MAXD 54000.0
#define SIG 0.05
#define PUFF 400.0
float cuB, cuT0, cuK2; vec3 cuL; vec2 cuO;
vec4 cuMap(vec2 xz) { return textureLod(tMap, (xz + cuO) * (1.0 / ${SIZE}.0) + 0.5, 0.0); }
// smooth body: signed distance (m, > 0 inside) of the dome; m = map texel, h = height above the base
float cuBody(vec4 m, float h) {
  float e = m.r - cuT0, hh = max(h, 0.0), k = cuK2 * m.a;
  float gy = k * (hh + sqrt(max(e, 0.0) / k));   // exact on the axis of the dome (the slope 2hk gave half the distance above thin clouds: the billows pulled them up into spikes)
  return (e - hh * hh * k) / sqrt(m.g * m.g + gy * gy + 1.0e-8);
}
// billows: 0 = deep crease .. 1 = crest. Below 60 m the volume is read at one height: ragged outline, level underside
float cuPuff(vec3 p, float h, float lod) {
  vec3 q = vec3(p.x + cuO.x, max(h, 60.0) + atmCirrus.z * 0.6, p.z + cuO.y) * (1.0 / 3400.0);
  return textureLod(tVol, q, lod).r;
}
void main() {
  vec4 v = uProjInv * vec4((vUv + uJit) * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(v.xyz / v.w);
  vec3 rd = normalize(mat3(uCamWorld) * vd), ro = uCamPos;
  gl_FragColor = vec4(0.0); gDist = vec4(0.0);
  float frac = atmCuMix().x;
  if (frac <= 0.002) return;
  cuB = atmCloud.y; cuT0 = atmCuThr(); cuK2 = 1.0 / (cuK * cuK); cuO = cuDrift() - uMapC;
  cuL = normalize(vec3(atmSun.x, max(atmSun.y, 0.05), atmSun.z));
  float tA, tB, cuTH = atmCloud.z;
  if (abs(rd.y) < 1e-5) { if (ro.y <= cuB || ro.y >= cuB + cuTH) return; tA = 0.0; tB = MAXD; }
  else {
    float ta = (cuB - ro.y) / rd.y, tb = (cuB + cuTH - ro.y) / rd.y;
    tA = max(min(ta, tb), 0.0); tB = min(max(ta, tb), MAXD);
  }
  if (tB <= tA) return;
  float mu = dot(rd, atmSun);
  // phase (isotropic = 1), three scattering octaves; the forward peak is capped (the sun glare is drawn by the flare pass)
  float ph0 = min(mix(atmHG(mu, 0.72), atmHG(mu, -0.22), 0.35) * 12.566, 2.6);
  float ph1 = min(mix(atmHG(mu, 0.36), atmHG(mu, -0.11), 0.35) * 12.566, 1.7);
  float sunUp = smoothstep(-0.06, 0.02, atmSun.y), litHi = smoothstep(-0.14, -0.02, atmSun.y);
  float lowSun = 1.0 - smoothstep(0.05, 0.40, atmSun.y), dk = clamp(atmCloud.w, 0.0, 2.0);
  vec3 ambTop = atmAmbSky * 0.95 + atmZenith * 0.55, ambBot = atmAmbGround + atmAmbSky * (0.40 - 0.12 * dk);
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uFrame * 0.61803399);   // new offset every frame: VOLT_FS averages them
  float t = tA + jit * max(DS0, tA * DSK);
  vec3 col = vec3(0.0); float T = 1.0, tSum = 0.0, st = 0.0;   // st: length of the last step through clear air
  for (int i = 0; i < STEPS; i++) {
    if (t >= tB || T < 0.04) break;
    vec3 p = ro + rd * t; float h = p.y - cuB, ds = max(DS0, t * DSK);
    vec4 m = cuMap(p.xz);
    float D = cuBody(m, h), e = m.r - cuT0, amp = PUFF * (0.34 + 0.66 * smoothstep(0.0, 0.06, e));
    float ed = D + 0.4 * amp;                                             // surface with every billow at its crest
    if (ed <= 0.0) { st = max(-ed * 0.9, ds * 1.6); t += st; continue; }           // clear air
    float lod = max(0.0, log2(max(t * uPix, 6.0) / 26.0));
    float n = cuPuff(p, h, lod), d = ed - amp * (1.0 - n);
    float f = 0.0;
    float lf = log2(max(t * uPix, 3.0) / 9.8);
    if (d > -20.0 && d < 190.0 && lf < 4.0) {                            // fine structure of the skin: small billows on top, torn wisps low down
      vec3 q = vec3(p.x + cuO.x, h + atmCirrus.z, p.z + cuO.y) * (1.0 / 1250.0);
      f = textureLod(tVol, q, max(lf, 0.0)).g;
      d -= mix(f, 1.0 - f, smoothstep(60.0, 350.0, h)) * (110.0 + 60.0 * (1.0 - smoothstep(0.0, 0.03, e))) * (1.0 - max(lf, 0.0) * 0.25);
      if (t < 2200.0) d -= (1.0 - textureLod(tVol, q * 4.3, max(lf + 2.1, 0.0)).g) * 34.0 * (1.0 - smoothstep(700.0, 2200.0, t));   // shreds racing past the canopy
    }
    d = min(d, h * 0.8);
    if (d <= 0.0) { st = max(ds * 0.8, -d * 0.6); t += st; continue; }
    if (d > 25.0 && st > ds * 0.9) { st *= 0.5; t -= st; continue; }      // went in too deep with a long step: back half of it
    st = 0.0;
    // crisp on the crests, soft at the ragged base; little clouds are thin all through
    float soft = mix(26.0, 80.0, min(t / 20000.0, 1.0)) + 110.0 * (1.0 - smoothstep(0.0, 260.0, h));
    float rho = min(d / soft, 1.0) * (0.1 + 0.9 * smoothstep(0.0, 0.045, e));
    // light: optical depth towards the sun. Two samples with billows model the relief, one of the smooth body its bulk,
    // the map's shade height stands for everything further away
    vec3 a1 = p + cuL * 45.0, a2 = p + cuL * 150.0, a3 = p + cuL * 420.0;
    float h1 = a1.y - cuB, h2 = a2.y - cuB, h3 = a3.y - cuB;
    float d1 = cuBody(cuMap(a1.xz), h1) + (0.4 + cuPuff(a1, h1, lod + 0.5) - 1.0) * amp - 25.0;
    float d2 = cuBody(cuMap(a2.xz), h2) + (0.4 + cuPuff(a2, h2, lod + 1.0) - 1.0) * amp - 25.0;
    vec4 m3 = cuMap(a3.xz); float d3 = cuBody(m3, h3) - 0.05 * amp;
    float tau = rho * 0.4 + clamp(d1 / 60.0, 0.0, 1.0) * 2.0 + clamp(d2 / 120.0, 0.0, 1.0) * 3.5 + clamp(d3 / 250.0, 0.0, 1.0) * 6.0 + clamp((m3.b - h3) / 350.0, 0.0, 1.0) * 5.0;
    float ms = exp(-tau) * ph0 + 0.4 * exp(-tau * 0.30) * ph1 + 0.18 * exp(-tau * 0.07);
    float hn = clamp(h / 900.0, 0.0, 1.0), crest = 0.35 + 0.65 * smoothstep(0.35, 0.85, n * 0.65 + f * 0.35);
    vec3 sunC = (atmSunCol * sunUp * mix(1.0, 0.3 + 0.1 * atmLight.y, lowSun) + atmHiSun * litHi * (1.0 - sunUp) * 0.5 * smoothstep(0.1, 0.8, hn)) * atmSunVisNC(p);
    vec3 L = sunC * ms * (0.6 + 0.4 * crest) + mix(ambBot, ambTop, hn) * crest * 0.75;
    float a = 1.0 - exp(-rho * SIG * ds);
    col += T * a * L; tSum += T * a * t; T *= 1.0 - a;
    t += ds;
  }
  float al = min((1.0 - T) * 1.042, 1.0);
  if (al < 0.003) return;
  float tm = tSum / (1.0 - T);
  col = atmApply(col / (1.0 - T), ro, rd * tm);
  al *= (1.0 - smoothstep(MAXD * 0.55, MAXD * 0.95, tm)) * smoothstep(0.0, 0.25, frac);
  gl_FragColor = vec4(col * al, al);
  gDist = vec4(tm * al * 0.001, 0.0, 0.0, 1.0);
}`;

// temporal upsampling: the march shoots its rays through another point of its (large) pixels every frame; this pass runs at
// twice the march's resolution, reprojects the last result through the cloud's distance and adds each new sample with a weight
// that falls off with its distance from the pixel: after ~10 frames the picture has the finer resolution. History is clamped
// to the range of the new frame's five nearest samples (padded: the march is noisy), so uncovered sky does not ghost.
export const CUMULUS_ACC_FS = /* glsl */`
layout(location = 1) out highp vec4 gDist;
uniform sampler2D tCur, tCurD, tHist, tHistD;
uniform mat4 uProjInv, uCamWorld, uPrevVP;   // uPrevVP: previous projection x view rotation (camera-relative)
uniform vec3 uDelta;                         // camera position - previous camera position
uniform vec2 uCUV, uCUVMax, uJit, uCurN; uniform float uBlend;   // uCurN: size of the march's viewport (px)
varying vec2 vUv;
void main() {
  vec2 q = (vUv - uJit) * uCurN - 0.5; ivec2 c0 = ivec2(floor(q + 0.5)), hi = ivec2(uCurN) - 1;
  vec4 mn = vec4(1e9), mx = vec4(-1e9), cs = vec4(0.0); float ds = 0.0, ws = 0.0, wm = 0.0;
  for (int k = 0; k < 5; k++) {   // the nearest sample and its four neighbours
    ivec2 o = c0 + (k == 0 ? ivec2(0) : k < 3 ? ivec2(k * 2 - 3, 0) : ivec2(0, k * 2 - 7)); vec2 e = vec2(o) - q; o = clamp(o, ivec2(0), hi);
    vec4 n = texelFetch(tCur, o, 0); mn = min(mn, n); mx = max(mx, n);
    float w = exp(-dot(e, e) * 2.6); cs += n * w; ws += w; wm = max(wm, w);
    if (n.a > 0.0) ds += texelFetch(tCurD, o, 0).r * w;
  }
  cs /= ws; ds /= ws;
  gl_FragColor = cs; gDist = vec4(ds, 0.0, 0.0, 1.0);
  if (uBlend >= 1.0) return;
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 rd = normalize(mat3(uCamWorld) * normalize(v.xyz / v.w));
  vec4 pc = uPrevVP * vec4(uDelta + rd * (cs.a > 0.004 ? ds / cs.a * 1000.0 : 30000.0), 1.0);
  vec2 pu = pc.xy / pc.w * 0.5 + 0.5;
  if (pc.w <= 0.0 || pu.x < 0.0 || pu.y < 0.0 || pu.x > 1.0 || pu.y > 1.0) return;
  vec2 hu = min(pu * uCUV, uCUVMax);
  vec4 h = texture2D(tHist, hu); float hd = texture2D(tHistD, hu).r;
  vec4 pad = (mx - mn) * 0.35 + 0.012, hc = clamp(h, mn - pad, mx + pad);
  hd *= h.a > 1e-3 ? hc.a / h.a : 1.0;
  float k = uBlend * (0.35 + 0.95 * wm);
  gl_FragColor = mix(hc, cs, k); gDist = vec4(mix(hd, ds, k), 0.0, 0.0, 1.0);
}`;

// CPU twin of the smooth body: transmittance along a ray (sun-glare occlusion). ridge(x, z) = twin of atmCuRidge
export function cumulusTransmit(o, d, ridge) {
  const C = ATM_UNIFORMS.atmCloud.value, frac = cuMix()[0];
  if (frac <= 0.002 || Math.abs(d.y) < 1e-4) return 1;
  const ta = (C.y - o.y) / d.y, tb = (C.y + C.z - o.y) / d.y, tA = Math.max(0, Math.min(ta, tb)), tB = Math.min(60000, Math.max(ta, tb));
  if (tB <= tA) return 1;
  const K2 = 1 / (1.6 * C.z) ** 2, thr = cuThr(), n = 12, ds = (tB - tA) / n; let tau = 0;
  for (let i = 0; i < n; i++) {
    const t = tA + (i + 0.5) * ds, x = o.x + d.x * t, z = o.z + d.z * t, h = o.y + d.y * t - C.y;
    tau += Math.max(0, Math.min(1, (cuCovAt(x, z) + ridge(x, z) - thr - h * h * K2) / 0.012 - 0.3)) * ds * 0.03;
  }
  const s = Math.min(1, frac / 0.25);
  return 1 - (1 - Math.exp(-tau)) * s * s * (3 - 2 * s);
}
