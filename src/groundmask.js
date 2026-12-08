// Ground mask (optional module, after photostream): the orthophotos show the roofs of the buildings (with their relief
// displacement: a roof leans away from the photo nadir by ~h × tan(off-nadir)), so next to and between the 3D houses the
// ground would show "roofs painted on the street". Around the camera this module keeps one N×N texel field (N = 2048,
// 0.8 m/texel ≈ 1.6 km, centred ~300 m ahead of the camera, rebuilt when the camera has moved 250 m or building tiles in the
// window arrived) built in a module worker (groundmask_worker.js / groundmask_core.js) from the footprints buildings.js
// already holds (ctx.buildings.query, read-only):
//   mask = footprints (minus courtyards) dilated per building by dilationOf(h) = 0.5 m + 0.1 × height (≤ 3.5 m), exact
//          (capsules around every edge);   R, G = offset to the nearest unmasked texel (exact Euclidean feature transform).
// Terrain shader (ctx.terrainExt.add 'groundmask', ext.pre): under the mask the photo is sampled at the nearest free ground,
// mirrored up to 2.5 m further out (keeps the texture of the street / courtyard instead of streaks), blurred with the depth
// into the mask, a little desaturated and darkened towards the wall (shadowed street / courtyard). All photo reads follow
// (streamed rings + baked photos): no extra photo texture read, 1-2 extra mask taps.
// Streets (B, A from data/roads.bin, OSM): below ~650 m above the ground and within ~650 m of the camera the carriageway
// gets a slightly darker asphalt tone, a faint kerb line and a dashed centre line on 2-lane carriageways.
// Main thread cost: the footprint query + packing is split into 64 sub-rectangles (one per frame, ≤ ~0.5 ms), the 16 MB result is
// uploaded in 128-row slices into a back texture (double-buffered, swapped when complete). Uses the 16th texture unit of
// the terrain shader (WebGL2 limit on Apple / ANGLE-D3D11: nothing else can be added there).
// URL: ?gm=0 off, ?gmroads=0 no street overlay, ?gmdebug = mask red, carriageways blue. ctx.groundmask = { stats, busy() } (tests).
import { ctx, THREE } from './ctx.js';
import { dilationOf } from './groundmask_core.js';

const Q = new URLSearchParams(location.search);
const N = 2048, RES = 0.8, W = N * RES;
const AO = Q.get('gmao') !== '0';            // building sky occlusion of the ground (groundmask_core.js skyView): N / 8 extra rows
const NT = AO ? N + N / 8 : N, VS = N / NT;  // texture rows, main-field v scale
const MOVE = 250, AHEAD = 300, SUB = 8, ROWS = 128;   // SUB² query frames, ROWS per upload frame
const U = { gmTex: { value: null }, gmXf: { value: new THREE.Vector4() }, gmP: { value: new THREE.Vector4(0, RES, 0, 0) } };

