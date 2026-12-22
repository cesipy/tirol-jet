// Sky dome, atmosphere (aerial perspective for every material), time of day, lights, terrain sun-shadow, clouds.
// The atmosphere model lives in ATMOS_GLSL and is driven by the shared uniforms in ATM_UNIFORMS. It is used by:
// the sky dome, the terrain shader (graphics.js), the clouds, and – through overridden THREE.ShaderChunk fog chunks plus
// a global onBeforeCompile hook – every material with fog:true (built-in or ShaderMaterial that #includes the fog chunks).
// All colours here are LINEAR, scene-referred (before tone mapping).
import { ctx, THREE, DEG } from './ctx.js';
import { save } from './save.js';

// ---- public, live-updated sun state (mutated in place – never reassigned)
export const SUN_DIR = new THREE.Vector3(0, 1, 0);    // direction TOWARDS the sun (x east, y up, z south); may point below the horizon at dusk
export const SUN_COLOR = new THREE.Color(1, 1, 1);    // direct-sun colour × relative intensity (1 ≈ midday sun; ~0 when set)
export const FOG = new THREE.Color(0xc4d8ea);         // legacy export: current horizon haze colour (sRGB, used as scene.fog.color)

// ?look=0 = the light / haze / tone of before 2026-12c (LOOK_PRESETS below, photoAlbedo(), skyvis.js; ?skyvis=0 = only that off)
export const LOOK = new URLSearchParams(location.search).get('look') !== '0';

