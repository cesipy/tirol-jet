// Graphics upgrade (optional module, auto-loaded by main.js):
//  · terrain ShaderMaterial: photo colour (+ async hi-res chunk photos), relighting from normals for the current time of day,
//    terrain sun-shadows, detail noise, snow/rock, alpenglow, Inn river water (sky reflection, ripples, sun glint)
//  · post-processing: bloom, lens flare / sun glare (terrain + cloud occluded), colour grade + vignette, ACES, FXAA
//  · PMREM environment map from the sky (scene.environment), regenerated when the time of day changes
//  · time of day: key T cycles the presets in sky.js
// Debug URL params (for screenshots): ?cam=lat,lon,alt,hdg[,pitch]  ?tod=dusk|blue|midday|golden  ?hud=0  ?post=0
import { ctx, THREE, DEG } from './ctx.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { ATMOS_GLSL, ATM_UNIFORMS, SUN_DIR, SUN_COLOR, makeSkyMaterial, cycleTimeOfDay, consumeEnvDirty, timeOfDay, noiseChan, HEIGHT_LO } from './sky.js';

const Q = new URLSearchParams(location.search);

// ------------------------------------------------------------------------------------------------ terrain material
const TERRAIN_VS = /* glsl */`
attribute vec2 uvHi;
varying vec2 vUv, vUvHi; varying vec3 vW, vN;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv; vUvHi = uvHi; vN = normal;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
const TERRAIN_FS = /* glsl */`
uniform sampler2D map, mapHi, waterMap;
uniform float hiOn, uTime;
uniform vec3 hiGain;
uniform vec4 hiEdge;   // fade hi-res photo out towards edges whose neighbour has none: left, right, north, south
varying vec2 vUv, vUvHi; varying vec3 vW, vN;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  vec3 n = normalize(vN);
  vec3 alb = texture2D(map, vUv).rgb;
  if (hiOn > 0.0) {
    vec3 hi = texture2D(mapHi, vUvHi).rgb * hiGain;
    float f = hiOn;
    f = min(f, mix(1.0, smoothstep(0.0, 0.035, vUvHi.x), hiEdge.x));
    f = min(f, mix(1.0, smoothstep(0.0, 0.035, 1.0 - vUvHi.x), hiEdge.y));
    f = min(f, mix(1.0, smoothstep(0.0, 0.035, 1.0 - vUvHi.y), hiEdge.z));
    f = min(f, mix(1.0, smoothstep(0.0, 0.035, vUvHi.y), hiEdge.w));
    alb = mix(alb, hi, f);
  }
  // high-frequency detail when close
  float fade = 1.0 - smoothstep(250.0, 2600.0, dist);
  if (fade > 0.0) {
    float d1 = dot(texture2D(atmNoise, vW.xz / 61.0), vec4(0.5, 0.25, 0.15, 0.1));
    float d2 = dot(texture2D(atmNoise, vW.xz / 13.0 + 0.5), vec4(0.4, 0.3, 0.2, 0.1));
    alb *= 1.0 + ((d1 - 0.5) * 0.26 + (d2 - 0.5) * 0.22) * fade;
  }
  float l = dot(alb, vec3(0.2126, 0.7152, 0.0722));
  alb = max(mix(vec3(l), alb, 1.06), 0.0);
  // snow and bare rock high up: brighter, cleaner
  float high = smoothstep(1850.0, 2500.0, vW.y);
  alb = mix(alb, vec3(l) * vec3(1.0, 1.02, 1.05) * 1.3, high * smoothstep(0.22, 0.5, l) * 0.75);
  // relight: the photo has midday light baked in -> scale by (ambient + direct sun) for the current time of day
  float ndl = dot(n, atmSun);
  float lam = clamp((ndl + atmLight.x) / (1.0 + atmLight.x), 0.0, 1.0);
  float sv = atmSunVis(vW + n * 10.0);
  vec3 amb = mix(atmAmbGround, atmAmbSky, 0.5 + 0.5 * n.y);
  amb += atmHorSun * 0.12 * max(dot(n.xz, normalize(atmSun.xz + 1e-5)), 0.0);   // warm skylight from the sunset side
  vec3 E = amb + atmSunCol * (lam * atmLight.y * sv);
  vec3 col = alb * E;
  // alpenglow: pink-orange on high faces turned to the low sun
  col += alb * atmAlpen * (atmLight.z * smoothstep(1500.0, 2400.0, vW.y) * sqrt(max(ndl, 0.0)) * sv);
  // water (Inn): sky reflection with fresnel, ripples, sun glint
  float wm = texture2D(waterMap, vec2(vUv.x, 1.0 - vUv.y)).r;
  if (wm > 0.01) {
    vec3 s = sqrt(alb);
    wm *= mix(0.6, 1.0, smoothstep(0.0, 0.04, s.b - s.r));
    vec2 rp = vW.xz;
    vec4 n1 = texture2D(atmNoise, rp / 53.0 + vec2(uTime * 0.011, uTime * 0.004));
    vec4 n2 = texture2D(atmNoise, rp / 12.0 - vec2(uTime * 0.019, -uTime * 0.013));
    vec2 g = (n1.gb - 0.5) * 0.8 + (n2.rg - 0.5) * 0.6;
    vec3 wn = normalize(vec3(g.x * 0.22, 1.0, g.y * 0.22));
    vec3 R = reflect(rd, wn); R.y = abs(R.y);
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(-rd, wn), 0.0), 5.0);
    float sm = max(dot(R, atmSun), 0.0);
    float spec = pow(sm, 900.0) * 140.0 + pow(sm, 90.0) * 2.5 + pow(sm, 12.0) * 0.12;
    vec3 wcol = alb * E * 0.5 + atmSky(R, 0.0) * fres + atmSunCol * spec * sv;
    col = mix(col, wcol, wm);
  }
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); black.needsUpdate = true;
const waterUniform = { value: black };
const terrainMats = new Map();   // "cx,cy" -> material
function makeTerrainMaterial(baseTex) {
  return new THREE.ShaderMaterial({
    defines: { ATM_U: '' },
    uniforms: {
      ...ATM_UNIFORMS, map: { value: baseTex }, mapHi: { value: black }, waterMap: waterUniform,
      hiOn: { value: 0 }, uTime: timeUniform, hiGain: { value: new THREE.Vector3(1, 1, 1) }, hiEdge: { value: new THREE.Vector4() },
    },
    vertexShader: TERRAIN_VS, fragmentShader: TERRAIN_FS, fog: false,
  });
}
const timeUniform = { value: 0 };

