// Trees: instanced low-poly conifers / broadleaf trees on the FOREST mask around the camera.
// One candidate per forest pixel (~8 m, jittered, stable hash) + a second one per pixel close to the camera.
// Density falls off with distance: tree i is shown while hash_i < keep(dist). The vertex shader evaluates keep()
// every frame with the live camera position and shrinks trees smoothly as they leave -> no popping, no hard ring.
// The CPU set (a superset, keep(d - margin)) is regenerated incrementally (a few rows per frame) after the camera
// moved > REFRESH metres, then swapped in.  Quality: ctx.quality ('low'|'medium'|'high' or {trees, treeRadius, level}).
// Blast damage: ctx.damage.areas (damage.js, circles {x,z,r,id}) is applied whenever instances are (re)built, and new
// circles are patched into the live instances at once (iDmg attribute: level, fall direction; colour in iCol).
// Level by u = distance / r: < ~0.3 knocked down (lying radially away from the impact, crown stripped), < ~0.6 burnt
// black snag without foliage, up to the burn edge scorched brown crowns (fading out). Reset (epoch) restores the originals.
import { ctx, THREE } from './ctx.js';
import * as SKY from './sky.js';

const REFRESH = 220, MARGIN = 260;
const MAXN = Math.min(50000, Math.max(8000, ctx.quality?.treeMax || 45000));   // total instance budget
const Q = { high: { R: 4000, D0: 420 }, medium: { R: 3000, D0: 330 }, low: { R: 2000, D0: 240 } };
const U = { uCam: { value: new THREE.Vector3() }, uR: { value: 4200 }, uD0: { value: 480 }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uNight: { value: 0 } };
let FM, FW, FH, PX, PZ, world, photo = null, photoW = 0, photoH = 0;
const kinds = [];   // [conifer, broadleaf] {mesh, geo, attrs}
let job = null, center = null, enabled = true, seenB = null, logged = false;

const hash2 = (i, j, s) => { let n = Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(s, 83492791); n = Math.imul(n ^ (n >>> 13), 0x5bd1e995); n ^= n >>> 15; return (n >>> 0) / 4294967296; };
function quality() {
  const q = ctx.quality; let lvl = typeof q === 'string' ? q : q?.level || 'high';
  if (!Q[lvl]) lvl = 'high';
  const o = { ...Q[lvl], on: !(q && typeof q === 'object' && q.trees === false) };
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
function mkGeo(pos, nor, col, idx) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  const a = new THREE.InstancedBufferAttribute(new Float32Array(MAXN * 4), 4), b = new THREE.InstancedBufferAttribute(new Float32Array(MAXN * 4), 4);
  const c = new THREE.InstancedBufferAttribute(new Uint8Array(MAXN * 3), 3, true);
  a.setUsage(THREE.DynamicDrawUsage); b.setUsage(THREE.DynamicDrawUsage); c.setUsage(THREE.DynamicDrawUsage);
  const dm = new THREE.InstancedBufferAttribute(new Uint8Array(MAXN * 2), 2, true); dm.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('iPos', a); g.setAttribute('iData', b); g.setAttribute('iCol', c); g.setAttribute('iDmg', dm);
  g.instanceCount = 0;
  return g;
}

// ---------------------------------------------------------------- material
const VERT_PARS = /* glsl */`
attribute vec4 iPos;   // x y z, hash
attribute vec4 iData;  // height, crown width, rotation, slot (0 = base grid, 1 = near-only extra)
attribute vec3 iCol;
attribute vec2 iDmg;   // blast damage: level/255 (1 scorched, 2 burnt snag, 3 knocked down), fall direction/(2 pi)
uniform vec3 uCam; uniform float uR, uD0;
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
  float k = (d < uD0 ? 1.0 : pow(uD0 / d, 2.3)) * clamp((uR - d) / 500.0, 0.0, 1.0);
  if (iData.w > 0.5) k = clamp((uD0 * 0.9 - d) / 200.0, 0.0, 1.0);
  return clamp((k - iPos.w) / 0.05, 0.0, 1.0);
}
`;
const VERT_BEGIN = /* glsl */`
  float tS = treeScale();
  float cr = cos(iData.z), sr = sin(iData.z);
  vec3 transformed = vec3(cr * position.x - sr * position.z, position.y, sr * position.x + cr * position.z);
  transformed *= vec3(iData.y, iData.x, iData.y) * tS;
  float dLv = floor(iDmg.x * 255.0 + 0.5);
  if (dLv > 1.5) transformed = treeDmg(transformed, dLv, false);
  transformed += iPos.xyz;
  vTreeCol = iCol * color * (1.0 / 2.2); vTreeH = position.y;
`;
const VERT_NORMAL = /* glsl */`
  float cn = cos(iData.z), sn = sin(iData.z);
  vec3 objectNormal = normalize(vec3(cn * normal.x - sn * normal.z, normal.y, sn * normal.x + cn * normal.z));
  if (iDmg.x * 255.0 > 2.5) objectNormal = treeDmg(objectNormal, 3.0, true);
`;
const FRAG_PARS = /* glsl */`
uniform vec3 uSun; uniform float uNight;
varying vec3 vTreeCol; varying float vTreeH;
`;

function makeMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0, vertexColors: true });
  const atm = SKY.ATM_UNIFORMS;
  m.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, U);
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
  m.customProgramCacheKey = () => 'tirol-trees-v2';
  m.userData.atmWrapped = true;
  return m;
}

// ---------------------------------------------------------------- placement
function slopeAt(x, z) {
  const e = world.cell;
  const dx = world.heightAt(x + e, z) - world.heightAt(x - e, z), dz = world.heightAt(x, z + e) - world.heightAt(x, z - e);
  return Math.sqrt(dx * dx + dz * dz) / (2 * e);   // tan(slope)
}
let rw = null;
function inRunway(x, z) {
  const r = world.RUNWAY; if (!r) return false;
  if (!rw) { const d = r.b.clone().sub(r.a).normalize(); rw = { dx: d.x, dz: d.z }; }
  const px = x - r.a.x, pz = z - r.a.z, along = px * rw.dx + pz * rw.dz, across = Math.abs(-px * rw.dz + pz * rw.dx);
  return along > -700 && along < r.length + 700 && across < 260;
}
const s2l = c => (c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

// generator: fills the output buffers row by row, yields between row batches.
// Output: two preallocated buffer sets (double-buffered: the last swapped-in set stays pristine for damage resets), per
// kind a Float32Array (x, y, z, hash, h, w, rot, slot) and a Uint8Array (colour) - no per-tree arrays / growing JS arrays.
const OSTRIDE = 8;
const mkOut = () => ({ n: 0, cnt: [0, 0], f: [new Float32Array(MAXN * OSTRIDE), new Float32Array(MAXN * OSTRIDE)], c: [new Uint8Array(MAXN * 3), new Uint8Array(MAXN * 3)] });
const outs = [];
function freshOut() {
  if (outs.length < 2) outs.push(mkOut(), mkOut());
  const o = outs[0] === lastOut ? outs[1] : outs[0];
  o.n = 0; o.cnt[0] = o.cnt[1] = 0;
  return o;
}
let kupKey = '', kupTab = null;
function keepUpper(D0, R) {
  const key = D0 + '/' + R;
  if (key !== kupKey) { kupKey = key; kupTab = new Float64Array(Math.ceil(R) + 2); for (let i = 0; i < kupTab.length; i++) kupTab[i] = keep(i, D0, R); }
  return kupTab;
}
function* generate(cx, cz, cy, out) {
  const { R, D0 } = quality();
  const WM = world.WM, DM = world.DM, Rr = R + MARGIN, Rr2 = Rr * Rr;
  const { hts, W, H, cell } = world;   // terrain height inlined below (same formula as world.js / bombs.js triHeight)
  const j0 = Math.max(0, Math.floor((cz - Rr + DM / 2) / PZ)), j1 = Math.min(FH - 1, Math.ceil((cz + Rr + DM / 2) / PZ));
  const i0 = Math.max(0, Math.floor((cx - Rr + WM / 2) / PX)), i1 = Math.min(FW - 1, Math.ceil((cx + Rr + WM / 2) / PX));
  const B = ctx.buildings;
  // conservative early reject from the horizontal distance alone (before the terrain lookup and pow): d >= dh - MARGIN and
  // keep() decreases with d, so keep(d) <= KUP[floor(dh - MARGIN)] (the value at the bin start). Exact test follows.
  const KUP = keepUpper(D0, R), KN = KUP.length - 1, D2 = D0 * 0.9;
  let rows = 0;
  for (let j = j0; j <= j1; j++) {
    const z0 = (j + 0.5) * PZ - DM / 2;
    // only the chord of the circle (+1 pixel for the jitter): pixels outside fail the dh > Rr test anyway
    const dzr = Math.max(0, Math.abs(z0 - cz) - PZ), half = dzr < Rr ? Math.sqrt(Rr2 - dzr * dzr) + PX : -1;
    if (half < 0) { if (++rows % 24 === 0) yield; continue; }
    const ia = Math.max(i0, Math.floor((cx - half + WM / 2) / PX)), ib = Math.min(i1, Math.ceil((cx + half + WM / 2) / PX));
    for (let i = ia; i <= ib; i++) {
      const k = j * FW + i;
      if (!((FM[k >> 3] >> (k & 7)) & 1)) continue;
      const x0 = (i + 0.5) * PX - WM / 2;
      for (let slot = 0; slot < 2; slot++) {
        const r = hash2(i, j, 11 + slot * 7);
        const x = x0 + (hash2(i, j, 3 + slot * 5) - 0.5) * PX * 0.95, z = z0 + (hash2(i, j, 5 + slot * 3) - 0.5) * PZ * 0.95;
        const ddx = x - cx, ddz = z - cz, dh = Math.sqrt(ddx * ddx + ddz * ddz);
        if (dh > Rr) break;
        const dLow = dh - MARGIN;
        if (dLow > 0 && (slot ? dLow >= D2 : r >= KUP[Math.min(KN, dLow | 0)])) continue;
        let y;
        {
          let fi = (x + WM / 2) / cell - 0.5, fj = (z + DM / 2) / cell - 0.5;
          fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
          const ti = fi | 0, tj = fj | 0, a = fi - ti, b = fj - tj, tk = tj * W + ti;
          y = a + b <= 1 ? hts[tk] + (hts[tk + 1] - hts[tk]) * a + (hts[tk + W] - hts[tk]) * b
            : hts[tk + W + 1] + (hts[tk + W] - hts[tk + W + 1]) * (1 - a) + (hts[tk + 1] - hts[tk + W + 1]) * (1 - b);
        }
        const dy = y - cy, d = Math.max(0, Math.sqrt(dh * dh + dy * dy) - MARGIN);
        const kp = slot ? keep2(d, D0) : keep(d, D0, R);
        if (r >= kp) continue;
        if (y > 1850 + 120 * hash2(i, j, 9)) continue;
        const sl = slopeAt(x, z);
        if (sl > 1.0) continue;                                // > 45 deg: rock
        if (inRunway(x, z)) continue;
        if (B?.topAt && B.topAt(x, z) > -Infinity) continue;
        const n = out.n; if (n >= MAXN) break;
        const conP = Math.min(0.97, Math.max(0.35, 0.5 + (y - 650) / 600 + sl * 0.25));
        const kind = hash2(i, j, 21 + slot) < conP ? 0 : 1;
        const tl = 1 - 0.55 * Math.min(1, Math.max(0, (y - 1450) / 450));   // smaller towards the tree line
        const h = (kind ? 12 + 11 * hash2(i, j, 31 + slot) : 15 + 16 * hash2(i, j, 31 + slot)) * tl;
        const w = h * (kind ? 0.45 + 0.15 * hash2(i, j, 41) : 0.28 + 0.07 * hash2(i, j, 41));
        // colour: species base, varied, blended with the local photo colour
        const v = hash2(i, j, 51 + slot);
        let c0, c1, c2;
        if (kind) { c0 = 0.032 + 0.02 * v; c1 = 0.05 + 0.02 * v; c2 = 0.014; } else { c0 = 0.014 + 0.008 * v; c1 = 0.03 + 0.01 * v; c2 = 0.018 + 0.006 * v; }
        if (photo) {
          const pi = Math.min(photoW - 1, Math.floor((x + WM / 2) / WM * photoW)), pj = Math.min(photoH - 1, Math.floor((z + DM / 2) / DM * photoH)), q = 4 * (pj * photoW + pi);
          const p0 = s2l(photo[q]), p1 = s2l(photo[q + 1]), p2 = s2l(photo[q + 2]), pl = (p0 + p1 + p2) / 3;
          const cl = (c0 + c1 + c2) / 3;
          c0 = Math.max(0.004, c0 + (p0 - pl) * 0.35 + (pl - cl) * 0.08);   // local hue (autumn larches...)
          c1 = Math.max(0.004, c1 + (p1 - pl) * 0.35 + (pl - cl) * 0.08);
          c2 = Math.max(0.004, c2 + (p2 - pl) * 0.35 + (pl - cl) * 0.08);
        }
        const m = out.cnt[kind]++, F = out.f[kind], o = m * OSTRIDE, C = out.c[kind];
        F[o] = x; F[o + 1] = y - 0.4; F[o + 2] = z; F[o + 3] = r; F[o + 4] = h; F[o + 5] = w; F[o + 6] = hash2(i, j, 61) * 6.283; F[o + 7] = slot;
        C[3 * m] = Math.min(255, c0 * 2.2 * 255); C[3 * m + 1] = Math.min(255, c1 * 2.2 * 255); C[3 * m + 2] = Math.min(255, c2 * 2.2 * 255);
        out.n++;
      }
    }
    if (++rows % 24 === 0) yield;
  }
}
function swapIn(out) {
  for (let k = 0; k < 2; k++) {
    const { geo } = kinds[k], F = out.f[k], n = out.cnt[k];
    const P = geo.attributes.iPos, D = geo.attributes.iData, C = geo.attributes.iCol;
    for (let i = 0; i < n; i++) {
      const o = OSTRIDE * i;
      P.array[4 * i] = F[o]; P.array[4 * i + 1] = F[o + 1]; P.array[4 * i + 2] = F[o + 2]; P.array[4 * i + 3] = F[o + 3];
      D.array[4 * i] = F[o + 4]; D.array[4 * i + 1] = F[o + 5]; D.array[4 * i + 2] = F[o + 6]; D.array[4 * i + 3] = F[o + 7];
    }
    C.array.set(out.c[k].subarray(0, 3 * n));
    geo.attributes.iDmg.array.fill(0, 0, 2 * n);
    for (const a of [P, D, C, geo.attributes.iDmg]) { a.clearUpdateRanges(); a.addUpdateRange(0, n * a.itemSize); a.needsUpdate = true; }
    geo.instanceCount = n;
  }
  ctx.trees = { count: out.n, conifers: out.cnt[0], broadleaf: out.cnt[1] };
  lastOut = out;   // pristine copy (restored on a damage reset)
  const Dm = ctx.damage;
  if (Dm?.areas) {
    const c = center || ctx.camera.position, R = quality().R + MARGIN;
    applyDamage(Dm.areas.filter(a => Math.hypot(a.x - c.x, a.z - c.z) < R + a.r));
    seenDmgId = Dm.lastId; seenDmgV = Dm.version; seenDmgE = Dm.epoch;
  }
}

// ---------------------------------------------------------------- blast damage (ctx.damage.areas from damage.js)
let lastOut = null, seenDmgV = -1, seenDmgE = -1, seenDmgId = 0;
const thash = (x, z) => { const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453; return s - Math.floor(s); };
const DMG = { lv: 0, b: 0, ang: 0 };
function treeDamage(x, z, list) {
  const o = DMG; o.lv = 0; o.b = 0; o.ang = 0;
  let hs = -1, bestU = 9;
  for (const a of list) {
    const dx = x - a.x, dz = z - a.z;
    if (dx > a.r || dx < -a.r || dz > a.r || dz < -a.r) continue;
    const u = Math.sqrt(dx * dx + dz * dz) / a.r; if (u >= 1) continue;
    if (hs < 0) hs = thash(x, z);
    let lv = 0, b = 0;
    if (u < 0.27 + 0.08 * hs || (u < 0.4 && hs < 0.45)) lv = 3;
    else if (u < 0.55 + 0.1 * hs) lv = 2;
    else if (u < 0.78 + 0.22 * hs) { lv = 1; b = Math.min(1, Math.max(0.3, (1 - u) / 0.35)); }
    if (lv > o.lv || (lv === o.lv && b > o.b)) { o.lv = lv; o.b = b; }
    if (lv === 3 && u < bestU) { bestU = u; o.ang = Math.atan2(dz, dx); }
  }
  return o;
}
function applyDamage(list) {
  if (!list.length) return;
  for (const { geo } of kinds) {
    const n = geo.instanceCount, P = geo.attributes.iPos.array, C = geo.attributes.iCol.array, M = geo.attributes.iDmg.array;
    let any = false;
    for (let i = 0; i < n; i++) {
      const o = treeDamage(P[4 * i], P[4 * i + 2], list);
      if (!o.lv || o.lv < M[2 * i]) continue;
      any = true;
      const v = thash(P[4 * i + 2], P[4 * i]);
      M[2 * i] = o.lv; M[2 * i + 1] = Math.round(((o.ang / 6.2832) + 1) % 1 * 255);
      let c;
      if (o.lv === 3) c = [0.022 + 0.012 * v, 0.014 + 0.006 * v, 0.009];          // stripped, scorched
      else if (o.lv === 2) c = [0.009 + 0.005 * v, 0.008 + 0.004 * v, 0.007];     // charred snag
      else c = [0.045 + 0.03 * v, 0.024 + 0.014 * v, 0.009];                     // scorched brown crown
      for (let t = 0; t < 3; t++) {
        const cur = C[3 * i + t], tgt = Math.min(255, c[t] * 2.2 * 255);
        C[3 * i + t] = o.lv === 1 ? cur + (tgt - cur) * o.b : tgt;
      }
    }
    if (!any) continue;
    for (const a of [geo.attributes.iCol, geo.attributes.iDmg]) { a.clearUpdateRanges(); a.addUpdateRange(0, n * a.itemSize); a.needsUpdate = true; }
  }
}
function syncDamage() {
  const Dm = ctx.damage;
  if (!Dm || Dm.version === seenDmgV || !kinds.length) return;
  seenDmgV = Dm.version;
  if (Dm.epoch !== seenDmgE) { seenDmgE = Dm.epoch; if (lastOut) swapIn(lastOut); return; }   // reset: restore + re-apply
  const fresh = Dm.areas.filter(a => a.id > seenDmgId);
  seenDmgId = Dm.lastId;
  applyDamage(fresh);
}
function startJob() {
  const c = ctx.camera.position;
  center = { x: c.x, z: c.z, y: c.y };
  const out = freshOut();
  job = { it: generate(c.x, c.z, c.y, out), out };
}

// ---------------------------------------------------------------- init / update
export async function init() {
  world = ctx.world;
  const F = window.FOREST; if (!F) return;
  const bin = atob(F.data); FM = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) FM[i] = bin.charCodeAt(i);
  FW = F.w; FH = F.h; PX = world.WM / FW; PZ = world.DM / FH;
  try {   // low-res copy of the photo for local tree tints
    const img = ctx.orthoImg;
    if (img?.width && typeof document !== 'undefined') {
      photoW = 1024; photoH = Math.round(1024 * img.height / img.width);
      const c = document.createElement('canvas'); c.width = photoW; c.height = photoH;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, photoW, photoH);
      photo = g.getImageData(0, 0, photoW, photoH).data;
    }
  } catch (e) { photo = null; }
  const mat = makeMaterial();
  for (const geo of [coniferGeo(), broadleafGeo()]) {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false; mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.userData.shadowLayer = 'trees';   // shadows.js: trees only go into the near cascades
    ctx.scene.add(mesh); kinds.push({ mesh, geo });
  }
  startJob();   // streamed by update() in ~3 ms slices
}

