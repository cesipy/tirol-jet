// Traffic (optional module): an alive valley. Cars on the OSM roads, ÖBB trains + Innsbruck trams on the rails, the
// Hungerburgbahn funicular, Nordkettenbahn / Patscherkofelbahn / other cabins on their ropes. (L9, L7 traffic, L2 cabins)
// Data: data/roads.bin + data/roads.json (tools/encode_roads.py, © OpenStreetMap contributors), fetched at init.
//
// Paths: every OSM chain is resampled every D = 10 m (xz arc length) into one RGBA32F data texture (x, y, z, tunnel flag).
//   y = world.heightAt (bridge runs: straight deck between the abutments, or the deck height of the matching
//   ctx.water.bridges station over the Inn); ropes: catenary-ish sag between the pylons with terrain clearance.
// Motion is evaluated entirely in the vertex shaders from (path start texel, samples, s0, signed speed) + uTime:
//   loop mode s = mod(s0 + v·t, L) (cars, trains, gondolas), shuttle mode (jig-back cable cars, funicular) ping-pong with
//   a dwell at the stations. Vehicles are oriented by two lookups (front / back) -> they follow curves and gradients.
// Draw calls (4): 1 THREE.Points with all lights (car head/tail lights - white towards the camera, red away from it -,
//   train head/tail lights; HDR, alpha-blended, faded with nightFactor; aerial perspective via the fog chunks),
//   1 instanced Lambert box mesh for the bodies, re-selected on the CPU every 0.4 s (selectBoxes): the train wagons, trams,
//   funicular cars, cabins / chairs still wider than 1/4 px + the cars within ~2 km of the camera (paths near the camera
//   only), sorted by distance so each shadow cascade draws only the prefix that can shadow its receivers (shadowPass),
//   1 LineSegments for ropes + pylons. Window lights of trains/trams/cabins are emissive at night.
// Counts follow ctx.quality.level: car density 0.3 / 0.55 / 0.8 of the ROAD table over the whole map (~27k / 49k / 71k
//   light points), car bodies 1.2k / 2.5k / 4k near the camera (radius shrinks where the city is denser than the cap).
// ctx.traffic = { ready, stats, timeOffset, paths, bodyMat, uniforms, shadowPass (for streetlife.js), ropes: [{ name, cls, pts: [[x,y,z]...] (rope polyline, both ropes = ±lateral) , lateral }] }
//   (ropes are not collidable yet - a future wire hazard can test against ctx.traffic.ropes)
import { ctx, THREE } from './ctx.js';

const D = 10;                 // path sample spacing (m)
const TW = 2048;              // path texture width (texels)
const DWELL = 40;             // s at each station (shuttle mode)
const Q = new URLSearchParams(location.search);
const LEVEL = {
  low: { dens: 0.3, cars: 40000, boxes: 1200, boxR: 1400 },
  medium: { dens: 0.55, cars: 75000, boxes: 2500, boxR: 2000 },
  high: { dens: 0.8, cars: 110000, boxes: 4000, boxR: 2500 },
};
// The budget is a DENSITY (fraction of the ROAD table below, cars per km), capped by `cars`: a fixed car count spread over
// the whole Innsbruck -> Munich map (8 700 km of roads instead of the core's 1 800 km) left one car every few hundred metres.
// All cars are light points (vertex-shader only, drawn at dusk / night); bodies exist near the camera only (selectBoxes).
const MUNICH = [48.1374, 11.5755], MUNICH_R = 9000;   // urban area: busier main streets, S-Bahn / tram frequencies, DB / MVG liveries
// cars per km per direction (relative, scaled to the budget), default speed m/s, lane half-offset (two-way roads)
const ROAD = {
  0: { dens: 26, v: 33, link: 5, vl: 17 }, 1: { dens: 18, v: 24 }, 2: { dens: 17, v: 15 }, 3: { dens: 12, v: 14 },
  4: { dens: 8, v: 13 }, 5: { dens: 2.5, v: 12 }, 6: { dens: 2.2, v: 8.5 }, 7: { dens: 0.8, v: 5 },
};
// vehicle kinds (shader): 0 car, 1 truck, 2 railjet wagon, 3 regional (Cityjet) wagon, 4 tram, 5 funicular car,
// 6 cable-car cabin, 7 gondola, 8 chair
const MODE_SHUTTLE = 1;

// ------------------------------------------------------------------------------------------------ shared GLSL
const PATH_GLSL = /* glsl */`
uniform highp sampler2D uPath;
uniform float uTime;
const float PD = ${D.toFixed(1)};
const float DWELL = ${DWELL.toFixed(1)};
vec4 pT(float k) { int i = int(k); return texelFetch(uPath, ivec2(i % ${TW}, i / ${TW}), 0); }
vec4 pathAt(float p0, float n, float s) {
  float f = clamp(s / PD, 0.0, n - 1.0001), i0 = floor(f);
  vec4 a = pT(p0 + i0), b = pT(p0 + i0 + 1.0);
  return vec4(mix(a.xyz, b.xyz, f - i0), max(a.w, b.w));
}
// A = (p0, n, s0 | phase, signed speed), along = offset along the travel direction (wagons, lights)
// returns s; dirS = travel direction (+1 along the path), endFade = 0 at the open ends of loop paths
float travel(vec4 A, float mode, float along, out float dirS, out float endFade) {
  float L = (A.y - 1.0) * PD;
  endFade = 1.0;
  if (mode < 0.5) {
    dirS = A.w < 0.0 ? -1.0 : 1.0;
    float s = mod(A.z + A.w * uTime + along * dirS, L);
    endFade = smoothstep(0.0, 25.0, s) * smoothstep(0.0, 25.0, L - s);
    return s;
  }
  float v = abs(A.w), T = L / v, P = 2.0 * (T + DWELL), ph = mod(uTime + A.z, P), u;
  if (ph < T) { u = ph / T; dirS = 1.0; }
  else if (ph < T + DWELL) { u = 1.0; dirS = 1.0; }
  else if (ph < 2.0 * T + DWELL) { u = 1.0 - (ph - T - DWELL) / T; dirS = -1.0; }
  else { u = 0.0; dirS = -1.0; }
  u = mix(u, u * u * (3.0 - 2.0 * u), 0.4);
  return clamp(u * L, 1.0, L - 1.0);
}
`;