// ---- water mask: pale grey-green-cyan pixels near the valley bottom, cleaned with a connected-component filter
function buildWaterMask() {
  const w = ctx.world, img = ctx.orthoImg, MW = 2048, MH = Math.round(MW * img.height / img.width);
  const cv = document.createElement('canvas'); cv.width = MW; cv.height = MH;
  const c2 = cv.getContext('2d', { willReadFrequently: true }); c2.drawImage(img, 0, 0, MW, MH);
  const px = c2.getImageData(0, 0, MW, MH).data;
  // local minimum of the terrain (≈1 km window) on a 4x coarser grid
  const B = 4, CW = Math.ceil(w.W / B), CH = Math.ceil(w.H / B), cmin = new Float32Array(CW * CH).fill(1e9);
  for (let j = 0; j < w.H; j++) for (let i = 0; i < w.W; i++) { const k = ((j / B) | 0) * CW + ((i / B) | 0); cmin[k] = Math.min(cmin[k], w.hts[j * w.W + i]); }
  const lmin = new Float32Array(CW * CH), R = 4;
  for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) {
    let m = 1e9;
    for (let b = Math.max(0, j - R); b <= Math.min(CH - 1, j + R); b++) for (let a = Math.max(0, i - R); a <= Math.min(CW - 1, i + R); a++) m = Math.min(m, cmin[b * CW + a]);
    lmin[j * CW + i] = m;
  }
  const M = new Uint8Array(MW * MH);
  for (let y = 0; y < MH; y++) {
    const gj = Math.min(w.H - 1, ((y + 0.5) / MH * w.H) | 0);
    for (let x = 0; x < MW; x++) {
      const k = (y * MW + x) * 4, r = px[k], g = px[k + 1], b = px[k + 2];
      const gr = g - r, br = b - r, gb = g - b, L = (r + g + b) / 3;
      if (gr < 8 || gr > 32 || br < 6 || br > 28 || gb < -3 || gb > 13 || L < 85 || L > 225) continue;
      const gi = Math.min(w.W - 1, ((x + 0.5) / MW * w.W) | 0), h = w.hts[gj * w.W + gi];
      if (h > 700 || h > lmin[((gj / B) | 0) * CW + ((gi / B) | 0)] + 12) continue;
      M[y * MW + x] = 1;
    }
  }
  // drop small blobs (roofs, pools): keep components with ≥ 150 px
  const lab = new Int32Array(MW * MH), stack = new Int32Array(MW * MH), keep = new Uint8Array(MW * MH);
  let comp = 0;
  for (let s = 0; s < MW * MH; s++) {
    if (!M[s] || lab[s]) continue;
    comp++; let sp = 0, cnt = 0; stack[sp++] = s; lab[s] = comp;
    const list = [];
    while (sp) {
      const p = stack[--sp]; list.push(p); cnt++;
      const x = p % MW, y = (p / MW) | 0;
      if (x > 0 && M[p - 1] && !lab[p - 1]) { lab[p - 1] = comp; stack[sp++] = p - 1; }
      if (x < MW - 1 && M[p + 1] && !lab[p + 1]) { lab[p + 1] = comp; stack[sp++] = p + 1; }
      if (y > 0 && M[p - MW] && !lab[p - MW]) { lab[p - MW] = comp; stack[sp++] = p - MW; }
      if (y < MH - 1 && M[p + MW] && !lab[p + MW]) { lab[p + MW] = comp; stack[sp++] = p + MW; }
    }
    if (cnt >= 150) for (const p of list) keep[p] = 1;
  }
  // close 1-px gaps and soften: 3x3 max then 3x3 box
  const dil = new Uint8Array(MW * MH), out = new Uint8Array(MW * MH);
  for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
    const p = y * MW + x;
    dil[p] = keep[p] | keep[p - 1] | keep[p + 1] | keep[p - MW] | keep[p + MW];
  }
  for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
    let s = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) s += dil[(y + b) * MW + x + a];
    out[y * MW + x] = Math.round(s / 9 * 255);
  }
  const t = new THREE.DataTexture(out, MW, MH, THREE.RedFormat, THREE.UnsignedByteType);
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  waterUniform.value = t;
}

