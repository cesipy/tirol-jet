// Large-scale sky visibility of the terrain, baked once from the height field in a worker (~3 s in the background, half resolution = 52 m cells):
// gullies, forest valleys and the feet of steep walls see less sky and get less sky light (graphics.js terrain, channel G of the
// waterMap sampler it reads anyway: no extra texture read; R = smoothed terrain height for the cloud shadows). Only what rises above the cell's own tangent plane counts: an even
// slope stays 1 (its tilt is already in the n.y term of the ambient light).
import { THREE } from './ctx.js';

const SRC = `self.onmessage = ({ data: { h, W, H, cell, lo } }) => {
  const t0 = performance.now(), lv = [];
  const half = (a, w, hh) => { const nw = w >> 1, nh = hh >> 1, o = new Float32Array(nw * nh);
    for (let j = 0, k = 0; j < nh; j++) for (let i = 0; i < nw; i++, k++) { const q = 2 * j * w + 2 * i; o[k] = (a[q] + a[q + 1] + a[q + w] + a[q + w + 1]) * 0.25; }
    return { a: o, w: nw, h: nh }; };
  lv.push(half(h, W, H)); for (let l = 1; l < 5; l++) lv.push(half(lv[l - 1].a, lv[l - 1].w, lv[l - 1].h));
  const { a: A, w, h: hh } = lv[0], c = cell * 2, ND = 12, out = new Uint8Array(w * hh * 2);
  // samples per direction: distance (cells of level 0) and the height level read there (wider average further out)
  const ST = [[1.5, 0], [3, 0], [5.5, 1], [10, 2], [19, 3], [36, 3], [70, 4]], S = [];
  for (let d = 0; d < ND; d++) { const an = (d + 0.5) / ND * 2 * Math.PI, x = Math.cos(an), z = Math.sin(an); S.push([x, z, ST.map(([r, l]) => [x * r, z * r, 1 / (r * c), l])]); }
  for (let j = 0; j < hh; j++) for (let i = 0; i < w; i++) {
    const k = j * w + i, y = A[k], i0 = i > 1 ? i - 2 : 0, i1 = i < w - 2 ? i + 2 : w - 1, j0 = j > 1 ? j - 2 : 0, j1 = j < hh - 2 ? j + 2 : hh - 1;
    const gx = (A[j * w + i1] - A[j * w + i0]) / ((i1 - i0) * c), gz = (A[j1 * w + i] - A[j0 * w + i]) / ((j1 - j0) * c);
    let occ = 0;
    for (let d = 0; d < ND; d++) {
      const D = S[d], P = D[2], tp = gx * D[0] + gz * D[1]; let t = tp;
      for (let s = 0; s < P.length; s++) { const q = P[s], L = lv[q[3]], f = 1 / (1 << q[3]); let x = ((i + 0.5 + q[0]) * f) | 0, z = ((j + 0.5 + q[1]) * f) | 0;
        if (x < 0 || z < 0 || x >= L.w || z >= L.h) break;
        const e = (L.a[z * L.w + x] - y) * q[2]; if (e > t) t = e; }
      if (t > tp) { const a = (t - tp) / (1 + t * tp); occ += a * a / (1 + a * a); }   // sin2 of the angle above the tangent plane
    }
    if (lo) {   // R = the smoothed height of sky.js (HEIGHT_LO), bilinear: cloud shadow of the terrain shader
      const x = Math.max(0, Math.min(lo.W - 1.001, (i + 0.5) / w * lo.W - 0.5)), z = Math.max(0, Math.min(lo.H - 1.001, (j + 0.5) / hh * lo.H - 0.5)), a = x | 0, b = z | 0, fx = x - a, fz = z - b, q = b * lo.W + a, D = lo.data;
      out[2 * k] = (D[q] * (1 - fx) + D[q + 1] * fx) * (1 - fz) + (D[q + lo.W] * (1 - fx) + D[q + lo.W + 1] * fx) * fz + 0.5;
    }
    out[2 * k + 1] = 255 * Math.pow(1 - occ / ND, 1.6) + 0.5;   // (a bit stronger than the plain mean: the gullies are narrower than the 26 m grid)
  }
  self.postMessage({ out, w, h: hh, ms: performance.now() - t0 }, [out.buffer]);
};`;

export function bakeSkyVis(world, lo) {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return new Promise(res => {
    const url = URL.createObjectURL(new Blob([SRC], { type: 'text/javascript' })), wk = new Worker(url), h = world.hts.slice();
    const end = t => { wk.terminate(); URL.revokeObjectURL(url); res(t); };
    wk.onerror = e => { console.warn('sky visibility', e.message); end(null); };
    wk.onmessage = ({ data: d }) => {
      const t = new THREE.DataTexture(d.out, d.w, d.h, THREE.RGFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.unpackAlignment = 1; t.needsUpdate = true;
      t.userData = { ms: d.ms }; end(t);
    };
    wk.postMessage({ h, W: world.W, H: world.H, cell: world.cell, lo: lo?.data ? lo : null }, [h.buffer]);
  });
}