// ------------------------------------------------------------------------------------------------ lights (Points)
const LIGHT_VS = /* glsl */`
attribute vec4 aA, aB;      // aB = (lateral, seed, kind 0 car / 1 front-only white / 2 back-only red, along)
uniform float uScale, uMinPx, uI;
varying vec3 vCol;
varying float vK;
#include <common>
${PATH_GLSL}
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  float dirS, fade;
  float s = travel(aA, 0.0, aB.w, dirS, fade);
  vec4 p = pathAt(aA.x, aA.y, s);
  vec3 q = pathAt(aA.x, aA.y, s + 3.0).xyz - pathAt(aA.x, aA.y, s - 3.0).xyz;
  vec2 t = normalize(q.xz + vec2(1e-4, 0.0));
  vec3 pos = p.xyz + vec3(-t.y, 0.0, t.x) * aB.x;
  pos.y += aB.z > 0.5 ? 1.3 : 0.75;
  vec3 toCam = cameraPosition - pos;
  float dist = max(length(toCam), 1.0);
  float facing = dot(t * dirS, toCam.xz / max(length(toCam.xz), 0.5));
  float head = smoothstep(-0.12, 0.12, facing);
  vec3 c;
  if (aB.z < 0.5) c = mix(vec3(1.9, 0.08, 0.035), vec3(2.7, 2.5, 2.15) * (0.55 + 0.45 * max(facing, 0.0)), head);
  else if (aB.z < 1.5) c = vec3(3.0, 2.85, 2.5) * head;
  else c = vec3(1.9, 0.08, 0.04) * (1.0 - head);
  c *= 0.85 + 0.3 * fract(aB.y * 7.31);
  float px = 3.0 * uScale / dist;
  vCol = c * uI * fade * (1.0 - p.w) * pow(clamp(px / uMinPx, 0.15, 1.0), 0.6);
  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  mvPosition.xyz *= max(0.0, 1.0 - (2.0 + dist * 0.003) / dist);   // pull towards the camera: depth bias against the terrain
  gl_Position = projectionMatrix * mvPosition;
  gl_PointSize = dot(vCol, vCol) < 1e-6 ? 0.0 : clamp(px, uMinPx, 14.0);
  vK = mix(0.6, 5.0, smoothstep(2.5, 9.0, gl_PointSize));   // tiny sprites: flat disc (pixel centres miss a narrow peak)
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const LIGHT_FS = /* glsl */`
varying vec3 vCol;
varying float vK;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float g = exp(-r2 * vK);
  gl_FragColor = vec4(vCol, g);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

// ------------------------------------------------------------------------------------------------ bodies (instanced boxes)
// unit box x,z in [-0.5, 0.5], y in [0, 1] with two middle rings at y = 1/3, 2/3 (car bonnet line + cabin base / cabin hanger); flat shaded
const BODY_PARS_V = /* glsl */`
attribute vec4 aA, aB, aS;   // aS = (length, width, height, lift)
attribute vec3 aC;
varying vec3 vBody, vL, vS;
varying float vKind, vShow;
${PATH_GLSL}
`;
const BODY_FRAME = /* glsl */`
  float kind = aB.z, mode = kind > 4.5 && kind < 6.5 ? 1.0 : 0.0;
  float dirS, fade;
  float s = travel(aA, mode, aB.w, dirS, fade);
  float hl = max(aS.x * 0.5, 1.5);
  vec4 pc = pathAt(aA.x, aA.y, s);
  vec3 pf = pathAt(aA.x, aA.y, s + hl).xyz, pb = pathAt(aA.x, aA.y, s - hl).xyz;
  vec3 fw = (pf - pb) * dirS;
  if (kind > 5.5) fw.y = 0.0;                        // cabins hang plumb
  fw = normalize(fw + vec3(1e-5, 0.0, 0.0));
  vec3 rt = normalize(cross(fw, vec3(0.0, 1.0, 0.0)) + vec3(0.0, 0.0, 1e-5)), up = cross(rt, fw);
  vec2 tp = normalize((pf - pb).xz + vec2(1e-5, 0.0));
  vec3 ctr = (kind > 5.5 ? pc.xyz : (pf + pb) * 0.5) + vec3(-tp.y, 0.0, tp.x) * aB.x;
  float vis = fade > 0.02 && pc.w < 0.5 ? 1.0 : 0.0;
  float visR = aB.y > 1.5 ? uParkR : uBoxR;         // aB.y = 2: parked car (streetlife.js), its own radius
  if (kind < 1.5) vis *= 1.0 - smoothstep(visR * 0.8, visR, distance(ctr, cameraPosition));
  vec3 lp = position;
  if (kind < 0.5) {                                // car: body up to the bonnet line, cabin base ring, roof
    if (lp.y > 0.8) { lp.xz *= vec2(0.78, 0.4); lp.z -= 0.05; }
    else if (lp.y > 0.5) { lp.xz *= vec2(0.9, 0.6); lp.z -= 0.05; lp.y = 0.6; }
    else if (lp.y > 0.2) lp.y = 0.55;
  }
  float ly = lp.y;
  if (kind > 5.5) {                                // cabin / chair body [0, mid], then a tapered hanger up to the rope
    if (position.y > 0.75) { lp.xz *= 0.06; ly = 1.0; } else if (position.y > 0.25) ly = kind > 7.5 ? 0.25 : 0.62; else ly = 0.0;
  }
  vL = vec3(lp.x, ly, lp.z); vS = aS.xyz; vKind = kind; vShow = vis;
  vBody = aC;
`;
const BODY_PARS_F = /* glsl */`
uniform float uNight;
varying vec3 vBody, vL, vS;
varying float vKind, vShow;
float h1(float n) { return fract(sin(n) * 43758.5453); }
`;
// diffuse colour + emissive windows (vL: local unit coords, vS: dims)
const BODY_COLOR = /* glsl */`
  if (vShow < 0.5) discard;
  vec3 bc = vBody;
  float k = vKind;
  vec3 emis = vec3(0.0);
  float side = step(0.42, abs(vL.x)), endF = step(0.46, abs(vL.z));
  if (k > 1.5 && k < 5.5) {                         // rail vehicles
    float y = vL.y;
    float along = (vL.z + 0.5) * vS.x, nW = max(1.0, floor(vS.x / 2.6));
    float wz = fract(along / vS.x * nW);
    float win = side * step(0.48, y) * step(y, 0.74) * step(0.12, wz) * step(wz, 0.88) * step(0.6, along) * step(along, vS.x - 0.6);
    bool db = vBody.g > 0.5;                         // Bavaria: DB / MVG liveries
    if (k < 2.5) bc = y < 0.3 ? vec3(0.06, 0.06, 0.065) : db ? (y < 0.4 ? vec3(0.55, 0.02, 0.03) : vec3(0.80, 0.80, 0.78)) : y < 0.44 ? vec3(0.32, 0.32, 0.33) : vec3(0.30, 0.012, 0.02);   // Railjet | ICE
    else if (k < 3.5) bc = y < 0.22 ? vec3(0.05) : db ? vec3(0.56, 0.025, 0.03) : y < 0.4 ? vec3(0.42, 0.02, 0.025) : vec3(0.78, 0.78, 0.76);   // Cityjet | S-Bahn (verkehrsrot)
    else if (k < 4.5) bc = y < 0.25 ? vec3(0.07) : db ? (y < 0.46 ? vec3(0.02, 0.12, 0.42) : vec3(0.80, 0.80, 0.78)) : vec3(0.55, 0.03, 0.03);   // tram: IVB red | MVG blue / white
    else bc = y < 0.3 ? vec3(0.12) : vec3(0.75, 0.76, 0.78);                                                                // funicular
    if (vL.y > 0.97) bc = vec3(0.25, 0.25, 0.26);
    if (win > 0.5) {
      bc = vec3(0.025, 0.03, 0.035);
      float lit = step(0.15, h1(floor(along / vS.x * nW) + vBody.r * 91.0));
      emis = vec3(1.5, 1.32, 1.0) * uNight * lit;
    }
    if (endF > 0.5 && y > 0.45 && y < 0.8) bc = vec3(0.03);
  } else if (k > 5.5 && k < 7.5) {                  // cabins
    if (vL.y > 0.64) bc = vec3(0.18);
    else if (vL.y > 0.3 && vL.y < 0.56) { bc = vec3(0.03, 0.035, 0.04); emis = vec3(1.4, 1.25, 0.95) * uNight * 0.8; }
  } else if (k > 7.5) {
    if (vL.y > 0.27) bc = vec3(0.15);
  } else {                                          // cars / trucks
    if (k < 0.5 && vL.y > 0.62 && vL.y < 0.97) bc = mix(bc, vec3(0.04, 0.05, 0.06), 0.85);   // glass
    if (k > 0.5 && vL.z > 0.33 && vL.y > 0.55) bc = vec3(0.03, 0.04, 0.05);                  // truck cab window
  }
  diffuseColor.rgb = bc;
`;

