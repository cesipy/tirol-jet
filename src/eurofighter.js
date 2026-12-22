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
import { save } from './save.js';
import { UNLOCKS, unlockText } from './progress.js';
import { L } from './i18n.js';
import { makePlume } from './plume.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const V3 = THREE.Vector3, DEG = Math.PI / 180;
const URLQ = new URLSearchParams(location.search);
const uGlass = { value: 2.6 };   // strength of the canopy reflections (x2.6: inner + outer surface and the coating); the hangar's lamps are much closer
const NEW = URLQ.get('jetfx') !== '0';       // ?jetfx=0: the old paint, glass, light halos and flame cones (A-B)
const BATCH = URLQ.get('jetbatch') !== '0';   // ?jetbatch=0: the unbatched scene graph (debug / A-B)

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

// ------------------------------------------------------------------------------------------------ liveries (J1)
// Data-driven paint schemes, all procedural (no downloads). Each one is rendered into the two projected atlases by
// makeAtlases(): a per-pixel base pattern in jet coordinates (two-tone, splinter / blotch / digital camo, gradients, streaks,
// display panels, gold tiles), then the shared weathering, panel lines, rivets, roundels, fin marking and stencils on top.
// `roundel` {disc, tri, ring?} (null = none), `fin` flag | lowvis | eagle | none, `mat` = skin material params.
// setLivery(id | {a, b, pattern}) swaps the atlas textures (no shader recompile unless clearcoat switches on/off), persists the
// choice (save profile livery.id, custom colours livery.custom; migrated from 'tiroljet_livery' / 'tiroljet_livery_custom');
// locked ones (lock = unlock condition text, rule in progress.js UNLOCKS) need ctx.unlockLivery(id) (save unlocks.liveries).
const RW = { disc: '#b8222e', tri: '#eeeeea' };   // Austrian roundel, full colour
export const LIVERIES = [
  { id: 'bundesheer', name: 'Bundesheer', sub: L('Air Force grey, like 7L-WA at Zeltweg', 'Luftstreitkräfte-Grau, wie 7L-WA in Zeltweg'), top: '#7b8289', bot: '#a0a6ab', pattern: 'none',
    roundel: RW, fin: 'flag', serial: 'rgba(48,52,56,0.85)', weather: 1, mat: NEW ? { metalness: 0.12, roughness: 0.42 } : { metalness: 0.28, roughness: 0.5 } },
  { id: 'adler', name: 'Tiroler Adler', sub: L('Red-white-red with the Tyrolean eagle on the fin', 'Rot-Weiß-Rot mit dem Tiroler Adler am Leitwerk'), top: '#eceeee', bot: '#f3f4f3', pattern: 'adler', colors: ['#c8102e'],
    roundel: RW, fin: 'eagle', serial: 'rgba(40,42,46,0.85)', weather: 0.45, mat: { metalness: 0.1, roughness: 0.32, clearcoat: 0.6, clearcoatRoughness: 0.15 } },
  { id: 'nacht', name: L('Night shift', 'Nachtschicht'), sub: L('Night camo, low-vis roundels', 'Nachttarn, Low-Vis-Kokarden'), top: '#24282d', bot: '#2e3339', pattern: 'splinter', colors: ['#1a1d21', '#30353c'], seed: 11,
    roundel: { disc: '#3d434a', tri: '#565d65' }, fin: 'none', serial: 'rgba(92,98,106,0.85)', weather: 0.6, mat: { metalness: 0.2, roughness: 0.62 } },
  { id: 'schnee', name: L('Snow camo', 'Schneetarn'), sub: L('Alpine splinter camo, white and ice grey', 'Alpiner Splittertarn, Weiß und Eisgrau'), top: '#e2e8eb', bot: '#f1f4f5', pattern: 'splinter', colors: ['#aab8c3', '#c8d1d8', '#8d99a4'], seed: 5,
    roundel: { disc: '#97a3ad', tri: '#d6dde2' }, fin: 'lowvis', serial: 'rgba(110,118,126,0.85)', weather: 0.5, mat: { metalness: 0.12, roughness: 0.55 } },
  { id: 'gluehen', name: L('Alpenglow', 'Alpenglühen'), sub: L('Sunset glow over the Nordkette', 'Abendrot über der Nordkette'), top: '#e8706b', bot: '#f4e9d8', pattern: 'gradient', colors: ['#e8706b', '#f6b17a', '#b56f9a', '#5d4a8c'],
    roundel: RW, fin: 'flag', serial: 'rgba(255,240,226,0.92)', weather: 0.35, mat: { metalness: 0.25, roughness: 0.34, clearcoat: 0.8, clearcoatRoughness: 0.1 } },
  { id: 'retro', name: 'Retro 60s', sub: L('Bare metal, dayglo, red nose', 'Blankes Metall, Tagesleuchtfarbe, rote Nase'), top: '#c4c9ce', bot: '#cdd1d4', pattern: 'retro', colors: ['#ff5a1f', '#c8102e', '#141618'],
    roundel: RW, fin: 'flag', serial: 'rgba(30,32,36,0.9)', weather: 0.3, mat: { metalness: 0.88, roughness: 0.3, clearcoat: 0.3, clearcoatRoughness: 0.2 } },
  { id: 'foehn', name: 'Föhn', sub: L('Föhn window: sky blue with wind streaks', 'Föhnfenster: Himmelblau mit Windfahnen'), top: '#4f7fae', bot: '#bcd0e0', pattern: 'streaks', colors: ['#eef3f6', '#f3c9a0'], seed: 3,
    roundel: RW, fin: 'flag', serial: 'rgba(240,245,250,0.9)', weather: 0.4, mat: { metalness: 0.2, roughness: 0.4, clearcoat: 0.5, clearcoatRoughness: 0.15 } },
  { id: 'gletscher', name: L('Glacier', 'Gletscher'), sub: L('Digital camo in glacier-ice blue', 'Digitaltarn in Gletschereis-Blau'), top: '#bcd8e6', bot: '#e2eff5', pattern: 'digital', colors: ['#dcedf5', '#9cc4da', '#5f93b3', '#2f5f80'], seed: 9,
    roundel: { disc: '#4d7a96', tri: '#c9e0ec' }, fin: 'lowvis', serial: 'rgba(40,80,108,0.85)', weather: 0.4, mat: { metalness: 0.15, roughness: 0.5 } },
  { id: 'poster', name: L('Alpine poster', 'Alpen-Poster'), sub: L('Night blue, cream, brass: the colours of the poster', 'Nachtblau, Creme, Messing: die Farben des Plakats'), top: '#14213a', bot: '#e6dcc4', pattern: 'poster', colors: ['#c8102e', '#c9a45c'],
    roundel: { disc: '#c8102e', tri: '#e6dcc4', ring: '#c9a45c' }, fin: 'flag', serial: 'rgba(201,164,92,0.95)', weather: 0.35, mat: { metalness: 0.2, roughness: 0.38, clearcoat: 0.7, clearcoatRoughness: 0.12 } },
  { id: 'gold', name: 'Goldenes Dachl', sub: L('2,657 fire-gilded shingles', '2.657 feuervergoldete Schindeln'), top: '#d8a93b', bot: '#c99a34', pattern: 'gold', colors: [],
    roundel: { disc: '#141414', tri: null }, fin: 'none', serial: 'rgba(20,20,20,0.9)', weather: 0.15, mat: { metalness: 1, roughness: 0.25, clearcoat: 0.4, clearcoatRoughness: 0.1 } },
  { id: 'custom', name: L('Custom', 'Eigenbau'), sub: L('Two colours and a pattern of your choice', 'Zwei Farben und ein Muster nach Wahl'), custom: true, a: '#2f5d50', b: '#d9c9a0', pattern: 'splinter',
    roundel: RW, fin: 'flag', serial: 'rgba(30,32,36,0.85)', weather: 0.6, mat: { metalness: 0.25, roughness: 0.45, clearcoat: 0.3, clearcoatRoughness: 0.2 } },
];
for (const L of LIVERIES) if (UNLOCKS[L.id]) L.lock = unlockText(L.id);   // progress.js rules (rank / race medal), unlocked by logbook.js
export const CUSTOM_PATTERNS = [['none', L('Two-tone', 'Zweifarbig')], ['splinter', L('Splinter', 'Splitter')], ['blotch', L('Blotches', 'Flecken')], ['digital', 'Digital'], ['streaks', L('Streaks', 'Streifen')], ['gradient', L('Gradient', 'Verlauf')]];
const unlockSet = () => new Set(save.get('unlocks.liveries', []));
export const liveryUnlocked = id => { const L = LIVERIES.find(l => l.id === id); return !!L && (!L.lock || unlockSet().has(id)); };
export function unlockLivery(id) {
  if (!LIVERIES.some(l => l.id === id)) return false;
  const s = unlockSet(); if (s.has(id)) return true;
  s.add(id); save.set('unlocks.liveries', [...s]);
  ctx.onLiveryUnlock?.forEach?.(f => f(id));
  return true;
}
// liveries that were free before the rank rules (progress.js UNLOCKS) stay unlocked for a player who had picked one
{ const id = save.get('livery.id'); if (id && id !== 'gold' && UNLOCKS[id] && !save.get('meta.liveryKept')) { save.set('meta.liveryKept', true); unlockLivery(id); } }
// the custom livery as a full definition: colour a = base, b = accent / pattern colour
function customDef(c = {}) {
  const base = LIVERIES.find(l => l.id === 'custom');
  const a = /^#[0-9a-f]{6}$/i.test(c.a || '') ? c.a : base.a, b = /^#[0-9a-f]{6}$/i.test(c.b || '') ? c.b : base.b;
  const pattern = CUSTOM_PATTERNS.some(p => p[0] === c.pattern) ? c.pattern : base.pattern;
  const mixHex = (x, y, t) => '#' + [1, 3, 5].map(i => Math.round(parseInt(x.substr(i, 2), 16) * (1 - t) + parseInt(y.substr(i, 2), 16) * t).toString(16).padStart(2, '0')).join('');
  const lum = h => [1, 3, 5].reduce((s, i, k) => s + parseInt(h.substr(i, 2), 16) * [0.3, 0.59, 0.11][k], 0) / 255;
  const d = { ...base, a, b, pattern, top: a, seed: 4 };
  if (pattern === 'none') { d.bot = b; }
  else if (pattern === 'gradient') { d.colors = [a, mixHex(a, b, 0.5), b]; d.bot = mixHex(b, '#ffffff', 0.45); }
  else if (pattern === 'streaks') { d.colors = [b, mixHex(b, '#ffffff', 0.4)]; d.bot = mixHex(a, '#ffffff', 0.4); }
  else { d.colors = [b, mixHex(a, b, 0.5)]; d.bot = mixHex(a, '#ffffff', 0.35); d.belly = pattern === 'digital'; }
  d.serial = lum(a) > 0.55 ? 'rgba(30,32,36,0.85)' : 'rgba(240,240,236,0.88)';
  return d;
}
export function resolveLivery(arg) {
  if (arg && typeof arg === 'object') return customDef(arg);
  if (arg === 'custom') { const c = save.get('livery.custom', {}); return customDef(c && typeof c === 'object' ? c : {}); }
  return LIVERIES.find(l => l.id === arg) || null;
}
function savedLivery() {   // ?livery=id overrides (tests / screenshots; not persisted)
  const id = URLQ.get('livery') || save.get('livery.id');
  return (id && liveryUnlocked(id) && resolveLivery(id)) || LIVERIES[0];
}

