// Draws the fine mountain relief (relief.js): one small mesh per steep block (32 x 32 grid cells, ~0.85 km) near the camera, in
// three levels (cells of 26 / 13 / 6.6 m) picked by the error on screen, so ridges get triangles and smooth slopes do not.
//  · the terrain chunk under a block draws an index without that block (surface + its piece of the chunk skirt)
//  · a block edge is laid onto the lattice of a coarser neighbour (block or chunk): no cracks; a short skirt hides pinholes
//  · material = the chunk's own (graphics.js), attributes as in world.js vertexJob without the vertex colour
// Called at the end of world.updateTerrainLod, every frame: levels -> build within the time budget -> edges -> chunk indices.
import { THREE } from './ctx.js';

const STEP = [0, 1, 2, 4];                    // level -> samples per grid cell
const TOL = 0.0024;                           // accepted error / distance (about 2 px at 900 px height, 60 deg)
const FAR = 14000, HYST = 1.15, SKIRT = 5;

export class ReliefMesh {
  constructor(o) {
    Object.assign(this, o); this.tol = TOL;
    const R = this.relief, B = R.B; this.B = B; this.group = new THREE.Group(); this.group.name = 'relief';
    this.PB = this.CHUNK / B;                 // blocks per chunk side
    this.byChunk = new Map(); this.blocks = []; this.live = new Set(); this.slices = new Map();
    this.stats = { live: 0, built: 0, tris: 0, ms: 0, pending: 0 };
    const mid = this.cell * B / 2;
    for (let k = 0; k < R.n; k++) {
      const bi = R.blk[k] % R.bw, bj = (R.blk[k] / R.bw) | 0, x0 = (bi * B + 0.5) * this.cell + this.X0, z0 = (bj * B + 0.5) * this.cell + this.Z0;
      let lo = 1e9, hi = -1e9;
      for (let j = 0; j <= B; j += 2) for (let i = 0; i <= B; i += 2) { const h = this.hts[(bj * B + j) * this.W + bi * B + i]; if (h < lo) lo = h; if (h > hi) hi = h; }
      const e = R.err[2 * k]; lo -= 3 * e; hi += 3 * e;
      const b = { k, bi, bj, x0, z0, lo, hi, cx: (bi / this.PB) | 0, cy: (bj / this.PB) | 0, level: 0, want: 0, d: 0, mesh: null, edge: null, key: '',
        sphere: new THREE.Sphere(new THREE.Vector3(x0 + mid, (lo + hi) / 2, z0 + mid), Math.hypot(mid * Math.SQRT2, (hi - lo) / 2 + 40)) };   // (+ crowns, skirt)
      this.blocks.push(b);
      const c = b.cy * this.NCX + b.cx; if (!this.byChunk.has(c)) this.byChunk.set(c, []); this.byChunk.get(c).push(b);
    }
  }
  chunkStride(cx, cy) { const m = this.chunks[cy * this.NCX + cx]; return m ? 1 << m.userData.lod : 1; }
  update(p, ahead, scale, budgetMs) {
    if (!this.chunks.length || !this.chunks[0].material.isShaderMaterial) return;   // (before graphics.js: the chunks alone)
    const R = this.relief, side = this.cell * this.B, t0 = performance.now(), tol = this.tol / scale, todo = [];
    for (const b of this.blocks) {
      const dx = Math.max(b.x0 - p.x, 0, p.x - b.x0 - side), dz = Math.max(b.z0 - p.z, 0, p.z - b.z0 - side), dy = Math.max(b.lo - p.y, 0, p.y - b.hi);
      const ax = Math.max(b.x0 - ahead.x, 0, ahead.x - b.x0 - side), az = Math.max(b.z0 - ahead.z, 0, ahead.z - b.z0 - side);
      const d = Math.sqrt(Math.min(dx * dx + dz * dz, ax * ax + az * az) + dy * dy); b.d = d;
      let want = 0;
      if (d < FAR) {
        const m = this.chunks[b.cy * this.NCX + b.cx], st = 1 << m.userData.lod, e1 = R.err[2 * b.k], e2 = R.err[2 * b.k + 1];
        if (st < 8) {   // (a level stays until it is clearly not needed any more)
          const t = l => d * tol / (b.level >= l ? HYST : 1);
          want = e2 > t(3) && R.sub[b.k] === 4 ? 3 : e1 > t(2) ? 2 : st > 1 && e1 * 2.5 > t(1) ? 1 : 0;
        }
      }
      b.want = want;
      if (want === b.level) continue;
      if (!want) this.drop(b); else todo.push(b);
    }
    if (todo.length) {
      todo.sort((a, b) => a.d - b.d);
      const budget = budgetMs ?? (todo[0].d < 1500 || todo.length > 60 ? 5 : 2.5);
      let n = 0; for (; n < todo.length && (n === 0 || performance.now() - t0 < budget); n++) this.build(todo[n], todo[n].want);
      this.stats.pending = todo.length - n;
    } else this.stats.pending = 0;
    let tris = 0;
    for (const b of this.live) { this.stitch(b); b.mesh.material = this.chunks[b.cy * this.NCX + b.cx].material; tris += (this.B * STEP[b.level]) ** 2 * 2; }
    for (const [c, list] of this.byChunk) this.cut(this.chunks[c], list);
    // near ground first (three.js sorts by material before depth, and every chunk has its own): hidden slopes fail the depth test
    // instead of running the terrain shader. Range 0 .. 0.5: after houses and jets (0), before the trees (1, 2).
    const ord = d => Math.min(0.5, 0.001 + d * 1e-5);
    for (const b of this.live) b.mesh.renderOrder = ord(b.d);
    for (const m of this.chunks) { const b = m.userData.box; m.renderOrder = ord(Math.hypot(Math.max(b.x0 - p.x, 0, p.x - b.x1), Math.max(b.z0 - p.z, 0, p.z - b.z1))); }
    this.stats.live = this.live.size; this.stats.tris = tris; this.stats.ms = performance.now() - t0;
  }
  drop(b) { b.mesh.geometry.index = null; b.mesh.geometry.dispose(); this.group.remove(b.mesh); b.mesh = b.edge = null; b.key = ''; b.level = 0; this.live.delete(b); }   // (the index is shared)
  build(b, level) {
    if (b.mesh) this.drop(b);
    const { relief: R, hts, W, H, cell, X0, Z0, B } = this, s = STEP[level], n = B * s + 1, N = n * n, NV = N + 4 * n, q = n + 2;
    const i0 = b.bi * B, j0 = b.bj * B, f = R.sub[b.k], S = B * f + 1, res = R.res, off = R.off[b.k], g = f / s, step = cell / s;
    const h = new Float32Array(q * q);   // heights with one more sample on every side (normals)
    for (let b2 = 0; b2 < n; b2++) for (let a2 = 0; a2 < n; a2++) {
      const i = Math.min(i0 + ((a2 / s) | 0), W - 2), j = Math.min(j0 + ((b2 / s) | 0), H - 2), u = a2 / s + i0 - i, v = b2 / s + j0 - j, k = j * W + i;
      const base = u + v <= 1 ? hts[k] + (hts[k + 1] - hts[k]) * u + (hts[k + W] - hts[k]) * v : hts[k + W + 1] + (hts[k + W] - hts[k + W + 1]) * (1 - u) + (hts[k + 1] - hts[k + W + 1]) * (1 - v);
      h[(b2 + 1) * q + a2 + 1] = base + res[off + b2 * g * S + a2 * g] / R.scale;
    }
    for (let a2 = -1; a2 <= n; a2++) for (const [x, z] of [[a2, -1], [a2, n], [-1, a2], [n, a2]]) h[(z + 1) * q + x + 1] = this.triHeight(b.x0 + x * step, b.z0 + z * step);
    const pos = new Float32Array(NV * 3), uv = new Float32Array(NV * 2), nor = new Int8Array(NV * 3);
    for (let b2 = 0, v = 0; b2 < n; b2++) for (let a2 = 0; a2 < n; a2++, v++) {
      const k = (b2 + 1) * q + a2 + 1, fi = i0 + a2 / s + 0.5, fj = j0 + b2 / s + 0.5;
      pos[3 * v] = fi * cell + X0; pos[3 * v + 1] = h[k]; pos[3 * v + 2] = fj * cell + Z0; uv[2 * v] = fi / W; uv[2 * v + 1] = 1 - fj / H;
      // (3 x 3 Sobel: heights come in 1/4 m steps, two samples alone would show them as facets)
      const nx = h[k - q - 1] + 2 * h[k - 1] + h[k + q - 1] - h[k - q + 1] - 2 * h[k + 1] - h[k + q + 1], nz = h[k - q - 1] + 2 * h[k - q] + h[k - q + 1] - h[k + q - 1] - 2 * h[k + q] - h[k + q + 1];
      const ny = 8 * step, l = 127 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      nor[3 * v] = Math.round(nx * l); nor[3 * v + 1] = Math.round(ny * l); nor[3 * v + 2] = Math.round(nz * l);
    }
    // sides: north, east, south, west - vertex numbers, heights as measured, skirt vertices behind the grid in the same order
    b.edge = [a => a, a => a * n + n - 1, a => (n - 1) * n + a, a => a * n].map((id, sd) => {
      const v = new Uint16Array(n), y = new Float32Array(n);
      for (let a = 0; a < n; a++) {
        const p = v[a] = id(a), t = N + sd * n + a; y[a] = pos[3 * p + 1];
        for (let c = 0; c < 3; c++) { pos[3 * t + c] = pos[3 * p + c]; nor[3 * t + c] = nor[3 * p + c]; }
        pos[3 * t + 1] -= SKIRT; uv[2 * t] = uv[2 * p]; uv[2 * t + 1] = uv[2 * p + 1];
      }
      return { v, y, o: N + sd * n };
    });
    const geo = new THREE.BufferGeometry(), all = Array.from({ length: n }, (_, k) => k);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));   // (stays on the CPU: stitch())
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3, true).onUpload(this.freeOnUpload));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2).onUpload(this.freeOnUpload));
    geo.setIndex(this.gridIndex(n, n, all, all, 'r' + n)); geo.boundingSphere = b.sphere;
    b.mesh = new THREE.Mesh(geo, this.chunks[b.cy * this.NCX + b.cx].material); b.mesh.matrixAutoUpdate = false; b.mesh.userData.relief = true;
    b.level = level; b.key = ''; this.group.add(b.mesh); this.live.add(b); this.stats.built++;
  }
  // grid cells per sample of whatever is drawn next to block (bi, bj)
  strideAt(bi, bj) {
    const R = this.relief; if (bi < 0 || bj < 0 || bi >= R.bw || bj >= R.bh) return 1;
    const k = R.at[bj * R.bw + bi], l = k >= 0 ? this.blocks[k].level : 0;
    return l ? 1 / STEP[l] : this.chunkStride((bi / this.PB) | 0, (bj / this.PB) | 0);
  }
  stitch(b) {
    const s = STEP[b.level], t = [this.strideAt(b.bi, b.bj - 1), this.strideAt(b.bi + 1, b.bj), this.strideAt(b.bi, b.bj + 1), this.strideAt(b.bi - 1, b.bj)], key = t.join();
    if (key === b.key) return;
    b.key = key; const P = b.mesh.geometry.attributes.position, p = P.array;
    b.edge.forEach(({ v, y, o }, sd) => {
      const m = Math.max(1, t[sd] * s);
      for (let a = 0; a < v.length; a++) {
        const a0 = Math.min(a - a % m, v.length - 1 - m), f = (a - a0) / m, h = m === 1 ? y[a] : y[a0] * (1 - f) + y[a0 + m] * f;
        p[3 * v[a] + 1] = h; p[3 * (o + a) + 1] = h - SKIRT;
      }
    });
    P.needsUpdate = true;
  }
  // index of a chunk LOD in pieces per block: surface + the block's part of the chunk skirt (same triangles as world.js gridIndex)
  pieces(m) {
    const l = m.userData.lod, { nw, nh } = m.userData.dims, id = `${l},${nw},${nh}`; let P = this.slices.get(id); if (P) return P;
    const st = 1 << l, ci = this.sampleList(nw, st), cj = this.sampleList(nh, st), co = l === 2;   // co: the coarse vertex buffer has only these samples
    const gw = co ? ci.length : nw, gh = co ? cj.length : nh, I = co ? ci.map((_, k) => k) : ci, J = co ? cj.map((_, k) => k) : cj, N = gw * gh;
    P = Array.from({ length: this.PB * this.PB }, () => []); const nb = this.PB, at = (a, b) => P[Math.min(nb - 1, (cj[b] / this.B) | 0) * nb + Math.min(nb - 1, (ci[a] / this.B) | 0)];
    const vid = (i, j) => j * gw + i, wall = (A, p0, s0, p1, s1) => A.push(p0, p1, s0, p1, s1, s0);
    for (let b = 0; b < J.length - 1; b++) for (let a = 0; a < I.length - 1; a++) {
      const A = at(a, b), p = vid(I[a], J[b]), q = vid(I[a + 1], J[b]), r = vid(I[a], J[b + 1]), s = vid(I[a + 1], J[b + 1]);
      A.push(p, r, q, q, r, s);
      if (b === 0) wall(A, p, N + I[a], q, N + I[a + 1]);
      if (a === I.length - 2) wall(A, q, N + gw + J[b], s, N + gw + J[b + 1]);
      if (b === J.length - 2) wall(A, s, N + gw + gh + I[a + 1], r, N + gw + gh + I[a]);
      if (a === 0) wall(A, r, N + 2 * gw + gh + J[b + 1], p, N + 2 * gw + gh + J[b]);
    }
    P = P.map(a => new Uint32Array(a)); this.slices.set(id, P); return P;
  }
  cut(m, list) {
    const g = m.geometry, u = g.userData; let mask = '';
    if (m.userData.lod < 3) for (const b of list) if (b.level) mask += b.k + ',';
    if (mask === (u.mask || '')) return;
    u.mask = mask; u.shared ||= g.index;
    if (!mask) { g.setIndex(u.shared); g.setDrawRange(0, Infinity); return; }
    if (!u.own) { u.own = new THREE.BufferAttribute(new Uint32Array(u.shared.count), 1); u.own.setUsage(THREE.DynamicDrawUsage); }
    const P = this.pieces(m), hole = new Set(list.filter(b => b.level).map(b => (b.bj % this.PB) * this.PB + b.bi % this.PB)); let n = 0;
    P.forEach((a, k) => { if (!hole.has(k)) { u.own.array.set(a, n); n += a.length; } });
    g.setIndex(u.own); g.setDrawRange(0, n); u.own.clearUpdateRanges(); u.own.addUpdateRange(0, n); u.own.needsUpdate = true;
  }
}
