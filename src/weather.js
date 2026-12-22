// Weather presets (optional module, L4): Klar · Inversion (fog sea) · Föhn · Schneefall · Gewitter, combined with the time of day (T).
//  · atmosphere: blends sky.js WX (haze, overcast grey, sun / ambient, cumulus override, fog sea, overcast deck, snow line, flash)
//    and calls refreshAtmosphere() – every material that uses the shared atmosphere (terrain, buildings, trees, clouds, sky) follows
//  · Inversion: a dedicated fog-sea surface (large undulating plane, soft where it meets the slopes, lit from above, grey ceiling from
//    below) + height fog under its top through the shared atmosphere uniforms (atmFogSea): grey, dim, low visibility under it
//  · Föhn: deep blue, very clear air, stacked lenticular clouds over the Patscherkofel / Wipptal (+ one high over the Nordkette),
//    a Föhn wall along the main ridge to the south, strong gusty southerly wind (environment.js ENV.wx), warm dry grade
//  · Schneefall: fresh snow above ~1,300 m on flat-ish non-forest ground (terrain shader, atmWx), low overcast deck (fog inside it,
//    sun lost below it), snowflakes around the camera, cool grade
//  · Gewitter: dark deck, cumulonimbus tower + anvil over the Karwendel, rain streaks, lightning (bolt + HDR flash + thunder)
// Transitions blend everything over ~4 s. The choice is saved in localStorage (tiroljet_weather).
// API: ctx.weather { id, name, list [{id, name}], set(id, secs = 4), cycle(), grade {sat, tint}, fogTop, onChange [fn(id)] }
//      ctx.setWeather(id) · key . (Period) or F4 cycles · URL ?weather=klar|inversion|foehn|schnee|gewitter (not saved)
import { ctx, THREE } from './ctx.js';
import { save as store } from './save.js';
import { L } from './i18n.js';
import { ATMOS_GLSL, ATM_UNIFORMS, WX, refreshAtmosphere, SUN_DIR } from './sky.js';

const KEYS = ['Period', 'F4'];

// ---------------------------------------------------------------- presets (absolute targets; NEUTRAL = clear, sky.js unchanged)
const NEUTRAL = {
  betaMul: 1, scaleMul: 1, sunMul: 1, ambMul: 1, expMul: 1, envMul: 1, grey: 0, zenTint: [1, 1, 1],
  cloud: [0.3, 3000, 1700, 0.4, 0], cloudW: 0, cirrusMul: 1,   // cloud[4] = overcast sheet (0 = scattered cumulus)
  fogTop: 1080, fog: 0, fogLow: 1 / 1500, deckBase: 2000, deckTop: 2600, deckFog: 0, deckSun: 0, snowLine: 1300, snow: 0,
  // weather.js only
  sat: 1, tint: [1, 1, 1], snowfall: 0, rain: 0, lentic: 0, wall: 0, cb: 0, storm: 0,
  wValley: 1, wSynoptic: 1, wFoehn: 1, wGust: 1,
};
const P = (id, name, o) => ({ id, name, v: { ...NEUTRAL, ...o } });
export const WEATHERS = [
  P('klar', L('Clear', 'Klar'), {}),
  // winter high pressure: cold air pool in the Inn valley under a sharp inversion, sunny and clear above, old snow up high
  P('inversion', L('Inversion · sea of fog', 'Inversion · Nebelmeer'), {
    fog: 1, fogTop: 1080, betaMul: 0.75, cloud: [-0.4, 3000, 1700, 0.4, 0], cloudW: 1, cirrusMul: 0.5,
    snow: 0.85, snowLine: 1650, wValley: 0.25, wSynoptic: 0.6, wGust: 0.55, sat: 1.02,
  }),
  // south Föhn: dry, crystal clear air, deep blue sky, lenticulars, the Föhn wall on the main ridge, storm in the Wipptal
  P('foehn', 'Föhn', {
    betaMul: 0.6, scaleMul: 0.8, zenTint: [0.72, 0.9, 1.22], cloud: [-0.05, 3300, 1300, 0.3, 0], cloudW: 1, cirrusMul: 0.35,
    lentic: 1, wall: 1, wValley: 0.15, wSynoptic: 0.5, wFoehn: 3.2, wGust: 1.6, sat: 1.1, tint: [1.05, 1.0, 0.93], expMul: 0.97,
  }),
  // north-west snowfall: low overcast deck, fresh snow down to ~1,300 m, flakes, flat cool light
  P('schnee', L('Snowfall', 'Schneefall'), {
    snow: 1, snowLine: 1300, grey: 0.88, sunMul: 0.9, ambMul: 1.05, deckSun: 0.86, deckBase: 1850, deckTop: 2650, deckFog: 1,
    cloud: [1.2, 1850, 1500, 0.9, 1], cloudW: 1, cirrusMul: 0, betaMul: 5, scaleMul: 1.4, expMul: 1.4, envMul: 0.8,
    snowfall: 1, wValley: 0.6, wSynoptic: 1.2, wGust: 1.2, sat: 0.8, tint: [0.95, 0.99, 1.07],
  }),
  // summer thunderstorm: dark deck, cumulonimbus over the Karwendel, rain, lightning
  P('gewitter', L('Thunderstorm', 'Gewitter'), {
    grey: 0.6, sunMul: 0.55, ambMul: 0.8, deckBase: 2600,
    cloud: [0.5, 2500, 1900, 1.9, 1], cloudW: 1, cirrusMul: 0.2, betaMul: 2.6, scaleMul: 1.3, expMul: 1.2, envMul: 0.7,
    rain: 1, cb: 1, storm: 1, wSynoptic: 1.5, wGust: 1.8, sat: 0.85, tint: [0.95, 1.0, 1.05], snowLine: 2900, snow: 0.4,
  }),
];

