// Atmosphere & wind field, turbulence, building collisions.
//
// Wind (air-mass velocity, m/s, world frame x=east y=up z=south) = sum of
//   1. Inn-valley wind: daytime up-valley wind from ENE, channelled along the valley axis, fades above ~2000 m
//   2. synoptic westerly (from WSW) that takes over aloft and grows with altitude
//   3. gentle Föhn from the south: grows with altitude, speeds up over the high ridges (Patscherkofel,
//      Nordkette …) and spills through the Wipptal gap down into Innsbruck
//   4. orographic lift/sink: w = Vh · ∇terrain, decaying with height above ground (lee sides sink)
//   5. thermals: deterministic hash cells on sun-facing slopes, leaning downwind, with a weak sink ring
//   6. gusts: frozen 3D value-noise turbulence advected with the wind; stronger low over rough terrain,
//      in the lee of ridges and in Föhn
// Near the runway at low level the total is clamped below 3 m/s.
//
// API on ctx:
//   ctx.wind (Vector3) / ctx.turbulence (0..1)  – updated every frame at ctx.plane.pos
//   ctx.windAt(pos, out?) → out                 – wind at any point (also writes ctx.lastTurbAt, 0..1)
//   ctx.buildingHit(p, pad = 0) → bool          – is p inside a building (pad = extra metres around/above)
//   ctx.buildingTopAt(x, z) → roof height (m ASL) or -Infinity
//   ctx.env                                     – tuning constants + debug info
import { ctx, THREE, DEG } from './ctx.js';
import { SUN_DIR } from './sky.js';

// ---------------------------------------------------------------- tuning
const ENV = {
  valley: { from: 70, speed: 3.2, top0: 1300, top1: 2300 },             // up-valley wind from ENE
  synoptic: { from: 255, speed0: 3.5, perKm: 1.4, bot0: 1100, bot1: 2600 }, // westerly aloft
  foehn: { from: 182, speed0: 1.0, max: 6.0, alt0: 900, alt1: 3800, ridgeBoost: 0.5, gap: 3.5, gapWidth: 1400 },
  oro: { decay: 450, max: 5 },                       // orographic vertical wind
  thermal: { cell: 1500, prob: 0.6, wMin: 1.5, wMax: 4.0, rMin: 220, rMax: 420, top: 1700, sink: 0.6 },
  gust: { base: 0.45, rough: 2.0, lee: 1.6, foehn: 1.0, scale: 320, fine: 70, low: 700 },
  runway: { radius: 1600, fade: 1500, agl: 70, aglFade: 230, max: 2.8 },
  groundFactor: 0.4,                                 // horizontal wind at ground relative to 350 m AGL
  // weather multipliers (weather.js blends them per preset; 1 = the normal day above). Föhn storm: foehn ×3.2 → ~19 m/s
  // aloft, ~11 m/s gap jet down the Wipptal, plus the Föhn gust term; inversion: calm, stable air
  wx: { valley: 1, synoptic: 1, foehn: 1, gust: 1 },
};

const clamp = THREE.MathUtils.clamp;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const dirTo = from => { const h = (from + 180) * DEG; return [Math.sin(h), -Math.cos(h)]; };   // unit (x,z) the wind blows TOWARDS

