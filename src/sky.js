// Sky dome, atmosphere (aerial perspective for every material), time of day, lights, terrain sun-shadow, clouds.
// The atmosphere model lives in ATMOS_GLSL and is driven by the shared uniforms in ATM_UNIFORMS. It is used by:
// the sky dome, the terrain shader (graphics.js), the clouds, and – through overridden THREE.ShaderChunk fog chunks plus
// a global onBeforeCompile hook – every material with fog:true (built-in or ShaderMaterial that #includes the fog chunks).
// All colours here are LINEAR, scene-referred (before tone mapping).
import { ctx, THREE, DEG } from './ctx.js';

// ---- public, live-updated sun state (mutated in place – never reassigned)
export const SUN_DIR = new THREE.Vector3(0, 1, 0);    // direction TOWARDS the sun (x east, y up, z south); may point below the horizon at dusk
export const SUN_COLOR = new THREE.Color(1, 1, 1);    // direct-sun colour × relative intensity (1 ≈ midday sun; ~0 when set)
export const FOG = new THREE.Color(0xc4d8ea);         // legacy export: current horizon haze colour (sRGB, used as scene.fog.color)

// ---- time-of-day presets (linear colours). `T` cycles them; the first one is the default.
// el/az: sun elevation / azimuth in degrees (azimuth from north, clockwise). The Inn valley runs WSW–ENE, so a sun at
// ~250° sets straight down the valley behind Innsbruck and the airport.
// Sky: zenith / horizon colours (sun side, anti-sun side) blended by air mass; mie = [HG strength, HG g, aureole, zenith glow];
// belt = belt of Venus above the earth's shadow. cloud = cumulus [coverage, base m, thickness m, darkness];
// cirrus = [coverage, height m]; hiSun = sunlight colour seen by high clouds (still lit after the ground sunset).
export const PRESETS = [
  { name: 'Dusk', el: 2.6, az: 251, sun: [1.0, 0.42, 0.14], sunI: 1.45, hiSun: [1.25, 0.6, 0.35],
    zenith: [0.026, 0.055, 0.125], horSun: [0.36, 0.17, 0.07], horAnti: [0.085, 0.10, 0.15], belt: [0.05, 0.028, 0.04],
    mie: [0.45, 0.78, 0.3, 0.4], beta: [3.4e-5, 3.8e-5, 4.5e-5], base: 560, scale: 820,
    ambSky: [0.19, 0.23, 0.33], ambGround: [0.055, 0.05, 0.045], light: [0.25, 1.6, 0.85, 0.5],
    alpen: [0.55, 0.20, 0.22], cloud: [0.40, 2900, 1900, 0.5], cirrus: [0.3, 8500], night: 0.4, exposure: 1.05, env: 0.8 },
  { name: 'Blue hour', el: -4.5, az: 262, sun: [1.0, 0.30, 0.10], sunI: 0.16, hiSun: [0.38, 0.11, 0.07],
    zenith: [0.010, 0.018, 0.046], horSun: [0.16, 0.06, 0.03], horAnti: [0.030, 0.036, 0.062], belt: [0.02, 0.012, 0.022],
    mie: [0.5, 0.7, 0.1, 0.3], beta: [3.2e-5, 3.6e-5, 4.4e-5], base: 560, scale: 850,
    ambSky: [0.052, 0.066, 0.11], ambGround: [0.016, 0.015, 0.016], light: [0.3, 0.0, 0.0, 1.0],
    alpen: [0, 0, 0], cloud: [0.45, 2900, 1800, 0.8], cirrus: [0.5, 8500], night: 0.85, exposure: 1.9, env: 0.7 },
  { name: 'Midday', el: 56, az: 172, sun: [1.0, 0.95, 0.88], sunI: 1.0, hiSun: [1.0, 0.97, 0.92],
    zenith: [0.06, 0.15, 0.42], horSun: [0.50, 0.60, 0.74], horAnti: [0.44, 0.54, 0.70], belt: [0, 0, 0],
    mie: [0.25, 0.75, 0.25, 0.25], beta: [2.0e-5, 2.6e-5, 3.6e-5], base: 520, scale: 1350,
    ambSky: [0.30, 0.36, 0.46], ambGround: [0.09, 0.085, 0.07], light: [0.6, 1.0, 0.0, 0.6],
    alpen: [0, 0, 0], cloud: [0.32, 3000, 1700, 0.35], cirrus: [0.35, 9000], night: 0.0, exposure: 0.95, env: 1.0 },
  { name: 'Golden hour', el: 9, az: 247, sun: [1.0, 0.64, 0.34], sunI: 1.35, hiSun: [1.3, 0.9, 0.6],
    zenith: [0.045, 0.095, 0.24], horSun: [0.70, 0.45, 0.25], horAnti: [0.28, 0.32, 0.42], belt: [0.02, 0.01, 0.015],
    mie: [0.45, 0.78, 0.3, 0.4], beta: [2.6e-5, 3.0e-5, 3.8e-5], base: 540, scale: 1000,
    ambSky: [0.20, 0.24, 0.33], ambGround: [0.07, 0.06, 0.045], light: [0.3, 1.45, 0.45, 0.5],
    alpen: [0.30, 0.12, 0.10], cloud: [0.40, 2950, 1800, 0.45], cirrus: [0.45, 8800], night: 0.06, exposure: 1.05, env: 1.0 },
];