// ---- hi-res chunk photos: decode async, match colour to the base ortho, upload one per frame, fade in
const hiQueue = [];
async function loadHires() {
  const list = window.HIRES || [], w = ctx.world, have = new Set(list.map(h => `${h.cx},${h.cy}`));
  const oimg = ctx.orthoImg, S = 24;
  const mean = (src, sx, sy, sw, sh) => {
    const c = document.createElement('canvas'); c.width = c.height = S;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(src, sx, sy, sw, sh, 0, 0, S, S);
    const d = x.getImageData(0, 0, S, S).data, m = [0, 0, 0];
    for (let k = 0; k < d.length; k += 4) for (let c3 = 0; c3 < 3; c3++) m[c3] += Math.pow(d[k + c3] / 255, 2.2);
    return m.map(v => v / (S * S));
  };
  for (const h of list) {
    try {
      const img = new Image(); img.src = h.img; await img.decode();
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = ctx.renderer.capabilities.getMaxAnisotropy();
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true;
      tex.needsUpdate = true;
      const u0 = h.cx * w.CHUNK / w.W, v0 = h.cy * w.CHUNK / w.H;
      const mo = mean(oimg, u0 * oimg.width, v0 * oimg.height, w.CHUNK / w.W * oimg.width, w.CHUNK / w.H * oimg.height);
      const mh = mean(img, 0, 0, img.width, img.height);
      const gain = mo.map((v, i) => Math.max(0.8, Math.min(1.25, v / Math.max(mh[i], 1e-4))));
      const edge = [!have.has(`${h.cx - 1},${h.cy}`), !have.has(`${h.cx + 1},${h.cy}`), !have.has(`${h.cx},${h.cy - 1}`), !have.has(`${h.cx},${h.cy + 1}`)].map(Number);
      hiQueue.push({ key: `${h.cx},${h.cy}`, tex, gain, edge });
    } catch (e) { console.warn('hires', h.cx, h.cy, e); }
    await new Promise(r => setTimeout(r, 0));
  }
}
const fading = [];
function pumpHires(dt) {
  const item = hiQueue.shift();
  if (item) {
    const m = terrainMats.get(item.key);
    if (m) {
      ctx.renderer.initTexture(item.tex);
      m.uniforms.mapHi.value = item.tex; m.uniforms.hiGain.value.fromArray(item.gain); m.uniforms.hiEdge.value.fromArray(item.edge);
      fading.push(m);
    }
  }
  for (let i = fading.length - 1; i >= 0; i--) {
    const u = fading[i].uniforms.hiOn; u.value = Math.min(1, u.value + dt * 1.5);
    if (u.value >= 1) fading.splice(i, 1);
  }
}


