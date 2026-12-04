// Terrain data, coordinate helpers, terrain mesh, named places.
// World frame: x = east (m), y = up (m above sea level, real), z = south (m). North = -z.
import { ctx, THREE, DEG } from './ctx.js';

const T = window.TERRAIN;
const W = T.w, H = T.h;
const bin = atob(T.data);
const hts = new Float32Array(W * H);
for (let k = 0; k < W * H; k++) hts[k] = (bin.charCodeAt(2 * k) | (bin.charCodeAt(2 * k + 1) << 8)) / T.scale;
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
// Other modules use the map as [-WM/2, WM/2] x [-DM/2, DM/2]: the extent is grown symmetrically (tools/mapframe.py
// asserts it). An off-centre extent would need those modules to switch to world.X0 / Z0.
if (Math.abs(X0 + X1) > 1 || Math.abs(Z0 + Z1) > 1 || Math.abs(Z1 - Z0 - DM) > 1) console.warn('[world] map extent is not centred on the world origin', X0, X1, Z0, Z1);
// the original 5 x 4 tile map (half extents): the core of the action (combat spawn distances etc. are tuned to it)
const TILE_M = 360 / 4096 * KX;
const CORE = { hx: 2.5 * TILE_M, hz: 2 * TILE_M };
const CHUNK = 256;                       // one z12 elevation tile = 256 grid samples; hi-res photo chunks align to this
const NCX = W / CHUNK, NCY = H / CHUNK;  // 7 x 6 chunks (5 x 4 before 2026-12)

function ll2world(lat, lon) {
  return new THREE.Vector3((lon - LON0) * KX, 0, (MERC0 - mercY(lat)) * KM);
}
function world2ll(x, z) {
  const m = MERC0 - z / KM;
  return { lat: (2 * Math.atan(Math.exp(m)) - Math.PI / 2) / DEG, lon: LON0 + x / KX };
}
function heightAt(x, z) {
  let fi = (x - X0) / cell - 0.5, fj = (z - Z0) / cell - 0.5;
  fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
  return (hts[k] * (1 - a) + hts[k + 1] * a) * (1 - b) + (hts[k + W] * (1 - a) + hts[k + W + 1] * a) * b;
}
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
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x = (i + 0.5) * cell + X0, z = (j + 0.5) * cell + Z0;
    const rx = x - rwA.x, rz = z - rwA.z;
    const along = rx * dir.x + rz * dir.z, across = Math.abs(rx * n.x + rz * n.z);
    const da = Math.max(0, -along, along - RUNWAY.length), dc = Math.max(0, across - 150), d = Math.sqrt(da * da + dc * dc);   // (1.3 M samples at load: no Math.hypot)
    if (d < 400) { const k = j * W + i, w = d < 1 ? 1 : 1 - d / 400; hts[k] = hts[k] * (1 - w) + RUNWAY.elev * w; }
  }
}

