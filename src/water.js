// Water (optional module): OSM rivers / lakes / ponds as real water surfaces + Inn bridges.
// Data: window.WATER from data/water.js (tools/build_water.py). Built asynchronously after init() (does not block boot).
//
// Surface mesh: every OSM water area is meshed on a world-aligned 14 m grid (inner cells = quads, boundary cells = the
// polygon clipped to the cell and ear-clipped) so per-vertex attributes can vary across the river:
//   aW.x  distance to the real bank (m; seams between adjacent OSM polygons and the map edge are not banks)
//   aW.yz flow velocity (m/s) from the nearest river centreline (OSM ways point downstream), 0 for lakes / ponds
//   aPier offset from the vertex to the nearest bridge pier (affine -> exact per fragment) for pier wakes
// Height: rivers sit at a per-station level along the centreline (min terrain across the river, isotonic = never flows
// uphill), lakes at the 20th percentile of their terrain; wherever the 26 m terrain is higher than that by > 1 m the water
// is draped on it (h - 1 m). The rest is solved in the depth buffer: the vertex shader pulls every water vertex towards
// the camera along its view ray by tol / sin(elevation) (same screen position, smaller depth) = "water wins over anything
// less than tol metres above the water plane" (tol grows with distance for the coarse terrain LODs).
// Shader: flow-mapped normal maps (two generated tileable maps, two phases), Fresnel between the atmosphere sky
// (sky.js atmSky) + a mountain-horizon reflection (horizon profile around the camera, refreshed ~1 Hz) and the glacial
// milky turquoise-grey Inn body colour, depth darkening to the middle, HDR sun glint (blooms), foam at the banks and in
// the wakes of bridge piers, soft alpha at the bank, shared aerial perspective (atmApply). ctx.quality 'low' -> cheaper.
//
// ctx.water = { ready, mask, maskW, maskH, isWater(x,z), levelAt(x,z), bridges, bridgeHit(p, r), mesh, bridgeMesh, stats }
//   mask: R8 DataTexture over the whole map (row 0 = north, same layout as graphics.js waterMap), 255 = OSM water.
import { ctx, THREE } from './ctx.js';
import { ATMOS_GLSL, ATM_UNIFORMS } from './sky.js';
import { SHADOW_GLSL } from './shadows.js';   // cascaded sun shadows of buildings / trees / bridges on the water

const D = window.WATER;
const CELL_RIVER = 14, CELL_LAKE = 24;        // mesh grid cell size (m)
const FLOW_SPEED = [1.9, 1.2, 0.7];           // m/s by centreline kind: river, stream, canal
const DRAPE = 0.6;                            // water may lie at most this far below the terrain at its vertices
const srgb = hex => new THREE.Color(hex);     // THREE.Color(hex) converts sRGB -> linear (ColorManagement on)

// ------------------------------------------------------------------------------------------------ decode
function decode() {
  const bin = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new DataView(u.buffer); };
  const P = (D.v || 1) >= 2 ? 8 : 4;   // bytes per point: v2 = i32 x, z (map > +-32 km), v1 = i16
  const pts = (dv, o, n) => { const a = []; for (let i = 0; i < n; i++) a.push(P === 8 ? [dv.getInt32(o + 8 * i, true), dv.getInt32(o + 8 * i + 4, true)] : [dv.getInt16(o + 4 * i, true), dv.getInt16(o + 4 * i + 2, true)]); return a; };
  const polys = [], lines = [], bridges = [];
  let dv = bin(D.polys), o = 0;
  while (o < dv.byteLength) {
    const kind = dv.getUint8(o), nr = dv.getUint8(o + 1); o += 2;
    const rings = [];
    for (let r = 0; r < nr; r++) { const n = dv.getUint16(o, true); o += 2; rings.push(pts(dv, o, n)); o += P * n; }
    polys.push({ kind, rings });
  }
  dv = bin(D.lines); o = 0;
  while (o < dv.byteLength) {
    const kind = dv.getUint8(o), width = dv.getUint8(o + 1), n = dv.getUint16(o + 2, true); o += 4;
    lines.push({ kind, width, pts: pts(dv, o, n) }); o += P * n;
  }
  dv = bin(D.bridges); o = 0;
  while (o < dv.byteLength) {
    const kind = dv.getUint8(o), width = dv.getUint8(o + 1), layer = dv.getUint8(o + 2), n = dv.getUint16(o + 4, true); o += 6;
    bridges.push({ kind, width, layer, pts: pts(dv, o, n) }); o += P * n;
  }
  return { polys, lines, bridges };
}

// ------------------------------------------------------------------------------------------------ small geometry helpers
class Grid {   // uniform hash grid of items with a bbox
  constructor(cell) { this.c = cell; this.m = new Map(); }
  key(i, j) { return (i + 32768) * 65536 + (j + 32768); }
  add(x0, z0, x1, z1, item) {
    const c = this.c;
    for (let j = Math.floor(z0 / c); j <= Math.floor(z1 / c); j++) for (let i = Math.floor(x0 / c); i <= Math.floor(x1 / c); i++) {
      const k = this.key(i, j); let a = this.m.get(k); if (!a) this.m.set(k, a = []); a.push(item);
    }
  }
  near(x, z, r, fn) {   // fn(item) for items in cells overlapping the square x±r, z±r (may repeat items)
    const c = this.c;
    for (let j = Math.floor((z - r) / c); j <= Math.floor((z + r) / c); j++) for (let i = Math.floor((x - r) / c); i <= Math.floor((x + r) / c); i++) {
      const a = this.m.get(this.key(i, j)); if (a) for (const it of a) fn(it);
    }
  }
}
function segDist(px, pz, ax, az, bx, bz) {   // -> [distance, t]
  const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
  const t = L2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L2)) : 0;
  return [Math.hypot(px - ax - t * dx, pz - az - t * dz), t];
}
function pip(x, z, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
  }
  return c;
}
const inPoly = (x, z, p) => x >= p.x0 && x <= p.x1 && z >= p.z0 && z <= p.z1 && pip(x, z, p.rings[0]) && !p.rings.slice(1).some(h => pip(x, z, h));
// isotonic regression (pool adjacent violators): best non-increasing fit
function isotonicDown(y) {
  const v = [], w = [], len = [];
  for (const yi of y) {
    v.push(yi); w.push(1); len.push(1);
    while (v.length > 1 && v[v.length - 2] < v[v.length - 1]) {
      const b = v.pop(), wb = w.pop(), lb = len.pop(), a = v.pop(), wa = w.pop(), la = len.pop();
      v.push((a * wa + b * wb) / (wa + wb)); w.push(wa + wb); len.push(la + lb);
    }
  }
  const out = []; v.forEach((val, i) => { for (let k = 0; k < len[i]; k++) out.push(val); });
  return out;
}

