// Eurofighter EF2000 Typhoon of the Austrian Air Force (Bundesheer, "7L-WA"), procedural. Drop-in replacement for jet.js:
//   buildJet()  -> THREE.Group facing -Z, up +Y, origin = centre of gravity, wheels touch the ground at y = -2.5 (FM.gearH)
//   animateJet(jet, plane, dt) -> control surfaces, slats, airbrake, gear + doors, nozzle petals, afterburner, lights
// Real size: 15.96 m long (incl. probes), 10.95 m span (over the wing-tip pods), 5.28 m high (ground to fin-tip fairing).
// Geometry: lofted cross-sections (fuselage, chin intake, canopy), NACA-section lifting surfaces, lathed pods; static parts merged
// per material. Paint: two projected atlases (plan view top|bottom, side view right|left) holding colour (camouflage greys, roundels,
// fin flash, serial, stencils, weathering) + panel-line/rivet height, sampled triplanar in object space (onBeforeCompile) with
// derivative bump mapping - no UVs needed, decals read correctly on both sides.
// LOD: THREE.LOD, full detail < 300 m, a cheap static version beyond. Flames, lights and weapon rails live on the root group.
// Debug: ?jetcam=orbit (&jcd=dist m, &jce=elevation deg, &jaz=fixed azimuth deg, 0 = from the front) orbits the camera around the jet.
import { ctx, THREE } from './ctx.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const V3 = THREE.Vector3, DEG = Math.PI / 180;
const URLQ = new URLSearchParams(location.search);

// afterburner HDR colours / gains: same values as jet.js (bloom threshold ~1.4, the additive layers stack)
const C_FLAME = new THREE.Color(0xff8a30), C_CORE = new THREE.Color(0xbfe0ff), C_DIA = new THREE.Color(0xffe0b0);
const K_FLAME = 1.5, K_CORE = 2, K_DIA = 2, K_FACE = 4.5;

// ------------------------------------------------------------------------------------------------ dimensions (jet frame, metres)
const NOSE_Z = -8.0, TAIL_Z = 6.70, NOZ_X = 0.52, NOZ_Y = -0.10, NOZ_EXIT = 7.30;
const YW = -0.14;                                 // wing chord plane
const TAN53 = Math.tan(53 * DEG);                 // leading-edge sweep 53 deg
const W_TIP_X = 5.25, W_TIP_LE = 4.1, W_TE = 5.65, W_ROOT_X = 0.55;
const ZLE = x => W_TIP_LE - (W_TIP_X - x) * TAN53;
const CHORD = x => W_TE - ZLE(x);
const FLAP_H = W_TE - 0.78;                       // flaperon hinge line (straight trailing edge)
const POD_X = 5.36;
const FIN_LE = y => 2.3 + (y - 0.62) * 1.274, FIN_TE = y => 6.75 - (y - 0.62) * 0.288, FIN_TIP = 2.70;
const RUD_C = 0.62, RUD_Y0 = 0.82, RUD_Y1 = 2.22;
const CAN_Y = -0.20, CAN_Z = -4.55;
const CAN_LE = x => -5.55 + (x - 0.55) * (1.9 / 1.6), CAN_TE = x => -3.80 + (x - 0.55) * (0.55 / 1.6);
const NG = new V3(0, -1.22, -2.75), MG_X = 1.42, MG_Y = -0.30, MG_Z = 1.25;   // gear pivots
const NW_R = 0.30, MW_R = 0.38;

// ------------------------------------------------------------------------------------------------ math helpers
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const spow = (v, e) => Math.sign(v) * Math.pow(Math.abs(v), e);
// monotone cubic (Fritsch-Carlson) interpolation of rows [x, v1, v2, ...] -> f(x) = [v1, v2, ...]
function keyed(rows) {
  const n = rows.length, m = rows[0].length - 1, xs = rows.map(r => r[0]), T = [];
  for (let c = 1; c <= m; c++) {
    const d = [], t = new Array(n);
    for (let i = 0; i < n - 1; i++) d.push((rows[i + 1][c] - rows[i][c]) / (xs[i + 1] - xs[i]));
    t[0] = d[0]; t[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) t[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (d[i] === 0) { t[i] = t[i + 1] = 0; continue; }
      const a = t[i] / d[i], b = t[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * d[i]; t[i + 1] = k * b * d[i]; }
    }
    T.push(t);
  }
  return x => {
    let i = 0;
    if (x >= xs[n - 1]) i = n - 2; else while (i < n - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i], u = clamp((x - xs[i]) / h, 0, 1), u2 = u * u, u3 = u2 * u;
    const a = 2 * u3 - 3 * u2 + 1, b = u3 - 2 * u2 + u, c = -2 * u3 + 3 * u2, e = u3 - u2, out = new Array(m);
    for (let k = 0; k < m; k++) out[k] = a * rows[i][k + 1] + b * h * T[k][i] + c * rows[i + 1][k + 1] + e * h * T[k][i + 1];
    return out;
  };
}
const lin = (a, b, n) => Array.from({ length: n + 1 }, (_, i) => a + (b - a) * i / n);

