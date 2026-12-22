// Terrain data, coordinate helpers, terrain mesh, named places.
// World frame: x = east (m), y = up (m above sea level, real), z = south (m). North = -z.
import { ctx, THREE, DEG } from './ctx.js';
import { quality } from './perf.js';
import { gunzip, unpack, makeRelief, reliefSampler } from './relief.js';
import { ReliefMesh } from './reliefmesh.js';

const T = window.TERRAIN;
const W = T.w, H = T.h;
// heights: uint16 LE (metres x T.scale). New data: data/terrain.bin (T.bin, fetched here; node tests put the bytes in T.buf);
// old data: base64 in T.data
let u16;
if (T.data) { const bin = atob(T.data); u16 = new Uint16Array(W * H); for (let k = 0; k < W * H; k++) u16[k] = bin.charCodeAt(2 * k) | (bin.charCodeAt(2 * k + 1) << 8); }
// fine relief of the mountains (relief.js): not on 'low'; without it (old data, failed download) the grid alone is the terrain
const RELIEF_ON = quality.level !== 'low' && !/[?&]relief=0/.test(globalThis.location?.search || '');
const reliefP = !RELIEF_ON || !(T.reliefBuf || T.relief) ? null : (async () => makeRelief(await gunzip(T.reliefBuf || await fetch(T.relief).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); }))))()
  .catch(e => { console.warn('relief', e); return null; });
if (!u16 && !T.buf && T.z) {   // terrain.bin packed (4.8 instead of 17 MB)
  try {
    const r = await fetch(T.z); if (!r.ok) throw new Error('HTTP ' + r.status);
    const b = await gunzip(await r.arrayBuffer()), n = W * H; if (b.length !== 2 * n) throw new Error('size');
    u16 = unpack(b.subarray(0, n), b.subarray(n), W, H, new Uint16Array(n));
  } catch (e) { console.warn('terrain.z', e); u16 = null; }
}
if (!u16) u16 = new Uint16Array(T.buf || await (await fetch(T.bin)).arrayBuffer(), 0, W * H);
const hts = new Float32Array(W * H);
for (let k = 0; k < W * H; k++) hts[k] = u16[k] / T.scale;
u16 = null; T.buf = null;
const relief = await reliefP; T.reliefBuf = null;
const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * DEG / 2));
// ---- fixed world frame (identical in tools/mapframe.py). It does NOT depend on the baked extent, so every hard-coded
// world coordinate (runway, airport, combat routes, patrols, ...) stays valid when the map grows:
// origin = centre of the original 5 x 4 z12 tile block (x 2176-2180, y 1434-1437) = tile coordinate (2178.5, 1436.0);
// scale = metres per degree of longitude at that block's mid latitude, the same for x and z (Mercator).
const tileLat = y => Math.atan(Math.sinh(Math.PI - 2 * Math.PI * y / 4096)) / DEG;
const FRAME = { tx: 2178.5, ty: 1436, refLat: (tileLat(1434) + tileLat(1438)) / 2 };
const KX = 111320 * Math.cos(FRAME.refLat * DEG);               // m per degree of longitude
const KM = KX / DEG;                                             // m per unit of Mercator y (= per radian of longitude)
const LON0 = FRAME.tx / 4096 * 360 - 180, MERC0 = Math.PI - 2 * Math.PI * FRAME.ty / 4096;
// baked extent in world metres (X0/Z0 = west/north edge of the height grid; the grid's first sample is at X0 + cell / 2)
const X0 = (T.west - LON0) * KX, X1 = (T.east - LON0) * KX;
const Z0 = (MERC0 - mercY(T.north)) * KM, Z1 = (MERC0 - mercY(T.south)) * KM;
const WM = X1 - X0;                                              // world width (m)
const cell = WM / W;                                             // grid spacing (m) ≈ 26 m
const DM = cell * H;                                             // world depth (m)
// The extent is NOT centred on the world origin (2026-12b: Innsbruck -> Munich, y 1420-1438): always use X0/X1/Z0/Z1.
// the original 5 x 4 tile map (half extents): the core of the action (combat spawn distances etc. are tuned to it)
const TILE_M = 360 / 4096 * KX;
const CORE = { hx: 2.5 * TILE_M, hz: 2 * TILE_M };
const CHUNK = 256;                       // one z12 elevation tile = 256 grid samples; hi-res photo chunks align to this
const NCX = W / CHUNK, NCY = H / CHUNK;  // 7 x 19 chunks (7 x 6 before 2026-12b, 5 x 4 before 2026-12)
// the "core" map (7 x 6 tiles of 2026-12, Tyrol): data/buildings.js, hi-res photos; north of CORE_Z0 = the Bavarian rows
const CORE_Z0 = Z0 + ((T.coreTy0 ?? T.ty0) - T.ty0) * CHUNK * (Z1 - Z0) / H;
const inMap = (x, z, m = 0) => x >= X0 - m && x <= X1 + m && z >= Z0 - m && z <= Z1 + m;