// grid mesher: cells of size L aligned to the world grid. Cells away from the boundary (scanline parity) -> 2 triangles;
// cells crossed by a ring edge -> every ring clipped to the cell square (Sutherland-Hodgman) and ear-clipped.
// Vertices are shared by position, so adjacent cells / pieces and adjacent polygons (same global grid) meet without cracks.
function clipSquare(ring, x0, z0, x1, z1) {
  let r = ring;
  const pass = (inside, inter) => {
    const out = [];
    for (let i = 0; i < r.length; i++) {
      const p = r[i ? i - 1 : r.length - 1], q = r[i];
      if (inside(q)) { if (!inside(p)) out.push(inter(p, q)); out.push(q); } else if (inside(p)) out.push(inter(p, q));
    }
    r = out;
  };
  const ix = xc => (p, q) => [xc, p[1] + (q[1] - p[1]) * (xc - p[0]) / (q[0] - p[0])];
  const iz = zc => (p, q) => [p[0] + (q[0] - p[0]) * (zc - p[1]) / (q[1] - p[1]), zc];
  pass(p => p[0] >= x0, ix(x0)); if (r.length) pass(p => p[0] <= x1, ix(x1));
  if (r.length) pass(p => p[1] >= z0, iz(z0)); if (r.length) pass(p => p[1] <= z1, iz(z1));
  return r;
}
function segHitsBox(ax, az, bx, bz, x0, z0, x1, z1) {   // Liang-Barsky
  let t0 = 0, t1 = 1; const dx = bx - ax, dz = bz - az;
  for (const [pp, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dz, az - z0], [dz, z1 - az]]) {
    if (pp === 0) { if (q < 0) return false; continue; }
    const t = q / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return true;
}
function meshPoly(p, L) {
  const vx = [], vz = [], tris = [], vmap = new Map();
  const V = (x, z) => { const k = Math.round(x * 64) * 4194304 + Math.round(z * 64); let i = vmap.get(k); if (i === undefined) { i = vx.length; vx.push(x); vz.push(z); vmap.set(k, i); } return i; };
  const i0 = Math.floor(p.x0 / L), i1 = Math.floor(p.x1 / L), j0 = Math.floor(p.z0 / L), j1 = Math.floor(p.z1 / L);
  const NX = i1 - i0 + 1, NZ = j1 - j0 + 1, touched = new Uint8Array(NX * NZ);
  for (const r of p.rings) for (let k = 0; k < r.length; k++) {
    const [ax, az] = r[k], [bx, bz] = r[(k + 1) % r.length];
    for (let j = Math.floor(Math.min(az, bz) / L); j <= Math.floor(Math.max(az, bz) / L); j++)
      for (let i = Math.floor(Math.min(ax, bx) / L); i <= Math.floor(Math.max(ax, bx) / L); i++)
        if (segHitsBox(ax, az, bx, bz, i * L, j * L, (i + 1) * L, (j + 1) * L)) touched[(j - j0) * NX + (i - i0)] = 1;
  }
  for (let j = j0; j <= j1; j++) {
    const zc = (j + 0.5) * L, xs = [];
    for (const r of p.rings) for (let k = 0; k < r.length; k++) {
      const [ax, az] = r[k], [bx, bz] = r[(k + 1) % r.length];
      if ((az > zc) !== (bz > zc)) xs.push(ax + (bx - ax) * (zc - az) / (bz - az));
    }
    xs.sort((a, b) => a - b);
    let ptr = 0;
    for (let i = i0; i <= i1; i++) {
      const cx0 = i * L, cz0 = j * L, cx1 = cx0 + L, cz1 = cz0 + L, xc = cx0 + L / 2;
      while (ptr < xs.length && xs[ptr] < xc) ptr++;
      if (!touched[(j - j0) * NX + (i - i0)]) {
        if (ptr & 1) { const a = V(cx0, cz0), b = V(cx1, cz0), c = V(cx1, cz1), d = V(cx0, cz1); tris.push(a, b, c, a, c, d); }
        continue;
      }
      const outer = clipSquare(p.rings[0], cx0, cz0, cx1, cz1);
      if (outer.length < 3) continue;
      const holes = [];
      for (let h = 1; h < p.rings.length; h++) { const c = clipSquare(p.rings[h], cx0, cz0, cx1, cz1); if (c.length >= 3) holes.push(c); }
      const all = outer.concat(...holes), ids = all.map(([x, z]) => V(x, z));
      try {
        const f = THREE.ShapeUtils.triangulateShape(outer.map(([x, z]) => new THREE.Vector2(x, z)), holes.map(hh => hh.map(([x, z]) => new THREE.Vector2(x, z))));
        for (const t of f) if (ids[t[0]] !== ids[t[1]] && ids[t[1]] !== ids[t[2]] && ids[t[0]] !== ids[t[2]]) tris.push(ids[t[0]], ids[t[1]], ids[t[2]]);
      } catch (e) { /* skip degenerate piece */ }
    }
  }
  return { vx, vz, tris };
}

// ------------------------------------------------------------------------------------------------ textures
// tileable slope maps: sum of sinusoids with integer wave vectors; RG = slope x/z (0.5 = flat), B = height
function makeNormalTex(seed, kMin, kMax, nWaves, N = 256) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const waves = [];
  while (waves.length < nWaves) {
    const kx = Math.round((rnd() * 2 - 1) * kMax), kz = Math.round((rnd() * 2 - 1) * kMax), k = Math.hypot(kx, kz);
    if (k < kMin || k > kMax) continue;
    waves.push({ kx, kz, a: Math.pow(k, -1.6) * (0.6 + 0.8 * rnd()), ph: rnd() * Math.PI * 2 });
  }
  const sx = new Float32Array(N * N), sz = new Float32Array(N * N), h = new Float32Array(N * N);
  let mx = 1e-6, hmin = 1e9, hmax = -1e9;
  for (const w of waves) {
    const fx = 2 * Math.PI * w.kx / N, fz = 2 * Math.PI * w.kz / N;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const ph = fx * i + fz * j + w.ph, k = j * N + i, c = Math.cos(ph) * w.a;
      sx[k] += c * w.kx; sz[k] += c * w.kz; h[k] += Math.sin(ph) * w.a;
    }
  }
  for (let k = 0; k < N * N; k++) { mx = Math.max(mx, Math.abs(sx[k]), Math.abs(sz[k])); hmin = Math.min(hmin, h[k]); hmax = Math.max(hmax, h[k]); }
  const d = new Uint8Array(N * N * 4);
  for (let k = 0; k < N * N; k++) {
    d[4 * k] = Math.round(127.5 + 127 * sx[k] / mx); d[4 * k + 1] = Math.round(127.5 + 127 * sz[k] / mx);
    d[4 * k + 2] = Math.round(255 * (h[k] - hmin) / (hmax - hmin)); d[4 * k + 3] = 255;
  }
  const t = new THREE.DataTexture(d, N, N, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.anisotropy = 4; t.needsUpdate = true;
  return t;
}