// ---- shared atmosphere uniforms (the same objects are referenced by every material -> one update reaches all)
const v3 = () => ({ value: new THREE.Vector3() });
export const ATM_UNIFORMS = {
  atmSun: { value: SUN_DIR },
  atmSunCol: v3(), atmZenith: v3(), atmHorSun: v3(), atmHorAnti: v3(), atmBelt: v3(), atmBeta: v3(),
  atmAmbSky: v3(), atmAmbGround: v3(), atmAlpen: v3(), atmHiSun: v3(),
  atmMie: { value: new THREE.Vector4() },      // HG strength, HG g, aureole strength, zenith glow near the sun
  atmParams: { value: new THREE.Vector4() },   // haze base height, haze scale height, night factor, terrain-shadow strength
  atmLight: { value: new THREE.Vector4() },    // terrain: wrap, direct-sun gain, alpenglow gain, object shadow floor
  atmCloud: { value: new THREE.Vector4() },    // cumulus coverage, base height, thickness, darkness
  atmCirrus: { value: new THREE.Vector4() },   // cirrus coverage, height, time (s), unused
  atmShadowTex: { value: null }, atmShadowXf: { value: new THREE.Vector4() },
  atmNoise: { value: null }, atmHeightTex: { value: null },
};

const fv = a => `vec3(${a.map(x => (+x).toFixed(6)).join(',')})`;
const P0 = PRESETS[0], dir0 = sunDirFrom(P0.el, P0.az);
export const ATMOS_GLSL = /* glsl */`
#ifndef ATMOS_DEFINED
#define ATMOS_DEFINED
#ifdef ATM_U
uniform vec3 atmSun, atmSunCol, atmZenith, atmHorSun, atmHorAnti, atmBelt, atmBeta, atmAmbSky, atmAmbGround, atmAlpen, atmHiSun;
uniform vec4 atmMie, atmParams, atmLight, atmCloud, atmCirrus, atmShadowXf;
uniform sampler2D atmShadowTex, atmNoise, atmHeightTex;
#else
// fallback for materials that were compiled without the uniforms (default preset, static)
#define atmSun ${fv(dir0.toArray())}
#define atmSunCol ${fv(P0.sun.map(c => c * P0.sunI))}
#define atmZenith ${fv(P0.zenith)}
#define atmHorSun ${fv(P0.horSun)}
#define atmHorAnti ${fv(P0.horAnti)}
#define atmBelt ${fv(P0.belt)}
#define atmBeta ${fv(P0.beta)}
#define atmAmbSky ${fv(P0.ambSky)}
#define atmAmbGround ${fv(P0.ambGround)}
#define atmMie vec4(${P0.mie.map(x => x.toFixed(4)).join(',')})
#define atmParams vec4(${P0.base.toFixed(1)}, ${P0.scale.toFixed(1)}, ${P0.night.toFixed(3)}, 0.0)
#endif
float atmAz(vec3 rd) {   // 1 = towards the sun's azimuth, 0 = opposite
  float la = length(rd.xz), lb = length(atmSun.xz);
  return (la < 1e-4 || lb < 1e-4) ? 0.5 : 0.5 + 0.5 * dot(rd.xz, atmSun.xz) / (la * lb);
}
float atmHG(float mu, float g) { float g2 = g * g; return 0.0796 * (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5); }
// colour of the haze seen along rd (= sky colour at the horizon in that azimuth):
// Rayleigh phase (brighter towards and away from the sun) + Henyey-Greenstein Mie lobe in the reddened sunlight
vec3 atmHaze(vec3 rd) {
  float mu = dot(rd, atmSun), az = atmAz(rd), m = max(mu, 0.0);
  vec3 c = mix(atmHorAnti, atmHorSun, az * az * (3.0 - 2.0 * az)) * (0.8 + 0.2 * (1.0 + mu * mu));
  return c + atmSunCol * (atmMie.x * atmHG(mu, atmMie.y) + atmMie.z * pow(m, 64.0));
}
// sky radiance without clouds; disc = 1 draws the HDR sun disc (0 for reflections / env map)
vec3 atmSky(vec3 rd, float disc) {
  float y = rd.y, h = max(y, 0.0), mu = dot(rd, atmSun), m = max(mu, 0.0), az = atmAz(rd);
  // relative air mass along the view ray (Kasten-Young) -> optical thickness -> horizon brightening, no hard band
  float am = 1.0 / (h + 0.15 * pow(93.885 - degrees(acos(h)), -1.253));
  float hor = 1.0 - exp(-(am - 1.0) * 0.11);
  vec3 zen = atmZenith * (0.85 + 0.15 * (1.0 + mu * mu)) + atmSunCol * atmMie.w * 0.04 * atmHG(mu, 0.6);
  vec3 c = mix(zen, atmHaze(rd), hor);
  // belt of Venus over the earth's shadow, opposite the low sun
  float anti = pow(1.0 - az, 2.0);
  c += atmBelt * anti * exp(-pow((y - 0.10) / 0.08, 2.0));
  c *= 1.0 - 0.25 * anti * smoothstep(0.08, 0.0, y) * smoothstep(0.25, 0.0, atmSun.y);
  float above = smoothstep(-0.012, 0.004, y);
  c += atmSunCol * (pow(m, 1400.0) * 3.0 + pow(m, 180.0) * 0.4) * (0.35 + 0.65 * disc) * above;
  c += atmSunCol * 28.0 * disc * above * smoothstep(0.99993, 0.99996, mu);
  if (y < 0.0) c = mix(c, atmAmbGround * 1.2 + atmHaze(rd) * 0.75, smoothstep(0.0, -0.09, y));
  return c;
}
#ifdef ATM_U
float atmFbm(vec2 q) {
  vec4 w = vec4(0.5, 0.25, 0.15, 0.10);
  return dot(texture2D(atmNoise, q), w) * 0.72 + dot(texture2D(atmNoise, q * 3.17 + vec2(0.37, 0.71)), w) * 0.28;
}
// direct-sun visibility at world position p from the terrain shadow map (1 = lit)
float atmSunVis(vec3 p) {
  float S = texture2D(atmShadowTex, p.xz * atmShadowXf.xy + atmShadowXf.zw).r;
  return mix(1.0, smoothstep(-30.0, 30.0, p.y - S), atmParams.w);
}
// thin high cirrus / cirrostratus streaks seen from ro along rd: rgb + alpha
vec4 atmCirrusLayer(vec3 ro, vec3 rd) {
  float H = atmCirrus.y, cov = atmCirrus.x;
  if (cov <= 0.001 || rd.y <= 0.004 || ro.y > H) return vec4(0.0);
  float t = (H - ro.y) / rd.y;
  vec2 p = ro.xz + rd.xz * t;
  vec2 q = vec2(dot(p, vec2(0.83, 0.56)), dot(p, vec2(-0.56, 0.83))) / vec2(70000.0, 14000.0) + vec2(atmCirrus.z * 0.0006, 0.0);
  vec4 nt = texture2D(atmNoise, q), nt2 = texture2D(atmNoise, q * vec2(1.0, 2.6) + vec2(0.31, nt.r * 0.4));
  float n = dot(nt.rg, vec2(0.65, 0.35));                                               // low octaves only: no aliasing streaks
  float d = smoothstep(1.0 - cov, 1.0 - cov + 0.3, n) * (0.45 + 0.55 * smoothstep(0.3, 0.7, nt2.r));
  if (d <= 0.001) return vec4(0.0);
  float mu = dot(rd, atmSun), m = max(mu, 0.0);
  float lit = smoothstep(-0.14, -0.02, atmSun.y);                                     // high clouds keep the sun longer
  vec3 col = atmZenith * 2.5 + atmAmbSky * 0.6 + atmHiSun * lit * (0.22 + 0.6 * atmHG(mu, 0.7) + 0.35 * pow(m, 3.0));
  float fog = 1.0 - exp(-t / 90000.0);
  col = mix(col, atmHaze(rd), fog);
  return vec4(col, d * 0.5 * (1.0 - fog * 0.7) * smoothstep(0.0, 0.06, rd.y));
}
#endif
// aerial perspective: height-dependent exponential haze integrated along the ray from camPos to camPos + off
vec3 atmApply(vec3 col, vec3 camPos, vec3 off) {
  float dist = length(off);
  vec3 rd = off / max(dist, 1e-3);
  float h0 = max(camPos.y - atmParams.x, -300.0), h1 = max(camPos.y + off.y - atmParams.x, -300.0);
  float a = exp(-h0 / atmParams.y), dh = h1 - h0;
  float dens = abs(dh) < 1.0 ? a : atmParams.y * (a - exp(-h1 / atmParams.y)) / dh;   // mean density along the ray
  vec3 T = exp(-atmBeta * dens * dist);
  return col * T + atmHaze(rd) * (1.0 - T);
}
#endif
`;

