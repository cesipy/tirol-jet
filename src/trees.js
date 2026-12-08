// Trees: instanced low-poly conifers / broadleaf trees on the FOREST mask around the camera.
// One candidate per forest pixel (~8 m, jittered, stable hash) + a second one per pixel close to the camera.
// Density falls off with distance: tree i is shown while hash_i < keep(dist). The vertex shader evaluates keep()
// every frame with the live camera position and shrinks trees smoothly as they leave -> no popping, no hard ring.
// Streaming (no main-thread generation, no whole-buffer uploads):
//  - the world is cut into tiles of 48 x 48 mask pixels (~400 m, trees.worker.js TP). A live tile holds every candidate
//    with hash < keep(|tree - C| - HYST), C = its request centre (camera predicted PRED_T/2 ahead): a superset of what
//    the shader can show while the camera stays within HYST of C. Tiles are re-evaluated once the camera (now or
//    PRED_T ahead) is REQ_FRAC * HYST from C -> only newly needed trees are appended; a tile with many trees no longer
//    needed is rebuilt smaller; tiles out of range are freed.
//  - all candidate work (mask, terrain, hashes, species, colour, buildings, runway, blast damage) runs in a module
//    worker (trees.worker.js; main-thread fallback if workers fail). Requests / results are batched per frame.
//  - per kind one instance buffer, split into exact-size segments (first fit, coalescing free list). Only written
//    ranges are uploaded (addUpdateRange), at most UPLOAD_BYTES per frame; freed ranges get hash 2 (never shown).
//  - instances that arrive after they should already be visible fade in (birth time in iData.w, 0.7 s).
// Quality: ctx.quality ('low'|'medium'|'high' or {trees, treeRadius, level}).
// Blast damage: ctx.damage.areas (damage.js, circles {x,z,r,id}) is sent to the worker; new tiles come damaged, live
// tiles hit by new circles (or restored on a reset/epoch) get colour/damage patches (iDmg: level, fall direction).
// Level by u = distance / r: < ~0.3 knocked down (lying radially away from the impact, crown stripped), < ~0.6 burnt
// black snag without foliage, up to the burn edge scorched brown crowns (fading out).
// Shadows: the depth twin (shadows.js clones the material) gets a minimal vertex shader (no normals / varyings) and
// culls invisible instances outright.
import { ctx, THREE } from './ctx.js';
import * as SKY from './sky.js';
import { TP, createCore } from './trees.worker.js';
import { SHADOW_GLSL } from './shadows.js';

const MAXN = Math.min(50000, Math.max(8000, ctx.quality?.treeMax || 45000));   // instance budget (for the pool size)
const HYST = 260;                                    // margin: trees are included for a camera HYST metres closer
const PRED_T = 1.2;                                  // look-ahead along the velocity (s)
const UPLOAD_BYTES = 0.5e6;                          // max instance data written / uploaded per frame
const FLUSH_EVERY = 6, MERGE_GAP = 128;
const INFLIGHT = 48;                                 // max tile requests queued in the worker
const IB = 16 + 16 + 3 + 2;                          // bytes per instance (iPos, iData, iCol, iDmg)
const Q = { high: { R: 4000, D0: 420 }, medium: { R: 3000, D0: 330 }, low: { R: 2000, D0: 240 } };
const U = { uCam: { value: new THREE.Vector3() }, uR: { value: 4200 }, uD0: { value: 480 }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uNight: { value: 0 }, uT: { value: 0 } };
let FM, FW, FH, PX, PZ, world, photo = null, photoW = 0, photoH = 0;
const kinds = [];   // [conifer, broadleaf] {mesh, geo, P, D, C, M, used, low, top, cap}
let enabled = true, seenB = null, logged = false, frame = 0;
const QS = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
const NOPHOTO = QS.get('treephoto') === '0', NOURBAN = QS.get('urbantrees') === '0';   // ?treephoto=0: coarse tints only, ?urbantrees=0

const QO = { R: 0, D0: 0, on: true };   // reused (no per-frame garbage)
function quality() {
  const q = ctx.quality; let lvl = typeof q === 'string' ? q : q?.level || 'high';
  if (!Q[lvl]) lvl = 'high';
  const o = QO; o.R = Q[lvl].R; o.D0 = Q[lvl].D0; o.on = !(q && typeof q === 'object' && q.trees === false);
  if (q && typeof q === 'object' && Number.isFinite(q.treeRadius)) {   // perf.js presets: 1500 / 3500 / 6000
    o.R = Math.min(4500, Math.max(1200, q.treeRadius)); o.D0 = Math.min(450, Math.max(200, o.R * 0.11));
  }
  return o;
}
// must match the vertex shader
const keep = (d, D0, R) => (d < D0 ? 1 : Math.pow(D0 / d, 2.3)) * Math.min(1, Math.max(0, (R - d) / 500));
const keep2 = (d, D0) => Math.min(1, Math.max(0, (D0 * 0.9 - d) / 200));

