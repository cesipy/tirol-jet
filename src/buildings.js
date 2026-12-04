// Buildings: OSM footprints (+ airborne-laser heights) extruded on the terrain, real roof shapes, procedural facades.
// Data: window.BUILDINGS (format in tools/encode_buildings.py / ARCHITECTURE.md). Exposes ctx.buildings (spatial queries).
// Geometry: one merged BufferGeometry per 1.5 km cell. Roofs: height field h(p) = eave + min_s(plane_s(p)) over the
// sides of the oriented bounding box (gabled = 2 sides, hipped/pyramidal = 4, skillion = 1), each roof face = footprint
// (plus overhang) clipped to where its plane is the lowest -> correct roofs for any footprint shape, walls follow h(p).
// Shader (MeshStandardMaterial + onBeforeCompile): windows per floor with frames/shutters/reflections, Tyrolean wood
// gables + balconies with geraniums, roof tile courses, AO at the ground / corners / under the eaves, distance fade,
// night: random lit windows + warm street glow (ctx.timeOfDay.nightFactor).
// Blast damage (cosmetic only, geometry + collisions unchanged): the latest 32 circles of ctx.damage.areas (damage.js)
// arrive as uniforms -> soot on facades / roofs falling off with distance, blown-out dark windows (some with fire inside
// while fresh), missing tiles and holes on the roofs closest to the impact. Roof fires / smoke are emitted by damage.js.
// Debug: ?bcam=lat,lon,aglMetres,headingDeg[,pitchDeg] pins the camera (for screenshots).
import { ctx, THREE, DEG } from './ctx.js';
import * as SKY from './sky.js';

const CELL = 3000;
const SMALL_AREA = 130;    // small buildings (area < this, low) sink into the ground beyond the LOD range
const MAX_DMG = 32;
const uniforms = { uNight: { value: 0 }, uSinkR: { value: 4500 },
  uDmg: { value: Array.from({ length: MAX_DMG }, () => new THREE.Vector4()) }, uDmgN: { value: 0 }, uDmgNow: { value: 0 } };
const meshes = [];
let records = [];
const MAT = { big: null, small: null };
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
const PLASTER = [[246, 244, 236], [242, 235, 216], [238, 224, 188], [240, 220, 206], [246, 238, 204], [228, 227, 221], [236, 231, 220], [244, 241, 230]];
const OLDTOWN = [[232, 192, 128], [222, 160, 130], [205, 214, 190], [196, 208, 222], [242, 218, 150], [236, 198, 186], [246, 241, 230], [226, 176, 110]];
const COMMERCIAL = [[208, 207, 202], [192, 194, 197], [216, 210, 196], [178, 182, 186], [226, 224, 218]];
const SHED = [[150, 112, 78], [128, 92, 62], [205, 200, 190], [170, 166, 158]];
let OLDCENTRES = [];

// ---------------------------------------------------------------- geometry writer
let cap = 0, icap = 0, nv = 0, ni = 0;
let P, NR, CL, AT, CD, IX;
function grow(v, i) {
  if (nv + v > cap) {
    const c = Math.max(cap * 2, nv + v, 1 << 16);
    const np = new Float32Array(3 * c), nn = new Int8Array(3 * c), nc = new Uint8Array(3 * c), na = new Int16Array(4 * c), nd = new Uint8Array(4 * c);
    if (cap) { np.set(P); nn.set(NR); nc.set(CL); na.set(AT); nd.set(CD); }
    P = np; NR = nn; CL = nc; AT = na; CD = nd; cap = c;
  }
  if (ni + i > icap) { const c = Math.max(icap * 2, ni + i, 1 << 17), n = new Uint32Array(c); if (icap) n.set(IX); IX = n; icap = c; }
}
let OX = 0, OZ = 0;   // current cell origin
let cur;              // per-building constants for vtx(): {col, part, style, seed, fh, g0, eaveY}
function vtx(x, y, z, nx, ny, nz, u, L) {
  const k = nv++;
  P[3 * k] = x - OX; P[3 * k + 1] = y; P[3 * k + 2] = z - OZ;
  NR[3 * k] = nx * 127; NR[3 * k + 1] = ny * 127; NR[3 * k + 2] = nz * 127;
  const c = cur.col; CL[3 * k] = c[0]; CL[3 * k + 1] = c[1]; CL[3 * k + 2] = c[2];
  AT[4 * k] = u * 10; AT[4 * k + 1] = L * 10;
  AT[4 * k + 2] = Math.max(-3270, Math.min(3270, (y - cur.g0) * 10)); AT[4 * k + 3] = Math.max(-3270, Math.min(3270, (y - cur.eaveY) * 10));
  CD[4 * k] = cur.part; CD[4 * k + 1] = cur.style; CD[4 * k + 2] = cur.seed; CD[4 * k + 3] = cur.fh;
  return k;
}

