// Tree candidate generation for trees.js, off the main thread (module worker; also importable as a plain module:
// trees.js falls back to running createCore() on the main thread if workers are unavailable).
// The world is cut into square tiles of TP x TP forest-mask pixels. For a tile and a request centre C (the predicted
// camera) a candidate is included iff hash r < keep(max(0, |tree - C| - HY)) (keep2 for the near-only slot 1). The
// worker remembers which candidates each live tile holds, so a re-evaluation for a new C only APPENDS the newly needed
// trees; if many held trees are no longer needed, the tile is rebuilt (replace). Per candidate: forest mask, jittered
// position (stable hash), terrain height (same triangle formula as before), tree line, slope (bilinear heightAt like
// world.js), runway, building footprints, species, size, colour (photo tint), blast damage. Output is already in the
// GPU attribute layout (iPos f32x4, iData f32x4 with w = slot + 2 * newlyIncluded, iCol u8x3, iDmg u8x2, iExt u8x4), per kind
// (0 conifer, 1 broadleaf), sent as transferables. The worker keeps a mirror of every live tile (positions + undamaged
// colours) so new blast circles / a damage reset become per-tile colour/damage patches here as well.
// Messages in:  init {era,FM,FW,FH,top,hts,W,H,cell,WM,DM,rw,photo,photoW,photoH,photoBase,ptx0,pty0,coreJ} | bld {pts,off,box} | dmg {areas,epoch}
//               gen {era,R,D0,HY,list:[{key,ti,tj,cx,cy,cz,force}]} | drop {key} | reset {era}
//               buf {buf} (a 'tiles' buffer handed back for reuse)
// Messages out: meta {ntx,nty,cnt,y0,y1} | tiles {era,buf,nf,nb,items:[{key,replace,n:[n0,n1],f:[..],b:[..]}]}
//               (per kind: floats pos 4n + dat 4n at f[k], bytes col 3n + dmg 2n + ext 4n at nf*4 + b[k])
//               patch {era,key,n,col,dmg}
import { reliefSampler } from './relief.js';
export const TP = 48;   // tile = 48 x 48 mask pixels (~396 m)
export const KEEP_P = 1.8;   // instance density beyond D0: (D0 / d) ^ KEEP_P (trees.js: JS + vertex shader)