// ---------------------------------------------------------------- state + blending
const cur = JSON.parse(JSON.stringify(NEUTRAL));
let from = null, to = WEATHERS[0], blend = 1, secsT = 4, envT = 0, flash = 0;
const grade = { sat: 1, tint: [1, 1, 1] };
const listeners = [];
const find = id => {
  const k = String(id ?? '').toLowerCase().replace(/ö/g, 'oe').replace(/[\s_-]/g, '');
  return WEATHERS.find(w => w.id === k) || WEATHERS.find(w => k && (w.id.startsWith(k) || w.name.toLowerCase().replace(/ö/g, 'oe').startsWith(k)));
};
function lerpInto(o, a, b, t) {
  for (const k in b) {
    if (Array.isArray(b[k])) o[k] = b[k].map((v, i) => a[k][i] + (v - a[k][i]) * t);
    else o[k] = a[k] + (b[k] - a[k]) * t;
  }
}
export function setWeather(id, secs = 4, save = true) {
  const w = typeof id === 'object' ? id : find(id);
  if (!w) return null;
  from = JSON.parse(JSON.stringify(cur)); to = w; secsT = secs; blend = secs > 0 ? 0 : 1;
  if (secs <= 0) { applyBlend(1); refreshAtmosphere(true); }
  api.id = w.id; api.name = w.name;
  if (save) store.set('settings.weather', w.id);
  for (const fn of listeners) try { fn(w.id); } catch (e) { console.warn(e); }
  return w.name;
}
const cycle = () => setWeather(WEATHERS[(WEATHERS.indexOf(to) + 1) % WEATHERS.length]);

const api = {
  id: 'klar', name: WEATHERS[0].name, list: WEATHERS.map(w => ({ id: w.id, name: w.name })),
  set: setWeather, cycle, grade, onChange: listeners,
  get fogTop() { return to.v.fogTop; },
  set fogTop(m) { for (const w of WEATHERS) if (w.v.fog > 0) w.v.fogTop = m; if (from) from.fogTop = m; cur.fogTop = m; },
  state: cur,
};
ctx.weather = api;
ctx.setWeather = id => setWeather(id);

function applyBlend(t) {
  lerpInto(cur, from || cur, to.v, t);
  for (const k in WX) if (k in cur) WX[k] = Array.isArray(cur[k]) ? cur[k].slice() : cur[k];
  // the fog sea rises out of the valley while it fades in
  WX.fogTop = cur.fogTop - (1 - cur.fog) * 260;
  grade.sat = cur.sat; grade.tint = cur.tint;
  const X = ctx.env?.ENV?.wx;
  if (X) { X.valley = cur.wValley; X.synoptic = cur.wSynoptic; X.foehn = cur.wFoehn; X.gust = cur.wGust; }
}

// ---------------------------------------------------------------- shared GLSL bits
const LOGV = `#include <common>
#include <logdepthbuf_pars_vertex>`;
const LOGF = `#include <common>
#include <logdepthbuf_pars_fragment>`;
const OUT = `#include <tonemapping_fragment>
  #include <colorspace_fragment>`;