// ---- time-of-day presets (linear colours). `T` cycles them; the first one is the default.
// el/az: sun elevation / azimuth in degrees (azimuth from north, clockwise). The Inn valley runs WSW–ENE, so a sun at
// ~250° sets straight down the valley behind Innsbruck and the airport.
// Sky: zenith / horizon colours (sun side, anti-sun side) blended by air mass; mie = [HG strength, HG g, aureole, zenith glow];
// belt = belt of Venus above the earth's shadow. cloud = cumulus [coverage, base m, thickness m, darkness, overcast sheet 0..1]
// (sheet 0 = scattered fair-weather cumulus clusters, 1 = the continuous 2.5D layer of overcast weather);
// cirrus = [coverage, height m]; hiSun = sunlight colour seen by high clouds (still lit after the ground sunset).
// glow = sharpness of the sun-side horizon colour (1 = broad, 2 = confined to ~±50° around the sun); band = vertical fall-off of
// the horizon haze into the zenith colour (1 = default, >1 = tighter band). Both default to 1 (see the map below the array).
// ray = strength of the molecular (Rayleigh) part of the aerial perspective (sea-level β = 5.8 / 13.5 / 33.1 e-6 per m, 8 km scale
// height) on top of the low haze layer `beta` / `scale`: distant ridges turn blue and pale, the further the bluer, and it reaches
// up to any altitude (the haze layer alone is thin above ~2.5 km). Default 0 (Dusk / Blue hour keep their designed look).
export const PRESETS = [
  // Dusk = the dark "war-game" evening: sun 1.6° up (red, dim), indigo zenith, tight orange-red band round the sun fading through
  // pink/mauve, copper clouds with dark bellies (cloud[3] = 1.6; keep < 2). Ambient is ~12 % lower than before, but the exposure is
  // raised (1.05 -> 1.5) and the terrain's direct-sun gain (light[1]) compensates the dimmer sun, so the valley stays readable.
  { name: 'Dusk', el: 1.6, az: 251, sun: [1.0, 0.30, 0.08], sunI: 0.75, hiSun: [0.88, 0.35, 0.22],
    zenith: [0.014, 0.020, 0.070], horSun: [0.55, 0.15, 0.045], horAnti: [0.085, 0.075, 0.115], belt: [0.07, 0.035, 0.05],
    mie: [0.5, 0.8, 0.25, 0.5], beta: [3.4e-5, 3.8e-5, 4.5e-5], base: 560, scale: 820, glow: 2.6, band: 1.9,
    ambSky: [0.17, 0.20, 0.29], ambGround: [0.055, 0.05, 0.045], light: [0.25, 2.9, 0.9, 0.5],
    alpen: [0.65, 0.20, 0.20], cloud: [0.40, 2900, 1900, 1.6, 0], cirrus: [0.3, 8500], night: 0.4, exposure: 1.5, env: 1.05 },
  { name: 'Blue hour', el: -4.5, az: 262, sun: [1.0, 0.30, 0.10], sunI: 0.16, hiSun: [0.38, 0.11, 0.07],
    zenith: [0.010, 0.018, 0.046], horSun: [0.16, 0.06, 0.03], horAnti: [0.030, 0.036, 0.062], belt: [0.02, 0.012, 0.022],
    mie: [0.5, 0.7, 0.1, 0.3], beta: [3.2e-5, 3.6e-5, 4.4e-5], base: 560, scale: 850,
    ambSky: [0.052, 0.066, 0.11], ambGround: [0.016, 0.015, 0.016], light: [0.3, 0.0, 0.0, 1.0],
    alpen: [0, 0, 0], cloud: [0.45, 2900, 1800, 0.8, 0], cirrus: [0.5, 8500], night: 0.85, exposure: 1.9, env: 0.7 },
  { name: 'Midday', el: 56, az: 172, sun: [1.0, 0.95, 0.88], sunI: 1.0, hiSun: [1.0, 0.97, 0.92],
    zenith: [0.048, 0.13, 0.40], horSun: [0.50, 0.60, 0.74], horAnti: [0.44, 0.54, 0.70], belt: [0, 0, 0],
    mie: [0.25, 0.75, 0.25, 0.25], beta: [2.0e-5, 2.6e-5, 3.6e-5], base: 520, scale: 1350, ray: 1.0,
    ambSky: [0.30, 0.36, 0.46], ambGround: [0.09, 0.085, 0.07], light: [0.6, 1.0, 0.0, 0.6],
    alpen: [0, 0, 0], cloud: [0.32, 3000, 1700, 0.35, 0], cirrus: [0.35, 9000], night: 0.0, exposure: 0.95, env: 1.0 },
  { name: 'Golden hour', el: 9, az: 247, sun: [1.0, 0.64, 0.34], sunI: 1.35, hiSun: [1.3, 0.9, 0.6],
    zenith: [0.045, 0.095, 0.24], horSun: [0.70, 0.45, 0.25], horAnti: [0.28, 0.32, 0.42], belt: [0.02, 0.01, 0.015],
    mie: [0.45, 0.78, 0.3, 0.4], beta: [2.6e-5, 3.0e-5, 3.8e-5], base: 540, scale: 1000, ray: 0.8,
    ambSky: [0.20, 0.24, 0.33], ambGround: [0.07, 0.06, 0.045], light: [0.3, 1.45, 0.45, 0.5],
    alpen: [0.30, 0.12, 0.10], cloud: [0.40, 2950, 1800, 0.45, 0], cirrus: [0.45, 8800], night: 0.06, exposure: 1.05, env: 1.0 },
].map(p => ({ glow: 1, band: 1, ray: 0, hemi: 1.4, side: 0, greyK: 1, ...p }));
// Clear-air light, in units of a white surface in full midday sun = 1 (~32,000 cd/m2): horizon sky ~0.25-0.35, zenith ~0.1, sky light
// ~1/5 of the sun. Before, horizon and haze were 0.55-0.7 (paler than sunlit ground: a veil over everything) and shade got 1/3.
// hemi / side = gain of the sky light / of the sunset-side horizon light on built-in materials (buildings, jets); their diffuse
// env-map light is off with LOOK (it doubled the sky light).
const GOLD = !/[?&]gold=0/.test(globalThis.location?.search || ''), UNSHADE = !/[?&]unshade=0/.test(globalThis.location?.search || '');   // ?gold=0, ?unshade=0: before
const LOOK_PRESETS = {
  // Dusk / Blue hour keep their design; the terrain albedo is darker now (photoAlbedo), so light on it goes up by the same share
  'Dusk': { ambSky: [0.23, 0.265, 0.38], ambGround: [0.075, 0.068, 0.06], light: [0.25, 3.9, 1.1, 0.5], hemi: 1.25, side: 0.75 },
  'Blue hour': { ambSky: [0.092, 0.116, 0.19], ambGround: [0.030, 0.029, 0.030], hemi: 1.0, side: 0.7 },
  'Midday': { sun: [1.0, 0.94, 0.85], zenith: [0.030, 0.098, 0.32], horSun: [0.27, 0.37, 0.50], horAnti: [0.22, 0.32, 0.46],
    mie: [0.2, 0.75, 0.2, 0.25], beta: [1.5e-5, 2.0e-5, 2.8e-5], ray: 0.85, ambSky: [0.20, 0.25, 0.335], ambGround: [0.10, 0.092, 0.07],
    light: [0.3, 1.0, 0.0, 0.45], exposure: 1.15, hemi: 1.1, side: 0.1, greyK: 1.5 },
  'Golden hour': GOLD ? { sun: [1.0, 0.50, 0.17], sunI: 1.6, hiSun: [1.45, 0.86, 0.46], zenith: [0.034, 0.092, 0.25], horSun: [0.95, 0.52, 0.20], horAnti: [0.27, 0.275, 0.33],
    belt: [0.03, 0.013, 0.010], mie: [0.6, 0.80, 0.38, 0.45], beta: [2.2e-5, 2.5e-5, 3.0e-5], ambSky: [0.175, 0.215, 0.325], ambGround: [0.085, 0.064, 0.042],
    light: [0.3, 2.0, 0.6, 0.5], exposure: 1.1, hemi: 1.0, side: 0.55, greyK: 1.2 }
    : { horSun: [0.60, 0.40, 0.23], horAnti: [0.22, 0.26, 0.35], beta: [2.2e-5, 2.6e-5, 3.3e-5], ambSky: [0.21, 0.25, 0.345],
    light: [0.3, 1.9, 0.6, 0.5], exposure: 1.1, hemi: 1.1, side: 0.4, greyK: 1.2 },
};
if (LOOK) for (const p of PRESETS) Object.assign(p, LOOK_PRESETS[p.name]);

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
  atmCirrus: { value: new THREE.Vector4() },   // cirrus coverage, height, time (s), cumulus ground-shadow strength (0 = off)
  atmShape: { value: new THREE.Vector4(1, 1, 0, 1) },   // haze glow sharpness towards the sun, horizon band exponent, Rayleigh strength, air above the camera
  // weather (weather.js through WX below; all zero = clear, every weather branch in the shaders is skipped)
  atmFogSea: { value: new THREE.Vector4(1100, 0, 0, 0) },  // inversion fog sea: top (m), amount 0..1, extinction below the fog base (1/m); w: light of the sunset-side horizon on built-in materials (LOOK)
  atmDeck: { value: new THREE.Vector4(2000, 2600, 0, 0) }, // overcast deck: base, top (m), fog amount inside, direct-sun loss below it (0..1)
  atmWx: { value: new THREE.Vector4(1300, 0, 0, 0) },      // snow line (m), snow amount 0..1, lightning flash, overcast cloud sheet 0..1
  // blast light (blast.js FAEB): warm flash on the terrain / buildings without a scene light (no light count change = no
  // program rebuild): xyz = burst point, w = falloff radius (m); atmBlastCol = HDR colour × intensity (0 = off)
  atmBlast: { value: new THREE.Vector4(0, 0, 0, 1) }, atmBlastCol: v3(),
  atmShadowTex: { value: null }, atmShadowXf: { value: new THREE.Vector4() },
  atmNoise: { value: null }, atmHeightTex: { value: null },
};