const hash2 = (i, j, s) => { let n = Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(s, 83492791); n = Math.imul(n ^ (n >>> 13), 0x5bd1e995); n ^= n >>> 15; return (n >>> 0) / 4294967296; };
const s2l = c => (c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const thash = (x, z) => { const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453; return s - Math.floor(s); };

export function createCore(post) {
  let FM = null, TOPH = null, FW = 0, FH = 0, PX = 1, PZ = 1, hts = null, W = 0, H = 0, cell = 1, WM = 0, DM = 0, X0 = 0, Z0 = 0, rw = null;
  let photo = null, photoW = 0, photoH = 0, S2L = null;
  // per-tile orthophotos (data/img/t/TX_TY.jpg, 768 px per z12 tile = one px per forest-mask pixel): crown colour of each
  // tree from the photo pixel under it; in the Bavarian rows (OSM forest polygons) candidates on pixels that show no
  // canopy (meadow, path, water, roof) are dropped. Fetched + decoded here on demand (LRU of PT_MAX tiles).
  let photoBase = null, ptx0 = 0, pty0 = 0, coreJ = Infinity;
  const ptiles = new Map(), PT_MAX = 10;
  let useT = 0, KP = KEEP_P, K2 = 0.9, leaf = false;   // leaf: colours by the rule of canopy.js leafAlbedo
  let bld = null;            // { pts Float64Array, off Int32Array (n+1), box Float64Array 4n, grid Map }
  const bldR = new Map();    // Bavarian building tiles: key -> { pts, ro (ring starts), bo (first ring per building), box, grid, x0, z0, x1, z1 }
  let city = null;           // { x, z, r }: urban trees from the photo canopy within r of the centre (Bavarian rows)
  let areas = [], epoch = -1, seenId = 0, era = 0;
  const tiles = new Map();   // key -> { box:[x0,z0,x1,z1], k:[{n, xz:Float32Array, col0:Uint8Array, col:Uint8Array, dmg:Uint8Array}] x2, damaged }

  let heightAt = null, triHeight = null, relief = null;   // world.js heightAt / triHeight (relief.js), set by 'init'
  const inRunway = (x, z) => {
    if (!rw) return false;
    const px = x - rw.ax, pz = z - rw.az, along = px * rw.dx + pz * rw.dz, across = Math.abs(-px * rw.dz + pz * rw.dx);
    return along > -700 && along < rw.len + 700 && across < 260;
  };
  const inBuilding = (x, z) => {   // buildings.js topAt(x, z) > -Infinity
    if (!bld) return false;
    const a = bld.grid.get(Math.floor(x / 100) * 100003 + Math.floor(z / 100)); if (!a) return false;
    const P = bld.pts, B = bld.box;
    for (let q = 0; q < a.length; q++) {
      const b = a[q];
      if (x < B[4 * b] || x > B[4 * b + 2] || z < B[4 * b + 1] || z > B[4 * b + 3]) continue;
      const s = bld.off[b], n = (bld.off[b + 1] - s) / 2;
      let c = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = P[s + 2 * i], zi = P[s + 2 * i + 1], xj = P[s + 2 * j], zj = P[s + 2 * j + 1];
        if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
      }
      if (c) return true;
    }
    return inRegion(x, z);
  };
  const inRegion = (x, z) => {   // streamed Bavarian footprints (even-odd over the outer ring + courtyards)
    for (const R of bldR.values()) {
      if (x < R.x0 || x > R.x1 || z < R.z0 || z > R.z1) continue;
      const a = R.grid.get(Math.floor(x / 50) * 100003 + Math.floor(z / 50)); if (!a) continue;
      const P = R.pts, B = R.box;
      for (let q = 0; q < a.length; q++) {
        const b = a[q];
        if (x < B[4 * b] || x > B[4 * b + 2] || z < B[4 * b + 1] || z > B[4 * b + 3]) continue;
        let c = false;
        for (let r = R.bo[b]; r < R.bo[b + 1]; r++) {
          const s = R.ro[r], n = (R.ro[r + 1] - s) / 2;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const xi = P[s + 2 * i], zi = P[s + 2 * i + 1], xj = P[s + 2 * j], zj = P[s + 2 * j + 1];
            if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
          }
        }
        if (c) return true;
      }
    }
    return false;
  };
  function setRegion(m) {
    const { key, pts, ro, bo, box } = m, n = bo.length - 1, grid = new Map(), G = 50;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let b = 0; b < n; b++) {
      x0 = Math.min(x0, box[4 * b]); z0 = Math.min(z0, box[4 * b + 1]); x1 = Math.max(x1, box[4 * b + 2]); z1 = Math.max(z1, box[4 * b + 3]);
      for (let gx = Math.floor(box[4 * b] / G); gx <= Math.floor(box[4 * b + 2] / G); gx++) for (let gz = Math.floor(box[4 * b + 1] / G); gz <= Math.floor(box[4 * b + 3] / G); gz++) {
        const k = gx * 100003 + gz; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(b);
      }
    }
    bldR.set(key, { pts, ro, bo, box, grid, x0, z0, x1, z1 });
  }

  // ---- blast damage (same rules as before: level by u = distance / r)
  const DMG = { lv: 0, b: 0, ang: 0 };
  function treeDamage(x, z, list) {
    const o = DMG; o.lv = 0; o.b = 0; o.ang = 0;
    let hs = -1, bestU = 9;
    for (let q = 0; q < list.length; q++) {
      const a = list[q], dx = x - a.x, dz = z - a.z;
      if (dx > a.r || dx < -a.r || dz > a.r || dz < -a.r) continue;
      const u = Math.sqrt(dx * dx + dz * dz) / a.r; if (u >= 1) continue;
      if (hs < 0) hs = thash(x, z);
      let lv = 0, b = 0;
      if (u < 0.27 + 0.08 * hs || (u < 0.4 && hs < 0.45)) lv = 3;
      else if (u < 0.55 + 0.1 * hs) lv = 2;
      else if (u < 0.78 + 0.22 * hs) { lv = 1; b = Math.min(1, Math.max(0.3, (1 - u) / 0.35)); }
      if (lv > o.lv || (lv === o.lv && b > o.b)) { o.lv = lv; o.b = b; }
      if (lv === 3 && u < bestU) { bestU = u; o.ang = Math.atan2(dz, dx); }
    }
    return o;
  }
  const C3 = [0, 0, 0];
  // damage instance m of (xz, col0) into (col, dmg); returns true if damaged
  function damageOne(x, z, col0, col, dmg, m, list) {
    const o = treeDamage(x, z, list);
    if (!o.lv) { col[3 * m] = col0[3 * m]; col[3 * m + 1] = col0[3 * m + 1]; col[3 * m + 2] = col0[3 * m + 2]; dmg[2 * m] = 0; dmg[2 * m + 1] = 0; return false; }
    const v = thash(z, x);
    dmg[2 * m] = o.lv; dmg[2 * m + 1] = Math.round(((o.ang / 6.2832) + 1) % 1 * 255);
    if (o.lv === 3) { C3[0] = 0.022 + 0.012 * v; C3[1] = 0.014 + 0.006 * v; C3[2] = 0.009; }
    else if (o.lv === 2) { C3[0] = 0.009 + 0.005 * v; C3[1] = 0.008 + 0.004 * v; C3[2] = 0.007; }
    else { C3[0] = 0.045 + 0.03 * v; C3[1] = 0.024 + 0.014 * v; C3[2] = 0.009; }
    for (let t = 0; t < 3; t++) {
      const cur = col0[3 * m + t], tgt = Math.min(255, C3[t] * 2.2 * 255);
      col[3 * m + t] = o.lv === 1 ? cur + (tgt - cur) * o.b : tgt;   // Uint8Array store truncates like before
    }
    return true;
  }
  const areasNear = box => areas.filter(a => a.x + a.r > box[0] && a.x - a.r < box[2] && a.z + a.r > box[1] && a.z - a.r < box[3]);

  // ---- (re)evaluation of one tile for a request centre C (predicted camera) and margin HY:
  // a candidate is included iff r < keep(max(0, |tree - C| - HY)) (keep2 for slot 1). trees.js re-requests a tile before
  // the camera gets HY away from C, so every tree the shader can show is included. Already included candidates are
  // only re-sent when the tile is rebuilt (replace: many of them no longer needed, or forced).
  const keepF = (d, D0, R) => (d < D0 ? 1 : Math.pow(D0 / d, KP)) * Math.min(1, Math.max(0, (R - d) / 500));
  const keep2F = (d, D0) => Math.min(1, Math.max(0, (D0 * K2 - d) / 200));
  let kupKey = '', KUP = null;
  function keepUpper(D0, R) {   // keep() at integer distances (keep decreases with d -> upper bound for [d, d+1))
    const key = D0 + '/' + R + '/' + KP;
    if (key !== kupKey) { kupKey = key; KUP = new Float64Array(Math.ceil(R) + 2); for (let i = 0; i < KUP.length; i++) KUP[i] = keepF(i, D0, R); }
    return KUP;
  }
  let cap = 0;
  const tmp = [null, null];
  function ensure(n) {
    if (n <= cap) return;
    cap = Math.max(n, cap * 2, 1024);
    for (let k = 0; k < 2; k++) tmp[k] = { pos: new Float32Array(cap * 4), dat: new Float32Array(cap * 4), col: new Uint8Array(cap * 3), ext: new Uint8Array(cap * 4), n: 0 };
  }
  const NC = TP * TP * 2;
  const PSX = new Float64Array(6);
  const TONE = [[1.08, 1.08, 0.86], [0.88, 0.93, 0.95], [1.04, 1.04, 1.1], [1.0, 1.0, 1.0], [0.92, 0.97, 1.08]];
  const LEAF_C = [0.026, 0.044, 0.02], LEAF_B = [0.044, 0.068, 0.018], TONEC = [[1.05, 1.02, 0.9], [0.92, 0.98, 1.02], [1.0, 1.0, 0.95], [1.55, 1.4, 0.9]];   // spruce / broadleaf; TONEC[3]: larch
  const ptKey = (i, j) => Math.floor(j / 768) * 64 + Math.floor(i / 768);
  function photoOf(i, j) {   // decoded photo of the z12 tile holding forest pixel (i, j), or null
    const e = ptiles.get(ptKey(i, j)); if (!e || !e.px) return null;
    e.t = ++useT; return e;
  }
  function loadPhoto(key) {   // -> promise (resolves when decoded / failed)
    let e = ptiles.get(key);
    if (e) { e.t = ++useT; return e.p; }
    e = { px: null, w: 0, h: 0, t: ++useT, p: null };
    ptiles.set(key, e);
    const url = photoBase + (ptx0 + key % 64) + '_' + (pty0 + Math.floor(key / 64)) + '.jpg';
    e.p = (async () => {
      try {
        const r = await fetch(url); if (!r.ok) return;
        const bmp = await createImageBitmap(await r.blob());
        const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
        const d = g.getImageData(0, 0, c.width, c.height);
        e.px = d.data; e.w = d.width; e.h = d.height;
      } catch (err) { /* no photo: the coarse tint is used */ }
    })();
    if (ptiles.size > PT_MAX) {   // drop the least recently used decoded tile
      let lk = -1, lt = Infinity;
      for (const [k, x] of ptiles) if (x.px && x !== e && x.t < lt) { lt = x.t; lk = k; }
      if (lk >= 0) ptiles.delete(lk);
    }
    return e.p;
  }
  const canPhoto = () => photoBase && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap !== 'undefined';
  const isF = (i, j) => { const k = j * FW + i; return i >= 0 && j >= 0 && i < FW && j < FH && (FM[k >> 3] >> (k & 7)) & 1; };
  function evalTile(m, cfg, out) {
    const { key, ti, tj, cx, cy, cz } = m, { R, D0, HY } = cfg;
    const i0 = ti * TP, j0 = tj * TP, i1 = Math.min(FW, i0 + TP), j1 = Math.min(FH, j0 + TP);
    let t = tiles.get(key);
    if (!t) {
      t = { box: [i0 * PX + X0 - PX, j0 * PZ + Z0 - PZ, i1 * PX + X0 + PX, j1 * PZ + Z0 + PZ], k: [mkRec(), mkRec()], inc: new Uint8Array(NC), damaged: false };
      tiles.set(key, t);
    }
    // rebuild when many included trees are no longer needed (or forced: building footprints arrived)
    let replace = !!m.force;
    if (!replace) {
      let n = 0, ex = 0;
      for (let k = 0; k < 2; k++) {
        const Rc = t.k[k], X = Rc.xyzr;
        for (let q = 0; q < Rc.n; q++) {
          const dx = X[4 * q] - cx, dy = X[4 * q + 1] - cy, dz = X[4 * q + 2] - cz, d = Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - HY);
          if (X[4 * q + 3] >= (Rc.slot[q] ? keep2F(d, D0) : keepF(d, D0, R))) ex++;
        }
        n += Rc.n;
      }
      replace = ex >= 32 && ex >= 0.2 * n;
    }
    const inc = t.inc, ninc = replace ? new Uint8Array(NC) : inc;
    const PT = photoOf(i0, j0), PTW = PT ? PT.w : 0, PTH = PT ? PT.h : 0, PI0 = PT ? Math.floor(i0 / 768) * 768 : 0, PJ0 = PT ? Math.floor(j0 / 768) * 768 : 0;
    const PS = PT ? PTW / 768 : 1;
    const UT = PT && urbanTile(i0, j0, i1, j1);
    const KU = keepUpper(D0, R), KN = KU.length - 1, D2 = D0 * K2, Rr = R + HY;
    ensure(NC);
    tmp[0].n = tmp[1].n = 0;
    for (let j = j0; j < j1; j++) {
      const z0 = (j + 0.5) * PZ + Z0;
      if (Math.abs(z0 - cz) - PZ > Rr) continue;
      for (let i = i0; i < i1; i++) {
        const kk = j * FW + i;
        let urb = false;
        if (!((FM[kk >> 3] >> (kk & 7)) & 1)) {   // not forest: maybe an urban tree (photo canopy)
          if (!UT) continue;
          if (!canopyAt(PT, Math.min(PTW - 1, Math.floor((i - PI0 + 0.5) * PS)), Math.min(PTH - 1, Math.floor((j - PJ0 + 0.5) * PS)))) continue;
          if (Math.hypot((i + 0.5) * PX + X0 - city.x, z0 - city.z) > city.r) continue;
          urb = true;
        }
        const x0 = (i + 0.5) * PX + X0;
        // edges and small woods keep their trees ~1.8 x further out: there the silhouette shows, inside the canopy surface does
        const ew = leaf && !urb && !(isF(i - 3, j) && isF(i + 3, j) && isF(i, j - 3) && isF(i, j + 3)) ? 0.3 : 1;
        for (let slot = 0; slot < (urb ? 1 : 2); slot++) {
          const cid = ((j - j0) * TP + (i - i0)) * 2 + slot, was = inc[cid];
          if (was && !replace) continue;
          const r = hash2(i, j, 11 + slot * 7) * (slot ? 1 : ew);
          const x = x0 + (hash2(i, j, 3 + slot * 5) - 0.5) * PX * 0.95, z = z0 + (hash2(i, j, 5 + slot * 3) - 0.5) * PZ * 0.95;
          const ddx = x - cx, ddz = z - cz, dh = Math.sqrt(ddx * ddx + ddz * ddz), dl = dh - HY;
          if (dl > 0 && (slot ? dl >= D2 : (dl >= R || r >= KU[Math.min(KN, dl | 0)]))) continue;   // cheap reject (horizontal <= 3D)
          const y = triHeight(x, z);
          const yb = Math.fround(y - 0.4), dyy = yb - cy, d = Math.max(0, Math.sqrt(dh * dh + dyy * dyy) - HY);
          if (r >= (slot ? keep2F(d, D0) : keepF(d, D0, R))) continue;
          const th = TOPH && !urb ? TOPH[(j >> 1) * (FW >> 1) + (i >> 1)] : 0, top = th > 128 ? th - 128 : 0;   // measured height of the trees here (m), 0 = unknown
          if (y > (top ? 1980 : 1850) + 120 * hash2(i, j, 9)) continue;
          const gx = (heightAt(x + cell, z) - heightAt(x - cell, z)) / (2 * cell), gz = (heightAt(x, z + cell) - heightAt(x, z - cell)) / (2 * cell);
          const sl = Math.sqrt(gx * gx + gz * gz);
          if (sl > (top > 3 ? 1.6 : 1.0)) continue;                // > 45 deg: rock (unless the laser saw trees)
          if (inRunway(x, z)) continue;
          if (inBuilding(x, z)) continue;
          if (urb && (inBuilding(x + 2.5, z) || inBuilding(x - 2.5, z) || inBuilding(x, z + 2.5) || inBuilding(x, z - 2.5))) continue;   // trunk clear of the walls
          const bav = j < coreJ;
          // the photo pixel under the tree (3 x 3 mean, sRGB 0..1 and linear)
          let ps = null;
          if (PT) {
            const li = Math.min(PTW - 1, Math.floor((i - PI0 + 0.5) * PS)), lj = Math.min(PTH - 1, Math.floor((j - PJ0 + 0.5) * PS)), D = PT.px;
            let r = 0, g = 0, b = 0, wsum = 0;
            for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
              const qi = Math.min(PTW - 1, Math.max(0, li + di)), qj = Math.min(PTH - 1, Math.max(0, lj + dj)), q = 4 * (qj * PTW + qi), wq = di || dj ? 1 : 4;
              r += D[q] * wq; g += D[q + 1] * wq; b += D[q + 2] * wq; wsum += wq;
            }
            r /= wsum; g /= wsum; b /= wsum;
            ps = PSX; ps[0] = r / 255; ps[1] = g / 255; ps[2] = b / 255; ps[3] = S2L[r | 0]; ps[4] = S2L[g | 0]; ps[5] = S2L[b | 0];
            if (bav) {   // OSM forest polygon: no canopy in the photo here (bright meadow / path, grey / red / blue) -> no tree
              const L = 0.3 * ps[0] + 0.59 * ps[1] + 0.11 * ps[2], gr = ps[1] - Math.max(ps[0], ps[2]);
              if (L > 0.46 || gr < -0.035) continue;
            }
          }
          ninc[cid] = 1;
          // conifer share: by altitude / slope (Tyrol as before); the Bavarian lowland (Munich parks, river woods) is mostly
          // broadleaf, and a dark blue-green photo pixel hints at spruce / pine
          let conP = urb ? 0.06 : bav ? Math.min(0.97, Math.max(0.2, 0.22 + (y - 600) / 500 + sl * 0.25)) : Math.min(0.97, Math.max(0.35, 0.5 + (y - 650) / 600 + sl * 0.25));
          if (bav && ps) conP = Math.min(0.97, conP + 0.4 * Math.min(1, Math.max(0, (0.25 - (0.3 * ps[0] + 0.59 * ps[1] + 0.11 * ps[2])) / 0.1)) * Math.min(1, Math.max(0, (ps[2] - ps[0] + 0.01) / 0.04)));
          if (leaf && !urb) {   // species grow in groups (~70-150 m), not salted tree by tree
            const u = x / 95, v = z / 95, a = Math.floor(u), b = Math.floor(v), fu = u - a, fv = v - b, su = fu * fu * (3 - 2 * fu), sv = fv * fv * (3 - 2 * fv);
            const q = (hash2(a, b, 77) * (1 - su) + hash2(a + 1, b, 77) * su) * (1 - sv) + (hash2(a, b + 1, 77) * (1 - su) + hash2(a + 1, b + 1, 77) * su) * sv;
            conP = Math.min(0.99, Math.max(0.04, conP + (q - 0.5) * 2.6 * Math.min(1, 4 * conP * (1 - conP) + 0.15)));
          }
          const kind = hash2(i, j, 21 + slot) < conP ? 0 : 1;
          const tl = 1 - 0.55 * Math.min(1, Math.max(0, (y - 1450) / 450));   // smaller towards the tree line
          const hh = hash2(i, j, 31 + slot), hw = hash2(i, j, 41);
          // Bavarian broadleaf: old park / riverside trees (lime, oak, beech, maple, chestnut) with broad crowns
          // (urban: street / courtyard trees, smaller)
          // (forest: ~1 in 7 is a young / suppressed tree -> uneven canopy)
          const yg = !urb && hash2(i, j, 91 + slot) < 0.15 ? 0.6 : 1;
          // measured: the cell's height is that of its tallest trees, the others stay a little below
          const h = top ? Math.max(1.4, top * (0.74 + 0.34 * hh) * (yg < 1 ? 0.7 : 1)) : (kind ? (urb ? 9 + 11 * hh : bav ? 13 + 14 * hh : 12 + 12 * hh) : (urb ? 10 + 10 * hh : 15 + 17 * hh)) * tl * yg;
          const w = (top ? 0.65 * h + Math.min(7, 2 + h) : h) * (kind ? (bav ? 0.55 + 0.25 * hw : 0.5 + 0.2 * hw) : 0.3 + 0.08 * hw) * (yg < 1 ? 1.15 : 1);
          const v = hash2(i, j, 51 + slot);
          let c0, c1, c2;
          if (kind) { c0 = 0.032 + 0.02 * v; c1 = 0.05 + 0.02 * v; c2 = 0.014; } else { c0 = 0.014 + 0.008 * v; c1 = 0.03 + 0.01 * v; c2 = 0.018 + 0.006 * v; }
          if (ps && leaf) {   // = leafAlbedo (canopy.js), + species tone and +-15 % per tree
            const l = 0.2126 * ps[3] + 0.7152 * ps[4] + 0.0722 * ps[5], q = Math.min(0.15, Math.max(0.036, l * 2.3)) / Math.max(l, 1e-4), S = kind ? LEAF_B : LEAF_C;
            c0 = 0.38 * S[0] + 0.62 * Math.max(0, l + (ps[3] - l) * 1.15) * q * 1.1; c1 = 0.38 * S[1] + 0.62 * Math.max(0, l + (ps[4] - l) * 1.15) * q * 1.05; c2 = 0.38 * S[2] + 0.62 * Math.max(0, l + (ps[5] - l) * 1.15) * q * 0.72;
            c1 = Math.max(c1, Math.max(c0, c2) * 1.08);
            const sv = hash2(i, j, 71 + slot), br = 0.82 + 0.36 * hash2(i, j, 81 + slot);
            const T = kind ? (sv < 0.35 ? TONE[0] : sv < 0.75 ? TONE[1] : sv < 0.9 ? TONE[2] : TONE[3]) : TONEC[sv < 0.04 + 0.2 * Math.min(1, Math.max(0, (y - 900) / 700)) ? 3 : sv * 3 | 0];
            c0 *= T[0] * br; c1 *= T[1] * br; c2 *= T[2] * br;
          } else if (ps) {
            // crown colour from the photo canopy (the photo is the terrain albedo; a crown is a little brighter than the
            // canopy average it makes with its own shade), kept in a plausible foliage range, + the species tone
            // (photo canopy ~ albedo x its mean shading ~0.6 of the flat-ground light), saturation x 1.15
            const k = 2.3, pl0 = 0.2126 * ps[3] + 0.7152 * ps[4] + 0.0722 * ps[5];
            const pr = (pl0 + (ps[3] - pl0) * 1.15) * k, pg = (pl0 + (ps[4] - pl0) * 1.15) * k, pb = Math.max(0, pl0 + (ps[5] - pl0) * 1.15) * k, pl = pl0 * k;
            const lt = Math.min(0.15, Math.max(0.026, pl)) / Math.max(pl, 1e-4);
            const m = 0.7;   // (+ a little warmer: the photo canopy is bluish from the shade in it)
            c0 = c0 * (1 - m) + pr * lt * m * 1.08; c1 = c1 * (1 - m) + pg * lt * m * 1.04; c2 = c2 * (1 - m) + pb * lt * m * 0.85;
            c1 = Math.max(c1, Math.max(c0, c2) * 1.05);   // keep it green
            // species / individual variation: yellow-green (lime, maple, robinia), dark (oak, beech, alder), silvery (willow,
            // poplar) broadleaf, bluish spruce / pine; +-15 % brightness
            const sv = hash2(i, j, 71 + slot), br = 0.85 + 0.3 * hash2(i, j, 81 + slot);
            const T = kind ? (sv < 0.35 ? TONE[0] : sv < 0.75 ? TONE[1] : sv < 0.9 ? TONE[2] : TONE[3]) : TONE[4];
            c0 *= T[0] * br; c1 *= T[1] * br; c2 *= T[2] * br;
          } else if (photo) {
            const pi = Math.min(photoW - 1, Math.floor((x - X0) / WM * photoW)), pj = Math.min(photoH - 1, Math.floor((z - Z0) / DM * photoH)), q = 4 * (pj * photoW + pi);
            const p0 = S2L[photo[q]], p1 = S2L[photo[q + 1]], p2 = S2L[photo[q + 2]], pl = (p0 + p1 + p2) / 3;
            const cl = (c0 + c1 + c2) / 3;
            c0 = Math.max(0.004, c0 + (p0 - pl) * 0.35 + (pl - cl) * 0.08);   // local hue (autumn larches...)
            c1 = Math.max(0.004, c1 + (p1 - pl) * 0.35 + (pl - cl) * 0.08);
            c2 = Math.max(0.004, c2 + (p2 - pl) * 0.35 + (pl - cl) * 0.08);
          }
          const T = tmp[kind], n = T.n++, P = T.pos, D = T.dat, C = T.col;
          P[4 * n] = x; P[4 * n + 1] = yb; P[4 * n + 2] = z; P[4 * n + 3] = r;
          // dat.w = slot + 2 * (newly included: trees.js turns this into the birth time -> fade-in if late)
          D[4 * n] = h; D[4 * n + 1] = w; D[4 * n + 2] = hash2(i, j, 61) * 6.283; D[4 * n + 3] = slot + (was ? 0 : 2);
          // ext: terrain gradient (satellite trees of the far LOD stand on the slope), 255 = no satellites (urban)
          const E = T.ext; E[4 * n] = Math.min(255, Math.max(0, 127.5 + gx * (255 / 5.08))); E[4 * n + 1] = Math.min(255, Math.max(0, 127.5 + gz * (255 / 5.08))); E[4 * n + 2] = urb ? 255 : 0; E[4 * n + 3] = 0;
          C[3 * n] = Math.min(255, c0 * 2.2 * 255); C[3 * n + 1] = Math.min(255, c1 * 2.2 * 255); C[3 * n + 2] = Math.min(255, c2 * 2.2 * 255);
        }
      }
    }
    if (replace) { t.inc = ninc; t.k = [mkRec(), mkRec()]; t.damaged = false; }
    const near = areas.length ? areasNear(t.box) : areas;
    // staged into the batch buffer: floats (pos 4n, dat 4n) and bytes (col 3n, dmg 2n) per kind
    const o = { key, replace, n: [tmp[0].n, tmp[1].n], f: [0, 0], b: [0, 0] };
    for (let k = 0; k < 2; k++) {
      const T = tmp[k], n = T.n, Rc = t.k[k];
      stage(8 * n, 9 * n);
      const fo = SF.n, bo = SB.n, F = SF.a, B = SB.a;
      o.f[k] = fo; o.b[k] = bo; SF.n += 8 * n; SB.n += 9 * n;
      F.set(T.pos.subarray(0, 4 * n), fo); F.set(T.dat.subarray(0, 4 * n), fo + 4 * n);
      const col = B.subarray(bo, bo + 3 * n), dmg = B.subarray(bo + 3 * n, bo + 5 * n);
      col.set(T.col.subarray(0, 3 * n)); dmg.fill(0); B.set(T.ext.subarray(0, 4 * n), bo + 5 * n);
      if (near.length) for (let q = 0; q < n; q++) if (damageOne(T.pos[4 * q], T.pos[4 * q + 2], T.col, col, dmg, q, near)) t.damaged = true;
      // mirror (append): position + hash, slot, undamaged colour
      const base = Rc.n; grow(Rc, base + n);
      Rc.xyzr.set(T.pos.subarray(0, 4 * n), 4 * base); Rc.col0.set(T.col.subarray(0, 3 * n), 3 * base);
      for (let q = 0; q < n; q++) Rc.slot[base + q] = T.dat[4 * q + 3] % 2;
      Rc.n = base + n;
    }
    out.push(o);
  }
  // batch staging (reused) + a pool of transfer buffers that trees.js hands back after use (no allocation churn)
  const SF = { a: new Float32Array(1 << 16), n: 0 }, SB = { a: new Uint8Array(1 << 15), n: 0 }, pool = [];
  function stage(nf, nb) {
    if (SF.n + nf > SF.a.length) { const a = new Float32Array(Math.max(SF.a.length * 2, SF.n + nf)); a.set(SF.a.subarray(0, SF.n)); SF.a = a; }
    if (SB.n + nb > SB.a.length) { const a = new Uint8Array(Math.max(SB.a.length * 2, SB.n + nb)); a.set(SB.a.subarray(0, SB.n)); SB.a = a; }
  }
  async function gen(m) {
    if (canPhoto()) {   // the photos of the requested tiles first (once per z12 tile)
      const need = new Set();
      for (const q of m.list) need.add(ptKey(q.ti * TP, q.tj * TP));
      const ps = []; for (const k of need) ps.push(loadPhoto(k));
      await Promise.all(ps);
    }
    if (m.era !== era) return;   // reset meanwhile
    const out = [];
    SF.n = SB.n = 0;
    for (const q of m.list) evalTile(q, m, out);
    const need = 4 * SF.n + SB.n;
    let bi = -1;
    for (let i = 0; i < pool.length; i++) if (pool[i].byteLength >= need && (bi < 0 || pool[i].byteLength < pool[bi].byteLength)) bi = i;
    const buf = bi >= 0 ? pool.splice(bi, 1)[0] : new ArrayBuffer(Math.max(need, 1 << 18));
    new Float32Array(buf, 0, SF.n).set(SF.a.subarray(0, SF.n));
    new Uint8Array(buf, 4 * SF.n, SB.n).set(SB.a.subarray(0, SB.n));
    post({ t: 'tiles', era, items: out, buf, nf: SF.n, nb: SB.n }, [buf]);
  }
  const mkRec = () => ({ n: 0, cap: 0, xyzr: new Float32Array(0), col0: new Uint8Array(0), slot: new Uint8Array(0) });
  function grow(R, n) {
    if (n <= R.cap) return;
    const c = Math.max(n, R.cap * 2, 64), xyzr = new Float32Array(4 * c), col0 = new Uint8Array(3 * c), slot = new Uint8Array(c);
    xyzr.set(R.xyzr.subarray(0, 4 * R.n)); col0.set(R.col0.subarray(0, 3 * R.n)); slot.set(R.slot.subarray(0, R.n));
    R.xyzr = xyzr; R.col0 = col0; R.slot = slot; R.cap = c;
  }
  // recompute colour + damage of a whole live tile against the current circles -> patch
  function patch(key, t) {
    const near = areasNear(t.box), out = { t: 'patch', era, key, n: [t.k[0].n, t.k[1].n], col: [], dmg: [] }, tr = [];
    let any = false;
    for (let k = 0; k < 2; k++) {
      const R = t.k[k], n = R.n, col = new Uint8Array(3 * n), dmg = new Uint8Array(2 * n);
      for (let q = 0; q < n; q++) if (damageOne(R.xyzr[4 * q], R.xyzr[4 * q + 2], R.col0, col, dmg, q, near)) any = true;
      out.col.push(col); out.dmg.push(dmg); tr.push(col.buffer, dmg.buffer);
    }
    t.damaged = any;
    post(out, tr);
  }
  function setDamage(m) {
    const list = m.areas;
    if (m.epoch !== epoch) {   // reset (or first message): restore every damaged tile
      epoch = m.epoch; areas = list; seenId = list.reduce((a, b) => Math.max(a, b.id), 0);
      for (const [key, t] of tiles) if (t.damaged || areasNear(t.box).length) patch(key, t);
      return;
    }
    const fresh = list.filter(a => a.id > seenId);
    areas = list; seenId = list.reduce((a, b) => Math.max(a, b.id), seenId);
    if (!fresh.length) return;
    for (const [key, t] of tiles) {
      const b = t.box;
      if (fresh.some(a => a.x + a.r > b[0] && a.x - a.r < b[2] && a.z + a.r > b[1] && a.z - a.r < b[3])) patch(key, t);
    }
  }
  function setBuildings(m) {
    const { pts, off, box } = m, n = off.length - 1, grid = new Map(), G = 100;
    for (let b = 0; b < n; b++) {
      for (let gx = Math.floor(box[4 * b] / G); gx <= Math.floor(box[4 * b + 2] / G); gx++) for (let gz = Math.floor(box[4 * b + 1] / G); gz <= Math.floor(box[4 * b + 3] / G); gz++) {
        const k = gx * 100003 + gz; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(b);
      }
    }
    bld = { pts, off, box, grid };
  }
  // per tile: forest pixel count, min / max tree base height (terrain - 0.4 over the cells under the tile + 1 pixel)
  // tile (pixel box) within the urban zone (Bavarian rows, photos available)
  const urbanTile = (i0, j0, i1, j1) => {
    if (!city || !photoBase || j0 >= coreJ) return false;
    const x = (0.5 * (i0 + i1)) * PX + X0, z = (0.5 * (j0 + j1)) * PZ + Z0;
    return Math.hypot(x - city.x, z - city.z) < city.r + TP * PX;
  };
  // photo canopy test for a pixel outside the forest mask: dark-ish green, darker than its 5 x 5 surroundings or deep green
  // (street / courtyard / park trees; lawns are brighter, shade is grey-blue, roofs are excluded by the footprints)
  function canopyAt(PT, li, lj) {
    const D = PT.px, w = PT.w, h = PT.h, q = 4 * (lj * w + li);
    const R = D[q] / 255, G = D[q + 1] / 255, B = D[q + 2] / 255, l = 0.3 * R + 0.59 * G + 0.11 * B;
    const gr = G - Math.max(R, B);
    if (l <= 0.08 || l >= 0.38 || gr <= 0.01 || gr > 0.075) return false;   // (lawns: brighter / more saturated green)
    if (l < 0.21) return true;
    let m = 0;
    for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) {
      const k = 4 * (Math.min(h - 1, Math.max(0, lj + b)) * w + Math.min(w - 1, Math.max(0, li + a)));
      m += 0.3 * D[k] + 0.59 * D[k + 1] + 0.11 * D[k + 2];
    }
    return l < m / (25 * 255) - 0.03;
  }
  function meta() {
    const ntx = Math.ceil(FW / TP), nty = Math.ceil(FH / TP), cnt = new Uint16Array(ntx * nty), y0 = new Float32Array(ntx * nty), y1 = new Float32Array(ntx * nty);
    for (let tj = 0; tj < nty; tj++) for (let ti = 0; ti < ntx; ti++) {
      const i0 = ti * TP, j0 = tj * TP, i1 = Math.min(FW, i0 + TP), j1 = Math.min(FH, j0 + TP);
      let c = 0;
      for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) { const kk = j * FW + i; c += (FM[kk >> 3] >> (kk & 7)) & 1; }
      const t = tj * ntx + ti;
      if (!c && urbanTile(i0, j0, i1, j1)) c = 1;   // urban trees from the photo possible here
      cnt[t] = c;
      if (!c) continue;
      const xa = i0 * PX + X0 - PX, xb = i1 * PX + X0 + PX, za = j0 * PZ + Z0 - PZ, zb = j1 * PZ + Z0 + PZ;
      const ca = Math.max(0, Math.floor((xa - X0) / cell - 0.5) - 1), cb = Math.min(W - 1, Math.ceil((xb - X0) / cell - 0.5) + 1);
      const ra = Math.max(0, Math.floor((za - Z0) / cell - 0.5) - 1), rb = Math.min(H - 1, Math.ceil((zb - Z0) / cell - 0.5) + 1);
      let lo = Infinity, hi = -Infinity;
      for (let r = ra; r <= rb; r++) for (let q = ca; q <= cb; q++) { const h = hts[r * W + q]; if (h < lo) lo = h; if (h > hi) hi = h; }
      if (relief) { const k = relief.at[Math.floor((ra + rb) / 2 / relief.B) * relief.bw + Math.floor((ca + cb) / 2 / relief.B)]; if (k >= 0) { lo -= relief.err[2 * k] * 1.5; hi += relief.err[2 * k] * 1.5; } }
      y0[t] = lo - 0.5; y1[t] = hi;
    }
    return { t: 'meta', ntx, nty, cnt, y0, y1 };
  }
  // messages are handled strictly in order ('gen' may wait for photo tiles)
  let chain = Promise.resolve();
  return function handle(m) {
    if (m.t === 'gen') m = { ...m, list: m.list.slice() };   // (the main-thread fallback reuses its list)
    chain = chain.then(() => handle0(m)).catch(err => post({ t: 'error', msg: String(err && err.stack || err) }));
  };
  function handle0(m) {
    switch (m.t) {
      case 'init':
        ({ FM, FW, FH, hts, W, H, cell, WM, DM, rw, photo, photoW, photoH } = m); X0 = m.X0 ?? -WM / 2; Z0 = m.Z0 ?? -DM / 2;
        TOPH = m.top || null;
        relief = m.relief || null; ({ bil: heightAt, tri: triHeight } = reliefSampler({ hts, W, H, cell, X0, Z0 }, relief));
        photoBase = m.photoBase || null; ptx0 = m.ptx0 || 0; pty0 = m.pty0 || 0; coreJ = m.coreJ ?? Infinity; city = m.city || null;
        PX = WM / FW; PZ = DM / FH; leaf = !!m.leaf;
        S2L = new Float64Array(256); for (let c = 0; c < 256; c++) S2L[c] = s2l(c);
        era = m.era || 0;
        post(meta());
        break;
      case 'bld': setBuildings(m); break;
      case 'bldR': setRegion(m); break;
      case 'bldRdrop': bldR.delete(m.key); break;
      case 'dmg': setDamage(m); break;
      case 'gen': KP = m.KP ?? KP; K2 = m.K2 ?? K2; return gen(m);
      case 'drop': tiles.delete(m.key); break;
      case 'buf': if (pool.length < 6) pool.push(m.buf); break;
      case 'reset': tiles.clear(); era = m.era; break;
    }
  }
}

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
  const core = createCore((m, tr) => self.postMessage(m, tr));
  self.onmessage = e => core(e.data);   // (errors are reported by the core's message chain)
}
