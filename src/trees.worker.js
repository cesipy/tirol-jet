// Tree candidate generation for trees.js, off the main thread (module worker; also importable as a plain module:
// trees.js falls back to running createCore() on the main thread if workers are unavailable).
// The world is cut into square tiles of TP x TP forest-mask pixels. For a tile and a request centre C (the predicted
// camera) a candidate is included iff hash r < keep(max(0, |tree - C| - HY)) (keep2 for the near-only slot 1). The
// worker remembers which candidates each live tile holds, so a re-evaluation for a new C only APPENDS the newly needed
// trees; if many held trees are no longer needed, the tile is rebuilt (replace). Per candidate: forest mask, jittered
// position (stable hash), terrain height (same triangle formula as before), tree line, slope (bilinear heightAt like
// world.js), runway, building footprints, species, size, colour (photo tint), blast damage. Output is already in the
// GPU attribute layout (iPos f32x4, iData f32x4 with w = slot + 2 * newlyIncluded, iCol u8x3, iDmg u8x2), per kind
// (0 conifer, 1 broadleaf), sent as transferables. The worker keeps a mirror of every live tile (positions + undamaged
// colours) so new blast circles / a damage reset become per-tile colour/damage patches here as well.
// Messages in:  init {era,FM,FW,FH,hts,W,H,cell,WM,DM,rw,photo,photoW,photoH} | bld {pts,off,box} | dmg {areas,epoch}
//               gen {era,R,D0,HY,list:[{key,ti,tj,cx,cy,cz,force}]} | drop {key} | reset {era}
//               buf {buf} (a 'tiles' buffer handed back for reuse)
// Messages out: meta {ntx,nty,cnt,y0,y1} | tiles {era,buf,nf,nb,items:[{key,replace,n:[n0,n1],f:[..],b:[..]}]}
//               (per kind: floats pos 4n + dat 4n at f[k], bytes col 3n + dmg 2n at nf*4 + b[k])
//               patch {era,key,n,col,dmg}
export const TP = 48;   // tile = 48 x 48 mask pixels (~396 m)

