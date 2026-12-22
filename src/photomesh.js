// Photomesh (PROTOTYPE, opt-in): near-field "2.5D photogrammetry" around the camera.
//
//  · Source: Land Tirol airborne laser DOM (digital surface model, 50 cm native, CC BY 4.0) streamed at runtime from the
//    Land Tirol WCS (sends CORS headers for any origin; gzip transfer) + basemap.at orthophoto tiles (CORS, z17–z19).
//  · Tiles = the laser tile grid of tools/fetch_laser.py (0.004° × 0.003° ≈ 303 × 334 m). Three LODs by camera distance:
//    L0 513² samples (≈ 0.6 m), L1 257² (≈ 1.2 m), L2 129² (≈ 2.4 m), each simplified in a Web Worker with an RTIN
//    (right-triangulated irregular network, Martini-style) to a per-tile triangle budget (error threshold found by bisection),
//    so flat roads/fields cost few triangles and roof edges / tree crowns keep the detail. Skirts hide LOD cracks.
//  · Heights: y = DOM + (base terrain − low-passed DGM) → the laser ground coincides with the 26 m game terrain at ~30 m
//    scale (buildings sit where the extruded buildings / trees / physics expect them) and is clamped ≥ base + 0.3 m
//    (the base terrain never pokes through). Water (ctx.water mask) without a bridge above it is pushed under the base
//    terrain, so water.js keeps drawing the Inn; DOM bridges stay.
//  · Facades: a 2.5D surface turns walls into vertical smears of the roof photo. Wall triangles (flat normal steeper than
//    ~60°) next to an OSM footprint (ctx.buildings) get the building's facade colour (same palette as buildings.js), a
//    window grid (rows from the laser height above ground, columns along the smoothed wall direction, faded by pixel
//    footprint) and ground AO; elsewhere (tree crowns, cliffs) the photo stays. Vertex AO = local openness of the DOM.
//  · Lighting/haze: same model as the terrain shader (sky.js ATMOS_GLSL: relit photo, terrain sun-shadow, aerial perspective).
//  · Blending: per-tile dithered fade (0.5 s) in/out and dithered cross-fade between LODs. The extruded buildings and the
//    instanced trees are hidden inside covered tiles with the complementary dither, through a tile-coverage texture
//    (exact tile edges, see PM_GLSL) that this module patches into their materials (wrapping their onBeforeCompile) while
//    the photomesh is on. Other modules: ctx.photomesh.covers(x, z) / coverAt(x, z) (0..1), patchMaterial(mat).
//  · Performance: everything heavy (WCS GeoTIFF fetch + own TIFF reader, ortho fetch + compose on an OffscreenCanvas, height
//    correction, normals, AO, footprint raster, RTIN, attributes) runs in 2 workers; the main thread only uploads (≤ 1 tile
//    per frame, time-budgeted) and animates fades. Triangle budget: 'high' 1.5 M, 'medium' 0.7 M, 'low' off.
//    Hidden-tile LRU; tiles are re-requested from the HTTP cache otherwise.
// Toggle: key 0 (Digit0; K is the Cobra manoeuvre in flight.js), or URL ?photomesh=1 (default OFF). ?pmdebug tints tiles by LOD (red L0, green L1, blue L2).
import { ctx, THREE } from './ctx.js';
import { ATMOS_GLSL, ATM_UNIFORMS, LOOK } from './sky.js';
import { L } from './i18n.js';

const Q = new URLSearchParams(location.search);
const DEBUG = Q.has('pmdebug');
const TW = 0.004, TH = 0.003;          // tile size in degrees (= tools/fetch_laser.py)
const FADE_S = 0.5, LIFT = 0.3;
// per quality: distance limits (m, 3D distance camera -> tile box) for L0/L1/L2, triangle target per tile, ortho zoom and
// max texture edge per LOD, global triangle budget, jobs in flight, hidden-tile LRU size, upload budget (ms per frame)
const LODS = [{ G: 513 }, { G: 257 }, { G: 129 }];
const CONFIG = {
  high: { r: [220, 520, 1100], tri: [160000, 40000, 8000], zoom: [19, 18, 17], tex: [1536, 1024, 512], budget: 1.5e6, inflight: 6, lru: 24, ms: 4 },
  medium: { r: [150, 400, 800], tri: [90000, 22000, 5000], zoom: [18, 18, 17], tex: [1024, 1024, 512], budget: 0.7e6, inflight: 4, lru: 16, ms: 3 },
};