// ---------------------------------------------------------------- inversion fog sea
// plane in xz, grid spacing growing with the distance from the map centre (~220 m in the middle, out to ±122 km)
function fogGeometry(n) {
  const g = new THREE.PlaneGeometry(2, 2, n, n);
  g.rotateX(-Math.PI / 2);
  const p = g.attributes.position, f = u => Math.sign(u) * (22000 * Math.abs(u) + 100000 * u ** 4);
  for (let i = 0; i < p.count; i++) p.setXYZ(i, f(p.getX(i)), 0, f(p.getZ(i)));
  g.computeBoundingSphere(); g.boundingSphere.radius = 2e5;
  return g;
}
const FOG_VS = /* glsl */`
uniform float uTop, uTime;
varying vec3 vW;
${LOGV}
${ATMOS_GLSL}
void main() {
  vec3 p = position;
  vec2 q = p.xz / 15000.0 + vec2(uTime * 0.0004, uTime * 0.00017);
  p.y = uTop + (textureLod(atmNoise, q, 0.0).r - 0.5) * 55.0 + (textureLod(atmNoise, p.xz / 5300.0 + 0.31, 0.0).g - 0.5) * 24.0;
  vW = p;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  #include <logdepthbuf_vertex>
}`;
const FOG_FS = /* glsl */`
uniform sampler2D uHts;
uniform float uTop, uTime, uAmt;
varying vec3 vW;
${LOGF}
${ATMOS_GLSL}
float fogN(vec2 q) { return dot(texture2D(atmNoise, q), vec4(0.5, 0.25, 0.15, 0.10)); }
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  vec2 tuv = vW.xz * atmShadowXf.xy + atmShadowXf.zw;
  float hT = (tuv.x > 0.0 && tuv.x < 1.0 && tuv.y > 0.0 && tuv.y < 1.0) ? texture2D(uHts, tuv).r : 560.0;
  // billows: two scales of drifting noise -> height n0 and a normal from finite differences
  vec2 q = vW.xz / 4200.0 + vec2(uTime * 0.0013, uTime * 0.0006);
  const float e = 0.006;
  float n0 = fogN(q);
  vec2 gr = vec2(0.0);
  if (dist < 32000.0) {   // far away the billows are sub-pixel: flat normal, two taps saved
    gr = vec2(fogN(q + vec2(e, 0.0)) - n0, fogN(q + vec2(0.0, e)) - n0) * 30.0 * (1.0 - smoothstep(20000.0, 32000.0, dist));
  }
  #ifdef FOG_HIGH
  float near = 1.0 - smoothstep(2000.0, 9000.0, dist);
  if (near > 0.0) {
    vec2 q2 = vW.xz / 900.0 + vec2(-uTime * 0.004, uTime * 0.003);
    float m0 = fogN(q2);
    gr += vec2(fogN(q2 + vec2(e, 0.0)) - m0, fogN(q2 + vec2(0.0, e)) - m0) * 20.0 * near;
    n0 += (m0 - 0.5) * 0.4 * near;
  }
  #endif
  vec3 nn = normalize(vec3(-gr.x, 1.0, -gr.y));
  float thick = vW.y - hT;
  float a = smoothstep(0.0, 1.0, (thick - 8.0) / 85.0 + (n0 - 0.5) * 1.3) * uAmt;
  if (a < 0.01) discard;
  vec3 col;
  float lumA = dot(atmAmbSky, vec3(0.2126, 0.7152, 0.0722)) + atmWx.z * 0.6;
  if (cameraPosition.y < vW.y - 1.0) {
    col = vec3(lumA * 0.6) * vec3(0.96, 1.0, 1.04) * (0.85 + 0.3 * n0);   // grey ceiling seen from below
    col = atmApply(col, cameraPosition, off);
  } else {
    float sunUp = smoothstep(-0.035, 0.03, atmSun.y);
    float sv = atmSunVis(vec3(vW.x, max(vW.y, uTop) + 40.0, vW.z));
    float ndl = dot(nn, atmSun);
    float lam = clamp((ndl + 0.4) / 1.4, 0.0, 1.0);
    vec3 amb = atmAmbSky * 0.7 + atmZenith * 0.25 + atmHorSun * 0.05;
    col = amb * (0.72 + 0.28 * nn.y) * (0.9 + 0.2 * n0);
    col += atmSunCol * (sunUp * sv * (lam * 0.9 + 0.3 * atmHG(dot(rd, atmSun), 0.6)));
    // aerial perspective measured to just above the nominal top (the layer itself is the surface)
    col = atmApply(col, cameraPosition, vec3(off.x, max(vW.y, uTop + 1.0) - cameraPosition.y, off.z));
  }
  gl_FragColor = vec4(col, a);
  ${OUT}
}`;
let fogMesh = null, htsTex = null;
function heightTexture() {
  const w = ctx.world, toHalf = THREE.DataUtils.toHalfFloat, d = new Uint16Array(w.W * w.H);
  for (let k = 0; k < d.length; k++) d[k] = toHalf(w.hts[k]);
  const t = new THREE.DataTexture(d, w.W, w.H, THREE.RedFormat, THREE.HalfFloatType);
  t.magFilter = t.minFilter = THREE.LinearFilter; t.generateMipmaps = false; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  t.onUpdate = () => { t.image.data = null; };   // static: no CPU copy once uploaded (17 MB on the Innsbruck -> Munich map)
  return t;
}
function makeFog() {
  ctx.perf?.holdDynRes?.(1);
  htsTex = htsTex || heightTexture();
  const lvl = ctx.quality?.level, low = lvl === 'low';   // fine near-billow octave only on high (3 extra taps over most of the screen)
  const mat = new THREE.ShaderMaterial({
    defines: { ATM_U: '', ...(lvl === 'high' ? { FOG_HIGH: '' } : {}) },
    uniforms: { ...ATM_UNIFORMS, uHts: { value: htsTex }, uTop: { value: 1080 }, uTime: timeU, uAmt: { value: 0 } },
    vertexShader: FOG_VS, fragmentShader: FOG_FS, transparent: true, depthWrite: true, side: THREE.DoubleSide, fog: false,
  });
  fogMesh = new THREE.Mesh(fogGeometry(low ? 128 : 220), mat);
  fogMesh.frustumCulled = false; fogMesh.renderOrder = 2; fogMesh.name = 'fogSea';
  ctx.scene.add(fogMesh);
}