const hash2 = (i, j, s) => { let n = Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(s, 83492791); n = Math.imul(n ^ (n >>> 13), 0x5bd1e995); n ^= n >>> 15; return (n >>> 0) / 4294967296; };
const s2l = c => (c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const thash = (x, z) => { const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453; return s - Math.floor(s); };

export function createCore(post) {
  let FM = null, FW = 0, FH = 0, PX = 1, PZ = 1, hts = null, W = 0, H = 0, cell = 1, WM = 0, DM = 0, rw = null;
  let photo = null, photoW = 0, photoH = 0, S2L = null;
  let bld = null;            // { pts Float64Array, off Int32Array (n+1), box Float64Array 4n, grid Map }
  let areas = [], epoch = -1, seenId = 0, era = 0;
  const tiles = new Map();   // key -> { box:[x0,z0,x1,z1], k:[{n, xz:Float32Array, col0:Uint8Array, col:Uint8Array, dmg:Uint8Array}] x2, damaged }

  const heightAt = (x, z) => {   // world.js heightAt (bilinear)
    let fi = (x + WM / 2) / cell - 0.5, fj = (z + DM / 2) / cell - 0.5;
    fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
    const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
    return (hts[k] * (1 - a) + hts[k + 1] * a) * (1 - b) + (hts[k + W] * (1 - a) + hts[k + W + 1] * a) * b;
  };
  const slopeAt = (x, z) => {
    const e = cell, dx = heightAt(x + e, z) - heightAt(x - e, z), dz = heightAt(x, z + e) - heightAt(x, z - e);
    return Math.sqrt(dx * dx + dz * dz) / (2 * e);
  };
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
    return false;
  };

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
  const keepF = (d, D0, R) => (d < D0 ? 1 : Math.pow(D0 / d, 2.3)) * Math.min(1, Math.max(0, (R - d) / 500));
  const keep2F = (d, D0) => Math.min(1, Math.max(0, (D0 * 0.9 - d) / 200));
  let kupKey = '', KUP = null;
  function keepUpper(D0, R) {   // keep() at integer distances (keep decreases with d -> upper bound for [d, d+1))
    const key = D0 + '/' + R;
    if (key !== kupKey) { kupKey = key; KUP = new Float64Array(Math.ceil(R) + 2); for (let i = 0; i < KUP.length; i++) KUP[i] = keepF(i, D0, R); }
    return KUP;
  }
  let cap = 0;
  const tmp = [null, null];
  function ensure(n) {
    if (n <= cap) return;
    cap = Math.max(n, cap * 2, 1024);
    for (let k = 0; k < 2; k++) tmp[k] = { pos: new Float32Array(cap * 4), dat: new Float32Array(cap * 4), col: new Uint8Array(cap * 3), n: 0 };
  }
  const NC = TP * TP * 2;
  function evalTile(m, cfg, out) {
    const { key, ti, tj, cx, cy, cz } = m, { R, D0, HY } = cfg;
    const i0 = ti * TP, j0 = tj * TP, i1 = Math.min(FW, i0 + TP), j1 = Math.min(FH, j0 + TP);
    let t = tiles.get(key);
    if (!t) {
      t = { box: [i0 * PX - WM / 2 - PX, j0 * PZ - DM / 2 - PZ, i1 * PX - WM / 2 + PX, j1 * PZ - DM / 2 + PZ], k: [mkRec(), mkRec()], inc: new Uint8Array(NC), damaged: false };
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
    const KU = keepUpper(D0, R), KN = KU.length - 1, D2 = D0 * 0.9, Rr = R + HY;
    ensure(NC);
    tmp[0].n = tmp[1].n = 0;
    for (let j = j0; j < j1; j++) {
      const z0 = (j + 0.5) * PZ - DM / 2;
      if (Math.abs(z0 - cz) - PZ > Rr) continue;
      for (let i = i0; i < i1; i++) {
        const kk = j * FW + i;
        if (!((FM[kk >> 3] >> (kk & 7)) & 1)) continue;
        const x0 = (i + 0.5) * PX - WM / 2;
        for (let slot = 0; slot < 2; slot++) {
          const cid = ((j - j0) * TP + (i - i0)) * 2 + slot, was = inc[cid];
          if (was && !replace) continue;
          const r = hash2(i, j, 11 + slot * 7);
          const x = x0 + (hash2(i, j, 3 + slot * 5) - 0.5) * PX * 0.95, z = z0 + (hash2(i, j, 5 + slot * 3) - 0.5) * PZ * 0.95;
          const ddx = x - cx, ddz = z - cz, dh = Math.sqrt(ddx * ddx + ddz * ddz), dl = dh - HY;
          if (dl > 0 && (slot ? dl >= D2 : (dl >= R || r >= KU[Math.min(KN, dl | 0)]))) continue;   // cheap reject (horizontal <= 3D)
          let y;
          {
            let fi = (x + WM / 2) / cell - 0.5, fj = (z + DM / 2) / cell - 0.5;
            fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
            const tI = fi | 0, tJ = fj | 0, a = fi - tI, b = fj - tJ, tk = tJ * W + tI;
            y = a + b <= 1 ? hts[tk] + (hts[tk + 1] - hts[tk]) * a + (hts[tk + W] - hts[tk]) * b
              : hts[tk + W + 1] + (hts[tk + W] - hts[tk + W + 1]) * (1 - a) + (hts[tk + 1] - hts[tk + W + 1]) * (1 - b);
          }
          const yb = Math.fround(y - 0.4), dyy = yb - cy, d = Math.max(0, Math.sqrt(dh * dh + dyy * dyy) - HY);
          if (r >= (slot ? keep2F(d, D0) : keepF(d, D0, R))) continue;
          if (y > 1850 + 120 * hash2(i, j, 9)) continue;
          const sl = slopeAt(x, z);
          if (sl > 1.0) continue;                                // > 45 deg: rock
          if (inRunway(x, z)) continue;
          if (inBuilding(x, z)) continue;
          ninc[cid] = 1;
          const conP = Math.min(0.97, Math.max(0.35, 0.5 + (y - 650) / 600 + sl * 0.25));
          const kind = hash2(i, j, 21 + slot) < conP ? 0 : 1;
          const tl = 1 - 0.55 * Math.min(1, Math.max(0, (y - 1450) / 450));   // smaller towards the tree line
          const h = (kind ? 12 + 11 * hash2(i, j, 31 + slot) : 15 + 16 * hash2(i, j, 31 + slot)) * tl;
          const w = h * (kind ? 0.45 + 0.15 * hash2(i, j, 41) : 0.28 + 0.07 * hash2(i, j, 41));
          const v = hash2(i, j, 51 + slot);
          let c0, c1, c2;
          if (kind) { c0 = 0.032 + 0.02 * v; c1 = 0.05 + 0.02 * v; c2 = 0.014; } else { c0 = 0.014 + 0.008 * v; c1 = 0.03 + 0.01 * v; c2 = 0.018 + 0.006 * v; }
          if (photo) {
            const pi = Math.min(photoW - 1, Math.floor((x + WM / 2) / WM * photoW)), pj = Math.min(photoH - 1, Math.floor((z + DM / 2) / DM * photoH)), q = 4 * (pj * photoW + pi);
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
      stage(8 * n, 5 * n);
      const fo = SF.n, bo = SB.n, F = SF.a, B = SB.a;
      o.f[k] = fo; o.b[k] = bo; SF.n += 8 * n; SB.n += 5 * n;
      F.set(T.pos.subarray(0, 4 * n), fo); F.set(T.dat.subarray(0, 4 * n), fo + 4 * n);
      const col = B.subarray(bo, bo + 3 * n), dmg = B.subarray(bo + 3 * n, bo + 5 * n);
      col.set(T.col.subarray(0, 3 * n)); dmg.fill(0);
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
  function gen(m) {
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
  function meta() {
    const ntx = Math.ceil(FW / TP), nty = Math.ceil(FH / TP), cnt = new Uint16Array(ntx * nty), y0 = new Float32Array(ntx * nty), y1 = new Float32Array(ntx * nty);
    for (let tj = 0; tj < nty; tj++) for (let ti = 0; ti < ntx; ti++) {
      const i0 = ti * TP, j0 = tj * TP, i1 = Math.min(FW, i0 + TP), j1 = Math.min(FH, j0 + TP);
      let c = 0;
      for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) { const kk = j * FW + i; c += (FM[kk >> 3] >> (kk & 7)) & 1; }
      const t = tj * ntx + ti; cnt[t] = c;
      if (!c) continue;
      const xa = i0 * PX - WM / 2 - PX, xb = i1 * PX - WM / 2 + PX, za = j0 * PZ - DM / 2 - PZ, zb = j1 * PZ - DM / 2 + PZ;
      const ca = Math.max(0, Math.floor((xa + WM / 2) / cell - 0.5) - 1), cb = Math.min(W - 1, Math.ceil((xb + WM / 2) / cell - 0.5) + 1);
      const ra = Math.max(0, Math.floor((za + DM / 2) / cell - 0.5) - 1), rb = Math.min(H - 1, Math.ceil((zb + DM / 2) / cell - 0.5) + 1);
      let lo = Infinity, hi = -Infinity;
      for (let r = ra; r <= rb; r++) for (let q = ca; q <= cb; q++) { const h = hts[r * W + q]; if (h < lo) lo = h; if (h > hi) hi = h; }
      y0[t] = lo - 0.5; y1[t] = hi;
    }
    return { t: 'meta', ntx, nty, cnt, y0, y1 };
  }
  return function handle(m) {
    switch (m.t) {
      case 'init':
        ({ FM, FW, FH, hts, W, H, cell, WM, DM, rw, photo, photoW, photoH } = m);
        PX = WM / FW; PZ = DM / FH;
        S2L = new Float64Array(256); for (let c = 0; c < 256; c++) S2L[c] = s2l(c);
        era = m.era || 0;
        post(meta());
        break;
      case 'bld': setBuildings(m); break;
      case 'dmg': setDamage(m); break;
      case 'gen': gen(m); break;
      case 'drop': tiles.delete(m.key); break;
      case 'buf': if (pool.length < 6) pool.push(m.buf); break;
      case 'reset': tiles.clear(); era = m.era; break;
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
  const core = createCore((m, tr) => self.postMessage(m, tr));
  self.onmessage = e => { try { core(e.data); } catch (err) { self.postMessage({ t: 'error', msg: String(err && err.stack || err) }); } };
}