// ---------------------------------------------------------------- noise
function hash3(i, j, k) {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const hash2 = (i, j, s = 0) => hash3(i, j, 9173 + s);
function vnoise(x, y, z) {   // value noise in [-1, 1]
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  let fx = x - i, fy = y - j, fz = z - k;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const l = (a, b, t) => a + (b - a) * t;
  const c00 = l(hash3(i, j, k), hash3(i + 1, j, k), fx), c10 = l(hash3(i, j + 1, k), hash3(i + 1, j + 1, k), fx);
  const c01 = l(hash3(i, j, k + 1), hash3(i + 1, j, k + 1), fx), c11 = l(hash3(i, j + 1, k + 1), hash3(i + 1, j + 1, k + 1), fx);
  return l(l(c00, c10, fy), l(c01, c11, fy), fz) * 2 - 1;
}

// ---------------------------------------------------------------- terrain helpers
let world, gapA, gapB, rwA, rwB;
const sunH = new THREE.Vector3();
function gradAt(x, z, d = 120) {
  const h = world.heightAt;
  return [(h(x + d, z) - h(x - d, z)) / (2 * d), (h(x, z + d) - h(x, z - d)) / (2 * d)];
}
function segDist(px, pz, a, b) {   // horizontal distance to segment a-b, and param t
  const dx = b.x - a.x, dz = b.z - a.z, L2 = dx * dx + dz * dz;
  const t = clamp(((px - a.x) * dx + (pz - a.z) * dz) / L2, 0, 1);
  return [Math.hypot(px - a.x - dx * t, pz - a.z - dz * t), t];
}

// thermal cells (cached): {x, z, w, r} or null
const cellCache = new Map();
function thermalCell(ci, cj) {
  const key = ci * 100003 + cj;
  let c = cellCache.get(key);
  if (c !== undefined) return c;
  const T = ENV.thermal;
  c = null;
  if (hash2(ci, cj, 1) < T.prob) {
    const x = (ci + 0.2 + 0.6 * hash2(ci, cj, 2)) * T.cell, z = (cj + 0.2 + 0.6 * hash2(ci, cj, 3)) * T.cell;
    if (world.inMap(x, z)) {
      const [gx, gz] = gradAt(x, z, 150);
      const nl = Math.hypot(gx, 1, gz), sun = (-gx * SUN_DIR.x + SUN_DIR.y - gz * SUN_DIR.z) / nl;  // n·sun
      const flatSun = SUN_DIR.y;   // value on flat ground
      const f = smooth(flatSun - 0.05, flatSun + 0.25, sun);   // flat ground → weak, sun-facing slopes → strong
      const w = (T.wMin + (T.wMax - T.wMin) * hash2(ci, cj, 4)) * (0.25 + 0.75 * f);
      const ground = world.heightAt(x, z);
      if (w > 0.6) c = { x, z, w, r: T.rMin + (T.rMax - T.rMin) * hash2(ci, cj, 5), ground };
    }
  }
  cellCache.set(key, c);
  return c;
}

// ---------------------------------------------------------------- wind field
const vDir = dirTo(ENV.valley.from), sDir = dirTo(ENV.synoptic.from), fDir = dirTo(ENV.foehn.from);
const dbg = { valley: 0, synoptic: 0, foehn: 0, oro: 0, thermal: 0, gustSigma: 0 };
let simT = 0;

function windAt(p, out = new THREE.Vector3(), t = simT) {
  const { x, y, z } = p;
  const ground = world.heightAt(x, z), agl = Math.max(0, y - ground);
  const V = ENV.valley, S = ENV.synoptic, F = ENV.foehn;

  // --- horizontal layers
  const X = ENV.wx;
  const wv = V.speed * (1 - smooth(V.top0, V.top1, y)) * X.valley;
  const ws = (S.speed0 + S.perKm * Math.max(0, y - 600) / 1000) * smooth(S.bot0, S.bot1, y) * X.synoptic;
  const ridge = smooth(1400, 2300, ground);                                       // high terrain under us
  let wf = (F.speed0 + (F.max - F.speed0) * smooth(F.alt0, F.alt1, y)) * (1 + F.ridgeBoost * ridge);
  const [gd, gt] = segDist(x, z, gapA, gapB);                                    // Wipptal gap jet
  wf += F.gap * Math.exp(-((gd / F.gapWidth) ** 2)) * (1 - smooth(1700, 2500, y)) * (0.4 + 0.6 * (1 - gt));
  wf *= X.foehn;
  const gf = ENV.groundFactor + (1 - ENV.groundFactor) * smooth(0, 350, agl);   // surface friction
  let hx = (vDir[0] * wv + sDir[0] * ws + fDir[0] * wf) * gf;
  let hz = (vDir[1] * wv + sDir[1] * ws + fDir[1] * wf) * gf;
  dbg.valley = wv; dbg.synoptic = ws; dbg.foehn = wf;

  // --- orographic lift / sink
  const [gx, gz] = gradAt(x, z);
  const oro = clamp((hx * gx + hz * gz) * Math.exp(-agl / ENV.oro.decay), -ENV.oro.max, ENV.oro.max);
  dbg.oro = oro;

  // --- thermals (3×3 neighbouring cells; radius < cell so the field is continuous)
  const T = ENV.thermal;
  let th = 0;
  if (agl < T.top + 400) {
    const lean = Math.min(agl, 1500) * 0.3;   // thermals drift downwind with height
    const ux = x - hx / (Math.hypot(hx, hz) + 1e-6) * lean * Math.min(1, Math.hypot(hx, hz) / 4);
    const uz = z - hz / (Math.hypot(hx, hz) + 1e-6) * lean * Math.min(1, Math.hypot(hx, hz) / 4);
    const ci = Math.floor(ux / T.cell), cj = Math.floor(uz / T.cell);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const c = thermalCell(ci + a, cj + b); if (!c) continue;
      const d = Math.hypot(ux - c.x, uz - c.z) / c.r;
      if (d > 2.2) continue;
      const hAbove = y - c.ground;
      const vert = smooth(0, 120, hAbove) * (1 - smooth(T.top * 0.7, T.top + 400, hAbove));
      // core lift with a weak sink ring around it (zero by d = 2.2)
      const core = Math.exp(-d * d * 1.6), ring = d > 1 ? Math.sin((d - 1) / 1.2 * Math.PI) * T.sink / c.w : 0;
      th += c.w * vert * (core - ring);
    }
  }
  dbg.thermal = th;

  // --- gusts: frozen turbulence advected with the mean wind
  const G = ENV.gust, low = Math.exp(-agl / G.low);
  const rough = clamp(Math.hypot(gx, gz) / 0.6, 0, 1);
  const lee = clamp(-oro / 3, 0, 1);
  const sigma = (G.base + G.rough * rough * low + G.lee * lee + G.foehn * smooth(4, 10, wf) * (0.4 + 0.6 * low)) * X.gust;
  const ax = (x - hx * t) / G.scale, ay = y / G.scale, az = (z - hz * t) / G.scale;
  const bx = (x - hx * t) / G.fine, by = y / G.fine, bz = (z - hz * t) / G.fine;
  const n = (o) => vnoise(ax + o, ay + o * 0.37, az - o * 0.71) + 0.45 * vnoise(bx - o, by + o * 0.53, bz + o * 0.29);
  const gxN = n(11.3) * sigma, gyN = n(47.9) * sigma * 0.65, gzN = n(83.1) * sigma;
  dbg.gustSigma = sigma;
  ctx.lastTurbAt = clamp((sigma - 0.6) / 3.2, 0, 1);

  out.set(hx + gxN, oro + th + gyN, hz + gzN);

  // --- keep it calm around the runway at low level
  const R = ENV.runway, [rd] = segDist(x, z, rwA, rwB);
  if (rd < R.radius + R.fade && agl < R.agl + R.aglFade) {
    const lim = R.max + 25 * Math.max(smooth(R.radius, R.radius + R.fade, rd), smooth(R.agl, R.agl + R.aglFade, agl));
    const m = out.length(); if (m > lim) out.multiplyScalar(lim / m);
    if (lim < 6) ctx.lastTurbAt *= lim / 6;
  }
  return out;
}

