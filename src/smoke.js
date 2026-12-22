// Lit smoke / fire sprites, shared by every particle system (bombs.js, missiles.js, threats.js, wingman.js, blast.js).
// Look: data/img/smoke.webp (tools/build_smoke.mjs) = four billows ray-integrated offline with self-shadowing from six sides.
// One texel holds the light a point gets as a linear function of the light's direction (mean + right-left + top-below) and the
// opacity, so ONE fetch gives a puff shaded by the real sun and sky direction, also when the sprite is rotated. A second fetch
// (atmNoise) eats the thin parts away with age: old puffs tear into wisps instead of fading as discs. Fire: the creases of the
// billow (little light gets out = deep inside) stay hot longest, the bulges turn to soot first.
// Cost: lighting + aerial perspective per vertex; camera-facing quads have one depth value, so the log depth is written in the
// vertex shader and early-z works (the Points version wrote gl_FragDepth per pixel). Depth is pulled towards the camera by a
// part of the radius: a puff on the ground does not show the line where its plane cuts the terrain.
// ?smoke=0: the old flat round discs, for comparison.
import { ctx, THREE } from './ctx.js';
import { ATMOS_GLSL, ATM_UNIFORMS } from './sky.js';

const OLD = new URLSearchParams(globalThis.location?.search || '').get('smoke') === '0';
const N = 512;
// placeholder until the file is there (and if it never comes): soft round discs with a round light term
export const smokeTex = (() => {
  const d = new Uint8Array(N * N * 4), H = N / 2;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = (i % H + 0.5) / H * 2 - 1, y = (j % H + 0.5) / H * 2 - 1, r = Math.min(1, Math.hypot(x, y) / 0.9), a = (1 - r * r) ** 2, k = 4 * (j * N + i);
    d[k] = 110; d[k + 1] = 128 + 70 * x * r; d[k + 2] = 128 - 70 * y * r; d[k + 3] = 255 * a;
  }
  const t = new THREE.DataTexture(d, N, N, THREE.RGBAFormat);
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.needsUpdate = true;
  return t;
})();
export const smokeReady = OLD || typeof Image === 'undefined' ? Promise.resolve(false) : (async () => {
  try {
    const im = new Image(); im.src = new URL('../data/img/smoke.webp', import.meta.url).href; await im.decode();
    const c = document.createElement('canvas'); c.width = c.height = 2 * N; const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im, 0, 0);
    const s = x.getImageData(0, 0, 2 * N, 2 * N).data, d = smokeTex.image.data;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {   // four grey planes -> RGBA
      const k = 4 * (j * N + i), p = 4 * (j * 2 * N + i), q = p + 4 * N * 2 * N;
      d[k] = s[p]; d[k + 1] = s[p + 4 * N]; d[k + 2] = s[q]; d[k + 3] = s[q + 4 * N];
    }
    smokeTex.needsUpdate = true; return true;
  } catch (e) { console.warn('smoke atlas', e?.message || e); return false; }
})();

