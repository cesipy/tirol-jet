// Free-fall bombs, enemy target sites, explosions, terrain craters, CCIP bomb sight.
// Optional module (auto-loaded by main.js): export init() + update(dt, now).
// Key: V = drop a bomb (alternating left/right pylon). 6 bombs, refilled on respawn and slowly over time.
//      N = bomb type GP (one Mk-82-ish blast) / CLU (cluster dispenser: opens CLU_BURST_T s before impact and scatters
//          12-16 bomblets over a CLU_R disc around the CCIP point; each bomblet is a small blast + crater).
//      The CCIP solution is the same for both: the bomblets get symmetric horizontal kicks sized so they land on the disc,
//      so the predicted dispenser impact is the pattern centre. ccip.radius = the ground circle hud.js draws.
//      N cycles GP -> CLU -> FAEB (fuel-air explosive bomb, faeb.js): ONE on the centreline pylon per sortie (no reload in the
//          air: respawn or the LOWI ground service), its own drag in the CCIP; destroys every enemy ground unit / site / heli
//          < 300 m AGL within FAEB.killR; impact countdown + BLAST DANGER (jet within FAEB.dangerR of the predicted / actual
//          impact until the shock front passed it); when the front (faeb.js shockRadius) reaches the jet: camera shake +
//          turbulence + velocity / rate kick (ctx.flightFx, flight.js) and, very close, airframe damage (ctx.player).
//
// Target sites: 10 fictional enemy installations (radar, fuel depot, drone pad, SAM site, supply bunker) placed in
// open fields, gravel beds and mountain slopes away from the towns. Registered in ctx.targets (kind 'ground'),
// so cannon / missiles can damage them too. Destroyed sites stay as burnt wreckage with a smoke column.
// Bombs never destroy the real buildings (buildings.js, collisions unchanged) — craters go on the terrain; scorch areas,
// fires, burnt trees and cosmetic soot / blown windows on houses come from damage.js (ctx.damage.blast).
// Explosion visuals (fireball, smoke, debris, flash, ground shock, camera shake) come from blast.js (ctx.blast): one call per GP
// impact (kind 'he'), one call per cluster pattern (kind 'cluster' with the predicted bomblet points). bombs.js keeps the sound,
// craters, damage and target hits, and falls back to its own (older) visuals + shake when blast.js is not loaded.
//
// Debug / screenshots:  ?autobomb[=siteIndex]  drops a stick of test bombs onto a site ~1 s after the start,
//                       &bombcam               parks the camera near that site,
//                       &bombfast=N            runs this module's simulation N× faster (slow headless renderers).
import { ctx, THREE, DEG } from './ctx.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { FAEB, nextMode, shockRadius, shockArrival, shockEffect, faebCatches } from './faeb.js';
import { L } from './i18n.js';

const V3 = THREE.Vector3;
// ---- tuning
const MAX_BOMBS = 6, RELOAD_T = 25, DROP_CD = 0.3;
// release: bomb starts at the pylon with exactly the jet's velocity; the ejector rack adds EJECT_V along the jet's local
// down (captured once, in world space, at release) spread over the first EJECT_T s. After that: pure ballistics
// (gravity along world −Y + drag opposite the airspeed, ctx.wind). Bombs and the CCIP predictor share stepBomb() with a
// fixed step SIM_H, so the CCIP is exact for banked / inverted / climbing releases.
const EJECT_V = 1.3, EJECT_T = 0.2, SIM_H = 0.02;
const FULL_R = 70, MAX_R = 160;                        // blast: full damage radius, zero-damage radius (m)
const BLAST_VIS = 1.7;                                 // fireball / shock ring / dust scale (follows the radii)
const GRAV = 9.81, DRAG_K = 4.5e-5;                    // Mk-82-ish: 0.5·ρ·Cd·A/m  (per metre)
const MAX_CRATERS = 96, CRATER_HALF = 29;              // decal half-size (m) at reference impact energy (rim ≈ 0.75·half)
const SHAKE_RANGE = 2200;
const CLU_BURST_T = 2.4, CLU_R = 105, CLU_MIN_T = 0.6;  // cluster: opens this long before impact (never before CLU_MIN_T after release), pattern radius (m)
const SUB_R = 60, SUB_DMG = 50, SUB_HIT_R = 30;         // bomblet: site damage radius / max damage, radius for air / vehicle targets
// HDR glow gains (linear, before tone mapping): graphics.js only blooms luminance above ~1.4. FLASH_HDR scales the additive flash sprites,
// HOT_HDR the white-hot phase of glow particles (fireball, embers, cook-off streaks, wreckage fires). Both get an extra boost from night().
// Much higher values wash the orange fire out to white (ACES desaturates), so keep them moderate.
const FLASH_HDR = 4.2, HOT_HDR = 3.2;
const PYLON = [new V3(2.2, -0.8, 1), new V3(-2.2, -0.8, 1)];   // jet-local (right, up, back)
const PYLON_C = new V3(0, -1.66, 0.75);                         // centreline station under the intake trunk (FAEB)
const Q = new URLSearchParams(location.search);
const AUTO = Q.has('autobomb'), AUTO_SITE = Q.get('autobomb'), BOMBCAM = Q.has('bombcam');
let FAST = Math.max(1, +Q.get('bombfast') || 1);

// Sites (world metres, x = east, z = south). Chosen offline: ≥ 600 m from every town centre in world.places,
// ≥ 250 m from the nearest OSM building, < 15 % forest, low relief (checked on the orthophoto).
const SITE_DEFS = [
  { name: 'Fuel Depot Inn-West', tag: 'FUEL', kind: 'fuel', x: -12858, z: 2163 },        // fields between Völs and Kematen
  { name: 'Radar Nordkette', tag: 'RADAR', kind: 'radar', x: -6636, z: -4130 },           // scree slope below Hafelekar, ~2030 m
  { name: 'Drone Pad Gleirschtal', tag: 'DRONE', kind: 'drone', x: -8702, z: -11018 },    // gravel river bed, Karwendel
  { name: 'Supply Bunker Halltal', tag: 'BUNKER', kind: 'bunker', x: -104, z: -6012 },    // meadow in the Halltal, ~1600 m
  { name: 'Fuel Depot Gnadenwald-East', tag: 'FUEL', kind: 'fuel', x: 10814, z: -4917 },  // fields east of the Gnadenwald terrace
  { name: 'Drone Pad Volders', tag: 'DRONE', kind: 'drone', x: 6778, z: -1402 },          // Inn valley fields north of the river
  { name: 'SAM Site Rinn', tag: 'SAM', kind: 'sam', x: 1904, z: 2653 },                   // meadows on the Rinn/Tulfes terrace
  { name: 'Radar Patscherkofel', tag: 'RADAR', kind: 'radar', x: -450, z: 7346 },         // alpine slope, ~2020 m
  { name: 'SAM Site Lizum', tag: 'SAM', kind: 'sam', x: 10159, z: 9693 },                 // alpine meadow towards the Wattener Lizum
  { name: 'Supply Bunker Mutters', tag: 'BUNKER', kind: 'bunker', x: -6772, z: 7234 },    // forest clearing above Mutters
];

// ---- temporaries
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _e = new V3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const NEGZ = new V3(0, 0, -1), AXZ = new V3(0, 0, 1), AXY = new V3(0, 1, 0);
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = THREE.MathUtils.clamp;
const night = () => clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);

// ---- state
let faebStock = FAEB.max;
const faebEvents = [];   // live FAEB bursts: {p, t, d, hit, passed}
const faebState = { danger: false, dangerDist: 0, tti: -1, events: faebEvents, last: null, hits: 0 };
let stock = MAX_BOMBS, reloadT = 0, dropCd = 0, side = 0, simT = 0, prevAlive = true, killed = 0, autoT = -1, autoDone = false;
const sites = [], bombs = [], craters = [], debris = [], sprites = [], shakes = [];
let craterIdx = 0, spriteIdx = 0, debrisIdx = 0;
const ccip = { valid: false, p: new V3(), t: 0, onTarget: null, radius: FULL_R, mode: 'GP' };
let mode = 'GP';   // 'GP' | 'CLU' | 'FAEB' (key N cycles)
let cluSeq = 0;   // dispenser id (bomblets of one pattern share it)
const subs = [], clusters = [];   // bomblets in flight; open dispensers waiting for their first bomblet impact (one damage.js blast each)
const railBombs = [];
let siteGroup, fxGroup;

// =====================================================================
// Terrain helpers: exact height of the rendered terrain triangles (world.heightAt is bilinear,
// the mesh is split along the b–c diagonal), so decals sit right on the surface.
// =====================================================================
function triHeight(x, z) {
  const w = ctx.world, W = w.W, H = w.H, hts = w.hts;
  let fi = (x - w.X0) / w.cell - 0.5, fj = (z - w.Z0) / w.cell - 0.5;
  fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
  const h00 = hts[k], h10 = hts[k + 1], h01 = hts[k + W], h11 = hts[k + W + 1];
  return a + b <= 1 ? h00 + a * (h10 - h00) + b * (h01 - h00) : h11 + (1 - a) * (h01 - h11) + (1 - b) * (h10 - h11);
}
const groundAt = (x, z) => {
  const t = ctx.buildingTopAt ? ctx.buildingTopAt(x, z) : -Infinity;   // roofs: detonate on top (no damage to the building)
  const g = triHeight(x, z);
  return t > g ? t : g;
};

// grid mesh (N×N quads) that is re-draped onto the terrain at (cx, cz), rotated by ang
function decalGeometry(N) {
  const g = new THREE.BufferGeometry(), n = N + 1;
  const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), idx = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = j * n + i; uv[2 * k] = i / N; uv[2 * k + 1] = 1 - j / N; }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const a = j * n + i, b = a + 1, c = a + n, d = c + 1; idx.push(a, c, b, b, c, d);
  }
  const pa = new THREE.BufferAttribute(pos, 3); pa.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pa); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.setIndex(idx);
  g.userData.N = N;
  return g;
}
function drape(mesh, cx, cz, half, ang, lift) {
  const g = mesh.geometry, N = g.userData.N, n = N + 1, pos = g.attributes.position.array;
  const c = Math.cos(ang), s = Math.sin(ang), h0 = triHeight(cx, cz);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const u = (i / N * 2 - 1) * half, v = (j / N * 2 - 1) * half;
    const x = cx + u * c - v * s, z = cz + u * s + v * c, h = triHeight(x, z);
    const gx = triHeight(x + 1, z) - h, gz = triHeight(x, z + 1) - h;   // lift along the normal ≈ vertical lift·√(1+slope²)
    const k = 3 * (j * n + i);
    pos[k] = x - cx; pos[k + 1] = h - h0 + lift * Math.sqrt(1 + gx * gx + gz * gz); pos[k + 2] = z - cz;
  }
  g.attributes.position.needsUpdate = true; g.computeBoundingSphere();
  mesh.position.set(cx, h0, cz); mesh.updateMatrix(); mesh.updateMatrixWorld();
}

