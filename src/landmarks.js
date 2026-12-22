// Hand-built landmarks: Bergisel ski jump (Innsbruck), Goldenes Dachl, Stadtturm, Münzerturm (Hall). Positions and outlines from
// OpenStreetMap, heights and profiles measured in the Land Tirol laser scan (CC BY 4.0). ?landmarks=0 = the generic buildings.
//   hideLandmarks(list, world)  called by buildings.js before its cells are built: the generic block at each site is not drawn, its
//                               record stays for collisions / queries with the height of the model (b.lmTop)
//   init / update               meshes (one per material), night lights
// Local frame of a site: e / n = metres east / north of its origin.
import { ctx, THREE } from './ctx.js';

export const ON = !/[?&]landmarks=0/.test(globalThis.location?.search || '');
const SITES = { berg: [47.2487, 11.3997], dachl: [47.26862, 11.39325], hall: [47.2795, 11.5080] };
function frame(w, s) {
  const [la, lo] = SITES[s], kx = 1 / (111320 * Math.cos(la * Math.PI / 180)), at = (e, n) => w.ll2world(la + n / 111200, lo + e * kx);
  return { at, ground: (e, n) => { const p = at(e, n); return w.triHeight(p.x, p.z); } };
}
const lerp = (T, x) => {   // piecewise linear table [[x, y], ...]
  if (x <= T[0][0]) return T[0][1];
  for (let i = 1; i < T.length; i++) if (x <= T[i][0]) { const [a, b] = T[i - 1], [c, d] = T[i]; return b + (d - b) * (x - a) / (c - a); }
  return T[T.length - 1][1];
};
// Bergisel: height (m above sea) of the in-run by n (laser), its axis, the profile of the landing hill
const INRUN = [[-222, 780.5], [-215, 775.3], [-205, 767.8], [-195, 760.6], [-190, 756.9], [-185, 753.2], [-180, 749.6], [-175, 746.3], [-170, 743.5], [-165, 741.0], [-160, 738.8], [-155, 737.1], [-150, 735.6], [-145, 734.2], [-138, 732.6]];
const HILL = [[-138, 728.6], [-128, 728.1], [-116, 724.5], [-104, 719.3], [-92, 712.6], [-80, 705.2], [-68, 696.9], [-56, 688.2], [-44, 679.1], [-32, 670.7], [-20, 663.2], [-8, 657.5], [4, 653.4], [16, 650.9], [28, 649.9], [40, 650.4], [52, 652.4], [64, 656.1], [76, 661.5], [88, 668.4]];
const HILL_W = [[-138, 6.6], [-100, 7.3], [-44, 12], [20, 16.5], [85, 19]];   // half width
const axis = n => n < -138 ? 1.85 + (-138 - n) * 0.1165 : 1.85 - (n + 138) * 0.096;
const HEAD = [[12.6, -225.8], [9.7, -228.8], [-0.6, -229.7], [-3.5, -226.4], [-5.1, -221.6], [-4.8, -207.2], [-3.5, -198.6], [11.4, -200.2]];   // the tower's head (OSM outline)

const STADIUM = [[24.3, 39.8], [21.4, 49.2], [17.4, 61.3], [9.6, 76.8], [5.1, 85.3], [-1.7, 91], [-6.8, 103.7], [-17.1, 107.9], [-26.4, 107.7], [-37.8, 106.2], [-48.1, 103.3], [-47.8, 98], [-64.7, 91.3], [-76.7, 82.9], [-86.8, 71.6], [-87.7, 55.9], [-92.7, 51.3], [-88.8, 22.4], [-83.1, 0.9], [-62.9, -38.9], [-52.4, -47.3], [-41.4, -69.4], [5.3, -69.4], [15.9, -65.3], [21.2, -63.9], [25, 2.9], [26.4, 27.6]];   // OSM outline