// ------------------------------------------------------------------------------------------------ cumulus layer
// 2.5D cloud layer: one ray/plane intersection per pixel (no ray march -> no step artefacts), composited after the opaque
// scene with the (logarithmic) depth buffer, so mountains in front hide clouds and clouds below the plane hide the ground.
// Density = domain-warped fbm (2 taps x 4 octaves) + build-up over the mountains, soft coverage threshold.
// Fake volume: optical depth towards the sun from 3 offset samples (self-shadowing, dark bellies), dual-lobe
// Henyey-Greenstein phase with thin-edge silver lining, warm side light from the low sun, aerial perspective + horizon fade.
const CLOUD_FS = /* glsl */`
uniform sampler2D tDepth;
uniform mat4 uProjInv, uCamWorld;
uniform vec3 uCamPos;
uniform float uLogF, uTime, uPix;
varying vec2 vUv;
${ATMOS_GLSL}
float cLod;
float cField(vec2 xz) {
  vec4 w4 = vec4(0.5, 0.25, 0.15, 0.10);
  vec2 q = xz / 16000.0 + vec2(uTime * 0.0008, uTime * 0.0003);
  q += (textureLod(atmNoise, q * 0.5 + vec2(0.13, 0.71), max(cLod - 1.0, 0.0)).rg - 0.5) * 0.07;   // gentle domain warp
  float n = dot(textureLod(atmNoise, q, cLod), w4) * 0.6 + dot(textureLod(atmNoise, q * 4.1 + vec2(0.37, 0.71), cLod + 2.0), w4) * 0.4;
  float hT = texture2D(atmHeightTex, xz * atmShadowXf.xy + atmShadowXf.zw).r * 3000.0 + 400.0;
  float c = (n - 0.5) / 0.1 - mix(1.5, -1.5, atmCloud.x) + 0.8 * smoothstep(1300.0, 2400.0, hT);
  return smoothstep(0.0, 1.8, c);
}
void main() {
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(v.xyz / v.w);
  vec3 rd = normalize(mat3(uCamWorld) * vd), ro = uCamPos;
  float dz = texture2D(tDepth, vUv).x;
  float sceneDist = dz >= 0.99999 ? 1e9 : (exp2(dz * uLogF) - 1.0) / max(-vd.z, 1e-4);
  float H = atmCloud.y + atmCloud.z * 0.3;
  float t = abs(rd.y) < 1e-4 ? -1.0 : (H - ro.y) / rd.y;
  if (t <= 0.0 || t > sceneDist || t > 110000.0 || atmCloud.x <= 0.0) { gl_FragColor = vec4(0.0); return; }
  vec3 p = ro + rd * t;
  // texture LOD from the pixel footprint on the (possibly grazing) plane; 62.5 m = one noise texel at the base scale
  cLod = max(0.0, log2(t * uPix / max(sqrt(abs(rd.y)), 0.08) / 62.5));
  float d = cField(p.xz);
  if (d < 0.004) { gl_FragColor = vec4(0.0); return; }
  float lod0 = cLod; cLod = lod0 + 0.7;
  vec2 sd = atmSun.xz / max(length(atmSun.xz), 1e-4);
  float sh = cField(p.xz + sd * 500.0) * 0.45 + cField(p.xz + sd * 1300.0) * 0.35 + cField(p.xz + sd * 2800.0) * 0.2;
  float below = step(ro.y, H);
  float mu = dot(rd, atmSun), edge = 1.0 - d;
  float sunUp = smoothstep(-0.06, 0.02, atmSun.y);
  float high = smoothstep(0.1, 0.6, atmSun.y);                       // sun high: light comes through the cloud from above
  float Tl = exp(-(sh * 1.6 + d * mix(0.6, 2.2, high * below)));
  float ph = mix(atmHG(mu, 0.6), atmHG(mu, -0.25), 0.5) * 12.566;   // isotropic = 1
  vec3 amb = mix(atmAmbGround * 1.2 + atmAmbSky * 0.35, atmAmbSky * 1.05 + atmZenith * 0.6, mix(edge * 0.35, 1.0, 1.0 - below));
  amb *= 1.0 - atmCloud.w * 0.5 * d * below;
  float lowSun = 1.0 - smoothstep(0.05, 0.45, atmSun.y);
  vec3 sun = atmSunCol * sunUp * atmSunVis(p);
  vec3 col = amb + sun * (Tl * ph * (0.3 + 0.7 * edge) * 0.55 + lowSun * Tl * 0.3 * pow(atmAz(rd), 3.0) * (0.4 + 0.6 * edge));
  col = atmApply(col, ro, rd * t);
  float a = smoothstep(0.0, 0.55, d) * 0.96 * (1.0 - smoothstep(45000.0, 110000.0, t)) * smoothstep(0.0, 0.03, abs(rd.y));
  gl_FragColor = vec4(col * a, a);
}`;
const COMP_FS = /* glsl */`
uniform sampler2D tScene, tCloud; uniform vec2 uTexel; varying vec2 vUv;
void main() {
  // 5-tap tent filter of the low-res cloud buffer: upsamples and removes the march jitter noise
  vec4 c = texture2D(tCloud, vUv) * 0.28;
  c += texture2D(tCloud, vUv + uTexel * vec2(1.1, 0.4)) * 0.18 + texture2D(tCloud, vUv + uTexel * vec2(-0.4, 1.1)) * 0.18;
  c += texture2D(tCloud, vUv + uTexel * vec2(-1.1, -0.4)) * 0.18 + texture2D(tCloud, vUv + uTexel * vec2(0.4, -1.1)) * 0.18;
  vec4 s = texture2D(tScene, vUv);
  gl_FragColor = vec4(s.rgb * (1.0 - c.a) + c.rgb, 1.0);
}`;
const QUAD_VS = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