// ---------------------------------------------------------------- one building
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
  const loc = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) { loc[2 * i] = R[2 * i] - cx; loc[2 * i + 1] = R[2 * i + 1] - cz; }
  // oriented bounding box (min area over edge directions)
  let best = Infinity, ob = null;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, dx = loc[2 * j] - loc[2 * i], dz = loc[2 * j + 1] - loc[2 * i + 1], l = Math.hypot(dx, dz);
    if (l < 0.5) continue;
    const ux = dx / l, uz = dz / l;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let k = 0; k < n; k++) {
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
  b.cx = cx; b.cz = cz; b.n = n; b.area = Math.abs(A);   // (b.loc = ring relative to the centroid: made when emitted, see locOf)
  b.obb = { ux, uz, hl, hw, ocx, ocz };
  b.g0 = (gsum + gc) / (n + 1); b.base = gmin - 1.0;
  b.world = R;
  // legacy data without ext: infer roof
  if (b.roof < 0) {
    b.roof = (b.type === 0 || b.type === 3 || b.type === 4 || (b.type === 5 && b.area > 15)) && b.area < 1500 ? 1 : 0;
    b.eave = b.roof ? Math.max(2, b.h - Math.min(0.5 * hw, b.h * 0.4)) : b.h;
  }
  if (b.roof === 0) b.eave = b.h;
  return true;
}

// ring relative to the centroid (only needed while emitting: not kept per record -> less memory with 100 k+ records)
let _loc = new Float64Array(512);
function locOf(b) {
  const R = b.world, n = b.n;
  if (_loc.length < 2 * n) _loc = new Float64Array(4 * n);
  for (let i = 0; i < n; i++) { _loc[2 * i] = R[2 * i] - b.cx; _loc[2 * i + 1] = R[2 * i + 1] - b.cz; }
  return _loc;
}
function roofSides(b, eaveY) {
  const { ux, uz, hl, hw, ocx, ocz } = b.obb, rh = Math.max(0, b.h - b.eave), S = [];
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

// simple = far LOD: flat box at mid-roof height, no roof planes / wall splits / overhang (~40 % of the triangles)
function emitBuilding(b, simple = false) {
  const n = b.n, L0 = locOf(b), cx = b.cx, cz = b.cz;
  const g0 = b.g0, base = b.base, eaveY = g0 + b.eave, topY = g0 + (simple ? b.eave + 0.45 * (b.h - b.eave) : b.h);
  const S = simple ? [] : roofSides(b, eaveY), pitched = S.length > 0;
  const hf = (x, z) => {
    if (!pitched) return topY;
    let m = 1e9; for (const s of S) { const v = s.A + s.Bx * x + s.Bz * z; if (v < m) m = v; }
    return Math.min(topY + 0.01, eaveY + m);
  };
  cur.g0 = g0; cur.eaveY = eaveY;
  // ---- walls (edges split where the active roof plane changes so the wall top follows the roof exactly)
  cur.part = pitched ? 8 : 0; cur.col = b.wallCol;
  const ring = [];   // augmented ring for the roof outline: [x, z, ...]
  const ts = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, x0 = L0[2 * i], z0 = L0[2 * i + 1], x1 = L0[2 * j], z1 = L0[2 * j + 1];
    const dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz);
    if (L < 0.05) continue;
    const nx = -dz / L, nz = dx / L;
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
      ring.push(ax, az);
      const ya = hf(ax, az), yb = hf(bx, bz);
      grow(4, 6);
      const v0 = vtx(ax + cx, base, az + cz, nx, 0, nz, ta * L, L), v1 = vtx(bx + cx, base, bz + cz, nx, 0, nz, tb * L, L);
      const v2 = vtx(bx + cx, yb, bz + cz, nx, 0, nz, tb * L, L), v3 = vtx(ax + cx, ya, az + cz, nx, 0, nz, ta * L, L);
      IX[ni++] = v0; IX[ni++] = v1; IX[ni++] = v2; IX[ni++] = v0; IX[ni++] = v2; IX[ni++] = v3;
    }
  }
  const m = ring.length / 2; if (m < 3) return;
  // ---- overhang ring (miter offset)
  let outline = ring;
  const ov = pitched ? Math.min(b.overhang, b.obb.hw * 0.3) : 0;
  if (ov > 0.05) {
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
    const tri = triangulate(F); if (!tri.length) continue;
    let nx = 0, ny = 1, nz = 0;
    if (pitched) { const l = Math.hypot(S[s].Bx, 1, S[s].Bz); nx = -S[s].Bx / l; ny = 1 / l; nz = -S[s].Bz / l; }
    const k0 = nv, fn = F.length / 2;
    grow(fn, tri.length);
    for (let i = 0; i < fn; i++) {
      const x = F[2 * i], z = F[2 * i + 1];
      const y = pitched ? Math.min(topY + 0.01, eaveY + S[s].A + S[s].Bx * x + S[s].Bz * z) : topY;
      vtx(x + cx, y, z + cz, nx, ny, nz, 0, 0);
    }
    for (let i = 0; i < tri.length; i += 3) {
      let a = tri[i], c = tri[i + 1], d = tri[i + 2];
      const cr = (F[2 * c] - F[2 * a]) * (F[2 * d + 1] - F[2 * a + 1]) - (F[2 * c + 1] - F[2 * a + 1]) * (F[2 * d] - F[2 * a]);
      if (cr > 0) { const t = c; c = d; d = t; }   // make it face up
      IX[ni++] = k0 + a; IX[ni++] = k0 + c; IX[ni++] = k0 + d;
    }
  }
  // ---- soffit / fascia under the overhang
  if (ov > 0.05) {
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
      if (!flip) { IX[ni++] = v0; IX[ni++] = v1; IX[ni++] = v2; IX[ni++] = v0; IX[ni++] = v2; IX[ni++] = v3; }
      else { IX[ni++] = v0; IX[ni++] = v2; IX[ni++] = v1; IX[ni++] = v0; IX[ni++] = v3; IX[ni++] = v2; }
    }
  }
}

