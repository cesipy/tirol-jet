// Buildings: OSM footprints (+ airborne-laser heights) extruded on the terrain, real roof shapes, procedural facades.
// Data: window.BUILDINGS (format in tools/encode_buildings.py / ARCHITECTURE.md). Exposes ctx.buildings (spatial queries).
// Geometry: one merged BufferGeometry per 1.5 km cell. Roofs: height field h(p) = eave + min_s(plane_s(p)) over the
// sides of the oriented bounding box (gabled = 2 sides, hipped/pyramidal = 4, skillion = 1), each roof face = footprint
// (plus overhang) clipped to where its plane is the lowest -> correct roofs for any footprint shape, walls follow h(p).
// Look + drawing: buildings_look.js (facade / roof shader, clusters, LOD per cluster). The MeshStandardMaterial shader further
// down (SHADER_*) is the older look, kept for ?bld=0. Facade families (Gruenderzeit / post-war / office ribbons / curtain walls),
// shop fronts on the streets that data/roads.bin says the wall faces, brick / stone / glass from OSM building:material
// (data/bld/materials.json) + LANDMARKS; see ARCHITECTURE.md "Munich facades".
// Blast damage (cosmetic only, geometry + collisions unchanged): the latest 32 circles of ctx.damage.areas (damage.js)
// arrive as uniforms. Roof fires / smoke are emitted by damage.js.
// Photo-sampled roof colours are mapped onto real roofing (clay / slate / gravel / sedum, roofMaterial()); chimneys, rooftop
// units and balconies (emitBox) are a section of the near variant.
// Bavaria (data/bld, TJB2): footprints may have courtyards (inner rings); inside the LoD2 coverage the buildings carry the
// real roof surfaces of the Bavarian LoD2 models (emitLod2: surfaces + walls under the roof edges the encoder kept).
// Debug: ?bcam=lat,lon,aglMetres,headingDeg[,pitchDeg] pins the camera (for screenshots; the sky dome is placed before
// this camera jump, so far from the start it shows black) · ?furn=0 = no chimneys / rooftop units.
import { ctx, THREE, DEG } from './ctx.js';
import * as SKY from './sky.js';
import { lookMaterial, lookFrame, clusterMesh, SEC, LOOK } from './buildings_look.js';

const CELL = 3000;
const SMALL_AREA = 130;    // small buildings (area < this, low) sink into the ground beyond the LOD range
const MAX_DMG = 32;
const uniforms = { uNight: { value: 0 }, uTime: { value: 0 }, uSinkR: { value: 4500 },
  uDmg: { value: Array.from({ length: MAX_DMG }, () => new THREE.Vector4()) }, uDmgN: { value: 0 }, uDmgNow: { value: 0 }, uPhotoRoof: { value: 1 } };
const meshes = [];
let records = [];
const MAT = { near: null, far: null, small: null };
let coreDone = false;

// ---------------------------------------------------------------- decoding
function b64(s) { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function decode() {
  const B = window.BUILDINGS; if (!B) return [];
  const d = b64(B.data), e = B.ext ? b64(B.ext) : null, out = [];
  let o = 0, q = 0;
  for (let n = 0; n < B.n; n++) {
    const np = d[o], h8 = d[o + 1], type = d[o + 2]; o += 3;
    const pts = new Float64Array(2 * np);
    for (let i = 0; i < np; i++) {
      let x = d[o] | d[o + 1] << 8, z = d[o + 2] | d[o + 3] << 8; o += 4;
      pts[2 * i] = x & 0x8000 ? x - 65536 : x; pts[2 * i + 1] = z & 0x8000 ? z - 65536 : z;
    }
    const b = { pts, type, h: h8, eave: -1, roof: -1, flags: 0, levels: 0, rc: null, wc: null, id: n };
    if (e) {
      b.h = (e[q] | e[q + 1] << 8) / 10; b.eave = (e[q + 2] | e[q + 3] << 8) / 10;
      b.roof = e[q + 4]; b.flags = e[q + 5]; b.levels = e[q + 6]; q += 8;
      if (b.flags & 2) { b.rc = [e[q], e[q + 1], e[q + 2]]; q += 3; }
      if (b.flags & 4) { b.wc = [e[q], e[q + 1], e[q + 2]]; q += 3; }
    }
    out.push(b);
  }
  return out;
}

// ---------------------------------------------------------------- helpers
const hash = n => { n = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b); n ^= n >>> 13; n = Math.imul(n, 0xc2b2ae35); n ^= n >>> 16; return (n >>> 0) / 4294967296; };
const s2l = c => (c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
let TH;   // exact terrain height of the rendered triangle mesh (same diagonal split as world.buildTerrain)
function makeTerrainFn(world) {
  const { hts, W, H, cell, X0, Z0 } = world;
  return (x, z) => {
    let fi = (x - X0) / cell - 0.5, fj = (z - Z0) / cell - 0.5;
    fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
    const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
    if (a + b <= 1) return hts[k] + (hts[k + 1] - hts[k]) * a + (hts[k + W] - hts[k]) * b;
    return hts[k + W + 1] + (hts[k + W] - hts[k + W + 1]) * (1 - a) + (hts[k + 1] - hts[k + W + 1]) * (1 - b);
  };
}
function inPoly(P, x, z) {
  let c = false; const n = P.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = P[2 * i], zi = P[2 * i + 1], xj = P[2 * j], zj = P[2 * j + 1];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
  }
  return c;
}
// Sutherland–Hodgman: keep a*x + b*z + c >= 0
function clip(P, a, b, c) {
  const out = [], n = P.length / 2; if (n < 3) return out;
  let px = P[2 * n - 2], pz = P[2 * n - 1], pd = a * px + b * pz + c;
  for (let i = 0; i < n; i++) {
    const x = P[2 * i], z = P[2 * i + 1], d = a * x + b * z + c;
    if (d >= 0) { if (pd < 0) { const t = pd / (pd - d); out.push(px + (x - px) * t, pz + (z - pz) * t); } out.push(x, z); }
    else if (pd >= 0) { const t = pd / (pd - d); out.push(px + (x - px) * t, pz + (z - pz) * t); }
    px = x; pz = z; pd = d;
  }
  return out;
}
function triangulate(P) {   // -> flat index list
  const n = P.length / 2, idx = [];
  let convex = true, sgn = 0;
  for (let i = 0; i < n && convex; i++) {
    const a = i, b = (i + 1) % n, c = (i + 2) % n;
    const cr = (P[2 * b] - P[2 * a]) * (P[2 * c + 1] - P[2 * b + 1]) - (P[2 * b + 1] - P[2 * a + 1]) * (P[2 * c] - P[2 * b]);
    if (Math.abs(cr) < 1e-6) continue;
    if (!sgn) sgn = Math.sign(cr); else if (Math.sign(cr) !== sgn) convex = false;
  }
  if (convex) { for (let i = 1; i < n - 1; i++) idx.push(0, i, i + 1); return idx; }
  const v = []; for (let i = 0; i < n; i++) v.push(new THREE.Vector2(P[2 * i], P[2 * i + 1]));
  for (const f of THREE.ShapeUtils.triangulateShape(v, [])) idx.push(f[0], f[1], f[2]);
  return idx;
}

// ---------------------------------------------------------------- colours (sRGB 0..255)
// Tyrolean render: whites and creams, but also the yellows / pale pinks / greiges / pale greens of real Inn valley towns
// (8 near-whites made every town one paper-white mass); the first 3 = farm houses (white / cream / pale yellow)
const PLASTER = [[238, 234, 224], [232, 224, 204], [228, 212, 170], [224, 200, 152], [228, 204, 188], [214, 214, 208], [206, 198, 184],
  [216, 222, 204], [240, 236, 228], [232, 222, 196], [212, 192, 162], [226, 218, 208], [220, 206, 196], [236, 228, 210]];
const OLDTOWN = [[232, 192, 128], [222, 160, 130], [205, 214, 190], [196, 208, 222], [242, 218, 150], [236, 198, 186], [246, 241, 230], [226, 176, 110]];
const COMMERCIAL = [[208, 207, 202], [192, 194, 197], [216, 210, 196], [178, 182, 186], [226, 224, 218]];
const SHED = [[150, 112, 78], [128, 92, 62], [205, 200, 190], [170, 166, 158]];
// Munich (LoD2 city): aged render in sand / ochre / cream / warm grey / faded salmon instead of fresh white plaster
const CITY = [[226, 216, 194], [218, 204, 172], [230, 214, 170], [214, 196, 160], [222, 212, 198], [206, 204, 198],
  [232, 226, 212], [220, 196, 172], [210, 206, 186], [236, 222, 188], [198, 190, 178], [228, 206, 168]];
const CITY_COM = [[196, 196, 192], [182, 184, 186], [206, 200, 188], [170, 174, 178], [214, 212, 206], [160, 158, 154]];
// Bavarian walls (linear 0..255, in place): city facades are weathered render, albedo ~0.45-0.6, not 0.85+ white; the
// fresh-white palette made every block glow brighter than the sunlit street even in its own shade. Tagged CSS-like
// colours and the palettes lose 38 % of their chroma (pink / mint / yellow blocks side by side read as a toy town).
function cityWall(c, r) {
  const Y = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255, cap = (OLD_LOOK ? 0.46 : 0.5) + 0.14 * r, k = Y > cap ? cap / Y : 1;
  for (let i = 0; i < 3; i++) c[i] = Math.round((c[i] * 0.62 + Y * 255 * 0.38) * k);
}
// Munich facade families (styleAll, city tiles): post-war render is paler and greyer than the Gruenderzeit ochres; office
// spandrels = stone / metal panels; curtain walls = the mullion / spandrel colour (the glass tint comes from the shader)
// Gruenderzeit: more colour than the generic CITY render (ochre, sand, salmon, pale green / blue-grey, yellow, a few creams)
const ALTBAU = [[226, 204, 158], [232, 214, 170], [216, 182, 152], [204, 210, 184], [196, 200, 204], [236, 226, 204], [224, 196, 138],
  [230, 222, 208], [208, 190, 168], [220, 174, 142], [214, 206, 176], [228, 212, 186]];
// Munich Altstadt: creams, sand, ochre, warm grey, one faded salmon (the Tyrolean OLDTOWN pastels read as candy here)
const MUC_OLD = [[230, 214, 180], [224, 200, 160], [236, 226, 206], [214, 206, 192], [224, 192, 166], [206, 204, 196], [232, 216, 170], [218, 208, 186]];
const POSTWAR = [[224, 220, 208], [214, 212, 204], [228, 222, 202], [206, 206, 200], [232, 226, 212], [218, 208, 190], [200, 202, 198], [226, 214, 196]];
const OFFICE = [[190, 186, 178], [168, 170, 172], [204, 198, 186], [150, 152, 156], [182, 176, 166], [120, 124, 128]];
const CURTAIN = [[72, 78, 84], [96, 98, 100], [60, 62, 66], [110, 104, 92]];
// facade materials (OSM building:material via data/bld/materials.json, else LANDMARKS): sRGB wall colours
const BRICK = [[112, 58, 44], [104, 54, 42], [120, 64, 48], [98, 52, 40]];
const MAT_STONE = [[198, 190, 172], [186, 180, 166], [208, 200, 182]], MAT_CONCRETE = [[176, 174, 168], [160, 160, 156], [188, 184, 176]];
// explicit landmarks (lat, lon, radius m, material, optional sRGB wall colour, building type filter): used when the tile
// has no OSM material for them (the Frauenkirche is tagged brick in OSM, kept here as a fallback); 'plaster' pins a
// white / tagged plaster church against a wrong tag nearby
const LANDMARKS = [
  { ll: [48.13860, 11.57342], r: 70, mat: 1, col: [110, 56, 42], type: 4, dome: [68, [88, 128, 104]] },   // + copper domes     // Frauenkirche: red brick nave + towers
  { ll: [48.13762, 11.57576], r: 55, mat: 4, col: [134, 126, 112] },           // Neues Rathaus: grey-beige limestone (neo-gothic)
  { ll: [48.14166, 11.57491], r: 30, mat: 1, type: 4 },                          // Salvatorkirche (brick gothic)
  { ll: [48.14401, 11.56414], r: 45, mat: 1, type: 4 },                          // Basilika St. Bonifaz (brick)
  { ll: [48.13650, 11.57589], r: 30, mat: 0, col: [236, 230, 214], type: 4 },   // Alter Peter: white / cream plaster
  { ll: [48.17447, 11.55387], r: 22, mat: 3, col: [176, 174, 168], style: 0 },   // Olympiaturm: bare concrete shaft, no window grid
  { ll: [48.17689, 11.55917], r: 32, mat: 5, col: [150, 154, 158] },             // BMW Vierzylinder: silver aluminium ribbons
  { ll: [48.21882, 11.62474], r: 125, mat: 3, col: [226, 228, 230], style: 0 },  // Allianz Arena: white ETFE shell, no windows
];
let OLDCENTRES = [], MUC = { x: 0, z: 0 };

// ---------------------------------------------------------------- streets (Bavarian tiles: which walls face a street)
// data/roads.bin (OSM, tools/encode_roads.py) north of the core: segments in a 64 m grid. streetOf() = 0 / 1 street / 2 main
// street (motorway..tertiary) for a wall (midpoint m, outward normal n, length L): a roughly parallel segment in front of
// the wall within its half width + 16 m (pavement, front gardens). Written into the wall's part code (+16 / +32): shop
// fronts on main streets, plain walls in the courtyards.
const ST = { seg: null, cls: null, grid: null, G: 64 };
function loadStreets(zMax) {
  fetch('data/roads.bin').then(r => r.ok ? r.arrayBuffer() : null).then(buf => {
    if (!buf) return;
    const dv = new DataView(buf), magic = String.fromCharCode(...new Uint8Array(buf, 0, 4)), wide = magic === 'TJR2';
    if (!wide && magic !== 'TJR1') return;
    const n = dv.getUint32(4, true), seg = [], cls = [];
    let o = 8;
    for (let c = 0; c < n; c++) {
      const k = dv.getUint8(o), lanes = dv.getUint8(o + 2), np = dv.getUint16(o + 4, true); o += 8;
      const hw = Math.max(2.5, (lanes || 2) * 1.6);
      let px = 0, pz = 0, pf = 1;
      for (let i = 0; i < np; i++) {
        let x, z;
        if (wide) { x = dv.getInt32(o, true); z = dv.getInt32(o + 4, true); o += 8; } else { x = dv.getInt16(o, true); z = dv.getInt16(o + 2, true); o += 4; }
        const f = dv.getUint8(o); o += 2;
        if (i && k <= 7 && !(pf & 3) && (z < zMax || pz < zMax)) { seg.push(px, pz, x, z, hw); cls.push(k <= 4 ? 2 : 1); }
        px = x; pz = z; pf = f;
      }
    }
    const S = new Float32Array(seg), C = Uint8Array.from(cls), G = ST.G, grid = new Map();
    for (let s = 0; s < C.length; s++) {
      const a = 5 * s, x0 = Math.min(S[a], S[a + 2]), x1 = Math.max(S[a], S[a + 2]), z0 = Math.min(S[a + 1], S[a + 3]), z1 = Math.max(S[a + 1], S[a + 3]);
      for (let i = Math.floor(x0 / G); i <= Math.floor(x1 / G); i++) for (let j = Math.floor(z0 / G); j <= Math.floor(z1 / G); j++) {
        const key = i * 100003 + j; let l = grid.get(key); if (!l) grid.set(key, l = []); l.push(s);
      }
    }
    ST.seg = S; ST.cls = C; ST.grid = grid;
  }).catch(e => console.warn('buildings streets', e));
}
function streetOf(mx, mz, nx, nz, L) {
  if (!ST.grid) return 0;
  const S = ST.seg, G = ST.G, qx = mx + nx * 14, qz = mz + nz * 14, tx = nz, tz = -nx;
  let best = 0;
  for (let i = Math.floor((qx - 24) / G); i <= Math.floor((qx + 24) / G); i++) for (let j = Math.floor((qz - 24) / G); j <= Math.floor((qz + 24) / G); j++) {
    const l = ST.grid.get(i * 100003 + j); if (!l) continue;
    for (const s of l) {
      if (ST.cls[s] <= best) continue;
      const a = 5 * s, ax = S[a], az = S[a + 1], dx = S[a + 2] - ax, dz = S[a + 3] - az, l2 = dx * dx + dz * dz; if (l2 < 1) continue;
      const sl = Math.sqrt(l2); if (Math.abs(dx * tx + dz * tz) < 0.6 * sl) continue;   // (side streets meeting the corner)
      let t = ((mx - ax) * dx + (mz - az) * dz) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const vx = ax + dx * t - mx, vz = az + dz * t - mz, dn = vx * nx + vz * nz;
      if (dn > 2 && dn < S[a + 4] + 16 && Math.abs(vx * tx + vz * tz) < L * 0.5 + 6) best = ST.cls[s];
    }
  }
  return best;
}

// ---------------------------------------------------------------- geometry writer
// Vertex layout: buildings_look.js. Every triangle belongs to a section (SEC: walls per quadrant, roof, soffit, furniture);
// sortCluster() orders the triangles of one cluster by section, so whole ranges can be left out when drawing.
let cap = 0, icap = 0, nv = 0, ni = 0;
let P, NR, CL, AT, ST4, IX, SC;
function grow(v, i) {
  if (nv + v > cap) {
    const c = Math.max(cap * 2, nv + v, 1 << 16);
    const np = new Int16Array(4 * c), nn = new Int8Array(4 * c), nc = new Uint8Array(4 * c), na = new Int16Array(4 * c), nd = new Uint8Array(4 * c);
    if (cap) { np.set(P); nn.set(NR); nc.set(CL); na.set(AT); nd.set(ST4); }
    P = np; NR = nn; CL = nc; AT = na; ST4 = nd; cap = c;
  }
  if (ni + i > icap) { const c = Math.max(icap * 2, ni + i, 1 << 17), n = new Uint32Array(c), m = new Uint8Array(c / 3 + 1); if (icap) { n.set(IX); m.set(SC); } IX = n; SC = m; icap = c; }
}
const QS = 0.05;      // position step (m): i16 = +-1638 m around the cell centre
let OX = 0, OZ = 0, OY = 0;   // current cell origin
let cur;              // per-building constants for vtx(): {col, part, style, seed, fh, g0, eaveY, ov}
let RISE = 0;         // roof line above the eave at this place of a wall (gables)
const c16 = v => v < -32760 ? -32760 : v > 32760 ? 32760 : Math.round(v);
function vtx(x, y, z, nx, ny, nz, u, L) {
  const k = 4 * nv;
  P[k] = c16((x - OX) / QS); P[k + 1] = c16((y - OY) / QS); P[k + 2] = c16((z - OZ) / QS);
  NR[k] = Math.round(nx * 127); NR[k + 1] = Math.round(ny * 127); NR[k + 2] = Math.round(nz * 127); NR[k + 3] = cur.part;
  const c = cur.col; CL[k] = c[0]; CL[k + 1] = c[1]; CL[k + 2] = c[2]; CL[k + 3] = cur.seed;
  AT[k] = c16(u * 10); AT[k + 1] = c16(L * 10); AT[k + 2] = c16((y - cur.g0) * 10); AT[k + 3] = c16((y - cur.eaveY) * 10);
  ST4[k] = cur.style; ST4[k + 1] = cur.fh; ST4[k + 2] = cur.ov; ST4[k + 3] = RISE <= 0 ? 0 : RISE > 25.5 ? 255 : Math.round(RISE * 10);
  return nv++;
}
function tri(a, b, c, sec) { SC[ni / 3] = sec; IX[ni++] = a; IX[ni++] = b; IX[ni++] = c; }
const quadrant = (nx, nz) => (nx >= 0 ? 1 : 0) | (nz >= 0 ? 2 : 0);
let _tmpI = new Uint32Array(1 << 14), _tmpS = new Uint8Array(1 << 12);
// triangles from index i0 on = one cluster: counting sort by section -> index starts per section in at[o..]
function sortCluster(i0, at, o) {
  const m = ni - i0, t0 = i0 / 3, n = m / 3, cnt = new Int32Array(SEC.N + 1);
  if (!m) { for (let k = 0; k < SEC.N; k++) at[o + k] = i0; return; }
  if (_tmpI.length < m) { _tmpI = new Uint32Array(2 * m); }
  if (_tmpS.length < n) _tmpS = new Uint8Array(2 * n);
  _tmpI.set(IX.subarray(i0, ni)); _tmpS.set(SC.subarray(t0, t0 + n));
  for (let i = 0; i < n; i++) cnt[_tmpS[i] + 1]++;
  for (let k = 0; k < SEC.N; k++) { cnt[k + 1] += cnt[k]; at[o + k] = i0 + 3 * cnt[k]; }
  for (let i = 0; i < n; i++) { const d = i0 + 3 * cnt[_tmpS[i]]++; IX[d] = _tmpI[3 * i]; IX[d + 1] = _tmpI[3 * i + 1]; IX[d + 2] = _tmpI[3 * i + 2]; }
}