// ---- vertex side. smokeQuad() places the quad + writes the depth, smokeLight() fills the lighting varyings.
export const SMOKE_VS = /* glsl */`
varying vec2 vUv; flat varying vec4 vPuff; flat varying vec3 vSunC, vAmbT, vAmbB, vSunL, vFogT, vFogS; flat varying vec2 vUpL; varying vec4 vCol; flat varying vec3 vFx;
#include <common>
#ifdef USE_FOG
#define ATM_U
${ATMOS_GLSL}
#endif
#ifdef USE_LOGDEPTHBUF
uniform float logDepthBufFC;
#endif
// mv = centre (view space), c = corner -0.5..0.5, sz = diameter (m), rot = angle, dir / len = streak direction + extra length
void smokeQuad(vec4 mv, vec2 c, float sz, float rot, vec2 dir, float len) {
  float cr = cos(rot), sr = sin(rot);
  mv.xy += len > 0.0 ? dir * c.x * (sz + len) + vec2(-dir.y, dir.x) * c.y * sz : vec2(cr * c.x - sr * c.y, sr * c.x + cr * c.y) * sz;
  gl_Position = projectionMatrix * mv;
  vUv = vec2(c.x + 0.5, 0.5 - c.y);
#ifdef USE_LOGDEPTHBUF
  float w = gl_Position.w, wb = max(w - min(sz * 0.4, w * 0.5), 0.0);
  if (w > 0.0) gl_Position.z = ${ctx.revZ ? 'projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0) * w / max(wb, 1e-3)' : '(log2(1.0 + wb) * logDepthBufFC - 1.0) * w'};   // (reversed depth, main.js: near / distance)
#endif
}
// wp = world position, rot = sprite angle, seed 0..1 picks the billow, fx = (erosion 0..1, cooling 0..1, glow; spark = seed < 0)
void smokeLight(vec3 wp, float rot, float seed, vec3 fx) {
  vFx = fx;
  vPuff = seed < 0.0 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(step(0.5, fract(seed * 2.0)) * 0.5, step(0.5, fract(seed * 4.0 + 0.1)) * 0.5, seed * 17.0, 0.0);
  mat3 V = mat3(viewMatrix); vec2 ex = vec2(cos(rot), sin(rot)), ey = vec2(-ex.y, ex.x);
  vec3 U = V[1]; vUpL = vec2(dot(U.xy, ex), dot(U.xy, ey));
#ifdef USE_FOG
  vec3 L = V * atmSun; vSunL = vec3(dot(L.xy, ex), dot(L.xy, ey), L.z);
  vSunC = atmSunCol * (smoothstep(-0.12, 0.05, atmSun.y + 0.05) * mix(0.12, 1.0, atmSunVis(wp)));   // terrain + cloud shadow
  vAmbT = atmAmbSky; vAmbB = mix(atmAmbGround * 1.4, atmAmbSky, 0.25);
  vec3 off = wp - cameraPosition;
  vFogS = atmApply(vec3(0.0), cameraPosition, off); vFogT = atmApply(vec3(1.0), cameraPosition, off) - vFogS;
#else
  vSunL = vec3(vUpL, 0.0); vSunC = vec3(1.0); vAmbT = vec3(0.35); vAmbB = vec3(0.15); vFogS = vec3(0.0); vFogT = vec3(1.0);
#endif
}`;
// ---- fragment side: returns premultiplied colour + coverage
export const SMOKE_FS = /* glsl */`
uniform sampler2D uTex; uniform float uHot;
#ifdef USE_FOG
uniform sampler2D atmNoise;
#endif
varying vec2 vUv; flat varying vec4 vPuff; flat varying vec3 vSunC, vAmbT, vAmbB, vSunL, vFogT, vFogS; flat varying vec2 vUpL; varying vec4 vCol; flat varying vec3 vFx;
vec3 smokeFire(float h) { return mix(vec3(0.42, 0.035, 0.004), mix(vec3(1.0, 0.27, 0.035), vec3(1.0, 0.74, 0.40), smoothstep(0.55, 1.0, h)), smoothstep(0.08, 0.6, h)); }
vec4 smokeShade() {
  vec2 q = vUv - 0.5;
  if (vPuff.w > 0.5) {   // spark / ember: a small hot point or streak
    float r2 = dot(q, q), d = mix(exp(-r2 * 22.0), 0.75 * exp(-r2 * 260.0) + 0.05 * exp(-r2 * 24.0) * (1.0 - smoothstep(0.12, 0.25, r2)), vPuff.z) * vCol.a, h = 1.0 - vFx.y; if (d < 0.004) discard;
    return vec4((smokeFire(max(h, 0.25)) * uHot * vFx.z * (0.25 + h) * vFogT + vFogS * 0.3) * d, d * 0.4);
  }
#ifdef SMOKE_OLD
  float d = smoothstep(0.5, 0.15, length(q)) * vCol.a; if (d < 0.004) discard;
  vec3 hc = mix(vec3(1.0, 0.9, 0.65), vec3(1.0, 0.36, 0.06), clamp(vFx.y * 1.8, 0.0, 1.0)) * uHot;
  return vec4((mix(hc, vCol.rgb, smoothstep(0.25, 1.0, vFx.y)) * vFogT + vFogS) * d, d * (1.0 - vFx.z * (1.0 - vFx.y)));
#else
  vec4 t = texture2D(uTex, vPuff.xy + vUv * 0.5);
  if (t.a < 0.012) discard;
  float n = 0.5;
#ifdef USE_FOG
  n = dot(texture2D(atmNoise, vUv * 0.55 + vPuff.z).gba, vec3(0.45, 0.33, 0.22));
#endif
  float e = vFx.x * (0.15 + 1.1 * n), d = smoothstep(e, e + 0.8 - 0.25 * vFx.x, t.a) * vCol.a;
  if (d < 0.004) discard;
  vec2 g = t.yz * 2.0 - 1.004;
  float sun = max(t.x * 0.85 + dot(g, vSunL.xy) * 0.8 + vSunL.z * 0.16, 0.02);
  sun += pow(max(-vSunL.z, 0.0), 5.0) * 1.6 * (1.0 - t.a * 0.9) * t.x;                      // thin parts light up against the sun
  float up = dot(g, vUpL), occ = 0.35 + 1.1 * t.x, ms = dot(vCol.rgb, vec3(0.333)); ms *= ms * 0.6;   // white smoke scatters the light many times: soft shadows
  sun = mix(sun, 0.68, ms); occ = mix(occ, 1.05, ms);
  vec3 c = vCol.rgb * (vSunC * sun * 1.25 + mix(vAmbB, vAmbT, clamp(0.5 + 0.6 * up, 0.0, 1.0)) * occ);
  float a = d;
  if (vFx.z > 0.0) {   // fire: glowing creases, sooty bulges
    float h = clamp(1.06 - vFx.y * 1.3 + (0.42 - t.x) * 1.1 * smoothstep(0.0, 0.25, vFx.y) + (n - 0.5) * 0.5 * vFx.y, 0.0, 1.0);
    h *= 0.55 + 0.45 * smoothstep(0.0, 0.7, t.a);
    c = mix(c, c * 0.35, h) + smokeFire(h) * (uHot * vFx.z * h * h * (0.55 + 0.45 * d)); a *= 1.0 - 0.55 * h * min(vFx.z, 1.0);
  }
  return vec4((c * vFogT + vFogS) * d, a);
#endif
}`;
export const PREMULT = { fog: true, transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor };
export function smokeUniforms(o) {   // (no fog chunks -> sky.js does not inject the shared atmosphere uniforms: add them here)
  return Object.assign(THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTex: { value: null }, uTime: { value: 0 }, uHot: { value: 4 }, uWind: { value: new THREE.Vector3() }, ...o }]), ATM_UNIFORMS, { uTex: { value: smokeTex } });
}
export const SMOKE_DEFINES = OLD ? { SMOKE_OLD: '' } : {};