// ---------------------------------------------------------------- material
const SHADER_VERT_PARS = /* glsl */`
attribute vec4 bAttr; attribute vec4 bCode; uniform float uSinkR;
varying vec4 vBA; varying vec4 vBC; varying vec3 vBW;
`;
// small buildings sink smoothly into the ground towards the LOD range (no popping), the mesh is hidden beyond it
const SINK_VERT = /* glsl */`
#ifdef B_SINK
  { vec3 wp = (modelMatrix * vec4(transformed, 1.0)).xyz;
    float f = smoothstep(uSinkR * 0.75, uSinkR * 0.97, length(wp.xz - cameraPosition.xz));
    transformed.y -= f * (bAttr.z * 0.1 + 2.5); }
#endif
`;
const SHADER_FRAG_PARS = /* glsl */`
uniform float uNight;
uniform vec4 uDmg[32]; uniform int uDmgN; uniform float uDmgNow;   // blast circles (x, z, r, t) from damage.js
varying vec4 vBA; varying vec4 vBC; varying vec3 vBW;
float bHash(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float bBox(vec2 p, vec2 lo, vec2 hi, vec2 aa) { vec2 a = smoothstep(lo - aa, lo + aa, p) * (1.0 - smoothstep(hi - aa, hi + aa, p)); return a.x * a.y; }
float bNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bHash(i), bHash(i + vec3(1, 0, 0)), f.x), mix(bHash(i + vec3(0, 1, 0)), bHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(bHash(i + vec3(0, 0, 1)), bHash(i + vec3(1, 0, 1)), f.x), mix(bHash(i + vec3(0, 1, 1)), bHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// x = damage 0..1 (1 at the impact, 0 beyond ~0.6 r), y = x while the blast is fresh (fires, ~1 min)
vec2 bDamage(vec3 w) {
  vec2 o = vec2(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= uDmgN) break;
    vec4 a = uDmg[i];
    float s = 1.0 - smoothstep(0.05, 0.6, length(w.xz - a.xy) / a.z);
    o.x = max(o.x, s); o.y = max(o.y, s * (1.0 - smoothstep(40.0, 90.0, uDmgNow - a.w)));
  }
  return o;
}
vec3 bSky(vec3 r) {
#ifdef B_ATMOS
  return atmSky(r, 0.0);
#else
  vec3 hz = vec3(0.55, 0.62, 0.72), zn = vec3(0.12, 0.25, 0.55);
  return r.y > 0.0 ? mix(hz, zn, sqrt(r.y)) : vec3(0.07, 0.08, 0.06);
#endif
}
`;
const SHADER_FRAG_MAIN = /* glsl */`
{
  float code = vBC.x, part = mod(code, 4.0), pitched = step(7.5, code);
  float style = vBC.y, seed = vBC.z / 255.0, floorH = max(vBC.w * 0.1, 2.4);
  float dist = length(vViewPosition);
  float detail = 1.0 - smoothstep(300.0, 1700.0, dist);
  float detailE = 1.0 - smoothstep(1500.0, 6000.0, dist);
  vec3 wN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  vec3 V = normalize(vBW - cameraPosition);
  vec3 col = diffuseColor.rgb;
  float rough = 0.9, hAG = vBA.z * 0.1, eRel = vBA.w * 0.1;
  vec3 emis = vec3(0.0);
  float day = 1.0 - uNight;
  vec2 bDm = uDmgN > 0 ? bDamage(vBW) : vec2(0.0);
  float dmg = bDm.x, flick = 0.75 + 0.25 * sin(uDmgNow * 11.0 + vBW.x * 0.7) * sin(uDmgNow * 6.3 + vBW.z * 0.9);
  if (part < 0.5) {
    // ================= wall =================
    float u = vBA.x * 0.1, L = max(vBA.y * 0.1, 0.01);
    float eaveH = hAG - eRel;
    bool church = style > 2.5 && style < 3.5, tower = style > 4.5 && style < 5.5, farm = style > 3.5 && style < 4.5;
    bool resid = (style > 0.5 && style < 1.5) || farm || (style > 5.5 && style < 6.5);
    float colW = style > 1.5 && style < 2.5 ? 2.8 : (church ? 5.5 : (style > 6.5 ? 3.0 : 3.4));
    float nCol = max(1.0, floor(L / colW)), cw = L / nCol;
    float cu = u / cw, ci = floor(cu), px = (fract(cu) - 0.5) * cw;
    float fiF = hAG / floorH, fi = floor(fiF), py = fract(fiF) * floorH;
    float hw = 0.55, wy0 = 0.95, wy1 = 2.25;
    if (style > 1.5 && style < 2.5) { hw = 0.72; wy0 = 0.85; wy1 = 2.35; }
    if (style > 5.5 && style < 6.5) { hw = 0.55; wy0 = 1.0; wy1 = floorH - 0.85; }
    if (style > 6.5 && style < 7.5) { hw = cw * 0.4; wy0 = 0.75; wy1 = floorH - 0.6; }
    if (church) { hw = 0.75; wy0 = 2.2; wy1 = floorH - 1.0; }
    if (style > 7.5) { hw = cw * 0.38; wy0 = floorH - 1.6; wy1 = floorH - 0.5; }
    bool shop = (style > 5.5 && style < 7.5) && fi < 0.5;
    if (shop) { hw = cw * 0.4; wy0 = 0.25; wy1 = min(floorH - 0.35, 3.0); }
    vec2 p = vec2(px, py), aa = fwidth(p) * 0.8 + 0.005;
    float rnd = bHash(vec3(ci, fi, seed * 97.0));
    float ok = step(-0.01, fi) * step(fi * floorH + wy1, eaveH - 0.35) * step(2.0, L) * step(0.5, style) * step(style, 8.5) * (tower ? 0.0 : 1.0);
    ok *= step(0.07, rnd);
    if (style > 7.5) ok = step(1.0, fi + 1.0) * step(-2.2, eRel) * step(eRel, -0.3) * step(4.0, L);
    float win = bBox(p, vec2(-hw, wy0), vec2(hw, wy1), aa) * ok;
    if (church) { float ry = wy1 - hw; float arch = 1.0 - smoothstep(hw - aa.x, hw + aa.x, length(vec2(px, max(py - ry, 0.0)))); win *= arch; }
    float frame = clamp(bBox(p, vec2(-hw - 0.1, wy0 - 0.12), vec2(hw + 0.1, wy1 + 0.08), aa) * ok - win, 0.0, 1.0);
    float shut = 0.0;
    if (resid && seed > 0.3 && !shop) shut = bBox(vec2(abs(px), py), vec2(hw + 0.12, wy0), vec2(hw + 0.12 + hw * 0.95, wy1), aa) * ok;
    // ---- Tyrolean wood: farm upper floors, gables of some houses; balconies with geraniums
    float wood = 0.0;
    if (farm && hAG > floorH + 0.05) wood = 1.0;
    if (((style > 0.5 && style < 1.5) || farm) && seed < 0.45 && eRel > 0.02) wood = 1.0;
    vec3 woodCol = mix(vec3(0.13, 0.07, 0.035), vec3(0.24, 0.14, 0.07), min(seed / 0.45, 1.0)) * (0.85 + 0.3 * smoothstep(0.35, 0.5, abs(fract(u * 4.0) - 0.5)));
    float balc = 0.0, flowers = 0.0;
    if ((farm || (resid && seed < 0.6)) && wN.z > 0.3 && L > 6.0 && eaveH > floorH + 2.4) {
      float bfi = floor((hAG - 0.0) / floorH);
      float by = hAG - floorH;   // first-floor balcony
      balc = bBox(vec2(u, by), vec2(0.7, -0.05), vec2(L - 0.7, 1.05), aa);
      float fl = bBox(vec2(u, by), vec2(0.7, 0.95), vec2(L - 0.7, 1.4), aa) * step(seed, 0.5);
      float blob = bHash(vec3(floor(u * 5.0), floor(by * 9.0), seed * 13.0));
      flowers = fl * step(0.35, blob);
    }
    // ---- compose
    vec3 c = col;
    c = mix(c, woodCol, wood);
    vec3 frameCol = farm || resid ? vec3(0.8) : vec3(0.12, 0.13, 0.14);
    if (style > 6.5 && style < 7.5) frameCol = vec3(0.2);
    vec3 shutCol = mix(vec3(0.05, 0.12, 0.05), vec3(0.16, 0.07, 0.03), step(0.65, seed));
    c = mix(c, shutCol, shut * (1.0 - win));
    c = mix(c, frameCol, frame);
    // glass: dark, glossy, reflects the sky; some curtains
    vec3 glass = mix(vec3(0.012, 0.016, 0.02), vec3(0.25, 0.22, 0.18), step(0.8, bHash(vec3(ci + 3.1, fi, seed * 31.0))) * 0.35);
    c = mix(c, glass, win);
    float blown = win * step(bHash(vec3(ci + 7.3, fi + 1.7, seed * 41.0)), dmg * 1.25 - 0.1);   // blown-out windows
    c = mix(c, vec3(0.006, 0.005, 0.004), blown);
    emis += vec3(2.4, 0.8, 0.2) * blown * step(0.55, dmg) * step(bHash(vec3(ci, fi + 9.0, seed * 7.0)), 0.45) * bDm.y * flick * (1.0 + uNight);
    float balRail = 0.8 + 0.4 * step(0.5, fract(u * 6.0));
    c = mix(c, vec3(0.1, 0.055, 0.028) * balRail, balc);
    vec3 flowerCol = mix(vec3(0.75, 0.04, 0.03), vec3(0.85, 0.15, 0.35), step(0.75, bHash(vec3(floor(u * 5.0), 1.0, seed))));
    c = mix(c, mix(vec3(0.05, 0.15, 0.03), flowerCol, step(0.55, bHash(vec3(floor(u * 9.0), floor(hAG * 11.0), 2.0)))), flowers);
    // reflections in the glass
    vec3 Rv = reflect(V, wN);
    float fres = 0.04 + 0.96 * pow(1.0 - max(dot(-V, wN), 0.0), 5.0);
    emis += bSky(Rv) * (0.06 + 0.5 * fres) * (win - blown) * (1.0 - balc) * day * detail;
    rough = mix(rough, 0.12, win);
    // distance: windows become an average darkening
    float cover = style > 0.5 && style < 8.5 && !tower ? 0.16 : 0.0;
    vec3 far = mix(col, vec3(0.03), cover);
    far = mix(far, woodCol, wood);
    far = mix(far, vec3(0.006), cover * dmg);
    col = mix(far, c, detail);
    // ---- ambient occlusion: ground contact, corners, under the eaves
    float ao = mix(0.5, 1.0, smoothstep(-0.8, 2.6, hAG));
    ao *= mix(0.7, 1.0, smoothstep(0.0, 1.1, min(u, L - u)));
    ao *= 1.0 - 0.35 * pitched * smoothstep(-1.8, 0.15, eRel);
    col *= ao;
    // ---- night: lit windows, floodlit churches, warm street glow at the base
    if (uNight > 0.001) {
      float lr = bHash(vec3(ci + 0.37, fi + 5.1, seed * 53.0));
      float litP = church ? 0.25 : (style > 6.5 && style < 7.5 ? 0.3 : 0.42);
      float lit = step(lr, litP);
      vec3 lc = mix(vec3(1.0, 0.55, 0.22), vec3(1.0, 0.8, 0.52), bHash(vec3(ci, fi * 3.0, seed)));
      if (bHash(vec3(ci, fi, seed + 4.0)) > 0.93) lc = vec3(0.45, 0.6, 1.0);
      float wl = mix(cover * litP * 1.4, win * lit, detailE) * (1.0 - blown);
      if (shop) wl = win * 0.9;
      emis += lc * wl * uNight * (1.6 + 1.6 * lr / litP);
      emis += vec3(1.0, 0.5, 0.18) * 0.22 * uNight * exp(-max(hAG + 0.8, 0.0) / 2.0);
      if (church || tower) emis += diffuseColor.rgb * vec3(1.0, 0.8, 0.55) * uNight * 0.35 * (1.0 - smoothstep(0.0, 45.0, hAG) * 0.6);
      if (tower) {   // clock face
        vec2 cp = vec2(u - L * 0.5, eRel + 7.0);
        emis += vec3(1.0, 0.85, 0.5) * uNight * 1.5 * (1.0 - smoothstep(1.1, 1.25, length(cp)));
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
    float row = fract(hAG / 0.34);
    float aaR = fwidth(hAG / 0.34) * 1.5;
    float tile = mix(0.72, 1.0, smoothstep(0.0, 0.22 + aaR, row));
    vec2 te = normalize(vec2(-wN.z, wN.x) + 1e-5);
    float along = dot(vBW.xz, te) / 0.3 + 0.5 * mod(floor(hAG / 0.34), 2.0);
    float aaC = fwidth(along) * 1.5;
    tile *= mix(0.86, 1.0, smoothstep(0.0, 0.12 + aaC, fract(along)));
    float n1 = bHash(floor(vBW * vec3(0.5, 0.5, 0.5)));
    float var = mix(0.95, 1.05, bHash(floor(vBW * 0.08) + 7.0));
    col *= mix(1.0, tile * var, slope * detail);
    col *= mix(1.0, 0.94 + 0.12 * n1, (1.0 - slope) * detail);   // gravel / membranes on flat roofs
    rough = mix(0.88, 0.75, slope);
    // ridge / eave lines a touch lighter/darker
    col *= 1.0 - 0.18 * (1.0 - smoothstep(0.0, 0.35, abs(eRel))) * slope;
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
  totalEmissiveRadiance += emis;
}
`;

