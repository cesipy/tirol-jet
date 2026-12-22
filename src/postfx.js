// Post-processing pipeline (used by graphics.js; replaces the former EffectComposer chain).
//
//   shadows (shadows.js) -> scene (HDR half-float target + depth; MSAA x4 on 'high')
//   -> [cloud pass from graphics.js, if enabled]  -> AO (half res, from the log depth) + depth-aware blur
//   -> bloom mips (UnrealBloomPass internals, no full-res blend: the final pass samples the bloom texture)
//   -> luminance (64x32 log-luma + mips) -> 1x1 adapted exposure (ping-pong, GPU only)
//   -> FINAL (one full-screen pass): AO apply (bilateral upsample) + bloom + sun flare / glare + grade + vignette
//      + exposure (preset x gentle auto) + ACES + sRGB + dither
//   -> AA: FXAA (low) | SMAA (medium, high)
//   -> UPSCALE (medium, high): edge-directed upscaling to the screen's resolution + sharpening -> screen
// Quality fields (perf.js): bloom, bloomRes, ao, aa ('fxaa' | 'smaa'), msaa (samples). Applied live on quality change.
// Dynamic resolution (ctx.perf.renderScale, 0.5..1): the scene / cloud / AO passes draw into the top-left sub-rectangle of
// their full-size targets (viewport only: no reallocation, no canvas resize); the passes read them through uv scales and the
// final pass upsamples bilinearly to the full canvas (bloom, AA stay at full size). At scale 1 the output is unchanged.
// Debug: ?up=0 (no upscaling pass)  ?sharp=0..2  ?ao=0 ?aa=fxaa|smaa|none ?autoexp=0
import { ctx, THREE } from './ctx.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { renderShadows } from './shadows.js';

