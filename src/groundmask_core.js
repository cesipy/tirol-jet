// Ground mask core (pure functions, no DOM / three.js): used by src/groundmask_worker.js and tests/unit/groundmask.test.mjs.
//
// Builds one N×N RGBA8 texel field around a window origin (texel (i, j) centre = origin + (i + 0.5, j + 0.5) × res, j = +z):
//   R, G  offset (texels, 128 = 0, x / z) from a masked texel to the NEAREST UNMASKED texel (0 outside the mask). Inside a
//         Voronoi cell the offset is linear in the position, so bilinear filtering reproduces it exactly; the shader samples
//         the photo at p + offset (+ a mirrored step out) = "inpaint from the surrounding ground".
//   B     road edge distance: 128 + 16 × (distance to the nearest carriageway edge, m; negative inside), clamped (±8 m)
//   A     signed lateral offset from the centre line of the nearest marked road (2-lane carriageway): 128 + 10 × m, 255 = none
// Mask = building footprints (outer ring minus courtyards, even-odd) ∪ capsules of radius r_b around every ring edge
// (exact Minkowski sum with a disc): r_b grows with the building height (relief displacement / roof lean of the photo).

// building dilation (m): the orthophoto shows a roof shifted away from the photo nadir by about h × tan(off-nadir angle);
// DOP / basemap mosaics use the image centres (|tan| ≲ 0.12–0.2), plus ~0.5 m footprint / photo misregistration
export const dilationOf = h => Math.min(3.5, 0.5 + 0.1 * Math.max(0, h));