const PRE = /* glsl */`
  // ground mask (groundmask.js): photo colour under building footprints from the ground next to them
  vec4 gmS = vec4(0.5, 0.5, 1.0, 1.0); float gmM = 0.0, gmD = 0.0, gmW = 0.0;
  if (gmP.x > 0.0) {
    vec2 guv = vW.xz * gmXf.xy + gmXf.zw, g01 = vec2(guv.x, guv.y * (1.0 / GM_VS)), ge = abs(g01 - 0.5);
    gmW = (1.0 - smoothstep(0.43, 0.495, max(ge.x, ge.y))) * gmP.x;
    #ifdef GM_AO
    // sky view of the ground (below the main field: 4 AO rows per texel row, one per channel; filtered here in v)
    float aoF = gmW * (1.0 - smoothstep(500.0, 850.0, dist));
    if (aoF > 0.0) {
      vec2 a = g01 * GM_M - 0.5;
      float v0 = clamp(floor(a.y), 0.0, GM_M - 2.0), fv = clamp(a.y - v0, 0.0, 1.0);
      float u = (clamp(a.x, 0.0, GM_M - 1.0) + 0.5) / GM_N;
      int r0 = int(v0) / 4, c0 = int(v0) - r0 * 4;
      vec4 t0 = textureLod(gmTex, vec2(u, (GM_N + float(r0) + 0.5) / GM_NT), 0.0);
      float s1 = c0 < 3 ? t0[c0 + 1] : textureLod(gmTex, vec2(u, (GM_N + float(r0) + 1.5) / GM_NT), 0.0).r;
      skyOcc = mix(1.0, mix(t0[c0], s1, fv), aoF);
    }
    #endif
    if (gmW > 0.0) {
      gmS = textureLod(gmTex, guv, 0.0);
      vec2 off = (gmS.rg * 255.0 - 128.0) * gmP.y;                  // metres to the nearest free ground
      gmD = length(off);
      gmM = smoothstep(0.3, 0.8, gmD / gmP.y) * gmW;
      if (gmM > 0.0) {
        vec2 dir = off / max(gmD, 1e-4);
        vec2 s = vW.xz + off + dir * min(gmD * 0.8, 2.5);            // mirrored out across the mask edge
        vec2 o2 = textureLod(gmTex, s * gmXf.xy + gmXf.zw, 0.0).rg * 255.0 - 128.0;
        if (dot(o2, o2) > 0.3) s = vW.xz + off + dir * (0.3 * gmP.y); // (that is under another building: stay at the edge)
        pXZ = mix(vW.xz, s, gmM);
        float fp = max(length(dWx.xz), length(dWy.xz));
        pBlur = mix(1.0, max(1.0, (0.35 + 0.3 * gmD) / max(fp, 1e-3)), gmM);
      }
    }
  }
`;
const ALBEDO = /* glsl */`
  #ifdef GM_DESHADOW
  // De-shadow the photo: the orthophoto has its own building shadows baked in (a fixed late-morning sun), next to the game's
  // real ones for the current time of day. Where buildings stand close (the sky-view field skyOcc < 1 = an omnidirectional
  // "a building could shade this" gate: no photo sun direction needed, it differs per flight campaign) AND the photo pixel is
  // shadow-dark, the ground is lifted to a lit asphalt / paving / lawn brightness and its blue cast removed.
  {
    float gate = smoothstep(0.03, 0.16, 1.0 - skyOcc) * gmW;
    if (gate > 0.0) {
      float sl = dot(alb, vec3(0.2126, 0.7152, 0.0722));
      float grn = step(max(alb.r, alb.b) * 1.1, alb.g);                  // lawns / trees: darker target, weaker
      float dark = 1.0 - smoothstep(0.04, 0.15, sl);
      float gain = clamp(mix(0.16, 0.08, grn) / max(sl, 0.012), 1.0, 2.8);
      // (shadow pixels are blue-tinted JPEG noise: the lifted colour keeps only a third of its chroma, else blue blotches)
      vec3 lit = mix(vec3(sl), alb, mix(0.3, 0.8, grn)) * gain * mix(vec3(1.06, 1.0, 0.92), vec3(1.0), grn);
      alb = mix(alb, lit, gate * dark * mix(0.9, 0.55, grn));
    }
  }
  #endif
  if (gmM > 0.0) {
    float gmL = dot(alb, vec3(0.2126, 0.7152, 0.0722));
    alb = mix(alb, vec3(gmL), 0.2 * gmM);                              // leftover roof colour: a little less saturated
    #ifdef GM_AO
    alb *= 1.0 - gmM * (0.04 + 0.06 * smoothstep(0.8, 4.0, gmD));    // a little darker towards the wall (+ skyOcc: ambient)
    #else
    alb *= 1.0 - gmM * (0.05 + 0.15 * smoothstep(0.8, 4.0, gmD));    // darker towards the wall (shadowed street / yard)
    #endif
  }
  #ifdef GM_DEBUG
  alb = mix(alb, vec3(1.0, 0.1, 0.1), 0.5 * gmM);
  if (gmW > 0.0 && gmS.b < 0.999 && (gmS.b * 255.0 - 128.0) < 0.0) alb = mix(alb, vec3(0.1, 0.3, 1.0), 0.35);
  #endif
  #ifdef GM_ROADS
  if (gmP.z > 0.0 && gmW > 0.0 && gmS.b < 0.999) {
    float rf = gmP.z * gmW * (1.0 - smoothstep(250.0, 650.0, dist)) * (1.0 - gmM);
    float de = (gmS.b * 255.0 - 128.0) / 16.0;                        // m to the carriageway edge (< 0 inside)
    float fp = max(length(dWx.xz), length(dWy.xz));
    if (rf > 0.0 && de < 1.0) {
      float gmL = dot(alb, vec3(0.2126, 0.7152, 0.0722));
      float inC = 1.0 - smoothstep(-1.2, -0.3, de);
      alb = mix(alb, vec3(gmL) * vec3(0.93, 0.96, 1.0) * 0.86, inC * rf * 0.4);   // asphalt: darker, neutral
    }
    // photo cars: on the carriageway and the parking strip beside it (2.2 m) everything that is not asphalt-grey (white /
    // dark / coloured cars, their shadows, lane paint) is pulled to a mid asphalt tone - the 3D traffic and parked cars
    // (traffic.js) stand there instead of flat car smears. Overhanging tree crowns (green) stay.
    float cf = gmP.x * gmW * (1.0 - gmM) * (1.0 - smoothstep(700.0, 1300.0, dist)) * (1.0 - smoothstep(1.2, 2.2, de));
    if (cf > 0.0 && alb.g < max(alb.r, alb.b) * 1.08) {
      float cl = dot(alb, vec3(0.2126, 0.7152, 0.0722)), tl = clamp(cl, 0.11, 0.2);
      float odd = max(smoothstep(0.0, 0.07, abs(cl - tl)), smoothstep(0.03, 0.1, max(alb.r, max(alb.g, alb.b)) - min(alb.r, min(alb.g, alb.b))));
      alb = mix(alb, vec3(tl) * vec3(0.97, 0.99, 1.0), cf * odd * 0.9);
    }
    if (rf > 0.0 && de < 1.0) {
      float kw = 0.16, ka = max(fp, kw);
      float kerb = (1.0 - smoothstep(0.0, ka, abs(de - 0.08))) * kw / ka;
      float gut = (1.0 - smoothstep(0.0, ka * 1.6, abs(de + 0.35))) * kw / ka;
      alb *= 1.0 + rf * (0.22 * kerb - 0.1 * gut);
      if (gmS.a < 0.999) {                                            // dashed centre line (3 m line, 6 m gap)
        float lat = (gmS.a * 255.0 - 128.0) / 10.0;
        vec2 guv = vW.xz * gmXf.xy + gmXf.zw;
        float la = textureLod(gmTex, guv + vec2(gmXf.x * gmP.y, 0.0), 0.0).a, lb = textureLod(gmTex, guv + vec2(0.0, gmXf.y * gmP.y), 0.0).a;
        vec2 g = vec2(la, lb) * 25.5 - 12.8 - lat;                    // lateral change per texel step
        if (la < 0.999 && lb < 0.999 && dot(g, g) > 0.04) {
          vec2 t = normalize(vec2(-g.y, g.x));
          float ph = mod(dot(vW.xz, t), 9.0), dash = smoothstep(0.0, 0.25, ph) * (1.0 - smoothstep(2.75, 3.0, ph));
          float lw = 0.12, la2 = max(fp, lw);
          float line = (1.0 - smoothstep(0.0, la2, abs(lat))) * lw / la2 * dash;
          alb = mix(alb, vec3(0.62, 0.63, 0.62), line * rf * 0.55);
        }
      }
    }
  }
  #endif
`;
const PARS = /* glsl */`uniform sampler2D gmTex; uniform vec4 gmXf, gmP;   // gmP: mask on, m per texel, roads on, -\n`;