// ------------------------------------------------------------------------------------------------ helpers
const rnd = (() => { let s = 1234567; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); })();
const srgb = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
const CAR_COLORS = [[0.92, 0.92, 0.92, 5], [0.62, 0.63, 0.65, 5], [0.12, 0.12, 0.13, 5], [0.35, 0.36, 0.38, 4], [0.12, 0.2, 0.45, 2],
  [0.55, 0.06, 0.06, 1.6], [0.1, 0.25, 0.15, 0.8], [0.6, 0.55, 0.45, 0.8], [0.85, 0.6, 0.1, 0.3]];
const CAR_W = CAR_COLORS.reduce((s, c) => s + c[3], 0);
function carColor() {
  let r = rnd() * CAR_W;
  for (const c of CAR_COLORS) if ((r -= c[3]) <= 0) return srgb(c[0], c[1], c[2]);
  return srgb(0.5, 0.5, 0.5);
}

// (the build runs while the game is already flying: every long loop gives the frame back after 4 ms)
const breathe = () => (ctx.perf?.shouldYield?.(4) ? ctx.perf.yield() : null);
async function decode(buf) {
  const dv = new DataView(buf), n = dv.getUint32(4, true), chains = [], v2 = dv.getUint8(3) === 50;   // "TJR2": i32 coordinates
  let o = 8;
  for (let i = 0; i < n; i++) {
    if (!(i & 63)) await breathe();
    const cls = dv.getUint8(o), flags = dv.getUint8(o + 1), lanes = dv.getUint8(o + 2), speed = dv.getUint8(o + 3) * 5;
    const np = dv.getUint16(o + 4, true), name = dv.getUint16(o + 6, true); o += 8;
    const x = new Float32Array(np), z = new Float32Array(np), sf = new Uint8Array(np), layer = new Int8Array(np);
    if (v2) for (let k = 0; k < np; k++, o += 10) { x[k] = dv.getInt32(o, true); z[k] = dv.getInt32(o + 4, true); sf[k] = dv.getUint8(o + 8); layer[k] = dv.getInt8(o + 9); }
    else for (let k = 0; k < np; k++, o += 6) { x[k] = dv.getInt16(o, true); z[k] = dv.getInt16(o + 2, true); sf[k] = dv.getUint8(o + 4); layer[k] = dv.getInt8(o + 5); }
    chains.push({ cls, oneway: !!(flags & 1), link: !!(flags & 2), lanes, speed, name, x, z, sf, layer, y: null });
  }
  return chains;
}

// resample a polyline uniformly every D (xz arc length). Returns { n, x, z, y (if c.y), sf } or null if shorter than D
function resample(c) {
  const N = c.x.length; let L = 0;
  const cum = new Float64Array(N);
  for (let k = 1; k < N; k++) { L += Math.hypot(c.x[k] - c.x[k - 1], c.z[k] - c.z[k - 1]); cum[k] = L; }
  const n = Math.floor(L / D) + 1;
  if (n < 2) return null;
  const x = new Float32Array(n), z = new Float32Array(n), y = new Float32Array(n), sf = new Uint8Array(n);
  let seg = 0;
  for (let i = 0; i < n; i++) {
    const s = i * D;
    while (seg < N - 2 && cum[seg + 1] < s) seg++;
    const l = cum[seg + 1] - cum[seg], t = l > 0 ? Math.min(1, Math.max(0, (s - cum[seg]) / l)) : 0;
    x[i] = c.x[seg] + (c.x[seg + 1] - c.x[seg]) * t; z[i] = c.z[seg] + (c.z[seg + 1] - c.z[seg]) * t;
    if (c.y) y[i] = c.y[seg] + (c.y[seg + 1] - c.y[seg]) * t;
    sf[i] = c.sf[seg];
  }
  return { n, x, z, y, sf, L: (n - 1) * D };
}

// ground paths: terrain height, bridge decks (straight between abutments / Inn deck heights from water.js)
function groundHeights(p, deck) {
  const hAt = ctx.world.heightAt;
  for (let i = 0; i < p.n; i++) p.y[i] = hAt(p.x[i], p.z[i]);
  for (let i = 0; i < p.n;) {
    if (!(p.sf[i] & 1)) { i++; continue; }
    let j = i; while (j + 1 < p.n && (p.sf[j + 1] & 1)) j++;
    const a = Math.max(0, i - 1), b = Math.min(p.n - 1, j + 1), ya = p.y[a], yb = p.y[b];
    for (let k = i; k <= j; k++) {
      const t = b > a ? (k - a) / (b - a) : 0, ter = p.y[k];
      let yy = ya + (yb - ya) * t;
      const dk = deck(p.x[k], p.z[k]);
      if (dk !== null) yy = Math.max(dk, ter);
      p.y[k] = Math.max(yy, ter - 0.2);
    }
    i = j + 1;
  }
}

// deck height lookup from ctx.water.bridges (4 m stations with top heights), grid-indexed
function makeDeckLookup() {
  const br = ctx.water?.bridges || [], G = 50, grid = new Map();
  for (const b of br) b.pts.forEach((pt, i) => {
    const key = Math.floor(pt[0] / G) + ',' + Math.floor(pt[1] / G);
    (grid.get(key) || grid.set(key, []).get(key)).push([pt[0], pt[1], b.top[i]]);
  });
  return (x, z) => {
    let best = null, bd = 7 * 7;
    const gx = Math.floor(x / G), gz = Math.floor(z / G);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const l = grid.get((gx + a) + ',' + (gz + b)); if (!l) continue;
      for (const [px, pz, top] of l) { const d = (px - x) ** 2 + (pz - z) ** 2; if (d < bd) { bd = d; best = top; } }
    }
    return best;
  };
}