function ll2world(lat, lon) {
  return new THREE.Vector3((lon - LON0) * KX, 0, (MERC0 - mercY(lat)) * KM);
}
function world2ll(x, z) {
  const m = MERC0 - z / KM;
  return { lat: (2 * Math.atan(Math.exp(m)) - Math.PI / 2) / DEG, lon: LON0 + x / KX };
}
// heightAt: smooth (bilinear), triHeight: exactly the drawn triangles at full detail (things that lie on the ground)
const { bil: heightAt, tri: triHeight } = reliefSampler({ hts, W, H, cell, X0, Z0 }, relief);
function maxHeightAround(p, r) {
  let m = -1e9;
  for (let dx = -r; dx <= r; dx += r / 4) for (let dz = -r; dz <= r; dz += r / 4) m = Math.max(m, heightAt(p.x + dx, p.z + dz));
  return m;
}
function snapToPeak(p, r) {
  const best = p.clone(); let bh = -1e9;
  for (let dx = -r; dx <= r; dx += cell) for (let dz = -r; dz <= r; dz += cell) {
    const h = heightAt(p.x + dx, p.z + dz);
    if (h > bh) { bh = h; best.set(p.x + dx, 0, p.z + dz); }
  }
  return best;
}

// ---- Innsbruck Airport runway 08/26 (measured from the orthophoto). Terrain is flattened under it.
const rwA = ll2world(47.25887, 11.33160), rwB = ll2world(47.26163, 11.35711);   // west (08) and east (26) thresholds
const RUNWAY = { a: rwA, b: rwB, width: 45, elev: 0, hdg: 0, length: rwA.distanceTo(rwB) };
{
  const dir = rwB.clone().sub(rwA).normalize(), n = new THREE.Vector3(-dir.z, 0, dir.x);
  let sum = 0, cnt = 0;
  for (let t = 0; t <= 1; t += 0.05) { const p = rwA.clone().lerp(rwB, t); sum += heightAt(p.x, p.z); cnt++; }
  RUNWAY.elev = sum / cnt;
  RUNWAY.hdg = (Math.atan2(dir.x, -dir.z) / DEG + 360) % 360;
  // flatten a corridor (runway + 150 m shoulders, blended out to 400 m)
  const bx0 = Math.min(rwA.x, rwB.x) - 700, bx1 = Math.max(rwA.x, rwB.x) + 700, bz0 = Math.min(rwA.z, rwB.z) - 700, bz1 = Math.max(rwA.z, rwB.z) + 700;
  const i0 = Math.max(0, Math.floor((bx0 - X0) / cell)), i1 = Math.min(W - 1, Math.ceil((bx1 - X0) / cell));
  const j0 = Math.max(0, Math.floor((bz0 - Z0) / cell)), j1 = Math.min(H - 1, Math.ceil((bz1 - Z0) / cell));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const x = (i + 0.5) * cell + X0, z = (j + 0.5) * cell + Z0;
    const rx = x - rwA.x, rz = z - rwA.z;
    const along = rx * dir.x + rz * dir.z, across = Math.abs(rx * n.x + rz * n.z);
    const da = Math.max(0, -along, along - RUNWAY.length), dc = Math.max(0, across - 150), d = Math.sqrt(da * da + dc * dc);   // (no Math.hypot: hot loop)
    if (d < 400) { const k = j * W + i, w = d < 1 ? 1 : 1 - d / 400; hts[k] = hts[k] * (1 - w) + RUNWAY.elev * w; }
  }
}

