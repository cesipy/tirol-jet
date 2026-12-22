// Ground material layers for the terrain shader (graphics.js): tileable 512² RGBA8 maps, generated once at start, no external
// assets. They live in ONE sampler2DArray together with the two older maps (layers 0 / 1 = detA / detB), so the terrain shader
// needs one texture unit for all of them (it had two for detA + detB).
//   2 grass   R tuft / blade height, GB slope (0.5 = flat), A slow patches (dry / lush)
//   3 soil    R clods + stones height, GB slope, A scattered stones / straw
//   4 rock    R relief of broken limestone (ledges, blocks, gullies), GB slope, A open cracks (1 = crack)
//   5 snow    R wind crust (sastrugi), GB slope, A dirt / old-snow mottling
//   6 crowns  R height of the tree crowns seen from above, GB slope (m per m / 3): forest canopy (canopy.js), not stretched
// Every R / A is stretched to mean 0.5, so a layer fades to "no change" in its small mips: nothing shimmers in the distance.
export const GN = 512, GLAYERS = 7;
export const CROWN_TILE = 236;      // m per tile of layer 6 (40 x 40 crowns)
export const CROWN_H = 11;          // relief depth of the crown layer (m)
const N = GN, M = N - 1;

function tools(seed) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  // tileable value noise, fu x fv cells: whole field at once (separable quintic weights, ~4 ms per octave)
  const noise = (fu, fv = fu) => {
    const g = new Float32Array(fu * fv); for (let k = 0; k < g.length; k++) g[k] = rnd();
    const out = new Float32Array(N * N), ix = new Int32Array(N), wx = new Float32Array(N), q = t => t * t * t * (t * (t * 6 - 15) + 10);
    for (let x = 0; x < N; x++) { const f = x * fu / N; ix[x] = f | 0; wx[x] = q(f - ix[x]); }
    for (let y = 0; y < N; y++) {
      const f = y * fv / N, j = f | 0, b = q(f - j), r0 = j * fu, r1 = ((j + 1) % fv) * fu;
      for (let x = 0; x < N; x++) { const i = ix[x], i1 = i + 1 === fu ? 0 : i + 1, a = wx[x]; const u = g[r0 + i] + (g[r0 + i1] - g[r0 + i]) * a, v = g[r1 + i] + (g[r1 + i1] - g[r1 + i]) * a; out[y * N + x] = u + (v - u) * b; }
    }
    return out;
  };
  const fbm = (f0, oct, gain = 0.55, ridged = false) => {
    const out = new Float32Array(N * N); let a = 1, sum = 0;
    for (let o = 0, f = f0; o < oct; o++, f *= 2, a *= gain) { const n = noise(f); sum += a; for (let k = 0; k < out.length; k++) { let v = n[k]; if (ridged) { v = 1 - Math.abs(2 * v - 1); v *= v; } out[k] += v * a; } }
    for (let k = 0; k < out.length; k++) out[k] /= sum;
    return out;
  };
  // ridged fbm of cells that are longer along v (fu > fv): gullies running down a wall
  const stretched = (fu, fv, oct, gain) => { const out = new Float32Array(N * N); let a = 1; for (let o = 0; o < oct; o++, fu *= 2, fv *= 2, a *= gain) { const n = noise(fu, fv); for (let k = 0; k < out.length; k++) { const v = 1 - Math.abs(2 * n[k] - 1); out[k] += v * v * a; } } return out; };
  // jittered cells: distance to the nearest and the second nearest point (px) and the id of the nearest
  const cells = (c, jit = 0.8) => {
    const cs = N / c, px = new Float32Array(c * c), py = new Float32Array(c * c), F1 = new Float32Array(N * N), F2 = new Float32Array(N * N), id = new Uint16Array(N * N);
    for (let k = 0; k < c * c; k++) { px[k] = (k % c + 0.5 + jit * (rnd() - 0.5)) * cs; py[k] = ((k / c | 0) + 0.5 + jit * (rnd() - 0.5)) * cs; }
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const ci = x / cs | 0, cj = y / cs | 0; let a = 1e9, b = 1e9, n = 0;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        const q = ((cj + v + c) % c) * c + (ci + u + c) % c; let dx = px[q] - x, dy = py[q] - y;
        if (dx > N / 2) dx -= N; else if (dx < -N / 2) dx += N; if (dy > N / 2) dy -= N; else if (dy < -N / 2) dy += N;
        const d = dx * dx + dy * dy; if (d < a) { b = a; a = d; n = q; } else if (d < b) b = d;
      }
      const k = y * N + x; F1[k] = Math.sqrt(a) / cs; F2[k] = Math.sqrt(b) / cs; id[k] = n;
    }
    return { F1, F2, id, rand: new Float32Array(c * c).map(rnd) };
  };
  // read field f displaced by (ax, ay) * amp px (nearest: the displaced fields are smooth)
  const warp = (f, ax, ay, amp) => { const o = new Float32Array(N * N); for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const k = y * N + x; o[k] = f[((y + Math.round((ay[k] - 0.5) * amp)) & M) * N + ((x + Math.round((ax[k] - 0.5) * amp)) & M)]; } return o; };
  return { rnd, noise, fbm, stretched, cells, warp };
}
// stretch to mean 0.5 and the given deviation
function norm(f, dev) {
  let m = 0, v = 0; for (const x of f) m += x; m /= f.length; for (const x of f) v += (x - m) * (x - m); v = Math.sqrt(v / f.length) || 1;
  for (let k = 0; k < f.length; k++) f[k] = 0.5 + (f[k] - m) / v * dev;
  return f;
}
const enc = v => v <= 0 ? 0 : v >= 1 ? 255 : v * 255 + 0.5 | 0;
function pack(out, layer, h, a, slope) {
  const o = layer * N * N * 4;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const k = y * N + x, q = o + 4 * k;
    const sx = h[y * N + ((x + M) & M)] - h[y * N + ((x + 1) & M)], sy = h[((y + M) & M) * N + x] - h[((y + 1) & M) * N + x];
    out[q] = enc(h[k]); out[q + 1] = enc(0.5 + 0.5 * Math.tanh(sx * slope)); out[q + 2] = enc(0.5 + 0.5 * Math.tanh(sy * slope)); out[q + 3] = enc(a[k]);
  }
}
// one layer into `out` (RGBA, layer * N * N * 4)
export function groundLayer(layer, out) {
  const T = tools(4711 + layer * 977), L = N * N;
  if (layer === 2) {   // tufts of many sizes, each a fan of blades: bright tips over dark gaps
    const h = new Float32Array(L);
    const tuft = (x0, y0, R, top) => { const n = 7 + R * 1.6 | 0, lean = T.rnd() * 6.283;
      for (let b = 0; b < n; b++) { const an = T.rnd() * 6.283, len = R * (0.45 + 0.75 * T.rnd()), bend = 0.5 * (T.rnd() - 0.5) + 0.25 * Math.sin(an - lean); let x = x0 + Math.cos(an) * R * 0.15, y = y0 + Math.sin(an) * R * 0.15, d = an;
        const st = Math.ceil(len); for (let s = 0; s < st; s++) { const t = s / st, v = top * (0.35 + 0.65 * Math.sin(Math.min(1, t * 1.25) * 1.57)) * (0.8 + 0.2 * T.rnd()); const k = ((y | 0) & M) * N + ((x | 0) & M); if (h[k] < v) h[k] = v;
          if (R > 9 && t < 0.7) { const k2 = ((y | 0) & M) * N + ((x + 1 | 0) & M); if (h[k2] < v * 0.93) h[k2] = v * 0.93; } d += bend / st; x += Math.cos(d); y += Math.sin(d); } } };
    for (let k = 0; k < 5200; k++) tuft(T.rnd() * N, T.rnd() * N, 5 + 5 * T.rnd(), 0.3 + 0.4 * T.rnd());
    for (let k = 0; k < 700; k++) tuft(T.rnd() * N, T.rnd() * N, 8 + 6 * T.rnd(), 0.5 + 0.35 * T.rnd());
    const c = T.fbm(9, 4, 0.75), p = T.fbm(4, 5, 0.65);
    for (let k = 0; k < L; k++) h[k] = h[k] * (0.65 + 0.65 * c[k]) + c[k] * 0.22;
    pack(out, 2, norm(h, 0.19), norm(p, 0.2), 1.6);
  } else if (layer === 3) {   // clods: rounded cells of two sizes with gaps, crumbs, a few stones
    const a = T.cells(26), b = T.cells(64), f = T.fbm(16, 5, 0.65), big = T.fbm(4, 3), h = new Float32Array(L), st = new Float32Array(L);
    for (let k = 0; k < L; k++) {
      const ca = Math.max(0, 1 - a.F1[k] * a.F1[k] * 2.2) * a.rand[a.id[k]], cb = Math.max(0, 1 - b.F1[k] * b.F1[k] * 2.6) * b.rand[b.id[k]];
      h[k] = ca * 0.5 + cb * 0.4 + f[k] * 0.7 + big[k] * 0.3; st[k] = b.rand[b.id[k]] > 0.86 && b.F1[k] < 0.36 ? 1 : 0.1 * f[k];
    }
    pack(out, 3, norm(h, 0.17), norm(st, 0.16), 2.2);
  } else if (layer === 4) {   // limestone: tilted ledges (v = up on the side projections) broken into blocks, ribs and gullies, cracks
    const w1 = T.fbm(3, 4, 0.55), w2 = T.fbm(5, 4, 0.55), gul = T.warp(T.stretched(7, 2, 4, 0.6), w1, w2, 64), rib = T.warp(T.fbm(5, 5, 0.6, true), w2, w1, 70), fine = T.fbm(24, 4, 0.7, true), blocks = T.warp(T.cells(9).F1, w1, w2, 90);
    const c1 = T.cells(11, 0.95), c2 = T.cells(30, 0.95), h = new Float32Array(L), cr = new Float32Array(L), led = new Float32Array(L);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const k = y * N + x, v = (y / N * 9 + (w1[k] - 0.5) * 3.2 + 9) % 1; led[k] = v < 0.8 ? v / 0.8 : (1 - v) / 0.2; }   // 9 beds per tile: slow rise, short overhang
    const e1 = T.warp(new Float32Array(L).map((_, k) => c1.F2[k] - c1.F1[k]), w2, w1, 60), e2 = T.warp(new Float32Array(L).map((_, k) => c2.F2[k] - c2.F1[k]), w1, w2, 40);
    for (let k = 0; k < L; k++) {
      const ca = Math.max(0, w2[k] * 2.6 - 1.05), cA = Math.max(0, 1 - e1[k] / 0.09) * Math.min(1, ca), cB = Math.max(0, 1 - e2[k] / 0.12) * Math.min(1, Math.max(0, w1[k] * 2.6 - 1.1));
      h[k] = gul[k] * 1.15 + rib[k] * 0.55 + led[k] * 0.26 + (0.6 - blocks[k]) * 0.3 + fine[k] * 0.42 - cA * 0.12 - cB * 0.07; cr[k] = Math.max(cA, cB * 0.6) - led[k] * 0.12 - rib[k] * 0.5;
    }
    pack(out, 4, norm(h, 0.18), norm(cr, 0.17), 5);
  } else if (layer === 5) {   // wind crust: long asymmetric ripples across the wind (u), wavy crests, smooth hollows between
    const w1 = T.fbm(4, 4, 0.5), w2 = T.fbm(6, 3, 0.5), a = T.noise(20, 5), b = T.noise(44, 11), c = T.fbm(48, 3, 0.7), m = T.fbm(3, 5, 0.6), r = new Float32Array(L);
    for (let k = 0; k < L; k++) r[k] = a[k] * 0.6 + b[k] * 0.35;
    const s = T.warp(r, w1, w2, 70), h = new Float32Array(L);
    for (let k = 0; k < L; k++) h[k] = Math.pow(s[k], 1.6) * (0.4 + 1.2 * w2[k]) + c[k] * 0.07 + w1[k] * 0.25;
    pack(out, 5, norm(h, 0.17), norm(m, 0.19), 6);
  } else if (layer === 6) {
    const h = crownTile(N, T.rnd), o = 6 * L * 4, k3 = CROWN_H / (2 * CROWN_TILE / N) / 3;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const q = o + 4 * (y * N + x);
      out[q] = enc(h[y * N + x]); out[q + 1] = enc(0.5 + 0.5 * (h[y * N + ((x + M) & M)] - h[y * N + ((x + 1) & M)]) * k3); out[q + 2] = enc(0.5 + 0.5 * (h[((y + M) & M) * N + x] - h[((y + 1) & M) * N + x]) * k3); out[q + 3] = 255;
    }
  }
}
function crownTile(N, rnd) {   // tiling crown heights (0..1)
  const C = 40, cs = N / C, P = [], H = new Float32Array(N * N);
  for (let k = 0; k < C * C; k++) P.push({ x: (k % C + 0.12 + 0.76 * rnd()) * cs, y: (Math.floor(k / C) + 0.12 + 0.76 * rnd()) * cs, b: rnd() < 0.28, h: 0.55 + 0.45 * Math.sqrt(rnd()), r: cs * (0.62 + 0.3 * rnd()), f: rnd() * 6.283, n: 5 + Math.floor(rnd() * 4) });
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const ci = Math.floor(x / cs), cj = Math.floor(y / cs); let best = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const p = P[((cj + b + C) % C) * C + (ci + a + C) % C];
      let dx = x - p.x, dy = y - p.y; dx -= Math.round(dx / N) * N; dy -= Math.round(dy / N) * N;
      const q = Math.sqrt(dx * dx + dy * dy) / p.r * (1 + 0.13 * Math.sin(Math.atan2(dy, dx) * p.n + p.f));
      if (q < 1) best = Math.max(best, p.b ? p.h * 0.86 * (0.35 + 0.65 * Math.sqrt(1 - q * q)) : p.h * (1 - 0.86 * q));   // round / pointed crown
    }
    H[y * N + x] = best;
  }
  return H;
}