// aerialway ropes: station / pylon heights above the terrain, sag between pylons with terrain clearance
const ROPE = {
  20: { st: 9, py: 26, sag: 0.045, clr: 12, lat: 4.2 },   // cable car (jig-back)
  21: { st: 6, py: 14, sag: 0.025, clr: 7, lat: 3.0 },    // gondola
  22: { st: 4.5, py: 9, sag: 0.02, clr: 5, lat: 2.4 },    // chair lift
  23: { st: 6, py: 13, sag: 0.025, clr: 6, lat: 3.0 },    // mixed
};
function ropeChain(c) {
  const hAt = ctx.world.heightAt, R = ROPE[c.cls], N = c.x.length;
  const top = Array.from({ length: N }, (_, k) => hAt(c.x[k], c.z[k]) + (k === 0 || k === N - 1 ? R.st : R.py));
  const X = [], Z = [], Y = [], SF = [];
  for (let k = 0; k < N - 1; k++) {
    const ax = c.x[k], az = c.z[k], bx = c.x[k + 1], bz = c.z[k + 1], span = Math.hypot(bx - ax, bz - az);
    const m = Math.max(2, Math.ceil(span / 5));
    let sag = span * R.sag;
    for (let i = 1; i < m; i++) {      // allowed sag at every sample for the clearance
      const t = i / m, chord = top[k] + (top[k + 1] - top[k]) * t, ter = hAt(ax + (bx - ax) * t, az + (bz - az) * t) + R.clr;
      sag = Math.min(sag, Math.max(0, (chord - ter) / (4 * t * (1 - t))));
    }
    for (let i = 0; i < m; i++) {
      const t = i / m, chord = top[k] + (top[k + 1] - top[k]) * t;
      const x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      X.push(x); Z.push(z); Y.push(Math.max(chord - sag * 4 * t * (1 - t), hAt(x, z) + R.clr * 0.5)); SF.push(0);
    }
  }
  X.push(c.x[N - 1]); Z.push(c.z[N - 1]); Y.push(top[N - 1]); SF.push(0);
  return { ...c, x: Float32Array.from(X), z: Float32Array.from(Z), y: Float32Array.from(Y), sf: Uint8Array.from(SF), pylons: { x: c.x, z: c.z, top } };
}

// ------------------------------------------------------------------------------------------------ module state
const traffic = { ready: false, stats: {}, ropes: [], timeOffset: 0 };   // timeOffset (s): debug/tests shift of the traffic clock
let paths = [], pathTex = null, lightMat = null, bodyMat = null, ropeMat = null, lights = null, bodies = null, ropes = null;
let cars = null, stat = null, nStatic = 0, boxCap = 0, selT = 0, chainsCache = null;
const U = {
  uPath: { value: null }, uTime: { value: 0 }, uScale: { value: 600 }, uMinPx: { value: 1.6 }, uI: { value: 0 },
  uNight: { value: 0 }, uBoxR: { value: 2000 }, uParkR: { value: 600 },
};

async function buildPaths(chains) {
  const deck = makeDeckLookup(), out = [];
  for (const c of chains) {
    await breathe();
    const air = c.cls >= 20;
    const src = air ? ropeChain(c) : c;
    const p = resample(src);
    if (!p) continue;
    if (!air) groundHeights(p, deck);
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let i = 0; i < p.n; i++) { x0 = Math.min(x0, p.x[i]); x1 = Math.max(x1, p.x[i]); z0 = Math.min(z0, p.z[i]); z1 = Math.max(z1, p.z[i]); }
    out.push({ c, ...p, box: [x0, x1, z0, z1], pylons: src.pylons, p0: 0 });
  }
  // pack into the texture
  let total = 0;
  for (const p of out) { p.p0 = total; total += p.n; }
  const H = Math.ceil(total / TW), data = new Float32Array(TW * H * 4);
  for (const p of out) {
    await breathe();
    for (let i = 0; i < p.n; i++) {
      const o = (p.p0 + i) * 4;
      data[o] = p.x[i]; data[o + 1] = p.y[i]; data[o + 2] = p.z[i]; data[o + 3] = p.sf[i] & 2 ? 1 : 0;
    }
  }
  const tex = new THREE.DataTexture(data, TW, H, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter; tex.generateMipmaps = false; tex.needsUpdate = true;
  return { paths: out, tex, total };
}

// rail direction: right-hand running relative to the nearest parallel track of the same class (else alternate)
async function railDirections(rails) {
  for (let idx = 0; idx < rails.length; idx++) {
    const p = rails[idx]; await breathe();
    p.dir = idx % 2 ? -1 : 1;
    const i = p.n >> 1, x = p.x[i], z = p.z[i];
    const tx = p.x[Math.min(p.n - 1, i + 1)] - p.x[Math.max(0, i - 1)], tz = p.z[Math.min(p.n - 1, i + 1)] - p.z[Math.max(0, i - 1)];
    let best = 30 * 30, bx = 0, bz = 0;
    for (const q of rails) {
      if (q === p || q.c.cls !== p.c.cls) continue;
      if (x < q.box[0] - 30 || x > q.box[1] + 30 || z < q.box[2] - 30 || z > q.box[3] + 30) continue;
      for (let k = 0; k < q.n; k++) { const d = (q.x[k] - x) ** 2 + (q.z[k] - z) ** 2; if (d < best) { best = d; bx = q.x[k] - x; bz = q.z[k] - z; } }
    }
    if (best < 30 * 30) p.dir = (-tz * bx + tx * bz) < 0 ? 1 : -1;   // twin on my left -> I run along the path direction
  }
}

