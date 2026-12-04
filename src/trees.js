// Trees: instanced low-poly conifers / broadleaf trees on the FOREST mask around the camera.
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
// Shadows: the depth twin (shadows.js clones the material) gets a minimal vertex shader (no normals / varyings) and
// culls invisible instances outright.
import { ctx, THREE } from './ctx.js';
import * as SKY from './sky.js';
import { TP, createCore } from './trees.worker.js';

const MAXN = Math.min(50000, Math.max(8000, ctx.quality?.treeMax || 45000));   // instance budget (for the pool size)
const HYST = 260;                                    // margin: trees are included for a camera HYST metres closer
const PRED_T = 1.2;                                  // look-ahead along the velocity (s)
const UPLOAD_BYTES = 0.5e6;                          // max instance data written / uploaded per frame
const FLUSH_EVERY = 6, MERGE_GAP = 128;
const INFLIGHT = 48;                                 // max tile requests queued in the worker
const IB = 16 + 16 + 3 + 2;                          // bytes per instance (iPos, iData, iCol, iDmg)
const Q = { high: { R: 4000, D0: 420 }, medium: { R: 3000, D0: 330 }, low: { R: 2000, D0: 240 } };
const U = { uCam: { value: new THREE.Vector3() }, uR: { value: 4200 }, uD0: { value: 480 }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uNight: { value: 0 }, uT: { value: 0 } };
let FM, FW, FH, PX, PZ, world, photo = null, photoW = 0, photoH = 0;
const kinds = [];   // [conifer, broadleaf] {mesh, geo, P, D, C, M, used, low, top, cap}
let enabled = true, seenB = null, logged = false, frame = 0;

const QO = { R: 0, D0: 0, on: true };   // reused (no per-frame garbage)
function quality() {
  const q = ctx.quality; let lvl = typeof q === 'string' ? q : q?.level || 'high';
  if (!Q[lvl]) lvl = 'high';
  const o = QO; o.R = Q[lvl].R; o.D0 = Q[lvl].D0; o.on = !(q && typeof q === 'object' && q.trees === false);
  if (q && typeof q === 'object' && Number.isFinite(q.treeRadius)) {   // perf.js presets: 1500 / 3500 / 6000
    o.R = Math.min(4500, Math.max(1200, q.treeRadius)); o.D0 = Math.min(450, Math.max(200, o.R * 0.11));
  }
  return o;
}
// must match the vertex shader
const keep = (d, D0, R) => (d < D0 ? 1 : Math.pow(D0 / d, 2.3)) * Math.min(1, Math.max(0, (R - d) / 500));
const keep2 = (d, D0) => Math.min(1, Math.max(0, (D0 * 0.9 - d) / 200));