// ---------------------------------------------------------------- cloud bodies (lenticulars, Föhn wall, cumulonimbus)
// one ellipsoid / plane per mesh, soft silhouettes, wrap-lit by the sun with a silver lining, aerial perspective
const BODY_VS = /* glsl */`
uniform float uTime, uBump, uDisp;
varying vec3 vW, vN, vL, vCamL, vS;
${LOGV}
${ATMOS_GLSL}
void main() {
  vec3 p = position, n = normal;
  #ifdef LENS
  float r2 = clamp(dot(p.xz, p.xz), 0.0, 1.0);          // lens: thin pointed rim instead of a round ellipsoid edge
  p.y = sign(p.y) * pow(1.0 - r2, 0.85);
  n = normalize(vec3(n.x, n.y * 2.2, n.z));
  #endif
  #ifdef BUMPY
  vec3 sp = p * 1.7 + vec3(uBump);
  float h = textureLod(atmNoise, sp.xz * 0.35 + sp.y * 0.21, 0.0).b * 0.6 + textureLod(atmNoise, sp.xy * 0.5 + 0.3, 0.0).g * 0.4;
  p += normal * (h - 0.5) * uDisp;
  #endif
  vL = p;
  vCamL = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;   // camera in the unit-sphere space of this body
  vS = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
  vec4 w = modelMatrix * vec4(p, 1.0); vW = w.xyz;
  vec3 s2 = vec3(dot(modelMatrix[0].xyz, modelMatrix[0].xyz), dot(modelMatrix[1].xyz, modelMatrix[1].xyz), dot(modelMatrix[2].xyz, modelMatrix[2].xyz));
  vN = normalize(mat3(modelMatrix) * (n / s2));          // inverse-transpose for a scaled, unrotated-or-rotated ellipsoid
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
const BODY_FS = /* glsl */`
uniform float uOpacity, uTime, uFlash, uDark, uSeed, uExt, uRim, uDisp;
varying vec3 vW, vN, vL, vCamL, vS;
${LOGF}
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  vec3 n = normalize(vN);
  float facing = abs(dot(n, rd));
  float nz = texture2D(atmNoise, vW.xz / 3500.0 + vec2(uSeed, uTime * 0.0012)).g;
  float nf = texture2D(atmNoise, vW.xz / 900.0 + vW.y / 1700.0 + uSeed).b;
  // opacity from the path length through the body: chord of the ray through the unit sphere (local space) -> world metres
  vec3 lr = normalize(vL - vCamL);
  float b = dot(vCamL, lr), c = dot(vCamL, vCamL) - 1.0, h = max(b * b - c, 0.0);
  float path = 2.0 * sqrt(h) * length(vS * lr);
  float a = 1.0 - exp(-path / uExt);
  #ifdef LENS
  float r2 = dot(vL.xz, vL.xz);                        // ragged outline + thin, fraying rim
  a *= 1.0 - smoothstep(0.45 - 0.35 * nf, 1.0, r2 + (nz - 0.5) * 0.4);
  float band = 0.96 + 0.04 * sin(vL.y * 7.0 + nf * 3.0);   // faint laminar striations
  #else
  if (uDisp > 0.0) a *= smoothstep(0.15, 0.4, nf * 0.5 + facing * 0.6);                       // tower: lumpy silhouette
  else a *= 1.0 - smoothstep(0.72 - 0.15 * nf, 1.05, dot(vL.xz, vL.xz) * uRim + (nz - 0.5) * 0.25);   // anvil: frayed rim
  float band = 0.75 + 0.5 * nf;                         // cauliflower lumps
  #endif
  #ifdef BUMPY
  // cauliflower: bump the normal with world-space noise (two scales); the anvil (uDisp = 0) stays smooth
  float bumpK = step(0.001, uDisp);
  vec4 b1 = texture2D(atmNoise, vW.xz / 2300.0 + vW.y / 1900.0 + uSeed), b2 = texture2D(atmNoise, vW.zx / 700.0 - vW.y / 800.0 + uSeed);
  n = normalize(n + ((b1.rgb - 0.5) * 1.6 + (b2.gba - 0.5) * 0.9) * bumpK);
  float lam = clamp((dot(n, atmSun) + 0.2) / 1.2, 0.0, 1.0);
  #else
  float lam = clamp((dot(n, atmSun) + 0.45) / 1.45, 0.0, 1.0);
  #endif
  float sunUp = smoothstep(-0.05, 0.04, atmSun.y);
  float under = smoothstep(0.2, -0.7, n.y);
  float sv = smoothstep(-30.0, 30.0, vW.y - texture2D(atmShadowTex, vW.xz * atmShadowXf.xy + atmShadowXf.zw).r);
  vec3 amb = (atmAmbSky * 1.15 + atmZenith * 0.5) * (1.0 - uDark * under) * mix(1.0, 0.55, uDark * smoothstep(0.6, -0.4, vL.y));
  vec3 col = amb * band + atmSunCol * sunUp * sv * (lam * 1.25 * band + 1.3 * atmHG(dot(rd, atmSun), 0.65) * (1.0 - 0.7 * facing));
  #ifdef BUMPY
  col *= 0.6 - 0.15 * uDark * smoothstep(0.5, -0.8, vL.y);   // storm cloud: darker, darkest low down
  #endif
  col += vec3(0.75, 0.8, 1.0) * uFlash * (0.6 + 0.8 * nf) * (1.0 - 0.6 * facing);   // lightning inside the cloud
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, a * uOpacity);
  ${OUT}
}`;
function bodyMaterial(defs, extra = {}) {
  return new THREE.ShaderMaterial({
    defines: { ATM_U: '', ...defs },
    uniforms: { ...ATM_UNIFORMS, uOpacity: { value: 0 }, uTime: timeU, uFlash: { value: 0 }, uDark: { value: 0 }, uExt: { value: 250 }, uRim: { value: 0 }, uDisp: { value: 0.4 }, uSeed: { value: Math.random() }, uBump: { value: 0 }, ...extra },
    vertexShader: BODY_VS, fragmentShader: BODY_FS, transparent: true, depthWrite: false, fog: false,
  });
}

// Föhn wall: two vertical curtains along the main Alpine ridge south of the map, lumpy top, streamers below
const WALL_VS = /* glsl */`
uniform float uTime, uBase, uH, uSeed;
varying vec3 vW; varying vec2 vUv2;
${LOGV}
${ATMOS_GLSL}
void main() {
  vec3 p = position;   // x along the ridge (m), y 0..1
  float top = 0.62 + 0.38 * textureLod(atmNoise, vec2(p.x / 60000.0 + uSeed, 0.3), 0.0).r + 0.22 * (textureLod(atmNoise, vec2(p.x / 9000.0, uSeed), 0.0).g - 0.5);
  vUv2 = vec2(p.x, p.y);
  p.y = uBase + p.y * uH * top;
  p.z += -1800.0 * position.y * position.y;   // the top leans over the lee side (towards the viewer in the north)
  vec4 w = modelMatrix * vec4(p, 1.0); vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
const WALL_FS = /* glsl */`
uniform float uOpacity, uTime, uSeed;
varying vec3 vW; varying vec2 vUv2;
${LOGF}
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  float y = vUv2.y, x = vUv2.x;
  float lump = dot(texture2D(atmNoise, vec2(x / 5200.0 + uSeed, y * 0.7 - uTime * 0.002)), vec4(0.5, 0.25, 0.15, 0.1));
  float streak = texture2D(atmNoise, vec2(x / 700.0 + uSeed, y * 0.12 + uTime * 0.004)).g;   // falling, evaporating streamers
  float a = smoothstep(1.0, 0.88, y + (lump - 0.5) * 0.55) * smoothstep(0.0, 0.3, y + (streak - 0.5) * 0.45 - 0.04);
  a *= smoothstep(52000.0, 38000.0, abs(x));
  vec3 n = normalize(vec3((lump - 0.5) * 0.8, 0.45 + 0.5 * y, -1.0));
  float sunUp = smoothstep(-0.05, 0.04, atmSun.y);
  float lam = clamp((dot(n, atmSun) + 0.5) / 1.5, 0.0, 1.0);
  vec3 col = (atmAmbSky * 1.1 + atmZenith * 0.45) * (0.65 + 0.45 * lump) * (0.75 + 0.25 * y);
  col += atmSunCol * sunUp * (lam * 0.7 + 1.4 * atmHG(dot(rd, atmSun), 0.6)) * (0.6 + 0.4 * lump);
  // the foot of the wall disappears in the precipitation haze on the ridge (also hides the flat ground beyond the map)
  float foot = 1.0 - smoothstep(0.0, 0.28, y);
  col = mix(col, (atmAmbSky * 1.1 + atmZenith * 0.45) * 0.85 + atmSunCol * sunUp * 0.25, foot * 0.7);
  a = max(a, foot) * smoothstep(52000.0, 38000.0, abs(x));
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, a * uOpacity);
  ${OUT}
}`;

let lensGroup = null, wallGroup = null, cbGroup = null;
const lensMats = [], cbMats = [], wallMats = [];
function makeFoehnClouds() {
  const ll = ctx.world.ll2world, sphere = new THREE.SphereGeometry(1, 48, 20);
  lensGroup = new THREE.Group(); lensGroup.name = 'lenticulars';
  // [lat, lon, base altitude, length (E-W), width (N-S), thickness, plates]
  const SPOTS = [
    [47.205, 11.47, 3900, 4200, 1900, 300, 3],    // over the Patscherkofel
    [47.150, 11.43, 4500, 5600, 2400, 330, 4],    // over the Wipptal
    [47.175, 11.30, 4200, 3600, 1500, 260, 2],    // over the Serles / Stubai side
    [47.330, 11.40, 5600, 7000, 2600, 260, 2],    // lee wave high over the Nordkette
  ];
  SPOTS.forEach(([lat, lon, alt, L, Wd, T, plates], si) => {
    const p = ll(lat, lon);
    for (let k = 0; k < plates; k++) {
      const m = bodyMaterial({ LENS: '' }); m.uniforms.uSeed.value = si * 0.37 + k * 0.11; m.uniforms.uDark.value = 0.45; m.uniforms.uExt.value = 160; lensMats.push(m);
      const mesh = new THREE.Mesh(sphere, m), sh = 1 - k * 0.16;
      mesh.position.set(p.x + (k - plates / 2) * 200, alt + k * T * 1.15, p.z + k * 90);
      mesh.scale.set(L * sh * 0.7, T * 0.6, Wd * sh * 0.7); mesh.rotation.y = 0.12 * (si - 1.5);
      mesh.frustumCulled = false; mesh.renderOrder = 3;
      lensGroup.add(mesh);
    }
  });
  wallGroup = new THREE.Group(); wallGroup.name = 'foehnWall';
  [[47.150, 700, 4300, 0.1], [47.090, 1000, 4600, 0.55]].forEach(([lat, base, H, seed]) => {
    const g = new THREE.PlaneGeometry(110000, 1, 220, 16); g.translate(0, 0.5, 0);
    const m = new THREE.ShaderMaterial({
      defines: { ATM_U: '' }, vertexShader: WALL_VS, fragmentShader: WALL_FS, transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide,
      uniforms: { ...ATM_UNIFORMS, uOpacity: { value: 0 }, uTime: timeU, uBase: { value: base }, uH: { value: H }, uSeed: { value: seed } },
    });
    wallMats.push(m);
    const mesh = new THREE.Mesh(g, m), p = ll(lat, 11.45);
    mesh.position.set(p.x, 0, p.z); mesh.frustumCulled = false; mesh.renderOrder = 1;
    wallGroup.add(mesh);
  });
  ctx.scene.add(lensGroup, wallGroup);
}

// cumulonimbus over the Karwendel: cauliflower tower of bumpy blobs + a wide anvil drifting east
let cbCentre = new THREE.Vector3();
function makeCb() {
  const ll = ctx.world.ll2world, p = ll(47.43, 11.43), geo = new THREE.IcosahedronGeometry(1, 4);
  cbCentre.set(p.x, 2300, p.z);
  cbGroup = new THREE.Group(); cbGroup.name = 'cumulonimbus';
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const blobs = [];
  const NT = 34;
  for (let i = 0; i < NT; i++) {   // tower: radius shrinking with height, slight shear to the east, wide dark base
    const h = i / (NT - 1), r = 2300 * (1 - 0.5 * h) * (0.6 + 0.6 * rnd());
    const ang = rnd() * 6.283, off = (1.15 - h) * 2600 * Math.sqrt(rnd());
    blobs.push([p.x + Math.cos(ang) * off + h * 1800, 3000 + h * 6200 + rnd() * 400, p.z + Math.sin(ang) * off, r, r * 0.8, r]);
  }
  blobs.push([p.x + 4500, 10200, p.z - 1500, 9500, 1300, 6500]);   // anvil, spreading downwind (east) and away
  blobs.forEach(([x, y, z, sx, sy, sz], i) => {
    const anvil = i >= NT;
    const m = bodyMaterial({ BUMPY: '' }, {}); m.uniforms.uDark.value = anvil ? 0.45 : 0.85; m.uniforms.uExt.value = 500; m.uniforms.uRim.value = anvil ? 1 : 0; m.uniforms.uDisp.value = anvil ? 0 : 0.35; m.uniforms.uSeed.value = i * 0.173; m.uniforms.uBump.value = i * 1.37;
    cbMats.push(m);
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z); mesh.scale.set(sx, sy, sz); mesh.frustumCulled = false; mesh.renderOrder = -5.5;   // before the cumulus composite (-5): the storm deck lies in front
    cbGroup.add(mesh);
  });
  ctx.scene.add(cbGroup);
}