// =====================================================================
// Canvas textures
// =====================================================================
function canvas(n) { const c = document.createElement('canvas'); c.width = c.height = n; return [c, c.getContext('2d')]; }
function tex(c) { const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t; }
// scorch / crater decal. pit = draw the crater bowl + ejecta ring
function scorchTexture(pit) {
  const N = 256, [c, x] = canvas(N), m = N / 2;
  // burnt ground, irregular
  for (let i = 0; i < 70; i++) {
    const a = Math.random() * 6.283, r = Math.random() * N * 0.22, px = m + Math.cos(a) * r, py = m + Math.sin(a) * r, rr = rnd(0.12, 0.28) * N;
    const g = x.createRadialGradient(px, py, 0, px, py, rr);
    g.addColorStop(0, 'rgba(18,14,11,0.30)'); g.addColorStop(1, 'rgba(18,14,11,0)');
    x.fillStyle = g; x.fillRect(0, 0, N, N);
  }
  // radial blast streaks
  x.lineCap = 'round';
  for (let i = 0; i < 90; i++) {
    const a = Math.random() * 6.283, r0 = N * rnd(0.08, 0.2), r1 = N * rnd(0.28, 0.49);
    x.strokeStyle = `rgba(${10 + Math.random() * 20 | 0},${8 + Math.random() * 14 | 0},6,${rnd(0.08, 0.28)})`; x.lineWidth = rnd(1.5, 6);
    x.beginPath(); x.moveTo(m + Math.cos(a) * r0, m + Math.sin(a) * r0); x.lineTo(m + Math.cos(a) * r1, m + Math.sin(a) * r1); x.stroke();
  }
  if (pit) {
    // ejecta: lighter dug-up soil clods
    for (let i = 0; i < 700; i++) {
      const a = Math.random() * 6.283, r = N * (0.17 + Math.pow(Math.random(), 1.8) * 0.3), s = rnd(0.5, 1.8) * (1.4 - r / N);
      const l = 42 + Math.random() * 50 | 0;
      x.fillStyle = `rgba(${l + 22},${l + 10},${l - 6},${rnd(0.45, 0.9)})`;
      x.beginPath(); x.arc(m + Math.cos(a) * r, m + Math.sin(a) * r, s, 0, 7); x.fill();
    }
    const rim = x.createRadialGradient(m, m, N * 0.1, m, m, N * 0.24);
    rim.addColorStop(0, 'rgba(95,78,58,0)'); rim.addColorStop(0.55, 'rgba(104,86,62,0.6)'); rim.addColorStop(1, 'rgba(95,78,58,0)');
    x.fillStyle = rim; x.fillRect(0, 0, N, N);
    // bowl: churned earth (the depth itself is real geometry lit by the sun), charred at the bottom
    const bowl = x.createRadialGradient(m, m, 0, m, m, N * 0.19);
    bowl.addColorStop(0, 'rgba(34,28,22,1)'); bowl.addColorStop(0.45, 'rgba(66,53,39,1)'); bowl.addColorStop(0.8, 'rgba(88,72,52,0.95)'); bowl.addColorStop(1, 'rgba(95,78,58,0)');
    x.fillStyle = bowl; x.beginPath(); x.arc(m, m, N * 0.19, 0, 7); x.fill();
    for (let i = 0; i < 420; i++) {   // clods, stones and roots in the freshly dug soil
      const a = Math.random() * 6.283, r = N * 0.17 * Math.sqrt(Math.random()), l = 28 + Math.random() * 50 | 0;
      x.fillStyle = `rgba(${l + 18},${l + 8},${l - 4},${rnd(0.35, 0.8)})`;
      x.beginPath(); x.arc(m + Math.cos(a) * r, m + Math.sin(a) * r, rnd(0.5, 1.6), 0, 7); x.fill();
    }
  }
  // soft outer edge
  x.globalCompositeOperation = 'destination-in';
  const e = x.createRadialGradient(m, m, N * 0.25, m, m, N * 0.5);
  e.addColorStop(0, 'rgba(0,0,0,1)'); e.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = e; x.fillRect(0, 0, N, N);
  return tex(c);
}
// site pad (gravel / concrete / asphalt with markings)
function padTexture(kind) {
  const N = 256, [c, x] = canvas(N), m = N / 2;
  const base = { fuel: [150, 146, 136], radar: [146, 142, 130], drone: [70, 72, 74], sam: [158, 146, 118], bunker: [128, 118, 98] }[kind];
  const inset = 18;
  x.fillStyle = `rgb(${base})`;
  if (kind === 'sam') { x.beginPath(); for (let i = 0; i < 6; i++) { const a = i / 6 * 6.283 + 0.52; x.lineTo(m + Math.cos(a) * (m - inset), m + Math.sin(a) * (m - inset)); } x.fill(); }
  else x.fillRect(inset, inset, N - 2 * inset, N - 2 * inset);
  // gravel noise
  x.globalCompositeOperation = 'source-atop';
  for (let i = 0; i < 2600; i++) {
    const l = rnd(-28, 28) | 0;
    x.fillStyle = `rgba(${base[0] + l},${base[1] + l},${base[2] + l},0.6)`;
    x.fillRect(Math.random() * N, Math.random() * N, rnd(1, 3), rnd(1, 3));
  }
  for (let i = 0; i < 10; i++) {   // stains / tyre tracks
    x.fillStyle = 'rgba(30,26,20,0.18)'; x.beginPath(); x.ellipse(rnd(40, 216), rnd(40, 216), rnd(8, 22), rnd(5, 12), rnd(0, 3), 0, 7); x.fill();
  }
  x.globalCompositeOperation = 'source-over';
  x.lineWidth = 3;
  if (kind === 'drone') {
    // hazard border + landing circle + launch line
    x.setLineDash([10, 10]); x.strokeStyle = '#f2c21a'; x.lineWidth = 6; x.strokeRect(inset + 5, inset + 5, N - 2 * inset - 10, N - 2 * inset - 10); x.setLineDash([]);
    x.strokeStyle = '#f2c21a'; x.lineWidth = 5; x.beginPath(); x.arc(m, m + 20, 44, 0, 7); x.stroke();
    x.strokeStyle = '#eeeeee'; x.lineWidth = 7; x.beginPath(); x.moveTo(m - 18, m + 2); x.lineTo(m - 18, m + 38); x.moveTo(m + 18, m + 2); x.lineTo(m + 18, m + 38); x.moveTo(m - 18, m + 20); x.lineTo(m + 18, m + 20); x.stroke();
    x.strokeStyle = '#ffffff'; x.lineWidth = 4; x.setLineDash([14, 10]); x.beginPath(); x.moveTo(m, inset + 10); x.lineTo(m, m - 34); x.stroke(); x.setLineDash([]);
  } else if (kind === 'fuel') {
    x.strokeStyle = 'rgba(60,58,52,0.9)'; x.lineWidth = 8; x.strokeRect(inset + 4, inset + 4, N - 2 * inset - 8, N - 2 * inset - 8);
    x.fillStyle = 'rgba(25,22,18,0.35)'; for (const [px, py] of [[78, 90], [150, 90], [114, 160]]) { x.beginPath(); x.arc(px, py, 30, 0, 7); x.fill(); }
  } else if (kind === 'radar') {
    x.strokeStyle = 'rgba(230,60,40,0.9)'; x.lineWidth = 5; x.beginPath(); x.arc(m, m, 30, 0, 7); x.stroke();
    x.strokeStyle = 'rgba(255,255,255,0.8)'; x.lineWidth = 3; x.strokeRect(inset + 10, inset + 10, N - 2 * inset - 20, N - 2 * inset - 20);
  } else if (kind === 'sam') {
    x.strokeStyle = 'rgba(60,50,35,0.5)'; x.lineWidth = 6;
    for (let i = 0; i < 4; i++) { const a = i / 4 * 6.283 + 0.785; x.beginPath(); x.moveTo(m, m); x.lineTo(m + Math.cos(a) * 95, m + Math.sin(a) * 95); x.stroke(); }
  } else if (kind === 'bunker') {
    x.fillStyle = 'rgba(95,88,74,0.9)'; x.fillRect(m - 22, m, 44, m - inset);
  }
  // soft edge
  x.globalCompositeOperation = 'destination-in';
  const e = x.createRadialGradient(m, m, N * 0.36, m, m, N * 0.5);
  e.addColorStop(0, 'rgba(0,0,0,0.95)'); e.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = e; x.fillRect(0, 0, N, N);
  return tex(c);
}
function glowTexture(stops) {
  const [c, x] = canvas(64);
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32); stops.forEach(([o, s]) => g.addColorStop(o, s));
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
}
function smokeTexture() {
  const [c, x] = canvas(128);
  for (let i = 0; i < 16; i++) {
    const a = Math.random() * 6.28, r = Math.random() * 26, px = 64 + Math.cos(a) * r, py = 64 + Math.sin(a) * r, rr = 22 + Math.random() * 22;
    const g = x.createRadialGradient(px, py, 0, px, py, rr);
    g.addColorStop(0, 'rgba(255,255,255,0.32)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  }
  x.globalCompositeOperation = 'destination-in';
  const m = x.createRadialGradient(64, 64, 20, 64, 64, 63); m.addColorStop(0, 'rgba(0,0,0,1)'); m.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = m; x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

// =====================================================================
// Particles: one GPU-animated ring buffer (fireballs, dust, smoke columns, embers).
// glow particles start white-hot (HDR → bloom) and cool into their colour over coolT seconds.
// position(t) = p0 + v0·(1-e^(-k t))/k + wind·t + ½·acc·t²·ŷ
// =====================================================================
const MAXP = 16000;
const pPos = new Float32Array(MAXP * 3), pVel = new Float32Array(MAXP * 3), pData = new Float32Array(MAXP * 4),
  pCol = new Float32Array(MAXP * 4), pMisc = new Float32Array(MAXP * 4);
let pHead = 0, pFrameStart = 0, pEmitted = 0, pMat, pAttrs;
// particle budget 0.35..1 from ctx.quality (performance module, optional): string 'low'|'medium'|'high',
// or an object {particles: 0..1 | 'low'.., level: 'low'..}. On low quality a share of the particles is skipped.
let partQ = 1;
function qualityFactor() {
  const q = ctx.quality; if (!q) return 1;
  const lv = s => (s === 'low' ? 0.4 : s === 'medium' || s === 'med' ? 0.7 : 1);
  if (typeof q === 'string') return lv(q);
  const p = q.particles;
  if (typeof p === 'number') return clamp(p > 2 ? p / MAXP : p, 0.35, 1);
  if (typeof p === 'string') return lv(p);
  if (p === false) return 0.4;
  return lv(q.level ?? q.name ?? q.preset);
}
function emit(x, y, z, vx, vy, vz, life, s0, s1, r, g, b, a, glow, coolT, drag, acc) {
  if (partQ < 1 && Math.random() > partQ) return;
  const i = pHead; pHead = (pHead + 1) % MAXP; pEmitted++;
  let k = 3 * i;
  pPos[k] = x; pPos[k + 1] = y; pPos[k + 2] = z; pVel[k] = vx; pVel[k + 1] = vy; pVel[k + 2] = vz;
  k = 4 * i;
  pData[k] = simT; pData[k + 1] = life; pData[k + 2] = s0; pData[k + 3] = s1;
  pCol[k] = r; pCol[k + 1] = g; pCol[k + 2] = b; pCol[k + 3] = a;
  pMisc[k] = glow; pMisc[k + 1] = coolT; pMisc[k + 2] = drag; pMisc[k + 3] = acc;
}
function flushParticles() {
  if (!pEmitted) return;
  for (const at of pAttrs) {
    at.clearUpdateRanges();
    const n = at.itemSize;
    if (pEmitted < MAXP) {
      if (pFrameStart + pEmitted <= MAXP) at.addUpdateRange(pFrameStart * n, pEmitted * n);
      else { at.addUpdateRange(pFrameStart * n, (MAXP - pFrameStart) * n); at.addUpdateRange(0, (pEmitted - (MAXP - pFrameStart)) * n); }
    }
    at.needsUpdate = true;
  }
  pFrameStart = pHead; pEmitted = 0;
}
function clearParticles() { for (let i = 0; i < MAXP; i++) pData[4 * i] = -1e6; pEmitted = MAXP; flushParticles(); pEmitted = 0; }
function buildParticles() {
  for (let i = 0; i < MAXP; i++) { pData[4 * i] = -1e6; pData[4 * i + 1] = 1; pMisc[4 * i + 2] = 1; }
  const geo = new THREE.BufferGeometry();
  const mk = (arr, n) => { const a = new THREE.BufferAttribute(arr, n); a.setUsage(THREE.DynamicDrawUsage); return a; };
  pAttrs = [mk(pPos, 3), mk(pVel, 3), mk(pData, 4), mk(pCol, 4), mk(pMisc, 4)];
  geo.setAttribute('position', pAttrs[0]); geo.setAttribute('aVel', pAttrs[1]); geo.setAttribute('aData', pAttrs[2]);
  geo.setAttribute('aCol', pAttrs[3]); geo.setAttribute('aMisc', pAttrs[4]);
  const uniforms = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
    uTime: { value: 0 }, uHot: { value: HOT_HDR }, uPx: { value: 500 }, uMaxPt: { value: 256 }, uWind: { value: new V3(1, 0, 0.5) }, uTex: { value: null },
  }]);
  uniforms.uTex.value = smokeTexture();
  pMat = new THREE.ShaderMaterial({
    uniforms, fog: true, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    vertexShader: /* glsl */`
      attribute vec3 aVel; attribute vec4 aData; attribute vec4 aCol; attribute vec4 aMisc;
      uniform float uTime, uPx, uMaxPt; uniform vec3 uWind;
      varying vec4 vCol; varying float vGlow, vCool, vRot;
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      void main() {
        float age = uTime - aData.x, t = age / aData.y;
        if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
        float k = max(aMisc.z, 0.001);
        vec3 p = position + aVel * ((1.0 - exp(-k * age)) / k) + uWind * age;
        p.y += 0.5 * aMisc.w * age * age;
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        float sz = aData.z + (aData.w - aData.z) * (1.0 - exp(-4.0 * t)) / 0.98168;
        gl_PointSize = min(sz * uPx / max(-mvPosition.z, 0.5), uMaxPt);
        float cool = aMisc.y > 0.0 ? smoothstep(0.0, aMisc.y, age) : 1.0;
        vGlow = aMisc.x * (1.0 - cool); vCool = cool;
        vCol = vec4(aCol.rgb, aCol.a * smoothstep(0.0, 0.05, t) * pow(1.0 - t, 1.4));
        vRot = fract(sin(dot(position.xz + aData.xx, vec2(12.9898, 78.233))) * 43758.5453) * 6.2832;
        #include <logdepthbuf_vertex>
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uTex; uniform float uHot;
      varying vec4 vCol; varying float vGlow, vCool, vRot;
      #include <common>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        vec2 uv = gl_PointCoord - 0.5; float c = cos(vRot), s = sin(vRot);
        uv = vec2(c * uv.x - s * uv.y, s * uv.x + c * uv.y) + 0.5;
        float a = vCol.a * texture2D(uTex, uv).a;
        if (a < 0.004) discard;
        vec3 hot = mix(vec3(1.0, 0.9, 0.65), vec3(1.0, 0.36, 0.06), clamp(vCool * 1.8, 0.0, 1.0)) * uHot;
        vec3 col = mix(hot, vCol.rgb, smoothstep(0.25, 1.0, vCool));
        gl_FragColor = vec4(col, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
        gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - vGlow));
      }`,
  });
  const pts = new THREE.Points(geo, pMat); pts.frustumCulled = false; pts.renderOrder = 6;
  fxGroup.add(pts);
  try { const gl = ctx.renderer.getContext(), r = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE); uniforms.uMaxPt.value = Math.min(r[1], 512); } catch (e) { /* keep default */ }
}

// ---- pooled flash / shock-ring sprites
let glowTex, ringTex;
function fxSprite(pos, kind, size, max) {
  const s = sprites[spriteIdx]; spriteIdx = (spriteIdx + 1) % sprites.length;
  s.sp.position.copy(pos); s.sp.visible = true; s.t = 0; s.kind = kind; s.size = size; s.max = max;
  s.sp.material.map = kind === 'ring' ? ringTex : glowTex;
  s.sp.material.color.setScalar(kind === 'ring' ? 1 : FLASH_HDR * (1 + 0.8 * night()));
}
// ground-aligned expanding shock/dust ring (flat disc tilted to the terrain normal, slightly lifted)
const rings = []; let ringIdx = 0;
function groundRing(p, size, max) {
  const r = rings[ringIdx]; ringIdx = (ringIdx + 1) % rings.length;
  const gx = triHeight(p.x + 2, p.z) - triHeight(p.x - 2, p.z), gz = triHeight(p.x, p.z + 2) - triHeight(p.x, p.z - 2);
  _d.set(-gx / 4, 1, -gz / 4).normalize();
  r.m.quaternion.setFromUnitVectors(AXY, _d);
  r.m.position.set(p.x, p.y + 2.5, p.z); r.m.visible = true; r.t = 0; r.size = size; r.max = max;
}
function updateRings(dt) {
  for (const r of rings) {
    if (!r.m.visible) continue;
    r.t += dt; const k = r.t / r.max;
    if (k >= 1) { r.m.visible = false; continue; }
    r.m.scale.setScalar(r.size * (0.05 + 0.95 * Math.sqrt(k)));
    r.m.material.opacity = 0.75 * (1 - k) * (1 - k);
  }
}
function updateSprites(dt) {
  for (const s of sprites) {
    if (!s.sp.visible) continue;
    s.t += dt; const k = s.t / s.max;
    if (k >= 1) { s.sp.visible = false; continue; }
    if (s.kind === 'ring') { s.sp.scale.setScalar(s.size * (0.06 + 0.94 * Math.sqrt(k))); s.sp.material.opacity = 0.6 * (1 - k); }
    else { s.sp.scale.setScalar(s.size * (0.5 + 0.7 * k)); s.sp.material.opacity = 1 - k * k; }
  }
}

// ---- pooled debris chunks
function throwDebris(p, n, speed, hot) {
  for (let i = 0; i < n; i++) {
    const d = debris[debrisIdx]; debrisIdx = (debrisIdx + 1) % debris.length;
    d.m.position.copy(p); d.m.position.y += 1.5;
    d.v.set(rnd(-1, 1), rnd(0.5, 1.6), rnd(-1, 1)).normalize().multiplyScalar(speed * rnd(0.4, 1.1));
    d.w.set(rnd(-8, 8), rnd(-8, 8), rnd(-8, 8));
    const s = rnd(0.35, 1.3); d.m.scale.set(s * rnd(0.6, 1.6), s * rnd(0.4, 1), s * rnd(0.6, 1.6));
    d.m.visible = true; d.life = 28; d.rest = false; d.hot = hot; d.smokeT = 0;
  }
}
function updateDebris(dt) {
  for (const d of debris) {
    if (!d.m.visible) continue;
    if ((d.life -= dt) <= 0) { d.m.visible = false; continue; }
    if (d.rest) continue;
    d.v.y -= GRAV * dt; d.v.multiplyScalar(1 - 0.25 * dt);
    d.m.position.addScaledVector(d.v, dt);
    d.m.rotation.x += d.w.x * dt; d.m.rotation.y += d.w.y * dt; d.m.rotation.z += d.w.z * dt;
    if (d.hot && (d.smokeT -= dt) <= 0) {   // smoking, glowing chunk
      d.smokeT = 0.05; const p = d.m.position;
      emit(p.x, p.y, p.z, 0, 1, 0, rnd(1.2, 2.2), 1.5, 7, 0.16, 0.15, 0.14, 0.55, 1, 0.25, 1, 0.4);
    }
    const g = triHeight(d.m.position.x, d.m.position.z);
    if (d.m.position.y < g + 0.3) {
      d.m.position.y = g + 0.3;
      if (d.v.lengthSq() < 30) { d.rest = true; } else { d.v.y = Math.abs(d.v.y) * 0.25; d.v.x *= 0.5; d.v.z *= 0.5; }
    }
  }
}