// ---- terrain mesh: one mesh per 256x256 chunk (= one z12 tile) so per-chunk photos can be applied.
// STREAMED (2026-12b, 133 chunks would be ~500 MB of geometry): every chunk always has a COARSE vertex buffer (grid stride
// 4, ~4.5 k vertices, built at boot) with two index buffers (stride 4 / 8 = LOD 2 / 3). The FULL vertex buffer (stride 1,
// LOD 0 / 1, 66 k vertices) only exists near the camera: built in time slices (updateTerrainLod: ~2 ms per frame, more when a
// chunk that should already be fine is missing), uploaded ahead through ctx.perf.preupload, disposed with hysteresis. Index
// buffers depend only on the grid size -> shared by all chunks (4 size classes). CPU copies of the vertex data are dropped
// once uploaded (heightAt / hts are the CPU truth). A chunk whose full buffer is not ready yet draws its coarse LOD.
// Cracks between neighbours at different strides are hidden by a vertical skirt around every chunk (depth = the coarsest
// LOD's worst edge error); on the map border the skirt reaches down to the ground ring (GROUND_Y).
// Attributes: position (f32), normal (i8 normalised), uv (f32, whole map), color (u8 normalised). (The chunk uv of the
// per-chunk photo is derived from uv in the terrain shader: graphics.js hiXf.)
// Ground beyond the map edge ("ground ring"): its inner edge follows the terrain's border heights (a flat ring at one
// height floated ~80 m above the plain north of Munich - a pale gap under it - and stood as a cliff under the Alps). Per map
// side: border samples every RING_STEP cells, y = the lowest border height within +-12 cells - 8 m (so the ring is never
// above any terrain LOD at the edge; the border skirts reach below it).
const RING_STEP = 8, RING_D = [0, 4000, 25000, 250000], RING_FAR_Y = 520;
let _ring = null;
function ringProfile() {
  if (_ring) return _ring;
  const side = (n, at) => {
    const idx = _sampleList(n, RING_STEP), y = new Float32Array(idx.length), lp = new Float32Array(idx.length);
    idx.forEach((c, m) => { let lo = 1e9; for (let q = Math.max(0, c - 12); q <= Math.min(n - 1, c + 12); q++) lo = Math.min(lo, at(q)); y[m] = lo - 8; });
    for (let m = 0; m < y.length; m++) { let a = 0, k = 0; for (let q = Math.max(0, m - 16); q <= Math.min(y.length - 1, m + 16); q++) { a += y[q]; k++; } lp[m] = a / k; }
    return { idx, y, lp, n };
  };
  const R = { n: side(W, i => hts[i]), s: side(W, i => hts[(H - 1) * W + i]), w: side(H, j => hts[j * W]), e: side(H, j => hts[j * W + W - 1]) };
  for (const [a, ea, b, eb] of [['n', 0, 'w', 0], ['n', 1, 'e', 0], ['s', 0, 'w', 1], ['s', 1, 'e', 1]]) {   // shared corners
    const ia = ea ? R[a].y.length - 1 : 0, ib = eb ? R[b].y.length - 1 : 0, v = Math.min(R[a].y[ia], R[b].y[ib]);
    R[a].y[ia] = R[b].y[ib] = v; R[a].lp[ia] = R[b].lp[ib] = (R[a].lp[ia] + R[b].lp[ib]) / 2;
  }
  return _ring = R;
}
// inner ring height at grid index c (cells along the side) of side 'n' | 's' | 'w' | 'e'
function ringEdgeY(sd, c) {
  const S = ringProfile()[sd], f = Math.min(c / RING_STEP, S.y.length - 1.0001), m = Math.floor(f), m1 = Math.min(m + 1, S.y.length - 1);
  const c0 = S.idx[m], c1 = S.idx[m1], t = c1 > c0 ? Math.min(1, Math.max(0, (c - c0) / (c1 - c0))) : 0;
  return S.y[m] + (S.y[m1] - S.y[m]) * t;
}
function buildGroundRing() {
  const R = ringProfile(), x0 = X0 + cell * 0.5 + 2, x1 = X1 - cell * 0.5 - 2, z0 = Z0 + cell * 0.5 + 2, z1 = Z1 - cell * 0.5 - 2;
  const P = [], IX = [], K = RING_D.length;
  const hk = (S, m, k) => k === 0 ? S.y[m] : k === 1 ? S.lp[m] : k === 2 ? S.lp[m] * 0.15 + RING_FAR_Y * 0.85 : RING_FAR_Y;
  const tri = (a, b, c) => {   // upward-facing whatever the order given
    const ux = P[3 * b] - P[3 * a], uz = P[3 * b + 2] - P[3 * a + 2], vx = P[3 * c] - P[3 * a], vz = P[3 * c + 2] - P[3 * a + 2];
    if (uz * vx - ux * vz >= 0) IX.push(a, b, c); else IX.push(a, c, b);
  };
  const first = {};
  for (const [sd, nx, nz] of [['n', 0, -1], ['s', 0, 1], ['w', -1, 0], ['e', 1, 0]]) {
    const S = R[sd], M = S.idx.length, base = P.length / 3; first[sd] = { base, M };
    for (let m = 0; m < M; m++) {
      const c = S.idx[m] / (S.n - 1), px = nx ? (nx < 0 ? x0 : x1) : x0 + (x1 - x0) * c, pz = nz ? (nz < 0 ? z0 : z1) : z0 + (z1 - z0) * c;
      for (let k = 0; k < K; k++) P.push(px + nx * RING_D[k], hk(S, m, k), pz + nz * RING_D[k]);
    }
    for (let m = 0; m < M - 1; m++) for (let k = 0; k < K - 1; k++) {
      const a = base + m * K + k, b = a + 1, c = a + K, d = c + 1;
      tri(a, b, c); tri(b, d, c);
    }
  }
  // corners: the square sector between two sides' offset lines
  for (const [a, ea, b, eb, sx, sz] of [['n', 0, 'w', 0, -1, -1], ['n', 1, 'e', 0, 1, -1], ['s', 0, 'w', 1, -1, 1], ['s', 1, 'e', 1, 1, 1]]) {
    const A = first[a].base + (ea ? first[a].M - 1 : 0) * K, B = first[b].base + (eb ? first[b].M - 1 : 0) * K, E = P.length / 3;
    const cx = sx < 0 ? x0 : x1, cz = sz < 0 ? z0 : z1;
    for (let k = 0; k < K; k++) P.push(cx + sx * RING_D[k], (P[3 * (A + k) + 1] + P[3 * (B + k) + 1]) / 2, cz + sz * RING_D[k]);
    for (let k = 0; k < K - 1; k++) { tri(A + k, A + k + 1, E + k + 1); if (k) tri(A + k, E + k + 1, E + k); tri(E + k, E + k + 1, B + k + 1); if (k) tri(E + k, B + k + 1, B + k); else tri(A, E + 1, B + 1); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  const nrm = new Float32Array(P.length); for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setIndex(IX);
  return g;
}
const terrain = new THREE.Group();
const chunks = [];
const LOD_STRIDES = [1, 2, 4, 8];
const LOD_DIST = [3000, 9000, 24000];   // m from the camera to the chunk box where stride 2 / 4 / 8 start (x quality.terrainLod)
const GROUND_Y = 560;             // flat ground ring beyond the map edge
const FULL_PREFETCH = 3500, FULL_EVICT = 9000, FULL_MAX = 48;   // full buffers: built this far before needed, kept this much past
const _sampleList = (n, s) => { const a = []; for (let k = 0; k < n - 1; k += s) a.push(k); a.push(n - 1); return a; };
const SUN = new THREE.Vector3(0.35, 0.8, 0.5).normalize();
const freeOnUpload = function () { this.array = null; };   // three.js keeps the GL buffer; the CPU copy is not needed again
const chunkDims = (cx, cy) => { const i0 = cx * CHUNK, j0 = cy * CHUNK; return { i0, j0, nw: Math.min(W - 1, i0 + CHUNK) - i0 + 1, nh: Math.min(H - 1, j0 + CHUNK) - j0 + 1 }; };
// shared index buffer: vertex grid gw x gh (+ skirt ring after it), rows/columns `I`, `J` (vertex grid indices)
const idxCache = new Map();
function gridIndex(gw, gh, I, J, key) {
  let a = idxCache.get(key); if (a) return a;
  const vid = (i, j) => j * gw + i, N = gw * gh, skN = N, skE = N + gw, skS = N + gw + gh, skW = N + 2 * gw + gh;
  const nT = (I.length - 1) * (J.length - 1) * 2 + 2 * 2 * (I.length - 1 + J.length - 1);
  const idx = new Uint32Array(nT * 3); let n = 0;
  for (let b = 0; b < J.length - 1; b++) for (let a2 = 0; a2 < I.length - 1; a2++) {
    const p = vid(I[a2], J[b]), q = vid(I[a2 + 1], J[b]), r = vid(I[a2], J[b + 1]), s = vid(I[a2 + 1], J[b + 1]);
    idx[n++] = p; idx[n++] = r; idx[n++] = q; idx[n++] = q; idx[n++] = r; idx[n++] = s;
  }
  // skirt strips, perimeter walked clockwise seen from above (north edge west->east, ...) so faces point outwards
  const strip = list => { for (let k = 0; k < list.length - 1; k++) { const [p0, s0] = list[k], [p1, s1] = list[k + 1]; idx[n++] = p0; idx[n++] = p1; idx[n++] = s0; idx[n++] = p1; idx[n++] = s1; idx[n++] = s0; } };
  strip(I.map(i => [vid(i, 0), skN + i]));
  strip(J.map(j => [vid(gw - 1, j), skE + j]));
  strip(I.slice().reverse().map(i => [vid(i, gh - 1), skS + i]));
  strip(J.slice().reverse().map(j => [vid(0, j), skW + j]));
  a = new THREE.BufferAttribute(n === idx.length ? idx : idx.slice(0, n), 1);
  idxCache.set(key, a);
  return a;
}
// skirt depth of a chunk: worst height error of the coarsest LOD (stride 8) along its edges (+ margin)
function skirtDepth(d) {
  const { i0, j0, nw, nh } = d, sMax = LOD_STRIDES[LOD_STRIDES.length - 1];
  let err = 0;
  const edgeErr = (n, h) => {
    const S = _sampleList(n, sMax);
    for (let a = 0; a < S.length - 1; a++) for (let k = S[a] + 1; k < S[a + 1]; k++) {
      const t = (k - S[a]) / (S[a + 1] - S[a]);
      err = Math.max(err, Math.abs(h(k) - (h(S[a]) * (1 - t) + h(S[a + 1]) * t)));
    }
  };
  edgeErr(nw, i => hts[j0 * W + i0 + i]); edgeErr(nw, i => hts[(j0 + nh - 1) * W + i0 + i]);
  edgeErr(nh, j => hts[(j0 + j) * W + i0]); edgeErr(nh, j => hts[(j0 + j) * W + i0 + nw - 1]);
  return Math.max(12, err * 1.25 + 6);
}
// vertex buffer of a chunk on the sub-grid I x J (full-grid sample indices) + skirt ring. A generator: yields every few rows
// (time slicing); the result is the attribute set.
function* vertexJob(m, I, J) {
  const u = m.userData, { i0, j0 } = u.dims, gw = I.length, gh = J.length, N = gw * gh, NV = N + 2 * gw + 2 * gh;
  const pos = new Float32Array(NV * 3), uv = new Float32Array(NV * 2), col = new Uint8Array(NV * 3), nor = new Int8Array(NV * 3);
  for (let b = 0; b < gh; b++) {
    const j = j0 + J[b];
    for (let a = 0; a < gw; a++) {
      const i = i0 + I[a], k = j * W + i, v = b * gw + a;
      pos[3 * v] = (i + 0.5) * cell + X0; pos[3 * v + 1] = hts[k]; pos[3 * v + 2] = (j + 0.5) * cell + Z0;
      uv[2 * v] = (i + 0.5) / W; uv[2 * v + 1] = 1 - (j + 0.5) / H;
      const hl = hts[j * W + Math.max(i - 1, 0)], hr = hts[j * W + Math.min(i + 1, W - 1)];
      const hu = hts[Math.max(j - 1, 0) * W + i], hd = hts[Math.min(j + 1, H - 1) * W + i];
      const nx = hl - hr, ny = 2 * cell, nz = hu - hd, l = Math.sqrt(nx * nx + ny * ny + nz * nz);   // (not Math.hypot: hot loop)
      nor[3 * v] = Math.round(nx / l * 127); nor[3 * v + 1] = Math.round(ny / l * 127); nor[3 * v + 2] = Math.round(nz / l * 127);
      const s = 0.84 + 0.28 * Math.max(0, (nx * SUN.x + ny * SUN.y + nz * SUN.z) / l);
      col[3 * v] = col[3 * v + 1] = col[3 * v + 2] = Math.min(255, Math.round(s / 1.12 * 255));
    }
    if ((b & 15) === 15) yield;
  }
  // skirt vertices: a copy of every edge vertex, lowered. Order: north (j=0), east (i=gw-1), south (j=gh-1), west (i=0)
  const vid = (a, b) => b * gw + a, skN = N, skE = N + gw, skS = N + gw + gh, skW = N + 2 * gw + gh, depth = u.skirt, bd = u.border;
  const copyV = (dst, src, ringY) => {   // ringY: the ground ring's height there on a map-border edge, else null
    pos[3 * dst] = pos[3 * src]; pos[3 * dst + 2] = pos[3 * src + 2];
    const y = pos[3 * src + 1] - depth;
    pos[3 * dst + 1] = ringY !== null ? Math.min(y, ringY - 6) : y;
    for (let c = 0; c < 3; c++) { nor[3 * dst + c] = nor[3 * src + c]; col[3 * dst + c] = col[3 * src + c]; }
    uv[2 * dst] = uv[2 * src]; uv[2 * dst + 1] = uv[2 * src + 1];
  };
  for (let a = 0; a < gw; a++) { const i = i0 + I[a]; copyV(skN + a, vid(a, 0), bd.n ? ringEdgeY('n', i) : null); copyV(skS + a, vid(a, gh - 1), bd.s ? ringEdgeY('s', i) : null); }
  for (let b = 0; b < gh; b++) { const j = j0 + J[b]; copyV(skE + b, vid(gw - 1, b), bd.e ? ringEdgeY('e', j) : null); copyV(skW + b, vid(0, b), bd.w ? ringEdgeY('w', j) : null); }
  const attrs = {
    position: new THREE.BufferAttribute(pos, 3), normal: new THREE.BufferAttribute(nor, 3, true),
    uv: new THREE.BufferAttribute(uv, 2), color: new THREE.BufferAttribute(col, 3, true),
  };
  for (const k in attrs) attrs[k].onUpload(freeOnUpload);
  return attrs;
}
function makeGeo(attrs, index, stride, m) {
  const g = new THREE.BufferGeometry();
  for (const k in attrs) g.setAttribute(k, attrs[k]);
  g.setIndex(index); g.userData.stride = stride;
  g.boundingSphere = m.userData.sphere; g.boundingBox = m.userData.bbox;
  return g;
}
const runJob = job => { let r; do r = job.next(); while (!r.done); return r.value; };
function buildCoarse(m) {
  const u = m.userData, { nw, nh } = u.dims, I = _sampleList(nw, 4), J = _sampleList(nh, 4);
  const attrs = runJob(vertexJob(m, I, J));
  const gw = I.length, gh = J.length, all = n => Array.from({ length: n }, (_, k) => k);
  u.lods[2] = makeGeo(attrs, gridIndex(gw, gh, all(gw), all(gh), `c${gw},${gh},4`), 4, m);
  u.lods[3] = makeGeo(attrs, gridIndex(gw, gh, _sampleList(gw, 2), _sampleList(gh, 2), `c${gw},${gh},8`), 8, m);
}
function finishFull(m, attrs) {
  const u = m.userData, { nw, nh } = u.dims, all = Array.from({ length: nw }, (_, k) => k), allJ = Array.from({ length: nh }, (_, k) => k);
  u.lods[0] = makeGeo(attrs, gridIndex(nw, nh, all, allJ, `f${nw},${nh},1`), 1, m);
  u.lods[1] = makeGeo(attrs, gridIndex(nw, nh, _sampleList(nw, 2), _sampleList(nh, 2), `f${nw},${nh},2`), 2, m);
  u.full = true; stream.built++;
  // upload ahead (perf.js budgets the bytes per frame), not in the frame the chunk turns fine
  if (ctx.perf?.preupload) for (const g of [u.lods[1], u.lods[0]]) ctx.perf.preupload(new THREE.Mesh(g, m.material));
}
function dropFull(m) {
  const u = m.userData;
  if (u.lod < 2) { u.lod = 2; m.geometry = u.lods[2]; }
  for (const k of [0, 1]) { const g = u.lods[k]; if (!g) continue; g.index = g.userData.own || null; g.dispose(); u.lods[k] = null; }   // (shared index kept)
  u.full = false; stream.dropped++;
}
const reliefMesh = relief ? new ReliefMesh({ relief, hts, W, H, cell, X0, Z0, CHUNK, NCX, NCY, chunks, triHeight, gridIndex, sampleList: _sampleList, freeOnUpload }) : null;
function buildTerrain(baseTexture) {
  const box3 = new THREE.Box3(), sph = new THREE.Sphere();
  for (let cy = 0; cy < NCY; cy++) for (let cx = 0; cx < NCX; cx++) {
    const dims = chunkDims(cx, cy), { i0, j0, nw, nh } = dims;
    let y0 = 1e9, y1 = -1e9;
    for (let j = j0; j < j0 + nh; j++) for (let i = i0; i < i0 + nw; i++) { const h = hts[j * W + i]; if (h < y0) y0 = h; if (h > y1) y1 = h; }
    const box = { x0: (i0 + 0.5) * cell + X0, x1: (i0 + nw - 0.5) * cell + X0, z0: (j0 + 0.5) * cell + Z0, z1: (j0 + nh - 0.5) * cell + Z0, y0, y1 };
    const skirt = skirtDepth(dims);
    const border = { n: cy === 0, s: cy === NCY - 1, w: cx === 0, e: cx === NCX - 1 };
    const yLow = Math.min(y0 - skirt, border.n || border.s || border.w || border.e ? y0 - 400 : 1e9);   // (border skirts reach below the ground ring)
    box3.min.set(box.x0, yLow, box.z0); box3.max.set(box.x1, y1, box.z1); box3.getBoundingSphere(sph);
    const mesh = new THREE.Mesh(undefined, new THREE.MeshBasicMaterial({ map: baseTexture, vertexColors: true, color: new THREE.Color(1.12, 1.12, 1.12) }));   // colour attr is u8 = shade / 1.12
    mesh.userData = { cx, cy, dims, lods: [null, null, null, null], lod: 2, skirt, border, box, full: false, job: null, d: 0,
      bbox: box3.clone(), sphere: sph.clone() };
    buildCoarse(mesh);
    mesh.geometry = mesh.userData.lods[2];
    terrain.add(mesh); chunks.push(mesh);
    if (ctx.perf?.preupload) { ctx.perf.preupload(mesh); ctx.perf.preupload(new THREE.Mesh(mesh.userData.lods[3], mesh.material)); }
  }
  // ground beyond the map edge: a ring (frame) around the map rectangle following the border heights (buildGroundRing) - no overdraw under the terrain
  {
    const skirt = new THREE.Mesh(buildGroundRing(), new THREE.MeshBasicMaterial({ color: 0x5d6b52 }));
    skirt.frustumCulled = false; skirt.name = 'groundRing';
    terrain.add(skirt);
  }
  // full detail right away around the first camera positions (menu fly-by start, spawn): no coarse terrain on the first frames
  if (!stream.bootPoints.length) { const a = place('Absam')?.p; if (a) stream.bootPoints.push(new THREE.Vector3(a.x, 2600, a.z + 9000)); }
  for (const p of stream.bootPoints) { updateTerrainLod(p, ctx.quality?.terrainLod ?? 1, Infinity); }
  return terrain;
}
// distance from p to a chunk box (3D)
const boxDist = (b, p) => { const dx = Math.max(b.x0 - p.x, 0, p.x - b.x1), dz = Math.max(b.z0 - p.z, 0, p.z - b.z1), dy = Math.max(b.y0 - p.y, 0, p.y - b.y1); return Math.sqrt(dx * dx + dy * dy + dz * dz); };
const stream = { budget: 2, built: 0, dropped: 0, ms: 0, msMax: 0, pending: 0, full: 0, bootPoints: [], vel: new THREE.Vector3(), last: null, lastT: 0 };
const _ahead = new THREE.Vector3();
stream.ahead = _ahead;   // look-ahead point (6 s along the camera velocity): other streamers use it too (graphics.js photos)
// choose the LOD of every chunk from the camera position + stream full-res buffers (call once per frame; cheap: 133 box
// distances). scale > 1 keeps full detail further out. Hysteresis (8 %) avoids flicker at the thresholds.
// budgetMs: CPU time for building full buffers this frame (default stream.budget; more when a needed chunk is missing).
const lodStats = [0, 0, 0, 0];
function updateTerrainLod(p, scale = 1, budgetMs) {
  // camera velocity (low-passed) -> look-ahead point 6 s ahead (fast low-level flight: build before the chunk is close)
  const now = performance.now();
  if (stream.last && now > stream.lastT) {
    const dt = (now - stream.lastT) / 1000, jump = stream.last.distanceToSquared(p) > 4e6;
    if (jump) stream.vel.set(0, 0, 0);
    else if (dt < 0.5) stream.vel.lerp(_ahead.copy(p).sub(stream.last).divideScalar(Math.max(dt, 1e-3)), Math.min(1, dt * 2));
  }
  (stream.last ??= new THREE.Vector3()).copy(p); stream.lastT = now;
  _ahead.copy(p).addScaledVector(stream.vel, 6);
  lodStats.fill(0);
  const needR = LOD_DIST[1] * scale * 1.08;
  let best = null, bestD = Infinity, urgent = false, nFull = 0;
  for (const m of chunks) {
    const u = m.userData, b = u.box;
    const d = boxDist(b, p), da = Math.min(d, boxDist(b, _ahead));
    u.d = d;
    let l = 0;
    for (let k = 0; k < LOD_DIST.length; k++) if (d > LOD_DIST[k] * scale * (k >= u.lod ? 1.08 : 1)) l = k + 1;
    if (l < 2 && !u.full) { l = 2; if (d < needR) urgent = true; }
    if (l !== u.lod) { u.lod = l; m.geometry = u.lods[l]; }
    lodStats[l]++;
    if (u.full) nFull++;
    else if (da < needR + FULL_PREFETCH && da < bestD) { bestD = da; best = m; }
  }
  // evict full buffers far away (and the farthest beyond the cap)
  if (nFull > 0) for (const m of chunks) {
    const u = m.userData;
    if (u.full && u.d > needR + FULL_EVICT && boxDist(u.box, _ahead) > needR + FULL_EVICT) { dropFull(m); nFull--; }
  }
  if (nFull > FULL_MAX) {
    const f = chunks.filter(m => m.userData.full).sort((a, b) => b.userData.d - a.userData.d);
    for (let k = 0; k < nFull - FULL_MAX && f[k].userData.d > needR; k++) dropFull(f[k]);
  }
  stream.full = nFull;
  // build: continue the running job (or start the nearest missing one) within the time budget
  const budget = budgetMs ?? (urgent ? 6 : stream.budget);
  const t0 = performance.now();
  stream.pending = 0;
  while (performance.now() - t0 < budget) {
    let j = stream.job;
    if (!j) {
      if (!best) break;
      const u = best.userData, I = Array.from({ length: u.dims.nw }, (_, k) => k), J = Array.from({ length: u.dims.nh }, (_, k) => k);
      j = stream.job = { m: best, it: vertexJob(best, I, J) }; best = null;
    }
    const r = j.it.next();
    if (r.done) {
      stream.job = null;
      finishFull(j.m, r.value);
      // next candidate
      best = null; bestD = Infinity;
      for (const m of chunks) { const u = m.userData; if (u.full) continue; const da = Math.min(u.d, boxDist(u.box, _ahead)); if (da < needR + FULL_PREFETCH && da < bestD) { bestD = da; best = m; } }
    }
  }
  const ms = performance.now() - t0; stream.ms = ms; stream.msMax = Math.max(stream.msMax * 0.99, ms);
  stream.pending = stream.job ? 1 : 0;
  reliefMesh?.update(p, _ahead, scale, budgetMs);
  return lodStats;
}
// for tests / tools: true while a full buffer that is needed right now is still being built
const streamBusy = () => !!stream.job || chunks.some(m => !m.userData.full && m.userData.d < LOD_DIST[1] * (ctx.quality?.terrainLod ?? 1));
function terrainStats() {
  let fullN = 0; for (const m of chunks) if (m.userData.full) fullN++;
  return { chunks: chunks.length, full: fullN, built: stream.built, dropped: stream.dropped, lod: lodStats.slice(), ms: +stream.msMax.toFixed(2) };
}

// ---- places
const places = [
  { n: 'Innsbruck', lat: 47.2683, lon: 11.3933, cls: 'big' },
  { n: 'Absam', lat: 47.2964, lon: 11.5058, cls: 'big' },
  { n: 'Gnadenwald', lat: 47.3180, lon: 11.5620, cls: 'big' },
  { n: 'Hall in Tirol', lat: 47.2809, lon: 11.5078 },
  { n: 'Rum', lat: 47.2869, lon: 11.4580 },
  { n: 'Thaur', lat: 47.2958, lon: 11.4752 },
  { n: 'Mils', lat: 47.2860, lon: 11.5260 },
  { n: 'Igls', lat: 47.2306, lon: 11.4103 },
  { n: 'Völs', lat: 47.2575, lon: 11.3320 },
  { n: '✈ Innsbruck Airport', lat: 47.2602, lon: 11.3440 },
  { n: 'Bergisel', lat: 47.2486, lon: 11.3997 },
  { n: '▲ Hafelekar', lat: 47.3125, lon: 11.3861, cls: 'peak', r: 500 },
  { n: '▲ Großer Bettelwurf', lat: 47.3478, lon: 11.5247, cls: 'peak', r: 600 },
  { n: '▲ Patscherkofel', lat: 47.2089, lon: 11.4608, cls: 'peak', r: 500 },
  { n: '▲ Glungezer', lat: 47.2186, lon: 11.5236, cls: 'peak', r: 1500 },
  // the outer ring of the 7 x 6 tile map (2026-12)
  { n: 'Seefeld', lat: 47.3297, lon: 11.1878, cls: 'big' },
  { n: 'Schwaz', lat: 47.3517, lon: 11.7095, cls: 'big' },
  { n: 'Zirl', lat: 47.2738, lon: 11.2397 },
  { n: 'Scharnitz', lat: 47.3886, lon: 11.2647 },
  { n: 'Fulpmes', lat: 47.1476, lon: 11.3497 },
  { n: 'Neustift im Stubaital', lat: 47.1101, lon: 11.3075 },
  { n: 'Matrei am Brenner', lat: 47.1283, lon: 11.4519 },
  { n: 'Maurach am Achensee', lat: 47.4206, lon: 11.7461 },
  { n: '▲ Birkkarspitze', lat: 47.4108, lon: 11.4375, cls: 'peak', r: 500 },
  { n: '▲ Serles', lat: 47.1236, lon: 11.3836, cls: 'peak', r: 500 },
  { n: '▲ Reither Spitze', lat: 47.3231, lon: 11.2357, cls: 'peak', r: 500 },
  { n: '▲ Kellerjoch', lat: 47.3192, lon: 11.7703, cls: 'peak', r: 500 },
  // Bavarian rows (2026-12b: north to Munich)
  { n: 'München', lat: 48.1374, lon: 11.5755, cls: 'big' },
  { n: 'Starnberg', lat: 47.9973, lon: 11.3407, cls: 'big' },
  { n: 'Bad Tölz', lat: 47.7604, lon: 11.5579, cls: 'big' },
  { n: 'Mittenwald', lat: 47.4424, lon: 11.2614, cls: 'big' },
  { n: 'Wolfratshausen', lat: 47.9133, lon: 11.4214 },
  { n: 'Geretsried', lat: 47.8580, lon: 11.4800 },
  { n: 'Kochel am See', lat: 47.6589, lon: 11.3687 },
  { n: 'Walchensee', lat: 47.5928, lon: 11.3083 },
  { n: 'Lenggries', lat: 47.6800, lon: 11.5740 },
  { n: 'Holzkirchen', lat: 47.8860, lon: 11.7000 },
  { n: 'Tegernsee', lat: 47.7110, lon: 11.7580 },
  { n: 'Achenkirch', lat: 47.5250, lon: 11.7050 },
  { n: 'Sylvensteinsee', lat: 47.5720, lon: 11.5400 },
  { n: 'Frauenkirche', lat: 48.1386, lon: 11.5736 },
  { n: 'Olympiaturm', lat: 48.1745, lon: 11.5536 },
  { n: 'Allianz Arena', lat: 48.2188, lon: 11.6247 },
  { n: 'Schloss Nymphenburg', lat: 48.1583, lon: 11.5033 },
  { n: '▲ Herzogstand', lat: 47.6177, lon: 11.3069, cls: 'peak', r: 400 },
  { n: '▲ Benediktenwand', lat: 47.6528, lon: 11.4655, cls: 'peak', r: 500 },
  { n: '▲ Westliche Karwendelspitze', lat: 47.4254, lon: 11.2938, cls: 'peak', r: 400 },
];
for (let k = places.length - 1; k >= 0; k--) { const q = ll2world(places[k].lat, places[k].lon); if (q.x < X0 || q.x > X1 || q.z < Z0 || q.z > Z1) places.splice(k, 1); }   // (older, smaller data)
for (const p of places) {
  p.p = ll2world(p.lat, p.lon);
  if (p.cls === 'peak') { p.p = snapToPeak(p.p, p.r); p.n += ` ${Math.round(heightAt(p.p.x, p.p.z))} m`; }
  p.p.y = heightAt(p.p.x, p.p.z) + (p.cls === 'peak' ? 20 : 60);
}
const place = name => places.find(p => p.n.includes(name));

// ---- forest mask (data/forest.bin, 1 bit per pixel, 768 px per z12 tile, LSB-first): fetched in the background
// world.forest = { w, h, bits: Uint8Array | null, top: Uint8Array | null }, world.loadForest() -> promise of it (trees.js, damage.js)
// top: tree heights (m, + 128 = measured by laser, 0 = no forest) in cells of 2 x 2 mask pixels (tools/encode_trees.py); null: sizes by chance
const forest = { w: window.FOREST?.w || 0, h: window.FOREST?.h || 0, bits: null, top: null };
let forestP = null;
function loadForest() {
  const F = window.FOREST;
  const heights = async () => {
    try {
      if (!F.heights || /[?&]treeheights=0/.test(globalThis.location?.search || '')) return null;
      const r = await fetch(F.heights); if (!r.ok) throw new Error('HTTP ' + r.status);
      const b = await gunzip(await r.arrayBuffer()), d = new DataView(b.buffer, b.byteOffset), w = d.getUint32(8, true), h = d.getUint32(12, true);
      if (d.getUint32(0) !== 0x544a5448 || w !== F.w >> 1 || h !== F.h >> 1 || b.length !== 16 + w * h) throw new Error('format');
      return b.slice(16);
    } catch (e) { console.warn('tree heights', e); return null; }
  };
  if (!forestP) forestP = !F ? Promise.resolve(null) : (async () => {
    const top = heights();
    if (F.data) { const b = atob(F.data); forest.bits = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) forest.bits[i] = b.charCodeAt(i); }
    else forest.bits = new Uint8Array(F.buf || await (await fetch(F.bin)).arrayBuffer());
    F.buf = null; forest.top = await top;
    return forest;
  })().catch(e => { console.warn('forest mask', e); return null; });
  return forestP;
}
if (typeof fetch !== 'undefined' && window.FOREST && !window.FOREST.data) loadForest();

export const world = {
  forest, loadForest,
  W, H, hts, cell, WM, DM, X0, X1, Z0, Z1, CORE, CORE_Z0, FRAME, CHUNK, NCX, NCY, bounds: T, inMap,
  relief, reliefMesh, triHeight,
  ll2world, world2ll, heightAt, maxHeightAround, snapToPeak,
  RUNWAY, places, place,
  terrain, chunks, buildTerrain, updateTerrainLod, LOD_STRIDES, LOD_DIST, lodStats, GROUND_Y, stream, streamBusy, terrainStats,
};
ctx.world = world;