class CloudPass extends Pass {
  constructor() {
    super();
    this.scale = 0.5;
    this.rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.mat = new THREE.ShaderMaterial({
      defines: { ATM_U: '' }, vertexShader: QUAD_VS, fragmentShader: CLOUD_FS, depthTest: false, depthWrite: false,
      uniforms: { ...ATM_UNIFORMS, tDepth: { value: null }, uProjInv: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() }, uLogF: { value: 1 }, uTime: timeUniform, uPix: { value: 0.002 } },
    });
    this.comp = new THREE.ShaderMaterial({ vertexShader: QUAD_VS, fragmentShader: COMP_FS, depthTest: false, depthWrite: false,
      uniforms: { tScene: { value: null }, tCloud: { value: this.rt.texture }, uTexel: { value: new THREE.Vector2() } } });
    this.q1 = new FullScreenQuad(this.mat); this.q2 = new FullScreenQuad(this.comp);
    this.w = 1; this.h = 1;
  }
  setSize(w, h) {
    this.w = w; this.h = h;
    const cw = Math.max(1, Math.round(w * this.scale)), ch = Math.max(1, Math.round(h * this.scale));
    this.rt.setSize(cw, ch); this.comp.uniforms.uTexel.value.set(1 / cw, 1 / ch);
  }
  setScale(s) { if (s !== this.scale) { this.scale = s; this.setSize(this.w, this.h); } }
  render(renderer, writeBuffer, readBuffer) {
    const cam = ctx.camera, U = this.mat.uniforms;
    U.tDepth.value = readBuffer.depthTexture;
    U.uProjInv.value.copy(cam.projectionMatrixInverse); U.uCamWorld.value.copy(cam.matrixWorld);
    U.uCamPos.value.copy(cam.position); U.uLogF.value = Math.log2(cam.far + 1);
    U.uPix.value = 2 * Math.tan(cam.fov * Math.PI / 360) / Math.max(1, this.rt.height);
    renderer.setRenderTarget(this.rt); this.q1.render(renderer);
    this.comp.uniforms.tScene.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer); this.q2.render(renderer);
  }
}