// ---------------------------------------------------------------- geometry
// Two LOD meshes per kind share the instance buffers: `near` (detailed crowns) draws the trees closer than uLodD.x, `far`
// the rest (the other mesh's vertex shader moves them out of the clip volume). Between uLodD.y and uLodD.x the near
// crown morphs into exactly the far shape (geomorph: the extra vertices slide onto the coarse surface), so the swap
// does not pop.
// Vertex attributes: position, normal (broadleaf crown: unit direction from the crown centre - the shape is evaluated in
// the vertex shader per instance), aInfo = (ambient occlusion, 1 = trunk, branch id for per-tree jitter (0 none),
// morph type: 0 none, 1 broadleaf edge midpoint of the coarse directions aPa / aPb, 2 conifer: slides to aPa).
function geoBuilder() {
  const B = { pos: [], nor: [], info: [], pa: [], pb: [], idx: [] };
  B.v = (p, n, info, pa = p, pb = p) => { B.pos.push(...p); B.nor.push(...n); B.info.push(...info); B.pa.push(...pa); B.pb.push(...pb); return B.pos.length / 3 - 1; };
  return B;
}
function trunk(B, sides, r0, r1, y1, ao) {   // open tapered cylinder (the crown hides its top)
  const b = B.pos.length / 3;
  for (let k = 0; k < sides; k++) {
    const a = k / sides * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    B.v([c * r0, 0, s * r0], [c, 0, s], [ao * 0.8, 1, 0, 0]); B.v([c * r1, y1, s * r1], [c, 0, s], [ao, 1, 0, 0]);
  }
  for (let k = 0; k < sides; k++) { const a = b + 2 * k, c = b + 2 * ((k + 1) % sides); B.idx.push(a, c, a + 1, c, c + 1, a + 1); }
}
// conifer (spruce / fir): stacked drooping skirts with a star-shaped rim (branch tips low and long, notches short and
// high). Far LOD = 2 plain cones; the 4 near tiers slide onto them (tiers 1, 2 -> cone 1, tiers 3, 4 -> cone 2).
const CONE_FAR = [[0.1, 0.68, 0.5], [0.42, 1.0, 0.33]];   // [base y, apex y, radius]
const CONE_NEAR = [[0.05, 0.46, 0.5, 0], [0.24, 0.66, 0.43, 0], [0.43, 0.84, 0.31, 1], [0.6, 1.0, 0.2, 1]];
function coniferGeo(near) {
  const B = geoBuilder(), S = 8;
  trunk(B, near ? 5 : 3, 0.05, 0.02, 0.4, 0.5);
  const tiers = near ? CONE_NEAR : CONE_FAR.map(t => [...t, -1]);
  tiers.forEach(([y0, y1, r, f], ti) => {
    const F = f >= 0 ? CONE_FAR[f] : null, top = (ti + 1) / tiers.length;
    const apex = B.v([0, y1, 0], [0, 1, 0], [0.75 + 0.25 * top, 0, 0, F ? 2 : 0], F ? [0, F[1], 0] : undefined);
    const ring = [];
    for (let k = 0; k < S; k++) {
      const a = (k / S) * Math.PI * 2 + ti * 0.9, c = Math.cos(a), s = Math.sin(a);
      const tip = near ? k % 2 === 0 : true, rr = r * (tip ? 1 : 0.74), yy = y0 + (near ? (tip ? -0.025 : 0.03) : 0);
      const n = new THREE.Vector3(c, tip ? 0.55 : 0.8, s).normalize();
      const ao = (0.42 + 0.38 * top) * (tip ? 1 : 0.85);
      ring.push(B.v([c * rr, yy, s * rr], [n.x, n.y, n.z], [ao, 0, near ? 1 + ti * S + k : 0, F ? 2 : 0], F ? [c * F[2], F[0], s * F[2]] : undefined));
    }
    for (let k = 0; k < S; k++) B.idx.push(apex, ring[(k + 1) % S], ring[k]);
  });
  return mkGeo(B);
}
// broadleaf crown on an icosphere (far: icosahedron, near: one subdivision = 42 directions, the 30 edge midpoints morph
// onto the midpoint of their coarse edge); the crown shape itself (lobes, per-tree variation) is made in the vertex shader
const ICO = (() => {
  const t = (1 + Math.sqrt(5)) / 2, v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(p => new THREE.Vector3(...p).normalize());
  const f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  return { v, f };
})();
function broadleafGeo(near) {
  const B = geoBuilder();
  trunk(B, near ? 5 : 3, 0.034, 0.02, 0.44, 0.55);
  const base = B.pos.length / 3, A = d => d.toArray();
  ICO.v.forEach(d => B.v(A(d), A(d), [1, 0, 0, 0]));
  if (!near) { for (const [a, b, c] of ICO.f) B.idx.push(base + a, base + b, base + c); return mkGeo(B); }
  const mid = new Map(), M = (a, b) => {
    const key = a < b ? a + '_' + b : b + '_' + a;
    if (!mid.has(key)) { const d = ICO.v[a].clone().add(ICO.v[b]).normalize(); mid.set(key, B.v(A(d), A(d), [1, 0, 0, 1], A(ICO.v[a]), A(ICO.v[b]))); }
    return mid.get(key);
  };
  for (const [a, b, c] of ICO.f) {
    const ab = M(a, b), bc = M(b, c), ca = M(c, a), A0 = base + a, B0 = base + b, C0 = base + c;
    B.idx.push(A0, ab, ca, ab, B0, bc, ca, bc, C0, ab, bc, ca);
  }
  return mkGeo(B);
}
let CAP = 0;   // pool size (instances per kind)
function mkGeo(B) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(B.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(B.nor, 3));
  g.setAttribute('aInfo', new THREE.Float32BufferAttribute(B.info, 4));
  g.setAttribute('aPa', new THREE.Float32BufferAttribute(B.pa, 3));
  g.setAttribute('aPb', new THREE.Float32BufferAttribute(B.pb, 3));
  g.setIndex(B.idx);
  g.instanceCount = 0;
  return g;
}
function instAttrs() {   // one set of instance buffers per kind, shared by its near and far geometry
  const N = CAP, P = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) P[4 * i + 3] = 2;   // free slot: hash 2 -> never shown
  const a = new THREE.InstancedBufferAttribute(P, 4), b = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
  const c = new THREE.InstancedBufferAttribute(new Uint8Array(N * 3), 3, true);
  const dm = new THREE.InstancedBufferAttribute(new Uint8Array(N * 2), 2, true);
  for (const x of [a, b, c, dm]) x.setUsage(THREE.DynamicDrawUsage);
  return { iPos: a, iData: b, iCol: c, iDmg: dm };
}