// =====================================================================
// Bomb physics (shared by the real bombs and the CCIP predictor)
// =====================================================================
const acc = new V3();
function bombAccel(vx, vy, vz, y, dk = DRAG_K) {
  const w = ctx.wind, ax = vx - (w ? w.x : 0), ay = vy - (w ? w.y : 0), az = vz - (w ? w.z : 0);
  const k = dk * Math.exp(-y / 8500) * Math.sqrt(ax * ax + ay * ay + az * az);
  acc.set(-k * ax, -k * ay - GRAV, -k * az);
  return acc;
}
// one fixed integration step (semi-implicit Euler). t = time since release, ej = world-space eject direction or null
function stepBomb(p, v, t, ej, dk = DRAG_K) {
  const a = bombAccel(v.x, v.y, v.z, p.y, dk);
  if (ej && t < EJECT_T) a.addScaledVector(ej, EJECT_V / EJECT_T);
  v.addScaledVector(a, SIM_H); p.addScaledVector(v, SIM_H);
}
// integrate from the release state until the bomb hits the ground (roofs included, like the real bomb).
// Writes the impact into out, returns the time of flight (or -1)
const _sp = new V3(), _sv = new V3(), _sq = new V3();
// Fast path: more than ctx.buildingMaxH() (tallest roof + margin) above the terrain no roof can be hit, so the
// building lookup is skipped there; h is then only compared with 0 (always > 0), and the step before an impact is always
// in the exact zone (a step drops < 10 m) - the result is identical to testing every step.
function predictImpact(p, v, out, ej = null, tmax = 30, dk = DRAG_K) {
  _sp.copy(p); _sv.copy(v);
  const roofMax = ctx.buildingTopAt ? (ctx.buildingMaxH ? ctx.buildingMaxH() : Infinity) : 0;
  let hPrev = _sp.y - groundAt(_sp.x, _sp.z), t = 0;
  if (hPrev < 0) return -1;
  for (let i = 0, n = Math.ceil(tmax / SIM_H); i < n; i++) {
    _sq.copy(_sp);
    stepBomb(_sp, _sv, t, ej, dk); t += SIM_H;
    const g = triHeight(_sp.x, _sp.z);
    const h = _sp.y - g > roofMax ? _sp.y - g : _sp.y - groundAt(_sp.x, _sp.z);
    if (h <= 0) {
      const f = hPrev > 0 ? hPrev / (hPrev - h) : 0;
      out.lerpVectors(_sq, _sp, f); out.y = groundAt(out.x, out.z);
      return t - SIM_H + f * SIM_H;
    }
    hPrev = h;
  }
  return -1;
}
// release state of the next bomb from the current jet state (used by drop() and the CCIP)
function releaseState(plane, outP, outV, outEj, faeb = mode === 'FAEB') {
  outP.copy(faeb ? PYLON_C : PYLON[side]).applyQuaternion(plane.q).add(plane.pos);
  outV.copy(plane.vel);
  outEj.copy(plane.up).negate();
}

// ---- bomb mesh
let bombGeo, bandGeo, bombMat, bandMat;
function buildBombGeos() {
  const parts = [];
  const body = new THREE.CylinderGeometry(0.19, 0.19, 1.5, 12); body.rotateX(Math.PI / 2); parts.push(body);
  const nose = new THREE.SphereGeometry(0.19, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2); nose.scale(1, 2.6, 1); nose.rotateX(-Math.PI / 2); nose.translate(0, 0, -0.75); parts.push(nose);
  const tail = new THREE.CylinderGeometry(0.19, 0.08, 0.75, 12); tail.rotateX(Math.PI / 2); tail.translate(0, 0, 1.12); parts.push(tail);
  for (let i = 0; i < 4; i++) { const f = new THREE.BoxGeometry(0.025, 0.36, 0.42); f.translate(0, 0.22, 1.25); f.rotateZ(i * Math.PI / 2 + Math.PI / 4); parts.push(f); }
  bombGeo = mergeGeometries(parts.map(g => { g.deleteAttribute('uv'); return g.index ? g.toNonIndexed() : g; }));
  bandGeo = new THREE.CylinderGeometry(0.195, 0.195, 0.08, 12); bandGeo.rotateX(Math.PI / 2); bandGeo.translate(0, 0, -0.5);
  bombMat = new THREE.MeshStandardMaterial({ color: 0x4e5638, roughness: 0.65, metalness: 0.25 });
  bandMat = new THREE.MeshStandardMaterial({ color: 0xe0b521, roughness: 0.6 });
}
function bombMesh() { const g = new THREE.Group(); g.add(new THREE.Mesh(bombGeo, bombMat), new THREE.Mesh(bandGeo, bandMat)); return g; }
// FAEB store: fat 0.6 m body, ogive nose with a long fuze probe (stand-off burst), big tail fins, two yellow bands
let faebGeo, faebBandGeo, faebMat, pylonGeo, pylonMat;
function buildFaebGeos() {
  const R0 = 0.3, parts = [];
  const body = new THREE.CylinderGeometry(R0, R0, 2.2, 16); body.rotateX(Math.PI / 2); parts.push(body);
  const nose = new THREE.SphereGeometry(R0, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2); nose.scale(1, 1.9, 1); nose.rotateX(-Math.PI / 2); nose.translate(0, 0, -1.1); parts.push(nose);
  const probe = new THREE.CylinderGeometry(0.035, 0.05, 0.95, 8); probe.rotateX(Math.PI / 2); probe.translate(0, 0, -1.67 - 0.42); parts.push(probe);
  const tail = new THREE.CylinderGeometry(R0, 0.14, 0.8, 16); tail.rotateX(Math.PI / 2); tail.translate(0, 0, 1.5); parts.push(tail);
  for (let i = 0; i < 4; i++) { const f = new THREE.BoxGeometry(0.03, 0.5, 0.6); f.translate(0, 0.36, 1.62); f.rotateZ(i * Math.PI / 2 + Math.PI / 4); parts.push(f); }
  faebGeo = mergeGeometries(parts.map(g => { g.deleteAttribute('uv'); return g.index ? g.toNonIndexed() : g; }));
  faebBandGeo = mergeGeometries([-0.75, -0.45].map(z => { const g = new THREE.CylinderGeometry(R0 + 0.006, R0 + 0.006, 0.09, 16); g.rotateX(Math.PI / 2); g.translate(0, 0, z); g.deleteAttribute('uv'); return g.toNonIndexed(); }));
  faebMat = new THREE.MeshStandardMaterial({ color: 0x6d7356, roughness: 0.6, metalness: 0.25 });
  // centreline pylon / adapter between the intake trunk (y ≈ -1.13) and the store
  pylonGeo = new THREE.BoxGeometry(0.16, 0.26, 1.6); pylonGeo.translate(0, 0.37, 0.1);
  pylonMat = new THREE.MeshStandardMaterial({ color: 0x8c9096, roughness: 0.55, metalness: 0.3 });
}
function faebMesh(pylon = false) {
  const g = new THREE.Group(); g.add(new THREE.Mesh(faebGeo, faebMat), new THREE.Mesh(faebBandGeo, bandMat));
  if (pylon) g.add(new THREE.Mesh(pylonGeo, pylonMat));
  return g;
}

function spawnBomb(p, v, q, ej = null, cluster = false, faeb = false) {
  const b = bombs.find(b => !b.alive); if (!b) return null;
  b.alive = true; b.pos.copy(p); b.vel.copy(v); b.t = 0; b.acc = 0; b.spin = 0; b.whistled = false; b.cluster = cluster && !faeb;
  b.faeb = faeb; b.dk = faeb ? FAEB.dragK : DRAG_K; b.gp.visible = !faeb; b.fae.visible = faeb; b.predT = 0;
  b.hasEj = !!ej; if (ej) b.ej.copy(ej);
  b.q.copy(q); b.g.quaternion.copy(q); b.g.position.copy(p); b.g.visible = true;
  b.tti = predictImpact(p, v, b.impact, ej, faeb ? 60 : 30, b.dk);
  return b;
}
const _rp = new V3(), _rv = new V3(), _re = new V3(), _sq2 = new V3();
function drop() {
  const { plane, game } = ctx;
  if (!game.mode || game.paused || !plane.alive || plane.onGround || plane.doomed) return;
  const fae = mode === 'FAEB';
  if (fae ? faebStock <= 0 : stock <= 0) {
    ctx.audio.tone(300, 300, 0.06, 0.05, 'square');
    if (fae) ctx.showMsg(L('FAEB: none left on board – reload only at Innsbruck (LOWI)', 'FAEB: keine mehr an Bord – Nachladen nur in Innsbruck (LOWI)'), 2);
    return;
  }
  if (dropCd > 0) return;
  dropCd = DROP_CD;
  releaseState(plane, _rp, _rv, _re);
  const b = spawnBomb(_rp, _rv, plane.q, _re, mode === 'CLU', fae);
  if (!b) return;
  if (fae) { faebStock--; faebState.last = b; }
  else { stock--; side = 1 - side; }
  ctx.emit('bombDrop', { mode, stock: fae ? faebStock : stock });
  ctx.audio.burst(0.09, 260, 'lowpass', 0.55); ctx.audio.tone(150, 70, 0.09, 0.18, 'square');
}
function updateBomb(b, dt) {
  b.acc += dt;
  while (b.acc >= SIM_H) {   // fixed steps: identical to predictImpact()
    b.acc -= SIM_H;
    _c.copy(b.pos);
    stepBomb(b.pos, b.vel, b.t, b.hasEj ? b.ej : null, b.dk); b.t += SIM_H;
    const g = groundAt(b.pos.x, b.pos.z);
    if (b.pos.y <= g) {
      const h0 = _c.y - groundAt(_c.x, _c.z), h1 = b.pos.y - g, f = h0 > 0 ? h0 / (h0 - h1) : 0;
      b.pos.lerpVectors(_c, b.pos, f); b.pos.y = groundAt(b.pos.x, b.pos.z);
      b.alive = false; b.g.visible = false;
      if (b.faeb) detonateFaeb(b.pos, b.vel.length());
      else detonate(b.pos, b.cluster ? 0.5 : 1, b.vel.length());   // a dispenser that hit the ground before opening: small blast
      return;
    }
    if (b.cluster && b.t >= Math.max(CLU_MIN_T, b.tti - CLU_BURST_T)) { burstCluster(b); return; }
  }
  // nose follows the velocity (weathervane), canted fins spin it slowly
  b.spin += dt * Math.min(6, b.t * 2);
  _d.copy(b.vel).normalize();
  _q.setFromUnitVectors(NEGZ, _d).multiply(_q2.setFromAxisAngle(AXZ, b.spin));
  b.q.slerp(_q, 1 - Math.exp(-dt * 3));
  b.g.position.copy(b.pos).addScaledVector(b.vel, b.acc); b.g.quaternion.copy(b.q);   // render between fixed steps
  // FAEB: impact countdown from the bomb's current ballistic state (re-predicted 4x/s: wind, exact terrain / roofs)
  if (b.faeb && b.t >= EJECT_T && (b.predT -= dt) <= 0) {
    b.predT = 0.25;
    const t = predictImpact(b.pos, b.vel, _sq2, null, 60, b.dk);
    if (t >= 0) { b.tti = b.t + t; b.impact.copy(_sq2); }
  }
  // whistle in the last ~1.6 s if the camera is close to the impact point
  if (!b.whistled && b.tti > 0 && b.t > b.tti - 1.7) {
    b.whistled = true;
    if (ctx.camera.position.distanceTo(b.impact) < 2500) ctx.audio.tone(1700, 650, 1.5, 0.045, 'sine');
  }
  if (b.t > 60) { b.alive = false; b.g.visible = false; }
}