// ---- buildings.js
const inP = (P, x, z) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > z) !== (P[j][1] > z) && x < (P[j][0] - P[i][0]) * (z - P[i][1]) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; return c; };
export function hideLandmarks(list, w) {
  if (!ON || !w.ll2world) return 0;
  const B = frame(w, 'berg'), D = frame(w, 'dachl'), H = frame(w, 'hall'); let n = 0;
  const poly = (F, P) => P.map(([e, k]) => { const p = F.at(e, k); return [p.x, p.z]; });
  const head = poly(B, HEAD), tw = B.at(1.5, -221), o = B.at(0, 0), no = B.at(0, 100), sc = 100 / Math.abs(o.z - no.z);
  const hide = (b, top, fn) => { b.lmTop = fn; b.top = top; b.lm = true; n++; };
  const pick = (F, e, k, max, top, fn) => {
    const p = F.at(e, k);
    for (const b of list) if (!b.lm && b.area < max && p.x > b.x0 && p.x < b.x1 && p.z > b.z0 && p.z < b.z1) hide(b, top, fn);
  };
  pick(B, 5.5, -185, 2500, 791, (x, z) => {
    const k = (o.z - z) * sc;
    if (k < -198 && inP(head, x, z)) return Math.hypot(x - tw.x, z - tw.z) < 14 ? 791 : 789;
    return lerp(INRUN, k) + 1;
  });
  // the stadium ring: tiers in the ground, not a house
  const st = B.at(-15, 40); for (const b of list) if (!b.lm && b.area > 1200 && Math.hypot(b.cx - st.x, b.cz - st.z) < 90) hide(b, -1e4, () => -Infinity);
  // Goldenes Dachl: OSM draws the oriel as part of the house; push that bump of the outline back to the facade
  const hp = D.at(-5, 0), A = D.at(-1.3, -5.2), Z = D.at(5.0, -5.1);
  for (const b of list) if (hp.x > b.x0 && hp.x < b.x1 && hp.z > b.z0 && hp.z < b.z1 && b.area < 2500) for (let i = 0; i < b.n; i++) {
    const x = b.world[2 * i], z = b.world[2 * i + 1], t = ((x - A.x) * (Z.x - A.x) + (z - A.z) * (Z.z - A.z)) / ((Z.x - A.x) ** 2 + (Z.z - A.z) ** 2), px = A.x + (Z.x - A.x) * t, pz = A.z + (Z.z - A.z) * t;
    if (t > -0.25 && t < 1.25 && z > pz + 0.6 && z < pz + 2.6) { b.world[2 * i] = px; b.world[2 * i + 1] = pz; }
  }
  const gs = D.ground(9, -44), gh = H.ground(-63.4, -40.7);
  pick(D, 14.9, -43.8, 160, gs + 51, (x, z) => { const p = D.at(14.9, -43.8), r = Math.hypot(x - p.x, z - p.z); return gs + (r < 1.2 ? 51 : r < 3 ? 42 : 33); });
  pick(H, -63.4, -40.7, 260, gh + 45, (x, z) => { const p = H.at(-63.4, -40.7), r = Math.hypot(x - p.x, z - p.z); return gh + Math.max(27, 45 - r * 2.7); });
  return n;
}

