// Live photo + elevation streaming around the camera ("virtual texture light"), optional module (auto-loaded by main.js).
//
//  · Photo clipmap rings: up to 4 rings of basemap.at orthophoto tiles (CC BY 4.0, same source as the baked ORTHO/HIRES, so
//    colours match), e.g. z15 (3.2 m/px) / z16 (1.6 m/px) / z17 (0.8 m/px) / z18 (0.4 m/px: the 30 cm orthophoto - cars, road
//    markings, single trees when flying low or sitting on the runway). Each ring is one GPU texture of N×N tiles
//    (256 px each) with TOROIDAL addressing: tile (tx,ty) lives in slot (tx mod N, ty mod N), so moving the window by one
//    tile only replaces one row/column. The texture is sampled with REPEAT wrapping at uv = tile/N (continuous -> correct
//    derivatives, no seam at the wrap). Mipmaps are rebuilt per uploaded tile by GPU blits (tiles are 2^k aligned, so a
//    tile's mip chain never depends on its neighbours). Levels 0..8, the shader fades a ring out before it would need
//    mip ≥ 6 (where neighbouring, possibly stale, slots could bleed in).
//  · One shared N×N RGBA mask texture for all photo rings (linear filtered, repeat; channel k = ring slot k, so every photo
//    ring of a level has the same N): 0 = slot does not hold the right tile, else 0.5 + 0.5 × soft weight (window-edge ramp
//    × 0.5 s fade-in). Shader weight = clamp((m - 0.5) * 2): bilinear filtering towards a missing slot reaches 0 at the slot
//    border, so it never shows a stale or missing slot, and ramps smoothly towards missing tiles, the window edge and new
//    tiles. Coarser ring / baked photo underneath, so nothing pops. (One sampler for all masks: the terrain shader is at the
//    16 texture-unit limit of WebGL2 on Apple / ANGLE-D3D11; the elevation ring keeps its own R/G mask, see psMaskW.)
//  · Elevation ring: AWS Terrarium z14 PNGs (~6.5 m/px, source in Austria = 10 m OGD DEM) decoded in a Worker to Float32,
//    stored in an R32F toroidal texture. The terrain shader takes central differences (offset = max(1 texel, pixel
//    footprint) -> no normal aliasing) for a crisp lighting normal, blended to the vertex normal by footprint and validity.
//    Geometry, world.heightAt and physics are untouched.
//  · Streaming: priority = distance in tiles, ×0.65 ahead of the camera / ×1.3 behind; ≤ 6 fetches in flight (≤ 2 for
//    elevation); decoded tiles go to a small LRU; uploads are time-budgeted per frame (quality: 1/2/3 ms).
//    The HTTP cache (basemap: max-age 14 d) handles revisits. Failures/404: slot stays empty (coarser layer shows), retried
//    after 60 s.
// URL: ?ps=0 disables, ?psdebug = tinted ring coverage on the terrain (blue z15 / green z16 / red z17), coverage on the
// minimap, console counters every 2 s. ctx.photostream = { stats, rings, config } for tests.
import { ctx, THREE, DEG } from './ctx.js';

const Q = new URLSearchParams(location.search);
const DEBUG = Q.has('psdebug');
const PHOTO_URL = (z, x, y) => `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/${z}/${y}/${x}.jpeg`;
const ELEV_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const TS = 256;                 // tile size (px)
const PHOTO_LEVELS = 9;         // mip levels per tile: 256 .. 1 px
const RETRY_FAST = [1.5, 4, 12];   // s until the 1st / 2nd / 3rd new attempt at a failed tile, then every RETRY_S
const fails = new Map();           // tile key -> failed attempts
const MAX_INFLIGHT = 10, MAX_INFLIGHT_ELEV = 2, RETRY_S = 60, FADE_S = 0.5;   // (tiles are ~10-25 KB: 10 in flight ≈ 60+ tiles/s)
const SLOTS = 4;                // photo ring slots in the shader (0 = coarsest) = channels of the shared mask texture

// per quality level: photo rings coarse -> fine ({z, n}: zoom, tiles per side; the same n for all photo rings of a level -
// shared mask texture), elevation ring, upload budget (ms/frame). Window ≈ n × 104 m × 2^(18-z): z18 n 12 ≈ 1.25 km.
// GPU memory (sRGB8A8 + mips): medium 4 × 3072² ≈ 200 MB, high 4 × 3584² ≈ 275 MB, low 2048² ≈ 22 MB (+ R32F elevation).
const CONFIG = {
  low: { photo: [{ z: 16, n: 8 }], elev: { z: 14, n: 4 }, budget: 1, maxTiles: 2, lru: 32 },
  medium: { photo: [{ z: 15, n: 12 }, { z: 16, n: 12 }, { z: 17, n: 12 }, { z: 18, n: 12 }], elev: { z: 14, n: 6 }, budget: 2, maxTiles: 4, lru: 96 },
  high: { photo: [{ z: 15, n: 14 }, { z: 16, n: 14 }, { z: 17, n: 14 }, { z: 18, n: 14 }], elev: { z: 14, n: 8 }, budget: 3, maxTiles: 5, lru: 128 },
  ultra: { photo: [{ z: 15, n: 16 }, { z: 16, n: 16 }, { z: 17, n: 16 }, { z: 18, n: 16 }], elev: { z: 14, n: 8 }, budget: 4, maxTiles: 6, lru: 160 },   // 4 × 4096² ≈ 360 MB
};

// ------------------------------------------------------------------------------------------------ shader extension
const U = { psGain: { value: new THREE.Vector3(1, 1, 1) }, psRelief: { value: 1 }, psMask: { value: null } };
for (let i = 0; i < SLOTS; i++) {
  U['psTex' + i] = { value: null };
  U['psXf' + i] = { value: new THREE.Vector4() }; U['psWin' + i] = { value: new THREE.Vector4() };
}
U.psHt = { value: null }; U.psHtMask = { value: null }; U.psHXf = { value: new THREE.Vector4() }; U.psHWin = { value: new THREE.Vector4() };
const DBG_TINT = ['vec3(0.2, 0.4, 1.0)', 'vec3(0.2, 1.0, 0.3)', 'vec3(1.0, 0.25, 0.2)', 'vec3(1.0, 0.9, 0.2)'];