function makeMaterial(sink = false) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 });
  m.shadowSide = THREE.BackSide;   // closed volumes: avoids shadow acne on lit facades/roofs
  const atm = typeof SKY.ATMOS_GLSL === 'string' && SKY.ATMOS_GLSL.includes('atmSky') ? SKY.ATMOS_GLSL : null;
  m.onBeforeCompile = sh => {
    sh.uniforms.uNight = uniforms.uNight; sh.uniforms.uSinkR = uniforms.uSinkR;
    sh.uniforms.uDmg = uniforms.uDmg; sh.uniforms.uDmgN = uniforms.uDmgN; sh.uniforms.uDmgNow = uniforms.uDmgNow;
    if (sink) sh.vertexShader = '#define B_SINK\n' + sh.vertexShader;
    if (SKY.ATM_UNIFORMS && atm && !sh.fragmentShader.includes('#define ATM_U')) {   // live time-of-day atmosphere uniforms
      Object.assign(sh.uniforms, SKY.ATM_UNIFORMS); sh.fragmentShader = '#define ATM_U\n' + sh.fragmentShader;
    }
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + SHADER_VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + SINK_VERT)
      .replace('#include <project_vertex>', '#include <project_vertex>\nvBA = bAttr; vBC = bCode; vBW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + (atm ? '#define B_ATMOS\n' + atm : '') + SHADER_FRAG_PARS)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + SHADER_FRAG_MAIN);
  };
  m.customProgramCacheKey = () => 'tirol-buildings-v2' + (sink ? 's' : '');
  m.userData.atmWrapped = true;   // we inject the atmosphere uniforms ourselves
  return m;
}

