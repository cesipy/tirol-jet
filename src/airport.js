// Innsbruck Airport (LOWI) RWY 08/26 (optional module): pavement, ICAO markings and airfield lighting.
//  · One pavement mesh (runway 45 m + 7.5 m shoulders, turn pads, taxiways, aprons) draped on the exact rendered terrain
//    triangles (+0.17..0.25 m; logarithmic depth buffer). MeshStandardMaterial + onBeforeCompile: procedural asphalt canvas
//    texture (aggregate, patches, sealed cracks), concrete slabs on the aprons, tyre rubber in the touchdown zones and
//    wet-look roughness patches. ALL markings are procedural in the fragment shader in runway / taxiway / apron coordinates
//    (vertex attribute aMk) with analytic box filtering (fwidth) -> no shimmer at grazing angles, no extra draw calls:
//    threshold piano keys, designators "08"/"26" (canvas glyph texture), centreline dashes, aiming point, touchdown zone,
//    edge lines; taxiway centrelines + runway-holding positions (pattern A); apron taxilane, stand lead-ins, stop bars.
//  · One THREE.Points for all lights (HDR colours -> bloom): edge (white, yellow caution zone), centreline (white / red-white /
//    red), threshold green / end red + wing bars, RWY 26 approach lights with crossbar + sequenced flashers, PAPI at both
//    ends (red/white from the camera's elevation angle, computed in the vertex shader), blue taxiway edge lights.
//    Bidirectional colours are chosen per light in the shader from the camera side -> no per-frame CPU work.
//    Intensity ramps with ctx.timeOfDay.nightFactor.
//  · Layout (taxiways, aprons) measured from the hi-res orthophoto in a fixed frame (F) so it stays on the photo / OSM
//    buildings even if world.RUNWAY moves; the runway itself always follows world.RUNWAY (physics).
//  · Buildings: the terminal, hangars and tower exist in OSM (buildings.js); boxes are only added as a fallback when no
//    building is found there once ctx.buildings is ready (or BUILDINGS data is missing).
// Draw calls: 2 (3 with the fallback boxes). ~5 k triangles, ~500 points.
import { ctx, THREE, DEG } from './ctx.js';
import { noiseTex } from './sky.js';
import { PAPI_26, PAPI_08, PAPI_DIST } from './progress.js';

const HALF_W = 22.5, SH_W = 7.5;
export const LIFT = { rw: 0.25, pad: 0.22, tw: 0.2, twb: 0.19, ap: 0.17 };
const TEX_M = 20;                                  // asphalt texture tile (m)
// fixed layout frame F (along = from the 08 threshold, across = south), the RUNWAY line as first measured
export const F_A = [47.25914, 11.33154], F_B = [47.26176, 11.35763];   // (exported: airtraffic.js taxi routes)
export const TAXIWAYS = [   // F-frame polylines [along, across]; w = half width; clip = starts on the runway
  { pts: [[392, 0], [403, 38], [420, 62], [535, 205], [556, 231], [592, 249], [640, 256], [1150, 256]], w: 9, fillet: 12, clip: true },
  { pts: [[1005, 250], [1005, 300]], w: 8, fillet: 0, branch: true },
  { pts: [[1597, 0], [1597, 241]], w: 10, fillet: 10, clip: true },
  { pts: [[1287, 0], [1287, -149]], w: 8, fillet: 8, clip: true },
];
export const APRONS = [
  { a0: 1145, a1: 1690, c0: 237, c1: 342, stands: true },
  { a0: 995, a1: 1145, c0: 290, c1: 342 },
  { a0: 1090, a1: 1300, c0: -200, c1: -145 },
];
const FALLBACK_BOXES = [   // F frame: along0, along1, across0, across1, height (from OSM footprints)
  [1273, 1586, 354, 405, 16], [871, 947, 359, 408, 19], [987, 1059, 368, 409, 11], [1064, 1132, 367, 409, 11],
  [1139, 1206, 365, 408, 11], [1552, 1564, 377, 389, 30],
];

let R, L, dir, nrm, FA, Fdir, Fn, TH, pave, lights, lightMat, fallbackDone = false, checkT = 0;

