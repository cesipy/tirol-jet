// Trees: instanced foliage-card conifers / broadleaf trees on the FOREST mask around the camera.
// Look: alpha-tested (not blended) cards with procedural leaf / spruce-branch textures (one atlas, built at init). Near
// LOD = real card meshes (spruce: stem, dark core, ~46 drooping branch cards on a spiral + hanging twig curtains;
// broadleaf: stem, limbs, 20 leaf-cluster cards on a shell + 3 inner ones, moved per tree). Far LOD = impostors of
// exactly those meshes (rendered into the atlas on the CPU): a camera-facing side view + a horizontal top view, and
// per instance up to 3 trees (2 satellites grow in where the instance density thins out) -> closed canopy far out.
// The two LODs cross-fade with a complementary screen dither between uLodD.y and uLodD.x.
// One candidate per forest pixel (~8 m, jittered, stable hash) + a second one per pixel close to the camera.
// Density falls off with distance: tree i is shown while hash_i < keep(dist). The vertex shader evaluates keep()
// every frame with the live camera position and shrinks trees smoothly as they leave -> no popping, no hard ring.
// Streaming (no main-thread generation, no whole-buffer uploads):
//  - the world is cut into tiles of 48 x 48 mask pixels (~400 m, trees.worker.js TP). A live tile holds every candidate
//    with hash < keep(|tree - C| - HYST), C = its request centre (camera predicted PRED_T/2 ahead): a superset of what
//    the shader can show while the camera stays within HYST of C. Tiles are re-evaluated once the camera (now or
//    PRED_T ahead) is REQ_FRAC * HYST from C -> only newly needed trees are appended; a tile with many trees no longer
//    needed is rebuilt smaller; tiles out of range are freed.
//  - all candidate work (mask, terrain, hashes, species, colour, buildings, runway, blast damage) runs in a module
//    worker (trees.worker.js; main-thread fallback if workers fail). Requests / results are batched per frame.
//  - per kind one instance buffer, split into exact-size segments (first fit, coalescing free list). Only written
//    ranges are uploaded (addUpdateRange), at most UPLOAD_BYTES per frame; freed ranges get hash 2 (never shown).
//  - instances that arrive after they should already be visible fade in (birth time in iData.w, 0.7 s).
// Quality: ctx.quality ('low'|'medium'|'high' or {trees, treeRadius, level}).
// Blast damage: ctx.damage.areas (damage.js, circles {x,z,r,id}) is sent to the worker; new tiles come damaged, live
// tiles hit by new circles (or restored on a reset/epoch) get colour/damage patches (iDmg: level, fall direction).
// Level by u = distance / r: < ~0.3 knocked down (lying radially away from the impact, crown stripped), < ~0.6 burnt
// black snag without foliage, up to the burn edge scorched brown crowns (fading out).
// Shadows: the depth twin (shadows.js clones the material) gets a minimal vertex shader (no light / varyings but the
// uv), an alpha-tested fragment shader, culls invisible instances outright and turns the far impostors to the sun.
import { ctx, THREE } from './ctx.js';
import * as SKY from './sky.js';
import { TP, KEEP_P, createCore } from './trees.worker.js';
import { SHADOW_GLSL } from './shadows.js';
import { CANOPY, LEAF_GLSL, updateCanopy } from './canopy.js';

const ULTRA = () => ctx.quality?.name === 'ultra';
const MAXN = Math.min(ULTRA() ? 130000 : 80000, Math.max(8000, ctx.quality?.treeMax || 45000));   // instance budget (for the pool size)
const HYST = 260;                                    // margin: trees are included for a camera HYST metres closer
const PRED_T = 1.2;                                  // look-ahead along the velocity (s)
const UPLOAD_BYTES = 0.5e6;                          // max instance data written / uploaded per frame
const FLUSH_EVERY = 6, MERGE_GAP = 128;
const INFLIGHT = 48;                                 // max tile requests queued in the worker
const IB = 16 + 16 + 3 + 2 + 4;                      // bytes per instance (iPos, iData, iCol, iDmg, iExt)
const Q = { high: { R: 4000, D0: 420 }, medium: { R: 3000, D0: 330 }, low: { R: 2000, D0: 240 } };
const U = { uCam: { value: new THREE.Vector3() }, uR: { value: 4200 }, uD0: { value: 480 }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uFwd: { value: new THREE.Vector3(0, 0, -1) }, uCone: { value: 0 }, uT: { value: 0 }, uKP: { value: KEEP_P }, uK2: { value: 0.9 }, uSurf: { value: 0 } };
let FM, FW, FH, PX, PZ, world, photo = null, photoW = 0, photoH = 0;
const kinds = [];   // [conifer, broadleaf] {mesh, geo, P, D, C, M, used, low, top, cap}
let enabled = true, seenB = null, logged = false, frame = 0;
const QS = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
const NOPHOTO = QS.get('treephoto') === '0', NOURBAN = QS.get('urbantrees') === '0';   // ?treephoto=0: coarse tints only, ?urbantrees=0

const QO = { R: 0, D0: 0, on: true, surf: false };   // reused (no per-frame garbage)
function quality() {
  const q = ctx.quality; let lvl = typeof q === 'string' ? q : q?.level || 'high';
  if (!Q[lvl]) lvl = 'high';
  const o = QO; o.surf = CANOPY && lvl !== 'low'; o.R = Q[lvl].R; o.D0 = Q[lvl].D0; o.on = !(q && typeof q === 'object' && q.trees === false);
  if (q && typeof q === 'object' && Number.isFinite(q.treeRadius)) {   // perf.js presets: 1500 / 3500 / 6000
    o.R = Math.min(ULTRA() ? 6000 : 4500, Math.max(1200, q.treeRadius)); o.D0 = Math.min(450, Math.max(200, o.R * 0.11));
  }
  return o;
}
// must match the vertex shader and trees.worker.js. Where the canopy surface (canopy.js) is on (not on low) fewer instances do: only
// the tops that stick out of it are seen further away, and the two satellite trees per instance are not drawn (setSurface)
let KP = KEEP_P, K2 = 0.9;
const keep = (d, D0, R) => (d < D0 ? 1 : Math.pow(D0 / d, KP)) * Math.min(1, Math.max(0, (R - d) / 500));
const keep2 = (d, D0) => Math.min(1, Math.max(0, (D0 * K2 - d) / 200));

// ---------------------------------------------------------------- foliage atlas (procedural, built once at init)
// One RGBA8 texture, 2048 x 1024, own mip chain (alpha scaled per cell and level so the alpha-tested coverage stays the
// same in every mip: distant crowns do not thin out). R = leaf shade (0 deep inside the crown .. 1 outer leaf; albedo +
// occlusion), G / B = normal x / y in the card's frame, A = coverage.
//  left half, 4 cells of 512: two spruce branch fans (twigs with needles, base at the cell bottom), two broadleaf
//    leaf clusters (layered leaf blobs, dark inside); painted with canvas 2D
//  right half: the far-LOD impostors, rendered here on the CPU from the near meshes below with those leaf textures
//    (z-buffered, 2x supersampled): per kind 2 variants x (side view 256 x 512 with the sphere normal baked, top view
//    256 x 256); + a bark cell
const ATW = 2048, ATH = 1024;
const CELL = { fanA: [0, 0], fanB: [512, 512], leafA: [512, 0], leafB: [0, 512] };
const IMP_X = [1024, 1536], BARK = [1032, 776, 240, 240], MASS = [1288, 776, 240, 240];   // impostor cells of kind k: x = IMP_X[k] (+ 256 for variant B)
const HW = 0.62, BBH = 1.04;                                // impostor half width (crown widths), height (tree heights)
const JB = CANOPY ? 0.3 : 0.16;                            // branch length variation per spruce
const ASPECT = [0.31, 0.62];                                // representative crown width / height (impostor normals, depth)
const mulberry = a => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const tick = () => new Promise(r => setTimeout(r, 0));