// ------------------------------------------------------------------------------------------------ state
let gl = null, worker = null, active = false, enabled = true;
const tex = [null, null];   // [front, back] {glTex, t (THREE.Texture wrapper)}
let front = -1;             // index of the texture the shader samples (-1 none yet)
let win = null;             // current window {ox, oz, sig}
let job = null;             // {phase, ox, oz, sub, seen, parts, px, row, sig}
const stats = { builds: 0, buildings: 0, workerMs: 0, packMsMax: 0, uploadMsMax: 0, lastMs: 0 };
let aheadX = 0, aheadZ = 0, jobId = 0, sigT = 0;
const _f = new THREE.Vector3();

function makeTex() {
  const st = ctx.renderer.state, t = gl.createTexture();
  st.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, N, NT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const w = new THREE.Texture(); ctx.renderer.properties.get(w).__webglTexture = t;   // three binds it, never uploads it
  return { glTex: t, t: w };
}
// signature of the building data that can reach the window: loaded Bavarian tiles overlapping it (+ core ready)
function sigOf(ox, oz) {
  const B = ctx.buildings; if (!B) return '';
  let s = 'c';
  for (const t of B.region?.list || []) if (t.state === 3 && t.x1 > ox - 60 && t.x0 < ox + W + 60 && t.z1 > oz - 60 && t.z0 < oz + W + 60) s += ',' + t.key;
  return s;
}
function startJob(cx, cz) {
  const ox = Math.round((cx - W / 2) / RES) * RES, oz = Math.round((cz - W / 2) / RES) * RES;   // texel-aligned windows
  job = { phase: 'query', ox, oz, sub: 0, seen: new Set(), parts: [], len: 0, n: 0, hs: [], sig: sigOf(ox, oz), t0: performance.now() };
}
// one sub-rectangle of the window per frame: footprints -> packed rings in texels relative to the window origin
function stepQuery() {
  const t0 = performance.now(), j = job, s = W / SUB, i = j.sub % SUB, k = (j.sub / SUB) | 0;
  const list = ctx.buildings.query(j.ox + (i + 0.5) * s, j.oz + (k + 0.5) * s, s / 2);
  const a = [];
  for (const b of list) {
    if (j.seen.has(b) || !b.pts) continue;
    j.seen.add(b);
    const rings = b.holes ? [b.pts, ...b.holes] : [b.pts];
    a.push(rings.length, dilationOf(b.h || 0) / RES);
    if (AO) j.hs.push(b.eave > 0 && b.h > b.eave ? 0.5 * (b.eave + b.h) : 0.85 * (b.h || 0));   // occluder: eave + half the roof
    for (const R of rings) {
      a.push(R.length / 2);
      for (let q = 0; q < R.length; q += 2) a.push((R[q] - j.ox) / RES, (R[q + 1] - j.oz) / RES);
    }
    j.n++;
  }
  const f = Float32Array.from(a); j.parts.push(f); j.len += f.length;
  stats.packMsMax = Math.max(stats.packMsMax, performance.now() - t0);
  if (++j.sub < SUB * SUB) return;
  const P = new Float32Array(j.len); let o = 0;
  for (const p of j.parts) { P.set(p, o); o += p.length; }
  const H = AO ? Float32Array.from(j.hs) : null;
  j.parts = null; j.seen = null; j.hs = null; j.phase = 'worker'; j.id = ++jobId;
  worker.postMessage({ id: j.id, N, res: RES, ox: j.ox, oz: j.oz, P, H, roadsUrl: new URL('data/roads.bin', location.href).href }, H ? [P.buffer, H.buffer] : [P.buffer]);
}
function onWorker(e) {
  const j = job; if (!j || e.data.id !== j.id) return;
  if (e.data.err) { console.warn('[groundmask]', e.data.err); job = null; enabled = false; return; }
  stats.workerMs = e.data.ms; j.px = e.data.px; j.phase = 'upload'; j.row = 0;
}
function stepUpload() {
  const t0 = performance.now(), j = job, back = front === 0 ? 1 : 0;
  tex[back] ??= makeTex();
  ctx.renderer.state.bindTexture(gl.TEXTURE_2D, tex[back].glTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  const rows = Math.min(ROWS, NT - j.row);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, j.row, N, rows, gl.RGBA, gl.UNSIGNED_BYTE, j.px, j.row * N * 4);
  j.row += rows;
  stats.uploadMsMax = Math.max(stats.uploadMsMax, performance.now() - t0);
  if (j.row < NT) return;
  // swap: the shader now samples the new window
  front = back; U.gmTex.value = tex[front].t;
  U.gmXf.value.set(1 / W, VS / W, -j.ox / W, -j.oz / W * VS);   // world -> uv (v scaled into the main field rows)
  win = { ox: j.ox, oz: j.oz, sig: j.sig };
  stats.builds++; stats.buildings = j.n; stats.lastMs = performance.now() - j.t0;
  job = null;
}