// ---- route every material's fog through the atmosphere model (must happen before any material compiles)
{
  const SC = THREE.ShaderChunk;
  SC.fog_pars_vertex = '#ifdef USE_FOG\n\tvarying vec3 vAtmView;\n#endif';
  SC.fog_vertex = '#ifdef USE_FOG\n\tvAtmView = mvPosition.xyz;\n#endif';
  SC.fog_pars_fragment = '#ifdef USE_FOG\n\tvarying vec3 vAtmView;\n' + ATMOS_GLSL + '\n#endif';
  // view-space position -> world-space offset from the camera: v * mat3(viewMatrix) == transpose(R) * v.
  // Lit built-in materials additionally get the terrain sun-shadow (darkens what the direct sun would have added).
  SC.fog_fragment = `#ifdef USE_FOG
  { vec3 atmOff = vAtmView * mat3( viewMatrix );
  #if defined( ATM_U ) && ( defined( STANDARD ) || defined( LAMBERT ) || defined( PHONG ) || defined( TOON ) )
    gl_FragColor.rgb *= mix( atmLight.w, 1.0, atmSunVis( cameraPosition + atmOff ) );
  #endif
    gl_FragColor.rgb = atmApply( gl_FragColor.rgb, cameraPosition, atmOff ); }
#endif`;
}
// Inject the shared uniforms into every program that uses the fog chunks. Materials that bring their own
// onBeforeCompile are wrapped later by wrapForeignMaterials() (until then they use the static fallback constants).
function atmInject(shader) {
  if (!shader.fragmentShader.includes('fog_pars_fragment') || shader.fragmentShader.includes('#define ATM_U')) return;
  Object.assign(shader.uniforms, ATM_UNIFORMS);
  shader.fragmentShader = '#define ATM_U\n' + shader.fragmentShader;
}
THREE.Material.prototype.onBeforeCompile = atmInject;
function wrapForeignMaterials(root) {
  root.traverse(o => {
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) {
      if (!m.fog || m.onBeforeCompile === atmInject || m.userData.atmWrapped) continue;
      const orig = m.onBeforeCompile, key = m.customProgramCacheKey();
      m.onBeforeCompile = function (s, r) { orig.call(this, s, r); atmInject(s); };
      m.customProgramCacheKey = () => key + '|atm';
      m.userData.atmWrapped = true; m.needsUpdate = true;
    }
  });
}

