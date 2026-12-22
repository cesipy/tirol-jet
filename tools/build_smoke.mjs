// Lit smoke atlas for src/smoke.js: 4 procedural billows, density volumes ray-integrated offline with self-shadowing.
//   node tools/build_smoke.mjs [out.webp]      (needs python3 + Pillow for the WebP file; own work, no source images)
// Output: 1024x1024 grey WebP = 2x2 planes of 512x512, each a 2x2 atlas of 256 px billows:
//   [mean light | light from the right minus from the left] / [from the top minus from below | opacity]   (signed ones: 128 = 0)
import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const N = 256, D = 128, OUT = path.resolve(process.argv[2] || new URL('../data/img/smoke.webp', import.meta.url).pathname);
const rng = s => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const G = new Float32Array(4096 * 3); { const r = rng(5); for (let i = 0; i < 4096; i++) { const z = r() * 2 - 1, a = r() * 6.2832, q = Math.sqrt(1 - z * z); G[3 * i] = q * Math.cos(a); G[3 * i + 1] = q * Math.sin(a); G[3 * i + 2] = z; } }
const h = (x, y, z) => { let k = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683)) | 0; k = Math.imul(k ^ (k >>> 13), 1274126177); return ((k ^ (k >>> 16)) & 4095) * 3; };
function gn(x, y, z) {   // gradient noise, about -0.7..0.7
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), a = x - i, b = y - j, c = z - k, f = t => t * t * t * (t * (t * 6 - 15) + 10), u = f(a), v = f(b), w = f(c); let s = 0;
  for (let q = 0; q < 8; q++) { const X = q & 1, Y = q >> 1 & 1, Z = q >> 2, g = h(i + X, j + Y, k + Z); s += (G[g] * (a - X) + G[g + 1] * (b - Y) + G[g + 2] * (c - Z)) * (X ? u : 1 - u) * (Y ? v : 1 - v) * (Z ? w : 1 - w); }
  return s; }
const ss = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const plane = Array.from({ length: 4 }, () => new Float32Array(4 * N * N));
for (let cell = 0; cell < 4; cell++) {
  const r = rng(7 + cell * 31), S = [], ox = 11.3 + 20.7 * cell;
  for (let i = 0; i < 26; i++) { const a = r() * 6.2832, z = r() * 2 - 1, q = Math.sqrt(1 - z * z), R = 0.58 * Math.cbrt(r()); S.push([q * Math.cos(a) * R, q * Math.sin(a) * R, z * R, 0.18 + 0.2 * r()]); }
  const d = new Float32Array(N * N * D);
  for (let k = 0; k < D; k++) for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = (i + 0.5) / N * 2 - 1, y = 1 - (j + 0.5) / N * 2, z = (k + 0.5) / D * 2 - 1, rr = Math.hypot(x, y, z); if (rr > 0.95) continue;
    let e = 0; for (const s of S) { const t = 1 - Math.hypot(x - s[0], y - s[1], z - s[2]) / s[3]; e += Math.exp(9 * t); }
    e = Math.log(e) / 9; if (e < -0.9) continue;
    const wx = x + 0.05 * gn(x * 3 + ox, y * 3, z * 3 + 9), wy = y + 0.05 * gn(x * 3 + ox, y * 3 + 7, z * 3);
    let b = 0, am = 0.55, X = wx * 3.3, Y = wy * 3.3, Z = z * 3.3;   // |noise| = bulges with creases; every octave is rotated (no lattice planes)
    for (let o = 0; o < 5; o++) { const u = 0.36 * X + 0.48 * Y - 0.8 * Z, v = -0.8 * X + 0.6 * Y, t = 0.48 * X + 0.64 * Y + 0.6 * Z; b += am * Math.abs(gn(u + ox + 0.37, v + 3 * o + 0.61, t + 0.23)) * 1.9; am *= 0.6; X = u * 2.03; Y = v * 2.03; Z = t * 2.03; }
    d[(k * N + j) * N + i] = ss(-0.06, 0.36, e * 0.8 + (b - 0.5) * 1.05 - 0.7 * ss(0.62, 0.95, rr)) * (0.5 + 0.5 * ss(0, 0.6, e));
  }
  const ox6 = [], step = 2 / N, K = 24;   // optical depth towards the light in 6 directions
  const T = t => 0.62 * Math.exp(-t) + 0.38 * Math.exp(-0.22 * t);                       // two lobes: cheap multiple scattering
  const sweep = (n1, n2, len, at, dl) => { const o = new Float32Array(d.length); for (let a = 0; a < n1; a++) for (let b = 0; b < n2; b++) { let t = 0; for (let c = 0; c < len; c++) { const q = at(a, b, c); o[q] = T(t + 0.5 * d[q] * dl * K); t += d[q] * dl * K; } } return o; };
  const I = (i, j, k) => (k * N + j) * N + i, st = 2 / D;
  ox6.push(sweep(N, D, N, (j, k, c) => I(N - 1 - c, j, k), step), sweep(N, D, N, (j, k, c) => I(c, j, k), step),       // right, left
    sweep(N, D, N, (i, k, c) => I(i, c, k), step), sweep(N, D, N, (i, k, c) => I(i, N - 1 - c, k), step),              // top, bottom
    sweep(N, N, D, (i, j, c) => I(i, j, D - 1 - c), st), sweep(N, N, D, (i, j, c) => I(i, j, c), st));                 // front (viewer at +z), back
  const cx = (cell & 1) * N, cy = (cell >> 1) * N;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let tr = 1; const L = [0, 0, 0, 0, 0, 0]; let w = 0;
    for (let k = D - 1; k >= 0 && tr > 1e-3; k--) { const q = I(i, j, k), a = 1 - Math.exp(-d[q] * st * 7); if (a <= 0) continue; for (let m = 0; m < 6; m++) L[m] += tr * a * ox6[m][q]; w += tr * a; tr *= 1 - a; }
    const p = (cy + j) * 2 * N + cx + i; if (w > 0) for (let m = 0; m < 6; m++) L[m] /= w; else L.fill(0.6);
    plane[0][p] = (L[0] + L[1] + L[2] + L[3] + L[4] + L[5]) / 6; plane[1][p] = 0.5 + (L[0] - L[1]) * 0.5; plane[2][p] = 0.5 + (L[2] - L[3]) * 0.5; plane[3][p] = w;
  }
}
const W = 4 * N, img = Buffer.alloc(W * W); let mx = [0, 0, 0, 0];
for (let m = 0; m < 4; m++) for (let j = 0; j < 2 * N; j++) for (let i = 0; i < 2 * N; i++) { const v = plane[m][j * 2 * N + i]; mx[m] = Math.max(mx[m], v); img[((m >> 1) * 2 * N + j) * W + (m & 1) * 2 * N + i] = Math.round(255 * Math.max(0, Math.min(1, v))); }
const pgm = path.join(os.tmpdir(), `smoke_${process.pid}.pgm`); fs.writeFileSync(pgm, Buffer.concat([Buffer.from(`P5 ${W} ${W} 255\n`), img]));
const e = spawnSync('python3', ['-c', 'import sys\nfrom PIL import Image\nImage.open(sys.argv[1]).convert("RGB").save(sys.argv[2],quality=82,method=6)', pgm, OUT], { stdio: 'inherit' }); fs.unlinkSync(pgm);
console.log(OUT, fs.existsSync(OUT) ? fs.statSync(OUT).size : 'FAILED', 'max', mx.map(x => x.toFixed(2)).join(' ')); process.exitCode = e.status;