export async function init() {
  if (Q.get('gm') === '0' || !ctx.terrainExt?.add || typeof Worker === 'undefined') return;
  gl = ctx.renderer.getContext();
  if (!(gl instanceof WebGL2RenderingContext)) return;
  try { worker = new Worker(new URL('./groundmask_worker.js', import.meta.url), { type: 'module' }); }
  catch (e) { console.warn('[groundmask] worker', e); return; }
  worker.onmessage = onWorker;
  worker.onerror = e => { console.warn('[groundmask] worker error', e.message); enabled = false; job = null; };
  const black = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1); black.needsUpdate = true;
  U.gmTex.value = black;
  const f = x => x.toFixed(1);   // (GLSL float literals)
  ctx.terrainExt.add('groundmask', { pars: PARS, pre: PRE, albedo: ALBEDO, uniforms: U, defines: { GM_VS: VS.toFixed(9), ...(AO ? { GM_AO: '', GM_N: f(N), GM_M: f(N / 2), GM_NT: f(NT) } : {}),
    ...(Q.get('gmroads') === '0' ? {} : { GM_ROADS: '' }), ...(AO && Q.get('gmshadow') !== '0' ? { GM_DESHADOW: '' } : {}), ...(Q.has('gmdebug') ? { GM_DEBUG: '' } : {}) } });
  ctx.groundmask = { stats, busy: () => !!job || (enabled && active && !win), get window() { return win; } };
  active = true;
}