export function update(dt) {
  if (!kinds.length) return;
  const cam = ctx.camera.position, q = quality();
  const on = q.on;
  if (on !== enabled) { enabled = on; for (const k of kinds) k.mesh.visible = on; if (on) startJob(); }
  if (!on) return;
  U.uCam.value.copy(cam); U.uR.value = q.R; U.uD0.value = q.D0;
  U.uSun.value.copy(ctx.timeOfDay?.sunDir || SKY.SUN_DIR || U.uSun.value);
  U.uNight.value = ctx.timeOfDay?.nightFactor ?? 0;
  if (ctx.buildings !== seenB && ctx.buildings?.topAt) { seenB = ctx.buildings; startJob(); }   // re-place once building footprints are known
  syncDamage();   // new blast circles -> patch the live instances
  if (job) {
    const t0 = performance.now();
    const budget = (ctx.quality?.level || 'high') === 'high' ? 3 : 1.5;
    while (performance.now() - t0 < budget) { if (job.it.next().done) { swapIn(job.out); job = null; if (!logged) { logged = true; console.log(`trees: ${ctx.trees.count} instances (${ctx.trees.conifers} conifers)`); } break; } }
  } else if (!center || Math.hypot(cam.x - center.x, cam.z - center.z) > REFRESH || Math.abs(cam.y - center.y) > REFRESH) startJob();
}