async function buildVehicles(id) {   // null: a newer build has started meanwhile
  const q = ctx.quality || {}, lv = LEVEL[q.level] || LEVEL.medium;
  const roadPaths = paths.filter(p => p.c.cls < 10);
  // raw demand -> scale to the budget
  const lanesOf = p => p.c.oneway ? Math.max(1, Math.min(4, p.c.lanes || (p.c.cls === 0 && !p.c.link ? 2 : 1))) : 1;
  // region: 2 Munich (main streets busier, Mittlerer Ring = trunk), 1 rural Bavaria (country roads quieter), 0 Tyrol
  const muc = ctx.world.ll2world(...MUNICH), coreZ = ctx.world.CORE_Z0 ?? -1e9;
  for (const p of paths) {
    await breathe();
    let inM = 0, cnt = 0;
    for (let i = 0; i < p.n; i += 8, cnt++) if ((p.x[i] - muc.x) ** 2 + (p.z[i] - muc.z) ** 2 < MUNICH_R * MUNICH_R) inM++;
    p.region = inM > 0.35 * cnt ? 2 : p.z[p.n >> 1] < coreZ ? 1 : 0;
  }
  const REG = [[1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 0.75, 0.6, 0.55, 0.6, 1, 1], [1.1, 1.5, 1.5, 1.4, 1.4, 1.2, 1, 1]];
  const densOf = p => { const r = ROAD[p.c.cls]; return (p.c.link ? (r.link ?? r.dens * 0.4) : r.dens) * REG[p.region][p.c.cls]; };
  let demand = 0;
  for (const p of roadPaths) demand += densOf(p) * p.L / 1000 * (p.c.oneway ? 1 : 2);
  const scale = Math.min(lv.dens, lv.cars / Math.max(1, demand));
  const regCars = [0, 0, 0];
  const A = [], B = [], S = [], C = [];
  const pathCars = new Map();
  for (const p of roadPaths) {
    await breathe();
    const r = ROAD[p.c.cls], dirs = p.c.oneway ? [1] : [1, -1], nl = lanesOf(p);
    const v0 = p.c.speed ? p.c.speed / 3.6 : (p.c.link ? r.vl ?? r.v * 0.7 : r.v);
    const start = A.length / 4;
    for (const d of dirs) {
      let k = densOf(p) * p.L / 1000 * scale;
      let cnt = Math.floor(k) + (rnd() < k % 1 ? 1 : 0);
      for (let i = 0; i < cnt; i++) {
        const lane = Math.floor(rnd() * nl);   // 0 = rightmost
        const lat = p.c.oneway ? ((nl - 1) / 2 - lane) * 3.5 : d * (p.c.cls <= 3 ? 1.8 : 1.5);
        const truck = p.c.cls <= 2 && !p.c.link && lane === 0 && rnd() < (p.c.cls === 0 ? 0.35 : 0.12);
        let v = v0 * (truck ? 0.8 : 1) * (0.9 + 0.2 * rnd()) * (1 + 0.08 * lane);
        A.push(p.p0, p.n, rnd() * p.L, v * d);
        B.push(lat, rnd(), 0, 0);
        if (truck) S.push(14 + rnd() * 3, 2.5, 3.7, 0.15); else S.push(4.1 + rnd() * 0.7, 1.8, 1.48, 0.15);
        const col = truck ? (rnd() < 0.5 ? srgb(0.9, 0.9, 0.88) : carColor()) : carColor();
        C.push(col.r, col.g, col.b, truck ? 1 : 0);
      }
    }
    pathCars.set(p, [start, A.length / 4 - start]);
    regCars[p.region] += A.length / 4 - start;
  }
  const nCars = A.length / 4;
  // ----- rail vehicles, cabins (static instances) + their lights
  const SA = [], SB = [], SS = [], SC = [];
  const LA = [], LB = [];
  const addVeh = (a, lat, kind, along, dims, col) => { SA.push(...a); SB.push(lat, rnd(), kind, along); SS.push(...dims); SC.push(col[0], col[1], col[2]); };
  const rails = paths.filter(p => p.c.cls >= 10 && p.c.cls < 20 && p.c.cls !== 13);
  await railDirections(rails);
  let nTrains = 0, nTrams = 0, nCab = 0;
  const regRail = { trains: 0, trams: 0 };
  for (const p of rails) {
    const tram = p.c.cls === 12 || p.c.cls === 11, city = p.region === 2, by = p.region > 0;
    if (p.L < (tram ? (city ? 250 : 400) : city ? 800 : 1500)) continue;
    // Munich: S-Bahn / regional trains every ~2.2 km of track into Hauptbahnhof / Ostbahnhof, trams every ~1.1 km
    const every = tram ? (p.c.cls === 11 ? 3500 : city ? 1100 : 1600) : city ? 2200 : 9000;
    const n = Math.max(1, Math.round(p.L / every));
    const liv = by ? 1 : 0;   // aC.g: 0 ÖBB / IVB, 1 DB (ICE white, S-Bahn / regional traffic red) / MVG blue
    for (let t = 0; t < n; t++) {
      const s0 = (t + rnd() * 0.6) * p.L / n;
      let kind, nw, wl, gap, w, h, v;
      if (tram) { kind = 4; nw = p.c.cls === 11 ? 2 : 3; wl = 9.4; gap = 0.4; w = 2.4; h = 3.4; v = (p.c.cls === 11 ? 11 : 7.5) * (0.9 + 0.2 * rnd()); nTrams++; }
      else if (rnd() < (city ? 0.2 : 0.55)) { kind = 2; nw = 7; wl = 26.5; gap = 0.8; w = 2.85; h = 4.05; v = 30 + rnd() * 8; nTrains++; }
      else { kind = 3; nw = 3 + Math.floor(rnd() * 2); wl = 25; gap = 0.8; w = 2.85; h = 4.0; v = 25 + rnd() * 6; nTrains++; }
      if (city) { v *= tram ? 1.15 : 0.6; if (tram) regRail.trams++; else regRail.trains++; }
      const a = [p.p0, p.n, s0, v * p.dir];
      const len = nw * (wl + gap);
      for (let k = 0; k < nw; k++) addVeh(a, 0, kind, -(k + 0.5) * (wl + gap), [wl, w, h, 0.35], [rnd(), liv, 0]);
      LA.push(...a, ...a); LB.push(0, rnd(), 1, 0, 0, rnd(), 2, -len);
    }
  }
  // funiculars: two shuttle cars, phase-opposite, side by side (passing loop)
  for (const p of paths.filter(p => p.c.cls === 13 && p.L > 300)) {
    const v = 5, T = p.L / v, P = 2 * (T + DWELL);
    addVeh([p.p0, p.n, 0, v], 1.6, 5, 0, [11, 2.6, 3.4, 0.4], [rnd(), 0, 0]);
    addVeh([p.p0, p.n, P / 2, v], -1.6, 5, 0, [11, 2.6, 3.4, 0.4], [rnd(), 0, 0]);
  }
  await ctx.perf?.yield?.();   // (the rest in one go: nothing half-built is ever visible)
  if (id !== rebuilds) return null;
  // aerialways
  traffic.ropes = [];
  const ropeVerts = [];
  const nameOf = i => (chainsCache.names?.[i] ?? '');
  for (const p of paths.filter(p => p.c.cls >= 20)) {
    const R = ROPE[p.c.cls], name = nameOf(p.c.name), lat = R.lat;
    const red = /seegrube|hafelekar|nordkette/i.test(name);
    const col = red ? srgb(0.72, 0.05, 0.04) : p.c.cls === 22 ? srgb(0.15, 0.16, 0.18) : srgb(0.8, 0.12, 0.08);
    if (p.c.cls === 20) {           // jig-back: one cabin per rope, opposite phases
      const v = 8, T = p.L / v, P = 2 * (T + DWELL);
      addVeh([p.p0, p.n, 0, v], lat, 6, 0, [7.6, 3.2, 5.6, -5.6], [col.r, col.g, col.b]);
      addVeh([p.p0, p.n, P / 2, v], -lat, 6, 0, [7.6, 3.2, 5.6, -5.6], [col.r, col.g, col.b]);
      nCab += 2;
    } else {                        // circulating: up on one rope, down on the other
      const chair = p.c.cls === 22, sp = chair ? 28 : 75, v = chair ? 4.5 : 5.5;
      const dims = chair ? [1.1, 2.6, 3.4, -3.4] : [2.3, 2.3, 4.2, -4.2];
      for (const d of [1, -1]) for (let s = rnd() * sp; s < p.L; s += sp) {
        addVeh([p.p0, p.n, s, v * d], lat * d, chair ? 8 : 7, 0, dims, [col.r, col.g, col.b]); nCab++;
      }
    }
    // ropes (both sides) + pylons
    const rope = [];
    for (const side of [1, -1]) for (let i = 0; i < p.n - 1; i++) {
      const a = i, b = i + 1, tx = p.x[b] - p.x[a], tz = p.z[b] - p.z[a], l = Math.hypot(tx, tz) || 1, nx = -tz / l * lat * side, nz = tx / l * lat * side;
      ropeVerts.push(p.x[a] + nx, p.y[a], p.z[a] + nz, p.x[b] + nx, p.y[b], p.z[b] + nz);
    }
    for (let i = 0; i < p.n; i++) rope.push([p.x[i], p.y[i], p.z[i]]);
    const py = p.pylons, hAt = ctx.world.heightAt;
    for (let k = 0; k < py.x.length; k++) {
      const x = py.x[k], z = py.z[k], g = hAt(x, z), t = py.top[k];
      const kk = Math.min(py.x.length - 1, k + 1), k0 = Math.max(0, k - 1);
      const tx = py.x[kk] - py.x[k0], tz = py.z[kk] - py.z[k0], l = Math.hypot(tx, tz) || 1, nx = -tz / l * lat, nz = tx / l * lat;
      ropeVerts.push(x, g, z, x, t + 1.5, z, x - nx, t, z - nz, x + nx, t, z + nz);
    }
    traffic.ropes.push({ name, cls: p.c.cls, pts: rope, lateral: lat });
  }
  nStatic = SA.length / 4;
  boxCap = lv.boxes;
  U.uBoxR.value = lv.boxR;
  cars = { A: new Float32Array(A), B: new Float32Array(B), S: new Float32Array(S), C: new Float32Array(C), n: nCars, pathCars, boxR: lv.boxR };
  const byP0 = new Map(paths.map(p => [p.p0, p]));
  stat = { A: new Float32Array(SA), B: new Float32Array(SB), S: new Float32Array(SS), C: new Float32Array(SC), groups: [] };
  // runs of static vehicles on the same path: [path, first, count, widest] -> one box test per run in selectBoxes
  for (let j = 0; j < nStatic; j++) {
    const p = byP0.get(SA[4 * j]), G = stat.groups, last = G.length - 4;
    if (last >= 0 && G[last] === p) { G[last + 2]++; G[last + 3] = Math.max(G[last + 3], SS[4 * j + 1]); } else G.push(p, j, 1, SS[4 * j + 1]);
  }

  // ---- lights geometry: all cars + train head/tail lights
  const nL = nCars + LA.length / 4;
  const lg = new THREE.BufferGeometry();
  const la = new Float32Array(nL * 4), lb = new Float32Array(nL * 4);
  la.set(A); la.set(LA, A.length); lb.set(B); lb.set(LB, B.length);
  lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nL * 3), 3));
  lg.setAttribute('aA', new THREE.BufferAttribute(la, 4));
  lg.setAttribute('aB', new THREE.BufferAttribute(lb, 4));
  lg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

  // ---- bodies geometry: static part + dynamic car part
  const base = new THREE.BoxGeometry(1, 1, 1, 1, 3, 1); base.translate(0, 0.5, 0);
  const bg = new THREE.InstancedBufferGeometry();
  bg.index = base.index;
  for (const k of ['position', 'normal']) bg.setAttribute(k, base.getAttribute(k));
  const cap = nStatic + boxCap;
  const ia = new Float32Array(cap * 4), ib = new Float32Array(cap * 4), is = new Float32Array(cap * 4), ic = new Float32Array(cap * 3);
  bg.setAttribute('aA', new THREE.InstancedBufferAttribute(ia, 4).setUsage(THREE.DynamicDrawUsage));
  bg.setAttribute('aB', new THREE.InstancedBufferAttribute(ib, 4).setUsage(THREE.DynamicDrawUsage));
  bg.setAttribute('aS', new THREE.InstancedBufferAttribute(is, 4).setUsage(THREE.DynamicDrawUsage));
  bg.setAttribute('aC', new THREE.InstancedBufferAttribute(ic, 3).setUsage(THREE.DynamicDrawUsage));
  bg.instanceCount = 0;   // filled by selectBoxes (static vehicles in range + cars near the camera)
  bg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(ropeVerts, 3));
  traffic.stats = { paths: paths.length, samples: pathTex.image.width * pathTex.image.height, cars: nCars, lights: nL, trains: nTrains, trams: nTrams,
    cabins: nCab, staticBodies: nStatic, boxCap, ropeSegs: ropeVerts.length / 6, scale: +scale.toFixed(3),
    munich: { cars: regCars[2], ...regRail }, bavariaCars: regCars[1], tyrolCars: regCars[0] };
  return { lg, bg, rg };
}