// ---------------------------------------------------------------- one building
// convex hull (monotone chain) of n points in a flat x/z array -> point indices
function hullOf(F, n) {
  const ix = Array.from({ length: n }, (_, i) => i).sort((a, b) => F[2 * a] - F[2 * b] || F[2 * a + 1] - F[2 * b + 1]);
  const cr = (o, a, b) => (F[2 * a] - F[2 * o]) * (F[2 * b + 1] - F[2 * o + 1]) - (F[2 * a + 1] - F[2 * o + 1]) * (F[2 * b] - F[2 * o]);
  const lo = [], hi = [];
  for (const i of ix) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], i) <= 0) lo.pop(); lo.push(i); }
  for (let k = n - 1; k >= 0; k--) { const i = ix[k]; while (hi.length >= 2 && cr(hi[hi.length - 2], hi[hi.length - 1], i) <= 0) hi.pop(); hi.push(i); }
  lo.pop(); hi.pop(); return lo.concat(hi);
}
function prepare(b, world) {
  // clean ring (1 m quantised input can repeat points), orient clockwise-in-xz (signed area < 0 -> outward = (-dz, dx))
  const src = b.pts, R = [];
  for (let i = 0; i < src.length / 2; i++) {
    const x = src[2 * i], z = src[2 * i + 1], n = R.length;
    if (n && Math.abs(R[n - 2] - x) < 0.05 && Math.abs(R[n - 1] - z) < 0.05) continue;
    R.push(x, z);
  }
  while (R.length >= 6 && Math.abs(R[0] - R[R.length - 2]) < 0.05 && Math.abs(R[1] - R[R.length - 1]) < 0.05) R.length -= 2;
  if (R.length < 6) return false;
  let A = 0, cx = 0, cz = 0; const n = R.length / 2;
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; A += R[2 * i] * R[2 * j + 1] - R[2 * j] * R[2 * i + 1]; cx += R[2 * i]; cz += R[2 * i + 1]; }
  A /= 2; cx /= n; cz /= n;
  if (Math.abs(A) < 5) return false;
  if (A > 0) for (let i = 0, j = n - 1; i < j; i++, j--) { const tx = R[2 * i], tz = R[2 * i + 1]; R[2 * i] = R[2 * j]; R[2 * i + 1] = R[2 * j + 1]; R[2 * j] = tx; R[2 * j + 1] = tz; }
  // inner rings (courtyards): cleaned like the outer ring and oriented the other way round (signed area > 0), so the same
  // outward rule (-dz, dx) makes their walls face into the courtyard
  let holeA = 0;
  if (b.holes) {
    const HS = [];
    for (const src of b.holes) {
      const H = [];
      for (let i = 0; i < src.length / 2; i++) {
        const x = src[2 * i], z = src[2 * i + 1], m = H.length;
        if (m && Math.abs(H[m - 2] - x) < 0.05 && Math.abs(H[m - 1] - z) < 0.05) continue;
        H.push(x, z);
      }
      while (H.length >= 6 && Math.abs(H[0] - H[H.length - 2]) < 0.05 && Math.abs(H[1] - H[H.length - 1]) < 0.05) H.length -= 2;
      const m = H.length / 2; if (m < 3) continue;
      let a = 0; for (let i = 0; i < m; i++) { const j = (i + 1) % m; a += H[2 * i] * H[2 * j + 1] - H[2 * j] * H[2 * i + 1]; }
      if (Math.abs(a / 2) < 1) continue;
      if (a < 0) for (let i = 0, j = m - 1; i < j; i++, j--) { const tx = H[2 * i], tz = H[2 * i + 1]; H[2 * i] = H[2 * j]; H[2 * i + 1] = H[2 * j + 1]; H[2 * j] = tx; H[2 * j + 1] = tz; }
      holeA += Math.abs(a / 2); HS.push(Float64Array.from(H));
    }
    b.holes = HS.length ? HS : null;
  }
  const loc = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) { loc[2 * i] = R[2 * i] - cx; loc[2 * i + 1] = R[2 * i + 1] - cz; }
  // oriented bounding box (min area over edge directions; the extents only need the convex hull's points: big LoD2
  // footprints have up to a few 1000 points)
  let best = Infinity, ob = null;
  // (> 48 points: directions of the hull's edges only - the minimum-area rectangle has a side on one of them)
  const H = n > 48 ? hullOf(loc, n) : null, hn = H ? H.length : n;
  for (let ii = 0; ii < hn; ii++) {
    const i = H ? H[ii] : ii, j = H ? H[(ii + 1) % hn] : (i + 1) % n, dx = loc[2 * j] - loc[2 * i], dz = loc[2 * j + 1] - loc[2 * i + 1], l = Math.hypot(dx, dz);
    if (l < 0.5) continue;
    const ux = dx / l, uz = dz / l;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let kk = 0; kk < hn; kk++) {
      const k = H ? H[kk] : kk;
      const pu = loc[2 * k] * ux + loc[2 * k + 1] * uz, pv = -loc[2 * k] * uz + loc[2 * k + 1] * ux;
      if (pu < u0) u0 = pu; if (pu > u1) u1 = pu; if (pv < v0) v0 = pv; if (pv > v1) v1 = pv;
    }
    const ar = (u1 - u0) * (v1 - v0);
    if (ar < best) { best = ar; ob = { ux, uz, u0, u1, v0, v1 }; }
  }
  if (!ob) return false;
  let { ux, uz } = ob, hl = (ob.u1 - ob.u0) / 2, hw = (ob.v1 - ob.v0) / 2;
  let ocx = ((ob.u0 + ob.u1) / 2) * ux - ((ob.v0 + ob.v1) / 2) * uz, ocz = ((ob.u0 + ob.u1) / 2) * uz + ((ob.v0 + ob.v1) / 2) * ux;
  if (hw > hl) { const t = hl; hl = hw; hw = t; const tx = ux; ux = -uz; uz = tx; }    // u = long axis
  if (b.flags & 16) { const t = hl; hl = hw; hw = t; const tx = ux; ux = -uz; uz = tx; } // ridge across
  // terrain
  let gmin = 1e9, gsum = 0;
  for (let i = 0; i < n; i++) { const g = TH(R[2 * i], R[2 * i + 1]); gmin = Math.min(gmin, g); gsum += g; }
  const gc = TH(cx, cz); gmin = Math.min(gmin, gc);
  b.cx = cx; b.cz = cz; b.n = n; b.area = Math.max(1, Math.abs(A) - holeA);   // (b.loc = ring relative to the centroid: made when emitted, see locOf)
  b.obb = { ux, uz, hl, hw, ocx, ocz };
  b.g0 = (gsum + gc) / (n + 1); b.base = gmin - 1.0;
  b.world = R;
  // LoD2 roof surfaces: vertices relative to the centroid (float32 stays exact to < 1 mm)
  if (b.rv) {
    const V = b.rv, dx = b.rox - cx, dz = b.roz - cz;
    for (let i = 0; i < V.length; i += 3) { V[i] += dx; V[i + 1] += dz; }
    b.rox = b.roz = undefined;
  }
  // legacy data without ext: infer roof
  if (b.roof < 0) {
    b.roof = (b.type === 0 || b.type === 3 || b.type === 4 || (b.type === 5 && b.area > 15)) && b.area < 1500 ? 1 : 0;
    b.eave = b.roof ? Math.max(2, b.h - Math.min(0.5 * hw, b.h * 0.4)) : b.h;
  }
  // a parametric (OBB) roof over a courtyard would be wrong: flat at mid-roof height instead (LoD2 has the real surfaces)
  if (b.holes && !b.rv && b.roof !== 0) { b.h = b.eave + 0.5 * (b.h - b.eave); b.roof = 0; }
  if (b.roof === 0) b.eave = b.h;
  return true;
}

// LoD2 buildings stand on their LoD2 ground height (DGM, metres a.s.l.) plus a smooth local offset to the game terrain
// (mean of terrain - LoD2 ground per 200 m cell, 3 x 3 cells, bilinear between cell centres): neighbours keep their exact
// relative heights, so the walls the encoder dropped as hidden between them stay hidden.
function* lod2Ground(list) {
  const G = 200, S = new Map(), key = (i, j) => i * 100003 + j;
  let k_ = 0;
  for (const b of list) {
    if ((++k_ & 1023) === 0 && sliceOver()) yield;
    if (b.gasl === undefined) continue;
    const k = key(Math.floor(b.cx / G), Math.floor(b.cz / G)); let c = S.get(k); if (!c) S.set(k, c = [0, 0]);
    c[0] += b.g0 - b.gasl; c[1]++;
  }
  const mean = new Map(), at = (i, j) => {
    const k = key(i, j); let v = mean.get(k);
    if (v === undefined) { let s = 0, n = 0; for (let a = -1; a <= 1; a++) for (let c = -1; c <= 1; c++) { const e = S.get(key(i + a, j + c)); if (e) { s += e[0]; n += e[1]; } } mean.set(k, v = n ? s / n : NaN); }
    return v;
  };
  for (const b of list) {
    if ((++k_ & 255) === 0 && sliceOver()) yield;
    if (b.gasl === undefined) continue;
    const fx = b.cx / G - 0.5, fz = b.cz / G - 0.5, i = Math.floor(fx), j = Math.floor(fz), a = fx - i, c = fz - j;
    let s = 0, w = 0;
    for (const [di, dj, wt] of [[0, 0, (1 - a) * (1 - c)], [1, 0, a * (1 - c)], [0, 1, (1 - a) * c], [1, 1, a * c]]) { const v = at(i + di, j + dj); if (v === v) { s += v * wt; w += wt; } }
    if (!w) continue;
    const g = b.gasl + s / w;
    b.base = Math.min(b.base, g - 0.5); b.g0 = g;
  }
}

// footprint test with courtyards
function inFoot(b, x, z) {
  if (!inPoly(b.pts, x, z)) return false;
  if (b.holes) for (const H of b.holes) if (inPoly(H, x, z)) return false;
  return true;
}
// LoD2 roof polygons of a record, unpacked (only while emitting / for collision queries):
// [{ rings: [vertex indices], codes: [wall code per edge i -> i+1], n: [nx, ny, nz] (up), y0 (lowest vertex) }]
function roofPolys(b) {
  const L = b.rp, V = b.rv, out = [];
  let o = 1;
  for (let p = 0; p < L[0]; p++) {
    const nr = L[o++], rings = [], codes = [];
    for (let r = 0; r < nr; r++) { const k = L[o++]; rings.push(L.subarray(o, o + k)); codes.push(L.subarray(o + k, o + 2 * k)); o += 2 * k; }
    // Newell normal of the outer ring (3D), facing up
    const R = rings[0]; let nx = 0, ny = 0, nz = 0, y0 = 1e9;
    for (let i = 0; i < R.length; i++) {
      const a = 3 * R[i], c = 3 * R[(i + 1) % R.length];
      const ax = V[a], az = V[a + 1], ay = V[a + 2], cx = V[c], cz = V[c + 1], cy = V[c + 2];
      nx += (ay - cy) * (az + cz); ny += (az - cz) * (ax + cx); nz += (ax - cx) * (ay + cy);
      if (ay < y0) y0 = ay;
    }
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
    out.push({ rings, codes, n: [nx, ny, nz], y0 });
  }
  return out;
}
// roof height (above the building's ground) at local (x, z) from the LoD2 surfaces: highest surface containing the point
function roofY(b, polys, x, z) {
  const V = b.rv; let best = -Infinity;
  for (const q of polys) {
    if (q.n[1] < 0.08) continue;
    const R = q.rings[0]; let c = false;
    for (let i = 0, j = R.length - 1; i < R.length; j = i++) {
      const xi = V[3 * R[i]], zi = V[3 * R[i] + 1], xj = V[3 * R[j]], zj = V[3 * R[j] + 1];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
    }
    if (!c) continue;
    const p0 = 3 * R[0], y = V[p0 + 2] - (q.n[0] * (x - V[p0]) + q.n[2] * (z - V[p0 + 1])) / q.n[1];
    if (y > best) best = y;
  }
  return best;
}
// world y of the roof at (x, z) for collisions: LoD2 surfaces where present (a tower does not lift the whole block)
function topOf(b, x, z) {
  if (!b.rv) return b.top;
  const y = roofY(b, b._rpoly ||= roofPolys(b), x - b.cx, z - b.cz);
  return y > -Infinity ? b.g0 + y : b.g0 + b.eave;
}

// ring relative to the centroid (only needed while emitting: not kept per record -> less memory with 100 k+ records)
let _loc = new Float64Array(512);
function locOf(b) {
  const R = b.world, n = b.n;
  if (_loc.length < 2 * n) _loc = new Float64Array(4 * n);
  for (let i = 0; i < n; i++) { _loc[2 * i] = R[2 * i] - b.cx; _loc[2 * i + 1] = R[2 * i + 1] - b.cz; }
  return _loc;
}
function holesLoc(b) {
  return b.holes ? b.holes.map(H => { const o = new Float64Array(H.length); for (let i = 0; i < H.length; i += 2) { o[i] = H[i] - b.cx; o[i + 1] = H[i + 1] - b.cz; } return o; }) : null;
}
// triangulate a flat polygon with holes (flat x/z arrays) -> indices into [contour, ...holes]
function triangulateHoles(C, Hs) {
  const v2 = P => { const a = []; for (let i = 0; i < P.length; i += 2) a.push(new THREE.Vector2(P[i], P[i + 1])); return a; };
  const idx = [];
  for (const f of THREE.ShapeUtils.triangulateShape(v2(C), Hs.map(v2))) idx.push(f[0], f[1], f[2]);
  return idx;
}
function roofSides(b, eaveY) {
  const { ux, uz, hl, hw, ocx, ocz } = b.obb, rh = Math.min(Math.max(0, b.h - b.eave), b.rv ? hw * 1.1 : 1e9), S = [];   // (LoD2 far shells: h may be a tower)
  if (b.roof === 0 || rh < 0.3) return S;
  const side = (nx, nz, d, k, o = 0) => S.push({ A: o + k * (d + nx * ocx + nz * ocz), Bx: -k * nx, Bz: -k * nz });
  const vx = -uz, vz = ux;
  const kv = rh / Math.max(hw, 0.5);
  switch (b.roof) {
    case 1: side(vx, vz, hw, kv); side(-vx, -vz, hw, kv); break;
    case 2: side(vx, vz, hw, kv); side(-vx, -vz, hw, kv); side(ux, uz, hl, kv); side(-ux, -uz, hl, kv); break;
    case 5: side(vx, vz, hw, kv / 2); break;
    case 6: side(vx, vz, hw, kv); side(-vx, -vz, hw, kv); side(ux, uz, hl, kv * 1.6, rh * 0.55); side(-ux, -uz, hl, kv * 1.6, rh * 0.55); break;
    default: { const ku = rh / Math.max(hl, 0.5); side(vx, vz, hw, kv); side(-vx, -vz, hw, kv); side(ux, uz, hl, ku); side(-ux, -uz, hl, ku); }
  }
  return S;
}

// small oriented box (chimney, rooftop unit, balcony) in cell-local building coordinates: 4 sides + top (+ bottom), flat
// normals, own part code 3; st = 1: wooden railing. Heights are stored relative to the box' own foot.
const _bx = new Float64Array(8);
function emitBox(cx, cz, x, z, ax, az, hl, hw, y0, y1, sideCol, topCol, st = 0, bottom = false) {
  const vx = -az, vz = ax;
  const c = _bx; let k = 0;
  for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { c[k++] = x + ax * a * hl + vx * b * hw; c[k++] = z + az * a * hl + vz * b * hw; }
  let A = 0; for (let i = 0; i < 4; i++) { const j = (i + 1) & 3; A += c[2 * i] * c[2 * j + 1] - c[2 * j] * c[2 * i + 1]; }
  const ord = A > 0 ? [3, 2, 1, 0] : [0, 1, 2, 3];   // clockwise in xz like the footprints -> outward = (-dz, dx)
  const style = cur.style, part = cur.part, g0 = cur.g0, ov = cur.ov;
  cur.style = st; cur.part = 3; cur.col = sideCol; cur.g0 = y0; cur.ov = 0; RISE = 0;
  grow(24, 36);
  for (let s = 0; s < 4; s++) {
    const p = ord[s], q = ord[(s + 1) & 3];
    const x0 = c[2 * p], z0 = c[2 * p + 1], x1 = c[2 * q], z1 = c[2 * q + 1], L = Math.hypot(x1 - x0, z1 - z0) || 1;
    const nx = -(z1 - z0) / L, nz = (x1 - x0) / L;
    if (st === 1 && nx * vx + nz * vz < -0.9) continue;   // (against the wall)
    const v0 = vtx(x0 + cx, y0, z0 + cz, nx, 0, nz, 0, L), v1 = vtx(x1 + cx, y0, z1 + cz, nx, 0, nz, L, L);
    const v2 = vtx(x1 + cx, y1, z1 + cz, nx, 0, nz, L, L), v3 = vtx(x0 + cx, y1, z0 + cz, nx, 0, nz, 0, L);
    tri(v0, v1, v2, SEC.FURN); tri(v0, v2, v3, SEC.FURN);
  }
  cur.col = topCol;
  const e = (i, d) => c[2 * ord[i] + d];
  const cr = (e(1, 0) - e(0, 0)) * (e(2, 1) - e(0, 1)) - (e(1, 1) - e(0, 1)) * (e(2, 0) - e(0, 0));   // (same up-facing test as the roofs)
  for (let f = 0; f < (bottom ? 2 : 1); f++) {
    const t0 = nv; for (let s = 0; s < 4; s++) vtx(c[2 * ord[s]] + cx, f ? y0 : y1, c[2 * ord[s] + 1] + cz, 0, f ? -1 : 1, 0, 0, 0);
    if ((cr > 0) !== (f === 1)) { tri(t0, t0 + 2, t0 + 1, SEC.FURN); tri(t0, t0 + 3, t0 + 2, SEC.FURN); }
    else { tri(t0, t0 + 1, t0 + 2, SEC.FURN); tri(t0, t0 + 2, t0 + 3, SEC.FURN); }
  }
  cur.style = style; cur.part = part; cur.g0 = g0; cur.ov = ov;
}
const PHOTO_ROOFS = new URLSearchParams(globalThis.location?.search || '').get('photoroofs') !== '0';   // debug: ?photoroofs=0
const OLD_LOOK = new URLSearchParams(globalThis.location?.search || '').get('bld') === '0';   // ?bld=0: the older facade / roof shader
const NO_FURNITURE = new URLSearchParams(globalThis.location?.search || '').get('furn') === '0';   // debug: ?furn=0
const CHIMNEY_TOP = [40, 38, 37], UNIT_SIDE = [150, 153, 156], UNIT_TOP = [118, 121, 124];   // linear 0..255