// ------------------------------------------------------------------------------------------------ loft: rings of [x,y,z] -> geometry
// creases: ring indices with a sharp normal. orient: flip each smoothing group so it faces away from the piece's centroid.
function loft(rings, o = {}) {
  const { closed = true, creases = [], capStart = false, capEnd = false, orient = true, flip = false } = o;
  const n = rings[0].length, pos = [], idx = [], parts = [];
  const b = [...new Set(creases)].sort((p, q) => p - q);
  const segs = [];
  if (closed && !b.length) segs.push({ ids: [...Array(n).keys()], wrap: true });
  else if (closed) for (let k = 0; k < b.length; k++) {
    const a = b[k], e = k + 1 < b.length ? b[k + 1] : b[0] + n, ids = [];
    for (let j = a; j <= e; j++) ids.push(j % n);
    segs.push({ ids, wrap: false });
  } else {
    const bb = [...new Set([0, ...b, n - 1])].sort((p, q) => p - q);
    for (let k = 0; k < bb.length - 1; k++) segs.push({ ids: lin(bb[k], bb[k + 1], bb[k + 1] - bb[k]), wrap: false });
  }
  for (const s of segs) {
    const base = pos.length / 3, L = s.ids.length, i0 = idx.length;
    for (const r of rings) for (const j of s.ids) pos.push(r[j][0], r[j][1], r[j][2]);
    const J = s.wrap ? L : L - 1;
    for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < J; j++) {
      const a = base + i * L + j, bq = base + i * L + (j + 1) % L, c = a + L, d = bq + L;
      idx.push(a, bq, c, bq, d, c);
    }
    parts.push([i0, idx.length]);
  }
  const cap = r => {
    const base = pos.length / 3, i0 = idx.length; let cx = 0, cy = 0, cz = 0;
    for (const p of r) { cx += p[0]; cy += p[1]; cz += p[2]; }
    pos.push(cx / n, cy / n, cz / n); for (const p of r) pos.push(p[0], p[1], p[2]);
    for (let j = 0; j < n; j++) idx.push(base, base + 1 + j, base + 1 + (j + 1) % n);
    parts.push([i0, idx.length]);
  };
  if (capStart) cap(rings[0]);
  if (capEnd) cap(rings[rings.length - 1]);
  if (orient) {
    let cx = 0, cy = 0, cz = 0, m = 0;
    for (const r of rings) for (const p of r) { cx += p[0]; cy += p[1]; cz += p[2]; m++; }
    cx /= m; cy /= m; cz /= m;
    for (const [i0, i1] of parts) {
      let s = 0;
      for (let t = i0; t < i1; t += 3) {
        const A = idx[t] * 3, B = idx[t + 1] * 3, C = idx[t + 2] * 3;
        const ux = pos[B] - pos[A], uy = pos[B + 1] - pos[A + 1], uz = pos[B + 2] - pos[A + 2];
        const vx = pos[C] - pos[A], vy = pos[C + 1] - pos[A + 1], vz = pos[C + 2] - pos[A + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        s += nx * ((pos[A] + pos[B] + pos[C]) / 3 - cx) + ny * ((pos[A + 1] + pos[B + 1] + pos[C + 1]) / 3 - cy) + nz * ((pos[A + 2] + pos[B + 2] + pos[C + 2]) / 3 - cz);
      }
      if (s < 0) for (let t = i0; t < i1; t += 3) { const k = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = k; }
    }
  }
  if (flip) for (let t = 0; t < idx.length; t += 3) { const k = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = k; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}

// NACA 00xx half thickness (fraction of chord), finite trailing edge
const naca = (f, tc) => 5 * tc * (0.2969 * Math.sqrt(f) - 0.126 * f - 0.3516 * f * f + 0.2843 * f ** 3 - 0.1015 * f ** 4) + 0.0012;
// lifting-surface piece over span [a, b]; chord fractions [s0, s1]; map(span, chordPos, thickness) -> [x, y, z]
function foil({ a, b, ns, le, te, tc, s0 = () => 0, s1 = () => 1, nc = 14, map }) {
  const rings = [];
  let creases = [];
  for (const sp of lin(a, b, ns)) {
    const L = le(sp), c = te(sp) - L, f0 = s0(sp), f1 = s1(sp), nose = f0 <= 1e-4, r = [];
    const fs = lin(0, 1, nc).map(t => nose ? f1 * (1 - Math.cos(Math.PI * t)) / 2 : f0 + (f1 - f0) * t);   // cosine spacing at the LE
    const T = typeof tc === 'function' ? tc(sp) : tc;
    for (let i = nc; i >= 0; i--) r.push(map(sp, L + fs[i] * c, naca(fs[i], T) * c));            // upper surface, rear -> front
    for (let i = nose ? 1 : 0; i <= nc; i++) r.push(map(sp, L + fs[i] * c, -naca(fs[i], T) * c)); // lower surface, front -> rear
    rings.push(r);
    creases = nose ? [0, r.length - 1] : [0, nc, nc + 1, r.length - 1];
  }
  return loft(rings, { closed: true, creases, capStart: true, capEnd: true });
}
// surface-of-revolution along z: profile [[z, r], ...] (z increasing), centre (cx, cy)
function lathe(profile, seg, cx, cy) {
  const g = new THREE.LatheGeometry(profile.map(([z, r]) => new THREE.Vector2(Math.max(r, 1e-4), z)), seg);
  g.rotateX(Math.PI / 2); g.translate(cx, cy, 0);
  return g;
}
function smoothProfile(keys, n) { const f = keyed(keys); return lin(keys[0][0], keys[keys.length - 1][0], n).map(z => [z, Math.max(0, f(z)[0])]); }

// ------------------------------------------------------------------------------------------------ fuselage sections
// z, cy, half width, top height, bottom depth, top / bottom superellipse exponent, dorsal spine bump, ventral twin-engine dip
const FUS = keyed([
  [-8.00, -0.150, 0.005, 0.005, 0.005, 2.0, 2.0, 0, 0],
  [-7.85, -0.140, 0.085, 0.085, 0.085, 2.0, 2.0, 0, 0],
  [-7.50, -0.115, 0.195, 0.195, 0.195, 2.0, 2.0, 0, 0],
  [-7.00, -0.075, 0.310, 0.310, 0.310, 2.0, 2.0, 0, 0],
  [-6.40, -0.035, 0.425, 0.430, 0.440, 2.1, 2.1, 0, 0],
  [-5.70, 0.000, 0.520, 0.470, 0.520, 2.3, 2.5, 0, 0],
  [-5.00, 0.030, 0.560, 0.430, 0.550, 2.5, 2.7, 0, 0],
  [-4.60, 0.040, 0.580, 0.320, 0.570, 2.6, 2.8, 0, 0],
  [-4.00, 0.050, 0.600, 0.280, 0.580, 2.6, 3.0, 0, 0],
  [-3.20, 0.050, 0.630, 0.280, 0.600, 2.6, 3.0, 0, 0],
  [-2.60, 0.050, 0.670, 0.310, 0.620, 2.6, 3.0, 0.04, 0],
  [-2.10, 0.050, 0.720, 0.420, 0.640, 2.6, 3.0, 0.18, 0],
  [-1.50, 0.040, 0.780, 0.450, 0.650, 2.6, 3.0, 0.22, 0],
  [-0.50, 0.020, 0.850, 0.440, 0.670, 2.7, 3.2, 0.22, 0],
  [0.80, 0.000, 0.930, 0.420, 0.700, 2.8, 3.2, 0.22, 0],
  [2.20, -0.020, 1.000, 0.400, 0.720, 2.8, 3.2, 0.24, 0.04],
  [3.60, -0.040, 1.030, 0.400, 0.700, 2.8, 3.0, 0.22, 0.10],
  [5.00, -0.060, 1.040, 0.420, 0.640, 2.6, 2.8, 0.16, 0.14],
  [6.00, -0.080, 1.010, 0.440, 0.580, 2.4, 2.5, 0.10, 0.14],
  [6.70, -0.100, 0.980, 0.450, 0.550, 2.3, 2.3, 0.06, 0.14],
]);
const sec = z => { const [cy, w, ht, hb, nT, nB, sp, lb] = FUS(z); return { cy, w, ht, hb, nT, nB, sp, lb }; };
function fusPt(k, th) {
  const c = Math.cos(th), s = Math.sin(th), top = s >= 0, n = top ? k.nT : k.nB;
  const x = k.w * spow(c, 2 / n);
  let y = k.cy + (top ? k.ht : k.hb) * spow(s, 2 / n);
  if (top) y += k.sp * Math.exp(-((x / 0.30) ** 2)) * Math.min(1, s * 3);
  else y += k.lb * Math.exp(-((x / 0.32) ** 2)) * Math.min(1, -s * 3);
  return [x, y];
}
function fusTopY(z, x) { const k = sec(z), r = Math.min(1, Math.abs(x) / k.w); return k.cy + k.ht * Math.pow(Math.max(0, 1 - r ** k.nT), 1 / k.nT) + k.sp * Math.exp(-((x / 0.3) ** 2)); }
function fusBotY(z, x) { const k = sec(z), r = Math.min(1, Math.abs(x) / k.w); return k.cy - k.hb * Math.pow(Math.max(0, 1 - r ** k.nB), 1 / k.nB) + k.lb * Math.exp(-((x / 0.32) ** 2)); }
// chin intake trunk: z, half width, top, bottom, superellipse exponent, "smile" (edges bowed up towards the sides)
const TRUNK = keyed([
  [-3.65, 0.84, -0.60, -1.26, 5.0, 0.10],
  [-3.50, 0.87, -0.58, -1.29, 5.0, 0.085],
  [-2.50, 0.91, -0.50, -1.31, 5.0, 0.05],
  [-1.00, 0.92, -0.42, -1.27, 4.5, 0.02],
  [0.50, 0.91, -0.40, -1.18, 4.0, 0.0],
  [2.00, 0.86, -0.40, -1.02, 3.5, 0.0],
  [3.20, 0.74, -0.40, -0.80, 3.0, 0.0],
  [4.20, 0.60, -0.40, -0.58, 3.0, 0.0],
]);
const MOUTH_TOP = -3.65, MOUTH_RAKE = 0.40;   // lower lip 0.4 m ahead of the upper lip
function trunkRing(z, nr, inset = 0, raked = false) {
  const [w0, yT, yB, n, sm] = TRUNK(z), w = w0 - inset, yc = (yT + yB) / 2, h = (yT - yB) / 2 - inset, r = [];
  for (let i = 0; i < nr; i++) {
    const th = i / nr * Math.PI * 2, x = w * spow(Math.cos(th), 2 / n);
    const y = yc + h * spow(Math.sin(th), 2 / n) + sm * (x / w0) ** 2;
    r.push([x, y, raked ? z - MOUTH_RAKE * clamp((yT - y) / (yT - yB), 0, 1) : z]);
  }
  return r;
}
// canopy: z, half width at the sill, top height (sill = fuselage surface at that width, minus a little so it is buried)
const CANOPY = keyed([
  [-4.98, 0.16, 0.47], [-4.70, 0.40, 0.66], [-4.30, 0.50, 0.86], [-3.80, 0.53, 1.00], [-3.30, 0.53, 1.04],
  [-2.80, 0.50, 0.98], [-2.35, 0.43, 0.86], [-2.00, 0.34, 0.72], [-1.75, 0.24, 0.62],
]);
const CAN_Z0 = -4.98, CAN_Z1 = -1.75;
function canopyPt(z, th, grow = 0) {
  const [wc, top] = CANOPY(z), base = fusTopY(z, wc) - 0.05, c = Math.cos(th), s = Math.sin(th);
  return [(wc + grow) * spow(c, 2 / 2.3), base + (top + grow - base) * spow(s, 2 / 2.3), z];
}

// ------------------------------------------------------------------------------------------------ paint atlases
const PLAN = { x0: -5.8, xw: 11.6, z0: -8.8, zl: 16.4 }, SIDE = { z0: -8.8, z1: 7.6, y1: 3.0, yh: 5.6 };
function makeAtlases(scale) {
  const PW = Math.round(2048 * scale), PH = Math.round(1448 * scale), SW = Math.round(2048 * scale), SH = Math.round(1400 * scale);
  const cv = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const pc = cv(PW, PH), ph = cv(PW, PH), sc = cv(SW, SH), sh = cv(SW, SH);
  const ppm = PW / 2 / PLAN.xw, spm = SW / 16.4;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const UP = '#7b8289', LO = '#a0a6ab';
  // a painter for one tile: map(a, b) -> [px, py], clip rect
  function painter(colC, hC, map, clip) {
    const c = colC.getContext('2d'), h = hC.getContext('2d');
    const P = { c, h, map, ppm, clip };
    const path = (x, pts, close) => { x.beginPath(); pts.forEach((p, i) => { const [u, v] = map(p[0], p[1]); i ? x.lineTo(u, v) : x.moveTo(u, v); }); if (close) x.closePath(); };
    const within = fn => { for (const x of [c, h]) { x.save(); x.beginPath(); x.rect(...clip); x.clip(); } fn(); c.restore(); h.restore(); };
    P.within = within;
    // recessed panel line (+ faint colour), optional rivet rows either side
    P.line = (pts, { w = 1.25, depth = 0.75, col = 0.28, rivet = 0, close = false } = {}) => within(() => {
      path(h, pts, close); h.strokeStyle = `rgba(0,0,0,${depth})`; h.lineWidth = w * scale * 1.3; h.stroke();
      path(c, pts, close); c.strokeStyle = `rgba(28,32,36,${col})`; c.lineWidth = w * scale; c.stroke();
      if (rivet) {
        const pp = close ? [...pts, pts[0]] : pts;
        for (let i = 0; i < pp.length - 1; i++) {
          const [a0, b0] = pp[i], [a1, b1] = pp[i + 1], L = Math.hypot(a1 - a0, b1 - b0), k = Math.floor(L / rivet);
          const nx = -(b1 - b0) / L * 0.028, ny = (a1 - a0) / L * 0.028;
          for (let j = 0; j <= k; j++) for (const sgn of [1, -1]) {
            const t = j / Math.max(1, k), [u, v] = map(a0 + (a1 - a0) * t + nx * sgn, b0 + (b1 - b0) * t + ny * sgn);
            h.fillStyle = 'rgba(0,0,0,0.35)'; h.fillRect(u - 0.6 * scale, v - 0.6 * scale, 1.2 * scale + 0.4, 1.2 * scale + 0.4);
            c.fillStyle = 'rgba(40,44,48,0.10)'; c.fillRect(u - 0.5, v - 0.5, 1, 1);
          }
        }
      }
    });
    P.fill = (pts, style, hStyle) => within(() => { path(c, pts, true); c.fillStyle = style; c.fill(); if (hStyle) { path(h, pts, true); h.fillStyle = hStyle; h.fill(); } });
    P.rect = (a0, b0, a1, b1) => [[a0, b0], [a1, b0], [a1, b1], [a0, b1]];
    P.ellipse = (a, b, ra, rb, n = 28) => lin(0, Math.PI * 2, n).slice(0, n).map(t => [a + Math.cos(t) * ra, b + Math.sin(t) * rb]);
    P.blob = (a, b, r, col) => within(() => { const [u, v] = map(a, b), R = r * ppm; const g = c.createRadialGradient(u, v, 0, u, v, R); g.addColorStop(0, col); g.addColorStop(1, 'rgba(0,0,0,0)'); c.fillStyle = g; c.fillRect(u - R, v - R, 2 * R, 2 * R); });
    // Austrian roundel: red disc, white equilateral triangle, apex towards "down" in the tile (tail on the wings, ground on the sides)
    P.roundel = (a, b, r, apexDir = 1) => within(() => {
      const [u, v] = map(a, b), R = r * ppm;
      c.fillStyle = '#b8222e'; c.beginPath(); c.arc(u, v, R, 0, 7); c.fill();
      c.fillStyle = '#eeeeea'; c.beginPath();
      for (let k = 0; k < 3; k++) { const t = apexDir * Math.PI / 2 + k * 2 * Math.PI / 3; c.lineTo(u + Math.cos(t) * R * 0.86, v + Math.sin(t) * R * 0.86); }
      c.fill();
      h.strokeStyle = 'rgba(0,0,0,0.12)'; h.lineWidth = 1; h.beginPath(); h.arc(u, v, R, 0, 7); h.stroke();   // paint edge
    });
    P.text = (str, a, b, hgt, col, font = 'bold') => within(() => { const [u, v] = map(a, b); c.fillStyle = col; c.font = `${font} ${Math.round(hgt * ppm)}px Arial, Helvetica, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(str, u, v); });
    return P;
  }
  const top = painter(pc, ph, (x, z) => [(x - PLAN.x0) * ppm, (z - PLAN.z0) * ppm], [0, 0, PW / 2, PH]);
  const bot = painter(pc, ph, (x, z) => [PW / 2 + (x - PLAN.x0) * ppm, (z - PLAN.z0) * ppm], [PW / 2, 0, PW / 2, PH]);
  const rgt = painter(sc, sh, (z, y) => [(SIDE.z1 - z) * spm, (SIDE.y1 - y) * spm], [0, 0, SW, SH / 2]);
  const lft = painter(sc, sh, (z, y) => [(z - SIDE.z0) * spm, SH / 2 + (SIDE.y1 - y) * spm], [0, SH / 2, SW, SH / 2]);
  // ---- base colours
  { const x = pc.getContext('2d'); x.fillStyle = UP; x.fillRect(0, 0, PW / 2, PH); x.fillStyle = LO; x.fillRect(PW / 2, 0, PW / 2, PH); }
  for (const H of [ph, sh]) { const x = H.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, H.width, H.height); }
  {
    const x = sc.getContext('2d');
    for (const t of [0, 1]) {
      const y0 = t * SH / 2, yAt = y => y0 + (SIDE.y1 - y) * spm, g = x.createLinearGradient(0, yAt(0.05), 0, yAt(-0.55));
      g.addColorStop(0, UP); g.addColorStop(1, LO); x.fillStyle = g; x.fillRect(0, y0, SW, SH / 2);
    }
  }
  const sides = [rgt, lft], plans = [top, bot];
  // ---- weathering: soft mottling, exhaust soot, leading-edge wear
  for (const P of [...plans, ...sides]) for (let i = 0; i < 260; i++) {
    const a = P === top || P === bot ? -5.6 + rnd() * 11.2 : -8 + rnd() * 15, b = P === top || P === bot ? -8 + rnd() * 15 : -1.6 + rnd() * 4.4;
    P.blob(a, b, 0.25 + rnd() * 1.1, rnd() < 0.5 ? `rgba(70,74,78,${0.035 + rnd() * 0.04})` : `rgba(200,205,210,${0.03 + rnd() * 0.035})`);
  }
  for (const P of plans) for (const sx of [-1, 1]) for (let i = 0; i < 12; i++) P.blob(sx * (0.2 + rnd() * 0.8), 5.6 + rnd() * 1.3, 0.35 + rnd() * 0.4, `rgba(38,36,34,${0.08 + rnd() * 0.06})`);
  for (const P of sides) for (let i = 0; i < 14; i++) P.blob(5.7 + rnd() * 1.1, -0.5 + rnd() * 0.9, 0.3 + rnd() * 0.4, `rgba(38,36,34,${0.08 + rnd() * 0.06})`);
  for (const P of plans) for (const sx of [-1, 1]) {   // slightly darker leading-edge band, darker radome-like pod noses
    P.fill([[sx * 0.9, ZLE(0.9)], [sx * 5.2, ZLE(5.2)], [sx * 5.2, ZLE(5.2) + 0.10], [sx * 0.9, ZLE(0.9) + 0.22]], 'rgba(60,64,68,0.16)');
    P.fill(P.ellipse(sx * POD_X, 3.75, 0.16, 0.5), 'rgba(60,64,68,0.35)');
  }
  // radome: a shade darker, joint ring
  for (const P of plans) P.fill([[-0.7, -8.2], [0.7, -8.2], [0.7, -6.25], [-0.7, -6.25]], 'rgba(70,74,79,0.22)');
  for (const P of sides) P.fill(P.rect(-8.2, -0.8, -6.25, 0.6), 'rgba(70,74,79,0.22)');
  // ---- plan view panel lines
  for (const P of plans) {
    const fw = z => sec(z).w * 0.92;
    for (const z of [-6.25, -5.6, -0.3, 0.9, 2.2, 3.4, 4.6, 5.8]) P.line([[-fw(z), z], [fw(z), z]], { rivet: P === top ? 0.07 : 0.09, w: z === -6.25 ? 1.6 : 1.25 });
    P.line([[-0.24, -1.8], [-0.24, 6.4]], { rivet: 0.08 }); P.line([[0.24, -1.8], [0.24, 6.4]], { rivet: 0.08 });
    for (const sx of [-1, 1]) {
      P.line([[sx * 0.62, -1.6], [sx * 0.66, 6.2]]);
      // wing: spars parallel to the LE, ribs, access panels, slat / flaperon cuts, fuel caps
      for (const f of [0.22, 0.48, 0.70]) P.line(lin(1.0, 5.15, 6).map(x => [sx * x, ZLE(x) + f * CHORD(x)]), { rivet: 0.08 });
      for (const x of [1.9, 2.8, 3.6, 4.4]) P.line([[sx * x, ZLE(x) + 0.12 * CHORD(x)], [sx * x, FLAP_H]], { rivet: 0.08 });
      P.line([[sx * 2.05, ZLE(2.05) + 0.1 * CHORD(2.05)], [sx * 5.15, ZLE(5.15) + 0.1 * CHORD(5.15)]], { w: 1.8, depth: 0.9, col: 0.5 });
      P.line([[sx * 1.15, FLAP_H], [sx * 5.15, FLAP_H]], { w: 1.8, depth: 0.9, col: 0.5 });
      for (const [x0, z0] of [[1.6, 1.2], [2.6, 2.4], [3.2, 3.6], [1.3, 3.4]]) P.line(P.rect(sx * x0, z0, sx * (x0 + 0.45), z0 + 0.35), { close: true, rivet: 0.06 });
      if (P === top) { P.fill(P.ellipse(sx * 2.3, 3.0, 0.06, 0.06, 12), 'rgba(40,44,48,0.35)', 'rgba(0,0,0,0.3)'); }
      // national markings on both wing surfaces (apex towards the tail)
      P.roundel(sx * 3.75, 3.95, 0.5, 1);
    }
  }
  // top: cockpit (dark tub under the glass), airbrake, walkway markings, anti-glare
  top.fill(lin(CAN_Z0, -1.95, 24).map(z => [CANOPY(z)[0] - 0.03, z]).concat(lin(-1.95, CAN_Z0, 24).map(z => [-CANOPY(z)[0] + 0.03, z])), '#1c1e21', '#fff');
  top.line([[-0.42, -1.98], [0.42, -1.98], [0.42, -0.36], [-0.42, -0.36]], { close: true, w: 1.6, depth: 0.9, col: 0.45, rivet: 0.06 });
  for (const sx of [-1, 1]) top.line([[sx * 0.55, -1.7], [sx * 0.75, 1.2]], { w: 1.4, depth: 0.1, col: 0.55 });   // walkway edges
  // bottom: gear doors, semi-conformal missile recesses, access panels
  bot.line(bot.rect(-0.17, -3.6, 0.17, -2.55), { close: true, w: 1.6, depth: 0.9, col: 0.5 });
  for (const sx of [-1, 1]) {
    bot.line(bot.rect(sx * 0.95, 0.55, sx * 1.75, 1.95), { close: true, w: 1.6, depth: 0.9, col: 0.5 });
    for (const [x0, z0, z1] of [[0.62, -1.5, 1.1], [0.50, 2.0, 4.9]]) {
      const pts = bot.rect(sx * (x0 - 0.15), z0, sx * (x0 + 0.15), z1);
      bot.fill(pts, 'rgba(60,64,68,0.20)', 'rgba(0,0,0,0.18)'); bot.line(pts, { close: true, w: 1.5, depth: 0.8, rivet: 0.07 });
    }
    for (const z of [-2.0, -0.4, 1.0, 2.6]) bot.line([[sx * 0.2, z], [sx * 0.85, z]], { rivet: 0.08 });
  }
  bot.line([[0, -3.5], [0, 6.3]], { rivet: 0.08 });
  // ---- side view
  for (const P of sides) {
    const right = P === rgt;
    for (const z of [-6.25, -5.6, -2.1, -0.3, 0.9, 2.2, 3.4, 4.6, 5.8]) P.line([[z, fusBotY(z, 0) - 0.6], [z, Math.min(fusTopY(z, 0.3), z < -2 ? 0.25 : 2)]], { rivet: 0.075, w: z === -6.25 ? 1.6 : 1.25 });
    P.line(lin(-6.2, 6.5, 12).map(z => [z, -0.02]), { rivet: 0.08 });
    P.line([[-3.4, -0.85], [2.2, -0.85]], { rivet: 0.08 });
    P.line(P.rect(-5.5, -0.35, -4.7, 0.05), { close: true, rivet: 0.06 });                 // avionics bay door
    P.line(P.rect(0.3, -0.38, 1.6, -0.05), { close: true, rivet: 0.06 });
    P.line(P.rect(3.6, -0.55, 5.4, -0.08), { close: true, rivet: 0.06 });                  // engine bay doors
    // fin: panel lines, rudder cut, flag, tip fairing joint
    P.line(lin(0.75, 2.55, 6).map(y => [FIN_LE(y) + 0.35, y]));
    P.line([[FIN_TE(RUD_Y0) - RUD_C, RUD_Y0], [FIN_TE(RUD_Y1) - RUD_C, RUD_Y1]], { w: 1.8, depth: 0.9, col: 0.5 });
    for (const y of [1.2, 1.8, 2.35]) P.line([[FIN_LE(y) + 0.1, y], [FIN_TE(y) - 0.05, y]], { rivet: 0.08 });
    P.fill(P.rect(4.55, 1.45, 5.65, 1.68), '#b8222e'); P.fill(P.rect(4.55, 1.68, 5.65, 1.91), '#eeeeea'); P.fill(P.rect(4.55, 1.91, 5.65, 2.14), '#b8222e');
    P.line(P.rect(4.55, 1.45, 5.65, 2.14), { close: true, w: 0.8, depth: 0.25, col: 0.1 });
    // roundel on the intake side (apex down), serial, stencils
    P.roundel(-1.85, -0.86, 0.30, 1);
    P.text('7L-WA', 4.95, 1.18, 0.17, 'rgba(48,52,56,0.85)');
    P.text('WA', -3.05, -1.0, 0.16, 'rgba(48,52,56,0.8)');
    P.fill([[-4.25, 0.12], [-4.05, 0.12], [-4.15, 0.28]].map(([z, y]) => [z, y]), '#c9302c');   // ejection-seat warning triangle
    P.text('RESCUE', -3.6, 0.08, 0.06, 'rgba(225,170,40,0.9)');
    P.fill(P.rect(-3.85, 0.0, -3.35, 0.025), 'rgba(225,170,40,0.9)');
    if (right) { P.fill(P.ellipse(-1.05, -0.30, 0.09, 0.07, 16), '#1a1c1e', 'rgba(0,0,0,0.9)'); P.text('GUN', -1.05, -0.12, 0.05, 'rgba(48,52,56,0.7)'); }   // Mauser BK-27 port (starboard)
    // cockpit side walls above the sill are interior
    P.fill(lin(CAN_Z0, -2.0, 20).map(z => [z, fusTopY(z, CANOPY(z)[0]) + 0.015]).concat([[-2.0, 1.2], [CAN_Z0, 1.2]]), '#1c1e21', '#fff');
  }
  // ---- combine colour + height into RGBA data textures (alpha = height), plus fine paint grain
  const mk = (C, H) => {
    const w = C.width, h = C.height, a = C.getContext('2d').getImageData(0, 0, w, h).data, b = H.getContext('2d').getImageData(0, 0, w, h).data;
    const out = new Uint8Array(w * h * 4);
    for (let i = 0, n = w * h; i < n; i++) {
      const j = i * 4, gr = ((i * 2654435761) >>> 24) / 255 * 4 - 2;
      out[j] = clamp(a[j] + gr, 0, 255); out[j + 1] = clamp(a[j + 1] + gr, 0, 255); out[j + 2] = clamp(a[j + 2] + gr, 0, 255); out[j + 3] = b[j];
    }
    const t = new THREE.DataTexture(out, w, h, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.anisotropy = Math.min(8, ctx.quality?.anisotropy ?? 4); t.flipY = false; t.needsUpdate = true;
    return t;
  };
  return { plan: mk(pc, ph), side: mk(sc, sh) };
}

// skin material: MeshStandardMaterial + projected atlas (colour, roughness, bump)
function skinMaterial(tex) {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.28, roughness: 0.5 });
  m.onBeforeCompile = function (sh, r) {
    sh.uniforms.tPlan = { value: tex.plan }; sh.uniforms.tSide = { value: tex.side }; sh.uniforms.uBump = { value: 0.0016 };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aJet;\nvarying vec3 vJ;\nvarying vec3 vJN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvJ = aJet; vJN = objectNormal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D tPlan, tSide;\nuniform float uBump;\nvarying vec3 vJ;\nvarying vec3 vJN;')
      .replace('#include <map_fragment>', `#include <map_fragment>
  vec3 efN = normalize(vJN);
  vec3 efW = pow(abs(efN), vec3(4.0)); efW /= dot(efW, vec3(1.0));
  vec2 efP = vec2((vJ.x - (${PLAN.x0.toFixed(2)})) / ${PLAN.xw.toFixed(2)}, (vJ.z - (${PLAN.z0.toFixed(2)})) / ${PLAN.zl.toFixed(2)});
  vec4 efCP = textureGrad(tPlan, vec2(efP.x * 0.5 + (efN.y >= 0.0 ? 0.0 : 0.5), efP.y), dFdx(efP) * vec2(0.5, 1.0), dFdy(efP) * vec2(0.5, 1.0));
  float efV = clamp((${SIDE.y1.toFixed(2)} - vJ.y) / ${SIDE.yh.toFixed(2)}, 0.002, 0.998);
  vec2 efS = efN.x >= 0.0 ? vec2((${SIDE.z1.toFixed(2)} - vJ.z) / 16.4, efV * 0.5) : vec2((vJ.z - (${SIDE.z0.toFixed(2)})) / 16.4, 0.5 + efV * 0.5);
  vec2 efG = vec2(1.0 / 16.4, 0.5 / ${SIDE.yh.toFixed(2)});
  vec4 efCS = textureGrad(tSide, efS, vec2(dFdx(vJ.z), dFdx(vJ.y)) * efG, vec2(dFdy(vJ.z), dFdy(vJ.y)) * efG);
  vec4 efC = efCP * (efW.y + 0.5 * efW.z) + efCS * (efW.x + 0.5 * efW.z);
  diffuseColor.rgb *= efC.rgb;
  float efH = efC.a;`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  roughnessFactor = clamp(roughnessFactor + (1.0 - efH) * 0.22 + (0.5 - dot(efC.rgb, vec3(0.333))) * 0.12, 0.05, 1.0);')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  { float hh = -(1.0 - efH) * uBump; vec2 dH = vec2(dFdx(hh), dFdy(hh));
    vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
    vec3 R1 = cross(sy, normal), R2 = cross(normal, sx);
    float det = dot(sx, R1) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 grd = sign(det) * (dH.x * R1 + dH.y * R2);
    normal = normalize(abs(det) * normal - grd); }`);
    THREE.Material.prototype.onBeforeCompile.call(this, sh, r);   // sky.js: aerial perspective + terrain shadow on every material
  };
  m.customProgramCacheKey = () => 'ef-skin-v1';
  m.userData.atmWrapped = true;
  return m;
}

// ------------------------------------------------------------------------------------------------ materials (shared by both LODs)
let MATS = null;
function materials() {
  if (MATS) return MATS;
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.level;
  const S = (c, r, m, o = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m, ...o });
  MATS = {
    skin: skinMaterial(makeAtlases(lvl === 'low' ? 0.5 : 1)),
    dark: S(0x24272b, 0.75, 0.2), bay: S(0x3d4247, 0.7, 0.25), intake: S(0x2c3034, 0.8, 0.1, { side: THREE.DoubleSide }),
    frame: S(0x6f767d, 0.5, 0.35), gear: S(0xb4b9bd, 0.45, 0.3), chrome: S(0xe0e0e0, 0.12, 1.0), tire: S(0x161616, 0.9, 0.0), hub: S(0x8d9196, 0.4, 0.6),
    heat: S(0xffffff, 0.38, 0.85, { vertexColors: true, side: THREE.DoubleSide }), liner: S(0x3a3330, 0.55, 0.7, { side: THREE.DoubleSide }),
    pit: S(0x2b2e32, 0.8, 0.1), seat: S(0x1d1f21, 0.7, 0.2), cushion: S(0x4a4e3b, 0.9, 0.0), suit: S(0x5b634a, 0.9, 0.0), helmet: S(0xc4c7c9, 0.35, 0.1),
    visor: S(0x5a4318, 0.08, 1.0), yellow: S(0xd8b020, 0.6, 0.1), ant: S(0x30343a, 0.6, 0.2),
    mfd: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.05, 0.16, 0.10) }),
    hud: new THREE.MeshStandardMaterial({ color: 0x9fd8b0, transparent: true, opacity: 0.25, roughness: 0.05, metalness: 0.2, depthWrite: false }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0xe9e4d2, roughness: 0.03, metalness: 0, transparent: true, opacity: 0.2, clearcoat: 1, clearcoatRoughness: 0.03,
      specularColor: new THREE.Color(0xffd27a), specularIntensity: 1, envMapIntensity: 1.6, depthWrite: false }),
    face: new THREE.MeshBasicMaterial({ color: 0x331100 }),
    flame: new THREE.MeshBasicMaterial({ color: C_FLAME, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, side: THREE.DoubleSide }),
    core: new THREE.MeshBasicMaterial({ color: C_CORE, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }),
    dia: new THREE.MeshBasicMaterial({ color: C_DIA, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }),
    form: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.45, 0.95, 0.55) }),
    navR: new THREE.MeshBasicMaterial({ color: new THREE.Color(3, 0.15, 0.1) }), navG: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.15, 3, 0.4) }),
    navW: new THREE.MeshBasicMaterial({ color: new THREE.Color(3, 3, 3) }), strobe: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.6, 0.6, 0.6) }),
    land: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.8, 0.8, 0.75) }),
  };
  return MATS;
}