function makeMaterials() {
  lightMat = new THREE.ShaderMaterial({
    vertexShader: LIGHT_VS, fragmentShader: LIGHT_FS,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {}]),
    transparent: true, depthWrite: false, fog: true,
  });
  Object.assign(lightMat.uniforms, { uPath: U.uPath, uTime: U.uTime, uScale: U.uScale, uMinPx: U.uMinPx, uI: U.uI });
  bodyMat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
  const atm = THREE.Material.prototype.onBeforeCompile;
  bodyMat.onBeforeCompile = function (sh, r) {
    atm.call(this, sh, r);
    Object.assign(sh.uniforms, { uPath: U.uPath, uTime: U.uTime, uNight: U.uNight, uBoxR: U.uBoxR, uParkR: U.uParkR });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uBoxR, uParkR;\n' + BODY_PARS_V)
      .replace('#include <beginnormal_vertex>', BODY_FRAME + '\nvec3 objectNormal = normalize(rt * normal.x + up * normal.y + fw * normal.z);')
      .replace('#include <begin_vertex>', 'vec3 transformed = ctr + rt * (lp.x * aS.y) + up * (ly * aS.z + aS.w) + fw * (lp.z * aS.x);\nif (vis < 0.5) transformed = vec3(0.0, -1e5, 0.0);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + BODY_PARS_F)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + BODY_COLOR)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += emis;');
  };
  bodyMat.customProgramCacheKey = () => 'traffic-bodies';
  bodyMat.userData.atmWrapped = true;
  ropeMat = ropeMaterial();
}

// ropes + pylons: a 1 px line is metres wide from afar (a black stroke up the Nordkette) -> alpha fades with the distance
function ropeMaterial() {
  const m = new THREE.LineBasicMaterial({ color: srgb(0.16, 0.16, 0.17), transparent: true, depthWrite: false });
  const atm = THREE.Material.prototype.onBeforeCompile;
  m.onBeforeCompile = function (sh, r) {
    atm.call(this, sh, r);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vRopeD;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvRopeD = length(mvPosition.xyz);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vRopeD;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= 1.0 - smoothstep(600.0, 2500.0, vRopeD);\nif (diffuseColor.a < 0.004) discard;');
  };
  m.customProgramCacheKey = () => 'traffic-ropes';
  m.userData.atmWrapped = true;
  return m;
}