// ================================================================================================ worker (inlined)
function workerMain() {
  const DEG = Math.PI / 180, LIFT = 0.3;   // (self-contained: runs from a Blob URL)
  const WCS = 'https://gis.tirol.gv.at/arcgis/services/Service_Public/terrain/MapServer/WCSServer?service=WCS&version=1.0.0' +
    '&request=GetCoverage&CRS=EPSG:4326&RESPONSE_CRS=EPSG:4326&FORMAT=GeoTIFF';
  const PHOTO = (z, x, y) => `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/${z}/${y}/${x}.jpeg`;
  let W, H, cell, WM, DM, X0 = 0, Z0 = 0, hts, B, MN, MS, wm = null, wmW = 0, wmH = 0;
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * DEG / 2));
  const lonToX = lon => X0 + (lon - B.west) / (B.east - B.west) * WM;
  const latToZ = lat => Z0 + (MN - mercY(lat)) / (MN - MS) * DM;
  // exact height of the rendered terrain triangle mesh (same diagonal split as world.buildTerrain / buildings.js)
  function baseTri(x, z) {
    let fi = (x - X0) / cell - 0.5, fj = (z - Z0) / cell - 0.5;
    fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
    const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
    if (a + b <= 1) return hts[k] + (hts[k + 1] - hts[k]) * a + (hts[k + W] - hts[k]) * b;
    return hts[k + W + 1] + (hts[k + W] - hts[k + W + 1]) * (1 - a) + (hts[k + 1] - hts[k + W + 1]) * (1 - b);
  }
  const isWater = (x, z) => {
    if (!wm) return false;
    const i = Math.floor((x - X0) / WM * wmW), j = Math.floor((z - Z0) / DM * wmH);
    return i >= 0 && j >= 0 && i < wmW && j < wmH && wm[j * wmW + i] > 127;
  };

  // ---- minimal TIFF reader: uncompressed float32 (or int16/uint16), strips or tiles, either byte order
  function readTiff(buf) {
    const dv = new DataView(buf), le = dv.getUint16(0) === 0x4949;
    const u16 = o => dv.getUint16(o, le), u32 = o => dv.getUint32(o, le);
    if (u16(2) !== 42) throw new Error('not a TIFF');
    const ifd = u32(4), n = u16(ifd), tags = {};
    const SZ = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4, 12: 8, 16: 8 };
    for (let e = 0; e < n; e++) {
      const o = ifd + 2 + 12 * e, tag = u16(o), type = u16(o + 2), cnt = u32(o + 4), sz = (SZ[type] || 1) * cnt;
      const at = sz <= 4 ? o + 8 : u32(o + 8), vals = [];
      if (type === 3 || type === 4) for (let k = 0; k < Math.min(cnt, 65536); k++) vals.push(type === 3 ? u16(at + 2 * k) : u32(at + 4 * k));
      tags[tag] = vals;
    }
    const w = tags[256][0], h = tags[257][0], bps = (tags[258] || [32])[0], comp = (tags[259] || [1])[0], fmt = (tags[339] || [bps === 32 ? 3 : 1])[0];
    if (comp !== 1) throw new Error('compressed TIFF ' + comp);
    const out = new Float32Array(w * h), bpp = bps / 8;
    const rd = bps === 32 && fmt === 3 ? o => dv.getFloat32(o, le) : bps === 16 ? (fmt === 2 ? o => dv.getInt16(o, le) : o => dv.getUint16(o, le)) : o => dv.getFloat32(o, le);
    if (tags[322]) {                       // tiled
      const tw = tags[322][0], th = tags[323][0], offs = tags[324], across = Math.ceil(w / tw);
      offs.forEach((off, t) => {
        const ox = (t % across) * tw, oy = Math.floor(t / across) * th;
        for (let y = 0; y < th && oy + y < h; y++) for (let x = 0; x < tw && ox + x < w; x++) out[(oy + y) * w + ox + x] = rd(off + (y * tw + x) * bpp);
      });
    } else {                               // strips
      const offs = tags[273], rps = (tags[278] || [h])[0];
      offs.forEach((off, s) => {
        for (let y = 0; y < rps && s * rps + y < h; y++) for (let x = 0; x < w; x++) out[(s * rps + y) * w + x] = rd(off + (y * w + x) * bpp);
      });
    }
    return { w, h, data: out };
  }
  let netBytes = 0;
  async function coverage(cov, lon0, lat0, lon1, lat1, w, h) {
    const url = `${WCS}&COVERAGE=${cov}&BBOX=${lon0.toFixed(7)},${lat0.toFixed(7)},${lon1.toFixed(7)},${lat1.toFixed(7)}&WIDTH=${w}&HEIGHT=${h}`;
    let err;
    for (let a = 0; a < 3; a++) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = await r.arrayBuffer();
        netBytes += buf.byteLength * 0.6;   // the WCS gzips float32 to ~55–65 % (fetch only exposes the decoded size)
        const t = readTiff(buf);
        if (t.w !== w || t.h !== h) throw new Error(`size ${t.w}x${t.h}`);
        return t.data;
      } catch (e) { err = e; await new Promise(r => setTimeout(r, 800 * (a + 1))); }
    }
    throw err;
  }
  const dgmCache = new Map();
  const DG = 33, DGB = 2;   // coarse DGM: 33 nodes per tile side (~10 m) + 2 border nodes
  function dgmFor(tx, ty) {
    const key = tx + ',' + ty;
    if (!dgmCache.has(key)) {
      const lon0 = tx * TW, lat0 = ty * TH, dl = TW / (DG - 1), dp = TH / (DG - 1), n = DG + 2 * DGB;
      const p = coverage('Gelaendemodell_50cm_M28', lon0 - (DGB + 0.5) * dl, lat0 - (DGB + 0.5) * dp, lon0 + TW + (DGB + 0.5) * dl, lat0 + TH + (DGB + 0.5) * dp, n, n);
      p.catch(() => dgmCache.delete(key));
      dgmCache.set(key, p);
      if (dgmCache.size > 400) dgmCache.delete(dgmCache.keys().next().value);
    }
    return dgmCache.get(key);
  }
  // orthophoto for a lon/lat rectangle at zoom z: native tiles composed, then cropped exactly to the rectangle
  async function ortho(lon0, lat0, lon1, lat1, z, maxPx) {
    const n = 2 ** z * 256, px = lon => (lon + 180) / 360 * n, py = lat => (1 - mercY(lat) / Math.PI) / 2 * n;
    const X0 = px(lon0), X1 = px(lon1), Y0 = py(lat1), Y1 = py(lat0);
    const tx0 = Math.floor(X0 / 256), tx1 = Math.floor((X1 - 1e-6) / 256), ty0 = Math.floor(Y0 / 256), ty1 = Math.floor((Y1 - 1e-6) / 256);
    const cv = new OffscreenCanvas((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256), g = cv.getContext('2d');
    g.fillStyle = '#5f6656'; g.fillRect(0, 0, cv.width, cv.height);
    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push((async () => {
      for (let a = 0; a < 2; a++) {
        try {
          const r = await fetch(PHOTO(z, tx, ty)); if (!r.ok) return;
          const blob = await r.blob(); netBytes += blob.size;
          const bm = await createImageBitmap(blob);
          g.drawImage(bm, (tx - tx0) * 256, (ty - ty0) * 256); bm.close(); return;
        } catch (e) { await new Promise(r => setTimeout(r, 500)); }
      }
    })());
    await Promise.all(jobs);
    const sw = X1 - X0, sh = Y1 - Y0, s = Math.min(1, maxPx / Math.max(sw, sh));
    const ow = Math.max(4, Math.round(sw * s / 4) * 4), oh = Math.max(4, Math.round(sh * s / 4) * 4);
    const out = new OffscreenCanvas(ow, oh), og = out.getContext('2d');
    og.imageSmoothingQuality = 'high';
    og.drawImage(cv, X0 - tx0 * 256, Y0 - ty0 * 256, sw, sh, 0, 0, ow, oh);
    return out.transferToImageBitmap();
  }

  // ---- RTIN (Martini-style) on a (2^k+1)² grid
  const rtinCache = new Map();
  function rtinCoords(size) {
    if (rtinCache.has(size)) return rtinCache.get(size);
    const ts = size - 1, nT = ts * ts * 2 - 2, coords = new Uint16Array(nT * 4);
    for (let i = 0; i < nT; i++) {
      let id = i + 2, ax = 0, ay = 0, bx = 0, by = 0, cx = 0, cy = 0;
      if (id & 1) { bx = by = cx = ts; } else { ax = ay = cy = ts; }
      while ((id >>= 1) > 1) {
        const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
        if (id & 1) { bx = ax; by = ay; ax = cx; ay = cy; } else { ax = bx; ay = by; bx = cx; by = cy; }
        cx = mx; cy = my;
      }
      const k = i * 4; coords[k] = ax; coords[k + 1] = ay; coords[k + 2] = bx; coords[k + 3] = by;
    }
    const r = { coords, nT, nP: nT - ts * ts };
    rtinCache.set(size, r); return r;
  }
  function rtinErrors(Y, size) {
    const { coords, nT, nP } = rtinCoords(size), err = new Float32Array(size * size);
    for (let i = nT - 1; i >= 0; i--) {
      const k = i * 4, ax = coords[k], ay = coords[k + 1], bx = coords[k + 2], by = coords[k + 3];
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1, cx = mx + my - ay, cy = my + ax - mx;
      const mid = my * size + mx, e = Math.abs((Y[ay * size + ax] + Y[by * size + bx]) / 2 - Y[mid]);
      let m = Math.max(err[mid], e);
      if (i < nP) m = Math.max(m, err[((ay + cy) >> 1) * size + ((ax + cx) >> 1)], err[((by + cy) >> 1) * size + ((bx + cx) >> 1)]);
      err[mid] = m;
    }
    return err;
  }
  function rtinMesh(err, size, maxErr) {
    const ts = size - 1, vmap = new Int32Array(size * size);
    let nv = 0, nt = 0;
    const count = (ax, ay, bx, by, cx, cy) => {
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
      if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && err[my * size + mx] > maxErr) { count(cx, cy, ax, ay, mx, my); count(bx, by, cx, cy, mx, my); }
      else {
        if (!vmap[ay * size + ax]) vmap[ay * size + ax] = ++nv;
        if (!vmap[by * size + bx]) vmap[by * size + bx] = ++nv;
        if (!vmap[cy * size + cx]) vmap[cy * size + cx] = ++nv;
        nt++;
      }
    };
    count(0, 0, ts, ts, ts, 0); count(ts, ts, 0, 0, 0, ts);
    return { vmap, nv, nt };
  }
  function rtinCount(err, size, maxErr) {
    const ts = size - 1; let nt = 0;
    const count = (ax, ay, bx, by, cx, cy) => {
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
      if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && err[my * size + mx] > maxErr) { count(cx, cy, ax, ay, mx, my); count(bx, by, cx, cy, mx, my); }
      else nt++;
    };
    count(0, 0, ts, ts, ts, 0); count(ts, ts, 0, 0, 0, ts);
    return nt;
  }
  function rtinTriangles(err, size, maxErr, vmap, nt) {
    const ts = size - 1, tri = new Uint32Array(nt * 3); let n = 0;
    const emit = (ax, ay, bx, by, cx, cy) => {
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
      if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && err[my * size + mx] > maxErr) { emit(cx, cy, ax, ay, mx, my); emit(bx, by, cx, cy, mx, my); }
      else { tri[n++] = vmap[ay * size + ax] - 1; tri[n++] = vmap[by * size + bx] - 1; tri[n++] = vmap[cy * size + cx] - 1; }
    };
    emit(0, 0, ts, ts, ts, 0); emit(ts, ts, 0, 0, 0, ts);
    return tri;
  }

  function inPoly(P, o, n, x, z) {
    let c = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = P[o + 2 * i], zi = P[o + 2 * i + 1], xj = P[o + 2 * j], zj = P[o + 2 * j + 1];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
    }
    return c;
  }
  // box filter (radius r) of a N×N grid via an integral image
  function boxMean(A, N, r) {
    const S = new Float64Array((N + 1) * (N + 1)), out = new Float32Array(N * N);
    for (let j = 0; j < N; j++) { let row = 0; for (let i = 0; i < N; i++) { row += A[j * N + i]; S[(j + 1) * (N + 1) + i + 1] = S[j * (N + 1) + i + 1] + row; } }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const i0 = Math.max(0, i - r), i1 = Math.min(N, i + r + 1), j0 = Math.max(0, j - r), j1 = Math.min(N, j + r + 1);
      out[j * N + i] = (S[j1 * (N + 1) + i1] - S[j0 * (N + 1) + i1] - S[j1 * (N + 1) + i0] + S[j0 * (N + 1) + i0]) / ((i1 - i0) * (j1 - j0));
    }
    return out;
  }

  async function job(m) {
    const { tx, ty, G, zoom, texMax, target, foot } = m;
    const lon0 = tx * TW, lat0 = ty * TH, lon1 = lon0 + TW, lat1 = lat0 + TH;
    const dl = TW / (G - 1), dp = TH / (G - 1), N = G + 2;   // N: with a 1-sample border for normals
    const t0 = performance.now();
    const [dom, dgm, bitmap] = await Promise.all([
      coverage('Oberflaechenmodell_50cm_M28', lon0 - 1.5 * dl, lat0 - 1.5 * dp, lon1 + 1.5 * dl, lat1 + 1.5 * dp, N, N),
      dgmFor(tx, ty),
      ortho(lon0, lat0, lon1, lat1, zoom, texMax),
    ]);
    const tNet = performance.now();
    const x0 = lonToX(lon0), z0 = latToZ(lat1);   // tile origin = north-west corner
    const X = new Float64Array(N), Z = new Float64Array(N);
    for (let i = 0; i < N; i++) X[i] = lonToX(lon0 + (i - 1) * dl) - x0;
    for (let j = 0; j < N; j++) Z[j] = latToZ(lat1 - (j - 1) * dp) - z0;
    const sx = (X[N - 1] - X[0]) / (N - 1), sz = (Z[N - 1] - Z[0]) / (N - 1), sp = (sx + sz) / 2;
    // ---- low-passed DGM (3×3 box ≈ 30 m) -> offset to the game terrain on the coarse grid
    const DN = DG + 2 * DGB, ds = boxMean(dgm, DN, 1), off = new Float32Array(DN * DN);
    const dX = k => lonToX(lon0 + (k - DGB) * TW / (DG - 1)), dZ = k => latToZ(lat1 - (k - DGB) * TH / (DG - 1));
    for (let j = 0; j < DN; j++) for (let i = 0; i < DN; i++) {
      const v = ds[j * DN + i];
      off[j * DN + i] = v > -100 && v < 5000 ? baseTri(dX(i), dZ(j)) - v : 0;
    }
    const bil = (A, fi, fj) => {
      fi = Math.max(0, Math.min(DN - 1.001, fi)); fj = Math.max(0, Math.min(DN - 1.001, fj));
      const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * DN + i;
      return (A[k] * (1 - a) + A[k + 1] * a) * (1 - b) + (A[k + DN] * (1 - a) + A[k + DN + 1] * a) * b;
    };
    // ---- corrected heights Y (incl. border), height above ground HAG, base height
    const Y = new Float32Array(N * N), HAG = new Float32Array(N * N);
    let yMin = 1e9, yMax = -1e9;
    const cr = (G - 1) / (DG - 1);   // fine samples per coarse cell
    for (let j = 0; j < N; j++) {
      const fj = (j - 1) / cr + DGB;
      for (let i = 0; i < N; i++) {
        const fi = (i - 1) / cr + DGB, k = j * N + i, x = X[i] + x0, z = Z[j] + z0;
        const base = baseTri(x, z), h = dom[k], g = bil(dgm, fi, fj);
        const ok = h > -100 && h < 5000 && g > -100 && g < 5000;
        let y = ok ? h + bil(off, fi, fj) : base + LIFT;
        if (!(y >= base + LIFT)) y = base + LIFT;
        const hag = ok ? Math.max(0, h - g) : 0;
        if (hag < 3 && isWater(x, z)) y = base - 1.5;   // under the water.js surface (bridges: hag ≥ 3 m stay)
        Y[k] = y; HAG[k] = hag;
        if (y < yMin) yMin = y; if (y > yMax) yMax = y;
      }
    }
    // ---- footprints: building id per inner node (inside), then dilated by ~1.5 m (walls lie on the footprint edge)
    const bid = new Int32Array(N * N);
    const fp = [];   // {o, n, r, g, b, fh}
    if (foot && foot.length) {
      let o = 0;
      while (o < foot.length) {
        const n = foot[o], rec = { n, r: foot[o + 1], g: foot[o + 2], b: foot[o + 3], fh: foot[o + 4], o: o + 5 };
        fp.push(rec); o += 5 + 2 * n;
      }
      fp.forEach((b, id) => {
        let bx0 = 1e9, bx1 = -1e9, bz0 = 1e9, bz1 = -1e9;
        for (let q = 0; q < b.n; q++) { const x = foot[b.o + 2 * q], z = foot[b.o + 2 * q + 1]; bx0 = Math.min(bx0, x); bx1 = Math.max(bx1, x); bz0 = Math.min(bz0, z); bz1 = Math.max(bz1, z); }
        const i0 = Math.max(0, Math.floor((bx0 - X[0]) / sx)), i1 = Math.min(N - 1, Math.ceil((bx1 - X[0]) / sx));
        const j0 = Math.max(0, Math.floor((bz0 - Z[0]) / sz)), j1 = Math.min(N - 1, Math.ceil((bz1 - Z[0]) / sz));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (inPoly(foot, b.o, b.n, X[i], Z[j])) bid[j * N + i] = id + 1;
      });
    }
    const rD = Math.max(1, Math.round(1.6 / sp)), bidD = new Int32Array(N * N), inside = new Uint8Array(N * N);
    for (let k = 0; k < N * N; k++) { bidD[k] = bid[k]; inside[k] = bid[k] ? 1 : 0; }
    if (fp.length) for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i; if (bid[k]) continue;
      let best = 0, bd = 1e9;
      for (let b = Math.max(0, j - rD); b <= Math.min(N - 1, j + rD); b++) for (let a = Math.max(0, i - rD); a <= Math.min(N - 1, i + rD); a++) {
        const v = bid[b * N + a]; if (!v) continue;
        const d = (a - i) * (a - i) + (b - j) * (b - j); if (d < bd) { bd = d; best = v; }
      }
      bidD[k] = best;
    }
    // ---- normals: fine central differences; walls use the gradient of a blurred surface (smooth facade direction)
    const Yb = boxMean(Y, N, Math.max(1, Math.round(1.2 / sp)));
    const Ya = boxMean(Y, N, Math.max(1, Math.round(4 / sp)));   // openness AO
    // ---- RTIN on the inner G×G grid, error threshold by bisection to meet the triangle target
    const Yin = new Float32Array(G * G);
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) Yin[j * G + i] = Y[(j + 1) * N + i + 1];
    const err = rtinErrors(Yin, G);
    let lo = 0.02, hi = 40, maxErr = hi;
    if (rtinCount(err, G, lo) <= target) maxErr = lo;
    else for (let it = 0; it < 12; it++) { const mid = Math.sqrt(lo * hi); if (rtinCount(err, G, mid) <= target) { hi = mid; maxErr = mid; } else lo = mid; }
    const { vmap, nv } = rtinMesh(err, G, maxErr);
    let nt = rtinCount(err, G, maxErr);
    const triIn = rtinTriangles(err, G, maxErr, vmap, nt);
    // ---- skirts: edge vertices per side (sorted), copied 4 m lower, both windings
    const sides = [[], [], [], []];
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const v = vmap[j * G + i]; if (!v) continue;
      if (j === 0) sides[0].push(i); if (j === G - 1) sides[1].push(i); if (i === 0) sides[2].push(j); if (i === G - 1) sides[3].push(j);
    }
    let nsv = 0; for (const s of sides) { s.sort((a, b) => a - b); nsv += s.length; }
    const NV = nv + nsv, NT = nt + sides.reduce((a, s) => a + Math.max(0, s.length - 1) * 4, 0);
    const pos = new Float32Array(NV * 3), nor = new Int8Array(NV * 4), col = new Uint8Array(NV * 4), aux = new Uint8Array(NV * 4);
    const yRef = Math.floor(yMin);
    const nodeOf = new Int32Array(NV);
    const putVert = (v, i, j, dy) => {   // i, j: inner grid coords
      const k = (j + 1) * N + i + 1; nodeOf[v] = k;
      pos[3 * v] = X[i + 1]; pos[3 * v + 1] = Y[k] - yRef - dy; pos[3 * v + 2] = Z[j + 1];
      const gx = (Y[k + 1] - Y[k - 1]) / (2 * sx), gz = (Y[k + N] - Y[k - N]) / (2 * sz);
      const steep = Math.hypot(gx, gz) > 1.0;
      let nx = -gx, nz = -gz;
      if (steep) { nx = -(Yb[k + 1] - Yb[k - 1]) / (2 * sx); nz = -(Yb[k + N] - Yb[k - N]) / (2 * sz); }
      const l = Math.hypot(nx, 1, nz);
      nor[4 * v] = Math.round(nx / l * 127); nor[4 * v + 1] = Math.round(1 / l * 127); nor[4 * v + 2] = Math.round(nz / l * 127);
      // facade colour + floor height from the (dilated) footprint, else a neutral plaster
      const b = bidD[k] ? fp[bidD[k] - 1] : null;
      col[4 * v] = b ? b.r : 196; col[4 * v + 1] = b ? b.g : 186; col[4 * v + 2] = b ? b.b : 166; col[4 * v + 3] = inside[k] ? 255 : 0;
      const occ = Math.max(0, Ya[k] - Y[k]);
      aux[4 * v] = Math.min(255, Math.round(HAG[k] * 2));                 // height above ground, 0.5 m units
      aux[4 * v + 1] = Math.round(255 * Math.max(0.45, 1 - occ / 10));    // openness AO
      aux[4 * v + 2] = b ? 255 : 0;                                        // building (OSM footprint, dilated)
      aux[4 * v + 3] = Math.round(Math.min(6.3, b ? b.fh : 3) * 40);       // floor height (m * 40)
    };
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) { const v = vmap[j * G + i]; if (v) putVert(v - 1, i, j, 0); }
    const idx = NV < 65536 ? new Uint16Array(NT * 3) : new Uint32Array(NT * 3);
    let n = 0;
    for (let t = 0; t < triIn.length; t += 3) {   // upward winding (CCW seen from above)
      let a = triIn[t], b = triIn[t + 1], c = triIn[t + 2];
      const ny = (pos[3 * b + 2] - pos[3 * a + 2]) * (pos[3 * c] - pos[3 * a]) - (pos[3 * b] - pos[3 * a]) * (pos[3 * c + 2] - pos[3 * a + 2]);
      if (ny < 0) { const s = b; b = c; c = s; }
      idx[n++] = a; idx[n++] = b; idx[n++] = c;
    }
    let sv = nv;
    sides.forEach((s, si) => {
      const first = sv;
      for (const q of s) {
        const i = si < 2 ? q : si === 2 ? 0 : G - 1, j = si < 2 ? (si === 0 ? 0 : G - 1) : q;
        putVert(sv, i, j, 4); aux[4 * sv + 2] = 0; sv++;
      }
      for (let q = 0; q < s.length - 1; q++) {
        const i0 = si < 2 ? s[q] : si === 2 ? 0 : G - 1, j0 = si < 2 ? (si === 0 ? 0 : G - 1) : s[q];
        const i1 = si < 2 ? s[q + 1] : i0, j1 = si < 2 ? j0 : s[q + 1];
        const a = vmap[j0 * G + i0] - 1, b = vmap[j1 * G + i1] - 1, a2 = first + q, b2 = first + q + 1;
        idx[n++] = a; idx[n++] = b; idx[n++] = a2; idx[n++] = b; idx[n++] = b2; idx[n++] = a2;
        idx[n++] = a; idx[n++] = a2; idx[n++] = b; idx[n++] = b; idx[n++] = a2; idx[n++] = b2;
      }
    });
    nt = n / 3;
    const w = X[N - 2] - X[1], h = Z[N - 2] - Z[1];
    const net = netBytes; netBytes = 0;
    return {
      msg: { id: m.id, ok: true, pos, nor, col, aux, idx, nv: NV, nt, x0, z0, yRef, w, h, yMax: yMax - yRef, maxErr, bitmap,
        net, msNet: Math.round(tNet - t0), msBuild: Math.round(performance.now() - tNet) },
      transfer: [pos.buffer, nor.buffer, col.buffer, aux.buffer, idx.buffer, bitmap],
    };
  }

  let TW, TH;
  self.onmessage = async e => {
    const m = e.data;
    if (m.type === 'init') {
      ({ W, H, cell, WM, DM, hts, bounds: B, TW, TH } = m); X0 = m.X0 ?? -WM / 2; Z0 = m.Z0 ?? -DM / 2;
      MN = mercY(B.north); MS = mercY(B.south);
      return;
    }
    if (m.type === 'water') { wm = m.mask; wmW = m.w; wmH = m.h; return; }
    if (m.type === 'job') {
      try { const r = await job(m); self.postMessage(r.msg, r.transfer); }
      catch (err) { self.postMessage({ id: m.id, ok: false, err: String(err && err.message || err) }); }
    }
  };
}

