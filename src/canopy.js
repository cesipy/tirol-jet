// Forest canopy as a surface (terrain shader part, used by graphics.js) + the leaf light shared with trees.js.
// Beyond the full-density range of the instanced trees (trees.js D0) the terrain inside the forest mask is lifted to the
// crowns (vertex shader) and its pixels are ray-marched through a tiling height field of crowns (layer 6 of grounddetail.js),
// lit like the trees: the instanced trees that thin out with the distance then only have to supply the tops that stick out.
// From ~1.3 to 2.7 km the crowns become smaller than a pixel: the lifted surface goes on, its colour returns to the photo.
// Mask: data/forest.bin reduced to ~17 m texels (coverage) in the terrain's `forestMap` sampler (the unit grounddetail.js freed).
// ?canopy=0 = off (old look, also of the tree colours).
import { ctx, THREE } from './ctx.js';
import { CROWN_TILE, CROWN_H } from './grounddetail.js';
import { LOOK } from './sky.js';

const Q = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
// started on 'low': the old, shorter path (even switched off, the bigger shader cost ~0.5 ms there); ?canopy=1 forces it on
export const CANOPY = Q.get('canopy') ? Q.get('canopy') !== '0' : ctx.quality?.level !== 'low';
// x: 1 = on, 0 = no forest map, -1 = map there but surface off (switched to low in the menu), y: lift (m) at G = 1 (~0.72 of the tree height), z / w: lift starts / is complete at this distance (m)
export const canopyMarch = { value: 2100 };   // crowns are ray-marched up to here (m), 0 = flat (low)
export const canopyUniform = { value: new THREE.Vector4(0, 46, 290, 600) };

export const CANOPY_VS = CANOPY ? /* glsl */`
  if (cnp.x > 0.0) {   // forest: the surface rises to the crowns, starting a little inside the edge
    float cd = distance(w.xyz, cameraPosition);
    if (cd > cnp.z) {
      vec2 cm = textureLod(forestMap, vec2(uv.x, 1.0 - uv.y), 0.7).rg;   // coverage, tree height / 63.75 m
      w.y += cnp.y * cm.y * smoothstep(0.55, 0.95, cm.x) * smoothstep(cnp.z, cnp.w, cd) * (1.0 - smoothstep(1980.0, 2100.0, w.y));
    }
  }` : '';

// leaf colour from the photo canopy (same rule as trees.worker.js) and the light in a crown.
// LEAF_K: the light of sky.js LOOK is brighter and its photoAlbedo() darkens the ground by the same share: so do the leaves
const LEAF_K = LOOK ? 0.7 : 1, lk = (...c) => `vec3(${c.map(x => (x * LEAF_K).toFixed(3)).join(', ')})`;
export const LEAF_GLSL = /* glsl */`
#define LEAF_IN ${lk(0.7, 0.76, 0.76)}
#define LEAF_OUT ${lk(1.14, 1.14, 0.9)}
vec3 leafAlbedo(vec3 ph, float warm) {   // ph: linear photo colour (canopy incl. its own shade), warm: 0 spruce .. 1 broadleaf
  float l = dot(ph, vec3(0.2126, 0.7152, 0.0722));
  vec3 c = max(vec3(l) + (ph - l) * 1.15, 0.0) * (clamp(l * 2.3, 0.036, 0.15) / max(l, 1e-4)) * vec3(1.1, 1.05, 0.72);
  c = mix(mix(vec3(0.026, 0.044, 0.02), vec3(0.044, 0.068, 0.018), warm), c, 0.62);
  c.g = max(c.g, max(c.r, c.b) * 1.08);
  return c;
}
// n: crown normal, sh: 0 deep inside .. 1 outer leaf, V: to the eye, sv: sun visibility
vec3 leafLight(vec3 n, float sh, vec3 V, float sv) {
  float ndl = dot(n, atmSun), day = smoothstep(-0.05, 0.12, atmSun.y);
  float lam = clamp((ndl + 0.45) / 1.45, 0.0, 1.0) * mix(0.3, 1.0, sh);
  float thru = clamp(0.35 - ndl, 0.0, 1.0) * 0.2 + pow(max(dot(-V, atmSun), 0.0), 4.0) * 0.6;   // through the leaves, glow against the sun
  vec3 amb = mix(atmAmbGround, atmAmbSky, 0.55 + 0.45 * n.y) * mix(0.4, 1.15, sh);
  amb = mix(amb, dot(amb, vec3(0.2126, 0.7152, 0.0722)) * vec3(1.02, 1.04, 0.86), mix(0.25, 0.65, smoothstep(0.02, 0.4, atmSun.y)));   // skylight scattered among the leaves: green, not blue (dusk keeps its hue)
  ${LOOK ? 'amb *= mix(1.55, 1.0, smoothstep(0.12, 0.55, atmSun.y));   // (low sun: shaded forest would sink into black)' : ''}
  return amb + atmSunCol * (atmLight.y * sv) * (lam + thru * day * mix(0.45, 1.0, sh) * vec3(1.15, 1.25, 0.5));
}
`;