const Q = new URLSearchParams(location.search);
const QUAD_VS = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// ---- bloom: dual-filter pyramid (Bjørge 2015) - prefilter (soft threshold) + 3 downsamples + 3 upsamples = 7 small passes
// (the former UnrealBloomPass took 13 plus a full-resolution additive blend). The final pass reads the top level.
const BLOOM_PRE_FS = /* glsl */`
uniform sampler2D tSrc; uniform vec2 uTexel, uSrcUV, uSrcMax; uniform float uThreshold, uKnee; varying vec2 vUv;
vec3 S(vec2 o) { return texture2D(tSrc, min(vUv * uSrcUV + uTexel * o, uSrcMax)).rgb; }
void main() {
  vec3 c = S(vec2(-1.0, -1.0)) + S(vec2(1.0, -1.0)) + S(vec2(-1.0, 1.0)) + S(vec2(1.0, 1.0));
  c *= 0.25;
  float l = max(c.r, max(c.g, c.b));
  float soft = clamp(l - uThreshold + uKnee, 0.0, 2.0 * uKnee); soft = soft * soft / (4.0 * uKnee + 1e-4);
  c *= max(soft, l - uThreshold) / max(l, 1e-4);
  gl_FragColor = vec4(min(max(c, vec3(0.0)), vec3(64.0)), 1.0);   // (max first: a NaN becomes 0, not a white star)
}`;
const BLOOM_DOWN_FS = /* glsl */`
uniform sampler2D tSrc; uniform vec2 uTexel; varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(c * 0.125, 1.0);
}`;
const BLOOM_UP_FS = /* glsl */`
uniform sampler2D tSrc, tAdd; uniform vec2 uTexel; uniform float uMix; varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-2.0, 0.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(2.0, 0.0)).rgb
         + texture2D(tSrc, vUv + uTexel * vec2(0.0, -2.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(0.0, 2.0)).rgb;
  c += (texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb
      + texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb) * 2.0;
  gl_FragColor = vec4(c / 12.0 * uMix + texture2D(tAdd, vUv).rgb, 1.0);
}`;
class Bloom {
  constructor() {
    this.levels = 4; this.threshold = 1.8; this.strength = 0.5;
    const o = { type: THREE.HalfFloatType, depthBuffer: false };
    this.down = Array.from({ length: this.levels }, () => new THREE.WebGLRenderTarget(1, 1, o));
    this.up = Array.from({ length: this.levels - 1 }, () => new THREE.WebGLRenderTarget(1, 1, o));
    const u = () => ({ tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.pre = mat(BLOOM_PRE_FS, { ...u(), uThreshold: { value: 1 }, uKnee: { value: 0.5 }, uSrcUV: { value: new THREE.Vector2(1, 1) }, uSrcMax: { value: new THREE.Vector2(1, 1) } });
    this.dn = Array.from({ length: this.levels - 1 }, () => mat(BLOOM_DOWN_FS, u()));
    this.upM = Array.from({ length: this.levels - 1 }, () => mat(BLOOM_UP_FS, { ...u(), tAdd: { value: null }, uMix: { value: 1 } }));
    this.srcW = 1; this.srcH = 1;
  }
  setSize(srcW, srcH, res) {   // level 0 = source x res / 2
    this.srcW = srcW; this.srcH = srcH;
    let w = Math.max(4, Math.round(srcW * res / 2)), h = Math.max(4, Math.round(srcH * res / 2));
    for (let i = 0; i < this.levels; i++) { this.down[i].setSize(w, h); if (i < this.levels - 1) this.up[i].setSize(w, h); w = Math.max(2, w >> 1); h = Math.max(2, h >> 1); }
  }
  render(pipe, src, uv = _one, uvMax = _one) {   // uv: valid part of the source (dynamic resolution)
    const d = this.down, U = this.pre.uniforms;
    U.uSrcUV.value.copy(uv); U.uSrcMax.value.copy(uvMax);
    // prefilter: 4 bilinear taps spread over the source footprint of one level-0 texel
    U.tSrc.value = src.texture; U.uThreshold.value = this.threshold; U.uKnee.value = this.threshold * 0.5;
    U.uTexel.value.set(0.25 / d[0].width * uv.x, 0.25 / d[0].height * uv.y);
    pipe.blit(this.pre, d[0]);
    for (let i = 1; i < this.levels; i++) {
      const m = this.dn[i - 1]; m.uniforms.tSrc.value = d[i - 1].texture; m.uniforms.uTexel.value.set(0.5 / d[i - 1].width, 0.5 / d[i - 1].height);
      pipe.blit(m, d[i]);
    }
    let lo = d[this.levels - 1];
    for (let i = this.levels - 2; i >= 0; i--) {
      const m = this.upM[i]; m.uniforms.tSrc.value = lo.texture; m.uniforms.uTexel.value.set(0.5 / lo.width, 0.5 / lo.height);
      m.uniforms.tAdd.value = d[i].texture; m.uniforms.uMix.value = 1;
      pipe.blit(m, this.up[i]); lo = this.up[i];
    }
  }
  get texture() { return this.up[0].texture; }
}

// ---- ambient occlusion from the logarithmic depth buffer (half resolution)
// view-space position from the scene depth (tjW: main.js, chunk tj_depth), normals from the depth
// neighbours (smaller difference wins -> no smearing over silhouettes). 10 samples on a spiral, radius in metres grows with
// distance (contact shading on the jet, street canyons / building feet in town), fades out by ~1.6 km. Output: R = AO,
// G = linear depth (for the depth-aware blur and upsample). Sky / far pixels -> AO 1.
// Depth is read with texelFetch and every position is rebuilt at the CENTRE of the texel that was read. (Before, a half-res
// pixel sampled the depth exactly between four texels: rounding picked another row every few lines, depth and position did not
// belong together, and tilted surfaces - wings, fuselage, the river - occluded themselves in horizontal stripes.)
const AO_FS = /* glsl */`
#include <tj_depth>
uniform sampler2D tDepth; uniform mat4 uProjInv; uniform float uProjScale, uTime; uniform vec2 uTexel, uUV, uUVMax;
varying vec2 vUv;
ivec2 gMax;   // last pixel of the drawn part (dynamic resolution: the depth lives in the lower left sub-rectangle)
float linZ(ivec2 q) { return tjW(texelFetch(tDepth, clamp(q, ivec2(0), gMax), 0).x); }
vec3 viewPos(ivec2 q, float z) { vec4 v = uProjInv * vec4((vec2(q) + 0.5) * uTexel * 2.0 - 1.0, 1.0, 1.0); vec3 r = v.xyz / v.w; return r / -r.z * z; }
vec3 at(ivec2 q) { return viewPos(q, linZ(q)); }
void main() {
  gMax = ivec2(1.0 / uTexel + 0.5) - 1;
  ivec2 c = ivec2(gl_FragCoord.xy) * 2;
  float z = linZ(c);
  if (z > 2500.0) { gl_FragColor = vec4(1.0, z, 0.0, 1.0); return; }
  vec3 p = viewPos(c, z);
  vec3 pl = at(c - ivec2(1, 0)), pr = at(c + ivec2(1, 0)), pd = at(c - ivec2(0, 1)), pu = at(c + ivec2(0, 1));
  vec3 dx = abs(pr.z - p.z) < abs(p.z - pl.z) ? pr - p : p - pl;
  vec3 dy = abs(pu.z - p.z) < abs(p.z - pd.z) ? pu - p : p - pd;
  vec3 n = normalize(cross(dx, dy));
  float R = clamp(z * 0.018, 0.9, 14.0);
  float rpx = R * uProjScale / z;                    // radius in AO-buffer pixels
  float fade = 1.0 - smoothstep(900.0, 1600.0, z);
  if (rpx < 1.0 || fade <= 0.0) { gl_FragColor = vec4(1.0, z, 0.0, 1.0); return; }
  rpx = min(rpx, 48.0);
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float occ = 0.0;
  const int N = 10;
  for (int i = 0; i < N; i++) {
    float a = (float(i) + noise) * 2.39996 + uTime;
    float r = (float(i) + 0.5 + noise * 0.5) / float(N);
    ivec2 o = ivec2(round(vec2(cos(a), sin(a)) * r * r * rpx * 2.0));
    if (o == ivec2(0)) continue;                      // the pixel itself occludes nothing
    vec3 v = at(c + o) - p; float vv = dot(v, v), vl = sqrt(vv);
    occ += max(dot(n, v) / max(vl, 1e-3) - 0.12, 0.0) * (1.0 - smoothstep(R * 0.5, R, vl));
  }
  float ao = 1.0 - occ / float(N) * 1.6;
  gl_FragColor = vec4(mix(1.0, clamp(ao, 0.0, 1.0), fade), z, 0.0, 1.0);
}`;
// 4x4 depth-aware box blur (matches the 4x4 noise period)
const AO_BLUR_FS = /* glsl */`
uniform sampler2D tAO; uniform vec2 uTexel, uUV, uUVMax; varying vec2 vUv;
void main() {
  vec2 T = vUv * uUV;
  vec2 c = texture2D(tAO, T).rg;
  float s = 0.0, w = 0.0;
  for (int j = -2; j < 2; j++) for (int i = -2; i < 2; i++) {
    vec2 t = texture2D(tAO, min(T + (vec2(i, j) + 0.5) * uTexel, uUVMax)).rg;
    float k = max(0.0, 1.0 - abs(t.g - c.g) / (c.g * 0.03));
    s += t.r * k; w += k;
  }
  gl_FragColor = vec4(w > 0.0 ? s / w : c.r, c.g, 0.0, 1.0);
}`;

// ---- auto exposure: log-luma at 64x32 (+ mips), then a 1x1 temporal adaptation
const LUM_FS = /* glsl */`
uniform sampler2D tScene; uniform vec2 uUV; varying vec2 vUv;
void main() {
  vec3 c = texture2D(tScene, vUv * uUV).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  vec2 d = (vUv - 0.5) * vec2(1.0, 1.4);
  float w = 1.0 - 0.5 * smoothstep(0.1, 0.6, length(d));   // centre-weighted
  gl_FragColor = vec4(log2(max(l, 1e-4)) * w, w, 0.0, 1.0);
}`;
const ADAPT_FS = /* glsl */`
uniform sampler2D tLum, tPrev; uniform float uK; varying vec2 vUv;
void main() {
  vec2 m = textureLod(tLum, vec2(0.5), 10.0).rg;
  float target = m.x / max(m.y, 1e-4);
  float prev = texture2D(tPrev, vec2(0.5)).r;
  gl_FragColor = vec4(mix(prev, target, uK), 0.0, 0.0, 1.0);
}`;

// ---- light shafts at quarter resolution: how much bright open sky lies on the way from the pixel to the sun (12 jittered
// taps). Sky = depth at far; its exposed brightness weights it, so dark cloud bodies (drawn without depth) block the light
// like mountains and buildings do. The final pass adds sun-coloured in-scatter where the way is open.
const SHAFT_FS = /* glsl */`
#include <tj_depth>
uniform sampler2D tScene, tDepth; uniform vec2 uSun, uUV, uUVMax; uniform float uExposure;
varying vec2 vUv;
void main() {
  vec2 dir = uSun - vUv;
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))), acc = 0.0;
  for (int i = 0; i < 12; i++) {
    vec2 p = vUv + dir * ((float(i) + jit) / 12.0);
    if (any(greaterThan(abs(p - 0.5), vec2(0.5)))) { acc += 0.7; continue; }
    vec2 q = min(p * uUV, uUVMax);
    float l = dot(texture2D(tScene, q).rgb, vec3(0.2126, 0.7152, 0.0722)) * uExposure;
    acc += step(9e5, tjW(texture2D(tDepth, q).x)) * smoothstep(0.2, 1.1, l);
  }
  gl_FragColor = vec4(acc / 12.0);
}`;

// ---- final merged pass (flare + grade + exposure + ACES + sRGB + dither + AO + bloom)
const FINAL_FS = /* glsl */`
#include <tj_depth>
uniform sampler2D tScene, tBloom, tAO, tDepth, tExp, tShaft;
uniform vec2 uSun, uAOSize, uUV, uUVMax, uAOUV; uniform float uVis, uAspect, uNight, uBloomOn, uBloomStr, uAOOn, uAOStr, uExposure, uRays;
uniform vec3 uSunCol, uTint; uniform vec4 uGrade, uAuto; uniform vec2 uFlash;
varying vec2 vUv;
float disc(vec2 p, float r, float soft) { return 1.0 - smoothstep(r * (1.0 - soft), r, length(p)); }
vec3 rrtOdtFit(vec3 v) { vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
vec3 aces(vec3 c) {
  const mat3 I = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 O = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  return clamp(O * rrtOdtFit(I * (c / 0.6)), 0.0, 1.0);
}
vec3 srgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }
// AO: joint-bilateral upsample of the half-res buffer (taps whose depth differs > ~3 % are ignored -> no halos)
float aoUp(float z) {
  vec2 st = vUv * uAOUV * uAOSize - 0.5, b = floor(st), f = st - b, bm = uAOUV * uAOSize - 1.0;
  float s = 1e-3, w = 1e-3;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec2 o = vec2(float(i), float(j));
    vec2 t = texture2D(tAO, (min(b + o, bm) + 0.5) / uAOSize).rg;
    float k = mix(1.0 - f.x, f.x, o.x) * mix(1.0 - f.y, f.y, o.y) * max(0.0, 1.0 - abs(t.g - z) / (z * 0.03));
    s += t.r * k; w += k;
  }
  return s / w;
}
void main() {
  vec2 sUv = min(vUv * uUV, uUVMax);   // (dynamic resolution: bilinear upsample of the valid part)
  vec3 col = texture2D(tScene, sUv).rgb;
  if (uAOOn > 0.5) {
    float z = tjW(texture2D(tDepth, sUv).x);
    if (z < 9e5) col *= mix(1.0, aoUp(z), uAOStr);
  }
  if (uBloomOn > 0.5) col += texture2D(tBloom, vUv).rgb * uBloomStr;
  vec2 asp = vec2(uAspect, 1.0);
  if (uRays > 0.002) {   // light shafts (SHAFT_FS, quarter resolution)
    float sh = texture2D(tShaft, vUv).r, rr = length((uSun - vUv) * asp);
    col += uSunCol * (uRays * sh * sh * (0.07 * exp(-rr * 2.4) + 0.028 * exp(-rr * 0.9)));
  }
  if (uVis > 0.002) {
    vec3 sc = uSunCol * uVis;
    vec2 d = (vUv - uSun) * asp; float r = length(d);
    float inView = 1.0 - smoothstep(0.35, 1.1, length((uSun - 0.5) * asp));
    col = col * (1.0 - 0.05 * inView * uVis) + sc * (0.008 * inView + 0.025 * exp(-r * 4.0) + 0.10 * exp(-r * 16.0));
    float a = atan(d.y, d.x);
    float rays = pow(abs(cos(a * 3.0 + 0.4)), 60.0) + 0.6 * pow(abs(cos(a * 5.0 + 1.3)), 90.0);
    col += sc * rays * 0.10 * exp(-r * 14.0) * smoothstep(0.0, 0.01, r);
    col += sc * vec3(0.85, 0.9, 1.0) * exp(-abs(d.y) * 300.0) * exp(-abs(d.x) * 2.5) * 0.1;
    vec2 ax = vec2(0.5) - uSun;
    vec3 g = vec3(0.0);
    g += vec3(0.55, 0.85, 0.6) * disc((vUv - (uSun + ax * 0.55)) * asp, 0.030, 0.6) * 0.10;
    g += vec3(0.9, 0.6, 0.35) * disc((vUv - (uSun + ax * 0.85)) * asp, 0.012, 0.4) * 0.22;
    g += vec3(0.55, 0.55, 0.95) * disc((vUv - (uSun + ax * 1.25)) * asp, 0.060, 0.8) * 0.06;
    g += vec3(0.95, 0.75, 0.45) * disc((vUv - (uSun + ax * 1.55)) * asp, 0.020, 0.5) * 0.14;
    g += vec3(0.5, 0.8, 0.9) * disc((vUv - (uSun + ax * 2.1)) * asp, 0.11, 0.9) * 0.05;
    g += vec3(0.9, 0.5, 0.6) * disc((vUv - (uSun - ax * 0.25)) * asp, 0.018, 0.5) * 0.10;
    g += vec3(0.8, 0.7, 1.0) * exp(-pow((r - 0.32) / 0.018, 2.0)) * 0.03;
    col += g * sc * inView;
  }
  // grade (linear HDR): saturation, contrast around mid-grey, cool shadows / barely warmer highlights, weather tint
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(l), col, uGrade.x), 0.0) * uTint;
  col = 0.18 * pow(col / 0.18, vec3(uGrade.y));
  col *= mix(vec3(1.0), mix(vec3(0.93, 0.99, 1.08), vec3(1.02, 1.0, 0.97), smoothstep(0.02, 0.5, l)), uGrade.z);
  vec2 vq = (vUv - 0.5) * vec2(1.0, 0.85);
  col *= 1.0 - uGrade.w * smoothstep(0.15, 0.75, length(vq) * 1.15);
  // exposure: preset exposure x gentle auto exposure (partial correction towards a fixed exposed key, clamped)
  float e = uExposure;
  if (uAuto.y > 0.0) {
    float avg = exp2(texture2D(tExp, vec2(0.5)).r);
    e *= clamp(pow(uAuto.x / max(e * avg, 1e-4), uAuto.y), uAuto.z, uAuto.w);
  }
  // blast whiteout (blast.js FAEB): extra exposure gain + white veil on top of the auto exposure (which is held meanwhile)
  // soft highlight knee before the tone curve: sunlit white plaster / snow keep their texture instead of clipping to paper
  // white (hue kept: the whole pixel is scaled by its brightest channel's compression)
  col *= e * uFlash.x;
  float hk = max(col.r, max(col.g, col.b));
  if (hk > 0.75) col *= (0.75 + (hk - 0.75) / (1.0 + (hk - 0.75) / 1.5)) / hk;
  col = srgb(aces(col + vec3(1.0, 0.96, 0.88) * uFlash.y));
  col += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

// ---- output: AA'd picture at the render resolution -> canvas at the screen's resolution. Edge-directed Lanczos over 12 texels
// (the kernel of AMD FSR 1 EASU, MIT licence: stretched along edges, so they stay straight), then contrast-adaptive sharpening
// against the local mean. Both are limited to the range of the surrounding texels: no ringing. Flat areas (sky, haze) are left
// alone, so neither dither nor compression noise is amplified. At equal resolutions only the sharpening remains.
const UPSCALE_FS = /* glsl */`
uniform sampler2D tDiffuse; uniform vec2 uSize; uniform float uSharp;
ivec2 gHi;
vec3 tx(ivec2 p) { return texelFetch(tDiffuse, clamp(p, ivec2(0), gHi), 0).rgb; }
float lu(vec3 c) { return c.g + 0.5 * (c.r + c.b); }
varying vec2 vUv;
vec2 dirS; vec4 rot; vec2 len2; float lob, clp;
void edge(float w, float a, float b, float c, float d, float e) {   // a up, b left, c centre, d right, e down
  float dx = d - b, lx = clamp(abs(dx) / max(max(abs(d - c), abs(c - b)), 1e-4), 0.0, 1.0);
  float dy = e - a, ly = clamp(abs(dy) / max(max(abs(e - c), abs(c - a)), 1e-4), 0.0, 1.0);
  dirS += vec2(dx, dy) * w; lob += (lx * lx + ly * ly) * w;
}
float kern(vec2 o) {
  vec2 v = vec2(dot(o, rot.xy), dot(o, rot.zw)) * len2; float d2 = min(dot(v, v), clp);
  float b = 0.4 * d2 - 1.0, a = lob * d2 - 1.0; b *= b; a *= a;
  return (1.5625 * b - 0.5625) * a;
}
void main() {
  gHi = ivec2(uSize) - 1;
  vec2 q = vUv * uSize - 0.5, fb = floor(q + 1e-3), f = max(q - fb, 0.0); ivec2 i = ivec2(fb);
  //      b c
  //    e f g h
  //    i j k l
  //      n o
  vec3 b = tx(i + ivec2(0, -1)), c = tx(i + ivec2(1, -1)), e = tx(i + ivec2(-1, 0)), F = tx(i), g = tx(i + ivec2(1, 0)), h = tx(i + ivec2(2, 0));
  vec3 I = tx(i + ivec2(-1, 1)), j = tx(i + ivec2(0, 1)), k = tx(i + ivec2(1, 1)), l = tx(i + ivec2(2, 1)), n = tx(i + ivec2(0, 2)), o = tx(i + ivec2(1, 2));
  float bL = lu(b), cL = lu(c), eL = lu(e), fL = lu(F), gL = lu(g), hL = lu(h), iL = lu(I), jL = lu(j), kL = lu(k), lL = lu(l), nL = lu(n), oL = lu(o);
  dirS = vec2(0.0); lob = 0.0;
  edge((1.0 - f.x) * (1.0 - f.y), bL, eL, fL, gL, jL);
  edge(f.x * (1.0 - f.y), cL, fL, gL, hL, kL);
  edge((1.0 - f.x) * f.y, fL, iL, jL, kL, nL);
  edge(f.x * f.y, gL, jL, kL, lL, oL);
  float dl = dot(dirS, dirS); vec2 d = dl < 1.0 / 32768.0 ? vec2(1.0, 0.0) : dirS / sqrt(dl);
  float s = lob * 0.5; s *= s * 0.6;   // (0.6: the full stretch rounds small windows into blobs)
  float st = 1.0 / max(abs(d.x), abs(d.y));
  rot = vec4(d.x, d.y, -d.y, d.x); len2 = vec2(1.0 + (st - 1.0) * s, 1.0 - 0.5 * s);
  lob = 0.5 - 0.29 * s; clp = 1.0 / lob;
  vec3 acc = vec3(0.0); float wa = 0.0, w;
#define T(col, X, Y) w = kern(vec2(X, Y) - f); acc += col * w; wa += w;
  T(b, 0.0, -1.0) T(c, 1.0, -1.0) T(e, -1.0, 0.0) T(F, 0.0, 0.0) T(g, 1.0, 0.0) T(h, 2.0, 0.0)
  T(I, -1.0, 1.0) T(j, 0.0, 1.0) T(k, 1.0, 1.0) T(l, 2.0, 1.0) T(n, 0.0, 2.0) T(o, 1.0, 2.0)
  vec3 mn = min(min(F, g), min(j, k)), mx = max(max(F, g), max(j, k));
  vec3 col = clamp(acc / wa, mn, mx);
  // sharpening: difference to the mean of the plus-shaped neighbourhood, interpolated like the pixel itself
  vec3 m = mix(mix(b + e + g + j, c + F + h + k, f.x), mix(F + I + k + n, g + j + l + o, f.x), f.y) * 0.25;
  vec3 lo = min(min(min(b, c), min(e, h)), min(min(I, l), min(min(n, o), mn))), hi = max(max(max(b, c), max(e, h)), max(max(I, l), max(max(n, o), mx)));
  float r = lu(hi - lo) * 0.5, amt = uSharp * smoothstep(0.012, 0.05, r) * (1.0 - 0.65 * smoothstep(0.25, 0.8, r));   // (hard edges need less)
  gl_FragColor = vec4(clamp(col + (col - m) * amt, lo, hi), 1.0);
}`;

const _one = new THREE.Vector2(1, 1);
const mat = (fs, uniforms, defines = {}) => new THREE.ShaderMaterial({ vertexShader: QUAD_VS, fragmentShader: fs, uniforms, defines, depthTest: false, depthWrite: false });

export class PostPipeline {
  constructor({ renderer, scene, camera, clouds = null, vol = null }) {
    Object.assign(this, { renderer, scene, camera, clouds, vol });   // vol: volumetric cumulus (graphics.js VolClouds), marched before the scene
    this.w = 1; this.h = 1;
    const HF = THREE.HalfFloatType;
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, { type: HF });
    this.sceneRT.depthTexture = new THREE.DepthTexture(1, 1, ctx.revZ ? THREE.FloatType : THREE.UnsignedIntType);
    this.pingRT = new THREE.WebGLRenderTarget(1, 1, { type: HF, depthBuffer: false });
    this.ldrRT = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });   // RGBA8, sRGB-encoded values (AA input)
    this.aoRT = new THREE.WebGLRenderTarget(1, 1, { type: HF, format: THREE.RGFormat, depthBuffer: false });
    this.aoRT2 = this.aoRT.clone();
    this.shaftRT = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
    this.shaftMat = mat(SHAFT_FS, { tScene: { value: null }, tDepth: { value: this.sceneRT.depthTexture }, uSun: { value: new THREE.Vector2() },
      uUV: { value: null }, uUVMax: { value: null }, uExposure: { value: 1 }, uLogF: { value: 1 } });   // (uv extents: set per frame)
    this.lumRT = new THREE.WebGLRenderTarget(64, 32, { type: HF, format: THREE.RGFormat, depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
    this.expRT = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RedFormat, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }));
    this.expI = 0; this.expFirst = true;
    this.bloom = new Bloom();
    // dynamic resolution: valid uv extent of the scene targets / AO targets (+ clamps half a texel inside)
    this.uv = new THREE.Vector2(1, 1); this.uvMax = new THREE.Vector2(1, 1); this.aoUV = new THREE.Vector2(1, 1); this.aoUVMax = new THREE.Vector2(1, 1);
    this.scale = 1; this.sw = 1; this.sh = 1; this.asw = 1; this.ash = 1;
    this.aoMat = mat(AO_FS, { tDepth: { value: this.sceneRT.depthTexture }, uProjInv: { value: new THREE.Matrix4() }, uLogF: { value: 1 },
      uProjScale: { value: 1 }, uTime: { value: 0 }, uTexel: { value: new THREE.Vector2() }, uUV: { value: this.uv }, uUVMax: { value: this.uvMax } });
    this.aoBlurMat = mat(AO_BLUR_FS, { tAO: { value: this.aoRT.texture }, uTexel: { value: new THREE.Vector2() }, uUV: { value: this.aoUV }, uUVMax: { value: this.aoUVMax } });
    this.lumMat = mat(LUM_FS, { tScene: { value: null }, uUV: { value: this.uv } });
    this.adaptMat = mat(ADAPT_FS, { tLum: { value: this.lumRT.texture }, tPrev: { value: null }, uK: { value: 1 } });
    this.final = mat(FINAL_FS, {
      tScene: { value: null }, tBloom: { value: null }, tAO: { value: this.aoRT2.texture }, tDepth: { value: this.sceneRT.depthTexture }, tExp: { value: null }, tShaft: { value: null },
      uSun: { value: new THREE.Vector2(0.5, 0.5) }, uVis: { value: 0 }, uSunCol: { value: new THREE.Vector3(1, 1, 1) }, uAspect: { value: 1.6 },
      uGrade: { value: new THREE.Vector4(0.97, 1.05, 0.3, 0.14) }, uNight: { value: 0 }, uTint: { value: new THREE.Vector3(1, 1, 1) },
      uAOSize: { value: new THREE.Vector2(1, 1) }, uLogF: { value: 1 }, uBloomOn: { value: 1 }, uBloomStr: { value: 0.1 }, uAOOn: { value: 1 }, uAOStr: { value: 0.75 },
      uUV: { value: this.uv }, uUVMax: { value: this.uvMax }, uAOUV: { value: this.aoUV },
      uExposure: { value: 1 }, uRays: { value: 0 }, uAuto: { value: new THREE.Vector4(0.2, Q.get('autoexp') === '0' ? 0 : 0.4, 0.72, 1.4) },
      uFlash: { value: new THREE.Vector2(1, 0) },
    });
    // blast whiteout, set per frame by blast.js: gain = exposure multiplier, veil = added white (linear), hold 0..1 = freeze
    // the auto-exposure adaptation (otherwise the adapted luminance would chase the flash and cancel it)
    this.flash = { gain: 1, veil: 0, hold: 0 };
    this.uniforms = this.final.uniforms;   // graphics.js drives the flare / grade uniforms (same names as the old FlareShader)
    this.quad = new FullScreenQuad(null);
    this.fxaa = mat(FXAAShader.fragmentShader, THREE.UniformsUtils.clone(FXAAShader.uniforms));
    this.fxaa.vertexShader = FXAAShader.vertexShader;
    this.smaa = null;
    this.outRT = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });   // AA'd picture at render resolution (upscaler input)
    this.up = mat(UPSCALE_FS, { tDiffuse: { value: this.outRT.texture }, uSize: { value: new THREE.Vector2(1, 1) }, uSharp: { value: Q.has('sharp') ? +Q.get('sharp') : 0.6 } });
    this.stats = { passes: 0 };
    // dynamic resolution: the scene / cloud targets get a scissor = the drawn sub-rectangle (applyScale). It bounds the
    // clear and, because three.js resolves MSAA (blitFramebuffer over the full size) while the target's scissor is still
    // set and GLES3 clips blits to the scissor, the 4x colour + depth resolve too. Measured (M1 Pro, q=high, scale 0.5,
    // 2880x1800): 15.6 / 14.6 ms with the scissor vs 16.4 / 15.2 without (Absam / Munich); a blitFramebuffer patch that
    // clipped the resolve explicitly gained nothing on top of it and was removed. q=medium (no MSAA): no difference.
    this.opt = { scissor: true };   // (tests/_gfx_bench.mjs ab=1 toggles it)
    this.configure(ctx.quality || {});
  }
  // quality -> features (live)
  configure(q) {
    const aaQ = Q.get('aa');
    this.aa = aaQ || q.aa || (q.level === 'low' ? 'fxaa' : 'smaa');
    this.aoOn = Q.get('ao') === '0' ? false : !!q.ao;
    this.bloomOn = q.bloom !== false;
    this.upOn = Q.get('up') !== '0' && q.level !== 'low';
    this.bloomRes = Math.max(0.25, Math.min(1, q.bloomRes || 0.5));
    const samples = q.msaa || 0;
    if (this.sceneRT.samples !== samples) { this.sceneRT.samples = samples; this.sceneRT.dispose(); }
    if (this.aa === 'smaa' && !this.smaa) { this.smaa = new SMAAPass(1, 1); this.smaa.clear = true; }
    this.setSize();
  }
  setSize() {
    const pr = ctx.perf?.basePR ?? this.renderer.getPixelRatio(), w = Math.max(1, Math.round(innerWidth * pr)), h = Math.max(1, Math.round(innerHeight * pr));
    this.w = w; this.h = h;
    for (const rt of [this.sceneRT, this.pingRT, this.ldrRT]) rt.setSize(w, h);
    if (this.upOn) this.outRT.setSize(w, h); else this.outRT.setSize(1, 1);
    this.up.uniforms.uSize.value.set(w, h);
    const aw = Math.max(1, w >> 1), ah = Math.max(1, h >> 1);
    this.aoRT.setSize(aw, ah); this.aoRT2.setSize(aw, ah);
    this.shaftRT.setSize(Math.max(1, w >> 2), Math.max(1, h >> 2));
    this.aoBlurMat.uniforms.uTexel.value.set(1 / aw, 1 / ah);
    this.final.uniforms.uAOSize.value.set(aw, ah);
    this.final.uniforms.uAspect.value = innerWidth / innerHeight;
    this.bloom.setSize(w, h, this.bloomRes);
    this.clouds?.setSize?.(w, h); this.vol?.setSize(w, h);
    this.fxaa.uniforms.resolution.value.set(1 / w, 1 / h);
    this.smaa?.setSize(w, h);
    this.applyScale(this.scale, true);
  }
  // dynamic resolution: viewports + uv extents only (no reallocation)
  applyScale(s, force = false) {
    s = Math.max(0.25, Math.min(1, s));
    if (s === this.scale && !force) return;
    this.scale = s;
    const { w, h } = this, aw = this.aoRT.width, ah = this.aoRT.height;
    this.sw = Math.max(1, Math.round(w * s)); this.sh = Math.max(1, Math.round(h * s));
    this.asw = Math.max(1, Math.round(aw * s)); this.ash = Math.max(1, Math.round(ah * s));
    this.uv.set(this.sw / w, this.sh / h); this.uvMax.set((this.sw - 0.5) / w, (this.sh - 0.5) / h);
    this.aoUV.set(this.asw / aw, this.ash / ah); this.aoUVMax.set((this.asw - 0.5) / aw, (this.ash - 0.5) / ah);
    // (scissor too: clear + MSAA resolve of only the drawn part, see the constructor)
    for (const rt of [this.sceneRT, this.pingRT]) { rt.viewport.set(0, 0, this.sw, this.sh); rt.scissor.set(0, 0, this.sw, this.sh); rt.scissorTest = s < 1 && this.opt.scissor; }
    for (const rt of [this.aoRT, this.aoRT2]) rt.viewport.set(0, 0, this.asw, this.ash);
    this.aoMat.uniforms.uTexel.value.set(1 / this.sw, 1 / this.sh);   // one scene pixel in view uv
    this.clouds?.setView?.(this.uv, this.uvMax, s); this.vol?.setView(this.uv, this.uvMax, s);
  }
  // (draws into the target's own viewport: the sub-rectangle for the scaled scene / AO targets)
  blit(material, target) { this.quad.material = material; this.renderer.setRenderTarget(target); this.quad.render(this.renderer); this.stats.passes++; }
  render(dt = 1 / 60) {
    const { renderer, scene, camera } = this, U = this.final.uniforms;
    this.stats.passes = 0;
    // one scene-graph matrix update per frame for the shadow cascades AND the main pass (~1.7 k objects incl. hidden pools)
    const au = scene.matrixWorldAutoUpdate;
    if (au) scene.updateMatrixWorld();
    scene.matrixWorldAutoUpdate = false;
    try {
      renderShadows(au);
      const rs = ctx.perf?.fineScale ?? 1;
      if (rs !== this.scale) this.applyScale(rs);
      if (this.vol) { this.vol.prepare(renderer); if (this.vol.active) this.stats.passes++; }
      renderer.setRenderTarget(this.sceneRT);
      renderer.render(scene, camera);
    } finally { scene.matrixWorldAutoUpdate = au; }
    let cur = this.sceneRT;
    if (this.clouds && this.clouds.enabled !== false) { this.clouds.render(renderer, this.pingRT, this.sceneRT, dt, false); cur = this.pingRT; this.stats.passes++; }
    const logF = ctx.depthK(camera);
    if (this.aoOn) {
      const A = this.aoMat.uniforms;
      A.uProjInv.value.copy(camera.projectionMatrixInverse); A.uLogF.value = logF;
      A.uProjScale.value = this.ash / (2 * Math.tan(camera.fov * Math.PI / 360));
      this.blit(this.aoMat, this.aoRT);
      this.blit(this.aoBlurMat, this.aoRT2);
    }
    if (this.bloomOn) this.bloom.render(this, cur, this.uv, this.uvMax);
    if (U.uAuto.value.y > 0) {
      this.lumMat.uniforms.tScene.value = cur.texture;
      this.blit(this.lumMat, this.lumRT);
      const prev = this.expRT[this.expI], next = this.expRT[this.expI ^ 1];
      this.adaptMat.uniforms.tPrev.value = prev.texture;
      this.adaptMat.uniforms.uK.value = this.expFirst ? 1 : (1 - Math.exp(-Math.min(dt, 0.1) * 1.6)) * (1 - Math.min(1, Math.max(0, this.flash.hold)));
      this.blit(this.adaptMat, next);
      this.expI ^= 1; this.expFirst = false;
      U.tExp.value = next.texture;
    }
    if (U.uRays.value > 0.002) {
      const S = this.shaftMat.uniforms;
      S.tScene.value = cur.texture; S.uSun.value.copy(U.uSun.value); S.uUV.value = this.uv; S.uUVMax.value = this.uvMax; S.uExposure.value = renderer.toneMappingExposure; S.uLogF.value = logF;
      this.blit(this.shaftMat, this.shaftRT);
      U.tShaft.value = this.shaftRT.texture;
    }
    U.tScene.value = cur.texture; U.tBloom.value = this.bloom.texture; U.uBloomOn.value = this.bloomOn ? 1 : 0; U.uBloomStr.value = this.bloom.strength / this.bloom.levels;
    U.uAOOn.value = this.aoOn ? 1 : 0; U.uLogF.value = logF;
    U.uExposure.value = renderer.toneMappingExposure;
    U.uFlash.value.set(this.flash.gain, this.flash.veil);
    const out = this.upOn ? this.outRT : null;
    if (this.aa === 'none') { this.blit(this.final, out); if (out) this.blit(this.up, null); return; }
    this.blit(this.final, this.ldrRT);
    if (this.aa === 'smaa' && this.smaa) { this.smaa.renderToScreen = !out; this.smaa.render(renderer, out, this.ldrRT); this.stats.passes += 3; }
    else { this.fxaa.uniforms.tDiffuse.value = this.ldrRT.texture; this.blit(this.fxaa, out); }
    if (out) this.blit(this.up, null);
  }
  // pipeline warm-up (main.js precompile): run the passes that are off right now once, so turning them on later (the
  // overcast cloud pass in Schneefall / Gewitter, the other AA variant) links no program during the game
  warm() {
    const r = this.renderer, prev = r.getRenderTarget();
    try {
      if (this.clouds) this.clouds.render(r, this.pingRT, this.sceneRT, 0, false);
      this.vol?.prepare(r, true);
      this.fxaa.uniforms.tDiffuse.value = this.ldrRT.texture; this.blit(this.fxaa, this.pingRT);
      this.blit(this.up, this.pingRT);
    } catch (e) { console.warn('post warm', e); } finally { r.setRenderTarget(prev); }
  }
  // debug: adapted average scene luminance (before exposure)
  readLum() {
    const b = new Float32Array(4);
    this.renderer.readRenderTargetPixels(this.expRT[this.expI], 0, 0, 1, 1, b);
    return Math.pow(2, b[0]);
  }
}