// ================================================================================================ coverage (hide buildings/trees)
// Coverage texture: one texel per laser tile of the map (R8, value = photomesh fade 0..1). Columns are exact in world x
// (lon is linear in x). Rows: world z is Mercator (non-linear in lat) -> a linear guess corrected with the exact row
// boundaries from a small float texture (pmRowZ, north boundary of each row from the north).
const PM_U = {
  pmOn: { value: 0 }, pmCov: { value: null }, pmRowZ: { value: null },
  pmXf: { value: new THREE.Vector4() },   // x of column 0 west edge, 1/column width, z of row 0 north edge, 1/mean row height
  pmGrid: { value: new THREE.Vector2() }, // columns, rows
};
const PM_GLSL_PARS = /* glsl */`
uniform sampler2D pmCov, pmRowZ; uniform vec4 pmXf; uniform vec2 pmGrid; uniform float pmOn;
varying vec2 vPmW;
float pmCovAt(vec2 p) {
  int c = int(floor((p.x - pmXf.x) * pmXf.y)), r = int(floor((p.y - pmXf.z) * pmXf.w));
  int NC = int(pmGrid.x), NR = int(pmGrid.y);
  if (c < 0 || c >= NC || r < -1 || r > NR) return 0.0;
  r = clamp(r, 0, NR - 1);
  if (p.y < texelFetch(pmRowZ, ivec2(r, 0), 0).r) r -= 1;
  else if (p.y >= texelFetch(pmRowZ, ivec2(r + 1, 0), 0).r) r += 1;
  if (r < 0 || r >= NR) return 0.0;
  return texelFetch(pmCov, ivec2(c, r), 0).r;
}
float pmNoise() { return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))); }
`;
const PM_GLSL_DISCARD = /* glsl */`
  if (pmOn > 0.5) { float pmc = pmCovAt(vPmW); if (pmc > 0.0 && pmNoise() < pmc) discard; }
`;
const patched = new Set();
function patchMaterial(m) {
  if (!m || m.userData.pmPatched) return;
  m.userData.pmPatched = true;
  const orig = m.onBeforeCompile, key = m.customProgramCacheKey();
  m.onBeforeCompile = function (sh, r) {
    orig.call(this, sh, r);
    Object.assign(sh.uniforms, PM_U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vPmW;')
      .replace('#include <project_vertex>', `#include <project_vertex>
#ifdef USE_INSTANCING
  vPmW = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xz;
#else
  vPmW = (modelMatrix * vec4(transformed, 1.0)).xz;
#endif`)
      .replace('gl_Position = bClip(p);', 'gl_Position = bClip(p); vPmW = p.xz;');   // buildings_look.js
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + PM_GLSL_PARS)
      .replace(/void\s+main\s*\(\s*\)\s*\{/, m => m + PM_GLSL_DISCARD);
  };
  m.customProgramCacheKey = () => key + '|pm';
  if (orig === THREE.Material.prototype.onBeforeCompile) m.userData.atmWrapped = true;   // sky.js: atmInject already chained
  m.needsUpdate = true;
  patched.add(m);
}
// buildings.js (cell meshes), trees.js (instanced kinds) and water.js bridges: found by their program keys / ctx handles
function patchForeign() {
  let n = 0;
  ctx.scene.traverse(o => {
    if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
    const key = o.material.customProgramCacheKey?.() || '';
    if (/tirol-(buildings|bld-look|trees)/.test(key) || o === ctx.water?.bridgeMesh) { if (!o.material.userData.pmPatched) { patchMaterial(o.material); n++; } }
  });
  return n;
}

// ================================================================================================ photomesh material
const VS = /* glsl */`
attribute vec4 aCol, aux;
uniform vec2 uInvSize;
varying vec3 vW, vN; varying vec4 vCol, vAux; varying vec2 vUv;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vN = normal; vCol = aCol; vAux = aux;
  vUv = position.xz * uInvSize;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
const FS = /* glsl */`
uniform sampler2D map;
uniform float uFade, uInv, uDebug;
uniform vec3 uTint, uGain;
varying vec3 vW, vN; varying vec4 vCol, vAux; varying vec2 vUv;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  float nz = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  if (mix(nz, 1.0 - nz, uInv) >= uFade) discard;   // dithered fade, complementary to the building/tree discard
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  vec3 nF = normalize(cross(dFdx(vW), dFdy(vW)));   // flat (triangle) normal
  if (dot(nF, rd) > 0.0) nF = -nF;
  vec3 n = normalize(vN);
  float hag = vAux.x * 127.5, ao = vAux.y, bld = vAux.z, fh = max(vAux.w * 6.375, 2.4);
  vec3 photo = texture2D(map, vUv).rgb * uGain;
  ${LOOK ? 'photo = photoAlbedo(photo);' : ''}
  float l0 = dot(photo, vec3(0.2126, 0.7152, 0.0722));
  photo = max(mix(vec3(l0), photo, 1.06), 0.0);
  // walls: steep triangles next to an OSM footprint -> facade colour + windows + ground AO instead of the smeared photo
  float wall = (1.0 - smoothstep(0.55, 0.75, abs(nF.y))) * smoothstep(0.1, 0.45, bld);
  vec3 alb = photo;
  if (wall > 0.001) {
    vec3 fac = vCol.rgb;   // linear (buildings.js palette)
    vec2 t2 = normalize(vec2(-nF.z, nF.x) + 1e-5);   // flat normal: staircase facets each get their own (straight) window columns
    float s = dot(vW.xz, t2), fy = hag / fh, fx = s / 2.6;
    float fw = fwidth(fy);
    float wfade = 1.0 - smoothstep(0.25, 0.6, fw);
    float row = fract(fy), cl = fract(fx);
    float win = smoothstep(0.30, 0.34, row) * (1.0 - smoothstep(0.74, 0.78, row)) * smoothstep(0.26, 0.30, cl) * (1.0 - smoothstep(0.70, 0.74, cl));
    win *= step(0.9, fy) * wfade;
    vec3 R = reflect(rd, vec3(nF.x, 0.0, nF.z)); R.y = abs(R.y) * 0.5 + 0.05;
    vec3 glass = vec3(0.035, 0.04, 0.05) + atmSky(normalize(R), 0.0) * 0.18;
    fac = mix(fac * 0.92, glass, win * 0.9);
    fac *= mix(0.62, 1.0, smoothstep(0.0, 2.8, hag));                // contact shadow at the foot of the wall
    fac = mix(fac, fac * 0.8, smoothstep(0.8, 0.98, fract(fy)) * wfade * 0.5);   // faint floor band under the eaves of each floor
    alb = mix(photo, fac, wall);
  }
  alb *= mix(1.0, ao, 0.9 * (1.0 - wall));   // vertex AO only off the walls (it striped the facades)
  // relight like the terrain shader (photo has midday light baked in), softened on photo surfaces (double shading)
  float wrap = atmLight.x;
  float lamN = clamp((dot(n, atmSun) + wrap) / (1.0 + wrap), 0.0, 1.0);
  float lamU = clamp((atmSun.y + wrap) / (1.0 + wrap), 0.0, 1.0);
  float lam = mix(mix(lamU, lamN, 0.7), lamN, wall);
  float sv = atmSunVis(vW + vec3(0.0, 10.0, 0.0));
  vec3 amb = mix(atmAmbGround, atmAmbSky, 0.5 + 0.5 * n.y);
  amb += atmHorSun * 0.12 * max(dot(n.xz, normalize(atmSun.xz + 1e-5)), 0.0);
  vec3 E = amb + atmSunCol * (lam * atmLight.y * sv) + atmBlastLight(vW, n);   // + FAEB flash (blast.js)
  vec3 col = alb * E;
  col = mix(col, uTint * (0.4 + l0), uDebug * 0.35);
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const TINTS = [new THREE.Vector3(1, 0.2, 0.15), new THREE.Vector3(0.2, 1, 0.3), new THREE.Vector3(0.25, 0.4, 1)];
const gainU = { value: new THREE.Vector3(1, 1, 1) };
function makeMaterial(tex, w, h, lod) {
  return new THREE.ShaderMaterial({
    defines: { ATM_U: '' },
    uniforms: {
      ...ATM_UNIFORMS, map: { value: tex }, uFade: { value: 0 }, uInv: { value: 0 }, uInvSize: { value: new THREE.Vector2(1 / w, 1 / h) },
      uGain: gainU, uTint: { value: TINTS[lod] }, uDebug: { value: DEBUG ? 1 : 0 },
    },
    vertexShader: VS, fragmentShader: FS, fog: false,
  });
}

// ================================================================================================ tiles
let enabledAt = 0, cfg = null, level = null, enabled = false, workers = [], nextWorker = 0, jobId = 0;
const group = new THREE.Group(); group.name = 'photomesh';
const tiles = new Map();      // "tx,ty" -> { tx, ty, want, rect, meshes: Map(lod -> M), pending: Set(lod), failT }
const hiddenLRU = new Map();  // M.key -> M (faded out, out of the scene, still on the GPU)
const pendingJobs = new Map(); // id -> { tile, lod, t0 }
const results = [];           // worker results waiting for upload
const jobLog = new Map();     // "tx,ty/lod" -> times requested (stats.refetch counts repeats)
const stats = { tiles: 0, meshes: 0, tris: 0, verts: 0, gpuMB: 0, netMB: 0, jobs: 0, refetch: 0, failed: 0, inflight: 0, msNet: 0, msBuild: 0, upMs: 0, lastErr: '' };
let grid = null;              // coverage grid (whole map)
let covData = null, covTex = null, covDirty = false, evalT = 0;
const lastCam = new THREE.Vector3(), vel = new THREE.Vector3();

function setupGrid() {
  const w = ctx.world, B = w.bounds, DEG = Math.PI / 180;
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * DEG / 2));
  const MN = mercY(B.north), MS = mercY(B.south);
  const c0 = Math.floor(B.west / TW), c1 = Math.floor(B.east / TW), r0 = Math.floor(B.south / TH), r1 = Math.floor(B.north / TH);
  const NC = c1 - c0 + 1, NR = r1 - r0 + 1;   // rows counted from the north: row k = tile row r1 - k
  const lonToX = lon => w.X0 + (lon - B.west) / (B.east - B.west) * w.WM;
  const latToZ = lat => w.Z0 + (MN - mercY(lat)) / (MN - MS) * w.DM;
  const rowZ = new Float32Array(NR + 1);
  for (let k = 0; k <= NR; k++) rowZ[k] = latToZ((r1 - k + 1) * TH);
  const rz = new THREE.DataTexture(rowZ, NR + 1, 1, THREE.RedFormat, THREE.FloatType);
  rz.minFilter = rz.magFilter = THREE.NearestFilter; rz.needsUpdate = true;
  covData = new Uint8Array(NC * NR);
  covTex = new THREE.DataTexture(covData, NC, NR, THREE.RedFormat, THREE.UnsignedByteType);
  covTex.minFilter = covTex.magFilter = THREE.NearestFilter; covTex.unpackAlignment = 1; covTex.needsUpdate = true;
  PM_U.pmCov.value = covTex; PM_U.pmRowZ.value = rz;
  PM_U.pmXf.value.set(lonToX(c0 * TW), 1 / (lonToX((c0 + 1) * TW) - lonToX(c0 * TW)), rowZ[0], NR / (rowZ[NR] - rowZ[0]));
  PM_U.pmGrid.value.set(NC, NR);
  const xToLon = x => B.west + (x - w.X0) / w.WM * (B.east - B.west);
  const zToLat = z => { const m = MN - (z - w.Z0) / w.DM * (MN - MS); return (2 * Math.atan(Math.exp(m)) - Math.PI / 2) / DEG; };
  grid = { c0, c1, r0, r1, NC, NR, lonToX, latToZ, xToLon, zToLat };
}
const tileKey = (tx, ty) => tx + ',' + ty;
function tileRect(tx, ty) {
  const x0 = grid.lonToX(tx * TW), x1 = grid.lonToX((tx + 1) * TW), z0 = grid.latToZ((ty + 1) * TH), z1 = grid.latToZ(ty * TH);
  const g = ctx.world.heightAt((x0 + x1) / 2, (z0 + z1) / 2);
  return { x0, x1, z0, z1, g };
}
function getTile(tx, ty) {
  const k = tileKey(tx, ty);
  let t = tiles.get(k);
  if (!t) { t = { k, tx, ty, want: -1, rect: tileRect(tx, ty), meshes: new Map(), pending: new Set(), failT: 0, d: 1e9 }; tiles.set(k, t); }
  return t;
}
// coverage of a world point: 0..1 (fade of the photomesh tile containing it)
function coverAt(x, z) {
  if (!grid) return 0;
  const tx = Math.floor(grid.xToLon(x) / TW), ty = Math.floor(grid.zToLat(z) / TH);
  const t = tiles.get(tileKey(tx, ty));
  if (!t) return 0;
  let s = 0; for (const M of t.meshes.values()) s += M.fade; return Math.min(1, s);
}