// ---- the ring-buffer systems (bombs / missiles / threats / wingman): one instanced quad per particle, one program for all.
// arrays: {pos: 3, vel: 3, data: birth, life, size0, size1, col: rgba, misc: glow, coolT, drag [, buoyancy]} (acc = 0: misc has 3 values)
// size1 <= size0 with glow = an ember. The owner keeps writing its arrays and update ranges; mesh.geometry.instanceCount = slots in use.
export function smokePoints({ pos, vel, data, col, misc }, { acc = 0, hot = 4, wind, order = 5 } = {}) {
  const geo = new THREE.InstancedBufferGeometry(), n = pos.length / 3;
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3)); geo.setIndex([0, 1, 2, 0, 2, 3]);
  const attrs = [['aPos', pos], ['aVel', vel], ['aData', data], ['aCol', col], ['aMisc', misc]].map(([name, arr]) => {
    const a = new THREE.InstancedBufferAttribute(arr, arr.length / n); a.setUsage(THREE.DynamicDrawUsage); geo.setAttribute(name, a); return a; });
  geo.instanceCount = 0; geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
  const mat = new THREE.ShaderMaterial({ ...PREMULT, defines: SMOKE_DEFINES, uniforms: smokeUniforms({ uAcc: { value: acc } }),
    vertexShader: /* glsl */`
attribute vec3 aPos, aVel; attribute vec4 aData, aCol, aMisc;
uniform float uTime, uAcc; uniform vec3 uWind;
${SMOKE_VS}
void main() {
  float age = uTime - aData.x, t = age / aData.y;
  if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float k = max(aMisc.z, 0.001), hs = fract(sin(dot(fract(aPos.xz * 0.0137 + aData.xx), vec2(12.9898, 78.233))) * 43758.5453);
  vec3 p = aPos + aVel * ((1.0 - exp(-k * age)) / k) + uWind * age;
  p.y += 0.5 * uAcc * aMisc.w * age * age;
  float cool = aMisc.y > 0.0 ? smoothstep(0.0, aMisc.y, age) : 1.0;
  bool ember = aMisc.x > 0.5 && aData.w <= aData.z;
  float sz = aData.z + (aData.w - aData.z) * (1.0 - exp(-4.0 * t)) / 0.98168, rot = hs * 6.2832 + (hs - 0.5) * 0.5 * age;
#ifndef SMOKE_OLD
  if (!ember) sz *= 1.22;   // (the billows fill about 80 % of their cell)
#endif
  smokeQuad(viewMatrix * vec4(p, 1.0), position.xy, sz, rot, vec2(1.0, 0.0), 0.0);
  // a puff the camera flies through must not fill the screen: fade it out over the last radius
  float near = smoothstep(0.25, 1.1, gl_Position.w / max(sz, 1.0));
  vCol = vec4(aCol.rgb, aCol.a * clamp(max(t * 25.0, age * 14.0), 0.0, 1.0) * pow(1.0 - t, 1.1) * near);
  smokeLight(p, rot, ember ? -1.0 : hs, vec3(smoothstep(0.1, 1.0, t) * 0.75, cool, aMisc.x * step(cool, 0.999)));
  if (ember) vPuff.z = smoothstep(1.5, 5.0, sz);   // decoy flares: a small white-hot point in a faint halo
}`,
    fragmentShader: `${SMOKE_FS}\nvoid main() { gl_FragColor = smokeShade(); }` });
  mat.uniforms.uHot.value = hot; if (wind) mat.uniforms.uWind.value.copy(wind);
  const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false; mesh.renderOrder = order; mesh.matrixAutoUpdate = false;
  return { mesh, geo, mat, attrs };
}