// worker side: { layers } -> the finished layers 2.. (transferred)
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) self.onmessage = () => { const o = new Uint8Array(N * N * 4 * GLAYERS); for (let l = 2; l < GLAYERS; l++) groundLayer(l, o); self.postMessage(o, [o.buffer]); };
// all layers; old = [A, B] (Uint8Array N * N * 4: layers 0 and 1)
export async function groundLayers(old) {
  let o = null;
  try {
    const w = new Worker(new URL('./grounddetail.js', import.meta.url), { type: 'module' });
    o = await new Promise((res, rej) => { w.onmessage = e => res(e.data); w.onerror = rej; setTimeout(rej, 15000); w.postMessage(1); }); w.terminate();
  } catch { o = new Uint8Array(N * N * 4 * GLAYERS); for (let l = 2; l < GLAYERS; l++) { groundLayer(l, o); await new Promise(r => setTimeout(r, 0)); } }
  o.set(old[0], 0); o.set(old[1], N * N * 4);
  return o;
}

// ------------------------------------------------------------------------------------------------ terrain shader parts (graphics.js terrainFS)
export const GROUND_PARS = /* glsl */`
uniform highp sampler2DArray detT;   // detQ (material define, graphics.js terrainDefines): 1.0 = material layers (medium and up), 0.0 = the older two-map detail (low)
vec4 detA(vec2 p, vec2 dx, vec2 dy) { return textureGrad(detT, vec3(p, 0.0), dx, dy); }
vec4 detB(vec2 p, vec2 dx, vec2 dy) { return textureGrad(detT, vec3(p, 1.0), dx, dy); }
vec4 crown(vec2 p, float lod) { return textureLod(detT, vec3(p, 6.0), lod); }
vec4 gLay(float layer, vec2 p, vec2 dx, vec2 dy) { return textureGrad(detT, vec3(p, layer), dx, dy) - 0.5; }
const mat2 gR1 = mat2(0.891, 0.454, -0.454, 0.891), gR2 = mat2(0.309, 0.951, -0.951, 0.309);
`;
// before the photo is read: where the 40 cm photo is magnified, its sample point is pushed about by the tufts (+-25 cm), so a blurred
// edge (path / meadow, field border) becomes a crisp ragged one, for one read that the detail below uses anyway
export const GROUND_PRE = /* glsl */`
  vec4 gMid = vec4(0.0); float gFp = min(length(dWx.xz), length(dWy.xz));   // narrow side of the pixel footprint (m)
  if (detQ > 0.5 && dist < 1500.0) {
    const mat2 K = gR1 * (1.0 / 13.0);
    gMid = gLay(2.0, K * vW.xz, K * dWx.xz, K * dWy.xz);
    pXZ += gMid.gb * (1.1 * (1.0 - smoothstep(0.08, 0.32, gFp)));
  }
`;
export const GROUND_MAIN = /* glsl */`
    vec3 s = sqrt(max(alb, 0.0));                                    // ~ perceptual photo colour
    float mxc = max(s.r, max(s.g, s.b)), mnc = min(s.r, min(s.g, s.b));
    float sat = (mxc - mnc) / max(mxc, 1e-3), lum = dot(s, vec3(0.3, 0.59, 0.11)), grn = s.g - 0.5 * (s.r + s.b), slope = 1.0 - nGeo.y;
    float alp = smoothstep(1650.0, 2000.0, vW.y);
    float wSnow = smoothstep(0.62, 0.8, lum + gMid.r * 0.12) * (1.0 - smoothstep(0.1, 0.2, sat)) * smoothstep(1400.0, 1900.0, vW.y) * (1.0 - smoothstep(0.17, 0.3, slope + gMid.a * 0.1 + (n.y < nGeo.y ? (nGeo.y - n.y) * 0.8 : 0.0)));
    float wVeg = max(smoothstep(0.0, 0.035, grn), (1.0 - smoothstep(0.22, 0.34, lum)) * smoothstep(-0.025, 0.01, grn) * (1.0 - alp)) * (1.0 - wSnow);
    float wRock = (1.0 - wVeg) * (1.0 - wSnow) * max(smoothstep(0.2, 0.42, slope) * smoothstep(0.12, 0.25, lum), alp);
    float wBare = (1.0 - wVeg) * (1.0 - wSnow) * (1.0 - wRock);
    float soil = smoothstep(0.012, 0.055, s.r - s.b) * wBare;            // warm = earth, stubble, gravel; grey = paved
    vec3 am = vec3(0.0), pert = vec3(0.0);
    float wGr = wVeg + wBare, gf = 1.0 - smoothstep(800.0, 1500.0, dist);
    if (wGr > 0.02 && dist < 1500.0) {
      // meadow / forest floor / fields: 13 m map (read before the photo) + 71 m map (tussocks, patches) + close up 2.9 m map
      float veg = step(wBare, wVeg), str = max(wVeg, 0.25 * wBare + 0.75 * soil), g = mix(3.0, 2.0, veg);
      float dark = 1.0 - 0.45 * (1.0 - smoothstep(0.24, 0.4, lum));   // tree shadows and dark floors: less contrast
      const mat2 K2 = gR2 * (1.0 / 71.0);
      vec4 b = gLay(g, K2 * vW.xz, K2 * dWx.xz, K2 * dWy.xz);
      float a = gMid.r * mix(0.8, 1.1, veg) + b.r * 0.55;
      vec2 sl = gMid.gb * gR1 * 1.1 + b.gb * gR2 * 0.7;
      if (gFp < 0.1) {
        const float K1 = 1.0 / 2.9; float c1 = 1.0 - smoothstep(0.05, 0.1, gFp);
        vec4 c = gLay(g, vW.xz * K1, dWx.xz * K1, dWy.xz * K1);
        a += c.r * 1.3 * c1; sl += c.gb * c1; am += soil * max(c.a, 0.0) * 0.5 * c1;
      }
      a *= str * dark * gf;
      float dry = (b.a + gMid.a * 0.6) * wVeg * gf;
      am += a * mix(vec3(1.0, 1.0, 1.1), vec3(1.12, 1.02, 0.7), step(0.0, a)) + max(dry, 0.0) * vec3(0.26, 0.1, -0.1) + min(dry, 0.0) * vec3(0.36, 0.12, 0.34);   // bright tips are yellower; dry and lush patches
      pert.xz += sl * (str * 0.55 * gf);
    }
    float rf = wRock * (1.0 - smoothstep(3500.0, 6000.0, dist)) * (1.0 - 0.6 * smoothstep(0.55, 0.75, lum));   // (pale scree / thin snow: fine relief only)
    if (rf > 0.02) {
      // bare rock: relief on the two side projections (beds stay level), scree on the flat parts
      float st = smoothstep(0.12, 0.35, slope), r1 = 1.0 - smoothstep(600.0, 1300.0, dist);
      vec2 an = nGeo.xz * nGeo.xz; an /= max(an.x + an.y, 1e-4); an = smoothstep(0.42, 0.58, an); an /= an.x + an.y;
      vec3 pr = vec3(0.0); float h = 0.0;
      if (st > 0.02) {
        const vec2 KB = vec2(1.0 / 170.0, 1.0 / 120.0); const float KS = 1.0 / 31.0;
        if (an.x > 0.01) {
          vec4 t = gLay(4.0, vW.zy * KB, dWx.zy * KB, dWy.zy * KB); vec2 q = t.gb; h += (t.r * 1.7 - max(t.a, 0.0) * 0.2) * an.x;
          if (r1 > 0.0) { t = gLay(4.0, vW.zy * KS + 0.37, dWx.zy * KS, dWy.zy * KS); q += t.gb * r1; h += (t.r * 0.7 - max(t.a, 0.0) * 0.25) * r1 * an.x; }
          pr += vec3(0.0, q.y, q.x) * an.x;
        }
        if (an.y > 0.01) {
          vec4 t = gLay(4.0, vW.xy * KB + 0.43, dWx.xy * KB, dWy.xy * KB); vec2 q = t.gb; h += (t.r * 1.7 - max(t.a, 0.0) * 0.2) * an.y;
          if (r1 > 0.0) { t = gLay(4.0, vW.xy * KS + 0.71, dWx.xy * KS, dWy.xy * KS); q += t.gb * r1; h += (t.r * 0.7 - max(t.a, 0.0) * 0.25) * r1 * an.y; }
          pr += vec3(q.x, q.y, 0.0) * an.y;
        }
      }
      if (st < 0.98 && dist < 1800.0) {
        const float K = 1.0 / 23.0; vec4 t = gLay(3.0, vW.xz * K, dWx.xz * K, dWy.xz * K);
        const float KW = 1.0 / 83.0; vec4 w = gLay(4.0, vW.xz * KW, dWx.xz * KW, dWy.xz * KW);   // outcrops and runnels in the scree
        h = mix(t.r * 1.1 + max(t.a, 0.0) * 0.4 + w.r * 0.8, h, st); pr = mix(vec3(t.g + w.g, 0.0, t.b + w.b) * 0.8, pr, st);
      }
      am += rf * h * vec3(1.0, 0.98, 0.94); pert += pr * rf * 1.5;
    }
    float sf = wSnow * (1.0 - smoothstep(2500.0, 4500.0, dist));
    if (sf > 0.02) {
      const mat2 K = gR1 * (1.0 / 27.0); const mat2 K2 = gR1 * (1.0 / 260.0);
      vec4 c = vec4(0.0), d = gLay(5.0, K2 * vW.xz, K2 * dWx.xz, K2 * dWy.xz);
      if (dist < 1200.0) c = gLay(5.0, K * vW.xz, K * dWx.xz, K * dWy.xz) * (1.0 - smoothstep(700.0, 1200.0, dist));
      pert.xz += (c.gb * gR1 * 0.8 + d.gb * gR1 * 0.7) * sf;
      am += sf * ((c.r * 0.22 + d.r * 0.24) + min(d.a, 0.0) * vec3(0.2, 0.25, 0.32));
      if (dist < 450.0) {
        const float KG = 1.0 / 61.0;
        float s1 = detB(vW.xz * KG, dWx.xz * KG, dWy.xz * KG).a, s2 = detB((vW.xz + rd.xz * 1.7) * KG * 1.31 + 0.3, dWx.xz * KG * 1.31, dWy.xz * KG * 1.31).a;
        sparkle = wSnow * pow(s1 * s2, 10.0) * 6.0 * (1.0 - smoothstep(40.0, 450.0, dist));
      }
    }
    alb *= max(1.0 + am * (1.0 - canC), 0.15);
    n = normalize(n + pert * (1.0 - canC));
    // brightening of high snow (terrainFS): by the photo alone, without the ragged material edge (that gave dirty blotches on pale ridges)
    gSnow = mix(wSnow, smoothstep(0.5, 0.8, lum) * (1.0 - smoothstep(0.1, 0.24, sat)) * smoothstep(1400.0, 1900.0, vW.y), 0.8); gRock = wRock; gGrass = wVeg * smoothstep(0.28, 0.42, lum);
    #ifdef DET_DEBUG
    alb = wRock * vec3(0.5, 0.5, 0.55) + wVeg * vec3(0.1, 0.6, 0.1) + wSnow * vec3(1.0) + soil * vec3(0.8, 0.35, 0.1) + (wBare - soil) * vec3(0.1, 0.1, 0.8);
    #endif
`;