let rebuilds = 0;
async function rebuild() {
  const built = await buildVehicles(++rebuilds);
  if (!built) return;   // (the quality changed again meanwhile)
  const { lg, bg, rg } = built;
  const scene = ctx.scene;
  for (const o of [lights, bodies, ropes]) if (o) { scene.remove(o); o.geometry.dispose(); }
  lights = new THREE.Points(lg, lightMat); lights.frustumCulled = false; lights.name = 'trafficLights'; lights.renderOrder = -6;   // ground lights before the cumulus sprites (-5, depthWrite off): a cloud between camera and street covers them
  bodies = new THREE.Mesh(bg, bodyMat); bodies.frustumCulled = false; bodies.name = 'trafficBodies'; bodies.castShadow = true; bodies.userData.shadowLayer = 'trees';   // small casters: near cascades only (shadows.js treeCascades)
  bodies.onBeforeRender = bodiesPassStart; bodies.onAfterRender = bodiesPassEnd;
  _sel.m = 0;
  ropes = new THREE.LineSegments(rg, ropeMat); ropes.name = 'aerialwayRopes';
  scene.add(lights, bodies, ropes);
  selT = 0;
}

// CPU, every 0.4 s: the body instances = static vehicles (trains, trams, cabins) still wider than 1/4 px for the main camera
// + the cars within boxR, sorted by distance for the shadow passes (see shadowPass): GPU cost of the body draws is per instance and
// pass, culled in the shader or not (M1 Pro, medium: the ~6 k static vehicles of the whole map drawn in every pass were
// ~0.3 ms/frame in Munich), so instances that cannot show are not in the draw at all.
const _sel = { x: 1e9, y: 0, z: 1e9, keys: null, src: null, m: 0 };
function selectBoxes(now) {
  const t0 = performance.now();
  const cam = ctx.camera.position, R = cars.boxR * (cars.rk ??= 1), R2 = R * R;
  U.uBoxR.value = R;
  const g = bodies.geometry, ia = g.attributes.aA, ib = g.attributes.aB, is = g.attributes.aS, ic = g.attributes.aC;
  const cap = nStatic + boxCap;
  if (!_sel.keys || _sel.keys.length < cap) { _sel.keys = new Float64Array(cap); _sel.src = new Int32Array(cap); }
  const keys = _sel.keys, src = _sel.src;
  let n = 0, m = 0;
  // static vehicles: centre sample as in the shader's travel(); kept while wider than 1/4 px (+ 60 m motion slack)
  const px4 = U.uScale.value * 4, SA = stat.A, SB = stat.B, SS = stat.S, G = stat.groups;
  for (let q = 0; q < G.length; q += 4) {
    const p = G[q], j0 = G[q + 1], R0 = G[q + 3] * px4 + 250;   // + the longest train
    if (cam.x < p.box[0] - R0 || cam.x > p.box[1] + R0 || cam.z < p.box[2] - R0 || cam.z > p.box[3] + R0) continue;
    for (let j = j0; j < j0 + G[q + 2]; j++) {
      const a = 4 * j, kind = SB[a + 2], L = (p.n - 1) * D, w = SA[a + 3];
      let s;
      if (kind > 4.5 && kind < 6.5) {     // shuttle (funicular, jig-back cable car)
        const v = Math.abs(w), T = L / v, P = 2 * (T + DWELL), ph = (((now + SA[a + 2]) % P) + P) % P;
        let u = ph < T ? ph / T : ph < T + DWELL ? 1 : ph < 2 * T + DWELL ? 1 - (ph - T - DWELL) / T : 0;
        u += (u * u * (3 - 2 * u) - u) * 0.4;
        s = Math.min(L - 1, Math.max(1, u * L));
      } else {
        s = (SA[a + 2] + w * now + SB[a + 3] * (w < 0 ? -1 : 1)) % L; if (s < 0) s += L;
      }
      const k = Math.min(p.n - 1, Math.round(s / D)), dx = p.x[k] - cam.x, dy = p.y[k] - cam.y, dz = p.z[k] - cam.z;
      const d2 = dx * dx + dy * dy + dz * dz, lim = SS[a + 1] * px4 + SS[a] + 60;
      if (d2 > lim * lim) continue;
      keys[n] = kind > 5.5 ? 0 : Math.sqrt(d2);   // cabins hang high above the ground (long shadows): every pass
      src[n++] = j;
    }
  }
  // cars near the camera (only on paths whose box is near); flat [path, start, count] list built once (no garbage)
  const agl = cam.y - ctx.world.heightAt(cam.x, cam.z);
  const PL = cars.pathList ??= [...cars.pathCars].flatMap(([p, [st, cnt]]) => [p, st, cnt]);
  const A = cars.A;
  if (agl < R) for (let q = 0; q < PL.length && m < boxCap; q += 3) {
    const p = PL[q], st = PL[q + 1], cnt = PL[q + 2];
    if (!cnt || cam.x < p.box[0] - R || cam.x > p.box[1] + R || cam.z < p.box[2] - R || cam.z > p.box[3] + R) continue;
    for (let i = st; i < st + cnt && m < boxCap; i++) {
      const a = 4 * i, v = A[a + 3];
      let s = (A[a + 2] + v * now) % p.L; if (s < 0) s += p.L;
      const k = Math.min(p.n - 1, Math.round(s / D)), dx = p.x[k] - cam.x, dz = p.z[k] - cam.z, dy = p.y[k] - cam.y;
      const d2 = dx * dx + dz * dz + dy * dy;
      if (d2 > R2) continue;
      keys[n] = Math.sqrt(d2); src[n++] = -1 - i; m++;
    }
  }
  // sort by key (packed key | slot in one Float64Array: native sort, no comparator), then write the instances in that order
  if (!_sel.sorted || _sel.sorted.length < cap) { _sel.sorted = new Float64Array(cap); _sel.pk = new Float64Array(cap); }
  const ord = _sel.pk.subarray(0, n), sorted = _sel.sorted, PK = 1048576;   // key (m) * 2^20 + slot < 2^53
  for (let i = 0; i < n; i++) ord[i] = Math.floor(keys[i]) * PK + i;
  ord.sort();
  const aA = ia.array, aB = ib.array, aS = is.array, aC = ic.array, Bv = cars.B, Cv = cars.C, Sv = cars.S, SC = stat.C;
  for (let o4 = 0, o3 = 0, r = 0; r < n; r++, o4 += 4, o3 += 3) {
    const slot = ord[r] % PK, id = src[slot];
    sorted[r] = (ord[r] - slot) / PK;
    if (id >= 0) {
      const a = 4 * id, c = 3 * id;
      for (let t = 0; t < 4; t++) { aA[o4 + t] = SA[a + t]; aB[o4 + t] = SB[a + t]; aS[o4 + t] = SS[a + t]; }
      aC[o3] = SC[c]; aC[o3 + 1] = SC[c + 1]; aC[o3 + 2] = SC[c + 2];
    } else {
      const a = 4 * (-1 - id);
      aA[o4] = A[a]; aA[o4 + 1] = A[a + 1]; aA[o4 + 2] = A[a + 2]; aA[o4 + 3] = A[a + 3];
      aB[o4] = Bv[a]; aB[o4 + 1] = Bv[a + 1]; aB[o4 + 2] = Cv[a + 3]; aB[o4 + 3] = 0;
      aS[o4] = Sv[a]; aS[o4 + 1] = Sv[a + 1]; aS[o4 + 2] = Sv[a + 2]; aS[o4 + 3] = Sv[a + 3];
      aC[o3] = Cv[a]; aC[o3 + 1] = Cv[a + 1]; aC[o3 + 2] = Cv[a + 2];
    }
  }
  for (const at of [ia, ib, is]) { at.clearUpdateRanges(); at.addUpdateRange(0, 4 * Math.max(1, n)); at.needsUpdate = true; }
  ic.clearUpdateRanges(); ic.addUpdateRange(0, 3 * Math.max(1, n)); ic.needsUpdate = true;
  g.instanceCount = _sel.m = n;
  // dense city: the cap would cut the list in path order (holes) -> shrink the radius until the nearest cars fit
  if (m >= boxCap) cars.rk = Math.max(0.3, cars.rk * 0.85); else if (m < boxCap * 0.7) cars.rk = Math.min(1, cars.rk * 1.08);
  traffic.stats.boxes = m; traffic.stats.statics = n - m; traffic.stats.boxR = Math.round(R);
  traffic.stats.selMs = +(0.9 * (traffic.stats.selMs ?? 0) + 0.1 * (performance.now() - t0)).toFixed(3);
  _sel.x = cam.x; _sel.y = cam.y; _sel.z = cam.z;
}