// ---- which tiles at which LOD (every 0.25 s)
function evaluate() {
  const cam = ctx.camera.position;
  if (!enabled) { for (const t of tiles.values()) t.want = -1; return; }
  const R = cfg.r, Rmax = R[2] * 1.1;
  const lon = grid.xToLon(cam.x), lat = grid.zToLat(cam.z);
  const mLon = (grid.lonToX(lon + TW) - grid.lonToX(lon)), mLat = Math.abs(grid.latToZ(lat + TH) - grid.latToZ(lat));
  const nx = Math.ceil(Rmax / mLon) + 1, ny = Math.ceil(Rmax / mLat) + 1;
  const ctx0 = Math.floor(lon / TW), cty0 = Math.floor(lat / TH);
  const cand = [];
  for (const t of tiles.values()) t.want = -1;
  for (let ty = cty0 - ny; ty <= cty0 + ny; ty++) for (let tx = ctx0 - nx; tx <= ctx0 + nx; tx++) {
    if (tx < grid.c0 || tx > grid.c1 || ty < grid.r0 || ty > grid.r1) continue;
    const k = tileKey(tx, ty);
    const r = tiles.get(k)?.rect || tileRect(tx, ty);
    const dx = Math.max(r.x0 - cam.x, 0, cam.x - r.x1), dz = Math.max(r.z0 - cam.z, 0, cam.z - r.z1), dy = Math.max(0, cam.y - (r.g + 30));
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > Rmax) continue;
    cand.push({ tx, ty, d });
  }
  cand.sort((a, b) => a.d - b.d);
  let tris = 0;
  for (const c of cand) {
    const t = getTile(c.tx, c.ty); t.d = c.d;
    const cur = shownLod(t);
    let lod = -1;
    for (let l = 0; l < 3; l++) if (c.d < R[l] * (cur >= 0 && l >= cur ? 1.1 : 1)) { lod = l; break; }   // hysteresis: coarsen late
    while (lod >= 0 && lod < 3 && tris + cfg.tri[lod] > cfg.budget) lod++;
    if (lod > 2) lod = -1;
    if (lod >= 0) tris += cfg.tri[lod];
    t.want = lod;
  }
}
function shownLod(t) { let best = -1, bf = 0; for (const [l, M] of t.meshes) if (M.target > 0 && M.fade >= bf) { best = l; bf = M.fade; } return best; }