// spruce branch seen from above: 5 main twigs fanning out of the cell's bottom centre, side twigs, needles; a dark
// under-layer first, brighter towards the tips
function paintFan(g, ox, oy, rnd) {
  const S = 512, segs = [];
  const grow = (x, y, ang, len, lvl, wd, tone) => {
    const n = Math.max(2, Math.round(len / 5)); let side = rnd() < 0.5 ? 1 : -1;
    for (let i = 0; i < n; i++) {
      const t = i / n; ang += (rnd() - 0.5) * 0.1;
      const nx = x + Math.sin(ang) * 5, ny = y - Math.cos(ang) * 5;
      segs.push(x, y, nx, ny, ang, tone, wd * (1 - 0.65 * t));
      x = nx; y = ny;
      if (lvl < 2 && i > 0 && i % 3 === 0) { side = -side; grow(x, y, ang + side * (0.7 + rnd() * 0.3), len * (lvl ? 0.3 : 0.28) * (1 - 0.75 * t) + 8, lvl + 1, lvl ? 6 : 8.5, (rnd() - 0.5) * 0.3); }
    }
  };
  const A = [-0.5, -0.25, 0, 0.25, 0.5], Ls = [0.7, 0.88, 0.97, 0.88, 0.7];
  for (let b = 0; b < 5; b++) grow(256 + A[b] * 20, 506, A[b] + (rnd() - 0.5) * 0.1, (S - 26) * Ls[b] * (0.9 + 0.1 * rnd()), 0, 9, 0);
  g.save(); g.translate(ox, oy); g.beginPath(); g.rect(3, 3, S - 6, S - 6); g.clip(); g.lineCap = 'round';
  const line = (x0, y0, x1, y1, w, sh) => { const v = Math.round(255 * Math.min(1, Math.max(0.05, sh))); g.strokeStyle = `rgb(${v},${v},${v})`; g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
  for (let pass = 0; pass < 3; pass++) for (let q = 0; q < segs.length; q += 7) {
    const x = segs[q], y = segs[q + 1], x1 = segs[q + 2], y1 = segs[q + 3], ang = segs[q + 4], wd = segs[q + 6];
    const rr = Math.min(1, Math.hypot(x - 256, y - 506) / 470), top = 0.34 + 0.42 * rr + segs[q + 5];
    if (pass === 0) line(x, y + 3, x1, y1 + 3, wd * 1.5 + 5, 0.15 + 0.12 * rnd());           // shaded underside
    else if (pass === 1) {
      line(x, y, x1, y1, wd * 1.2 + 2, top + (rnd() - 0.5) * 0.16);                           // the frond
      for (let sgn = -1; sgn <= 1; sgn += 2) for (let m = 0; m < 2; m++) {                    // needle fringe
        const a = ang + sgn * (0.6 + 0.5 * rnd()), l = wd * 0.6 + 3 + 3 * rnd(), bx = x + (x1 - x) * rnd(), by = y + (y1 - y) * rnd();
        line(bx, by, bx + Math.sin(a) * l, by - Math.cos(a) * l, 1.7, top + 0.1 + (rnd() - 0.5) * 0.3);
      }
    } else line(x, y, x1, y1, Math.max(1, wd * 0.28), top * 0.55);                            // darker midrib
  }
  g.restore();
}
// spruce frond (canopy.js look): one long axis, comb-like side twigs that shorten towards the tip, gaps between them, bright
// young needles at the ends -> feathery outline instead of a leaf shape
function paintFrond(g, ox, oy, rnd) {
  const S = 512; g.save(); g.translate(ox, oy); g.beginPath(); g.rect(3, 3, S - 6, S - 6); g.clip(); g.lineCap = 'round';
  const line = (x0, y0, x1, y1, w, sh) => { const v = Math.round(255 * Math.min(1, Math.max(0.05, sh))); g.strokeStyle = `rgb(${v},${v},${v})`; g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
  const twig = (x, y, a, len, w, b0, b1) => {   // needles along a slightly drooping twig
    const n = Math.max(3, Math.round(len / 7)); let px = x, py = y;
    for (let i = 0; i < n; i++) {
      const t = (i + 1) / n, nx = px + Math.sin(a) * len / n, ny = py - Math.cos(a) * len / n, sh = b0 + (b1 - b0) * t + (rnd() - 0.5) * 0.14;
      line(px, py, nx, ny, w * (1 - 0.55 * t), sh);
      for (const q of [-1, 1]) { const l = w * (1.05 - 0.6 * t) + 2 * rnd(), an = a + q * (0.75 + 0.3 * rnd()); line(px, py, px + Math.sin(an) * l, py - Math.cos(an) * l, 2.4, sh + 0.08); }
      px = nx; py = ny; a *= 0.985;
    }
  };
  const ax = [], N = 27; let x = 256, a = 0;
  for (let i = 0; i <= N; i++) { ax.push(x); a += (rnd() - 0.5) * 0.05; x += Math.sin(a) * 18; a *= 0.9; }
  for (let i = 0; i < N; i++) line(ax[i], 508 - i * 18, ax[i + 1], 490 - i * 18, 9 * (1 - 0.7 * i / N), 0.2);
  for (let i = 0; i < N; i++) for (const q of [-1, 1]) {
    const t = i / N, len = (215 * Math.pow(1 - t, 0.75) * Math.min(1, 0.45 + 3 * t) + 14) * (0.72 + 0.45 * rnd()), an = q * (1.0 - 0.45 * t + (rnd() - 0.5) * 0.2);
    twig(ax[i], 506 - i * 18 - 9 * (q > 0), an, len, 11 - 3 * t, 0.22 + 0.2 * t, 0.62 + 0.38 * t);
  }
  twig(ax[N], 508 - N * 18, 0, 22, 8, 0.7, 1);
  g.restore();
}
// broadleaf spray: ~16 leaf clusters on twigs, each three layers of small leaves (dark and wide first, bright centre last)
function paintLeaves(g, ox, oy, rnd) {
  const S = 512, blobs = [[256, 256, 62]];
  for (let tries = 0; blobs.length < 17 && tries < 400; tries++) {
    const a = rnd() * 6.283, r = S * 0.39 * Math.sqrt(rnd()) * (0.8 + 0.2 * Math.sin(a * 3 + 1)), x = 256 + Math.cos(a) * r, y = 256 + Math.sin(a) * r;
    if (blobs.every(b => Math.hypot(b[0] - x, b[1] - y) > S * 0.115)) blobs.push([x, y, S * (0.075 + 0.05 * rnd())]);
  }
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) * 0.82;
  g.save(); g.translate(ox, oy); g.beginPath(); g.rect(3, 3, S - 6, S - 6); g.clip();
  g.strokeStyle = 'rgb(50,50,50)'; g.lineCap = 'round';
  for (const b of blobs) { g.lineWidth = 2 + 2 * rnd(); g.beginPath(); g.moveTo(256, 256); g.quadraticCurveTo((256 + b[0]) / 2 + (rnd() - 0.5) * 40, (256 + b[1]) / 2 + (rnd() - 0.5) * 40, b[0], b[1]); g.stroke(); }
  const base = [0.24, 0.55, 0.92], spread = [1.0, 0.82, 0.55], cnt = [170, 130, 90];
  for (let l = 0; l < 3; l++) for (const b of blobs) for (let i = 0; i < cnt[l]; i++) {
    const x = b[0] + gauss() * b[2] * spread[l] * 1.25, y = b[1] + gauss() * b[2] * spread[l] * 1.25, a = 4 + 3.5 * rnd();
    const v = Math.round(255 * Math.min(1, base[l] * (0.75 + 0.5 * rnd())));
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.beginPath(); g.ellipse(x, y, a, a * (0.45 + 0.25 * rnd()), rnd() * 3.14, 0, 6.283); g.fill();
  }
  g.restore();
}

// ---- meshes (CPU): unit tree space (x, z in crown widths, y in tree heights), uv in atlas pixels
// info = (occlusion, type: 0 crown card / 1 wood / 2 far side billboard / 3 far top card, card id, far sub-tree)
const newMesh = () => ({ pos: [], nor: [], uv: [], info: [], pa: [], idx: [] });
const addV = (M, p, n, uv, info, pa) => { M.pos.push(p[0], p[1], p[2]); M.nor.push(n[0], n[1], n[2]); M.uv.push(uv[0], uv[1]); M.info.push(info[0], info[1], info[2], info[3]); M.pa.push(...(pa || p)); return M.pos.length / 3 - 1; };
const nrm3 = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function wood(M, sides, r0, r1, a, b, ao) {   // tapered stem from a to b (bark cell)
  const s0 = M.pos.length / 3;
  for (let k = 0; k <= sides; k++) {
    const an = k / sides * Math.PI * 2, c = Math.cos(an), s = Math.sin(an), u = BARK[0] + BARK[2] * k / sides;
    addV(M, [a[0] + c * r0, a[1], a[2] + s * r0], [c, 0, s], [u, BARK[1] + BARK[3]], [ao * 0.8, 1, 0, 0]);
    addV(M, [b[0] + c * r1, b[1], b[2] + s * r1], [c, 0, s], [u, BARK[1]], [ao, 1, 0, 0]);
  }
  for (let k = 0; k < sides; k++) { const q = s0 + 2 * k; M.idx.push(q, q + 2, q + 1, q + 2, q + 3, q + 1); }
}
// spruce: a stem to the tip and 34 drooping branch cards on a golden-angle spiral (no rings), long at the base, short
// and steep at the top, each a trapezoid with a branch-fan texture; 2 crossed cards as the leader
function coniferMesh() {
  const M = newMesh(), rnd = mulberry(7), N = CANOPY ? 48 : 46, CR = CANOPY ? 0.15 : 0.2;
  wood(M, 5, 0.04, 0.004, [0, 0, 0], [0, 1.0, 0], 0.5);
  { // opaque dark core (needle mass around the stem): the crown is never see-through
    const s0 = M.pos.length / 3, S = 6;
    for (let k = 0; k <= S; k++) {
      const a = k / S * Math.PI * 2, c = Math.cos(a), s = Math.sin(a), u = MASS[0] + MASS[2] * k / S;
      addV(M, [c * CR, 0.15, s * CR], nrm3([c, 0.25, s]), [u, MASS[1] + MASS[3]], [CANOPY ? 0.4 : 0.22, 0, 0, 0], [0, 0.5, 0]);
      addV(M, [c * 0.004, 0.97, s * 0.004], nrm3([c, 0.25, s]), [u, MASS[1]], [0.45, 0, 0, 0], [0, 0.5, 0]);
    }
    for (let k = 0; k < S; k++) { const q = s0 + 2 * k; M.idx.push(q, q + 2, q + 1, q + 2, q + 3, q + 1); }
  }
  for (let i = 0; i < N; i++) {
    const f = i / (N - 1), a = i * 2.39996 + rnd() * 0.5, c = Math.cos(a), s = Math.sin(a);
    const y = 0.11 + 0.86 * Math.pow(f, 0.92) + (rnd() - 0.5) * 0.02 * (1 - f);
    const L = (0.47 * Math.pow(1 - f, 0.85) + 0.035) * (0.85 + 0.3 * rnd());
    const cell = i & 1 ? CELL.fanB : CELL.fanA, id = 1 + i, piv = [c * L * 0.5, y, s * L * 0.5], tw = (rnd() - 0.5) * 0.08 * L;
    // 3 cross sections: at the stem, half way out (still rising a little), the hanging tip (slightly twisted)
    const sec = [[0.01, y + 0.1 * L, 0.12 * L, 60, 508, 0.3 + 0.25 * f, [c * 0.2, 0.98, s * 0.2], 0],
      [0.55 * L, y + 0.03 * L, 0.4 * L, 190, 256, 0.55 + 0.25 * f, [c * 0.5, 0.86, s * 0.5], -0.3 * tw],
      [L, y - 0.2 * L, 0.54 * L, 252, 4, 0.74 + 0.26 * f, [c * 0.9, 0.45, s * 0.9], tw]];
    let v0 = M.pos.length / 3;
    for (const [r, yy, w, du, v, ao, n, t] of sec) {
      addV(M, [c * r + s * w, yy + t, s * r - c * w], nrm3(n), [cell[0] + 256 - du, cell[1] + v], [ao, 0, id, 0], piv);
      addV(M, [c * r - s * w, yy - t, s * r + c * w], nrm3(n), [cell[0] + 256 + du, cell[1] + v], [ao, 0, id, 0], piv);
    }
    M.idx.push(v0, v0 + 1, v0 + 3, v0, v0 + 3, v0 + 2, v0 + 2, v0 + 3, v0 + 5, v0 + 2, v0 + 5, v0 + 4);
    if (i % 2 === 0 && f < 0.9) {   // hanging twig curtain under the branch (vertical card along it): body from the side
      const n = [-s, 0.3, c], hd = 0.3 * L; v0 = M.pos.length / 3;
      addV(M, [c * 0.05, y + 0.08 * L, s * 0.05], nrm3([n[0] + c * 0.3, 0.5, n[2] + s * 0.3]), [cell[0] + 256, cell[1] + 500], [0.4, 0, id, 0], piv);
      addV(M, [c * L, y - 0.2 * L, s * L], nrm3([c, 0.4, s]), [cell[0] + 256, cell[1] + 30], [0.8, 0, id, 0], piv);
      addV(M, [c * L * 0.95, y - 0.2 * L - hd, s * L * 0.95], nrm3([c, 0.1, s]), [cell[0] + 490, cell[1] + 110], [0.6, 0, id, 0], piv);
      addV(M, [c * 0.05, y + 0.08 * L - hd * 0.6, s * 0.05], nrm3([n[0] + c * 0.3, 0.3, n[2] + s * 0.3]), [cell[0] + 420, cell[1] + 500], [0.3, 0, id, 0], piv);
      M.idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
    }
  }
  return M;
}
// broadleaf: stem + 3 limbs, 20 leaf cards on a flattened sphere shell (roughly tangent, randomly tilted and rolled)
// + 3 big dark cards through the middle; normals = sphere normals (soft crown shading, no card look)
const CROWN_C = [0, CANOPY ? 0.57 : 0.62, 0], CROWN_R = [0.5, CANOPY ? 0.41 : 0.37, 0.5];
function broadMesh() {
  const M = newMesh(), rnd = mulberry(11), C = CROWN_C, R = CROWN_R, N = CANOPY ? 28 : 20;
  wood(M, 5, 0.03, 0.02, [0, 0, 0], [0, 0.5, 0], 0.55);
  for (let b = 0; b < 3; b++) { const a = b * 2.1 + 0.4; wood(M, 3, 0.014, 0.004, [0, 0.4, 0], [Math.cos(a) * 0.22, 0.76, Math.sin(a) * 0.22], 0.5); }
  const card = (ds, u, v, hs, ao, d, id, cell) => {
    const piv = [C[0] + R[0] * ds[0], C[1] + R[1] * ds[1], C[2] + R[2] * ds[2]], fl = rnd() < 0.5 ? 1 : 0, v0 = M.pos.length / 3;
    for (const [cx, cy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const q = [ds[0] + (u[0] * cx + v[0] * cy) * hs, ds[1] + (u[1] * cx + v[1] * cy) * hs, ds[2] + (u[2] * cx + v[2] * cy) * hs];
      const n = nrm3([q[0] * 0.8 + d[0] * 0.4, q[1] * 0.8 + d[1] * 0.4 + 0.12, q[2] * 0.8 + d[2] * 0.4]);
      const ux = (fl ? -cx : cx) > 0 ? 508 : 4, uy = cy > 0 ? 4 : 508;
      addV(M, [C[0] + R[0] * q[0], C[1] + R[1] * q[1], C[2] + R[2] * q[2]], n, [cell[0] + ux, cell[1] + uy], [ao, 0, id, 0], piv);
    }
    M.idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
  };
  for (let i = 0; i < N; i++) {
    const yy = 0.95 - 1.7 * (i + 0.5) / N, r = Math.sqrt(1 - yy * yy), a = i * 2.39996 + rnd() * 0.6, d = [r * Math.cos(a), yy, r * Math.sin(a)];
    const ds = [d[0] * 0.72, (d[1] < 0 ? d[1] * 0.62 : d[1]) * 0.72, d[2] * 0.72];
    const n = nrm3([d[0] + (rnd() - 0.5) * 0.9, d[1] + (rnd() - 0.5) * 0.9, d[2] + (rnd() - 0.5) * 0.9]);
    let u = nrm3(cross3(n, Math.abs(n[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), v = cross3(n, u);
    const ro = rnd() * 6.283, cr = Math.cos(ro), sr = Math.sin(ro);
    [u, v] = [[u[0] * cr + v[0] * sr, u[1] * cr + v[1] * sr, u[2] * cr + v[2] * sr], [v[0] * cr - u[0] * sr, v[1] * cr - u[1] * sr, v[2] * cr - u[2] * sr]];
    const t = Math.min(1, Math.max(0, (d[1] + 0.8) / 1.4));
    card(ds, u, v, CANOPY ? 0.4 + 0.2 * rnd() : 0.54 + 0.2 * rnd(), 0.6 + 0.4 * t * t * (3 - 2 * t), d, 1 + i, i & 1 ? CELL.leafB : CELL.leafA);
  }
  for (let j = 0; j < 3; j++) {
    const b = j * 1.047 + rnd() * 0.5;
    card([(rnd() - 0.5) * 0.2, 0.04, (rnd() - 0.5) * 0.2], [Math.cos(b), 0, Math.sin(b)], [0, 1, 0], 0.74, 0.42, [0, 0.3, 0], 40 + j, j & 1 ? CELL.leafA : CELL.leafB);
  }
  return M;
}
// far LOD: per instance 3 trees (the instance's own + 2 satellites that grow in as the instance density thins out with
// distance), each one camera-facing side impostor + one horizontal top-view card
function farMesh(kind) {
  const M = newMesh(), x0 = IMP_X[kind], cu = (x0 + 128) / ATW;
  for (let sub = 0; sub < 3; sub++) {   // (sub 0 first: setSurface draws only that where the lifted surface closes the gaps)
    let v0 = M.pos.length / 3;
    const tw = kind ? 1 : 0.32;   // spruce: a trapezoid around the cone (fewer empty texels to test)
    for (const [x, y] of [[-0.5, 0], [0.5, 0], [0.5 * tw, 1], [-0.5 * tw, 1]]) addV(M, [x, y, 0], [0, 0, 1], [x0 + 0.5 + (x + 0.5) * 255, 0.5 + (1 - y) * 511], [1, 2, 0, sub], [cu, 0, 0]);
    M.idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
    v0 = M.pos.length / 3;
    for (const [x, z] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) addV(M, [x, 0, z], [0, 1, 0], [x0 + 0.5 + (x + 0.5) * 255, 512.5 + (z + 0.5) * 255], [1, 3, 0, sub], [cu, 0, 0]);
    M.idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
  }
  return M;
}
// per-tree variation of the near mesh as in the vertex shader (for the two impostor variants)
function jitterMesh(M, kind, seed) {
  const P = Float32Array.from(M.pos), jit = (d, s) => { const x = Math.sin((d[0] * 12.99 + d[1] * 78.23 + d[2] * 37.72) * 43758.55 + s * 17); return x - Math.floor(x) - 0.5; };
  for (let v = 0; v < P.length / 3; v++) {
    if (M.info[4 * v + 1] > 0.5) continue;
    if (kind) {
      const pv = [M.pa[3 * v], M.pa[3 * v + 1], M.pa[3 * v + 2]], j = jit(pv, seed), j2 = jit([pv[2], pv[0], pv[1]], seed + 0.3);
      for (let c = 0; c < 3; c++) P[3 * v + c] = pv[c] + (P[3 * v + c] - pv[c]) * (1 + 0.4 * j) + (pv[c] - CROWN_C[c]) * 0.36 * j2;
    } else { const s = 1 + JB * Math.sin(seed * 40 + M.info[4 * v + 2] * 2.3); P[3 * v] *= s; P[3 * v + 2] *= s; }
  }
  return P;
}
// software rasteriser: mesh M (positions P) seen from the side (camera on +z, x right, y up) or from above into the
// atlas cell at (cx, cy), cw x ch pixels, 2 x 2 supersampled, alpha-tested against the leaf cells of atlas level 0
function rasterImpostor(M, P, top, asp, A0, cx, cy, cw, ch) {
  const SS = 2, W = cw * SS, H = ch * SS, nv = P.length / 3;
  const dep = new Float32Array(W * H).fill(-1e9), sh = new Float32Array(W * H), nx = new Float32Array(W * H), ny = new Float32Array(W * H), cov = new Uint8Array(W * H);
  const X = new Float32Array(nv), Y = new Float32Array(nv), D = new Float32Array(nv), UV = M.uv, NO = M.nor, IN = M.info;
  for (let v = 0; v < nv; v++) {
    X[v] = (P[3 * v] / (2 * HW) + 0.5) * W;
    if (top) { Y[v] = (P[3 * v + 2] / (2 * HW) + 0.5) * H; D[v] = P[3 * v + 1]; } else { Y[v] = (1 - P[3 * v + 1] / BBH) * H; D[v] = P[3 * v + 2] * asp; }
  }
  for (let t = 0; t < M.idx.length; t += 3) {
    const a = M.idx[t], b = M.idx[t + 1], c = M.idx[t + 2];
    const area = (X[b] - X[a]) * (Y[c] - Y[a]) - (X[c] - X[a]) * (Y[b] - Y[a]); if (Math.abs(area) < 1e-6) continue;
    const inv = 1 / area, wd = IN[4 * a + 1] > 0.5;
    const x0 = Math.max(0, Math.floor(Math.min(X[a], X[b], X[c]))), x1 = Math.min(W - 1, Math.ceil(Math.max(X[a], X[b], X[c])));
    const y0 = Math.max(0, Math.floor(Math.min(Y[a], Y[b], Y[c]))), y1 = Math.min(H - 1, Math.ceil(Math.max(Y[a], Y[b], Y[c])));
    for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
      const fx = px + 0.5, fy = py + 0.5;
      const w0 = ((X[b] - fx) * (Y[c] - fy) - (X[c] - fx) * (Y[b] - fy)) * inv; if (w0 < 0) continue;
      const w1 = ((X[c] - fx) * (Y[a] - fy) - (X[a] - fx) * (Y[c] - fy)) * inv; if (w1 < 0) continue;
      const w2 = 1 - w0 - w1; if (w2 < 0) continue;
      const k = py * W + px, d = w0 * D[a] + w1 * D[b] + w2 * D[c]; if (d <= dep[k]) continue;
      const u = w0 * UV[2 * a] + w1 * UV[2 * b] + w2 * UV[2 * c], v = w0 * UV[2 * a + 1] + w1 * UV[2 * b + 1] + w2 * UV[2 * c + 1];
      const q = ((v | 0) * ATW + (u | 0)) * 4; if (A0[q + 3] < 128) continue;
      const n0 = w0 * NO[3 * a] + w1 * NO[3 * b] + w2 * NO[3 * c], n1 = w0 * NO[3 * a + 1] + w1 * NO[3 * b + 1] + w2 * NO[3 * c + 1], n2 = w0 * NO[3 * a + 2] + w1 * NO[3 * b + 2] + w2 * NO[3 * c + 2];
      const nl = 1 / (Math.hypot(n0, n1, n2) || 1);
      dep[k] = d; cov[k] = 1; nx[k] = n0 * nl; ny[k] = (top ? n2 : n1) * nl;
      const f = top ? Math.min(1, Math.max(0, d)) : Math.min(1, Math.max(0, d / asp + 0.5));   // depth cue: inside / far side / low = darker
      sh[k] = wd ? 0.2 : A0[q] / 255 * (w0 * IN[4 * a] + w1 * IN[4 * b] + w2 * IN[4 * c]) * (top ? 0.5 + 0.5 * f : 0.72 + 0.28 * f);
    }
  }
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
    let n = 0, s = 0, a = 0, b = 0;
    for (let dj = 0; dj < SS; dj++) for (let di = 0; di < SS; di++) { const k = (j * SS + dj) * W + i * SS + di; if (cov[k]) { n++; s += sh[k]; a += nx[k]; b += ny[k]; } }
    const o = ((cy + j) * ATW + cx + i) * 4;
    if (!n) { A0[o + 3] = 0; continue; }
    A0[o] = Math.min(255, s / n * 255); A0[o + 1] = 128 + 127 * a / n; A0[o + 2] = 128 + 127 * b / n; A0[o + 3] = 255 * n / (SS * SS);
  }
}
function buildMips(A0, cells) {
  const levels = [{ data: A0, width: ATW, height: ATH }];
  for (let w = ATW, h = ATH, src = A0; w > 1 || h > 1;) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), dst = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      let sa = 0, r = 0, g = 0, b = 0, r0 = 0, g0 = 0, b0 = 0;
      for (let k = 0; k < 4; k++) {
        const q = (Math.min(h - 1, 2 * y + (k >> 1)) * w + Math.min(w - 1, 2 * x + (k & 1))) * 4, a = src[q + 3];
        sa += a; r += src[q] * a; g += src[q + 1] * a; b += src[q + 2] * a; r0 += src[q]; g0 += src[q + 1]; b0 += src[q + 2];
      }
      const o = (y * nw + x) * 4;
      if (sa > 0) { dst[o] = r / sa; dst[o + 1] = g / sa; dst[o + 2] = b / sa; } else { dst[o] = r0 / 4; dst[o + 1] = g0 / 4; dst[o + 2] = b0 / 4; }
      dst[o + 3] = sa / 4;
    }
    levels.push({ data: dst, width: nw, height: nh }); src = dst; w = nw; h = nh;
  }
  const hist = new Uint32Array(256);
  for (const [cx, cy, cw, ch] of cells) {   // same alpha-test coverage in every level
    let c0 = 0;
    for (let y = cy; y < cy + ch; y++) for (let x = cx; x < cx + cw; x++) if (A0[(y * ATW + x) * 4 + 3] >= 128) c0++;
    c0 /= cw * ch;
    for (let L = 1; L < levels.length; L++) {
      const lv = levels[L], x0 = cx >> L, y0 = cy >> L, w = cw >> L, h = ch >> L; if (w < 4 || h < 4) break;
      hist.fill(0);
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) hist[lv.data[(y * lv.width + x) * 4 + 3]]++;
      let t = 255, acc = 0; const want = c0 * w * h;
      for (; t > 1; t--) { acc += hist[t]; if (acc >= want) break; }
      const s = Math.min(3, Math.max(1, 128 / t)); if (s <= 1.01) continue;
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) { const o = (y * lv.width + x) * 4 + 3; lv.data[o] = Math.min(255, lv.data[o] * s); }
    }
  }
  return levels;
}
async function buildAtlas(nearM) {
  const t0 = performance.now(), A0 = new Uint8Array(ATW * ATH * 4);
  for (let o = 0; o < A0.length; o += 4) { A0[o] = 110; A0[o + 1] = 128; A0[o + 2] = 128; }
  const cv = document.createElement('canvas'); cv.width = cv.height = 1024;
  const g = cv.getContext('2d', { willReadFrequently: true });
  const fan = CANOPY ? paintFrond : paintFan; fan(g, ...CELL.fanA, mulberry(101)); fan(g, ...CELL.fanB, mulberry(202));
  await tick();
  paintLeaves(g, ...CELL.leafA, mulberry(303)); paintLeaves(g, ...CELL.leafB, mulberry(404));
  const im = g.getImageData(0, 0, 1024, 1024).data;
  for (let y = 0; y < 1024; y++) for (let x = 0; x < 1024; x++) {
    const q = (y * 1024 + x) * 4, o = (y * ATW + x) * 4, a = im[q + 3];
    if (a < 8) continue;
    A0[o] = im[q]; A0[o + 3] = a;
    // relief from the painted brightness (bright = towards the viewer)
    const hx = (im[q + 8] * im[q + 11] - im[q - 8] * im[q - 5]) / 255 || 0, hy = (im[q + 8192] * im[q + 8195] - im[q - 8192] * im[q - 8189]) / 255 || 0;
    A0[o + 1] = Math.min(255, Math.max(0, 128 - hx * 0.45)); A0[o + 2] = Math.min(255, Math.max(0, 128 + hy * 0.45));
  }
  const br = mulberry(5);
  for (let x = BARK[0] - 8; x < BARK[0] + BARK[2] + 8; x++) {
    let v = 150 + 60 * br();
    for (let y = BARK[1] - 8; y < BARK[1] + BARK[3] + 8; y++) { v = Math.min(230, Math.max(90, v + (br() - 0.5) * 40)); const o = (y * ATW + x) * 4; A0[o] = v; A0[o + 1] = A0[o + 2] = 128; A0[o + 3] = 255; }
  }
  for (let y = MASS[1] - 8; y < MASS[1] + MASS[3] + 8; y++) for (let x = MASS[0] - 8; x < MASS[0] + MASS[2] + 8; x++) { const o = (y * ATW + x) * 4; A0[o] = 70 + 90 * br() * br(); A0[o + 1] = 108 + 40 * br(); A0[o + 2] = 108 + 40 * br(); A0[o + 3] = 255; }
  const cells = [[0, 0, 512, 512], [512, 0, 512, 512], [0, 512, 512, 512], [512, 512, 512, 512]];
  for (let kind = 0; kind < 2; kind++) for (let vr = 0; vr < 2; vr++) {
    await tick();
    const P = jitterMesh(nearM[kind], kind, vr ? 0.71 : 0.23), x = IMP_X[kind] + 256 * vr;
    rasterImpostor(nearM[kind], P, false, ASPECT[kind], A0, x, 0, 256, 512);
    rasterImpostor(nearM[kind], P, true, ASPECT[kind], A0, x, 512, 256, 256);
    cells.push([x, 0, 256, 512], [x, 512, 256, 256]);
  }
  await tick();
  // colour of the transparent texels next to opaque ones (bilinear filtering reaches into them)
  for (let pass = 0; pass < 2; pass++) {
    const src = pass ? A0.slice() : A0, a0 = pass ? 1 : 8;
    const todo = [];
    for (let y = 1; y < ATH - 1; y++) for (let x = 1; x < ATW - 1; x++) {
      const o = (y * ATW + x) * 4; if (src[o + 3] >= 8 || (pass && A0[o + 3] === 1)) continue;
      let n = 0, r = 0, g2 = 0, b = 0;
      for (const d of [-4, 4, -4 * ATW, 4 * ATW]) if (src[o + d + 3] >= a0) { n++; r += src[o + d]; g2 += src[o + d + 1]; b += src[o + d + 2]; }
      if (n) todo.push(o, r / n, g2 / n, b / n);
    }
    for (let i = 0; i < todo.length; i += 4) { const o = todo[i]; A0[o] = todo[i + 1]; A0[o + 1] = todo[i + 2]; A0[o + 2] = todo[i + 3]; A0[o + 3] = 1; }
  }
  await tick();
  const levels = buildMips(A0, cells);
  const tex = new THREE.DataTexture(A0, ATW, ATH, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.mipmaps = levels; tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.min(4, ctx.renderer?.capabilities?.getMaxAnisotropy?.() || 1);
  tex.needsUpdate = true;
  tex.userData.ms = performance.now() - t0;
  return tex;
}

let CAP = 0;   // pool size (instances per kind)
function mkGeo(M) {
  const g = new THREE.InstancedBufferGeometry(), uv = new Float32Array(M.uv.length);
  for (let i = 0; i < uv.length; i += 2) { uv[i] = M.uv[i] / ATW; uv[i + 1] = M.uv[i + 1] / ATH; }
  g.setAttribute('position', new THREE.Float32BufferAttribute(M.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(M.nor, 3));
  g.setAttribute('aUv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('aInfo', new THREE.Float32BufferAttribute(M.info, 4));
  g.setAttribute('aPa', new THREE.Float32BufferAttribute(M.pa, 3));
  g.setIndex(M.idx);
  g.instanceCount = 0;
  return g;
}
function instAttrs(N) {   // instance buffers: the pool of a kind (far mesh) / the small near set (near mesh)
  const P = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) P[4 * i + 3] = 2;   // free slot: hash 2 -> never shown
  const a = new THREE.InstancedBufferAttribute(P, 4), b = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
  const c = new THREE.InstancedBufferAttribute(new Uint8Array(N * 3), 3, true);
  const dm = new THREE.InstancedBufferAttribute(new Uint8Array(N * 2), 2, true);
  const ex = new THREE.InstancedBufferAttribute(new Uint8Array(N * 4), 4, true);
  for (const x of [a, b, c, dm, ex]) x.setUsage(THREE.DynamicDrawUsage);
  return { iPos: a, iData: b, iCol: c, iDmg: dm, iExt: ex };
}

// ---------------------------------------------------------------- material
// Own shader (no PBR light loop / environment map), the terrain's light model (graphics.js: hemisphere ambient + sun x
// terrain shadow x cascaded shadow, aerial perspective) so the crown colour taken from the orthophoto reads like the
// photo canopy around it. Alpha-tested foliage cards (no blending: depth + shadow maps just work). Per fragment: one
// atlas fetch, alpha test, LOD cross-fade dither, sphere normal + texture relief, wrapped sun + light through the leaves
// + back-lit glow, baked leaf shade as occlusion / albedo (dark blue-green inside, yellow-green outside), near LOD:
// cascaded shadow per fragment (the cards shadow each other: real depth in the crown). Aerial perspective, terrain
// shadow and (far LOD) the cascaded shadow are evaluated per vertex.
const HIDE = '{ gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }';
const VERT_PARS = /* glsl */`
attribute vec4 iPos;   // x y z, hash (2 = free slot)
attribute vec4 iData;  // height, crown width, rotation, slot + 2 * birth (slot 0 = base grid, 1 = near-only extra; birth in 1/64 s)
attribute vec3 iCol;
attribute vec2 iDmg;   // blast damage: level/255 (1 scorched, 2 burnt snag, 3 knocked down), fall direction/(2 pi)
attribute vec4 iExt;   // terrain gradient d/dx, d/dz (0.5 + g / 5.08), 1 = no satellites (urban tree), unused
attribute vec4 aInfo;
attribute vec3 aPa;    // near: card pivot, far: x = centre u of the impostor cell
attribute vec2 aUv;
uniform vec3 uCam, uSun, uFwd; uniform float uR, uD0, uT, uCone, uKP, uK2, uSurf;
uniform vec2 uLodD;    // LOD switch distance, cross-fade start (m)
varying vec2 vUv; varying float vFade;
vec3 treeFall(vec3 p) {   // knocked down: the stem lies along the fall direction
  float fa = iDmg.y * 6.2832, th = 1.36 + 0.18 * fract(iPos.w * 7.31);
  vec2 fd = vec2(cos(fa), sin(fa));
  float al = dot(p.xz, fd), sd = -p.x * fd.y + p.z * fd.x, ct = cos(th), st = sin(th);
  float na = al * ct + p.y * st, ny = -al * st + p.y * ct;
  return vec3(na * fd.x - sd * fd.y, ny + iData.y * 0.1, na * fd.y + sd * fd.x);
}
// k0 = the instance density kept at distance d (1 inside uD0)
float treeScale(float d, out float k0) {
  float born = floor(iData.w * 0.5), slot = iData.w - 2.0 * born;
  k0 = d < uD0 ? 1.0 : pow(uD0 / d, uKP);
  float k = k0 * clamp((uR - d) / 500.0, 0.0, 1.0);
  if (slot > 0.5) k = clamp((uD0 * uK2 - d) / 200.0, 0.0, 1.0);
  return clamp((k - iPos.w) / 0.05, 0.0, 1.0) * clamp((uT - born) * (1.0 / 45.0), 0.0, 1.0);
}
float crownJit(vec3 d, float seed) { return fract(sin(dot(d, vec3(12.99, 78.23, 37.72)) * 43758.55 + seed * 17.0)) - 0.5; }
`;
// world-space shape (+ light frame unless TREE_DEPTH), shared by the colour and the shadow-map vertex shaders
const VERT_SHAPE = /* glsl */`
  float dCam = distance(iPos.xyz, uCam), k0;
  float tS = treeScale(dCam, k0);
#ifdef TREE_NEAR
  if (dCam >= uLodD.x) tS = 0.0;
#else
  if (dCam <= uLodD.y) tS = 0.0;
#endif
#ifndef TREE_DEPTH
  if (dot(iPos.xyz - uCam, uFwd) < dCam * uCone - 45.0) tS = 0.0;   // outside the view cone (cos of its half angle)
#endif
  if (tS <= 0.0) ${HIDE}   // hidden: outside the clip volume
  float seed = fract(iPos.w * 91.7 + iData.z * 0.37);
  float dLv = floor(iDmg.x * 255.0 + 0.5), kindV = aInfo.y;
  vec2 vuv = aUv;
  vec3 transformed, oN, oT, oB, lightP; float oAO = aInfo.x, oLeaf = 1.0, oTint = 1.0;
#ifdef TREE_NEAR
  vec3 p = position; float jc = 0.0;
  if (kindV < 0.5) {
  #ifdef TREE_BROAD
    jc = crownJit(aPa, seed);   // per tree: every leaf card moves in / out and grows / shrinks -> clumpy, irregular crowns
    p = aPa + (p - aPa) * (1.0 + 0.4 * jc) + (aPa - vec3(0.0, TREE_CY, 0.0)) * (0.36 * crownJit(aPa.zxy, seed + 0.3));
  #else
    jc = sin(seed * 40.0 + aInfo.z * 2.3);   // branch lengths per tree
    p.xz *= 1.0 + TREE_JB * jc;
  #endif
    if (dLv > 1.5) p = vec3(0.0, 0.3, 0.0);   // burnt / knocked down: no crown (degenerate cards)
  } else oLeaf = 0.0;
  float cr = cos(iData.z), sr = sin(iData.z);
  transformed = vec3(cr * p.x - sr * p.z, p.y, sr * p.x + cr * p.z) * vec3(iData.y, iData.x, iData.y) * tS;
  if (dLv > 2.5) transformed = treeFall(transformed);
  transformed += iPos.xyz;
  #ifndef TREE_DEPTH
  oN = vec3(cr * normal.x - sr * normal.z, normal.y, sr * normal.x + cr * normal.z);
  oT = normalize(vec3(oN.z, 0.0, -oN.x) + vec3(1e-3, 0.0, 0.0)); oB = cross(oN, oT);
  lightP = transformed; oTint = 1.0 + 0.24 * jc;
  #endif
#else
  float sub = aInfo.w, ss = 1.0;
  vec3 base = iPos.xyz;
  float h1 = fract(seed * 13.7 + sub * 0.37), h2 = fract(seed * 57.3 + sub * 0.71);
  if (sub > 0.5) {   // satellite trees: fill the canopy where the instances thin out
    ss = (iExt.z > 0.5 || dLv > 1.5) ? 0.0 : (sub < 1.5 ? 1.0 - smoothstep(0.62, 0.97, k0) : 1.0 - smoothstep(0.38, 0.72, k0));
    if (ss <= 0.0) ${HIDE}
    ss *= 0.7 + 0.42 * h2;
    float a = iData.z + sub * 2.4 + h1 * 1.6;
    vec2 o2 = vec2(cos(a), sin(a)) * (4.5 + 3.0 * h1);
    base.xz += o2; base.y += dot((iExt.xy - 0.5) * 5.08, o2);
  }
  float grow = 1.0 - smoothstep(0.1, 0.5, k0);   // far out: fewer, broader crowns
  float bw = iData.y * ${(2 * HW).toFixed(2)} * ss * tS * (1.0 + 0.25 * grow), bh = iData.x * ${BBH.toFixed(2)} * ss * tS * (1.0 + 0.2 * grow);
  float vr = step(0.5, fract(seed * 7.13 + sub * 0.61)), mir = fract(seed * 3.7 + sub * 0.3) < 0.5 ? -1.0 : 1.0;
  float cu = aPa.x + vr * 0.125;
  vuv.x += vr * 0.125;
  if (kindV < 2.5) {
  #ifdef TREE_DEPTH
    vec2 f2 = normalize(uSun.xz + vec2(1e-4, 0.0));   // the shadow caster faces the sun
  #else
    vec2 f2 = normalize(uCam.xz - base.xz + vec2(1e-4, 0.0));
  #endif
    vec3 right = vec3(f2.y, 0.0, -f2.x);
    if (dLv > 1.5) { bw *= 0.16; vuv.x = cu + (vuv.x - cu) * 0.16; if (dLv > 2.5) bh *= 0.12; }   // snag: the stem strip only
    vec3 upC = vec3(0.0, 1.0, 0.0);
  #if defined(TREE_LEAF) && defined(TREE_BROAD) && !defined(TREE_DEPTH)
    vec3 vc = normalize(uCam - base - vec3(0.0, 0.6 * bh, 0.0));   // round crown: the card leans back, square to the view
    upC = normalize(cross(vc, right));
    upC *= sign(upC.y);
    if (dLv > 1.5) upC = vec3(0.0, 1.0, 0.0);
    transformed = base + right * (position.x * mir * bw) + vec3(0.0, 0.6 * bh, 0.0) + upC * ((position.y - 0.6) * bh);
    oN = cross(right, upC);
  #else
    transformed = base + right * (position.x * mir * bw) + vec3(0.0, position.y * bh, 0.0);
    oN = vec3(f2.x, 0.0, f2.y);
  #endif
    oT = right * mir; oB = upC;
  } else {
    float capY = TREE_CAPY * bh;
    if (dLv > 1.5) ${HIDE}
  #if defined(TREE_LEAF) && !defined(TREE_BROAD)
    if (k0 < 0.35 && uSurf > 0.5) ${HIDE}   // below the lifted canopy surface
  #endif
  #ifndef TREE_DEPTH
    vec3 toC = uCam - base - vec3(0.0, capY, 0.0);
  #if defined(TREE_LEAF) && defined(TREE_BROAD)
    float el = smoothstep(0.8, 0.95, abs(toC.y) / length(toC));
  #else
    float el = smoothstep(0.22, 0.5, abs(toC.y) / length(toC));
  #endif   // seen from the side: the top card shrinks away
    if (el <= 0.0) ${HIDE}
    bw *= el;
  #endif
    float cr = cos(iData.z + sub), sr = sin(iData.z + sub);
    oT = vec3(cr, 0.0, sr); oB = vec3(-sr, 0.0, cr); oN = vec3(0.0, 1.0, 0.0);
    transformed = base + (oT * position.x + oB * position.z) * bw + vec3(0.0, capY, 0.0);
  }
  lightP = vec3(base.x, kindV < 2.5 ? mix(base.y + 0.45 * bh, transformed.y, 0.8) : transformed.y + 1.5, base.z);
  oTint = 0.88 + 0.24 * h2;
#endif
  vUv = vuv; vFade = smoothstep(uLodD.y, uLodD.x, dCam);
`;
const VERT_MAIN = /* glsl */`
#include <common>
uniform float logDepthBufFC;
${SKY.ATMOS_GLSL}
${SHADOW_GLSL}
${VERT_PARS}
varying vec3 vW, vN, vT, vB, vCol, vFogA, vFogM, vL;
void main() {
${VERT_SHAPE}
  vW = transformed; vN = oN; vT = oT; vB = oB;
  vCol = oLeaf < 0.5 ? vec3(0.2, 0.165, 0.13) * (dLv > 1.5 ? 0.22 : 1.0) : iCol * (oTint / 2.2);
  vec3 off = transformed - cameraPosition;
  vFogA = atmApply(vec3(0.0), cameraPosition, off); vFogM = atmApply(vec3(1.0), cameraPosition, off) - vFogA;
  float sv = atmSunVis(lightP + vec3(0.0, 4.0, 0.0));
#ifndef TREE_NEAR
  if (sv > 0.0) sv *= tjSunShadow(lightP, atmSun);
#endif
  vL = vec3(oAO, oLeaf, sv);
  #include <project_vertex>
  // reversed depth (main.js), else logarithmic depth at the vertices (exact per vertex; the cards are small): no gl_FragDepth
  // in the fragment shader -> early depth test, hidden foliage layers cost (almost) nothing
${ctx.revZ ? '  #include <logdepthbuf_vertex>' : '  gl_Position.z = (log2(max(1e-6, 1.0 + gl_Position.w)) * logDepthBufFC - 1.0) * gl_Position.w;'}
}
`;
// shadow-map depth twin: position + uv only; hidden / free instances leave the clip volume (whole tree culled)
const DEPTH_VS = /* glsl */`
#define TREE_DEPTH
#include <common>
#include <logdepthbuf_pars_vertex>
${VERT_PARS}
void main() {
${VERT_SHAPE}
  #include <project_vertex>
  #include <logdepthbuf_vertex>
}
`;
const FRAG_PARS = /* glsl */`
uniform sampler2D uAtlas;
varying vec2 vUv; varying float vFade;
float tIgn() { return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))); }
bool treeCut(float a) {   // alpha test + LOD cross-fade (near and far draw complementary dither patterns)
  if (a < 0.5) return true;
#ifdef TREE_NEAR
  return vFade > 0.0 && tIgn() < vFade;
#else
  return vFade < 1.0 && tIgn() >= vFade;
#endif
}
`;
const DEPTH_FS = /* glsl */`
${FRAG_PARS}
void main() { if (treeCut(texture2D(uAtlas, vUv).a)) discard; gl_FragColor = vec4(1.0); }
`;
const FRAG = /* glsl */`
#include <common>
${SKY.ATMOS_GLSL}
${SHADOW_GLSL}
${LEAF_GLSL}
${FRAG_PARS}
varying vec3 vW, vN, vT, vB, vCol, vFogA, vFogM, vL;
void main() {
#ifdef TREE_NEAR
  vec4 t = texture2D(uAtlas, vUv, -0.6);
#else
  vec4 t = texture2D(uAtlas, vUv);
#endif
  if (treeCut(t.a)) discard;
  float leaf = vL.y;
  vec3 V = normalize(cameraPosition - vW);
#if defined(TREE_NEAR) && defined(TREE_BROAD)
  // cards seen edge-on (smeared texture) drop out
  if (leaf > 0.5 && abs(dot(normalize(cross(dFdx(vW), dFdy(vW))), V)) < 0.2 + 0.1 * tIgn()) discard;
#endif
  vec2 g = t.gb * 2.0 - 1.0;
  vec3 n = normalize(vN * sqrt(max(1.0 - dot(g, g), 0.04)) + vT * g.x + vB * g.y);
  float sh = t.r * vL.x;                                 // 0 deep inside the crown .. 1 outer leaf
#ifdef TREE_LEAF
  sh = 1.0 - (1.0 - sh) * (1.0 - sh);                    // (level of the canopy surface behind them, canopy.js)
  vec3 alb = vCol * mix(vec3(1.0), mix(LEAF_IN, LEAF_OUT, sh), leaf);
#else
  float ao = mix(0.3, 1.0, sh);
#ifdef TREE_BROAD
  vec3 alb = vCol * mix(vec3(1.0), mix(vec3(0.62, 0.74, 0.9), vec3(1.2, 1.16, 0.84), sh), leaf);
#else
  vec3 alb = vCol * mix(vec3(1.0), mix(vec3(0.6, 0.7, 0.85), vec3(1.12, 1.14, 0.95), sh), leaf);
#endif
#endif
#ifndef TREE_LEAF
  float ndl = dot(n, atmSun);
  float lam = clamp((ndl + 0.6) / 1.6, 0.0, 1.0) * mix(0.42, 1.0, sh);
  float day = smoothstep(-0.05, 0.12, atmSun.y);
  float thru = clamp(0.35 - ndl, 0.0, 1.0) * 0.22 + pow(max(dot(-V, atmSun), 0.0), 4.0) * 0.55;   // through the leaves, back-lit glow
#endif
  float sv = vL.z;
#ifdef TREE_NEAR
  if (sv > 0.0) sv *= tjSunShadow(vW, atmSun);
#endif
#ifdef TREE_LEAF
  vec3 E = leafLight(n, sh, V, sv) + atmBlastLight(vW, n);
#else
  vec3 amb = mix(atmAmbGround, atmAmbSky, 0.55 + 0.45 * n.y) * ao;
  amb = mix(amb, vec3(dot(amb, vec3(0.2126, 0.7152, 0.0722))), 0.35 * leaf);   // skylight scattered among the leaves: less blue
  vec3 E = amb + atmSunCol * (atmLight.y * sv) * (lam + thru * leaf * day * mix(0.5, 1.0, sh) * vec3(1.15, 1.25, 0.55)) + atmBlastLight(vW, n);
#endif
  vec3 col = vFogA + alb * E * vFogM;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const LODQ = { ultra: [320, 210], high: [230, 150], medium: CANOPY ? [145, 90] : [170, 110], low: CANOPY ? [105, 65] : [120, 75] };
const ULOD = { value: new THREE.Vector2(260, 160) };
const UATLAS = { value: null };
function makeMaterial(near, broad) {
  const defines = { ATM_U: '', TREE_CAPY: broad ? '0.6' : '0.2', TREE_CY: CROWN_C[1].toFixed(2), TREE_JB: JB.toFixed(2) };
  if (CANOPY) defines.TREE_LEAF = '';
  if (near) defines.TREE_NEAR = ''; if (broad) defines.TREE_BROAD = '';
  const m = new THREE.ShaderMaterial({
    defines, uniforms: { ...SKY.ATM_UNIFORMS, ...U, uLodD: ULOD, uAtlas: UATLAS },
    vertexShader: VERT_MAIN, fragmentShader: FRAG, fog: false, side: THREE.DoubleSide,
  });
  m.onBeforeCompile = function (sh) {
    Object.assign(sh.uniforms, SKY.ATM_UNIFORMS, U, { uLodD: ULOD, uAtlas: UATLAS });   // shared objects (a clone - shadows.js depth twin - copied the values)
    if (this !== m && this.colorWrite === false) {   // shadows.js depth twin: own vertex shader + alpha-tested depth
      sh.vertexShader = DEPTH_VS;
      // shadows.js assigns its trivial depth fragment shader after this hook: keep ours (the cards need the alpha test)
            try { Object.defineProperty(sh, 'fragmentShader', { get: () => DEPTH_FS, set() {}, enumerable: true, configurable: true }); }
      catch (e) { sh.fragmentShader = DEPTH_FS; }
    }
  };
  const key = 'tirol-trees-v6-' + (CANOPY ? 'l' : '') + (near ? 'n' : 'f') + (broad ? 'b' : 'c');
  m.customProgramCacheKey = () => key;
  m.userData.atmWrapped = true;
  return m;
}

// ---------------------------------------------------------------- instance pools (per kind: one buffer, exact-size segments)
// A tile owns segments [start, n] (one per worker result and kind, in mirror order). Free ranges are kept sorted and
// coalesced; allocation is first fit, so the drawn range [0, top) stays compact. Freed instances get hash 2 (never shown).
function alloc(K, n, t, below = Infinity) {
  const F = K.free;
  let s = -1;
  for (let i = 0; i < F.length && F[i] < below; i += 2) if (F[i + 1] >= n) {
    s = F[i];
    if (F[i + 1] === n) F.splice(i, 2); else { F[i] += n; F[i + 1] -= n; }
    break;
  }
  if (s < 0) {
    if (below !== Infinity || K.top + n > K.cap) return -1;
    s = K.top; K.top += n; setTop(K);
  }
  K.used += n; K.owner.set(s, t); K.ends.set(s + n, s);
  return s;
}
function setTop(K) { K.meshes[1].geometry.instanceCount = K.top; }
function release(K, s, n) {
  if (!n) return;
  K.used -= n; K.owner.delete(s); K.ends.delete(s + n);
  freeRange(K, s, n);
}
function freeRange(K, s, n) {   // dead-fill, insert into the free list (coalesced), trim the top
  const P = K.P, e = 4 * (s + n);
  P.fill(0, 4 * s, e); for (let o = 4 * s + 3; o < e; o += 4) P[o] = 2;
  addRange(K.aP, 4 * s, 4 * n); upBytes += 16 * n; stat.dead += 16 * n;
  const F = K.free;
  let i = 0; while (i < F.length && F[i] < s) i += 2;
  F.splice(i, 0, s, n);
  if (i + 2 < F.length && F[i] + F[i + 1] === F[i + 2]) { F[i + 1] += F[i + 3]; F.splice(i + 2, 2); }
  if (i > 0 && F[i - 2] + F[i - 1] === F[i]) { F[i - 1] += F[i + 1]; F.splice(i, 2); }
  const L = F.length;
  if (L && F[L - 2] + F[L - 1] === K.top) { K.top = F[L - 2]; F.length = L - 2; setTop(K); }
}
// defragment (budgeted): move the tail of the segment that ends at the top of the drawn range into the lowest hole
// that takes it (or a part of it; the tile's segment list keeps the instance order)
function compact(K) {
  const k = kinds.indexOf(K), F = K.free;
  while (K.top - K.used > Math.max(256, 0.03 * K.top) && upBytes < UPLOAD_BYTES * 0.5) {
    const s = K.ends.get(K.top); if (s === undefined) return;
    const n = K.top - s, t = K.owner.get(s), segs = t.segs[k], need = Math.min(n, 64);
    let i = 0; while (i < F.length && F[i] < s && F[i + 1] < need) i += 2;
    if (i >= F.length || F[i] >= s) return;
    const dst = F[i], m = Math.min(F[i + 1], n), src = s + n - m;
    if (F[i + 1] === m) F.splice(i, 2); else { F[i] += m; F[i + 1] -= m; }
    K.P.copyWithin(4 * dst, 4 * src, 4 * (src + m)); K.D.copyWithin(4 * dst, 4 * src, 4 * (src + m));
    K.C.copyWithin(3 * dst, 3 * src, 3 * (src + m)); K.M.copyWithin(2 * dst, 2 * src, 2 * (src + m)); K.E.copyWithin(4 * dst, 4 * src, 4 * (src + m));
    addRange(K.aP, 4 * dst, 4 * m); addRange(K.aD, 4 * dst, 4 * m); addRange(K.aC, 3 * dst, 3 * m); addRange(K.aM, 2 * dst, 2 * m); addRange(K.aE, 4 * dst, 4 * m);
    upBytes += m * IB; stat.comp += m * IB;
    let j = 0; while (segs[j] !== s) j += 2;
    K.ends.delete(s + n);
    if (m === n) { K.owner.delete(s); segs[j] = dst; }
    else { segs[j + 1] = n - m; K.ends.set(src, s); segs.splice(j + 2, 0, dst, m); }
    K.owner.set(dst, t); K.ends.set(dst + m, dst);
    freeRange(K, src, m);
  }
}
// GPU uploads are batched: written ranges are collected and handed to three.js every FLUSH_EVERY frames, merged
// (gaps < MERGE_GAP instances are uploaded too) -> few bufferSubData calls, one buffer update per attribute per flush
const stat = { res: 0, patch: 0, comp: 0, dead: 0, gpu: 0, req: 0, replace: 0, late: 0 };   // cumulative bytes / counts (ctx.trees.stat)
const pend = new Map();   // attribute -> [start, count, ...] (elements)
function addRange(attr, start, count) { let a = pend.get(attr); if (!a) pend.set(attr, a = []); a.push(start, count); nearDirty = true; }
let _rs = new Float64Array(1024);
function flush() {
  for (const [attr, a] of pend) {
    const m = a.length >> 1; if (!m) continue;
    if (_rs.length < m) _rs = new Float64Array(m * 2);
    for (let i = 0; i < m; i++) _rs[i] = a[2 * i] * 1048576 + a[2 * i + 1];   // start, count packed (count < 2^20)
    const R = _rs.subarray(0, m).sort(), gap = MERGE_GAP * attr.itemSize, bpe = attr.array.BYTES_PER_ELEMENT;
    let s0 = -1, e0 = -1;
    for (let i = 0; i < m; i++) {
      const s = Math.floor(R[i] / 1048576), e = s + R[i] % 1048576;
      if (s0 >= 0 && s <= e0 + gap) { if (e > e0) e0 = e; continue; }
      if (s0 >= 0) { attr.addUpdateRange(s0, e0 - s0); stat.gpu += (e0 - s0) * bpe; }
      s0 = s; e0 = e;
    }
    attr.addUpdateRange(s0, e0 - s0); stat.gpu += (e0 - s0) * bpe; attr.needsUpdate = true;
    a.length = 0;
  }
}

// ---------------------------------------------------------------- near set
// The near mesh (~400 vertices) only draws the instances within the LOD distance + NEAR_PAD of the camera: they are
// copied from the pools of the tiles around it into a small instance set of their own, again once the camera has moved
// 0.4 x NEAR_PAD or tile data changed (a few thousand distance tests) -> no vertex work for the far instances.
const NEAR_CAP = 7000, NEAR_PAD = 60;
let nearDirty = true, nearX = NaN, nearY = 0, nearZ = 0, nearR = 0;
function refillNear(cam) {
  const rr = ULOD.value.x + NEAR_PAD, r2 = rr * rr, cx = cam.x, cy = cam.y, cz = cam.z;
  for (let k = 0; k < 2; k++) {
    const K = kinds[k], P = K.P, D = K.D, C = K.C, M = K.M, E = K.E, N = K.near;
    const nP = N.iPos.array, nD = N.iData.array, nC = N.iCol.array, nM = N.iDmg.array, nE = N.iExt.array;
    let n = 0;
    for (const t of live) {
      if (!t.cnt[k]) continue;
      const dx = Math.max(0, t.x0 - cx, cx - t.x1), dz = Math.max(0, t.z0 - cz, cz - t.z1), dy = Math.max(0, t.y0 - cy, cy - t.y1);
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      const segs = t.segs[k];
      for (let s = 0; s < segs.length; s += 2) for (let i = segs[s], e = i + segs[s + 1]; i < e && n < NEAR_CAP; i++) {
        const o = 4 * i, ax = P[o] - cx, ay = P[o + 1] - cy, az = P[o + 2] - cz;
        if (ax * ax + ay * ay + az * az > r2) continue;
        const q = 4 * n;
        nP[q] = P[o]; nP[q + 1] = P[o + 1]; nP[q + 2] = P[o + 2]; nP[q + 3] = P[o + 3];
        nD[q] = D[o]; nD[q + 1] = D[o + 1]; nD[q + 2] = D[o + 2]; nD[q + 3] = D[o + 3];
        nE[q] = E[o]; nE[q + 1] = E[o + 1]; nE[q + 2] = E[o + 2]; nE[q + 3] = E[o + 3];
        nC[3 * n] = C[3 * i]; nC[3 * n + 1] = C[3 * i + 1]; nC[3 * n + 2] = C[3 * i + 2];
        nM[2 * n] = M[2 * i]; nM[2 * n + 1] = M[2 * i + 1];
        n++;
      }
    }
    K.meshes[0].geometry.instanceCount = n; K.nearN = n;
    if (n) for (const a of [N.iPos, N.iData, N.iCol, N.iDmg, N.iExt]) { a.clearUpdateRanges(); a.addUpdateRange(0, n * a.itemSize); a.needsUpdate = true; }
  }
  nearX = cx; nearY = cy; nearZ = cz; nearR = ULOD.value.x; nearDirty = false;
}

// ---------------------------------------------------------------- tiles
// tile record: {key, ti, tj, x0,z0,x1,z1,y0,y1 (bounds of its trees), cx,cy,cz (request centre), segs [[s,n,...],[...]],
//   cnt [n0,n1], pending (request in the worker), bver (building footprints version it was built with), live}
const tiles = new Map(), live = new Set();
let NTX = 0, NTY = 0, meta = null;   // meta from the worker: per tile forest pixel count, min/max tree base height
let worker = null, core = null, sync = false, inflight = 0, era = 0, bver = 0;
const queue = []; let qHead = 0, upBytes = 0;
let qR = 0, qD0 = 0, qSurf = false;
function setSurface(on) {   // canopy surface on: thinner instances, no satellites (all tiles are requested again by resetAll)
  KP = U.uKP.value = on ? 2.1 : KEEP_P; K2 = U.uK2.value = on ? 0.75 : 0.9; U.uSurf.value = on ? 1 : 0;
  for (const K of kinds) K.meshes[1].geometry.setDrawRange(0, on ? 12 : Infinity);   // 12 indices = the instance's own side + top card
}
const T0 = performance.now();
const nowT = () => (performance.now() - T0) * 0.064;   // 1/64 s

function post(m, tr) { if (sync) core(m); else worker.postMessage(m, tr || []); }
function onMsg(m) {
  if (m.t === 'error') { console.warn('trees worker:', m.msg); return; }
  if (m.t === 'meta') { meta = m; NTX = m.ntx; NTY = m.nty; return; }
  if (m.era !== era) return;   // from before a reset
  if (m.t === 'tiles') {
    const bt = { buf: m.buf, F: new Float32Array(m.buf, 0, m.nf), B: new Uint8Array(m.buf, 4 * m.nf, m.nb), refs: m.items.length };
    if (!bt.refs) return giveBack(bt);
    for (const it of m.items) { it.t = 'tile'; it.bt = bt; queue.push(it); }
  }
  else queue.push(m);
}
const spent = [];
function giveBack(bt) { if (!sync) worker.postMessage({ t: 'buf', buf: bt.buf }, [bt.buf]); }
function tileOf(ti, tj) {
  const key = tj * 4096 + ti;
  let t = tiles.get(key);
  if (!t) {
    const mi = tj * NTX + ti;
    t = {
      key, ti, tj, x0: ti * TP * PX + world.X0 - PX, z0: tj * TP * PZ + world.Z0 - PZ,
      x1: (ti + 1) * TP * PX + world.X0 + PX, z1: (tj + 1) * TP * PZ + world.Z0 + PZ, y0: meta.y0[mi], y1: meta.y1[mi],
      cx: 0, cy: 0, cz: 0, rx: 0, ry: 0, rz: 0, segs: [[], []], cnt: [0, 0], pending: false, bver: -1, prio: 0, force: false, retry: 0,
    };
    tiles.set(key, t);
  }
  return t;
}
function freeSegs(k, segs) { const K = kinds[k]; for (let i = 0; i < segs.length; i += 2) release(K, segs[i], segs[i + 1]); segs.length = 0; }
function freeTile(t) {
  for (let k = 0; k < 2; k++) { freeSegs(k, t.segs[k]); t.cnt[k] = 0; }
  live.delete(t);
}

// ---- applying worker results (FIFO, budgeted)
function writeInst(t, k, segs, m, born) {
  const n = m.n[k]; if (!n) return true;
  const K = kinds[k], dst = alloc(K, n, t); if (dst < 0) return false;
  segs.push(dst, n);
  const F = m.bt.F, B = m.bt.B, f = m.f[k], b = m.b[k];
  K.P.set(F.subarray(f, f + 4 * n), 4 * dst); K.D.set(F.subarray(f + 4 * n, f + 8 * n), 4 * dst);
  K.C.set(B.subarray(b, b + 3 * n), 3 * dst); K.M.set(B.subarray(b + 3 * n, b + 5 * n), 2 * dst); K.E.set(B.subarray(b + 5 * n, b + 9 * n), 4 * dst);
  // dat.w = slot + 2 * newlyIncluded -> slot + 2 * birth (already included trees: birth 0 = no fade)
  const D = K.D, P = K.P, cam = ctx.camera.position;
  for (let o = 4 * dst + 3, e = 4 * (dst + n); o < e; o += 4) if (D[o] >= 2) {
    D[o] -= 2;
    // late (already inside the shown density): counted, fades in instead of popping
    const d = Math.hypot(P[o - 3] - cam.x, P[o - 2] - cam.y, P[o - 1] - cam.z);
    if (P[o] < (D[o] ? keep2(d, qD0) : keep(d, qD0, qR))) stat.late++;
    D[o] += 2 * born;
  }
  addRange(K.aP, 4 * dst, 4 * n); addRange(K.aD, 4 * dst, 4 * n); addRange(K.aC, 3 * dst, 3 * n); addRange(K.aM, 2 * dst, 2 * n); addRange(K.aE, 4 * dst, 4 * n);
  return true;
}
function applyTile(m) {
  if (--m.bt.refs === 0) spent.push(m.bt);   // handed back after this pump
  const t = tiles.get(m.key); if (!t || !t.pending) return;
  t.pending = false; inflight--;
  const born = Math.max(1, Math.floor(nowT()));
  upBytes += (m.n[0] + m.n[1]) * IB; stat.res += (m.n[0] + m.n[1]) * IB; if (m.replace) stat.replace++;
  if (m.replace) {
    const nb = [[], []];
    for (let k = 0; k < 2; k++) if (!writeInst(t, k, nb[k], m, born)) { freeSegs(0, nb[0]); freeSegs(1, nb[1]); return full(t); }
    for (let k = 0; k < 2; k++) { freeSegs(k, t.segs[k]); t.segs[k] = nb[k]; t.cnt[k] = m.n[k]; }
  } else {
    for (let k = 0; k < 2; k++) {
      if (!writeInst(t, k, t.segs[k], m, born)) return full(t);
      t.cnt[k] += m.n[k];
    }
  }
  t.cx = t.rx; t.cy = t.ry; t.cz = t.rz; t.bver = t.redo ? -1 : t.rbver; t.redo = false;   // (redo: footprints arrived meanwhile)
  live.add(t);
}
let fullWarned = false;
function full(t) {   // pool exhausted: give the tile up (retried later; the nearest tiles are requested first)
  if (!fullWarned) { fullWarned = true; console.warn('trees: instance pool full'); }
  freeTile(t); post({ t: 'drop', key: t.key });
  t.retry = performance.now() + 2000;
}
function applyPatch(m) {
  const t = tiles.get(m.key);
  if (!t || !live.has(t) || t.cnt[0] !== m.n[0] || t.cnt[1] !== m.n[1]) return;
  upBytes += (m.n[0] + m.n[1]) * 5; stat.patch += (m.n[0] + m.n[1]) * 5;
  for (let k = 0; k < 2; k++) {
    const K = kinds[k], col = m.col[k], dmg = m.dmg[k], segs = t.segs[k];
    for (let i = 0, q = 0; i < segs.length; i += 2) {
      const dst = segs[i], n = segs[i + 1];
      K.C.set(col.subarray(3 * q, 3 * (q + n)), 3 * dst); K.M.set(dmg.subarray(2 * q, 2 * (q + n)), 2 * dst);
      addRange(K.aC, 3 * dst, 3 * n); addRange(K.aM, 2 * dst, 2 * n);
      q += n;
    }
  }
}
function pump() {
  while (qHead < queue.length && upBytes < UPLOAD_BYTES) {
    const m = queue[qHead]; queue[qHead++] = null;
    if (m.t === 'tile') applyTile(m); else if (m.t === 'patch') applyPatch(m);
  }
  for (const bt of spent) giveBack(bt);
  spent.length = 0;
  if (qHead >= queue.length) { queue.length = 0; qHead = 0; }
}

// ---- per-frame tile scan
// A live tile holds every candidate with r < keep(|tree - C| - HYST) for its request centre C (the camera predicted
// PRED_T/2 ahead). That covers what the shader can show while the camera stays within HYST of C, so the tile is
// re-evaluated (appends / rebuild in the worker) once the camera, now or LEAD s ahead, is REQ_FRAC * HYST from C.
const REQ_FRAC = 0.9, LEAD = 0.3;
let vX = 0, vY = 0, vZ = 0, lX = NaN, lY = 0, lZ = 0;
const cand = [], byPrio = (a, b) => a.prio - b.prio;
const dist3 = (t, x, y, z) => {
  const dx = Math.max(0, t.x0 - x, x - t.x1), dz = Math.max(0, t.z0 - z, z - t.z1), dy = Math.max(0, t.y0 - y, y - t.y1);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};
const reqList = [];
function scan(cam, dt) {
  // camera velocity (EMA), reset on teleports
  if (lX === lX && dt > 0) {
    const ix = (cam.x - lX) / dt, iy = (cam.y - lY) / dt, iz = (cam.z - lZ) / dt;
    if (ix * ix + iz * iz > 2000 * 2000) { vX = vY = vZ = 0; }
    else { const a = Math.min(1, dt * 3); vX += (ix - vX) * a; vY += (iy - vY) * a; vZ += (iz - vZ) * a; }
  }
  lX = cam.x; lY = cam.y; lZ = cam.z;
  // the request centre stays within HYST / 2 of the camera (it must be < HYST away for the trees behind)
  const sp = Math.hypot(vX, vY, vZ), f = Math.min(PRED_T, 600 / (sp + 1e-6)), fm = Math.min(f / 2, 0.5 * HYST / (sp + 1e-6)), fl = Math.min(LEAD, fm);
  const ax = cam.x + vX * f, ay = cam.y + vY * f, az = cam.z + vZ * f;            // predicted (look-ahead end)
  const mx = cam.x + vX * fm, my = cam.y + vY * fm, mz = cam.z + vZ * fm;          // request centre
  const bx = cam.x + vX * fl, by = cam.y + vY * fl, bz = cam.z + vZ * fl;          // re-evaluation check point
  const R = qR, reach = R + HYST + 600 + 600, now = performance.now(), lim2 = (REQ_FRAC * HYST) ** 2, over2 = (0.95 * HYST) ** 2;
  const ti0 = Math.max(0, Math.floor((cam.x - reach - world.X0) / (PX * TP))), ti1 = Math.min(NTX - 1, Math.floor((cam.x + reach - world.X0) / (PX * TP)));
  const tj0 = Math.max(0, Math.floor((cam.z - reach - world.Z0) / (PZ * TP))), tj1 = Math.min(NTY - 1, Math.floor((cam.z + reach - world.Z0) / (PZ * TP)));
  cand.length = 0;
  for (let tj = tj0; tj <= tj1; tj++) for (let ti = ti0; ti <= ti1; ti++) {
    if (!meta.cnt[tj * NTX + ti]) continue;   // no forest
    const t = tileOf(ti, tj);
    if (t.pending || (t.retry && now < t.retry)) continue;
    const dNow = dist3(t, cam.x, cam.y, cam.z), dMin = Math.min(dNow, dist3(t, ax, ay, az));
    if (!live.has(t)) {
      if (dMin - HYST >= R) continue;
      t.prio = dNow < R ? dNow - 1e6 : dMin;   // missing while (possibly) visible: first
      cand.push(t); continue;
    }
    const e0 = (cam.x - t.cx) ** 2 + (cam.y - t.cy) ** 2 + (cam.z - t.cz) ** 2, e1 = (bx - t.cx) ** 2 + (by - t.cy) ** 2 + (bz - t.cz) ** 2;
    if (t.bver !== bver) { t.prio = dMin + 2e4; cand.push(t); continue; }   // building footprints arrived: rebuild
    if (e0 < lim2 && e1 < lim2) continue;
    if (dMin - HYST >= R && !t.cnt[0] && !t.cnt[1]) continue;   // nothing there now or soon
    t.prio = e0 > over2 ? dNow - 1e6 : dMin;
    cand.push(t);
  }
  // drop tiles out of reach
  for (const t of live) {
    if (t.pending) continue;
    if (Math.min(dist3(t, cam.x, cam.y, cam.z), dist3(t, ax, ay, az)) - HYST > R + 300) { freeTile(t); post({ t: 'drop', key: t.key }); }
  }
  if (!cand.length) return;
  const slots = Math.min(sync ? 4 : 24, INFLIGHT - inflight);
  if (slots <= 0) return;
  if (cand.length > slots) cand.sort(byPrio);
  reqList.length = 0;
  for (let c = 0; c < Math.min(slots, cand.length); c++) {
    const t = cand[c];
    t.pending = true; inflight++; t.retry = 0;
    t.rx = mx; t.ry = my; t.rz = mz; t.rbver = bver;
    reqList.push({ key: t.key, ti: t.ti, tj: t.tj, cx: mx, cy: my, cz: mz, force: live.has(t) && t.bver !== bver });
  }
  stat.req += reqList.length;
  post({ t: 'gen', era, R: qR, D0: qD0, HY: HYST, KP, K2, list: reqList });   // cloned by postMessage / used at once
}
function resetAll() {   // radius / density changed: start over
  for (const t of live) freeTile(t);
  for (const t of tiles.values()) { t.pending = false; t.retry = 0; }
  inflight = 0; queue.length = 0; qHead = 0; era++;
  post({ t: 'reset', era });
}

// ---- damage + buildings -> worker
let seenDmgV = -1;
function syncDamage() {
  const Dm = ctx.damage;
  if (!Dm?.areas || Dm.version === seenDmgV) return;
  seenDmgV = Dm.version;
  post({ t: 'dmg', epoch: Dm.epoch, areas: Dm.areas.map(a => ({ x: a.x, z: a.z, r: a.r, id: a.id })) });
}
let bJob = null;
function syncBuildings() {
  const B = ctx.buildings;
  if (!bJob && B !== seenB && B?.topAt && Array.isArray(B.list)) {
    seenB = B; const list = B.list;
    let np = 0; for (const b of list) np += b.pts.length;
    bJob = { list, i: 0, np: 0, pts: new Float64Array(np), off: new Int32Array(list.length + 1), box: new Float64Array(4 * list.length) };
  }
  if (!bJob) return;
  const J = bJob, t0 = performance.now();   // packed in ~1 ms slices
  while (J.i < J.list.length) {
    const b = J.list[J.i];
    J.off[J.i] = J.np; J.pts.set(b.pts, J.np); J.np += b.pts.length;
    J.box[4 * J.i] = b.x0; J.box[4 * J.i + 1] = b.z0; J.box[4 * J.i + 2] = b.x1; J.box[4 * J.i + 3] = b.z1;
    if ((++J.i & 255) === 0 && performance.now() - t0 > 1) return;
  }
  J.off[J.list.length] = J.np;
  post({ t: 'bld', pts: J.pts, off: J.off, box: J.box }, sync ? [] : [J.pts.buffer, J.off.buffer, J.box.buffer]);
  bJob = null; bver++;
}

// Bavarian building tiles (buildings.js region, streamed): their footprints (with courtyards) go to the worker per tile,
// packed in ~1 ms slices; the tree tiles under a new building tile are rebuilt (no trees inside houses, urban trees
// next to them). Dropped building tiles are dropped in the worker as well.
const sentR = new Map();   // region tile key -> tile
let rJob = null;
function syncRegion() {
  const R = ctx.buildings?.region; if (!R?.list) return;
  if (!rJob) {
    for (const [k, t] of sentR) if (t.state !== 3 || !t.list) { sentR.delete(k); post({ t: 'bldRdrop', key: k }); }
    const t = R.list.find(t => t.state === 3 && t.list && !sentR.has(t.key));
    if (!t) return;
    let np = 0, nr = 0;
    for (const b of t.list) { np += b.pts.length; nr++; if (b.holes) for (const h of b.holes) { np += h.length; nr++; } }
    rJob = { t, list: t.list, i: 0, np: 0, nr: 0, pts: new Float64Array(np), ro: new Int32Array(nr + 1), bo: new Int32Array(t.list.length + 1), box: new Float64Array(4 * t.list.length) };
  }
  const J = rJob, t0 = performance.now();
  if (J.t.state !== 3 || J.t.list !== J.list) { rJob = null; return; }   // dropped meanwhile
  while (J.i < J.list.length) {
    const b = J.list[J.i];
    J.bo[J.i] = J.nr;
    for (const ring of b.holes ? [b.pts, ...b.holes] : [b.pts]) { J.ro[J.nr++] = J.np; J.pts.set(ring, J.np); J.np += ring.length; }
    J.box[4 * J.i] = b.x0; J.box[4 * J.i + 1] = b.z0; J.box[4 * J.i + 2] = b.x1; J.box[4 * J.i + 3] = b.z1;
    if ((++J.i & 255) === 0 && performance.now() - t0 > 1) return;
  }
  J.bo[J.list.length] = J.nr; J.ro[J.nr] = J.np;
  const T = J.t;
  post({ t: 'bldR', key: T.key, pts: J.pts, ro: J.ro, bo: J.bo, box: J.box }, sync ? [] : [J.pts.buffer, J.ro.buffer, J.bo.buffer, J.box.buffer]);
  sentR.set(T.key, T); rJob = null;
  for (const tt of tiles.values()) if (tt.x1 > T.x0 && tt.x0 < T.x1 && tt.z1 > T.z0 && tt.z0 < T.z1) { if (tt.pending) tt.redo = true; else tt.bver = -1; }
}

// ---------------------------------------------------------------- init / update
function startWorker(initMsg) {
  try {
    worker = new Worker(new URL('./trees.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = e => onMsg(e.data);
    worker.onerror = e => { console.warn('trees: worker failed, generating on the main thread', e.message || e); fallback(initMsg); };
    // the photo copy goes to the worker (transferred: ~20 MB less on the main thread; a main-thread fallback has no tints)
    worker.postMessage(initMsg, initMsg.photo ? [initMsg.photo.buffer] : []);
    if (initMsg.photo) { initMsg.photo = null; photo = null; }
  } catch (e) { console.warn('trees: no module worker', e); fallback(initMsg); }
}
function fallback(initMsg) {
  if (sync) return;
  try { worker?.terminate(); } catch (e) {}
  worker = null; sync = true;
  core = createCore(m => onMsg(m));
  core(initMsg);
  resetAll();
  seenDmgV = -1; seenB = null; bJob = null; sentR.clear(); rJob = null;   // resend damage + buildings
}

export async function init() {
  world = ctx.world;
  const F = await world.loadForest?.(); if (!F?.bits) return;
  FM = F.bits; FW = F.w; FH = F.h; PX = world.WM / FW; PZ = world.DM / FH;
  try {   // low-res copy of the photo for local tree tints
    const img = ctx.orthoImg;
    if (img?.width && typeof document !== 'undefined') {
      photoW = Math.round(1024 * world.WM / 33190); photoH = Math.round(photoW * img.height / img.width);   // ~32 m/px
      const c = document.createElement('canvas'); c.width = photoW; c.height = photoH;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, photoW, photoH);
      photo = g.getImageData(0, 0, photoW, photoH).data;
    }
  } catch (e) { photo = null; }
  CAP = Math.ceil(MAXN * 1.25);
  const nearM = [coniferMesh(), broadMesh()];
  UATLAS.value = await buildAtlas(nearM);
  for (const k of [0, 1]) {
    const at = instAttrs(CAP), nat = instAttrs(NEAR_CAP), meshes = [];
    for (const near of [true, false]) {   // LOD meshes: far = the whole pool, near = the instances around the camera (refillNear)
      const geo = mkGeo(near ? nearM[k] : farMesh(k));
      for (const n in at) geo.setAttribute(n, near ? nat[n] : at[n]);
      const mesh = new THREE.Mesh(geo, makeMaterial(near, k === 1));
      mesh.frustumCulled = false; mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.userData.shadowLayer = 'trees';   // shadows.js: trees only go into the near cascades
      mesh.userData.treeLod = near ? 'near' : 'far';
      mesh.renderOrder = near ? 1 : 2;   // after the terrain / buildings, near trees first: most hidden foliage fails the early depth test
      ctx.scene.add(mesh); meshes.push(mesh);
      ctx.perf?.preupload?.(mesh);   // the (empty) pools go to the GPU before the trees are first drawn
    }
    kinds.push({ meshes, near: nat, aP: at.iPos, aD: at.iData, aC: at.iCol, aM: at.iDmg, aE: at.iExt, P: at.iPos.array, D: at.iData.array, C: at.iCol.array, M: at.iDmg.array, E: at.iExt.array, free: [], cap: CAP, top: 0, used: 0, owner: new Map(), ends: new Map() });
  }
  const R = world.RUNWAY;
  let rw = null;
  if (R) { const d = R.b.clone().sub(R.a).normalize(); rw = { ax: R.a.x, az: R.a.z, dx: d.x, dz: d.z, len: R.length }; }
  // the worker gets copies (FM / photo stay here for the main-thread fallback)
  // per-tile photos for the crown colours (the worker fetches data/img/t/TX_TY.jpg itself; 768 px per tile = forest grid)
  const TR = typeof TERRAIN !== 'undefined' ? TERRAIN : null, pOk = TR && FW === 768 * world.NCX && typeof location !== 'undefined' && !NOPHOTO;
  const cc = world.ll2world?.(48.1374, 11.5755);   // Munich (Marienplatz): urban trees from the photo canopy within 11 km
  const photoT = pOk ? { photoBase: new URL('data/img/t/', location.href).href, ptx0: TR.tx0, pty0: TR.ty0, coreJ: ((TR.coreTy0 ?? TR.ty0) - TR.ty0) * 768,
    city: cc && !NOURBAN ? { x: cc.x, z: cc.z, r: 11000 } : null } : {};
  const initMsg = { t: 'init', era, FM, FW, FH, top: F.top, hts: world.hts, relief: world.relief, W: world.W, H: world.H, cell: world.cell, WM: world.WM, DM: world.DM, X0: world.X0, Z0: world.Z0, rw, photo, photoW, photoH, leaf: CANOPY, ...photoT };
  startWorker(initMsg);
}

export function update(dt) {
  if (!kinds.length) return;
  const cam = ctx.camera.position, q = quality();
  const on = q.on;
  if (on !== enabled) { enabled = on; for (const k of kinds) for (const m of k.meshes) m.visible = on; }
  if (!on) return;
  U.uCam.value.copy(cam); U.uR.value = q.R; U.uD0.value = q.D0; U.uT.value = nowT();
  const lq = LODQ[ctx.quality?.name] || LODQ[ctx.quality?.level] || LODQ.medium; ULOD.value.set(lq[0], lq[1]);
  U.uSun.value.copy(ctx.timeOfDay?.sunDir || SKY.SUN_DIR || U.uSun.value);
  ctx.camera.getWorldDirection(U.uFwd.value);
  { const c = ctx.camera, th = Math.tan((c.fov || 60) * Math.PI / 360); U.uCone.value = Math.cos(Math.min(1.5, Math.atan(th * Math.hypot(1, c.aspect || 1.6)) + 0.06)); }
  if (!meta) return;
  if (q.R !== qR || q.D0 !== qD0 || q.surf !== qSurf) { if (qR) resetAll(); qR = q.R; qD0 = q.D0; setSurface(qSurf = q.surf); }
  updateCanopy(q.D0, ctx.quality?.level || ctx.quality?.name);
  syncBuildings();
  if (!bJob) syncRegion();
  syncDamage();
  if (++frame % FLUSH_EVERY === 0) {
    upBytes = 0;
    pump();                       // worker results -> instance segments (<= UPLOAD_BYTES per flush)
    for (const K of kinds) compact(K);
  }
  scan(cam, dt || 0);             // new requests (frees tiles out of range)
  if (frame % FLUSH_EVERY === 0) flush();
  if ((nearDirty && frame % FLUSH_EVERY === 0) || nearR !== ULOD.value.x || !((cam.x - nearX) ** 2 + (cam.y - nearY) ** 2 + (cam.z - nearZ) ** 2 < (0.4 * NEAR_PAD) ** 2)) refillNear(cam);
  let c0 = 0, c1 = 0;
  for (const t of live) { c0 += t.cnt[0]; c1 += t.cnt[1]; }
  const T = ctx.trees || (ctx.trees = {});
  T.count = c0 + c1; T.conifers = c0; T.broadleaf = c1; T.slots = kinds[0].top + kinds[1].top; T.tiles = live.size; T.pending = inflight; T.queued = queue.length - qHead; T.worker = !sync; T.stat = stat; T.atlas = UATLAS.value; T.near = (kinds[0].nearN | 0) + (kinds[1].nearN | 0);
  if (!logged && T.count && !inflight && T.queued === 0) { logged = true; console.log(`trees: ${T.count} instances (${c0} conifers) in ${live.size} tiles${sync ? ' (main thread)' : ''}`); }
}