// ---------------------------------------------------------------- precipitation (snow / rain) around the camera
const PRECIP_VS = /* glsl */`
attribute float aRnd;
uniform vec3 uCam, uWind;
uniform float uTime, uBox, uFall, uSize, uRain;
varying float vA, vRnd;
${LOGV}
void main() {
  vec3 p = position * uBox;
  float t = uTime * (0.8 + 0.4 * aRnd);
  p.y -= t * uFall;
  p.xz += uWind.xz * t;
  if (uRain < 0.5) p.xz += vec2(sin(t * 1.3 + aRnd * 40.0), cos(t * 1.1 + aRnd * 27.0)) * 0.6;   // flakes sway
  p = mod(p - uCam, uBox) - 0.5 * uBox + uCam;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  float d = -mv.z;
  vA = (1.0 - smoothstep(uBox * 0.3, uBox * 0.5, length(p - uCam))) * smoothstep(0.3, 2.5, d);
  vRnd = aRnd;
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(uSize * projectionMatrix[1][1] * 400.0 / max(d, 0.5), 1.0, uRain > 0.5 ? 64.0 : 9.0);
  #include <logdepthbuf_vertex>
}`;
const PRECIP_FS = /* glsl */`
uniform vec3 uCol; uniform float uAmt, uRain;
varying float vA, vRnd;
${LOGF}
void main() {
  #include <logdepthbuf_fragment>
  vec2 c = gl_PointCoord - 0.5;
  float m = uRain > 0.5 ? (1.0 - smoothstep(0.02, 0.1, abs(c.x + c.y * 0.12))) * (1.0 - smoothstep(0.2, 0.5, abs(c.y)))
                        : 1.0 - smoothstep(0.15, 0.5, length(c));
  float a = m * vA * uAmt * (uRain > 0.5 ? 0.55 : 0.85);
  if (a < 0.01) discard;
  gl_FragColor = vec4(uCol * (0.85 + 0.3 * vRnd), a);
  ${OUT}
}`;
let precip = null;
function makePrecip() {
  const q = ctx.quality || {}, N = Math.round(6000 * (q.particles ?? 0.7));
  const g = new THREE.BufferGeometry(), pos = new Float32Array(N * 3), rnd = new Float32Array(N);
  for (let i = 0; i < N; i++) { pos[3 * i] = Math.random(); pos[3 * i + 1] = Math.random(); pos[3 * i + 2] = Math.random(); rnd[i] = Math.random(); }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aRnd', new THREE.BufferAttribute(rnd, 1));
  const m = new THREE.ShaderMaterial({
    vertexShader: PRECIP_VS, fragmentShader: PRECIP_FS, transparent: true, depthWrite: false, fog: false,
    uniforms: { uCam: { value: new THREE.Vector3() }, uWind: { value: new THREE.Vector3() }, uTime: { value: 0 }, uBox: { value: 90 },
      uFall: { value: 1.2 }, uSize: { value: 0.05 }, uRain: { value: 0 }, uCol: { value: new THREE.Vector3(1, 1, 1) }, uAmt: { value: 0 } },
  });
  precip = new THREE.Points(g, m); precip.frustumCulled = false; precip.renderOrder = 5; precip.name = 'precip';
  ctx.scene.add(precip);
}