// ---- jobs
function footprintsFor(t) {
  const B = ctx.buildings; if (!B?.query) return null;
  const r = t.rect, cx = (r.x0 + r.x1) / 2, cz = (r.z0 + r.z1) / 2, rad = Math.max(r.x1 - r.x0, r.z1 - r.z0) * 0.75 + 10;
  const list = B.query(cx, cz, rad), out = [];
  for (const b of list) {
    const P = b.pts; if (!P || !b.wallCol) continue;
    if (b.x1 < r.x0 - 5 || b.x0 > r.x1 + 5 || b.z1 < r.z0 - 5 || b.z0 > r.z1 + 5) continue;
    const n = P.length / 2;
    out.push(n, b.wallCol[0], b.wallCol[1], b.wallCol[2], (b.fh || 30) / 10);
    for (let i = 0; i < n; i++) out.push(P[2 * i] - r.x0, P[2 * i + 1] - r.z0);
  }
  return new Float32Array(out);
}
function dispatch(now) {
  if (!enabled) return;
  // facades need the OSM footprints (buildings.js is deferred): wait for its index, at most 20 s after enabling
  if (!ctx.buildings?.query && now - enabledAt < 20000) return;
  const wanted = [];
  for (const t of tiles.values()) {
    if (t.want < 0 || t.meshes.has(t.want) || t.pending.has(t.want) || now < t.failT) continue;
    const M = hiddenLRU.get(t.k + '/' + t.want);
    if (M) { hiddenLRU.delete(M.key); t.meshes.set(t.want, M); group.add(M.mesh); M.fade = 0; M.target = 0; continue; }
    wanted.push(t);
  }
  // priority: distance to the camera position predicted 1.5 s ahead
  const p = ctx.camera.position.clone().addScaledVector(vel, 1.5);
  const pri = t => { const r = t.rect; return Math.hypot(Math.max(r.x0 - p.x, 0, p.x - r.x1), Math.max(r.z0 - p.z, 0, p.z - r.z1)) + t.d * 0.5; };
  wanted.sort((a, b) => pri(a) - pri(b));
  for (const t of wanted) {
    if (pendingJobs.size >= cfg.inflight) break;
    const lod = t.want, id = ++jobId;
    t.pending.add(lod);
    pendingJobs.set(id, { t, lod, t0: performance.now() });
    const foot = footprintsFor(t);
    const msg = { type: 'job', id, tx: t.tx, ty: t.ty, G: LODS[lod].G, zoom: cfg.zoom[lod], texMax: cfg.tex[lod], target: cfg.tri[lod], foot };
    workers[nextWorker++ % workers.length].postMessage(msg, foot ? [foot.buffer] : []);
    stats.jobs++; const jk = t.k + '/' + lod; jobLog.set(jk, (jobLog.get(jk) || 0) + 1); if (jobLog.get(jk) > 1) stats.refetch++;
  }
  stats.inflight = pendingJobs.size;
}
function onResult(e) {
  const m = e.data, job = pendingJobs.get(m.id);
  if (!job) { m.bitmap?.close?.(); return; }
  pendingJobs.delete(m.id);
  job.t.pending.delete(job.lod);
  if (!m.ok) { stats.failed++; stats.lastErr = m.err; job.t.failT = performance.now() + 20000; console.warn('photomesh tile', job.t.k, 'L' + job.lod, m.err); return; }
  stats.netMB += m.net / 1048576; stats.msNet = m.msNet; stats.msBuild = m.msBuild;
  results.push({ ...m, t: job.t, lod: job.lod });
}