// ------------------------------------------------------------------------------------------------ geometry helpers
function skin(g) { g.setAttribute('aJet', g.attributes.position.clone()); return g; }
function prep(g) { for (const k of Object.keys(g.attributes)) if (k.startsWith('uv')) g.deleteAttribute(k); if (!g.attributes.normal) g.computeVertexNormals(); return g; }
function heatColours(g, zA, zB) {   // nozzle metal: dark steel at the root -> bronze / blued titanium at the exit
  const p = g.attributes.position, col = new Float32Array(p.count * 3), a = new THREE.Color(0x4a4846), b = new THREE.Color(0x8a6a4a), c = new THREE.Color(0x52587a), t = new THREE.Color();
  for (let i = 0; i < p.count; i++) { const k = clamp((p.getZ(i) - zA) / (zB - zA), 0, 1); t.copy(a).lerp(b, sstep(0, 0.6, k)).lerp(c, sstep(0.55, 1, k)); col.set([t.r, t.g, t.b], i * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3)); return g;
}
const cyl = (r0, r1, len, seg, a, b) => {   // cylinder from point a to point b
  const A = new V3(...a), B = new V3(...b), d = B.clone().sub(A), g = new THREE.CylinderGeometry(r1, r0, d.length(), seg);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), d.clone().normalize()));
  g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2); return g;
};
const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const sphere = (r, ws, hs, x, y, z, sx = 1, sy = 1, sz = 1) => new THREE.SphereGeometry(r, ws, hs).scale(sx, sy, sz).translate(x, y, z);
function tyre(R, w, seg) {
  const rh = R * 0.55, e = w * 0.28, pts = [[rh, -w / 2], [R - e, -w / 2], [R - e * 0.3, -w / 2 + e * 0.3], [R, -w / 2 + e], [R, w / 2 - e], [R - e * 0.3, w / 2 - e * 0.3], [R - e, w / 2], [rh, w / 2]];
  return new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)).reverse(), seg).rotateZ(Math.PI / 2);
}