// horizon profile around a point: per azimuth (u = atan2(x, -z) / 2π + 0.5): tan(elevation), distance (km), height
const HOR_N = 256;
const horData = new Float32Array(HOR_N * 4);
const horTex = new THREE.DataTexture(horData, HOR_N, 1, THREE.RGBAFormat, THREE.FloatType);
horTex.wrapS = THREE.RepeatWrapping; horTex.magFilter = horTex.minFilter = THREE.LinearFilter; horTex.needsUpdate = true;
function updateHorizon(px, pz) {
  const w = ctx.world, y0 = Math.min(w.heightAt(px, pz), 620) + 2;
  for (let a = 0; a < HOR_N; a++) {
    const az = ((a + 0.5) / HOR_N - 0.5) * Math.PI * 2, dx = Math.sin(az), dz = -Math.cos(az);
    let best = -0.2, bd = 30000, bh = 600, t = 60;
    for (let s = 0; s < 70 && t < 32000; s++) {
      const x = px + dx * t, z = pz + dz * t;
      if (!w.inMap(x, z)) break;
      const h = w.heightAt(x, z), e = (h - y0) / t;
      if (e > best) { best = e; bd = t; bh = h; }
      t = t * 1.07 + 25;
    }
    horData[4 * a] = best; horData[4 * a + 1] = bd / 1000; horData[4 * a + 2] = (bh - 500) / 3000; horData[4 * a + 3] = 1;
  }
  horTex.needsUpdate = true;
}

// ------------------------------------------------------------------------------------------------ shader
const VS = /* glsl */`
attribute vec4 aW;
attribute vec2 aPier;
uniform vec2 uTol;
varying vec3 vW; varying vec4 vA; varying vec2 vPier;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vA = aW; vPier = aPier;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  vec4 mv = viewMatrix * w;
  // pull towards the camera along the view ray: same pixel, smaller depth (water wins within tol m above its plane)
  float dist = length(mv.xyz);
  float sinE = abs(cameraPosition.y - w.y) / max(dist, 1.0);
  float pull = min((uTol.x + dist * uTol.y) / max(sinE, 0.035), dist * 0.3);
  mv.xyz *= (dist - pull) / max(dist, 1e-3);
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}`;
// (?water=0: the look before, to compare)
const FS_OLD = /* glsl */`
uniform sampler2D tN1, tN2, tHor;
uniform float uTime, uMtn;
uniform vec3 uShallow, uDeep, uFoam;
uniform vec2 uDrift;
varying vec3 vW; varying vec4 vA; varying vec2 vPier;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
${SHADOW_GLSL}
vec2 slp(sampler2D t, vec2 uv) { return texture2D(t, uv).rg * 2.0 - 1.0; }
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  float edge = vA.x; vec2 flow = vA.yz; float sp = length(flow);
  float still = 1.0 - smoothstep(0.05, 0.4, sp);
  vec2 fl = flow + uDrift;
  // flow map: two phases half a period apart, cross-faded (no stretching where the direction changes)
  const float T = 5.0;
  float ph0 = fract(uTime / T), ph1 = fract(uTime / T + 0.5), w0 = 1.0 - abs(1.0 - 2.0 * ph0), w1 = 1.0 - w0;
  vec2 p = vW.xz, o0 = fl * ph0 * T, o1 = fl * ph1 * T;
  vec2 g = (slp(tN1, (p - o0) / 31.0) * w0 + slp(tN1, (p - o1) / 31.0 + 0.5) * w1) * 0.75;
  g += slp(tN2, (p + vec2(uTime * 0.31, -uTime * 0.23)) / 53.0) * 0.35 * still;          // wind ripples on still water
#ifndef WATER_LOW
  g += (slp(tN2, (p - o0 * 1.25) / 8.5) * w0 + slp(tN2, (p - o1 * 1.25) / 8.5 + 0.37) * w1) * 0.5;
#endif
  // turbulence: banks + pier wakes (Gaussian plume widening downstream)
  vec2 fd = sp > 0.01 ? flow / sp : vec2(1.0, 0.0);
  vec2 pr = -vPier;
  float a = dot(pr, fd), c = dot(pr, vec2(-fd.y, fd.x));
  float sig = 1.8 + 0.12 * max(a, 0.0);
  float wake = exp(-c * c / (sig * sig)) * exp(-max(a, 0.0) / 50.0) * smoothstep(-5.0, -1.0, a) * (1.0 - still);
  wake = max(wake, exp(-dot(pr, pr) / 14.0));
  float bankT = (1.0 - smoothstep(0.0, 9.0, edge)) * (1.0 - still);
  float turb = clamp(bankT * 0.6 + wake, 0.0, 1.0);
  float strength = mix(0.17, 0.09, still) * (1.0 + turb * 1.6) * mix(1.0, 0.4, smoothstep(500.0, 6000.0, dist));
  vec3 n = normalize(vec3(g.x * strength, 1.0, g.y * strength));
  // reflection: sky (+ mountains above the local horizon)
  vec3 R = reflect(rd, n); R.y = abs(R.y);
  vec3 refl = atmSky(R, 0.0);
#ifndef WATER_LOW
  if (uMtn > 0.0) {
    vec4 hz = texture2D(tHor, vec2(atan(R.x, -R.z) / 6.2831853 + 0.5, 0.5));
    float tanR = R.y / max(length(R.xz), 1e-4);
    float m = smoothstep(hz.x + 0.006, hz.x - 0.006, tanR);
    if (m > 0.0) {
      float hgt = hz.z * 3000.0 + 500.0;
      float snow = smoothstep(1900.0, 2500.0, hgt);
      vec3 alb = mix(vec3(0.032, 0.040, 0.030), vec3(0.30, 0.32, 0.35), snow);
      vec3 E = atmAmbSky * 0.8 + atmSunCol * max(atmSun.y, 0.0) * 0.55 + atmAlpen * atmLight.z * snow * 0.6;
      refl = mix(refl, atmApply(alb * E, vW, R * hz.y * 700.0), m * uMtn);
    }
  }
#endif
  // body: glacial milky turquoise-grey, darker towards the middle (deeper)
  float deep = smoothstep(0.0, mix(22.0, 45.0, still), edge);
  vec3 body = mix(uShallow, uDeep, deep);
  float sv = atmSunVis(vW + vec3(0.0, 4.0, 0.0)) * mix(1.0, tjSunShadow(vW, vec3(0.0, 1.0, 0.0)), 0.85);   // object shadows: a bit lighter (scattering in the water body)
  float sunUp = smoothstep(-0.02, 0.03, atmSun.y);
  vec3 E = atmAmbSky * 0.85 + atmAmbGround * 0.3 + atmSunCol * max(atmSun.y, 0.0) * sv * 0.9;
  vec3 col = body * E;
  float F = 0.02 + 0.98 * pow(1.0 - max(dot(-rd, n), 0.0), 5.0);
  col = mix(col, refl, F);
  // sun glint (HDR -> bloom)
  float sm = max(dot(R, atmSun), 0.0);
  col += atmSunCol * (pow(sm, 1400.0) * 160.0 + pow(sm, 140.0) * 3.0 + pow(sm, 18.0) * 0.06) * sv * sunUp;
  // foam: banks + pier wakes, advected with the flow
  float fn = texture2D(atmNoise, (p - o0) / 37.0).a * w0 + texture2D(atmNoise, (p - o1) / 37.0 + 0.41).a * w1;
  fn = fn * 0.7 + texture2D(atmNoise, (p - o0 * 0.8) / 11.0).b * 0.3;
  // bank foam only in patches (eddies behind groynes / rough stretches), not as a continuous outline
  float patchN = texture2D(atmNoise, p / 900.0 + vec2(0.17, 0.53)).g;
  float patches = smoothstep(0.45, 0.7, patchN) * (1.0 - still) + 0.15 * still;
  float fa = (1.0 - smoothstep(0.3, 2.0 + 2.0 * patches, edge)) * patches * 0.8 + wake * 0.9;
  float foam = smoothstep(0.62 - fa * 0.45, 0.78 - fa * 0.4, fn) * clamp(fa * 1.4, 0.0, 1.0) * (1.0 - smoothstep(400.0, 3000.0, dist));
  col = mix(col, uFoam * E, foam * 0.8);
  float alpha = smoothstep(0.0, 1.4, edge) * mix(0.8, 1.0, smoothstep(1.4, 7.0, edge));
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const FS = /* glsl */`
uniform sampler2D tN1, tN2, tHor;
uniform float uTime, uMtn;
uniform vec3 uShallow, uDeep, uFoam, uLake, uLakeSh;
uniform vec2 uDrift;
varying vec3 vW; varying vec4 vA; varying vec2 vPier;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
${SHADOW_GLSL}
vec2 slp(sampler2D t, vec2 uv) { return texture2D(t, uv).rg * 2.0 - 1.0; }
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  float edge = vA.x; vec2 flow = vA.yz; float sp = length(flow);
  float still = 1.0 - smoothstep(0.05, 0.4, sp);
  vec2 fl = flow + uDrift;
  // direction to the nearest bank = down the gradient of the bank distance (constant per triangle)
  vec2 jx = dFdx(vW.xz), jy = dFdy(vW.xz); float ex = dFdx(edge), ey = dFdy(edge), dt = jx.x * jy.y - jx.y * jy.x;
  vec2 toB = abs(dt) > 1e-9 ? -vec2(ex * jy.y - ey * jx.y, ey * jx.x - ex * jy.x) / dt : vec2(0.0);
  float fp = max(length(jx), length(jy)), fpn = min(length(jx), length(jy));
  // flow map: two phases half a period apart, cross-faded (no stretching where the direction changes)
  const float T = 5.0;
  float ph0 = fract(uTime / T), ph1 = fract(uTime / T + 0.5), w0 = 1.0 - abs(1.0 - 2.0 * ph0), w1 = 1.0 - w0;
  vec2 p = vW.xz, o0 = fl * ph0 * T, o1 = fl * ph1 * T;
  // smooth and rough patches (boils, gusts) drifting with the water
  vec4 pn = texture2D(atmNoise, (p - fl * uTime * 0.6) / 230.0);
  float rough = mix(0.45, 1.5, smoothstep(0.3, 0.7, dot(pn, vec4(0.4, 0.3, 0.2, 0.1))));
  vec2 g = (slp(tN1, (p - o0) / 31.0) * w0 + slp(tN1, (p - o1) / 31.0 + 0.5) * w1) * 0.4;
  g += slp(tN2, (p + vec2(uTime * 0.31, -uTime * 0.23)) / 53.0) * 0.35 * still;          // wind ripples on still water