// ---------------------------------------------------------------- material
// Own shader (no PBR light loop / environment map): the same light model as the terrain shader (graphics.js: hemisphere
// ambient + sun x terrain shadow x cascaded shadow, aerial perspective), so the crown colour taken from the orthophoto
// (trees.worker.js) reads like the photo canopy around it. Foliage: wrapped diffuse, translucency towards the sun,
// crown self-occlusion (darker towards the crown base and in the creases between lobes), leaf clumps from a 3D noise
// (albedo + occlusion + bumped normal, faded out with the pixel footprint).
const VERT_PARS = /* glsl */`
attribute vec4 iPos;   // x y z, hash (2 = free slot)
attribute vec4 iData;  // height, crown width, rotation, slot + 2 * birth (slot 0 = base grid, 1 = near-only extra; birth in 1/64 s)
attribute vec3 iCol;
attribute vec2 iDmg;   // blast damage: level/255 (1 scorched, 2 burnt snag, 3 knocked down), fall direction/(2 pi)
attribute vec4 aInfo;
attribute vec3 aPa, aPb;
uniform vec3 uCam; uniform float uR, uD0, uT;
uniform vec2 uLodD;    // LOD switch distance, morph start (m)
uniform vec2 uLodK;    // 1 = near mesh, 1 = broadleaf
// damaged tree shape (object space, already scaled): crowns collapse onto the stem; knocked trees tilt along the fall direction
vec3 treeDmg(vec3 p, float lv, bool isNormal, float trunk) {
  if (!isNormal) {
    p.xz *= mix(lv > 2.5 ? 0.45 : 0.1, 1.0, trunk);
    if (lv < 2.5) p.y *= mix(0.85, 2.6, trunk);
  }
  if (lv > 2.5) {
    float fa = iDmg.y * 6.2832, th = 1.36 + 0.18 * fract(iPos.w * 7.31);
    vec2 fd = vec2(cos(fa), sin(fa));
    float al = dot(p.xz, fd), sd = -p.x * fd.y + p.z * fd.x, ct = cos(th), st = sin(th);
    float na = al * ct + p.y * st, ny = -al * st + p.y * ct;
    p = vec3(na * fd.x - sd * fd.y, ny, na * fd.y + sd * fd.x);
    if (!isNormal) p.y += iData.y * 0.16;
  }
  return p;
}
float treeScale(float d) {
  float born = floor(iData.w * 0.5), slot = iData.w - 2.0 * born;
  float k = (d < uD0 ? 1.0 : pow(uD0 / d, 2.3)) * clamp((uR - d) / 500.0, 0.0, 1.0);
  if (slot > 0.5) k = clamp((uD0 * 0.9 - d) / 200.0, 0.0, 1.0);
  return clamp((k - iPos.w) / 0.05, 0.0, 1.0) * clamp((uT - born) * (1.0 / 45.0), 0.0, 1.0);
}
// broadleaf crown radius along the unit direction d: 5 bulges whose sizes vary per tree (+ the tangential gradient)
const vec3 LB0 = vec3(0.0, 0.951, 0.309), LB1 = vec3(0.928, 0.302, 0.218), LB2 = vec3(-0.531, 0.338, 0.777);
const vec3 LB3 = vec3(-0.452, 0.191, -0.871), LB4 = vec3(0.47, 0.358, -0.807);
float lobeR(vec3 d, vec4 a, float a4, out vec3 g) {
  vec3 s = max(vec3(dot(d, LB0), dot(d, LB1), dot(d, LB2)), 0.0); vec2 t = max(vec2(dot(d, LB3), dot(d, LB4)), 0.0);
  vec3 s2 = s * s; vec2 t2 = t * t;
  g = 3.0 * (a.x * s2.x * (LB0 - s.x * d) + a.y * s2.y * (LB1 - s.y * d) + a.z * s2.z * (LB2 - s.z * d) + a.w * t2.x * (LB3 - t.x * d) + a4 * t2.y * (LB4 - t.y * d));
  return 0.66 + dot(a.xyz, s2 * s) + a.w * t2.x * t.x + a4 * t2.y * t.y;
}
// per-tree twigginess: a hash of the direction (same directions in both LODs -> the morph stays exact)
float crownJit(vec3 d, float seed) { return fract(sin(dot(d, vec3(12.99, 78.23, 37.72)) * 43758.55 + seed * 17.0)) - 0.5; }
vec3 crownP(vec3 d, float r) {   // crown centre 0.58 x height, radii 0.5 x width / 0.42 x height, flatter underside
  return vec3(0.0, 0.58, 0.0) + vec3(0.5, 0.42, 0.5) * vec3(d.x, d.y < 0.0 ? d.y * 0.62 : d.y, d.z) * r;
}
`;
// object-space shape (+ normal / occlusion unless TREE_DEPTH), shared by the colour and the shadow-map vertex shaders
const VERT_SHAPE = /* glsl */`
  float dCam = distance(iPos.xyz, uCam);
  float tS = treeScale(dCam);
  if ((uLodK.x > 0.5) == (dCam >= uLodD.x)) tS = 0.0;       // the other LOD mesh draws this tree
  if (tS <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }   // hidden: whole tree outside the clip volume
  float seed = fract(iPos.w * 91.7 + iData.z * 0.37);
  float morph = uLodK.x > 0.5 ? smoothstep(uLodD.y, uLodD.x, dCam) : 0.0;
  float isTrunk = aInfo.y;
  vec3 p = position, nrm = normal; float ao = aInfo.x;
  if (uLodK.y > 0.5 && isTrunk < 0.5) {   // broadleaf crown
    vec4 la = 0.08 + 0.42 * fract(seed * vec4(1.0, 7.31, 13.7, 29.3) + vec4(0.0, 0.31, 0.57, 0.83));
    float la4 = 0.08 + 0.42 * fract(seed * 47.9 + 0.11);
    vec3 g; float r = lobeR(normal, la, la4, g);
    r *= 1.0 + 0.16 * crownJit(normal, seed);
    p = crownP(normal, r);
    if (aInfo.w > 0.5 && morph > 0.0) {
      vec3 g2;
      vec3 qa = crownP(aPa, lobeR(aPa, la, la4, g2) * (1.0 + 0.16 * crownJit(aPa, seed)));
      vec3 qb = crownP(aPb, lobeR(aPb, la, la4, g2) * (1.0 + 0.16 * crownJit(aPb, seed)));
      p = mix(p, 0.5 * (qa + qb), morph);
    }
#ifndef TREE_DEPTH
    nrm = normalize(mix(normal, normalize((normal - g / r) / vec3(0.5, 0.42, 0.5)), 0.6));
    ao = mix(0.34, 1.0, smoothstep(-0.85, 0.8, normal.y)) * mix(0.6, 1.08, smoothstep(0.7, 1.05, r));
#endif
  } else {
    if (aInfo.z > 0.0) p.xz *= 1.0 + 0.14 * sin(seed * 40.0 + aInfo.z * 2.3);   // conifer: branch lengths per tree
    if (aInfo.w > 1.5) p = mix(p, aPa, morph);
  }
  float cr = cos(iData.z), sr = sin(iData.z);
  vec3 sc = vec3(iData.y, iData.x, iData.y);
  vec3 transformed = vec3(cr * p.x - sr * p.z, p.y, sr * p.x + cr * p.z) * sc * tS;
  float dLv = floor(iDmg.x * 255.0 + 0.5);
  if (dLv > 1.5) transformed = treeDmg(transformed, dLv, false, isTrunk);
  transformed += iPos.xyz;
`;
const VERT_MAIN = /* glsl */`
#include <common>
#include <logdepthbuf_pars_vertex>
${VERT_PARS}
varying vec3 vW, vN, vQ, vCol; varying float vAO, vTrunk;
void main() {
${VERT_SHAPE}
  vec3 n = normalize(vec3(cr * nrm.x - sr * nrm.z, nrm.y, sr * nrm.x + cr * nrm.z) / sc);
  if (dLv > 2.5) n = treeDmg(n, 3.0, true, isTrunk);
  vW = transformed; vN = n; vAO = ao; vTrunk = isTrunk;
  vQ = (transformed - iPos.xyz) * (1.0 / 2.7) + vec3(iPos.w * 173.0, 0.0, seed * 91.0);   // leaf-clump noise space (1.6 m cells)
  vCol = isTrunk > 0.5 ? vec3(0.085, 0.072, 0.058) * (dLv > 1.5 ? 0.25 : 1.0) : iCol * (1.0 / 2.2);
  gl_Position = projectionMatrix * viewMatrix * vec4(transformed, 1.0);
  #include <logdepthbuf_vertex>
}
`;
// shadow-map depth twin: position only; hidden / free instances leave the clip volume (whole tree culled)
const DEPTH_VS = /* glsl */`
#define TREE_DEPTH
#include <common>
#include <logdepthbuf_pars_vertex>
${VERT_PARS}
void main() {
${VERT_SHAPE}
  gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);
  #include <logdepthbuf_vertex>
}
`;
const FRAG = /* glsl */`
#include <common>
#include <logdepthbuf_pars_fragment>
${SKY.ATMOS_GLSL}
${SHADOW_GLSL}
varying vec3 vW, vN, vQ, vCol; varying float vAO, vTrunk;
float tHash(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float tNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(tHash(i), tHash(i + vec3(1, 0, 0)), f.x), mix(tHash(i + vec3(0, 1, 0)), tHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(tHash(i + vec3(0, 0, 1)), tHash(i + vec3(1, 0, 1)), f.x), mix(tHash(i + vec3(0, 1, 1)), tHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 V = -off / dist;
  vec3 n = normalize(vN);
  if (!gl_FrontFacing) n = -n;
  float leaf = 1.0 - vTrunk;
  // leaf clumps (faded out once a 1.6 m cell is smaller than ~3 px)
  vec3 dpx = dFdx(vW), dpy = dFdy(vW);
  float fp = max(length(dpx), length(dpy));
  float cf = leaf * (1.0 - smoothstep(0.35, 0.6, fp));
  float h = tNoise(vQ) * 0.65 + tNoise(vQ * 2.3 + 7.1) * 0.35;   // (outside any branch: screen derivatives below)
  float clump = mix(0.5, smoothstep(0.12, 0.88, h), cf * 0.85), ao = vAO;
  { float hx = dFdx(h), hy = dFdy(h);
    vec3 r1 = cross(dpy, n), r2 = cross(n, dpx); float det = dot(dpx, r1);
    n = normalize(abs(det) * n - sign(det) * (hx * r1 + hy * r2) * 2.4 * cf); }
  float top = smoothstep(0.55, 1.0, vAO);   // upper, outer crown (vAO: crown height / lobe exposure)
  ao *= mix(mix(0.62, 0.85, top), 1.05, clump);   // clump gaps darker, mostly in the lower / inner crown
  vec3 alb = vCol * mix(0.92, 1.06, clump);
  // light: terrain model (graphics.js) + foliage wrap + translucency
  float ndl = dot(n, atmSun);
  float lam = clamp((ndl + 0.45) / 1.45, 0.0, 1.0) * mix(0.55, 1.0, ao) * mix(mix(0.55, 0.8, top), 1.0, clump)   // (gaps between clumps: the sun reaches less)
            * (0.9 + 0.3 * top);   // sunlit outer leaves of the crown top
  float sv = atmSunVis(vW + vec3(0.0, 4.0, 0.0));
  if (sv > 0.0) sv *= tjSunShadow(vW, normalize(vN));
  vec3 amb = mix(atmAmbGround, atmAmbSky, 0.55 + 0.45 * n.y) * ao;
  amb = mix(amb, vec3(dot(amb, vec3(0.2126, 0.7152, 0.0722))), 0.35 * leaf);   // skylight scattered among the leaves: less blue
  float tr = pow(max(dot(-V, atmSun), 0.0), 5.0) * leaf * (0.3 + 0.7 * (1.0 - abs(dot(n, V)))) * smoothstep(-0.05, 0.12, atmSun.y);
  vec3 E = amb + atmSunCol * (atmLight.y * sv) * (lam + tr * 0.6 * vec3(1.15, 1.25, 0.6)) + atmBlastLight(vW, n);
  vec3 col = alb * E;
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const LODQ = { high: [420, 260], medium: [300, 180], low: [200, 120] };
const ULOD = { value: new THREE.Vector2(300, 180) };
function makeMaterial(near, broad) {
  const m = new THREE.ShaderMaterial({
    defines: { ATM_U: '' },
    uniforms: { ...SKY.ATM_UNIFORMS, ...U, uLodD: ULOD, uLodK: { value: new THREE.Vector2(near ? 1 : 0, broad ? 1 : 0) } },
    vertexShader: VERT_MAIN, fragmentShader: FRAG, fog: false,
  });
  m.onBeforeCompile = function (sh) {
    Object.assign(sh.uniforms, SKY.ATM_UNIFORMS, U, { uLodD: ULOD });   // shared objects (a clone - shadows.js depth twin - copied the values)
    if (this !== m && this.colorWrite === false) sh.vertexShader = DEPTH_VS;   // shadows.js depth twin
  };
  m.customProgramCacheKey = () => 'tirol-trees-v4';
  m.userData.atmWrapped = true;
  return m;
}

// ---------------------------------------------------------------- instance pools (per kind: one buffer, exact-size segments)
// A tile owns segments [start, n] (one per worker result and kind, in mirror order). Free ranges are kept sorted and
// coalesced; allocation is first fit, so the drawn range [0, top) stays compact. Freed instances get hash 2 (never shown).
function alloc(K, n, t, below = Infinity) {
  const F = K.free;
  let s = -1;
  for (let i = 0; i < F.length && F[i] < below; i += 2) if (F[i + 1] >= n) {
    s = F[i];
    if (F[i + 1] === n) F.splice(i, 2); else { F[i] += n; F[i + 1] -= n; }
    break;
  }
  if (s < 0) {
    if (below !== Infinity || K.top + n > K.cap) return -1;
    s = K.top; K.top += n; setTop(K);
  }
  K.used += n; K.owner.set(s, t); K.ends.set(s + n, s);
  return s;
}
function setTop(K) { for (const m of K.meshes) m.geometry.instanceCount = K.top; }
function release(K, s, n) {
  if (!n) return;
  K.used -= n; K.owner.delete(s); K.ends.delete(s + n);
  freeRange(K, s, n);
}
function freeRange(K, s, n) {   // dead-fill, insert into the free list (coalesced), trim the top
  const P = K.P, e = 4 * (s + n);
  P.fill(0, 4 * s, e); for (let o = 4 * s + 3; o < e; o += 4) P[o] = 2;
  addRange(K.aP, 4 * s, 4 * n); upBytes += 16 * n; stat.dead += 16 * n;
  const F = K.free;
  let i = 0; while (i < F.length && F[i] < s) i += 2;
  F.splice(i, 0, s, n);
  if (i + 2 < F.length && F[i] + F[i + 1] === F[i + 2]) { F[i + 1] += F[i + 3]; F.splice(i + 2, 2); }
  if (i > 0 && F[i - 2] + F[i - 1] === F[i]) { F[i - 1] += F[i + 1]; F.splice(i, 2); }
  const L = F.length;
  if (L && F[L - 2] + F[L - 1] === K.top) { K.top = F[L - 2]; F.length = L - 2; setTop(K); }
}
// defragment (budgeted): move the tail of the segment that ends at the top of the drawn range into the lowest hole
// that takes it (or a part of it; the tile's segment list keeps the instance order)
function compact(K) {
  const k = kinds.indexOf(K), F = K.free;
  while (K.top - K.used > Math.max(256, 0.03 * K.top) && upBytes < UPLOAD_BYTES * 0.5) {
    const s = K.ends.get(K.top); if (s === undefined) return;
    const n = K.top - s, t = K.owner.get(s), segs = t.segs[k], need = Math.min(n, 64);
    let i = 0; while (i < F.length && F[i] < s && F[i + 1] < need) i += 2;
    if (i >= F.length || F[i] >= s) return;
    const dst = F[i], m = Math.min(F[i + 1], n), src = s + n - m;
    if (F[i + 1] === m) F.splice(i, 2); else { F[i] += m; F[i + 1] -= m; }
    K.P.copyWithin(4 * dst, 4 * src, 4 * (src + m)); K.D.copyWithin(4 * dst, 4 * src, 4 * (src + m));
    K.C.copyWithin(3 * dst, 3 * src, 3 * (src + m)); K.M.copyWithin(2 * dst, 2 * src, 2 * (src + m));
    addRange(K.aP, 4 * dst, 4 * m); addRange(K.aD, 4 * dst, 4 * m); addRange(K.aC, 3 * dst, 3 * m); addRange(K.aM, 2 * dst, 2 * m);
    upBytes += m * IB; stat.comp += m * IB;
    let j = 0; while (segs[j] !== s) j += 2;
    K.ends.delete(s + n);
    if (m === n) { K.owner.delete(s); segs[j] = dst; }
    else { segs[j + 1] = n - m; K.ends.set(src, s); segs.splice(j + 2, 0, dst, m); }
    K.owner.set(dst, t); K.ends.set(dst + m, dst);
    freeRange(K, src, m);
  }
}
// GPU uploads are batched: written ranges are collected and handed to three.js every FLUSH_EVERY frames, merged
// (gaps < MERGE_GAP instances are uploaded too) -> few bufferSubData calls, one buffer update per attribute per flush
const stat = { res: 0, patch: 0, comp: 0, dead: 0, gpu: 0, req: 0, replace: 0, late: 0 };   // cumulative bytes / counts (ctx.trees.stat)
const pend = new Map();   // attribute -> [start, count, ...] (elements)
function addRange(attr, start, count) { let a = pend.get(attr); if (!a) pend.set(attr, a = []); a.push(start, count); }
let _rs = new Float64Array(1024);
function flush() {
  for (const [attr, a] of pend) {
    const m = a.length >> 1; if (!m) continue;
    if (_rs.length < m) _rs = new Float64Array(m * 2);
    for (let i = 0; i < m; i++) _rs[i] = a[2 * i] * 1048576 + a[2 * i + 1];   // start, count packed (count < 2^20)
    const R = _rs.subarray(0, m).sort(), gap = MERGE_GAP * attr.itemSize, bpe = attr.array.BYTES_PER_ELEMENT;
    let s0 = -1, e0 = -1;
    for (let i = 0; i < m; i++) {
      const s = Math.floor(R[i] / 1048576), e = s + R[i] % 1048576;
      if (s0 >= 0 && s <= e0 + gap) { if (e > e0) e0 = e; continue; }
      if (s0 >= 0) { attr.addUpdateRange(s0, e0 - s0); stat.gpu += (e0 - s0) * bpe; }
      s0 = s; e0 = e;
    }
    attr.addUpdateRange(s0, e0 - s0); stat.gpu += (e0 - s0) * bpe; attr.needsUpdate = true;
    a.length = 0;
  }
}

// ---------------------------------------------------------------- tiles
// tile record: {key, ti, tj, x0,z0,x1,z1,y0,y1 (bounds of its trees), cx,cy,cz (request centre), segs [[s,n,...],[...]],
//   cnt [n0,n1], pending (request in the worker), bver (building footprints version it was built with), live}
const tiles = new Map(), live = new Set();
let NTX = 0, NTY = 0, meta = null;   // meta from the worker: per tile forest pixel count, min/max tree base height
let worker = null, core = null, sync = false, inflight = 0, era = 0, bver = 0;
const queue = []; let qHead = 0, upBytes = 0;
let qR = 0, qD0 = 0;
const T0 = performance.now();
const nowT = () => (performance.now() - T0) * 0.064;   // 1/64 s

function post(m, tr) { if (sync) core(m); else worker.postMessage(m, tr || []); }
function onMsg(m) {
  if (m.t === 'error') { console.warn('trees worker:', m.msg); return; }
  if (m.t === 'meta') { meta = m; NTX = m.ntx; NTY = m.nty; return; }
  if (m.era !== era) return;   // from before a reset
  if (m.t === 'tiles') {
    const bt = { buf: m.buf, F: new Float32Array(m.buf, 0, m.nf), B: new Uint8Array(m.buf, 4 * m.nf, m.nb), refs: m.items.length };
    if (!bt.refs) return giveBack(bt);
    for (const it of m.items) { it.t = 'tile'; it.bt = bt; queue.push(it); }
  }
  else queue.push(m);
}
const spent = [];
function giveBack(bt) { if (!sync) worker.postMessage({ t: 'buf', buf: bt.buf }, [bt.buf]); }
function tileOf(ti, tj) {
  const key = tj * 4096 + ti;
  let t = tiles.get(key);
  if (!t) {
    const mi = tj * NTX + ti;
    t = {
      key, ti, tj, x0: ti * TP * PX + world.X0 - PX, z0: tj * TP * PZ + world.Z0 - PZ,
      x1: (ti + 1) * TP * PX + world.X0 + PX, z1: (tj + 1) * TP * PZ + world.Z0 + PZ, y0: meta.y0[mi], y1: meta.y1[mi],
      cx: 0, cy: 0, cz: 0, rx: 0, ry: 0, rz: 0, segs: [[], []], cnt: [0, 0], pending: false, bver: -1, prio: 0, force: false, retry: 0,
    };
    tiles.set(key, t);
  }
  return t;
}
function freeSegs(k, segs) { const K = kinds[k]; for (let i = 0; i < segs.length; i += 2) release(K, segs[i], segs[i + 1]); segs.length = 0; }
function freeTile(t) {
  for (let k = 0; k < 2; k++) { freeSegs(k, t.segs[k]); t.cnt[k] = 0; }
  live.delete(t);
}

// ---- applying worker results (FIFO, budgeted)
function writeInst(t, k, segs, m, born) {
  const n = m.n[k]; if (!n) return true;
  const K = kinds[k], dst = alloc(K, n, t); if (dst < 0) return false;
  segs.push(dst, n);
  const F = m.bt.F, B = m.bt.B, f = m.f[k], b = m.b[k];
  K.P.set(F.subarray(f, f + 4 * n), 4 * dst); K.D.set(F.subarray(f + 4 * n, f + 8 * n), 4 * dst);
  K.C.set(B.subarray(b, b + 3 * n), 3 * dst); K.M.set(B.subarray(b + 3 * n, b + 5 * n), 2 * dst);
  // dat.w = slot + 2 * newlyIncluded -> slot + 2 * birth (already included trees: birth 0 = no fade)
  const D = K.D, P = K.P, cam = ctx.camera.position;
  for (let o = 4 * dst + 3, e = 4 * (dst + n); o < e; o += 4) if (D[o] >= 2) {
    D[o] -= 2;
    // late (already inside the shown density): counted, fades in instead of popping
    const d = Math.hypot(P[o - 3] - cam.x, P[o - 2] - cam.y, P[o - 1] - cam.z);
    if (P[o] < (D[o] ? keep2(d, qD0) : keep(d, qD0, qR))) stat.late++;
    D[o] += 2 * born;
  }
  addRange(K.aP, 4 * dst, 4 * n); addRange(K.aD, 4 * dst, 4 * n); addRange(K.aC, 3 * dst, 3 * n); addRange(K.aM, 2 * dst, 2 * n);
  return true;
}
function applyTile(m) {
  if (--m.bt.refs === 0) spent.push(m.bt);   // handed back after this pump
  const t = tiles.get(m.key); if (!t || !t.pending) return;
  t.pending = false; inflight--;
  const born = Math.max(1, Math.floor(nowT()));
  upBytes += (m.n[0] + m.n[1]) * IB; stat.res += (m.n[0] + m.n[1]) * IB; if (m.replace) stat.replace++;
  if (m.replace) {
    const nb = [[], []];
    for (let k = 0; k < 2; k++) if (!writeInst(t, k, nb[k], m, born)) { freeSegs(0, nb[0]); freeSegs(1, nb[1]); return full(t); }
    for (let k = 0; k < 2; k++) { freeSegs(k, t.segs[k]); t.segs[k] = nb[k]; t.cnt[k] = m.n[k]; }
  } else {
    for (let k = 0; k < 2; k++) {
      if (!writeInst(t, k, t.segs[k], m, born)) return full(t);
      t.cnt[k] += m.n[k];
    }
  }
  t.cx = t.rx; t.cy = t.ry; t.cz = t.rz; t.bver = t.redo ? -1 : t.rbver; t.redo = false;   // (redo: footprints arrived meanwhile)
  live.add(t);
}
let fullWarned = false;
function full(t) {   // pool exhausted: give the tile up (retried later; the nearest tiles are requested first)
  if (!fullWarned) { fullWarned = true; console.warn('trees: instance pool full'); }
  freeTile(t); post({ t: 'drop', key: t.key });
  t.retry = performance.now() + 2000;
}
function applyPatch(m) {
  const t = tiles.get(m.key);
  if (!t || !live.has(t) || t.cnt[0] !== m.n[0] || t.cnt[1] !== m.n[1]) return;
  upBytes += (m.n[0] + m.n[1]) * 5; stat.patch += (m.n[0] + m.n[1]) * 5;
  for (let k = 0; k < 2; k++) {
    const K = kinds[k], col = m.col[k], dmg = m.dmg[k], segs = t.segs[k];
    for (let i = 0, q = 0; i < segs.length; i += 2) {
      const dst = segs[i], n = segs[i + 1];
      K.C.set(col.subarray(3 * q, 3 * (q + n)), 3 * dst); K.M.set(dmg.subarray(2 * q, 2 * (q + n)), 2 * dst);
      addRange(K.aC, 3 * dst, 3 * n); addRange(K.aM, 2 * dst, 2 * n);
      q += n;
    }
  }
}
function pump() {
  while (qHead < queue.length && upBytes < UPLOAD_BYTES) {
    const m = queue[qHead]; queue[qHead++] = null;
    if (m.t === 'tile') applyTile(m); else if (m.t === 'patch') applyPatch(m);
  }
  for (const bt of spent) giveBack(bt);
  spent.length = 0;
  if (qHead >= queue.length) { queue.length = 0; qHead = 0; }
}

// ---- per-frame tile scan
// A live tile holds every candidate with r < keep(|tree - C| - HYST) for its request centre C (the camera predicted
// PRED_T/2 ahead). That covers what the shader can show while the camera stays within HYST of C, so the tile is
// re-evaluated (appends / rebuild in the worker) once the camera, now or LEAD s ahead, is REQ_FRAC * HYST from C.
const REQ_FRAC = 0.9, LEAD = 0.3;
let vX = 0, vY = 0, vZ = 0, lX = NaN, lY = 0, lZ = 0;
const cand = [], byPrio = (a, b) => a.prio - b.prio;
const dist3 = (t, x, y, z) => {
  const dx = Math.max(0, t.x0 - x, x - t.x1), dz = Math.max(0, t.z0 - z, z - t.z1), dy = Math.max(0, t.y0 - y, y - t.y1);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};
const reqList = [];
function scan(cam, dt) {
  // camera velocity (EMA), reset on teleports
  if (lX === lX && dt > 0) {
    const ix = (cam.x - lX) / dt, iy = (cam.y - lY) / dt, iz = (cam.z - lZ) / dt;
    if (ix * ix + iz * iz > 2000 * 2000) { vX = vY = vZ = 0; }
    else { const a = Math.min(1, dt * 3); vX += (ix - vX) * a; vY += (iy - vY) * a; vZ += (iz - vZ) * a; }
  }
  lX = cam.x; lY = cam.y; lZ = cam.z;
  // the request centre stays within HYST / 2 of the camera (it must be < HYST away for the trees behind)
  const sp = Math.hypot(vX, vY, vZ), f = Math.min(PRED_T, 600 / (sp + 1e-6)), fm = Math.min(f / 2, 0.5 * HYST / (sp + 1e-6)), fl = Math.min(LEAD, fm);
  const ax = cam.x + vX * f, ay = cam.y + vY * f, az = cam.z + vZ * f;            // predicted (look-ahead end)
  const mx = cam.x + vX * fm, my = cam.y + vY * fm, mz = cam.z + vZ * fm;          // request centre
  const bx = cam.x + vX * fl, by = cam.y + vY * fl, bz = cam.z + vZ * fl;          // re-evaluation check point
  const R = qR, reach = R + HYST + 600 + 600, now = performance.now(), lim2 = (REQ_FRAC * HYST) ** 2, over2 = (0.95 * HYST) ** 2;
  const ti0 = Math.max(0, Math.floor((cam.x - reach - world.X0) / (PX * TP))), ti1 = Math.min(NTX - 1, Math.floor((cam.x + reach - world.X0) / (PX * TP)));
  const tj0 = Math.max(0, Math.floor((cam.z - reach - world.Z0) / (PZ * TP))), tj1 = Math.min(NTY - 1, Math.floor((cam.z + reach - world.Z0) / (PZ * TP)));
  cand.length = 0;
  for (let tj = tj0; tj <= tj1; tj++) for (let ti = ti0; ti <= ti1; ti++) {
    if (!meta.cnt[tj * NTX + ti]) continue;   // no forest
    const t = tileOf(ti, tj);
    if (t.pending || (t.retry && now < t.retry)) continue;
    const dNow = dist3(t, cam.x, cam.y, cam.z), dMin = Math.min(dNow, dist3(t, ax, ay, az));
    if (!live.has(t)) {
      if (dMin - HYST >= R) continue;
      t.prio = dNow < R ? dNow - 1e6 : dMin;   // missing while (possibly) visible: first
      cand.push(t); continue;
    }
    const e0 = (cam.x - t.cx) ** 2 + (cam.y - t.cy) ** 2 + (cam.z - t.cz) ** 2, e1 = (bx - t.cx) ** 2 + (by - t.cy) ** 2 + (bz - t.cz) ** 2;
    if (t.bver !== bver) { t.prio = dMin + 2e4; cand.push(t); continue; }   // building footprints arrived: rebuild
    if (e0 < lim2 && e1 < lim2) continue;
    if (dMin - HYST >= R && !t.cnt[0] && !t.cnt[1]) continue;   // nothing there now or soon
    t.prio = e0 > over2 ? dNow - 1e6 : dMin;
    cand.push(t);
  }
  // drop tiles out of reach
  for (const t of live) {
    if (t.pending) continue;
    if (Math.min(dist3(t, cam.x, cam.y, cam.z), dist3(t, ax, ay, az)) - HYST > R + 300) { freeTile(t); post({ t: 'drop', key: t.key }); }
  }
  if (!cand.length) return;
  const slots = Math.min(sync ? 4 : 24, INFLIGHT - inflight);
  if (slots <= 0) return;
  if (cand.length > slots) cand.sort(byPrio);
  reqList.length = 0;
  for (let c = 0; c < Math.min(slots, cand.length); c++) {
    const t = cand[c];
    t.pending = true; inflight++; t.retry = 0;
    t.rx = mx; t.ry = my; t.rz = mz; t.rbver = bver;
    reqList.push({ key: t.key, ti: t.ti, tj: t.tj, cx: mx, cy: my, cz: mz, force: live.has(t) && t.bver !== bver });
  }
  stat.req += reqList.length;
  post({ t: 'gen', era, R: qR, D0: qD0, HY: HYST, list: reqList });   // cloned by postMessage / used at once
}
function resetAll() {   // radius / density changed: start over
  for (const t of live) freeTile(t);
  for (const t of tiles.values()) { t.pending = false; t.retry = 0; }
  inflight = 0; queue.length = 0; qHead = 0; era++;
  post({ t: 'reset', era });
}

// ---- damage + buildings -> worker
let seenDmgV = -1;
function syncDamage() {
  const Dm = ctx.damage;
  if (!Dm?.areas || Dm.version === seenDmgV) return;
  seenDmgV = Dm.version;
  post({ t: 'dmg', epoch: Dm.epoch, areas: Dm.areas.map(a => ({ x: a.x, z: a.z, r: a.r, id: a.id })) });
}
let bJob = null;
function syncBuildings() {
  const B = ctx.buildings;
  if (!bJob && B !== seenB && B?.topAt && Array.isArray(B.list)) {
    seenB = B; const list = B.list;
    let np = 0; for (const b of list) np += b.pts.length;
    bJob = { list, i: 0, np: 0, pts: new Float64Array(np), off: new Int32Array(list.length + 1), box: new Float64Array(4 * list.length) };
  }
  if (!bJob) return;
  const J = bJob, t0 = performance.now();   // packed in ~1 ms slices
  while (J.i < J.list.length) {
    const b = J.list[J.i];
    J.off[J.i] = J.np; J.pts.set(b.pts, J.np); J.np += b.pts.length;
    J.box[4 * J.i] = b.x0; J.box[4 * J.i + 1] = b.z0; J.box[4 * J.i + 2] = b.x1; J.box[4 * J.i + 3] = b.z1;
    if ((++J.i & 255) === 0 && performance.now() - t0 > 1) return;
  }
  J.off[J.list.length] = J.np;
  post({ t: 'bld', pts: J.pts, off: J.off, box: J.box }, sync ? [] : [J.pts.buffer, J.off.buffer, J.box.buffer]);
  bJob = null; bver++;
}

// Bavarian building tiles (buildings.js region, streamed): their footprints (with courtyards) go to the worker per tile,
// packed in ~1 ms slices; the tree tiles under a new building tile are rebuilt (no trees inside houses, urban trees
// next to them). Dropped building tiles are dropped in the worker as well.
const sentR = new Map();   // region tile key -> tile
let rJob = null;
function syncRegion() {
  const R = ctx.buildings?.region; if (!R?.list) return;
  if (!rJob) {
    for (const [k, t] of sentR) if (t.state !== 3 || !t.list) { sentR.delete(k); post({ t: 'bldRdrop', key: k }); }
    const t = R.list.find(t => t.state === 3 && t.list && !sentR.has(t.key));
    if (!t) return;
    let np = 0, nr = 0;
    for (const b of t.list) { np += b.pts.length; nr++; if (b.holes) for (const h of b.holes) { np += h.length; nr++; } }
    rJob = { t, list: t.list, i: 0, np: 0, nr: 0, pts: new Float64Array(np), ro: new Int32Array(nr + 1), bo: new Int32Array(t.list.length + 1), box: new Float64Array(4 * t.list.length) };
  }
  const J = rJob, t0 = performance.now();
  if (J.t.state !== 3 || J.t.list !== J.list) { rJob = null; return; }   // dropped meanwhile
  while (J.i < J.list.length) {
    const b = J.list[J.i];
    J.bo[J.i] = J.nr;
    for (const ring of b.holes ? [b.pts, ...b.holes] : [b.pts]) { J.ro[J.nr++] = J.np; J.pts.set(ring, J.np); J.np += ring.length; }
    J.box[4 * J.i] = b.x0; J.box[4 * J.i + 1] = b.z0; J.box[4 * J.i + 2] = b.x1; J.box[4 * J.i + 3] = b.z1;
    if ((++J.i & 255) === 0 && performance.now() - t0 > 1) return;
  }
  J.bo[J.list.length] = J.nr; J.ro[J.nr] = J.np;
  const T = J.t;
  post({ t: 'bldR', key: T.key, pts: J.pts, ro: J.ro, bo: J.bo, box: J.box }, sync ? [] : [J.pts.buffer, J.ro.buffer, J.bo.buffer, J.box.buffer]);
  sentR.set(T.key, T); rJob = null;
  for (const tt of tiles.values()) if (tt.x1 > T.x0 && tt.x0 < T.x1 && tt.z1 > T.z0 && tt.z0 < T.z1) { if (tt.pending) tt.redo = true; else tt.bver = -1; }
}

// ---------------------------------------------------------------- init / update
function startWorker(initMsg) {
  try {
    worker = new Worker(new URL('./trees.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = e => onMsg(e.data);
    worker.onerror = e => { console.warn('trees: worker failed, generating on the main thread', e.message || e); fallback(initMsg); };
    // the photo copy goes to the worker (transferred: ~20 MB less on the main thread; a main-thread fallback has no tints)
    worker.postMessage(initMsg, initMsg.photo ? [initMsg.photo.buffer] : []);
    if (initMsg.photo) { initMsg.photo = null; photo = null; }
  } catch (e) { console.warn('trees: no module worker', e); fallback(initMsg); }
}
function fallback(initMsg) {
  if (sync) return;
  try { worker?.terminate(); } catch (e) {}
  worker = null; sync = true;
  core = createCore(m => onMsg(m));
  core(initMsg);
  resetAll();
  seenDmgV = -1; seenB = null; bJob = null; sentR.clear(); rJob = null;   // resend damage + buildings
}

export async function init() {
  world = ctx.world;
  const F = await world.loadForest?.(); if (!F?.bits) return;
  FM = F.bits; FW = F.w; FH = F.h; PX = world.WM / FW; PZ = world.DM / FH;
  try {   // low-res copy of the photo for local tree tints
    const img = ctx.orthoImg;
    if (img?.width && typeof document !== 'undefined') {
      photoW = Math.round(1024 * world.WM / 33190); photoH = Math.round(photoW * img.height / img.width);   // ~32 m/px
      const c = document.createElement('canvas'); c.width = photoW; c.height = photoH;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, photoW, photoH);
      photo = g.getImageData(0, 0, photoW, photoH).data;
    }
  } catch (e) { photo = null; }
  CAP = Math.ceil(MAXN * 1.25);
  for (const [k, mkG] of [[0, coniferGeo], [1, broadleafGeo]]) {
    const at = instAttrs(), meshes = [];
    for (const near of [true, false]) {   // LOD meshes sharing the instance buffers
      const geo = mkG(near);
      for (const n in at) geo.setAttribute(n, at[n]);
      const mesh = new THREE.Mesh(geo, makeMaterial(near, k === 1));
      mesh.frustumCulled = false; mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.userData.shadowLayer = 'trees';   // shadows.js: trees only go into the near cascades
      mesh.userData.treeLod = near ? 'near' : 'far';
      ctx.scene.add(mesh); meshes.push(mesh);
      ctx.perf?.preupload?.(mesh);   // the (empty) pools go to the GPU before the trees are first drawn
    }
    kinds.push({ meshes, aP: at.iPos, aD: at.iData, aC: at.iCol, aM: at.iDmg, P: at.iPos.array, D: at.iData.array, C: at.iCol.array, M: at.iDmg.array, free: [], cap: CAP, top: 0, used: 0, owner: new Map(), ends: new Map() });
  }
  const R = world.RUNWAY;
  let rw = null;
  if (R) { const d = R.b.clone().sub(R.a).normalize(); rw = { ax: R.a.x, az: R.a.z, dx: d.x, dz: d.z, len: R.length }; }
  // the worker gets copies (FM / photo stay here for the main-thread fallback)
  // per-tile photos for the crown colours (the worker fetches data/img/t/TX_TY.jpg itself; 768 px per tile = forest grid)
  const TR = typeof TERRAIN !== 'undefined' ? TERRAIN : null, pOk = TR && FW === 768 * world.NCX && typeof location !== 'undefined' && !NOPHOTO;
  const cc = world.ll2world?.(48.1374, 11.5755);   // Munich (Marienplatz): urban trees from the photo canopy within 11 km
  const photoT = pOk ? { photoBase: new URL('data/img/t/', location.href).href, ptx0: TR.tx0, pty0: TR.ty0, coreJ: ((TR.coreTy0 ?? TR.ty0) - TR.ty0) * 768,
    city: cc && !NOURBAN ? { x: cc.x, z: cc.z, r: 11000 } : null } : {};
  const initMsg = { t: 'init', era, FM, FW, FH, hts: world.hts, W: world.W, H: world.H, cell: world.cell, WM: world.WM, DM: world.DM, X0: world.X0, Z0: world.Z0, rw, photo, photoW, photoH, ...photoT };
  startWorker(initMsg);
}

export function update(dt) {
  if (!kinds.length) return;
  const cam = ctx.camera.position, q = quality();
  const on = q.on;
  if (on !== enabled) { enabled = on; for (const k of kinds) for (const m of k.meshes) m.visible = on; }
  if (!on) return;
  U.uCam.value.copy(cam); U.uR.value = q.R; U.uD0.value = q.D0; U.uT.value = nowT();
  const lq = LODQ[ctx.quality?.level] || LODQ.medium; ULOD.value.set(lq[0], lq[1]);
  U.uSun.value.copy(ctx.timeOfDay?.sunDir || SKY.SUN_DIR || U.uSun.value);
  U.uNight.value = ctx.timeOfDay?.nightFactor ?? 0;
  if (!meta) return;
  if (q.R !== qR || q.D0 !== qD0) { if (qR) resetAll(); qR = q.R; qD0 = q.D0; }
  syncBuildings();
  if (!bJob) syncRegion();
  syncDamage();
  if (++frame % FLUSH_EVERY === 0) {
    upBytes = 0;
    pump();                       // worker results -> instance segments (<= UPLOAD_BYTES per flush)
    for (const K of kinds) compact(K);
  }
  scan(cam, dt || 0);             // new requests (frees tiles out of range)
  if (frame % FLUSH_EVERY === 0) flush();
  let c0 = 0, c1 = 0;
  for (const t of live) { c0 += t.cnt[0]; c1 += t.cnt[1]; }
  const T = ctx.trees || (ctx.trees = {});
  T.count = c0 + c1; T.conifers = c0; T.broadleaf = c1; T.slots = kinds[0].top + kinds[1].top; T.tiles = live.size; T.pending = inflight; T.queued = queue.length - qHead; T.worker = !sync; T.stat = stat;
  if (!logged && T.count && !inflight && T.queued === 0) { logged = true; console.log(`trees: ${T.count} instances (${c0} conifers) in ${live.size} tiles${sync ? ' (main thread)' : ''}`); }
}