// a hinged part: geometry given in jet space; rotates about the line pA -> pB. deflect(v): +v moves `ref` along `dir`.
function hinged(parent, geo, mat, pA, pB, ref, dir) {
  const A = new V3(...pA), axis = new V3(...pB).sub(A).normalize(), q = new THREE.Quaternion().setFromUnitVectors(new V3(1, 0, 0), axis);
  const outer = new THREE.Group(); outer.position.copy(A); outer.quaternion.copy(q); parent.add(outer);
  const inner = new THREE.Group(); outer.add(inner);
  geo.translate(-A.x, -A.y, -A.z); geo.applyQuaternion(q.clone().invert());
  inner.add(new THREE.Mesh(geo, mat));
  const R = new V3(...ref).sub(A), moved = R.clone().applyAxisAngle(axis, 0.05).sub(R), sign = moved.dot(new V3(...dir)) >= 0 ? 1 : -1;
  return { inner, set(v) { inner.rotation.x = sign * v; } };
}

// ------------------------------------------------------------------------------------------------ the airframe (one LOD level)
function buildLevel(hi, U) {
  const M = materials(), root = new THREE.Group(), B = {};
  const put = (mat, g) => (B[mat] ||= []).push(prep(g));
  const S = g => put('skin', skin(g));
  const NR = hi ? 64 : 22, NC = hi ? 16 : 6;
  const moving = hi;   // the far LOD has static control surfaces (merged)

  // ---- fuselage
  {
    const zs = [...lin(0, 1, hi ? 26 : 8).map(t => NOSE_Z + (-6.3 - NOSE_Z) * (1 - Math.cos(t * Math.PI / 2))),   // dense at the radome tip
      ...lin(-6.3, TAIL_Z, hi ? 96 : 26).slice(1)];
    const rings = zs.map(z => { const k = sec(z); return lin(0, Math.PI * 2, NR).slice(0, NR).map(th => { const [x, y] = fusPt(k, th); return [x, y, z]; }); });
    S(loft(rings, { capStart: true, capEnd: true }));
  }
  // ---- chin intake: outer trunk, rounded lip, dark duct, splitter, boundary-layer diverter
  {
    const nr = hi ? 48 : 16, zs = [MOUTH_TOP, ...lin(-3.5, 4.2, hi ? 34 : 10)];
    const outer = zs.map((z, i) => trunkRing(z, nr, 0, i === 0));
    S(loft(outer, { capEnd: true }));
    const inner0 = trunkRing(MOUTH_TOP, nr, 0.05, true), inner1 = trunkRing(-2.4, nr, 0.08, false).map(p => [p[0], p[1], -2.4]);
    const mid = outer[0].map((p, i) => [(p[0] + inner0[i][0]) / 2, (p[1] + inner0[i][1]) / 2, p[2] - 0.03]);
    S(loft([outer[0], mid, inner0], { orient: false, flip: true }));
    put('intake', loft([inner0, inner1], { orient: false, flip: true, capEnd: true }));
    put('intake', box(0.035, 0.62, 1.3, 0, -0.93, -3.0));
    put('dark', box(0.03, 0.07, 0.45, 0, -0.565, -3.45));
  }
  // ---- canopy glass, frames, cockpit interior
  {
    const zs = lin(CAN_Z0, CAN_Z1, hi ? 34 : 10), nth = hi ? 32 : 10;
    const glass = new THREE.Mesh(loft(zs.map(z => lin(0, Math.PI, nth).map(th => canopyPt(z, th))), { closed: false }), M.glass);
    glass.renderOrder = 3; root.add(glass);
    if (hi) {
      const arch = z => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(lin(0.02, Math.PI - 0.02, 16).map(th => new V3(...canopyPt(z, th, 0.012)))), 24, 0.03, 6);
      put('frame', arch(-4.32)); put('frame', arch(-2.32));
      for (const sx of [-1, 1]) put('frame', new THREE.TubeGeometry(new THREE.CatmullRomCurve3(lin(CAN_Z0 + 0.05, -2.1, 10).map(z => { const p = canopyPt(z, sx > 0 ? 0.12 : Math.PI - 0.12, 0.01); return new V3(...p); })), 24, 0.022, 5));
      for (const sx of [-1, 1]) put('dark', box(0.10, 0.04, 0.03, sx * 0.30, 0.80, -4.30));   // rear-view mirrors on the arch
      // interior: tub floor, side consoles, instrument panel + MFDs, coaming, HUD, stick, throttle
      put('pit', box(0.92, 0.04, 2.5, 0, 0.27, -3.5));
      for (const sx of [-1, 1]) put('pit', box(0.16, 0.12, 1.2, sx * 0.36, 0.36, -3.55));
      put('pit', box(0.78, 0.26, 0.10, 0, 0.42, -4.42).rotateX(0));
      put('pit', box(0.70, 0.07, 0.42, 0, 0.58, -4.55));
      for (const [x, y] of [[-0.22, 0.43], [0, 0.45], [0.22, 0.43]]) put('mfd', new THREE.PlaneGeometry(0.15, 0.13).translate(x, y, -4.365));
      const hud = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.14).rotateX(-0.35).translate(0, 0.70, -4.55), M.hud); hud.renderOrder = 2; root.add(hud);
      put('seat', cyl(0.018, 0.018, 0.3, 6, [0, 0.29, -3.95], [0, 0.52, -3.98]));
      // Martin-Baker Mk16A seat
      put('seat', box(0.50, 0.62, 0.12, 0, 0.58, -3.13));
      put('seat', box(0.40, 0.20, 0.20, 0, 0.88, -3.10));
      put('cushion', box(0.42, 0.08, 0.45, 0, 0.36, -3.38));
      put('yellow', new THREE.TorusGeometry(0.06, 0.012, 5, 10, Math.PI).rotateX(-Math.PI / 2).translate(0, 0.42, -3.62));
      // pilot: torso, legs, arms, helmet with visor and mask
      put('suit', new THREE.CapsuleGeometry(0.16, 0.30, 4, 10).scale(1.15, 1, 0.8).rotateX(-0.18).translate(0, 0.62, -3.32));
      for (const sx of [-1, 1]) {
        put('suit', cyl(0.065, 0.065, 0.5, 8, [sx * 0.11, 0.40, -3.48], [sx * 0.12, 0.42, -3.95]));
        put('suit', cyl(0.05, 0.045, 0.4, 8, [sx * 0.20, 0.76, -3.32], [sx * 0.17, 0.50, -3.62]));
      }
      put('suit', cyl(0.06, 0.06, 0.12, 8, [0, 0.80, -3.36], [0, 0.88, -3.38]));
      put('helmet', sphere(0.135, 16, 12, 0, 0.94, -3.38, 0.95, 1.05, 1.1));
      put('visor', new THREE.SphereGeometry(0.128, 14, 8, -Math.PI * 0.82, Math.PI * 0.64, Math.PI * 0.30, Math.PI * 0.30).scale(0.98, 1.05, 1.12).translate(0, 0.94, -3.40));
      put('dark', sphere(0.05, 8, 6, 0, 0.86, -3.50, 1, 0.9, 1.2));
    } else {
      put('seat', box(0.4, 0.6, 0.3, 0, 0.6, -3.2)); put('helmet', sphere(0.13, 8, 6, 0, 0.94, -3.38));
    }
  }
  // ---- wings (per side): fixed box, slats, flaperons, wing-tip pod; tip vapour points match effects.js
  const wingMap = sx => (sp, z, th) => [sx * sp, YW + th, z];
  const tcW = x => 0.05 - 0.015 * (x - W_ROOT_X) / (W_TIP_X - W_ROOT_X);
  const slats = [[2.05, 3.55], [3.60, 5.15]], flaps = [[1.15, 3.15], [3.22, 5.15]];
  const inR = (x, rs) => rs.some(([a, b]) => x > a && x < b);
  const gapF = (x, d) => d / CHORD(x);
  for (const sx of [-1, 1]) {
    const brk = [W_ROOT_X, 1.15, 2.05, 3.15, 3.22, 3.55, 3.60, 5.15, W_TIP_X];
    for (let i = 0; i < brk.length - 1; i++) {
      const a = brk[i], b = brk[i + 1], m = (a + b) / 2, hasS = inR(m, slats), hasF = inR(m, flaps);
      S(foil({ a, b, ns: Math.max(1, Math.ceil((b - a) / (hi ? 0.22 : 0.9))), le: ZLE, te: () => W_TE, tc: tcW, nc: NC, map: wingMap(sx),
        s0: x => (hasS && moving) ? 0.10 + gapF(x, 0.012) : 0, s1: x => (hasF && moving) ? (FLAP_H - 0.012 - ZLE(x)) / CHORD(x) : 1 }));
    }
    if (moving) {
      for (const [a, b] of slats) {
        const g = skin(foil({ a, b, ns: Math.ceil((b - a) / 0.25), le: ZLE, te: () => W_TE, tc: tcW, nc: 6, map: wingMap(sx), s1: () => 0.10 }));
        const pa = [sx * a, YW - naca(0.1, tcW(a)) * CHORD(a), ZLE(a) + 0.1 * CHORD(a)], pb = [sx * b, YW - naca(0.1, tcW(b)) * CHORD(b), ZLE(b) + 0.1 * CHORD(b)];
        U.slats.push(hinged(root, prep(g), M.skin, pa, pb, [sx * (a + b) / 2, YW, ZLE((a + b) / 2)], [0, -1, 0]));
      }
      for (const [a, b] of flaps) {
        const g = skin(foil({ a, b, ns: Math.ceil((b - a) / 0.3), le: ZLE, te: () => W_TE, tc: tcW, nc: 6, map: wingMap(sx), s0: x => (FLAP_H - ZLE(x)) / CHORD(x) }));
        const h = hinged(root, prep(g), M.skin, [sx * a, YW, FLAP_H], [sx * b, YW, FLAP_H], [sx * (a + b) / 2, YW, W_TE], [0, -1, 0]);
        h.side = sx; h.outer = a > 3; U.flaps.push(h);
      }
    }
    // wing-tip ESM/ECM pod
    S(lathe(smoothProfile([[3.25, 0], [3.40, 0.04], [3.70, 0.075], [4.10, 0.10], [4.50, 0.115], [5.50, 0.115], [5.85, 0.10], [6.05, 0.07], [6.07, 0]], hi ? 28 : 10), hi ? 20 : 8, sx * POD_X, YW));
    // canard (all-moving)
    const cg = skin(foil({ a: 0.55, b: 2.15, ns: hi ? 6 : 2, le: CAN_LE, te: CAN_TE, tc: 0.045, nc: hi ? 10 : 5, map: (sp, z, th) => [sx * sp, CAN_Y + th, z] }));
    if (moving) { const h = hinged(root, prep(cg), M.skin, [sx * 0.55, CAN_Y, CAN_Z], [sx * 2.15, CAN_Y, CAN_Z], [sx * 1.0, CAN_Y, CAN_LE(1.0)], [0, -1, 0]); h.side = sx; U.canards.push(h); }
    else put('skin', cg);
    // pylons: inboard (bombs.js +-2.2), mid, outboard launcher fairing (missiles.js rail at +-4.6 sits inside it)
    for (const [X, y0, y1, le, te, tc] of [[2.2, -0.60, -0.16, -0.05, 1.95, 0.075], [3.4, -0.42, -0.13, 1.85, 3.80, 0.07], [4.6, -0.37, -0.09, 1.30, 4.75, 0.05]]) {
      S(foil({ a: y0, b: y1, ns: 1, le: () => le, te: () => te, tc, nc: hi ? 8 : 4, map: (sp, z, th) => [sx * X + th, sp, z] }));
      if (hi && X < 4) for (const dz of [-0.35, 0.35]) put('dark', box(0.30, 0.04, 0.05, sx * X, y0 + 0.01, (le + te) / 2 + dz));   // sway braces
    }
    // IFR probe fairing (starboard), side air-data probes
    if (sx > 0) { const k = sec(-5.0); S(sphere(1, 14, 8, k.w * 0.86, 0.22, -4.9, 0.075, 0.075, 0.7)); }
    if (hi) for (const [z, y] of [[-6.0, 0.05], [-5.8, -0.18]]) { const k = sec(z), x = k.w * 0.93; put('chrome', cyl(0.012, 0.006, 0.3, 6, [sx * x, y, z], [sx * (x + 0.02), y, z - 0.32])); }
  }
  // ---- fin with rudder, tip fairing, dorsal intake; drag-chute housing
  {
    const finMap = (sp, z, th) => [th, sp, z];
    const parts = moving ? [[0.38, RUD_Y0, false], [RUD_Y0, RUD_Y1, true], [RUD_Y1, FIN_TIP, false]] : [[0.38, FIN_TIP, false]];
    for (const [a, b, cut] of parts) S(foil({ a, b, ns: Math.max(1, Math.ceil((b - a) / (hi ? 0.25 : 1))), le: FIN_LE, te: FIN_TE, tc: 0.055, nc: NC, map: finMap,
      s1: y => cut ? (FIN_TE(y) - RUD_C - 0.012 - FIN_LE(y)) / (FIN_TE(y) - FIN_LE(y)) : 1 }));
    if (moving) {
      const g = skin(foil({ a: RUD_Y0, b: RUD_Y1, ns: 4, le: FIN_LE, te: FIN_TE, tc: 0.055, nc: 6, map: finMap, s0: y => (FIN_TE(y) - RUD_C - FIN_LE(y)) / (FIN_TE(y) - FIN_LE(y)) }));
      U.rudder.push(hinged(root, prep(g), M.skin, [0, RUD_Y0, FIN_TE(RUD_Y0) - RUD_C], [0, RUD_Y1, FIN_TE(RUD_Y1) - RUD_C], [0, 1.5, FIN_TE(1.5)], [1, 0, 0]));
    }
    S(lathe(smoothProfile([[4.78, 0], [4.95, 0.045], [5.30, 0.072], [6.30, 0.08], [6.45, 0.07], [6.47, 0]], hi ? 20 : 8), hi ? 14 : 6, 0, FIN_TIP + 0.01));
    S(sphere(1, 12, 8, 0, 0.60, 2.15, 0.11, 0.11, 0.42)); put('dark', sphere(1, 10, 6, 0, 0.64, 1.86, 0.075, 0.05, 0.03));   // fin-root heat-exchanger intake
    S(lathe(smoothProfile([[5.9, 0.16], [6.5, 0.17], [7.05, 0.15], [7.22, 0.13]], hi ? 8 : 3), hi ? 16 : 8, 0, 0.30)); put('dark', new THREE.CircleGeometry(0.13, 16).translate(0, 0.30, 7.225));
    // blade antennas
    put('ant', box(0.02, 0.16, 0.30, 0, 0.73, 0.35).rotateX(0)); put('ant', box(0.02, 0.14, 0.26, 0, -1.25, 0.9)); put('ant', box(0.02, 0.10, 0.2, 0, 0.66, -5.3));
  }
  // ---- airbrake (dorsal, hinged at the front, opens upwards)
  if (moving) {
    const zs = lin(-1.98, -0.36, 8), xs = lin(-0.42, 0.42, 10);
    const top = zs.map(z => xs.map(x => [x, fusTopY(z, x) + 0.012, z])), botR = zs.map(z => xs.map(x => [x, fusTopY(z, x) - 0.01, z]));
    const g = skin(mergeGeometries([loft(top, { closed: false, orient: false, flip: true }), loft(botR, { closed: false, orient: false })]));
    U.airbrake.push(hinged(root, prep(g), M.skin, [-0.42, fusTopY(-1.98, 0), -1.98], [0.42, fusTopY(-1.98, 0), -1.98], [0, 0.6, -0.4], [0, 1, 0]));
    put('bay', loft(zs.map(z => xs.map(x => [x * 0.95, fusTopY(z, x) - 0.012, z])), { closed: false, orient: false, flip: true }));
  }
  // ---- EJ200 nozzles: boat-tail ring, petals (morph: dry closed -> afterburner open), liner, glowing face
  for (const sx of [-1, 1]) {
    const cx = sx * NOZ_X, R0 = 0.50, z0 = 6.58, z1 = NOZ_EXIT;
    put('heat', heatColours(cyl(0.50, 0.52, 0.2, hi ? 24 : 10, [cx, NOZ_Y, 6.45], [cx, NOZ_Y, 6.66]).rotateY(0), 6.4, 7.3));
    if (hi) {
      const N = 16, nu = 3, nv = 4, posC = [], posO = [], idx = [];
      const ptAt = (k, u, v, rx) => { const a = (k + 0.04 + 0.92 * u) / N * Math.PI * 2, r = R0 + (rx - R0) * v ** 1.1 + 0.012 * Math.sin(u * Math.PI); return [cx + Math.cos(a) * r, NOZ_Y + Math.sin(a) * r, z0 + (z1 - z0) * v]; };
      for (let k = 0; k < N; k++) {
        const base = posC.length / 3;
        for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) { posC.push(...ptAt(k, i / nu, j / nv, 0.40)); posO.push(...ptAt(k, i / nu, j / nv, 0.475)); }
        for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = base + j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1; idx.push(a, c, b, b, c, d); }
      }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(posC, 3)); g.setIndex(idx); g.computeVertexNormals();
      const go = new THREE.BufferGeometry(); go.setAttribute('position', new THREE.Float32BufferAttribute(posO, 3)); go.setIndex(idx); go.computeVertexNormals();
      g.morphAttributes.position = [go.attributes.position]; g.morphAttributes.normal = [go.attributes.normal];
      heatColours(g, z0, z1);
      const pm = new THREE.Mesh(g, M.heat); root.add(pm); U.petals.push(pm);
      put('liner', cyl(0.41, 0.40, 0.6, 20, [cx, NOZ_Y, 6.35], [cx, NOZ_Y, 6.95]).rotateY(0));
      put('dark', new THREE.TorusGeometry(0.24, 0.025, 6, 20).translate(cx, NOZ_Y, 6.70));
    } else put('heat', heatColours(cyl(0.5, 0.44, 0.7, 10, [cx, NOZ_Y, 6.6], [cx, NOZ_Y, 7.3]), 6.4, 8.4));
    const face = new THREE.Mesh(new THREE.CircleGeometry(0.40, hi ? 20 : 10).translate(0, 0, 0), M.face); face.position.set(cx, NOZ_Y, 6.68); root.add(face); U.faces.push(face);
  }
  // ---- landing gear (nose: forward-retracting; mains: inward into the fuselage) + doors and bays
  {
    const seg = hi ? 28 : 10;
    // nose leg
    const np = new THREE.Group(); np.position.copy(NG); root.add(np);
    const L = NG.y + 2.5 - NW_R;   // pivot -> axle (wheel bottom at y = -2.5)
    const nl = [];
    nl.push([M.gear, cyl(0.065, 0.065, 0.55, hi ? 12 : 6, [0, 0, 0], [0, -0.55, 0])]);
    nl.push([M.chrome, cyl(0.042, 0.042, 0.4, hi ? 10 : 5, [0, -0.5, 0], [0, -L + 0.08, 0])]);
    if (hi) {
      nl.push([M.gear, box(0.05, 0.10, 0.22, 0.10, -L + 0.06, 0.02)], [M.gear, box(0.05, 0.10, 0.22, -0.10, -L + 0.06, 0.02)]);
      nl.push([M.gear, box(0.03, 0.22, 0.04, 0, -0.62, 0.08).rotateX(0.4)], [M.gear, cyl(0.03, 0.03, 0.6, 6, [0, -0.25, 0.05], [0, -0.05, 0.62])]);
      nl.push([M.land, new THREE.CircleGeometry(0.045, 12).rotateY(Math.PI).translate(0.06, -0.42, -0.075)], [M.land, new THREE.CircleGeometry(0.045, 12).rotateY(Math.PI).translate(-0.06, -0.42, -0.075)]);
      nl.push([M.dark, box(0.22, 0.10, 0.06, 0, -0.42, -0.05)]);
    }
    for (const [m, g] of nl) np.add(new THREE.Mesh(prep(g), m));
    const nw = new THREE.Group(); nw.position.set(0, -L, 0.02); np.add(nw);
    nw.add(new THREE.Mesh(tyre(NW_R, 0.17, seg), M.tire), new THREE.Mesh(cyl(0.16, 0.16, 0.18, 12, [-0.09, 0, 0], [0.09, 0, 0]), M.hub));
    U.gears.push({ piv: np, axis: 'x', up: Math.PI / 2 }); U.wheels.push({ w: nw, r: NW_R });
    // nose doors (hinged along the bay edges, open downwards) + bay
    for (const sx of [-1, 1]) {
      const g = prep(skin(box(0.012, 0.36, 1.0, sx * 0.17, -1.27 - 0.18, -3.07))).translate(-sx * 0.17, 1.27, 3.07);
      const d = new THREE.Group(); d.position.set(sx * 0.17, -1.27, -3.07); root.add(d); d.add(new THREE.Mesh(g, M.skin));
      U.doors.push({ g: d, axis: 'z', open: sx * 0.12, shut: -sx * Math.PI / 2 });
    }
    const nb = new THREE.Mesh(box(0.33, 0.01, 1.04, 0, -1.30, -3.07), M.bay); root.add(nb); U.bays.push(nb);
    // main legs
    for (const sx of [-1, 1]) {
      const p = new THREE.Group(); p.position.set(sx * MG_X, MG_Y, MG_Z); root.add(p);
      const Lm = MG_Y + 2.5 - MW_R, ml = [];
      ml.push([M.gear, cyl(0.085, 0.085, 1.0, hi ? 14 : 6, [0, 0, 0], [0, -1.0, 0])]);
      ml.push([M.chrome, cyl(0.058, 0.058, 0.8, hi ? 12 : 5, [0, -0.95, 0], [0, -Lm, 0])]);
      ml.push([M.gear, box(0.10, 0.10, 0.30, sx * 0.08, -Lm, 0)]);
      if (hi) {
        ml.push([M.gear, cyl(0.035, 0.035, 0.9, 6, [0, -0.85, 0], [-sx * 0.55, -0.15, 0.1])]);
        ml.push([M.gear, box(0.03, 0.25, 0.05, 0, -1.35, 0.1).rotateX(0)]);
        ml.push([M.skin, skin(box(0.014, 1.05, 0.62, sx * 0.16, -0.62, 0.02))]);
      }
      for (const [m, g] of ml) p.add(new THREE.Mesh(prep(g), m));
      const w = new THREE.Group(); w.position.set(sx * 0.16, -Lm, 0); p.add(w);
      w.add(new THREE.Mesh(tyre(MW_R, 0.24, seg), M.tire), new THREE.Mesh(cyl(0.2, 0.2, 0.25, 14, [-0.125, 0, 0], [0.125, 0, 0]), M.hub));
      if (hi) w.add(new THREE.Mesh(cyl(0.07, 0.07, 0.27, 8, [-0.135, 0, 0], [0.135, 0, 0]), M.chrome));
      U.gears.push({ piv: p, axis: 'z', up: -sx * Math.PI / 2 }); U.wheels.push({ w, r: MW_R });
      // bay under the wing root + inner door hinged at the trunk corner
      const yb = YW - naca(0.3, tcW(1.35)) * CHORD(1.35) - 0.012;
      const bay = new THREE.Mesh(box(0.78, 0.01, 1.38, sx * 1.35, yb, 1.25), M.bay); root.add(bay); U.bays.push(bay);
      const dg = box(0.70, 0.012, 1.3, sx * 0.35, 0, 0), d = new THREE.Group(); d.position.set(sx * 0.95, yb, 1.25); root.add(d);
      d.add(new THREE.Mesh(prep(skin(dg.clone().translate(sx * 0.95, yb, 1.25)).translate(-sx * 0.95, -yb, -1.25)), M.skin));
      U.doors.push({ g: d, axis: 'z', open: -sx * 1.45, shut: 0 });
    }
  }
  // ---- lights: nav (red left / green right / white tail), strobes, formation strips
  {
    const L = (mat, g) => { const m = new THREE.Mesh(g, mat); root.add(m); return m; };
    L(M.navR, sphere(0.04, 8, 6, -POD_X - 0.10, YW, 4.55)); L(M.navG, sphere(0.04, 8, 6, POD_X + 0.10, YW, 4.55));
    L(M.navW, sphere(0.035, 8, 6, 0, FIN_TIP + 0.01, 6.47));
    for (const sx of [-1, 1]) U.strobes.push(L(M.strobe, sphere(0.035, 8, 6, sx * POD_X, YW, 6.07)));
    if (hi) for (const sx of [-1, 1]) {
      const z = -5.25, k = sec(z); L(M.form, box(0.01, 0.05, 0.55, sx * (k.w + 0.004), k.cy, z));
      L(M.form, box(0.01, 0.05, 0.6, sx * (sec(5.2).w + 0.0), -0.06, 5.2));
      L(M.form, box(0.012, 0.6, 0.05, sx * 0.045, 1.9, FIN_LE(1.9) + 0.5));
      L(M.form, box(0.01, 0.04, 0.5, sx * (POD_X + 0.112), YW, 5.0));
    }
  }
  // ---- merge static buckets
  let tris = 0;
  for (const [k, geos] of Object.entries(B)) {
    let gs = geos;
    const names = Object.keys(gs[0].attributes).sort().join();
    gs = gs.map(g => { if (Object.keys(g.attributes).sort().join() !== names) throw new Error(`eurofighter: attribute mismatch in ${k}`); return g; });
    if (gs.some(g => !g.index)) gs = gs.map(g => g.index ? g.toNonIndexed() : g);
    const mesh = new THREE.Mesh(mergeGeometries(gs), M[k]); root.add(mesh);
  }
  root.traverse(o => { if (o.isMesh) { const g = o.geometry; tris += (g.index ? g.index.count : g.attributes.position.count) / 3; o.castShadow = o.material !== M.glass; o.receiveShadow = true; } });
  return { root, tris: Math.round(tris) };
}