// ---------------------------------------------------------------- spatial index for other modules
function buildIndex(list) {
  const G = 100, grid = new Map();
  for (let i = 0; i < list.length; i++) {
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
      if (inPoly(b.pts, x, z)) m = b.top;
    }
    return m;
  };
  return { list, grid, cellSize: G, query, topAt };
}

// ---------------------------------------------------------------- mesh from the geometry writer (P/NR/CL/AT/CD/IX, origin OX/OZ)
// The CPU copies of the attributes are dropped once uploaded (perf.preupload uploads a cell ahead of its visibility range);
// nothing reads building geometry back (collisions / queries use the footprints).
const freeOnUpload = function () { this.array = null; };
function writerMesh(variant, half) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P.slice(0, 3 * nv), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(NR.slice(0, 3 * nv), 3, true));
  g.setAttribute('color', new THREE.BufferAttribute(CL.slice(0, 3 * nv), 3, true));
  g.setAttribute('bAttr', new THREE.BufferAttribute(AT.slice(0, 4 * nv), 4, false));
  g.setAttribute('bCode', new THREE.BufferAttribute(CD.slice(0, 4 * nv), 4, false));
  g.setIndex(new THREE.BufferAttribute(nv < 65536 ? new Uint16Array(IX.subarray(0, ni)) : IX.slice(0, ni), 1));
  g.computeBoundingSphere();
  for (const k in g.attributes) g.attributes[k].onUpload(freeOnUpload);
  g.index.onUpload(freeOnUpload);
  const mesh = new THREE.Mesh(g, variant === 'small' ? MAT.small : MAT.big);
  mesh.position.set(OX, 0, OZ);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.userData.center = new THREE.Vector3(OX, 0, OZ); mesh.userData.variant = variant; mesh.userData.half = half;
  mesh.userData.tris = ni / 3;
  mesh.visible = false;   // update() decides
  ctx.scene.add(mesh); meshes.push(mesh);
  ctx.perf?.preupload?.(mesh);   // built just ahead of its range: to the GPU now (budgeted), then the CPU copy goes
  return mesh;
}