const fv = a => `vec3(${a.map(x => (+x).toFixed(6)).join(',')})`;
const P0 = PRESETS[0], dir0 = sunDirFrom(P0.el, P0.az);
// second generation cumulus (clouds.js; `?cumulus=0` = the first): the coverage field of both, as GLSL for ATMOS_GLSL below
export const CU2 = !/[?&]cumulus=0/.test(globalThis.location?.search || '');
const CU1_GLSL = /* glsl */`float atmCuCov(vec2 xz, float lod) {
  vec2 q = (xz + atmCirrus.z * vec2(4.5, -1.5)) * (1.0 / 21000.0);
  q = vec2(q.x * 0.891 - q.y * 0.454, q.x * 0.454 + q.y * 0.891);                    // off the axes of the noise lattice
  vec4 b = textureLod(atmNoise, q * 0.19 + vec2(0.61, 0.17), 0.0);                   // regional: cloud streets / clear areas, + warp
  vec4 a = textureLod(atmNoise, q + (b.ba - 0.5) * 0.06, lod);
  return dot(a.rgb, vec3(0.42, 0.40, 0.18)) * 0.76 + dot(b.rg, vec2(0.6, 0.4)) * 0.24;
}
float atmCuThr() { return mix(0.74, 0.54, clamp(atmCloud.x / 0.42, 0.0, 1.0)); }
// shadow of the cumulus field at p (1 = lit): the coverage where the sun ray leaves the cloud layer
float atmCloudShadow(vec3 p) {
  if (atmCirrus.w <= 0.0) return 1.0;
  float t = (atmCloud.y + atmCloud.z * 0.25 - p.y) / max(atmSun.y, 0.06);
  if (t <= 0.0) return 1.0;
  float e = atmCuCov(p.xz + atmSun.xz * t, 0.0) - atmCuThr();
  return 1.0 - atmCirrus.w * smoothstep(0.04, 0.12, e);
}
`;
// Wide regional term: clouds stand in groups with clear sky between; ridge term: they grow over the mountains, the valleys
// stay open (needs the smoothed terrain height; the terrain shader has no free unit and reads it elsewhere: RIDGE_DEF)
const CU2_GLSL = /* glsl */`float atmCuCov(vec2 xz, float lod) {
  vec2 q = (xz + atmCirrus.z * vec2(4.5, -1.5)) * (1.0 / 21000.0);
  q = vec2(q.x * 0.891 - q.y * 0.454, q.x * 0.454 + q.y * 0.891);
  vec4 b = textureLod(atmNoise, q * 0.19 + vec2(0.61, 0.17), 0.0);
  vec4 a = textureLod(atmNoise, q + (b.ba - 0.5) * 0.04, lod);
  return dot(a, vec4(0.36, 0.34, 0.20, 0.10)) * 0.70 + dot(b.rg, vec2(0.6, 0.4)) * 0.30;
}
#ifndef ATM_HLO
#define ATM_HLO atmHeightTex
#endif
float atmCuRidge(vec2 xz) {   // more cloud over the mountains, none where the summits would stick into a low base (storm deck)
  float h = textureLod(ATM_HLO, xz * atmShadowXf.xy + atmShadowXf.zw, 0.0).r * 3000.0 + 400.0;
  return 0.075 * smoothstep(1000.0, 2100.0, h) - 0.3 * smoothstep(atmCloud.y - 600.0, atmCloud.y - 250.0, h);
}
// overcast weather: a broken storm deck (coverage < ~0.8) is the same field with a lower threshold, a closed one (snowfall)
// fades the cumulus out for the flat sheet of graphics.js CloudPass. x = share of the volumetric clouds, y = storm deck 0..1
vec2 atmCuMix() { float s = 1.0 - smoothstep(0.65, 0.9, atmCloud.x); return vec2(clamp(atmCloud.x / 0.42, 0.0, 1.0) * (1.0 - atmWx.w * (1.0 - s)), s * atmWx.w); }
float atmCuThr() { return mix(0.79, 0.625, clamp(atmCloud.x / 0.42, 0.0, 1.0)) - 0.115 * atmCuMix().y; }
float atmCloudShadow(vec3 p) {
  if (atmCirrus.w <= 0.0) return 1.0;
  float t = (atmCloud.y + 150.0 - p.y) / max(atmSun.y, 0.06);
  if (t <= 0.0) return 1.0;
  vec2 q = p.xz + atmSun.xz * t;
  return 1.0 - atmCirrus.w * smoothstep(0.003, 0.03, atmCuCov(q, 0.0) + atmCuRidge(q) - atmCuThr());
}
`;
export const ATMOS_GLSL = /* glsl */`
#ifndef ATMOS_DEFINED
#define ATMOS_DEFINED
#ifdef ATM_U
uniform vec3 atmSun, atmSunCol, atmZenith, atmHorSun, atmHorAnti, atmBelt, atmBeta, atmAmbSky, atmAmbGround, atmAlpen, atmHiSun;
uniform vec4 atmMie, atmParams, atmLight, atmCloud, atmCirrus, atmShadowXf, atmShape, atmFogSea, atmDeck, atmWx;
uniform sampler2D atmShadowTex, atmNoise, atmHeightTex;
uniform vec4 atmBlast; uniform vec3 atmBlastCol;
// warm blast flash reaching world point p (normal n; n = 0: no facing term), inverse-square-ish falloff
vec3 atmBlastLight(vec3 p, vec3 n) {
  if (atmBlastCol.r <= 0.0) return vec3(0.0);
  vec3 d = atmBlast.xyz - p; float r2 = dot(d, d), r = sqrt(r2);
  float lam = dot(n, n) > 0.0 ? clamp(dot(n, d) / max(r, 1.0) * 0.75 + 0.25, 0.0, 1.0) : 0.6;
  return atmBlastCol * (lam / (1.0 + r2 / (atmBlast.w * atmBlast.w)));
}
#else
vec3 atmBlastLight(vec3 p, vec3 n) { return vec3(0.0); }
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
#define atmShape vec4(${P0.glow.toFixed(3)}, ${P0.band.toFixed(3)}, 0.0, 1.0)
#define atmFogSea vec4(0.0)
#define atmDeck vec4(0.0)
#define atmWx vec4(0.0)
#endif
#define atmAir atmShape.w   // air left above the camera (1 in the valley, ~0.65 at 4,300 m): deeper blue, narrower horizon band
// aerial photo (sRGB, processed to look bright) -> albedo: minus the light scattered on the way up to the camera plane, mid tones
// down (sunlit meadow 0.24 -> ~0.13, roofs / asphalt 0.35 -> ~0.23; snow stays), greens get back the yellow the haze took
vec3 photoAlbedo(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(c - vec3(0.006, 0.010, 0.018) * min(l * 14.0, 1.0), 0.0);
  l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  ${UNSHADE ? `// shadows of the flight day (houses, cranes, ridges) are dark and navy blue: the game casts its own. Blue cast off, lifted
  float shd = smoothstep(1.12, 1.55, c.b / (c.r + 0.002)) * smoothstep(0.98, 1.12, c.b / (c.g + 0.002)) * (1.0 - smoothstep(0.07, 0.15, l)) * smoothstep(0.001, 0.006, l);
  c = mix(c, (0.022 + 1.75 * l) * mix(vec3(1.0), c * vec3(1.35, 1.02, 0.70) / max(l, 0.001), 0.35), 0.85 * shd);
  l = dot(c, vec3(0.2126, 0.7152, 0.0722));` : ''}
  float veg = smoothstep(0.0, 0.16, (c.g - max(c.r * 0.96, c.b)) / (l + 0.01)) * (1.0 - min(1.7 * atmParams.z, 0.92));   // (colours fade at dusk)
  c = max(mix(vec3(l), c, 1.17 + 0.16 * veg), 0.0) * mix(vec3(1.0), vec3(1.12, 1.0, 0.80), veg);
  c.r += 0.6 * veg * max(0.72 * c.g - c.r, 0.0);   // (no emerald lawns)
  return c * mix(0.6, 1.0, smoothstep(0.12, 0.62, l)) * mix(1.55, 1.0, smoothstep(0.015, 0.11, l));   // (forest: dark enough already)
}
float atmAz(vec3 rd) {   // 1 = towards the sun's azimuth, 0 = opposite
  float la = length(rd.xz), lb = length(atmSun.xz);
  return (la < 1e-4 || lb < 1e-4) ? 0.5 : 0.5 + 0.5 * dot(rd.xz, atmSun.xz) / (la * lb);
}
float atmHG(float mu, float g) { float g2 = g * g; return 0.0796 * (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5); }
// colour of the haze seen along rd (= sky colour at the horizon in that azimuth):
// Rayleigh phase (brighter towards and away from the sun) + Henyey-Greenstein Mie lobe in the reddened sunlight
vec3 atmHaze(vec3 rd) {
  float mu = dot(rd, atmSun), az = atmAz(rd), m = max(mu, 0.0);
  float sa = atmShape.x == 1.0 ? az : pow(max(az, 1e-4), atmShape.x);   // glow sharpness: >1 keeps the sun-side colour near the sun
  vec3 c = mix(atmHorAnti, atmHorSun, sa * sa * (3.0 - 2.0 * sa)) * (0.8 + 0.2 * (1.0 + mu * mu));
  return c + atmSunCol * (atmMie.x * atmHG(mu, atmMie.y) + atmMie.z * pow(m, 64.0));
}
// sky radiance without clouds; disc = 1 draws the HDR sun disc (0 for reflections / env map)
vec3 atmSky(vec3 rd, float disc) {
  float y = rd.y, h = max(y, 0.0), mu = dot(rd, atmSun), m = max(mu, 0.0), az = atmAz(rd);
  // relative air mass along the view ray (Kasten-Young) -> optical thickness -> horizon brightening, no hard band
  float am = 1.0 / (h + 0.15 * pow(93.885 - degrees(acos(min(h, 1.0))), -1.253));
  float hor = 1.0 - exp(-(am - 1.0) * 0.125 * atmAir);
  if (atmShape.y != 1.0) hor = pow(max(hor, 0.0), atmShape.y);   // >1: tighter horizon band
  vec3 zen = atmZenith * (0.85 + 0.15 * (1.0 + mu * mu)) + atmSunCol * atmMie.w * 0.04 * atmHG(mu, 0.6);
  zen *= atmAir;
  zen *= 1.0 - 0.22 * smoothstep(0.25, 0.95, y);                       // deeper towards the zenith (less air, less scattering)
  vec3 hz = atmHaze(rd);
  // low sun: the red only survives along the long horizon paths; higher up the scattered light turns blue again
  // (a red horizon colour mixed straight into the blue zenith gave a purple sky)
  float tw = (1.0 - smoothstep(0.03, 0.13, atmSun.y)) * (1.0 - hor);
  if (tw > 0.0) hz = mix(hz, dot(hz, vec3(0.30, 0.55, 0.15)) * vec3(0.50, 0.86, 1.30), tw * 0.85);
  vec3 c = mix(zen, hz, hor);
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
// weather: direct sunlight left at height y under the inversion fog sea / below an overcast deck (CPU twin: wxSunFactor)
float atmWxSun(float y) {
  float f = 1.0;
  if (atmFogSea.y > 0.0) f *= 1.0 - atmFogSea.y * (1.0 - smoothstep(atmFogSea.x - 260.0, atmFogSea.x - 50.0, y));
  if (atmDeck.w > 0.0) f *= 1.0 - atmDeck.w * (1.0 - smoothstep(atmDeck.x - 250.0, atmDeck.x + 150.0, y));
  return f;
}
// fair-weather cumulus: 2D coverage field (~0.2..0.8; a cloud stands where it exceeds atmCuThr()). Shared by the volumetric
// clouds (graphics.js VOL_FS), their shadow on the ground (below) and the CPU twin cuCovAt(). Only atmNoise: the terrain
// shader has no free texture unit. Drifts with a light westerly (atmCirrus.z = time).
${CU2 ? CU2_GLSL : CU1_GLSL}
// direct-sun visibility at world position p from the terrain shadow map (1 = lit), without / with the cloud shadows
float atmSunVisNC(vec3 p) {
  float S = texture2D(atmShadowTex, p.xz * atmShadowXf.xy + atmShadowXf.zw).r;
  return mix(1.0, smoothstep(-30.0, 30.0, p.y - S), atmParams.w) * atmWxSun(p.y);
}
float atmSunVis(vec3 p) {
  float v = atmSunVisNC(p);
  return v > 0.0 ? v * atmCloudShadow(p) : v;
}
// thin high cirrus seen from ro along rd: rgb + alpha. Patches of fibrous ice cloud on a spherical shell (no pile-up of
// streaks on an infinite plane's horizon): short fibres (~4 km x 0.5 km) along a wind direction that a slow warp field
// bends (hooks, no ruler-straight lines converging on a vanishing point), gathered in ~30 km patches with clear sky between.
vec4 atmCirrusLayer(vec3 ro, vec3 rd) {
  float H = atmCirrus.y, cov = atmCirrus.x;
  if (cov <= 0.001 || rd.y <= 0.012 || ro.y > H) return vec4(0.0);
  float Re = 6371000.0 + ro.y, dh = H - ro.y, bb = Re * rd.y;
  float t = sqrt(bb * bb + dh * (2.0 * Re + dh)) - bb;
  vec2 p = ro.xz + rd.xz * t + atmCirrus.z * vec2(14.0, 3.0);
  vec4 big = texture2D(atmNoise, p / 310000.0 + vec2(0.27, 0.63));                       // patches (cells 40 / 20 km)
  vec4 wf = texture2D(atmNoise, p / 120000.0 + vec2(0.71, 0.13));                        // warp field (cells 15 / 7 km)
  vec2 pw = p + (wf.rg - 0.5) * 2600.0;
  // two families of fibres ~35 degrees apart, each in its own patches
  vec2 q1 = vec2(dot(pw, vec2(0.87, 0.49)) / 110000.0, dot(pw, vec2(-0.49, 0.87)) / 24000.0);
  vec2 q2 = vec2(dot(pw, vec2(0.45, 0.89)) / 90000.0, dot(pw, vec2(-0.89, 0.45)) / 28000.0) + vec2(0.43, 0.21);
  vec4 f1 = texture2D(atmNoise, q1), f2 = texture2D(atmNoise, q2), f3 = texture2D(atmNoise, q1 * vec2(1.9, 2.3) + vec2(0.37, 0.11));
  float m1 = smoothstep(0.66 - cov * 0.5, 0.96 - cov * 0.5, dot(big.rg, vec2(0.6, 0.4)) * 0.8 + wf.r * 0.2);
  float m2 = smoothstep(0.70 - cov * 0.5, 1.00 - cov * 0.5, dot(big.gb, vec2(0.55, 0.45)) * 0.8 + wf.g * 0.2);
  float fa = dot(f1.gba, vec3(0.45, 0.35, 0.20)) * 0.75 + f3.b * 0.25, fb = dot(f2.gba, vec3(0.45, 0.35, 0.20)) * 0.75 + f3.g * 0.25;
  float d = m1 * smoothstep(0.46, 0.74, fa) + m2 * smoothstep(0.48, 0.76, fb);
  d *= 0.4 + 0.9 * f3.r;                                                                   // uneven thickness
  if (d <= 0.001) return vec4(0.0);
  float mu = dot(rd, atmSun), mm = max(mu, 0.0);
  float lit = smoothstep(-0.14, -0.02, atmSun.y);                                       // high clouds keep the sun longer
  float low = 1.0 - smoothstep(0.03, 0.30, atmSun.y);                                   // low sun: lit on the sun side only
  vec3 sunC = atmHiSun * lit * (0.30 + 0.55 * atmHG(mu, 0.7) + 0.5 * pow(mm, 4.0)) * mix(1.0, 0.25 + 0.75 * pow(max(atmAz(rd), 0.0), 1.5), low);
  vec3 col = atmAmbSky * 0.55 + atmZenith * 0.9 + sunC;
  float fog = 1.0 - exp(-t / 110000.0);
  col = mix(col, atmHaze(rd), fog);
  return vec4(col, min(d, 1.0) * 0.5 * (1.0 - fog * 0.8) * smoothstep(0.012, 0.10, rd.y));
}
#endif
// fraction of the straight segment y0 -> y1 that lies inside the height band [a, b]
float atmFrac(float y0, float y1, float a, float b) {
  float lo = min(y0, y1), hi = max(y0, y1), d = hi - lo;
  if (d < 4.0) { float m = 0.5 * (lo + hi); return smoothstep(a - 4.0, a + 4.0, m) * (1.0 - smoothstep(b - 4.0, b + 4.0, m)); }
  return clamp((min(hi, b) - max(lo, a)) / d, 0.0, 1.0);
}
// weather fog along a ray: the inversion fog sea (dense layer ~420 m thick under its top, grey murk below it, everything
// under the top darkened) and the inside of an overcast deck. dimOn = 0 skips the darkening (sky dome).
vec3 atmWxFog(vec3 col, vec3 camPos, vec3 off, float dist, float dimOn) {
  float y0 = camPos.y, y1 = camPos.y + off.y;
  float lumA = dot(atmAmbSky, vec3(0.2126, 0.7152, 0.0722)) + atmWx.z * 0.6;
  if (atmFogSea.y > 0.001) {
    float top = atmFogSea.x, base = top - 420.0;
    float od = (atmFrac(y0, y1, base, top) / 140.0 + atmFrac(y0, y1, -1e4, base) * atmFogSea.z) * dist * atmFogSea.y;
    col *= 1.0 - dimOn * atmFogSea.y * 0.5 * (1.0 - smoothstep(top - 300.0, top - 40.0, y1));
    float inside = 1.0 - smoothstep(top - 150.0, top + 20.0, y0);
    vec3 lit = vec3(lumA) * 1.25 + atmSunCol * 0.35 * smoothstep(-0.04, 0.08, atmSun.y);
    vec3 fc = mix(lit, vec3(lumA * 0.62) * vec3(0.96, 1.0, 1.04), inside);
    float T = exp(-od); col = col * T + fc * (1.0 - T);
  }
  if (atmDeck.z > 0.001) {
    float B = atmDeck.x;   // ragged base: the density ramps up over ~400 m
    float od = (atmFrac(y0, y1, B - 250.0, B) * 0.06 + atmFrac(y0, y1, B, B + 150.0) * 0.3 + atmFrac(y0, y1, B + 150.0, atmDeck.y))
             * dist / 110.0 * atmDeck.z;
    float T = exp(-od); col = col * T + vec3(lumA * 0.95) * (1.0 - T);
  }
  return col;
}
// aerial perspective: height-dependent exponential haze integrated along the ray from camPos to camPos + off
vec3 atmApply(vec3 col, vec3 camPos, vec3 off) {
  float dist = length(off);
  vec3 rd = off / max(dist, 1e-3);
  float h0 = max(camPos.y - atmParams.x, -300.0), h1 = max(camPos.y + off.y - atmParams.x, -300.0);
  float a = exp(-h0 / atmParams.y), dh = h1 - h0;
  float dens = abs(dh) < 1.0 ? a : atmParams.y * (a - exp(-h1 / atmParams.y)) / dh;   // mean density along the ray
  vec3 tau = atmBeta * (dens * dist);
  if (atmShape.z > 0.0) {   // + molecular (Rayleigh) scattering: 8 km scale height above sea level, mean density along the ray
    float r0 = exp(-max(camPos.y, 0.0) / 8000.0), r1 = exp(-max(camPos.y + off.y, 0.0) / 8000.0), dy = off.y;
    float rd8 = abs(dy) < 1.0 ? r0 : 8000.0 * (r0 - r1) / dy;
    tau += vec3(5.8e-6, 13.5e-6, 33.1e-6) * (atmShape.z * rd8 * dist);
  }
  vec3 T = exp(-tau);
  col = col * T + atmHaze(rd) * (1.0 - T);
  // weather fog last: when the camera is in it, it is the medium nearest to the eye
  if (atmFogSea.y > 0.001 || atmDeck.z > 0.001) col = atmWxFog(col, camPos, off, dist, 1.0);
  return col;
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
// the sky light on built-in materials is the hemisphere light (same model as the terrain); the env map's diffuse part came on top of
// it and lifted every facade and roof by another ~0.35: off, only its reflections stay (one texture read less per pixel)
// (the warm light of the horizon on walls facing a low sun is kept as a small analytic term: atmFogSea.w)
if (LOOK) THREE.ShaderChunk.lights_fragment_maps = THREE.ShaderChunk.lights_fragment_maps.replace('#if defined( USE_ENVMAP ) && defined( STANDARD )', `#if defined( ATM_U ) && defined( STANDARD ) && defined( USE_FOG )
    if ( atmFogSea.w > 0.0 ) irradiance += atmHorSun * ( PI * atmFogSea.w * ( 0.2 + 0.8 * max( dot( inverseTransformDirection( geometryNormal, viewMatrix ).xz, normalize( atmSun.xz + 1e-5 ) ), 0.0 ) ) );
  #elif defined( USE_ENVMAP ) && defined( STANDARD )`);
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
// CPU twins of atmCuCov / atmCuThr (cumulus coverage field: sun-glare occlusion in graphics.js)
export function cuCovAt(x, z) {
  const t = ATM_UNIFORMS.atmCirrus.value.z, qx = (x + t * 4.5) / 21000, qz = (z - t * 1.5) / 21000, W = CU2 ? 0.04 : 0.06;
  const u = qx * 0.891 - qz * 0.454, v = qx * 0.454 + qz * 0.891, bu = u * 0.19 + 0.61, bv = v * 0.19 + 0.17;
  const au = u + (noiseChan(bu, bv, 2) - 0.5) * W, av = v + (noiseChan(bu, bv, 3) - 0.5) * W, n = c => noiseChan(au, av, c), r = noiseChan(bu, bv, 0) * 0.6 + noiseChan(bu, bv, 1) * 0.4;
  return CU2 ? (n(0) * 0.36 + n(1) * 0.34 + n(2) * 0.20 + n(3) * 0.10) * 0.70 + r * 0.30 : (n(0) * 0.42 + n(1) * 0.40 + n(2) * 0.18) * 0.76 + r * 0.24;
}
export function cuMix() {   // [share of the volumetric clouds, storm deck 0..1]
  const x = ATM_UNIFORMS.atmCloud.value.x, w = ATM_UNIFORMS.atmWx.value.w, t = Math.max(0, Math.min(1, (x - 0.65) / 0.25)), s = CU2 ? 1 - t * t * (3 - 2 * t) : 0;
  return [Math.max(0, Math.min(1, x / 0.42)) * (1 - w * (1 - s)), s * w];
}
export const cuThr = () => (CU2 ? 0.79 : 0.74) - (CU2 ? 0.165 : 0.20) * Math.max(0, Math.min(1, ATM_UNIFORMS.atmCloud.value.x / 0.42)) - 0.115 * cuMix()[1];
// cumulus ground shadows: graphics.js switches them on when the volumetric clouds are drawn (the sprite fallback has none)
export const cloudShadow = { on: false, strength: 0.82 };