// simple = far LOD: flat box at mid-roof height, no roof planes / wall splits / overhang (~40 % of the triangles)
// far boxes of LoD2 buildings: the (detailed) cadastral footprint simplified (Douglas-Peucker, FAR_TOL), small courtyards
// dropped: ~45 % fewer wall quads in Munich
const FAR_TOL = 1.5, _obbR = new Float64Array(8);
function dpRing(F, n, tol) {
  if (n <= 4) return F;
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = (F[2 * i] - F[0]) ** 2 + (F[2 * i + 1] - F[1]) ** 2; if (d > fd) { fd = d; far = i; } }
  const keep = new Uint8Array(n + 1); keep[0] = keep[far] = keep[n] = 1;
  const st = [0, far, far, n], t2 = tol * tol;
  while (st.length) {
    const b = st.pop(), a = st.pop(), ax = F[2 * (a % n)], az = F[2 * (a % n) + 1], dx = F[2 * (b % n)] - ax, dz = F[2 * (b % n) + 1] - az, l2 = dx * dx + dz * dz || 1e-9;
    let bi = -1, bd = t2;
    for (let i = a + 1; i < b; i++) { const c = (F[2 * i] - ax) * dz - (F[2 * i + 1] - az) * dx, d = c * c / l2; if (d > bd) { bd = d; bi = i; } }
    if (bi >= 0) { keep[bi] = 1; st.push(a, bi, bi, b); }
  }
  let m = 0; for (let i = 0; i < n; i++) m += keep[i];
  if (m < 3) return F;
  const o = new Float64Array(2 * m); let k = 0;
  for (let i = 0; i < n; i++) if (keep[i]) { o[k++] = F[2 * i]; o[k++] = F[2 * i + 1]; }
  return o;
}
const ringArea = F => { let a = 0; for (let i = 0, n = F.length / 2; i < n; i++) { const j = (i + 1) % n; a += F[2 * i] * F[2 * j + 1] - F[2 * j] * F[2 * i + 1]; } return a / 2; };
// roof triangles T (indices into the flat x/z ring list F, vertices from k0 on), turned to face up
function faceUp(F, T, k0) {
  for (let i = 0; i < T.length; i += 3) {
    let a = T[i], c = T[i + 1], d = T[i + 2];
    const cr = (F[2 * c] - F[2 * a]) * (F[2 * d + 1] - F[2 * a + 1]) - (F[2 * c + 1] - F[2 * a + 1]) * (F[2 * d] - F[2 * a]);
    if (cr > 0) { const t = c; c = d; d = t; }
    tri(k0 + a, k0 + c, k0 + d, SEC.ROOF);
  }
}
// a wall no one can see: another building at least as high stands against it (three points 0.35 m in front of it). The
// LoD2 tiles come with their party walls dropped (near / mid); this covers the core map and the far shells
let NB = null;   // spatial index of the cell being built
const PW_T = [0.12, 0.5, 0.88];
function partyWall(b, x, z, dx, dz, nx, nz, top) {
  if (!NB) return false;
  for (const t of PW_T) {
    const px = x + dx * t + nx * 0.35, pz = z + dz * t + nz * 0.35, l = NB.grid.get(Math.floor(px / NB.cellSize) * 100003 + Math.floor(pz / NB.cellSize));
    let hit = false;
    if (l) for (const i of l) {
      const o = NB.list[i];
      if (o === b || px < o.x0 || px > o.x1 || pz < o.z0 || pz > o.z1 || o.g0 + o.eave < top - 0.4 || o.base > b.base + 3) continue;
      if (inFoot(o, px, pz)) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}
// wall with a wooden Tyrolean balcony (the same choice for the near boxes and the painted far ones)
const balcWall = (b, nx, nz, L) => L >= 5.5 && balcOf(b).some(e => e.nx * nx + e.nz * nz > 0.96 && e.L > 0.6 * L);
function emitBuilding(b, simple = false) {
  let n = b.n, L0 = locOf(b), HL = holesLoc(b);   // courtyards: walls facing inwards (rings oriented by prepare()), roof triangulated around them
  const cx = b.cx, cz = b.cz;
  if (simple && !b.holes && n > 4 && b.area > (b.gasl !== undefined ? 0.75 : 0.82) * 4 * b.obb.hl * b.obb.hw) {
    // a near-rectangular LoD2 footprint: its oriented bounding box (4 walls + 2 top triangles; Munich: most of them)
    const { ux, uz, hl, hw, ocx, ocz } = b.obb, vx = -uz, vz = ux, R = _obbR;
    let k = 0; for (const [a, c] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { R[k++] = ocx + ux * a * hl + vx * c * hw; R[k++] = ocz + uz * a * hl + vz * c * hw; }
    if (ringArea(R) > 0) for (let i = 0; i < 2; i++) { const j = 3 - i; const tx = R[2 * i], tz = R[2 * i + 1]; R[2 * i] = R[2 * j]; R[2 * i + 1] = R[2 * j + 1]; R[2 * j] = tx; R[2 * j + 1] = tz; }
    L0 = R; n = 4; HL = null;
  } else if (simple && n > 4) {
    L0 = dpRing(L0, n, FAR_TOL); n = L0.length / 2;
    if (HL) { HL = HL.map(H => dpRing(H, H.length / 2, FAR_TOL)).filter(H => H.length >= 6 && Math.abs(ringArea(H)) > 40); if (!HL.length) HL = null; }
  }
  const g0 = b.g0, base = b.base, eaveY = g0 + b.eave, topY = g0 + b.h;
  const S = HL || (b.rv && b.holes) ? [] : roofSides(b, eaveY), pitched = S.length > 0;
  const hf = (x, z) => {
    if (!pitched) return flatY;
    let m = 1e9; for (const s of S) { const v = s.A + s.Bx * x + s.Bz * z; if (v < m) m = v; }
    return Math.min(topY + 0.01, eaveY + m);
  };
  const flatY = b.roof === 0 ? topY : eaveY + 0.45 * (topY - eaveY);   // (a roof without its real shape: mid height)
  const ov = pitched ? Math.min(b.overhang, b.obb.hw * 0.3) : 0;
  const dip = ov > 0.05 && !simple ? 0.12 : 0;   // wall tops end below an overhanging roof (in its plane they flicker through)
  cur.g0 = g0; cur.eaveY = eaveY; cur.ov = Math.round(ov * 10);
  // ---- walls (edges split where the active roof plane changes so the wall top follows the roof exactly)
  cur.part = pitched ? 8 : 0; cur.col = b.wallCol;
  const ring = [];   // augmented ring for the roof outline: [x, z, ...]
  const ts = [];
  for (let r = -1; r < (HL ? HL.length : 0); r++) {
  const LR = r < 0 ? L0 : HL[r], nr = r < 0 ? n : LR.length / 2;
  for (let i = 0; i < nr; i++) {
    const j = (i + 1) % nr, x0 = LR[2 * i], z0 = LR[2 * i + 1], x1 = LR[2 * j], z1 = LR[2 * j + 1];
    const dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz);
    if (L < 0.05) continue;
    const nx = -dz / L, nz = dx / L;
    const sec = quadrant(nx, nz), hidden = partyWall(b, x0 + cx, z0 + cz, dx, dz, nx, nz, Math.max(hf(x0, z0), hf(x1, z1), pitched ? hf(x0 + dx * 0.5, z0 + dz * 0.5) : -1e9));
    cur.part = (pitched ? 8 : 0) + (hidden ? 0 : (b.city && !simple ? 16 * streetOf(x0 + dx * 0.5 + cx, z0 + dz * 0.5 + cz, nx, nz, L) : 0) + (balcWall(b, nx, nz, L) ? 64 : 0));
    ts.length = 0; ts.push(0);
    for (let s = 0; s < S.length; s++) for (let t = s + 1; t < S.length; t++) {
      const a = S[t].A - S[s].A, bx = S[t].Bx - S[s].Bx, bz = S[t].Bz - S[s].Bz;
      const f0 = a + bx * x0 + bz * z0, f1 = a + bx * x1 + bz * z1;
      if (f0 * f1 >= 0) continue;
      const tt = f0 / (f0 - f1); if (tt < 0.01 || tt > 0.99) continue;
      const px = x0 + dx * tt, pz = z0 + dz * tt, hs = S[s].A + S[s].Bx * px + S[s].Bz * pz;
      if (eaveY + hs <= hf(px, pz) + 0.01) ts.push(tt);
    }
    ts.sort((p, q) => p - q); ts.push(1);
    for (let k = 0; k < ts.length - 1; k++) {
      const ta = ts[k], tb = ts[k + 1];
      const ax = x0 + dx * ta, az = z0 + dz * ta, bx = x0 + dx * tb, bz = z0 + dz * tb;
      if (r < 0) ring.push(ax, az);
      if (hidden) continue;
      const ya = hf(ax, az), yb = hf(bx, bz);
      grow(4, 6);
      RISE = ya - eaveY; const v0 = vtx(ax + cx, base, az + cz, nx, 0, nz, ta * L, L), v3 = vtx(ax + cx, ya - dip, az + cz, nx, 0, nz, ta * L, L);
      RISE = yb - eaveY; const v1 = vtx(bx + cx, base, bz + cz, nx, 0, nz, tb * L, L), v2 = vtx(bx + cx, yb - dip, bz + cz, nx, 0, nz, tb * L, L);
      RISE = 0; tri(v0, v1, v2, sec); tri(v0, v2, v3, sec);
    }
  }
  }
  const m = ring.length / 2; if (m < 3) return;
  if (HL && !pitched) {   // flat roof (or far box) with courtyards
    cur.part = 1; cur.col = b.roofCol;
    const T = triangulateHoles(ring, HL); if (!T.length) return;
    const k0 = nv, all = [ring, ...HL]; let cnt = 0; for (const R of all) cnt += R.length / 2;
    grow(cnt, T.length);
    for (const R of all) for (let i = 0; i < R.length; i += 2) vtx(R[i] + cx, flatY, R[i + 1] + cz, 0, 1, 0, 0, 0);
    const F = [].concat(...all.map(R => Array.from(R)));
    faceUp(F, T, k0);
    return;
  }
  // ---- overhang ring (miter offset)
  let outline = ring;
  if (ov > 0.05 && !simple) {
    outline = new Array(ring.length);
    for (let i = 0; i < m; i++) {
      const p = (i + m - 1) % m, q = (i + 1) % m;
      let ax = ring[2 * i] - ring[2 * p], az = ring[2 * i + 1] - ring[2 * p + 1], la = Math.hypot(ax, az) || 1;
      let bx = ring[2 * q] - ring[2 * i], bz = ring[2 * q + 1] - ring[2 * i + 1], lb = Math.hypot(bx, bz) || 1;
      const n1x = -az / la, n1z = ax / la, n2x = -bz / lb, n2z = bx / lb;
      const dd = Math.max(0.35, 1 + n1x * n2x + n1z * n2z);
      outline[2 * i] = ring[2 * i] + (n1x + n2x) / dd * ov; outline[2 * i + 1] = ring[2 * i + 1] + (n1z + n2z) / dd * ov;
    }
  }
  // ---- roof faces
  cur.part = pitched ? 9 : 1; cur.col = b.roofCol;
  const faces = pitched ? S.length : 1;
  for (let s = 0; s < faces; s++) {
    let F = outline;
    if (pitched) for (let t = 0; t < S.length && F.length >= 6; t++) {
      if (t === s) continue;
      F = clip(F, S[t].Bx - S[s].Bx, S[t].Bz - S[s].Bz, S[t].A - S[s].A);
    }
    if (F.length < 6) continue;
    const T = triangulate(F); if (!T.length) continue;
    let nx = 0, ny = 1, nz = 0;
    if (pitched) { const l = Math.hypot(S[s].Bx, 1, S[s].Bz); nx = -S[s].Bx / l; ny = 1 / l; nz = -S[s].Bz / l; }
    const k0 = nv, fn = F.length / 2;
    grow(fn, T.length);
    for (let i = 0; i < fn; i++) {
      const x = F[2 * i], z = F[2 * i + 1];
      const y = pitched ? Math.min(topY + 0.01, eaveY + S[s].A + S[s].Bx * x + S[s].Bz * z) : flatY;
      vtx(x + cx, y, z + cz, nx, ny, nz, 0, 0);
    }
    faceUp(F, T, k0);
  }
  // ---- soffit / fascia under the overhang
  if (ov > 0.05 && !simple) {
    cur.part = 10; cur.col = b.soffitCol;
    grow(4 * m, 6 * m);
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ex0 = outline[2 * i], ez0 = outline[2 * i + 1], ex1 = outline[2 * j], ez1 = outline[2 * j + 1];
      const fx0 = ring[2 * i], fz0 = ring[2 * i + 1], fx1 = ring[2 * j], fz1 = ring[2 * j + 1];
      const e0y = hf(ex0, ez0), e1y = hf(ex1, ez1), f0y = hf(fx0, fz0) - 0.3, f1y = hf(fx1, fz1) - 0.3;
      // normal (down & out)
      const ax = ex1 - ex0, ay = e1y - e0y, az = ez1 - ez0, bx = fx0 - ex0, by = f0y - e0y, bz = fz0 - ez0;
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx; const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l; const flip = ny > 0;
      if (flip) { nx = -nx; ny = -ny; nz = -nz; }
      const v0 = vtx(ex0 + cx, e0y, ez0 + cz, nx, ny, nz, 0, 0), v1 = vtx(ex1 + cx, e1y, ez1 + cz, nx, ny, nz, 0, 0);
      const v2 = vtx(fx1 + cx, f1y, fz1 + cz, nx, ny, nz, 0, 0), v3 = vtx(fx0 + cx, f0y, fz0 + cz, nx, ny, nz, 0, 0);
      if (!flip) { tri(v0, v1, v2, SEC.SOFFIT); tri(v0, v2, v3, SEC.SOFFIT); } else { tri(v0, v2, v1, SEC.SOFFIT); tri(v0, v3, v2, SEC.SOFFIT); }
    }
  }
}

// LoD2 building (near / small variants): the real roof surfaces, triangulated as they are (with holes), and walls derived
// from them: roof edges not shared by two roof polygons of the building are extruded downwards (outer walls, gable ends,
// steps between roof parts) unless the encoder found them hidden (party walls inside a block, T-junctions). Courtyards come
// with the roof holes / outlines. No overhang (the LoD2 roofs end at the footprint).
// simple = mid LOD: polygons simplified (simplifyPolys), every wall straight down to the ground (no roof lookup)
function emitLod2(b, simple = false) {
  const V = b.rv, cx = b.cx, cz = b.cz, g0 = b.g0, base = b.base, polys = simple ? simplifyPolys(b, roofPolys(b)) : roofPolys(b);
  cur.g0 = g0; cur.ov = 0;
  // ---- roof surfaces
  cur.col = b.roofCol;
  for (const q of polys) {
    const [nx, ny, nz] = q.n; if (ny < 0.08) continue;   // (vertical pieces: covered by the derived walls)
    cur.part = ny < 0.985 ? 9 : 1; cur.eaveY = g0 + q.y0;
    cur.col = b.domeY !== undefined && q.y0 > b.domeY ? b.domeCol : b.roofCol;   // (Frauenkirche: green copper domes)
    const C = [], Hs = [];
    for (let r = 0; r < q.rings.length; r++) {
      const R = q.rings[r], F = new Float64Array(2 * R.length);
      for (let i = 0; i < R.length; i++) { F[2 * i] = V[3 * R[i]]; F[2 * i + 1] = V[3 * R[i] + 1]; }
      if (r === 0) C.push(F); else Hs.push(F);
    }
    const T = Hs.length ? triangulateHoles(C[0], Hs) : triangulate(C[0]); if (!T.length) continue;
    const idx = [].concat(...q.rings.map(R => Array.from(R))), F = [].concat(...[C[0], ...Hs].map(a => Array.from(a)));
    const k0 = nv; grow(idx.length, T.length);
    for (const i of idx) vtx(V[3 * i] + cx, g0 + V[3 * i + 2], V[3 * i + 1] + cz, nx, ny, nz, 0, 0);
    faceUp(F, T, k0);
  }
  // ---- walls under the boundary edges of the roof surface set that need one (codes from the encoder: 0 hidden by a
  // neighbour / another part of the roof, 1 down to the ground, 2 down to this building's own lower roof part)
  cur.part = 0; cur.col = b.wallCol;
  for (const q of polys) {
    if (q.n[1] < 0.08) continue;
    for (let r = 0; r < q.rings.length; r++) {
      const R = q.rings[r], W = q.codes[r], m = R.length;
      let A = 0; for (let i = 0; i < m; i++) { const a = 3 * R[i], c = 3 * R[(i + 1) % m]; A += V[a] * V[c + 1] - V[c] * V[a + 1]; }
      const flip = (A > 0) === (r === 0);   // walk each boundary edge so that (-dz, dx) points away from the roof surface
      for (let i = 0; i < m; i++) {
        const code = W[i]; if (!code) continue;
        let a = R[i], c = R[(i + 1) % m];
        if (flip) { const t = a; a = c; c = t; }
        const x0 = V[3 * a], z0 = V[3 * a + 1], y0 = g0 + V[3 * a + 2], x1 = V[3 * c], z1 = V[3 * c + 1], y1 = g0 + V[3 * c + 2];
        const dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz);
        if (L < 0.05) continue;
        const nx = -dz / L, nz = dx / L;
        let bot = base;
        if (code === 2 && !simple) { const y = roofY(b, polys, x0 + dx * 0.5 + nx * 0.3, z0 + dz * 0.5 + nz * 0.3); if (y > -Infinity) bot = Math.max(base, Math.min(g0 + y - 0.3, Math.min(y0, y1) - 0.2)); }
        cur.eaveY = Math.min(y0, y1);
        cur.part = b.city ? 16 * streetOf(x0 + dx * 0.5 + cx, z0 + dz * 0.5 + cz, nx, nz, L) : 0;
        grow(4, 6);
        const sec = quadrant(nx, nz);
        RISE = y0 - cur.eaveY; const v0 = vtx(x0 + cx, bot, z0 + cz, nx, 0, nz, 0, L), v3 = vtx(x0 + cx, y0, z0 + cz, nx, 0, nz, 0, L);
        RISE = y1 - cur.eaveY; const v1 = vtx(x1 + cx, bot, z1 + cz, nx, 0, nz, L, L), v2 = vtx(x1 + cx, y1, z1 + cz, nx, 0, nz, L, L);
        RISE = 0; tri(v0, v1, v2, sec); tri(v0, v2, v3, sec);
      }
    }
  }
}

// mid LOD of the LoD2 roofs: a vertex goes where it lies within MID_TOL (3D) of the chord between its ring neighbours in
// EVERY ring using it and both of its edges there have the same wall code (shared edges stay shared: no cracks); greedy,
// one pass. Munich: ~25 % fewer roof and wall triangles.
const MID_TOL = 0.6;
function simplifyPolys(b, polys) {
  const V = b.rv, T2 = MID_TOL * MID_TOL, loc = [];
  const R = polys.map(q => ({ n: q.n, y0: q.y0, rings: q.rings.map(r => Array.from(r)), codes: q.codes.map(c => Array.from(c)) }));
  const uses = new Map();
  for (let p = 0; p < R.length; p++) for (let r = 0; r < R[p].rings.length; r++) for (const i of R[p].rings[r]) { let u = uses.get(i); if (!u) uses.set(i, u = []); u.push(p, r); }
  for (const [v, u] of uses) {
    loc.length = 0; let ok = true;
    for (let k = 0; k < u.length; k += 2) {
      const ring = R[u[k]].rings[u[k + 1]], cs = R[u[k]].codes[u[k + 1]], m = ring.length, i = ring.indexOf(v);
      if (m <= 3 || i < 0 || ring.lastIndexOf(v) !== i) { ok = false; break; }
      const ip = (i + m - 1) % m;
      if (cs[ip] !== cs[i]) { ok = false; break; }
      const a = 3 * ring[ip], c = 3 * ring[(i + 1) % m], p = 3 * v;
      const ax = V[c] - V[a], az = V[c + 1] - V[a + 1], ay = V[c + 2] - V[a + 2], px = V[p] - V[a], pz = V[p + 1] - V[a + 1], py = V[p + 2] - V[a + 2];
      const l2 = ax * ax + az * az + ay * ay; if (l2 < 1e-6) { ok = false; break; }
      const t = (ax * px + az * pz + ay * py) / l2; if (t <= 0 || t >= 1) { ok = false; break; }
      const ex = px - t * ax, ez = pz - t * az, ey = py - t * ay;
      if (ex * ex + ez * ez + ey * ey > T2) { ok = false; break; }
      loc.push(u[k], u[k + 1], i);
    }
    if (!ok) continue;
    for (let k = 0; k < loc.length; k += 3) { R[loc[k]].rings[loc[k + 1]].splice(loc[k + 2], 1); R[loc[k]].codes[loc[k + 1]].splice(loc[k + 2], 1); }
  }
  return R;
}