// ------------------------------------------------------------------------------------------------ public API
function radial() {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.25, 'rgba(255,255,255,0.45)'); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
export function buildJet() {
  const M = materials(), g = new THREE.Group();
  const mk = () => ({ slats: [], flaps: [], canards: [], rudder: [], airbrake: [], gears: [], wheels: [], doors: [], bays: [], petals: [], faces: [], strobes: [] });
  const UH = mk(), UL = mk();
  const H = buildLevel(true, UH), Lo = buildLevel(false, UL);
  const lod = new THREE.LOD(); lod.addLevel(H.root, 0); lod.addLevel(Lo.root, 300); g.add(lod);
  // afterburner plumes (shared by both LODs)
  const flameGeo = new THREE.ConeGeometry(0.42, 5, 16, 1, true).translate(0, 2.5, 0).rotateX(Math.PI / 2);
  const coreGeo = new THREE.ConeGeometry(0.28, 2.6, 14, 1, true).translate(0, 1.3, 0).rotateX(Math.PI / 2);
  const diaGeo = new THREE.SphereGeometry(0.2, 10, 6).scale(1, 1, 1.7);
  const flames = [];
  for (const sx of [-1, 1]) {
    const fg = new THREE.Group(); fg.position.set(sx * NOZ_X, NOZ_Y, NOZ_EXIT + 0.08); g.add(fg);
    const flame = new THREE.Mesh(flameGeo, M.flame), core = new THREE.Mesh(coreGeo, M.core); fg.add(flame, core);
    const dias = [0, 1, 2, 3].map(k => { const d = new THREE.Mesh(diaGeo, M.dia); d.position.z = 0.95 + k * 1.05; d.userData.k = 1 - k * 0.14; fg.add(d); return d; });
    flames.push({ fg, flame, core, dias, phase: sx * 1.7 });
  }
  // light halos (bloom), shared
  const tex = radial(), halo = (col, x, y, z, s) => { const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color: col, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true })); sp.position.set(x, y, z); sp.scale.setScalar(s); g.add(sp); return sp; };
  const navHalos = [halo(new THREE.Color(2.2, 0.1, 0.05), -POD_X - 0.12, YW, 4.55, 0.45), halo(new THREE.Color(0.1, 2.2, 0.3), POD_X + 0.12, YW, 4.55, 0.45), halo(new THREE.Color(1.8, 1.8, 1.8), 0, FIN_TIP + 0.01, 6.52, 0.4)];
  const strobeHalos = [-1, 1].map(sx => halo(new THREE.Color(1, 1, 1), sx * POD_X, YW, 6.12, 1.2)).concat([halo(new THREE.Color(1, 0.15, 0.1), 0, -1.3, 2.6, 0.9)]);
  for (const f of flames) f.fg.traverse(o => { o.castShadow = o.receiveShadow = false; });
  g.userData = { lod, hi: UH, lo: UL, flames, navHalos, strobeHalos, t: 0, noz: 0.6, spin: 0, tris: { high: H.tris, low: Lo.tris },
    nozzleFaces: [...UH.faces, ...UL.faces] };
  return g;
}