// ---------------------------------------------------------------- Bavarian rows (north of the core map): streamed per z12 tile
// data/bld/TX_TY.bin (tools/encode_buildings.py --region; index data/bld/index.json): a tile's footprints are fetched,
// decoded and prepared (time-sliced) when the camera (or the look-ahead point, world.stream.ahead) comes within the far-LOD
// range + 2.5 km; each tile = 2 x 2 cells (~3.3 km) whose geometry variants (far boxes / near / small) are built only inside
// their own visibility range (+ margin) and disposed again past it (+ hysteresis); tiles out of range drop their records.
// Work runs in update() with a per-frame budget (one job at a time: the geometry writer is shared with the core build,
// which finishes first). Queries: ctx.buildings.query / topAt include loaded region tiles; regionTopAt / regionHit are used by
// environment.js for collisions north of world.CORE_Z0.
const REG = { tiles: new Map(), list: [], job: null, scanT: 0, budget: 3, stats: { loaded: 0, dropped: 0, cells: 0, cellsDropped: 0, resident: 0, tris: 0, ms: 0 } };   // stats.tris = resident building triangles (core + Bavaria)
let RW = null, RTILE = 0;
function regionInit(world) {
  RW = world; RTILE = world.WM / world.NCX;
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
    if (inPoly(b.pts, x, z) || (pad > 0 && x >= b.x0 - pad && x <= b.x1 + pad && z >= b.z0 - pad && z <= b.z1 + pad)) return true;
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
// decode a tile file -> raw records (same fields as decode())
function decodeTile(t, buf) {
  const dv = new DataView(buf), n = dv.getUint32(4, true), ox = dv.getFloat32(8, true), oz = dv.getFloat32(12, true), out = [];
  let o = 16;
  for (let k = 0; k < n; k++) {
    const np = dv.getUint8(o), type = dv.getUint8(o + 1), h = dv.getUint16(o + 2, true) / 10, eave = dv.getUint16(o + 4, true) / 10;
    const roof = dv.getUint8(o + 6), flags = dv.getUint8(o + 7), levels = dv.getUint8(o + 8); o += 10;
    let rc = null, wc = null;
    if (flags & 2) { rc = [dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2)]; o += 3; }
    if (flags & 4) { wc = [dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2)]; o += 3; }
    const pts = new Float64Array(2 * np);
    for (let i = 0; i < np; i++, o += 4) { pts[2 * i] = ox + dv.getInt16(o, true) / 4; pts[2 * i + 1] = oz + dv.getInt16(o + 2, true) / 4; }
    out.push({ pts, type, h, eave, roof, flags, levels, rc, wc, id: 3e6 + t.idx * 1e5 + k });
  }
  return out;
}
function* prepareTileJob(t, raw) {
  const list = [];
  for (let i = 0; i < raw.length; i++) { if (prepare(raw[i], RW)) list.push(raw[i]); if ((i & 63) === 63) yield; }
  list.push(...synthTowers(list, RW)); yield;
  styleAll(list); yield;
  roofColours(list);
  t.list = list; t.index = buildIndex(list); yield;
  // 2 x 2 cells
  const h = RTILE / 2;
  t.cells = [];
  for (let b = 0; b < 2; b++) for (let a = 0; a < 2; a++) {
    const x0 = t.x0 + a * h, z0 = t.z0 + b * h;
    t.cells.push({ x0, z0, x1: x0 + h, z1: z0 + h, cx: x0 + h / 2, cz: z0 + h / 2, big: [], small: [], mesh: { near: null, small: null, far: null }, d: 1e9 });
  }
  for (const bd of list) {
    const c = t.cells[(bd.cz >= t.z0 + h ? 2 : 0) + (bd.cx >= t.x0 + h ? 1 : 0)];
    (bd.area < SMALL_AREA && bd.h < 13 && bd.type !== 4 ? c.small : c.big).push(bd);
  }
  t.state = 3; REG.stats.loaded++;
}
function* cellJob(t, c, variant) {
  const bs = variant === 'small' ? c.small : c.big;
  nv = ni = 0; OX = c.cx; OZ = c.cz; cur = {};
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i]; cur.style = b.style; cur.seed = b.seed; cur.fh = b.fh; emitBuilding(b, variant === 'far');
    if ((i & 15) === 15) { yield; OX = c.cx; OZ = c.cz; }
  }
  if (ni && t.state === 3) { c.mesh[variant] = writerMesh(variant, c.half ?? RTILE / 4); REG.stats.cells++; REG.stats.tris += ni / 3; REG.stats.resident++; }
  else c.mesh[variant] = 'empty';
}
function dropCellMesh(c, v) {
  const m = c.mesh[v]; c.mesh[v] = null;
  if (!m || m === 'empty') return;
  ctx.scene.remove(m); const i = meshes.indexOf(m); if (i >= 0) meshes.splice(i, 1);
  REG.stats.tris -= m.userData.tris; m.geometry.dispose(); REG.stats.cellsDropped++; REG.stats.resident--;
}
function dropTile(t) {
  if (t.cells) for (const c of t.cells) for (const v of ['near', 'small', 'far']) dropCellMesh(c, v);
  t.cells = null; t.list = null; t.index = null; t.state = 0; REG.stats.dropped++;
  if (REG.job?.t === t) REG.job = null;
}
const VARS = ['far', 'near', 'small'];
const REGION_FAR = { low: 4500, medium: 6000, high: 9000 };
const BUDGET_TRIS = { low: 1.5e6, medium: 3.5e6, high: 6e6 };
function regionUpdate(dt, farR, nearR, sinkR) {
  if (!RW || (!REG.list.length && !REG.core)) return;
  const cam = ctx.camera.position, ah = RW.stream?.ahead || cam;
  // Bavarian tiles (Munich: 30-40 k buildings per tile): far range capped (REGION_FAR) and a triangle budget for all built
  // building geometry (BUDGET_TRIS by quality): over it, far cells beyond 4 km are neither built nor kept
  const q = ctx.quality?.level || 'medium', budget = BUDGET_TRIS[q] || BUDGET_TRIS.medium, over = REG.stats.tris > budget * 0.85, overDrop = REG.stats.tris > budget;   // (hysteresis)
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
        for (const v of VARS) {
          const lim = v === 'far' && over ? 4000 : R[v];
          if (!c.mesh[v] && c.d < lim + 1500 && !(v === 'far' && over && c.d > 4000)) { const p = c.d - (v === 'far' ? 0 : 2000); if (p < bestP) { bestP = p; best = { t, c, v, kind: 'cell' }; } }
          else if (c.mesh[v] && c.d > (v === 'far' && overDrop ? 5500 : R[v] + 4500)) dropCellMesh(c, v);
        }
      }
    }
    if (best?.kind === 'load') {
      const t = best.t; t.state = 1;
      fetch(`data/bld/${t.key}.bin`).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
        .then(buf => { if (t.state !== 1) return; t.state = 2; t.raw = decodeTile(t, buf); })
        .catch(e => { console.warn('buildings tile', t.key, e); t.state = 4; });
    } else if (best) REG.job = { t: best.t, c: best.c, it: cellJob(best.t, best.c, best.v) };
    if (!REG.job) for (const t of REG.list) if (t.state === 2 && t.raw) { REG.job = { t, it: prepareTileJob(t, t.raw) }; t.raw = null; break; }
  }
  if (!REG.job || !coreDone) return;
  const t0 = performance.now(), urgent = (REG.job.c?.d ?? REG.job.t.d) < nearR ? 2 : 1;
  while (REG.job && performance.now() - t0 < REG.budget * urgent) {
    if (REG.job.it.next().done) { REG.job = null; REG.scanT = 0; }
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
  ctx.buildings = withRegion(buildIndex(list));   // queries work before the geometry is finished
  await pause();

  // ---- cells (3 km; big buildings and small ones separately: the small set has a distance LOD). The geometry is NOT built
  // here any more: like the Bavarian tiles, each cell's variants are built when the camera comes within their range and
  // disposed past it (regionUpdate). The core is one always-loaded pseudo tile.
  MAT.big = makeMaterial(); MAT.small = makeMaterial(true);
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

function styleAll(list) {
  // ---- per-building appearance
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
    if (old && (b.type === 0 || b.type === 1)) { style = 6; fh = 3.6; wall = OLDTOWN[Math.floor(r2 * OLDTOWN.length)]; }
    if (tower) style = 5;
    if (b.levels && b.eave > 3) fh = Math.max(2.5, Math.min(6, b.eave / b.levels));
    if (b.wc) wall = b.wc;
    b.style = style; b.fh = Math.round(fh * 10);
    b.wallCol = wall.map(v => Math.round(s2l(v) * 255));
    b.overhang = b.type === 0 || b.type === 3 ? 0.9 : b.type === 1 ? 0.5 : b.type === 5 ? 0.3 : 0.4;
    if (tower || b.area < 20) b.overhang = 0;
    b.soffitCol = b.type === 0 || b.type === 3 ? [26, 14, 7] : b.wallCol;
    b.x0 = Infinity; b.x1 = -Infinity; b.z0 = Infinity; b.z1 = -Infinity;
    for (let i = 0; i < b.n; i++) { const x = b.world[2 * i], z = b.world[2 * i + 1]; b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.z0 = Math.min(b.z0, z); b.z1 = Math.max(b.z1, z); }
    b.pts = b.world; b.top = b.g0 + b.h;
  }
}