function sunDirFrom(el, az, out = new THREE.Vector3()) {
  return out.set(Math.cos(el * DEG) * Math.sin(az * DEG), Math.sin(el * DEG), -Math.cos(el * DEG) * Math.cos(az * DEG)).normalize();
}

// ---- tileable noise texture: RGBA = smooth value noise at 8/16/32/64 cells per tile (fbm = weighted sum)
const NOISE_N = 256;
const noiseData = (() => {
  const N = NOISE_N, out = new Uint8Array(N * N * 4);
  let seed = 4242; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  [8, 16, 32, 64].forEach((f, ch) => {
    const g = new Float32Array(f * f).map(rnd), s = t => t * t * (3 - 2 * t);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const fx = x / N * f, fy = y / N * f, i = Math.floor(fx), j = Math.floor(fy), a = s(fx - i), b = s(fy - j);
      const v = (k, l) => g[((l + f) % f) * f + ((k + f) % f)];
      const val = (v(i, j) * (1 - a) + v(i + 1, j) * a) * (1 - b) + (v(i, j + 1) * (1 - a) + v(i + 1, j + 1) * a) * b;
      out[(y * N + x) * 4 + ch] = Math.round(val * 255);
    }
  });
  return out;
})();
const noiseTex = new THREE.DataTexture(noiseData, NOISE_N, NOISE_N, THREE.RGBAFormat);
noiseTex.wrapS = noiseTex.wrapT = THREE.RepeatWrapping;
noiseTex.magFilter = THREE.LinearFilter; noiseTex.minFilter = THREE.LinearMipmapLinearFilter;
noiseTex.generateMipmaps = true; noiseTex.needsUpdate = true;
ATM_UNIFORMS.atmNoise.value = noiseTex;
export { noiseTex };
// CPU twin of atmFbm (for cloud-deck occlusion of the sun)
function noiseAt(u, v) {
  const N = NOISE_N, x = ((u * N - 0.5) % N + N) % N, y = ((v * N - 0.5) % N + N) % N;
  const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j, i1 = (i + 1) % N, j1 = (j + 1) % N, w = [0.5, 0.25, 0.15, 0.1];
  let r = 0;
  for (let c = 0; c < 4; c++) {
    const p = k => noiseData[k * 4 + c] / 255;
    r += w[c] * ((p(j * N + i) * (1 - a) + p(j * N + i1) * a) * (1 - b) + (p(j1 * N + i) * (1 - a) + p(j1 * N + i1) * a) * b);
  }
  return r;
}
// single noise channel c (0..3) at texture coords u,v (bilinear, wrapped)
export function noiseChan(u, v, c) {
  const N = NOISE_N, x = ((u * N - 0.5) % N + N) % N, y = ((v * N - 0.5) % N + N) % N;
  const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j, i1 = (i + 1) % N, j1 = (j + 1) % N, p = k => noiseData[k * 4 + c] / 255;
  return (p(j * N + i) * (1 - a) + p(j * N + i1) * a) * (1 - b) + (p(j1 * N + i) * (1 - a) + p(j1 * N + i1) * a) * b;
}
export const cpuFbm = (u, v) => noiseAt(u, v) * 0.72 + noiseAt(u * 3.17 + 0.37, v * 3.17 + 0.71) * 0.28;