// The dome sits on the far plane (main.js tj_far_vertex: z = w -> depth 1.0, reversed depth 0.0, any radius, never far-clipped) and is depth-TESTED but
// writes no depth: drawn after the opaque geometry (renderOrder SKY_ORDER), early-z skips every sky pixel behind terrain /
// buildings. It has no logdepthbuf chunks: its depth is exactly 1.0, the log-depth geometry writes gl_FragDepth < 1 and the
// cleared buffer holds 1.0, so LessEqual passes exactly where nothing opaque was drawn. (Still fine drawn first: hangar.js.)
export const SKY_ORDER = 1e4;
export function makeSkyMaterial(disc = 1, clouds = true) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: true, fog: false,
    defines: { ATM_U: '' },
    uniforms: { disc: { value: disc }, deck: { value: clouds ? 1 : 0 }, wxFog: { value: disc }, ...ATM_UNIFORMS },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); \n#include <tj_far_vertex>\n }`,
    fragmentShader: `uniform float disc, deck, wxFog; varying vec3 vP;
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
        // weather fog seen from inside / below the fog sea or an overcast deck (not in the env map: its camera sits at y = 0)
        if (wxFog > 0.5 && (atmFogSea.y > 0.001 || atmDeck.z > 0.001)) c = atmWxFog(c, cameraPosition, rd * 60000.0, 60000.0, 0.0);
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}

// ---- terrain sun-shadow: S(x,z) = height below which a point is shadowed by terrain (sweep along the sun azimuth)
// The sweep (~1.3 M cells, ~15-30 ms in one go) is time-sliced: shadowStep() does ~SHADOW_SLICE_MS of it per frame into the
// BACK buffer of a double buffer {S: Float32 for the CPU twin sunVisibility(), half: Uint16 + DataTexture for the shaders};
// when the last line is done the buffers are swapped in one go, so readers never see a half-written map. A new sweep starts
// only when the sun has moved more than SHADOW_MIN_MOVE since the one in use (plus once when a blend settles), never while
// another is running.
const SHADOW_SLICE_MS = 2, SHADOW_MIN_MOVE = 0.5 * DEG, SHADOW_NONE = -5000;
const shadowBufs = [];                                   // [{ S, half, tex }, ...] double buffer, allocated by the first sweep
let shadowS = null, shadowFront = -1, shadowJob = null;  // shadowS = Float32 map of the front buffer (read by sunVisibility)
let shadowRowA = null, shadowRowB = null;                // running max(terrain, shadow) of the upstream line (ping-pong)
const shadowSun = new THREE.Vector3();                   // sun direction the front map was computed for
function shadowBegin() {
  const w = ctx.world, W = w.W, H = w.H, sun = SUN_DIR, hx = Math.hypot(sun.x, sun.z);
  if (!shadowBufs.length) {
    for (let b = 0; b < 2; b++) {
      const half = new Uint16Array(W * H), tex = new THREE.DataTexture(half, W, H, THREE.RedFormat, THREE.HalfFloatType);
      tex.magFilter = tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      shadowBufs.push({ half, tex });   // (no Float32 twin: 8.7 M cells; sunVisibility decodes the halves)
    }
    shadowRowA = new Float32Array(Math.max(W, H)); shadowRowB = new Float32Array(Math.max(W, H));
    ATM_UNIFORMS.atmShadowXf.value.set(1 / w.WM, 1 / w.DM, -w.X0 / w.WM, -w.Z0 / w.DM);
  }
  const bi = shadowFront === 0 ? 1 : 0, job = { bi, buf: shadowBufs[bi], sun: sun.clone(), fill: null, t: 0 };
  if (sun.y <= 0.002 || hx < 1e-4) job.fill = sun.y <= 0.002 ? 9000 : SHADOW_NONE;   // sun set: all shadow; straight overhead: none
  else {
    const tanEl = sun.y / hx, sx = sun.x / hx, sz = sun.z / hx, xMajor = Math.abs(sx) >= Math.abs(sz);
    // step one cell along the major axis towards the sun; fractional step along the minor axis (floor(mi + dMin) = mi + io)
    const dMin = xMajor ? sz / Math.abs(sx) : sx / Math.abs(sz), io = Math.floor(dMin);
    Object.assign(job, {
      nMaj: xMajor ? W : H, nMin: xMajor ? H : W, sMaj: xMajor ? 1 : W, sMin: xMajor ? W : 1,
      dMaj: xMajor ? Math.sign(sx) : Math.sign(sz), io, fr: dMin - io, drop: w.cell * Math.hypot(1, dMin) * tanEl,
    });
  }
  shadowJob = job;
}
// advance the running sweep by ~budgetMs (Infinity = to the end); swaps the buffers when it is complete
function shadowStep(budgetMs) {
  const job = shadowJob, { half } = job.buf, toHalf = THREE.DataUtils.toHalfFloat;
  if (job.fill !== null) { half.fill(toHalf(job.fill)); return shadowSwap(); }
  const h = ctx.world.hts, { nMaj, nMin, sMaj, sMin, dMaj, io, fr, drop } = job, a0 = 1 - fr, NONE = SHADOW_NONE, hNone = toHalf(NONE);
  const lo = Math.max(0, -io), hi = Math.min(nMin - 1, nMin - 2 - io);   // cells whose two upstream samples both exist
  const t0 = performance.now();
  let prev = job.t & 1 ? shadowRowB : shadowRowA, next = job.t & 1 ? shadowRowA : shadowRowB, t = job.t;
  do {   // line by line, starting at the sun side so the upstream line is already done
    const maj = dMaj > 0 ? nMaj - 1 - t : t, up = maj + dMaj, edge = up < 0 || up >= nMaj;
    for (let mi = 0, k = maj * sMaj; mi < nMin; mi++, k += sMin) {
      const s = Math.fround(edge || mi < lo || mi > hi ? NONE : prev[mi + io] * a0 + prev[mi + io + 1] * fr - drop);
      half[k] = s === NONE ? hNone : toHalf(s > 9000 ? 9000 : s < NONE ? NONE : s);
      const hk = h[k]; next[mi] = hk > s ? hk : s;   // max(terrain, shadow height) = what the next line sees
    }
    const sw = prev; prev = next; next = sw;
  } while (++t < nMaj && performance.now() - t0 < budgetMs);
  job.t = t;
  if (t >= nMaj) shadowSwap();
}
function shadowSwap() {
  const job = shadowJob; shadowJob = null;
  shadowFront = job.bi; shadowS = job.buf.half; shadowSun.copy(job.sun);
  job.buf.tex.needsUpdate = true;
  ATM_UNIFORMS.atmShadowTex.value = job.buf.tex;
}
// synchronous full sweep (first frame, instant time-of-day jumps)
function computeShadowNow() { shadowBegin(); shadowStep(Infinity); }
// per frame: start a sweep when the sun has moved enough (or once more when a blend settles), then advance the running one
function shadowUpdate(settled) {
  if (!shadowJob) {
    const moved = SUN_DIR.angleTo(shadowSun);
    if (moved > SHADOW_MIN_MOVE || (settled && moved > 1e-4)) shadowBegin();
  }
  if (shadowJob) shadowStep(SHADOW_SLICE_MS);
}
// direct-sun visibility (0..1) of a world point, from the terrain shadow map (CPU twin of atmSunVis)
export function sunVisibility(x, y, z) {
  if (!shadowS) return 1;
  const w = ctx.world, fi = Math.max(0, Math.min(w.W - 1.001, (x - w.X0) / w.cell - 0.5)), fj = Math.max(0, Math.min(w.H - 1.001, (z - w.Z0) / w.cell - 0.5));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * w.W + i, S = shadowS, f = THREE.DataUtils.fromHalfFloat;
  const s = (f(S[k]) * (1 - a) + f(S[k + 1]) * a) * (1 - b) + (f(S[k + w.W]) * (1 - a) + f(S[k + w.W + 1]) * a) * b;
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
let eff = null;   // cur with the weather applied (what the uniforms and lights show)
let fromP = null, toP = PRESETS[0], todIdx = 0, blend = 1, envT = 0, envDirty = true, transSecs = 3;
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
  if (secs <= 0) { applyPreset(toP); shadowJob = null; computeShadowNow(); envDirty = true; }
  timeOfDay.index = i;
}
// T key (graphics.js): next preset, remembered in the save profile (settings.tod); setTimeOfDay itself never saves (combat night, hangar)
export const cycleTimeOfDay = () => { setTimeOfDay(todIdx + 1, 3); save.set('settings.tod', PRESETS[todIdx].name); return PRESETS[todIdx].name; };
export const consumeEnvDirty = () => { const d = envDirty; envDirty = false; return d; };

// ---- weather overlay: weather.js blends the fields of WX (neutral values = clear weather, the presets above unchanged) and
// calls refreshAtmosphere(); applyPreset() applies them on top of the time-of-day preset. All multipliers are relative.
export const WX = {
  betaMul: 1, scaleMul: 1, sunMul: 1, ambMul: 1, expMul: 1, envMul: 1,
  grey: 0,                       // overcast: sky + haze colours towards a neutral grey of the same brightness
  zenTint: [1, 1, 1],            // multiplies the zenith colour (deep Föhn blue)
  cloud: [0.3, 3000, 1700, 0.4, 0], cloudW: 0,   // cumulus override [coverage, base, thickness, darkness, overcast sheet 0..1] + weight
  cirrusMul: 1,
  fogTop: 1100, fog: 0, fogLow: 1 / 1500,     // inversion fog sea: top (m), amount, extinction below the fog base (1/m)
  deckBase: 2000, deckTop: 2600, deckFog: 0, deckSun: 0,   // overcast deck: fog inside, direct-sun loss below it
  snowLine: 1300, snow: 0,       // fresh snow on the terrain above snowLine
  flash: 0,                      // lightning (HDR ambient flash)
};
// CPU twin of atmWxSun: direct sunlight left at height y under the fog sea / overcast deck
export function wxSunFactor(y) {
  const s = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  let f = 1;
  if (WX.fog > 0) f *= 1 - WX.fog * (1 - s(WX.fogTop - 260, WX.fogTop - 50, y));
  if (WX.deckSun > 0) f *= 1 - WX.deckSun * (1 - s(WX.deckBase - 250, WX.deckBase + 150, y));
  return f;
}
export function refreshAtmosphere(env = false) { if (cur.sun) applyPreset({ ...cur }); if (env) envDirty = true; }
const greyOf = (c, g, k = 1) => {
  if (g <= 0) return c;
  const l = (c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722) * k;
  return [c[0] + (l * 0.97 - c[0]) * g, c[1] + (l - c[1]) * g, c[2] + (l * 1.04 - c[2]) * g];
};
function wxModify(p) {
  const W = WX, e = { ...p }, g = W.grey, k = p.greyK ?? 1;   // greyK: an overcast sky is brighter than the clear one (LOOK presets)
  e.sunI = p.sunI * W.sunMul;
  e.zenith = greyOf(p.zenith.map((v, i) => v * W.zenTint[i]), g, 1.6);
  e.horSun = greyOf(p.horSun, g, k); e.horAnti = greyOf(p.horAnti, g, k); e.belt = p.belt.map(v => v * (1 - g));
  e.hiSun = greyOf(p.hiSun, g);
  e.hemi = p.hemi * (1 + (k - 1) * 0.6 * g); e.beta = p.beta.map(v => v * W.betaMul * (1 + (k - 1) * g)); e.scale = p.scale * W.scaleMul;
  e.mie = [p.mie[0] * (1 - 0.6 * g), p.mie[1], p.mie[2] * (1 - g), p.mie[3]];
  e.ambSky = greyOf(p.ambSky, g * 0.7).map(v => v * W.ambMul * (1 + (k - 1) * g) + W.flash * 1.6);
  e.ambGround = p.ambGround.map(v => v * W.ambMul + W.flash * 0.5);
  e.alpen = p.alpen.map(v => v * W.sunMul);
  e.cloud = p.cloud.map((v, i) => v + (W.cloud[i] - v) * W.cloudW);
  e.cirrus = [p.cirrus[0] * W.cirrusMul, p.cirrus[1]];
  e.exposure = p.exposure * W.expMul; e.env = p.env * W.envMul;
  return e;
}
function applyPreset(p0) {
  Object.assign(cur, p0);
  const p = wxModify(p0);
  eff = p;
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
  // cumulus ground shadows: none under an overcast sheet (the deck dims the sun itself), without cumulus, or with the sun
  // near the horizon (the shadows of clouds 50+ km away would land here)
  U.atmCirrus.value.w = cloudShadow.on ? cloudShadow.strength * (1 - Math.min(1, p.cloud[4] ?? 0)) * Math.max(0, Math.min(1, p.cloud[0] / 0.1))
    * Math.max(0, Math.min(1, (SUN_DIR.y - 0.035) / 0.09)) : 0;
  U.atmShape.value.set(p.glow ?? 1, p.band ?? 1, (p.ray ?? 0) * (1 - 0.5 * WX.grey), U.atmShape.value.w);
  U.atmFogSea.value.set(WX.fogTop, WX.fog, WX.fogLow, (p.side ?? 0) * (1 - WX.grey));
  U.atmDeck.value.set(WX.deckBase, WX.deckTop, WX.deckFog, WX.deckSun);
  U.atmWx.value.set(WX.snowLine, WX.snow, WX.flash, p.cloud[4] ?? 0);
  timeOfDay.name = p.name; timeOfDay.nightFactor = p.night; timeOfDay.exposure = p.exposure; timeOfDay.envIntensity = p.env;
  const hz = p.horSun.map((v, i) => (v + p.horAnti[i]) / 2);   // legacy fog colour: horizon haze 90° from the sun (sRGB)
  FOG.setRGB(hz[0], hz[1], hz[2], THREE.LinearSRGBColorSpace);
}

let sky, sunLight, hemi;
export function initSky() {
  const { scene } = ctx;
  const q = new URLSearchParams(location.search).get('tod') || save.get('settings.tod');   // ?tod= wins over the saved preset (T)
  const qi = q ? PRESETS.findIndex(p => p.name.toLowerCase().replace(/\s/g, '').startsWith(q.toLowerCase().replace(/[\s_-]/g, ''))) : -1;
  todIdx = qi >= 0 ? qi : 0; timeOfDay.index = todIdx;
  applyPreset(PRESETS[todIdx]); toP = PRESETS[todIdx];
  computeShadowNow(); buildHeightTex();
  scene.fog = new THREE.Fog(FOG, 7000, 34000);   // only switches USE_FOG on; colour/range are ignored by our chunks
  hemi = new THREE.HemisphereLight(0xcfe0ff, 0x56604a, 1.0);
  scene.add(hemi);
  sunLight = new THREE.DirectionalLight(0xffffff, 3.0);
  scene.add(sunLight); scene.add(sunLight.target);
  ctx.sunLight = sunLight; ctx.hemiLight = hemi;
  sky = new THREE.Mesh(new THREE.SphereGeometry(100000, 48, 24), makeSkyMaterial(1, true));
  sky.renderOrder = SKY_ORDER; sky.frustumCulled = false; scene.add(sky);   // after the opaque geometry, before transparents
  updateLights();
}

function updateLights() {
  const cam = ctx.camera, p = eff || cur, pp = ctx.plane?.pos || cam.position;
  const sv = sunVisibility(pp.x, pp.y, pp.z) * wxSunFactor(pp.y);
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
  hemi.intensity = Math.PI * p.ambSky[2] * (p.hemi ?? 1.4);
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
    if ((envT -= dt) <= 0 || blend >= 1) { envT = 0.35; envDirty = true; }   // graphics.js rebuilds the env map (throttled)
  }
  shadowUpdate(blend >= 1);
  ATM_UNIFORMS.atmCirrus.value.z += dt;
  if (LOOK) ATM_UNIFORMS.atmShape.value.w = Math.exp(-Math.max(0, cam.position.y - 600) / 9000);
  sky.position.copy(cam.position);
  updateLights();
  if ((scanT -= dt) <= 0) { scanT = 1; wrapForeignMaterials(ctx.scene); }
}