// ------------------------------------------------------------------------------------------------ animation
const _col = new THREE.Color(), _cold = new THREE.Color(0x331100), _hot = new THREE.Color(0xff7a20);
const _v = new V3(), _w = new V3();
function orbitCam(jet) {
  const Q = new URLSearchParams(location.search);   // re-read each frame (debug only), so a test can move the camera
  const cam = ctx.camera, d = +(Q.get('jcd') || 22), el = +(Q.get('jce') || 12) * DEG;
  const az = Q.get('jaz') != null ? +Q.get('jaz') * DEG : performance.now() / 1000 * 0.3;
  _v.set(Math.sin(az) * Math.cos(el) * d, Math.sin(el) * d, -Math.cos(az) * Math.cos(el) * d).applyQuaternion(jet.quaternion).add(jet.position);
  cam.position.copy(_v); cam.up.set(0, 1, 0).applyQuaternion(jet.quaternion);
  _w.set(0, +(Q.get('jcy') || 0), 0).applyQuaternion(jet.quaternion).add(jet.position); cam.lookAt(_w); cam.updateMatrixWorld();
}
export function animateJet(jet, plane, dt) {
  const u = jet.userData; u.t += dt;
  if (URLQ.get('jetcam') && ctx.render && ctx.render !== u.camWrap) { const r = ctx.render; u.camWrap = () => { if (jet.visible) orbitCam(jet); r(); }; ctx.render = u.camWrap; }
  const eng = plane.engine ?? (plane.throttle > 0.9 ? 1 + (plane.throttle - 0.9) * 5 : plane.throttle);
  const ab = clamp((eng - 1.02) / 0.48, 0, 1), dry = Math.min(1, eng);
  const gain = k => 1 + (k - 1) * ab;
  // nozzles: wide open at idle, closed at military power, opening again with reheat
  const nozT = ab > 0 ? 0.25 + 0.75 * ab : 0.7 * (1 - sstep(0.1, 0.9, eng));
  u.noz += (nozT - u.noz) * Math.min(1, dt * 2.5);
  for (const p of u.hi.petals) p.morphTargetInfluences[0] = u.noz;
  for (const f of u.flames) {
    const flick = 1 + 0.12 * Math.sin(u.t * 47 + f.phase) + 0.08 * Math.sin(u.t * 83 + f.phase * 2);
    const len = ab > 0 ? (0.55 + 0.6 * ab) * flick : 0.12 + dry * 0.18;
    const wr = 0.95 + 0.17 * u.noz; f.fg.scale.set(wr, wr, 1);
    f.flame.scale.set(1, 1, len); f.core.scale.set(1, 1, ab > 0 ? (0.7 + 0.5 * ab) * flick : 0.3 + dry * 0.3);
    f.flame.material.opacity = ab > 0 ? 0.55 + 0.3 * ab : 0.12 + 0.18 * dry;
    f.flame.material.color.copy(C_FLAME).multiplyScalar(gain(K_FLAME));
    f.core.material.color.copy(C_CORE).multiplyScalar(gain(K_CORE));
    f.flame.visible = f.core.visible = eng > 0.06;
    for (const d of f.dias) { d.visible = ab > 0.15; d.scale.setScalar((0.6 + 0.5 * ab * flick) * d.userData.k); d.material.color.copy(C_DIA).multiplyScalar(gain(K_DIA)); }
  }
  _col.copy(_cold).lerp(_hot, Math.min(1, dry * 0.5 + ab * 0.5)).multiplyScalar(gain(K_FACE));
  for (const n of u.nozzleFaces) n.material.color.copy(_col);
  // control surfaces (ctl = lagged stick: pitch + = nose up, roll + = right, yaw + = nose right)
  const c = plane.ctl || { pitch: 0, roll: 0, yaw: 0 }, gp = plane.gearPos ?? (plane.gear ? 1 : 0), U = u.hi;
  for (const cn of U.canards) cn.set(clamp(-c.pitch * 0.3 + cn.side * c.roll * 0.08, -0.45, 0.45));
  for (const f of U.flaps) f.set(clamp(-c.pitch * 0.25 * (f.outer ? 0.7 : 1) - f.side * c.roll * 0.35 + gp * (f.outer ? 0.05 : 0.18), -0.5, 0.5));
  const slat = Math.min(0.35, sstep(7, 17, plane.aoa || 0) * 0.3 + gp * 0.12);
  for (const s of U.slats) s.set(slat);
  for (const r of U.rudder) r.set(clamp(c.yaw * 0.4, -0.5, 0.5));
  for (const a of U.airbrake) a.set((plane.airbrake || 0) * 0.95);
  // gear: doors open first, then the legs swing down; wheels roll on the ground
  const leg = clamp((gp - 0.15) / 0.85, 0, 1), door = sstep(0, 0.2, gp);
  if (plane.onGround) u.spin += (plane.gSpeed ?? plane.speed ?? 0) * dt;
  for (const L of [u.hi, u.lo]) {
    for (const gr of L.gears) { gr.piv.rotation[gr.axis] = gr.up * (1 - leg); gr.piv.visible = gp > 0.02; }
    for (const w of L.wheels) w.w.rotation.x = -u.spin / w.r;
    for (const d of L.doors) { d.g.rotation[d.axis] = d.shut + (d.open - d.shut) * door; d.g.visible = gp > 0.02; }
    for (const b of L.bays) b.visible = gp > 0.02;
  }
  // anti-collision strobes (double flash) and nav halos
  const ph = u.t % 1.3, on = ph < 0.05 || (ph > 0.16 && ph < 0.21);
  u.strobeHalos[0].visible = u.strobeHalos[1].visible = on;
  u.strobeHalos[2].visible = (u.t % 1.0) < 0.12;   // red beacon on the belly
  for (const L of [u.hi, u.lo]) for (const s of L.strobes) s.material.color.setScalar(on ? 6 : 0.6);
}