// ---------------------------------------------------------------- lightning
let bolt = null, boltT = 0, nextStrike = 4, flashSeq = [];
function makeBolt() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
  bolt = new THREE.Line(g, new THREE.LineBasicMaterial({ color: new THREE.Color(9, 9, 12), transparent: true, fog: false, depthWrite: false }));
  bolt.frustumCulled = false; bolt.visible = false; bolt.renderOrder = 6;
  ctx.scene.add(bolt);
}
function strike() {
  const cg = Math.random() < 0.55;   // cloud-to-ground (else an intra-cloud flash only)
  const x = cbCentre.x + (Math.random() - 0.3) * 7000, z = cbCentre.z + (Math.random() - 0.5) * 5000;
  if (cg && bolt) {
    const a = bolt.geometry.attributes.position, gy = ctx.world.heightAt(x, z), top = 3000;
    let px = x, pz = z;
    for (let i = 0; i < 64; i++) {
      const f = i / 63;
      px += (Math.random() - 0.5) * 260; pz += (Math.random() - 0.5) * 260;
      a.setXYZ(i, px, top + (gy - top) * f, pz);
    }
    a.needsUpdate = true; bolt.visible = true; boltT = 0.22;
  }
  flashSeq = [[0, cg ? 1 : 0.55], [0.06, 0.15], [0.11, cg ? 0.8 : 0.4], [0.2, 0]];
  flashSeq.t = 0;
  const cam = ctx.camera.position, d = Math.hypot(x - cam.x, z - cam.z);
  if (ctx.audio?.at && d < 40000) {   // thunder: rolls in d / 343 s later (audio.js caps the delay / range itself)
    const k = Math.min(1, 15000 / Math.max(d, 1)), pos = new THREE.Vector3(cam.x + (x - cam.x) * k, 2500, cam.z + (z - cam.z) * k);
    try { ctx.audio.at(pos, 'bomb', 1.4 * Math.max(0.3, 1 - d / 40000)); } catch (e) {}
  }
}
function updateLightning(dt, active) {
  if (bolt && boltT > 0) { boltT -= dt; bolt.material.opacity = Math.max(0, boltT / 0.22); if (boltT <= 0) bolt.visible = false; }
  if (active > 0.6 && (nextStrike -= dt) <= 0) { strike(); nextStrike = 3 + Math.random() * 9; }
  let f = 0;
  if (flashSeq.length) {
    flashSeq.t += dt;
    const s = flashSeq; let i = 0; while (i < s.length - 1 && s.t > s[i + 1][0]) i++;
    if (i >= s.length - 1) flashSeq = [];
    else { const [t0, v0] = s[i], [t1, v1] = s[i + 1]; f = v0 + (v1 - v0) * (s.t - t0) / (t1 - t0); }
  }
  flash = f * active;
}

