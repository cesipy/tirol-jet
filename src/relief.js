// Fine mountain relief (data/relief.bin, built by tools/encode_relief.py from the Land Tirol laser terrain, CC BY 4.0).
// Steep blocks of 32 x 32 grid cells carry heights at 4 x the grid resolution (~6.6 m) as residuals to the drawn triangles of
// the 26 m grid. Loaded before anything asks for a height (world.js), so physics, mesh, trees, houses and craters agree.
//   makeRelief()     decoded blocks: R.at[bj * bw + bi] = block number k or -1, residuals R.res (Int16, 1/4 m) from R.off[k] on,
//                    (32 * R.sub[k] + 1)^2 samples, R.sub[k] = 4, or 2 where the ground is gentle
//   reliefSampler()  height functions; self-contained on purpose: trees.worker.js imports it, photomesh.js pastes its source
// undo pack() of tools/encode_relief.py: zigzag prediction errors (low byte plane, high byte plane) -> values, w per row
export function unpack(lo, hi, w, h, out, o = 0) {
  for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
    const z = lo[k] | (hi[k] << 8), e = z & 1 ? -((z + 1) >> 1) : z >> 1, q = o + k;
    out[q] = e + (j && i ? (3 * (out[q - 1] + out[q - w]) - 2 * out[q - w - 1] + 2) >> 2 : i ? out[q - 1] : j ? out[q - w] : 0);
  }
  return out;
}
export async function gunzip(buf) {
  const u = new Uint8Array(buf); if (u[0] !== 0x1f || u[1] !== 0x8b) return u;   // (a server that sent it with Content-Encoding: already plain)
  return new Uint8Array(await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
export function makeRelief(raw) {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength), u = k => dv.getUint32(4 + 4 * k, true);
  if (dv.getUint32(0) !== 0x544a524c || u(0) !== 1) throw new Error('relief.bin: unknown format');
  const bw = u(1), bh = u(2), n = u(3), full = u(4), B = u(5), scale = u(6);
  const at = new Int16Array(bw * bh).fill(-1), blk = new Uint16Array(n), err = new Float32Array(2 * n), sub = new Uint8Array(n), off = new Uint32Array(n);
  let o = 32, total = 0;
  for (let k = 0; k < n; k++, o += 2) { const v = dv.getUint16(o, true); sub[k] = v >> 15 ? full / 2 : full; blk[k] = v & 0x7fff; at[blk[k]] = k; off[k] = total; total += (B * sub[k] + 1) ** 2; }
  for (let k = 0; k < 2 * n; k++) err[k] = raw[o++] / 4;
  const res = new Int16Array(total);
  for (let k = 0; k < n; k++) { const w = B * sub[k] + 1, c = w * w, q = o + off[k]; unpack(raw.subarray(q, q + c), raw.subarray(q + total, q + total + c), w, w, res, off[k]); }
  return { bw, bh, n, B, scale, sub, off, at, blk, err, res };
}
// g = { hts, W, H, cell, X0, Z0 }, R = relief or null. tri(x, z): the drawn triangles at full detail; bil(x, z): smooth (bilinear)
export function reliefSampler(g, R) {
  const { hts, W, H, cell, X0, Z0 } = g;
  const read = (x, z, smooth) => {
    let fi = (x - X0) / cell - 0.5, fj = (z - Z0) / cell - 0.5;
    fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
    const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
    const h00 = hts[k], h10 = hts[k + 1], h01 = hts[k + W], h11 = hts[k + W + 1];
    const s = R ? R.at[((j / R.B) | 0) * R.bw + ((i / R.B) | 0)] : -1;
    if (s === undefined || s < 0) return smooth ? (h00 * (1 - a) + h10 * a) * (1 - b) + (h01 * (1 - a) + h11 * a) * b
      : a + b <= 1 ? h00 + (h10 - h00) * a + (h01 - h00) * b : h11 + (h01 - h11) * (1 - a) + (h10 - h11) * (1 - b);
    // inside a relief block: triangle plane of the grid + residual, itself on fine triangles / bilinear
    const base = a + b <= 1 ? h00 + (h10 - h00) * a + (h01 - h00) * b : h11 + (h01 - h11) * (1 - a) + (h10 - h11) * (1 - b);
    const f = R.sub[s], u = (fi - (i - i % R.B)) * f, v = (fj - (j - j % R.B)) * f, p = u | 0, q = v | 0, c = u - p, d = v - q, S = R.B * f + 1, m = R.off[s] + q * S + p, r = R.res;
    const r00 = r[m], r10 = r[m + 1], r01 = r[m + S], r11 = r[m + S + 1];
    return base + (smooth ? (r00 * (1 - c) + r10 * c) * (1 - d) + (r01 * (1 - c) + r11 * c) * d
      : c + d <= 1 ? r00 + (r10 - r00) * c + (r01 - r00) * d : r11 + (r01 - r11) * (1 - c) + (r10 - r11) * (1 - d)) / R.scale;
  };
  return { tri: (x, z) => read(x, z, false), bil: (x, z) => read(x, z, true) };
}