#ifndef WATER_LOW
  g += (slp(tN2, (p - o0 * 1.25) / 8.5) * w0 + slp(tN2, (p - o1 * 1.25) / 8.5 + 0.37) * w1) * 0.55 * rough;
  if (fpn < 0.12) {                                                                        // chop, close up only
    vec2 q = vec2(p.x * 0.8 - p.y * 0.6, p.x * 0.6 + p.y * 0.8), c0 = vec2(o0.x * 0.8 - o0.y * 0.6, o0.x * 0.6 + o0.y * 0.8), c1 = vec2(o1.x * 0.8 - o1.y * 0.6, o1.x * 0.6 + o1.y * 0.8);
    g += (slp(tN2, (q - c0 * 1.1) / 2.7) * w0 + slp(tN2, (q - c1 * 1.1) / 2.7 + 0.61) * w1) * 0.6 * rough * (1.0 - smoothstep(0.05, 0.12, fpn));
  }
#endif
  // turbulence: banks + pier wakes (Gaussian plume widening downstream)
  vec2 fd = sp > 0.01 ? flow / sp : vec2(1.0, 0.0);
  vec2 pr = -vPier;
  float a = dot(pr, fd), c = dot(pr, vec2(-fd.y, fd.x));
  float sig = 1.8 + 0.12 * max(a, 0.0);
  float wake = exp(-c * c / (sig * sig)) * exp(-max(a, 0.0) / 50.0) * smoothstep(-5.0, -1.0, a) * (1.0 - still);
  wake = max(wake, exp(-dot(pr, pr) / 14.0));
  float bankT = (1.0 - smoothstep(0.0, 9.0, edge)) * (1.0 - still);
  float turb = clamp(bankT * 0.6 + wake, 0.0, 1.0);
  float strength = mix(0.24, 0.09, still) * (1.0 + turb * 1.6) * mix(1.0, 0.4, smoothstep(500.0, 6000.0, dist));
  vec3 n = normalize(vec3(g.x * strength, 1.0, g.y * strength));
  // reflection: sky (+ mountains above the local horizon)
  vec3 R = reflect(rd, n); R.y = abs(R.y);
  vec3 refl = atmSky(R, 0.0);
  float tanR = R.y / max(length(R.xz), 1e-4);
#ifndef WATER_LOW
  if (uMtn > 0.0) {
    vec4 hz = texture2D(tHor, vec2(atan(R.x, -R.z) / 6.2831853 + 0.5, 0.5));
    float m = smoothstep(hz.x + 0.006, hz.x - 0.006, tanR);
    if (m > 0.0) {
      float hgt = hz.z * 3000.0 + 500.0;
      float snow = smoothstep(1900.0, 2500.0, hgt);
      vec3 alb = mix(vec3(0.032, 0.040, 0.030), vec3(0.30, 0.32, 0.35), snow);
      vec3 E = atmAmbSky * 0.8 + atmSunCol * max(atmSun.y, 0.0) * 0.55 + atmAlpen * atmLight.z * snow * 0.6;
      refl = mix(refl, atmApply(alb * E, vW, R * hz.y * 700.0), m * uMtn);
    }
    // the near bank (riprap, scrub, trees of uneven height) mirrored in the water in front of it
    float tb = dot(normalize(R.xz), toB);
    if (tb > 0.1 && edge < 55.0) {
      float along = edge / tb, hb = 2.0 + 11.0 * smoothstep(0.3, 0.8, textureLod(atmNoise, (p + R.xz / max(length(R.xz), 1e-3) * along) / 260.0, 1.0).g);
      float bk = smoothstep(hb, hb * 0.3, tanR * along) * (1.0 - smoothstep(25.0, 50.0, edge)) * smoothstep(0.1, 0.6, tb);
      refl = mix(refl, vec3(0.030, 0.042, 0.022) * (atmAmbSky + atmSunCol * max(atmSun.y, 0.0) * 0.5), bk * 0.85);
    }
  }