// ------------------------------------------------------------------------------------------------ helpers
export function makeTH(w) {   // exact height of the rendered terrain triangles (same diagonal split as world.buildTerrain)
  const { hts, W, H, cell, X0, Z0 } = w;
  return (x, z) => {
    let fi = (x - X0) / cell - 0.5, fj = (z - Z0) / cell - 0.5;
    fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
    const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
    if (a + b <= 1) return hts[k] + (hts[k + 1] - hts[k]) * a + (hts[k + W] - hts[k]) * b;
    return hts[k + W + 1] + (hts[k + W] - hts[k + W + 1]) * (1 - a) + (hts[k + 1] - hts[k + W + 1]) * (1 - b);
  };
}
const rwXZ = (s, t) => [R.a.x + dir.x * s + nrm.x * t, R.a.z + dir.z * s + nrm.z * t];
const fXZ = (al, ac) => [FA.x + Fdir.x * al + Fn.x * ac, FA.z + Fdir.z * al + Fn.z * ac];
const toRw = (x, z) => { const rx = x - R.a.x, rz = z - R.a.z; return [rx * dir.x + rz * dir.z, rx * nrm.x + rz * nrm.z]; };
const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ------------------------------------------------------------------------------------------------ textures
const PAVE_OLD = /[?&]pave=0/.test(location.search);   // the look before, to compare
function makeAsphalt(N = 1024) {
  const c = document.createElement('canvas'); c.width = c.height = N;
  const g = c.getContext('2d'), img = g.createImageData(N, N), d = img.data;
  let seed = 9173; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const vnoise = f => {   // tileable smooth value noise, f cells per tile
    const G = new Float32Array(f * f).map(rnd);
    return (x, y) => {
      const fx = x / N * f, fy = y / N * f, i = Math.floor(fx), j = Math.floor(fy);
      let a = fx - i, b = fy - j; a = a * a * (3 - 2 * a); b = b * b * (3 - 2 * b);
      const v = (k, l) => G[((l % f) + f) % f * f + ((k % f) + f) % f];
      return (v(i, j) * (1 - a) + v(i + 1, j) * a) * (1 - b) + (v(i, j + 1) * (1 - a) + v(i + 1, j + 1) * a) * b;
    };
  };
  const n1 = vnoise(6), n2 = vnoise(24), n3 = vnoise(96);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let v = 114 + (n1(x, y) - 0.5) * 16 + (n2(x, y) - 0.5) * 12 + (n3(x, y) - 0.5) * 10 + (rnd() - 0.5) * 18;
    const r = rnd();
    if (r < 0.05) v += 20 + rnd() * 45;          // light aggregate stones
    else if (r < 0.11) v -= 12 + rnd() * 22;     // voids / dark binder
    const k = (y * N + x) * 4;
    d[k] = Math.max(0, Math.min(255, v + 1)); d[k + 1] = Math.max(0, Math.min(255, v)); d[k + 2] = Math.max(0, Math.min(255, v - 2)); d[k + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  // repair patches (runway-aligned rectangles) and tar-sealed cracks, kept off the tile border
  for (let p = 0; p < 3; p++) {
    const w = 80 + rnd() * 220, h = 50 + rnd() * 150, x = 40 + rnd() * (N - 80 - w), y = 40 + rnd() * (N - 80 - h);
    g.fillStyle = rnd() < 0.6 ? 'rgba(30,30,32,0.1)' : 'rgba(200,200,195,0.05)';
    g.fillRect(x, y, w, h);
    g.strokeStyle = 'rgba(15,15,15,0.14)'; g.lineWidth = 1.5; g.strokeRect(x, y, w, h);
  }
  g.lineCap = 'round';
  for (let k = 0; k < (PAVE_OLD ? 7 : 2); k++) {   // (joints and seals come from the shader)
    let x = 60 + rnd() * (N - 120), y = 60 + rnd() * (N - 120), a = rnd() * Math.PI * 2;
    g.strokeStyle = 'rgba(12,12,12,0.3)'; g.lineWidth = 1.5 + rnd() * 1.5; g.beginPath(); g.moveTo(x, y);
    for (let s = 0; s < 22; s++) {
      a += (rnd() - 0.5) * 0.9; x = Math.max(20, Math.min(N - 20, x + Math.cos(a) * 9)); y = Math.max(20, Math.min(N - 20, y + Math.sin(a) * 9));
      g.lineTo(x, y);
    }
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = Math.min(16, ctx.renderer.capabilities.getMaxAnisotropy());
  return t;
}
// "08" (left half) and "26" (right half); each half = 10 m x 10 m, digits 9 m tall x 3 m wide (ICAO)
function makeDigits() {
  const c = document.createElement('canvas'); c.width = 512; c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, 512, 256);
  g.fillStyle = '#fff'; g.font = 'bold 200px "DIN Condensed", "Arial Narrow", Helvetica, Arial, sans-serif';
  g.textBaseline = 'alphabetic';
  const ppm = 25.6;
  ['08', '26'].forEach((str, h) => {
    [...str].forEach((ch, i) => {
      const m = g.measureText(ch);
      const gw = (m.actualBoundingBoxRight + m.actualBoundingBoxLeft) || 100, gh = (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) || 140;
      const x0 = h * 256 + (5 + (i ? 0.75 : -3.75)) * ppm, y0 = (10 - 9.5) * ppm;   // 0.5 m margin at the top
      g.save();
      g.translate(x0, y0); g.scale(3 * ppm / gw, 9 * ppm / gh);
      g.fillText(ch, m.actualBoundingBoxLeft || 0, m.actualBoundingBoxAscent || gh);
      g.restore();
    });
  });
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = Math.min(16, ctx.renderer.capabilities.getMaxAnisotropy());
  return t;
}

// ------------------------------------------------------------------------------------------------ pavement shader
const PAVE_PARS = /* glsl */`
uniform sampler2D uDigits, uNoiseA;
uniform float uLen;
uniform vec2 uCl;
varying vec4 vMk;
float aCov(float x, float a, float b, float w) { return clamp((min(x + 0.5 * w, b) - max(x - 0.5 * w, a)) / w, 0.0, 1.0); }
float aStrF(float x, float P, float D) { float k = floor(x / P); return k * D + min(x - k * P, D); }
float aH(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float aStr(float x, float P, float D, float w) { return (aStrF(x + 0.5 * w, P, D) - aStrF(x - 0.5 * w, P, D)) / w; }
`;
const PAVE_MAIN = /* glsl */`
float apRough = 0.9;
{
  vec2 rw = vMapUv * ${TEX_M.toFixed(1)};
  float nMid = dot(texture2D(uNoiseA, rw / 61.0), vec4(0.5, 0.25, 0.15, 0.1));
  float nLo = dot(texture2D(uNoiseA, rw / 347.0 + 0.31), vec4(0.5, 0.25, 0.15, 0.1));
  float nFin = dot(texture2D(uNoiseA, rw / 5.3 + 0.13), vec4(0.1, 0.2, 0.3, 0.4));
  vec2 q = vMk.xy;
  vec2 fw = max(fwidth(q), vec2(1e-3));
  float kind = vMk.z;
  bool eastE = q.x > uLen * 0.5;
  float dd = eastE ? uLen - q.x : q.x;
  float tt = eastE ? -q.y : q.y;
  vec2 gUv = vec2(clamp((tt + 5.0) / 10.0, 0.001, 0.999) * 0.5 + (eastE ? 0.5 : 0.0), clamp((dd - 47.5) / 10.0, 0.001, 0.999));
  float glyph = texture2D(uDigits, gUv).r;
  vec3 col = diffuseColor.rgb;
  float lum = dot(col, vec3(0.3, 0.59, 0.11));
  float white = 0.0, yellow = 0.0, rubber = 0.0;
  if (kind < 0.5) {                                   // ---- runway (s, t), turn pads
    float s = q.x, at = abs(q.y), d = dd;
    float inRw = aCov(s, 0.0, uLen, fw.x);
    col *= mix(1.0, 1.25, aCov(at, 22.5, 30.5, fw.y));                          // weathered shoulders
    #ifdef PAVE_OLD
    rubber = smoothstep(11.0, 3.5, at) * smoothstep(80.0, 260.0, d) * (1.0 - smoothstep(600.0, 1050.0, d)) * (0.45 + 0.55 * nMid) * inRw;
    col *= (1.0 - 0.62 * rubber) * (1.0 - 0.1 * smoothstep(9.0, 2.0, at) * inRw);
    #else
    // paver lanes (3.75 m) laid in sections, each with its own tone; bitumen along the joints, day joints across
    float wob = (nFin - 0.5) * 0.25, ly = q.y + 30.0 + wob * 0.4, lane = floor(ly / 3.75), sec = floor((s + lane * 37.0) / 190.0);
    float lf = 1.0 - smoothstep(0.4, 2.5, fw.y);
    col *= 1.0 + (aH(vec2(lane, sec)) - 0.5) * 0.22 * lf;
    float seal = aStr(ly + 0.05, 3.75, 0.1, fw.y) * (0.45 + 0.55 * step(0.35, aH(vec2(lane, sec + 9.0)))) + aStr(s + lane * 37.0 + wob, 190.0, 0.12, fw.x);
    // repairs: darker rectangles with a sealed rim
    vec2 pc = vec2(floor(s / 17.0), lane); float ph = aH(pc + 3.7);
    if (ph > 0.945) { vec2 pq = vec2(s - pc.x * 17.0, ly - lane * 3.75); float x1 = 5.0 + 11.0 * aH(pc), y1 = 1.4 + 2.2 * aH(pc + 1.3);
      float ins = aCov(pq.x, 1.0, x1, fw.x) * aCov(pq.y, 0.1, y1, fw.y), core = aCov(pq.x, 1.08, x1 - 0.08, fw.x) * aCov(pq.y, 0.18, y1 - 0.08, fw.y); col *= 1.0 - ins * (ph > 0.972 ? 0.3 : -0.14); seal += ins - core; }
    seal = clamp(seal, 0.0, 1.0); col *= 1.0 - 0.5 * seal;
    // rubber: hundreds of single strokes, 20-90 m long, on the wheel tracks of the touchdown zones; darkest at 250-500 m
    vec4 st1 = texture2D(uNoiseA, vec2(s / 900.0, q.y / 11.0)), st2 = texture2D(uNoiseA, vec2(s / 2100.0 + 0.4, q.y / 23.0 + 0.3));
    float tdz = smoothstep(60.0, 300.0, d) * (1.0 - smoothstep(520.0, 1100.0, d)), trk = exp(-pow((at - 3.6) / 2.4, 2.0)) + 0.45 * exp(-pow(at / 1.2, 2.0));
    float strk = smoothstep(0.42, 0.72, dot(st1, vec4(0.1, 0.2, 0.3, 0.4))) , wide = smoothstep(0.4, 0.75, st2.a * 0.6 + st2.b * 0.4);
    rubber = clamp(tdz * trk * (0.42 + 0.5 * strk + 0.35 * wide * (nMid + 0.3)) + tdz * strk * wide * 0.55 * smoothstep(13.0, 6.0, at), 0.0, 1.0) * inRw;
    col *= (1.0 - 0.72 * rubber) * (1.0 - 0.13 * exp(-pow((at - 3.6) / 2.6, 2.0)) * inRw);
    #endif
    white += aCov(at, 21.6, 22.5, fw.y) * inRw;                                   // edge lines 0.9 m
    white += aCov(d, 6.0, 36.0, fw.x) * aStr(at - 1.8, 3.4, 1.7, fw.y) * aCov(at, 1.8, 22.2, fw.y);   // 12 piano keys
    white += glyph * aCov(d, 47.5, 57.5, fw.x) * aCov(tt, -5.0, 5.0, fw.y);      // designator
    white += aCov(q.y, -0.45, 0.45, fw.y) * aStr(s - uCl.x, 50.0, 30.0, fw.x) * aCov(s, uCl.x, uCl.y, fw.x);   // centreline 30/20
    white += aCov(d, 300.0, 345.0, fw.x) * aCov(at, 10.0, 18.0, fw.y);            // aiming point
    float tz = aStr(at - 10.0, 3.3, 1.8, fw.y);                                   // touchdown zone pairs
    white += tz * aCov(at, 10.0, 19.9, fw.y) * aCov(d, 150.0, 172.5, fw.x);
    white += tz * aCov(at, 10.0, 16.6, fw.y) * (aCov(d, 450.0, 472.5, fw.x) + aCov(d, 600.0, 622.5, fw.x));
    white += tz * aCov(at, 10.0, 13.3, fw.y) * (aCov(d, 750.0, 772.5, fw.x) + aCov(d, 900.0, 922.5, fw.x));
    #ifdef PAVE_OLD
    apRough = mix(0.92, 0.6, rubber);
    #else
    if (at > 29.0 && fw.y < 0.6 && at > 29.9 - 0.75 * nFin) discard;            // grass grows into the edge
    apRough = mix(0.84 + (nFin - 0.5) * 0.12, 0.52, max(rubber, seal * 0.8));
    #endif
  } else if (kind < 1.5) {                            // ---- taxiway (s - s_hold, t), w = half width
    float s = q.x;
    col *= mix(1.0, 1.15, smoothstep(vMk.w - 2.5, vMk.w - 0.5, abs(q.y)));
    yellow += aCov(q.y, -0.15, 0.15, fw.y);
    float span = aCov(q.y, -vMk.w + 0.8, vMk.w - 0.8, fw.y);
    yellow += span * (aCov(s, 0.3, 0.6, fw.x) + aCov(s, 0.9, 1.2, fw.x));                                        // solid
    yellow += span * (aCov(s, -0.9, -0.6, fw.x) + aCov(s, -0.3, 0.0, fw.x)) * aStr(q.y + 100.0, 2.0, 1.0, fw.y);  // dashed
    apRough = 0.9;
    #ifndef PAVE_OLD
    if (fw.y < 0.6 && abs(q.y) > vMk.w - 0.65 * nFin) discard;
    { vec4 st = texture2D(uNoiseA, vec2(s / 700.0, q.y / 9.0 + 0.2)); float tr = exp(-pow((abs(q.y) - 2.9) / 0.9, 2.0)) + 0.6 * exp(-q.y * q.y * 3.0);   // tyre tracks
      col *= 1.0 - tr * (0.1 + 0.28 * smoothstep(0.4, 0.7, st.a * 0.6 + st.b * 0.4)); float sl = aStr(q.y + 0.04 + (nFin - 0.5) * 0.12, 4.5, 0.08, fw.y); col *= 1.0 - 0.42 * sl; apRough = 0.84 - 0.2 * tr; }
    #endif
  } else {                                            // ---- apron (x, y), w = length (stands) or 0
    float x = q.x, y = q.y;
    col = vec3(0.30, 0.295, 0.28) * mix(1.0, lum / 0.13, 0.3) * (0.88 + 0.24 * nMid);
    #ifndef PAVE_OLD
    { vec2 sb = floor(vec2(x, y) / 5.0); col *= 1.0 + (aH(sb) - 0.5) * 0.2 * (1.0 - smoothstep(0.6, 3.0, max(fw.x, fw.y))); }   // each slab its own tone
    #endif
    float joint = max(aStr(x + 0.04, 5.0, 0.08, fw.x), aStr(y + 0.04, 5.0, 0.08, fw.y));
    col *= 1.0 - 0.3 * joint;
    col *= 1.0 - 0.25 * smoothstep(0.62, 0.8, dot(texture2D(uNoiseA, rw / 23.0 + 0.7), vec4(0.5, 0.25, 0.15, 0.1)));   // oil stains
    if (vMk.w > 0.0) {
      yellow += aCov(y, 18.85, 19.15, fw.y) * aCov(x, 0.0, vMk.w, fw.x);                          // taxilane
      float k = x - 40.0, m = k - 45.0 * floor(k / 45.0 + 0.5);
      float onS = aCov(x, 17.0, vMk.w - 17.0, fw.x);
      yellow += aCov(m, -0.15, 0.15, fw.x) * aCov(y, 19.0, 78.0, fw.y) * onS;                     // lead-in
      yellow += aCov(m, -3.0, 3.0, fw.x) * aCov(y, 78.0, 78.45, fw.y) * onS;                      // stop bar
    }
    apRough = 0.8;
  }
  #ifdef PAVE_OLD
  float wear = 0.78 + 0.22 * smoothstep(0.3, 0.7, nMid);
  #else
  float wear = (0.72 + 0.28 * smoothstep(0.3, 0.7, nMid)) * mix(1.0, 0.7 + 0.3 * smoothstep(0.3, 0.5, nFin) * (0.6 + 0.8 * lum / 0.16), 1.0 - smoothstep(0.03, 0.3, fw.y)) * (1.0 - 0.25 * smoothstep(0.1, 0.02, lum));   // chipped paint
  #endif
  white = clamp(white, 0.0, 1.0) * wear; yellow = clamp(yellow, 0.0, 1.0) * wear;
  col = mix(col, vec3(0.62) * (1.0 - 0.6 * rubber), white);
  col = mix(col, vec3(0.60, 0.40, 0.035), yellow);
  apRough = mix(apRough, 0.6, max(white, yellow));
  float wet = smoothstep(0.6, 0.76, nLo) * 0.7;                                  // wet-look patches
  col *= 1.0 - 0.18 * wet;
  apRough = mix(apRough, 0.42, wet);
  diffuseColor.rgb = col;
}
`;
function makePaveMaterial(uni) {
  const m = new THREE.MeshStandardMaterial({ map: makeAsphalt(), roughness: 0.9, metalness: 0, envMapIntensity: 0.55 });
  if (PAVE_OLD) m.color.setRGB(1.24, 1.04, 0.82); else m.color.setRGB(1.06, 0.99, 0.9);   // warm the asphalt against the blue sky ambient
  const atm = THREE.Material.prototype.onBeforeCompile;   // sky.js atmosphere injection (fog chunks -> aerial perspective)
  m.onBeforeCompile = function (sh, r) {
    atm.call(this, sh, r);
    Object.assign(sh.uniforms, uni);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aMk;\nvarying vec4 vMk;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvMk = aMk;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + PAVE_PARS)
      .replace('#include <map_fragment>', '#include <map_fragment>\n' + PAVE_MAIN)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = apRough;');
  };
  if (PAVE_OLD) m.defines = { ...m.defines, PAVE_OLD: '' };
  m.customProgramCacheKey = () => 'airport-pavement';
  m.userData.atmWrapped = true;
  return m;
}