// roof furniture (furniture section of the near variant, ~10 triangles each): a chimney near the ridge of houses / farms / town houses,
// ventilation / AC units on larger flat roofs. Sits on the near-LOD roof (same height field as emitBuilding).
// Balconies as real boxes (same section: near only): the facades were flat boxes with painted
// windows. Tyrolean houses / farms: a dark wooden balcony along the whole wall on the first (big houses: + second) floor
// of the 1-2 sunniest long walls; apartment blocks / Altbau / post-war: stacks of single balconies in some window columns
// (the same column / storey grid as the facade shader: colW per style, floorH) on up to 2 long walls, <= 14 per building.
// Walls with another footprint 1.5 m in front (party walls, re-entrant corners) get none.
const WOODS = [[30, 18, 11], [38, 24, 14], [44, 33, 24], [24, 14, 9]], WOOD_TOP = [16, 10, 7], SLAB_TOP = [58, 56, 54], NO_BALC = new URLSearchParams(globalThis.location?.search || '').get('balconies') === '0';
const isTyrol = b => { const st = b.style & 63; return st === 1 || st === 4; };
// free long walls of a building, sunniest first ({x0, z0, ax, az, nx, nz, L, i}, ring coordinates)
function freeWalls(b, minL) {
  const n = b.n, F = Array.from(locOf(b).subarray(0, 2 * n)), cx = b.cx, cz = b.cz, top = ctx.buildings?.topAt, E = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, x0 = F[2 * i], z0 = F[2 * i + 1], dx = F[2 * j] - x0, dz = F[2 * j + 1] - z0, L = Math.hypot(dx, dz);
    if (L < minL) continue;
    const ax = dx / L, az = dz / L, nx = -az, nz = ax;
    const mx = x0 + dx * 0.5 + nx * 1.5, mz = z0 + dz * 0.5 + nz * 1.5;
    if (inFoot(b, mx + cx, mz + cz) || (top && top(mx + cx, mz + cz) > -1e9)) continue;
    E.push({ x0, z0, ax, az, nx, nz, L, i, sc: nz - 0.4 * nx + 0.5 * hash(b.id * 7 + i * 13) + Math.min(L, 20) * 0.02 });
  }
  return E.sort((p, q) => q.sc - p.sc);
}
const NOWALL = [];
function balcOf(b) {   // walls with a wooden balcony (houses / farms, ~3 of 4), kept per record
  if (b.balc) return b.balc;
  const fh = Math.max(b.fh * 0.1, 2.4);
  if (NO_BALC || !isTyrol(b) || b.city && b.gasl !== undefined || b.area < 60 || Math.floor((b.eave - 0.35) / fh) < 2 || hash(b.id * 61 + 3) < 0.25) return b.balc = NOWALL;
  return b.balc = freeWalls(b, 5.5).slice(0, hash(b.id * 23 + 1) < 0.35 ? 2 : 1);
}
function emitBalconies(b) {
  if (NO_BALC || b.type === 2 || b.type === 4 || b.type === 5 || b.area < 45) return;
  const st = b.style & 63, tyrol = isTyrol(b), block = st === 2 || st === 6 || st === 10 || st === 11;
  if (!tyrol && !block) return;
  const fh = Math.max(b.fh * 0.1, 2.4), seed = b.seed / 255, nFl = Math.floor((b.eave - 0.35) / fh);
  if (nFl < 2 || (block && hash(b.id * 41 + 9) < (st === 10 || st === 6 ? 0.45 : 0.2))) return;
  const cx = b.cx, cz = b.cz, g0 = b.g0;
  cur.g0 = g0; cur.eaveY = g0 + b.eave;
  if (tyrol) {
    for (const e of balcOf(b)) for (let fi = 1; fi < Math.min(nFl, 3); fi++) {
      const hl = e.L * 0.5 - 0.6, d = 0.55, m = e.L * 0.5, y = g0 + fi * fh;
      emitBox(cx, cz, e.x0 + e.ax * m + e.nx * d, e.z0 + e.az * m + e.nz * d, e.ax, e.az, hl, d, y - 0.14, y + 0.95, WOODS[b.id & 3], WOOD_TOP, 1, true);
    }
    return;
  }
  const colW = st === 2 ? 2.8 + 0.5 * ((seed * 7) % 1) : st === 11 ? 3.0 + 0.9 * seed : 2.9 + 0.5 * seed, pCol = st === 10 || st === 6 ? 0.22 : 0.42;   // (= bWindow() in buildings_look.js)
  const side = b.wallCol.map(v => Math.round(v * 0.82 + 14));
  let left = 14;
  for (const e of freeWalls(b, 7.5).slice(0, 2)) {
    const nCol = Math.max(1, Math.floor(e.L / colW)), cw = e.L / nCol;
    for (let ci = 0; ci < nCol && left > 0; ci++) {
      if (hash(b.id * 53 + e.i * 17 + ci * 5) > pCol) continue;
      const u = (ci + 0.5) * cw, hl = Math.min(cw * 0.42, 1.5), d = 0.55;
      for (let fi = 1; fi < nFl && left > 0; fi++, left--) {
        const y = g0 + fi * fh;
        emitBox(cx, cz, e.x0 + e.ax * u + e.nx * d, e.z0 + e.az * u + e.nz * d, e.ax, e.az, hl, d, y - 0.12, y + 0.98, side, SLAB_TOP, 0, true);
      }
    }
  }
}
function emitFurniture(b) {
  if (b.flags & 8) return;
  emitBalconies(b);
  const cx = b.cx, cz = b.cz, g0 = b.g0, eaveY = g0 + b.eave, topY = g0 + b.h;
  const S = b.rv ? null : roofSides(b, eaveY), pitched = b.rv ? b.roof !== 0 : S.length > 0, RP = b.rv ? roofPolys(b) : null;
  const hf = (x, z) => {
    if (RP) { const y = roofY(b, RP, x, z); return y > -Infinity ? g0 + y : 1e9; }   // LoD2: the real surfaces
    if (!pitched) return topY;
    let m = 1e9; for (const s of S) { const v = s.A + s.Bx * x + s.Bz * z; if (v < m) m = v; }
    return Math.min(topY + 0.01, eaveY + m);
  };
  cur.g0 = g0; cur.eaveY = eaveY;
  const { ux, uz, hl, hw, ocx, ocz } = b.obb, r1 = hash(b.id * 17 + 3), r2 = hash(b.id * 29 + 7);
  const inside = (x, z, m) => inFoot(b, x + cx - ux * m, z + cz - uz * m) && inFoot(b, x + cx + ux * m, z + cz + uz * m)
    && inFoot(b, x + cx + uz * m, z + cz - ux * m) && inFoot(b, x + cx - uz * m, z + cz + ux * m);
  if (pitched && b.type !== 5 && b.type !== 2 && b.type !== 4 && b.area > 40 && b.area < 1400 && hw > 2.5 && r1 < 0.88) {
    const along = (r2 - 0.5) * 1.2 * hl, across = (r1 < 0.44 ? 1 : -1) * Math.min(1.6, hw * 0.3);
    const x = ocx + ux * along - uz * across, z = ocz + uz * along + ux * across, s = 0.32 + 0.12 * r2;
    if (inside(x, z, s * 1.5)) {
      let lo = 1e9, hi = -1e9;
      for (const [a, c] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const y = hf(x + ux * a * s - uz * c * s, z + uz * a * s + ux * c * s); lo = Math.min(lo, y); hi = Math.max(hi, y); }
      if (hi < 1e8) emitBox(cx, cz, x, z, ux, uz, s, s, lo - 0.3, hi + 0.7 + 0.5 * r1, b.wallCol, CHIMNEY_TOP);
    }
  } else if (!pitched && b.area > 260 && b.type !== 5 && b.h > 5) {
    const big = b.type === 2 || b.area > 1500, n = Math.min(4, 1 + Math.floor(r1 * (big ? 4 : 2.2)));
    const sl = big ? 1.8 : 1.2, sw = big ? 1.1 : 0.8, sh = big ? 1.6 : 1.1;
    for (let k = 0; k < n; k++) {
      const a = (hash(b.id * 31 + k * 7) - 0.5) * 1.5 * (hl - sl), c = (hash(b.id * 37 + k * 11) - 0.5) * 1.5 * (hw - sw);
      const x = ocx + ux * a - uz * c, z = ocz + uz * a + ux * c;
      if (!inside(x, z, Math.hypot(sl, sw) + 0.8)) continue;
      emitBox(cx, cz, x, z, ux, uz, sl, sw, topY - 0.1, topY + sh, UNIT_SIDE, UNIT_TOP);
    }
  }
}