// before the natural detail: canW = share of the canopy look, canN / canS / canA = crown normal, leaf shade, albedo
export const CANOPY_FS = CANOPY ? /* glsl */`
  float canW = 0.0, canF = 0.0, canS = 1.0, canV = 1.0, canL = 0.0; vec3 canN = nGeo, canA = vec3(0.0);
  if (cnp.x > 0.0) {
    vec2 ch = texture2D(forestMap, vec2(vUv.x, 1.0 - vUv.y)).rg; float cm = ch.x;
    if (cm > 0.2 && vW.y < 2100.0) {
      vec3 cs = sqrt(max(alb, 0.0));
      float cl = dot(cs, vec3(0.3, 0.59, 0.11)); canL = cl;
      float cf = smoothstep(0.3, 0.6, cm) * (1.0 - smoothstep(0.0, 0.11, cl - mix(0.35, 0.44, cm * cm)));   // forest, but no clearing / road in the photo
      canW = cf * (1.0 - smoothstep(1980.0, 2100.0, vW.y));
      // under the full-density trees: shaded forest floor instead of the canopy photo
      canF = canW * (1.0 - smoothstep(cnp.z * 0.55, cnp.z, dist)) * smoothstep(7.0, 16.0, ch.y * 63.75);   // (low, open growth: the photo's ground stays)
      alb = mix(alb, vec3(0.030, 0.027, 0.016) * (0.7 + 1.2 * cl), 0.85 * canF);
      canW *= smoothstep(2.0, 7.0, ch.y * 63.75) * smoothstep(cnp.z * 0.55, cnp.z, dist) * (1.0 - smoothstep(cnpM * 0.6, cnpM * 1.3, dist));   // further out the photo has the better texture (a flat canopy looks like a lawn)
    }
    if (canW > 0.004) {
      vec4 cn = textureLod(atmNoise, vW.xz / 5300.0, 0.0);         // r, g: warp (~660 / 330 m cells), b, a: species, tone (~165 / 83 m)
      const float KC = ${(1 / CROWN_TILE).toFixed(7)}, HC = ${CROWN_H.toFixed(1)};
      vec2 cp = vW.xz + (cn.rg - 0.5) * 110.0;                          // warped: the tile never lines up with itself
      float px = sqrt(length(cross(dWx, dWy)) / max(-dot(rd, nGeo), 0.12));      // pixel footprint (m)
      float lod = max(log2(px * KC * 512.0), 0.0), h = 0.62, dep = HC * 0.38;
      float sink = max(-dot(rd, nGeo) / nGeo.y, 0.14);                 // metres down through the crown layer per metre of ray
      vec2 run = rd.xz / sink;
      float mk = cnpM > 0.0 ? 1.0 - smoothstep(cnpM * 0.6, cnpM, dist) : 0.0;
      if (mk > 0.0) {
        float z0 = 0.0, h0 = 0.0, zs = HC / (dist < 800.0 ? 6.0 : 3.0), z = 0.0; h = 0.0;
        for (int i = 0; i < 7; i++) {
          h = crown((cp + run * z) * KC, lod).r;
          float g = h * HC - (HC - z);                                  // > 0: the ray is inside a crown
          if (g > 0.0) { z = mix(z0, z, h0 / (h0 + g)); break; }
          h0 = -g; z0 = z; z += zs;
        }
        z = min(z, HC);
        cp += run * (z * mk); dep = mix(dep, z, mk);
        h = mix(0.62, 1.0 - z / HC, mk);
      }
      vec2 sl = (crown(cp * KC, lod).gb * 2.0 - 1.0) * 3.0;
      canN = normalize(nGeo / nGeo.y + vec3(sl.x, 0.0, sl.y));
      // sun through the crowns: two steps towards it
      vec2 su = atmSun.xz / max(atmSun.y, 0.2);
      float s1 = crown((cp + su * 2.2) * KC, lod).r * HC - (HC - dep) - 2.2;
      float s2 = crown((cp + su * 5.0) * KC, lod).r * HC - (HC - dep) - 5.0;
      float shd = 1.0 - 0.75 * smoothstep(-0.6, 1.6, max(s1, s2)) * smoothstep(0.02, 0.15, atmSun.y);
      canS = clamp(h * 1.25 - 0.1, 0.0, 1.0); canV = shd;
      canA = leafAlbedo(alb, clamp((cn.b - 0.55) * 5.0 + 0.45 - (vW.y - 600.0) / 700.0, 0.0, 1.0)) * (0.8 + 0.4 * cn.a);
      canA *= mix(LEAF_IN, LEAF_OUT, canS) * mix(1.0, clamp(canL * 4.6, 0.5, 1.8), smoothstep(600.0, 1600.0, dist));   // far: the grain of the photo stands in for the relief
    }
  }
` : '';