// CPU twin of the cumulus density (no detail) – transmittance along a ray, for sun-glare occlusion
function heightLoAt(x, z) {
  const w = ctx.world, H = HEIGHT_LO; if (!H.data) return 0;
  const fx = Math.max(0, Math.min(H.W - 1.001, ((x / w.WM) + 0.5) * H.W - 0.5)), fz = Math.max(0, Math.min(H.H - 1.001, ((z / w.DM) + 0.5) * H.H - 0.5));
  const i = fx | 0, j = fz | 0, a = fx - i, b = fz - j, d = H.data, k = j * H.W + i;
  return ((d[k] * (1 - a) + d[k + 1] * a) * (1 - b) + (d[k + H.W] * (1 - a) + d[k + H.W + 1] * a) * b) / 255 * 3000 + 400;
}
const sstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const W4 = [0.5, 0.25, 0.15, 0.1];
const nfbm = (u, v) => W4.reduce((s, w, c) => s + w * noiseChan(u, v, c), 0);
function cloudField(x, z, time) {
  const C = ATM_UNIFORMS.atmCloud.value;
  let u = x / 16000 + time * 0.0008, v = z / 16000 + time * 0.0003;
  const wu = u * 0.5 + 0.13, wv = v * 0.5 + 0.71;
  u += (noiseChan(wu, wv, 0) - 0.5) * 0.07; v += (noiseChan(wu, wv, 1) - 0.5) * 0.07;
  const n = nfbm(u, v) * 0.6 + nfbm(u * 4.1 + 0.37, v * 4.1 + 0.71) * 0.4;
  const c = (n - 0.5) / 0.1 - (1.5 - 3 * C.x) + 0.8 * sstep(1300, 2400, heightLoAt(x, z));
  return sstep(0, 1.8, c);
}
// transmittance of the cumulus layer along a ray (sun-glare occlusion)
function cloudTransmittance(o, d, time) {
  const C = ATM_UNIFORMS.atmCloud.value, H = C.y + C.z * 0.3;
  if (C.x <= 0 || Math.abs(d.y) < 1e-4) return 1;
  const t = (H - o.y) / d.y;
  if (t <= 0 || t > 110000) return 1;
  const a = sstep(0, 0.55, cloudField(o.x + d.x * t, o.z + d.z * t, time)) * 0.96 * (1 - sstep(45000, 110000, t));
  return 1 - a;
}