#endif
  // body: the Inn is grey-green with glacial silt (little depth contrast); lakes are clear: turquoise shelf, dark blue-green depth
  float jit = (texture2D(atmNoise, p / 9.0).b - 0.5) * 1.6 * (1.0 - smoothstep(0.3, 2.0, fp));   // stony, uneven water line
  float deep = smoothstep(0.0, mix(16.0, 40.0, still), edge);
  vec3 body = mix(mix(uShallow, uDeep, deep), mix(uLakeSh, uLake, deep), still);
  body *= 1.0 + (pn.g - 0.5) * 0.26 * (1.0 - still) + dot(g, normalize(atmSun.xz + 1e-4) + rd.xz) * mix(0.3, 0.16, still) * (1.0 + turb);   // + faces turned to the sun / the eye                                     // silt clouds
  float sv = atmSunVis(vW + vec3(0.0, 4.0, 0.0)) * mix(1.0, tjSunShadow(vW, vec3(0.0, 1.0, 0.0)), 0.85);   // object shadows: a bit lighter (scattering in the water body)
  float sunUp = smoothstep(-0.02, 0.03, atmSun.y);
  vec3 E = atmAmbSky * 0.85 + atmAmbGround * 0.3 + atmSunCol * max(atmSun.y, 0.0) * sv * 0.9;
  vec3 col = body * E;
  // Fresnel of a rough surface (Bruneton): the slopes that the filtered normal map no longer shows keep grazing water from turning into a mirror
  float sg = mix(0.055, 0.03, still) * rough;
  float F = 0.02 + 0.98 * pow(clamp(1.0 - dot(-rd, n), 0.0, 1.0), 5.0 * exp(-2.69 * sg)) / (1.0 + 22.7 * pow(sg, 1.5));
  col = mix(col, refl, F);
  // sun glint (HDR -> bloom)
  float sm = max(dot(R, atmSun), 0.0);
  col += atmSunCol * (pow(sm, 1400.0) * 160.0 + pow(sm, 140.0) * 3.0 + pow(sm, 18.0) * 0.06) * sv * sunUp;
  // foam: groynes / rough stretches of the bank + pier wakes, advected with the flow; fine lace on top of broad patches
  float fo = 0.0, fk = max(wake, (1.0 - smoothstep(2.0, 5.0, edge)) * (1.0 - still));
  if (fk > 0.01 && dist < 3000.0) {
    float fn = texture2D(atmNoise, (p - o0) / 37.0).a * w0 + texture2D(atmNoise, (p - o1) / 37.0 + 0.41).a * w1;
    float ff = texture2D(atmNoise, (p - o0) / 7.0).a * w0 + texture2D(atmNoise, (p - o1) / 7.0 + 0.23).a * w1;
    float patchN = texture2D(atmNoise, p / 420.0 + vec2(0.17, 0.53)).g;
    float patches = smoothstep(0.42, 0.66, patchN);
    float fa = (1.0 - smoothstep(0.2, 1.0 + 2.0 * patches, edge + jit * 0.6)) * (0.3 + 0.6 * patches) * (1.0 - still) + wake * 1.1;
    fo = smoothstep(0.66 - fa * 0.42, 0.8 - fa * 0.36, fn * 0.45 + ff * 0.55) * clamp(fa * 1.5, 0.0, 1.0) * (1.0 - smoothstep(1000.0, 3000.0, dist));
  }
  col = mix(col, uFoam * E, fo * 0.72);
  // clean water line: opaque within ~1 m (silt) / ~7 m (clear lake); the dark wet strip comes from the ground showing through
  float aw = max(0.35, fp * 0.7), alpha = smoothstep(-aw * 0.2, aw, edge + jit * 0.5 - 0.35);
  alpha *= mix(mix(0.82, 1.0, smoothstep(0.3, 2.5, edge)), mix(0.5, 1.0, smoothstep(0.0, 8.0, edge)), still);
  alpha = max(alpha, fo * smoothstep(0.0, 0.3, edge));
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const NEW = !/[?&]water=0/.test(location.search);
const timeU = { value: 0 };
// 'low' keeps the older, cheaper water (shader and colours)
function waterLevel(m, low) {
  const nw = NEW && !low, U = m.uniforms;
  if (low) m.defines.WATER_LOW = ''; else delete m.defines.WATER_LOW;
  m.fragmentShader = nw ? FS : FS_OLD; U.uShallow.value = srgb(nw ? 0x7d8d7e : 0x7b8c78); U.uDeep.value = srgb(nw ? 0x63766a : 0x48584a); m.needsUpdate = true;
  return m;
}
function makeMaterial(low) {
  const m = new THREE.ShaderMaterial({
    defines: { ATM_U: '' },
    uniforms: {
      ...ATM_UNIFORMS,
      tN1: { value: makeNormalTex(1234, 2, 9, 48) }, tN2: { value: makeNormalTex(987, 6, 26, 72) }, tHor: { value: horTex },
      uTime: timeU, uMtn: { value: 1 }, uDrift: { value: new THREE.Vector2() },
      uShallow: { value: null }, uDeep: { value: null }, uFoam: { value: srgb(0xd8e2de) },
      uLake: { value: srgb(0x1a4149) }, uLakeSh: { value: srgb(0x5f9a90) },
      uTol: { value: new THREE.Vector2(1.5, 0.0008) },
    },
    vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: true, fog: false,
  });
  return waterLevel(m, low);
}

// ------------------------------------------------------------------------------------------------ build
const water = { ready: false, mask: null, maskW: 0, maskH: 0, bridges: [], stats: {} };
let bridgeMat = null, mat = null, mesh = null, bridgeMesh = null;

function buildMask(polys) {
  const w = ctx.world, MW = 2048, MH = Math.round(MW * w.H / w.W);
  const cv = document.createElement('canvas'); cv.width = MW; cv.height = MH;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';
  const sx = MW / w.WM, sz = MH / w.DM;
  for (const p of polys) {
    g.beginPath();
    for (const r of p.rings) { r.forEach(([x, z], i) => (i ? g.lineTo : g.moveTo).call(g, (x - w.X0) * sx, (z - w.Z0) * sz)); g.closePath(); }
    g.fill('evenodd');
  }
  const px = g.getImageData(0, 0, MW, MH).data, d = new Uint8Array(MW * MH);
  for (let k = 0; k < d.length; k++) d[k] = px[4 * k];
  const t = new THREE.DataTexture(d, MW, MH, THREE.RedFormat, THREE.UnsignedByteType);
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.needsUpdate = true;
  Object.assign(water, { mask: t, maskW: MW, maskH: MH });
  water.isWater = (x, z) => {
    const i = Math.floor((x - w.X0) * sx), j = Math.floor((z - w.Z0) * sz);
    return i >= 0 && j >= 0 && i < MW && j < MH && d[j * MW + i] > 127;
  };
}