// packed buildings: Float32Array [nrings, r (texels), (npts, x0, z0, x1, z1, ...) × nrings] per building, coordinates in
// texels relative to the window origin
export function rasterBuildings(mask, N, P) {
  let o = 0;
  const xs = new Float64Array(4096);
  while (o < P.length) {
    const nr = P[o], r = P[o + 1]; o += 2;
    const ringStart = o;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < nr; k++) {
      const n = P[o++];
      for (let i = 0; i < n; i++) {
        const x = P[o + 2 * i], z = P[o + 2 * i + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      o += 2 * n;
    }
    if (x1 + r < 0 || z1 + r < 0 || x0 - r > N || z0 - r > N) continue;
    // fill (even-odd over all rings), pixel centres
    const ja = Math.max(0, Math.ceil(z0 - 0.5)), jb = Math.min(N - 1, Math.floor(z1 - 0.5));
    for (let j = ja; j <= jb; j++) {
      const y = j + 0.5;
      let nx = 0, q = ringStart;
      for (let k = 0; k < nr; k++) {
        const n = P[q++];
        for (let i = 0, l = n - 1; i < n; l = i++) {
          const ax = P[q + 2 * l], az = P[q + 2 * l + 1], bx = P[q + 2 * i], bz = P[q + 2 * i + 1];
          if ((az > y) !== (bz > y) && nx < xs.length) xs[nx++] = ax + (y - az) / (bz - az) * (bx - ax);
        }
        q += 2 * n;
      }
      if (nx < 2) continue;
      const s = xs.subarray(0, nx).sort();
      for (let k = 0; k + 1 < nx; k += 2) {
        const ia = Math.max(0, Math.ceil(s[k] - 0.5)), ib = Math.min(N - 1, Math.floor(s[k + 1] - 0.5));
        const row = j * N;
        for (let i = ia; i <= ib; i++) mask[row + i] = 1;
      }
    }
    // capsules around every edge (outer + inner rings)
    if (r <= 0) continue;
    const r2 = r * r;
    let q = ringStart;
    for (let k = 0; k < nr; k++) {
      const n = P[q++];
      for (let i = 0, l = n - 1; i < n; l = i++) {
        const ax = P[q + 2 * l], az = P[q + 2 * l + 1], bx = P[q + 2 * i], bz = P[q + 2 * i + 1];
        const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1e-9;
        const ia = Math.max(0, Math.floor(Math.min(ax, bx) - r)), ib = Math.min(N - 1, Math.ceil(Math.max(ax, bx) + r));
        const ja2 = Math.max(0, Math.floor(Math.min(az, bz) - r)), jb2 = Math.min(N - 1, Math.ceil(Math.max(az, bz) + r));
        for (let j = ja2; j <= jb2; j++) {
          const py = j + 0.5 - az, row = j * N;
          for (let i = ia; i <= ib; i++) {
            if (mask[row + i]) continue;
            const px = i + 0.5 - ax;
            let t = (px * dx + py * dz) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
            const ex = px - t * dx, ez = py - t * dz;
            if (ex * ex + ez * ez <= r2) mask[row + i] = 1;
          }
        }
      }
      q += 2 * n;
    }
  }
}

// Exact Euclidean feature transform (Felzenszwalb & Huttenlocher, with argmin): for every texel the nearest texel with
// mask == 0. Writes the offset (clamped to ±127 texels) into out[4k], out[4k + 1] (128 = 0). Texels with mask == 0 get 128.
export function nearestFree(mask, N, out) {
  const INF = 1e20;
  const colX = new Int32Array(N * N);   // pass 1: per row, x of the nearest free texel in that row (-1 none)
  for (let j = 0; j < N; j++) {
    const row = j * N;
    let last = -1;
    for (let i = 0; i < N; i++) { if (!mask[row + i]) last = i; colX[row + i] = last; }
    last = -1;
    for (let i = N - 1; i >= 0; i--) {
      if (!mask[row + i]) last = i;
      if (last >= 0 && (colX[row + i] < 0 || last - i < i - colX[row + i])) colX[row + i] = last;
    }
  }
  const f = new Float64Array(N), v = new Int32Array(N), zb = new Float64Array(N + 1);
  for (let i = 0; i < N; i++) {
    // pass 2 along the column: lower envelope of parabolas y -> (y - q)² + f(q)
    for (let q = 0; q < N; q++) { const c = colX[q * N + i]; f[q] = c < 0 ? INF : (c - i) * (c - i); }
    let k = -1;
    for (let q = 0; q < N; q++) {
      if (f[q] >= INF) continue;
      if (k < 0) { k = 0; v[0] = q; zb[0] = -INF; zb[1] = INF; continue; }
      let s;
      for (;;) {   // zb[0] = -INF: never pops below k = 0
        const p = v[k];
        s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
        if (s <= zb[k]) k--; else break;
      }
      k++; v[k] = q; zb[k] = s; zb[k + 1] = INF;
    }
    if (k < 0) { for (let q = 0; q < N; q++) { const o = 4 * (q * N + i); out[o] = 128; out[o + 1] = 128; } continue; }
    let m = 0;
    for (let q = 0; q < N; q++) {
      while (zb[m + 1] < q) m++;
      const o = 4 * (q * N + i);
      if (!mask[q * N + i]) { out[o] = 128; out[o + 1] = 128; continue; }
      const qy = v[m], qx = colX[qy * N + i];
      let ox = qx - i, oz = qy - q;
      const a = Math.max(Math.abs(ox), Math.abs(oz));
      if (a > 127) { ox = Math.round(ox * 127 / a); oz = Math.round(oz * 127 / a); }
      out[o] = 128 + ox; out[o + 1] = 128 + oz;
    }
  }
}

// ---- roads (data/roads.bin "TJR2"/"TJR1", tools/encode_roads.py): carriageway half width per chain, marked centre line
export function decodeRoads(buf) {
  const dv = new DataView(buf), magic = String.fromCharCode(...new Uint8Array(buf, 0, 4));
  const wide = magic === 'TJR2';
  if (!wide && magic !== 'TJR1') return [];
  let o = 4; const n = dv.getUint32(o, true); o += 4;
  const out = [];
  for (let c = 0; c < n; c++) {
    const cls = dv.getUint8(o), fl = dv.getUint8(o + 1), lanes = dv.getUint8(o + 2), np = dv.getUint16(o + 4, true); o += 8;
    const pts = new Float32Array(2 * np), seg = new Uint8Array(np);
    for (let i = 0; i < np; i++) {
      if (wide) { pts[2 * i] = dv.getInt32(o, true); pts[2 * i + 1] = dv.getInt32(o + 4, true); o += 8; }
      else { pts[2 * i] = dv.getInt16(o, true); pts[2 * i + 1] = dv.getInt16(o + 2, true); o += 4; }
      seg[i] = dv.getUint8(o); o += 2;   // seg flags, layer
    }
    if (cls > 7) continue;   // rail / aerialways
    const oneway = !!(fl & 1), link = !!(fl & 2);
    const ln = lanes || (oneway ? (cls <= 1 && !link ? 2 : 1) : 2);
    const lw = cls <= 1 ? 3.5 : cls <= 3 ? 3.2 : 3.0;
    const hw = Math.max(2.2, ln * lw / 2);
    // a dashed centre line where it is a 2-lane carriageway (two-way 2 lanes, or a oneway / dual carriageway with 2)
    const line = ln === 2 && cls <= 6 && !link;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < np; i++) { const x = pts[2 * i], z = pts[2 * i + 1]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    out.push({ cls, hw, line, pts, seg, x0, x1, z0, z1 });
  }
  return out;
}
const B_RANGE = 8;   // m beyond the edge that B still encodes
// rasterise road edge distance (B) and centre-line lateral offset (A) into out; ox, oz = window origin (m), res = m/texel
export function rasterRoads(roads, N, ox, oz, res, out) {
  const W = N * res, dE = new Float32Array(N * N).fill(B_RANGE), dL = new Float32Array(N * N).fill(1e9);
  for (const R of roads) {
    if (R.x1 < ox - 20 || R.x0 > ox + W + 20 || R.z1 < oz - 20 || R.z0 > oz + W + 20) continue;
    const P = R.pts, np = P.length / 2, reach = R.hw + B_RANGE;
    for (let s = 0; s + 1 < np; s++) {
      if (R.seg[s] & 3) continue;   // bridge / tunnel: not on the ground here
      const ax = (P[2 * s] - ox) / res, az = (P[2 * s + 1] - oz) / res, bx = (P[2 * s + 2] - ox) / res, bz = (P[2 * s + 3] - oz) / res;
      const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz; if (L2 < 1e-6) continue;
      const L = Math.sqrt(L2), rr = reach / res;
      const ia = Math.max(0, Math.floor(Math.min(ax, bx) - rr)), ib = Math.min(N - 1, Math.ceil(Math.max(ax, bx) + rr));
      const ja = Math.max(0, Math.floor(Math.min(az, bz) - rr)), jb = Math.min(N - 1, Math.ceil(Math.max(az, bz) + rr));
      if (ia > ib || ja > jb) continue;
      for (let j = ja; j <= jb; j++) {
        const py = j + 0.5 - az;
        for (let i = ia; i <= ib; i++) {
          const px = i + 0.5 - ax, k = j * N + i;
          let t = (px * dx + py * dz) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = px - t * dx, ez = py - t * dz, d = Math.sqrt(ex * ex + ez * ez) * res;
          const de = d - R.hw;
          if (de < dE[k]) dE[k] = de;
          if (R.line && d < R.hw && d < Math.abs(dL[k])) dL[k] = (px * dz - py * dx) / L * res;   // signed lateral (m)
        }
      }
    }
  }
  for (let k = 0; k < N * N; k++) {
    out[4 * k + 2] = Math.max(0, Math.min(255, Math.round(128 + 16 * dE[k])));
    out[4 * k + 3] = dL[k] > 1e8 ? 255 : Math.max(0, Math.min(254, Math.round(128 + 10 * dL[k])));
  }
}

// ---- sky view of the ground (ambient occlusion by the buildings), stored below the main field
// The ground's share of the (uniform) sky it sees: V = mean over 8 azimuths of cos²(horizon elevation), the horizon from
// the building heights around it (half resolution: M = N / 2 texels of 2 × res, out to AO_REACH m). V = 0.5 at the foot of
// a long wall, ~0.2 in a narrow courtyard, 1 in the open; the terrain shader multiplies its ambient (sky) light by it.
// Layout (RGBA8 texture N × (N + M / 4)): AO texel (u, v) -> texel (u, N + (v >> 2)), channel v & 3 (byte = V × 255);
// columns M..N-1 of those rows are unused. Texels under a building get the darkest free neighbour (the wall foot), so
// bilinear filtering reaches the wall-foot value at the wall.
export const AO_REACH = 44;   // m
export function skyView(P, H, N, res, out) {
  const M = N >> 1, res2 = res * 2, PAD = Math.ceil(AO_REACH / res2) + 1, MW = M + 2 * PAD;
  const hm = new Float32Array(MW * MW);
  // building heights (max over overlapping footprints), even-odd fill of all rings, texel centres
  const xs = new Float64Array(4096);
  let o = 0, b = 0;
  while (o < P.length) {
    const nr = P[o]; o += 2;
    const ringStart = o, h = H[b++] || 0;
    let z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < nr; k++) { const n = P[o++]; for (let i = 0; i < n; i++) { const z = P[o + 2 * i + 1] * 0.5; if (z < z0) z0 = z; if (z > z1) z1 = z; } o += 2 * n; }
    if (h <= 0) continue;
    const ja = Math.max(-PAD, Math.ceil(z0 - 0.5)), jb = Math.min(M + PAD - 1, Math.floor(z1 - 0.5));
    for (let j = ja; j <= jb; j++) {
      const y = j + 0.5;
      let nx = 0, q = ringStart;
      for (let k = 0; k < nr; k++) {
        const n = P[q++];
        for (let i = 0, l = n - 1; i < n; l = i++) {
          const az = P[q + 2 * l + 1] * 0.5, bz = P[q + 2 * i + 1] * 0.5;
          if ((az > y) !== (bz > y) && nx < xs.length) { const ax = P[q + 2 * l] * 0.5, bx = P[q + 2 * i] * 0.5; xs[nx++] = ax + (y - az) / (bz - az) * (bx - ax); }
        }
        q += 2 * n;
      }
      if (nx < 2) continue;
      const s = xs.subarray(0, nx).sort(), row = (j + PAD) * MW + PAD;
      for (let k = 0; k + 1 < nx; k += 2) {
        const ia = Math.max(-PAD, Math.ceil(s[k] - 0.5)), ib = Math.min(M + PAD - 1, Math.floor(s[k + 1] - 0.5));
        for (let i = ia; i <= ib; i++) if (hm[row + i] < h) hm[row + i] = h;
      }
    }
  }
  // occupancy of 16-texel blocks, dilated by the reach: texels with no building in reach see the whole sky
  const BS = 16, NB = Math.ceil(MW / BS), occ = new Uint8Array(NB * NB), near = new Uint8Array(NB * NB), R = Math.ceil((AO_REACH / res2) / BS) + 1;
  for (let j = 0; j < MW; j++) for (let i = 0; i < MW; i++) if (hm[j * MW + i] > 0) occ[((j / BS) | 0) * NB + ((i / BS) | 0)] = 1;
  for (let bj = 0; bj < NB; bj++) for (let bi = 0; bi < NB; bi++) if (occ[bj * NB + bi])
    for (let y = Math.max(0, bj - R); y <= Math.min(NB - 1, bj + R); y++) for (let x = Math.max(0, bi - R); x <= Math.min(NB - 1, bi + R); x++) near[y * NB + x] = 1;
  // march: 8 azimuths, distances growing ~1.35x per step
  const D = [], dist = [1, 2, 3, 4, 5.5, 7.5, 10, 13.5, 18, 24, AO_REACH / res2 - 0.5].filter(d => d * res2 <= AO_REACH);
  for (let a = 0; a < 8; a++) {
    const ca = Math.cos(a * Math.PI / 4), sa = Math.sin(a * Math.PI / 4);
    for (const d of dist) { const du = Math.round(ca * d), dv = Math.round(sa * d); D.push(dv * MW + du, 1 / (Math.hypot(du, dv) * res2)); }
  }
  const ns = dist.length, V = new Float32Array(M * M);
  for (let v = 0; v < M; v++) for (let u = 0; u < M; u++) {
    const k = (v + PAD) * MW + u + PAD;
    if (hm[k] > 0) { V[v * M + u] = -1; continue; }
    if (!near[(((v + PAD) / BS) | 0) * NB + (((u + PAD) / BS) | 0)]) { V[v * M + u] = 1; continue; }
    let sum = 0;
    for (let a = 0, q = 0; a < 8; a++) {
      let t = 0;
      for (let s = 0; s < ns; s++, q += 2) { const h = hm[k + D[q]]; if (h > 0) { const tt = h * D[q + 1]; if (tt > t) t = tt; } }
      sum += 1 / (1 + t * t);   // cos² of the horizon elevation
    }
    V[v * M + u] = sum / 8;
  }
  // texels under buildings: darkest free 8-neighbour, a few passes inward; the rest (deep inside) 0.4
  for (let pass = 0; pass < 3; pass++) {
    let any = false;
    for (let v = 0; v < M; v++) for (let u = 0; u < M; u++) {
      const k = v * M + u; if (V[k] !== -1) continue;
      let m = 2;
      for (let dv = -1; dv <= 1; dv++) for (let du = -1; du <= 1; du++) {
        const uu = u + du, vv = v + dv; if (uu < 0 || vv < 0 || uu >= M || vv >= M) continue;
        const x = V[vv * M + uu]; if (x >= 0 && x < m) m = x;
      }
      if (m < 2) { V[k] = -2 - m; any = true; }   // (marked: not used as a source in this pass)
    }
    for (let k = 0; k < M * M; k++) if (V[k] <= -2) V[k] = -2 - V[k];
    if (!any) break;
  }
  for (let v = 0; v < M; v++) {
    const row = 4 * ((N + (v >> 2)) * N), c = v & 3;
    for (let u = 0; u < M; u++) { const x = V[v * M + u]; out[row + 4 * u + c] = Math.round((x < 0 ? 0.4 : x) * 255); }
  }
}