// ---- geometry: flat-shaded triangles with vertex colours, one buffer per material
const s2l = c => (c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4), C = (r, g, b) => [s2l(r), s2l(g), s2l(b)];
class Geo {
  constructor(F) { this.F = F; this.P = []; this.N = []; this.K = []; }
  v(p) { const q = this.F.at(p[0], p[2]); return [q.x, p[1], q.z]; }   // [e, y, n] -> world
  tri(a, b, c, col, toward) {   // toward: a local point the face looks at (outside), sets the winding
    let A = this.v(a), B = this.v(b), D = this.v(c);
    const nrm = () => { const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], w = [D[0] - A[0], D[1] - A[1], D[2] - A[2]]; return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]; };
    let N = nrm(); const l = Math.hypot(...N); if (l < 1e-7) return;
    if (toward) { const T = this.v(toward); if (N[0] * (T[0] - A[0]) + N[1] * (T[1] - A[1]) + N[2] * (T[2] - A[2]) < 0) { [B, D] = [D, B]; N = nrm(); } }
    for (const p of [A, B, D]) { this.P.push(...p); this.N.push(N[0] / l, N[1] / l, N[2] / l); this.K.push(...col); }
  }
  quad(a, b, c, d, col, toward) { this.tri(a, b, c, col, toward); this.tri(a, c, d, col, toward); }
  // walls between two rings of equal length (each [[e, n], ...] at height y), away from the middle
  loft(R0, y0, R1, y1, col, skip) {
    const m = [0, 0]; for (const p of R0) { m[0] += p[0] / R0.length; m[1] += p[1] / R0.length; }
    for (let i = 0; i < R0.length; i++) {
      if (skip?.(i)) continue;
      const j = (i + 1) % R0.length, a = R0[i], b = R0[j], c = R1[j], d = R1[i], q = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      this.quad([a[0], y0, a[1]], [b[0], y0, b[1]], [c[0], y1, c[1]], [d[0], y1, d[1]], col, [q[0] + (q[0] - m[0]) * 50, y0, q[1] + (q[1] - m[1]) * 50]);
    }
  }
  cap(R, y, col, up = true) { let e = 0, n = 0; for (const p of R) { e += p[0] / R.length; n += p[1] / R.length; } for (let i = 0; i < R.length; i++) { const a = R[i], b = R[(i + 1) % R.length]; this.tri([e, y, n], [a[0], y, a[1]], [b[0], y, b[1]], col, [e, y + (up ? 99 : -99), n]); } }
  prism(R, y0, y1, col, top = true, bottom = false) { this.loft(R, y0, R, y1, col); if (top) this.cap(R, y1, col); if (bottom) this.cap(R, y0, col, false); }
  box(e0, e1, y0, y1, n0, n1, col) { this.prism([[e0, n0], [e1, n0], [e1, n1], [e0, n1]], y0, y1, col, true, true); }
  mesh(mat, name) {
    const g = new THREE.BufferGeometry(), P = this.P, c = new THREE.Vector3(P[0], P[1], P[2]);   // relative to a point of the model: float32 is too coarse far from the origin
    for (let i = 0; i < P.length; i += 3) { P[i] -= c.x; P[i + 1] -= c.y; P[i + 2] -= c.z; }
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(this.N, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(this.K, 3));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, mat); m.position.copy(c); m.updateMatrixWorld(); m.matrixAutoUpdate = false; m.castShadow = m.receiveShadow = true; m.name = 'landmark ' + name; return m;
  }
}
const ngon = (e, n, r, k, a0 = 0) => Array.from({ length: k }, (_, i) => { const a = a0 + i / k * 2 * Math.PI; return [e + Math.cos(a) * r, n + Math.sin(a) * r]; });
const scale = (R, s, de = 0, dn = 0) => { let e = 0, n = 0; for (const p of R) { e += p[0] / R.length; n += p[1] / R.length; } return R.map(p => [e + (p[0] - e) * s + de, n + (p[1] - n) * s + dn]); };
// a lofted roof / dome: [[radius, height], ...] around (e, n)
function lathe(G, e, n, k, prof, col, a0 = 0) { for (let i = 1; i < prof.length; i++) G.loft(ngon(e, n, Math.max(prof[i - 1][0], 0.02), k, a0), prof[i - 1][1], ngon(e, n, Math.max(prof[i][0], 0.02), k, a0), prof[i][1], typeof col === 'function' ? col(i) : col); }