// river centrelines -> stations every 20 m with a water level (min terrain across the river, isotonic downstream)
function buildStations(lines) {
  const hAt = ctx.world.heightAt, grid = new Grid(150), chains = [];
  for (const l of lines) {
    if (l.kind === 1) continue;
    const P = [];
    for (let i = 0; i < l.pts.length - 1; i++) {
      const [ax, az] = l.pts[i], [bx, bz] = l.pts[i + 1], L = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.ceil(L / 20));
      for (let k = 0; k < n; k++) P.push([ax + (bx - ax) * k / n, az + (bz - az) * k / n]);
    }
    P.push(l.pts[l.pts.length - 1]);
    if (P.length < 2) continue;
    const raw = P.map((p, i) => {
      const a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1;
      const nx = -dz / L, nz = dx / L; let m = 1e9;
      for (let s = -24; s <= 24; s += 6) m = Math.min(m, hAt(p[0] + nx * s, p[1] + nz * s));
      return m;
    });
    const sm = raw.map((_, i) => { let s = 0, c = 0; for (let k = Math.max(0, i - 6); k <= Math.min(raw.length - 1, i + 6); k++) { s += raw[k]; c++; } return s / c; });
    const lvl = isotonicDown(sm);
    const ch = { kind: l.kind, P, lvl, speed: FLOW_SPEED[l.kind] ?? 1 };
    chains.push(ch);
    for (let i = 0; i < P.length - 1; i++) {
      const [ax, az] = P[i], [bx, bz] = P[i + 1];
      grid.add(Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz), { ch, i });
    }
  }
  // nearest station segment within r -> { level, dx, dz, speed, d }
  const nearest = (x, z, r) => {
    let best = null, bd = r;
    grid.near(x, z, r, s => {
      const [ax, az] = s.ch.P[s.i], [bx, bz] = s.ch.P[s.i + 1], [d, t] = segDist(x, z, ax, az, bx, bz);
      if (d < bd) { bd = d; best = { s, t }; }
    });
    if (!best) return null;
    const { s, t } = best, [ax, az] = s.ch.P[s.i], [bx, bz] = s.ch.P[s.i + 1], L = Math.hypot(bx - ax, bz - az) || 1;
    return { level: s.ch.lvl[s.i] * (1 - t) + s.ch.lvl[s.i + 1] * t, dx: (bx - ax) / L, dz: (bz - az) / L, speed: s.ch.speed, d: bd };
  };
  return { chains, nearest };
}

function buildBridges(raw, polys, st) {
  const hAt = ctx.world.heightAt, rivers = polys.filter(p => p.kind === 0);
  const inRiver = (x, z) => rivers.some(p => inPoly(x, z, p));
  const out = [], pos = [], col = [];
  const C_TOP = [0.10, 0.10, 0.105], C_SIDE = [0.42, 0.41, 0.39], C_UNDER = [0.2, 0.2, 0.19], C_PIER = [0.36, 0.35, 0.33];
  const quad = (a, b, c, d, cl) => { for (const v of [a, b, c, a, c, d]) { pos.push(v[0], v[1], v[2]); col.push(...cl); } };
  // box column: long axis (ux, uz) half-length L, half-thickness H, from y0 to y1
  const column = (x, z, ux, uz, L, H, y0, y1, land = false) => {
    const vx = -uz, vz = ux;
    const c = [[-L, -H], [L, -H], [L, H], [-L, H]].map(([a, bb]) => [x + ux * a + vx * bb, z + uz * a + vz * bb]);
    for (let e = 0; e < 4; e++) { const f = (e + 1) % 4; quad([c[e][0], y0, c[e][1]], [c[f][0], y0, c[f][1]], [c[f][0], y1, c[f][1]], [c[e][0], y1, c[e][1]], C_PIER); }
    return { x, z, ux, uz, L, H, y0, y1, land };
  };
  for (const b of raw) {
    // densify every 4 m
    const P = [];
    for (let i = 0; i < b.pts.length - 1; i++) {
      const [ax, az] = b.pts[i], [bx, bz] = b.pts[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 4));
      for (let k = 0; k < n; k++) P.push([ax + (bx - ax) * k / n, az + (bz - az) * k / n]);
    }
    P.push(b.pts[b.pts.length - 1]);
    if (P.length < 2) continue;
    const wet = P.map(p => inRiver(p[0], p[1]));
    if (!wet.some(Boolean)) continue;
    const mi = Math.floor(P.length / 2);
    const nr = st.nearest(P[mi][0], P[mi][1], 400);
    const lvl = nr ? nr.level : Math.min(...P.map(p => hAt(p[0], p[1])));
    const clear = b.kind === 1 ? 7 : b.kind === 2 ? 5 : 6.5, th = b.kind === 1 ? 1.9 : b.kind === 2 ? 0.7 : 1.5;
    const par = b.kind === 1 ? 0.7 : 1.05, pt = 0.3, w = Math.max(2.5, b.width), hw = w / 2;
    let top = P.map(p => Math.max(hAt(p[0], p[1]) + 0.6, lvl + clear + b.layer * 0 ));
    top = top.map((_, i) => { let s = 0, c = 0; for (let k = Math.max(0, i - 2); k <= Math.min(top.length - 1, i + 2); k++) { s += top[k]; c++; } return Math.max(top[i], s / c); });
    const bot = P.map((p, i) => { const h = hAt(p[0], p[1]), end = i === 0 || i === P.length - 1; return !wet[i] && (end || h > top[i] - th - 2.5) ? Math.min(h - 1.5, top[i] - th) : top[i] - th; });   // abutments at the ends
    // across vectors (averaged segment normals)
    const N = P.map((p, i) => {
      const a = P[Math.max(0, i - 1)], c = P[Math.min(P.length - 1, i + 1)], dx = c[0] - a[0], dz = c[1] - a[1], L = Math.hypot(dx, dz) || 1;
      return [-dz / L, dx / L];
    });
    const prof = i => {   // cross-section points (x, y, z) of station i: P0..P7
      const [x, z] = P[i], [nx, nz] = N[i], T = top[i], B = bot[i], at = (s, y) => [x + nx * s, y, z + nz * s];
      return [at(-hw, B), at(-hw, T + par), at(-hw + pt, T + par), at(-hw + pt, T), at(hw - pt, T), at(hw - pt, T + par), at(hw, T + par), at(hw, B)];
    };
    const colOf = e => e === 3 ? C_TOP : e === 7 ? C_UNDER : C_SIDE;
    let prev = prof(0);
    for (let i = 1; i < P.length; i++) {
      const cur = prof(i);
      for (let e = 0; e < 8; e++) { const f = (e + 1) % 8; quad(prev[e], prev[f], cur[f], cur[e], colOf(e)); }
      prev = cur;
    }
    for (const i of [0, P.length - 1]) {   // end caps: slab + 2 parapets
      const q = prof(i), [x, z] = P[i], [nx, nz] = N[i], at = (s, y) => [x + nx * s, y, z + nz * s];
      quad(q[0], q[7], at(hw, top[i]), at(-hw, top[i]), C_SIDE);
      quad(at(-hw, top[i]), q[3], q[2], q[1], C_SIDE); quad(q[4], at(hw, top[i]), q[6], q[5], C_SIDE);
    }
    // piers in the river spans
    const piers = [];
    for (let i = 0; i < P.length;) {
      if (!wet[i]) { i++; continue; }
      let j = i; while (j + 1 < P.length && wet[j + 1]) j++;
      const Ls = (j - i) * 4, np = Math.max(0, Math.round(Ls / 45) - 1);
      for (let k = 1; k <= np; k++) {
        const f = i + (j - i) * k / (np + 1), i0 = Math.floor(f), t = f - i0, i1 = Math.min(P.length - 1, i0 + 1);
        const x = P[i0][0] * (1 - t) + P[i1][0] * t, z = P[i0][1] * (1 - t) + P[i1][1] * t;
        const fl = st.nearest(x, z, 300);
        let ux = fl ? fl.dx : N[i0][0], uz = fl ? fl.dz : N[i0][1];
        const y1 = top[i0] - th, y0 = lvl - 4, L = (w + 2) / 2, H = 1.2;
        piers.push(column(x, z, ux, uz, L, H, y0, y1));
      }
      i = j + 1;
    }
    // support columns where the deck runs high over dry ground (approach viaducts), every ~24 m
    for (let i = 3; i < P.length - 3; i += 6) {
      if (wet[i] || wet[i - 1] || wet[i + 1]) continue;
      const h = hAt(P[i][0], P[i][1]);
      if (bot[i] - h > 3) piers.push(column(P[i][0], P[i][1], N[i][0], N[i][1], Math.max(0.8, hw - 0.8), 0.7, h - 1, bot[i], true));
    }
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (const [x, z] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    out.push({ kind: b.kind, width: w, pts: P, top, bot, parapet: par, level: lvl, piers, box: { x0: x0 - hw, x1: x1 + hw, z0: z0 - hw, z1: z1 + hw } });
  }
  let geo = null;
  if (pos.length) {
    geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
  }
  return { bridges: out, geo };
}