// ---------------------------------------------------------------- module API
const timeU = { value: 0 };
export async function init() {
  const qs = new URLSearchParams(location.search).get('weather');
  const saved = store.get('settings.weather', null);
  const start = find(qs) || find(saved) || WEATHERS[0];
  setWeather(start, 0, false);
  // build every weather's meshes now (hidden until needed): main.js precompiles their programs behind the menu, so switching
  // the weather in flight never links a shader or builds geometry (it used to cost 100-300 ms frames)
  if (!fogMesh) makeFog();
  if (!lensGroup) makeFoehnClouds();
  if (!cbGroup) { makeCb(); makeBolt(); }
  if (!precip) makePrecip();
  fogMesh.visible = lensGroup.visible = wallGroup.visible = cbGroup.visible = precip.visible = false;
  ctx.input.onPress(code => {
    if (!KEYS.includes(code)) return;
    const name = cycle();
    ctx.showMsg(`<span style="font-size:22px">${L('Weather', 'Wetter')}: ${name}</span>`, 1.8);
  });
  ctx.statHooks?.push(() => to.id === 'klar' ? '' : `<span class="k">WX</span>${to.name}`);
}

let lastFlash = 0;
export function update(dt, now) {
  timeU.value = now;
  const settling = blend < 1;
  if (settling) {
    blend = Math.min(1, blend + dt / secsT);
    applyBlend(blend * blend * (3 - 2 * blend));
  }
  const c = cur, active = WEATHERS.indexOf(to) !== 0 || settling;
  // lazily build what the current weather needs
  if (c.fog > 0.001 && !fogMesh) makeFog();
  if ((c.lentic > 0.001 || c.wall > 0.001) && !lensGroup) makeFoehnClouds();
  if (c.cb > 0.001 && !cbGroup) { makeCb(); makeBolt(); }
  if ((c.snowfall > 0.001 || c.rain > 0.001) && !precip) makePrecip();

  updateLightning(dt, c.storm);
  WX.flash = flash;
  if (settling || flash > 0 || lastFlash > 0) {
    let env = false;   // the PMREM sky env map: rebuilt throttled during a transition and once at its end
    if (settling && ((envT -= dt) <= 0 || blend >= 1)) { envT = 0.4; env = true; }
    refreshAtmosphere(env);
  }
  lastFlash = flash;
  if (!active && !fogMesh && !lensGroup && !cbGroup && !precip) return;

  const cam = ctx.camera.position;
  if (fogMesh) {
    fogMesh.visible = c.fog > 0.003;
    const U = fogMesh.material.uniforms; U.uTop.value = WX.fogTop; U.uAmt.value = Math.min(1, c.fog * 1.2);
  }
  if (lensGroup) {
    lensGroup.visible = c.lentic > 0.003; wallGroup.visible = c.wall > 0.003;
    if (lensGroup.visible) for (const m of lensMats) m.uniforms.uOpacity.value = c.lentic * 0.95;
    if (wallGroup.visible) for (const m of wallMats) m.uniforms.uOpacity.value = c.wall * 0.97;
  }
  if (cbGroup) {
    cbGroup.visible = c.cb > 0.003;
    if (cbGroup.visible) for (const m of cbMats) { m.uniforms.uOpacity.value = c.cb; m.uniforms.uFlash.value = flash * 3; }
  }
  if (precip) {
    const amt = Math.max(c.snowfall, c.rain), rain = c.rain > c.snowfall;
    // only below the cloud deck (and not far above the ground)
    const ceil = WX.deckBase + 150, below = 1 - Math.min(1, Math.max(0, (cam.y - ceil) / 300));
    const U = precip.material.uniforms, a = amt * below;
    precip.visible = a > 0.01;
    if (precip.visible) {
      U.uAmt.value = a; U.uRain.value = rain ? 1 : 0; U.uCam.value.copy(cam); U.uTime.value = now;
      U.uFall.value = rain ? 8 : 1.3; U.uSize.value = (rain ? 0.3 : 0.06) * (ctx.perf?.renderScale ?? 1); U.uBox.value = rain ? 70 : 90;
      const w = ctx.wind; if (w) U.uWind.value.set(w.x, 0, w.z); else U.uWind.value.set(0, 0, 0);
      const A = ATM_UNIFORMS.atmAmbSky.value, l = (A.x * 0.2126 + A.y * 0.7152 + A.z * 0.0722) * (rain ? 2.4 : 4.5) + flash;
      U.uCol.value.set(l, l, l * 1.03);
    }
  }
}