export function update(dt) {
  if (!active || !enabled) return;
  const cam = ctx.camera, w = ctx.world, low = ctx.quality?.level === 'low';
  const agl = cam.position.y - w.heightAt(cam.position.x, cam.position.z);
  const on = low ? 0 : 1 - smoothstep(1800, 2600, agl);
  U.gmP.value.x = front >= 0 ? on : 0;
  U.gmP.value.z = 1 - smoothstep(400, 700, agl);
  if (job) {
    if (job.phase === 'query') { if (ctx.buildings) stepQuery(); }
    else if (job.phase === 'upload') stepUpload();
    return;
  }
  if (on <= 0 || !ctx.buildings) return;
  // window centre: a little ahead of the camera (low-passed look direction, like photostream.js)
  cam.getWorldDirection(_f);
  const k = 1 - Math.exp(-Math.min(dt, 0.1) / 0.8);
  aheadX += (_f.x - aheadX) * k; aheadZ += (_f.z - aheadZ) * k;
  const cx = cam.position.x + aheadX * AHEAD, cz = cam.position.z + aheadZ * AHEAD;
  if (!win || Math.abs(cx - (win.ox + W / 2)) > MOVE || Math.abs(cz - (win.oz + W / 2)) > MOVE) { startJob(cx, cz); return; }
  // building tiles arrived / left in the window: rebuild (checked twice a second)
  sigT += dt;
  if (sigT > 0.5) { sigT = 0; const s = sigOf(win.ox, win.oz); if (s !== win.sig) startJob(win.ox + W / 2, win.oz + W / 2); }
}
const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