function shaderExt() {
  let pars = `
uniform vec3 psGain; uniform float psRelief;
uniform sampler2D psHt, psHtMask, psMask; uniform vec4 psHXf, psHWin;
// weight of the elevation ring at uv from its mask: R = valid (hard 0/1, linear filtered), G = soft weight
float psMaskW(sampler2D m, vec2 uv) { vec4 k = textureLod(m, uv, 0.0); return clamp((k.r - 0.75) * 4.0, 0.0, 1.0) * k.g; }
`;
  // rings finest -> coarsest into the terrain shader's extAcc / extRem (graphics.js ext.cover; sampled at pXZ / pBlur, which
  // groundmask.js moves off building footprints): same result as mixing them
  // coarse -> fine over the baked photo, but a ring is only sampled while something is still uncovered (near the camera the
  // finest ring covers everything: 1 anisotropic photo read instead of 4-6), and the baked photos are skipped there too
  for (let i = 0; i < SLOTS; i++) pars += `uniform sampler2D psTex${i}; uniform vec4 psXf${i}, psWin${i};\n`;
  let cover = '';
  for (let i = SLOTS - 1; i >= 0; i--) {
    // xf: uv = world.xz * xf.xy + xf.zw (uv = tile / N, relative to a multiple of N); win: window origin uv, log2(size), on
    cover += `
  if (extRem > 0.002 && psWin${i}.w > 0.0) {
    vec2 uv = pXZ * psXf${i}.xy + psXf${i}.zw, q = uv - psWin${i}.xy;
    if (min(q.x, q.y) > 0.0 && max(q.x, q.y) < 1.0) {
      vec2 gx = dWx.xz * psXf${i}.xy * pBlur, gy = dWy.xz * psXf${i}.xy * pBlur;
      float lod = 0.5 * log2(max(max(dot(gx, gx), dot(gy, gy)), 1e-20)) + psWin${i}.z;
      float w = clamp((textureLod(psMask, uv, 0.0).${'rgba'[i]} - 0.5) * 2.0, 0.0, 1.0) * (1.0 - smoothstep(4.5, 5.5, lod));
      if (w > 0.0) {
        vec3 c = textureGrad(psTex${i}, uv, gx, gy).rgb * psGain;${i < 2 ? '' : `
        // local contrast (grounddetail.js, medium and up): crop rows, mowing swaths, paths and kerbs stand out from the 1.5 - 3 m average around them
        if (detQ > 0.5 && pBlur < 1.01 && lod < 2.5) c = max(c + (c - textureLod(psTex${i}, uv, max(lod, 0.0) + 2.6).rgb * psGain) * (0.48 * (1.0 - smoothstep(1.0, 2.5, lod))), c * 0.62);`}
        #ifdef PS_DEBUG
        c = mix(c, ${DBG_TINT[i]} * dot(c, vec3(0.33)) * 1.6, 0.45);
        #endif
        extAcc += c * (w * extRem); extRem *= 1.0 - w;
      }
    }
  }`;
  }
  const normal = `
  if (psHWin.w > 0.0) {
    vec2 uv = vW.xz * psHXf.xy + psHXf.zw, q = uv - psHWin.xy;
    if (min(q.x, q.y) > 0.0 && max(q.x, q.y) < 1.0) {
      vec2 gx = dWx.xz * psHXf.xy, gy = dWy.xz * psHXf.xy;
      float fp = sqrt(max(dot(gx, gx), dot(gy, gy))) * psHWin.z;          // height texels per pixel
      float w = psMaskW(psHtMask, uv) * (1.0 - smoothstep(4.0, 9.0, fp)) * psRelief;
      if (w > 0.0) {
        float e = max(1.0, fp) / psHWin.z;                                // offset (uv) = max(1 texel, footprint)
        float hL = textureLod(psHt, uv - vec2(e, 0.0), 0.0).r, hR = textureLod(psHt, uv + vec2(e, 0.0), 0.0).r;
        float hU = textureLod(psHt, uv - vec2(0.0, e), 0.0).r, hD = textureLod(psHt, uv + vec2(0.0, e), 0.0).r;
        vec3 nd = normalize(vec3(hL - hR, 2.0 * e / psHXf.x, hU - hD));
        n = normalize(mix(n, nd, w));
      }
    }
  }`;
  return { pars, cover, normal, uniforms: U, defines: DEBUG ? { PS_DEBUG: '' } : {} };
}

// ------------------------------------------------------------------------------------------------ tile geometry
const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * DEG / 2));
// world (x, z) <-> global tile coordinates at zoom z (Web Mercator is linear in both, like the world frame)
function tileXf(z) {
  const w = ctx.world, T = w.bounds, n = 2 ** z;
  const tW = (T.west + 180) / 360 * n, tE = (T.east + 180) / 360 * n;
  const tN = (1 - mercY(T.north) / Math.PI) / 2 * n, tS = (1 - mercY(T.south) / Math.PI) / 2 * n;
  const kx = (tE - tW) / w.WM, kz = (tS - tN) / w.DM;   // tile = world * k + b
  return { kx, bx: tW - w.X0 * kx, kz, bz: tN - w.Z0 * kz, tW, tE, tN, tS };
}
const mod = (a, n) => ((a % n) + n) % n;

// ------------------------------------------------------------------------------------------------ GL helpers
let gl = null, fbR = null, fbD = null, anisoExt = null, floatLinear = false;
const tmpTexProps = tex => ctx.renderer.properties.get(tex);
// a THREE.Texture that three binds but never uploads (version stays 0): we own the GL texture
function wrapGLTexture(glTex) { const t = new THREE.Texture(); tmpTexProps(t).__webglTexture = glTex; return t; }