// ---------------------------------------------------------------- buildings
// Decodes window.BUILDINGS (format: tools/encode_buildings.py, ARCHITECTURE.md).
//  data (v1 and v2, unchanged): per building u8 npts, u8 height_m, u8 type, npts × (i16 x, i16 z) LE
//  ext  (v2, optional, same order): u16 height_dm, u16 eave_dm, u8 roof, u8 flags, u8 levels, u8 0,
//        [u8 rgb roof colour if flags&2], [u8 rgb wall colour if flags&4]   → height = height_dm / 10
const BCELL = 100;
let B = null;   // { n, px: Float32Array, start: Uint32Array, cnt: Uint16Array, top, base, minx,maxx,minz,maxz, cellStart, cellIdx, gw, gh }

const b64 = str => { const bin = atob(str), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
function decodeBuildings(src) {
  if (!src || !src.data) return null;
  const u8 = b64(src.data), N = u8.length, dv = new DataView(u8.buffer);
  const recs = [], pts = [];
  let off = 0;
  while (off + 3 <= N) {
    const npts = u8[off], h = u8[off + 1], type = u8[off + 2];
    off += 3;
    if (off + npts * 4 > N) break;
    const s = pts.length / 2;
    for (let k = 0; k < npts; k++, off += 4) pts.push(dv.getInt16(off, true), dv.getInt16(off + 2, true));
    recs.push([s, npts, h, type]);
  }
  if (src.ext) {   // v2: precise heights (decimetres)
    const e = b64(src.ext), ev = new DataView(e.buffer);
    let o = 0;
    for (const r of recs) {
      if (o + 8 > e.length) break;
      const hdm = ev.getUint16(o, true), flags = e[o + 5];
      if (hdm > 0) r[2] = hdm / 10;
      o += 8; if (flags & 2) o += 3; if (flags & 4) o += 3;
    }
  }
  if (src.n !== undefined && src.n !== recs.length) console.warn(`environment: decoded ${recs.length} buildings, file says ${src.n}`);
  return { recs, pts: new Float32Array(pts), ver: src.v ?? 1 };
}

// The grid is built lazily (first collider query, or right after init in a background task) so the ~30 ms decode does not
// delay the loading screen. Behaviour is unchanged: every query goes through ensureB().
let bTried = false, bMs = 0;
function ensureB() {
  if (!bTried) { bTried = true; const t0 = performance.now(); buildBuildingGrid(); bMs = Math.round(performance.now() - t0); }
  return B;
}
function buildBuildingGrid() {
  const dec = decodeBuildings(window.BUILDINGS);
  if (!dec) return;
  const n = dec.recs.length, px = dec.pts;
  const start = new Uint32Array(n), cnt = new Uint16Array(n), top = new Float32Array(n), base = new Float32Array(n);
  const minx = new Float32Array(n), maxx = new Float32Array(n), minz = new Float32Array(n), maxz = new Float32Array(n);
  // core map only (data/buildings.js); the Bavarian rows' buildings are queried through ctx.buildings.region (buildings.js)
  const ox = world.X0, oz = world.CORE_Z0, gw = Math.ceil(world.WM / BCELL) + 1, gh = Math.ceil((world.Z1 - oz) / BCELL) + 1;
  const counts = new Uint32Array(gw * gh + 1);
  const cellRange = (i) => [
    clamp(Math.floor((minx[i] - ox) / BCELL), 0, gw - 1), clamp(Math.floor((maxx[i] - ox) / BCELL), 0, gw - 1),
    clamp(Math.floor((minz[i] - oz) / BCELL), 0, gh - 1), clamp(Math.floor((maxz[i] - oz) / BCELL), 0, gh - 1)];
  for (let i = 0; i < n; i++) {
    const [s, np, h] = dec.recs[i];
    start[i] = s; cnt[i] = np;
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9, b = 1e9, cx = 0, cz = 0;
    for (let k = 0; k < np; k++) {
      const x = px[2 * (s + k)], z = px[2 * (s + k) + 1];
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      b = Math.min(b, world.heightAt(x, z)); cx += x; cz += z;
    }
    if (np) b = Math.min(b, world.heightAt(cx / np, cz / np));
    minx[i] = x0; maxx[i] = x1; minz[i] = z0; maxz[i] = z1; base[i] = b; top[i] = b + h;
    if (np < 3) continue;
    const [a0, a1, c0, c1] = cellRange(i);
    for (let cj = c0; cj <= c1; cj++) for (let ci = a0; ci <= a1; ci++) counts[cj * gw + ci + 1]++;
  }
  for (let k = 1; k <= gw * gh; k++) counts[k] += counts[k - 1];
  const cellStart = counts.slice(), fill = counts.slice(0, gw * gh), cellIdx = new Uint32Array(counts[gw * gh]);
  for (let i = 0; i < n; i++) {
    if (cnt[i] < 3) continue;
    const [a0, a1, c0, c1] = cellRange(i);
    for (let cj = c0; cj <= c1; cj++) for (let ci = a0; ci <= a1; ci++) cellIdx[fill[cj * gw + ci]++] = i;
  }
  let maxH = 0; for (let i = 0; i < n; i++) if (cnt[i] >= 3) maxH = Math.max(maxH, top[i] - base[i]);
  B = { n, px, start, cnt, top, base, minx, maxx, minz, maxz, cellStart, cellIdx, gw, gh, ox, oz, ver: dec.ver, maxH };
}

function insidePoly(i, x, z) {
  const px = B.px, s = B.start[i], n = B.cnt[i];
  let inside = false;
  for (let a = 0, b = n - 1; a < n; b = a++) {
    const xa = px[2 * (s + a)], za = px[2 * (s + a) + 1], xb = px[2 * (s + b)], zb = px[2 * (s + b) + 1];
    if ((za > z) !== (zb > z) && x < (xb - xa) * (z - za) / (zb - za) + xa) inside = !inside;
  }
  return inside;
}
function distToPolyEdge(i, x, z) {
  const px = B.px, s = B.start[i], n = B.cnt[i];
  let m = 1e9;
  for (let a = 0, b = n - 1; a < n; b = a++) {
    const xa = px[2 * (s + a)], za = px[2 * (s + a) + 1], dx = px[2 * (s + b)] - xa, dz = px[2 * (s + b) + 1] - za;
    const t = clamp(((x - xa) * dx + (z - za) * dz) / (dx * dx + dz * dz || 1), 0, 1);
    m = Math.min(m, Math.hypot(x - xa - dx * t, z - za - dz * t));
  }
  return m;
}
// index of the building containing (x, y, z) (with `pad` metres slack), or -1
function buildingIndexAt(x, y, z, pad = 0) {
  if (z < world.CORE_Z0) return ctx.buildings?.regionHit?.(x, y, z, pad) ? 1e9 : -1;   // Bavarian rows: streamed tiles (buildings.js)
  if (!B && !ensureB()) return -1;
  const ci = Math.floor((x - B.ox) / BCELL), cj = Math.floor((z - B.oz) / BCELL);
  if (ci < 0 || cj < 0 || ci >= B.gw || cj >= B.gh) return -1;
  const c = cj * B.gw + ci;
  for (let k = B.cellStart[c], e = B.cellStart[c + 1]; k < e; k++) {
    const i = B.cellIdx[k];
    if (y > B.top[i] + pad || y < B.base[i] - 30) continue;
    if (x < B.minx[i] - pad || x > B.maxx[i] + pad || z < B.minz[i] - pad || z > B.maxz[i] + pad) continue;
    if (insidePoly(i, x, z) || (pad > 0 && distToPolyEdge(i, x, z) < pad)) return i;
  }
  return -1;
}
const buildingHit = (p, pad = 0) => buildingIndexAt(p.x, p.y, p.z, pad) >= 0;
function buildingTopAt(x, z) {
  if (z < world.CORE_Z0) return ctx.buildings?.regionTopAt?.(x, z) ?? -Infinity;
  if (!B && !ensureB()) return -Infinity;
  const ci = Math.floor((x - B.ox) / BCELL), cj = Math.floor((z - B.oz) / BCELL);
  if (ci < 0 || cj < 0 || ci >= B.gw || cj >= B.gh) return -Infinity;
  const c = cj * B.gw + ci; let top = -Infinity;
  for (let k = B.cellStart[c], e = B.cellStart[c + 1]; k < e; k++) {
    const i = B.cellIdx[k];
    if (x < B.minx[i] || x > B.maxx[i] || z < B.minz[i] || z > B.maxz[i]) continue;
    if (B.top[i] > top && insidePoly(i, x, z)) top = B.top[i];
  }
  return top;
}

// plane vs buildings: sample the path since last frame (≈4 m steps) plus nose/tail/wingtips at the current pose
const prev = new THREE.Vector3(), tp = new THREE.Vector3();
let havePrev = false, windInit = false;
function planeHitsBuilding(pl) {
  const BELLY = 1.5;   // pos is roughly the fuselage centre; gear/belly ~1.5 m below
  // points at/below the terrain are the ground's job (flight.js) — skipping them avoids false hits
  // when the tail dips during rotation next to buildings near the runway
  const test = (v) => v.y - BELLY > world.heightAt(v.x, v.z) + 0.5 && buildingIndexAt(v.x, v.y - BELLY, v.z) >= 0;
  if (havePrev) {
    const d = prev.distanceTo(pl.pos);
    if (d < 120) {
      const steps = Math.ceil(d / 4);
      for (let s = 1; s < steps; s++) if (test(tp.copy(prev).lerp(pl.pos, s / steps))) return true;
    }
  }
  if (test(pl.pos)) return true;
  const pts = [[pl.fwd, 8], [pl.fwd, -8], [pl.right, 7], [pl.right, -7]];
  for (const [ax, d] of pts) if (test(tp.copy(pl.pos).addScaledVector(ax, d))) return true;
  return false;
}

// ---------------------------------------------------------------- HUD look
// Colours and font come from hud.js (ctx.hudStyle): warm amber, a dark halo under every line / glyph (no canvas
// shadows or filters), red = warning. The fallbacks are the same constants, so the look is identical without it.
let HSsrc, HSv = null;
function hudStyle() {
  const s = ctx.hudStyle;
  if (HSv && s === HSsrc) return HSv;
  HSsrc = s; const o = s || {};
  return HSv = { amber: o.amber || '#FFD891', dim: o.amberDim || 'rgba(255,216,145,0.5)', red: o.red || '#FF5A48', halo: o.halo || 'rgba(24,12,4,0.55)',
    font: o.font || '"Big Shoulders Display", "Arial Narrow", sans-serif' };
}
// CSS-px box of the round moving map (#minimap, bottom-right; size set by hud.js / the stylesheet), measured once per
// window size. While it is hidden (menu up) the default layout is used: 216 px, right 18, bottom 30.
let mapW = 0, mapH = 0, mapBoxV = null;
function mapBox(w, h) {
  if (!mapBoxV || w !== mapW || h !== mapH) {
    const r = document.getElementById('minimap')?.getBoundingClientRect?.();
    if (!r || !(r.width > 0)) return { cx: w - 18 - 108, top: h - 30 - 216 };
    mapBoxV = { cx: r.left + r.width / 2, top: r.top }; mapW = w; mapH = h;
  }
  return mapBoxV;
}

// ---------------------------------------------------------------- module API
export async function init() {
  world = ctx.world;
  const ll = world.ll2world;
  // Wipptal / Sill gap: from the southern map edge (towards the Brenner) to Bergisel / the Inn
  gapA = ll(47.165, 11.425); gapB = ll(47.258, 11.398);
  rwA = world.RUNWAY.a; rwB = world.RUNWAY.b;
  sunH.copy(SUN_DIR);
  ctx.env = { ENV, dbg, get buildings() { return ensureB() ? B.n : 0; }, get buildMs() { ensureB(); return bMs; } };
  setTimeout(ensureB, 0);   // usually runs while main.js waits for the shader compile

  ctx.windAt = windAt;
  ctx.buildingHit = buildingHit;
  ctx.buildingTopAt = buildingTopAt;
  // tallest roof above its footprint's base (m) + margin: above (terrain + this) no roof can be hit (bombs.js CCIP fast path)
  ctx.buildingMaxH = () => (ensureB() ? B.maxH + 60 : 0);

  ctx.statHooks?.push(() => {
    if (!ctx.plane?.alive) return '';
    const w = ctx.wind, sp = Math.hypot(w.x, w.z);
    const from = (Math.atan2(-w.x, w.z) / DEG + 360) % 360;   // meteorological: direction it blows FROM
    const kt = Math.round(sp * 1.943844), S = hudStyle();
    const vs = Math.abs(w.y) >= 0.5 ? ` <span style="color:${S.amber}">${w.y > 0 ? '▲' : '▼'}${Math.abs(w.y).toFixed(1)}</span>` : '';   // lift / sink: the glyph says which
    const turb = ctx.turbulence > 0.45 ? ` <b style="color:${ctx.turbulence > 0.75 ? S.red : S.amber}">TURB</b>` : '';   // amber = moderate, red = severe
    return `<span class="k">WIND</span>${kt < 1 ? 'CALM' : `${String(Math.round(from / 10) * 10 % 360 || 360).padStart(3, '0')}°/${kt} kt`}${vs}${turb}`;
  });
  ctx.hudHooks?.push((hx, w, h) => {
    const pl = ctx.plane, wd = ctx.wind;
    if (!ctx.game.mode || !pl?.alive) return;
    const sp = Math.hypot(wd.x, wd.z); if (sp < 0.5) return;
    const S = hudStyle(), r = 20, m = mapBox(w, h);
    // the dial sits centred just above the round moving map (never over it), its "WIND" caption between the two. Where threats.js
    // draws the radar warning dial (free flight, air combat) that one has the place and the wind dial stands to the right of it
    const rw = ctx.threats?.rwrRect, beside = rw?.r > 0;
    const cx = beside ? rw.x + rw.r + 12 + r : m.cx, cy = beside ? rw.y : m.top - 43, capY = 36;
    const rel = Math.atan2(wd.x, -wd.z) - Math.atan2(pl.fwd.x, -pl.fwd.z);   // downwind direction relative to the nose
    hx.lineJoin = hx.lineCap = 'round';
    hx.translate(cx, cy);
    hx.beginPath(); hx.arc(0, 0, r, 0, 7);   // ring: halo, then dim amber
    hx.lineWidth = 3.6; hx.strokeStyle = S.halo; hx.stroke(); hx.lineWidth = 1.2; hx.strokeStyle = S.dim; hx.stroke();
    hx.rotate(rel);
    const L = r * clamp(0.45 + sp / 14, 0.45, 1);
    hx.beginPath(); hx.moveTo(0, L); hx.lineTo(0, -L + 5);   // shaft
    hx.lineWidth = 4.4; hx.strokeStyle = S.halo; hx.stroke(); hx.lineWidth = 2; hx.strokeStyle = S.amber; hx.stroke();
    hx.beginPath(); hx.moveTo(0, -L); hx.lineTo(-5, -L + 7); hx.lineTo(5, -L + 7); hx.closePath();   // head
    hx.lineWidth = 3.4; hx.strokeStyle = S.halo; hx.stroke(); hx.fillStyle = S.amber; hx.fill();
    hx.rotate(-rel);
    hx.font = `700 11px ${S.font}`; hx.textAlign = 'center'; hx.textBaseline = 'alphabetic';
    hx.lineWidth = 3; hx.strokeStyle = S.halo; hx.strokeText('WIND', 0, capY); hx.fillStyle = S.amber; hx.fillText('WIND', 0, capY);
  });
  ctx.resetHooks?.push(() => { havePrev = false; });
}

const tmpW = new THREE.Vector3();
export function update(dt, now) {
  simT += dt;
  const pl = ctx.plane; if (!pl) return;
  windAt(pl.pos, tmpW);
  if (!windInit || pl.pos.distanceToSquared(prev) > 250 * 250) { ctx.wind.copy(tmpW); ctx.turbulence = ctx.lastTurbAt; windInit = true; }
  // light smoothing so a single-frame noise step never jerks the airframe (time constant ~0.08 s)
  ctx.wind.lerp(tmpW, 1 - Math.exp(-dt / 0.08));
  ctx.turbulence += (ctx.lastTurbAt - ctx.turbulence) * (1 - Math.exp(-dt / 0.3));

  const g = ctx.game;
  if (g.mode && !g.paused && pl.alive && !pl.onGround) {
    if (planeHitsBuilding(pl)) { havePrev = false; ctx.crash('Hit a building!'); return; }
  }
  if (pl.alive) { prev.copy(pl.pos); havePrev = true; } else havePrev = false;
}