// ------------------------------------------------------------------------------------------------ pavement geometry
function buildPavement() {
  const P = [], UV = [], MK = [], IDX = [];
  const vtx = (x, z, lift, a, b, c, d) => {
    P.push(x, TH(x, z) + lift, z);
    const [s, t] = toRw(x, z); UV.push(s / TEX_M, t / TEX_M);
    MK.push(a, b, c, d);
    return P.length / 3 - 1;
  };
  const tri = (a, b, c) => {   // wind counter-clockwise seen from above (normal +y)
    const ax = P[3 * a], az = P[3 * a + 2], cy = (P[3 * b] - ax) * (P[3 * c + 2] - az) - (P[3 * b + 2] - az) * (P[3 * c] - ax);
    if (cy < 0) IDX.push(a, b, c); else IDX.push(a, c, b);
  };
  const strip = rows => {
    for (let r = 0; r + 1 < rows.length; r++) for (let k = 0; k + 1 < rows[r].length; k++) {
      const a = rows[r][k], b = rows[r][k + 1], c = rows[r + 1][k], d = rows[r + 1][k + 1];
      tri(a, b, d); tri(a, d, c);
    }
  };
  const range = (a, b, step) => { const n = Math.max(1, Math.ceil((b - a) / step)), o = []; for (let i = 0; i <= n; i++) o.push(a + (b - a) * i / n); return o; };
  // runway + shoulders
  const TS = [-30, -22.5, -15, -7.5, 0, 7.5, 15, 22.5, 30];
  strip(range(-90, L + 30, 10).map(s => TS.map(t => { const [x, z] = rwXZ(s, t); return vtx(x, z, LIFT.rw, s, t, 0, 0); })));
  // turn pads on the south side (measured from the photo, relative to the thresholds)
  const pad = (sl, t1) => strip(sl.map(s => [29.5, (29.5 + t1(s)) / 2, t1(s)].map(t => { const [x, z] = rwXZ(s, t); return vtx(x, z, LIFT.pad, s, t, 0, 0); })));
  pad(range(-90, 47, 8), s => s <= 6 ? 65 : 65 - (s - 6) * 35.5 / 41);
  pad(range(L - 111, L + 30, 8), s => s >= L - 63 ? 63 : 29.5 + (s - (L - 111)) * 33.5 / 48);
  // taxiways (ribbons along smoothed polylines)
  const taxiLights = [];
  for (const tw of TAXIWAYS) {
    const curve = new THREE.CatmullRomCurve3(tw.pts.map(([al, ac]) => { const [x, z] = fXZ(al, ac); return new THREE.Vector3(x, 0, z); }), false, 'centripetal');
    const len = curve.getLength(), n = Math.ceil(len / 4), pts = curve.getSpacedPoints(n), ds = len / n;
    let i0 = 0, sEdge = 0, sHold = -1e4;
    if (tw.clip) {
      while (i0 < n && Math.abs(toRw(pts[i0].x, pts[i0].z)[1]) < 18) i0++;
      let k = i0; while (k < n && Math.abs(toRw(pts[k].x, pts[k].z)[1]) < 30) k++; sEdge = k * ds;
      k = i0; while (k < n && Math.abs(toRw(pts[k].x, pts[k].z)[1]) < 90) k++; sHold = k * ds;
    }
    const rows = [];
    for (let i = i0; i <= n; i++) {
      const p = pts[i], q = pts[Math.min(n, i + 1)], o = pts[Math.max(0, i - 1)];
      let tx = q.x - o.x, tz = q.z - o.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const rx = -tz, rz = tx, s = i * ds;
      const w = tw.w + tw.fillet * Math.max(0, Math.min(1, 1 - (s - sEdge) / 35));
      rows.push([-w, 0, w].map(t => vtx(p.x + rx * t, p.z + rz * t, tw.branch ? LIFT.twb : LIFT.tw, s - sHold, t, 1, w)));
      if (s > sEdge + 40) taxiLights.push({ x: p.x, z: p.z, rx, rz, w, s });
    }
    strip(rows);
  }
  // aprons (concrete)
  for (const ap of APRONS) {
    const W = ap.a1 - ap.a0;
    strip(range(ap.c0, ap.c1, 15).map(ac => range(ap.a0, ap.a1, 15).map(al => {
      const [x, z] = fXZ(al, ac); return vtx(x, z, LIFT.ap, al - ap.a0, ac - ap.c0, 2, ap.stands ? W : 0);
    })));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(P.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2));
  g.setAttribute('aMk', new THREE.Float32BufferAttribute(MK, 4));
  g.setIndex(IDX);
  g.computeBoundingSphere();
  return { geometry: g, taxiLights };
}