function buildBergisel(F, S, M, L) {
  const conc = C(172, 170, 164), conc2 = C(150, 149, 145), steel = C(142, 150, 158), steelD = C(92, 100, 110), white = C(214, 218, 222), g0 = Math.min(F.ground(1.5, -222), 733) - 4;
  // shaft: a square concrete tower, lift core with a vertical light strip
  const sh = [[-2.6, -226], [4.9, -226.6], [5.4, -218.4], [-2.2, -217.8]]; S.loft(sh, g0, scale(sh, 0.94), 774, conc);
  L.quad([5.22, g0 + 8, -223.4], [5.3, g0 + 8, -221.8], [5.1, 771, -221.9], [5.02, 771, -223.3], C(70, 80, 92), [90, 750, -222]);
  // head: two glazed decks (café, viewing terrace) between steel bands, wrapped by a skin that twists up to the south-west
  const lv = [[771.5, 0.58, 0, 0], [774.2, 0.93, 0, 0], [775.6, 1.0, 0, 0], [779.4, 0.985, 0, 0], [780.6, 1.035, 0, 0], [783.8, 0.99, 0, 0], [785.0, 1.02, 0, 0], [787.8, 0.86, -0.7, -1.2], [789.9, 0.62, -1.2, -2.6], [791.1, 0.3, -1.6, -4.2]];
  const R = lv.map(([, s, de, dn]) => scale(HEAD, s, de, dn));
  for (let i = 1; i < lv.length; i++) { const glass = i === 3 || i === 5; (glass ? L : M).loft(R[i - 1], lv[i - 1][0], R[i], lv[i][0], glass ? C(60, 74, 88) : i === 1 ? steelD : steel); }
  M.cap(R[0], lv[0][0], steelD, false); M.cap(R[9], lv[9][0], steel);
  for (const i of [3, 5]) for (let k = 0; k < 8; k++) {   // mullions
    const a = R[i][k], b = R[i][(k + 1) % 8], n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.9));
    for (let q = 0; q < n; q++) { const e = a[0] + (b[0] - a[0]) * q / n, z = a[1] + (b[1] - a[1]) * q / n; M.prism(ngon(e, z, 0.13, 4), lv[i - 1][0], lv[i][0], steelD, false); }
  }
  // in-run: a steel trough on a slender fish-bellied girder, porcelain track
  const st = []; for (let n = -222; n < -138; n += 4) st.push(n); st.push(-138);
  const sec = n => { const c = axis(n), y = lerp(INRUN, n), d = 1.5 + 3.4 * Math.sin(Math.PI * Math.min(1, Math.max(0, (n + 205) / 67))); return { c, y, d }; };
  for (let i = 1; i < st.length; i++) {
    const n0 = st[i - 1], n1 = st[i], a = sec(n0), b = sec(n1), q = (e0, y0, e1, y1, G, col, tow) => G.quad([a.c + e0, a.y + y0, n0], [a.c + e1, a.y + y1, n0], [b.c + e1, b.y + y1, n1], [b.c + e0, b.y + y0, n1], col, [a.c + tow[0], a.y + tow[1], n0]);
    q(-1.3, 0.06, 1.3, 0.06, S, white, [0, 99]); for (const s of [-1, 1]) q(s * 0.18, 0.09, s * 0.42, 0.09, S, C(120, 140, 160), [0, 99]);
    for (const s of [-1, 1]) {
      q(s * 1.3, 0.05, s * 2.35, 0.05, S, conc2, [0, 99]);                       // steps
      q(s * 2.35, 0.05, s * 2.35, 1.35, M, steel, [0, 0.7]); q(s * 2.6, -0.9, s * 2.6, 1.35, M, steel, [s * 99, 0]); q(s * 2.35, 1.35, s * 2.6, 1.35, M, steel, [0, 99]);
      a.d && G2(M, a, b, n0, n1, s, steelD);
    }
  }
  function G2(G, a, b, n0, n1, s, col) {   // belly: from the trough's edge down to a narrow keel
    G.quad([a.c + s * 2.6, a.y - 0.9, n0], [a.c + s * 0.7, a.y - 0.9 - a.d, n0], [b.c + s * 0.7, b.y - 0.9 - b.d, n1], [b.c + s * 2.6, b.y - 0.9, n1], col, [a.c + s * 60, a.y - 60, n0]);
    if (s > 0) G.quad([a.c - 0.7, a.y - 0.9 - a.d, n0], [a.c + 0.7, a.y - 0.9 - a.d, n0], [b.c + 0.7, b.y - 0.9 - b.d, n1], [b.c - 0.7, b.y - 0.9 - b.d, n1], col, [a.c, -999, n0]);
  }
  // take-off table: a concrete block down to the knoll
  S.prism([[-1.0, -149], [6.4, -149], [4.8, -137.6], [-1.0, -137.6]], 715, 732.4, conc);
  // landing hill: mats between white boards, down into the stadium
  const mat = C(58, 88, 62), mat2 = C(63, 94, 66), W = [];
  for (let n = -138; n <= 88; n += 4) { const c = axis(n), w = lerp(HILL_W, n); let y = lerp(HILL, n); for (const e of [-w, 0, w]) y = Math.max(y, F.ground(c + e, n) + 0.35); W.push({ n, c, w, y }); }
  for (const [n, col] of [[-34, C(168, 44, 38)], [-27, C(44, 72, 150)]]) {   // K point (120 m), hill size (128 m)
    const i = W.findIndex(q => q.n > n), a = W[i - 1], b = W[i], Y = k => a.y + (b.y - a.y) * (k - a.n) / (b.n - a.n) + 0.12, c = axis(n), w = lerp(HILL_W, n) - 0.3;
    S.quad([c - w, Y(n), n], [c + w, Y(n), n], [c + w, Y(n + 0.6), n + 0.6], [c - w, Y(n + 0.6), n + 0.6], col, [c, 9999, n]);
  }
  for (let i = 1; i < W.length; i++) {
    const a = W[i - 1], b = W[i], out = a.n >= 24;
    S.quad([a.c - a.w, a.y, a.n], [a.c + a.w, a.y, a.n], [b.c + b.w, b.y, b.n], [b.c - b.w, b.y, b.n], out ? C(76, 98, 54) : i & 1 ? mat : mat2, [a.c, 9999, a.n]);
    for (const s of [-1, 1]) {
      const p = (o, y, k) => [k.c + s * (k.w + o), k.y + y, k.n];
      S.quad(p(0, 0, a), p(0, 1.1, a), p(0, 1.1, b), p(0, 0, b), white, [a.c, a.y, a.n]); S.quad(p(0.25, -8, a), p(0.25, 1.1, a), p(0.25, 1.1, b), p(0.25, -8, b), conc2, [a.c + s * 999, a.y, a.n]); S.quad(p(0, 1.1, a), p(0.25, 1.1, a), p(0.25, 1.1, b), p(0, 1.1, b), white, [a.c, 9999, a.n]);
    }
  }
}
// spectator tiers: concrete steps on the ground in arcs around the outrun, inside the stadium's outline
function buildTiers(F, S) {
  const cc = C(158, 156, 150), cd = C(116, 114, 110), E = -12, N = 34;
  for (let r = 30; r < 128; r += 4) {
    const k = Math.round(r * 2 * Math.PI / 3.5);
    for (let i = 0; i < k; i++) {
      const A = i / k * 2 * Math.PI, B = (i + 1) / k * 2 * Math.PI, p = (a, q) => [E + Math.cos(a) * q, N + Math.sin(a) * q], m = p((A + B) / 2, r);
      if (m[1] > 84 || i % 16 === 0 || !inP(STADIUM, m[0], m[1]) || Math.abs(m[0] - axis(m[1])) < lerp(HILL_W, m[1]) + 2.5) continue;   // (every 16th: stairs)
      const a = p(A, r), b = p(B, r), c = p(B, r + 0.9), d = p(A, r + 0.9), ya = Math.max(F.ground(...a), F.ground(...d)) + 0.4, yb = Math.max(F.ground(...b), F.ground(...c)) + 0.4;
      S.quad([a[0], ya, a[1]], [b[0], yb, b[1]], [c[0], yb, c[1]], [d[0], ya, d[1]], cc, [m[0], 9999, m[1]]);
      S.quad([a[0], ya - 1.2, a[1]], [b[0], yb - 1.2, b[1]], [b[0], yb, b[1]], [a[0], ya, a[1]], cd, [E, ya, N]);
    }
  }
}
function buildDachl(F, S, gold, L) {
  const y = F.ground(1.9, -8), stone = C(190, 176, 150), stoneD = C(150, 136, 112), e0 = -1.3, e1 = 5.05, w = -4.9, f = -7.2, dark = C(34, 28, 24), paint = [C(128, 72, 56), C(82, 92, 102), C(142, 118, 74), C(90, 100, 78)];
  for (const e of [e0 + 0.25, 1.87, e1 - 0.25]) S.box(e - 0.28, e + 0.28, y - 1, y + 3.1, f + 0.05, f + 0.6, stone);   // posts of the arcade
  S.box(e0, e1, y + 3.0, y + 3.5, f, w, stone);
  S.box(e0 + 0.1, e1 - 0.1, y + 3.5, y + 6.9, f + 0.15, w, stone);                                   // first floor: windows over coats of arms
  for (let k = 0; k < 6; k++) { const a = e0 + 0.3 + k * 0.97; S.box(a, a + 0.85, y + 3.7, y + 4.7, f + 0.08, f + 0.2, paint[k & 3]); }
  for (let k = 0; k < 3; k++) { const a = e0 + 0.4 + k * 1.95; L.quad([a, y + 5.0, f + 0.12], [a + 1.6, y + 5.0, f + 0.12], [a + 1.6, y + 6.6, f + 0.12], [a, y + 6.6, f + 0.12], C(52, 56, 60), [a, y, -99]); }
  S.box(e0 - 0.15, e1 + 0.15, y + 6.9, y + 7.3, f - 0.15, w, stone);
  for (let k = 0; k < 8; k++) { const a = e0 + k * 0.795; S.box(a + 0.04, a + 0.75, y + 7.3, y + 8.35, f - 0.1, f + 0.06, k & 1 ? paint[(k >> 1) & 3] : stoneD); }   // carved parapet
  S.box(e0 + 0.1, e1 - 0.1, y + 7.3, y + 11.2, w - 0.5, w, dark);                                     // open loggia
  for (const e of [e0 + 0.12, 0.8, 2.95, e1 - 0.12]) S.box(e - 0.12, e + 0.12, y + 8.3, y + 11.2, f - 0.05, f + 0.2, stone);
  S.box(e0 - 0.1, e1 + 0.1, y + 11.0, y + 11.35, f - 0.1, w, stoneD);
  // the roof: rows of fire-gilt copper shingles
  const NR = 22, NC = 34, a0 = [e0 - 0.35, y + 11.25, f - 0.4], ye = y + 15.2, ze = w + 0.1; let s = 7;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let j = 0; j < NR; j++) for (let i = 0; i < NC; i++) {
    const u0 = (i + (j & 1) * 0.5) / NC, u1 = Math.min(1, u0 + 0.94 / NC), v0 = j / NR, v1 = (j + 1) / NR, W = e1 - e0 + 0.7, k = 0.82 + 0.18 * rnd(), X = u => a0[0] + u * W, Y = v => a0[1] + (ye - a0[1]) * v, Z = v => a0[2] + (ze - a0[2]) * v;
    gold.quad([X(u0), Y(v0) + 0.06, Z(v0)], [X(u1), Y(v0) + 0.06, Z(v0)], [X(u1), Y(v1), Z(v1)], [X(u0), Y(v1), Z(v1)], [0.66 * k, 0.27 * k, 0.018 * k], [X(u0), 9999, -999]);
  }
  for (const e of [a0[0], a0[0] + e1 - e0 + 0.7]) S.tri([e, a0[1] - 0.05, a0[2]], [e, ye - 0.05, ze], [e, a0[1] - 0.05, ze], stone, [e < 0 ? -99 : 99, y, -6]);
  S.quad([a0[0], a0[1] - 0.05, a0[2]], [a0[0] + e1 - e0 + 0.7, a0[1] - 0.05, a0[2]], [a0[0] + e1 - e0 + 0.7, ye - 0.05, ze], [a0[0], ye - 0.05, ze], stoneD, [2, y, -6]);
}
function windows(L, S, e, n, r, k, a0, ys, w, h, frame) {   // a dark arched slot in the middle of every side of a k-gon
  const m = r * Math.cos(Math.PI / k);
  for (const y of ys) for (let i = 0; i < k; i++) {
    const a = a0 + (i + 0.5) / k * 2 * Math.PI, c = Math.cos(a), s = Math.sin(a), P = (t, y, o) => [e + c * (m + o) - s * t, y, n + s * (m + o) + c * t], T = [e + c * 99, y, n + s * 99];
    S.quad(P(-w - 0.18, y - 0.18, 0.04), P(w + 0.18, y - 0.18, 0.04), P(w + 0.18, y + h + 0.2, 0.04), P(-w - 0.18, y + h + 0.2, 0.04), frame, T);
    L.quad(P(-w, y, 0.08), P(w, y, 0.08), P(w, y + h, 0.08), P(-w, y + h, 0.08), C(46, 48, 52), T);
  }
}
function buildStadtturm(F, S, L) {
  const e = 14.9, n = -43.8, y = F.ground(9, -44), wall = C(204, 196, 180), trim = C(166, 150, 126), green = i => i & 1 ? C(92, 120, 106) : C(84, 111, 98), q = Math.PI / 4, r = 3.3 * Math.SQRT2;
  S.prism(ngon(e, n, r, 4, q), y - 2, y + 30.4, wall);
  for (const h of [9, 17.5, 25]) S.prism(ngon(e, n, r + 0.2, 4, q), y + h, y + h + 0.35, trim, true, true);
  windows(L, S, e, n, r, 4, q, [y + 19.5, y + 26.2], 0.55, 1.9, trim);
  S.loft(ngon(e, n, r, 4, q), y + 29.4, ngon(e, n, r + 1.3, 4, q), y + 30.6, trim); S.prism(ngon(e, n, r + 1.3, 4, q), y + 30.6, y + 31.0, trim);   // gallery
  for (let k = 0; k < 4; k++) { const A = ngon(e, n, r + 1.2, 4, q), a = A[k], b = A[(k + 1) % 4]; for (let i = 0; i < 12; i++) { const x = a[0] + (b[0] - a[0]) * i / 12, z = a[1] + (b[1] - a[1]) * i / 12; S.prism(ngon(x, z, 0.09, 4), y + 31, y + 32, C(70, 70, 70)); } }
  S.loft(ngon(e, n, r + 1.24, 4, q), y + 31.95, ngon(e, n, r + 1.24, 4, q), y + 32.1, C(70, 70, 70));
  const o = Math.PI / 8; S.prism(ngon(e, n, 3.1, 8, o), y + 31, y + 37.6, wall); windows(L, S, e, n, 3.1, 8, o, [y + 33.4], 0.5, 2.6, trim);
  S.prism(ngon(e, n, 3.4, 8, o), y + 37.4, y + 37.9, trim, true, true);
  lathe(S, e, n, 16, [[3.5, y + 37.9], [3.75, y + 38.7], [3.6, y + 39.7], [2.9, y + 40.8], [1.9, y + 41.7], [1.35, y + 42.4]], green);   // Welsche Haube, lantern, small onion, tip
  S.prism(ngon(e, n, 1.15, 8, o), y + 42.4, y + 44.8, wall); windows(L, S, e, n, 1.15, 8, o, [y + 42.8], 0.22, 1.5, trim);
  lathe(S, e, n, 12, [[1.45, y + 44.8], [1.6, y + 45.4], [1.2, y + 46.3], [0.5, y + 47.2], [0.16, y + 48.4], [0.05, y + 51]], green);
}
function buildMuenzerturm(F, S, L) {
  const e = -63.4, n = -40.7, y = F.ground(e, n), wall = C(206, 200, 186), trim = C(168, 154, 132), roof = i => i & 1 ? C(98, 84, 72) : C(88, 74, 64);
  S.prism(ngon(e, n, 6.1, 24), y - 3, y + 15, wall); S.prism(ngon(e, n, 6.3, 24), y + 14.8, y + 15.3, trim, true, true);
  const o = Math.PI / 12; S.prism(ngon(e, n, 6.0, 12, o), y + 15, y + 26.6, wall); S.prism(ngon(e, n, 6.2, 12, o), y + 20.6, y + 21, trim, true, true);
  windows(L, S, e, n, 6.0, 12, o, [y + 16.6, y + 22.6], 0.55, 2.1, trim); windows(L, S, e, n, 6.12, 6, 0, [y + 5, y + 10], 0.4, 1.4, trim);
  S.prism(ngon(e, n, 6.5, 12, o), y + 26.4, y + 27, trim, true, true);
  lathe(S, e, n, 12, [[6.8, y + 27], [6.2, y + 28.6], [5.3, y + 31], [4.0, y + 34], [2.9, y + 36.2], [2.3, y + 36.9]], roof, o);
  S.prism(ngon(e, n, 1.75, 12, o), y + 36.9, y + 39.6, wall); windows(L, S, e, n, 1.75, 6, 0, [y + 37.4], 0.3, 1.6, trim);
  lathe(S, e, n, 12, [[2.2, y + 39.6], [2.05, y + 40.5], [1.2, y + 42], [0.4, y + 43.4], [0.1, y + 44.4], [0.05, y + 46]], roof, o);
}