// ------------------------------------------------------------------------------------------------ post-processing
const FlareShader = {
  uniforms: {
    tDiffuse: { value: null }, uSun: { value: new THREE.Vector2(0.5, 0.5) }, uVis: { value: 0 },
    uSunCol: { value: new THREE.Vector3(1, 1, 1) }, uAspect: { value: 1.6 },
    uGrade: { value: new THREE.Vector4(0.9, 1.08, 1.0, 0.35) },   // saturation, contrast, split-tone amount, vignette
    uNight: { value: 0 },
  },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
uniform sampler2D tDiffuse; uniform vec2 uSun; uniform float uVis, uAspect, uNight; uniform vec3 uSunCol; uniform vec4 uGrade;
varying vec2 vUv;
float disc(vec2 p, float r, float soft) { return 1.0 - smoothstep(r * (1.0 - soft), r, length(p)); }
void main() {
  vec3 col = texture2D(tDiffuse, vUv).rgb;
  vec2 asp = vec2(uAspect, 1.0);
  if (uVis > 0.002) {
    vec3 sc = uSunCol * uVis;
    vec2 d = (vUv - uSun) * asp; float r = length(d);
    float inView = 1.0 - smoothstep(0.35, 1.1, length((uSun - 0.5) * asp));
    // veiling glare (lifts the whole frame a little) + broad and tight glow
    col = col * (1.0 - 0.05 * inView * uVis) + sc * (0.008 * inView + 0.025 * exp(-r * 4.0) + 0.10 * exp(-r * 16.0));
    // starburst
    float a = atan(d.y, d.x);
    float rays = pow(abs(cos(a * 3.0 + 0.4)), 60.0) + 0.6 * pow(abs(cos(a * 5.0 + 1.3)), 90.0);
    col += sc * rays * 0.10 * exp(-r * 14.0) * smoothstep(0.0, 0.01, r);
    // subtle anamorphic streak
    col += sc * vec3(0.85, 0.9, 1.0) * exp(-abs(d.y) * 300.0) * exp(-abs(d.x) * 2.5) * 0.1;
    // ghosts along the axis through the screen centre
    vec2 ax = vec2(0.5) - uSun;
    vec3 g = vec3(0.0);
    g += vec3(0.55, 0.85, 0.6) * disc((vUv - (uSun + ax * 0.55)) * asp, 0.030, 0.6) * 0.10;
    g += vec3(0.9, 0.6, 0.35) * disc((vUv - (uSun + ax * 0.85)) * asp, 0.012, 0.4) * 0.22;
    g += vec3(0.55, 0.55, 0.95) * disc((vUv - (uSun + ax * 1.25)) * asp, 0.060, 0.8) * 0.06;
    g += vec3(0.95, 0.75, 0.45) * disc((vUv - (uSun + ax * 1.55)) * asp, 0.020, 0.5) * 0.14;
    g += vec3(0.5, 0.8, 0.9) * disc((vUv - (uSun + ax * 2.1)) * asp, 0.11, 0.9) * 0.05;
    g += vec3(0.9, 0.5, 0.6) * disc((vUv - (uSun - ax * 0.25)) * asp, 0.018, 0.5) * 0.10;
    // faint halo ring around the sun
    float ring = exp(-pow((r - 0.32) / 0.018, 2.0));
    g += vec3(0.8, 0.7, 1.0) * ring * 0.03;
    col += g * sc * inView;
  }
  // grade (linear HDR, before the ACES tone curve): saturation, contrast around mid-grey, cool shadows / warm highlights
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(l), col, uGrade.x), 0.0);
  col = 0.18 * pow(col / 0.18, vec3(uGrade.y));
  float hl = smoothstep(0.02, 0.5, l);
  col *= mix(vec3(1.0), mix(vec3(0.93, 0.99, 1.08), vec3(1.02, 1.0, 0.97), hl), uGrade.z);   // cool shadows, barely warmer highlights
  // vignette
  vec2 vq = (vUv - 0.5) * vec2(1.0, 0.85);
  col *= 1.0 - uGrade.w * smoothstep(0.15, 0.75, length(vq) * 1.15);
  gl_FragColor = vec4(col, 1.0);
}`,
};

let composer, bloom, flare, fxaa, clouds, pmrem, envScene, envRT = null, post = true;
let sunVisSm = 0, envT = 0;
const _v = new THREE.Vector3(), _o = new THREE.Vector3();

function setupPost() {
  const { renderer, scene, camera } = ctx;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = timeOfDay.exposure;
  const rt = new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType });
  rt.depthTexture = new THREE.DepthTexture(innerWidth, innerHeight);
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  clouds = new CloudPass();
  composer.addPass(clouds);
  bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.7, 0.5, 1.4);
  bloom.highPassUniforms.smoothWidth.value = 1.2;
  composer.addPass(bloom);
  flare = new ShaderPass(FlareShader);
  composer.addPass(flare);
  const out = new OutputPass();   // + dithering against 8-bit banding in the dark sky gradients
  out.material.fragmentShader = out.material.fragmentShader.replace(/}\s*$/,
    '\tgl_FragColor.rgb += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;\n}');
  composer.addPass(out);
  fxaa = new ShaderPass(FXAAShader);
  composer.addPass(fxaa);
  const resize = () => {
    const pr = renderer.getPixelRatio();
    composer.setPixelRatio(pr); composer.setSize(innerWidth, innerHeight);
    fxaa.material.uniforms.resolution.value.set(1 / (innerWidth * pr), 1 / (innerHeight * pr));
    flare.uniforms.uAspect.value = innerWidth / innerHeight;
  };
  resize();
  ctx.onResize.push(resize);
  ctx.render = () => post ? composer.render() : renderer.render(scene, camera);
}

function updateEnv() {
  if (!pmrem) {
    pmrem = new THREE.PMREMGenerator(ctx.renderer);
    envScene = new THREE.Scene();
    envScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), makeSkyMaterial(0, true)));
  }
  const rt = pmrem.fromScene(envScene, 0.02, 0.1, 200);
  ctx.scene.environment = rt.texture;
  envRT?.dispose(); envRT = rt;
}

// ---- sun glare visibility: terrain ray march (soft by angular clearance) × cloud transmittance
function sunVisibility() {
  const o = ctx.camera.position, d = SUN_DIR, hAt = ctx.world.heightAt;
  if (d.y < -0.03) return 0;
  let minAng = 1, t = 25;
  for (let i = 0; i < 80 && t < 70000; i++) {
    const y = o.y + d.y * t;
    minAng = Math.min(minAng, (y - hAt(o.x + d.x * t, o.z + d.z * t)) / t);
    if (y > 3200) break;
    t = t * 1.11 + 15;
  }
  minAng = Math.min(minAng, d.y + 0.004);   // the true horizon
  const R = 0.006, s = Math.max(0, Math.min(1, (minAng + R) / (2 * R)));
  return s * s * (3 - 2 * s) * cloudTransmittance(o, d, timeUniform.value);
}

// ------------------------------------------------------------------------------------------------ debug camera
let dbgCam = null;
if (Q.get('cam')) {
  const [lat, lon, alt, hdg = 90, pitch = 0] = Q.get('cam').split(',').map(Number);
  dbgCam = { lat, lon, alt, hdg, pitch };
}

// ------------------------------------------------------------------------------------------------ init / update
export async function init() {
  const { world, scene } = ctx;
  // terrain materials
  for (const m of world.chunks) {
    const mat = makeTerrainMaterial(ctx.orthoTex);
    m.material.dispose(); m.material = mat;
    terrainMats.set(`${m.userData.cx},${m.userData.cy}`, mat);
  }
  for (const c of world.terrain.children) if (!world.chunks.includes(c)) c.material = new THREE.MeshLambertMaterial({ color: 0x46523c });
  setTimeout(() => { try { buildWaterMask(); } catch (e) { console.warn('water mask', e); } }, 50);
  setTimeout(() => loadHires(), 200);

  if (Q.get('post') !== '0') setupPost(); else post = false;
  updateEnv(); consumeEnvDirty();

  ctx.input.onPress(code => {
    if (code === 'KeyT') ctx.showMsg(`🌅 ${cycleTimeOfDay()}`, 1.6);
  });
  if (Q.get('hud') === '0') {
    const st = document.createElement('style');
    st.textContent = '#hud,#labels,#stats,#mission,#msg,#minimap,#warn,#credits{display:none!important}';
    document.head.appendChild(st);
  }
}

export function update(dt, now) {
  const { camera, renderer } = ctx;
  timeUniform.value = now;
  if (dbgCam) {
    const p = ctx.world.ll2world(dbgCam.lat, dbgCam.lon);
    camera.position.set(p.x, dbgCam.alt, p.z);
    camera.rotation.set(dbgCam.pitch * DEG, -dbgCam.hdg * DEG, 0, 'YXZ');
    camera.updateMatrixWorld();
  }
  pumpHires(dt);
  // environment map after time-of-day changes (throttled)
  envT -= dt;
  if (envT <= 0 && consumeEnvDirty()) { updateEnv(); envT = 0.4; }
  ctx.scene.environmentIntensity = timeOfDay.envIntensity;
  if (!post) return;
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.clouds ?? q?.level ?? 'high';
  clouds.setScale(lvl === 'low' ? 0.5 : lvl === 'medium' ? 0.75 : 1);
  renderer.toneMappingExposure += (timeOfDay.exposure - renderer.toneMappingExposure) * Math.min(1, dt * 3);
  // sun glare
  const U = flare.uniforms;
  _o.copy(camera.position).addScaledVector(SUN_DIR, 1000).project(camera);
  camera.getWorldDirection(_v);
  const front = _v.dot(SUN_DIR) > 0.05;
  const target = front ? sunVisibility() : 0;
  sunVisSm += (target - sunVisSm) * Math.min(1, dt * 10);
  const onScr = Math.max(0, 1 - Math.max(0, Math.max(Math.abs(_o.x), Math.abs(_o.y)) - 1) * 2.5);
  U.uVis.value = sunVisSm * onScr * (front ? 1 : 0);
  U.uSun.value.set(_o.x * 0.5 + 0.5, _o.y * 0.5 + 0.5);
  U.uSunCol.value.set(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b);
  // grade: moodier at dusk / night, neutral-ish at midday
  const nf = timeOfDay.nightFactor;
  U.uGrade.value.set(1.0 - 0.05 * Math.min(1, nf * 2), 1.04 + 0.03 * Math.min(1, nf * 2), 0.35, 0.12 + 0.06 * Math.min(1, nf * 2));
}