// ---------------------------------------------------------------- material
const NOISE_GLSL = /* glsl */`
float bHash(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float bNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bHash(i), bHash(i + vec3(1, 0, 0)), f.x), mix(bHash(i + vec3(0, 1, 0)), bHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(bHash(i + vec3(0, 0, 1)), bHash(i + vec3(1, 0, 1)), f.x), mix(bHash(i + vec3(0, 1, 1)), bHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
`;
const SHADER_VERT_PARS = /* glsl */`
attribute vec4 bN, bAttr, bCol, bSty; uniform float uSinkR;
varying vec4 vBA; varying vec4 vBC; varying vec3 vBW; varying float vBN;
` + NOISE_GLSL;
// broad weathering noise (wavelength ~9 m on walls, ~14 m on roofs): per vertex, interpolated (was 2 x 8 hashes per pixel)
const NOISE_VERT = /* glsl */`
vBN = mod(bCode.x, 4.0) < 0.5 ? bNoise(vBW * 0.11 + bCode.z / 255.0 * 3.0) : bNoise(vBW * 0.07 + bCode.z / 255.0 * 7.0);
`;
// small buildings sink smoothly into the ground towards the LOD range (no popping), the mesh is hidden beyond it
const SINK_VERT = /* glsl */`
#ifdef B_SINK
  { vec3 wp = (modelMatrix * vec4(transformed, 1.0)).xyz;
    float f = smoothstep(uSinkR * 0.75, uSinkR * 0.97, length(wp.xz - cameraPosition.xz));
    transformed.y -= f * (bAttr.z * 0.1 + 2.5) / 0.05; }   // (mesh.scale)
#endif
`;
const SHADER_FRAG_PARS = /* glsl */`
uniform float uNight, uTime, uPhotoRoof;
uniform vec4 uDmg[32]; uniform int uDmgN; uniform float uDmgNow;   // blast circles (x, z, r, t) from damage.js
varying vec4 vBA; varying vec4 vBC; varying vec3 vBW; varying float vBN;
// (linear ramps over lo/hi +- aa: cheaper than 4 smoothsteps, same footprint)
float bBox(vec2 p, vec2 lo, vec2 hi, vec2 aa) { vec2 r = 0.5 / aa, a = clamp((p - lo) * r + 0.5, 0.0, 1.0) * clamp((hi - p) * r + 0.5, 0.0, 1.0); return a.x * a.y; }
// band lo..hi of a 1D coordinate, anti-aliased
float bBand(float x, float lo, float hi, float aa) { float r = 0.5 / aa; return clamp((x - lo) * r + 0.5, 0.0, 1.0) * clamp((hi - x) * r + 0.5, 0.0, 1.0); }
` + NOISE_GLSL + /* glsl */`
#ifdef ATM_U
#define B_TEX(q, dx, dy) textureGrad(atmNoise, q, dx, dy)
#else
#define B_TEX(q, dx, dy) vec4(0.5)
#endif
// x = damage 0..1 (1 at the impact, 0 beyond ~0.6 r), y = x while the blast is fresh (fires, ~1 min),
// z = power cut 0..1: every building out to ~1.15 r (ragged per building via sd) goes dark for good when the shock
// front (343 m/s) reaches it, after a brief flicker (GP ~280 m, FAEB ~1.4 km)
vec3 bDamage(vec3 w, float sd) {
  vec3 o = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= uDmgN) break;
    vec4 a = uDmg[i];
    float d = length(w.xz - a.xy), k = d / a.z, t = uDmgNow - a.w;
    float s = 1.0 - smoothstep(0.05, 0.6, k);
    o.x = max(o.x, s); o.y = max(o.y, s * (1.0 - smoothstep(40.0, 90.0, t)));
    float ta = d / 343.0 + 0.15 * sd;   // shock arrival (+ a per-building lag)
    float fl = step(ta, t) * (t < ta + 0.5 ? step(0.5, fract(sin(t * 37.0 + sd * 91.0) * 43758.5)) * 0.6 + 0.4 : 1.0);
    o.z = max(o.z, (1.0 - smoothstep(1.08, 1.16, k + 0.22 * (sd - 0.5))) * fl);
  }
  return o;
}
// Photo roofs (B_PHOTO: photostream.js rings, finest -> coarsest like the terrain's ext.cover): the orthophoto at the roof's
// own x/z = the real roof (dormers, roof windows, solar panels, sheet metal, gravel, plant) instead of one colour per building.
// rgb = photo (premultiplied by the coverage), a = coverage 0..1; fine = share of that from the z17 / z18 rings (< 1 m/px).
#ifdef B_PHOTO
uniform vec3 psGain; uniform sampler2D psMask;
uniform sampler2D psTex0, psTex1, psTex2, psTex3; uniform vec4 psXf0, psXf1, psXf2, psXf3, psWin0, psWin1, psWin2, psWin3;
#define B_RING(T, XF, WIN, CH, FINE) if (rem > 0.002 && WIN.w > 0.0) { \
    vec2 uv = xz * XF.xy + XF.zw, q = uv - WIN.xy; \
    if (min(q.x, q.y) > 0.0 && max(q.x, q.y) < 1.0) { \
      vec2 gx = dx * XF.xy, gy = dy * XF.xy; \
      float lod = 0.5 * log2(max(max(dot(gx, gx), dot(gy, gy)), 1e-20)) + WIN.z; \
      float w = clamp((textureLod(psMask, uv, 0.0).CH - 0.5) * 2.0, 0.0, 1.0) * (1.0 - smoothstep(4.5, 5.5, lod)); \
      if (w > 0.0) { acc += textureGrad(T, uv, gx, gy).rgb * (w * rem); fine += FINE * w * rem; rem *= 1.0 - w; } } }
vec4 bPhoto(vec2 xz, vec2 dx, vec2 dy, out float fine) {
  vec3 acc = vec3(0.0); float rem = 1.0; fine = 0.0;
  B_RING(psTex3, psXf3, psWin3, a, 1.0)
  B_RING(psTex2, psXf2, psWin2, b, 1.0)
  B_RING(psTex1, psXf1, psWin1, g, 0.0)
  B_RING(psTex0, psXf0, psWin0, r, 0.0)
  return vec4(acc * psGain, 1.0 - rem);
}
#endif
// sky seen in window glass: a cheap gradient from the live atmosphere uniforms (horizon colour by azimuth -> zenith, ground
// below the horizon). Was atmSky() per wall pixel (acos / pow / 2 x haze): the reflections are small and blurred anyway.
vec3 bSky(vec3 r) {
#ifdef B_ATMOS
  vec2 sxz = atmSun.xz / max(length(atmSun.xz), 1e-4);
  float az = 0.5 + 0.5 * dot(r.xz, sxz) / max(length(r.xz), 1e-4);
  vec3 hz = mix(atmHorAnti, atmHorSun, az * az);
  return r.y >= 0.0 ? mix(hz, atmZenith * 1.2, sqrt(r.y)) : mix(hz * 0.8, atmAmbGround * 1.4, smoothstep(0.0, -0.25, r.y));
#else
  vec3 hz = vec3(0.55, 0.62, 0.72), zn = vec3(0.12, 0.25, 0.55);
  return r.y > 0.0 ? mix(hz, zn, sqrt(r.y)) : vec3(0.07, 0.08, 0.06);
#endif
}
`;
// Facade shading. Distance LOD: the full facade (openings with parallax reveals, frames, sills, surrounds, cornices, shop
// fronts, brick bond, grain / staining) only inside `detail` (dynamic branch: 600-950 m; sub-pixel parts within 450 m,
// window-local parts only near an opening), beyond it an average colour (window
// coverage darkening + averaged sky reflection; at night a cheap window mask keeps the single lit windows out to ~6 km).
// Reliefs (reveals, sills, string courses, cornices, rustication) tilt the shading normal (`bump`, world space) before the
// three.js light loop, so they catch the sun / sky and cast nothing (no geometry).
const SHADER_FRAG_MAIN = /* glsl */`
{
  float code = vBC.x, sfl = floor(code / 16.0 + 0.01); code -= 16.0 * sfl;   // walls: +16 street facade, +32 main street
  float part = mod(code, 4.0), pitched = step(7.5, code);
  float brick = step(63.5, vBC.y), style = vBC.y - 64.0 * brick;            // style bit 64 = brick (setMaterial)
  float seed = vBC.z / 255.0, floorH = max(vBC.w * 0.1, 2.4);
  float dist = length(vViewPosition);
  vec2 bDx = dFdx(vBW.xz), bDy = dFdy(vBW.xz);   // (outside the branches: derivatives)
  float detail = 1.0 - smoothstep(600.0, 950.0, dist);   // (windows ~2 px at 950 m: the average colour beyond)
  float detailE = 1.0 - smoothstep(1500.0, 6000.0, dist);
  vec3 wN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  vec3 V = normalize(vBW - cameraPosition);
  vec3 col = diffuseColor.rgb;
  float rough = 0.9, hAG = vBA.z * 0.1, eRel = vBA.w * 0.1;
  vec3 emis = vec3(0.0), bump = vec3(0.0);
  float day = 1.0 - uNight;
  vec3 bDm = uDmgN > 0 ? bDamage(vBW, seed) : vec3(0.0);
  float pwr = 1.0 - bDm.z;   // mains power (0 = blacked out by a nearby blast)
  float dmg = bDm.x, flick = uDmgN > 0 ? 0.75 + 0.25 * sin(uDmgNow * 11.0 + vBW.x * 0.7) * sin(uDmgNow * 6.3 + vBW.z * 0.9) : 1.0;
  if (part < 0.5) {
    // ================= wall =================
    float u = vBA.x * 0.1, L = max(vBA.y * 0.1, 0.01);
    float eaveH = hAG - eRel;
    // street canyon: the lower floors of a multi-storey block see the opposite facades / the street instead of the sky
    // (indirect light and sky reflections only, applied after the light loop; ~0.5 at the foot of a 16 m+ block)
    bSkyOcc = 1.0 - smoothstep(6.0, 16.0, eaveH) * 0.5 * (1.0 - smoothstep(-0.5, clamp(eaveH * 0.8, 4.0, 24.0), hAG));
    bool church = style > 2.5 && style < 3.5, tower = style > 4.5 && style < 5.5, farm = style > 3.5 && style < 4.5;
    bool oldT = style > 5.5 && style < 6.5, com = style > 6.5 && style < 7.5, hall = style > 7.5 && style < 8.5;
    bool city = style > 9.5, alt = oldT || (style > 9.5 && style < 10.5), pw = style > 10.5 && style < 11.5;
    bool office = style > 11.5 && style < 12.5, curtain = style > 12.5, glazed = office || curtain;
    bool resid = (style > 0.5 && style < 1.5) || farm || oldT, apt = style > 1.5 && style < 2.5;
    bool street = sfl > 0.5, mainSt = sfl > 1.5;
    float colW = apt ? 2.8 : church ? 5.5 : com ? 3.0 : alt ? 3.2 + 0.4 * seed : pw ? 3.0 + 0.9 * seed : office ? 1.35 : curtain ? 1.5 : 3.4;
    float nCol = max(1.0, floor(L / colW)), cw = L / nCol;
    float cu = u / cw, ci = floor(cu), px = (fract(cu) - 0.5) * cw;
    float fiF = hAG / floorH, fi = floor(fiF), py = fract(fiF) * floorH;
    float hw = 0.55, wy0 = 0.95, wy1 = 2.25, rev = 0.12;
    if (apt) { hw = 0.72; wy0 = 0.85; wy1 = 2.35; }
    if (alt) { hw = 0.6; wy0 = 0.85; wy1 = min(floorH - 0.6, 3.1); rev = 0.24; }
    if (pw) { hw = min(0.62 + 0.25 * seed, cw * 0.36); wy0 = 0.9; wy1 = floorH - 0.6; rev = 0.1; }
    if (com) { hw = cw * 0.4; wy0 = 0.75; wy1 = floorH - 0.6; }
    if (office) { hw = cw * 0.5 - 0.035; wy0 = 0.85 + 0.25 * step(0.5, seed); wy1 = floorH - 0.38; rev = 0.06; }
    if (curtain) { hw = cw * 0.5; wy0 = -0.1; wy1 = floorH + 0.1; rev = 0.0; }
    if (church) { hw = 0.75; wy0 = 2.2; wy1 = floorH - 1.0; rev = 0.35; }
    if (hall) { hw = cw * 0.38; wy0 = floorH - 1.6; wy1 = floorH - 0.5; }
    // shop fronts: Tyrolean old towns / commercial ground floors; in Munich on main streets (some side streets) and office lobbies
    bool shop = fi < 0.5 && (((oldT || com) && !city) || ((alt || pw) && (mainSt || (street && seed < 0.3))) || (office && street));
    if (shop) { hw = cw * 0.42; wy0 = 0.35; wy1 = min(floorH - 0.55, 3.2); rev = 0.15; }
    vec2 p = vec2(px, py);
    vec2 dUx = dFdx(vec2(u, hAG)), dUy = dFdy(vec2(u, hAG)), fw = abs(dUx) + abs(dUy);
    vec2 aa = fw * 0.8 + 0.005;
    float rnd = bHash(vec3(ci, fi, seed * 97.0));
    float ok = step(-0.01, fi) * step(fi * floorH + wy1, eaveH - 0.35) * step(2.0, L) * step(0.5, style) * (tower ? 0.0 : 1.0);
    if (!glazed && !shop) ok *= step(0.07, rnd);
    if (curtain) ok = step(fi * floorH + 1.0, eaveH) * step(2.0, L);
    if (hall) ok = step(1.0, fi + 1.0) * step(-2.2, eRel) * step(eRel, -0.3) * step(4.0, L);
    // window share of the facade (distance average), glass tint of curtain walls
    float cover = tower || style < 0.5 ? 0.0 : curtain ? 0.88 : office ? 0.5 : hall ? 0.04 : church ? 0.1 : pw ? 0.22 : alt ? 0.2 : 0.16;
    vec3 tint = mix(mix(vec3(0.02, 0.035, 0.04), vec3(0.035, 0.03, 0.022), step(0.6, seed)), vec3(0.03), step(0.85, seed));
    float wood = 0.0;
    if (farm && hAG > floorH + 0.05) wood = 1.0;
    if (((style > 0.5 && style < 1.5) || farm) && seed < 0.45 && eRel > 0.02) wood = 1.0;
    vec3 woodCol = mix(vec3(0.13, 0.07, 0.035), vec3(0.24, 0.14, 0.07), min(seed / 0.45, 1.0));
    vec3 Tw = vec3(wN.z, 0.0, -wN.x);   // along u
    float win = 0.0, gm = 0.0, blown = 0.0, balc = 0.0, gIn = 1.0;   // gIn: lit-room brightness across the pane
    vec3 c = col;
    float glassR = curtain ? 0.05 : 0.1;
    bool fineD = dist < 450.0;   // (sub-pixel beyond: parallax, casement bars, mouldings, sills, grain, single bricks)
    if (detail > 0.0) {
      // ---- wall material: brick bond (Frauenkirche & co.), plaster grain, streaks under sills / eaves
      if (brick > 0.5 && fineD) {
        float row = hAG / 0.077, bxr = u / 0.26 + 0.5 * mod(floor(row), 2.0);
        float bf = 1.0 - smoothstep(0.2, 0.55, fw.y / 0.077);
        float mort = max(1.0 - smoothstep(0.0, 0.16, fract(row)), 1.0 - smoothstep(0.0, 0.06, fract(bxr)));
        c *= mix(1.0, (0.86 + 0.28 * bHash(vec3(floor(bxr), floor(row), 5.0))) * mix(1.0, 1.45, mort), bf);
        // course texture (noise stretched along the rows)
        c *= 0.9 + 0.2 * B_TEX(vec2(u / 5.0, hAG / 0.45), dUx / vec2(5.0, 0.45), dUy / vec2(5.0, 0.45)).a;
      }
      if (brick > 0.5) {   // fired-colour patches, soot
        vec4 np = B_TEX(vec2(u, hAG) / 40.0, dUx / 40.0, dUy / 40.0);
        c *= (0.82 + 0.34 * np.g) * vec3(1.0, 0.97 - 0.06 * np.b, 0.95);
      }
      vec4 nS = B_TEX(vec2(u / 8.0, hAG / 64.0), dUx / vec2(8.0, 64.0), dUy / vec2(8.0, 64.0));
      float streak = smoothstep(0.45, 0.85, nS.b);
      c *= 1.0 - (0.04 + 0.14 * brick) * streak;
      if (fineD) c *= 0.955 + 0.09 * B_TEX(vec2(u, hAG) / 3.0, dUx / 3.0, dUy / 3.0).a;   // plaster grain
      // window-local work (opening, reveals, frames, surrounds, sills, glass) only near an opening: most wall pixels are the
      // plain render between the windows (a real branch: ~8 ms of the facade cost at Marienplatz was spent there)
      float xr = hw + (resid && !city && seed > 0.3 ? hw + 0.3 : 0.45);
      bool nearWin = ok > 0.0 && abs(px) < xr && py > wy0 - 1.75 && py < wy1 + 0.45;
      float open = 0.0, rv = 0.0, fr = 0.0, shut = 0.0;
      vec2 pg = p;
      if (nearWin) {
        // ---- opening; the glass sits rev metres behind the facade: where the view ray meets the glass plane outside the
        // opening it hits a reveal first (jamb / sill / lintel soffit), lit through its own normal
        open = bBox(p, vec2(-hw, wy0), vec2(hw, wy1), aa) * ok;
        if (church) { float ry = wy1 - hw; open *= 1.0 - smoothstep(hw - aa.x, hw + aa.x, length(vec2(px, max(py - ry, 0.0)))); }
        if (!fineD) rev = 0.0;
        pg = p + vec2(dot(V, Tw), V.y) * (rev / max(dot(-V, wN), 0.08));
        float inG = rev > 0.0 ? bBox(pg, vec2(-hw, wy0), vec2(hw, wy1), aa) : 1.0;
        win = open * inG;
        rv = open - win;
        vec3 rn = pg.y > wy1 ? vec3(0.0, -1.0, 0.0) : pg.y < wy0 ? vec3(0.0, 1.0, 0.0) : (pg.x > 0.0 ? -Tw : Tw);
        c = mix(c, col * (rn.y < -0.5 ? 0.62 : 0.88), rv);
        bump += (rn - wN) * rv;
        // frames (on the glass plane) + casement bars: Altbau centre post + transom, wide post-war windows one post
        float fwid = curtain ? 0.035 : office ? 0.045 : shop ? 0.06 : 0.07;
        fr = win * (1.0 - bBox(pg, vec2(-hw + fwid, wy0 + fwid), vec2(hw - fwid, wy1 - fwid), aa));
        float bar = 0.0;
        if (alt && !shop && fineD) bar = max(1.0 - smoothstep(0.025, 0.025 + aa.x, abs(pg.x)), 1.0 - smoothstep(0.025, 0.025 + aa.y, abs(pg.y - wy0 - 0.7 * (wy1 - wy0))));
        if (pw && hw > 0.7 && !shop) bar = 1.0 - smoothstep(0.03, 0.03 + aa.x, abs(pg.x - hw * 0.33));
        if (curtain) bar = max(bBand(py, floorH - 0.75, floorH, aa.y), bBand(py, 0.0, 0.25, aa.y));   // spandrel band at the slab
        fr = max(fr, bar * win);
        if (resid && !city && seed > 0.3 && !shop) shut = bBox(vec2(abs(px), py), vec2(hw + 0.12, wy0), vec2(hw + 0.12 + hw * 0.95, wy1), aa) * ok;
      }
      // ---- entrance door (houses / apartments; Munich: street facades only)
      float door = 0.0, doorCol = 0.0;
      if ((resid || apt || ((alt || pw) && street)) && !shop && L > 5.0 && fi < 0.5 && eaveH > 2.6) {
        float wr = bHash(vec3(floor(L * 7.0), seed * 11.0, 3.0));
        doorCol = step(abs(ci - floor(wr * nCol)), 0.5) * step(wr, 0.7);
        float dh = alt ? 2.7 : 2.2;
        door = bBox(p, vec2(-0.6, 0.0), vec2(0.6, dh), aa) * doorCol;
        win *= 1.0 - door; fr *= 1.0 - door; shut *= 1.0 - door; rv *= 1.0 - door;
      }
      // ---- Gruenderzeit articulation: stucco surrounds, hood mouldings, string course per storey, rusticated ground floor
      if (alt && !shop && !church && fineD) {
        if (nearWin) {
          float sur = clamp(bBox(p, vec2(-hw - 0.15, wy0 - 0.02), vec2(hw + 0.15, wy1 + 0.15), aa) * ok - open, 0.0, 1.0) * (1.0 - doorCol);
          c = mix(c, col * 1.1 + 0.015, sur);
          float up = step(0.5, fi) * ok * (1.0 - doorCol);
          float hood = bBox(p, vec2(-hw - 0.3, wy1 + 0.2), vec2(hw + 0.3, wy1 + 0.36), aa) * up;
          float hoodS = bBox(p, vec2(-hw - 0.3, wy1 + 0.15), vec2(hw + 0.3, wy1 + 0.2), aa) * up;
          c = mix(c, col * 1.14 + 0.02, hood); c *= 1.0 - 0.35 * hoodS;
          bump.y += 0.6 * hood - 0.5 * hoodS;
        }
        float sc = bBand(py, 0.0, 0.22, aa.y) * step(0.5, fi) * step(hAG, eaveH - 0.9);
        c = mix(c, col * 1.08 + 0.01, sc); bump.y += sc * (py > 0.11 ? 0.55 : -0.45);
        if (fi < 0.5) {   // rusticated, darker ground floor: horizontal V-joints every 0.42 m, heavier cornice on top
          float g = fract(hAG / 0.42), gr = (1.0 - smoothstep(0.0, 0.07 + fw.y * 2.4, g)) * (1.0 - doorCol * step(abs(px), 0.75));
          c *= 0.84 * (1.0 - 0.3 * gr); bump.y += gr * (g < 0.035 ? -0.5 : 0.4);
        }
        float gc = bBand(hAG, floorH - 0.05, floorH + 0.32, aa.y);
        c = mix(c, col * 1.1 + 0.015, gc); bump.y += gc * (hAG > floorH + 0.14 ? 0.6 : -0.5);
      }
      // ---- window sills (projecting: lit top, shadow line under it) and dirt washed down from their corners
      if (!glazed && !hall && style > 0.5 && !shop && !church && fineD && nearWin) {
        float sw = alt ? 0.14 : 0.08, sd = alt ? 0.1 : 0.05;
        float sill = bBox(p, vec2(-hw - sw, wy0 - sd), vec2(hw + sw, wy0), aa) * ok * (1.0 - doorCol);
        c = mix(c, alt ? vec3(0.5, 0.48, 0.44) : vec3(0.28, 0.29, 0.3), sill);
        bump += sill * (vec3(0.0, 1.0, 0.0) - wN) * 0.7;
        float under = bBox(p, vec2(-hw - sw, wy0 - sd - 0.08), vec2(hw + sw, wy0 - sd), aa) * ok * (1.0 - doorCol);
        c *= 1.0 - 0.3 * under;
        float stain = step(abs(px), hw + sw) * (1.0 - smoothstep(0.0, 1.5, wy0 - sd - py)) * step(py, wy0 - sd) * ok;
        c *= 1.0 - 0.12 * stain * smoothstep(0.45, 0.8, nS.a);
      }
      c *= 1.0 - 0.12 * (1.0 - smoothstep(0.0, 3.0, -eRel)) * streak * step(eRel, 0.05);   // streaks under the eaves
      // ---- shop fronts: dark stone piers, a sign band over the windows, lit-up displays
      if (shop) {
        c *= 0.62;
        float fas = bBand(py, wy1 + 0.12, min(floorH - 0.15, wy1 + 0.75), aa.y) * step(0.35, bHash(vec3(ci, 7.0, seed)));
        float sh = bHash(vec3(ci, 3.0, seed * 5.0));
        vec3 sign = sh < 0.25 ? vec3(0.02, 0.06, 0.04) : sh < 0.5 ? vec3(0.12, 0.02, 0.02) : sh < 0.75 ? vec3(0.02, 0.03, 0.08) : vec3(0.6);
        c = mix(c, sign, fas);
      }
      // ---- office ribbons: stone / metal spandrels with joints; pilasters every 4th mullion
      if (office && !shop) {
        c *= 1.0 - 0.18 * bBand(py, floorH - 0.03, floorH + 0.03, aa.y);
        float pil = (1.0 - smoothstep(0.12, 0.12 + aa.x, cw * 0.5 - abs(px))) * step(mod(ci + step(0.0, px), 4.0), 0.5);
        c = mix(c, col * 1.12, pil * (1.0 - win));
      }
      // ---- Tyrolean balconies with geraniums (houses / farms outside the city)
      float flowers = 0.0;
      if ((farm || (resid && seed < 0.6)) && !city && wN.z > 0.3 && L > 6.0 && eaveH > floorH + 2.4) {
        float by = hAG - floorH;
        balc = bBox(vec2(u, by), vec2(0.7, -0.05), vec2(L - 0.7, 1.05), aa);
        float fl = bBox(vec2(u, by), vec2(0.7, 0.95), vec2(L - 0.7, 1.4), aa) * step(seed, 0.5);
        flowers = fl * step(0.35, bHash(vec3(floor(u * 5.0), floor(by * 9.0), seed * 13.0)));
      }
      // ---- compose
      c = mix(c, woodCol * (0.85 + 0.3 * smoothstep(0.35, 0.5, abs(fract(u * 4.0) - 0.5))), wood);
      vec3 frameCol = farm || resid || alt || pw || apt ? vec3(0.78, 0.77, 0.74) : church ? vec3(0.06) : vec3(0.12, 0.13, 0.14);
      if (com || shop) frameCol = vec3(0.16);
      vec3 shutCol = mix(vec3(0.05, 0.12, 0.05), vec3(0.16, 0.07, 0.03), step(0.65, seed));
      c = mix(c, shutCol, shut * (1.0 - open));
      // glass: dark, glossy; interiors: sheer curtains, blinds half down, dark rooms; displays in shops; lintel shade at the top
      if (win > 0.0) {
        float wr = bHash(vec3(ci + 3.1, fi, seed * 31.0)), tY = (pg.y - wy0) / max(wy1 - wy0, 0.1);
        vec3 glass = vec3(0.013, 0.016, 0.02);
        if (!glazed) {
          if (wr > 0.66) glass = mix(glass, vec3(0.3, 0.28, 0.25), 0.55);
          else if (wr > 0.46) glass = mix(glass, vec3(0.24, 0.24, 0.23) * (0.88 + 0.12 * step(0.5, fract(pg.y * 11.0))), step(1.0 - (wr - 0.46) * 4.0, tY));
        } else glass = tint * (0.85 + 0.3 * wr);
        if (shop) glass = vec3(0.05, 0.045, 0.04) + vec3(0.08, 0.06, 0.04) * wr;
        if (church) glass = vec3(0.03, 0.034, 0.04) * (0.8 + 0.4 * wr);   // leaded glass
        glass *= 1.0 - 0.35 * smoothstep(wy1 - 0.5, wy1, pg.y) * step(0.05, rev);
        gm = win * (1.0 - fr);
        gIn = (1.15 - 0.4 * clamp(tY, 0.0, 1.0)) * (wr > 0.66 ? 0.75 : wr > 0.46 && step(1.0 - (wr - 0.46) * 4.0, tY) > 0.5 ? 0.45 : 1.0);
        c = mix(c, frameCol, fr);
        c = mix(c, glass, gm);
        blown = gm * step(bHash(vec3(ci + 7.3, fi + 1.7, seed * 41.0)), dmg * 1.25 - 0.1);   // blown-out windows
        c = mix(c, vec3(0.006, 0.005, 0.004), blown);
        emis += vec3(2.4, 0.8, 0.2) * blown * step(0.55, dmg) * step(bHash(vec3(ci, fi + 9.0, seed * 7.0)), 0.45) * bDm.y * flick * (1.0 + uNight);
        if (curtain) bump += (Tw * (wr - 0.5) + vec3(0.0, bHash(vec3(ci, fi, 3.0)) - 0.5, 0.0)) * 0.06 * gm;   // panels not quite flat
      }
      c = mix(c, vec3(0.1, 0.055, 0.028) * (0.8 + 0.4 * step(0.5, fract(u * 6.0))), balc);
      if (flowers > 0.0) {
        vec3 flowerCol = mix(vec3(0.75, 0.04, 0.03), vec3(0.85, 0.15, 0.35), step(0.75, bHash(vec3(floor(u * 5.0), 1.0, seed))));
        c = mix(c, mix(vec3(0.05, 0.15, 0.03), flowerCol, step(0.55, bHash(vec3(floor(u * 9.0), floor(hAG * 11.0), 2.0)))), flowers);
      }
      if (door > 0.0) {   // wood door in a light stone surround
        float surround = clamp(bBox(p, vec2(-0.74, 0.0), vec2(0.74, (alt ? 2.7 : 2.2) + 0.16), aa) * doorCol - door, 0.0, 1.0);
        vec3 doorRGB = mix(vec3(0.09, 0.05, 0.025), vec3(0.2, 0.11, 0.05), seed) * (0.85 + 0.3 * step(0.5, fract(px * 2.2 + 0.5)));
        c = mix(c, vec3(0.55, 0.53, 0.5), surround * step(0.4, seed));
        c = mix(c, doorRGB, door);
      }
      if (hall) {   // halls: vertical cladding ribs, roller doors at ground level
        float rq = u / 0.55, rib = smoothstep(0.3, 0.5, abs(fract(rq) - 0.5)) * (1.0 - smoothstep(0.2, 0.45, fw.x / 0.55));
        c *= 1.0 - 0.11 * rib;
        float roll = bBox(vec2(px, hAG), vec2(-cw * 0.42, -1.0), vec2(cw * 0.42, min(4.4, eaveH - 1.9)), aa)
          * step(bHash(vec3(ci, 5.0, seed * 19.0)), 0.3) * step(14.0, L) * step(2.6, cw);
        c = mix(c, vec3(0.36, 0.38, 0.4) * (0.82 + 0.18 * smoothstep(0.3, 0.5, abs(fract(hAG / 0.22) - 0.5))), roll);
      }
      rough = mix(rough, glassR, gm);
    }
    // reflections in the glass (sky gradient; the env map adds the rest through the low roughness)
    // (near: the panes; far: windows as an average darkening, curtain walls the tinted glass, still mirroring the sky)
    float skyW = ((gm - blown) * (1.0 - balc) * detail + cover * (1.0 - detail) * (1.0 - wood)) * day;
    if (skyW > 0.0) {
      float fres = 0.04 + 0.96 * pow(1.0 - max(dot(-V, wN), 0.0), 5.0);
      emis += bSky(reflect(V, wN)) * (0.06 + 0.5 * fres) * bSkyOcc * skyW * (curtain ? 1.4 : 1.0);
    }
    vec3 far = mix(col, curtain ? tint : vec3(0.03), cover);
    far = mix(far, woodCol, wood);
    far = mix(far, vec3(0.006), cover * dmg);
    col = mix(far, c, detail);
    rough = mix(curtain ? mix(0.9, 0.2, 1.0 - detail) : 0.9, rough, detail);
    // base course (darker render / stone) on houses, town houses, churches; cornice under the eaves of town buildings
    if (style > 0.5 && !tower && !hall && !glazed && !(alt && fi < 0.5)) {
      float pH = farm ? 0.95 : 0.5 + 0.45 * seed;
      float plinth = 1.0 - smoothstep(pH - 0.03 - aa.y, pH + 0.03 + aa.y, hAG);
      col = mix(col, col * vec3(0.6, 0.58, 0.55) + vec3(0.012), plinth);
    }
    if (apt || alt || pw || com || church) {
      float ek = step(5.0, eaveH) * step(eRel, 0.05), big = alt || church ? 1.0 : 0.6;
      float cb = bBand(eRel, -0.6 * big, -0.14, aa.y) * ek, cs = bBand(eRel, -0.85 * big, -0.6 * big, aa.y) * ek;
      col = mix(col, col * 1.1 + vec3(0.015), cb); col *= 1.0 - 0.28 * cs;
      bump.y += (0.6 * cb - 0.6 * cs) * detail;
    }
    col *= mix(1.0, 0.93 + 0.1 * vBN, detailE);   // plaster never weathers evenly
    // ---- ambient occlusion: ground contact, corners, under the eaves
    float ao = mix(0.5, 1.0, smoothstep(-0.8, 2.6, hAG));
    ao *= mix(0.7, 1.0, smoothstep(0.0, 1.1, min(u, L - u)));
    ao *= 1.0 - 0.35 * pitched * smoothstep(-1.8, 0.15, eRel);
    col *= ao;
    // ---- night: a plausible share of lit rooms (per building 10-40 %, floors vary, flats = 2 window columns), warm /
    // neutral / cool-LED tints and a few flickering TVs; offices mostly dark with a few late floors; shops lit
    if (uNight > 0.001) {
      float wl0 = gm * gIn;   // (frames / casement bars stay dark against the lit room)
      if (detail <= 0.0) wl0 = bBox(p, vec2(-hw, wy0), vec2(hw, wy1), aa) * ok;   // (cheap mask for the distant single windows)
      float occ = mix(0.1, 0.4, fract(seed * 7.13 + 0.3));
      float lf = bHash(vec3(fi + 0.5, seed * 13.0, 2.0));
      float pF = occ * (0.35 + 1.3 * lf), pAvg = occ;
      if (glazed || com) { pF = lf > 0.86 ? 0.75 : 0.04 + 0.08 * occ; pAvg = 0.14; }
      if (church) { pF = 0.15; pAvg = 0.15; }
      if (hall) { pF = 0.1; pAvg = 0.1; }
      float fc = (alt || pw || resid || apt) ? floor(ci * 0.5) : ci;
      float lr = bHash(vec3(fc + 0.37, fi + 5.1, seed * 53.0)), th = bHash(vec3(fc, fi * 3.0, seed));
      float lit = step(lr, pF), bright = 1.3 + 1.5 * bHash(vec3(fc, fi, seed + 9.0));
      vec3 lc = th < 0.55 ? vec3(1.0, 0.55, 0.23) : th < 0.82 ? vec3(1.0, 0.7, 0.42) : th < 0.95 ? vec3(0.75, 0.8, 0.95)
        : vec3(0.3, 0.45, 1.0) * (0.6 + 0.4 * sin(uTime * 9.0 + th * 50.0) * sin(uTime * 2.7 + fc));
      if (glazed || com) lc = vec3(0.82, 0.88, 1.0);
      if (shop) { lit = step(lr, 0.85); bright = 2.4; lc = vec3(1.0, 0.78, 0.5); pAvg = max(pAvg, 0.5); }
      float wl = mix(cover * pAvg * 1.6, wl0 * lit * bright, detailE) * (1.0 - blown);
      emis += lc * wl * uNight * 1.25 * pwr;
      emis += vec3(1.0, 0.5, 0.18) * (0.22 + 0.25 * float(mainSt)) * uNight * pwr * exp(-max(hAG + 0.8, 0.0) / 2.0);
      if (church || tower) emis += diffuseColor.rgb * vec3(1.0, 0.8, 0.55) * uNight * pwr * (0.35 + 0.4 * brick) * (1.0 - smoothstep(0.0, 45.0, hAG) * 0.6);   // floodlit
      if (tower) {   // clock face
        vec2 cp = vec2(u - L * 0.5, eRel + 7.0);
        emis += vec3(1.0, 0.85, 0.5) * uNight * pwr * 1.5 * (1.0 - smoothstep(1.1, 1.25, length(cp)));
      }
    }
    if (tower) {   // belfry openings + clock
      float bel = bBox(vec2(u - L * 0.5, eRel), vec2(-L * 0.22, -4.6), vec2(L * 0.22, -1.4), aa);
      float ry = -1.4 - L * 0.22; bel *= 1.0 - smoothstep(L * 0.22 - 0.05, L * 0.22 + 0.05, length(vec2(u - L * 0.5, max(eRel - ry, 0.0))));
      col = mix(col, vec3(0.02), bel * step(5.0, L));
      vec2 cp = vec2(u - L * 0.5, eRel + 7.0);
      float clockF = 1.0 - smoothstep(1.1, 1.2, length(cp));
      col = mix(col, vec3(0.75, 0.75, 0.72), clockF * step(5.0, L));
      col = mix(col, vec3(0.02), (1.0 - smoothstep(1.2, 1.35, length(cp))) * smoothstep(1.1, 1.2, length(cp)) * step(5.0, L));
    }
  } else if (part < 1.5) {
    // ================= roof =================
    float slope = 1.0 - smoothstep(0.93, 0.99, wN.y);
    vec2 te = normalize(vec2(-wN.z, wN.x) + 1e-5);
    float along = dot(vBW.xz, te) / 0.3 + 0.5 * mod(floor(hAG / 0.34), 2.0);
    float aaR = fwidth(hAG / 0.34) * 1.5, aaC = fwidth(along) * 1.5;
    vec2 sq = vec2(dot(vBW.xz, te) / 3.6, (eRel - 1.0) / 2.6);
    vec2 saa = fwidth(sq) * vec2(2.9, 2.1) + 0.005;
    float pCov = 0.0, pFine = 0.0;
#ifdef B_PHOTO
    if (uPhotoRoof > 0.0) {
      vec4 ph = bPhoto(vBW.xz, bDx, bDy, pFine);
      if (ph.a > 0.0) {
        // the photo carries its own (midday) sunlight: scaled down to an albedo for the PBR light loop, capped; a part
        // of the building's material colour stays (keeps the clay / slate families readable and hides photo seams)
        vec3 pc = min(ph.rgb / ph.a * 0.66, vec3(0.5));
        pCov = ph.a * uPhotoRoof;
        col = mix(col, mix(pc, col * (0.35 + 1.3 * dot(pc, vec3(0.3, 0.59, 0.11)) / max(dot(col, vec3(0.3, 0.59, 0.11)), 0.02)), 0.22), pCov);
      }
    }
#endif
    float proc = 1.0 - pCov * pFine;   // procedural skylights only where no sharp photo shows the real ones
    if (detail > 0.0) {   // (tile courses, gravel, skylights: near only)
      float tile = mix(0.72, 1.0, smoothstep(0.0, 0.22 + aaR, fract(hAG / 0.34)));
      tile *= mix(0.86, 1.0, smoothstep(0.0, 0.12 + aaC, fract(along)));
      float var = mix(0.95, 1.05, bHash(floor(vBW * 0.08) + 7.0));
      col *= mix(1.0, tile * var * (0.9 + 0.2 * bHash(vec3(floor(along), floor(hAG / 0.34), seed * 3.0))), slope * detail);
      col *= mix(1.0, 0.94 + 0.12 * bHash(floor(vBW * 0.5)), (1.0 - slope) * detail);   // gravel / membranes on flat roofs
      // roof windows (skylights in a loose 3.6 m x 2.6 m-rise grid, ~1 in 4 cells, from 1 m above the eave up to 8 m): almost
      // every lived-in pitched roof has them; glass = dark + glossy (the env map supplies the sky), a few lit at night
      vec2 sc = floor(sq);
      float sr = bHash(vec3(sc, seed * 37.0 + 5.0));
      if (slope > 0.5 && eRel > 0.6 && sr < 0.26 * step(0.5, proc) && sc.y > -0.5 && sc.y < 2.5) {
        vec2 sp = (fract(sq) - 0.5) * vec2(3.6, 2.6);
        float sg = bBox(sp, vec2(-0.5, -0.38), vec2(0.5, 0.38), saa) * detail;
        float sf = clamp(bBox(sp, vec2(-0.6, -0.47), vec2(0.6, 0.47), saa) * detail - sg, 0.0, 1.0);
        col = mix(col, vec3(0.16, 0.16, 0.17), sf);
        col = mix(col, vec3(0.012, 0.014, 0.018), sg);
        rough = mix(rough, 0.1, sg);
        emis += vec3(1.0, 0.62, 0.3) * sg * uNight * pwr * 1.8 * step(sr, 0.08);
      }
    }
    col *= mix(1.0, 0.84 + 0.26 * vBN, detailE * (1.0 - 0.7 * pCov));
    col *= 1.0 - 0.1 * slope * detailE * (1.0 - smoothstep(0.0, 1.6, eRel));   // grime along the gutters
    rough = mix(0.88, 0.9, slope);   // matte clay / slate (0.75 gave every pitched roof a sky-blue sheen: salmon-pink tiles)
    col *= 1.0 - 0.18 * (1.0 - smoothstep(0.0, 0.35, abs(eRel))) * slope;   // ridge / eave lines
    if (dmg > 0.35) {   // missing tiles (battens showing) and a few holes on the roofs nearest the impact
      float hn = bNoise(vBW * 0.45 + seed * 17.0);
      float bare = step(1.0 - (dmg - 0.35) * 0.9, hn + 0.1);
      float hole = step(1.0 - (dmg - 0.5) * 1.1, hn) * step(0.5, dmg);
      col = mix(col, vec3(0.2, 0.12, 0.06) * (0.6 + 0.4 * step(0.5, fract(hAG / 0.34))), bare);
      col = mix(col, vec3(0.006), hole);
      emis += vec3(2.2, 0.7, 0.16) * hole * bDm.y * flick * step(0.75, bHash(floor(vBW * 0.25))) * (1.0 + uNight);
    }
  } else {
    // ================= soffit =================
    col *= 0.55; rough = 0.95;
  }
  if (dmg > 0.0) {   // soot: streaky, falls off with distance from the impact
    float sn = bNoise(vBW * vec3(0.35, 0.12, 0.35) + seed * 5.0);
    float soot = clamp(dmg * 1.35 - 0.45 * sn, 0.0, 1.0) * 0.85;
    col = mix(col, col * vec3(0.1, 0.09, 0.085) + vec3(0.01, 0.009, 0.008), soot);
    rough = mix(rough, 1.0, soot);
  }
  diffuseColor.rgb = col;
  roughnessFactor = rough;
  // reliefs: tilt the shading normal - only on walls facing the sun: there the light loop runs the shadow lookup anyway; on
  // the others a tilted pixel would pull its whole SIMD group into the shadow-map PCF (shadows.js skips faces turned away)
  if (dot(bump, bump) > 1e-6) {
#ifdef B_ATMOS
    bump *= step(0.0, dot(wN, atmSun));
#else
    bump = vec3(0.0);
#endif
    normal = normalize((viewMatrix * vec4(normalize(wN + bump * detail), 0.0)).xyz);
  }
#ifdef B_ATMOS
  emis += col * atmBlastLight(vBW, vec3(0.0));   // FAEB flash (blast.js, shared uniform: no scene light added)
#endif
  totalEmissiveRadiance += emis;
}
`;

