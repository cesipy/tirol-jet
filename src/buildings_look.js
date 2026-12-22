// Facade + roof shading of the buildings and their cluster renderer (used by buildings.js; ?bld=0 = the older
// MeshStandardMaterial facades on the same geometry).
// Why an own material: ~80 % of the buildings' GPU time was the fragment shader (PBR loop over the sun + all pooled point
// lights, env map, fog, style tables) running on many small triangles. Everything that is constant or smooth over a
// facade - style table, sun x terrain shadow x cloud shadow, aerial perspective, weathering - is computed per vertex now;
// a pixel only does the window pattern, the photo of its roof and the cascaded shadow lookup. Light = the same
// formula as terrain / trees (atmAmbSky / atmAmbGround + atmSunCol x atmLight.y), so town and ground share one exposure.
// Windows are pulse trains filtered over the pixel footprint (bPulse): the pattern fades into its exact mean - no LOD
// distance, no shimmer, no change of tone. B_NEAR adds what is larger than a pixel only close by (reveals, frames, sills,
// panes, surrounds, shop fronts, tiles, planks); its weights reach 0 before the near / far cluster border.
import { ctx, THREE } from './ctx.js';
import * as SKY from './sky.js';
import { SHADOW_GLSL } from './shadows.js';
const ROOFS = !/[?&]roofs=0/.test(globalThis.location?.search || '');   // ?roofs=0: the photo at full strength close up