// N×N RGBA mask texture (linear, repeat): own one for the elevation ring, one shared by all photo rings of a level
function makeMask(n) {
  const data = new Uint8Array(n * n * 4), tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.needsUpdate = true;
  return { data, tex };
}
class Ring {
  constructor(kind, z, n, slot, sharedMask = null) {
    this.kind = kind; this.z = z; this.n = n; this.slot = slot; this.size = n * TS; this.alive = true;
    this.xf = tileXf(z); this.tileM = 1 / this.xf.kx;
    const nn = n * n;
    this.cTx = new Int32Array(nn).fill(-1); this.cTy = new Int32Array(nn).fill(-1);   // tile currently in the slot
    this.rTx = new Int32Array(nn).fill(-1); this.rTy = new Int32Array(nn).fill(-1);   // tile requested for the slot
    this.state = new Uint8Array(nn);   // 0 empty · 1 loading · 2 queued for upload · 3 ready · 4 failed · 5 outside the map
    this.retry = new Float64Array(nn);
    this.valid = new Uint8Array(nn); this.gCur = new Float32Array(nn); this.gTgt = new Float32Array(nn);
    const mk = sharedMask || makeMask(n);   // photo rings: channel `slot` of the shared mask (same n for all of them)
    this.ownMask = !sharedMask; this.maskData = mk.data; this.mask = mk.tex;
    this.ox = null; this.oy = null; this.dirty = true; this.ready = 0;
    this.uXf = new THREE.Vector4(); this.uWin = new THREE.Vector4();
    // GPU texture
    const st = ctx.renderer.state;
    this.glTex = gl.createTexture();
    st.bindTexture(gl.TEXTURE_2D, this.glTex);
    if (kind === 'photo') {
      gl.texStorage2D(gl.TEXTURE_2D, PHOTO_LEVELS, gl.SRGB8_ALPHA8, this.size, this.size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, PHOTO_LEVELS - 1);
      this.setAniso();
      // clear all levels to a neutral ground colour (empty slots may bleed a little into coarse mips)
      st.setScissorTest(false); st.buffers.color.setMask(true); st.buffers.color.setClear(0.12, 0.14, 0.09, 1);
      st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbD);
      for (let k = 0; k < PHOTO_LEVELS; k++) {
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.glTex, k);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    } else {
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, this.size, this.size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    this.tex = wrapGLTexture(this.glTex);
    this.bytes = kind === 'photo' ? this.size * this.size * 4 * 4 / 3 : this.size * this.size * 4;
  }
  setAniso() {
    if (!anisoExt || this.kind !== 'photo') return;
    ctx.renderer.state.bindTexture(gl.TEXTURE_2D, this.glTex);
    const a = Math.min(ctx.quality?.anisotropy || 4, ctx.renderer.capabilities.getMaxAnisotropy());
    gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, a);
  }
  bind() {
    if (this.kind === 'photo') {
      const i = this.slot;
      U['psTex' + i].value = this.tex; U.psMask.value = this.mask; U['psXf' + i].value = this.uXf; U['psWin' + i].value = this.uWin;
    } else { U.psHt.value = this.tex; U.psHtMask.value = this.mask; U.psHXf.value = this.uXf; U.psHWin.value = this.uWin; }
  }
  dispose() {
    this.alive = false;
    gl.deleteTexture(this.glTex); if (this.ownMask) this.mask.dispose();
    tmpTexProps(this.tex).__webglTexture = undefined;
  }
  wantX(s) { return this.ox + mod(s % this.n - this.ox, this.n); }
  wantY(s) { return this.oy + mod(((s / this.n) | 0) - this.oy, this.n); }
  inMap(tx, ty) { const X = this.xf, A = this.area; return A ? srHas(A, tx, ty) : tx + 1 > X.tW && tx < X.tE && ty + 1 > X.tN && ty < X.tS; }   // (SR ring: only its area)
  edgeW(tx, ty) {
    const n = this.n, a = tx - this.ox, b = ty - this.oy, e = Math.min(a, n - 1 - a, b, n - 1 - b);
    return e <= 0 ? 0 : e === 1 ? 0.5 : 1;
  }
  // keep the window centred on (cx, cz) (world): shift by whole tiles once the centre is > 0.75 tile off
  track(cx, cz) {
    const X = this.xf, n = this.n;
    const tx = cx * X.kx + X.bx - n / 2, ty = cz * X.kz + X.bz - n / 2;
    if (this.ox === null) { this.ox = Math.round(tx); this.oy = Math.round(ty); this.reassign(); return; }
    const dx = tx - this.ox, dy = ty - this.oy;
    if (Math.abs(dx) <= 0.75 && Math.abs(dy) <= 0.75) return;
    if (Math.abs(dx) > 0.75) this.ox += Math.round(dx);
    if (Math.abs(dy) > 0.75) this.oy += Math.round(dy);
    this.reassign();
  }
  reassign() {
    const n = this.n, X = this.xf;
    const orx = Math.floor(this.ox / n) * n, ory = Math.floor(this.oy / n) * n;
    this.uXf.set(X.kx / n, X.kz / n, (X.bx - orx) / n, (X.bz - ory) / n);
    this.uWin.set((this.ox - orx) / n, (this.oy - ory) / n, this.kind === 'photo' ? Math.log2(this.size) : this.size, 1);
    let ready = 0;
    for (let s = 0; s < n * n; s++) {
      const tx = this.wantX(s), ty = this.wantY(s), st = this.state[s];
      const ok = st === 3 && this.cTx[s] === tx && this.cTy[s] === ty;
      if (ok) { this.gTgt[s] = this.edgeW(tx, ty); ready++; continue; }
      this.valid[s] = 0; this.gCur[s] = 0; this.gTgt[s] = 0;
      const same = this.rTx[s] === tx && this.rTy[s] === ty;
      if ((st === 1 || st === 2 || st === 4) && same) continue;
      this.state[s] = this.inMap(tx, ty) ? 0 : 5;
    }
    this.ready = ready; this.dirty = true;
  }
  animate(dt) {
    if (!this.dirty) return;
    let still = false;
    const step = dt / FADE_S, M = this.maskData;
    for (let s = 0; s < this.n * this.n; s++) {
      let g = this.gCur[s]; const t = this.gTgt[s];
      if (g !== t) { g = g < t ? Math.min(t, g + step) : Math.max(t, g - step); this.gCur[s] = g; if (g !== t) still = true; }
      if (this.ownMask) { M[4 * s] = this.valid[s] ? 255 : 0; M[4 * s + 1] = Math.round(g * 255); }
      else M[4 * s + this.slot] = this.valid[s] ? 128 + Math.round(g * 127) : 0;   // shared: 0.5 + 0.5 x weight
    }
    this.mask.needsUpdate = true; this.dirty = still;
  }
}