// =====================================================================
// Cluster dispenser + bomblets
// =====================================================================
const _sa = new V3();
// bus event 'bombImpact': miss = horizontal distance to the centre of the nearest live site (null: none within 2 km);
// hit = a live site or any other live enemy target inside the effect radius
function impactEvent(p, cluster, faeb = false) {
  let best = null, bd = 2000;
  for (const s of sites) {
    if (!s.alive || !s.active) continue;
    const d = Math.hypot(p.x - s.center.x, p.z - s.center.z); if (d < bd) { bd = d; best = s; }
  }
  let hit = !!best && bd < (faeb ? FAEB.killR : cluster ? CLU_R : MAX_R);
  // air combat units, drones, balloons: a hit if one is inside the radius that damages it (the sites are only live in free flight)
  for (const tg of ctx.targets) {
    if (hit) break;
    if (!tg.alive || tg.kind === 'ground' || tg.kind === 'flare') continue;
    const d = tg.pos.distanceTo(p);
    hit = faeb ? faebCatches(tg.combat ? tg.kind : 'heli', d, tg.pos.y - triHeight(tg.pos.x, tg.pos.z)) : d < (cluster ? CLU_R : 0.6 * MAX_R) + (tg.radius || 0);
  }
  ctx.emit('bombImpact', { pos: p.clone(), cluster, faeb, miss: best ? bd : null, site: best?.name || null, hit });
}
function burstCluster(b) {
  b.alive = false; b.g.visible = false;
  impactEvent(b.impact, true);
  const remain = Math.max(0.5, b.tti - b.t), n = 12 + Math.floor(Math.random() * 5), nf = night();
  cluSeq++;
  // the dispenser opens: small flash, grey puff, a crack
  fxSprite(b.pos, 'flash', 16 * (1 + 0.5 * nf), 0.18);
  for (let i = 0; i < 16; i++) {
    _d.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(4, 14));
    emit(b.pos.x, b.pos.y, b.pos.z, b.vel.x * 0.15 + _d.x, b.vel.y * 0.15 + _d.y, b.vel.z * 0.15 + _d.z, rnd(2.5, 4), 3, rnd(10, 16), 0.55, 0.54, 0.52, 0.5, 0, 0, 1.2, 0);
  }
  ctx.audio.at?.(b.pos, 'secondary', 0.3);
  // bomblets: one per sector (even coverage), sqrt-distributed radius; the horizontal kick lands it at that offset
  for (let i = 0; i < n; i++) {
    const s = subs.find(s => !s.alive); if (!s) break;
    const a = (i + rnd(-0.35, 0.35)) / n * 6.2832, r = CLU_R * Math.sqrt(rnd(0.06, 1));
    s.pos.copy(b.pos); s.vel.copy(b.vel);
    s.vel.x += Math.cos(a) * r / remain; s.vel.z += Math.sin(a) * r / remain; s.vel.y += rnd(-2, 2);
    s.alive = true; s.t = 0; s.snd = i % 2 === 0; s.m.visible = true; s.m.position.copy(s.pos); s.cid = cluSeq; s.fx = false;
    s.w.set(rnd(-9, 9), rnd(-9, 9), rnd(-9, 9));
  }
  clusters.push({ p: b.impact.clone(), done: false });
}
function updateSubs(dt) {
  for (const s of subs) {
    if (!s.alive) continue;
    s.t += dt;
    const a = bombAccel(s.vel.x, s.vel.y, s.vel.z, s.pos.y);
    s.vel.addScaledVector(a, dt); _sa.copy(s.pos); s.pos.addScaledVector(s.vel, dt);
    s.m.position.copy(s.pos); s.m.rotation.x += s.w.x * dt; s.m.rotation.y += s.w.y * dt; s.m.rotation.z += s.w.z * dt;
    const g = groundAt(s.pos.x, s.pos.z);
    if (s.pos.y > g && s.t < 30) continue;
    const h0 = _sa.y - groundAt(_sa.x, _sa.z), h1 = s.pos.y - g, f = h0 > 0 ? h0 / (h0 - h1) : 0;
    s.pos.lerpVectors(_sa, s.pos, f); s.pos.y = groundAt(s.pos.x, s.pos.z);
    s.alive = false; s.m.visible = false;
    subDetonate(s);
  }
}
// Predicted landing points of a pattern: the first bomblet that lands calls ctx.blast ONCE with the landing points of all
// bomblets of its dispenser (this one + the ones still falling, integrated ahead like updateSubs) and the spread of their landing
// times, so blast.js ripples the pops over the pattern; the others only make their crater / sound / damage when they land.
const PTS = Array.from({ length: 64 }, () => ({ x: 0, y: 0, z: 0 })), _pts = [], _cpP = new V3(), _cpV = new V3(), _ctr = new V3();
function clusterPlan(s) {
  _pts.length = 0; _ctr.set(0, 0, 0);
  let tMax = 0;
  const add = (x, y, z) => { const o = PTS[_pts.length]; o.x = x; o.y = y; o.z = z; _pts.push(o); _ctr.x += x; _ctr.y += y; _ctr.z += z; };
  add(s.pos.x, s.pos.y, s.pos.z); s.fx = true;
  for (const o of subs) {
    if (!o.alive || o.cid !== s.cid || _pts.length >= PTS.length) continue;
    _cpP.copy(o.pos); _cpV.copy(o.vel);
    let t = 0;
    while (t < 8 && _cpP.y > groundAt(_cpP.x, _cpP.z)) { _cpV.addScaledVector(bombAccel(_cpV.x, _cpV.y, _cpV.z, _cpP.y), SIM_H); _cpP.addScaledVector(_cpV, SIM_H); t += SIM_H; }
    add(_cpP.x, groundAt(_cpP.x, _cpP.z), _cpP.z); o.fx = true;
    if (t > tMax) tMax = t;
  }
  _ctr.multiplyScalar(1 / _pts.length);
  return { points: _pts, centre: _ctr, spread: clamp(tMax, 0.12, 1.2) };
}
// one bomblet: a ~9 m crater, graded damage close by; visuals from blast.js (one pattern call) or the legacy fallback
function subDetonate(s) {
  const p = s.pos, sound = s.snd;
  // the first bomblet of a pattern triggers one area blast in damage.js (scorch, fires, trees) instead of 16 small ones
  for (let i = clusters.length - 1; i >= 0; i--) {
    const c = clusters[i];
    if (Math.hypot(c.p.x - p.x, c.p.z - p.z) < CLU_R * 1.6) { ctx.damage?.blast?.(c.p, CLU_R * 1.15, 0.45); clusters.splice(i, 1); break; }
  }
  let covered = !!s.fx;
  if (!covered && typeof ctx.blast === 'function') {
    const plan = clusterPlan(s), surf = surfaceAt(ctx, p.x, p.y, p.z, triHeight, _surf);
    covered = blastOrFallback(ctx, plan.centre, clusterBlastOpts(plan.points, plan.spread, surf), null) >= 0;
    if (!covered) for (const o of subs) if (o.cid === s.cid) o.fx = false;
  }
  if (!covered) legacySubFx(p);
  addCrater(p.x, p.z, rnd(10, 12.5));   // ~8-9 m bomblet craters
  if (sound) ctx.audio.at?.(p, 'secondary', 0.5);
  for (const s of sites) {
    if (!s.alive || !s.active) continue;
    const d = p.distanceTo(s.center);
    if (d < SUB_R) damageSite(s, 'bomb', SUB_DMG * (1 - 0.6 * d / SUB_R));
  }
  for (let i = ctx.targets.length - 1; i >= 0; i--) {
    const tg = ctx.targets[i];
    if (!tg || !tg.alive || tg.kind === 'ground' || tg.kind === 'flare') continue;
    if (tg.pos.distanceTo(p) < SUB_HIT_R + (tg.radius || 0)) tg.hit('bomb');
  }
}
// legacy bomblet visuals + shake (only without blast.js)
function legacySubFx(p) {
  const nf = night();
  _e.copy(p); _e.y += 5;
  fxSprite(_e, 'flash', 26 * (1 + 0.5 * nf), 0.2);
  for (let i = 0; i < 12; i++) {
    _d.set(rnd(-1, 1), rnd(0.1, 1.2), rnd(-1, 1)).normalize().multiplyScalar(rnd(8, 26));
    emit(p.x, p.y + 2, p.z, _d.x, _d.y, _d.z, rnd(1.2, 2.4), 3, rnd(9, 15), 0.08, 0.07, 0.065, 0.9, 1, rnd(0.25, 0.6), 2.2, 1);
  }
  for (let i = 0; i < 10; i++) {
    _d.set(rnd(-0.4, 0.4), 1, rnd(-0.4, 0.4)).normalize().multiplyScalar(rnd(20, 55));
    const l = rnd(0.22, 0.34);
    emit(p.x, p.y + 1, p.z, _d.x, _d.y, _d.z, rnd(1.6, 3), 2.5, rnd(6, 11), l * 1.15, l, l * 0.78, 0.8, 0, 0, 1.1, -9);
  }
  for (let i = 0; i < 6; i++) {
    _d.set(rnd(-1, 1), rnd(0.3, 1.3), rnd(-1, 1)).normalize().multiplyScalar(rnd(30, 80));
    emit(p.x, p.y + 1, p.z, _d.x, _d.y, _d.z, rnd(0.6, 1.4), 1.6, 0.9, 0.3, 0.12, 0.05, 1, 1, 4, 0.6, -9.8);
  }
  emit(p.x, p.y + 4, p.z, rnd(-1, 1), rnd(2, 5), rnd(-1, 1), rnd(7, 11), 8, rnd(24, 34), 0.2, 0.19, 0.18, 0.45, 0, 0, 0.3, 0.25);
  const dist = ctx.camera.position.distanceTo(p);
  if (dist < 900) shakes.push({ t: -dist / 340 * 0.6, amp: 0.8 * (1 - dist / 900) ** 2 });
}
function setMode(m) {
  mode = m === 'CLU' || m === 'FAEB' ? m : 'GP';
  const f = { GP: [650, 650], CLU: [900, 1200], FAEB: [420, 260] }[mode];
  ctx.audio.tone(f[0], f[1], 0.06, 0.05, 'square');
  ctx.showMsg(mode === 'CLU' ? 'Bombs: <b>CLUSTER</b> – bursts above the CCIP circle, 12–16 bomblets'
    : mode === 'FAEB' ? L(`Bombs: <b>FAEB</b> – fuel-air bomb, ${faebStock}/${FAEB.max} · kill radius ${FAEB.killR} m · keep clear (${FAEB.dangerR} m)`, `Bombs: <b>FAEB</b> – fuel-air bomb, ${faebStock}/${FAEB.max} · Wirkradius ${FAEB.killR} m · Abstand halten (${FAEB.dangerR} m)`)
      : 'Bombs: <b>GP</b> – single heavy blast', 1.8);
}

// =====================================================================
// blast.js wiring (pure helpers, exported for tests/unit/blast_wiring.test.mjs)
// =====================================================================
const SUB_E = 0.15;   // blast.js energy of one bomblet (1 = Mk-82)
// impact surface: roof (building top under the point), water (ctx.water), terrain normal from the rendered triangles (hFn)
export function surfaceAt(c, x, y, z, hFn, out = {}) {
  const g = hFn(x, z), top = c.buildingTopAt ? c.buildingTopAt(x, z) : -Infinity;
  const onRoof = top > g + 0.5 && Math.abs(y - top) < 1.5;
  const onWater = !onRoof && !!c.water?.isWater?.(x, z);
  const n = out.normal || (out.normal = { x: 0, y: 1, z: 0 });
  if (onRoof || onWater) { n.x = 0; n.y = 1; n.z = 0; }
  else {
    const gx = (hFn(x + 3, z) - hFn(x - 3, z)) / 6, gz = (hFn(x, z + 3) - hFn(x, z - 3)) / 6, l = Math.hypot(gx, 1, gz);
    n.x = -gx / l; n.y = 1 / l; n.z = -gz / l;
  }
  out.onRoof = onRoof; out.onWater = onWater;
  return out;
}
// ctx.blast(pos, opt) when blast.js is loaded -> shock delay (s); else (or if it throws) run the fallback and return -1
export function blastOrFallback(c, pos, opt, fallback) {
  if (typeof c.blast === 'function') {
    try { const d = c.blast(pos, opt); return d >= 0 ? d : 0; } catch (e) { console.warn('[bombs] ctx.blast failed, legacy visuals', e); }
  }
  fallback?.();
  return -1;
}
// GP bomb (scale 1 = Mk-82; 0.5 = a cluster dispenser that hit the ground unopened). sound: false = bombs.js plays it.
export const gpBlastOpts = (scale, surf, delay) =>
  ({ kind: 'he', energy: scale, onWater: surf.onWater, onRoof: surf.onRoof, normal: surf.normal, delay, sound: false });
// whole cluster pattern in one call: landing points + ripple spread (blast.js pops each point after rnd(0, spread) s)
export const clusterBlastOpts = (points, spread, surf) =>
  ({ kind: 'cluster', energy: SUB_E, points, count: points.length, radius: CLU_R, spread, onWater: surf.onWater, onRoof: surf.onRoof, normal: surf.normal, sound: false });
const _surf = { onRoof: false, onWater: false, normal: { x: 0, y: 1, z: 0 } };

// legacy GP visuals + shake (only without blast.js)
function legacyBlastFx(p, scale, dist, delay) {
  const nf = night(), k = scale * BLAST_VIS;
  _e.copy(p); _e.y += 3 + 20 * k;
  fxSprite(_e, 'flash', 85 * k * (1 + 0.5 * nf), 0.32);
  groundRing(p, 300 * k, 1.3);
  _e.y = p.y + 3;
  // fireball → dark smoke
  for (let i = 0; i < 46 * scale * 1.4; i++) {
    _d.set(rnd(-1, 1), rnd(0, 1.2), rnd(-1, 1)).normalize().multiplyScalar(rnd(18, 70) * k);
    emit(_e.x, _e.y, _e.z, _d.x, _d.y, _d.z, rnd(1.8, 3.6), 8 * k, rnd(26, 44) * k, 0.07, 0.065, 0.06, 0.95, 1, rnd(0.35, 0.9), 2.4, 1.2);
  }
  // dirt column thrown up
  for (let i = 0; i < 55 * scale * 1.4; i++) {
    _d.set(rnd(-0.45, 0.45), 1, rnd(-0.45, 0.45)).normalize().multiplyScalar(rnd(35, 115) * 1.3);
    const l = rnd(0.22, 0.34);
    emit(p.x, p.y + 1, p.z, _d.x, _d.y, _d.z, rnd(2.2, 4), 4 * 1.4, rnd(10, 20) * 1.5, l * 1.15, l, l * 0.78, 0.85, 0, 0, 1.1, -9);
  }
  // ground-hugging dust ring
  for (let i = 0; i < 56; i++) {
    const a = i / 56 * 6.283 + rnd(-0.1, 0.1), s = rnd(30, 60) * k;
    emit(p.x, p.y + 2, p.z, Math.cos(a) * s, rnd(2, 8), Math.sin(a) * s, rnd(6, 9.5), 14, rnd(36, 55) * k, 0.52, 0.48, 0.4, 0.55, 0, 0, 1.6, 0);
  }
  // lingering smoke
  for (let i = 0; i < 22; i++) {
    emit(p.x + rnd(-8, 8) * k, p.y + rnd(2, 10), p.z + rnd(-8, 8) * k, rnd(-3, 3), rnd(3, 9), rnd(-3, 3), rnd(10, 18), 18 * 1.5, rnd(55, 85) * 1.5, 0.2, 0.19, 0.18, 0.5, 0, 0, 0.3, 0.25);
  }
  // sparks / embers
  for (let i = 0; i < 40; i++) {
    _d.set(rnd(-1, 1), rnd(0.2, 1.3), rnd(-1, 1)).normalize().multiplyScalar(rnd(50, 140) * 1.3);
    emit(p.x, p.y + 2, p.z, _d.x, _d.y, _d.z, rnd(1, 2.4), 2.2, 1.2, 0.3, 0.12, 0.05, 1, 1, 4, 0.6, -9.8);
  }
  throwDebris(p, Math.round(14 * partQ), 60, true);
  if (dist < SHAKE_RANGE) shakes.push({ t: -delay * 0.6, amp: 4.4 * scale * (1 - dist / SHAKE_RANGE) ** 2 + (dist < 400 ? 3 * scale * (1 - dist / 400) : 0) });
}

// =====================================================================
// Explosion + aftermath
// =====================================================================
function detonate(p, scale, spd = 250) {
  const dist = ctx.camera.position.distanceTo(p);
  // sound first (delayed by distance; spatial engine if present): its delay also times blast.js' shock / camera shake
  let delay = ctx.audio.at ? ctx.audio.at(p, 'bomb', scale) : -1;
  if (!ctx.audio.at) {
    const vol = Math.max(0.03, Math.min(1, 1.25 / (1 + dist / 600)));
    const snd = () => {
      ctx.audio.burst(2.4, 190, 'lowpass', 0.95 * vol); ctx.audio.burst(0.5, 900, 'bandpass', 0.45 * vol);
      ctx.audio.tone(70, 28, 1.2, 0.35 * vol, 'sine');
    };
    delay = Math.min(dist / 340, 6);
    if (delay > 0.15) setTimeout(snd, delay * 1000); else snd();
  }
  if (!(delay >= 0)) delay = Math.min(dist / 340, 6);
  // visuals: blast.js (fireball, smoke column, debris, flash, ground shock, shake), else the legacy particles
  const surf = surfaceAt(ctx, p.x, p.y, p.z, triHeight, _surf);
  blastOrFallback(ctx, p, gpBlastOpts(scale, surf, delay), () => legacyBlastFx(p, scale, dist, delay));
  // crater: diameter 24-44 m with the impact energy (k·v², reference 250 m/s → ~34 m); always on the ground (roofs stay intact)
  const crD = clamp(20 + 14 * scale * (spd / 250) ** 2, 24, 44) * rnd(0.92, 1.08);
  addCrater(p.x, p.z, crD / 0.75);
  ctx.damage?.blast?.(p, MAX_R * scale, scale);   // damage.js: scorch area, ground / roof fires, burnt trees + houses
  // damage: target sites get graded damage, other targets (drones, balloons) a hit when close
  impactEvent(p, false);
  for (const s of sites) {
    if (!s.alive || !s.active) continue;
    const d = p.distanceTo(s.center);
    if (d < MAX_R) damageSite(s, 'bomb', d <= FULL_R ? 100 : 100 * (1 - (d - FULL_R) / (MAX_R - FULL_R)));
  }
  for (let i = ctx.targets.length - 1; i >= 0; i--) {
    const tg = ctx.targets[i];
    if (!tg || !tg.alive || tg.kind === 'ground' || tg.kind === 'flare') continue;
    if (tg.pos.distanceTo(p) < 0.6 * MAX_R + (tg.radius || 0)) tg.hit('bomb');
  }
}