async function build() {
  const t0 = performance.now(), w = ctx.world, hAt = w.heightAt, perf = ctx.perf;
  const yieldMaybe = async () => { if (perf?.shouldYield?.(5)) await perf.yield(); };
  const { polys, lines, bridges: rawBridges } = decode();
  for (const p of polys) {
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (const [x, z] of p.rings[0]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    Object.assign(p, { x0, x1, z0, z1 });
  }
  buildMask(polys);
  const st = buildStations(lines);
  water.levelAt = (x, z) => st.nearest(x, z, 300)?.level ?? null;
  await yieldMaybe();
  const br = buildBridges(rawBridges, polys, st);
  water.bridges = br.bridges;
  const pierGrid = new Grid(100);
  for (const b of br.bridges) for (const p of b.piers) if (!p.land) pierGrid.add(p.x, p.z, p.x, p.z, p);
  await yieldMaybe();

  // bank segments: polygon edges that are not seams with another water polygon and not on the map border
  const polyGrid = new Grid(400);
  polys.forEach(p => polyGrid.add(p.x0, p.z0, p.x1, p.z1, p));
  const waterAt = (x, z, self) => { let r = false; polyGrid.near(x, z, 0, p => { if (!r && p !== self && inPoly(x, z, p)) r = true; }); return r; };
  const bank = new Grid(40), ex0 = w.X0 + 3, ex1 = w.X1 - 3, ez0 = w.Z0 + 3, ez1 = w.Z1 - 3;
  for (const p of polys) for (const r of p.rings) for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i], [bx, bz] = r[(i + 1) % r.length];
    if ((ax < ex0 && bx < ex0) || (ax > ex1 && bx > ex1) || (az < ez0 && bz < ez0) || (az > ez1 && bz > ez1)) continue;   // map edge: no bank
    const L = Math.hypot(bx - ax, bz - az) || 1, nx = -(bz - az) / L * 1.5, nz = (bx - ax) / L * 1.5, mx = (ax + bx) / 2, mz = (az + bz) / 2;
    if (waterAt(mx + nx, mz + nz, p) || waterAt(mx - nx, mz - nz, p)) continue;   // seam
    bank.add(Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz), [ax, az, bx, bz]);
  }
  await yieldMaybe();

  // triangulate + refine + attributes
  const P = [], A = [], PI = [], IDX = [];
  let nTri = 0;
  for (const p of polys) {
    const river = p.kind === 0 || p.kind === 3;
    const big = !river && (p.x1 - p.x0) * (p.z1 - p.z0) > 4e6;   // big lakes (Starnberger See, Walchensee): coarser grid
    const { vx, vz, tris } = meshPoly(p, (river ? CELL_RIVER : CELL_LAKE * (big ? 2 : 1)) * (ctx.quality?.level === 'low' ? 1.5 : 1));
    if (!tris.length) continue;
    const n = vx.length, ys = new Float32Array(n), hs = new Float32Array(n), attr = new Float32Array(n * 4), pier = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const x = vx[i], z = vz[i];
      hs[i] = hAt(x, z);
      let ed = 60;
      bank.near(x, z, 60, s => { const d = segDist(x, z, s[0], s[1], s[2], s[3])[0]; if (d < ed) ed = d; });
      attr[4 * i] = ed;
      ys[i] = NaN;
      if (river) {
        const f = st.nearest(x, z, 250);
        if (f) {
          const sp = f.speed * (0.45 + 0.55 * Math.min(1, ed / 15));
          attr[4 * i + 1] = f.dx * sp; attr[4 * i + 2] = f.dz * sp;
          ys[i] = f.level + 0.25;
        }
      }
      let pb = null, pd = 120;
      pierGrid.near(x, z, 120, q => { const d = Math.hypot(q.x - x, q.z - z); if (d < pd) { pd = d; pb = q; } });
      pier[2 * i] = pb ? pb.x - x : 999; pier[2 * i + 1] = pb ? pb.z - z : 999;
    }
    // still water / rivers without a centreline: one flat level (20th percentile of the terrain under the polygon)
    const sorted = Array.from(hs).sort((a, b) => a - b), flat = sorted[Math.floor(sorted.length * 0.2)] + 0.25;
    const base = P.length / 3;
    for (let i = 0; i < n; i++) {
      const y = Math.max(Number.isNaN(ys[i]) ? flat : ys[i], hs[i] - DRAPE);
      P.push(vx[i], y, vz[i]); A.push(attr[4 * i], attr[4 * i + 1], attr[4 * i + 2], 0); PI.push(pier[2 * i], pier[2 * i + 1]);
    }
    for (let t = 0; t < tris.length; t += 3) {   // face up (+y normal)
      const a = tris[t], b = tris[t + 1], c = tris[t + 2];
      const ny = (vz[b] - vz[a]) * (vx[c] - vx[a]) - (vx[b] - vx[a]) * (vz[c] - vz[a]);
      if (ny >= 0) IDX.push(base + a, base + b, base + c); else IDX.push(base + a, base + c, base + b);
    }
    nTri += tris.length / 3;
    await yieldMaybe();
  }
  // split into 6 x 6 km blocks (by triangle centroid) -> frustum culling at block granularity; each block has its own compact
  // vertex buffer.
  mesh = new THREE.Group(); mesh.name = 'water';
  const TILE_X = 6000, tiles = new Map();
  for (let t = 0; t < IDX.length; t += 3) {
    const a = IDX[t], b = IDX[t + 1], c = IDX[t + 2];
    const k = Math.floor((P[3 * a] + P[3 * b] + P[3 * c]) / 3 / TILE_X) * 1000 + Math.floor((P[3 * a + 2] + P[3 * b + 2] + P[3 * c + 2]) / 3 / TILE_X);   // 6 km blocks
    let l = tiles.get(k); if (!l) tiles.set(k, l = []); l.push(a, b, c);
  }
  for (const idx of tiles.values()) {
    const remap = new Map(), pos = [], aw = [], ap = [], ix = new Uint32Array(idx.length);
    idx.forEach((v, n) => {
      let r = remap.get(v);
      if (r === undefined) { r = remap.size; remap.set(v, r); pos.push(P[3 * v], P[3 * v + 1], P[3 * v + 2]); aw.push(A[4 * v], A[4 * v + 1], A[4 * v + 2], A[4 * v + 3]); ap.push(PI[2 * v], PI[2 * v + 1]); }
      ix[n] = r;
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aW', new THREE.Float32BufferAttribute(aw, 4));
    geo.setAttribute('aPier', new THREE.Float32BufferAttribute(ap, 2));
    geo.setIndex(remap.size > 65535 ? new THREE.BufferAttribute(ix, 1) : new THREE.BufferAttribute(Uint16Array.from(ix), 1));
    geo.computeBoundingSphere(); geo.computeBoundingBox();
    const m = new THREE.Mesh(geo, mat); m.renderOrder = -8; m.matrixAutoUpdate = false;   // first of the transparents: lamp pools (-7), lights (-6), the storm deck (-5.5) and clouds (-5) lie over it (it writes depth)
    mesh.add(m);
  }
  if (br.geo) {
    bridgeMesh = new THREE.Mesh(br.geo, bridgeMat);
    bridgeMesh.name = 'bridges'; bridgeMesh.castShadow = bridgeMesh.receiveShadow = true;
  }
  Object.assign(water, { mesh, bridgeMesh });
  water.stats = { polys: polys.length, tiles: mesh.children.length, chains: st.chains.length, vertices: P.length / 3, triangles: nTri, bridges: br.bridges.length,
    piers: br.bridges.reduce((s, b) => s + b.piers.filter(q => !q.land).length, 0), ms: Math.round(performance.now() - t0) };
  updateHorizon(ctx.camera.position.x, ctx.camera.position.z);
  // compile off the critical path, then show
  try {
    const r = ctx.renderer, tmp = new THREE.Scene();
    tmp.add(mesh); if (bridgeMesh) tmp.add(bridgeMesh);
    tmp.fog = ctx.scene.fog; tmp.environment = ctx.scene.environment;
    for (const l of [ctx.sunLight, ctx.hemiLight]) if (l) tmp.add(l.clone());
    const rt = r.toneMapping !== THREE.NoToneMapping ? new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }) : null;
    const prev = r.getRenderTarget();
    if (rt) r.setRenderTarget(rt);
    const pr = r.compileAsync(tmp, ctx.camera);
    r.setRenderTarget(prev);
    await Promise.race([pr, new Promise(res => setTimeout(res, 5000))]);
    rt?.dispose();
  } catch (e) { /* compile on first draw instead */ }
  ctx.scene.add(mesh); if (bridgeMesh) ctx.scene.add(bridgeMesh);
  water.ready = true;
  ctx.perf?.mark?.('water ready');
  if (/[?&]cam=/.test(location.search)) console.log('water', JSON.stringify(water.stats));
}