// ---- vertex layout (all attributes 4-byte aligned: Metal needs no converted copy)
//  position i16 x y z (0.05 m, mesh.scale) + pad · bN i8 normal xyz, code (part | 8 pitched | 16 street | 32 main street | 64 balcony wall)
//  bAttr i16 dm: along the wall, wall length, height above ground, height above the eave · bCol u8 linear rgb, seed
//  bSty u8: style (+ 64 brick), storey height dm, roof overhang dm, roof line above the eave dm
const VERT_IN = /* glsl */`
attribute vec4 bN, bAttr, bCol, bSty;
uniform float logDepthBufFC;
#ifdef B_SINK
uniform float uSinkR;
#endif
vec3 bWorld() {
  vec3 p = (modelMatrix * vec4(position, 1.0)).xyz;
#ifdef B_SINK   // small buildings sink into the ground towards the end of their range (no popping)
  float f = smoothstep(uSinkR * 0.75, uSinkR * 0.97, length(p.xz - uSinkC.xz));
  p.y -= f * (bAttr.z * 0.1 + 2.5);
#endif
  return p;
}
vec4 bClip(vec3 p) {
  vec4 q = projectionMatrix * viewMatrix * vec4(p, 1.0);
  if (projectionMatrix[2][3] == -1.0) q.z = ${ctx.revZ ? 'projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0)' : '(log2(max(1e-6, 1.0 + q.w)) * logDepthBufFC - 1.0) * q.w'};   // reversed depth (main.js) or log depth per vertex: the early depth test stays on
  return q;
}
`;
const DEPTH_VS = `#include <common>\nuniform vec3 uSinkC;\n${VERT_IN}\nvoid main() { gl_Position = bClip(bWorld()); }`;
const VARY = /* glsl */`
varying vec4 vP;    // along the wall (m), height above ground, height above the eave, direct sun (N.L x terrain x cloud shadow)
varying vec4 vW;    // world position, weathering noise
varying vec4 vFA;   // aerial perspective: added light, code
varying vec4 vFM;   // transmittance, share of the sky seen (street canyon)
varying vec4 vC;    // albedo, seed
varying vec4 vN;    // normal, wall length
varying vec4 vQ;    // window: column width, half width, sill, lintel (m)
varying vec4 vR;    // style (+ 64 brick), storey height, height under the roof line, depth of the eave's shadow on the wall (m)
`;
const VERT = /* glsl */`
#include <common>
uniform vec3 uSinkC;
${SKY.ATMOS_GLSL}
${VERT_IN}
${VARY}
// window grid of a facade family (style, seed 0..1, storey height, wall length) -> column width, half width, sill, lintel
vec4 bWindow(float st, float s, float fh, float L) {
  vec4 w = vec4(3.0 + 0.7 * s, 0.62, 0.9, 2.3);                                          // houses, farms
  if (st < 0.5) return vec4(L + 1.0, 0.0, 0.0, 0.0);
  if (st > 1.5 && st < 2.5) w = vec4(2.8 + 0.5 * fract(s * 7.0), 0.72, 0.85, 2.35);        // apartments
  else if (st > 2.5 && st < 3.5) w = vec4(5.5, 0.75, 2.2, fh - 1.0);                       // church
  else if (st > 4.5 && st < 5.5) return vec4(L + 1.0, 0.0, 0.0, 0.0);                      // tower
  else if (st > 5.5 && st < 6.5 || st > 9.5 && st < 10.5) w = vec4(2.9 + 0.5 * s, 0.6, 0.85, min(fh - 0.7, 2.9));   // old town, Gruenderzeit
  else if (st > 6.5 && st < 7.5) w = vec4(3.0, 1.2, 0.85, fh - 0.75);                      // commercial
  else if (st > 7.5 && st < 8.5) w = vec4(5.0, 1.9, fh - 1.6, fh - 0.5);                   // halls: a light strip
  else if (st > 10.5 && st < 11.5) w = vec4(3.0 + 0.9 * s, 0.62 + 0.25 * s, 0.9, fh - 0.6);   // post-war
  else if (st > 11.5 && st < 12.5) w = vec4(1.35, 0.64, 0.85 + 0.25 * step(0.5, s), fh - 0.38);   // office ribbons
  else if (st > 12.5) w = vec4(1.5, 0.72, 0.0, fh - 0.55);                                 // curtain wall
  L = max(L, 0.3);   // slivers < 5 cm are stored as length 0
  w.x = L / max(1.0, floor(L / w.x)); w.y = min(w.y, w.x * 0.48);
  return w;
}
void main() {
  vec3 p = bWorld(), n = normalize(bN.xyz), off = p - cameraPosition;
  gl_Position = bClip(p);
  // faces turned away from the camera are culled: skip the texture reads (margin: rounded normals at grazing angles). The varyings
  // stay valid: slivers whose winding flipped by the 5 cm rounding do get drawn (all zero = NaN pixels = white bloom stars)
  bool away = dot(off, n) > 0.03 * length(off) + 0.5;
  float code = floor(bN.w + 0.5), part = mod(code, 4.0), st = bSty.x, st6 = mod(st, 64.0), seed = bCol.w, fh = max(bSty.y * 0.1, 2.4);
  float hAG = bAttr.z * 0.1, eRel = bAttr.w * 0.1, ndl = max(dot(n, atmSun), 0.0);
  float under = bSty.w * 0.1 - eRel;
  vec3 A = atmApply(vec3(0.0), cameraPosition, off);
  vFA = vec4(A, code); vFM = vec4(atmApply(vec3(1.0), cameraPosition, off) - A, 1.0);
  if (part < 0.5) {   // multi-storey blocks: the lower floors see the houses opposite instead of the sky
    float eaveH = hAG - eRel;
    vFM.w = mix(1.0 - 0.5 * smoothstep(6.0, 16.0, eaveH), 1.0, clamp(hAG / max(eaveH * 0.8, 4.0), 0.0, 1.0));
  }
  vP = vec4(bAttr.x * 0.1, hAG, eRel, ndl > 0.0 && !away ? ndl * atmSunVis(p + vec3(0.0, 4.0, 0.0)) : 0.0);
  vec4 nz = away ? vec4(0.5) : textureLod(atmNoise, vec2(p.x + p.z, p.y * 2.0 + p.x - p.z) / 260.0 + seed, 0.0);
  vW = vec4(p, 0.6 * nz.b + 0.4 * nz.a);
  vC = bCol; vN = vec4(n, bAttr.y * 0.1);
  vQ = part < 0.5 ? bWindow(st6, seed, fh, vN.w) : vec4(1.0, 0.0, 0.0, 0.0);
  float ov = bSty.z * 0.1;
  vR = vec4(st, fh, under, ov > 0.0 && ndl > 0.0 ? ov * max(atmSun.y, 0.0) / max(ndl, 0.12) : 0.0);
}
`;
const FRAG = /* glsl */`
#include <common>
${SKY.ATMOS_GLSL}
${SHADOW_GLSL}
uniform float uNight, uTime, uPhotoRoof;
uniform vec4 uDmg[32]; uniform int uDmgN; uniform float uDmgNow;   // blast circles (x, z, r, t) from damage.js
uniform vec4 uPL[4]; uniform vec3 uPLc[4]; uniform int uPLn;        // active point lights (explosions, flares, afterburner)
${VARY}
float bHash(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float bNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bHash(i), bHash(i + vec3(1, 0, 0)), f.x), mix(bHash(i + vec3(0, 1, 0)), bHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(bHash(i + vec3(0, 0, 1)), bHash(i + vec3(1, 0, 1)), f.x), mix(bHash(i + vec3(0, 1, 1)), bHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// share of the pixel [x - w/2, x + w/2] covered by the pulses [a, b] + integer / by one band lo..hi
float bPulse(float x, float a, float b, float w) {
  w = max(w, 1e-3); vec2 q = vec2(x + 0.5 * w, x - 0.5 * w) - a, f = floor(q), r = f * (b - a) + min(q - f, b - a);
  return clamp((r.x - r.y) / w, 0.0, 1.0);
}
float bBand(float x, float lo, float hi, float w) { return clamp((min(x + 0.5 * w, hi) - max(x - 0.5 * w, lo)) / w, 0.0, 1.0); }
float bBox(vec2 p, vec2 lo, vec2 hi, vec2 w) { vec2 a = clamp((min(p + 0.5 * w, hi) - max(p - 0.5 * w, lo)) / w, 0.0, 1.0); return a.x * a.y; }
// x = damage 0..1 (1 at the impact, 0 beyond ~0.6 r), y = x while the blast is fresh (fires, ~1 min), z = power cut 0..1:
// out to ~1.15 r (ragged per building via sd) dark for good when the shock front (343 m/s) arrives, after a brief flicker
vec3 bDamage(vec3 w, float sd) {
  vec3 o = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= uDmgN) break;
    vec4 a = uDmg[i];
    float d = length(w.xz - a.xy), k = d / a.z, t = uDmgNow - a.w;
    float s = 1.0 - smoothstep(0.05, 0.6, k);
    o.x = max(o.x, s); o.y = max(o.y, s * (1.0 - smoothstep(40.0, 90.0, t)));
    float ta = d / 343.0 + 0.15 * sd;
    float fl = step(ta, t) * (t < ta + 0.5 ? step(0.5, fract(sin(t * 37.0 + sd * 91.0) * 43758.5)) * 0.6 + 0.4 : 1.0);
    o.z = max(o.z, (1.0 - smoothstep(1.08, 1.16, k + 0.22 * (sd - 0.5))) * fl);
  }
  return o;
}
#ifdef B_PHOTO   // roofs: the streamed orthophoto rings (photostream.js), finest first; a = coverage, fine = share from rings < 1 m/px
uniform vec3 psGain; uniform sampler2D psMask;
uniform sampler2D psTex0, psTex1, psTex2, psTex3; uniform vec4 psXf0, psXf1, psXf2, psXf3, psWin0, psWin1, psWin2, psWin3;
#define B_RING(T, XF, WIN, CH, FINE) if (rem > 0.002 && WIN.w > 0.0) { \
    vec2 uv = xz * XF.xy + XF.zw, q = uv - WIN.xy; \
    if (min(q.x, q.y) > 0.0 && max(q.x, q.y) < 1.0) { \
      vec2 gx = dx * XF.xy, gy = dy * XF.xy; \
      float lod = 0.5 * log2(max(max(dot(gx, gx), dot(gy, gy)), 1e-20)) + WIN.z; \
      float w = clamp((textureLod(psMask, uv, 0.0).CH - 0.5) * 2.0, 0.0, 1.0) * (1.0 - smoothstep(4.5, 5.5, lod)); \
      if (w > 0.0) { acc += textureGrad(T, uv, gx, gy).rgb * (w * rem); fine += FINE * w * rem; rem *= 1.0 - w; } } }
vec4 bPhoto(vec2 xz, vec2 dx, vec2 dy, out float fine) {
  vec3 acc = vec3(0.0); float rem = 1.0; fine = 0.0;
  B_RING(psTex3, psXf3, psWin3, a, 1.0)
  B_RING(psTex2, psXf2, psWin2, b, 1.0)
  B_RING(psTex1, psXf1, psWin1, g, 0.0)
  B_RING(psTex0, psXf0, psWin0, r, 0.0)
  return vec4(acc * psGain, 1.0 - rem);
}
#endif
// what a window pane mirrors: horizon -> zenith, below the horizon the street and the houses opposite
vec3 bSky(vec3 r) {
  float az = 0.5 + 0.5 * dot(r.xz, atmSun.xz) / max(length(r.xz) * length(atmSun.xz), 1e-4);
  vec3 hz = mix(atmHorAnti, atmHorSun, az * az);
  return r.y >= 0.0 ? mix(hz, atmZenith * 1.2, sqrt(r.y)) : mix(hz * 0.8, atmAmbGround * 1.2 + atmAmbSky * 0.25, smoothstep(0.0, -0.18, r.y));
}
const vec3 LUM = vec3(0.2126, 0.7152, 0.0722);
void main() {
  float code = floor(vFA.w + 0.5), balcW = step(63.5, code); code -= 64.0 * balcW;
  float sfl = floor(code / 16.0 + 0.01); code -= 16.0 * sfl;
  float part = mod(code, 4.0), pitched = step(7.5, code), seed = floor(vC.w * 255.0 + 0.5) / 255.0;   // (rounded: the hashes below must not see interpolation noise)
  float brick = step(63.5, vR.x), st = floor(vR.x - 64.0 * brick + 0.5), fh = vR.y;
  vec3 n = normalize(vN.xyz), dWx = dFdx(vW.xyz), dWy = dFdy(vW.xyz);
  vec2 dU = vec2(dFdx(vP.x), dFdy(vP.x)), dV = vec2(dFdx(vP.y), dFdy(vP.y));
  vec2 fw = max(vec2(abs(dU.x) + abs(dU.y), abs(dV.x) + abs(dV.y)), 0.004);   // pixel footprint on the wall (m)
  float fm = max(fw.x, fw.y);
  vec3 off = vW.xyz - cameraPosition, V = normalize(off);
  vec3 col = vC.rgb, emis = vec3(0.0);
  float hAG = vP.y, eRel = vP.z, sun = vP.w, ao = 1.0, spec = 0.0, day = 1.0 - uNight;   // spec: share of mirroring surface
  vec3 bDm = uDmgN > 0 ? bDamage(vW.xyz, seed) : vec3(0.0);
  float dmg = bDm.x, pwr = 1.0 - bDm.z;
  float flick = uDmgN > 0 ? 0.75 + 0.25 * sin(uDmgNow * 11.0 + vW.x * 0.7) * sin(uDmgNow * 6.3 + vW.z * 0.9) : 1.0;
  vec3 R = vec3(0.0, 1.0, 0.0); float glint = 0.0;
  if (part < 0.5) {
    // ================= wall =================
    float u = vP.x, L = floor(vN.w * 10.0 + 0.5) * 0.1, eaveH = hAG - eRel, cw = vQ.x, hw = vQ.y, y0 = vQ.z, y1 = vQ.w;
    bool house = st == 1.0 || st == 4.0, farm = st == 4.0, apt = st == 2.0, church = st == 3.0, tower = st == 5.0, oldT = st == 6.0;
    bool com = st == 7.0, hall = st == 8.0, alt = oldT || st == 10.0, pw = st == 11.0, office = st == 12.0, curtain = st == 13.0, glazed = st > 11.5;
    bool city = st > 9.5, street = sfl > 0.5, mainSt = sfl > 1.5;
    float cu = u / cw, ci = floor(cu), fi = floor(hAG / fh);
    float gf = 1.0 - smoothstep(-0.5 * fw.y, 0.5 * fw.y, hAG - fh);   // ground floor
    bool shop = ((oldT || com) && !city) || ((alt || pw) && (mainSt || (street && seed < 0.3))) || (office && street);
    if (shop && fi < 0.5) { hw = cw * 0.42; y0 = 0.35; y1 = min(fh - 0.6, 3.2); }
    // window pattern, filtered over the pixel
    float colS = 1.0;   // every column has its own width (stairs, bathrooms, living rooms); the mean stays
#ifdef B_NEAR
    float n1 = 1.0 - smoothstep(0.16, 0.42, fm), n2 = 1.0 - smoothstep(0.05, 0.14, fm);   // window-sized / frame-sized parts
    float cr = bHash(vec3(ci, seed * 71.0, 4.0));
    if (n1 > 0.0 && !glazed && !church && !hall && !shop) { colS = mix(1.0, 0.72 + 0.56 * cr, n1); hw = min(hw * colS, cw * 0.46); }
#endif
    float wx = bPulse(cu, 0.5 - hw / cw, 0.5 + hw / cw, fw.x / cw), wy = bPulse(hAG / fh, y0 / fh, y1 / fh, fw.y / fh);
    float ok = (st > 0.5 && !tower && L > 2.0 && hAG > 0.0) ? clamp((eaveH - 0.3 - (fi * fh + y1)) / max(fw.y, 0.05) + 0.5, 0.0, 1.0) : 0.0;
    if (hall) ok = step(-2.2, eRel) * step(eRel, 0.0) * step(4.0, L);
    float win = wx * wy * ok, pane = win;
    // shutters / wood panelling / balcony band: large enough to colour a house from far away
    if (brick > 0.5) col = mix(vec3(dot(col, LUM)), col, 0.85) * 1.75;   // fired brick: albedo ~0.12, the material table is darker
    vec3 wallC = col * (0.90 + 0.2 * vW.w);
    float wood = 0.0;
    if (house) {
      if (farm) wood = smoothstep(-0.5 * fw.y, 0.5 * fw.y, hAG - fh);
      if (seed < 0.45) wood = max(wood, smoothstep(-0.5 * fw.y, 0.5 * fw.y, eRel - 0.05));
      if (seed > 0.55 && !glazed) {
        float sh = (bPulse(cu, 0.5 - 1.95 * hw / cw, 0.5 + 1.95 * hw / cw, fw.x / cw) - wx) * wy * ok;
        vec3 sc = seed > 0.85 ? vec3(0.20, 0.045, 0.03) : seed > 0.7 ? vec3(0.045, 0.10, 0.05) : vec3(0.13, 0.065, 0.03);
        wallC = mix(wallC, sc, sh * (1.0 - wood));
      }
    }
    vec3 woodC = mix(vec3(0.085, 0.045, 0.024), vec3(0.20, 0.115, 0.06), fract(seed * 9.0)) * (0.8 + 0.4 * vW.w);
    vec3 frameC = curtain ? vec3(0.30, 0.31, 0.32) : glazed || com || church ? vec3(0.10, 0.105, 0.11) : house && fract(seed * 5.0) < 0.35 ? vec3(0.16, 0.08, 0.04) : vec3(0.62, 0.61, 0.58);
    vec3 glassC = curtain ? mix(vec3(0.05, 0.068, 0.076), vec3(0.075, 0.068, 0.058), step(0.6, seed)) : vec3(0.036, 0.038, 0.04);
    float frameS = curtain ? 0.16 : glazed ? 0.1 : church ? 0.1 : 0.2;   // mean share of the frame in the opening
    vec3 winC = mix(glassC, frameC, frameS); pane = win * (1.0 - frameS);
    float open = win, relief = 0.0, lit1 = 1.0, sunK = 1.0;
    float reveal = curtain ? 0.0 : church ? 0.35 : alt ? 0.22 : office ? 0.06 : 0.13;
#ifdef B_NEAR
    vec3 Tw = vec3(n.z, 0.0, -n.x);
    float py = hAG - fi * fh, px = (fract(cu) - 0.5) * cw;
    vec2 pg = vec2(px, py);
    float rnd = bHash(vec3(ci, fi, seed * 97.0)), wr = bHash(vec3(ci + 3.1, fi, seed * 31.0));
    if (n1 > 0.0) {
      // plaster: grain, rain streaks from the eaves and sills
      vec4 g1 = textureGrad(atmNoise, vec2(u / 9.0, hAG / 60.0), vec2(dU.x, dV.x) / vec2(9.0, 60.0), vec2(dU.y, dV.y) / vec2(9.0, 60.0));
      float g2 = textureGrad(atmNoise, vec2(u, hAG) / 3.1, vec2(dU.x, dV.x) / 3.1, vec2(dU.y, dV.y) / 3.1).a;
      float streak = smoothstep(0.5, 0.85, g1.b);
      wallC *= 1.0 + n1 * ((g2 - 0.5) * 0.12 - streak * (0.02 + 0.10 * (1.0 - smoothstep(0.0, 4.0, vR.z))));
      if (brick > 0.5) {
        float row = hAG / 0.077, bf = n2 * (1.0 - smoothstep(0.2, 0.55, fw.y / 0.077));
        wallC *= mix(1.0, 0.8 + 0.4 * bHash(vec3(floor(u / 0.26 + 0.5 * mod(floor(row), 2.0)), floor(row), 5.0)), bf);
        wallC *= 1.0 + 0.3 * n1 * (g1.g - 0.5);
      }
      if (hall) wallC *= 1.0 - 0.16 * n1 * (bPulse(u / 0.6, 0.0, 0.35, fw.x / 0.6) - 0.35);                    // trapezoidal sheet
      if (st < 0.5 && col.r > col.b * 1.5) wallC *= 1.0 - 0.45 * n1 * (bPulse(u / 0.19, 0.0, 0.14, fw.x / 0.19) - 0.14);   // sheds: boards
      woodC *= 1.0 - 0.5 * n1 * (bPulse(u / 0.22, 0.0, 0.14, fw.x / 0.22) - 0.14) + 0.35 * n1 * (bHash(vec3(floor(u / 0.22), seed, 1.0)) - 0.5);
      // a few blind fields, door-height windows behind the balconies / on some columns
      if (!glazed && !shop) {
        float gone = step(rnd, 0.06) * n1; win *= 1.0 - gone; 
        bool tall = (balcW > 0.5 && fi > 0.5) || (cr > 0.78 && fi > 0.5 && (apt || pw || house));
        if (tall) { y0 = 0.08; win = max(win, wx * bBand(py, y0, y1, fw.y) * ok * n1); }
      }
      open = win; pane = win * (1.0 - frameS);
      if (win > 0.0 || (n2 > 0.0 && ok > 0.0)) {
        float wdt = hw, frm = 0.0, inG = 1.0;
        if (church) { float ry = y1 - hw; float a = 1.0 - smoothstep(-0.5 * fm, 0.5 * fm, length(vec2(px, max(py - ry, 0.0))) - hw); win *= a; open = win; pane = win * 0.9; }
        // the glass sits \`reveal\` behind the wall: where the view ray misses it, jamb / sill / lintel show; the sun leaves the
        // shadow of the lintel and of one jamb on it
        float vn = max(dot(-V, n), 0.10), sl = max(dot(atmSun, n), 0.10);
        pg += vec2(dot(V, Tw), V.y) * (reveal / vn);
        inG = mix(1.0, bBox(pg, vec2(-hw, y0), vec2(hw, y1), fw), n1);
        vec2 ps = pg + vec2(dot(atmSun, Tw), atmSun.y) * (reveal / sl);
        float sunIn = mix(1.0, bBox(ps, vec2(-hw, y0), vec2(hw, y1), fw), n1);
        // frame + casement bars
        float fwd = glazed ? 0.04 : 0.08;
        frm = 1.0 - bBox(pg, vec2(-hw + fwd, y0 + fwd), vec2(hw - fwd, y1 - fwd), fw);
        if (!glazed && !church && !shop) frm = max(frm, bBand(pg.x, -0.045, 0.045, fw.x));
        if (alt && !shop) frm = max(frm, bBand(pg.y, y1 - 0.62, y1 - 0.55, fw.y));
        if (church) frm = max(frm, 0.6 * bPulse(pg.y / 0.8, 0.0, 0.08, fw.y / 0.8));
        // behind the pane: curtains, half-drawn blinds, dark rooms
        vec3 gl = glassC; float tY = (pg.y - y0) / max(y1 - y0, 0.1);
        if (!glazed && !shop) {
          if (wr > 0.62) gl = mix(gl, vec3(0.30, 0.285, 0.26), (0.35 + 0.35 * fract(wr * 9.0)) * step(0.25 + 0.5 * fract(wr * 23.0), abs(pg.x) / hw + 0.25));
          else if (wr > 0.36) gl = mix(gl, vec3(0.26, 0.255, 0.245), step(1.0 - 1.6 * (wr - 0.36) / 0.26, tY));
        } else if (shop && fi < 0.5) gl = vec3(0.05, 0.045, 0.04) + vec3(0.12, 0.09, 0.06) * wr;
        else gl *= 0.7 + 0.6 * wr;
        lit1 = (wr > 0.62 ? 0.8 : wr > 0.36 && tY > 1.0 - 1.6 * (wr - 0.36) / 0.26 ? 0.4 : 1.0) * (1.15 - 0.4 * clamp(tY, 0.0, 1.0));
        float k = n1;
        vec3 wc = mix(mix(gl, frameC, frm), col * 0.72, 1.0 - inG);
        winC = mix(winC, wc, k); pane = mix(pane, win * (1.0 - frm) * inG, k);
        sunK = mix(1.0, mix(1.0, sunIn, win), k);
        // panes are never quite parallel: each one mirrors its own piece of sky and sun
        relief = n1;
      }
      if (n2 > 0.0 && ok > 0.0 && !glazed && !hall) {   // stucco surround / painted border, sill with its shadow
        float sur = clamp(bBox(vec2(px, py), vec2(-hw - 0.14, y0 - 0.02), vec2(hw + 0.14, y1 + 0.14), fw) * ok - open, 0.0, 1.0) * n2;
        if (alt || (house && fract(seed * 3.0) < 0.5)) wallC = mix(wallC, min(col * 1.25 + 0.04, vec3(0.62)), sur * (1.0 - wood));
        float si = bBox(vec2(px, py), vec2(-hw - 0.12, y0 - 0.08), vec2(hw + 0.12, y0), fw) * ok * n2;
        float ss = bBox(vec2(px, py), vec2(-hw - 0.12, y0 - 0.26), vec2(hw + 0.12, y0 - 0.08), fw) * ok * n2;
        wallC = mix(wallC, vec3(0.34, 0.335, 0.32), si * 0.8); wallC *= 1.0 - 0.3 * ss;
      }
      // entrance door
      if ((house || apt || ((alt || pw) && street)) && !shop && L > 5.0 && fi < 0.5 && hAG > -0.4) {
        float dr = bHash(vec3(floor(L * 10.0 + 0.5), seed * 11.0, 3.0)), dc = step(abs(ci - floor(dr * L / cw)), 0.5) * step(dr, 0.7) * n1;
        float dw = bBox(vec2(px, py), vec2(-0.6, 0.0), vec2(0.6, alt ? 2.7 : 2.2), fw) * dc;
        win *= 1.0 - dw; pane *= 1.0 - dw; wallC = mix(wallC, mix(vec3(0.07, 0.04, 0.022), vec3(0.17, 0.10, 0.05), seed), dw);
      }
      if (shop && fi < 0.5) {   // piers, sign band, a few awnings
        wallC = mix(wallC, wallC * 0.6, n1 * 0.8);
        float sh = bHash(vec3(floor(ci * 0.5), 3.0, seed * 5.0)), fas = bBand(py, y1 + 0.08, y1 + 0.6, fw.y) * step(0.3, sh) * n1;
        vec3 sign = sh < 0.45 ? vec3(0.02, 0.06, 0.04) : sh < 0.6 ? vec3(0.17, 0.03, 0.025) : sh < 0.75 ? vec3(0.03, 0.04, 0.09) : sh < 0.9 ? vec3(0.05) : vec3(0.5);
        wallC = mix(wallC, sign, fas);
      }
    }
#endif
    // string courses / cornice / ground floor of town houses, metal coping of flat roofs, dark base course
    if (alt || church) {
      wallC *= 1.0 - (shop ? 0.30 : 0.16) * gf * (church ? 0.0 : 1.0);
      wallC = mix(wallC, min(wallC * 1.22 + 0.02, vec3(0.62)), bBand(eRel, -0.62, 0.05, fw.y) + (church ? 0.0 : bBand(hAG, fh - 0.05, fh + 0.3, fw.y)));
      wallC *= 1.0 - 0.3 * bBand(eRel, -0.86, -0.62, fw.y);
    } else if (shop) wallC *= 1.0 - 0.3 * gf;
    if (pitched < 0.5 && st > 0.5 && !church && !tower) wallC = mix(wallC, vec3(0.20, 0.205, 0.21) + 0.22 * fract(seed * 11.0), bBand(eRel, -0.28, 0.1, fw.y));
    if (office) wallC *= 1.0 - 0.16 * bPulse(u / (cw * 4.0), 0.0, 0.1, fw.x / (cw * 4.0));
    if (curtain) wallC = mix(wallC, vec3(0.10, 0.11, 0.12) + 0.16 * fract(seed * 13.0), 0.7);   // spandrel panels, mullions
    if (st > 0.5 && !glazed) wallC *= mix(vec3(1.0), vec3(0.62, 0.60, 0.57), 1.0 - smoothstep(-0.5 * fw.y, 0.5 * fw.y, hAG - (farm ? 0.9 : 0.35 + 0.4 * seed)));
    wallC = mix(wallC, woodC, wood);
    col = mix(wallC, winC, win);
    // balconies: one plank railing along the storey (Tyrol); near ones are geometry, here only what they hide
    if (balcW > 0.5) {
      float by = hAG / fh, up = clamp(step(fh - 0.2, hAG) * step(hAG, min(eaveH - 1.2, 3.0 * fh)), 0.0, 1.0) * step(0.6, min(u, L - u));
#ifdef B_NEAR
      float bs = bPulse(by, 0.72, 0.96, fw.y / fh) * step(hAG, min(eaveH - 1.2, 3.0 * fh) - fh) * step(0.6, min(u, L - u));   // shade under the slab
      col *= 1.0 - 0.45 * bs;
#else
      float bb = bPulse(by, 0.0, 0.95 / fh, fw.y / fh) * up;
      col = mix(col, vec3(0.075, 0.042, 0.022), bb); win *= 1.0 - bb; pane *= 1.0 - bb;
      col *= 1.0 - 0.35 * bPulse(by, 0.75, 1.0, fw.y / fh) * up;
#endif
    }
    if (dmg > 0.0 && win > 0.0) {   // blown-out windows, some burning
      float blown = step(bHash(vec3(ci + 7.3, fi + 1.7, seed * 41.0)), dmg * 1.25 - 0.1) * win;
      col = mix(col, vec3(0.006, 0.005, 0.004), blown); pane *= 1.0 - blown;
      emis += vec3(2.4, 0.8, 0.2) * blown * step(0.55, dmg) * step(bHash(vec3(ci, fi + 9.0, seed * 7.0)), 0.45) * bDm.y * flick * (1.0 + uNight);
    }
    spec = pane;
    R = reflect(V, n);
#ifdef B_NEAR
    if (relief > 0.0) R = normalize(R + (Tw * (wr - 0.5) + vec3(0.0, rnd - 0.5, 0.0)) * (curtain ? 0.10 : 0.05) * relief);
#endif
    // ---- light: contact shadow at the foot, corners, under the eaves; shadow of the roof overhang on sunlit walls
    ao = mix(0.55, 1.0, clamp((hAG + 0.8) / 3.4, 0.0, 1.0));
    ao *= 1.0 - 0.42 * pitched * (1.0 - smoothstep(0.0, 2.2, vR.z));
    if (vR.w > 0.0) sun *= clamp((vR.z - vR.w) / max(fw.y, 0.12) + 0.5, 0.0, 1.0);
    sun *= sunK;
    // ---- night: lit rooms (10-40 % per building, uneven floors, two window columns = one flat), shops, street glow
    if (uNight > 0.001) {
      float occ = mix(0.08, 0.36, fract(seed * 7.13 + 0.3)), lf = bHash(vec3(fi + 0.5, seed * 13.0, 2.0));
      float pF = occ * (0.35 + 1.3 * lf), pAvg = occ;
      if (glazed || com) { pF = lf > 0.86 ? 0.75 : 0.04 + 0.08 * occ; pAvg = 0.14; }
      if (church || hall) pF = pAvg = 0.12;
      float fc = glazed || com ? ci : floor(ci * 0.5);
      float lr = bHash(vec3(fc + 0.37, fi + 5.1, seed * 53.0)), th = bHash(vec3(fc, fi * 3.0, seed));
      float on = step(lr, pF), bright = 0.7 + 1.9 * th * th;
      vec3 lc = th < 0.55 ? vec3(1.0, 0.55, 0.23) : th < 0.82 ? vec3(1.0, 0.70, 0.42) : th < 0.95 ? vec3(0.75, 0.80, 0.95)
        : vec3(0.3, 0.45, 1.0) * (0.6 + 0.4 * sin(uTime * 9.0 + th * 50.0) * sin(uTime * 2.7 + fc));
      if (glazed || com) lc = vec3(0.82, 0.88, 1.0);
      if (shop && fi < 0.5) { on = step(lr, 0.8); bright = 2.2; lc = vec3(1.0, 0.78, 0.5); pAvg = 0.6; }
      float one = 1.0 - smoothstep(0.7, 2.2, fm);   // single windows as long as they cover about a pixel, then their mean
      emis += lc * mix(win * pAvg * 1.3, pane * lit1 * on * bright, one) * uNight * 1.35 * pwr;
      emis += vec3(1.0, 0.58, 0.27) * wallC * (mainSt ? 1.3 : street ? 0.75 : 0.25) * uNight * smoothstep(0.1, 0.9, uNight) * pwr * exp(-max(hAG + 0.5, 0.0) / 3.0);   // street lamps: strong on street fronts, hardly any in the gardens, only once it is dark
      if (church || tower) emis += vC.rgb * vec3(1.0, 0.8, 0.55) * uNight * pwr * (0.35 + 0.4 * brick) * (1.0 - smoothstep(0.0, 45.0, hAG) * 0.6);   // floodlit
    }
    if (tower && L > 5.0) {   // belfry openings, clock
      vec2 q = vec2(u - L * 0.5, eRel); float hwB = L * 0.22;
      float bel = bBox(q, vec2(-hwB, -4.6), vec2(hwB, -1.4), fw) * (1.0 - smoothstep(-0.5 * fm, 0.5 * fm, length(vec2(q.x, max(q.y + 1.4 + hwB, 0.0))) - hwB));
      col = mix(col, vec3(0.02), bel);
      float cd = length(q + vec2(0.0, 7.0)), face = 1.0 - smoothstep(1.2 - 0.5 * fm, 1.2 + 0.5 * fm, cd), ring = (1.0 - smoothstep(1.35 - 0.5 * fm, 1.35 + 0.5 * fm, cd)) - face;
      col = mix(mix(col, vec3(0.62, 0.61, 0.58), face), vec3(0.02), ring);
      emis += vec3(1.0, 0.85, 0.5) * uNight * pwr * 1.5 * face;
    }
  } else if (part < 1.5) {
    // ================= roof =================
    float slope = 1.0 - smoothstep(0.93, 0.99, n.y), pCov = 0.0, pFine = 0.0, Lc = dot(col, LUM);
    float chroma = (col.r - col.b) / max(col.r, 0.01);
    bool metal = pitched > 0.5 && chroma < 0.32 && seed < 0.4;   // standing-seam sheet; else clay (warm) / concrete tiles
#ifdef B_PHOTO
    if (uPhotoRoof > 0.0) {
      vec4 ph = bPhoto(vW.xz, dWx.xz, dWy.xz, pFine);
      if (ph.a > 0.0) {
        // the photo is a hazy midday picture with its own light on it: take its structure (dormers, solar panels, patches)
        // as contrast around the building's roofing colour, some of its hue, and stretch both a little
        vec3 pc = ${SKY.LOOK ? 'photoAlbedo(ph.rgb / ph.a) * 0.92' : 'ph.rgb / ph.a'}; float pl = dot(pc, LUM);   // (sky.js: the photo's haze off, same correction as the ground around the house)
        pc = max(mix(vec3(pl), pc, 1.05), 0.0);
        float k = clamp(pl / max(Lc, 0.03), 0.35, 2.4);
        // close up the photo is only a smear with shadows of its own on it: there the roofing leads and the photo just tints
        float cl = ${ROOFS ? '1.0 - smoothstep(0.12, 0.75, length(vec2(length(dWx), length(dWy))) * 0.7)' : '0.0'};
        k = mix(k, 1.0 + (slope > 0.5 ? 0.38 : 0.62) * (clamp(k, 0.55, 1.6) - 1.0), cl);
        vec3 a = col * mix(1.0, k, 0.8), b = mix(pc, col * k, 0.7 * cl) * 0.8;
        pCov = ph.a * uPhotoRoof;
        col = mix(col, min(mix(b, a, slope > 0.5 ? 0.5 : 0.25), vec3(0.52)), pCov);
      }
    }
#endif
    if (chroma > 0.4) col = mix(vec3(dot(col, LUM)), col, 0.82);   // weathered clay is browner than new tiles
    col *= 0.86 + 0.28 * vW.w;
    float fr = length(vec2(length(dWx), length(dWy))) * 0.7;   // footprint (m)
#ifdef B_NEAR
    float r1 = 1.0 - smoothstep(0.10, 0.30, fr);
    if (r1 > 0.0) {
      vec2 te = normalize(vec2(-n.z, n.x) + 1e-5);   // along the eave
      float ax = dot(vW.xz, te), sy = (hAG) / max(sqrt(1.0 - n.y * n.y), 0.05), fx = abs(dot(dWx.xz, te)) + abs(dot(dWy.xz, te));
      if (slope > 0.5) {
        float fy = max(length(dWx - vec3(te.x, 0.0, te.y) * dot(dWx.xz, te)), length(dWy - vec3(te.x, 0.0, te.y) * dot(dWy.xz, te)));
        if (metal) {
          col *= 1.0 - r1 * (0.42 * (bPulse(ax / 0.55, 0.0, 0.09, fx / 0.55) - 0.09) - 0.3 * (bPulse(ax / 0.55, 0.09, 0.17, fx / 0.55) - 0.08));
        } else {
          float rowT = sy / 0.36;
          col *= 1.0 - r1 * 0.36 * (bPulse(rowT, 0.0, 0.2, fy / 0.36) - 0.2);
          float cx = ax / 0.30, c1 = bPulse(cx, 0.0, 0.3, fx / 0.30);
          col *= 1.0 - r1 * 0.2 * (c1 - 0.3);
          float single = r1 * (1.0 - smoothstep(0.10, 0.2, fr));
          if (single > 0.0) col *= 1.0 + single * 0.24 * (bHash(vec3(floor(cx), floor(rowT), seed * 3.0)) - 0.5);
        }
        // moss and rain streaks down the slope
        vec2 sq = vec2(ax / 5.0, sy / 40.0);
        vec4 ns = textureGrad(atmNoise, sq, vec2(dot(dWx.xz, te) / 5.0, 0.0), vec2(dot(dWy.xz, te) / 5.0, 0.0));
        col *= 1.0 + r1 * 0.22 * (ns.b - 0.5);
        // roof windows, only where no sharp photo shows the real ones
        vec2 g = vec2(ax / 3.6, (sy - 1.5) / 3.4), sc = floor(g);
        float sr = bHash(vec3(sc, seed * 37.0 + 5.0));
        if (pCov * pFine < 0.5 && eRel > 0.6 && sr < 0.24) {
          vec2 sp = (fract(g) - 0.5) * vec2(3.6, 3.4), sw = vec2(fx, fy) + 0.02;
          float sg = bBox(sp, vec2(-0.45, -0.6), vec2(0.45, 0.6), sw) * r1, sf = clamp(bBox(sp, vec2(-0.55, -0.72), vec2(0.55, 0.72), sw) * r1 - sg, 0.0, 1.0);
          col = mix(mix(col, vec3(0.13), sf), vec3(0.02, 0.022, 0.026), sg); spec = sg;
          emis += vec3(1.0, 0.62, 0.3) * sg * uNight * pwr * 1.8 * step(sr, 0.07);
        }
      } else {   // gravel, membrane sheets
        float gv = textureGrad(atmNoise, vW.xz / 2.3, dWx.xz / 2.3, dWy.xz / 2.3).a;
        col *= 1.0 + r1 * 0.34 * (gv - 0.5);
        if (seed > 0.6) col *= 1.0 - r1 * 0.22 * (bPulse(vW.x / 2.1, 0.0, 0.05, (abs(dWx.x) + abs(dWy.x)) / 2.1) - 0.05);
      }
    }
#endif
    if (slope > 0.5) {
      col *= 1.0 - 0.28 * (1.0 - smoothstep(0.0, 0.3 + fr, abs(eRel + 0.15)));   // gutter line
      if (metal) spec = max(spec, 0.10);
    }
    if (atmWx.y > 0.001) {   // fresh snow above the snow line (weather.js), same colour as on the ground
      float cov = smoothstep(atmWx.x - 60.0, atmWx.x + 140.0, vW.y + (vW.w - 0.5) * 160.0) * smoothstep(0.45, 0.75, n.y) * atmWx.y;
      col = mix(col, vec3(0.78, 0.82, 0.88), cov * 0.92); spec *= 1.0 - cov;
    }
    if (dmg > 0.35) {   // missing tiles (battens showing), a few holes
      float hn = bNoise(vW.xyz * 0.45 + seed * 17.0), bare = step(1.0 - (dmg - 0.35) * 0.9, hn + 0.1), hole = step(1.0 - (dmg - 0.5) * 1.1, hn) * step(0.5, dmg);
      col = mix(col, vec3(0.2, 0.12, 0.06) * (0.6 + 0.4 * step(0.5, fract(hAG / 0.34))), bare);
      col = mix(col, vec3(0.006), hole);
      emis += vec3(2.2, 0.7, 0.16) * hole * bDm.y * flick * step(0.75, bHash(floor(vW.xyz * 0.25))) * (1.0 + uNight);
    }
    R = reflect(V, n);
  } else if (part < 2.5) {
    ao = 0.55;   // soffit
  } else {
    // ================= balconies, chimneys, rooftop units (style 1 = wooden railing with flower boxes) =================
    float r1 = 1.0 - smoothstep(0.08, 0.3, fm);
    if (st == 1.0 && n.y < 0.5) {
      col *= 1.0 - 0.5 * r1 * (bPulse(vP.x / 0.16, 0.0, 0.22, fw.x / 0.16) - 0.22);
      float fl = bBand(hAG, 0.72, 1.12, fw.y) * step(seed, 0.6) * step(0.3, bHash(vec3(floor(vP.x * 3.0), floor(hAG * 6.0), seed * 13.0)));
      vec3 fc = mix(vec3(0.045, 0.10, 0.025), seed < 0.4 ? vec3(0.42, 0.03, 0.025) : vec3(0.45, 0.09, 0.18), 0.55 * step(0.4, bHash(vec3(floor(vP.x * 7.0), floor(hAG * 9.0), 2.0))) + 0.1);
      col = mix(col, fc, fl * (n.y < 0.5 ? 1.0 : 0.0));
    }
  }
  if (dmg > 0.0) {   // soot
    float sn = bNoise(vW.xyz * vec3(0.35, 0.12, 0.35) + seed * 5.0), soot = clamp(dmg * 1.35 - 0.45 * sn, 0.0, 1.0) * 0.85;
    col = mix(col, col * vec3(0.1, 0.09, 0.085) + vec3(0.01, 0.009, 0.008), soot); spec *= 1.0 - soot;
  }
  // ---- light (terrain formula): sky + ground, light bounced off the sunlit ground onto walls, sun x cascaded shadows
  if (sun > 0.002) sun *= tjSunShadow(vW.xyz, n);
  vec3 sunL = atmSunCol * atmLight.y;
  vec3 E = mix(atmAmbGround, atmAmbSky, 0.5 + 0.5 * n.y) + atmHorSun * 0.12 * max(dot(n.xz, normalize(atmSun.xz + 1e-5)), 0.0);
  E += sunL * vec3(0.24, 0.215, 0.17) * (max(atmSun.y, 0.0) * (0.5 - 0.5 * n.y));
  E = E * (ao * vFM.w) + sunL * sun;
  if (uPLn > 0) for (int i = 0; i < 4; i++) {
    if (i >= uPLn) break;
    vec3 d = uPL[i].xyz - vW.xyz; float r = length(d), k = clamp(1.0 - pow(r / uPL[i].w, 4.0), 0.0, 1.0);
    E += uPLc[i] * (max(dot(d, n) / r, 0.0) * k * k / max(r * r, 1.0));
  }
  E += atmBlastLight(vW.xyz, vec3(0.0));
  vec3 c = col * E + emis;
  if (spec > 0.001) {   // glass / sheet metal: sky, and the sun itself
    float F = 0.05 + 0.95 * pow(1.0 - clamp(dot(-V, n), 0.0, 1.0), 5.0), s = max(dot(R, atmSun), 0.0);
    c += bSky(R) * (spec * (0.35 * F + 0.045) * 2.0 * mix(1.0, vFM.w, 0.7) * (0.25 + 0.75 * day));
    if (s > 0.97 && vP.w > 0.0) c += sunL * min(spec * sun / max(dot(n, atmSun), 0.2) * F * (pow(s, 700.0) * 90.0 + pow(s, 120.0) * 3.0), 6.0);
  }
  gl_FragColor = vec4(c * vFM.rgb + vFA.rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SINK_C = { value: new THREE.Vector3() };   // camera (the shadow twin has another cameraPosition)
export const PL = { uPL: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) }, uPLc: { value: Array.from({ length: 4 }, () => new THREE.Vector3()) }, uPLn: { value: 0 } };
export function lookMaterial(uniforms, { near = false, sink = false, photo = null } = {}) {
  const defines = { ATM_U: '' };
  if (near) defines.B_NEAR = ''; if (sink) defines.B_SINK = '';
  const U = { ...uniforms, ...PL, uSinkC: SINK_C };
  if (photo) { defines.B_PHOTO = ''; for (const k in photo) if (/^ps(Tex|Xf|Win)\d$|^psGain$|^psMask$/.test(k)) U[k] = photo[k]; }
  const m = new THREE.ShaderMaterial({ defines, uniforms: { ...SKY.ATM_UNIFORMS, ...U }, vertexShader: VERT, fragmentShader: FRAG, fog: false });
  m.shadowSide = THREE.BackSide;   // closed volumes: no acne on lit faces
  m.onBeforeCompile = function (sh) {
    Object.assign(sh.uniforms, SKY.ATM_UNIFORMS, U);   // shared objects (a clone - the depth twin of shadows.js - copied the values)
    if (this !== m && this.colorWrite === false) sh.vertexShader = DEPTH_VS;
  };
  const key = 'tirol-bld-look-1' + (near ? 'n' : '') + (sink ? 's' : '') + (photo ? 'p' : '');
  m.customProgramCacheKey = () => key;
  m.userData.atmWrapped = true;
  return m;
}
// three's point lights are not part of this material: the active ones (explosions, flares, afterburner) go in as uniforms
let plT = 0, plList = [];
const _p = new THREE.Vector3();
export function lookFrame(dt) {
  SINK_C.value.copy(ctx.camera.position);
  if ((plT -= dt) <= 0) { plT = 1; plList = []; ctx.scene.traverse(o => { if (o.isPointLight) plList.push(o); }); }
  let k = 0;
  for (const l of plList) {
    if (k > 3 || !(l.intensity > 0) || !l.visible) continue;
    l.getWorldPosition(_p);
    PL.uPL.value[k].set(_p.x, _p.y, _p.z, l.distance || 1e4);
    PL.uPLc.value[k++].set(l.color.r, l.color.g, l.color.b).multiplyScalar(l.intensity / Math.PI);
  }
  PL.uPLn.value = k;
}

// ---------------------------------------------------------------- cluster renderer
// A cell mesh keeps its triangles ordered by cluster (~300 m squares) and, inside one, by section: walls facing the four
// quadrants, roofs, soffits, furniture. Right before a mesh is drawn (each camera: main view, shadow cascades) the ranges that
// can be seen are collected: cluster box in the frustum, the LOD the cluster has at its distance, quadrants that face
// the camera (or away from the sun for the back-face shadow casters), soffits only from below. The first range goes through
// three.js as the draw range, the rest right after it with the same state (WEBGL_multi_draw).
export const SEC = { ROOF: 4, SOFFIT: 5, FURN: 6, N: 7 };
const _pl = new Float64Array(24), _pm = new THREE.Matrix4(), _box = new Float64Array(6);
function planes(cam) {
  const e = _pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
  for (let i = 0; i < 6; i++) { const r = i >> 1, s = i & 1 ? -1 : 1; for (let k = 0; k < 4; k++) _pl[4 * i + k] = e[4 * k + 3] + s * e[4 * k + r]; }
}
function inside(B, o, np) {
  for (let i = 0; i < np; i++) {
    const a = _pl[4 * i], b = _pl[4 * i + 1], c = _pl[4 * i + 2];
    if (a * (a > 0 ? B[o + 3] : B[o]) + b * (b > 0 ? B[o + 4] : B[o + 1]) + c * (c > 0 ? B[o + 5] : B[o + 2]) + _pl[4 * i + 3] < 0) return false;
  }
  return true;
}
let MD = null, starts = new Int32Array(4096), counts = new Int32Array(4096), nr = 0;
export const LOOK = { furnR: 700, on: true, stats: { ranges: 0, tris: 0 } };
const add = (s, n) => {
  if (!n) return;
  if (nr && starts[nr - 1] + counts[nr - 1] === s) { counts[nr - 1] += n; return; }
  if (nr === starts.length) { const a = new Int32Array(2 * nr), b = new Int32Array(2 * nr); a.set(starts); b.set(counts); starts = a; counts = b; }
  starts[nr] = s; counts[nr++] = n;
};
// mesh.userData.cl = { n, box: Float32Array(6 n) world, at: Int32Array(n * SEC.N + 1) index starts, lo, hi: distance range drawn }
function collect(mesh, cam) {
  const C = mesh.userData.cl, eye = ctx.camera.position, sh = ctx.shadows?.state, si = sh ? sh.cams.indexOf(cam) : -1, shadow = si >= 0;
  nr = 0;
  if (!shadow && !cam.isPerspectiveCamera || !mesh.frustumCulled) { add(0, 3); return; }   // (upload / warm-up draws)
  planes(cam);
  const B = C.box, A = C.at, last = shadow && si === sh.n - 1 && sh.n > 1;
  const lo2 = C.lo * C.lo, hi2 = C.hi * C.hi, fr2 = LOOK.furnR * LOOK.furnR, sun = SKY.SUN_DIR, near = mesh.userData.variant === 'near';
  for (let i = 0, o = 0; i < C.n; i++, o += 6) {
    const a = i * SEC.N; if (A[a] === A[a + SEC.N]) continue;
    const dx = (B[o] + B[o + 3]) * 0.5 - eye.x, dy = C.y[i] - eye.y, dz = (B[o + 2] + B[o + 5]) * 0.5 - eye.z, d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < lo2 || d2 >= hi2 || !inside(B, o, shadow ? 4 : 5)) continue;
    if (shadow) {
      for (let q = 0; q < 4; q++) if (!((q & 1 ? sun.x > 0 : sun.x < 0) && (q & 2 ? sun.z > 0 : sun.z < 0))) add(A[a + q], A[a + q + 1] - A[a + q]);
      if (sun.y < 0.75) add(A[a + 4], A[a + 5] - A[a + 4]);
      if (!last) add(A[a + 5], A[a + 6] - A[a + 5]);
    } else {
      for (let q = 0; q < 4; q++) if ((q & 1 ? cam.position.x > B[o] : cam.position.x < B[o + 3]) || (q & 2 ? cam.position.z > B[o + 2] : cam.position.z < B[o + 5])) add(A[a + q], A[a + q + 1] - A[a + q]);
      add(A[a + 4], A[a + 5] - A[a + 4]);
      if (cam.position.y < B[o + 4]) add(A[a + 5], A[a + 6] - A[a + 5]);
      if (near && d2 < fr2) add(A[a + 6], A[a + 7] - A[a + 6]);
    }
  }
}
function before(renderer, scene, camera, geometry) {
  collect(this, camera);
  if (nr) geometry.setDrawRange(starts[0], counts[0]); else geometry.setDrawRange(0, 0);
}
function after(renderer, scene, camera, geometry) {
  if (nr > 1) {
    const gl = renderer.getContext(), big = this.userData.big, type = big ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, sz = big ? 4 : 2;
    MD ??= gl.getExtension('WEBGL_multi_draw') || false;
    let t = 0; for (let i = 1; i < nr; i++) { t += counts[i]; starts[i] *= sz; }
    if (MD) MD.multiDrawElementsWEBGL(gl.TRIANGLES, counts, 1, type, starts, 1, nr - 1);
    else for (let i = 1; i < nr; i++) gl.drawElements(gl.TRIANGLES, counts[i], type, starts[i]);
    renderer.info.update(t, gl.TRIANGLES, 1);
  }
  geometry.setDrawRange(0, Infinity);
}
export function clusterMesh(mesh) { mesh.onBeforeRender = before; mesh.onAfterRender = after; return mesh; }