// ---- upload (main thread, time-budgeted: at most one tile per frame)
function upload(r) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(r.pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(r.nor, 4, true));   // xyz used (4 for alignment)
  g.setAttribute('aCol', new THREE.BufferAttribute(r.col, 4, true));
  g.setAttribute('aux', new THREE.BufferAttribute(r.aux, 4, true));
  g.setIndex(new THREE.BufferAttribute(r.idx, 1));
  g.boundingBox = new THREE.Box3(new THREE.Vector3(0, -5, 0), new THREE.Vector3(r.w, r.yMax + 1, r.h));
  g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
  const tex = new THREE.Texture(r.bitmap);
  tex.flipY = false; tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = Math.min(ctx.quality?.anisotropy || 4, ctx.renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  ctx.renderer.initTexture(tex);
  const mat = makeMaterial(tex, r.w, r.h, r.lod);
  const mesh = new THREE.Mesh(g, mat);
  mesh.position.set(r.x0, r.yRef, r.z0); mesh.matrixAutoUpdate = false; mesh.updateMatrix();
  mesh.name = `photomesh ${r.t.k} L${r.lod}`;
  const texBytes = r.bitmap.width * r.bitmap.height * 4 * 4 / 3;
  const geoBytes = r.pos.byteLength + r.nor.byteLength + r.col.byteLength + r.aux.byteLength + r.idx.byteLength;
  const M = { key: r.t.k + '/' + r.lod, t: r.t, lod: r.lod, mesh, mat, tex, tris: r.nt, verts: r.nv, bytes: texBytes + geoBytes, fade: 0, target: 0, maxErr: r.maxErr };
  const old = r.t.meshes.get(r.lod); if (old) dispose(old);
  r.t.meshes.set(r.lod, M);
  group.add(mesh);
}
function dispose(M) {
  M.mesh.removeFromParent(); M.mesh.geometry.dispose(); M.mat.dispose(); M.tex.dispose(); M.tex.image?.close?.();
}