function roofColours(list) {
  for (const b of list) {
    let c = b.rc;     // tagged or photo-sampled (tools/encode_buildings.py)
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
  // LOD range for small buildings from ctx.quality (performance module, optional)
  const q = ctx.quality, lod = q?.buildingLodDist;
  const lvl = typeof q === 'string' ? q : q?.level;
  const sinkR = Number.isFinite(lod) ? Math.min(4500, Math.max(1800, lod * 0.35)) : lvl === 'low' ? 1800 : lvl === 'medium' ? 3200 : 4500;
  const farR = Number.isFinite(lod) ? lod : 16000;                       // perf.js buildingLodDist 4.5 / 9 / 16 km
  const det = q?.buildingDetail ?? (lvl === 'low' ? 0 : lvl === 'medium' ? 1 : 2);
  const nearR = [1500, 3000, 4500][Math.max(0, Math.min(2, det | 0))];   // full roofs / overhangs inside, boxes outside
  uniforms.uSinkR.value = sinkR;
  regionUpdate(dt, farR, nearR, sinkR);
  // blast damage circles (damage.js): newest first, near the camera only
  const Dm = ctx.damage; let nd = 0;
  if (Dm?.areas?.length) for (let i = Dm.areas.length - 1; i >= 0 && nd < MAX_DMG; i--) {
    const a = Dm.areas[i];
    if (Math.abs(a.x - cam.position.x) > 12000 || Math.abs(a.z - cam.position.z) > 12000) continue;
    uniforms.uDmg.value[nd++].set(a.x, a.z, a.r, a.t);
  }
  uniforms.uDmgN.value = nd; uniforms.uDmgNow.value = Dm?.now ?? 0;
  for (const m of meshes) {
    const c = m.userData.center;
    const hs = m.userData.half;
    const dx = Math.max(0, Math.abs(c.x - cam.position.x) - hs), dz = Math.max(0, Math.abs(c.z - cam.position.z) - hs);
    const d = Math.sqrt(dx * dx + dz * dz);   // (Math.hypot is ~10x slower and allocates)
    const v = m.userData.variant;
    m.visible = v === 'small' ? d < sinkR : v === 'near' ? d < nearR : d >= nearR && d < farR;
    // upload the cell's geometry one cell before it can become visible (perf.js budgets the bytes per frame), not in the
    // frame it first enters the view (turning towards a new town = 10+ MB of buffers in one frame)
    if (!m.userData.pre && d < (v === 'small' ? sinkR : v === 'near' ? nearR : farR) + CELL) { m.userData.pre = true; ctx.perf?.preupload?.(m); }
  }
}