// ------------------------------------------------------------------------------------------------ worker
// One worker for the pixel work: Terrarium elevation PNG -> Float32, and Bavarian DOP tiles (fetch, no-data check, colour
// correction with the dopfix field: desaturate by DOP_SAT, then x the bilinear low-frequency gain field in linear light,
// like the baked photos) -> RGBA bytes (main thread: wrapped in an ImageData, no per-pixel work; was todo PF1).
const DOP_SAT = 0.85;
const WORKER_SRC = `
let cv = null, g = null, cw = null, gw = null;
let fix = null, fw = 0, fh = 0, P = 1, tx0 = 0, ty0 = 0;
const SAT = ${DOP_SAT};
const S2L = new Float32Array(256).map((_, i) => Math.pow(i / 255, 2.2)), L2S = new Uint8Array(4096).map((_, i) => Math.round(255 * Math.pow(i / 4095, 1 / 2.2)));
const X0 = new Int32Array(256), XA = new Float32Array(256);
function ctx2d() { if (!cv) { cv = new OffscreenCanvas(256, 256); g = cv.getContext('2d', { willReadFrequently: true }); } return g; }
function mostlyData(bmp) {   // < 1 % no-data white (64² preview)
  if (!cw) { cw = new OffscreenCanvas(64, 64); gw = cw.getContext('2d', { willReadFrequently: true }); }
  gw.clearRect(0, 0, 64, 64); gw.drawImage(bmp, 0, 0, 64, 64);
  const d = gw.getImageData(0, 0, 64, 64).data; let w = 0;
  for (let k = 0; k < d.length; k += 4) if (d[k] > 251 && d[k + 1] > 251 && d[k + 2] > 251) w++;
  return w < 64 * 64 * 0.01;
}
function dopFix(d, z, tx, ty) {
  if (!fix) return;
  const s = 2 ** (z - 12);
  for (let i = 0; i < 256; i++) {
    const fx = Math.min(fw - 1.001, Math.max(0, ((tx + (i + 0.5) / 256) / s - tx0) * P - 0.5));
    X0[i] = fx | 0; XA[i] = fx - (fx | 0);
  }
  for (let j = 0; j < 256; j++) {
    const fy = Math.min(fh - 1.001, Math.max(0, ((ty + (j + 0.5) / 256) / s - ty0) * P - 0.5)), y0 = fy | 0, b = fy - y0;
    for (let i = 0; i < 256; i++) {
      const a = XA[i], k00 = 3 * (y0 * fw + X0[i]), k01 = k00 + 3 * fw, q = 4 * (j * 256 + i);
      const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
      const r = S2L[d[q]], gg = S2L[d[q + 1]], bl = S2L[d[q + 2]], l = 0.2126 * r + 0.7152 * gg + 0.0722 * bl;
      let v = (l + (r - l) * SAT) * (fix[k00] * w00 + fix[k00 + 3] * w10 + fix[k01] * w01 + fix[k01 + 3] * w11);
      d[q] = L2S[v >= 1 ? 4095 : v <= 0 ? 0 : (v * 4095) | 0];
      v = (l + (gg - l) * SAT) * (fix[k00 + 1] * w00 + fix[k00 + 4] * w10 + fix[k01 + 1] * w01 + fix[k01 + 4] * w11);
      d[q + 1] = L2S[v >= 1 ? 4095 : v <= 0 ? 0 : (v * 4095) | 0];
      v = (l + (bl - l) * SAT) * (fix[k00 + 2] * w00 + fix[k00 + 5] * w10 + fix[k01 + 2] * w01 + fix[k01 + 5] * w11);
      d[q + 2] = L2S[v >= 1 ? 4095 : v <= 0 ? 0 : (v * 4095) | 0];
    }
  }
}
self.onmessage = async (e) => {
  const m = e.data;
  if (m.fix) { ({ fix, fw, fh, P, tx0, ty0 } = m); return; }
  const { id, url } = m;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    if (m.kind === 'dop') {
      const bmp = await createImageBitmap(blob);
      if (bmp.width !== 256 || bmp.height !== 256) { bmp.close(); throw new Error('size ' + bmp.width); }
      if (m.check && !mostlyData(bmp)) { bmp.close(); throw new Error('no data (outside Bavaria)'); }
      const c = ctx2d(); c.clearRect(0, 0, 256, 256); c.drawImage(bmp, 0, 0); bmp.close();
      const px = c.getImageData(0, 0, 256, 256).data;
      dopFix(px, m.z, m.tx, m.ty);
      self.postMessage({ id, px, bytes: blob.size }, [px.buffer]);
      return;
    }
    const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = ctx2d(); c.clearRect(0, 0, 256, 256); c.drawImage(bmp, 0, 0); bmp.close();
    const d = c.getImageData(0, 0, 256, 256).data, f = new Float32Array(65536);
    for (let k = 0; k < 65536; k++) f[k] = d[4 * k] * 256 + d[4 * k + 1] + d[4 * k + 2] / 256 - 32768;
    self.postMessage({ id, f, bytes: blob.size }, [f.buffer]);
  } catch (err) { self.postMessage({ id, err: String(err) }); }
};`;
let worker = null, workerId = 0;
const workerCb = new Map();
function workerJob(msg) {
  return new Promise((res, rej) => {
    const id = ++workerId;
    workerCb.set(id, { res, rej });
    worker.postMessage({ id, ...msg });
  });
}
const fetchElev = url => workerJob({ url });
// ---- source per tile: basemap.at covers Austria only, the Bavarian DOP40 (WMS, geodaten.bayern.de, CC BY 4.0) Bavaria only;
// both are white outside. data/img/bavaria.png (64 px per z12 tile, tools/build_map.py) says where the DOP has data: a tile
// mostly in Bavaria is fetched from the DOP WMS, else from basemap.at; tiles near the border are checked and rejected when
// > 1 % no-data white (the coarser ring / the baked photo, which is composited from both, shows there).
// Live DOP tiles get the same colour correction as the baked photos (data/img/dopfix.png: desaturate by DOP_SAT, then a
// per-channel low-frequency gain field towards Sentinel-2 / basemap.at tones, linear light), so they match.
// Tiles come from the open-data WMTS "Luftbild Bayern" (by_dop, GoogleMapsCompatible grid, z <= 19 = the 20 cm photo, pre-cut
// JPEGs with CORS * and max-age 1 d): ~60 ms per tile and ~65 tiles/s in flight. The WMS GetMap used before rendered every
// tile on request and gave ~8 tiles/s under load, without cache headers - the rings stayed 2-9 % full in fast low flight
// (tests/_photo_stream_measure.mjs). In a burst the WMTS answers some requests without the CORS header (a throttle; the same
// URL is fine a moment later): failed tiles are asked again after RETRY_FAST seconds (schedule()). ?dopwms = the old WMS (comparison).
const DOP_WMS = Q.has('dopwms');
const DOP_URL = (z, x, y) => {
  if (!DOP_WMS && z <= 19) return `https://wmtsod${1 + (x + y) % 3}.bayernwolke.de/wmts/by_dop/smerc/${z}/${x}/${y}`;   // 3 hosts, fixed per tile (HTTP cache)
  const m = t => t / 2 ** z * 2 * Math.PI * 6378137 - Math.PI * 6378137;
  return `https://geoservices.bayern.de/od/wms/dop/v1/dop40?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c&STYLES=&SRS=EPSG:3857&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg&BBOX=${m(x)},${-m(y + 1)},${m(x + 1)},${-m(y)}`;
};
const aux = { bav: null, bw: 0, bh: 0, fix: null, fw: 0, fh: 0, tx0: 0, ty0: 0 };
async function loadAux() {
  const T = ctx.world.bounds; aux.tx0 = T.tx0; aux.ty0 = T.ty0;
  const px = async url => {
    const b = await createImageBitmap(await (await fetch(url)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = new OffscreenCanvas(b.width, b.height).getContext('2d', { willReadFrequently: true }); c.drawImage(b, 0, 0);
    const d = c.getImageData(0, 0, b.width, b.height); b.close(); return d;
  };
  try { const d = await px('data/img/bavaria.png'); aux.bav = d.data; aux.bw = d.width; aux.bh = d.height; } catch (e) { console.warn('[ps] bavaria.png', e); }
  try {
    const d = await px('data/img/dopfix.png'), n = d.width * d.height, f = new Float32Array(3 * n);
    for (let k = 0; k < n; k++) for (let c = 0; c < 3; c++) f[3 * k + c] = 2 ** ((d.data[4 * k + c] - 128) / 64);
    aux.fix = f; aux.fw = d.width; aux.fh = d.height;
    sendFix();
  } catch (e) { console.warn('[ps] dopfix.png', e); }
}
// share of a tile that is in Bavaria (9 samples of the mask)
function bavShare(z, tx, ty) {
  if (!aux.bav) return 0;
  const s = 2 ** (z - 12), P = aux.bw / ((ctx.world.W / ctx.world.CHUNK) | 0);   // mask px per z12 tile
  let n = 0;
  for (const a of [0.1, 0.5, 0.9]) for (const b of [0.1, 0.5, 0.9]) {
    const i = Math.floor(((tx + a) / s - aux.tx0) * P), j = Math.floor(((ty + b) / s - aux.ty0) * P);
    if (i >= 0 && j >= 0 && i < aux.bw && j < aux.bh && aux.bav[4 * (j * aux.bw + i)] > 127) n++;
  }
  return n / 9;
}
// Super-resolved core areas (tools/build_sr.py: data/sr/<name>.json + data/sr/<z>/<x>/<y>.jpg, z19 ≈ 0.2 m/px, the 30 cm
// photo upscaled with Real-ESRGAN and mixed with the original): while the camera is low over such an area the finest photo
// ring is swapped from z18 to the area's zoom (half the window, twice the detail; z17 / z18-as-streamed cover the rest).
// No extra sampler, no extra GPU memory. ?sr=0 off. Slots of that ring outside the area stay empty (Ring.inMap; coarser ring shows).
const SR_AREAS = (Q.get('sr') || '').split(',').filter(n => /^[a-z]+$/.test(n));   // opt-in for now: ?sr=absam
const sr = [];   // loaded manifests {z, x0, y0, x1, y1}
let srOn = null; // manifest the finest ring currently follows
function loadSR() {
  for (const n of SR_AREAS) fetch(`data/sr/${n}.json`).then(r => r.ok ? r.json() : null).then(m => { if (m && m.z > 18) sr.push(m); }).catch(() => {});
}
const srHas = (m, tx, ty) => tx >= m.x0 && tx <= m.x1 && ty >= m.y0 && ty <= m.y1;
// the area to use at the camera: inside it (plus `margin` tiles) and below ~900 m above ground (1100 m to leave)
function srWanted() {
  if (!sr.length || !cfg || cfg.photo.length < SLOTS) return null;
  const agl = ctx.camera.position.y - ctx.world.heightAt(camX, camZ);
  for (const m of sr) {
    const X = tileXf(m.z), tx = camX * X.kx + X.bx, ty = camZ * X.kz + X.bz, on = srOn === m, mg = on ? 4 : 1;
    if (agl < (on ? 1100 : 900) && tx > m.x0 - mg && tx < m.x1 + 1 + mg && ty > m.y0 - mg && ty < m.y1 + 1 + mg) return m;
  }
  return null;
}
function srSwap(m) {
  const k = photoRings.length - 1, old = photoRings[k];
  old.dispose();
  const r = new Ring('photo', m ? m.z : cfg.photo[k].z, old.n, old.slot, sharedMask);
  r.area = m;
  photoRings[k] = r; allRings[allRings.indexOf(old)] = r; r.bind();
  srOn = m; stats.srSwaps = (stats.srSwaps || 0) + 1;
  if (ctx.photostream) ctx.photostream.rings = allRings;
}
function photoSource(z, tx, ty) {
  if (z > 18) {
    for (const m of sr) if (m.z === z && srHas(m, tx, ty)) return { url: `data/sr/${z}/${tx}/${ty}.jpg`, check: false, dop: false };
  }
  const b = bavShare(z, tx, ty);
  return b >= 0.5 ? { url: DOP_URL(z, tx, ty), check: b < 1, dop: true } : { url: PHOTO_URL(z, tx, ty), check: b > 0 || !aux.bav, dop: false };
}
// the colour correction runs in the worker (WORKER_SRC dopFix): it gets the field once
function sendFix() {
  if (!worker || !aux.fix) return;
  worker.postMessage({ fix: aux.fix, fw: aux.fw, fh: aux.fh, P: aux.fw / ((ctx.world.W / ctx.world.CHUNK) | 0), tx0: aux.tx0, ty0: aux.ty0 });
}
let _wc = null;
function mostlyData(bmp) {
  const S = 64;
  _wc ??= new OffscreenCanvas(S, S).getContext('2d', { willReadFrequently: true });
  _wc.drawImage(bmp, 0, 0, S, S);
  const d = _wc.getImageData(0, 0, S, S).data;
  let w = 0;
  for (let k = 0; k < d.length; k += 4) if (d[k] > 251 && d[k + 1] > 251 && d[k + 2] > 251) w++;
  return w < S * S * 0.01;
}
async function fetchPhoto(src, z, tx, ty) {
  if (src.dop && worker) {   // fetch + check + colour correction in the worker -> ImageData (uploaded like a bitmap)
    const m = await workerJob({ kind: 'dop', url: src.url, check: src.check, z, tx, ty });
    stats.bytes += m.bytes || 0; stats.dop++;
    return new ImageData(new Uint8ClampedArray(m.px.buffer), TS, TS);
  }
  const r = await fetch(src.url, { mode: 'cors' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  const bmp = await createImageBitmap(blob);
  stats.bytes += blob.size;
  if (src.check && !mostlyData(bmp)) { bmp.close(); throw new Error('no data (outside ' + (src.dop ? 'Bavaria)' : 'Austria)')); }
  if (src.dop) { stats.dop++; return bmp; }   // (no worker: uncorrected)
  return bmp;
}

// ------------------------------------------------------------------------------------------------ state
let cfg = null, level = null, photoRings = [], elevRing = null, allRings = [], active = false, sharedMask = null;
let inflight = 0, inflightElev = 0;
const uploads = [];                 // {ring, s, tx, ty, data}
const lru = new Map();              // key -> ImageBitmap | Float32Array (insertion order = age)
const stats = { dop: 0, loaded: 0, failed: 0, uploaded: 0, bytes: 0, bytesElev: 0, uploadMs: 0, uploadMsMax: 0, frames: 0, gpuMB: 0 };
const _fwd = new THREE.Vector3();
let camX = 0, camZ = 0, fwdX = 0, fwdZ = 0, aheadX = 0, aheadZ = 0;

function lruGet(key) { const v = lru.get(key); if (v !== undefined) { lru.delete(key); lru.set(key, v); } return v; }
function lruPut(key, v) {
  if (lru.has(key)) { lru.delete(key); lru.set(key, v); return; }
  lru.set(key, v);
  while (lru.size > (cfg?.lru || 64)) {
    const [k, old] = lru.entries().next().value;
    lru.delete(k); if (old && old.close) old.close();
  }
}
const keyOf = (ring, tx, ty) => `${ring.kind}${ring.z}/${tx}/${ty}`;

function build(lv) {
  for (const r of allRings) r.dispose();
  for (const [, v] of lru) if (v && v.close) v.close();
  lru.clear(); uploads.length = 0;
  srOn = null;
  level = lv; cfg = CONFIG[lv] || CONFIG.medium;
  sharedMask?.tex.dispose();
  sharedMask = makeMask(cfg.photo[0].n);   // (all photo rings of a level have the same n)
  photoRings = cfg.photo.map((c, k) => new Ring('photo', c.z, cfg.photo[0].n, SLOTS - cfg.photo.length + k, sharedMask));
  elevRing = floatLinear && worker ? new Ring('elev', cfg.elev.z, cfg.elev.n, 0) : null;
  allRings = elevRing ? [...photoRings, elevRing] : photoRings.slice();
  for (let i = 0; i < SLOTS; i++) U['psWin' + i].value = new THREE.Vector4();   // disabled unless a ring binds it
  U.psHWin.value = new THREE.Vector4();
  for (const r of allRings) r.bind();
  stats.gpuMB = allRings.reduce((a, r) => a + r.bytes, 0) / 1048576;
  ctx.perf?.holdDynRes?.(1);
  if (ctx.photostream) Object.assign(ctx.photostream, { rings: allRings, config: cfg, level });
}

// ------------------------------------------------------------------------------------------------ scheduling
// best missing slot over all rings: distance (in tiles of that ring) from the camera, cheaper ahead, dearer behind
let pickR = null, pickS = -1;
function pickNext(elevAllowed) {
  let best = null, bestS = -1, bestP = Infinity;
  const now = performance.now() / 1000;
  for (const r of allRings) {
    if (r.kind === 'elev' && !elevAllowed) continue;
    const n = r.n, X = r.xf, bias = r.kind === 'elev' ? 0.7 : 1;
    for (let s = 0; s < n * n; s++) {
      const st = r.state[s];
      if (st !== 0 && !(st === 4 && now > r.retry[s])) continue;
      const tx = r.wantX(s), ty = r.wantY(s);
      const dx = (tx + 0.5 - X.bx) / X.kx - camX, dz = (ty + 0.5 - X.bz) / X.kz - camZ;
      const d = Math.sqrt(dx * dx + dz * dz) + 1e-3;
      let p = d / r.tileM * (1 - 0.35 * (dx * fwdX + dz * fwdZ) / d) * bias;
      if (r.edgeW(tx, ty) === 0) p += 2;
      if (p < bestP) { bestP = p; best = r; bestS = s; }
    }
  }
  pickR = best; pickS = bestS;
  return best !== null;
}
function schedule() {
  let guard = 0;
  while (inflight < MAX_INFLIGHT && guard++ < 12) {
    if (!pickNext(inflightElev < MAX_INFLIGHT_ELEV)) return;
    const r = pickR, s = pickS, tx = r.wantX(s), ty = r.wantY(s), key = keyOf(r, tx, ty);
    r.rTx[s] = tx; r.rTy[s] = ty;
    const cached = lruGet(key);
    if (cached) { lru.delete(key); r.state[s] = 2; uploads.push({ r, s, tx, ty, data: cached, key }); continue; }
    r.state[s] = 1; inflight++;
    const isElev = r.kind === 'elev';
    if (isElev) inflightElev++;
    const p = isElev ? fetchElev(ELEV_URL(r.z, tx, ty)) : fetchPhoto(photoSource(r.z, tx, ty), r.z, tx, ty);
    p.then(data => {
      inflight--; if (isElev) inflightElev--;
      stats.loaded++; if (fails.size) fails.delete(key);
      if (!r.alive) { if (data.close) data.close(); return; }
      if (r.state[s] === 1 && r.rTx[s] === tx && r.rTy[s] === ty) { r.state[s] = 2; uploads.push({ r, s, tx, ty, data, key }); }
      else lruPut(key, data);
      if (active) schedule();   // refill the pipe right away (not only once per frame)
    }, err => {
      inflight--; if (isElev) inflightElev--;
      stats.failed++;
      if (DEBUG) console.warn('[ps] tile failed', key, String(err));
      const nf = (fails.get(key) || 0) + 1; if (fails.size > 4000) fails.clear(); fails.set(key, nf);
      if (r.alive && r.state[s] === 1 && r.rTx[s] === tx && r.rTy[s] === ty) { r.state[s] = 4; r.retry[s] = performance.now() / 1000 + (/no data/.test(err) ? 1e6 : RETRY_FAST[nf - 1] ?? RETRY_S); }
      if (active) schedule();
    });
  }
}

// ------------------------------------------------------------------------------------------------ uploads
function uploadPhoto(r, s, bmp) {
  const st = ctx.renderer.state, n = r.n, sx = s % n, sy = (s / n) | 0;
  st.bindTexture(gl.TEXTURE_2D, r.glTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, sx * TS, sy * TS, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
  // mip chain of this tile only: blit level k-1 -> k (linear = 2x2 box, in linear light for sRGB)
  st.setScissorTest(false);
  st.bindFramebuffer(gl.READ_FRAMEBUFFER, fbR); st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbD);
  for (let k = 1; k < PHOTO_LEVELS; k++) {
    const a = TS >> (k - 1), b = TS >> k;
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, r.glTex, k - 1);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, r.glTex, k);
    gl.blitFramebuffer(sx * a, sy * a, sx * a + a, sy * a + a, sx * b, sy * b, sx * b + b, sy * b + b, gl.COLOR_BUFFER_BIT, gl.LINEAR);
  }
  st.bindFramebuffer(gl.READ_FRAMEBUFFER, null); st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
}
function uploadElev(r, s, f) {
  const n = r.n, sx = s % n, sy = (s / n) | 0;
  ctx.renderer.state.bindTexture(gl.TEXTURE_2D, r.glTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, sx * TS, sy * TS, TS, TS, gl.RED, gl.FLOAT, f);
}
// Budget per frame: CPU time AND a tile count. The GL calls return quickly (the copy + 8 mip blits run later in the GPU
// process, ~0.5 ms GPU per tile), so a time budget alone let 15-20 tiles through in one frame after a burst of arrivals
// (fast flight / quick turns) -> 10+ ms GPU spikes. ~3 tiles/frame = 180 tiles/s, far above the steady need (~30/s at Mach 1).
function processUploads() {
  if (!uploads.length) return;
  const t0 = performance.now(), budget = cfg.budget, maxTiles = cfg.maxTiles || 3;
  let k = 0, done = 0;
  while (k < uploads.length) {
    const it = uploads[k++], r = it.r, s = it.s;
    if (!r.alive) continue;
    if (r.state[s] !== 2 || r.wantX(s) !== it.tx || r.wantY(s) !== it.ty) { lruPut(it.key, it.data); continue; }
    if (r.kind === 'photo') {
      if (it.data.width !== TS || it.data.height !== TS) { r.state[s] = 4; r.retry[s] = performance.now() / 1000 + 1e6; continue; }
      uploadPhoto(r, s, it.data);
    } else uploadElev(r, s, it.data);
    lruPut(it.key, it.data);
    r.cTx[s] = it.tx; r.cTy[s] = it.ty; r.state[s] = 3; r.valid[s] = 1; r.gTgt[s] = r.edgeW(it.tx, it.ty); r.ready++;
    r.dirty = true; stats.uploaded++;
    if (++done >= maxTiles || performance.now() - t0 > budget) break;
  }
  uploads.splice(0, k);
  const ms = performance.now() - t0;
  stats.uploadMs += ms; stats.uploadMsMax = Math.max(stats.uploadMsMax, ms);
}

// ------------------------------------------------------------------------------------------------ debug
function drawMini(mx, toMini) {
  const colors = ['rgba(80,120,255,', 'rgba(60,220,90,', 'rgba(255,80,60,', 'rgba(255,220,80,', 'rgba(220,220,220,'];
  for (const r of allRings) {
    const X = r.xf, c = r.kind === 'elev' ? colors[4] : colors[r.slot];
    const w2 = (tx, ty) => toMini({ x: (tx - X.bx) / X.kx, z: (ty - X.bz) / X.kz });
    for (let s = 0; s < r.n * r.n; s++) {
      const tx = r.wantX(s), ty = r.wantY(s), st = r.state[s];
      if (r.kind === 'elev' && st === 3) continue;
      const [a, b] = w2(tx, ty), [a2, b2] = w2(tx + 1, ty + 1);
      mx.fillStyle = st === 3 ? c + (0.10 + 0.25 * r.gCur[s]) + ')' : st === 4 ? 'rgba(255,0,0,0.6)' : st === 1 || st === 2 ? 'rgba(255,255,255,0.35)' : 'rgba(0,0,0,0)';
      mx.fillRect(a, b, a2 - a, b2 - b);
    }
    const [a, b] = w2(r.ox, r.oy), [a2, b2] = w2(r.ox + r.n, r.oy + r.n);
    mx.strokeStyle = c + '0.95)'; mx.lineWidth = 1.2; mx.strokeRect(a, b, a2 - a, b2 - b);
  }
}
let logT = 0, lastLoaded = 0, lastBytes = 0, lastBytesE = 0;
function debugLog(now) {
  if (now - logT < 2) return;
  const secs = now - logT || 2; logT = now;
  const rings = allRings.map(r => `${r.kind === 'elev' ? 'H' : 'P'}z${r.z}:${r.ready}/${r.n * r.n}`).join(' ');
  let hcmp = '';
  if (elevRing && elevRing.ready) {   // sanity: streamed elevation vs the game's terrain at the camera
    const hs = sampleElev(camX, camZ);
    if (hs !== null) hcmp = ` · DEM@cam ${hs.toFixed(0)} m vs world ${ctx.world.heightAt(camX, camZ).toFixed(0)} m`;
  }
  console.log(`[ps] ${level} · ${((stats.loaded - lastLoaded) / secs).toFixed(1)} tiles/s · ${((stats.bytes - lastBytes) / secs / 1024).toFixed(0)} KB/s photo + ${((stats.bytesElev - lastBytesE) / secs / 1024).toFixed(0)} KB/s DEM · queue ${uploads.length} · inflight ${inflight} · upload ${(stats.uploadMs / Math.max(1, stats.frames)).toFixed(2)} ms/frame (max ${stats.uploadMsMax.toFixed(2)}) · failed ${stats.failed} · ${rings} · GPU ${stats.gpuMB.toFixed(0)} MB${hcmp}`);
  lastLoaded = stats.loaded; lastBytes = stats.bytes; lastBytesE = stats.bytesElev; stats.uploadMs = 0; stats.uploadMsMax = 0; stats.frames = 0;
}
// CPU lookup of a streamed elevation sample (debug only: reads from the LRU copy)
function sampleElev(x, z) {
  const r = elevRing, X = r.xf, tx = x * X.kx + X.bx, ty = z * X.kz + X.bz, ix = Math.floor(tx), iy = Math.floor(ty);
  const f = lru.get(keyOf(r, ix, iy));
  if (!f) return null;
  const px = Math.min(255, Math.floor((tx - ix) * TS)), py = Math.min(255, Math.floor((ty - iy) * TS));
  return f[py * TS + px];
}

// read-only streaming state for the "Lade Gelände…" note (hud.js): slots of the COARSEST photo ring that are still empty /
// loading / waiting for upload. The finer rings stream all the time when flying low; the coarse one only after a long jump
// or fast flight into new ground. Up to 2 rows / columns missing (2n slots: the window moving on) count as normal streaming
// (0). O(n²) ≤ 196 slots: call it a few times per second, not per tile.
function pending() {
  const r = photoRings[0]; if (!active || !r) return 0;
  let n = 0;
  for (let s = 0; s < r.state.length; s++) { const st = r.state[s]; if (st <= 2) n++; }
  return Math.max(0, n - 2 * r.n);
}

// ------------------------------------------------------------------------------------------------ init / update
export async function init() {
  loadAux();   // (async: until it is there every tile comes from basemap.at)
  if (Q.get('ps') === '0' || !ctx.terrainExt) return;
  const r = ctx.renderer;
  gl = r.getContext();
  if (!(gl instanceof WebGL2RenderingContext)) return;
  anisoExt = r.extensions.get('EXT_texture_filter_anisotropic');
  floatLinear = !!r.extensions.get('OES_texture_float_linear');
  fbR = gl.createFramebuffer(); fbD = gl.createFramebuffer();
  try {
    if (typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
      worker = new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' })));
      worker.onmessage = e => {
        const cb = workerCb.get(e.data.id); if (!cb) return;
        workerCb.delete(e.data.id);
        if (e.data.err) cb.rej(e.data.err);
        else if (e.data.px) cb.res(e.data);
        else { stats.bytesElev += e.data.bytes || 0; cb.res(e.data.f); }
      };
    }
  } catch (e) { worker = null; }
  sendFix();   // (if dopfix.png was faster than this)
  ctx.photostream = { stats, rings: [], config: null, level: null, CONFIG, pending, uniforms: U, SLOTS };   // uniforms: the ring samplers, also read by buildings.js (photo roofs)
  loadSR();
  build(ctx.quality?.name || ctx.quality?.level || 'medium');
  ctx.terrainExt.set(shaderExt());
  ctx.onQualityChange?.push(q => {
    if ((q.name || q.level || 'medium') !== level) build(q.name || q.level);
    else for (const rr of photoRings) rr.setAniso();
  });
  if (DEBUG) ctx.miniHooks.push(drawMini);
  active = true;
}

export function update(dt, now) {
  if (!active) return;
  const cam = ctx.camera;
  cam.getWorldDirection(_fwd);
  const hl = Math.hypot(_fwd.x, _fwd.z);
  fwdX = hl > 1e-4 ? _fwd.x / hl : 0; fwdZ = hl > 1e-4 ? _fwd.z / hl : 0;
  camX = cam.position.x; camZ = cam.position.z;
  // windows are centred a little ahead of the camera (most of what is seen lies ahead); less when looking down.
  // The look-ahead direction is low-passed (~0.8 s): a quick roll / yaw spin must not swing every window around the
  // camera (each shift re-requests a whole row of tiles and drops the ones just loaded); a spin averages out to ~centred.
  const k = stats.frames === 0 ? 1 : 1 - Math.exp(-Math.min(dt, 0.1) / 0.8);
  aheadX += (_fwd.x - aheadX) * k; aheadZ += (_fwd.z - aheadZ) * k;
  const want = srWanted();
  if (want !== srOn) srSwap(want);
  for (const r of allRings) {
    const ahead = 0.2 * r.n * r.tileM;
    r.track(camX + aheadX * ahead, camZ + aheadZ * ahead);
  }
  schedule();
  processUploads();
  for (const r of allRings) r.animate(dt);
  stats.frames++;
  if (DEBUG) debugLog(now);
}