// ---- fades: the wanted LOD fades in (when ready); others fade out (cross-fade with the inverted dither if a sibling
// is shown, else plain fade so the extruded buildings take over the complementary pixels)
function animate(dt) {
  const step = dt / FADE_S;
  let tris = 0, verts = 0, bytes = 0, meshes = 0;
  for (const t of tiles.values()) {
    const ready = t.want >= 0 && t.meshes.has(t.want);
    for (const [l, M] of t.meshes) {
      let target;
      if (ready) target = l === t.want ? 1 : 0;
      else if (t.want >= 0) target = M.target > 0 || M.fade > 0 ? (l === shownLod(t) ? 1 : 0) : 0;   // keep what is shown until the wanted LOD arrives
      else target = 0;
      if (target === 0 && M.target === 1) M.inv = ready && l !== t.want ? 1 : 0;
      if (target === 1 && M.fade === 0) M.inv = 0;
      M.target = target;
      const f = target > M.fade ? Math.min(target, M.fade + step) : Math.max(target, M.fade - step);
      if (f !== M.fade) { M.fade = f; covDirty = true; }
      M.mat.uniforms.uFade.value = M.fade; M.mat.uniforms.uInv.value = M.inv || 0;
      M.mesh.visible = M.fade > 0;
      if (M.fade === 0 && M.target === 0) {   // retire to the LRU
        t.meshes.delete(l); M.mesh.removeFromParent(); hiddenLRU.set(M.key, M);
        while (hiddenLRU.size > cfg.lru) { const [k, H] = hiddenLRU.entries().next().value; hiddenLRU.delete(k); dispose(H); }
        covDirty = true;
        continue;
      }
      if (M.mesh.visible) { tris += M.tris; verts += M.verts; meshes++; }
      bytes += M.bytes;
    }
    if (!t.meshes.size && t.want < 0 && !t.pending.size) tiles.delete(t.k);
  }
  for (const M of hiddenLRU.values()) bytes += M.bytes;
  Object.assign(stats, { tris, verts, meshes, tiles: tiles.size, gpuMB: bytes / 1048576 });
  if (covDirty && covData) {
    covData.fill(0);
    for (const t of tiles.values()) {
      let s = 0; for (const M of t.meshes.values()) s += M.fade;
      const c = t.tx - grid.c0, r = grid.r1 - t.ty;
      if (s > 0 && c >= 0 && c < grid.NC && r >= 0 && r < grid.NR) covData[r * grid.NC + c] = Math.round(Math.min(1, s) * 255);
    }
    covTex.needsUpdate = true; covDirty = false;
  }
}