// ---------------------------------------------------------------- geometry
function coniferGeo() {
  const pos = [], nor = [], col = [], idx = [];
  const tier = (y0, y1, r, shade) => {
    const s = 7, b = pos.length / 3, ph = y0 * 1.7;
    pos.push(0, y1, 0); nor.push(0, 1, 0); col.push(shade * 1.1, shade * 1.1, shade * 1.1);
    for (let k = 0; k < s; k++) {
      const a = (k / s) * Math.PI * 2 + ph, rr = r * (0.85 + 0.3 * ((k * 37) % 7) / 7);
      pos.push(Math.cos(a) * rr, y0, Math.sin(a) * rr);
      const n = new THREE.Vector3(Math.cos(a), 0.55, Math.sin(a)).normalize(); nor.push(n.x, n.y, n.z);
      col.push(shade * 0.55, shade * 0.55, shade * 0.55);
    }
    for (let k = 0; k < s; k++) idx.push(b, b + 1 + (k + 1) % s, b + 1 + k);
  };
  // trunk
  const t = pos.length / 3;
  for (let k = 0; k < 3; k++) { const a = k / 3 * Math.PI * 2; pos.push(Math.cos(a) * 0.05, 0, Math.sin(a) * 0.05, Math.cos(a) * 0.03, 0.3, Math.sin(a) * 0.03); nor.push(Math.cos(a), 0, Math.sin(a), Math.cos(a), 0, Math.sin(a)); col.push(0.35, 0.25, 0.2, 0.35, 0.25, 0.2); }
  for (let k = 0; k < 3; k++) { const a = t + 2 * k, b = t + 2 * ((k + 1) % 3); idx.push(a, b, a + 1, b, b + 1, a + 1); }
  tier(0.1, 0.68, 0.5, 0.8); tier(0.42, 1.0, 0.33, 1.08);
  return mkGeo(pos, nor, col, idx);
}
function broadleafGeo() {
  const g = new THREE.IcosahedronGeometry(0.5, 0), p = g.attributes.position, pos = [], nor = [], col = [], idx = [];
  // trunk
  for (let k = 0; k < 3; k++) { const a = k / 3 * Math.PI * 2; pos.push(Math.cos(a) * 0.06, 0, Math.sin(a) * 0.06, Math.cos(a) * 0.04, 0.4, Math.sin(a) * 0.04); nor.push(Math.cos(a), 0, Math.sin(a), Math.cos(a), 0, Math.sin(a)); col.push(0.3, 0.22, 0.17, 0.3, 0.22, 0.17); }
  for (let k = 0; k < 3; k++) { const a = 2 * k, b = 2 * ((k + 1) % 3); idx.push(a, b, a + 1, b, b + 1, a + 1); }
  const b0 = pos.length / 3, v = new THREE.Vector3(), map = new Map();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const key = v.toArray().map(x => x.toFixed(3)).join(',');
    if (!map.has(key)) {
      const n = v.clone().normalize();
      const lump = 1 + 0.18 * Math.sin(n.x * 7.1 + n.y * 3.3) * Math.cos(n.z * 5.7 - n.y * 2.1);
      map.set(key, pos.length / 3);
      pos.push(v.x * lump, 0.62 + v.y * 0.76 * lump, v.z * lump); nor.push(n.x, n.y * 0.8 + 0.25, n.z);
      const s = 0.55 + 0.5 * (n.y * 0.5 + 0.5); col.push(s, s, s);
    }
    idx.push(map.get(key));
  }
  return mkGeo(pos, nor, col, idx);
}
let CAP = 0;   // pool size (instances per kind)
function mkGeo(pos, nor, col, idx) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  const N = CAP, P = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) P[4 * i + 3] = 2;   // free slot: hash 2 -> never shown
  const a = new THREE.InstancedBufferAttribute(P, 4), b = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
  const c = new THREE.InstancedBufferAttribute(new Uint8Array(N * 3), 3, true);
  a.setUsage(THREE.DynamicDrawUsage); b.setUsage(THREE.DynamicDrawUsage); c.setUsage(THREE.DynamicDrawUsage);
  const dm = new THREE.InstancedBufferAttribute(new Uint8Array(N * 2), 2, true); dm.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('iPos', a); g.setAttribute('iData', b); g.setAttribute('iCol', c); g.setAttribute('iDmg', dm);
  g.instanceCount = 0;
  return g;
}

// ---------------------------------------------------------------- material
const VERT_PARS = /* glsl */`
attribute vec4 iPos;   // x y z, hash (2 = free slot)
attribute vec4 iData;  // height, crown width, rotation, slot + 2 * birth (slot 0 = base grid, 1 = near-only extra; birth in 1/64 s)
attribute vec3 iCol;
attribute vec2 iDmg;   // blast damage: level/255 (1 scorched, 2 burnt snag, 3 knocked down), fall direction/(2 pi)
uniform vec3 uCam; uniform float uR, uD0, uT;
// damaged tree shape (object space, already scaled): crowns collapse onto the stem; knocked trees tilt along the fall direction
vec3 treeDmg(vec3 p, float lv, bool isNormal) {
  float trunk = step(0.08, color.r - color.b);
  if (!isNormal) {
    p.xz *= mix(lv > 2.5 ? 0.45 : 0.1, 1.0, trunk);
    if (lv < 2.5) p.y *= mix(0.85, 2.6, trunk);
  }
  if (lv > 2.5) {
    float fa = iDmg.y * 6.2832, th = 1.36 + 0.18 * fract(iPos.w * 7.31);
    vec2 fd = vec2(cos(fa), sin(fa));
    float al = dot(p.xz, fd), sd = -p.x * fd.y + p.z * fd.x, ct = cos(th), st = sin(th);
    float na = al * ct + p.y * st, ny = -al * st + p.y * ct;
    p = vec3(na * fd.x - sd * fd.y, ny, na * fd.y + sd * fd.x);
    if (!isNormal) p.y += iData.y * 0.16;
  }
  return p;
}
varying vec3 vTreeCol; varying float vTreeH;
float treeScale() {
  float d = distance(iPos.xyz, uCam);
  float born = floor(iData.w * 0.5), slot = iData.w - 2.0 * born;
  float k = (d < uD0 ? 1.0 : pow(uD0 / d, 2.3)) * clamp((uR - d) / 500.0, 0.0, 1.0);
  if (slot > 0.5) k = clamp((uD0 * 0.9 - d) / 200.0, 0.0, 1.0);
  return clamp((k - iPos.w) / 0.05, 0.0, 1.0) * clamp((uT - born) * (1.0 / 45.0), 0.0, 1.0);
}
`;
const VERT_SHAPE = /* glsl */`
  float cr = cos(iData.z), sr = sin(iData.z);
  vec3 transformed = vec3(cr * position.x - sr * position.z, position.y, sr * position.x + cr * position.z);
  transformed *= vec3(iData.y, iData.x, iData.y) * tS;
  float dLv = floor(iDmg.x * 255.0 + 0.5);
  if (dLv > 1.5) transformed = treeDmg(transformed, dLv, false);
  transformed += iPos.xyz;
`;
const VERT_BEGIN = /* glsl */`
  float tS = treeScale();
${VERT_SHAPE}
  vTreeCol = iCol * color * (1.0 / 2.2); vTreeH = position.y;
`;
const VERT_NORMAL = /* glsl */`
  float cn = cos(iData.z), sn = sin(iData.z);
  vec3 objectNormal = normalize(vec3(cn * normal.x - sn * normal.z, normal.y, sn * normal.x + cn * normal.z));
  if (iDmg.x * 255.0 > 2.5) objectNormal = treeDmg(objectNormal, 3.0, true);
`;
// shadow-map depth twin: position only; hidden / free instances leave the clip volume (whole tree culled)
const DEPTH_VS = /* glsl */`
#include <common>
${VERT_PARS}
void main() {
  float tS = treeScale();
  if (tS <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
${VERT_SHAPE}
  gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);
}
`;
const FRAG_PARS = /* glsl */`
uniform vec3 uSun; uniform float uNight;
varying vec3 vTreeCol; varying float vTreeH;
`;

function makeMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0, vertexColors: true });
  const atm = SKY.ATM_UNIFORMS;
  m.onBeforeCompile = function (sh) {
    Object.assign(sh.uniforms, U);
    if (this !== m && this.colorWrite === false) { sh.vertexShader = DEPTH_VS; return; }   // shadows.js depth twin
    if (atm && !sh.fragmentShader.includes('#define ATM_U')) { Object.assign(sh.uniforms, atm); sh.fragmentShader = '#define ATM_U\n' + sh.fragmentShader; }
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <beginnormal_vertex>', VERT_NORMAL)
      .replace('#include <begin_vertex>', VERT_BEGIN);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= vTreeCol;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        { // sunlit needles glow a little when looking towards a low sun (golden-hour back-light)
          vec3 Vd = normalize(vViewPosition);
          vec3 sv = normalize((viewMatrix * vec4(uSun, 0.0)).xyz);
          float back = pow(max(dot(-Vd, sv), 0.0), 6.0) * smoothstep(-0.05, 0.15, uSun.y) * (1.0 - uNight);
          totalEmissiveRadiance += vTreeCol * back * 0.6 * (0.4 + vTreeH);
        }`);
  };
  m.customProgramCacheKey = () => 'tirol-trees-v3';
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
    s = K.top; K.top += n; K.geo.instanceCount = K.top;
  }
  K.used += n; K.owner.set(s, t); K.ends.set(s + n, s);
  return s;
}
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
  if (L && F[L - 2] + F[L - 1] === K.top) { K.top = F[L - 2]; F.length = L - 2; K.geo.instanceCount = K.top; }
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
    K.C.copyWithin(3 * dst, 3 * src, 3 * (src + m)); K.M.copyWithin(2 * dst, 2 * src, 2 * (src + m));
    addRange(K.aP, 4 * dst, 4 * m); addRange(K.aD, 4 * dst, 4 * m); addRange(K.aC, 3 * dst, 3 * m); addRange(K.aM, 2 * dst, 2 * m);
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
function addRange(attr, start, count) { let a = pend.get(attr); if (!a) pend.set(attr, a = []); a.push(start, count); }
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

// ---------------------------------------------------------------- tiles
// tile record: {key, ti, tj, x0,z0,x1,z1,y0,y1 (bounds of its trees), cx,cy,cz (request centre), segs [[s,n,...],[...]],
//   cnt [n0,n1], pending (request in the worker), bver (building footprints version it was built with), live}
const tiles = new Map(), live = new Set();
let NTX = 0, NTY = 0, meta = null;   // meta from the worker: per tile forest pixel count, min/max tree base height
let worker = null, core = null, sync = false, inflight = 0, era = 0, bver = 0;
const queue = []; let qHead = 0, upBytes = 0;
let qR = 0, qD0 = 0;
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
  K.C.set(B.subarray(b, b + 3 * n), 3 * dst); K.M.set(B.subarray(b + 3 * n, b + 5 * n), 2 * dst);
  // dat.w = slot + 2 * newlyIncluded -> slot + 2 * birth (already included trees: birth 0 = no fade)
  const D = K.D, P = K.P, cam = ctx.camera.position;
  for (let o = 4 * dst + 3, e = 4 * (dst + n); o < e; o += 4) if (D[o] >= 2) {
    D[o] -= 2;
    // late (already inside the shown density): counted, fades in instead of popping
    const d = Math.hypot(P[o - 3] - cam.x, P[o - 2] - cam.y, P[o - 1] - cam.z);
    if (P[o] < (D[o] ? keep2(d, qD0) : keep(d, qD0, qR))) stat.late++;
    D[o] += 2 * born;
  }
  addRange(K.aP, 4 * dst, 4 * n); addRange(K.aD, 4 * dst, 4 * n); addRange(K.aC, 3 * dst, 3 * n); addRange(K.aM, 2 * dst, 2 * n);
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
  t.cx = t.rx; t.cy = t.ry; t.cz = t.rz; t.bver = t.rbver;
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
  post({ t: 'gen', era, R: qR, D0: qD0, HY: HYST, list: reqList });   // cloned by postMessage / used at once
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
  seenDmgV = -1; seenB = null; bJob = null;   // resend damage + buildings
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
  const mat = makeMaterial();
  for (const geo of [coniferGeo(), broadleafGeo()]) {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false; mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.userData.shadowLayer = 'trees';   // shadows.js: trees only go into the near cascades
    ctx.scene.add(mesh);
    const at = geo.attributes;
    kinds.push({ mesh, geo, aP: at.iPos, aD: at.iData, aC: at.iCol, aM: at.iDmg, P: at.iPos.array, D: at.iData.array, C: at.iCol.array, M: at.iDmg.array, free: [], cap: CAP, top: 0, used: 0, owner: new Map(), ends: new Map() });
    ctx.perf?.preupload?.(mesh);   // the (empty) pools go to the GPU before the trees are first drawn
  }
  const R = world.RUNWAY;
  let rw = null;
  if (R) { const d = R.b.clone().sub(R.a).normalize(); rw = { ax: R.a.x, az: R.a.z, dx: d.x, dz: d.z, len: R.length }; }
  // the worker gets copies (FM / photo stay here for the main-thread fallback)
  const initMsg = { t: 'init', era, FM, FW, FH, hts: world.hts, W: world.W, H: world.H, cell: world.cell, WM: world.WM, DM: world.DM, X0: world.X0, Z0: world.Z0, rw, photo, photoW, photoH };
  startWorker(initMsg);
}

export function update(dt) {
  if (!kinds.length) return;
  const cam = ctx.camera.position, q = quality();
  const on = q.on;
  if (on !== enabled) { enabled = on; for (const k of kinds) k.mesh.visible = on; }
  if (!on) return;
  U.uCam.value.copy(cam); U.uR.value = q.R; U.uD0.value = q.D0; U.uT.value = nowT();
  U.uSun.value.copy(ctx.timeOfDay?.sunDir || SKY.SUN_DIR || U.uSun.value);
  U.uNight.value = ctx.timeOfDay?.nightFactor ?? 0;
  if (!meta) return;
  if (q.R !== qR || q.D0 !== qD0) { if (qR) resetAll(); qR = q.R; qD0 = q.D0; }
  syncBuildings();
  syncDamage();
  if (++frame % FLUSH_EVERY === 0) {
    upBytes = 0;
    pump();                       // worker results -> instance segments (<= UPLOAD_BYTES per flush)
    for (const K of kinds) compact(K);
  }
  scan(cam, dt || 0);             // new requests (frees tiles out of range)
  if (frame % FLUSH_EVERY === 0) flush();
  let c0 = 0, c1 = 0;
  for (const t of live) { c0 += t.cnt[0]; c1 += t.cnt[1]; }
  const T = ctx.trees || (ctx.trees = {});
  T.count = c0 + c1; T.conifers = c0; T.broadleaf = c1; T.slots = kinds[0].geo.instanceCount + kinds[1].geo.instanceCount; T.tiles = live.size; T.pending = inflight; T.queued = queue.length - qHead; T.worker = !sync; T.stat = stat;
  if (!logged && T.count && !inflight && T.queued === 0) { logged = true; console.log(`trees: ${T.count} instances (${c0} conifers) in ${live.size} tiles${sync ? ' (main thread)' : ''}`); }
}