// ------------------------------------------------------------------------------------------------ lights
const LIGHT_VS = /* glsl */`
attribute vec3 aColF, aColB;
attribute vec4 aPar;           // world size (m), kind (0 steady, 1 PAPI, 2 flasher), PAPI angle (deg), flash phase
uniform float uScale, uMinPx, uI, uTime;
uniform vec2 uDir;
varying vec3 vCol;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  vec3 toCam = cameraPosition - position;
  float hd = max(length(toCam.xz), 0.5), dist = max(length(toCam), 0.5);
  float side = dot(toCam.xz, uDir) / hd;                 // > 0: camera on the +runway-direction (east) side
  vec3 c = mix(aColB, aColF, smoothstep(-0.03, 0.03, side));
  if (aPar.y > 0.5 && aPar.y < 1.5) {                    // PAPI unit: white above its angle, red below
    float e = degrees(atan(toCam.y, hd));
    c *= mix(vec3(1.0, 0.03, 0.015), vec3(1.0, 0.95, 0.88), smoothstep(aPar.z - 0.04, aPar.z + 0.04, e));
    c *= smoothstep(0.93, 0.97, abs(side));
  } else if (aPar.y > 1.5) {                             // sequenced flasher ("rabbit"), twice per second
    float ph = fract(uTime * 2.0 - aPar.w);
    c *= smoothstep(0.07, 0.0, ph) * 3.0;
  }
  float px = aPar.x * uScale / dist;
  // a light smaller than the minimum sprite: keep it visible, but dimmer (point source flux falls with distance)
  vCol = c * uI * pow(clamp(px / uMinPx, 0.12, 1.0), 0.6);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  mv.xyz *= max(0.0, 1.0 - 2.5 / dist);                 // pull towards the camera: depth bias against the pavement
  gl_Position = projectionMatrix * mv;
  gl_PointSize = dot(vCol, vCol) < 1e-6 ? 0.0 : clamp(px, uMinPx, 96.0);
  #ifdef USE_FOG
  vAtmView = mv.xyz;
  #endif
  #include <logdepthbuf_vertex>
}`;
const LIGHT_FS = /* glsl */`
varying vec3 vCol;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float g = exp(-r2 * 9.0) + 0.1 * (1.0 - r2);
  gl_FragColor = vec4(vCol * g, 1.0);
  #if defined( USE_FOG ) && defined( ATM_U )
  // weather only (inversion fog sea, overcast deck): additive light -> transmittance, no haze added (clear air unchanged)
  if (atmFogSea.y > 0.001 || atmDeck.z > 0.001) {
    vec3 o = vAtmView * mat3(viewMatrix); float d = length(o);
    gl_FragColor.rgb *= clamp(atmWxFog(vec3(1.0), cameraPosition, o, d, 1.0) - atmWxFog(vec3(0.0), cameraPosition, o, d, 1.0), 0.0, 1.0);
  }
  #endif
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const C = {   // linear HDR
  W: [7, 6.4, 5.2], Y: [7, 4.6, 1.0], G: [0.5, 7, 2.2], Rd: [7, 0.35, 0.2], B: [0.9, 1.6, 6.5], A: [6, 5.7, 5.1],
  P: [9, 9, 9], F: [10, 10, 11], O: [0, 0, 0],
};
function buildLights(taxiLights) {
  const q = ctx.quality || {}, lvl = q.level || 'medium';
  const pos = [], cF = [], cB = [], par = [];
  const add = (x, z, h, f, b, size, kind = 0, ang = 0, ph = 0) => {
    pos.push(x, TH(x, z) + h, z); cF.push(...f); cB.push(...b); par.push(size, kind, ang, ph);
  };
  const addRw = (s, t, h, f, b, size, kind, ang, ph) => { const [x, z] = rwXZ(s, t); add(x, z, h, f, b, size, kind, ang, ph); };
  const lw = LIFT.rw;
  // edge lights every <= 60 m, yellow in the last 600 m (caution zone) as seen by the pilot rolling towards that end
  const ne = Math.ceil(L / 60);
  for (let i = 0; i <= ne; i++) {
    const s = L * i / ne;
    for (const t of [-HALF_W - 0.8, HALF_W + 0.8]) addRw(s, t, lw + 0.35, s < 600 ? C.Y : C.W, s > L - 600 ? C.Y : C.W, 0.9);
  }
  // threshold (green, from outside) / runway end (red, from the runway) + green wing bars
  for (const [s, outsideIsF] of [[-1, false], [L + 1, true]]) {
    for (let k = 0; k < 16; k++) {
      const t = -21 + k * 2.8;
      addRw(s, t, lw + 0.2, outsideIsF ? C.G : C.Rd, outsideIsF ? C.Rd : C.G, 0.9);
    }
    for (const sg of [-1, 1]) for (let k = 0; k < 5; k++) addRw(s, sg * (HALF_W + 3 + k * 2.5), 0.4, outsideIsF ? C.G : C.O, outsideIsF ? C.O : C.G, 0.9);
  }
  // centreline lights: white, red/white alternating 900..300 m before the end, red in the last 300 m
  const clStep = lvl === 'high' ? 15 : lvl === 'medium' ? 30 : 0;
  if (clStep) for (let i = 1, s = clStep; s < L - 5; i++, s += clStep) {
    const pat = (toEnd) => toEnd < 300 ? C.Rd : toEnd < 900 ? (i % 2 ? C.Rd : C.W) : C.W;
    addRw(s, 0.6, lw + 0.06, pat(s), pat(L - s), 0.55);
  }
  // RWY 26 approach lights from the east: barrettes every 30 m, crossbar at 300 m, sequenced flashers beyond 210 m
  const N = lvl === 'low' ? 10 : 20, step = lvl === 'low' ? 60 : 30, elev = R.elev;
  for (let k = 1; k <= N; k++) {
    const s = L + step * k, [x0, z0] = rwXZ(s, 0), h = Math.max(0, elev - TH(x0, z0)) + (k <= 1 ? lw + 0.2 : 0.8);
    for (let j = -2; j <= 2; j++) addRw(s, j * 1.05, h, C.A, C.O, 0.9);
    if (s - L === 300) for (const sg of [-1, 1]) for (let j = 0; j < 8; j++) addRw(s, sg * (4.5 + j * 1.5), h, C.A, C.O, 0.9);
    if (s - L >= 210) addRw(s, 0, h + 1.2, C.F, C.O, 1.6, 2, 0, (N * step - (s - L)) / (N * step) * 0.45);
  }
  // PAPI: left of the approaching pilot (26: south, 08: north), PAPI_DIST (320 m) past the threshold; glide path 3.5° on RWY 26
  // (published LOWI value, steeper because of the terrain), 3° on 08 (progress.js PAPI_26 / PAPI_08)
  const ANG = [0.5, 1 / 6, -1 / 6, -0.5];   // inner -> outer, offsets from the glide path angle
  for (let i = 0; i < 4; i++) {
    addRw(L - PAPI_DIST, HALF_W + 15 + 9 * i, 0.9, C.P, C.O, 2.2, 1, PAPI_26 + ANG[i]);
    addRw(PAPI_DIST, -(HALF_W + 15 + 9 * i), 0.9, C.O, C.P, 2.2, 1, PAPI_08 + ANG[i]);
  }
  // blue taxiway edge lights + apron edge
  const tStep = lvl === 'high' ? 30 : lvl === 'medium' ? 60 : 0;
  if (tStep) {
    let next = 0;
    for (const p of taxiLights) {
      if (p.s < next && p.s > 0) continue;
      next = p.s + tStep;
      for (const sg of [-1, 1]) add(p.x + p.rx * sg * (p.w + 1), p.z + p.rz * sg * (p.w + 1), 0.45, C.B, C.B, 0.6);
    }
    const ap = APRONS[0];
    for (let al = ap.a0 + 30; al < ap.a1 - 10; al += tStep) { const [x, z] = fXZ(al, ap.c0 - 1); add(x, z, 0.45, C.B, C.B, 0.6); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aColF', new THREE.Float32BufferAttribute(cF, 3));
  g.setAttribute('aColB', new THREE.Float32BufferAttribute(cB, 3));
  g.setAttribute('aPar', new THREE.Float32BufferAttribute(par, 4));
  g.computeBoundingSphere();
  g.boundingSphere.radius += 50;
  return g;
}

// ------------------------------------------------------------------------------------------------ fallback buildings
function buildFallbackBoxes() {
  const P = [], Cl = [];
  for (const [a0, a1, c0, c1, h] of FALLBACK_BOXES) {
    const cs = [fXZ(a0, c0), fXZ(a1, c0), fXZ(a1, c1), fXZ(a0, c1)];
    const y0 = Math.min(...cs.map(([x, z]) => TH(x, z))) - 0.5, y1 = y0 + 0.5 + h;
    const col = h >= 25 ? [0.55, 0.55, 0.57] : h >= 15 ? [0.6, 0.58, 0.55] : [0.5, 0.52, 0.55];
    const quad = (p, q, r, s, c) => { P.push(...p, ...q, ...r, ...p, ...r, ...s); for (let k = 0; k < 6; k++) Cl.push(...c); };
    for (let k = 0; k < 4; k++) {
      const [ax, az] = cs[k], [bx, bz] = cs[(k + 1) % 4];
      quad([ax, y0, az], [bx, y0, bz], [bx, y1, bz], [ax, y1, az], col);
    }
    const top = cs.map(([x, z]) => [x, y1, z]);
    quad(top[0], top[3], top[2], top[1], col.map(v => v * 0.8));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(Cl, 3));
  g.computeVertexNormals();
  const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }));
  m.name = 'airportFallbackBuildings';
  ctx.scene.add(m);
}
function checkBuildings() {
  if (fallbackDone) return;
  if (!window.BUILDINGS) { fallbackDone = true; buildFallbackBoxes(); return; }
  const B = ctx.buildings;
  if (!B?.query) { if (ctx.deferredReady) { fallbackDone = true; buildFallbackBoxes(); } return; }
  fallbackDone = true;
  const [x, z] = fXZ(1430, 380), found = B.query(x, z, 200);
  if (!found || !found.length) buildFallbackBoxes();
}

// ------------------------------------------------------------------------------------------------ module API
export async function init() {
  const w = ctx.world;
  R = w.RUNWAY; L = R.length;
  dir = R.b.clone().sub(R.a).setY(0).normalize(); nrm = new THREE.Vector3(-dir.z, 0, dir.x);
  FA = w.ll2world(...F_A); Fdir = w.ll2world(...F_B).sub(FA).setY(0).normalize(); Fn = new THREE.Vector3(-Fdir.z, 0, Fdir.x);
  TH = makeTH(w);
  // centreline dashes between the designators, centred on the runway
  const c0 = 69, span = L - 2 * c0, nd = Math.floor((span + 20) / 50), off = (span - (nd * 50 - 20)) / 2;
  const uni = {
    uDigits: { value: makeDigits() }, uNoiseA: { value: noiseTex }, uLen: { value: L },
    uCl: { value: new THREE.Vector2(c0 + off, L - c0 - off) },
  };
  const { geometry, taxiLights } = buildPavement();
  pave = new THREE.Mesh(geometry, makePaveMaterial(uni));
  pave.name = 'airportPavement';
  ctx.scene.add(pave);

  lightMat = new THREE.ShaderMaterial({
    vertexShader: LIGHT_VS, fragmentShader: LIGHT_FS,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uScale: { value: 500 }, uMinPx: { value: 2.2 }, uI: { value: 1 }, uTime: { value: 0 }, uDir: { value: new THREE.Vector2(dir.x, dir.z) } }]),
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: true,   // (fog: sky.js weather layers, see LIGHT_FS)
  });
  lights = new THREE.Points(buildLights(taxiLights), lightMat);
  lights.name = 'airportLights'; lights.renderOrder = -6;   // before the cumulus sprites (-5): clouds and fog layers cover them
  ctx.scene.add(lights);
  ctx.onQualityChange?.push((q, prev) => {
    if (q.level === prev?.level) return;
    const old = lights.geometry; lights.geometry = buildLights(taxiLights); old.dispose();
  });
}

export function update(dt, now) {
  if (!lights) return;
  const U = lightMat.uniforms, r = ctx.renderer, cam = ctx.camera;
  U.uScale.value = r.domElement.height * (ctx.perf?.renderScale ?? 1) / (2 * Math.tan(cam.fov * DEG / 2));   // internal render height (dynamic resolution)
  U.uMinPx.value = 2.2 * (ctx.perf?.renderPR?.() ?? r.getPixelRatio());
  U.uI.value = 0.1 + 0.9 * smooth(0.02, 0.5, ctx.timeOfDay?.nightFactor ?? 0);
  U.uTime.value = now;
  if (!fallbackDone && (checkT -= dt) <= 0) { checkT = 1; checkBuildings(); }
}