function makeMaterial(sink = false) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 });
  m.shadowSide = THREE.BackSide;   // closed volumes: avoids shadow acne on lit facades/roofs
  if (ctx.vdepthOn?.('bld')) m.defines = { ...m.defines, TJ_VDEPTH: '' };   // per-vertex log depth (main.js): early-Z for the facades behind facades
  const atm = typeof SKY.ATMOS_GLSL === 'string' && SKY.ATMOS_GLSL.includes('atmSky') ? SKY.ATMOS_GLSL : null;
  m.onBeforeCompile = sh => {
    sh.uniforms.uNight = uniforms.uNight; sh.uniforms.uTime = uniforms.uTime; sh.uniforms.uSinkR = uniforms.uSinkR;
    const PS = PHOTO_ROOFS && ctx.photostream?.uniforms;   // photo roofs: the streamed orthophoto rings (photostream.js)
    if (PS) { for (const k in PS) if (/^ps(Tex|Xf|Win)\d$|^psGain$|^psMask$/.test(k)) sh.uniforms[k] = PS[k];
      sh.uniforms.uPhotoRoof = uniforms.uPhotoRoof; sh.fragmentShader = '#define B_PHOTO\n' + sh.fragmentShader; }
    sh.uniforms.uDmg = uniforms.uDmg; sh.uniforms.uDmgN = uniforms.uDmgN; sh.uniforms.uDmgNow = uniforms.uDmgNow;
    if (sink) sh.vertexShader = '#define B_SINK\n' + sh.vertexShader;
    if (SKY.ATM_UNIFORMS && atm && !sh.fragmentShader.includes('#define ATM_U')) {   // live time-of-day atmosphere uniforms
      Object.assign(sh.uniforms, SKY.ATM_UNIFORMS); sh.fragmentShader = '#define ATM_U\n' + sh.fragmentShader;
    }
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + SHADER_VERT_PARS)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = normalize(bN.xyz);\nvec4 bCode = vec4(mod(bN.w, 64.0), bSty.x, bCol.w * 255.0, bSty.y); if (mod(bN.w, 4.0) > 2.5) { bCode.x = n3 > 0.5 ? 1.0 : 0.0; bCode.y = 0.0; }'.replace('n3', 'bN.y / 127.0'))
      .replace('#include <color_vertex>', 'vColor = bCol.rgb;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + SINK_VERT)
      .replace('#include <project_vertex>', '#include <project_vertex>\nvBA = bAttr; vBC = bCode; vBW = (modelMatrix * vec4(transformed, 1.0)).xyz;' + NOISE_VERT);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + (atm ? '#define B_ATMOS\n' + atm : '') + SHADER_FRAG_PARS)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\nfloat bSkyOcc = 1.0;\n' + SHADER_FRAG_MAIN)
      .replace('#include <aomap_fragment>', '#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= bSkyOcc; reflectedLight.indirectSpecular *= bSkyOcc;');
  };
  m.customProgramCacheKey = () => 'tirol-buildings-v7' + (sink ? 's' : '') + (PHOTO_ROOFS && ctx.photostream?.uniforms ? 'p' : '');
  m.userData.atmWrapped = true;   // we inject the atmosphere uniforms ourselves
  return m;
}

// ---------------------------------------------------------------- spatial index for other modules
function buildIndex(list) { const it = buildIndexJob(list); let r; while (!(r = it.next()).done); return r.value; }
function* buildIndexJob(list) {
  const G = 100, grid = new Map();
  for (let i = 0; i < list.length; i++) {
    if ((i & 255) === 255 && sliceOver()) yield;
    const b = list[i];
    for (let gx = Math.floor(b.x0 / G); gx <= Math.floor(b.x1 / G); gx++) for (let gz = Math.floor(b.z0 / G); gz <= Math.floor(b.z1 / G); gz++) {
      const k = gx * 100003 + gz; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(i);
    }
  }
  const query = (x, z, r = 0) => {
    const out = new Set();
    for (let gx = Math.floor((x - r) / G); gx <= Math.floor((x + r) / G); gx++) for (let gz = Math.floor((z - r) / G); gz <= Math.floor((z + r) / G); gz++) {
      const a = grid.get(gx * 100003 + gz); if (!a) continue;
      for (const i of a) { const b = list[i]; if (x + r >= b.x0 && x - r <= b.x1 && z + r >= b.z0 && z - r <= b.z1) out.add(b); }
    }
    return [...out];
  };
  // world y of the roof top of the building containing (x, z), or -Infinity
  const topAt = (x, z) => {
    let m = -Infinity;
    for (const i of grid.get(Math.floor(x / G) * 100003 + Math.floor(z / G)) || []) {
      const b = list[i];
      if (x < b.x0 || x > b.x1 || z < b.z0 || z > b.z1 || b.top <= m) continue;
      if (inFoot(b, x, z)) m = Math.max(m, topOf(b, x, z));
    }
    return m;
  };
  return { list, grid, cellSize: G, query, topAt };
}

// ---------------------------------------------------------------- mesh from the geometry writer (P/NR/CL/AT/CD/IX, origin OX/OZ)
// The CPU copies of the attributes are dropped once uploaded (perf.preupload uploads a cell ahead of its visibility range);
// nothing reads building geometry back (collisions / queries use the footprints).
const freeOnUpload = function () { this.array = null; };
// Runs inside the REG job (generator): the attribute copies (up to ~300 k vertices = ~10 MB) are made in slices with a
// yield between them, so they share the per-frame REG budget instead of stalling one frame. The writer arrays stay
// untouched meanwhile (one job at a time). bb = [x0, z0, x1, z1, y0, y1] of the cell's buildings (world): the bounding
// sphere comes from it instead of a pass over all vertices.
const COPY_SLICE = 1 << 18;   // elements per copy slice (~1 MB of positions)
function* copyOut(src, n, Ctor) {
  const out = new Ctor(n);
  for (let a = 0; a < n; a += COPY_SLICE) { out.set(src.subarray(a, Math.min(n, a + COPY_SLICE)), a); if (a + COPY_SLICE < n) yield; }
  return out;
}
function* writerMesh(variant, cell, at) {
  const n = nv, m = ni, g = new THREE.BufferGeometry(), C = cell.cl, B = C.box;
  const attr = (a, norm) => new THREE.BufferAttribute(a, 4, norm);
  g.setAttribute('position', attr(yield* copyOut(P, 4 * n, Int16Array), false)); yield;
  g.setAttribute('bN', attr(yield* copyOut(NR, 4 * n, Int8Array), false));
  g.setAttribute('bCol', attr(yield* copyOut(CL, 4 * n, Uint8Array), true)); yield;
  g.setAttribute('bAttr', attr(yield* copyOut(AT, 4 * n, Int16Array), false)); yield;
  g.setAttribute('bSty', attr(yield* copyOut(ST4, 4 * n, Uint8Array), false)); yield;
  g.setIndex(new THREE.BufferAttribute(yield* copyOut(IX, m, n < 65536 ? Uint16Array : Uint32Array), 1));
  let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
  for (let o = 0; o < B.length; o += 6) if (B[o] < 1e8) { x0 = Math.min(x0, B[o]); y0 = Math.min(y0, B[o + 1]); z0 = Math.min(z0, B[o + 2]); x1 = Math.max(x1, B[o + 3]); y1 = Math.max(y1, B[o + 4]); z1 = Math.max(z1, B[o + 5]); }
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(((x0 + x1) / 2 - OX) / QS, ((y0 + y1) / 2 - OY) / QS, ((z0 + z1) / 2 - OZ) / QS), Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 / QS);
  for (const k in g.attributes) g.attributes[k].onUpload(freeOnUpload);
  g.index.onUpload(freeOnUpload);
  const mesh = clusterMesh(new THREE.Mesh(g, MAT[variant] || MAT.far));
  mesh.position.set(OX, OY, OZ); mesh.scale.setScalar(QS);
  mesh.castShadow = mesh.receiveShadow = true;
  Object.assign(mesh.userData, { variant, cell, half: cell.half ?? RTILE / 4, big: n >= 65536, tris: m / 3, cl: { n: C.n, box: B, y: C.y, at, lo: 0, hi: 1e9 } });
  mesh.visible = false;   // update() decides
  return mesh;
}
// clusters of a cell (K x K squares of ~300 m, shared by its variants): bounds of their buildings, LOD reference height
function clustersOf(c) {
  if (c.cl) return c.cl;
  const w = c.x1 - c.x0, K = Math.max(1, Math.round(w / 300)), n = K * K, box = new Float32Array(6 * n).map((_, i) => i % 6 < 3 ? 1e9 : -1e9), y = new Float32Array(n), s = K / w;
  const of = b => Math.min(K - 1, Math.max(0, Math.floor((b.cz - c.z0) * s))) * K + Math.min(K - 1, Math.max(0, Math.floor((b.cx - c.x0) * s)));
  for (const l of [c.big, c.small]) for (const b of l) {
    const o = 6 * of(b);
    if (b.x0 - 2 < box[o]) box[o] = b.x0 - 2; if (b.base - 1 < box[o + 1]) box[o + 1] = b.base - 1; if (b.z0 - 2 < box[o + 2]) box[o + 2] = b.z0 - 2;
    if (b.x1 + 2 > box[o + 3]) box[o + 3] = b.x1 + 2; if (b.top + 3 > box[o + 4]) box[o + 4] = b.top + 3; if (b.z1 + 2 > box[o + 5]) box[o + 5] = b.z1 + 2;
  }
  for (let i = 0; i < n; i++) y[i] = box[6 * i + 1] < 1e8 ? box[6 * i + 1] : 0;
  return c.cl = { K, n, box, y, of };
}
function addMesh(mesh) {
  ctx.scene.add(mesh); meshes.push(mesh);
  ctx.perf?.preupload?.(mesh);   // built just ahead of its range: to the GPU now (budgeted), then the CPU copy goes
}