// Shadow cascade i (shadows.js) only needs the casters whose shadow can land on its receivers: view depth < split i, i.e.
// within split / cos(half diagonal of the view) of the camera, plus the shadow length of an 8 m caster at the (clamped,
// >= 4 deg) sun elevation. coarse: texels > 1.5 m (streetlife.js leaves the parked cars out there: the shader's uParkR test
// against the shadow camera's position, ~2 km away in such a cascade, already dropped them). null for any other camera.
function shadowPass(camera) {
  const S = ctx.shadows?.state;
  if (!camera.isOrthographicCamera || !S?.on) return null;
  const i = S.cams.indexOf(camera);
  if (i < 0 || i >= S.n) return null;
  const c = ctx.camera, tanD = Math.tan(c.fov * Math.PI / 360) * Math.hypot(1, c.aspect);
  const reach = S.splits[i] * Math.sqrt(1 + tanD * tanD) + 8 / Math.max(camera.matrixWorld.elements[9], 0.07);
  return { reach, coarse: 2 * camera.right / S.size > 1.5 };
}
// bodies in a shadow pass: the prefix of the sorted instances within reach (+ slack: vehicle motion and camera movement
// since the selection, vehicle size); restored after the draw
function bodiesPassStart(r, sc, camera, geometry) {
  const sp = shadowPass(camera);
  if (!sp) return;
  const cam = ctx.camera.position, keys = _sel.sorted, n = _sel.m;
  const lim = sp.reach + 60 + Math.hypot(cam.x - _sel.x, cam.y - _sel.y, cam.z - _sel.z);
  let lo = 0, hi = n;                   // first index with keys > lim
  while (lo < hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= lim) lo = mid + 1; else hi = mid; }
  geometry.instanceCount = lo;
}
function bodiesPassEnd(r, sc, camera, geometry) { geometry.instanceCount = _sel.m; }

async function build() {
  const t0 = performance.now();
  const [buf, meta] = await Promise.all([
    fetch('data/roads.bin').then(r => { if (!r.ok) throw new Error('roads.bin ' + r.status); return r.arrayBuffer(); }),
    fetch('data/roads.json').then(r => r.ok ? r.json() : {}).catch(() => ({})),
  ]);
  // wait (briefly) for water.js bridges so roads over the Inn sit on the decks
  for (let i = 0; i < 80 && ctx.water && !ctx.water.ready; i++) await new Promise(r => setTimeout(r, 100));
  const chains = await decode(buf);
  chainsCache = meta;
  const r = await buildPaths(chains);
  paths = r.paths; pathTex = r.tex;
  if (ctx.perf?.uploadSliced) await ctx.perf.uploadSliced(pathTex);   // static, ~20 MB: no CPU copy once uploaded
  U.uPath.value = pathTex;
  await rebuild();
  Object.assign(traffic, { paths, bodyMat, uniforms: U, shadowPass });   // streetlife.js: parked cars = static instances of the same body shader
  ctx.onQualityChange?.push((q, prev) => { if (q.level !== prev?.level) rebuild().catch(e => console.error('traffic', e)); });
  traffic.ready = true;
  traffic.stats.ms = Math.round(performance.now() - t0);
  if (/[?&]cam=/.test(location.search) || Q.has('trafficlog')) console.log('traffic', JSON.stringify(traffic.stats));
}

export async function init() {
  if (!ctx.world || Q.get('traffic') === '0') return;
  ctx.traffic = traffic;
  makeMaterials(); traffic.bodyMat = bodyMat; traffic.uniforms = U;
  const S = ctx.perf?.stub;   // compiled behind the loading screen, the vehicles come seconds later
  if (S) { S(THREE.Points, lightMat, { position: 3, aA: 4, aB: 4 }); S(THREE.LineSegments, ropeMat, { position: 3 }); S(THREE.Mesh, bodyMat, { position: 3, normal: 3 }, { aA: 4, aB: 4, aS: 4, aC: 3 }, true); }
  build().catch(e => console.error('traffic', e));
}

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
export function update(dt, now) {
  if (!traffic.ready) return;
  const r = ctx.renderer, cam = ctx.camera;
  now += traffic.timeOffset;
  U.uTime.value = traffic.time = now;
  U.uScale.value = r.domElement.height * (ctx.perf?.renderScale ?? 1) / (2 * Math.tan(cam.fov * Math.PI / 360));   // internal render height (dynamic resolution)
  U.uMinPx.value = 2.2 * (ctx.perf?.renderPR?.() ?? r.getPixelRatio());
  const nf = ctx.timeOfDay?.nightFactor ?? 0;
  U.uI.value = smooth(0.04, 0.5, nf);
  U.uNight.value = smooth(0.1, 0.8, nf);
  lights.visible = U.uI.value > 0.01;
  selT -= dt;
  const moved = Math.hypot(cam.position.x - _sel.x, cam.position.z - _sel.z) > 300;
  if (selT <= 0 || moved) { selT = 0.4; selectBoxes(now); }
}