// =====================================================================
// FAEB: fuel-air explosive (faeb.js). Visuals from blast.js kind 'faeb'; here: sound, crater, scorch, kills, shock on the jet
// =====================================================================
const _fp = new V3();
export const faebBlastOpts = (surf, delay) =>
  ({ kind: 'faeb', energy: FAEB.energy, onWater: surf.onWater, onRoof: surf.onRoof, normal: surf.normal, delay, sound: false });
function detonateFaeb(p, spd = 250) {
  void spd;
  const cam = ctx.camera.position, dist = cam.distanceTo(p);
  // sound: thunderclap + rumble arriving with the shock front (faeb.js shockArrival; ≈ distance / 343 m/s beyond ~600 m)
  const arr = Math.min(shockArrival(dist), 12);
  let delay = ctx.audio.at ? ctx.audio.at(p, 'faeb', 1, { delay: arr }) : -1;
  if (!(delay >= 0)) {
    delay = arr;
    if (!ctx.audio.at) {
      const vol = Math.max(0.05, Math.min(1, 2 / (1 + dist / 900)));
      const snd = () => { ctx.audio.burst(5, 120, 'lowpass', vol); ctx.audio.tone(48, 20, 4, 0.5 * vol, 'sine'); };
      if (delay > 0.15) setTimeout(snd, delay * 1000); else snd();
    }
  }
  const surf = surfaceAt(ctx, p.x, p.y, p.z, triHeight, _surf);
  blastOrFallback(ctx, p, faebBlastOpts(surf, delay), () => legacyBlastFx(p, 3, dist, delay));
  // ~380 m crater with a raised rim and a glowing floor (next frame); burn area (trees knocked / burnt, fires, building soot
  // from damage.js) out to ~800 m (the frame after): spread over 3 frames with the visuals + kills, no single long frame
  faebLater.push({ p: p.clone(), n: 0 });
  impactEvent(p, false, true);
  // kills: everything enemy on the ground within FAEB.killR (and helicopters below FAEB.heliAgl); civil traffic is never a target
  let kills = 0;
  for (const s of sites) {
    if (!s.alive || !s.active) continue;
    if (faebCatches('ground', p.distanceTo(s.center), 0)) { damageSite(s, 'faeb', 999); if (!s.alive) kills++; }
  }
  if (ctx.combat?.blastKill) kills += ctx.combat.blastKill(p, FAEB.killR, 'faeb', FAEB.heliAgl);
  for (let i = ctx.targets.length - 1; i >= 0; i--) {   // other modules' targets (drones, balloons) caught low in the blast
    const tg = ctx.targets[i];
    if (!tg || !tg.alive || tg.combat || tg.kind === 'ground' || tg.kind === 'flare') continue;
    const agl = tg.pos.y - triHeight(tg.pos.x, tg.pos.z);
    if (faebCatches('heli', tg.pos.distanceTo(p), agl)) { tg.hit('faeb', 999); if (!tg.alive) kills++; }
  }
  faebState.hits = kills;
  const txt = kills ? L(`FAEB — Direct hit · ${kills} target${kills > 1 ? 's' : ''} destroyed`, `FAEB — Volltreffer · ${kills} Ziel${kills > 1 ? 'e' : ''} vernichtet`) : L('FAEB — Detonation, no target within the kill radius', 'FAEB — Detonation, kein Ziel im Wirkradius');
  ctx.radioCaption = { text: txt, kind: 'tower', at: performance.now() };
  if (kills) ctx.combat?.addFeed?.(L(`FAEB — DIRECT HIT · ${kills}`, `FAEB — VOLLTREFFER · ${kills}`));
  // shock front on the jet: tracked per frame in updateFaeb()
  const e = faebEvents.length >= 4 ? faebEvents.shift() : { p: new V3() };
  e.p.copy(p); e.t = 0; e.hit = false; e.passed = false; e.d = ctx.plane.pos.distanceTo(p); e.kills = kills;
  faebEvents.push(e);
  ctx.emit('faebBlast', { pos: p.clone(), kills, dist: e.d });
}
const faebLater = [];   // deferred terrain work of a burst: [{p, n}]; n = update ticks since (1 = burst frame, 2 = crater, 3 = scorch)
function faebTerrain() {
  for (let i = faebLater.length - 1; i >= 0; i--) {
    const L = faebLater[i];
    if (++L.n === 1) continue;   // the burst frame itself (updateFaeb runs after the bombs that detonated)
    if (L.n === 2) addCrater(L.p.x, L.p.z, FAEB.craterD / 2 / 0.375, FAEB.craterDepthK, FAEB.craterRimK, true);
    else { ctx.damage?.blast?.(L.p, FAEB.scorchR, 3); faebLater.splice(i, 1); }
  }
}
function updateFaeb(dt) {
  const P = ctx.plane;
  faebTerrain();
  let danger = false, dd = 1e9, tti = -1;
  // bomb still falling: predicted impact
  for (const b of bombs) {
    if (!b.alive || !b.faeb) continue;
    tti = Math.max(0, b.tti - b.t);
    const d = P.pos.distanceTo(b.impact);
    if (d < FAEB.dangerR) { danger = true; dd = Math.min(dd, d); }
  }
  for (let i = faebEvents.length - 1; i >= 0; i--) {
    const e = faebEvents[i]; e.t += dt;
    const R = shockRadius(e.t), d = P.pos.distanceTo(e.p);
    e.d = d;
    if (!e.passed && R >= d) {
      e.passed = true;
      if (!e.hit && P.alive && !ctx.game.paused) {
        e.hit = true;
        const fx = shockEffect(d);
        if (fx.k > 0) {
          _fp.copy(P.pos).sub(e.p).normalize().multiplyScalar(fx.dv);
          ctx.flightFx?.buffet?.(fx.shake, fx.turb);
          ctx.flightFx?.impulse?.(_fp, rnd(-1, 1) * fx.rate * 0.5, rnd(-1, 1) * fx.rate * 0.3, rnd(-1, 1) * fx.rate);
          if (!ctx.flightFx) shakes.push({ t: 0, amp: 6 * fx.k });
          if (fx.dmg > 0.5) ctx.player?.damage?.(fx.dmg, 'faeb', e.p);
          ctx.emit('faebShock', { dist: d, k: fx.k, dmg: fx.dmg, t: e.t });
        }
      }
    }
    if (!e.passed && d < FAEB.dangerR) { danger = true; dd = Math.min(dd, d); }
    if (R > Math.max(FAEB.effectR, d + 100) && e.passed) faebEvents.splice(i, 1);
  }
  faebState.danger = danger && P.alive; faebState.dangerDist = danger ? dd : 0; faebState.tti = tti;
}