// ---------------------------------------------------------------- Bavarian rows (north of the core map): streamed per z12 tile
// data/bld/TX_TY.bin (tools/encode_buildings.py --region; index data/bld/index.json): a tile's footprints are fetched,
// decoded and prepared (time-sliced) when the camera (or the look-ahead point, world.stream.ahead) comes within the far-LOD
// range + 2.5 km; each tile = 2 x 2 cells (~3.3 km) whose geometry variants (far boxes / near / small) are built only inside
// their own visibility range (+ margin) and disposed again past it (+ hysteresis); tiles out of range drop their records.
// Work runs in update() with a per-frame budget (one job at a time: the geometry writer is shared with the core build,
// which finishes first). Queries: ctx.buildings.query / topAt include loaded region tiles; regionTopAt / regionHit are used by
// environment.js for collisions north of world.CORE_Z0.
const REG = { tiles: new Map(), list: [], job: null, phase: '', scanT: 0, budget: 2.2, stats: { loaded: 0, dropped: 0, cells: 0, cellsDropped: 0, resident: 0, tris: 0, furnTris: 0, ms: 0, stepMax: 0, stepKind: '' } };   // stats.tris = resident building triangles (core + Bavaria) without the roof furniture (furnTris)
let RW = null, RTILE = 0;
function regionInit(world) {
  RW = world; RTILE = world.WM / world.NCX;
  loadStreets(world.CORE_Z0 + 200);
  fetch('data/bld/materials.json').then(r => r.ok ? r.json() : null).then(j => { if (j?.tiles) MATS = j.tiles; }).catch(() => {});
  fetch('data/bld/index.json').then(r => r.ok ? r.json() : null).then(j => {
    if (!j) return;
    for (const [k, n] of Object.entries(j.tiles)) {
      const [tx, ty] = k.split('_').map(Number), i = tx - world.bounds.tx0, jj = ty - world.bounds.ty0;
      const x0 = world.X0 + i * RTILE, z0 = world.Z0 + jj * RTILE;
      const t = { key: k, tx, ty, n, idx: i + jj * world.NCX, x0, z0, x1: x0 + RTILE, z1: z0 + RTILE, state: 0, list: null, index: null, cells: null, d: 1e9 };
      REG.tiles.set(k, t); REG.list.push(t);
    }
  }).catch(e => console.warn('buildings region index', e));
}
// facade materials of a prepared tile: OSM building:material sample points (data/bld/materials.json, tools/build_materials.py)
// and the explicit LANDMARKS; restyles the buildings whose footprint contains a point (before the cells are built)
let MATS = null;
function applyMaterials(t) {
  const P = MATS?.[t.key];
  if (P) for (let i = 0; i < P.length; i += 3) for (const b of t.index.query(P[i], P[i + 1], 0)) if (inFoot(b, P[i], P[i + 1])) setMaterial(b, P[i + 2]);
  for (const L of LANDMARKS) {
    const p = L.w ||= RW.ll2world(L.ll[0], L.ll[1]);
    if (p.x < t.x0 - L.r || p.x > t.x1 + L.r || p.z < t.z0 - L.r || p.z > t.z1 + L.r) continue;
    for (const b of t.index.query(p.x, p.z, L.r)) {
      if (L.type !== undefined && b.type !== L.type) continue;
      if (Math.hypot(b.cx - p.x, b.cz - p.z) > L.r && !inFoot(b, p.x, p.z)) continue;
      setMaterial(b, L.mat, L.col, L.dome);
      if (L.style !== undefined) b.style = L.style;
    }
  }
}
// material code (1 brick, 2 glass, 3 concrete, 4 stone, 5 metal, 0 plaster) -> style / wall colour (b.style bit 64 = brick)
function setMaterial(b, m, col, dome) {
  if (dome) { b.domeY = dome[0]; b.domeCol = dome[1].map(v => Math.round(s2l(v) * 255)); }   // LoD2 roof parts above domeY
  if (b.flags & 8 || b.type === 5) return;
  const r = hash(b.id * 13 + 5), st = b.style & 63;
  let w = null;
  if (m === 1) { w = BRICK[Math.floor(r * BRICK.length)]; b.style = st | 64; }
  else if (m === 2) { if (b.type !== 4) { b.style = 13; w = CURTAIN[Math.floor(r * CURTAIN.length)]; } }
  else if (m === 3) { w = MAT_CONCRETE[Math.floor(r * 3)]; if (st === 10) b.style = 11; }
  else if (m === 4) { w = MAT_STONE[Math.floor(r * 3)]; b.style = st; }
  else if (m === 5) { if (b.type !== 4 && st !== 8) b.style = 12; w = OFFICE[3 + Math.floor(r * 3)]; }
  else if (m === 0) b.style = st;
  if (col) w = col;
  if (!w) return;
  b.wallCol = w.map(v => Math.round(s2l(v) * 255));
  cityWall(b.wallCol, r);
}
const rectDist = (o, x, z) => Math.hypot(Math.max(o.x0 - x, 0, x - o.x1), Math.max(o.z0 - z, 0, z - o.z1));
function tileAt(x, z) {
  if (!RW || z >= RW.CORE_Z0) return null;
  const i = Math.floor((x - RW.X0) / RTILE), j = Math.floor((z - RW.Z0) / RTILE);
  const t = REG.tiles.get(`${RW.bounds.tx0 + i}_${RW.bounds.ty0 + j}`);
  return t && t.state === 3 ? t : null;
}
// region query helpers (buildings straddle tile borders by a few metres: look at the neighbours too when close)
function regionTiles(x, z, r) {
  const out = [];
  for (const t of REG.list) if (t.state === 3 && x + r + 60 >= t.x0 && x - r - 60 <= t.x1 && z + r + 60 >= t.z0 && z - r - 60 <= t.z1) out.push(t);
  return out;
}
function regionTopAt(x, z) { let m = -Infinity; for (const t of regionTiles(x, z, 0)) m = Math.max(m, t.index.topAt(x, z)); return m; }
function regionHit(x, y, z, pad = 0) {
  for (const t of regionTiles(x, z, pad)) for (const b of t.index.query(x, z, pad)) {
    if (y > b.top + pad || y < b.base - 30) continue;
    if (inFoot(b, x, z) ? y <= topOf(b, x, z) + pad : (pad > 0 && !b.holes && x >= b.x0 - pad && x <= b.x1 + pad && z >= b.z0 - pad && z <= b.z1 + pad)) return true;
  }
  return false;
}
function withRegion(core) {
  return Object.assign(core, {
    coreQuery: core.query, coreTopAt: core.topAt,
    query(x, z, r = 0) { const a = core.coreQuery(x, z, r); if (z - r < RW.CORE_Z0) for (const t of regionTiles(x, z, r)) a.push(...t.index.query(x, z, r)); return a; },
    topAt(x, z) { return z < RW.CORE_Z0 ? Math.max(core.coreTopAt(x, z), regionTopAt(x, z)) : core.coreTopAt(x, z); },
    regionTopAt, regionHit, region: REG,
  });
}
// decode a tile file -> raw records (same fields as decode(), plus `holes` = inner rings (courtyards) and, for LoD2
// buildings (flags & 128), `rv` = roof vertices (x, z relative to (rox, roz), y above the ground) + `rp` = roof polygons
// as one flat Uint16Array [npoly, per polygon: nrings, per ring: k, k vertex indices, k wall codes]; `gasl` = LoD2 ground
// height a.s.l.). A generator: decoding a dense Munich tile (~45 k buildings) runs inside the time-sliced tile job.
// TJB3 (current, inside a gzip: inflated by inflateTile before the job) = varints + coordinate differences; TJB2 / TJB1 =
// the older fixed-width layouts (format: tools/encode_buildings.py).
function* decodeTile(t, buf) {
  const dv = new DataView(buf), ver = dv.getUint8(3), n = dv.getUint32(4, true), ox = dv.getFloat32(8, true), oz = dv.getFloat32(12, true);
  if (ver === 0x33) return yield* decodeTile3(t, new Uint8Array(buf), n, ox, oz);
  const v2 = ver === 0x32, out = [];
  let o = 16, tY = performance.now();
  const ring = np => {
    const p = new Float64Array(2 * np);
    for (let i = 0; i < np; i++, o += 4) { p[2 * i] = ox + dv.getInt16(o, true) / 4; p[2 * i + 1] = oz + dv.getInt16(o + 2, true) / 4; }
    return p;
  };
  for (let k = 0; k < n; k++) {
    let np, type, h, eave, roof, flags, levels, nh = 0;
    if (v2) {   // TJB2: u16 npts + u8 nholes
      np = dv.getUint16(o, true); type = dv.getUint8(o + 2); h = dv.getUint16(o + 3, true) / 10; eave = dv.getUint16(o + 5, true) / 10;
      roof = dv.getUint8(o + 7); flags = dv.getUint8(o + 8); levels = dv.getUint8(o + 9); nh = dv.getUint8(o + 10); o += 11;
    } else {
      np = dv.getUint8(o); type = dv.getUint8(o + 1); h = dv.getUint16(o + 2, true) / 10; eave = dv.getUint16(o + 4, true) / 10;
      roof = dv.getUint8(o + 6); flags = dv.getUint8(o + 7); levels = dv.getUint8(o + 8); o += 10;
    }
    let rc = null, wc = null;
    if (flags & 2) { rc = [dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2)]; o += 3; }
    if (flags & 4) { wc = [dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2)]; o += 3; }
    const pts = ring(np);
    let holes = null, rv = null, rp = null;
    for (let i = 0; i < nh; i++) { const m = dv.getUint16(o, true); o += 2; (holes ||= []).push(ring(m)); }
    let gasl;
    if (flags & 128) {   // LoD2: ground height (m a.s.l.), roof surfaces (+ per edge wall codes)
      gasl = dv.getInt32(o, true) / 100;
      const nv = dv.getUint16(o + 4, true), wide = nv > 256; o += 6;
      if (nv) {
        rv = new Float32Array(3 * nv);
        for (let i = 0; i < nv; i++, o += 6) { rv[3 * i] = dv.getInt16(o, true) / 4; rv[3 * i + 1] = dv.getInt16(o + 2, true) / 4; rv[3 * i + 2] = dv.getUint16(o + 4, true) / 100; }
        const npoly = dv.getUint16(o, true); o += 2;
        _rpL.length = 0; _rpL.push(npoly);
        for (let p = 0; p < npoly; p++) {
          const nr = dv.getUint8(o++); _rpL.push(nr);
          for (let r = 0; r < nr; r++) {
            const kk = dv.getUint8(o++); _rpL.push(kk);
            for (let i = 0; i < kk; i++) { _rpL.push(wide ? dv.getUint16(o, true) : dv.getUint8(o)); o += wide ? 2 : 1; }
            for (let i = 0; i < kk; i++) _rpL.push((dv.getUint8(o + (i >> 2)) >> (2 * (i & 3))) & 3);
            o += (kk + 3) >> 2;
          }
        }
        rp = Uint16Array.from(_rpL);
      }
    }
    out.push({ pts, holes, rv, rp, gasl, rox: ox, roz: oz, type, h, eave, roof, flags, levels, rc, wc, id: 3e6 + t.idx * 1e5 + k });
    if ((k & 31) === 31 && performance.now() - tY > SLICE_STEP) { yield; tY = performance.now(); }
  }
  return out;
}
// TJB3: vu = unsigned LEB128 varint, vs = zigzag varint; x / z in 0.25 m units as differences to the record's previous point
function* decodeTile3(t, u, n, ox, oz) {
  const out = [];
  let o = 16, px = 0, pz = 0, tY = performance.now();
  const vu = () => { let v = 0, s = 0, c; do { c = u[o++]; v |= (c & 127) << s; s += 7; } while (c & 128); return v >>> 0; };
  const vs = () => { const v = vu(); return (v >>> 1) ^ -(v & 1); };
  const ring = np => {
    const p = new Float64Array(2 * np);
    for (let i = 0; i < np; i++) { px += vs(); pz += vs(); p[2 * i] = ox + px / 4; p[2 * i + 1] = oz + pz / 4; }
    return p;
  };
  for (let k = 0; k < n; k++) {
    const np = vu(), type = u[o++], hd = vu(), h = hd / 10, eave = (hd - vs()) / 10, roof = u[o++], flags = u[o++], levels = vu(), nh = vu();
    let rc = null, wc = null;
    if (flags & 2) { rc = [u[o], u[o + 1], u[o + 2]]; o += 3; }
    if (flags & 4) { wc = [u[o], u[o + 1], u[o + 2]]; o += 3; }
    px = pz = 0;
    const pts = ring(np);
    let holes = null, rv = null, rp = null, gasl;
    for (let i = 0; i < nh; i++) (holes ||= []).push(ring(vu()));
    if (flags & 128) {
      gasl = (vs() + 50000) / 100;
      const nv = vu();
      if (nv) {
        rv = new Float32Array(3 * nv); let py = 0;
        for (let i = 0; i < nv; i++) { px += vs(); pz += vs(); py += vs(); rv[3 * i] = px / 4; rv[3 * i + 1] = pz / 4; rv[3 * i + 2] = py / 100; }
        const npoly = vu(); let pi = 0;
        _rpL.length = 0; _rpL.push(npoly);
        for (let p = 0; p < npoly; p++) {
          const nr = vu(); _rpL.push(nr);
          for (let r = 0; r < nr; r++) {
            const kk = vu(); _rpL.push(kk);
            for (let i = 0; i < kk; i++) { pi += vs(); _rpL.push(pi); }
            for (let i = 0; i < kk; i++) _rpL.push((u[o + (i >> 2)] >> (2 * (i & 3))) & 3);
            o += (kk + 3) >> 2;
          }
        }
        rp = Uint16Array.from(_rpL);
      }
    }
    out.push({ pts, holes, rv, rp, gasl, rox: ox, roz: oz, type, h, eave, roof, flags, levels, rc, wc, id: 3e6 + t.idx * 1e5 + k });
    if ((k & 31) === 31 && performance.now() - tY > SLICE_STEP) { yield; tY = performance.now(); }
  }
  return out;
}
// tiles are stored gzip-compressed (magic 1f 8b): inflated with DecompressionStream; an uncompressed file (or one the server
// already inflated via Content-Encoding) is used as it is
async function inflateTile(buf) {
  const u = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (u[0] !== 0x1f || u[1] !== 0x8b) return buf;
  if (typeof DecompressionStream === 'undefined') throw new Error('gzip tile but no DecompressionStream in this browser');
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}
const _rpL = [];
// one step of a time-sliced loop: true when the current slice is used up (the caller yields)
const SLICE_STEP = 0.5;   // ms of work between yields inside the REG job (the job's loop stops after REG.budget ms)
let _tS = 0;
const sliceStart = () => { _tS = performance.now(); };
const sliceOver = () => { if (performance.now() - _tS < SLICE_STEP) return false; _tS = performance.now(); return true; };
// LoD2 tiles (Munich): the near / mid / furniture variants live in finer cells (FINE x FINE per tile, ~1.1 km) than the far
// boxes / small buildings (2 x 2 per tile): the full LoD2 detail is resident only within L2_NEAR of the camera.
const FINE = +(new URLSearchParams(globalThis.location?.search || '').get('l2fine')) || 6, L2_MIN = 200;   // (?l2fine=n: tuning)   // (a tile with >= L2_MIN LoD2 buildings is a LoD2 tile)
function* prepareTileJob(t, buf) {
  REG.phase = 'decode'; const raw = yield* decodeTile(t, buf), list = [];
  REG.phase = 'prepare';
  sliceStart();
  for (let i = 0; i < raw.length; i++) { if (prepare(raw[i], RW)) list.push(raw[i]); if ((i & 3) === 3 && sliceOver()) yield; }
  REG.phase = 'ground'; yield* lod2Ground(list);
  REG.phase = 'towers';
  list.push(...synthTowers(list, RW)); yield;
  REG.phase = 'style';
  for (let i = 0; i < list.length; i += 128) { const part = list.slice(i, i + 128); styleAll(part, true); if (sliceOver()) yield; roofColours(part, true); if (sliceOver()) yield; }   // (dense Munich tiles: ~45 k records)
  REG.phase = 'index'; t.list = list; t.index = yield* buildIndexJob(list);
  REG.phase = 'materials'; applyMaterials(t);
  REG.phase = 'cells';
  // 2 x 2 cells, LoD2 tiles FINE x FINE (smaller cells: the full LoD2 detail is resident / drawn only close to the camera)
  const nl2 = list.reduce((s, b) => s + (b.gasl !== undefined ? 1 : 0), 0);
  t.fine = nl2 >= L2_MIN;
  const K = t.fine ? FINE : 2, h = RTILE / K, cells = [];
  for (let b = 0; b < K; b++) for (let a = 0; a < K; a++) {
    const x0 = t.x0 + a * h, z0 = t.z0 + b * h;
    cells.push({ x0, z0, x1: x0 + h, z1: z0 + h, cx: x0 + h / 2, cz: z0 + h / 2, half: h / 2, big: [], small: [], d: 1e9,
      mesh: { near: null, mid: null, small: null, far: null }, vars: t.fine ? FINE_VARS : VARS, fine: t.fine });
  }
  for (let i = 0; i < list.length; i++) {
    const bd = list[i], c = cells[Math.min(K - 1, Math.max(0, Math.floor((bd.cz - t.z0) / h))) * K + Math.min(K - 1, Math.max(0, Math.floor((bd.cx - t.x0) / h)))];
    (bd.area < SMALL_AREA && bd.h < 13 && bd.type !== 4 ? c.small : c.big).push(bd);
    if ((i & 255) === 255 && sliceOver()) yield;
  }
  t.cells = cells;
  t.state = 3; REG.stats.loaded++;
}
// variants: near = every building of the cell in full detail (LoD2 surfaces, overhangs, balconies, chimneys), far = the big
// ones as shells (simplified footprint, real roof shape, no overhang), small = the small ones as shells (they sink into the
// ground with distance), mid (LoD2 tiles) = the big ones with simplified LoD2 roofs. Which one a cluster shows is decided per
// cluster when drawing (buildings_look.js)
function* cellJob(t, c, variant) {
  const near = variant === 'near', simple = !near, C = clustersOf(c);
  const bs = near ? c.big.concat(c.small) : (variant === 'small' ? c.small : c.big).slice();
  const at = new Int32Array(C.n * SEC.N + 1);
  nv = ni = 0; OX = c.cx; OZ = c.cz; cur = { ov: 0 };
  const index = t.core ? ctx.buildings.core : t.index;
  let y0 = 1e9, y1 = -1e9; for (const b of bs) { b._k = C.of(b); if (b.base < y0) y0 = b.base; if (b.top > y1) y1 = b.top; }
  bs.sort((p, q) => p._k - q._k);
  OY = (y0 + y1) / 2;
  sliceStart();
  for (let i = 0, k = 0, i0 = 0; k < C.n; k++) {
    i0 = ni;
    for (; i < bs.length && bs[i]._k === k; i++) {
      const b = bs[i]; cur.style = b.style; cur.seed = b.seed; cur.fh = b.fh; cur.ov = 0; RISE = 0;
      NB = b.gasl !== undefined && variant !== 'far' ? null : index;
      if (b.rv && variant !== 'far') emitLod2(b, simple); else emitBuilding(b, simple);
      if (near && !NO_FURNITURE) emitFurniture(b);
      if (sliceOver()) { yield; sliceStart(); }   // (LoD2 landmarks: hundreds of roof polygons)
    }
    sortCluster(i0, at, k * SEC.N);
  }
  at[C.n * SEC.N] = ni; NB = null;
  if (!ni || t.state !== 3) { c.mesh[variant] = 'empty'; return; }
  const mesh = yield* writerMesh(variant, c, at);
  if (t.state !== 3) return;   // (tile dropped meanwhile)
  addMesh(mesh); c.mesh[variant] = mesh;
  REG.stats.cells++; REG.stats.resident++; REG.stats.tris += mesh.userData.tris;
}
function dropCellMesh(c, v) {
  const m = c.mesh[v]; c.mesh[v] = null;
  if (!m || m === 'empty') return;
  ctx.scene.remove(m); const i = meshes.indexOf(m); if (i >= 0) meshes.splice(i, 1);
  REG.stats.tris -= m.userData.tris;
  m.geometry.dispose(); REG.stats.cellsDropped++; REG.stats.resident--;
}
function dropTile(t) {
  if (t.cells) for (const c of t.cells) for (const v of c.vars || VARS) dropCellMesh(c, v);
  t.cells = null; t.list = null; t.index = null; t.state = 0; REG.stats.dropped++;
  if (REG.job?.t === t) REG.job = null;
}
const VARS = ['far', 'near', 'small'], FINE_VARS = ['far', 'near', 'mid', 'small'];
// LoD2 tiles: full detail (+ roof furniture) within L2_NEAR, simplified LoD2 roofs (mid) out to L2_MID, boxes beyond
const L2_NEAR = { low: 300, medium: 450, high: 800 }, L2_MID = { low: 1000, medium: 1600, high: 2500 };
const L2R = { r1: 450, r2: 1600, far: 0 }, NEAR_R = { low: 500, medium: 850, high: 1700 };
// debug / tuning: ?l2near=m&l2mid=m&l2far=m override the LoD2 ranges (l2far caps the far boxes of LoD2 tiles)
const L2Q = (() => { const u = new URLSearchParams(globalThis.location?.search || ''), f = k => { const v = +u.get(k); return v > 0 ? v : 0; }; return { near: f('l2near'), mid: f('l2mid'), far: f('l2far') }; })();
const NQ = +new URLSearchParams(globalThis.location?.search || '').get('bldnear') || 0;   // ?bldnear=m: near range (tuning)
const L2_FAR = { low: 4000, medium: 5000, high: 8000 };
const REGION_FAR = { low: 4500, medium: 6000, high: 9000 };
const BUDGET_TRIS = { low: 1.5e6, medium: 3.5e6, high: 6e6, ultra: 9e6 };
function regionUpdate(dt, farR, nearR, sinkR) {
  if (!RW || (!REG.list.length && !REG.core)) return;
  const cam = ctx.camera.position, ah = RW.stream?.ahead || cam;
  // Bavarian tiles (Munich: 30-40 k buildings per tile): far range capped (REGION_FAR) and a triangle budget for all built
  // building geometry (BUDGET_TRIS by quality): over it, far cells beyond 4 km are neither built nor kept
  const q = ctx.quality?.name || ctx.quality?.level || 'medium', budget = BUDGET_TRIS[q] || BUDGET_TRIS.medium, over = REG.stats.tris > budget * 0.85, overDrop = REG.stats.tris > budget;   // (hysteresis)
  const Rc = { far: farR, near: nearR, small: sinkR }, Rr = { far: Math.min(farR, REGION_FAR[q] || 6000), near: nearR, small: sinkR };
  if ((REG.scanT -= dt) <= 0 && !REG.job) {
    REG.scanT = 0.25;
    let best = null, bestP = Infinity;
    for (const t of REG.core ? [REG.core, ...REG.list] : REG.list) {
      t.d = t.core ? 0 : Math.min(rectDist(t, cam.x, cam.z), rectDist(t, ah.x, ah.z));
      const R = t.core ? Rc : Rr;
      if (t.state === 0 && t.d < R.far + 1500 && t.d < bestP) { best = { t, kind: 'load' }; bestP = t.d; }
      if (t.state === 3 && !t.core && t.d > R.far + 3500) { dropTile(t); continue; }
      if (t.state !== 3) continue;
      for (const c of t.cells) {
        c.d = Math.min(rectDist(c, cam.x, cam.z), rectDist(c, ah.x, ah.z));
        for (const v of c.vars || VARS) {
          // LoD2 tiles (fine cells): near within L2R.r1, mid out to L2R.r2, far shells beyond
          const dd = c.d, base = c.fine && v !== 'small' ? (v === 'far' ? L2R.far : v === 'mid' ? L2R.r2 : L2R.r1) : R[v], lim = v === 'far' && over ? Math.min(4000, base) : base;
          const addM = v === 'near' || (c.fine && v !== 'far') ? 900 : 1500, dropM = v === 'near' || (c.fine && v !== 'far') ? 1800 : 4500;
          if (!c.mesh[v] && dd < lim + addM && !(v === 'far' && over && dd > 4000)) {
            const p = dd - (v === 'far' ? 0 : 2000); if (p < bestP) { bestP = p; best = { t, c, v, kind: 'cell' }; }
          } else if (c.mesh[v] && dd > (v === 'far' && overDrop ? 5500 : base + dropM)) dropCellMesh(c, v);
        }
      }
    }
    if (best?.kind === 'load') {
      const t = best.t; t.state = 1;
      fetch(`data/bld/${t.key}.bin`).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).then(inflateTile)
        .then(buf => { if (t.state !== 1) return; t.state = 2; t.raw = buf; })
        .catch(e => { console.warn('buildings tile', t.key, e); t.state = 4; });
    } else if (best) REG.job = { t: best.t, c: best.c, v: best.v, it: cellJob(best.t, best.c, best.v) };
    if (!REG.job) for (const t of REG.list) if (t.state === 2 && t.raw) { REG.job = { t, it: prepareTileJob(t, t.raw) }; t.raw = null; break; }
  }
  if (!REG.job || !coreDone) { REG.stats.ms = 0; return; }
  const t0 = performance.now(), urgent = 1;
  for (let tn = t0; REG.job && tn - t0 < REG.budget * urgent - SLICE_STEP;) {   // (steps take ~SLICE_STEP ms: stop early)
    const kind = REG.job.c ? 'cell ' + REG.job.v : 'tile ' + REG.phase;
    if (REG.job.it.next().done) { REG.job = null; REG.scanT = 0; }
    const t1 = performance.now();
    if (t1 - tn > REG.stats.stepMax) { REG.stats.stepMax = t1 - tn; REG.stats.stepKind = kind; }
    tn = t1;
  }
  REG.stats.ms = performance.now() - t0;
}