// ================================================================================================ public
function applyQuality() {
  level = ctx.quality?.level || 'medium';
  cfg = CONFIG[level] || null;
}
function setEnabled(on, quiet) {
  applyQuality();
  if (on && !cfg) { if (!quiet) ctx.showMsg(L('Photomesh: off at quality "Low"', 'Photomesh: aus auf Qualität "Niedrig"'), 2); on = false; }
  enabled = on; if (on) enabledAt = performance.now();
  ctx.photomesh.enabled = on;
  if (on) {
    if (!grid) { setupGrid(); lastCam.copy(ctx.camera.position); }
    startWorkers();
    if (!group.parent) ctx.scene.add(group);
    const n = patchForeign();
    if (n) ctx.perf?.holdDynRes?.(2);
    PM_U.pmOn.value = 1;
  }
  if (grid) evaluate();
  if (!quiet) ctx.showMsg(on ? L('Photomesh (laser DSM + orthophoto) on — prototype', 'Photomesh (Laser-DOM + Orthofoto) an — Prototyp') : L('Photomesh off', 'Photomesh aus'), 1.6);
}
function startWorkers() {
  if (workers.length) return;
  const src = `(${workerMain.toString()})();`;
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = ctx.world;
  for (let i = 0; i < 2; i++) {
    const wk = new Worker(url);
    wk.onmessage = onResult;
    wk.onerror = e => { console.error('photomesh worker', e.message); stats.lastErr = e.message; };
    wk.postMessage({ type: 'init', W: w.W, H: w.H, cell: w.cell, WM: w.WM, DM: w.DM, X0: w.X0, Z0: w.Z0, hts: w.hts, bounds: { west: w.bounds.west, east: w.bounds.east, north: w.bounds.north, south: w.bounds.south }, TW, TH });
    workers.push(wk);
  }
  sendWater();
}
let waterSent = false;
function sendWater() {
  const m = ctx.water?.mask;
  if (waterSent || !m?.image?.data || !workers.length) return;
  for (const wk of workers) wk.postMessage({ type: 'water', mask: m.image.data, w: ctx.water.maskW, h: ctx.water.maskH });
  waterSent = true;
}

// init() is nearly free while the prototype is off: grid/coverage textures, workers and material patches are set up
// lazily on the first enable (setEnabled).
export async function init() {
  ctx.photomesh = {
    enabled: false, stats, covers: (x, z) => coverAt(x, z) > 0.5, coverAt, toggle: () => setEnabled(!enabled), setEnabled,
    patchMaterial, uniforms: PM_U, glsl: { pars: PM_GLSL_PARS, discard: PM_GLSL_DISCARD }, tiles, group, CONFIG,
  };
  ctx.input.onPress(code => { if (code === 'Digit0') setEnabled(!enabled); });
  ctx.onQualityChange?.push(() => {
    const was = level; applyQuality();
    if (was !== level && grid) { if (!cfg && enabled) setEnabled(false, true); else evaluate(); }
  });
  ctx.statHooks?.push(() => enabled ? `<span class="k">PMESH</span>${stats.meshes}·${(stats.tris / 1e6).toFixed(2)}M` : '');
  if (Q.get('photomesh') === '1') setEnabled(true, true);
}

let lateT = 0;
export function update(dt, now) {
  if (!grid) return;
  const cam = ctx.camera.position;
  if (dt > 0) vel.subVectors(cam, lastCam).divideScalar(Math.max(dt, 1e-3)).clampLength(0, 400);
  lastCam.copy(cam);
  if (!enabled && !tiles.size) return;
  // late hooks: water mask, and building/tree materials that appear after the toggle (deferred modules)
  if ((lateT -= dt) <= 0 && enabled) { lateT = 1; sendWater(); patchForeign(); }
  if ((evalT -= dt) <= 0) { evalT = 0.25; evaluate(); }
  const tNow = performance.now();
  dispatch(tNow);
  const t0 = performance.now();
  // uploads: nearest first, one per frame (texture + geometry ≈ 2–6 ms), more only while under the budget
  results.sort((a, b) => a.t.d - b.t.d);
  while (results.length) {
    const r = results.shift();
    r.t = getTile(r.t.tx, r.t.ty);   // the tile record may have been dropped meanwhile; animate() retires unwanted meshes to the LRU
    upload(r);
    if (performance.now() - t0 > cfg.ms * 0.5) break;
  }
  stats.upMs = performance.now() - t0;
  animate(dt);
  PM_U.pmOn.value = enabled || tiles.size ? 1 : 0;
}