// ---- terrain mesh: one mesh per 256x256 chunk so hi-res photos can be applied per chunk.
// LOD: every chunk has one shared vertex buffer and 3 index buffers (grid stride 1, 2, 4 = TERRAIN_LOD geometries sharing
// the same BufferAttributes, so only the index differs). updateTerrainLod(camPos) picks one per chunk by camera distance.
// Cracks between neighbours at different strides are hidden by a short vertical skirt around every chunk (depth = the
// coarsest LOD's worst edge error); on the map border the skirt reaches down to the ground ring (GROUND_Y).
// Attributes: position (f32), normal (i8 normalised), uv (f32, whole map), color (u8 normalised). (The chunk uv of the hi-res
// photo is derived from uv in the terrain shader: graphics.js hiXf.)
const terrain = new THREE.Group();
const chunks = [];
const LOD_STRIDES = [1, 2, 4];
const LOD_DIST = [3000, 9000];    // m from the camera to the chunk box where stride 2 / stride 4 start (x quality.terrainLod)
const GROUND_Y = 560;             // flat ground ring beyond the map edge
const _sampleList = (n, s) => { const a = []; for (let k = 0; k < n - 1; k += s) a.push(k); a.push(n - 1); return a; };
function buildTerrain(baseTexture) {
  const sun = new THREE.Vector3(0.35, 0.8, 0.5).normalize();
  for (let cy = 0; cy < NCY; cy++) for (let cx = 0; cx < NCX; cx++) {
    const i0 = cx * CHUNK, j0 = cy * CHUNK;
    const i1 = Math.min(W - 1, i0 + CHUNK), j1 = Math.min(H - 1, j0 + CHUNK);   // share edge row with the neighbour
    const nw = i1 - i0 + 1, nh = j1 - j0 + 1, N = nw * nh, NS = 2 * nw + 2 * nh, NV = N + NS;
    const pos = new Float32Array(NV * 3), uv = new Float32Array(NV * 2), col = new Uint8Array(NV * 3), nor = new Int8Array(NV * 3);
    let y0 = 1e9, y1 = -1e9;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const k = j * W + i, v = (j - j0) * nw + (i - i0);
      pos[3 * v] = (i + 0.5) * cell + X0; pos[3 * v + 1] = hts[k]; pos[3 * v + 2] = (j + 0.5) * cell + Z0;
      y0 = Math.min(y0, hts[k]); y1 = Math.max(y1, hts[k]);
      uv[2 * v] = (i + 0.5) / W; uv[2 * v + 1] = 1 - (j + 0.5) / H;
      const hl = hts[j * W + Math.max(i - 1, 0)], hr = hts[j * W + Math.min(i + 1, W - 1)];
      const hu = hts[Math.max(j - 1, 0) * W + i], hd = hts[Math.min(j + 1, H - 1) * W + i];
      const nx = hl - hr, ny = 2 * cell, nz = hu - hd, l = Math.sqrt(nx * nx + ny * ny + nz * nz);   // (not Math.hypot: 3x slower, 1.3 M vertices at boot)
      nor[3 * v] = Math.round(nx / l * 127); nor[3 * v + 1] = Math.round(ny / l * 127); nor[3 * v + 2] = Math.round(nz / l * 127);
      const s = 0.84 + 0.28 * Math.max(0, (nx * sun.x + ny * sun.y + nz * sun.z) / l);
      col[3 * v] = col[3 * v + 1] = col[3 * v + 2] = Math.min(255, Math.round(s / 1.12 * 255));
    }
    // ---- skirt vertices: a copy of every edge vertex, lowered. Order: north (j=0), east (i=nw-1), south (j=nh-1), west (i=0)
    const vid = (i, j) => j * nw + i;
    const skN = N, skE = N + nw, skS = N + nw + nh, skW = N + 2 * nw + nh;
    // depth = worst height error of the coarsest LOD along the edges (+ margin)
    const sMax = LOD_STRIDES[LOD_STRIDES.length - 1];
    let err = 0;
    const edgeErr = (n, h) => {   // h(k) = height of the k-th edge vertex
      const S = _sampleList(n, sMax);
      for (let a = 0; a < S.length - 1; a++) for (let k = S[a] + 1; k < S[a + 1]; k++) {
        const t = (k - S[a]) / (S[a + 1] - S[a]);
        err = Math.max(err, Math.abs(h(k) - (h(S[a]) * (1 - t) + h(S[a + 1]) * t)));
      }
    };
    edgeErr(nw, i => pos[3 * vid(i, 0) + 1]); edgeErr(nw, i => pos[3 * vid(i, nh - 1) + 1]);
    edgeErr(nh, j => pos[3 * vid(0, j) + 1]); edgeErr(nh, j => pos[3 * vid(nw - 1, j) + 1]);
    const depth = Math.max(12, err * 1.25 + 6);
    const border = { n: cy === 0, s: cy === NCY - 1, w: cx === 0, e: cx === NCX - 1 };
    const copyV = (dst, src, isBorder) => {
      pos[3 * dst] = pos[3 * src]; pos[3 * dst + 2] = pos[3 * src + 2];
      const y = pos[3 * src + 1] - depth;
      pos[3 * dst + 1] = isBorder ? Math.min(y, GROUND_Y - 6) : y;
      for (let c = 0; c < 3; c++) { nor[3 * dst + c] = nor[3 * src + c]; col[3 * dst + c] = col[3 * src + c]; }
      uv[2 * dst] = uv[2 * src]; uv[2 * dst + 1] = uv[2 * src + 1];
    };
    for (let i = 0; i < nw; i++) { copyV(skN + i, vid(i, 0), border.n); copyV(skS + i, vid(i, nh - 1), border.s); }
    for (let j = 0; j < nh; j++) { copyV(skE + j, vid(nw - 1, j), border.e); copyV(skW + j, vid(0, j), border.w); }

    const attrs = {
      position: new THREE.BufferAttribute(pos, 3), normal: new THREE.BufferAttribute(nor, 3, true),
      uv: new THREE.BufferAttribute(uv, 2), color: new THREE.BufferAttribute(col, 3, true),
    };
    const lods = [];
    for (const st of LOD_STRIDES) {
      const I = _sampleList(nw, st), J = _sampleList(nh, st);
      const nT = (I.length - 1) * (J.length - 1) * 2 + 2 * 2 * (I.length - 1 + J.length - 1);
      const idx = new Uint32Array(nT * 3); let n = 0;
      for (let b = 0; b < J.length - 1; b++) for (let a = 0; a < I.length - 1; a++) {
        const p = vid(I[a], J[b]), q = vid(I[a + 1], J[b]), r = vid(I[a], J[b + 1]), s = vid(I[a + 1], J[b + 1]);
        idx[n++] = p; idx[n++] = r; idx[n++] = q; idx[n++] = q; idx[n++] = r; idx[n++] = s;
      }
      // skirt strips, perimeter walked clockwise seen from above (north edge west->east, ...) so faces point outwards
      const strip = (list) => {
        for (let k = 0; k < list.length - 1; k++) {
          const [p0, s0] = list[k], [p1, s1] = list[k + 1];
          idx[n++] = p0; idx[n++] = p1; idx[n++] = s0; idx[n++] = p1; idx[n++] = s1; idx[n++] = s0;
        }
      };
      strip(I.map(i => [vid(i, 0), skN + i]));
      strip(J.map(j => [vid(nw - 1, j), skE + j]));
      strip(I.slice().reverse().map(i => [vid(i, nh - 1), skS + i]));
      strip(J.slice().reverse().map(j => [vid(0, j), skW + j]));
      const g = new THREE.BufferGeometry();
      for (const k in attrs) g.setAttribute(k, attrs[k]);
      g.setIndex(new THREE.BufferAttribute(n === idx.length ? idx : idx.subarray(0, n), 1));
      g.userData.stride = st;
      lods.push(g);
    }
    lods[0].computeBoundingSphere(); lods[0].computeBoundingBox();
    for (const g of lods) { g.boundingSphere = lods[0].boundingSphere; g.boundingBox = lods[0].boundingBox; }
    const mesh = new THREE.Mesh(lods[0], new THREE.MeshBasicMaterial({ map: baseTexture, vertexColors: true, color: new THREE.Color(1.12, 1.12, 1.12) }));   // colour attr is u8 = shade / 1.12
    mesh.userData = { cx, cy, lods, lod: 0, skirt: depth,
      box: { x0: pos[0], x1: pos[3 * (nw - 1)], z0: pos[2], z1: pos[3 * vid(0, nh - 1) + 2], y0, y1 } };
    terrain.add(mesh); chunks.push(mesh);
    // upload every LOD's index buffer ahead of time (perf.js, a few MB per frame), not in the frame a LOD switch is first seen
    if (ctx.perf?.preupload) { ctx.perf.preupload(mesh); for (const g of lods) if (g !== mesh.geometry) ctx.perf.preupload(new THREE.Mesh(g, mesh.material)); }
  }
  // ground beyond the map edge: a flat ring (frame) around the map rectangle - no overdraw under the terrain
  {
    const R = 200000, x0 = X0 + cell * 0.5 + 2, x1 = X1 - cell * 0.5 - 2, z0 = Z0 + cell * 0.5 + 2, z1 = Z1 - cell * 0.5 - 2;
    const v = [-R, 0, -R, R, 0, -R, R, 0, R, -R, 0, R, x0, 0, z0, x1, 0, z0, x1, 0, z1, x0, 0, z1];
    const idx = [];
    for (let k = 0; k < 4; k++) { const o0 = k, o1 = (k + 1) % 4, i0 = 4 + k, i1 = 4 + (k + 1) % 4; idx.push(o0, i0, o1, o1, i0, i1); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(new Array(8).fill([0, 1, 0]).flat(), 3));
    g.setIndex(idx);
    const skirt = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x5d6b52 }));
    skirt.position.y = GROUND_Y; skirt.frustumCulled = false; skirt.name = 'groundRing';
    terrain.add(skirt);
  }
  return terrain;
}
// choose the LOD of every chunk from the camera position (call once per frame; cheap: 20 box distances).
// scale > 1 keeps full detail further out. Hysteresis (8 %) avoids flicker at the thresholds.
const lodStats = [0, 0, 0];
function updateTerrainLod(p, scale = 1) {
  lodStats[0] = lodStats[1] = lodStats[2] = 0;
  for (const m of chunks) {
    const u = m.userData, b = u.box;
    if (!u.lods) continue;
    const dx = Math.max(b.x0 - p.x, 0, p.x - b.x1), dz = Math.max(b.z0 - p.z, 0, p.z - b.z1), dy = Math.max(b.y0 - p.y, 0, p.y - b.y1);
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    let l = 0;
    for (let k = 0; k < LOD_DIST.length; k++) if (d > LOD_DIST[k] * scale * (k >= u.lod ? 1.08 : 1)) l = k + 1;
    if (l !== u.lod) { u.lod = l; m.geometry = u.lods[l]; }
    lodStats[l]++;
  }
  return lodStats;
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
];
for (let k = places.length - 1; k >= 0; k--) { const q = ll2world(places[k].lat, places[k].lon); if (q.x < X0 || q.x > X1 || q.z < Z0 || q.z > Z1) places.splice(k, 1); }   // (older, smaller data)
for (const p of places) {
  p.p = ll2world(p.lat, p.lon);
  if (p.cls === 'peak') { p.p = snapToPeak(p.p, p.r); p.n += ` ${Math.round(heightAt(p.p.x, p.p.z))} m`; }
  p.p.y = heightAt(p.p.x, p.p.z) + (p.cls === 'peak' ? 20 : 60);
}
const place = name => places.find(p => p.n.includes(name));

export const world = {
  W, H, hts, cell, WM, DM, X0, X1, Z0, Z1, CORE, FRAME, CHUNK, NCX, NCY, bounds: T,
  ll2world, world2ll, heightAt, maxHeightAround, snapToPeak,
  RUNWAY, places, place,
  terrain, chunks, buildTerrain, updateTerrainLod, LOD_STRIDES, LOD_DIST, lodStats, GROUND_Y,
};
ctx.world = world;