// ---------------------------------------------------------------- init: returns at once, the build streams in
// idle slices (~8 ms of work, then yield), cells nearest to the camera (or the airport in the menu) first.
let bcam = null;
const SLICE_MS = 8;
export async function init() {
  const world = ctx.world;
  TH = makeTerrainFn(world);
  const q = new URLSearchParams(location.search).get('bcam');
  if (q) { const a = q.split(',').map(Number); if (a.length >= 4 && a.every(Number.isFinite)) bcam = a; }
  OLDCENTRES = [world.ll2world(47.2687, 11.3933), world.ll2world(47.2809, 11.5078), world.ll2world(48.1374, 11.5755)];   // Innsbruck, Hall, München
  MUC = OLDCENTRES[2];
  if (OLD_LOOK) { MAT.near = MAT.far = makeMaterial(); MAT.small = makeMaterial(true); }
  else {
    const photo = PHOTO_ROOFS && ctx.photostream?.uniforms;
    MAT.near = lookMaterial(uniforms, { near: true, photo }); MAT.far = lookMaterial(uniforms, { photo }); MAT.small = lookMaterial(uniforms, { sink: true, photo });
  }
  // one hidden triangle per material: main.js compiles and warms the programs (+ shadow twins) before the first cell arrives
  for (const m of new Set(Object.values(MAT))) {
    const g = new THREE.BufferGeometry(), a = (T, norm) => new THREE.BufferAttribute(new T(12), 4, norm);
    g.setAttribute('position', a(Int16Array, false)); g.setAttribute('bN', a(Int8Array, false)); g.setAttribute('bCol', a(Uint8Array, true)); g.setAttribute('bAttr', a(Int16Array, false)); g.setAttribute('bSty', a(Uint8Array, false));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1)); g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1);
    const w = new THREE.Mesh(g, m); w.castShadow = true; w.visible = false; w.position.y = -5000; ctx.scene.add(w);
  }
  regionInit(world);
  const ready = buildStreamed(world).catch(e => console.error('buildings', e));
  ctx.buildingsReady = ready;
}

async function buildStreamed(world) {
  const t0 = performance.now();
  let ts = t0, work = 0;
  const pause = async () => {
    const now = performance.now();
    if (now - ts < SLICE_MS) return;
    work += now - ts;
    await new Promise(r => setTimeout(r, 0));   // lets the browser render a frame between slices
    ts = performance.now();
  };
  const raw = decode();
  await pause();
  const list = [];
  for (let i = 0; i < raw.length; i++) { if (prepare(raw[i], world)) list.push(raw[i]); if ((i & 127) === 0) await pause(); }
  const extra = synthTowers(list, world);
  list.push(...extra);
  styleAll(list);
  roofColours(list);
  records = list;
  const core = buildIndex(list);
  ctx.buildings = withRegion(Object.assign({}, core, { core }));   // queries work before the geometry is finished
  await pause();

  // ---- cells (3 km; big buildings and small ones separately: the small set has a distance LOD). The geometry is NOT built
  // here any more: like the Bavarian tiles, each cell's variants are built when the camera comes within their range and
  // disposed past it (regionUpdate). The core is one always-loaded pseudo tile.
  const cells = new Map();
  for (const b of list) {
    const i = Math.floor((b.cx - world.X0) / CELL), j = Math.floor((b.cz - world.Z0) / CELL), k = i + 10000 * j;
    let c = cells.get(k);
    if (!c) { const x0 = world.X0 + i * CELL, z0 = world.Z0 + j * CELL; cells.set(k, c = { x0, z0, x1: x0 + CELL, z1: z0 + CELL, cx: x0 + CELL / 2, cz: z0 + CELL / 2, big: [], small: [], mesh: { near: null, small: null, far: null }, d: 1e9, half: CELL / 2 }); }
    (b.area < SMALL_AREA && b.h < 13 && b.type !== 4 ? c.small : c.big).push(b);
  }
  REG.core = { key: 'core', core: true, state: 3, cells: [...cells.values()], x0: world.X0, x1: world.X1, z0: world.CORE_Z0, z1: world.Z1, d: 0 };
  coreDone = true;
  work += performance.now() - ts;
  ctx.buildings.stats = { count: list.length, cells: cells.size, workMs: Math.round(work), wallMs: Math.round(performance.now() - t0) };
  console.log(`buildings: ${list.length} (${extra.length} synth towers) in ${cells.size} cells (geometry streamed), ` +
    `${Math.round(work)} ms work in ${SLICE_MS} ms slices (${Math.round(performance.now() - t0)} ms wall)`);
}

function synthTowers(list, world) {
  // synthesised church towers (churches whose OSM polygon has no separate tower)
  const extra = [];
  for (const b of list) {
    if (!(b.flags & 32)) continue;
    const { ux, uz, hl, hw, ocx, ocz } = b.obb;
    const s = Math.max(5, Math.min(hw * 1.1, 9.5, hl * 0.45));
    const sign = ux > 0 ? -1 : 1;                       // west end
    const tcx = b.cx + ocx + sign * ux * (hl - s / 2), tcz = b.cz + ocz + sign * uz * (hl - s / 2);
    const vx = -uz, vz = ux, pts = [];
    for (const [a, c] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) pts.push(tcx + ux * a * s / 2 + vx * c * s / 2, tcz + uz * a * s / 2 + vz * c * s / 2);
    const top = b.area > 600 ? 46 : 34, spire = s * 2.3;
    const t = { pts: new Float64Array(pts), type: 4, h: Math.max(top, b.h + 12), eave: 0, roof: 3, flags: 8, levels: 0, rc: null, wc: b.wc, id: b.id + 1e6 };
    t.eave = t.h - spire;
    if (prepare(t, world)) { t.base = Math.min(t.base, b.base); t.g0 = b.g0; extra.push(t); }
  }
  return extra;
}

function styleAll(list, city = false) {
  // ---- per-building appearance (city = a Bavarian tile: Munich palette for the LoD2 city, every wall tamed by cityWall())
  for (const b of list) {
    const r = hash(b.id * 7 + 1), r2 = hash(b.id * 13 + 5);
    b.seed = Math.floor(r * 255);
    const old = OLDCENTRES.some(c => Math.hypot(c.x - b.cx, c.z - b.cz) < 480);
    const tower = (b.flags & 8) !== 0;
    let style, fh = 3.0, wall;
    switch (b.type) {
      case 1: style = 2; fh = 3.0; wall = PLASTER[Math.floor(r2 * PLASTER.length)]; break;
      case 2: style = b.area > 2500 ? 8 : 7; fh = style === 8 ? 6 : 3.8; wall = COMMERCIAL[Math.floor(r2 * COMMERCIAL.length)]; break;
      case 3: style = 4; fh = 2.8; wall = PLASTER[Math.floor(r2 * 3)]; break;
      case 4: style = tower ? 5 : 3; fh = 8; wall = r2 < 0.7 ? [247, 245, 238] : [244, 232, 196]; break;
      case 5: style = 0; wall = SHED[Math.floor(r2 * SHED.length)]; break;
      default: style = 1; fh = 2.9; wall = PLASTER[Math.floor(r2 * PLASTER.length)];
    }
    if (old && (b.type === 0 || b.type === 1)) { style = 6; fh = 3.6; wall = (city ? MUC_OLD : OLDTOWN)[Math.floor(r2 * (city ? MUC_OLD : OLDTOWN).length)]; }
    if (tower) style = 5;
    const fhL = b.levels && b.eave > 3 ? b.eave / b.levels : 0;
    if (city && b.gasl !== undefined && !tower && b.type !== 4 && b.type !== 5) {
      // Munich LoD2: facade family from the location, roof, height and storey height (no age in the data). Gruenderzeit /
      // Altbau (10: tall storeys, stucco surrounds, cornices, rusticated ground floor) dominates the inner districts, post-war
      // (11: plain render, wide windows, ~2.9 m storeys) the rest and flat roofs; commercial = office ribbons (12), tall or
      // some smaller ones glass curtain walls (13), big low ones halls (8)
      const r3 = hash(b.id * 19 + 3), dC = Math.hypot(b.cx - MUC.x, b.cz - MUC.z);
      if (b.type === 2 && b.roof === 0) {   // (pitched commercial = old town houses with shops: residential families below)
        if (b.area > 2500 && b.eave < 11) { style = 8; fh = 6; wall = CITY_COM[Math.floor(r2 * CITY_COM.length)]; }
        else { style = r3 < (b.eave > 30 ? 0.55 : 0.16) ? 13 : 12; fh = 3.7; wall = style === 13 ? CURTAIN[Math.floor(r2 * CURTAIN.length)] : OFFICE[Math.floor(r2 * OFFICE.length)]; }
      } else {
        let pAlt = old ? 0.75 : dC < 1500 ? 0.55 : dC < 3500 ? 0.5 : dC < 6000 ? 0.22 : 0.08;
        if (b.roof === 0) pAlt *= 0.25;
        if (fhL >= 3.35) pAlt = Math.min(0.95, pAlt + 0.35); else if (fhL && fhL < 3.0) pAlt *= 0.4;
        if (b.eave > 26 || b.eave < 7) pAlt *= 0.2;
        style = r3 < pAlt ? 10 : 11; fh = style === 10 ? 3.7 : 2.95;
        wall = style === 10 ? (old ? MUC_OLD[Math.floor(r2 * MUC_OLD.length)] : ALTBAU[Math.floor(r2 * ALTBAU.length)]) : POSTWAR[Math.floor(r2 * POSTWAR.length)];
      }
    }
    if (fhL) fh = Math.max(2.5, Math.min(6, fhL));
    if (b.wc) wall = b.wc;
    b.style = style; b.fh = Math.round(fh * 10); b.city = city;
    b.wallCol = wall.map(v => Math.round(s2l(v) * 255));
    if (city) cityWall(b.wallCol, r);
    else { const Y = (0.2126 * b.wallCol[0] + 0.7152 * b.wallCol[1] + 0.0722 * b.wallCol[2]) / 255, cap = OLD_LOOK ? 0.42 + 0.14 * r : 0.48 + 0.19 * r, sat = OLD_LOOK ? 1 : old ? 0.62 : 0.8;   // white render: albedo ~0.5-0.65
      for (let i = 0; i < 3; i++) b.wallCol[i] = Math.max(0, Math.round(Y * 255 + (b.wallCol[i] - Y * 255) * sat));
      if (Y > cap) for (let i = 0; i < 3; i++) b.wallCol[i] = Math.round(b.wallCol[i] * cap / Y); }
    b.overhang = b.type === 0 || b.type === 3 ? 0.9 : b.type === 1 ? 0.5 : b.type === 5 ? 0.3 : 0.4;
    if (tower || b.area < 20) b.overhang = 0;
    b.soffitCol = b.type === 0 || b.type === 3 ? [26, 14, 7] : b.wallCol;
    b.x0 = Infinity; b.x1 = -Infinity; b.z0 = Infinity; b.z1 = -Infinity;
    for (let i = 0; i < b.n; i++) { const x = b.world[2 * i], z = b.world[2 * i + 1]; b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.z0 = Math.min(b.z0, z); b.z1 = Math.max(b.z1, z); }
    b.pts = b.world; b.top = b.g0 + b.h;
  }
}

// Photo-sampled roof colours (flags bit 6) are hazy, low-chroma medians: muddy brown-greys, a lilac / blue cast on grey
// roofs, green where a tree overhangs the roof. Mapped onto real roofing materials, keeping the sampled brightness and
// part of the hue: warm -> clay (terracotta / red-brown / brown by brightness), cool / purple / neutral -> anthracite /
// concrete grey (tint removed), green -> sedum on flat roofs, dark brown-grey on pitched ones. Tagged colours stay as tagged.
const CLAY = [[150, 82, 62], [132, 72, 56], [112, 68, 54], [92, 64, 54]];
function roofMaterial(c, roof, id) {
  const r = c[0] / 255, g = c[1] / 255, bl = c[2] / 255, mx = Math.max(r, g, bl), mn = Math.min(r, g, bl), ch = mx - mn;
  const L = 0.299 * r + 0.587 * g + 0.114 * bl;
  let h = 0;
  if (ch > 1e-3) h = mx === r ? ((g - bl) / ch + 6) % 6 : mx === g ? (bl - r) / ch + 2 : (r - g) / ch + 4;
  h *= 60;
  const j = hash(id * 5 + 11);
  const lum = Math.min(0.62, L * 0.92);
  const warm = (h < 48 || h > 340) && ch > 0.05 && roof !== 0;
  const green = h >= 60 && h < 170 && ch > 0.04;
  if (warm) {   // clay: brighter samples -> orange terracotta, darker -> brown; blend by how clearly warm the sample is
    const t = Math.min(1, (ch - 0.05) / 0.1), k = lum > 0.47 ? 0 : lum > 0.38 ? 1 : lum > 0.3 ? 2 : 3;
    const m = CLAY[Math.min(3, k + (j < 0.25 ? 1 : 0))], s = lum / (0.299 * m[0] / 255 + 0.587 * m[1] / 255 + 0.114 * m[2] / 255);
    const tgt = m.map(v => v * Math.min(1.15, Math.max(0.75, s)));
    const grey = 255 * lum, w = 0.35 + 0.45 * t;
    return tgt.map((v, i) => Math.round(Math.min(235, v * w + (i === 0 ? grey * 1.06 : i === 1 ? grey * 0.97 : grey * 0.9) * (1 - w))));
  }
  if (green && roof === 0) return [Math.round(255 * lum * 0.92), Math.round(255 * lum * 1.08), Math.round(255 * lum * 0.7)];   // sedum
  // greys: anthracite slate / concrete tiles / gravel and membranes on flat roofs (a whisper of warmth, no blue / lilac)
  const v = 255 * (roof === 0 ? Math.max(0.3, Math.min(0.58, lum)) : Math.max(0.16, lum * (j < 0.4 ? 0.62 : 0.85)));
  const warmth = green ? 0.04 : j < 0.3 ? 0.07 : 0.045;   // (a canopy over a pitched roof: brown-grey; neutral greys read lilac under the blue skylight)
  return [Math.round(v * (1 + warmth)), Math.round(v), Math.round(v * (1 - 1.6 * warmth))];
}
// Tagged roof:colour values are CSS-like names (orange = 230,150,70, cyan = 150,210,210): in the city they glowed as
// flat orange / cyan patches. Warm tags go through the same clay mapping as the photo colours, others lose 50 % chroma (cyan = copper patina)
// and are capped in brightness (a white membrane stays light, a cyan copper roof becomes a patina green-grey).
function tameRoof(c, b) {
  const r = c[0], g = c[1], bl = c[2], mx = Math.max(r, g, bl), mn = Math.min(r, g, bl);
  const warm = mx === r && (r - Math.max(g, bl)) > 0.02 * 255 && g >= bl && (mx - mn) > 13;
  if (warm && b.roof !== 0) return roofMaterial(c, b.roof, b.id);
  const Y = 0.299 * r + 0.587 * g + 0.114 * bl;
  if (g > r + 20 && bl > r + 10) return [104, 138, 122].map(v => Math.round(v * (0.9 + 0.2 * hash(b.id * 3 + 1))));   // cyan / turquoise tags = copper: weathered patina
  const k = Math.min(1, 170 / Math.max(Y, 1));
  return [r, g, bl].map(v => Math.round((Y + (v - Y) * 0.5) * k));
}
function roofColours(list, city = false) {
  for (const b of list) {
    let c = b.rc;     // tagged or photo-sampled (tools/encode_buildings.py)
    if (c && (b.flags & 64)) c = roofMaterial(c, b.roof, b.id);
    else if (c && city && !(b.flags & 8)) c = tameRoof(c, b);
    if (b.flags & 8 && !(b.flags & 2)) c = hash(b.id) < 0.5 ? [92, 140, 118] : [62, 60, 64];   // copper / slate spires
    if (!c) c = b.roof === 0 ? [128, 126, 122] : [[120, 72, 58], [110, 108, 106], [140, 84, 62], [84, 80, 80]][Math.floor(hash(b.id * 3 + 2) * 4)];
    b.roofCol = c.map(v => Math.round(s2l(v) * 255));
    b.rc = b.wc = null;   // (resolved into wallCol / roofCol: less memory per record)
  }
}

const _v = new THREE.Vector3();
export function update(dt, now) {
  const cam = ctx.camera;
  if (bcam) {
    const [lat, lon, agl, hdg, pit = -12] = bcam, w = ctx.world, p = w.ll2world(lat, lon);
    p.y = w.heightAt(p.x, p.z) + agl;
    cam.position.copy(p);
    const h = hdg * DEG, pc = pit * DEG;
    _v.set(Math.sin(h) * Math.cos(pc), Math.sin(pc), -Math.cos(h) * Math.cos(pc)).add(p);
    cam.up.set(0, 1, 0); cam.lookAt(_v); cam.updateMatrixWorld();
  }
  uniforms.uNight.value = ctx.timeOfDay?.nightFactor ?? 0;
  uniforms.uTime.value = (now ?? performance.now() / 1000) % 3600;
  // LOD range for small buildings from ctx.quality (performance module, optional)
  const q = ctx.quality, lod = q?.buildingLodDist;
  const lvl = typeof q === 'string' ? q : q?.level;
  const sinkR = Number.isFinite(lod) ? Math.min(4500, Math.max(1800, lod * 0.35)) : lvl === 'low' ? 1800 : lvl === 'medium' ? 3200 : 4500;
  const farR = Number.isFinite(lod) ? lod : 16000;                       // perf.js buildingLodDist 4.5 / 9 / 16 km
  const det = q?.buildingDetail ?? (lvl === 'low' ? 0 : lvl === 'medium' ? 1 : 2);
  const nearR = NQ || [NEAR_R.low, NEAR_R.medium, NEAR_R.high][Math.max(0, Math.min(2, det | 0))];   // full detail inside, shells outside (per cluster)
  uniforms.uSinkR.value = sinkR;
  L2R.r1 = L2Q.near || (L2_NEAR[lvl] ?? L2_NEAR.medium); L2R.r2 = L2Q.mid || Math.max(L2R.r1 + 300, L2_MID[lvl] ?? L2_MID.medium);
  L2R.far = Math.min(farR, L2Q.far || (L2_FAR[lvl] ?? L2_FAR.medium));
  regionUpdate(dt, farR, nearR, sinkR);
  // blast damage circles (damage.js): newest first, near the camera only
  const Dm = ctx.damage; let nd = 0;
  if (Dm?.areas?.length) for (let i = Dm.areas.length - 1; i >= 0 && nd < MAX_DMG; i--) {
    const a = Dm.areas[i];
    if (Math.abs(a.x - cam.position.x) > 12000 || Math.abs(a.z - cam.position.z) > 12000) continue;
    uniforms.uDmg.value[nd++].set(a.x, a.z, a.r, a.t);
  }
  uniforms.uDmgN.value = nd; uniforms.uDmgNow.value = Dm?.now ?? 0;
  lookFrame(dt);
  const cx = cam.position.x, cz = cam.position.z;
  for (const m of meshes) {
    const ud = m.userData, c = ud.cell, M = c.mesh, v = ud.variant, hs = ud.half, C = ud.cl;
    const ax = Math.abs(c.cx - cx), az = Math.abs(c.cz - cz), dx = Math.max(0, ax - hs), dz = Math.max(0, az - hs), d = Math.sqrt(dx * dx + dz * dz);   // (Math.hypot is ~10x slower and allocates)
    const ex = ax + hs + 300, ez = az + hs + 300, dMax = Math.sqrt(ex * ex + ez * ez + cam.position.y * cam.position.y);
    // distance bands per cluster: near [0, N) · mid [N, r2) · far [.., F); a band whose mesh is not there yet is taken by the next one
    const N = M.near ? (c.fine ? L2R.r1 : nearR) : 0, X = c.fine && M.mid ? L2R.r2 : N, F = c.fine ? L2R.far : farR;
    if (v === 'near') { C.lo = 0; C.hi = M.far || M.mid ? N : 2 * N; } else if (v === 'mid') { C.lo = N; C.hi = M.far ? X : 2 * X; }
    else if (v === 'far') { C.lo = X; C.hi = F + 500; } else { C.lo = N; C.hi = sinkR; }
    m.visible = d < C.hi && dMax > C.lo;
    const R = v === 'far' ? F : v === 'mid' ? L2R.r2 : v === 'small' ? sinkR : N;
    // upload the cell's geometry one cell before it can become visible (perf.js budgets the bytes per frame), not in the
    // frame it first enters the view (turning towards a new town = 10+ MB of buffers in one frame)
    if (!m.userData.pre && d < R + CELL) { m.userData.pre = true; ctx.perf?.preupload?.(m); }
  }
}