export function makeSkyMaterial(disc = 1, clouds = true) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
    defines: { ATM_U: '' },
    uniforms: { disc: { value: disc }, deck: { value: clouds ? 1 : 0 }, ...ATM_UNIFORMS },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform float disc, deck; varying vec3 vP;
      ${ATMOS_GLSL}
      void main(){
        vec3 rd = normalize(vP);
        vec3 c = atmSky(rd, disc);
        // stars at night
        if (atmParams.z > 0.25 && rd.y > 0.0) {
          vec3 s = floor(rd * 430.0);
          float hs = fract(sin(dot(s, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
          c += vec3(0.75, 0.82, 1.0) * max(hs - 0.9972, 0.0) * 260.0 * smoothstep(0.25, 0.95, atmParams.z) * smoothstep(0.0, 0.25, rd.y);
        }
        if (deck > 0.5) { vec4 cl = atmCirrusLayer(cameraPosition, rd); c = mix(c, cl.rgb, cl.a); }
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}

// ---- terrain sun-shadow: S(x,z) = height below which a point is shadowed by terrain (sweep along the sun azimuth)
let shadowS = null, shadowTex = null, shadowHalf = null;
function computeShadow() {
  const w = ctx.world, W = w.W, H = w.H, h = w.hts, cell = w.cell;
  if (!shadowS) {
    shadowS = new Float32Array(W * H); shadowHalf = new Uint16Array(W * H);
    shadowTex = new THREE.DataTexture(shadowHalf, W, H, THREE.RedFormat, THREE.HalfFloatType);
    shadowTex.magFilter = shadowTex.minFilter = THREE.LinearFilter; shadowTex.generateMipmaps = false;
    shadowTex.wrapS = shadowTex.wrapT = THREE.ClampToEdgeWrapping;
    ATM_UNIFORMS.atmShadowTex.value = shadowTex;
    ATM_UNIFORMS.atmShadowXf.value.set(1 / w.WM, 1 / w.DM, 0.5, 0.5);
  }
  const S = shadowS, hx = Math.hypot(SUN_DIR.x, SUN_DIR.z);
  if (SUN_DIR.y <= 0.002 || hx < 1e-4) S.fill(SUN_DIR.y <= 0.002 ? 9000 : -5000);
  else {
    const tanEl = SUN_DIR.y / hx, sx = SUN_DIR.x / hx, sz = SUN_DIR.z / hx, NONE = -5000;
    const xMajor = Math.abs(sx) >= Math.abs(sz);
    // step one cell along the major axis towards the sun; fractional step along the minor axis
    const dMaj = xMajor ? Math.sign(sx) : Math.sign(sz), dMin = xMajor ? sz / Math.abs(sx) : sx / Math.abs(sz);
    const drop = cell * Math.hypot(1, dMin) * tanEl;
    const nMaj = xMajor ? W : H, nMin = xMajor ? H : W;
    const idx = (maj, min) => xMajor ? min * W + maj : maj * W + min;
    for (let t = 0; t < nMaj; t++) {   // start at the sun side so the upstream line is already done
      const maj = dMaj > 0 ? nMaj - 1 - t : t, up = maj + dMaj;
      for (let mi = 0; mi < nMin; mi++) {
        if (up < 0 || up >= nMaj) { S[idx(maj, mi)] = NONE; continue; }
        const f = mi + dMin, i0 = Math.floor(f), a = f - i0;
        if (i0 < 0 || i0 + 1 >= nMin) { S[idx(maj, mi)] = NONE; continue; }
        const k0 = idx(up, i0), k1 = idx(up, i0 + 1);
        S[idx(maj, mi)] = Math.max(h[k0], S[k0]) * (1 - a) + Math.max(h[k1], S[k1]) * a - drop;
      }
    }
  }
  const toHalf = THREE.DataUtils.toHalfFloat;
  for (let k = 0; k < S.length; k++) shadowHalf[k] = toHalf(Math.max(-5000, Math.min(9000, S[k])));
  shadowTex.needsUpdate = true;
}
// direct-sun visibility (0..1) of a world point, from the terrain shadow map (CPU twin of atmSunVis)
export function sunVisibility(x, y, z) {
  if (!shadowS) return 1;
  const w = ctx.world, fi = Math.max(0, Math.min(w.W - 1.001, (x + w.WM / 2) / w.cell - 0.5)), fj = Math.max(0, Math.min(w.H - 1.001, (z + w.DM / 2) / w.cell - 0.5));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * w.W + i, S = shadowS;
  const s = (S[k] * (1 - a) + S[k + 1] * a) * (1 - b) + (S[k + w.W] * (1 - a) + S[k + w.W + 1] * a) * b;
  const t = Math.max(0, Math.min(1, (y - s + 30) / 60));
  return 1 + (t * t * (3 - 2 * t) - 1) * ATM_UNIFORMS.atmParams.value.w;
}

// ---- smoothed low-res terrain height (cumulus build over the mountains): R = (h - 400) / 3000, 4x4-cell blocks, blurred
let heightLo = null;
export const HEIGHT_LO = { W: 0, H: 0, data: null };
function buildHeightTex() {
  const w = ctx.world, B = 4, W = Math.ceil(w.W / B), H = Math.ceil(w.H / B), a = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    let s = 0, n = 0;
    for (let b = 0; b < B; b++) for (let c = 0; c < B; c++) { const x = i * B + c, y = j * B + b; if (x < w.W && y < w.H) { s += w.hts[y * w.W + x]; n++; } }
    a[j * W + i] = s / n;
  }
  for (let pass = 0; pass < 3; pass++) {   // box blur ~1.5 km
    const t = a.slice();
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      let s = 0, n = 0;
      for (let b = -2; b <= 2; b++) for (let c = -2; c <= 2; c++) { const x = i + c, y = j + b; if (x >= 0 && y >= 0 && x < W && y < H) { s += t[y * W + x]; n++; } }
      a[j * W + i] = s / n;
    }
  }
  const d = new Uint8Array(W * H);
  for (let k = 0; k < d.length; k++) d[k] = Math.max(0, Math.min(255, Math.round((a[k] - 400) / 3000 * 255)));
  heightLo = new THREE.DataTexture(d, W, H, THREE.RedFormat, THREE.UnsignedByteType);
  heightLo.magFilter = heightLo.minFilter = THREE.LinearFilter; heightLo.needsUpdate = true;
  ATM_UNIFORMS.atmHeightTex.value = heightLo;
  Object.assign(HEIGHT_LO, { W, H, data: d });
}

// ---- time of day state
const cur = {};
let fromP = null, toP = PRESETS[0], todIdx = 0, blend = 1, shadowT = 0, envDirty = true, transSecs = 3;
const lerpP = (a, b, t) => {
  const o = {};
  for (const k in b) {
    if (Array.isArray(b[k])) o[k] = b[k].map((v, i) => a[k][i] + (v - a[k][i]) * t);
    else if (typeof b[k] === 'number') {
      if (k === 'az') { const d = ((b.az - a.az + 540) % 360) - 180; o.az = a.az + d * t; }
      else o[k] = a[k] + (b[k] - a[k]) * t;
    } else o[k] = t < 0.5 ? a[k] : b[k];
  }
  return o;
};
export const timeOfDay = { name: PRESETS[0].name, sunDir: SUN_DIR, sunColor: SUN_COLOR, nightFactor: 0, exposure: 1, envIntensity: 1, index: 0 };
ctx.timeOfDay = timeOfDay;
// set the time of day by index or name; secs = transition time (0 = instant)
export function setTimeOfDay(which, secs = 3) {
  const i = typeof which === 'number' ? ((which % PRESETS.length) + PRESETS.length) % PRESETS.length
    : PRESETS.findIndex(p => p.name.toLowerCase().replace(/\s/g, '').startsWith(String(which).toLowerCase().replace(/[\s_-]/g, '')));
  if (i < 0) return;
  fromP = { ...cur }; toP = PRESETS[i]; todIdx = i; transSecs = secs; blend = secs > 0 ? 0 : 1;
  if (secs <= 0) { applyPreset(toP); computeShadow(); envDirty = true; }
  timeOfDay.index = i;
}
export const cycleTimeOfDay = () => { setTimeOfDay(todIdx + 1, 3); return PRESETS[todIdx].name; };
export const consumeEnvDirty = () => { const d = envDirty; envDirty = false; return d; };

function applyPreset(p) {
  Object.assign(cur, p);
  const U = ATM_UNIFORMS;
  sunDirFrom(p.el, p.az, SUN_DIR);
  SUN_COLOR.setRGB(p.sun[0] * p.sunI, p.sun[1] * p.sunI, p.sun[2] * p.sunI);
  U.atmSunCol.value.set(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b);
  U.atmZenith.value.fromArray(p.zenith); U.atmHorSun.value.fromArray(p.horSun); U.atmHorAnti.value.fromArray(p.horAnti);
  U.atmBelt.value.fromArray(p.belt); U.atmBeta.value.fromArray(p.beta); U.atmHiSun.value.fromArray(p.hiSun);
  U.atmAmbSky.value.fromArray(p.ambSky); U.atmAmbGround.value.fromArray(p.ambGround); U.atmAlpen.value.fromArray(p.alpen);
  U.atmMie.value.fromArray(p.mie);
  U.atmParams.value.set(p.base, p.scale, p.night, Math.max(0, Math.min(1, (p.el + 0.5) / 2)));
  U.atmLight.value.fromArray(p.light);
  U.atmCloud.value.fromArray(p.cloud);
  U.atmCirrus.value.x = p.cirrus[0]; U.atmCirrus.value.y = p.cirrus[1];
  timeOfDay.name = p.name; timeOfDay.nightFactor = p.night; timeOfDay.exposure = p.exposure; timeOfDay.envIntensity = p.env;
  const hz = p.horSun.map((v, i) => (v + p.horAnti[i]) / 2);   // legacy fog colour: horizon haze 90° from the sun (sRGB)
  FOG.setRGB(hz[0], hz[1], hz[2], THREE.LinearSRGBColorSpace);
}

let sky, sunLight, hemi;
export function initSky() {
  const { scene } = ctx;
  const q = new URLSearchParams(location.search).get('tod');
  const qi = q ? PRESETS.findIndex(p => p.name.toLowerCase().replace(/\s/g, '').startsWith(q.toLowerCase().replace(/[\s_-]/g, ''))) : -1;
  todIdx = qi >= 0 ? qi : 0; timeOfDay.index = todIdx;
  applyPreset(PRESETS[todIdx]); toP = PRESETS[todIdx];
  computeShadow(); buildHeightTex();
  scene.fog = new THREE.Fog(FOG, 7000, 34000);   // only switches USE_FOG on; colour/range are ignored by our chunks
  hemi = new THREE.HemisphereLight(0xcfe0ff, 0x56604a, 1.0);
  scene.add(hemi);
  sunLight = new THREE.DirectionalLight(0xffffff, 3.0);
  scene.add(sunLight); scene.add(sunLight.target);
  ctx.sunLight = sunLight; ctx.hemiLight = hemi;
  sky = new THREE.Mesh(new THREE.SphereGeometry(100000, 48, 24), makeSkyMaterial(1, true));
  sky.renderOrder = -10; sky.frustumCulled = false; scene.add(sky);
  updateLights();
}

function updateLights() {
  const cam = ctx.camera, p = cur, pp = ctx.plane?.pos || cam.position;
  const sv = sunVisibility(pp.x, pp.y, pp.z);
  const up = Math.max(0, Math.min(1, (p.el + 1) / 3));          // sun above the horizon?
  const lum = Math.max(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b) || 1;
  sunLight.color.setRGB(SUN_COLOR.r / lum, SUN_COLOR.g / lum, SUN_COLOR.b / lum);
  sunLight.intensity = Math.PI * lum * 1.15 * up * sv;
  // the light itself never goes below the horizon (would light objects from underneath)
  const ld = sunDirFrom(Math.max(p.el, 3), p.az, _ld);
  sunLight.position.copy(cam.position).addScaledVector(ld, 8000);
  sunLight.target.position.copy(cam.position);
  hemi.color.setRGB(p.ambSky[0], p.ambSky[1], p.ambSky[2]).multiplyScalar(1 / Math.max(p.ambSky[2], 1e-3));
  hemi.groundColor.setRGB(p.ambGround[0], p.ambGround[1], p.ambGround[2]).multiplyScalar(1 / Math.max(p.ambSky[2], 1e-3));
  hemi.intensity = Math.PI * p.ambSky[2] * 1.4;
}
const _ld = new THREE.Vector3();

let lastT = 0, scanT = 0;
export function updateSky() {
  const cam = ctx.camera, nowT = performance.now() / 1000, dt = lastT ? Math.min(0.1, nowT - lastT) : 1 / 60;
  lastT = nowT;
  if (blend < 1) {
    blend = Math.min(1, blend + dt / transSecs);
    const t = blend * blend * (3 - 2 * blend);
    applyPreset(lerpP(fromP, toP, t));
    if ((shadowT -= dt) <= 0 || blend >= 1) { computeShadow(); shadowT = 0.35; envDirty = true; }
  }
  ATM_UNIFORMS.atmCirrus.value.z += dt;
  sky.position.copy(cam.position);
  updateLights();
  if ((scanT -= dt) <= 0) { scanT = 1; wrapForeignMaterials(ctx.scene); }
}