// ---- craters (pooled terrain-draped 3D bowls)
// The decal grid is shaped into a real bowl (depth ≈ 0.28·R) with a raised, irregular ejecta lip (≈ 0.07·R) and lit by
// the sun (MeshStandardMaterial), so the far wall is bright, the near wall in shade. Bowl vertices lie BELOW the terrain;
// the vertex shader slides each one along its own view ray up to the ground plane (aPull = how far below the surface
// it is) -> same pixel on screen, but a depth that passes the terrain's depth test (no terrain carving needed).
let craterMat, faebCraterMat;
const CR_N = 32;
function craterBowl(mesh, R, depthK = 1, rimK = 1) {
  const g = mesh.geometry, N = g.userData.N, n = N + 1, pos = g.attributes.position.array, pull = g.attributes.aPull.array;
  const half = g.userData.half, d = 0.28 * R * depthK, h = 0.07 * R * depthK * rimK;
  const ph1 = Math.random() * 6.283, ph2 = Math.random() * 6.283, k1 = 3 + (Math.random() * 3 | 0), k2 = 7 + (Math.random() * 4 | 0);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const u = (i / N * 2 - 1) * half, v = (j / N * 2 - 1) * half, a = Math.atan2(v, u);
    const wob = 1 + 0.09 * Math.sin(a * k1 + ph1) + 0.05 * Math.sin(a * k2 + ph2);   // irregular outline
    const q = Math.hypot(u, v) / (R * wob);
    let y;
    if (q < 1) y = -d * (1 - q * q) * (1 - 0.25 * q * q) + h * q * q * q * q;   // bowl, flatter floor, meets the lip at q=1
    else y = h * wob * Math.exp(-3.2 * (q - 1) * (q - 1) - 1.2 * (q - 1));      // ejecta lip falling off outside
    const k = j * n + i;
    pos[3 * k + 1] += y;
    pull[k] = y < 0 ? -y : 0;
  }
  g.attributes.position.needsUpdate = true; g.attributes.aPull.needsUpdate = true;
  g.computeVertexNormals(); g.computeBoundingSphere();
}
function addCrater(x, z, half = CRATER_HALF * rnd(0.85, 1.15), depthK = 1, rimK = 1, faeb = false) {
  const c = craters[craterIdx]; craterIdx = (craterIdx + 1) % craters.length;
  drape(c.mesh, x, z, half, Math.random() * 6.283, 0.35);
  c.mesh.geometry.userData.half = half;
  craterBowl(c.mesh, half * 0.375, depthK, rimK);   // crater radius = 0.375·half (matches the rim drawn in the texture)
  c.mesh.material = faeb ? faebCraterMat : craterMat;   // same program (emissive map on both): no compile
  c.mesh.visible = true; c.x = x; c.z = z; c.t = 0; c.used = true; c.faeb = faeb; c.R = half * 0.375;
  return c;
}
// FAEB crater floor glow (emissive map, × faebCraterMat.emissive driven by updateCraters): white-orange core, molten blotches
function craterGlowTexture() {
  const N = 128, [c, x] = canvas(N), m = N / 2, R = N * 0.19;
  x.fillStyle = '#000'; x.fillRect(0, 0, N, N);
  x.globalCompositeOperation = 'lighter';
  const g = x.createRadialGradient(m, m, 0, m, m, R);
  g.addColorStop(0, 'rgba(255,236,190,1)'); g.addColorStop(0.35, 'rgba(255,150,60,0.75)'); g.addColorStop(0.75, 'rgba(200,60,15,0.3)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = g; x.fillRect(0, 0, N, N);
  for (let i = 0; i < 40; i++) {
    const a = Math.random() * 6.283, r = R * Math.sqrt(Math.random()) * 0.9, px = m + Math.cos(a) * r, py = m + Math.sin(a) * r, rr = rnd(1.5, 5);
    const h = x.createRadialGradient(px, py, 0, px, py, rr);
    h.addColorStop(0, 'rgba(255,170,70,0.7)'); h.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = h; x.fillRect(px - rr, py - rr, 2 * rr, 2 * rr);
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
function craterMaterial(map, glow) {
  const m = new THREE.MeshStandardMaterial({ map, emissiveMap: glow, emissive: 0x000000, roughness: 1, metalness: 0, transparent: true, depthWrite: true });
  m.onBeforeCompile = sh => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aPull;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        if (aPull > 0.0) {
          vec3 toCam = -normalize(mvPosition.xyz);
          vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
          float t = min(aPull / max(dot(toCam, upV), 0.06) + 0.4, length(mvPosition.xyz) * 0.9);
          mvPosition.xyz += toCam * t;
          gl_Position = projectionMatrix * mvPosition;
        }`);
  };
  m.customProgramCacheKey = () => 'tj-crater-bowl';
  return m;
}
function updateCraters(dt) {
  let glowT = 1e9;
  for (const c of craters) {
    if (!c.used) continue;
    c.t += dt;
    if (c.faeb) {   // FAEB: glowing floor (emissive, ~25 s) + embers / heat smoke over the whole bowl
      glowT = Math.min(glowT, c.t);
      const R = c.R * 0.6;
      if (c.t < 30 && Math.random() < dt * 30 * (1 - c.t / 30)) {
        const a = rnd(0, 6.283), r = R * Math.sqrt(Math.random()), px = c.x + Math.cos(a) * r, pz = c.z + Math.sin(a) * r, y = triHeight(px, pz);
        emit(px, y + 1, pz, rnd(-2, 2), rnd(3, 8), rnd(-2, 2), rnd(1.2, 2.4), 6, 3, 0.2, 0.08, 0.03, 1, 1, 6, 0.5, 0);
        emit(px, y + 4, pz, 0, rnd(4, 9), 0, rnd(8, 14), 15, rnd(50, 80), 0.5, 0.47, 0.44, 0.3, 0, 0, 0.3, 0.3);
      }
      continue;
    }
    if (c.t < 14 && Math.random() < dt * 4 * (1 - c.t / 14)) {   // glowing embers + thin smoke from fresh craters
      const y = triHeight(c.x, c.z);
      emit(c.x + rnd(-4, 4), y + 0.5, c.z + rnd(-4, 4), rnd(-1, 1), rnd(1, 3), rnd(-1, 1), rnd(0.8, 1.6), 3, 1.5, 0.2, 0.08, 0.03, 1, 1, 5, 0.5, 0);
      emit(c.x + rnd(-3, 3), y + 1, c.z + rnd(-3, 3), 0, rnd(2, 4), 0, rnd(6, 10), 6, 26, 0.24, 0.23, 0.22, 0.35, 0, 0, 0.3, 0.3);
    }
  }
  // HDR emissive gain of the newest FAEB crater: white-hot for a few s, a dull red glow until ~25 s (bloom at night)
  const gI = glowT < 40 ? (4.5 * Math.exp(-glowT / 3.5) + 1.1 * Math.max(0, 1 - glowT / 25)) * (1 + 0.8 * night()) : 0;
  if (faebCraterMat) faebCraterMat.emissive.setRGB(1, 0.45 + 0.25 * Math.exp(-glowT / 3), 0.14).multiplyScalar(gI);
}

// =====================================================================
// Target sites
// =====================================================================
const M = {};
function materials() {
  const std = (color, rough = 0.8, metal = 0.1) => new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
  Object.assign(M, {
    olive: std(0x59623f), olive2: std(0x6c7247), sand: std(0xa59472), concrete: std(0x9d9a90, 0.95, 0),
    dark: std(0x3a3e42, 0.6, 0.5), white: std(0xdedbd2, 0.6, 0.2), red: std(0xb5372a, 0.6),
    contA: std(0x5f7048, 0.7, 0.3), contB: std(0x8b5a36, 0.7, 0.3), contC: std(0x4f6470, 0.7, 0.3),
    earth: std(0x6b6a44, 1, 0), drone: std(0x8d9196, 0.5, 0.4), tent: std(0x707a50, 1, 0),
    charred: std(0x1c1916, 1, 0), burnt: std(0x3b2a1e, 0.95, 0.1),
  });
  M.dish = new THREE.MeshStandardMaterial({ color: 0xe8e6df, roughness: 0.5, metalness: 0.3, side: THREE.DoubleSide });
}
// geometry helpers: bottoms sunk 2 m into the ground so slopes don't show gaps
const sunk = (g, h) => { g.translate(0, (h + 2) / 2 - 2, 0); return g; };
const boxG = (w, h, d) => sunk(new THREE.BoxGeometry(w, h + 2, d), h);
const cylG = (rt, rb, h, seg = 14) => sunk(new THREE.CylinderGeometry(rt, rb, h + 2, seg), h);

function put(site, geo, mat, lx, lz, ry = 0, o = {}) {
  _a.set(lx, 0, lz).applyAxisAngle(AXY, site.yaw);
  const wx = site.center.x + _a.x, wz = site.center.z + _a.z;
  if (!geo.boundingSphere) geo.computeBoundingSphere();
  const r = Math.min(geo.boundingSphere.radius, 8);
  let gy = triHeight(wx, wz);
  for (let i = 0; i < 4; i++) gy = Math.min(gy, triHeight(wx + Math.cos(i * 1.571) * r * 0.7, wz + Math.sin(i * 1.571) * r * 0.7));
  const m = new THREE.Mesh(geo, mat);
  m.position.set(lx, gy - 0.15 + (o.y || 0), lz); m.rotation.y = ry;
  if (o.rx) m.rotation.x = o.rx;
  if (o.rz) m.rotation.z = o.rz;
  m.userData = { tall: !!o.tall, keep: !!o.keep, spin: !!o.spin, orig: null, wx, wz, gy };
  site.group.add(m); site.meshes.push(m);
  return m;
}
const G = {};   // shared geometries
function buildSiteGeos() {
  const ng = list => mergeGeometries(list.map(g => (g.index ? g.toNonIndexed() : g)));
  G.container = boxG(2.45, 2.6, 6.1);
  G.cabin = boxG(3, 2.8, 5);
  G.gen = boxG(1.8, 1.6, 2.6);
  G.tankBig = cylG(5.5, 5.5, 7.5, 20);
  G.tankTop = sunk(new THREE.CylinderGeometry(4.6, 5.55, 1.2, 20), 1.2).translate(0, 7.5, 0);
  G.tankSmall = cylG(3, 3, 5, 16);
  G.berm = boxG(1.2, 1.3, 30);
  G.pipe = new THREE.CylinderGeometry(0.3, 0.3, 14, 8).rotateZ(Math.PI / 2).translate(0, 1, 0);
  G.tower = cylG(0.7, 1.8, 13, 6);
  G.dish = new THREE.SphereGeometry(5, 18, 8, 0, Math.PI * 2, 0, 0.95).rotateX(Math.PI / 2).translate(0, 0, 1);
  G.dishArm = new THREE.BoxGeometry(0.4, 0.4, 3).translate(0, 0, 1);
  G.radome = new THREE.SphereGeometry(3.4, 18, 12);
  G.mast = cylG(0.18, 0.25, 22, 6);
  G.mastTip = new THREE.SphereGeometry(0.45, 8, 6).translate(0, 22, 0);
  // parked drone (faces -Z)
  G.droneBody = ng([
    new THREE.BoxGeometry(0.9, 0.7, 5.2),
    new THREE.BoxGeometry(8, 0.14, 1.5).translate(0, 0.1, 0.4),
    new THREE.BoxGeometry(3, 0.12, 0.8).translate(0, 0.25, 2.3),
    new THREE.BoxGeometry(0.12, 1.2, 0.9).translate(0, 0.8, 2.3),
  ]).translate(0, 1.3, 0);
  G.rail = new THREE.BoxGeometry(0.7, 0.5, 14).translate(0, 0, -7);
  G.railLeg = boxG(0.4, 3, 0.4);
  G.hangar = new THREE.CylinderGeometry(6.5, 6.5, 16, 14, 1, false, -Math.PI / 2, Math.PI).rotateX(Math.PI / 2);
  G.hangar.computeBoundingSphere();
  // SAM launcher: chassis + cab + tilted 4-tube box
  G.samChassis = ng([boxG(2.6, 1.5, 7.2), boxG(2.5, 2.6, 2).translate(0, 0, -3.1)]);
  G.samTubes = ng([0, 1].flatMap(i => [0, 1].map(j => new THREE.CylinderGeometry(0.42, 0.42, 6, 10).rotateX(Math.PI / 2).translate(-0.48 + i * 0.96, 0.48 - j * 0.96, -2.4))));
  G.samRadar = new THREE.BoxGeometry(3.6, 2.8, 0.3);
  G.sandbags = new THREE.TorusGeometry(5.5, 0.8, 5, 18).rotateX(Math.PI / 2).translate(0, 0.2, 0);
  G.bunker = new THREE.CylinderGeometry(7, 7, 22, 16, 1, false, -Math.PI / 2, Math.PI).rotateX(Math.PI / 2);
  G.bunkerFront = boxG(16, 6, 1.2);
  G.door = boxG(5, 4, 0.3);
  G.crate = boxG(1.6, 1.3, 1.6);
  G.net = new THREE.PlaneGeometry(14, 10).rotateX(-Math.PI / 2).translate(0, 4.2, 0);
  G.post = boxG(0.15, 4.2, 0.15);
}

function buildSite(def, idx) {
  const w = ctx.world;
  const site = {
    def, idx, kind: def.kind, name: def.name, tag: def.tag,
    center: new V3(def.x, 0, def.z), yaw: (idx * 2.399 + 0.6) % 6.283,
    group: new THREE.Group(), meshes: [], hp: 100, alive: true, active: true,
    burnT: -1, secondary: [], firePts: [], accSmoke: 0, accFire: 0, dmgAcc: 0,
  };
  site.center.y = triHeight(def.x, def.z);
  siteGroup.add(site.group);
  site.group.position.set(def.x, 0, def.z); site.group.rotation.y = site.yaw;
  // pad decal
  site.pad = new THREE.Mesh(decalGeometry(20), new THREE.MeshBasicMaterial({ map: padTexture(def.kind), transparent: true, depthWrite: false }));
  site.pad.renderOrder = 1; fxGroup.add(site.pad);
  drape(site.pad, def.x, def.z, 36, -site.yaw, 0.3);
  site.scorch = new THREE.Mesh(decalGeometry(20), scorchMat); site.scorch.renderOrder = 2; site.scorch.visible = false; fxGroup.add(site.scorch);

  const P = (g, m, x, z, r, o) => put(site, g, m, x, z, r, o);
  if (def.kind === 'fuel') {
    for (const [x, z] of [[-9, -9], [9, -9], [0, 8]]) { P(G.tankBig, M.white, x, z); P(G.tankTop, M.concrete, x, z); }
    P(G.tankSmall, M.white, 17, 10); P(G.tankSmall, M.red, -18, 12);
    P(G.berm, M.earth, -24, 0); P(G.berm, M.earth, 24, 0); P(G.berm, M.earth, 0, -24, Math.PI / 2); P(G.berm, M.earth, 0, 24, Math.PI / 2);
    P(G.pipe, M.dark, 0, -9); P(G.container, M.contB, 18, -16, 0.2); P(G.cabin, M.olive, -17, -17, 1.2);
  } else if (def.kind === 'radar') {
    P(G.tower, M.red, 0, 0, 0, { tall: true });
    const pivot = P(G.dishArm, M.dark, 0, 0, 0, { spin: true, y: 13.5 });
    const dish = new THREE.Mesh(G.dish, M.dish); dish.rotation.x = -0.35; pivot.add(dish);
    P(G.radome, M.white, 15, -8, 0, { y: 3 }); P(G.cabin, M.white, 15, -8, 0.3, { y: -0.1 });
    P(G.cabin, M.olive, -12, 10, 0.4); P(G.container, M.contC, -14, -9, 1.3); P(G.gen, M.dark, 8, 12);
    P(G.mast, M.white, 18, 14, 0, { tall: true }); P(G.mastTip, M.red, 18, 14);
  } else if (def.kind === 'drone') {
    for (const [x, z, r] of [[-10, 8, 0.15], [10, 10, -0.25]]) P(G.droneBody, M.drone, x, z, r);
    const rail = P(G.rail, M.dark, 0, 4, 0, { y: 1.6, rx: 0.22 });
    P(G.droneBody, M.drone, 0, -3, 0, { y: 1.2 + 1.3 }).rotation.x = 0.22;
    void rail;
    for (const z of [0, -6]) P(G.railLeg, M.dark, 0, z);
    P(G.hangar, M.tent, -16, -14, 0.1); P(G.container, M.contA, 17, -14, 0.3); P(G.container, M.contB, 20, -6, 0.3);
    P(G.gen, M.dark, 15, 18);
  } else if (def.kind === 'sam') {
    for (let i = 0; i < 4; i++) {
      const a = i / 4 * 6.283 + 0.785, x = Math.cos(a) * 17, z = Math.sin(a) * 17, ry = -a - Math.PI / 2;
      P(G.sandbags, M.sand, x, z); P(G.samChassis, M.olive, x, z, ry);
      P(G.samTubes, M.olive2, x, z, ry, { y: 2.6, rx: 0.6 });
    }
    P(G.samChassis, M.olive, 0, 0, 0.5); P(G.samRadar, M.dark, 0, 0, 0.5, { y: 4.6, rx: -0.3, spin: true });
    P(G.cabin, M.olive2, -6, 26, 1.0); P(G.gen, M.dark, 6, 25);
  } else if (def.kind === 'bunker') {
    P(G.bunker, M.earth, 0, 0); P(G.bunkerFront, M.concrete, 0, -11); P(G.door, M.dark, 0, -11.7);
    P(G.container, M.contA, 14, -14, 0.1); P(G.container, M.contC, -14, -16, -0.2);
    for (let i = 0; i < 6; i++) P(G.crate, M.olive2, 8 + (i % 3) * 1.8, -22 + (i / 3 | 0) * 1.8);
    P(G.net, M.tent, -10, 14, 0.3, { keep: false }); for (const [x, z] of [[-16, 10], [-4, 10], [-16, 18], [-4, 18]]) P(G.post, M.dark, x, z);
    P(G.mast, M.dark, 12, 12, 0, { tall: true }); P(G.mastTip, M.red, 12, 12);
  }
  for (const m of site.meshes) m.userData.orig = { p: m.position.clone(), r: m.rotation.clone(), s: m.scale.clone(), m: m.material };
  // fire points: a few structures
  for (let i = 0; i < site.meshes.length && site.firePts.length < 4; i += Math.max(1, site.meshes.length / 4 | 0)) {
    const u = site.meshes[i].userData; site.firePts.push(new V3(u.wx, u.gy + 2, u.wz));
  }
  site.target = {
    pos: new V3(def.x, site.center.y + 6, def.z), vel: new V3(), radius: 26, alive: true, kind: 'ground', name: def.name, site,
    hit: (src, dmg) => damageSite(site, src, dmg),
  };
  return site;
}

function damageSite(s, src, dmg) {
  if (!s.alive || !s.active) return;
  if (dmg == null) dmg = src === 'missile' ? 55 : src === 'gun' ? 3 : src === 'bomb' ? 100 : 25;
  s.hp -= dmg;
  if (s.hp > 0) return;
  // destroyed
  s.alive = false; s.target.alive = false; s.burnT = 0; killed++;
  ctx.emit('siteDestroyed', { name: s.name, kind: s.kind, by: src, left: sites.filter(x => x.active && x.alive).length });
  for (const m of s.meshes) {
    const u = m.userData;
    m.material = Math.random() < 0.7 ? M.charred : M.burnt;
    if (u.tall) { m.rotation.z = (Math.random() < 0.5 ? -1 : 1) * rnd(1.2, 1.45); m.rotation.y += rnd(-0.5, 0.5); m.position.y -= 0.6; }
    else if (u.spin) { m.position.y = u.gy + 0.8; m.rotation.x = rnd(-1.2, 1.2); m.rotation.z = rnd(-0.6, 0.6); for (const c of m.children) c.material = M.charred; }
    else if (m.geometry === G.net) { m.visible = false; }
    else {
      m.scale.y *= rnd(0.25, 0.55); m.scale.x *= rnd(0.85, 1.1);
      m.rotation.x += rnd(-0.22, 0.22); m.rotation.z += rnd(-0.22, 0.22); m.rotation.y += rnd(-0.3, 0.3);
      m.position.x += rnd(-1.5, 1.5); m.position.z += rnd(-1.5, 1.5);
      if (m.geometry === G.droneBody && Math.random() < 0.5) m.visible = false;
    }
  }
  drape(s.scorch, s.center.x, s.center.z, 48, Math.random() * 6.283, 0.38); s.scorch.visible = true;
  const n = { fuel: [0.35, 0.9, 1.6, 2.6], sam: [0.3, 0.6, 0.95, 1.5, 2.2], radar: [0.5, 1.3], drone: [0.4, 1.1, 1.9], bunker: [0.6, 1.5] }[s.kind];
  s.secondary.length = 0; for (const t of n) s.secondary.push(t);
  throwDebris(s.center, Math.round(14 * partQ), 55, true);
  const all = sites.filter(x => x.active).length;
  if (killed >= all) ctx.showMsg(`All ${all} target sites destroyed!<br><span style="font-size:20px">Time ${ctx.fmt ? ctx.fmt(ctx.game.t) : ''}</span>`, 6);
  else ctx.showMsg(`${s.name} destroyed<br><span style="font-size:20px">Target sites ${killed} / ${all}</span>`, 2.5);
  ctx.audio.tone(500, 900, 0.18, 0.08, 'square');
}

function updateSite(s, dt, now) {
  if (!s.active) return;
  if (s.alive) {
    for (const m of s.meshes) if (m.userData.spin) m.rotation.y += dt * (s.kind === 'radar' ? 1.2 : 0.4);
    if (s.hp < 100 && (s.dmgAcc += dt * (1 - s.hp / 100) * 4) >= 1) {   // damaged: light smoke
      s.dmgAcc = 0; const f = s.firePts[(Math.random() * s.firePts.length) | 0];
      emit(f.x, f.y, f.z, rnd(-1, 1), rnd(3, 6), rnd(-1, 1), rnd(7, 11), 5, 30, 0.3, 0.29, 0.28, 0.45, 0, 0, 0.2, 0.3);
    }
    return;
  }
  s.burnT += dt;
  const t = s.burnT;
  // secondary explosions
  while (s.secondary.length && t >= s.secondary[0]) {
    s.secondary.shift();
    const f = s.firePts[(Math.random() * s.firePts.length) | 0];
    const sc = s.kind === 'fuel' ? 1.35 : 0.6;
    _e.copy(f); _e.y += 2;
    fxSprite(_e, 'flash', 70 * sc * (1 + 0.5 * night()), 0.3);
    for (let i = 0; i < 30 * sc; i++) {
      _d.set(rnd(-1, 1), rnd(0.2, 1.6), rnd(-1, 1)).normalize().multiplyScalar(rnd(12, 50) * sc);
      emit(_e.x, _e.y, _e.z, _d.x, _d.y, _d.z, rnd(1.8, 3.4), 8 * sc, rnd(24, 40) * sc, 0.06, 0.055, 0.05, 0.95, 1, rnd(0.5, 1.1), 2, 2);
    }
    if (s.kind === 'sam') for (let i = 0; i < 4; i++) {   // cooking-off missile streaks
      _d.set(rnd(-0.5, 0.5), 1, rnd(-0.5, 0.5)).normalize().multiplyScalar(rnd(90, 160));
      emit(_e.x, _e.y, _e.z, _d.x, _d.y, _d.z, rnd(1.5, 2.5), 3, 2, 0.3, 0.15, 0.06, 1, 1, 6, 0.4, -9.8);
    }
    if (ctx.audio.at) ctx.audio.at(_e, 'secondary', sc);
    else {
      const d = ctx.camera.position.distanceTo(_e), vol = Math.max(0.03, Math.min(0.8, 0.9 / (1 + d / 600)));
      const snd = () => ctx.audio.burst(1.2, 300, 'lowpass', vol);
      if (d > 300) setTimeout(snd, Math.min(d / 340, 6) * 1000); else snd();
    }
  }
  // fire (strong for ~70 s), then smouldering smoke until ~4 min
  const fire = t < 70 ? 1 : t < 85 ? 1 - (t - 70) / 15 : 0;
  const smoke = t < 70 ? 1 : t < 240 ? 0.25 + 0.75 * (1 - (t - 70) / 170) : 0;
  const nf = night();
  if (fire > 0) {
    s.accFire += dt * 26 * fire * (s.kind === 'fuel' ? 1.6 : 1);
    while (s.accFire >= 1) {
      s.accFire -= 1;
      const f = s.firePts[(Math.random() * s.firePts.length) | 0];
      const life = rnd(0.7, 1.4);
      emit(f.x + rnd(-3, 3), f.y - 1, f.z + rnd(-3, 3), rnd(-1.5, 1.5), rnd(5, 11), rnd(-1.5, 1.5), life, rnd(3, 5), rnd(7, 12) * (1 + 0.3 * nf),
        0.1, 0.09, 0.085, 0.9, 1, life * (0.55 + 0.25 * nf), 0.6, 1.5);
    }
  }
  if (smoke > 0) {
    s.accSmoke += dt * (s.kind === 'fuel' ? 8 : 6) * smoke;
    while (s.accSmoke >= 1) {
      s.accSmoke -= 1;
      const f = s.firePts[(Math.random() * s.firePts.length) | 0];
      const l = fire > 0.5 ? (s.kind === 'fuel' ? rnd(0.03, 0.07) : rnd(0.06, 0.12)) : rnd(0.22, 0.32);
      emit(f.x + rnd(-4, 4), f.y + 4, f.z + rnd(-4, 4), rnd(-1.5, 1.5), rnd(11, 16), rnd(-1.5, 1.5), rnd(16, 24), rnd(12, 18), rnd(70, 110),
        l, l * 0.97, l * 0.94, 0.7 * Math.min(1, smoke * 1.3), 0, 0, 0.035, 0.35);
    }
  }
  void now;
}

function resetSites(mode) {
  for (let i = ctx.targets.length - 1; i >= 0; i--) if (ctx.targets[i].kind === 'ground' && ctx.targets[i].site) ctx.targets.splice(i, 1);
  killed = 0;
  const on = mode === 'free';
  siteGroup.visible = on;
  for (const s of sites) {
    s.active = on; s.alive = true; s.hp = 100; s.burnT = -1; s.secondary.length = 0; s.accSmoke = s.accFire = s.dmgAcc = 0;
    s.target.alive = on; s.pad.visible = on; s.scorch.visible = false;
    for (const m of s.meshes) {
      const o = m.userData.orig; m.position.copy(o.p); m.rotation.copy(o.r); m.scale.copy(o.s); m.material = o.m; m.visible = true;
      for (const c of m.children) c.material = M.dish;
    }
    if (on) ctx.targets.push(s.target);
  }
}

// =====================================================================
// Camera shake: applied only around the render call so the flight camera is never disturbed
// =====================================================================
const shakeOff = new V3(), shakeSaveP = new V3(), shakeSaveQ = new THREE.Quaternion(), shakeE = new THREE.Euler();
let shakeNow = 0;
function wrapRender() {
  const inner = ctx.render;
  const wrapped = () => {
    if (shakeNow > 0.01) {
      const cam = ctx.camera;
      shakeSaveP.copy(cam.position); shakeSaveQ.copy(cam.quaternion);
      cam.position.add(shakeOff.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(shakeNow));
      cam.quaternion.multiply(_q2.setFromEuler(shakeE.set(rnd(-1, 1) * 0.004 * shakeNow, rnd(-1, 1) * 0.004 * shakeNow, rnd(-1, 1) * 0.006 * shakeNow)));
      cam.updateMatrixWorld();
      inner();
      cam.position.copy(shakeSaveP); cam.quaternion.copy(shakeSaveQ); cam.updateMatrixWorld();
    } else inner();
  };
  for (const k of Object.keys(inner)) if (k.startsWith('__')) wrapped[k] = inner[k];   // keep other wrappers' markers (blast.js)
  wrapped.__bombShake = true;
  ctx.render = wrapped;
}
function updateShake(dt) {
  shakeNow = 0;
  for (let i = shakes.length - 1; i >= 0; i--) {
    const s = shakes[i]; s.t += dt;
    if (s.t < 0) continue;
    const a = s.amp * Math.exp(-s.t * 4.5);
    if (a < 0.01) { shakes.splice(i, 1); continue; }
    shakeNow += a;
  }
  if (!ctx.render.__bombShake) wrapRender();
}

// =====================================================================
// HUD (CCIP pipper, site markers, falling bombs) + minimap
// =====================================================================
const SCR = { x: 0, y: 0, behind: false, dist: 0 }, SCR2 = { x: 0, y: 0, behind: false, dist: 0 }, _pv = new V3();
function proj(p, w, h, o) {
  const cam = ctx.camera;
  _pv.copy(p).applyMatrix4(cam.matrixWorldInverse);
  o.behind = _pv.z > 0; o.dist = _pv.length();
  _pv.applyMatrix4(cam.projectionMatrix);
  o.x = (_pv.x + 1) / 2 * w; o.y = (1 - _pv.y) / 2 * h; return o;
}
function updateCCIP() {
  const { plane } = ctx;
  const fae = mode === 'FAEB';
  ccip.valid = false; ccip.onTarget = null; ccip.mode = mode; ccip.radius = fae ? FAEB.killR : mode === 'CLU' ? CLU_R : FULL_R;
  if (!plane.alive || plane.onGround || plane.doomed || (fae ? faebStock <= 0 : stock <= 0)) return;
  releaseState(plane, _rp, _rv, _re);
  const t = predictImpact(_rp, _rv, ccip.p, _re, fae ? 45 : 30, fae ? FAEB.dragK : DRAG_K);
  if (t < 0) return;
  ccip.valid = true; ccip.t = t;
  const onR = fae ? FAEB.killR * 0.9 : mode === 'CLU' ? CLU_R * 0.85 : FULL_R;
  for (const s of sites) if (s.alive && s.active && Math.hypot(s.center.x - ccip.p.x, s.center.z - ccip.p.z) < onR) ccip.onTarget = s;
}
// HUD look from hud.js (ctx.hudStyle): amber lines/text with a dark halo drawn underneath, red = impact / danger.
// Keep clear of the missile target list (left edge, 0.42h..+102), the instrument cluster and the moving map.
const zones = [];   // [x0, y0, x1, y1] in CSS px, refreshed ~1×/s
let zoneT = 0;
function refreshZones(w, h) {
  if ((zoneT -= 1) > 0 && zones.length) return; zoneT = 60;
  zones.length = 0;
  zones.push([0, 0.42 * h - 6, 240, 0.42 * h + 108]);
  for (const id of ['stats', 'minimap']) {
    const el = document.getElementById(id); if (!el || !el.offsetWidth) continue;
    const r = el.getBoundingClientRect(); zones.push([r.left - 10, r.top - 10, r.right + 10, r.bottom + 10]);
  }
}
const blocked = (x, y) => { for (const z of zones) if (x > z[0] && x < z[2] && y > z[1] && y < z[3]) return true; return false; };
let HS = null, FONT = 'ui-monospace, Menlo, monospace';
const style = () => {
  const s = ctx.hudStyle || {};
  HS = { amber: s.amber || 'rgba(140,255,130,0.95)', dim: s.amberDim || 'rgba(140,255,130,0.5)', red: s.red || '#ff4636', halo: s.halo || 'rgba(0,0,0,0.5)' };
  FONT = s.font || 'ui-monospace, Menlo, monospace';
};
function stroke2(hx, col, lw) {   // halo, then colour
  hx.lineWidth = lw + 2.5; hx.strokeStyle = HS.halo; hx.stroke();
  hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke();
}
function text2(hx, t, x, y, col) {
  hx.lineWidth = 3; hx.strokeStyle = HS.halo; hx.lineJoin = 'round'; hx.strokeText(t, x, y);
  hx.fillStyle = col; hx.fillText(t, x, y);
}
function drawHud(hx, w, h) {
  const { plane, game } = ctx;
  if (!game.mode || game.paused || !plane.alive) return;
  style(); refreshZones(w, h);
  hx.textAlign = 'center'; hx.textBaseline = 'alphabetic';
  // site markers (alive: red chevron + type + distance; destroyed: dim cross when near)
  hx.font = `700 12px ${FONT}`;
  for (const s of sites) {
    if (!s.active) continue;
    const d = s.target.pos.distanceTo(plane.pos);
    if (d > (s.alive ? 16000 : 5000)) continue;
    const o = proj(s.target.pos, w, h, SCR);
    if (o.behind || o.x < 10 || o.x > w - 10 || o.y < 30 || o.y > h - 10 || blocked(o.x, o.y)) continue;
    if (s.alive) {
      const y = o.y - 16, col = s === ccip.onTarget ? HS.red : HS.amber;
      hx.beginPath(); hx.moveTo(o.x - 7, y - 8); hx.lineTo(o.x, y); hx.lineTo(o.x + 7, y - 8); stroke2(hx, HS.red, 1.8);
      if (!ctx.hudLayout?.onTape(o.x - 34, y - 26, o.x + 34, y - 10)) text2(hx, `${s.tag} ${(d / 1000).toFixed(1)}`, o.x, y - 13, col);   // (not over the tapes)
    } else {
      hx.beginPath(); hx.moveTo(o.x - 5, o.y - 5); hx.lineTo(o.x + 5, o.y + 5); hx.moveTo(o.x + 5, o.y - 5); hx.lineTo(o.x - 5, o.y + 5); stroke2(hx, HS.dim, 1.4);
    }
  }
  // FAEB released: big impact countdown under the HUD centre + BLAST DANGER while the jet is inside the danger radius
  if (faebState.tti >= 0 || faebState.danger) {
    const y0 = h * 0.5 + Math.min(215, h * 0.26);
    hx.font = `800 16px ${FONT}`;
    if (faebState.tti >= 0) text2(hx, `FAEB  IMPACT  ${faebState.tti.toFixed(1)} S`, w / 2, y0, HS.amber);
    if (faebState.danger && Math.floor(performance.now() / 250) % 2 === 0) {
      hx.font = `900 22px ${FONT}`; text2(hx, `BLAST DANGER  ${(faebState.dangerDist / 1000).toFixed(2)} KM`, w / 2, y0 + 26, HS.red);
    }
  }
  // falling bombs: predicted impact (red diamond) + countdown
  for (const b of bombs) {
    if (!b.alive || b.tti < 0) continue;
    const o = proj(b.impact, w, h, SCR);
    if (o.behind || o.x < 0 || o.x > w || o.y < 0 || o.y > h || blocked(o.x, o.y)) continue;
    hx.beginPath(); hx.moveTo(o.x, o.y - 6); hx.lineTo(o.x + 6, o.y); hx.lineTo(o.x, o.y + 6); hx.lineTo(o.x - 6, o.y); hx.closePath(); stroke2(hx, HS.red, 1.5);
    text2(hx, Math.max(0, b.tti - b.t).toFixed(1), o.x, o.y + 19, HS.red);
  }
  // CCIP
  if (!ccip.valid) return;
  const s = proj(ccip.p, w, h, SCR);
  if (s.behind) return;
  _a.copy(plane.pos).addScaledVector(plane.vel, 3);
  const f = proj(_a, w, h, SCR2);
  const col = ccip.onTarget ? HS.red : HS.amber;
  // usable area: central band (keeps off the cluster / map / target list)
  const X0 = w * 0.3, X1 = w * 0.7, Y0 = 40, Y1 = h - 150;
  const on = s.x > X0 - w * 0.12 && s.x < X1 + w * 0.12 && s.y > Y0 && s.y < h - 40 && !blocked(s.x, s.y);
  let px = s.x, py = s.y;
  if (!on) {   // clamp along the fall line into the central band
    const fx = f.behind ? w / 2 : f.x, fy = f.behind ? h / 2 : f.y;
    const dx = s.x - fx, dy = s.y - fy;
    let k = 1;
    if (px > X1) k = Math.min(k, (X1 - fx) / dx); if (px < X0) k = Math.min(k, (X0 - fx) / dx);
    if (py > Y1) k = Math.min(k, (Y1 - fy) / dy); if (py < Y0) k = Math.min(k, (Y0 - fy) / dy);
    k = clamp(k, 0, 1); px = fx + dx * k; py = fy + dy * k;
  }
  if (!f.behind) {   // bomb fall line from the flight-path marker
    const dx = px - f.x, dy = py - f.y, L = Math.hypot(dx, dy);
    if (L > 30) {
      hx.setLineDash(on ? [] : [6, 5]);
      hx.beginPath(); hx.moveTo(f.x + dx / L * 14, f.y + dy / L * 14); hx.lineTo(px - dx / L * (on ? 13 : 4), py - dy / L * (on ? 13 : 4)); stroke2(hx, col, 1.4);
      hx.setLineDash([]);
    }
  }
  const rng = Math.hypot(ccip.p.x - plane.pos.x, ccip.p.z - plane.pos.z);
  if (on) {
    hx.beginPath(); hx.arc(px, py, 12, 0, 7); stroke2(hx, col, 1.8);
    hx.beginPath(); hx.arc(px, py, 2.2, 0, 7); hx.fillStyle = HS.halo; hx.fill(); hx.beginPath(); hx.arc(px, py, 1.6, 0, 7); hx.fillStyle = col; hx.fill();
    const fr = clamp(ccip.t / 10, 0, 1);   // time-to-impact arc (full = 10 s or more)
    hx.beginPath(); hx.arc(px, py, 17, -Math.PI / 2, -Math.PI / 2 + fr * 6.283); stroke2(hx, col, 2.6);
    hx.textAlign = 'left';
    hx.font = `800 15px ${FONT}`; text2(hx, `${ccip.t.toFixed(1)} S${mode !== 'GP' ? ' ' + mode : ''}`, px + 24, py - 1, col);
    hx.font = `700 12px ${FONT}`; text2(hx, `${(rng / 1000).toFixed(1)} KM`, px + 24, py + 13, col);
    if (ccip.onTarget) { hx.textAlign = 'center'; hx.font = `800 13px ${FONT}`; text2(hx, `ON TARGET · ${ccip.onTarget.tag}`, px, py + 38, HS.red); }
  } else {
    hx.beginPath(); hx.moveTo(px - 8, py - 4); hx.lineTo(px, py + 4); hx.lineTo(px + 8, py - 4); stroke2(hx, col, 1.8);
    hx.textAlign = 'center'; hx.font = `700 12px ${FONT}`; text2(hx, `CCIP${mode !== 'GP' ? '·' + mode : ''} ${ccip.t.toFixed(1)} S`, px, py + 20, col);
  }
}
function drawIcon(mx, kind, x, y) {
  mx.beginPath();
  if (kind === 'radar') { mx.arc(x, y, 4.5, 0, 7); mx.fill(); mx.stroke(); mx.beginPath(); mx.moveTo(x, y); mx.lineTo(x + 4, y - 6); mx.stroke(); return; }
  if (kind === 'fuel') { mx.moveTo(x, y - 6); mx.quadraticCurveTo(x + 6, y + 1, x, y + 5); mx.quadraticCurveTo(x - 6, y + 1, x, y - 6); }
  else if (kind === 'drone') { mx.moveTo(x, y - 5); mx.lineTo(x + 6, y + 4); mx.lineTo(x, y + 1.5); mx.lineTo(x - 6, y + 4); mx.closePath(); }
  else if (kind === 'sam') { mx.moveTo(x, y - 6); mx.lineTo(x + 5, y + 5); mx.lineTo(x - 5, y + 5); mx.closePath(); }
  else { mx.rect(x - 5, y - 2, 10, 6); mx.moveTo(x - 5, y - 2); mx.arc(x, y - 2, 5, Math.PI, 0); }
  mx.fill(); mx.stroke();
}
function drawMini(mx, toMini) {
  if (!ctx.game.mode) return;
  // craters (dark burn dots)
  mx.fillStyle = 'rgba(25,16,8,0.85)';
  for (const c of craters) { if (!c.used) continue; const [x, y] = toMini(c); mx.fillRect(x - 1.5, y - 1.5, 3, 3); }
  // sites
  mx.lineWidth = 1; mx.strokeStyle = '#000';
  for (const s of sites) {
    if (!s.active) continue;
    const [x, y] = toMini(s.center);
    if (s.alive) { mx.fillStyle = s === ccip.onTarget ? '#ffffff' : '#ff3b30'; drawIcon(mx, s.kind, x, y); }
    else {
      mx.fillStyle = 'rgba(30,26,22,0.9)'; mx.beginPath(); mx.arc(x, y, 5, 0, 7); mx.fill();
      mx.strokeStyle = '#ff9a40'; mx.beginPath(); mx.moveTo(x - 3.5, y - 3.5); mx.lineTo(x + 3.5, y + 3.5); mx.moveTo(x + 3.5, y - 3.5); mx.lineTo(x - 3.5, y + 3.5); mx.stroke();
      mx.strokeStyle = '#000';
      if (s.burnT < 240) { mx.fillStyle = `rgba(90,90,90,${0.5 * (1 - s.burnT / 240)})`; mx.beginPath(); mx.arc(x + 3, y - 7, 4, 0, 7); mx.fill(); }   // smoke puff
    }
  }
  // falling bombs + CCIP point
  mx.fillStyle = '#fff';
  for (const b of bombs) if (b.alive) { const [x, y] = toMini(b.pos); mx.fillRect(x - 1, y - 1, 2, 2); }
  if (ccip.valid) { const [x, y] = toMini(ccip.p); mx.strokeStyle = ccip.onTarget ? '#ff3b30' : 'rgba(255,255,255,0.9)'; mx.beginPath(); mx.arc(x, y, 3, 0, 7); mx.stroke(); }
}

// =====================================================================
// init / reset / update
// =====================================================================
let scorchMat;
let railFaeb = null;
function attachRails() {
  if (!ctx.jet) return;
  for (let i = 0; i < 2; i++) if (railBombs[i].parent !== ctx.jet) ctx.jet.add(railBombs[i]);
  if (railFaeb && railFaeb.parent !== ctx.jet) ctx.jet.add(railFaeb);
}
function resetAll(mode) {
  stock = MAX_BOMBS; reloadT = 0; dropCd = 0; side = 0; autoT = -1; autoDone = false;
  faebStock = FAEB.max; faebEvents.length = 0; faebLater.length = 0; faebState.danger = false; faebState.tti = -1; faebState.last = null; faebState.hits = 0;
  for (const b of bombs) { b.alive = false; b.g.visible = false; }
  for (const s of subs) { s.alive = false; s.m.visible = false; } clusters.length = 0;
  for (const c of craters) { c.used = false; c.mesh.visible = false; }
  for (const d of debris) d.m.visible = false;
  for (const s of sprites) s.sp.visible = false;
  for (const r of rings) r.m.visible = false;
  craterIdx = 0; shakes.length = 0; shakeNow = 0;
  clearParticles();
  resetSites(mode);
}

export async function init() {
  fxGroup = new THREE.Group(); siteGroup = new THREE.Group();
  ctx.scene.add(fxGroup, siteGroup);
  materials(); buildBombGeos(); buildFaebGeos(); buildSiteGeos(); buildParticles();
  glowTex = glowTexture([[0, 'rgba(255,255,255,1)'], [0.18, 'rgba(255,235,190,0.95)'], [0.45, 'rgba(255,150,50,0.35)'], [1, 'rgba(255,90,0,0)']]);
  ringTex = glowTexture([[0, 'rgba(255,255,255,0)'], [0.7, 'rgba(255,255,255,0)'], [0.85, 'rgba(240,230,215,0.75)'], [0.93, 'rgba(240,230,215,0.25)'], [1, 'rgba(255,255,255,0)']]);
  for (let i = 0; i < 10; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
    sp.visible = false; sp.renderOrder = 7; fxGroup.add(sp); sprites.push({ sp, t: 0, max: 1, kind: 'flash', size: 1 });
  }
  const ringGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  for (let i = 0; i < 6; i++) {
    const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ map: ringTex, color: 0xd8cbb4, transparent: true, depthWrite: false }));
    m.visible = false; m.renderOrder = 4; fxGroup.add(m); rings.push({ m, t: 0, size: 1, max: 1 });
  }
  { const map = scorchTexture(true), glow = craterGlowTexture(); craterMat = craterMaterial(map, glow); faebCraterMat = craterMaterial(map, glow); }
  scorchMat = new THREE.MeshBasicMaterial({ map: scorchTexture(false), transparent: true, depthWrite: false });
  for (let i = 0; i < MAX_CRATERS; i++) {
    const cg = decalGeometry(CR_N); cg.setAttribute('aPull', new THREE.BufferAttribute(new Float32Array((CR_N + 1) ** 2), 1).setUsage(THREE.DynamicDrawUsage));
    cg.setAttribute('normal', new THREE.BufferAttribute(new Float32Array((CR_N + 1) ** 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.Mesh(cg, craterMat); m.visible = false; m.renderOrder = 3; m.matrixAutoUpdate = false;
    fxGroup.add(m); craters.push({ mesh: m, x: 0, z: 0, t: 0, used: false });
  }
  const debGeo = new THREE.BoxGeometry(1, 1, 1);
  for (let i = 0; i < 48; i++) {
    const m = new THREE.Mesh(debGeo, i % 4 ? M.charred : M.burnt); m.visible = false; fxGroup.add(m);
    debris.push({ m, v: new V3(), w: new V3(), life: 0, rest: false, hot: false, smokeT: 0 });
  }
  for (let i = 0; i < 12; i++) {
    const g = new THREE.Group(), gp = bombMesh(), fae = faebMesh(); fae.visible = false; g.add(gp, fae); g.visible = false; fxGroup.add(g);
    bombs.push({ g, gp, fae, alive: false, faeb: false, dk: DRAG_K, predT: 0, pos: new V3(), vel: new V3(), ej: new V3(), hasEj: false, acc: 0, q: new THREE.Quaternion(), t: 0, spin: 0, impact: new V3(), tti: -1, whistled: false });
  }
  for (let i = 0; i < 2; i++) { const r = bombMesh(); r.position.copy(PYLON[i]); railBombs.push(r); }
  railFaeb = faebMesh(true); railFaeb.position.copy(PYLON_C);
  const subGeo = new THREE.CylinderGeometry(0.07, 0.07, 0.42, 6).rotateX(Math.PI / 2);   // bomblet
  for (let i = 0; i < 64; i++) {
    const m = new THREE.Mesh(subGeo, bandMat); m.visible = false; fxGroup.add(m);
    subs.push({ m, pos: new V3(), vel: new V3(), w: new V3(), t: 0, alive: false, snd: false, cid: 0, fx: false });
  }
  attachRails();
  SITE_DEFS.forEach((d, i) => sites.push(buildSite(d, i)));
  resetSites(null);
  // sanity check of the placements against the towns (debug only)
  if (AUTO) for (const s of sites) {
    let near = 1e9, nn = ''; for (const p of ctx.world.places) { if (p.cls === 'peak') continue; const d = Math.hypot(p.p.x - s.center.x, p.p.z - s.center.z); if (d < near) { near = d; nn = p.n; } }
    console.log(`[bomb] site ${s.name} @ ${s.center.x},${s.center.z} h=${s.center.y.toFixed(0)} nearest town ${nn} ${near.toFixed(0)} m`);
  }

  ctx.input.onPress((code, e) => {
    if (code !== 'KeyV' && code !== 'KeyN') return;
    const g = ctx.game; if (!g.mode || g.paused) return;
    e?.preventDefault?.();
    if (code === 'KeyN') setMode(nextMode(mode)); else drop();
  });
  ctx.resetHooks.push(resetAll);
  ctx.hudHooks.push(drawHud);
  ctx.miniHooks.push(drawMini);
  ctx.statHooks.push(() => ctx.game.mode ? `<span class="k">BMB</span>${mode === 'FAEB' ? `${faebStock}/${FAEB.max}` : `${stock}/${MAX_BOMBS}`} ${mode}${ctx.plane.onGround ? ' SAFE' : ''}` : '');
  ctx.statHooks.push(() => ctx.game.mode === 'free' ? `<span class="k">TGT</span>${killed}/${sites.length} sites` : '');
  // BLAST DANGER as master warning (main.js #warn + tone), after the more urgent ones of the other modules
  const prevWarn = ctx.warning;
  ctx.warning = () => prevWarn?.() || (faebState.danger && ctx.game.mode && !ctx.game.paused ? 'BLAST DANGER' : '');
  ctx.bombs = { refill: () => { stock = MAX_BOMBS; reloadT = 0; faebStock = FAEB.max; }, get stock() { return stock; }, max: MAX_BOMBS,
    get faebStock() { return faebStock; }, faebMax: FAEB.max, faeb: faebState, FAEB, detonateFaeb, drop, spawnBomb, releaseState, detonate, emit, triHeight, sites, craters, bombs, ccip, predictImpact, subs, setMode, get mode() { return mode; }, setFast: n => { FAST = Math.max(1, n); } };   // debug handle
}

function autoBomb(dt) {
  // ?autobomb: stick of 4 test bombs onto a site (nearest to the plane unless an index is given)
  if (autoDone || !ctx.plane.alive) return;
  if (autoT < 0) autoT = 0;
  autoT += dt;
  let s = sites[+AUTO_SITE];
  if (!s || AUTO_SITE === '') { let best = 1e18; for (const x of sites) { const d = x.center.distanceToSquared(ctx.plane.pos); if (d < best) { best = d; s = x; } } }
  if (BOMBCAM) {   // camera parked south-east of the site, looking at it
    const cam = ctx.camera;
    cam.position.set(s.center.x + 140, s.center.y + 75, s.center.z + 170);
    cam.lookAt(s.center.x, s.center.y + 30, s.center.z); cam.updateMatrixWorld();
  }
  const drops = [[1, 0, 0], [1.5, 70, -40], [2.0, -60, 55], [2.5, 30, 110]];
  for (const [t, ox, oz] of drops) {
    if (autoT - dt < t && autoT >= t) {
      _a.set(s.center.x + ox - 60, s.center.y + 700, s.center.z + oz);
      _b.set(60 / 12, -20, 0);   // ~12 s fall
      spawnBomb(_a, _b, _q.setFromUnitVectors(NEGZ, _c.copy(_b).normalize()));
      console.log('[bomb] test drop on', s.name);
    }
  }
  if (autoT > 60) autoDone = true;
}

export function update(dt, now) {
  const { game, plane, camera, renderer } = ctx;
  attachRails();
  for (let i = 0; i < 2; i++) railBombs[i].visible = stock >= (i === side ? 1 : 2);
  railFaeb.visible = faebStock > 0;
  updateShake(game.paused ? 0 : dt);
  if (!game.mode) return;
  pMat.uniforms.uPx.value = camera.projectionMatrix.elements[5] * renderer.domElement.height * (ctx.perf?.renderScale ?? 1) * 0.5;
  if (game.paused) return;
  const sdt = dt * FAST;
  simT += sdt; pMat.uniforms.uTime.value = simT;
  partQ = qualityFactor();
  // smoke drifts with the air mass
  const uw = pMat.uniforms.uWind.value, kw = 1 - Math.exp(-sdt / 6), wd = ctx.wind;
  uw.x += ((wd ? wd.x * 0.85 : 0) + 1.0 - uw.x) * kw; uw.y += ((wd ? wd.y * 0.4 : 0) - uw.y) * kw; uw.z += ((wd ? wd.z * 0.85 : 0) + 0.5 - uw.z) * kw;
  pMat.uniforms.uHot.value = HOT_HDR * (1 + 0.9 * night());
  // stock: refill on respawn, slow reload in the air
  if (plane.alive && !prevAlive) { stock = MAX_BOMBS; reloadT = 0; faebStock = FAEB.max; }
  prevAlive = plane.alive;
  if (stock < MAX_BOMBS && (reloadT += dt) >= RELOAD_T) { stock++; reloadT = 0; ctx.audio.tone(700, 900, 0.05, 0.04, 'square'); }
  if (stock >= MAX_BOMBS) reloadT = 0;
  dropCd -= dt;
  if (AUTO) autoBomb(sdt);

  for (const b of bombs) if (b.alive) updateBomb(b, sdt);
  updateSubs(sdt);
  updateFaeb(sdt);
  for (const s of sites) updateSite(s, sdt, now);
  updateCraters(sdt);
  updateDebris(sdt);
  updateSprites(sdt);
  updateRings(sdt);
  updateCCIP();
  flushParticles();
}