// ------------------------------------------------------------------------------------------------ collision
function bridgeHit(p, r = 3.5) {
  for (const b of water.bridges) {
    const B = b.box;
    if (p.x < B.x0 - r || p.x > B.x1 + r || p.z < B.z0 - r || p.z > B.z1 + r) continue;
    for (let i = 0; i < b.pts.length - 1; i++) {
      const [ax, az] = b.pts[i], [bx, bz] = b.pts[i + 1], [d, t] = segDist(p.x, p.z, ax, az, bx, bz);
      if (d > b.width / 2 + r) continue;
      const top = b.top[i] * (1 - t) + b.top[i + 1] * t + b.parapet, bot = b.bot[i] * (1 - t) + b.bot[i + 1] * t;
      if (p.y < top + r * 0.4 && p.y > bot - r * 0.4) return b;
    }
    for (const q of b.piers) {
      const dx = p.x - q.x, dz = p.z - q.z, a = Math.abs(dx * q.ux + dz * q.uz), c = Math.abs(-dx * q.uz + dz * q.ux);
      if (a < q.L + r && c < q.H + r && p.y < q.y1 + r && p.y > q.y0) return b;
    }
  }
  return null;
}
water.bridgeHit = bridgeHit;

// ------------------------------------------------------------------------------------------------ module API
export async function init() {
  if (!D || !ctx.world) return;
  ctx.water = water;
  mat = makeMaterial(ctx.quality?.level === 'low');
  bridgeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0, side: THREE.DoubleSide });
  ctx.perf?.stub?.(THREE.Mesh, mat, { position: 3, aW: 4, aPier: 2 }); ctx.perf?.stub?.(THREE.Mesh, bridgeMat, { position: 3, normal: 3, color: 3 }, null, true);
  // built in idle slices once the menu is up (the whole map's water is ~0.5 M triangles: Starnberger See, Walchensee, ...)
  const start = () => (ctx.deferredReady ? build().catch(e => console.error('water', e)) : setTimeout(start, 100));
  setTimeout(start, 30);
  ctx.onQualityChange?.push(q => {
    if (!mat) return;
    const low = q.level === 'low';
    if (low !== ('WATER_LOW' in mat.defines)) waterLevel(mat, low);
  });
}

let horT = 0;
const lastHor = new THREE.Vector3(1e9, 0, 0);
export function update(dt, now) {
  if (!water.ready) return;
  timeU.value = now;
  const cam = ctx.camera.position;
  if ((horT -= dt) <= 0 && (Math.hypot(cam.x - lastHor.x, cam.z - lastHor.z) > 150)) { horT = 1; updateHorizon(cam.x, cam.z); lastHor.copy(cam); }
  const wd = ctx.wind; if (wd) mat.uniforms.uDrift.value.set(wd.x, wd.z).multiplyScalar(0.04).clampLength(0, 0.4);
  // bridge collisions
  const g = ctx.game, pl = ctx.plane;
  if (g?.mode && !g.paused && pl?.alive && !pl.onGround && water.bridges.length && bridgeHit(pl.pos)) ctx.crash('Hit a bridge!');
}