// ---- per-pixel base pattern (sRGB 0..255), evaluated in jet coordinates. plan = top/bottom tile (Y fixed), else side (X fixed).
const hexRGB = h => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16));
const hash3 = (x, y, z) => { let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
function noise3(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), fx = x - xi, fy = y - yi, fz = z - zi;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy), w = fz * fz * (3 - 2 * fz);
  const L = (a, b, t) => a + (b - a) * t;
  return L(L(L(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), L(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v),
    L(L(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), L(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v), w);
}
const fbm3 = (x, y, z) => noise3(x, y, z) * 0.58 + noise3(x * 2.03 + 5.1, y * 2.03 + 1.7, z * 2.03 + 3.3) * 0.29 + noise3(x * 4.1 + 9.2, y * 4.1 + 7.4, z * 4.1 + 2.6) * 0.13;
function makeShader(L) {
  const top = hexRGB(L.top), bot = hexRGB(L.bot), cols = (L.colors || []).map(hexRGB), pat = L.pattern;
  let seed = (L.seed || 1) * 7919; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const ox = rnd() * 50, oy = rnd() * 50, oz = rnd() * 50;
  // splinter: random cutting planes, mostly "vertical" so the plan and side tiles agree near the fuselage shoulder
  const planes = [];
  for (let i = 0; i < 12; i++) {
    const a = rnd() * Math.PI, ny = (rnd() - 0.5) * 0.9, n = [Math.cos(a), ny, Math.sin(a)], l = Math.hypot(...n);
    const c = [(rnd() - 0.5) * 10, (rnd() - 0.5) * 2.5, -8 + rnd() * 15];
    planes.push([n[0] / l, n[1] / l, n[2] / l, (n[0] * c[0] + n[1] * c[1] + n[2] * c[2]) / l]);
  }
  const set = (o, c) => { o[0] = c[0]; o[1] = c[1]; o[2] = c[2]; };
  const mixTo = (o, c, t) => { o[0] += (c[0] - o[0]) * t; o[1] += (c[1] - o[1]) * t; o[2] += (c[2] - o[2]) * t; };
  const ramp = (o, t) => { const n = cols.length - 1, f = clamp(t, 0, 1) * n, i = Math.min(n - 1, Math.floor(f)); set(o, cols[i]); mixTo(o, cols[i + 1], f - i); };
  return (X, Y, Z, up, plan, o) => {
    set(o, bot); mixTo(o, top, up);
    const upper = L.belly || up > 0.5;
    switch (pat) {
      case 'splinter': {
        if (!upper) break;
        let code = 0; for (let i = 0; i < planes.length; i++) { const p = planes[i]; if (p[0] * X + p[1] * Y + p[2] * Z > p[3]) code |= 1 << i; }
        const k = Math.floor(hash3(code, 17, L.seed || 1) * (cols.length + 1));
        if (k < cols.length) set(o, cols[k]); else set(o, top);
        break;
      }
      case 'blotch': {
        if (!upper) break;
        const v = fbm3(X * 0.45 + ox, Y * 0.45 + oy, Z * 0.45 + oz);
        if (v > 0.53) mixTo(o, cols[0], sstep(0.53, 0.545, v));
        if (cols[1] && v > 0.62) mixTo(o, cols[1], sstep(0.62, 0.635, v));
        break;
      }
      case 'digital': {
        const q = 0.13, qx = plan ? Math.floor(X / q) : (X > 0 ? 1 : -1) * 5, qy = plan ? (Y > 0 ? 3 : -7) : Math.floor(Y / q), qz = Math.floor(Z / q);
        const v = fbm3(qx * q * 0.55 + ox, qy * q * 0.55 + oy, qz * q * 0.55 + oz) * 0.82 + hash3(qx, qy, qz) * 0.18;
        const k = Math.floor(clamp((v - 0.3) / 0.42, 0, 0.999) * cols.length);
        set(o, cols[k]); if (!upper) mixTo(o, bot, 0.55);
        break;
      }
      case 'gradient': {
        const t = (Z + 7.6) / 14.6 + 0.07 * Math.sin(Y * 1.4 + X * 0.5) - (plan ? 0 : (Y - 0.4) * 0.05);
        const c = [0, 0, 0]; ramp(c, t); set(o, bot); mixTo(o, c, sstep(0.25, 0.75, up));
        break;
      }
      case 'streaks': {
        const w = plan ? X * 0.8 : Y * 1.6;
        const f = w * 1.9 + (noise3(Z * 0.16 + ox, w * 0.35, 3.7) - 0.5) * 3.2 + Z * 0.04;
        const s = Math.abs(Math.sin(f * Math.PI)), m = sstep(0.38, 0.62, noise3(Z * 0.28 + oz, w * 1.1, 9.1));
        mixTo(o, cols[0], sstep(0.9, 0.95, s) * m * 0.92);
        const s2 = Math.abs(Math.sin((f * 1.7 + 0.3) * Math.PI)), m2 = sstep(0.5, 0.7, noise3(Z * 0.35 + 4.4, w * 1.6, 1.3));
        if (cols[1]) mixTo(o, cols[1], sstep(0.95, 0.98, s2) * m2 * 0.85);
        break;
      }
      case 'adler': {   // red-white-red along the fuselage: red nose + red tail, red wing tips
        const red = plan ? (Z < -4.95 || (Z > 3.75 && Math.abs(X) < 1.15) || Math.abs(X) > 3.95) : ((Z < -4.95 || Z > 3.75) && Y < 0.7);
        if (red) set(o, cols[0]);
        break;
      }
      case 'retro': {   // silver, Day-Glo panels, red nose cone, black anti-glare panel
        const dg = plan ? ((Z > -6.1 && Z < -5.35) || Math.abs(X) > 4.0 || (Z > 4.2 && Z < 5.0 && Math.abs(X) < 1.3)) : ((Z > -6.1 && Z < -5.35) || (Y > 2.12) || (Z > 4.2 && Z < 5.0 && Y < 0.7));
        if (dg) set(o, cols[0]);
        if (Z < -6.25) set(o, cols[1]);
        if (plan && up > 0.5 && Math.abs(X) < 0.36 && Z > -6.25 && Z < -4.95) set(o, cols[2]);
        if (!plan && up > 0.5 && Z > -6.25 && Z < -4.95 && Y > 0.18) set(o, cols[2]);
        break;
      }
      case 'poster': {   // navy over cream with a hard shoulder line, red cheat line + thin brass line on the sides
        set(o, up > 0.5 ? top : bot);
        if (!plan && Z > -7.4 && Z < 6.3) {
          if (Y > -0.36 && Y < -0.22) set(o, cols[0]);
          else if (Y > -0.18 && Y < -0.15) set(o, cols[1]);
        }
        break;
      }
      case 'gold': {   // gilded shingles: offset rows, per-tile brightness, darker seams
        const a = plan ? X : Y, r = Math.floor(Z / 0.16), sh = (r & 1) * 0.5, cpos = a / 0.2 + sh, c = Math.floor(cpos);
        const fz = Z / 0.16 - r, fc = cpos - c, k = 0.95 + 0.1 * hash3(c, r, plan ? 1 : 2), seam = Math.min(fz, fc, 1 - fc) < 0.06 ? 0.9 : 1;
        o[0] = clamp(o[0] * k * seam, 0, 255); o[1] = clamp(o[1] * k * seam * (0.98 + 0.04 * hash3(r, c, 5)), 0, 255); o[2] = clamp(o[2] * k * seam, 0, 255);
        break;
      }
      default: break;
    }
  };
}

// stylised Tyrolean eagle (red, gold crown, beak and talons, green "Ehrenkränzl") for the fin; local s = forward, t = up
function eagle(P, cz, cy, R) {
  const M = pts => pts.map(([s, t]) => [cz - s * R, cy + t * R]);
  const mirror = pts => pts.map(([s, t]) => [-s, t]);
  const wing = [[0.12, 0.28], [0.32, 0.62], [0.58, 0.86], [0.66, 0.62], [0.86, 0.72], [0.84, 0.44], [1.0, 0.42], [0.86, 0.16], [0.98, 0.04], [0.76, -0.1], [0.84, -0.26], [0.52, -0.22], [0.2, -0.04]];
  const red = '#c8102e', gold = '#d9a93a', dark = 'rgba(60,10,16,0.55)';
  for (const w of [wing, mirror(wing)]) { P.fill(M(w), red); P.line(M(w), { close: true, w: 0.9, depth: 0.05, col: 0.35 }); }
  const body = P.ellipse(0, 0.04, 0.2, 0.46, 24).map(([s, t]) => [s, t]), tail = [[-0.2, -0.36], [0.2, -0.36], [0.36, -0.86], [0.12, -0.74], [0, -0.9], [-0.12, -0.74], [-0.36, -0.86]];
  P.fill(M(tail), red); P.fill(M(body), red);
  P.fill(M(P.ellipse(0.06, 0.6, 0.15, 0.14, 18)), red);
  P.fill(M([[0.18, 0.66], [0.36, 0.6], [0.2, 0.52]]), gold);                                  // beak
  P.fill(M([[-0.08, 0.74], [-0.06, 0.9], [0.02, 0.8], [0.08, 0.94], [0.14, 0.8], [0.22, 0.9], [0.2, 0.74]]), gold);   // crown
  for (const sg of [-1, 1]) P.fill(M([[sg * 0.1, -0.34], [sg * 0.26, -0.5], [sg * 0.3, -0.44], [sg * 0.16, -0.3]]), gold);  // talons
  P.fill(M([[-0.34, 0.2], [-0.06, 0.08], [0.24, 0.24], [0.3, 0.16], [-0.04, -0.02], [-0.36, 0.12]]), '#2f7a3a');        // wreath
  P.line(M(body), { close: true, w: 0.8, depth: 0.05, col: 0.3 });
  P.fill(M(P.ellipse(0.1, 0.62, 0.025, 0.025, 8)), dark);
}

// ------------------------------------------------------------------------------------------------ paint atlases
const PLAN = { x0: -5.8, xw: 11.6, z0: -8.8, zl: 16.4 }, SIDE = { z0: -8.8, z1: 7.6, y1: 3.0, yh: 5.6 };
function makeAtlases(scale, L = LIVERIES[0]) {
  const PW = Math.round(2048 * scale), PH = Math.round(1448 * scale), SW = Math.round(2048 * scale), SH = Math.round(1400 * scale);
  const cv = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const pc = cv(PW, PH), ph = cv(PW, PH), sc = cv(SW, SH), sh = cv(SW, SH);
  const ppm = PW / 2 / PLAN.xw, spm = SW / 16.4;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const shade = makeShader(L), WX = L.weather ?? 1;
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
    P.roundel = (a, b, r, apexDir = 1) => L.roundel && within(() => {
      const [u, v] = map(a, b), R = r * ppm, RD = L.roundel;
      if (RD.ring) { c.fillStyle = RD.ring; c.beginPath(); c.arc(u, v, R * 1.14, 0, 7); c.fill(); }
      c.fillStyle = RD.disc; c.beginPath(); c.arc(u, v, R, 0, 7); c.fill();
      if (RD.tri) {
        c.fillStyle = RD.tri; c.beginPath();
        for (let k = 0; k < 3; k++) { const t = apexDir * Math.PI / 2 + k * 2 * Math.PI / 3; c.lineTo(u + Math.cos(t) * R * 0.86, v + Math.sin(t) * R * 0.86); }
        c.fill();
      }
      h.strokeStyle = 'rgba(0,0,0,0.12)'; h.lineWidth = 1; h.beginPath(); h.arc(u, v, R, 0, 7); h.stroke();   // paint edge
    });
    P.text = (str, a, b, hgt, col, font = 'bold') => within(() => { const [u, v] = map(a, b); c.fillStyle = col; c.font = `${font} ${Math.round(hgt * ppm)}px Arial, Helvetica, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(str, u, v); });
    return P;
  }
  const top = painter(pc, ph, (x, z) => [(x - PLAN.x0) * ppm, (z - PLAN.z0) * ppm], [0, 0, PW / 2, PH]);
  const bot = painter(pc, ph, (x, z) => [PW / 2 + (x - PLAN.x0) * ppm, (z - PLAN.z0) * ppm], [PW / 2, 0, PW / 2, PH]);
  const rgt = painter(sc, sh, (z, y) => [(SIDE.z1 - z) * spm, (SIDE.y1 - y) * spm], [0, 0, SW, SH / 2]);
  const lft = painter(sc, sh, (z, y) => [(z - SIDE.z0) * spm, SH / 2 + (SIDE.y1 - y) * spm], [0, SH / 2, SW, SH / 2]);
  // ---- base colours: the livery's pattern, evaluated per pixel at reduced resolution, upscaled smoothly
  const fr = L.pattern === 'digital' || L.pattern === 'gold' ? 0.5 : 0.35;
  const paintBase = (C, isPlan) => {
    const w = Math.max(8, Math.round(C.width * fr)), h = Math.max(8, Math.round(C.height * fr)), tmp = cv(w, h), tx = tmp.getContext('2d');
    const img = tx.createImageData(w, h), d = img.data, sx = C.width / w, sy = C.height / h, o = [0, 0, 0];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const u = (i + 0.5) * sx, v = (j + 0.5) * sy;
      if (isPlan) { const lo = u >= PW / 2; shade((lo ? u - PW / 2 : u) / ppm + PLAN.x0, lo ? -0.85 : 0.45, v / ppm + PLAN.z0, lo ? 0 : 1, true, o); }
      else { const left = v >= SH / 2, y = SIDE.y1 - (left ? v - SH / 2 : v) / spm; shade(left ? -0.85 : 0.85, y, left ? u / spm + SIDE.z0 : SIDE.z1 - u / spm, clamp((y + 0.55) / 0.6, 0, 1), false, o); }
      const k = (j * w + i) * 4; d[k] = o[0]; d[k + 1] = o[1]; d[k + 2] = o[2]; d[k + 3] = 255;
    }
    tx.putImageData(img, 0, 0);
    const x = C.getContext('2d'); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.drawImage(tmp, 0, 0, C.width, C.height);
  };
  paintBase(pc, true); paintBase(sc, false);
  for (const H of [ph, sh]) { const x = H.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, H.width, H.height); }
  const sides = [rgt, lft], plans = [top, bot];
  // ---- weathering: soft mottling, exhaust soot, leading-edge wear
  for (const P of [...plans, ...sides]) for (let i = 0; i < 260; i++) {
    const a = P === top || P === bot ? -5.6 + rnd() * 11.2 : -8 + rnd() * 15, b = P === top || P === bot ? -8 + rnd() * 15 : -1.6 + rnd() * 4.4;
    P.blob(a, b, 0.25 + rnd() * 1.1, rnd() < 0.5 ? `rgba(70,74,78,${(0.035 + rnd() * 0.04) * WX})` : `rgba(200,205,210,${(0.03 + rnd() * 0.035) * WX})`);
  }
  for (const P of plans) for (const sx of [-1, 1]) for (let i = 0; i < 12; i++) P.blob(sx * (0.2 + rnd() * 0.8), 5.6 + rnd() * 1.3, 0.35 + rnd() * 0.4, `rgba(38,36,34,${(0.08 + rnd() * 0.06) * (0.4 + 0.6 * WX)})`);
  for (const P of sides) for (let i = 0; i < 14; i++) P.blob(5.7 + rnd() * 1.1, -0.5 + rnd() * 0.9, 0.3 + rnd() * 0.4, `rgba(38,36,34,${(0.08 + rnd() * 0.06) * (0.4 + 0.6 * WX)})`);
  for (const P of plans) for (const sx of [-1, 1]) {   // slightly darker leading-edge band, darker radome-like pod noses
    P.fill([[sx * 0.9, ZLE(0.9)], [sx * 5.2, ZLE(5.2)], [sx * 5.2, ZLE(5.2) + 0.10], [sx * 0.9, ZLE(0.9) + 0.22]], 'rgba(60,64,68,0.16)');
    P.fill(P.ellipse(sx * POD_X, 3.75, 0.16, 0.5), 'rgba(60,64,68,0.35)');
  }
  if (NEW) {   // every panel left the paint shop on another day: slightly different tones; dirt and oil streaks run aft
    const tone = (P, pts, k = 1) => { const v = rnd() * 2 - 1; P.fill(pts, v > 0 ? `rgba(225,230,235,${0.05 * v * k * TW})` : `rgba(30,34,40,${-0.075 * v * k * TW})`); };
    const TW = 0.35 + 0.65 * WX, zs = [-6.25, -5.6, -4.6, -3.4, -1.98, -0.3, 0.9, 2.2, 3.4, 4.6, 5.8, 6.8], fr = [0.1, 0.22, 0.48, 0.70, 1];
    for (const P of plans) {
      for (let i = 0; i < zs.length - 1; i++) for (const [a, b] of [[-1.05, -0.64], [-0.64, -0.24], [-0.24, 0.24], [0.24, 0.64], [0.64, 1.05]]) tone(P, P.rect(a, zs[i], b, zs[i + 1]));
      for (const sx of [-1, 1]) { const xs = [1.05, 1.9, 2.8, 3.6, 4.4, 5.15];
        for (let i = 0; i < 5; i++) for (let j = 0; j < 4; j++) { const [a, b] = [xs[i], xs[i + 1]], Z = (x, f) => f === 1 ? W_TE : Math.min(FLAP_H, ZLE(x) + f * CHORD(x));
          tone(P, [[sx * a, Z(a, fr[j])], [sx * b, Z(b, fr[j])], [sx * b, Z(b, fr[j + 1])], [sx * a, Z(a, fr[j + 1])]]); }
        tone(P, [[sx * 0.55, CAN_LE(0.55)], [sx * 2.15, CAN_LE(2.15)], [sx * 2.15, CAN_TE(2.15)], [sx * 0.55, CAN_TE(0.55)]]); }
    }
    for (const P of sides) {
      for (let i = 0; i < zs.length - 1; i++) for (const [a, b] of [[-1.4, -0.85], [-0.85, -0.38], [-0.38, -0.02], [-0.02, 0.75]]) tone(P, P.rect(zs[i], a, zs[i + 1], b));
      const ys = [0.75, 1.2, 1.8, 2.35, 2.62]; for (let i = 0; i < 4; i++) for (const [f, g] of [[0, 0.3], [0.3, 0.62], [0.62, 0.8], [0.8, 1]]) { const Z = (y, k) => FIN_LE(y) + k * (FIN_TE(y) - FIN_LE(y)); tone(P, [[Z(ys[i], f), ys[i]], [Z(ys[i], g), ys[i]], [Z(ys[i + 1], g), ys[i + 1]], [Z(ys[i + 1], f), ys[i + 1]]]); }
    }
    // streak: starts sharp at a joint, fades aft
    const streak = (P, a0, b0, a1, b1, w, al, dark) => P.within(() => { const [u0, v0] = P.map(a0, b0), [u1, v1] = P.map(a1, b1), g = P.c.createLinearGradient(u0, v0, u1, v1), c = dark ? '26,24,22' : '220,224,228';
      g.addColorStop(0, `rgba(${c},${al})`); g.addColorStop(0.25, `rgba(${c},${al * 0.55})`); g.addColorStop(1, `rgba(${c},0)`); P.c.strokeStyle = g; P.c.lineWidth = w * scale; P.c.beginPath(); P.c.moveTo(u0, v0); P.c.lineTo(u1, v1); P.c.stroke(); });
    for (const P of plans) for (let i = 0; i < 420; i++) { const x = (rnd() * 2 - 1) * 5.1, f = fr[Math.floor(rnd() * 4)], z = Math.abs(x) > 1.05 ? Math.min(FLAP_H, ZLE(Math.abs(x)) + f * CHORD(Math.abs(x))) : zs[1 + Math.floor(rnd() * 10)];
      streak(P, x, z, x + (rnd() - 0.5) * 0.04, z + 0.15 + rnd() * rnd() * 1.6, 0.8 + rnd() * 3.2, (0.05 + 0.13 * rnd()) * WX, rnd() < 0.72); }
    for (const P of sides) for (let i = 0; i < 240; i++) { const z = zs[1 + Math.floor(rnd() * 10)], y = -1.1 + rnd() * 1.7; streak(P, z, y, z + 0.15 + rnd() * rnd() * 1.4, y - rnd() * 0.05, 0.8 + rnd() * 3, (0.05 + 0.12 * rnd()) * WX, rnd() < 0.72); }
    for (const P of sides) for (let i = 0; i < 60; i++) { const y = 0.8 + rnd() * 1.7, z = rnd() < 0.5 ? FIN_TE(y) - RUD_C : FIN_LE(y) + 0.35; streak(P, z, y, z + 0.1 + rnd() * 0.5, y - 0.02, 0.8 + rnd() * 2, (0.04 + 0.1 * rnd()) * WX, rnd() < 0.6); }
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
    if (L.fin === 'flag' || L.fin === 'lowvis') {
      const [cr, cw] = L.fin === 'flag' ? ['#b8222e', '#eeeeea'] : [L.roundel?.disc || '#8a9299', L.roundel?.tri || '#c4cacf'];
      P.fill(P.rect(4.55, 1.45, 5.65, 1.68), cr); P.fill(P.rect(4.55, 1.68, 5.65, 1.91), cw); P.fill(P.rect(4.55, 1.91, 5.65, 2.14), cr);
      P.line(P.rect(4.55, 1.45, 5.65, 2.14), { close: true, w: 0.8, depth: 0.25, col: 0.1 });
    } else if (L.fin === 'eagle') eagle(P, 4.85, 1.56, 0.55);
    // roundel on the intake side (apex down), serial, stencils
    P.roundel(-1.85, -0.86, 0.30, 1);
    P.text('7L-WA', 4.95, L.fin === 'eagle' ? 0.9 : 1.18, 0.17, L.serial);
    P.text('WA', -3.05, -1.0, 0.16, L.serial);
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
      const j = i * 4, gr = ((i * 2654435761) >>> 24) / 255 * (NEW ? 2 : 4) - (NEW ? 1 : 2);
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
// (MeshPhysicalMaterial so a livery can add clearcoat; with clearcoat 0 it compiles to the same lighting as Standard)
const SKIN_U = { tPlan: { value: null }, tSide: { value: null }, uBump: { value: 0.0016 } };   // shared by every program variant
// skinPatch(sh, parts): the projected-atlas paint. parts = batched mesh (see batchLevel): the vertex shader also applies the
// moving part's matrix; vJN stays the part-local normal (exactly what the unbatched meshes used for the triplanar weights)
function skinPatch(sh, parts) {
  sh.uniforms.tPlan = SKIN_U.tPlan; sh.uniforms.tSide = SKIN_U.tSide; sh.uniforms.uBump = SKIN_U.uBump;
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nattribute vec3 aJet;\nvarying vec3 vJ;\nvarying vec3 vJN;')
    .replace('#include <begin_vertex>', `#include <begin_vertex>\nvJ = aJet; vJN = ${parts ? 'tjN0' : 'objectNormal'};`);
  if (parts) partPatch(sh, { normals: true });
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
    .replace('#include <roughnessmap_fragment>', NEW ? `#include <roughnessmap_fragment>
  // near: height gradient from the atlas (4 taps) for panel gaps / fasteners; paint sheen varies in streaks along the airflow
  float efPx = length(dFdx(vJ)) + length(dFdy(vJ)), efD = 1.0 - smoothstep(0.012, 0.05, efPx);
  vec3 efGr = vec3(0.0);
  if (efD > 0.0) {
    const vec2 tP = vec2(1.0 / 2048.0, 1.0 / 1448.0), tS = vec2(1.0 / 2048.0, 1.0 / 1400.0);
    vec2 uP = vec2(efP.x * 0.5 + (efN.y >= 0.0 ? 0.0 : 0.5), efP.y);
    if (efW.y >= efW.x) efGr = (efW.y + 0.5 * efW.z) * vec3(textureLod(tPlan, uP + vec2(tP.x, 0.0), 0.0).a - textureLod(tPlan, uP - vec2(tP.x, 0.0), 0.0).a, 0.0, textureLod(tPlan, uP + vec2(0.0, tP.y), 0.0).a - textureLod(tPlan, uP - vec2(0.0, tP.y), 0.0).a);
    else efGr = (efW.x + 0.5 * efW.z) * vec3(0.0, textureLod(tSide, efS - vec2(0.0, tS.y), 0.0).a - textureLod(tSide, efS + vec2(0.0, tS.y), 0.0).a, (efN.x >= 0.0 ? -1.0 : 1.0) * (textureLod(tSide, efS + vec2(tS.x, 0.0), 0.0).a - textureLod(tSide, efS - vec2(tS.x, 0.0), 0.0).a));
    efGr *= 44.0 * efD;   // 1 / (2 texels in metres)
  }
#ifdef USE_FOG
  float efR = dot(texture2D(atmNoise, vec2(vJ.z * 0.07, (vJ.x + vJ.y * 1.3) * 0.42)).ba, vec2(0.6, 0.4)) - 0.5;
#else
  float efR = 0.0;
#endif
  roughnessFactor = clamp(roughnessFactor + efR * 0.30 + (1.0 - efH) * 0.25 + (0.45 - dot(efC.rgb, vec3(0.333))) * 0.10, 0.08, 1.0);
  diffuseColor.rgb *= 1.0 + efR * 0.10;` : '#include <roughnessmap_fragment>\n  roughnessFactor = clamp(roughnessFactor + (1.0 - efH) * 0.22 + (0.5 - dot(efC.rgb, vec3(0.333))) * 0.12, 0.05, 1.0);')
    .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  { ${NEW ? 'vec2 dH = uBump * 1.6 * vec2(dot(efGr, dFdx(vJ)), dot(efGr, dFdy(vJ)));' : 'float hh = -(1.0 - efH) * uBump; vec2 dH = vec2(dFdx(hh), dFdy(hh));'}
    vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
    vec3 R1 = cross(sy, normal), R2 = cross(normal, sx);
    float det = dot(sx, R1) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 grd = sign(det) * (dH.x * R1 + dH.y * R2);
    normal = normalize(abs(det) * normal - grd); }`);
}
function skinMaterial(tex) {
  const m = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0.28, roughness: 0.5 });
  SKIN_U.tPlan.value = tex.plan; SKIN_U.tSide.value = tex.side;
  m.onBeforeCompile = function (sh, r) {
    skinPatch(sh, false);
    THREE.Material.prototype.onBeforeCompile.call(this, sh, r);   // sky.js: aerial perspective + terrain shadow on every material
  };
  m.customProgramCacheKey = () => 'ef-skin-v3';
  m.userData.atmWrapped = true;
  return m;
}

// ---- part transforms for batched meshes: attribute aPart -> uniform mat4 tjPart[] (relative to the level root; zero = hidden).
// opt.normals: also rotate objectNormal (tjN0 = the part-local normal); opt.morph: + aMD / aND deltas x tjMorph (nozzle petals);
// opt.slots: per-vertex material slot -> vTjCol (+ vTjRM roughness / metalness) from uniform arrays
const PART_N = 24, SLOT_N = 24;
function partPatch(sh, opt) {
  let pre = `attribute float aPart;\nuniform mat4 tjPart[${PART_N}];\n`;
  if (opt.morph) pre += 'attribute vec3 aMD, aND;\nuniform float tjMorph;\n';
  if (opt.slots) pre += `attribute float aSlot;\nuniform vec3 tjCol[${SLOT_N}];\nvarying vec3 vTjCol;\n` + (opt.rm ? `uniform vec2 tjRM[${SLOT_N}];\nvarying vec2 vTjRM;\n` : '');
  let vs = sh.vertexShader.replace('#include <common>', '#include <common>\n' + pre);
  const M = 'mat4 tjM = tjPart[int(aPart + 0.5)];\n';
  if (opt.normals) vs = vs.replace('#include <defaultnormal_vertex>', M + (opt.morph ? 'objectNormal += aND * tjMorph;\n' : '') +
    'vec3 tjN0 = objectNormal;\nobjectNormal = mat3(tjM) * objectNormal;\n#include <defaultnormal_vertex>');
  const tail = (opt.normals ? '' : M) + (opt.morph ? 'transformed += aMD * tjMorph;\n' : '') + 'transformed = (tjM * vec4(transformed, 1.0)).xyz;\n' +
    (opt.slots ? 'vTjCol = tjCol[int(aSlot + 0.5)];\n' + (opt.rm ? 'vTjRM = tjRM[int(aSlot + 0.5)];\n' : '') : '');
  // after begin_vertex (+ the skin's vJ line, which must read the untransformed values) and before morph / project
  vs = vs.replace('#include <morphtarget_vertex>', tail + '#include <morphtarget_vertex>');
  sh.vertexShader = vs;
  if (opt.slots) {
    let fs = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vTjCol;\n' + (opt.rm ? 'varying vec2 vTjRM;\n' : ''));
    fs = fs.replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= vTjCol;');
    if (opt.rm) fs = fs.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  roughnessFactor = vTjRM.x;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\n  metalnessFactor = vTjRM.y;');
    sh.fragmentShader = fs;
  }
}

// ------------------------------------------------------------------------------------------------ materials (shared by both LODs)
let MATS = null;
function materials() {
  if (MATS) return MATS;
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.level;
  const S = (c, r, m, o = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m, ...o });
  MATS = {
    skin: skinMaterial(liveryAtlas(LIV = savedLivery(), lvl === 'low' ? 0.5 : 1)),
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
  if (NEW) {   // canopy: reflections keep their full strength (alpha blending would scale them with the opacity), denser towards grazing angles
    const g = MATS.glass; Object.assign(g, { roughness: 0.05, clearcoat: 0, envMapIntensity: 1.8, specularIntensity: 1, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
    g.color.set(0x6b5a30); g.ior = 2.2;   // (thin gold film: stronger mirror than bare acrylic)
    g.onBeforeCompile = function (sh, r) {
      sh.uniforms.uGlass = uGlass;
      sh.fragmentShader = 'uniform float uGlass;\n' + sh.fragmentShader.replace('#include <opaque_fragment>', `float gF = pow(1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0), 3.0), gA = mix(0.17, 0.62, gF);
  gl_FragColor = vec4(totalSpecular * uGlass + totalDiffuse * gA, gA);`);
      THREE.Material.prototype.onBeforeCompile.call(this, sh, r); };
    g.customProgramCacheKey = () => 'ef-glass-v4'; g.userData.atmWrapped = true;
    MATS.heat.roughness = 0.46;
  }
  applyLiveryMat(LIV);
  return MATS;
}

// ---- livery switching: atlases are generated lazily (only the current one + the previous one are kept, the rest disposed)
let LIV = null;
const ATLAS_CACHE = new Map();   // key -> {plan, side}
const liveryKey = L => L.custom ? `custom:${L.a}:${L.b}:${L.pattern}` : L.id;
function liveryAtlas(L, scale) {
  const key = liveryKey(L) + '@' + scale;
  let t = ATLAS_CACHE.get(key);
  if (t) { ATLAS_CACHE.delete(key); ATLAS_CACHE.set(key, t); return t; }   // refresh LRU order
  const t0 = performance.now();
  t = makeAtlases(scale, L);
  ctx.perf?.addTime?.('livery', performance.now() - t0);
  ATLAS_CACHE.set(key, t);
  while (ATLAS_CACHE.size > 2) { const [k, old] = ATLAS_CACHE.entries().next().value; ATLAS_CACHE.delete(k); old.plan.dispose(); old.side.dispose(); }
  return t;
}
function applyLiveryMat(L) {
  const m = MATS.skin, p = L.mat || {};
  m.metalness = p.metalness ?? 0.28; m.roughness = p.roughness ?? 0.5;
  m.clearcoat = p.clearcoat ?? 0; m.clearcoatRoughness = p.clearcoatRoughness ?? 0.1;
  m.envMapIntensity = p.envMapIntensity ?? 1;
  // canopy frame follows the upper colour (a little darker)
  MATS.frame.color.set(L.top).multiplyScalar(0.82);
  MATS.frame.metalness = Math.min(1, (p.metalness ?? 0.28) + 0.07);
}
export const getLivery = () => LIV || savedLivery();
// id string ('bundesheer', 'adler', ... 'custom') or {a:'#rrggbb', b:'#rrggbb', pattern} (= custom). Returns false if locked/unknown.
export function setLivery(arg) {
  const L = resolveLivery(arg);
  if (!L || (!L.custom && !liveryUnlocked(L.id))) return false;
  if (L.custom && arg && typeof arg === 'object') save.set('livery.custom', { a: L.a, b: L.b, pattern: L.pattern });
  save.set('livery.id', L.custom ? 'custom' : L.id);
  LIV = L;
  if (!MATS) return true;   // not built yet: materials() picks the saved one up
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.level;
  const tex = liveryAtlas(L, lvl === 'low' ? 0.5 : 1);
  SKIN_U.tPlan.value = tex.plan; SKIN_U.tSide.value = tex.side;
  applyLiveryMat(L);
  ctx.onLiveryChange?.forEach?.(f => f(L));
  return true;
}
// small plan-view preview (nose left) of a livery for menus; returns a canvas
export function liveryPreview(arg, W = 132, H = 84) {
  const L = typeof arg === 'object' && arg.id && !arg.custom ? arg : resolveLivery(arg?.custom ? { a: arg.a, b: arg.b, pattern: arg.pattern } : arg) || LIVERIES[0];
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d'), k = Math.min(W / 16.6, H / 11.4), U = z => (z + 8.3) * k, V = xx => H / 2 + xx * k;
  const sh = makeShader(L), img = x.createImageData(W, H), d = img.data, o = [0, 0, 0];
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { sh((j + 0.5 - H / 2) / k, 0.45, (i + 0.5) / k - 8.3, 1, true, o); const q = (j * W + i) * 4; d[q] = o[0]; d[q + 1] = o[1]; d[q + 2] = o[2]; d[q + 3] = 255; }
  const tmp = document.createElement('canvas'); tmp.width = W; tmp.height = H; tmp.getContext('2d').putImageData(img, 0, 0);
  const half = [[0, -8.0], [0.35, -7.0], [0.6, -6.0], [0.72, -5.4], [2.15, CAN_LE(2.15)], [2.15, CAN_TE(2.15)], [0.85, -3.5], [0.9, ZLE(0.9)], [W_TIP_X, W_TIP_LE], [POD_X, 3.4], [POD_X, 5.0], [W_TIP_X, W_TE], [0.75, W_TE], [0.75, 7.2], [0, 7.3]];
  const outline = [...half, ...half.slice().reverse().map(([a, b]) => [-a, b])];
  x.save(); x.beginPath(); outline.forEach(([a, b], i) => (i ? x.lineTo(U(b), V(a)) : x.moveTo(U(b), V(a)))); x.closePath();
  x.shadowColor = 'rgba(0,0,0,0.45)'; x.shadowBlur = 6; x.shadowOffsetY = 2; x.fillStyle = '#000'; x.fill(); x.shadowColor = 'transparent';
  x.clip(); x.drawImage(tmp, 0, 0);
  if (L.roundel) for (const sx of [-1, 1]) {
    const u = U(3.95), v = V(sx * 3.75), R = 0.5 * k;
    if (L.roundel.ring) { x.fillStyle = L.roundel.ring; x.beginPath(); x.arc(u, v, R * 1.14, 0, 7); x.fill(); }
    x.fillStyle = L.roundel.disc; x.beginPath(); x.arc(u, v, R, 0, 7); x.fill();
    if (L.roundel.tri) { x.fillStyle = L.roundel.tri; x.beginPath(); for (let q = 0; q < 3; q++) { const t = q * 2 * Math.PI / 3; x.lineTo(u + Math.cos(t) * R * 0.86, v + Math.sin(t) * R * 0.86); } x.fill(); }
  }
  x.fillStyle = 'rgba(20,24,30,0.75)'; x.beginPath(); x.ellipse(U(-3.4), V(0), 1.5 * k, 0.32 * k, 0, 0, 7); x.fill();   // canopy
  x.restore();
  return c;
}
ctx.onLiveryChange = ctx.onLiveryChange || [];   // fn(livery) after a repaint
ctx.liveries = LIVERIES; ctx.setLivery = setLivery; ctx.getLivery = getLivery; ctx.unlockLivery = unlockLivery; ctx.liveryUnlocked = liveryUnlocked;

// ------------------------------------------------------------------------------------------------ geometry helpers
function skin(g) { g.setAttribute('aJet', g.attributes.position.clone()); return g; }
function prep(g) { for (const k of Object.keys(g.attributes)) if (k.startsWith('uv')) g.deleteAttribute(k); if (!g.attributes.normal) g.computeVertexNormals(); return g; }
function heatColours(g, zA, zB) {   // nozzle metal: dark steel at the root -> bronze / blued titanium at the exit
  const p = g.attributes.position, col = new Float32Array(p.count * 3), a = new THREE.Color(NEW ? 0x64625f : 0x4a4846), b = new THREE.Color(NEW ? 0x746a60 : 0x8a6a4a), c = new THREE.Color(NEW ? 0x4a4a52 : 0x52587a), t = new THREE.Color();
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
      // own material instance: the morph-target program variant differs from the plain 'heat' meshes; sharing one
      // material made three.js re-resolve the program (getParameters + cache key) twice per frame
      M.heatMorph ??= M.heat.clone();
      const pm = new THREE.Mesh(g, M.heatMorph); root.add(pm); U.petals.push(pm);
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
  const batches = BATCH ? batchLevel(root, U, M) : [];
  return { root, tris: Math.round(tris), batches };
}

// ------------------------------------------------------------------------------------------------ draw-call batching
// A level is first built as a plain scene graph (hinged groups, gear pivots, doors ...). batchLevel() then merges every opaque
// mesh into ONE mesh per material class: 'skin' (the painted MeshPhysical), 'std' (all other MeshStandard parts: a per-vertex
// material slot picks colour / roughness / metalness from uniform arrays read from the original materials every frame, so
// livery and animated colours stay live) and 'basic' (unlit lights, MFDs, nozzle faces). The groups stay in the graph as
// transform drivers: every vertex carries a part index and the vertex shader applies that part's matrix relative to the level
// root (zero matrix = hidden part). Double-sided parts are duplicated with reversed winding + negated normals (exactly the
// DoubleSide shading). The nozzle petals' morph becomes per-vertex deltas x one uniform. High LOD with the gear down:
// ~105 draw calls -> 5 (+ 3 for the afterburner plumes), shadow casters -> 2 per cascade.
const _bm = new THREE.Matrix4(), _bn = new THREE.Matrix3(), _bm3 = new THREE.Matrix3(), _bv = new V3();
const nearIdent = m => { const e = m.elements; for (let i = 0; i < 16; i++) if (Math.abs(e[i] - (i % 5 === 0 ? 1 : 0)) > 1e-9) return false; return true; };
class PartBatch {
  constructor(parts, mat, slots, opt) { Object.assign(this, { parts, mat, slots, opt }); this.U = { tjPart: { value: new Float32Array(PART_N * 16) } };
    if (slots) { this.U.tjCol = { value: new Float32Array(SLOT_N * 3) }; if (opt.rm) this.U.tjRM = { value: new Float32Array(SLOT_N * 2) }; }
    if (opt.morph) this.U.tjMorph = { value: 0 };
  }
  update() {
    const a = this.U.tjPart.value, P = this.parts;
    for (let i = 0; i < P.length; i++) {
      const ch = P[i].chain; let vis = true; _bm.identity();
      for (let k = 0; k < ch.length; k++) { const n = ch[k]; if (!n.visible) { vis = false; break; } if (n.matrixAutoUpdate) n.updateMatrix(); _bm.multiply(n.matrix); }
      if (vis) _bm.toArray(a, i * 16); else a.fill(0, i * 16, i * 16 + 16);
    }
    if (this.slots) {
      const c = this.U.tjCol.value, rm = this.U.tjRM?.value;
      for (let i = 0; i < this.slots.length; i++) { const m = this.slots[i]; c[3 * i] = m.color.r; c[3 * i + 1] = m.color.g; c[3 * i + 2] = m.color.b; if (rm) { rm[2 * i] = m.roughness; rm[2 * i + 1] = m.metalness; } }
    }
    if (this.opt.morph) this.U.tjMorph.value = this.opt.morph.morphTargetInfluences[0];
    const src = this.opt.sync;
    if (!src) return;
    const m = this.mat;
    if (m.transparent) { m.color.copy(src.color); m.opacity = src.opacity; return; }
    m.metalness = src.metalness; m.roughness = src.roughness; m.envMapIntensity = src.envMapIntensity;
    m.clearcoat = src.clearcoat; m.clearcoatRoughness = src.clearcoatRoughness;   // (crossing 0 switches the program variant, as on the source)
  }
}
// meshes -> merged geometry (attributes per class) + part list. drivers: Set of animated nodes (groups or meshes)
function mergeParts(meshes, root, drivers, cls) {
  root.updateMatrixWorld(true);
  const parts = [{ chain: [] }], partIx = new Map(), slots = [], slotIx = new Map();
  const want = { position: 3, normal: cls !== 'basic' && cls !== 'fx' ? 3 : 0, aJet: cls === 'skin' ? 3 : 0, color: cls === 'std' ? 3 : 0, aMD: cls === 'std' ? 3 : 0, aND: cls === 'std' ? 3 : 0 };
  const A = {}; for (const k in want) if (want[k]) A[k] = [];
  const aPart = [], aSlot = [], idx = []; let nv = 0, morph = null;
  for (const m of meshes) {
    let node = null; for (let p = m; p && p !== root; p = p.parent) if (drivers.has(p)) { node = p; break; }
    let pi = 0;
    if (node) {
      pi = partIx.get(node);
      if (pi === undefined) { pi = parts.length; partIx.set(node, pi); const chain = []; for (let p = node; p && p !== root; p = p.parent) chain.unshift(p); parts.push({ chain }); }
    }
    _bm.copy(node ? node.matrixWorld : root.matrixWorld).invert().multiply(m.matrixWorld);
    const ident = nearIdent(_bm); _bn.getNormalMatrix(_bm);
    let si = 0;
    if (cls === 'std' || cls === 'basic') { si = slotIx.get(m.material); if (si === undefined) { si = slots.length; slotIx.set(m.material, si); slots.push(m.material); } }
    const g = m.geometry, pos = g.attributes.position, n = pos.count, nor = g.attributes.normal, jet = g.attributes.aJet;
    const col = m.material.vertexColors ? g.attributes.color : null, mp = g.morphAttributes.position?.[0], mn = g.morphAttributes.normal?.[0];
    if (mp) morph = m;
    const ds = m.material.side === THREE.DoubleSide && cls !== 'fx';
    for (const flip of ds ? [1, -1] : [1]) {
      const base = nv;
      for (let i = 0; i < n; i++) {
        _bv.fromBufferAttribute(pos, i); if (!ident) _bv.applyMatrix4(_bm); A.position.push(_bv.x, _bv.y, _bv.z);
        if (A.normal) { _bv.fromBufferAttribute(nor, i); if (!ident) _bv.applyMatrix3(_bn).normalize(); A.normal.push(_bv.x * flip, _bv.y * flip, _bv.z * flip); }
        if (A.aJet) A.aJet.push(jet.getX(i), jet.getY(i), jet.getZ(i));
        if (A.color) col ? A.color.push(col.getX(i), col.getY(i), col.getZ(i)) : A.color.push(1, 1, 1);
        if (A.aMD) {
          if (mp) { _bv.fromBufferAttribute(mp, i).sub(_v.fromBufferAttribute(pos, i)); if (!ident) _bv.applyMatrix3(_bm3.setFromMatrix4(_bm)); A.aMD.push(_bv.x, _bv.y, _bv.z); } else A.aMD.push(0, 0, 0);
          if (mn) { _bv.fromBufferAttribute(mn, i).sub(_v.fromBufferAttribute(nor, i)); A.aND.push(_bv.x * flip, _bv.y * flip, _bv.z * flip); } else A.aND.push(0, 0, 0);
        }
        aPart.push(pi); aSlot.push(si);
      }
      const ix = g.index;
      const tri = ix ? ix.count : n;
      for (let t = 0; t < tri; t += 3) {
        const a = ix ? ix.getX(t) : t, b = ix ? ix.getX(t + 1) : t + 1, c = ix ? ix.getX(t + 2) : t + 2;
        if (flip > 0) idx.push(base + a, base + b, base + c); else idx.push(base + a, base + c, base + b);
      }
      nv += n;
    }
  }
  if (parts.length > PART_N || slots.length > SLOT_N) throw new Error(`eurofighter batch ${cls}: ${parts.length} parts, ${slots.length} slots`);
  const geo = new THREE.BufferGeometry();
  for (const k in A) geo.setAttribute(k, new THREE.Float32BufferAttribute(A[k], want[k]));
  geo.setAttribute('aPart', new THREE.Float32BufferAttribute(aPart, 1));
  if (cls === 'std' || cls === 'basic') geo.setAttribute('aSlot', new THREE.Float32BufferAttribute(aSlot, 1));
  geo.setIndex(idx);
  geo.computeBoundingSphere(); geo.boundingSphere.radius *= 1.15;   // moving parts swing a little outside the rest pose
  return { geo, parts, slots, morph };
}
function batchMaterial(cls, B, src) {
  let m;
  const U = B.U;
  if (cls === 'skin') m = new THREE.MeshPhysicalMaterial({ color: 0xffffff });
  else if (cls === 'std') m = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 1, metalness: 1 });
  else if (cls === 'basic') m = new THREE.MeshBasicMaterial({ color: 0xffffff });
  else m = src.clone();   // fx: the additive plume materials (colour / opacity synced per frame)
  const opt = B.opt;
  m.onBeforeCompile = function (sh, r) {
    Object.assign(sh.uniforms, U);
    if (cls === 'skin') skinPatch(sh, true); else partPatch(sh, opt);
    THREE.Material.prototype.onBeforeCompile.call(this, sh, r);
  };
  const key = 'ef-batch-' + cls + (cls === 'fx' ? '-' + src.uuid : '');
  m.customProgramCacheKey = () => key;
  m.userData.atmWrapped = true;
  return m;
}
// replace the meshes of `root` (except transparent ones and `keep`) by batched meshes; returns the PartBatch list
function batchLevel(root, U, M) {
  const drivers = new Set();
  for (const k of ['slats', 'flaps', 'canards', 'rudder', 'airbrake']) for (const h of U[k]) drivers.add(h.inner);
  for (const g of U.gears) drivers.add(g.piv);
  for (const w of U.wheels) drivers.add(w.w);
  for (const d of U.doors) drivers.add(d.g);
  for (const o of [...U.bays, ...U.strobes, ...U.faces]) drivers.add(o);
  const classOf = m => m.material === M.skin ? 'skin' : m.material.transparent ? null : m.material.isMeshStandardMaterial ? 'std' : m.material.isMeshBasicMaterial ? 'basic' : null;
  const all = []; root.traverse(o => { if (o.isMesh && classOf(o)) all.push(o); });
  const out = [];
  for (const cls of ['skin', 'std', 'basic']) {
    const list = all.filter(m => classOf(m) === cls); if (!list.length) continue;
    const { geo, parts, slots, morph } = mergeParts(list, root, drivers, cls);
    const B = new PartBatch(parts, null, cls === 'skin' ? null : slots, { normals: cls !== 'basic', slots: cls !== 'skin', rm: cls === 'std', morph, sync: cls === 'skin' ? M.skin : null });
    B.mat = batchMaterial(cls, B, null);
    const mesh = new THREE.Mesh(geo, B.mat); mesh.name = 'ef-' + cls;
    mesh.castShadow = cls !== 'basic'; mesh.receiveShadow = true;
    root.add(mesh); B.update(); out.push(B);
  }
  for (const m of all) m.parent.remove(m);   // (the U.* arrays keep the driver meshes: bays, strobes, faces, petals)
  return out;
}

// ------------------------------------------------------------------------------------------------ public API
function radial() {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  for (const [o, al] of NEW ? [[0, 1], [0.08, 0.7], [0.18, 0.2], [0.4, 0.045], [0.75, 0.008], [1, 0]] : [[0, 1], [0.25, 0.45], [1, 0]]) g.addColorStop(o, `rgba(255,255,255,${al})`);   // (steep: a point of light with a faint halo, not a ball)
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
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
  const flames = [], plume = NEW ? makePlume() : null;
  if (plume) g.add(plume);
  else for (const sx of [-1, 1]) {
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
  // plumes: one batched mesh per additive material (both engines; flame / core / 4 shock diamonds each = 12 -> 3 draw calls).
  // Additive + no depth write: the draw order does not matter, so merging is exact.
  const batches = [...H.batches, ...Lo.batches];
  if (BATCH && !NEW) for (const src of [M.flame, M.core, M.dia]) {
    const list = []; for (const f of flames) f.fg.traverse(o => { if (o.isMesh && o.material === src) list.push(o); });
    const { geo, parts } = mergeParts(list, g, new Set(list), 'fx');
    const B = new PartBatch(parts, null, null, { sync: src }); B.mat = batchMaterial('fx', B, src);
    const mesh = new THREE.Mesh(geo, B.mat); mesh.frustumCulled = false; mesh.castShadow = mesh.receiveShadow = false; mesh.name = 'ef-plume';
    g.add(mesh); for (const o of list) o.parent.remove(o); B.update(); batches.push(B);
  }
  g.userData = { lod, hi: UH, lo: UL, flames, plume, navHalos, strobeHalos, t: 0, noz: 0.6, spin: 0, tris: { high: H.tris, low: Lo.tris },
    nozzleFaces: [...UH.faces, ...UL.faces], batches };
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
  const nf = clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
  if (u.plume) u.plume.update(u.t, ab, dry, u.noz, jet.position.y, nf, (ctx.quality?.level ?? ctx.quality) === 'low');
  _col.copy(_cold).lerp(_hot, Math.min(1, dry * 0.5 + ab * 0.5)).multiplyScalar(gain(K_FACE));
  if (NEW) _col.setRGB(0.012, 0.009, 0.007);   // (plume.js draws the glow of the turbine face)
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
  if (NEW) {   // glare of a lamp: a fixed angle on the eye, hardly visible in daylight (it used to be a 0.4 m white ball); formation strips = paint by day
    uGlass.value = ctx.hangar?.open ? 0.5 : 2.6;
    const d = _v.copy(ctx.camera.position).sub(jet.position).length(), gl = clamp(ctx.hangar?.open ? 0 : 0.007 * d, 0.1, 2.4) * (1 + 0.8 * nf), I = 0.22 + 0.78 * sstep(0.02, 0.5, nf);
    const hs = u.navHalos; u.haloCol ??= hs.concat(u.strobeHalos).map(h => h.material.color.clone());
    hs.forEach((h, i) => { h.scale.setScalar(gl * 2); h.material.color.copy(u.haloCol[i]).multiplyScalar(I); });
    u.strobeHalos.forEach((h, i) => { h.scale.setScalar(gl * (i < 2 ? 5 : 3.5)); h.material.color.copy(u.haloCol[i + 3]).multiplyScalar(0.8 + 1.6 * I); });
    MATS.form.color.setRGB(0.26 - 0.12 * nf, 0.31 + 0.45 * nf, 0.20 + 0.12 * nf);
    MATS.navW.color.setScalar(1.2 + 2 * nf); MATS.navR.color.setRGB(1.5 + 2 * nf, 0.08, 0.05); MATS.navG.color.setRGB(0.06, 1.2 + 1.6 * nf, 0.2 + 0.2 * nf);
  }
  for (const L of [u.hi, u.lo]) for (const s of L.strobes) s.material.color.setScalar(on ? 6 : 0.6);
  for (const b of u.batches) b.update();   // part matrices, material slots (after every transform / colour above)
}