// shade light by the formula of the houses (buildings_look.js "light"): the built-in materials' horizon glow turned walls salmon at dusk
const SHADE = `#include <lights_fragment_maps>
#if defined( ATM_U ) && defined( USE_FOG )
  { vec3 wn = inverseTransformDirection( geometryNormal, viewMatrix );
    irradiance = PI * ( mix( atmAmbGround, atmAmbSky, 0.5 + 0.5 * wn.y ) + atmHorSun * 0.12 * max( dot( wn.xz, normalize( atmSun.xz + 1e-5 ) ), 0.0 )
      + atmSunCol * atmLight.y * vec3( 0.24, 0.215, 0.17 ) * ( max( atmSun.y, 0.0 ) * ( 0.5 - 0.5 * wn.y ) ) ); }
#endif`;
let glass = null, group = null;
export async function init() {
  const w = ctx.world; if (!ON || !w?.ll2world || !ctx.scene) return;
  const std = (o, name) => { const m = new THREE.MeshStandardMaterial({ vertexColors: true, ...o }); m.name = name;
    m.onBeforeCompile = s => { s.fragmentShader = s.fragmentShader.replace('#include <lights_fragment_maps>', SHADE); }; m.customProgramCacheKey = () => 'landmark'; return m; };
  const stone = std({ roughness: 0.9, metalness: 0, side: THREE.DoubleSide }, 'lm-stone'), metal = std({ roughness: 0.42, metalness: 0.35 }, 'lm-steel'), gold = std({ roughness: 0.36, metalness: 0.55 }, 'lm-gold');
  glass = std({ roughness: 0.12, metalness: 0.25, emissive: new THREE.Color(1.0, 0.62, 0.3), emissiveIntensity: 0 }, 'lm-glass');
  group = new THREE.Group(); group.name = 'landmarks';
  const site = (s, name, fn) => {
    const F = frame(w, s), G = { S: new Geo(F), M: new Geo(F), L: new Geo(F), A: new Geo(F) }; fn(F, G);
    for (const [k, m] of [['S', stone], ['M', metal], ['L', glass], ['A', gold]]) if (G[k].P.length) group.add(G[k].mesh(m, name));
  };
  site('berg', 'Bergisel', (F, G) => { buildBergisel(F, G.S, G.M, G.L); buildTiers(F, G.S); });
  site('dachl', 'Goldenes Dachl', (F, G) => buildDachl(F, G.S, G.A, G.L)); site('dachl', 'Stadtturm', (F, G) => buildStadtturm(F, G.S, G.L));
  site('hall', 'Muenzerturm', (F, G) => buildMuenzerturm(F, G.S, G.L));
  ctx.scene.add(group);
}
export function update() {
  if (!group) return;
  glass.emissiveIntensity = 1.6 * (ctx.timeOfDay?.nightFactor || 0);
  const c = ctx.camera.position; for (const m of group.children) m.visible = m.position.distanceToSquared(c) < (m.name === 'landmark Goldenes Dachl' ? 9e6 : 2.6e8);
}
