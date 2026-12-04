// Civil air traffic at Innsbruck Airport (LOWI), optional module: export init() + update(dt, now).
//
// Traffic: 1-4 moving airliners (ctx.quality: low 2 / medium 3 / high 4) + parked aircraft on the main apron stands
// (2 / 4 / 6), A320 / A321 / B737-800 / E195 proportions (one procedural model, per-type instance scale), fictional
// liveries and call signs (no real airline colours or logos).
//  · Arrivals: RWY 26 only (as at the real LOWI): a curved descent down the Inn valley from the east map edge (Jenbach /
//    Schwaz), intercepting a 3.2° glide path ~13 km out, 140 kt final with gear + flaps, flare from 13 m, touchdown
//    ~450 m past the threshold (tyre smoke puffs via ctx.bombs.emit), reversers + braking, roll-out to taxiway A at the
//    west end, taxi along the parallel taxiway to a free stand (nose-in towards the terminal), then parked.
//  · Departures: a parked aircraft pushes back (tail first), starts engines, taxis, holds at the runway-holding position
//    until the runway is free and no arrival is < ~140 s out, backtracks, U-turns on the turn pad, lines up, rolls
//    (2 m/s²), rotates and climbs. RWY 26 (default): climb west, a left climbing turn over the Mittelgebirge back east,
//    out along the valley; RWY 08 (only when no arrival is active): straight out east down the valley. Removed at the map edge.
//  · Separation: an arrival 0.4-3.5 km before touchdown goes around if the runway is occupied (another aircraft or the
//    player on / near it, < 120 m AGL); taxiing aircraft stop behind other aircraft and the player's jet on the ground.
//  · Civil aircraft are NEVER weapon targets (not in ctx.targets). Flying / taxiing into one is a crash (ctx.crash).
//  · Sparse "Innsbruck Tower" captions (ctx.radioCaption, kind 'tower') when the player is within 14 km.
// Motion: every phase follows a precomputed path (ground routes = filleted polylines on the airport.js taxiway layout,
// draped on the exact terrain triangles + pavement lift; air = centripetal Catmull-Rom splines) with a backward-pass speed
// profile (decel limits, lateral-acceleration limit in ground turns). Heading / flight-path angle from the path tangent,
// pitch = γ + AoA(v) (flare and rotation fall out of it), bank = atan(v·ψ'/g), rate-limited gear / flaps / reversers.
// Rendering (3 draw calls + shadow casters): near / far LOD InstancedMeshes (≈2.4 k / 0.5 k tris, one MeshStandardMaterial
// with vertex colours + per-instance livery colours and gear / flap / reverser / cabin-light state animated in the vertex
// shader; near LOD casts into the shadow cascades unless quality is low) + one THREE.Points for all aircraft lights (nav,
// beacon, strobes, landing / taxi lights; HDR -> bloom; nightFactor-scaled). Everything exists from init() (count 0 / empty
// draw range) so main.js precompile + perf.warmDraw compile and warm the programs: no hitch on the first appearance.
// ctx.airtraffic = { flights, stands, spawnArrival(opts), startDeparture(f, rwy), goAround(f), stats(), cam, minClearance() }
// Debug: ?airtraffic=0 disables the module.
import { ctx, THREE, DEG } from './ctx.js';
import { TAXIWAYS, F_A, F_B, makeTH } from './airport.js';

const V3 = THREE.Vector3;
const G = 9.81;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];
const OFF = new URLSearchParams(location.search).get('airtraffic') === '0';

const LEVEL = { low: { active: 2, parked: 2, shadows: false }, medium: { active: 3, parked: 4, shadows: true }, high: { active: 4, parked: 6, shadows: true } };
const MAXI = 12;                       // instance slots per LOD
const LOD_NEAR = 2600;                 // m: near model inside, far model outside
const GLIDE = Math.tan(3.2 * DEG), AIM = 320, TD = 450, FLARE_H = 15;   // RWY 26 glide path, aiming point / touchdown past the threshold, flare height
const LIFT = 0.25;                     // pavement lift over the terrain triangles (airport.js runway)
const STAND_AL = k => 1185 + 45 * k, N_STANDS = 11, STAND_AC = 302, LANE_AC = 256;   // F frame (airport.js apron stands: lead-ins every 45 m, stop bar at 315)
const TYPES = [   // instance scale (span, height, length) relative to the A320 model; approach speed (m/s); weight
  { id: 'A320', s: [1, 1, 1], vApp: 70, w: 4 },
  { id: 'A321', s: [1, 1.02, 1.18], vApp: 73, w: 2 },
  { id: 'B738', s: [1.0, 0.95, 1.05], vApp: 75, w: 2.5 },
  { id: 'E195', s: [0.82, 0.88, 1.03], vApp: 67, w: 2 },
];
const LIVERIES = [   // fictional (linear RGB): c1 = tail / sharklets / nacelles, c2 = belly
  { call: 'Alpenflug', c1: [0.55, 0.035, 0.05], c2: [0.62, 0.63, 0.66] },
  { call: 'Bergwind', c1: [0.025, 0.06, 0.22], c2: [0.36, 0.42, 0.52] },
  { call: 'Orangejet', c1: [0.9, 0.25, 0.015], c2: [0.7, 0.7, 0.7] },
  { call: 'Edelflug', c1: [0.03, 0.26, 0.11], c2: [0.6, 0.62, 0.62] },
  { call: 'Nordstern', c1: [0.2, 0.035, 0.28], c2: [0.66, 0.5, 0.17] },
  { call: 'Skyhopper', c1: [0.02, 0.3, 0.55], c2: [0.55, 0.6, 0.66] },
  { call: 'Tauern Air', c1: [0.65, 0.55, 0.02], c2: [0.25, 0.26, 0.28] },
];
const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'niner'];

let R, L, dir, nrm, FA, Fdir, Fn, TH, ELEV;
let nearMesh, farMesh, lightPts, lightMat, bodyMat;
let enabled = false, nextId = 1, schedT = 6, simT = 0, lastSpawn = 'dep';
const flights = [];
const stands = new Array(N_STANDS).fill(null);
const radioQ = []; let radioT = 0;
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(0, 0, 0, 'YXZ'), _s = new V3(), _v = new V3(), _w = new V3();

// ------------------------------------------------------------------------------------------------ frames
const rw = (s, t) => [R.a.x + dir.x * s + nrm.x * t, R.a.z + dir.z * s + nrm.z * t];
const fX = (al, ac) => [FA.x + Fdir.x * al + Fn.x * ac, FA.z + Fdir.z * al + Fn.z * ac];
const toRw = (x, z) => { const rx = x - R.a.x, rz = z - R.a.z; return [rx * dir.x + rz * dir.z, rx * nrm.x + rz * nrm.z]; };
const E = d => [R.b.x + dir.x * d, R.b.z + dir.z * d];      // extended centreline, d metres east of the RWY 26 threshold
const groundY = (x, z) => TH(x, z) + LIFT;

// ================================================================================================ paths
// Path: dense points (x, y, z, ground flag, target speed) with arc length; finish() -> allowed speed profile va.
class Path {
  constructor(dec = 0.8, alat = 1.3) { this.x = []; this.y = []; this.z = []; this.g = []; this.vt = []; this.s = []; this.len = 0; this.dec = dec; this.alat = alat; }
  add(x, y, z, g, vt) {
    const n = this.x.length;
    if (n) { const d = Math.hypot(x - this.x[n - 1], y - this.y[n - 1], z - this.z[n - 1]); if (d < 0.05) return this; this.len += d; }
    this.x.push(x); this.y.push(y); this.z.push(z); this.g.push(g); this.vt.push(vt); this.s.push(this.len);
    return this;
  }
  get n() { return this.x.length; }
  finish(vEnd = 0) {
    const n = this.n, va = this.va = new Float32Array(n);
    const lim = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = this.vt[i];
      if (this.g[i] && i > 0 && i < n - 1) {   // lateral acceleration limit in ground turns
        const h1 = Math.atan2(this.x[i] - this.x[i - 1], this.z[i] - this.z[i - 1]), h2 = Math.atan2(this.x[i + 1] - this.x[i], this.z[i + 1] - this.z[i]);
        const k = Math.abs(wrapPi(h2 - h1)) / Math.max(0.5, (this.s[i + 1] - this.s[i - 1]) / 2);
        if (k > 1e-4) v = Math.min(v, Math.max(1.5, Math.sqrt(this.alat / k)));
      }
      lim[i] = v;
    }
    // smooth the curvature limits a little (Bezier sampling noise)
    for (let i = 1; i < n - 1; i++) va[i] = Math.min(lim[i], (lim[i - 1] + lim[i] + lim[i + 1]) / 3 + 0.5);
    va[0] = lim[0]; va[n - 1] = Math.min(lim[n - 1], vEnd);
    for (let i = n - 2; i >= 0; i--) va[i] = Math.min(va[i], Math.sqrt(va[i + 1] * va[i + 1] + 2 * this.dec * (this.s[i + 1] - this.s[i])));
    return this;
  }
  idx(s, hint = 0) {   // segment index with s[i] <= s < s[i+1]
    let i = clamp(hint, 0, this.n - 2);
    if (this.s[i] > s) { let lo = 0, hi = i; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.s[m] <= s) lo = m; else hi = m - 1; } i = lo; }
    while (i < this.n - 2 && this.s[i + 1] <= s) i++;
    return i;
  }
  at(s, out, hint = 0) {
    s = clamp(s, 0, this.len);
    const i = this.idx(s, hint), d = this.s[i + 1] - this.s[i], u = d > 1e-6 ? (s - this.s[i]) / d : 0;
    out.set(lerp(this.x[i], this.x[i + 1], u), lerp(this.y[i], this.y[i + 1], u), lerp(this.z[i], this.z[i + 1], u));
    return i;
  }
  vAt(s, i) { const d = this.s[i + 1] - this.s[i], u = d > 1e-6 ? clamp((s - this.s[i]) / d, 0, 1) : 0; return lerp(this.va[i], this.va[i + 1], u); }
}