// forest map: half the resolution of data/forest.bin, R = share of tree pixels, 0 inside burnt circles (damage.js), G = tree height x 4 m
const TWO = new Uint8Array(1024); for (let v = 0; v < 256; v++) for (let k = 0; k < 4; k++) TWO[4 * v + k] = 63.75 * ((v >> (2 * k) & 1) + (v >> (2 * k + 1) & 1));
function coverRows(F, D, o0, x0, x1, y) {   // texels 4 * x0 .. 4 * x1 of row y -> D
  const B = F.bits, a = 2 * y * (F.w >> 3), b = a + (F.w >> 3);
  for (let x = x0, o = o0; x < x1; x++, o += 4) { const p = 4 * B[a + x], q = 4 * B[b + x]; if (p | q) for (let k = 0; k < 4; k++) D[o + k] = TWO[p + k] + TWO[q + k]; else D[o] = D[o + 1] = D[o + 2] = D[o + 3] = 0; }
}
// cover C[o ..] of n texels from x0 of row y + their height -> RG pairs (no height data: 22 m, lower towards the tree line)
function withTop(C, RG, o, n, x0, y) {
  const w = F.w >> 1, T = F.top, W = ctx.world;
  for (let x = 0; x < n; x++) {
    let m = 0;
    if (T) m = T[y * w + x0 + x] & 127;
    else if (C[o + x]) m = 22 * (1 - 0.55 * Math.min(1, Math.max(0, (W.hts[((y + 0.5) * W.H / (F.h >> 1) | 0) * W.W + ((x0 + x + 0.5) * W.W / w | 0)] - 1450) / 450)));
    RG[2 * (o + x)] = C[o + x]; RG[2 * (o + x) + 1] = m * 4;
  }
}
let F = null, map = null;
export async function buildForestMap(uniform) {   // sliced (~50 ms in total)
  if (!CANOPY) return;
  F = await ctx.world.loadForest?.(); if (!F?.bits) return;
  const w = F.w >> 1, h = F.h >> 1, D = new Uint8Array(w * h), RG = new Uint8Array(2 * w * h);
  let t = performance.now();
  for (let y = 0; y < h; y++) {
    coverRows(F, D, y * w, 0, F.w >> 3, y); withTop(D, RG, y * w, w, 0, y);
    if (performance.now() - t > 5) { await new Promise(r => setTimeout(r, 0)); t = performance.now(); }
  }
  const tx = new THREE.DataTexture(RG, w, h, THREE.RGFormat, THREE.UnsignedByteType);
  tx.minFilter = THREE.LinearMipmapLinearFilter; tx.magFilter = THREE.LinearFilter; tx.generateMipmaps = true; tx.unpackAlignment = 1; tx.needsUpdate = true;
  ctx.renderer.initTexture(tx); tx.image.data = null;   // (40 MB: patches are rebuilt from the bits)
  map = tx; uniform.value = tx; canopyUniform.value.x = -1;   // (updateCanopy switches it on)
}
// per frame (trees.js): hand-over distances follow the tree density, burnt circles lose their canopy (restored on a reset)
let seenV = -1, epoch = 0, done = [];
export function updateCanopy(D0, level) {
  const u = canopyUniform.value; u.x = map ? (level === 'low' ? -1 : 1) : 0; u.z = Math.max(180, D0 * 0.75); u.w = u.z + Math.max(200, D0 * 0.8);
  canopyMarch.value = level === 'low' ? 0 : level === 'medium' ? 2100 : 2600;
  const Dm = ctx.damage;
  if (!map || !Dm?.areas || Dm.version === seenV) return;
  seenV = Dm.version;
  const now = Dm.areas.map(a => ({ x: a.x, z: a.z, r: a.r * 0.8, id: a.id })), had = new Set(done.map(a => a.id)), W = ctx.world, w = F.w >> 1, h = F.h >> 1, sx = w / W.WM, sz = h / W.DM;
  const todo = Dm.epoch !== epoch ? [...done, ...now] : now.filter(a => !had.has(a.id));
  epoch = Dm.epoch; done = now;
  for (const a of todo) {
    const x0 = Math.max(0, Math.floor((a.x - a.r - W.X0) * sx) >> 2), x1 = Math.min(w >> 2, (Math.ceil((a.x + a.r - W.X0) * sx) >> 2) + 1), y0 = Math.max(0, Math.floor((a.z - a.r - W.Z0) * sz)), y1 = Math.min(h, Math.ceil((a.z + a.r - W.Z0) * sz) + 1);
    if (x1 <= x0 || y1 <= y0) continue;
    const pw = 4 * (x1 - x0), P = new Uint8Array(pw * (y1 - y0));
    for (let y = y0; y < y1; y++) coverRows(F, P, (y - y0) * pw, x0, x1, y);
    for (const c of now) for (let y = y0; y < y1; y++) for (let x = 0; x < pw; x++) { const dx = (4 * x0 + x + 0.5) / sx + W.X0 - c.x, dz = (y + 0.5) / sz + W.Z0 - c.z; if (dx * dx + dz * dz < c.r * c.r) P[(y - y0) * pw + x] = 0; }
    const PG = new Uint8Array(2 * P.length); for (let y = y0; y < y1; y++) withTop(P, PG, (y - y0) * pw, pw, 4 * x0, y);
    const t = new THREE.DataTexture(PG, pw, y1 - y0, THREE.RGFormat, THREE.UnsignedByteType); t.unpackAlignment = 1;
    ctx.renderer.copyTextureToTexture(t, map, null, new THREE.Vector3(4 * x0, y0, 0));
  }
}