// polyline [x, z, r?] -> rounded corners (quadratic Bezier, tangent length from the radius, max half of each leg)
function fillet(pts, r) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [ax, az] = pts[i - 1], [bx, bz] = pts[i], [cx, cz] = pts[i + 1], rr = pts[i][2] ?? r;
    let ux = bx - ax, uz = bz - az; const l1 = Math.hypot(ux, uz) || 1; ux /= l1; uz /= l1;
    let vx = cx - bx, vz = cz - bz; const l2 = Math.hypot(vx, vz) || 1; vx /= l2; vz /= l2;
    const th = Math.acos(clamp(ux * vx + uz * vz, -1, 1));
    if (th < 0.02 || !rr) { out.push(pts[i]); continue; }
    const t = Math.min(rr * Math.tan(th / 2), l1 * 0.5, l2 * 0.5);
    const n = Math.max(3, Math.ceil(th * 8));
    for (let k = 0; k <= n; k++) {
      const u = k / n, a = (1 - u) * (1 - u), b = 2 * u * (1 - u), c = u * u;
      out.push([a * (bx - ux * t) + b * bx + c * (bx + vx * t), a * (bz - uz * t) + b * bz + c * (bz + vz * t)]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}
// ground route: filleted, resampled every <= 4 m, draped on the terrain. vt = number or fn(distance along this route)
function ground(path, pts, r, vt) {
  const f = fillet(pts, r);
  let acc = 0;
  for (let i = 0; i < f.length; i++) {
    const [x, z] = f[i];
    if (i > 0) {
      const [px, pz] = f[i - 1], d = Math.hypot(x - px, z - pz), n = Math.ceil(d / 4);
      for (let k = 1; k < n; k++) { const u = k / n, xx = lerp(px, x, u), zz = lerp(pz, z, u); path.add(xx, groundY(xx, zz), zz, 1, typeof vt === 'function' ? vt(acc + d * u) : vt); }
      acc += d;
    }
    path.add(x, groundY(x, z), z, 1, typeof vt === 'function' ? vt(acc) : vt);
  }
  return path;
}
// air spline through [x, z, yAbs] nodes, ~25 m spacing; vt = fn(distance from the start of this spline)
function air(path, nodes, vt, step = 25) {
  const c = new THREE.CatmullRomCurve3(nodes.map(([x, z, y]) => new V3(x, y, z)), false, 'centripetal');
  const len = c.getLength(), n = Math.max(2, Math.ceil(len / step)), p = c.getSpacedPoints(n);
  for (let i = 0; i < p.length; i++) path.add(p[i].x, p[i].y, p[i].z, 0, vt(len * i / n));
  return path;
}
// semicircle (U-turn on a turn pad) in the runway frame: centre (sc, tc), radius r, from angle a0 to a1 (rad, 0 = +s)
function arcRw(sc, tc, r, a0, a1, n = 18) {
  const o = [];
  for (let k = 0; k <= n; k++) { const a = lerp(a0, a1, k / n); const [x, z] = rw(sc + Math.cos(a) * r, tc + Math.sin(a) * r); o.push([x, z, 0]); }
  return o;
}
// split a dense ground point list at the first point where pred(x, z) becomes true (inclusive in both halves)
function splitAt(f, pred) {
  for (let i = 0; i < f.length; i++) if (pred(f[i][0], f[i][1])) return [f.slice(0, i + 1), f.slice(i)];
  return [f, [f[f.length - 1]]];
}
const piecewise = (tab) => d => {   // [[d, v], ...] ascending d -> linear interpolation
  if (d <= tab[0][0]) return tab[0][1];
  for (let i = 1; i < tab.length; i++) if (d <= tab[i][0]) return lerp(tab[i - 1][1], tab[i][1], (d - tab[i - 1][0]) / (tab[i][0] - tab[i - 1][0]));
  return tab[tab.length - 1][1];
};

// ------------------------------------------------------------------------------------------------ route geometry
// taxiway A (west, airport.js TAXIWAYS[0]) in world xz, from the runway to the apron; runway end replaced by the centreline
let TWY_A, TWY_E, S_A, S_E, ROUTES;
function buildRoutes() {
  const A = TAXIWAYS[0].pts.map(([al, ac]) => fX(al, ac));
  // runway crossing: project the first off-runway segment onto the centreline
  S_A = toRw(...A[0])[0];
  TWY_A = [rw(S_A, 0), ...A.slice(1)];
  const e0 = fX(1597, 241); S_E = toRw(...fX(1597, 120))[0];
  TWY_E = [fX(1597, LANE_AC), e0, rw(S_E, 0)];
  // RWY 26 approach (abs. altitude nodes) and the climb-outs; checked against the terrain by minClearance()
  const gl = d => ELEV + LIFT + (d + AIM) * GLIDE;
  ROUTES = {
    // from the east map edge near Jenbach down the Inn valley past Stans / Schwaz / Vomp (valley floor ~530 m)
    approach: [[22600, -11750, 2400], [19800, -9800, 2280], [17600, -7300, 2160], [16300, -4950, 2050], [13000, -4250, 1880], [10000, -2900, 1700], [7200, -1350, 1500], [...E(13500), gl(13500)], [...E(12500), gl(12500)], [...E(12000), gl(12000)]],
    // RWY 26 departure (runway frame s, t, height above the runway) after the lift-off, then absolute valley nodes
    dep26: [[-1300, 0, 170], [-2700, 60, 360], [-3800, 420, 540], [-4500, 1300, 680], [-4350, 2450, 800], [-3300, 3150, 920], [-1700, 3300, 1040], [300, 2900, 1180], [3200, 2000, 1380], [6500, 700, 1650]],
    dep26abs: [[3000, 0, 2700], [8000, -2050, 3000], [12500, -3700, 3250], [16400, -4950, 3450], [17600, -7300, 3600], [19800, -9800, 3750], [22900, -11900, 3900]],
    dep08: [[...E(1200), 140], [...E(3500), 400], [...E(7000), 750], [...E(10500), 1050]],
    dep08abs: [[6000, -900, 2000], [9500, -2400, 2350], [12500, -3700, 2650], [16400, -4950, 2950], [17600, -7300, 3150], [19800, -9800, 3350], [22900, -11900, 3550]],
  };
}
const standPt = k => fX(STAND_AL(k), STAND_AC);

// ------------------------------------------------------------------------------------------------ flight plans
function arrivalPlan(f) {
  const T = f.type, vApp = T.vApp;
  // approach: curved valley descent (spline) + straight final with the flare, ending at the touchdown point
  const app = new Path(0.45);
  air(app, ROUTES.approach, () => 100, 40);
  const dFl = FLARE_H / GLIDE - AIM;
  for (let d = 11950; d >= -TD; d -= d > 600 ? 50 : 10) {
    const [x, z] = E(d);
    let h = (d + AIM) * GLIDE;
    if (d < dFl) h = FLARE_H * Math.pow(clamp((d + TD) / (dFl + TD), 0, 1), 1.5);
    app.add(x, ELEV + LIFT + h, z, 0, 0);
  }
  const vApp2 = piecewise([[0, vApp - 2], [2500, vApp], [8000, vApp + 2], [14000, 86], [21000, 100], [40000, 108]]);
  for (let i = 0; i < app.n; i++) app.vt[i] = vApp2(app.len - app.s[i]);
  app.finish(vApp - 2);
  // roll-out: decelerate on the centreline (reversers + brakes ~2.3 m/s²), exit onto taxiway A, end past the holding position
  const sTd = L - TD, k = f.stand;
  const roll = new Path(1.2, 1.4);
  const rollV = d => Math.max(9, Math.sqrt(Math.max(0, (vApp - 2) ** 2 - 2 * 2.3 * d)));
  const route = fillet([rw(sTd, 0), ...TWY_A.map((p, i) => (i === 0 ? [...p, 40] : [...p, 30])), [...fX(STAND_AL(k), LANE_AC), 24], standPt(k)], 30);
  const [r1, r2] = splitAt(route, (x, z) => Math.abs(toRw(x, z)[1]) > 95);
  ground(roll, r1, 0, rollV);
  roll.finish(6);
  const taxi = ground(new Path(0.7, 1.2), r2, 0, 9);
  // the last 40 m into the stand slowly
  for (let i = 0; i < taxi.n; i++) if (taxi.len - taxi.s[i] < 45) taxi.vt[i] = Math.min(taxi.vt[i], 2.5);
  taxi.finish(0);
  return [
    { name: 'app', path: app, acc: 0.6, onStart: g => { g.rwyNeed = true; } },
    { name: 'roll', path: roll, acc: 0.5, onStart: touchdown, onEnd: g => { g.rwy = false; } },
    { name: 'taxi', path: taxi, acc: 0.6, onStart: g => { if (Math.random() < 0.5) tower(`${g.call}, vacate via A, taxi to stand ${g.stand + 1}`, g); } },
  ];
}
function departurePlan(f, rwy) {
  const k = f.stand, al = STAND_AL(k);
  // push back: tail first onto the taxilane, nose pointing the way the taxi continues
  const exitAl = rwy === 26 ? 1597 : 1150;
  const noseEast = exitAl > al + 30;
  const push = ground(new Path(0.3, 0.6), [standPt(k), [...fX(al, LANE_AC + 2), 16], fX(al + (noseEast ? -32 : 32), LANE_AC)], 16, 1.6).finish(0);
  const start = fX(al + (noseEast ? -32 : 32), LANE_AC);
  let taxiPts, lineupPts, sLine;
  if (rwy === 26) {
    taxiPts = [start, ...TWY_E.map(p => [...p, 26])];
    // backtrack east, U-turn (right) on the east pad, line up at L - 180 facing west
    sLine = L - 180;
    lineupPts = [[...rw(S_E, 0), 28], [...rw(L - 140, -14), 30], ...arcRw(L - 40, 14, 28, -Math.PI / 2, Math.PI / 2), [...rw(L - 95, 26), 30], [...rw(L - 150, 2), 30], rw(sLine, 0)];
  } else {
    taxiPts = [start, ...TWY_A.slice().reverse().map((p, i) => [...p, i === 0 ? 0 : 30])];
    // backtrack west, U-turn (left) on the west pad, line up at s = 60 facing east
    sLine = 60;
    lineupPts = [[...rw(S_A, 0), 28], [...rw(-10, -14), 30], ...arcRw(-30, 14, 28, -Math.PI / 2, -3 * Math.PI / 2), [...rw(15, 30), 30], [...rw(40, 4), 30], rw(sLine, 0)];
  }
  const tf = fillet(taxiPts, 30);
  const [t1] = splitAt(tf, (x, z) => Math.abs(toRw(x, z)[1]) < 92);
  const taxi = ground(new Path(0.7, 1.2), t1, 0, 9).finish(0);
  const lf = fillet([t1[t1.length - 1], ...lineupPts], 28);
  const lineup = ground(new Path(0.7, 1.3), lf, 0, 11).finish(0);
  // take-off roll + climb-out
  const sgn = rwy === 26 ? -1 : 1, sLof = sLine + sgn * 1400;
  const tko = new Path(1.0);
  ground(tko, [rw(sLine, 0), rw(sLof, 0)], 0, 95);
  const nGround = tko.n;
  const lofP = rw(sLof, 0), y0 = groundY(...lofP);
  const nodes = [[...lofP, y0], [...rw(sLof + sgn * 160, 0), y0 + 10], [...rw(sLof + sgn * 420, 0), y0 + 38]];
  if (rwy === 26) {
    for (const [s, t, h] of ROUTES.dep26) nodes.push([...rw(s, t), ELEV + h]);
    nodes.push(...ROUTES.dep26abs);
  } else {
    for (const [x, z, h] of ROUTES.dep08) nodes.push([x, z, ELEV + h]);
    nodes.push(...ROUTES.dep08abs);
  }
  const vClimb = piecewise([[0, 78], [1500, 84], [5000, 95], [12000, 125], [20000, 140]]);
  air(tko, nodes, vClimb);
  tko.sLof = tko.s[nGround - 1];
  tko.finish(200);
  return [
    { name: 'push', path: push, acc: 0.25, reverse: true, gate: pushClear, onEnd: g => { if (stands[g.stand] === g) stands[g.stand] = null; g.stand = -1; } },
    { name: 'start', wait: rnd(10, 18) },
    { name: 'taxi', path: taxi, acc: 0.5, onStart: g => tower(`${g.call}, taxi to holding point runway ${rwy === 26 ? '26' : '08'}`, g) },
    { name: 'lineup', path: lineup, acc: 0.5, gate: g => lineupClear(g, rwy), onStart: g => { g.rwy = true; tower(`${g.call}, runway ${rwy === 26 ? '26' : '08'}, line up and wait`, g); } },
    { name: 'luaw', wait: rnd(4, 8), onEnd: g => tower(`${g.call}, wind ${windStr()}, runway ${rwy === 26 ? '26' : '08'}, cleared for take-off`, g) },
    { name: 'tko', path: tko, acc: 2.0, rotate: true },
  ];
}
function goAroundPlan(f) {
  const ga = new Path(0.6);
  const p = f.pos, h = f.hdg, fx = Math.sin(h), fz = -Math.cos(h);
  const [s0] = toRw(p.x, p.z);
  const nodes = [[p.x, p.z, p.y], [p.x + fx * 900, p.z + fz * 900, p.y + 45], [p.x + fx * 2200, p.z + fz * 2200, p.y + 190]];
  // continue along the runway-26 climb-out once past the runway
  for (const [s, t, hh] of ROUTES.dep26.slice(1)) if (s < s0 - 2600 || t > 500) nodes.push([...rw(s, t), ELEV + Math.max(hh, p.y - ELEV + 200)]);
  nodes.push(...ROUTES.dep26abs);
  air(ga, nodes, piecewise([[0, f.v], [3000, 88], [12000, 125], [20000, 140]]));
  ga.finish(200);
  return [{ name: 'ga', path: ga, acc: 0.8 }];
}

// ------------------------------------------------------------------------------------------------ gates / separation
function playerNearRunway() {
  const p = ctx.plane;
  if (!p || !p.alive || !ctx.game?.mode) return false;
  const [s, t] = toRw(p.pos.x, p.pos.z);
  return s > -500 && s < L + 600 && Math.abs(t) < 100 && p.pos.y - ELEV < 120;
}
const rwyBusy = self => flights.some(g => g !== self && g.rwy);
function etaArrivals() {
  let m = Infinity;
  for (const g of flights) {
    const ph = g.plan?.[g.k];
    if (g.kind === 'arr' && ph?.name === 'app') m = Math.min(m, (ph.path.len - g.s) / Math.max(g.v, 40));
  }
  return m;
}
function lineupClear(f, rwy) {
  if (rwyBusy(f) || playerNearRunway()) return false;
  if (rwy === 8 && flights.some(g => g.kind === 'arr')) return false;
  return etaArrivals() > 140;
}
function pushClear(f) {   // nobody taxiing close to the stand's taxilane point
  const [x, z] = fX(STAND_AL(f.stand), LANE_AC);
  return !flights.some(g => g !== f && g.kind !== 'park' && g.onGround && Math.hypot(g.pos.x - x, g.pos.z - z) < 170);
}
// taxi: stop behind aircraft (and the player's jet on the ground) ahead in a 30 m wide corridor
function aheadLimit(f) {
  const fx = Math.sin(f.hdg), fz = -Math.cos(f.hdg);
  let lim = Infinity;
  const test = (x, z) => {
    const dx = x - f.pos.x, dz = z - f.pos.z, al = dx * fx + dz * fz, lat = Math.abs(dx * fz - dz * fx);
    if (al > 0 && al < 90 && lat < 28) lim = Math.min(lim, Math.max(0, (al - 48) * 0.25));
  };
  // (after 25 s nose to nose - e.g. a head-on meeting on a taxiway - the moving ones are ignored for 15 s: rare, no deadlock)
  for (const g of flights) if (g !== f && g.onGround && !(f.ghostT > 0 && g.kind !== 'park')) test(g.pos.x, g.pos.z);
  const p = ctx.plane;
  if (p?.alive && ctx.game?.mode && p.pos.y - groundY(p.pos.x, p.pos.z) < 8) test(p.pos.x, p.pos.z);
  return lim;
}

// ------------------------------------------------------------------------------------------------ flights
function newFlight(kind, stand) {
  let tot = 0; for (const t of TYPES) tot += t.w;
  let r = Math.random() * tot, type = TYPES[0];
  for (const t of TYPES) { if ((r -= t.w) <= 0) { type = t; break; } }
  const liv = pick(LIVERIES), num = String(Math.floor(rnd(11, 990)));
  return {
    id: nextId++, kind, type, liv, call: `${liv.call} ${num}`, say: `${liv.call} ${[...num].map(c => DIGITS[+c]).join(' ')}`,
    stand, plan: null, k: 0, started: false, t: 0, s: 0, i: 0, v: 0, pos: new V3(), hdg: 0, pitch: 0, bank: 0, turn: 0, gamma: 0,
    gear: 1, flaps: 0, rev: 0, eng: kind !== 'park', onGround: true, rwy: false, tdT: -1, parkT: 0, phaseT: 0, seed: Math.random(),
    blockT: 0, ghostT: 0, lights: { nav: false, beacon: false, strobe: false, land: false, taxi: false }, cabin: 0, said: {},
  };
}
function placeParked(f, k) {
  const [x, z] = standPt(k), [lx, lz] = fX(STAND_AL(k), LANE_AC);
  f.pos.set(x, groundY(x, z), z);
  f.hdg = Math.atan2(x - lx, -(z - lz));   // nose away from the taxilane (towards the terminal)
  f.kind = 'park'; f.plan = null; f.eng = false; f.v = 0; f.gear = 1; f.flaps = 0; f.rev = 0; f.pitch = 0; f.bank = 0; f.onGround = true;
  f.stand = k; stands[k] = f; f.parkT = 0;
}
function freeStand() {
  const free = []; for (let k = 0; k < N_STANDS; k++) if (!stands[k]) free.push(k);
  return free.length ? pick(free) : -1;
}
function setPhase(f, k) { f.k = k; f.started = false; f.t = 0; f.s = 0; f.i = 0; }
function nextPhase(f) {
  const ph = f.plan[f.k];
  ph?.onEnd?.(f);
  setPhase(f, f.k + 1);
  if (f.k >= f.plan.length) endPlan(f);
}
function endPlan(f) {
  if (f.kind === 'arr' && f.stand >= 0) { placeParked(f, f.stand); f.eng = true; f.parkT = 0; return; }   // engines shut down after a while
  const i = flights.indexOf(f); if (i >= 0) flights.splice(i, 1);
}
export function spawnArrival(opts = {}) {
  const k = opts.stand ?? freeStand();
  if (k < 0) return null;
  const f = newFlight('arr', k);
  stands[k] = f;
  f.plan = arrivalPlan(f);
  setPhase(f, 0);
  const P = f.plan[0].path;
  f.started = true; f.plan[0].onStart?.(f);
  f.s = opts.remain != null ? clamp(P.len - opts.remain, 0, P.len - 1) : clamp((opts.frac ?? 0) * P.len, 0, P.len - 1);
  f.i = P.idx(f.s); f.v = P.vAt(f.s, f.i); f.onGround = false; f.gear = P.len - f.s < 11000 ? 1 : 0; f.flaps = clamp((104 - f.v) / 30, 0, 1);
  pose(f, 0, P, false);
  flights.push(f); lastSpawn = 'arr';
  return f;
}
export function startDeparture(f, rwy) {
  if (!f || f.kind !== 'park') return null;
  rwy = rwy ?? (!flights.some(g => g.kind === 'arr') && Math.random() < 0.3 ? 8 : 26);
  f.kind = 'dep'; f.rwyDep = rwy; f.eng = true; f.plan = departurePlan(f, rwy); setPhase(f, 0); lastSpawn = 'dep';
  return f;
}
export function goAround(f) {
  if (!f || f.kind !== 'arr') return;
  if (stands[f.stand] === f) stands[f.stand] = null;
  f.kind = 'ga'; f.stand = -1; f.rwy = false;
  f.plan = goAroundPlan(f); setPhase(f, 0);
  tower(`${f.call}, go around, runway occupied`, f, true);
}
function touchdown(f) {
  f.rwy = true; f.tdT = 0; f.onGround = true;
  const E = ctx.bombs?.emit;
  if (!E || ctx.camera.position.distanceTo(f.pos) > 5000) return;
  const fx = Math.sin(f.hdg), fz = -Math.cos(f.hdg), rx = -fz, rz = fx, sx = f.type.s[0];
  for (const side of [-1, 1]) for (let n = 0; n < 10; n++) {   // tyre smoke: spun-up wheels, left behind on the runway
    const x = f.pos.x + rx * side * 3.8 * sx + fx * rnd(-8, 4), z = f.pos.z + rz * side * 3.8 * sx + fz * rnd(-8, 4);
    const l = rnd(0.72, 0.88);
    E(x, f.pos.y + 0.5, z, fx * f.v * 0.06 + rnd(-1.5, 1.5), rnd(0.5, 2), fz * f.v * 0.06 + rnd(-1.5, 1.5), rnd(2.5, 4.5), rnd(1.2, 2), rnd(8, 13), l, l, l * 0.98, 0.7, 0, 0, 1.4, 0.3);
  }
}

// ------------------------------------------------------------------------------------------------ simulation
const _a = new V3(), _b = new V3();
function pose(f, dt, P, reverse) {
  const i = P.at(f.s, f.pos, f.i);
  f.i = i;
  const w = P.g[i] ? 3 : 30;
  P.at(f.s - w, _a, i); P.at(f.s + w, _b, i);
  const dx = _b.x - _a.x, dz = _b.z - _a.z, dh = Math.hypot(dx, dz);
  if (dh > 0.2) {
    let h = Math.atan2(dx, -dz); if (reverse) h += Math.PI;
    if (dt > 0) f.turn = lerp(f.turn, wrapPi(h - f.hdg) / dt, 1 - Math.exp(-dt / 0.7));
    f.hdg = wrapPi(h);
    f.gamma = P.g[i] ? 0 : Math.atan2(_b.y - _a.y, dh);
  }
}
function step(f, dt) {
  const ph = f.plan[f.k];
  if (!ph) return;
  if (!f.started) {
    if (ph.gate && !ph.gate(f)) { f.v = Math.max(0, f.v - 2 * dt); return; }
    f.started = true; f.t = 0; f.s = 0; f.i = 0; ph.onStart?.(f);
  }
  f.t += dt;
  if (!ph.path) { f.v = 0; if (f.t >= ph.wait) nextPhase(f); return; }
  const P = ph.path;
  f.i = P.idx(f.s, f.i);
  let vl = P.vAt(f.s, f.i);
  f.onGround = !!P.g[f.i] && !!P.g[Math.min(P.n - 1, f.i + 1)];
  if (f.onGround && !ph.reverse && ph.name !== 'tko' && ph.name !== 'roll') {
    const al = aheadLimit(f);
    if (al < 0.5 && f.v < 0.5) { if ((f.blockT += dt) > 25) { f.ghostT = 15; f.blockT = 0; } } else f.blockT = 0;
    if (f.ghostT > 0) f.ghostT -= dt;
    vl = Math.min(vl, al);
  }
  const acc = ph.name === 'tko' && !f.onGround ? 0.9 : ph.acc;
  const dec = f.onGround ? 2.6 : 1.2;
  f.v = f.v < vl ? Math.min(vl, f.v + acc * dt) : Math.max(vl, f.v - dec * dt);
  f.s += f.v * dt;
  if (f.s >= P.len - 1e-3) { f.s = P.len; pose(f, dt, P, ph.reverse); nextPhase(f); return; }
  pose(f, dt, P, ph.reverse);
  // go-around: runway occupied while on short final
  if (ph.name === 'app') {
    const rem = P.len - f.s;
    if (rem < 3500 && rem > 400 && (rwyBusy(f) || playerNearRunway())) { goAround(f); return; }
    if (rem < 9500 && !f.said.land && !rwyBusy(f) && !playerNearRunway()) { f.said.land = true; tower(`${f.call}, Innsbruck Tower, wind ${windStr()}, runway 26 cleared to land`, f); }
  }
  if (ph.name === 'tko' && f.rwy && (f.pos.y - ELEV > 150 || (!f.onGround && (toRw(f.pos.x, f.pos.z)[0] < -50 || toRw(f.pos.x, f.pos.z)[0] > L + 50)))) f.rwy = false;
}
// configuration (gear, flaps, reversers, lights) from the phase
function systems(f, dt, nf) {
  const ph = f.plan?.[f.k], n = ph?.name || 'park', P = ph?.path;
  let gear = 1, flaps = 0, rev = 0;
  const L_ = f.lights;
  L_.nav = f.eng; L_.beacon = f.eng; L_.strobe = false; L_.land = false; L_.taxi = false;
  if (n === 'app' || n === 'ga') {
    const rem = n === 'app' ? P.len - f.s : 1e9;
    gear = rem < 11000 ? 1 : (n === 'ga' && f.t < 4 ? 1 : 0);
    flaps = n === 'ga' ? clamp((95 - f.v) / 25, 0, 0.5) : clamp((104 - f.v) / 30, 0, 1);
    L_.strobe = true; L_.land = rem < 16000 || (n === 'ga' && f.t < 60);
  } else if (n === 'roll') {
    flaps = f.v > 25 ? 1 : 0; rev = f.t > 1 && f.v > 32 ? 1 : 0;
    L_.strobe = f.v > 25; L_.land = f.v > 20; L_.taxi = true;
  } else if (n === 'taxi' || n === 'push' || n === 'start' || n === 'lineup' || n === 'luaw') {
    flaps = f.kind === 'dep' && n !== 'push' && n !== 'start' ? 0.4 : 0;
    L_.taxi = n !== 'push' && n !== 'start' && f.v > 0.5;
    if (n === 'lineup' || n === 'luaw') { L_.strobe = true; L_.land = n === 'luaw'; }
  } else if (n === 'tko') {
    const agl = f.pos.y - ELEV;
    gear = f.onGround || agl < 14 ? 1 : 0;
    flaps = clamp((108 - f.v) / 14, 0, 0.4);
    L_.strobe = true; L_.land = agl < 2500;
  } else {   // parked: engines off ~40 s after arrival
    f.parkT += dt;
    if (f.eng && f.parkT > 40) f.eng = false;
    L_.nav = f.eng; L_.beacon = f.eng;
  }
  const mv = (cur, tgt, rate) => cur + clamp(tgt - cur, -rate * dt, rate * dt);
  f.gear = mv(f.gear, gear, 1 / 8); f.flaps = mv(f.flaps, flaps, 1 / 9); f.rev = mv(f.rev, rev, 1 / 1.5);
  f.cabin = 0.15 + 0.85 * smooth(0.15, 0.6, nf);
  // attitude: pitch = flight-path angle + AoA(v) in the air; rotation / de-rotation on the ground
  let pitchT = 0;
  if (!f.onGround) pitchT = f.gamma + clamp(6.5 * (f.type.vApp / Math.max(f.v, 40)) ** 2 - 1, 0, 10) * DEG;
  else if (ph?.rotate && P && f.s > P.sLof - f.v * 2.4) pitchT = 8.5 * DEG;
  const pr = (f.onGround ? 2.2 : 3) * DEG * dt;
  f.pitch += clamp(pitchT - f.pitch, -pr, pr);
  const bankT = f.onGround ? 0 : clamp(Math.atan(f.v * f.turn / G), -0.52, 0.52);
  f.bank = lerp(f.bank, bankT, 1 - Math.exp(-dt * 1.6));
  if (f.tdT >= 0 && (f.tdT += dt) > 6) f.tdT = -1;
}

// ------------------------------------------------------------------------------------------------ radio
function windStr() {
  const w = ctx.wind || { x: 0, z: 0 }, sp = Math.hypot(w.x, w.z) / 0.5144;
  if (sp < 2) return 'calm';
  const from = (Math.round(((Math.atan2(w.x, -w.z) / DEG + 180) % 360) / 10) * 10) || 360;
  return `${String(from).padStart(3, '0')} degrees ${Math.round(sp)} knots`;
}
function tower(text, f, force) {
  const p = ctx.plane, g = ctx.game;
  if (!g?.mode || g.paused || !p) return;
  if (Math.hypot(p.pos.x - R.a.x, p.pos.z - R.a.z) > 14000 && !force) return;
  if (radioQ.length < 2) radioQ.push(text);
}
function updateRadio(dt) {
  if ((radioT -= dt) > 0 || !radioQ.length) return;
  const g = ctx.game; if (!g?.mode || g.paused) { radioQ.length = 0; return; }
  // do not talk over a tactical callout
  const c = ctx.radioCaption; if (c && c.kind !== 'tower' && performance.now() - c.at < 2500) return;
  ctx.radioCaption = { text: 'Tower: ' + radioQ.shift(), kind: 'tower', at: performance.now() };
  ctx.audio.burst?.(0.05, 2200, 'bandpass', 0.08);
  radioT = 12;
}

// ------------------------------------------------------------------------------------------------ scheduler
function lv() { return LEVEL[ctx.quality?.level] || LEVEL.medium; }
function schedule(dt) {
  if ((schedT -= dt) > 0) return;
  schedT = rnd(35, 75);
  const q = lv();
  const active = flights.filter(f => f.kind !== 'park').length;
  if (active >= q.active) return;
  const parked = flights.filter(f => f.kind === 'park' && f.parkT > 90);
  const nParked = flights.filter(f => f.kind === 'park').length;
  const dep08 = flights.some(f => f.kind === 'dep' && f.rwyDep === 8 && f.plan[f.k]?.name !== 'tko');
  const canArr = !dep08 && nParked + flights.filter(f => f.kind === 'arr').length < Math.min(N_STANDS - 1, q.parked + 2);
  const wantDep = parked.length && (nParked > q.parked || lastSpawn === 'arr' || !canArr);
  if (wantDep) startDeparture(pick(parked));
  else if (canArr) spawnArrival();
  else if (parked.length) startDeparture(pick(parked));
}
function seed() {
  const q = lv();
  for (let n = 0; n < q.parked; n++) { const k = freeStand(); if (k < 0) break; const f = newFlight('park', k); placeParked(f, k); f.parkT = 200; flights.push(f); }
  spawnArrival({ remain: rnd(7000, 11000) });
  if (q.active > 1) { const p = flights.filter(f => f.kind === 'park'); if (p.length) startDeparture(pick(p), 26); }
  schedT = rnd(40, 60);
}

// ================================================================================================ geometry
// Model frame: origin = main-gear ground contact, nose towards -Z, y up, metres (A320: 37.8 m long, 35.8 m span, 11.8 m high).
// Per-vertex aAnim = (kind 0 static / 1 gear / 2 flap trailing edge / 3 reverser sleeve, amount, 0, paint 0 vertex colour /
// 1 livery c1 / 2 livery c2 / 3 cabin window (emissive at night)).
const YC = 3.55;
const FUS = [[-20.4, 0, -0.55], [-20.25, 0.42, -0.45], [-19.9, 0.82, -0.32], [-19.3, 1.2, -0.2], [-18.5, 1.52, -0.1], [-17.4, 1.78, -0.03], [-16, 1.93, 0],
  [-14.5, 1.98, 0], [-6, 1.98, 0], [2, 1.98, 0], [6.5, 1.98, 0], [8.5, 1.88, 0.1], [10.5, 1.62, 0.32], [12.5, 1.3, 0.6], [14.5, 0.92, 0.92], [16.2, 0.52, 1.2], [17.2, 0.2, 1.38], [17.35, 0, 1.4]];
const FUS_FAR = [0, 2, 4, 6, 7, 10, 11, 13, 15, 17].map(i => FUS[i]);
function fusAt(z) {
  for (let i = 1; i < FUS.length; i++) if (z <= FUS[i][0]) { const a = FUS[i - 1], b = FUS[i], u = (z - a[0]) / (b[0] - a[0]); return [lerp(a[1], b[1], u), lerp(a[2], b[2], u)]; }
  return [0, 1.4];
}
const WHITE = [0.7, 0.71, 0.73], GREY = [0.5, 0.52, 0.55], DARK = [0.035, 0.04, 0.05], TYRE = [0.03, 0.03, 0.03], METAL = [0.42, 0.43, 0.45];
function builder() { return { P: [], N: [], C: [], A: [], I: [] }; }
function addGeo(B, g, col, anim, flip = false) {
  if (!g.attributes.normal) g.computeVertexNormals();
  const p = g.attributes.position, n = g.attributes.normal, base = B.P.length / 3;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    B.P.push(x, y, z); B.N.push(n.getX(i), n.getY(i), n.getZ(i));
    const c = typeof col === 'function' ? col(x, y, z) : col; B.C.push(c[0], c[1], c[2]);
    const a = typeof anim === 'function' ? anim(x, y, z, i) : anim || [0, 0, 0, 0]; B.A.push(a[0], a[1], a[2], a[3]);
  }
  const idx = g.index ? g.index.array : Array.from({ length: p.count }, (_, i) => i);
  for (let i = 0; i < idx.length; i += 3) {
    if (flip) B.I.push(base + idx[i], base + idx[i + 2], base + idx[i + 1]); else B.I.push(base + idx[i], base + idx[i + 1], base + idx[i + 2]);
  }
}
// grid surface: rows x cols points from fn(i, j) -> [x, y, z]; cols wrap around (closed loop). Normal = d/di x d/dj.
function gridGeo(rows, cols, fn, extra) {
  const P = [], I = [], X = [];
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) { const p = fn(i, j); P.push(p[0], p[1], p[2]); X.push(extra ? extra(i, j) : 0); }
  for (let i = 0; i + 1 < rows; i++) for (let j = 0; j < cols; j++) {
    const j1 = (j + 1) % cols, a = i * cols + j, b = (i + 1) * cols + j, c = i * cols + j1, d = (i + 1) * cols + j1;
    I.push(a, b, c, c, b, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex(I); g.computeVertexNormals();
  g.userData.extra = X;
  return g;
}
const mirrorX = g => { const c = g.clone(); c.applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)); c.userData = g.userData; return c; };
// lifting surface: stations [{x | y (span coordinate), le, chord, th, base}], airfoil loop [frac, yfac]
function surfaceGeo(stations, loop, vertical) {
  return gridGeo(stations.length, loop.length, (i, j) => {
    const s = stations[i], [f, yf] = loop[j], z = s.le + f * s.chord, off = yf * s.th;
    return vertical ? [off, s.span, z] : [s.span, s.base + off, z];
  });
}
const AIRFOIL = [[0, 0], [0.03, 0.55], [0.12, 0.9], [0.35, 1], [0.68, 0.7], [1, 0], [0.68, -0.35], [0.35, -0.55], [0.12, -0.5], [0.03, -0.3]];
const AIRFOIL_FAR = [[0, 0], [0.3, 1], [1, 0], [0.3, -0.5]];
const FINFOIL = [[0, 0], [0.1, 0.7], [0.35, 1], [0.7, 0.6], [1, 0], [0.7, -0.6], [0.35, -1], [0.1, -0.7]];
const FINFOIL_FAR = [[0, 0], [0.35, 1], [1, 0], [0.35, -1]];
function wingStation(x, close) {
  const le = x <= 1.95 ? -4.9 : -4.9 + (x - 1.95) * 0.53;
  const te = x <= 6.3 ? 2.7 + Math.max(0, x - 1.95) * 0.11 : lerp(3.18, 4.55, (x - 6.3) / (17.05 - 6.3));
  const th = close ? 0 : lerp(0.42, 0.1, clamp((x - 1.95) / 15.1, 0, 1));
  return { span: x, le, chord: te - le, th, base: 2.3 + Math.max(0, x - 1.95) * 0.096 };
}
const WING_TIP = wingStation(17.05);
function lathe(prof, segs, cx, cy, sq = 1) {   // prof [z, r, dy], ring around the z axis at (cx, cy + dy)
  return gridGeo(prof.length, segs, (i, j) => { const [z, r, dy] = prof[i], a = j / segs * Math.PI * 2; return [cx + r * Math.sin(a), cy + (dy || 0) + r * Math.cos(a) * sq, z]; });
}
function buildModel(far) {
  const B = builder();
  const segs = far ? 8 : 16;
  // fuselage (belly in livery c2)
  const fus = lathe(far ? FUS_FAR : FUS, segs, 0, YC, 1.03);
  addGeo(B, fus, WHITE, (x, y, z) => [0, 0, 0, (y - YC - fusAt(z)[1]) < -0.75 * Math.max(0.3, fusAt(z)[0]) ? 2 : 0]);
  if (!far) {
    // cockpit windows (dark strips on the nose) and the cabin window rows (emissive at night)
    const strip = (z0, z1, a0, a1) => gridGeo(2, 4, (i, j) => {
      const z = i ? z1 : z0, [r, cy] = fusAt(z), a = lerp(a0, a1, j / 3);
      return [(r + 0.025) * Math.sin(a), YC + cy + (r + 0.025) * Math.cos(a) * 1.03, z];
    });
    const st = g => { g.setIndex(Array.from(g.index.array).filter((_, k) => Math.floor(k / 6) % 4 !== 3)); return g; };   // open strip (no wrap quad)
    for (const sd of [-1, 1]) addGeo(B, st(strip(-18.55, -17.55, sd * 0.62, sd * 1.15)), DARK, null, sd < 0);
    addGeo(B, st(strip(-18.95, -18.5, -0.62, 0.62)), DARK);
    for (const sd of [-1, 1]) for (let z = -15.2; z < 9; z += 0.53) {
      if (Math.abs(z - -3.2) < 0.6 || Math.abs(z - 2.4) < 0.4) continue;   // over-wing exits
      const [r, cy] = fusAt(z), h = 0.42, x = Math.sqrt(Math.max(0, r * r - (h / 1.03) ** 2)) + 0.02;
      const g = new THREE.PlaneGeometry(0.24, 0.32); g.rotateY(sd * Math.PI / 2); g.translate(sd * x, YC + cy + h, z);
      addGeo(B, g, [0.05, 0.06, 0.08], [0, 0, 0, 3]);
    }
  }
  // wings (flap trailing edge on the inboard 12 m), sharklets
  const xs = far ? [0.5, 1.95, 6.3, 17.05, -1] : [0.5, 1.95, 4, 6.3, 9, 12, 12.02, 15, 17.05, -1];
  const ws = xs.map(x => (x < 0 ? wingStation(17.05, true) : wingStation(x)));
  const foil = far ? AIRFOIL_FAR : AIRFOIL;
  const wing = surfaceGeo(ws, foil);
  const flapAnim = (x, y, z, i) => {
    const st = Math.floor(i / foil.length), j = i % foil.length, s = ws[st];
    return foil[j][0] > 0.99 && s.span >= 1.9 && s.span <= 12.001 && !far ? [2, 0.32 * s.chord, 0, 0] : [0, 0, 0, 0];
  };
  addGeo(B, wing, WHITE, flapAnim, true);
  addGeo(B, mirrorX(wing), WHITE, flapAnim, false);
  const T = WING_TIP;
  const shark = surfaceGeo([0, 1.2, 2.3, 2.31].map((h, i) => ({ span: T.base + 0.05 + h, le: T.le + 0.3 + h * 0.55, chord: lerp(1.15, 0.45, h / 2.3), th: i === 3 ? 0 : 0.07 })), far ? FINFOIL_FAR : FINFOIL, true);
  shark.applyMatrix4(new THREE.Matrix4().makeTranslation(17.0, 0, 0));
  addGeo(B, shark, WHITE, [0, 0, 0, 1]);
  addGeo(B, mirrorX(shark), WHITE, [0, 0, 0, 1], true);
  // engines (nacelle in livery c1, fan face dark, reverser sleeve), pylons
  const z0 = -5.85, ey = 1.62;
  const nac = [[0, 0.86], [0.08, 0.98], [0.35, 1.05], [1.6, 1.06], [2.8, 0.98], [3.5, 0.82], [3.8, 0.62], [3.82, 0.5], [4.5, 0.42], [5.0, 0.12], [5.1, 0]].map(([d, r]) => [z0 + d, r]);
  const nacSegs = far ? 6 : 14;
  for (const sd of [-1, 1]) {
    const ex = sd * 5.75, g = lathe(far ? [nac[0], nac[3], nac[6], nac[9], nac[10]] : nac, nacSegs, ex, ey);
    addGeo(B, g, METAL, (x, y, z) => [z > z0 + 2.7 && z < z0 + 3.9 ? 3 : 0, z > z0 + 2.7 && z < z0 + 3.9 ? 1 : 0, 0, z < z0 + 3.79 ? 1 : 0]);
    const fan = new THREE.CircleGeometry(0.9, nacSegs); fan.rotateY(Math.PI); fan.translate(ex, ey, z0 + 0.22);
    addGeo(B, fan, [0.07, 0.07, 0.08], null);
    const pyl = new THREE.BoxGeometry(0.34, 0.9, 4.4); pyl.translate(ex, ey + 1.05, z0 + 3.2);
    addGeo(B, pyl, WHITE, null);
    if (!far) { const sp = new THREE.ConeGeometry(0.3, 0.55, 10); sp.rotateX(-Math.PI / 2); sp.translate(ex, ey, z0 + 0.05); addGeo(B, sp, [0.55, 0.56, 0.58], null); }
  }
  // vertical fin (livery c1) and horizontal stabiliser
  const finSt = [[5.1, 8.6, 6.9, 0.32], [8.5, 8.6 + 3.4 * 0.7, lerp(6.9, 2.4, 3.4 / 6.65), 0.24], [11.75, 13.26, 2.4, 0.12], [11.76, 13.27, 2.38, 0]];
  const fin = surfaceGeo((far ? [finSt[0], finSt[2], finSt[3]] : finSt).map(([y, le, c, th]) => ({ span: y, le, chord: c, th })), far ? FINFOIL_FAR : FINFOIL, true);
  addGeo(B, fin, WHITE, [0, 0, 0, 1]);
  const stab = surfaceGeo([[0.3, 12.6, 3.9, 0.2], [3.2, 12.6 + 2.9 * 0.62, lerp(3.9, 1.3, 2.9 / 5.9), 0.14], [6.2, 16.25, 1.3, 0.07], [6.21, 16.26, 1.28, 0]]
    .map(([x, le, c, th]) => ({ span: x, le, chord: c, th, base: 4.4 + Math.max(0, x - 0.3) * 0.105 })), far ? AIRFOIL_FAR : AIRFOIL);
  addGeo(B, stab, [0.78, 0.79, 0.81], null, true);
  addGeo(B, mirrorX(stab), [0.78, 0.79, 0.81], null, false);
  // landing gear (kind 1, amount = bay height): main legs + twin wheels, nose leg + twin wheels
  const gear = (geo, col, bay) => addGeo(B, geo, col, [1, bay, 0, 0]);
  const cyl = (r, h, x, y, z, segs2, axisX) => { const g = new THREE.CylinderGeometry(r, r, h, segs2); if (axisX) g.rotateZ(Math.PI / 2); g.translate(x, y, z); return g; };
  if (far) {
    for (const sd of [-1, 1]) { const b = new THREE.BoxGeometry(1.2, 1.1, 1.1); b.translate(sd * 3.8, 0.58, 0); gear(b, TYRE, 2.3); }
    const b = new THREE.BoxGeometry(0.7, 0.75, 0.75); b.translate(0, 0.38, -15.3); gear(b, TYRE, 1.75);
  } else {
    for (const sd of [-1, 1]) {
      gear(cyl(0.14, 1.95, sd * 3.8, 1.5, 0.05, 8), METAL, 2.35);
      for (const o of [-0.42, 0.42]) gear(cyl(0.57, 0.38, sd * 3.8 + o, 0.57, 0, 14, true), TYRE, 2.3);
    }
    gear(cyl(0.1, 1.5, 0, 1.0, -15.3, 8), METAL, 1.75);
    for (const o of [-0.2, 0.2]) gear(cyl(0.37, 0.24, o, 0.37, -15.3, 12, true), TYRE, 1.7);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(B.P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(B.N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(B.C, 3));
  g.setAttribute('aAnim', new THREE.Float32BufferAttribute(B.A, 4));
  g.setIndex(B.I);
  g.computeBoundingSphere();
  return g;
}
// per-aircraft light positions (model frame, A320) and kinds
const LIGHTS = [
  { p: [-17.1, 3.75, 3.5], k: 'navL' }, { p: [17.1, 3.75, 3.5], k: 'navR' }, { p: [0, 5.05, 17.45], k: 'navT' },
  { p: [-17.12, 3.78, 3.9], k: 'strobe' }, { p: [17.12, 3.78, 3.9], k: 'strobe' }, { p: [0, 5.1, 17.5], k: 'strobeT' },
  { p: [0, 5.65, -2], k: 'beacon' }, { p: [0, 1.45, 1.5], k: 'beacon2' },
  { p: [-3.4, 2.05, -3.4], k: 'land' }, { p: [3.4, 2.05, -3.4], k: 'land' }, { p: [0, 1.85, -15.1], k: 'taxi' },
];
const NL = LIGHTS.length;

// ------------------------------------------------------------------------------------------------ materials
const BODY_VS_PARS = /* glsl */`
attribute vec4 aAnim;
attribute vec4 iAnim;    // gear 0..1, flaps 0..1, reverser 0..1, cabin light 0..1
attribute vec3 iCol1;
attribute vec3 iCol2;
varying float vEmis;
`;
const BODY_VS_MAIN = /* glsl */`
{
  float k = aAnim.x;
  if (k > 0.5 && k < 1.5) {                       // landing gear: telescopes into the bay, hidden when up
    transformed.y = mix(aAnim.y, transformed.y, iAnim.x);
    if (iAnim.x < 0.03) transformed = vec3(0.0, 3.4, -2.0);
  } else if (k > 1.5 && k < 2.5) {                // flap trailing edge rotates down about the hinge line
    float fa = iAnim.y * 0.6;
    transformed.y -= aAnim.y * sin(fa);
    transformed.z += aAnim.y * (cos(fa) - 1.0) + iAnim.y * 0.35;
  } else if (k > 2.5) {                           // thrust reverser sleeve translates aft
    transformed.z += iAnim.z * 0.85 * aAnim.y;
  }
}
`;
function makeBodyMaterial() {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.08, envMapIntensity: 0.8 });
  const atm = THREE.Material.prototype.onBeforeCompile;   // sky.js atmosphere injection (aerial perspective, shadows)
  m.onBeforeCompile = function (sh, r) {
    atm.call(this, sh, r);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + BODY_VS_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + BODY_VS_MAIN)
      .replace('#include <color_vertex>', `#include <color_vertex>
#ifdef USE_COLOR
  if (aAnim.w > 0.5 && aAnim.w < 1.5) vColor.rgb = iCol1; else if (aAnim.w > 1.5 && aAnim.w < 2.5) vColor.rgb = iCol2;
#endif
  vEmis = aAnim.w > 2.5 ? iAnim.w : 0.0;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vEmis;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vec3(2.4, 1.6, 0.85) * vEmis;');
  };
  m.customProgramCacheKey = () => 'airtraffic-body';
  m.userData.atmWrapped = true;
  return m;
}
function makeInstanced(geo, mat) {
  const g = geo;
  g.setAttribute('iAnim', new THREE.InstancedBufferAttribute(new Float32Array(MAXI * 4), 4).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('iCol1', new THREE.InstancedBufferAttribute(new Float32Array(MAXI * 3), 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('iCol2', new THREE.InstancedBufferAttribute(new Float32Array(MAXI * 3), 3).setUsage(THREE.DynamicDrawUsage));
  const m = new THREE.InstancedMesh(g, mat, MAXI);
  m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  m.count = 0; m.frustumCulled = false;
  return m;
}
const LIGHT_VS = /* glsl */`
attribute vec4 aCol;           // HDR rgb, size (m)
uniform float uScale, uMinPx;
varying vec3 vCol;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  vec3 toCam = cameraPosition - position;
  float dist = max(length(toCam), 0.5);
  float px = aCol.w * uScale / dist;
  vCol = aCol.rgb * pow(clamp(px / uMinPx, 0.12, 1.0), 0.5);   // sub-pixel lights: kept at the minimum size, dimmed gently
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  mv.xyz *= max(0.0, 1.0 - 1.5 / dist);       // pull towards the camera: in front of the airframe it sits on
  gl_Position = projectionMatrix * mv;
  gl_PointSize = dot(vCol, vCol) < 1e-6 ? 0.0 : clamp(px, uMinPx, 128.0);
  #ifdef USE_FOG
  vAtmView = mv.xyz;
  #endif
  #include <logdepthbuf_vertex>
}`;
const LIGHT_FS = /* glsl */`
varying vec3 vCol;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float g = exp(-r2 * 5.0) + 0.08 * (1.0 - r2);
  gl_FragColor = vec4(vCol * g, 1.0);
  #if defined( USE_FOG ) && defined( ATM_U )
  if (atmFogSea.y > 0.001 || atmDeck.z > 0.001) {
    vec3 o = vAtmView * mat3(viewMatrix); float d = length(o);
    gl_FragColor.rgb *= clamp(atmWxFog(vec3(1.0), cameraPosition, o, d, 1.0) - atmWxFog(vec3(0.0), cameraPosition, o, d, 1.0), 0.0, 1.0);
  }
  #endif
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// ------------------------------------------------------------------------------------------------ rendering
const _lp = new V3(), _fw = new V3(), _tc = new V3();
function render(now) {
  const nf = ctx.timeOfDay?.nightFactor ?? 0, nI = smooth(0.05, 0.6, nf), cam = ctx.camera.position;
  let nN = 0, nF = 0, nl = 0;
  const lp = lightPts.geometry.attributes.position, lc = lightPts.geometry.attributes.aCol;
  for (const f of flights) {
    const d = cam.distanceTo(f.pos);
    if (d > 40000) continue;
    const mesh = d < LOD_NEAR ? nearMesh : farMesh, idx = d < LOD_NEAR ? nN++ : nF++;
    if (idx >= MAXI) continue;
    _e.set(f.pitch, -f.hdg, -f.bank, 'YXZ'); _q.setFromEuler(_e);
    _s.set(...f.type.s);
    _m.compose(f.pos, _q, _s);
    mesh.setMatrixAt(idx, _m);
    const g = mesh.geometry.attributes;
    g.iAnim.setXYZW(idx, f.gear, f.flaps, f.rev, f.eng || f.kind !== 'park' ? f.cabin : f.cabin * 0.35);
    g.iCol1.setXYZ(idx, ...f.liv.c1); g.iCol2.setXYZ(idx, ...f.liv.c2);
    // lights
    if (d > 30000 || nl + NL > lp.count) continue;
    const L_ = f.lights, t = now + f.seed * 3;
    const strobe = L_.strobe && ((t % 1.2) < 0.05 || ((t % 1.2) > 0.14 && (t % 1.2) < 0.19));
    const beacon = L_.beacon ? Math.max(0, 1 - ((t + 0.5) % 1.1) / 0.18) : 0;
    _fw.set(Math.sin(f.hdg) * Math.cos(f.pitch), Math.sin(f.pitch), -Math.cos(f.hdg) * Math.cos(f.pitch));
    _tc.copy(cam).sub(f.pos).normalize();
    const facing = Math.max(0, _fw.dot(_tc)), beam = facing ** 6 * 0.88 + 0.12;
    const dayN = lerp(0.25, 1, nI), dayB = lerp(0.6, 1, nI);
    for (let k = 0; k < NL; k++) {
      const Ld = LIGHTS[k];
      let r = 0, gg = 0, b = 0, size = 0.8;
      switch (Ld.k) {
        case 'navL': if (L_.nav) { r = 7; gg = 0.3; b = 0.2; r *= dayN; gg *= dayN; b *= dayN; } break;
        case 'navR': if (L_.nav) { r = 0.4 * dayN; gg = 7 * dayN; b = 2.2 * dayN; } break;
        case 'navT': if (L_.nav) { r = 6 * dayN; gg = 5.8 * dayN; b = 5.2 * dayN; } break;
        case 'strobe': case 'strobeT': if (strobe) { r = gg = 16 * dayB; b = 17 * dayB; size = 1.6; } break;
        case 'beacon': case 'beacon2': if (beacon > 0) { r = 9 * beacon * dayB; gg = 0.4 * beacon * dayB; b = 0.25 * beacon * dayB; size = 1.0; } break;
        case 'land': if (L_.land) { const k2 = beam * lerp(0.35, 1, nI); r = 26 * k2; gg = 25 * k2; b = 22 * k2; size = 1.3 + 2.2 * facing ** 4; } break;
        case 'taxi': if (L_.taxi && f.gear > 0.9) { const k2 = beam * lerp(0.2, 1, nI); r = 9 * k2; gg = 8.6 * k2; b = 7.6 * k2; size = 0.8; } break;
      }
      if (r + gg + b <= 0.001) continue;
      _lp.set(Ld.p[0] * _s.x, Ld.p[1] * _s.y, Ld.p[2] * _s.z).applyMatrix4(_m);
      lp.setXYZ(nl, _lp.x, _lp.y, _lp.z); lc.setXYZW(nl, r, gg, b, size); nl++;
    }
  }
  for (const m of [nearMesh, farMesh]) {
    const c = m === nearMesh ? Math.min(nN, MAXI) : Math.min(nF, MAXI);
    m.count = c;
    if (c) { m.instanceMatrix.needsUpdate = true; for (const k of ['iAnim', 'iCol1', 'iCol2']) m.geometry.attributes[k].needsUpdate = true; }
  }
  lightPts.geometry.setDrawRange(0, nl);
  if (nl) { lp.needsUpdate = true; lc.needsUpdate = true; }
  const U = lightMat.uniforms, r = ctx.renderer;
  U.uScale.value = r.domElement.height * (ctx.perf?.renderScale ?? 1) / (2 * Math.tan(ctx.camera.fov * DEG / 2));
  U.uMinPx.value = 3.0 * (ctx.perf?.renderPR?.() ?? r.getPixelRatio());
}

// ------------------------------------------------------------------------------------------------ player collision
const _inv = new THREE.Matrix4();
function collide() {
  const p = ctx.plane, g = ctx.game;
  if (!p?.alive || !g?.mode || g.paused || ctx.photo?.active) return;
  for (const f of flights) {
    if (p.pos.distanceToSquared(f.pos) > 60 * 60) continue;
    _e.set(f.pitch, -f.hdg, -f.bank, 'YXZ'); _q.setFromEuler(_e); _s.set(...f.type.s);
    _m.compose(f.pos, _q, _s); _inv.copy(_m).invert();
    _v.copy(p.pos).applyMatrix4(_inv);
    const m = 3.5, { x, y, z } = _v, ax = Math.abs(x);
    const hitFus = ax < 2.1 + m && Math.abs(y - YC) < 2.1 + m && z > -20.4 - m && z < 17.3 + m;
    const hitWing = ax < 17.2 + m && y > 1.2 - m * 0.5 && y < 4.0 + m * 0.5 && z > -4.9 + 0.53 * Math.max(0, ax - 2) - m && z < 4.6 + m;
    const hitFin = ax < 0.4 + m && y > 5 && y < 11.8 + m && z > 8.5 - m && z < 15.7 + m;
    if (hitFus || hitWing || hitFin) { ctx.crash?.(`Collision with ${f.call}!`); return; }
  }
}

// ================================================================================================ module API
export async function init() {
  if (OFF) return;
  const w = ctx.world;
  if (!w?.RUNWAY) return;
  R = w.RUNWAY; L = R.length; ELEV = R.elev;
  dir = R.b.clone().sub(R.a).setY(0).normalize(); nrm = new V3(-dir.z, 0, dir.x);
  FA = w.ll2world(...F_A); Fdir = w.ll2world(...F_B).sub(FA).setY(0).normalize(); Fn = new V3(-Fdir.z, 0, Fdir.x);
  TH = makeTH(w);
  buildRoutes();
  bodyMat = makeBodyMaterial();
  nearMesh = makeInstanced(buildModel(false), bodyMat); nearMesh.name = 'airtrafficNear';
  farMesh = makeInstanced(buildModel(true), bodyMat); farMesh.name = 'airtrafficFar';
  const applyQ = () => { nearMesh.castShadow = !!(lv().shadows && ctx.quality?.shadows !== false); farMesh.castShadow = false; };
  applyQ();
  ctx.onQualityChange?.push(applyQ);
  ctx.scene.add(nearMesh, farMesh);
  const lg = new THREE.BufferGeometry(), NLMAX = MAXI * NL;
  lg.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(NLMAX * 3), 3).setUsage(THREE.DynamicDrawUsage));
  lg.setAttribute('aCol', new THREE.Float32BufferAttribute(new Float32Array(NLMAX * 4), 4).setUsage(THREE.DynamicDrawUsage));
  lg.setDrawRange(0, 0);
  lightMat = new THREE.ShaderMaterial({
    vertexShader: LIGHT_VS, fragmentShader: LIGHT_FS,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uScale: { value: 500 }, uMinPx: { value: 2 } }]),
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: true,
  });
  lightPts = new THREE.Points(lg, lightMat);
  lightPts.name = 'airtrafficLights'; lightPts.frustumCulled = false; lightPts.renderOrder = -6;   // like the airport lights: clouds cover them
  ctx.scene.add(lightPts);
  enabled = true;
  seed();
  render(0);
  ctx.resetHooks?.push(() => { if (!flights.some(f => f.kind !== 'park')) { spawnArrival({ remain: rnd(8000, 11000) }); schedT = rnd(30, 50); } });
  ctx.airtraffic = {
    flights, stands, spawnArrival, startDeparture, goAround, cam: null,
    stats: () => ({ flights: flights.map(f => ({ id: f.id, call: f.call, type: f.type.id, kind: f.kind, phase: f.plan?.[f.k]?.name || 'park', v: +f.v.toFixed(1), agl: +(f.pos.y - groundY(f.pos.x, f.pos.z)).toFixed(1), rwy: f.rwy })), near: nearMesh.count, far: farMesh.count, lights: lightPts.geometry.drawRange.count }),
    minClearance,
    get simT() { return simT; },
    timeScale: 1,
  };
}
// lowest terrain clearance (m) along every air path (tests): [{ name, min, at }]
function minClearance() {
  const out = [];
  const f = newFlight('arr', 0);
  const check = (name, P) => {
    let min = Infinity, at = null;
    for (let i = 0; i < P.n; i++) if (!P.g[i]) {
      const xs = toRw(P.x[i], P.z[i]);
      if (xs[0] > -800 && xs[0] < L + 800 && Math.abs(xs[1]) < 200) continue;   // runway area
      let h = -Infinity;
      for (const [ox, oz] of [[0, 0], [300, 0], [-300, 0], [0, 300], [0, -300]]) h = Math.max(h, ctx.world.heightAt(P.x[i] + ox, P.z[i] + oz));
      const c = P.y[i] - h; if (c < min) { min = c; at = [Math.round(P.x[i]), Math.round(P.z[i]), Math.round(P.y[i])]; }
    }
    out.push({ name, min: Math.round(min), at });
  };
  check('approach', arrivalPlan(f)[0].path);
  f.stand = 3; check('dep26', departurePlan(f, 26)[5].path); check('dep08', departurePlan(f, 8)[5].path);
  { const [x, z] = rw(L + 1500, 0); f.pos.set(x, ELEV + 90, z); } f.hdg = Math.atan2(-dir.x, dir.z); f.v = 70;
  check('goaround', goAroundPlan(f)[0].path);
  return out;
}

export function update(dt, now) {
  if (!enabled) return;
  const c = ctx.airtraffic.cam;   // debug / test camera (before the simulation: LOD, light beams, smoke distance)
  if (c) { const cam = ctx.camera; if (typeof c === 'function') c(cam); else { cam.position.copy(c.p); cam.lookAt(c.look); } cam.updateMatrixWorld(); }
  const g = ctx.game, frozen = (g?.paused && g?.mode) || ctx.photo?.active;
  const sdt = frozen ? 0 : dt * (ctx.airtraffic.timeScale || 1);
  if (sdt > 0) {
    simT += sdt;
    const n = Math.ceil(sdt / 0.05), h = sdt / n;
    for (let k = 0; k < n; k++) {
      for (let i = flights.length - 1; i >= 0; i--) { const f = flights[i]; if (f.plan) step(f, h); }
      schedule(h);
    }
    const nf = ctx.timeOfDay?.nightFactor ?? 0;
    for (const f of flights) systems(f, sdt, nf);
    updateRadio(dt);
    collide();
  }
  render(simT);
}
