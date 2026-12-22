// Graphics upgrade (optional module, auto-loaded by main.js):
//  · terrain ShaderMaterial: photo colour (+ async hi-res chunk photos), relighting from normals for the current time of day,
//    terrain sun-shadows, detail noise, snow/rock, alpenglow, Inn river water (sky reflection, ripples, sun glint)
//  · post-processing (postfx.js): AO, bloom, lens flare / sun glare (terrain + cloud occluded), colour grade + vignette,
//    exposure (preset x gentle auto), ACES, SMAA / FXAA; cascaded sun shadows (shadows.js)
//  · PMREM environment map from the sky (scene.environment), regenerated when the time of day changes
//  · time of day: key T cycles the presets in sky.js
// Debug URL params (for screenshots): ?cam=lat,lon,alt,hdg[,pitch]  ?tod=dusk|blue|midday|golden  ?hud=0  ?post=0
import { ctx, THREE, DEG } from './ctx.js';
import { PostPipeline } from './postfx.js';
import { SHADOW_GLSL, initShadows, updateShadows, renderShadows } from './shadows.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { ATMOS_GLSL, ATM_UNIFORMS, SUN_DIR, SUN_COLOR, makeSkyMaterial, cycleTimeOfDay, consumeEnvDirty, timeOfDay, noiseChan, HEIGHT_LO, wxSunFactor, cuCovAt, cuThr, cloudShadow, refreshAtmosphere, LOOK, CU2, cuMix } from './sky.js';
import { bakeSkyVis } from './skyvis.js';
import { CloudMap, CUMULUS_FS, CUMULUS_ACC_FS, cumulusTransmit, makeCloudNoise } from './clouds.js';
import { GN, GLAYERS, groundLayers, GROUND_PARS, GROUND_PRE, GROUND_MAIN } from './grounddetail.js';
import { CANOPY, CANOPY_VS, CANOPY_FS, LEAF_GLSL, canopyUniform, canopyMarch, buildForestMap } from './canopy.js';

const Q = new URLSearchParams(location.search);

// ------------------------------------------------------------------------------------------------ terrain material
const TERRAIN_VS = /* glsl */`
uniform sampler2D forestMap; uniform vec4 cnp;   // forest canopy (canopy.js)
uniform vec4 hiXf;   // chunk uv from the whole-map uv: (NCX, cx, NCY, NCY - 1 - cy) - no per-vertex uvHi attribute (memory)
varying vec2 vUv, vUvHi; varying vec3 vW, vN;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv; vUvHi = vec2(uv.x * hiXf.x - hiXf.y, uv.y * hiXf.z - hiXf.w); vN = normal;
  vec4 w = modelMatrix * vec4(position, 1.0);${CANOPY_VS}
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
// Natural surface detail (close range, gone by ~1.5 km): the photo colour (+ slope / elevation) is classified into
// rock/scree, grass/meadow, forest, snow and bare/built-up; each class gets matching fine structure as albedo + normal
// modulation from two procedural detail textures (detA/detB, see makeDetailTextures). All lookups use textureGrad with the
// screen derivatives of the world position (dWx, dWy), so they are valid inside the per-pixel class branches.
const RAYS_ON = new URLSearchParams(location.search).get('rays') !== '0';
const DETAIL_GLSL = /* glsl */`
  float sparkle = 0.0, gSnow = 0.0, gRock = 0.0, gGrass = 0.0;
  if (detQ > 0.5 && canC < 0.98) {   // medium and up: material layers (grounddetail.js), not under the forest canopy; low: the block below
${GROUND_MAIN}
  }
  float dfade = (1.0 - smoothstep(150.0, 1500.0, dist)) * detOn * (1.0 - detQ);
  if (dfade > 0.0) {
    vec3 s = sqrt(max(alb, 0.0));                                    // ~ perceptual (sRGB-ish) photo colour
    float mxc = max(s.r, max(s.g, s.b)), mnc = min(s.r, min(s.g, s.b));
    float sat = (mxc - mnc) / max(mxc, 1e-3), lum = dot(s, vec3(0.3, 0.59, 0.11));
    float grn = s.g - 0.5 * (s.r + s.b);
    float slope = 1.0 - nGeo.y;
    // large-scale variation of the detail strength (breaks any regularity)
    float vary = 0.65 + 0.7 * textureGrad(atmNoise, vW.xz / 397.0, dWx.xz / 397.0, dWy.xz / 397.0).g;
    float wSnow = smoothstep(0.64, 0.8, lum) * (1.0 - smoothstep(0.1, 0.22, sat)) * smoothstep(1300.0, 1800.0, vW.y);
    // dark pixels are forest even when barely green (shadowed canopy); otherwise greenness decides
    float wVeg = max(smoothstep(0.005, 0.045, grn), (1.0 - smoothstep(0.22, 0.34, lum)) * smoothstep(-0.025, 0.01, grn)) * (1.0 - wSnow);
    float wForest = wVeg * (1.0 - smoothstep(0.28, 0.4, lum));
    float wGrass = wVeg - wForest;
    float wRock = (1.0 - wVeg) * (1.0 - wSnow) * smoothstep(0.22, 0.38, lum)
                * max(smoothstep(0.22, 0.5, slope), smoothstep(1500.0, 1900.0, vW.y));
    float wBare = (1.0 - wVeg) * (1.0 - wSnow) * (1.0 - wRock);
    vec3 pert = vec3(0.0);
    float am = 0.0;                                                  // albedo modulation (multiplicative, around 0)
    if (wRock > 0.02) {
      // triplanar rock: zy / xz / xy projections weighted by the (vertex) normal^4; R = height, GB = slope
      vec3 an = nGeo * nGeo; an *= an; an /= an.x + an.y + an.z;
      const float K = 1.0 / 23.0;
      vec4 tx = detA(vW.zy * K, dWx.zy * K, dWy.zy * K);
      vec4 ty = detA(vW.xz * K + 0.37, dWx.xz * K, dWy.xz * K);
      vec4 tz = detA(vW.xy * K + 0.71, dWx.xy * K, dWy.xy * K);
      vec2 sx = tx.gb * 2.0 - 1.0, sy = ty.gb * 2.0 - 1.0, sz = tz.gb * 2.0 - 1.0;
      pert += wRock * 0.9 * (an.x * vec3(0.0, sx.y, sx.x) + an.y * vec3(sy.x, 0.0, sy.y) + an.z * vec3(sz.x, sz.y, 0.0));
      float h = tx.r * an.x + ty.r * an.y + tz.r * an.z;
      am += wRock * (h - 0.5) * 0.55;
      // scree / pebbles on the flatter parts of the rock class
      float pb = detA(vW.xz / 3.1, dWx.xz / 3.1, dWy.xz / 3.1).a;
      am += wRock * (1.0 - smoothstep(0.3, 0.7, slope)) * (pb - 0.35) * 0.35;
    }
    if (wForest > 0.02) {
      // sub-crown clumps (~2 m): darker gaps, domed clumps that catch the sun
      const float KF = 1.0 / 83.0;
      vec2 p = vW.xz * KF; vec2 gx = dWx.xz * KF, gy = dWy.xz * KF;
      float dome = detA(p, gx, gy).a;
      vec2 dn = detB(p, gx, gy).rg * 2.0 - 1.0;
      am += wForest * (dome - 0.45) * 0.7;
      pert += wForest * 0.55 * vec3(dn.x, 0.0, dn.y);
    }
    if (wGrass > 0.02) {
      // meadow: two rotated scales of fine noise + small tufts
      vec2 p1 = vW.xz / 17.0, p2 = mat2(0.8, 0.6, -0.6, 0.8) * vW.xz / 4.3;
      float g1 = detB(p1, dWx.xz / 17.0, dWy.xz / 17.0).b;
      vec2 g2x = mat2(0.8, 0.6, -0.6, 0.8) * dWx.xz / 4.3, g2y = mat2(0.8, 0.6, -0.6, 0.8) * dWy.xz / 4.3;
      vec4 t2 = detB(p2, g2x, g2y);
      am += wGrass * ((g1 - 0.5) * 0.22 + (t2.b - 0.5) * 0.16);
      pert += wGrass * 0.18 * vec3(t2.r * 2.0 - 1.0, 0.0, t2.g * 2.0 - 1.0);
    }
    if (wSnow > 0.02) {
      // wind crust + sparkle (view-dependent: two layers parallax-shifted by the view ray)
      vec4 c = detA(vW.xz / 31.0 + 0.5, dWx.xz / 31.0, dWy.xz / 31.0);
      pert += wSnow * 0.25 * vec3(c.g * 2.0 - 1.0, 0.0, c.b * 2.0 - 1.0);
      am += wSnow * (c.r - 0.5) * 0.08;
      const float KS = 1.0 / 61.0;
      float s1 = detB(vW.xz * KS, dWx.xz * KS, dWy.xz * KS).a;
      float s2 = detB((vW.xz + rd.xz * 1.7) * KS * 1.31 + 0.3, dWx.xz * KS * 1.31, dWy.xz * KS * 1.31).a;
      sparkle = wSnow * pow(s1 * s2, 10.0) * 6.0 * (1.0 - smoothstep(40.0, 450.0, dist));
    }
    if (wBare > 0.02) {
      // fields, gravel, built-up: fine grain
      float g = detB(vW.xz / 7.3 + 0.21, dWx.xz / 7.3, dWy.xz / 7.3).b;
      am += wBare * (g - 0.5) * 0.12;
    }
    // close to the ground the 30 cm photo is magnified into mush: the procedural fine structure carries the image there
    float nearK = 1.0 + 1.4 * (1.0 - smoothstep(30.0, 260.0, dist));
    alb *= max(1.0 + am * vary * dfade * nearK, 0.0);
    n = normalize(n + pert * vary * dfade * nearK);
    #ifdef DET_DEBUG
    alb = wRock * vec3(0.5, 0.5, 0.55) + wForest * vec3(0.0, 0.12, 0.0) + wGrass * vec3(0.3, 0.8, 0.1) + wSnow * vec3(1.0) + wBare * vec3(0.8, 0.35, 0.1);
    #endif
  }
  // mid-range rock structure (to ~8 km): on steep faces the photo is stretched down the wall and the 26 m mesh is smooth,
  // so bare rock gets bedding / gully relief at a ~200 m scale (the two side projections of detA, squeezed vertically:
  // its strata then lie roughly horizontal) as albedo + normal. Vegetation and snow (by photo colour) keep out.
  {
    float mSl = 1.0 - nGeo.y;
    float mf = smoothstep(0.3, 0.55, mSl) * (1.0 - smoothstep(5000.0, 9000.0, dist)) * detOn * (1.0 - detQ);
    if (mf > 0.0) {
      vec3 ms = sqrt(max(alb, 0.0));
      float ml = dot(ms, vec3(0.3, 0.59, 0.11)), mg = ms.g - 0.5 * (ms.r + ms.b);
      mf *= smoothstep(0.24, 0.4, ml) * (1.0 - smoothstep(0.0, 0.04, mg)) * (1.0 - smoothstep(0.7, 0.82, ml));
      if (mf > 0.01) {
        vec2 an = nGeo.xz * nGeo.xz; an /= max(an.x + an.y, 1e-4);
        const vec2 KM = vec2(1.0 / 210.0, 1.0 / 95.0);
        vec4 tx = detA(vW.zy * KM, dWx.zy * KM, dWy.zy * KM);
        vec4 tz = detA(vW.xy * KM + 0.43, dWx.xy * KM, dWy.xy * KM);
        vec2 sx = tx.gb * 2.0 - 1.0, sz = tz.gb * 2.0 - 1.0;
        alb *= 1.0 + (tx.r * an.x + tz.r * an.y - 0.5) * 0.55 * mf;
        n = normalize(n + mf * 0.75 * (an.x * vec3(0.0, sx.y, sx.x) + an.y * vec3(sz.x, sz.y, 0.0)));
      }
    }
  }
`;
// Terrain fragment shader. Extension points (filled by photostream.js through ctx.terrainExt.set()):
//   ext.pars   – uniforms / functions,  ext.normal – may replace the normal `n` (relief from streamed elevation),
//   ext.cover  – runs BEFORE the baked photos are sampled: adds streamed photo colour to `extAcc` (premultiplied) and multiplies
//                `extRem` (share still uncovered, starts at 1) by (1 - its weight); the baked base / hi-res photos are only
//                sampled while extRem > 0 (near the camera the finest ring usually covers everything: 2 texture reads saved),
//   ext.albedo – may replace the photo colour `alb` afterwards, ext.defines / ext.uniforms are merged in.
//   ext.pre    – runs before ext.cover: may move the photo sample position `pXZ` (world x/z, default vW.xz) and widen the
//                photo filter footprint by `pBlur` (≥ 1); every photo read (streamed rings + baked photos) follows them
//                (groundmask.js: photo colour under building footprints is taken from the ground next to them).
// Available to the extension code: vW, dist, rd, dWx / dWy (screen derivatives of vW), nGeo (vertex normal), n, alb;
// `skyOcc` (1) multiplies the ambient light (sky occlusion of the ground, set in pre / cover / albedo).
// Several modules can extend the shader: ctx.terrainExt.set(ext) (photostream.js) + ctx.terrainExt.add(name, ext); the
// parts are concatenated in insertion order.
function terrainFS(ext = {}) {
  return /* glsl */`
uniform sampler2D map, mapHi, waterMap, forestMap;
uniform float hiOn, uTime, detOn, cnpM; uniform vec4 cnp;   // forestMap / cnp: canopy.js
uniform vec3 hiGain;
uniform vec4 uCity;    // Munich ground tone: centre x, z, full-strength radius, fade-out radius (m)
uniform vec4 hiEdge;   // fade hi-res photo out towards edges whose neighbour has none: left, right, north, south
uniform vec4 uvK;      // whole-map uv per world metre (x, z) and the per-chunk photo factor (hiXf.x, hiXf.z)
varying vec2 vUv, vUvHi; varying vec3 vW, vN;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
${SHADOW_GLSL}
${CANOPY ? LEAF_GLSL : ''}
${GROUND_PARS}
${ext.pars || ''}
void main() {
  #include <logdepthbuf_fragment>
  vec3 off = vW - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  vec3 dWx = dFdx(vW), dWy = dFdy(vW);
  vec3 nGeo = normalize(vN), n = nGeo;
  ${CANOPY ? 'if (cnp.x < 0.5 || dist < cnp.z * 1.5 || dist > cnpM || texture2D(forestMap, vec2(vUv.x, 1.0 - vUv.y)).r < 0.97) {   // (closed canopy brings its own normal)' : '{'}
  ${ext.normal || ''}
  }
  vec3 extAcc = vec3(0.0); float extRem = 1.0;
  vec2 pXZ = vW.xz; float pBlur = 1.0;
  float skyOcc = 1.0;   // share of the sky the ground sees (extensions: groundmask.js building AO), scales the ambient light
  ${ext.pre || ''}
${GROUND_PRE}  ${ext.cover || ''}
  vec3 alb = vec3(0.0);
  vec2 uvDx = dFdx(vUv), uvDy = dFdy(vUv), hiDx = dFdx(vUvHi), hiDy = dFdy(vUvHi);   // (outside the non-uniform branch)
  if (extRem > 0.002) {
    vec2 pd = (pXZ - vW.xz) * uvK.xy, pUv = vUv + pd, pUvHi = vUvHi + pd * uvK.zw;
    alb = textureGrad(map, pUv, uvDx * pBlur, uvDy * pBlur).rgb;
    if (hiOn > 0.0) {
      vec3 hi = textureGrad(mapHi, pUvHi, hiDx * pBlur, hiDy * pBlur).rgb * hiGain;
      float f = hiOn;
      f = min(f, mix(1.0, smoothstep(0.0, 0.035, vUvHi.x), hiEdge.x));
      f = min(f, mix(1.0, smoothstep(0.0, 0.035, 1.0 - vUvHi.x), hiEdge.y));
      f = min(f, mix(1.0, smoothstep(0.0, 0.035, 1.0 - vUvHi.y), hiEdge.z));
      f = min(f, mix(1.0, smoothstep(0.0, 0.035, vUvHi.y), hiEdge.w));
      alb = mix(alb, hi, f);
    }
  }
  alb = alb * extRem + extAcc;
  ${ext.albedo || ''}
  // Munich: the (colour-harmonised) DOP shows streets, squares and flat concrete as near-white beige (~200 sRGB, brighter than
  // the grass and the facades): bright, weakly saturated ground is toned down towards asphalt / paving grey
  if (uCity.w > 0.0) {
    float cf = 1.0 - smoothstep(uCity.z, uCity.w, length(vW.xz - uCity.xy));
    if (cf > 0.0) {
      vec3 cs = sqrt(max(alb, 0.0));                                   // ~ perceptual photo colour
      float cmx = max(cs.r, max(cs.g, cs.b)), cl = dot(cs, vec3(0.3, 0.59, 0.11));
      float ck = cf * (1.0 - smoothstep(0.14, 0.3, (cmx - min(cs.r, min(cs.g, cs.b))) / max(cmx, 1e-3))) * smoothstep(0.55, 0.78, cl);
      alb = mix(alb, vec3(dot(alb, vec3(0.2126, 0.7152, 0.0722))), 0.4 * ck) * (1.0 - 0.35 * ck);
    }
  }
  // soft mid-scale variation (breaks up the blur of the coarse photo; weak where the streamed photo is sharp)
  float fade = (1.0 - smoothstep(250.0, 2600.0, dist)) * smoothstep(900.0, 1400.0, dist + 1400.0 * (1.0 - detQ));   // (near: the material layers do it)
  if (fade > 0.0) {
    float d1 = dot(textureGrad(atmNoise, vW.xz / 61.0, dWx.xz / 61.0, dWy.xz / 61.0), vec4(0.5, 0.25, 0.15, 0.1));
    alb *= 1.0 + (d1 - 0.5) * 0.14 * fade;
  }
${CANOPY_FS}
  float canC = ${CANOPY ? 'max(canW, smoothstep(0.5, 0.95, canF))' : '0.0'};   // covered by the forest canopy: no ground detail there
${DETAIL_GLSL}
  ${LOOK ? `// yards, car parks, gravel: overexposed in the photo, they came out as white as snow. Down in the valleys nothing is
  alb *= 1.0 - 0.32 * smoothstep(0.20, 0.52, dot(alb, vec3(0.2126, 0.7152, 0.0722))) * (1.0 - smoothstep(1250.0, 1650.0, vW.y));` : ''}
  // fresh snow (weather.js: atmWx.x = snow line, .y = amount): above a noisy snow line, on flat-ish ground; forest
  // (dark / green photo pixels) keeps most of its colour (snow under and on the trees only shows as a light dusting)
  if (atmWx.y > 0.001) {
    float sN = textureGrad(atmNoise, vW.xz / 2300.0, dWx.xz / 2300.0, dWy.xz / 2300.0).g;
    float sF = textureGrad(atmNoise, vW.xz / 173.0, dWx.xz / 173.0, dWy.xz / 173.0).b;
    float line = atmWx.x + (sN - 0.5) * 320.0 + (sF - 0.5) * 70.0;
    vec3 sp = sqrt(max(alb, 0.0));
    float sl = dot(sp, vec3(0.3, 0.59, 0.11)), sg = sp.g - 0.5 * (sp.r + sp.b);
    float forest = max(smoothstep(0.0, 0.04, sg), 1.0 - smoothstep(0.2, 0.3, sl)) * (1.0 - smoothstep(0.32, 0.45, sl));
    float flatS = smoothstep(0.5, 0.78, nGeo.y) * (0.75 + 0.25 * smoothstep(0.75, 0.95, n.y));
    float cover = smoothstep(line - 40.0, line + 140.0, vW.y) * flatS * mix(1.0, 0.3, forest) * atmWx.y;
    alb = mix(alb, vec3(0.78, 0.82, 0.88) * (0.93 + 0.14 * sF), cover);
  }
  ${LOOK ? 'alb = photoAlbedo(alb);' : ''}
  float l = dot(alb, vec3(0.2126, 0.7152, 0.0722));
  alb = max(mix(vec3(l), alb, 1.06), 0.0);
  // snow and bare rock high up: brighter, cleaner
  float high = smoothstep(1850.0, 2500.0, vW.y);
  ${LOOK ? `// alpine turf between the snow patches: straw brown, not lawn green
  alb = mix(alb, l * vec3(1.10, 0.99, 0.80), 0.6 * high * smoothstep(0.08, 0.35, (alb.g - alb.b) / (l + 0.01)));` : ''}
  // (material layers: only snow is brightened, bare rock keeps its grey)
  float hiG = mix(1.3, mix(0.72, 1.3, gSnow), detQ);
  alb = mix(alb, vec3(l) * vec3(1.0, 1.02, 1.05) * hiG, high * smoothstep(0.22, 0.5, l) * 0.75);
  // relight: the photo has midday light baked in -> scale by (ambient + direct sun) for the current time of day
  float ndl = dot(n, atmSun);
  float lam = clamp((ndl + atmLight.x) / (1.0 + atmLight.x), 0.0, 1.0);
  float sv = atmSunVis(vW + nGeo * 10.0);
  if (sv > 0.0 && ndl > -atmLight.x) sv *= tjSunShadow(vW, nGeo);   // x cascaded object shadows (shadows.js), only where the sun reaches
  // waterMap: R = smoothed terrain height (RIDGE_DEF), G = sky visibility of the landscape (skyvis.js: gullies, valley feet),
  // B = water mask (only without water.js)
  vec4 wv = texture2D(waterMap, vec2(vUv.x, 1.0 - vUv.y));
  ${LOOK ? `// the hidden part of the sky is replaced by light from the ground opposite (more of it between snow fields)
  vec3 amb = mix(atmAmbGround * (1.0 + 1.6 * smoothstep(1900.0, 2400.0, vW.y)), atmAmbSky, (0.5 + 0.5 * n.y) * wv.g);`
  : 'vec3 amb = mix(atmAmbGround, atmAmbSky, 0.5 + 0.5 * n.y);'}
  amb += atmHorSun * 0.12 * max(dot(n.xz, normalize(atmSun.xz + 1e-5)), 0.0);   // warm skylight from the sunset side
  amb *= skyOcc;
  vec3 E = amb + atmSunCol * (lam * atmLight.y * sv) + atmBlastLight(vW, n);   // + FAEB flash (blast.js)
  vec3 col = alb * E;
  ${CANOPY ? `if (canW > 0.0) {   // forest canopy (canopy.js): lit like the crowns of trees.js
    col = mix(col, canA * (leafLight(canN, canS, -rd, canV * sv) + atmBlastLight(vW, canN)), canW);
  }` : ''}
  col += atmSunCol * (sparkle * sv * step(0.0, ndl));
  // alpenglow: pink-orange on high faces turned to the low sun
  col += alb * atmAlpen * (atmLight.z * smoothstep(1500.0, 2400.0, vW.y) * sqrt(max(ndl, 0.0)) * sv);
  // water (Inn): sky reflection with fresnel, ripples, sun glint
  float wm = wv.b;
  if (wm > 0.01) {
    vec3 s = sqrt(alb);
    wm *= mix(0.6, 1.0, smoothstep(0.0, 0.04, s.b - s.r));
    vec2 rp = vW.xz;
    vec4 n1 = texture2D(atmNoise, rp / 53.0 + vec2(uTime * 0.011, uTime * 0.004));
    vec4 n2 = texture2D(atmNoise, rp / 12.0 - vec2(uTime * 0.019, -uTime * 0.013));
    vec2 g = (n1.gb - 0.5) * 0.8 + (n2.rg - 0.5) * 0.6;
    vec3 wn = normalize(vec3(g.x * 0.22, 1.0, g.y * 0.22));
    vec3 R = reflect(rd, wn); R.y = abs(R.y);
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(-rd, wn), 0.0), 5.0);
    float sm = max(dot(R, atmSun), 0.0);
    float spec = pow(sm, 900.0) * 140.0 + pow(sm, 90.0) * 2.5 + pow(sm, 12.0) * 0.12;
    vec3 wcol = alb * E * 0.5 + atmSky(R, 0.0) * fres + atmSunCol * spec * sv;
    col = mix(col, wcol, wm);
  }
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
}

// ---- procedural detail textures (tileable, 512², mipmapped, generated once at init; no external assets)
//  detA: R rock height (ridged fbm), GB rock slope (encoded normal xz), A clump dome (cellular, ~40 cells per tile)
//  detB: RG clump normal xz, B fine fbm (grass / grain), A white noise (snow sparkle)
const DET_N = GN;
function makeDetailTextures() {
  const N = DET_N, M = N - 1;
  let seed = 9173; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const lattice = f => { const g = new Float32Array(f * f); for (let k = 0; k < g.length; k++) g[k] = rnd(); return g; };
  // tileable value noise with fu x fv cells over the texture (lattice g has fu * fv entries)
  const vnoise2 = (g, fu, fv, x, y) => {
    const fx = x * fu / N, fy = y * fv / N, i = Math.floor(fx), j = Math.floor(fy);
    let a = fx - i, b = fy - j; a = a * a * a * (a * (a * 6 - 15) + 10); b = b * b * b * (b * (b * 6 - 15) + 10);
    const i0 = i % fu, j0 = j % fv, i1 = (i + 1) % fu, j1 = (j + 1) % fv;
    return (g[j0 * fu + i0] * (1 - a) + g[j0 * fu + i1] * a) * (1 - b) + (g[j1 * fu + i0] * (1 - a) + g[j1 * fu + i1] * a) * b;
  };
  const vnoise = (g, f, x, y) => vnoise2(g, f, f, x, y);
  const rockH = new Float32Array(N * N), fine = new Float32Array(N * N), dome = new Float32Array(N * N);
  const oct = [4, 8, 16, 32, 64, 128].map(f => [f, lattice(f)]), foct = [32, 64, 128, 256].map(f => [f, lattice(f)]);
  const strata = new Float32Array(8 * 64).map(rnd);   // 8 x 64 cells: stretched along x (bedding planes)
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let h = 0, amp = 1, sum = 0;
    for (const [f, g] of oct) { const v = 1 - Math.abs(2 * vnoise(g, f, x, y) - 1); h += v * v * amp; sum += amp; amp *= 0.55; }
    // a hint of bedding planes: noise stretched along x
    h = h / sum * 0.88 + 0.12 * vnoise2(strata, 8, 64, x, y);
    rockH[y * N + x] = h;
    let fsum = 0; amp = 1; let fs = 0;
    for (const [f, g] of foct) { fsum += vnoise(g, f, x, y) * amp; fs += amp; amp *= 0.6; }
    fine[y * N + x] = fsum / fs;
  }
  // cellular clumps: jittered point per cell, dome = sqrt(1 - (d / r)²)
  const C = 40, cs = N / C, pts = new Float32Array(C * C * 3);
  for (let k = 0; k < C * C; k++) { pts[3 * k] = (k % C + 0.15 + 0.7 * rnd()) * cs; pts[3 * k + 1] = (Math.floor(k / C) + 0.15 + 0.7 * rnd()) * cs; pts[3 * k + 2] = cs * (0.55 + 0.35 * rnd()); }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const ci = Math.floor(x / cs), cj = Math.floor(y / cs);
    let best = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = (ci + a + C) % C, jj = (cj + b + C) % C, k = jj * C + ii;
      let dx = pts[3 * k] - x, dy = pts[3 * k + 1] - y;
      dx -= Math.round(dx / N) * N; dy -= Math.round(dy / N) * N;
      const r = pts[3 * k + 2], q = 1 - (dx * dx + dy * dy) / (r * r);
      if (q > 0) best = Math.max(best, Math.sqrt(q));
    }
    dome[y * N + x] = best;
  }
  const A = new Uint8Array(N * N * 4), B = new Uint8Array(N * N * 4);
  const enc = v => Math.max(0, Math.min(255, Math.round(v * 255)));
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const k = y * N + x, xl = y * N + ((x + M) & M), xr = y * N + ((x + 1) & M), yu = ((y + M) & M) * N + x, yd = ((y + 1) & M) * N + x;
    // slopes -> tangent-plane normal offsets (scaled so that the steepest ~5 % of texels saturate)
    const rnx = -(rockH[xr] - rockH[xl]) * 9, rny = -(rockH[yd] - rockH[yu]) * 9;
    const dnx = -(dome[xr] - dome[xl]) * 3, dny = -(dome[yd] - dome[yu]) * 3;
    A[4 * k] = enc(rockH[k]); A[4 * k + 1] = enc(0.5 + 0.5 * Math.tanh(rnx)); A[4 * k + 2] = enc(0.5 + 0.5 * Math.tanh(rny)); A[4 * k + 3] = enc(dome[k]);
    B[4 * k] = enc(0.5 + 0.5 * Math.tanh(dnx)); B[4 * k + 1] = enc(0.5 + 0.5 * Math.tanh(dny)); B[4 * k + 2] = enc(fine[k]); B[4 * k + 3] = enc(rnd());
  }
  groundLayers([A, B]).then(d => {   // (layers 2.. come from a worker)
    const t = new THREE.DataArrayTexture(d, N, N, GLAYERS);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true; t.anisotropy = Math.min(8, ctx.quality?.anisotropy || 4); t.onUpdate = () => { t.image.data = null; }; t.needsUpdate = true;
    detTUniform.value = t; ctx.renderer.initTexture(t);
  });
}

const black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); black.needsUpdate = true;
const openSky = new THREE.DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1); openSky.needsUpdate = true;
const grey = new THREE.DataTexture(new Uint8Array([128, 128, 128, 128]), 1, 1); grey.needsUpdate = true;
const waterUniform = { value: openSky }, forestUniform = { value: black };
// until skyvis.js has baked the sky visibility (and with ?look=0 / ?skyvis=0): smoothed height + open sky everywhere
function heightAndSky({ W, H, data }) {
  const px = new Uint8Array(W * H * 2).fill(255); for (let k = 0; k < data.length; k++) px[2 * k] = data[k];
  const t = new THREE.DataTexture(px, W, H, THREE.RGFormat, THREE.UnsignedByteType);
  t.magFilter = t.minFilter = THREE.LinearFilter; t.unpackAlignment = 1; t.needsUpdate = true; return t;
}
const greyArr = new THREE.DataArrayTexture(new Uint8Array(4 * GLAYERS).fill(128), 1, 1, GLAYERS); greyArr.needsUpdate = true;
const GROUND_ON = Q.get('ground') !== '0', detTUniform = { value: greyArr }, detOnUniform = { value: Q.get('detail') === '0' ? 0 : 1 };
const terrainMats = new Map();   // "cx,cy" -> material
const cityUniform = { value: new THREE.Vector4() };   // set in init (uCity, Munich ground tone)
let terrainExt = {};
// cloud shadow in the terrain shader: no unit left for atmHeightTex, so the smoothed height rides in R of the water map's unit
const RIDGE_DEF = CU2 ? { ATM_HLO: 'waterMap' } : {};
// detQ as a define: 'low' compiles only the older two-map detail, medium and up only the material layers (one path each, no dead code)
const detQOf = () => (GROUND_ON && detOnUniform.value && ctx.quality?.level !== 'low' ? '1.0' : '0.0');
const terrainDefines = () => ({ ATM_U: '', ...RIDGE_DEF, detQ: detQOf(), ...(Q.has('detdebug') ? { DET_DEBUG: '' } : {}), ...(ctx.vdepthOn?.('ter') ? { TJ_VDEPTH: '' } : {}), ...(terrainExt.defines || {}) });
function makeTerrainMaterial(baseTex, cx = 0, cy = 0) {
  const w = ctx.world;
  return new THREE.ShaderMaterial({
    defines: terrainDefines(),
    uniforms: {
      ...ATM_UNIFORMS, map: { value: baseTex }, mapHi: { value: black }, waterMap: waterUniform, forestMap: forestUniform, cnp: canopyUniform, cnpM: canopyMarch,
      hiOn: { value: 0 }, hiXf: { value: new THREE.Vector4(w.NCX, cx, w.NCY, w.NCY - 1 - cy) }, uTime: timeUniform, hiGain: { value: new THREE.Vector3(1, 1, 1) }, hiEdge: { value: new THREE.Vector4() },
      uvK: { value: new THREE.Vector4(1 / w.WM, -1 / w.DM, w.NCX, w.NCY) },
      detT: detTUniform, detOn: detOnUniform, uCity: cityUniform, ...(terrainExt.uniforms || {}),
    },
    vertexShader: TERRAIN_VS, fragmentShader: terrainFS(terrainExt), fog: false,
  });
}
// photostream.js (or any module) extends the terrain shader: ctx.terrainExt.set({ pars, normal, pre, cover, albedo, defines,
// uniforms }); further modules add their own part with ctx.terrainExt.add(name, ext) (groundmask.js). Parts are concatenated
// in insertion order (uniform objects are shared by reference across all chunk materials; the materials recompile once).
const extParts = new Map([['main', {}]]);
function mergeExt() {
  const o = { pars: '', normal: '', pre: '', cover: '', albedo: '', uniforms: {}, defines: {} };
  for (const e of extParts.values()) {
    for (const k of ['pars', 'normal', 'pre', 'cover', 'albedo']) o[k] += e[k] || '';
    Object.assign(o.uniforms, e.uniforms || {}); Object.assign(o.defines, e.defines || {});
  }
  return o;
}
ctx.terrainExt = {
  set(ext) { extParts.set('main', ext || {}); this.apply(); },
  add(name, ext) { extParts.set(name, ext || {}); this.apply(); },
  apply() {
    terrainExt = mergeExt();
    for (const m of terrainMats.values()) {
      Object.assign(m.uniforms, terrainExt.uniforms || {});
      m.defines = terrainDefines();
      m.fragmentShader = terrainFS(terrainExt); m.needsUpdate = true;
    }
  },
  materials: terrainMats,
};
const timeUniform = { value: 0 };

// ---- water mask: pale grey-green-cyan pixels near the valley bottom, cleaned with a connected-component filter
function buildWaterMask() {
  const w = ctx.world, img = ctx.orthoImg, MW = Math.round(2048 * w.WM / 33190), MH = Math.round(MW * img.height / img.width);   // ~16 m/px whatever the map size
  const cv = document.createElement('canvas'); cv.width = MW; cv.height = MH;
  const c2 = cv.getContext('2d', { willReadFrequently: true }); c2.drawImage(img, 0, 0, MW, MH);
  const px = c2.getImageData(0, 0, MW, MH).data;
  // local minimum of the terrain (≈1 km window) on a 4x coarser grid
  const B = 4, CW = Math.ceil(w.W / B), CH = Math.ceil(w.H / B), cmin = new Float32Array(CW * CH).fill(1e9);
  for (let j = 0; j < w.H; j++) for (let i = 0; i < w.W; i++) { const k = ((j / B) | 0) * CW + ((i / B) | 0); cmin[k] = Math.min(cmin[k], w.hts[j * w.W + i]); }
  const lmin = new Float32Array(CW * CH), R = 4;
  for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) {
    let m = 1e9;
    for (let b = Math.max(0, j - R); b <= Math.min(CH - 1, j + R); b++) for (let a = Math.max(0, i - R); a <= Math.min(CW - 1, i + R); a++) m = Math.min(m, cmin[b * CW + a]);
    lmin[j * CW + i] = m;
  }
  const M = new Uint8Array(MW * MH);
  for (let y = 0; y < MH; y++) {
    const gj = Math.min(w.H - 1, ((y + 0.5) / MH * w.H) | 0);
    for (let x = 0; x < MW; x++) {
      const k = (y * MW + x) * 4, r = px[k], g = px[k + 1], b = px[k + 2];
      const gr = g - r, br = b - r, gb = g - b, L = (r + g + b) / 3;
      if (gr < 8 || gr > 32 || br < 6 || br > 28 || gb < -3 || gb > 13 || L < 85 || L > 225) continue;
      const gi = Math.min(w.W - 1, ((x + 0.5) / MW * w.W) | 0), h = w.hts[gj * w.W + gi];
      if (h > 700 || h > lmin[((gj / B) | 0) * CW + ((gi / B) | 0)] + 12) continue;
      M[y * MW + x] = 1;
    }
  }
  // drop small blobs (roofs, pools): keep components with ≥ 150 px
  const lab = new Int32Array(MW * MH), stack = new Int32Array(MW * MH), keep = new Uint8Array(MW * MH);
  let comp = 0;
  for (let s = 0; s < MW * MH; s++) {
    if (!M[s] || lab[s]) continue;
    comp++; let sp = 0, cnt = 0; stack[sp++] = s; lab[s] = comp;
    const list = [];
    while (sp) {
      const p = stack[--sp]; list.push(p); cnt++;
      const x = p % MW, y = (p / MW) | 0;
      if (x > 0 && M[p - 1] && !lab[p - 1]) { lab[p - 1] = comp; stack[sp++] = p - 1; }
      if (x < MW - 1 && M[p + 1] && !lab[p + 1]) { lab[p + 1] = comp; stack[sp++] = p + 1; }
      if (y > 0 && M[p - MW] && !lab[p - MW]) { lab[p - MW] = comp; stack[sp++] = p - MW; }
      if (y < MH - 1 && M[p + MW] && !lab[p + MW]) { lab[p + MW] = comp; stack[sp++] = p + MW; }
    }
    if (cnt >= 150) for (const p of list) keep[p] = 1;
  }
  // close 1-px gaps and soften: 3x3 max then 3x3 box
  const dil = new Uint8Array(MW * MH), out = new Uint8Array(MW * MH);
  for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
    const p = y * MW + x;
    dil[p] = keep[p] | keep[p - 1] | keep[p + 1] | keep[p - MW] | keep[p + MW];
  }
  for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
    let s = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) s += dil[(y + b) * MW + x + a];
    out[y * MW + x] = Math.round(s / 9 * 255);
  }
  const wmap = new Uint8Array(MW * MH * 4); for (let k = 0; k < out.length; k++) { wmap[4 * k + 1] = 255; wmap[4 * k + 2] = out[k]; }   // G = open sky, B = water
  const t = new THREE.DataTexture(wmap, MW, MH, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  waterUniform.value = t;
}

// ---- per-chunk photos, STREAMED (2026-12b): every terrain chunk (= one z12 tile) has its own photo in the mapHi sampler:
// the 2048² hi-res JPEG where one exists (window.HIRES, quality.hiresPhotos) else the 768² base tile data/img/t/TX_TY.jpg
// (~8.7 m/px). The whole-map `map` sampler only holds the coarse overview (256 px per tile) for the far terrain. Photos are
// fetched + decoded off the main thread (createImageBitmap) for chunks within TEX_R of the camera (or of the look-ahead
// point, world.stream), uploaded one per frame (a 2048² one holds dynamic resolution), faded in, and dropped again past
// TEX_R + TEX_HYST. Hi-res photos get a colour gain matched to the overview (same area).
const hiTextures = new Set();
const anisoOf = () => Math.min(ctx.quality?.anisotropy || 4, ctx.renderer.capabilities.getMaxAnisotropy());
const TEX_R = { low: 7000, medium: 12000, high: 18000, ultra: 26000 }, TEX_HYST = 6000, TEX_INFLIGHT = 3;
const photo = { list: [], inflight: 0, queue: [], loaded: 0, dropped: 0, bytes: 0 };
function chunkPhotoInit() {
  const w = ctx.world, hires = new Map((window.HIRES || []).map(h => [`${h.cx},${h.cy}`, h.img]));
  for (const m of w.chunks) {
    const { cx, cy } = m.userData, tx = w.bounds.tx0 + cx, ty = w.bounds.ty0 + cy;
    photo.list.push({ m, key: `${cx},${cy}`, tile: `data/img/t/${tx}_${ty}.jpg`, hires: hires.get(`${cx},${cy}`) || null, state: 0, tex: null, bmp: null, gen: 0 });
  }
}
const overviewMean = (cx, cy) => {   // mean linear colour of a chunk in the overview photo (ctx.orthoImg)
  const w = ctx.world, oimg = ctx.orthoImg, S = 24, c = document.createElement('canvas'); c.width = c.height = S;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(oimg, cx * w.CHUNK / w.W * oimg.width, cy * w.CHUNK / w.H * oimg.height, w.CHUNK / w.W * oimg.width, w.CHUNK / w.H * oimg.height, 0, 0, S, S);
  return meanOf(x, S);
};
function meanOf(x, S) {
  const d = x.getImageData(0, 0, S, S).data, m = [0, 0, 0];
  for (let k = 0; k < d.length; k += 4) for (let c3 = 0; c3 < 3; c3++) m[c3] += Math.pow(d[k + c3] / 255, 2.2);
  return m.map(v => v / (S * S));
}
async function loadChunkPhoto(it, gen) {
  const useHi = it.hires && ctx.quality?.hiresPhotos !== false;
  const r = await fetch(useHi ? it.hires : it.tile);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const blob = await r.blob();
  const bmp = await createImageBitmap(blob, { imageOrientation: 'flipY' });   // ImageBitmaps ignore texture.flipY
  if (gen !== it.gen) { bmp.close(); return; }
  let gain = [1, 1, 1];
  if (useHi) {   // colour-match the hi-res photo to the base photo of the same area
    const S = 24, c = document.createElement('canvas'); c.width = c.height = S;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, S, S);
    const mh = meanOf(x, S), mo = overviewMean(it.m.userData.cx, it.m.userData.cy);
    gain = mo.map((v, i) => Math.max(0.8, Math.min(1.25, v / Math.max(mh[i], 1e-4))));
  }
  photo.bytes += blob.size;
  photo.queue.push({ it, bmp, gain, gen, hi: useHi });
}
function dropChunkPhoto(it) {
  it.gen++;
  const mat = terrainMats.get(it.key);
  if (mat) { mat.uniforms.hiOn.value = 0; mat.uniforms.mapHi.value = black; }
  if (it.tex) { it.tex.dispose(); hiTextures.delete(it.tex); it.tex = null; }
  if (it.bmp) { it.bmp.close(); it.bmp = null; }
  it.state = 0; photo.dropped++;
}
let photoScanT = 0;
function pumpChunkPhotos(dt) {
  const w = ctx.world, lvl = ctx.quality?.level || 'medium', R = TEX_R[ctx.quality?.name] || TEX_R[lvl] || TEX_R.medium;
  if ((photoScanT -= dt) <= 0) {
    photoScanT = 0.2;
    const ahead = w.stream?.ahead, cand = [];
    for (const it of photo.list) {
      const u = it.m.userData, b = u.box;
      let d = u.d ?? 0;
      if (ahead) { const dx = Math.max(b.x0 - ahead.x, 0, ahead.x - b.x1), dz = Math.max(b.z0 - ahead.z, 0, ahead.z - b.z1); d = Math.min(d, Math.hypot(dx, dz)); }
      if (it.state === 0 && d < R) cand.push([d, it]);
      else if (it.state === 3 && d > R + TEX_HYST) dropChunkPhoto(it);
    }
    cand.sort((a, b) => a[0] - b[0]);
    for (const [, it] of cand) {
      if (photo.inflight >= TEX_INFLIGHT) break;
      it.state = 1; photo.inflight++;
      const gen = ++it.gen;
      loadChunkPhoto(it, gen).catch(e => { console.warn('chunk photo', it.key, e); if (gen === it.gen) it.state = 4; })
        .finally(() => { photo.inflight--; });
    }
  }
  const q = photo.queue.shift();   // one upload per frame
  if (q) {
    const { it, bmp, gain, gen, hi } = q, mat = terrainMats.get(it.key);
    if (gen !== it.gen || !mat) bmp.close();
    else {
      const tex = new THREE.Texture(bmp);
      tex.flipY = false; tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = anisoOf();
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true;
      tex.needsUpdate = true;
      if (hi) ctx.perf?.holdDynRes?.(1);   // 2048² upload + mip generation: don't let dynamic resolution react to this frame
      ctx.renderer.initTexture(tex);
      bmp.close(); tex.image = null;   // uploaded: no CPU copy (a quality change reloads the photos instead of re-uploading)
      hiTextures.add(tex); it.tex = tex; it.state = 3; photo.loaded++;
      mat.uniforms.mapHi.value = tex; mat.uniforms.hiGain.value.fromArray(gain); mat.uniforms.hiEdge.value.set(0, 0, 0, 0);
      if (!fading.includes(mat)) fading.push(mat);
    }
  }
  for (let i = fading.length - 1; i >= 0; i--) {
    const u = fading[i].uniforms.hiOn; u.value = Math.min(1, u.value + dt * 1.5);
    if (u.value >= 1 || fading[i].uniforms.mapHi.value === black) fading.splice(i, 1);
  }
}
const fading = [];


// ------------------------------------------------------------------------------------------------ overcast layer
// Overcast weather only (Schneefall / Gewitter: atmWx.w = sheet amount > 0; the pass is disabled otherwise and the fair-weather
// cumulus field below draws the clouds). 2.5D cloud layer: one ray/plane intersection per pixel (no ray march -> no step artefacts), composited after the opaque
// scene with the (logarithmic) depth buffer, so mountains in front hide clouds and clouds below the plane hide the ground.
// Density = domain-warped fbm (2 taps x 4 octaves) + build-up over the mountains, soft coverage threshold.
// Fake volume: optical depth towards the sun from 3 offset samples (self-shadowing, dark bellies), dual-lobe
// Henyey-Greenstein phase with thin-edge silver lining, warm side light from the low sun, aerial perspective + horizon fade.
const CLOUD_FS = /* glsl */`
uniform sampler2D tDepth;
uniform mat4 uProjInv, uCamWorld;
uniform vec3 uCamPos;
#include <tj_depth>
uniform float uTime, uPix;
uniform vec2 uUV, uUVMax;   // valid part of the scene depth (dynamic resolution, postfx.js)
varying vec2 vUv;
${ATMOS_GLSL}
float cLod;
float cField(vec2 xz) {
  vec4 w4 = vec4(0.5, 0.25, 0.15, 0.10);
  vec2 q = xz / 16000.0 + vec2(uTime * 0.0008, uTime * 0.0003);
  q += (textureLod(atmNoise, q * 0.5 + vec2(0.13, 0.71), max(cLod - 1.0, 0.0)).rg - 0.5) * 0.07;   // gentle domain warp
  float n = dot(textureLod(atmNoise, q, cLod), w4) * 0.6 + dot(textureLod(atmNoise, q * 4.1 + vec2(0.37, 0.71), cLod + 2.0), w4) * 0.4;
  float hT = texture2D(atmHeightTex, xz * atmShadowXf.xy + atmShadowXf.zw).r * 3000.0 + 400.0;
  float c = (n - 0.5) / 0.1 - mix(1.5, -1.5, atmCloud.x) + 0.8 * smoothstep(1300.0, 2400.0, hT);
  return smoothstep(0.0, 1.8, c);
}
void main() {
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(v.xyz / v.w);
  vec3 rd = normalize(mat3(uCamWorld) * vd), ro = uCamPos;
  float dz = tjW(texture2D(tDepth, min(vUv * uUV, uUVMax)).x);
  float sceneDist = dz > 9e5 ? 1e9 : dz / max(-vd.z, 1e-4);
  float H = atmCloud.y + atmCloud.z * 0.3;
  float t = abs(rd.y) < 1e-4 ? -1.0 : (H - ro.y) / rd.y;
  if (t <= 0.0 || t > sceneDist || t > 110000.0 || atmCloud.x <= 0.0 || atmWx.w <= 0.001) { gl_FragColor = vec4(0.0); return; }
  vec3 p = ro + rd * t;
  // texture LOD from the pixel footprint on the (possibly grazing) plane; 62.5 m = one noise texel at the base scale
  cLod = max(0.0, log2(t * uPix / max(sqrt(abs(rd.y)), 0.08) / 62.5));
  float d = cField(p.xz);
  if (d < 0.004) { gl_FragColor = vec4(0.0); return; }
  float lod0 = cLod; cLod = lod0 + 0.7;
  vec2 sd = atmSun.xz / max(length(atmSun.xz), 1e-4);
  float sh = cField(p.xz + sd * 500.0) * 0.45 + cField(p.xz + sd * 1300.0) * 0.35 + cField(p.xz + sd * 2800.0) * 0.2;
  float below = step(ro.y, H);
  float mu = dot(rd, atmSun), edge = 1.0 - d;
  float sunUp = smoothstep(-0.06, 0.02, atmSun.y);
  float high = smoothstep(0.1, 0.6, atmSun.y);                       // sun high: light comes through the cloud from above
  float Tl = exp(-(sh * 1.6 + d * mix(0.6, 2.2, high * below)));
  float ph = mix(atmHG(mu, 0.6), atmHG(mu, -0.25), 0.5) * 12.566;   // isotropic = 1
  vec3 amb = mix(atmAmbGround * 1.2 + atmAmbSky * 0.35, atmAmbSky * 1.05 + atmZenith * 0.6, mix(edge * 0.35, 1.0, 1.0 - below));
  amb *= 1.0 - atmCloud.w * 0.5 * d * below;
  float lowSun = 1.0 - smoothstep(0.05, 0.45, atmSun.y);
  vec3 sun = atmSunCol * sunUp * atmSunVis(p);
  vec3 col = amb + sun * (Tl * ph * (0.3 + 0.7 * edge) * 0.55 + lowSun * Tl * 0.3 * pow(atmAz(rd), 3.0) * (0.4 + 0.6 * edge));
  col = atmApply(col, ro, rd * t);
  float a = smoothstep(0.0, 0.55, d) * 0.96 * (1.0 - smoothstep(45000.0, 110000.0, t)) * smoothstep(0.0, 0.03, abs(rd.y)) * atmWx.w;
  gl_FragColor = vec4(col * a, a);
}`;
const COMP_FS = /* glsl */`
uniform sampler2D tScene, tCloud; uniform vec2 uTexel, uUV, uUVMax, uCUV, uCUVMax; varying vec2 vUv;
vec4 C(vec2 o) { return texture2D(tCloud, min(vUv * uCUV + uTexel * o, uCUVMax)); }
void main() {
  // 5-tap tent filter of the low-res cloud buffer: upsamples and removes the march jitter noise
  vec4 c = C(vec2(0.0)) * 0.28;
  c += C(vec2(1.1, 0.4)) * 0.18 + C(vec2(-0.4, 1.1)) * 0.18;
  c += C(vec2(-1.1, -0.4)) * 0.18 + C(vec2(0.4, -1.1)) * 0.18;
  vec4 s = texture2D(tScene, min(vUv * uUV, uUVMax));
  gl_FragColor = vec4(s.rgb * (1.0 - c.a) + c.rgb, 1.0);
}`;
const QUAD_VS = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

class CloudPass extends Pass {
  constructor() {
    super();
    this.scale = 0.5;
    this.rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.mat = new THREE.ShaderMaterial({
      defines: { ATM_U: '' }, vertexShader: QUAD_VS, fragmentShader: CLOUD_FS, depthTest: false, depthWrite: false,
      uniforms: { ...ATM_UNIFORMS, tDepth: { value: null }, uProjInv: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() }, uLogF: { value: 1 }, uTime: timeUniform, uPix: { value: 0.002 }, uUV: { value: new THREE.Vector2(1, 1) }, uUVMax: { value: new THREE.Vector2(1, 1) } },
    });
    this.comp = new THREE.ShaderMaterial({ vertexShader: QUAD_VS, fragmentShader: COMP_FS, depthTest: false, depthWrite: false,
      uniforms: { tScene: { value: null }, tCloud: { value: this.rt.texture }, uTexel: { value: new THREE.Vector2() }, uUV: this.mat.uniforms.uUV, uUVMax: this.mat.uniforms.uUVMax,
        uCUV: { value: new THREE.Vector2(1, 1) }, uCUVMax: { value: new THREE.Vector2(1, 1) } } });
    this.q1 = new FullScreenQuad(this.mat); this.q2 = new FullScreenQuad(this.comp);
    this.w = 1; this.h = 1; this.view = 1; this.ch = 1;
  }
  setSize(w, h) {
    this.w = w; this.h = h;
    const cw = Math.max(1, Math.round(w * this.scale)), ch = Math.max(1, Math.round(h * this.scale));
    this.rt.setSize(cw, ch); this.comp.uniforms.uTexel.value.set(1 / cw, 1 / ch);
    this.setView(null, null, this.view);
  }
  // dynamic resolution (postfx.js): scene uv extent; the cloud buffer uses the same fraction of its own size (viewport only)
  setView(uv, uvMax, s) {
    const U = this.comp.uniforms;
    if (uv) { U.uUV.value.copy(uv); U.uUVMax.value.copy(uvMax); }
    this.view = s;
    const cw = this.rt.width, ch = this.rt.height, vw = Math.max(1, Math.round(cw * s)), vh = Math.max(1, Math.round(ch * s));
    this.rt.viewport.set(0, 0, vw, vh); this.ch = vh;
    U.uCUV.value.set(vw / cw, vh / ch); U.uCUVMax.value.set((vw - 0.5) / cw, (vh - 0.5) / ch);
  }
  setScale(s) { if (s !== this.scale) { this.scale = s; this.setSize(this.w, this.h); } }
  render(renderer, writeBuffer, readBuffer) {
    const cam = ctx.camera, U = this.mat.uniforms;
    U.tDepth.value = readBuffer.depthTexture;
    U.uProjInv.value.copy(cam.projectionMatrixInverse); U.uCamWorld.value.copy(cam.matrixWorld);
    U.uCamPos.value.copy(cam.position); U.uLogF.value = ctx.depthK(cam);
    U.uPix.value = 2 * Math.tan(cam.fov * Math.PI / 360) / Math.max(1, this.ch);
    renderer.setRenderTarget(this.rt); this.q1.render(renderer);
    this.comp.uniforms.tScene.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer); this.q2.render(renderer);
  }
}

// CPU twin of the cumulus density (no detail) – transmittance along a ray, for sun-glare occlusion
function heightLoAt(x, z) {
  const w = ctx.world, H = HEIGHT_LO; if (!H.data) return 0;
  const fx = Math.max(0, Math.min(H.W - 1.001, (x - w.X0) / w.WM * H.W - 0.5)), fz = Math.max(0, Math.min(H.H - 1.001, (z - w.Z0) / w.DM * H.H - 0.5));
  const i = fx | 0, j = fz | 0, a = fx - i, b = fz - j, d = H.data, k = j * H.W + i;
  return ((d[k] * (1 - a) + d[k + 1] * a) * (1 - b) + (d[k + H.W] * (1 - a) + d[k + H.W + 1] * a) * b) / 255 * 3000 + 400;
}
const sstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const W4 = [0.5, 0.25, 0.15, 0.1];
const nfbm = (u, v) => W4.reduce((s, w, c) => s + w * noiseChan(u, v, c), 0);
function cloudField(x, z, time) {
  const C = ATM_UNIFORMS.atmCloud.value;
  let u = x / 16000 + time * 0.0008, v = z / 16000 + time * 0.0003;
  const wu = u * 0.5 + 0.13, wv = v * 0.5 + 0.71;
  u += (noiseChan(wu, wv, 0) - 0.5) * 0.07; v += (noiseChan(wu, wv, 1) - 0.5) * 0.07;
  const n = nfbm(u, v) * 0.6 + nfbm(u * 4.1 + 0.37, v * 4.1 + 0.71) * 0.4;
  const c = (n - 0.5) / 0.1 - (1.5 - 3 * C.x) + 0.8 * sstep(1300, 2400, heightLoAt(x, z));
  return sstep(0, 1.8, c);
}
// transmittance of the cumulus layer along a ray (sun-glare occlusion)
function cloudTransmittance(o, d, time) {
  const C = ATM_UNIFORMS.atmCloud.value, H = C.y + C.z * 0.3;
  if (C.x <= 0 || ATM_UNIFORMS.atmWx.value.w <= 0.001 || Math.abs(d.y) < 1e-4) return 1;
  const t = (H - o.y) / d.y;
  if (t <= 0 || t > 110000) return 1;
  const a = sstep(0, 0.55, cloudField(o.x + d.x * t, o.z + d.z * t, time)) * 0.96 * (1 - sstep(45000, 110000, t)) * ATM_UNIFORMS.atmWx.value.w;
  return 1 - a;
}

// ------------------------------------------------------------------------------------------------ fair-weather cumulus field
// Individual cumulus clouds instead of a sheet: ~110–200 clusters (by quality) of 4–10 soft, lit impostor sprites each, in a
// square field that wraps around the camera and drifts with the wind. Sprite texture = a small generated (DataTexture) atlas of 4 cauliflower
// shapes (union of spheres -> density in alpha, surface normal in rgb), lit per pixel from the sun: wrap diffuse, the cluster's
// own shadow (puffs on the far side of the sun are darker), flat darker bases (ambient from below, sun from above at midday),
// silver lining towards the sun, aerial perspective through the shared atmosphere. Coverage (atmCloud.x) decides how many
// clusters exist (they grow in / out), base height and thickness follow atmCloud.y/z; the overcast sheet (CloudPass above,
// atmWx.w = sheet amount: Schneefall / Gewitter) takes over as the sprites fade out. Sorted back to front on the CPU every frame.
const CU_TILE = 256;
function makeCloudAtlas() {
  const S = CU_TILE, A = S * 2, rgba = new Uint8Array(A * A * 4);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // tileable-enough value noise fbm for edge erosion and surface lumps
  const G = 64, grid = new Float32Array(G * G).map(() => rnd());
  const vn = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const g = (i, j) => grid[((j & (G - 1)) * G) + (i & (G - 1))];
    return (g(xi, yi) * (1 - ux) + g(xi + 1, yi) * ux) * (1 - uy) + (g(xi, yi + 1) * (1 - ux) + g(xi + 1, yi + 1) * ux) * uy;
  };
  const fbm = (x, y) => vn(x, y) * 0.5 + vn(x * 2.1 + 5.3, y * 2.1 + 1.7) * 0.25 + vn(x * 4.3 + 9.1, y * 4.3 + 3.3) * 0.15 + vn(x * 8.7, y * 8.7 + 7.7) * 0.1;
  const h = new Float32Array(S * S), t = new Float32Array(S * S);
  const blur = (src, dst, r) => {   // separable box blur, src -> dst (uses t as scratch)
    for (let y = 0; y < S; y++) { let acc = 0; for (let x = -r; x <= r; x++) acc += src[y * S + Math.max(0, Math.min(S - 1, x))];
      for (let x = 0; x < S; x++) { t[y * S + x] = acc / (2 * r + 1); acc += src[y * S + Math.min(S - 1, x + r + 1)] - src[y * S + Math.max(0, x - r)]; } }
    for (let x = 0; x < S; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += t[Math.max(0, Math.min(S - 1, y)) * S + x];
      for (let y = 0; y < S; y++) { dst[y * S + x] = acc / (2 * r + 1); acc += t[Math.min(S - 1, y + r + 1) * S + x] - t[Math.max(0, y - r) * S + x]; } }
  };
  const hb = new Float32Array(S * S);
  for (let tile = 0; tile < 4; tile++) {
    h.fill(0);
    const sph = [];
    // body + lobes biased upwards (cauliflower), small bumps on the outline
    const wide = tile === 1 ? 1.25 : 1, tall = tile === 2 ? 1.3 : 1;
    sph.push([0, -0.15, 0.42]);
    const nL = 9 + (tile * 3) % 5;
    for (let i = 0; i < nL; i++) {
      const a = rnd() * Math.PI * 2, r = 0.12 + rnd() * 0.3;
      sph.push([Math.cos(a) * r * 0.9 * wide, Math.abs(Math.sin(a)) * r * 0.75 * tall - 0.15 + (rnd() - 0.6) * 0.15, 0.15 + rnd() * 0.18]);
    }
    for (let i = 0; i < 50; i++) {
      const b = sph[(rnd() * sph.length) | 0], a = rnd() * Math.PI * 2, rr = b[2] * (0.7 + rnd() * 0.25);
      sph.push([b[0] + Math.cos(a) * rr, b[1] + Math.sin(a) * rr, 0.05 + rnd() * 0.07]);
    }
    for (const [cx, cy, r] of sph) {
      const x0 = Math.max(0, Math.floor(((cx - r) * 0.5 + 0.5) * S)), x1 = Math.min(S - 1, Math.ceil(((cx + r) * 0.5 + 0.5) * S));
      const y0 = Math.max(0, Math.floor(((cy - r) * 0.5 + 0.5) * S)), y1 = Math.min(S - 1, Math.ceil(((cy + r) * 0.5 + 0.5) * S));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const u = (x + 0.5) / S * 2 - 1 - cx, v = (y + 0.5) / S * 2 - 1 - cy, q = r * r - u * u - v * v;
        if (q > 0) { const k = y * S + x, z = Math.sqrt(q); if (z > h[k]) h[k] = z; }
      }
    }
    const o0 = tile * 17.3;
    for (let k = 0; k < S * S; k++) {   // fine cauliflower lumps on the surface
      const x = k % S, y = (k / S) | 0;
      if (h[k] > 0) h[k] += (fbm(x / 9 + o0, y / 9) - 0.5) * 0.06;
    }
    blur(h, hb, 3);
    const ox = (tile & 1) * S, oy = (tile >> 1) * S;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const k = y * S + x;
      const hx = (hb[y * S + Math.min(S - 1, x + 1)] - hb[y * S + Math.max(0, x - 1)]) * S / 4;
      const hy = (hb[Math.min(S - 1, y + 1) * S + x] - hb[Math.max(0, y - 1) * S + x]) * S / 4;
      const nx = -hx * 0.8, ny = -hy * 0.8, nz = 1, nl = Math.hypot(nx, ny, nz);
      const u = (x + 0.5) / S * 2 - 1, v = (y + 0.5) / S * 2 - 1, edge = Math.max(0, 1 - Math.max(0, Math.hypot(u, v) - 0.75) / 0.2);
      // soft, eroded edge: density ramps over the outer part of the body, broken up by noise (wisps)
      const er = fbm(x / 14 + o0 + 3.1, y / 14 + 1.9);
      const d = Math.max(0, Math.min(1, (hb[k] - 0.02 - 0.16 * er) / 0.22)) ** 1.3 * edge;
      const o = ((oy + y) * A + ox + x) * 4;
      rgba[o] = (nx / nl * 0.5 + 0.5) * 255; rgba[o + 1] = (ny / nl * 0.5 + 0.5) * 255; rgba[o + 2] = (nz / nl * 0.5 + 0.5) * 255;
      rgba[o + 3] = d * 255;
    }
  }
  const tex = new THREE.DataTexture(rgba, A, A, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter; tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
const CU_VS = /* glsl */`
attribute vec3 iPos; attribute vec4 iA; attribute vec4 iB;   // iA: half size, rotation, tile, alpha · iB: base y, top y, sunward, height in cluster
varying vec2 vUv; varying vec3 vW, vR, vU, vF; varying float vA, vSize; varying vec3 vB;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vec3 F = cameraPosition - iPos; float dc = length(F); F /= dc;
  vec3 R = cross(vec3(0.0, 1.0, 0.0), F); float lr = length(R); R = lr < 1e-3 ? vec3(1.0, 0.0, 0.0) : R / lr;
  vec3 U = cross(F, R);
  float c = cos(iA.y), s = sin(iA.y);
  vR = R * c + U * s; vU = -R * s + U * c; vF = F;
  vec3 w = iPos + (vR * position.x + vU * position.y) * iA.x;
  vW = w; vSize = iA.x;
  vUv = (position.xy * 0.5 + 0.5) * 0.5 + vec2(mod(iA.z, 2.0), floor(iA.z / 2.0)) * 0.5;
  vA = iA.w * smoothstep(0.35, 1.4, dc / iA.x);   // fade sprites the camera flies into
  vB = iB.xyz;
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
  #include <logdepthbuf_vertex>
}`;
const CU_FS = /* glsl */`
uniform sampler2D tAtlas;
varying vec2 vUv; varying vec3 vW, vR, vU, vF; varying float vA, vSize; varying vec3 vB;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  vec4 tx = texture2D(tAtlas, vUv);
  float base = vB.x, top = vB.y;
  float a = tx.a * vA * smoothstep(base - 30.0, base + 0.22 * vSize, vW.y);   // flat cloud base
  if (a < 0.004) discard;
  vec3 n = tx.rgb * 2.0 - 1.0;
  vec3 N = normalize(vR * n.x + vU * n.y + vF * n.z);
  vec3 p = vW + vF * n.z * vSize * 0.5;                       // point on the puff surface (for heights / shadow lookups)
  vec3 off = p - cameraPosition; float dist = length(off); vec3 rd = off / dist;
  float h01 = clamp((p.y - base) / max(top - base, 50.0), 0.0, 1.0);
  float sunUp = smoothstep(-0.06, 0.02, atmSun.y), high = smoothstep(0.12, 0.6, atmSun.y);
  float occ = mix(0.35, 1.0, clamp(0.55 + 0.6 * vB.z, 0.0, 1.0));                // shadow of the rest of the cluster
  occ *= mix(1.0, 0.3 + 0.7 * smoothstep(0.0, 0.75, h01), high);                  // high sun: the base lies in the cloud's shadow
  float dk = clamp(atmCloud.w, 0.0, 2.0);
  vec3 amb = mix(atmAmbGround * 1.4 + atmAmbSky * (0.55 - 0.15 * dk), atmAmbSky * 1.15 + atmZenith * 0.8, smoothstep(0.0, 0.85, h01));
  amb *= 0.85 + 0.25 * clamp(N.y, -1.0, 1.0);
  // per-puff relief up close, the cluster's overall shape far away (no 'bubble' pattern on distant clouds)
  float far = smoothstep(5000.0, 18000.0, dist);
  float lam = mix(clamp(dot(N, atmSun) * 0.6 + 0.4, 0.0, 1.0), clamp(0.5 + 0.45 * vB.z, 0.0, 1.0), far);
  float mu = dot(rd, atmSun);
  float thin = 1.0 - tx.a;
  float silver = atmHG(mu, 0.62) * 12.566 * (mix(thin * thin * 0.35, 0.12, far) + 0.08) * mix(occ, 1.0, 0.5 * far);   // thin edges (and a little the body) glow towards the sun
  vec3 sun = atmSunCol * sunUp * atmSunVis(p) * mix(1.0, atmLight.y, 0.5);   // low sun: same direct-light gain as the terrain
  vec3 col = amb + sun * (lam * occ * 1.5 + silver + 0.12 * atmHG(mu, 0.3) * 12.566 * occ);
  col = atmApply(col, cameraPosition, off);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const cu = { mesh: null, clusters: [], L: 84000, n: 0, attrs: null, cap: 0, idx: null, key: null, buf: null };
function cuRand(seed) { let s = seed >>> 0 || 1; return () => ((s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0) / 4294967296); }
function makeCumulus() {
  const rnd = cuRand(1234567), N = 300;
  for (let i = 0; i < N; i++) {
    const R = 520 + 1900 * rnd() ** 2.2;                       // horizontal radius (m): many small, a few big
    const u = rnd(), v = rnd();
    const nP = Math.min(10, 4 + Math.round(R / 330));
    const puffs = [];
    for (let j = 0; j < nP; j++) {
      const lower = j < Math.ceil(nP * 0.65);
      const a = rnd() * Math.PI * 2, rr = lower ? 0.25 + rnd() * 0.5 : rnd() * 0.35;
      const s = lower ? 0.42 + rnd() * 0.2 : 0.38 + rnd() * 0.22;
      puffs.push({ dx: Math.cos(a) * rr, dz: Math.sin(a) * rr, dy: lower ? s * 0.55 + rnd() * 0.1 : 0.4 + rnd() * 0.35, s,
        up: lower ? 0 : 1, tile: (rnd() * 4) | 0, rot: (rnd() - 0.5) * 0.7 });
    }
    cu.clusters.push({ u, v, R, puffs, rank: rnd(), jit: (rnd() - 0.5) * 260, tower: rnd(), x: 0, y: 0, z: 0, r: 0, a: 0 });
  }
  cu.cap = N * 10;
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const mk = (k, n) => { const at = new THREE.InstancedBufferAttribute(new Float32Array(cu.cap * n), n); at.setUsage(THREE.DynamicDrawUsage); g.setAttribute(k, at); return at; };
  cu.attrs = { p: mk('iPos', 3), a: mk('iA', 4), b: mk('iB', 4) };
  g.instanceCount = 0;
  cu.buf = { p: new Float32Array(cu.cap * 3), a: new Float32Array(cu.cap * 4), b: new Float32Array(cu.cap * 4) };
  cu.idx = new Uint32Array(cu.cap); cu.key = new Float32Array(cu.cap);
  cu.order = new Uint32Array(cu.cap); cu.prevN = -1; cu.sortT = 0; cu.sortCam = new THREE.Vector3(1e9, 0, 0); cu.attrList = Object.values(cu.attrs);
  const mat = new THREE.ShaderMaterial({
    defines: { ATM_U: '' }, uniforms: { ...ATM_UNIFORMS, tAtlas: { value: makeCloudAtlas() } },
    vertexShader: CU_VS, fragmentShader: CU_FS, transparent: true, depthWrite: false, fog: false,
  });
  cu.mesh = new THREE.Mesh(g, mat);
  cu.mesh.frustumCulled = false; cu.mesh.renderOrder = -5; cu.mesh.name = 'cumulus';   // after the ground light points (-6: traffic, airport), before every other transparent
  ctx.scene.add(cu.mesh);
}
const CU_N = { low: 150, medium: 220, high: 300 };
function updateCumulus(lvl, time) {
  if (!cu.mesh) return;
  const C = ATM_UNIFORMS.atmCloud.value, sheet = ATM_UNIFORMS.atmWx.value.w;
  const nUse = CU_N[lvl] ?? 160, L = 84000 * Math.sqrt(nUse / 300), half = L / 2;
  const frac = Math.max(0, Math.min(1, C.x / 0.42)) * (1 - sheet);                 // share of clusters that exist
  const cam = ctx.camera.position, S = SUN_DIR;
  const wx = time * 4.5, wz = time * -1.5;                                          // drift with a light westerly
  const P = cu.buf.p, A = cu.buf.a, B = cu.buf.b, key = cu.key, idx = cu.idx;
  let n = 0;
  for (let i = 0; i < cu.clusters.length; i++) cu.clusters[i].a = 0;
  for (let i = 0; i < nUse; i++) {
    const c = cu.clusters[i];
    const grow = sstep(c.rank - 0.06, c.rank + 0.06, frac * 1.06);
    if (grow <= 0.01) continue;
    let x = c.u * L + wx - cam.x, z = c.v * L + wz - cam.z;
    x = ((x % L) + L * 1.5) % L - half + cam.x; z = ((z % L) + L * 1.5) % L - half + cam.z;
    const dh = Math.max(Math.abs(x - cam.x), Math.abs(z - cam.z));
    const edge = 1 - sstep(half * 0.8, half * 0.97, dh);
    if (edge <= 0) continue;
    const hT = heightLoAt(x, z);
    const tower = sstep(1300, 2500, hT) * (0.5 + 0.8 * c.tower);                  // build-ups over the mountains
    const R = c.R * (0.55 + 0.45 * grow) * (1 + 0.35 * tower);
    const base = Math.max(C.y + c.jit, hT + 350);
    const vs = Math.min(R * (0.75 + 1.2 * tower), C.z * (0.6 + 0.6 * tower));     // vertical extent of the cluster
    const top = base + vs + R * 0.5;
    c.x = x; c.z = z; c.y = base + vs * 0.45; c.r = R; c.a = grow * edge;
    for (let pi = 0; pi < c.puffs.length; pi++) {
      const p = c.puffs[pi];
      const px = x + p.dx * R, pz = z + p.dz * R, sz = p.s * R * (0.7 + 0.3 * grow) * (p.up ? 1 + 0.25 * tower : 1);
      const py = base + (p.up ? Math.min(p.dy * vs, p.dy * R * 1.6 + 0.3 * sz) : p.dy * R);   // upper puffs stay attached to the body
      const ox = px - x, oy = py - c.y, oz = pz - z, ol = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1;
      P[n * 3] = px; P[n * 3 + 1] = py; P[n * 3 + 2] = pz;
      A[n * 4] = sz; A[n * 4 + 1] = p.rot; A[n * 4 + 2] = p.tile; A[n * 4 + 3] = c.a * (p.up ? sstep(0.2, 0.7, grow) : 1);
      B[n * 4] = base; B[n * 4 + 1] = top; B[n * 4 + 2] = (ox * S.x + oy * S.y + oz * S.z) / ol; B[n * 4 + 3] = 0;
      const dx = px - cam.x, dy = py - cam.y, dz = pz - cam.z;
      key[n] = dx * dx + dy * dy + dz * dz; idx[n] = n; n++;
    }
  }
  // back-to-front order, no allocations: insertion sort in place, starting from last frame's order (nearly sorted);
  // re-sorted every 3rd frame or after the camera moved > 150 m (puffs drift slowly)
  const order = cu.order;
  // (when the puff count changed - clusters wrapping round the camera, frequent in fast flight - the old order is invalid:
  // a full O(n log n) sort then; insertion sort from scratch would be O(n^2), several ms for ~2-3k puffs)
  if (n !== cu.prevN) {
    for (let k = 0; k < n; k++) order[k] = idx[k];
    cu.sortSub = cu.sortSub?.length === n ? cu.sortSub : order.subarray(0, n);
    cu.sortSub.sort(cu.byKey ??= (a, b) => cu.key[b] - cu.key[a]);
    cu.prevN = n; cu.sortT = 3; cu.sortCam.copy(cam);
  } else if (--cu.sortT <= 0 || cu.sortCam.distanceToSquared(cam) > 150 * 150) {
    for (let k = 1; k < n; k++) {
      const v = order[k], kv = key[v]; let j = k - 1;
      while (j >= 0 && key[order[j]] < kv) { order[j + 1] = order[j]; j--; }
      order[j + 1] = v;
    }
    cu.prevN = n; cu.sortT = 3; cu.sortCam.copy(cam);
  }
  const ap = cu.attrs.p.array, aa = cu.attrs.a.array, ab = cu.attrs.b.array;
  for (let k = 0; k < n; k++) {
    const i = order[k];
    ap[k * 3] = P[i * 3]; ap[k * 3 + 1] = P[i * 3 + 1]; ap[k * 3 + 2] = P[i * 3 + 2];
    for (let c = 0; c < 4; c++) { aa[k * 4 + c] = A[i * 4 + c]; ab[k * 4 + c] = B[i * 4 + c]; }
  }
  for (const at of cu.attrList) { at.clearUpdateRanges(); at.addUpdateRange(0, n * at.itemSize); at.needsUpdate = true; }
  cu.mesh.geometry.instanceCount = n;
  cu.mesh.visible = n > 0;
  cu.n = n;
}
// transmittance of the cumulus clusters along a ray (sun-glare occlusion): soft spheres
function cumulusTransmittance(o, d) {
  let T = 1;
  for (const c of cu.clusters) {
    if (c.a <= 0) continue;
    const vx = c.x - o.x, vy = c.y - o.y, vz = c.z - o.z, tc = vx * d.x + vy * d.y + vz * d.z;
    if (tc <= 0) continue;
    const d2 = vx * vx + vy * vy + vz * vz - tc * tc, r2 = c.r * c.r * 0.8;
    if (d2 < r2) T *= 1 - 0.95 * c.a * (1 - sstep(0.2 * r2, r2, d2));
  }
  return T;
}

// ------------------------------------------------------------------------------------------------ volumetric cumulus
// Ray-marched fair-weather cumulus (default on every quality level; `?clouds=sprites` = the old impostor field above).
// Density: the shared 2D coverage field (sky.js atmCuCov: where clouds stand, how tall a cell grows) x a height profile with
// a flat base at atmCloud.y and a domed top, carved by a tileable 64^3 Perlin-Worley volume (generated at boot, R = billows,
// G = small Worley detail that frays the edges). Light per sample: optical depth towards the sun (LSTEPS cone samples),
// Beer-Lambert in three scattering octaves (multiple-scattering approximation) x dual-lobe Henyey-Greenstein, powder
// darkening of thin sun-facing edges, ambient from the sky (top) and the ground (base), terrain sun-shadow (low sun).
// Pipeline: BEFORE the scene, VolClouds.prepare() marches into a low-res MRT (0: premultiplied radiance + alpha with aerial
// perspective, 1: alpha-weighted distance in km). The scene then holds one full-screen triangle (renderOrder -5, first of
// the transparents, exactly where the sprites were) that upsamples the buffer and writes the cloud's distance as the
// logarithmic gl_FragDepth: the hardware depth test occludes it per full-resolution pixel (sharp mountain / jet silhouettes,
// no halos, MSAA-correct), and smoke / tracers / lights of the transparent pass still draw over it.
const VOL_Q2 = { low: { scale: 0.19, steps: 32, ds0: 50, up: 2 }, medium: { scale: 0.3, steps: 56, ds0: 32, up: 2 }, high: { scale: 0.42, steps: 90, ds0: 22, up: 2 } };   // second generation (clouds.js)
const VOL_Q = { low: { scale: 0.3, steps: 24, lsteps: 3 }, medium: { scale: 0.36, steps: 36, lsteps: 4 }, high: { scale: 0.5, steps: 64, lsteps: 5 } };
function makeCloudVolume() {
  const N = 64, N3 = N * N * N;
  let seed = 90210; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const worley = f => {   // tileable inverted Worley F1, f cells per tile
    const pts = new Float32Array(f * f * f * 3).map(rnd), out = new Float32Array(N3), k = f / N;
    for (let z = 0, o = 0; z < N; z++) { const pz = (z + 0.5) * k, cz = pz | 0;
      for (let y = 0; y < N; y++) { const py = (y + 0.5) * k, cy = py | 0;
        for (let x = 0; x < N; x++, o++) { const px = (x + 0.5) * k, cx = px | 0;
          let m = 9;
          for (let dz = -1; dz <= 1; dz++) { const iz = (cz + dz + f) % f, oz = cz + dz - pz;
            for (let dy = -1; dy <= 1; dy++) { const iy = (cy + dy + f) % f, oy = cy + dy - py, row = (iz * f + iy) * f;
              for (let dx = -1; dx <= 1; dx++) { const i = (row + (cx + dx + f) % f) * 3;
                const ax = cx + dx - px + pts[i], ay = oy + pts[i + 1], az = oz + pts[i + 2], d = ax * ax + ay * ay + az * az;
                if (d < m) m = d; } } }
          out[o] = 1 - Math.min(1, Math.sqrt(m)); } } }
    return out;
  };
  const perlin = f => {   // tileable gradient noise, f cells per tile, ~-0.7..0.7
    const gr = new Float32Array(f * f * f * 3);
    for (let i = 0; i < gr.length; i += 3) { const a = rnd() * Math.PI * 2, u = rnd() * 2 - 1, r = Math.sqrt(1 - u * u); gr[i] = r * Math.cos(a); gr[i + 1] = r * Math.sin(a); gr[i + 2] = u; }
    const out = new Float32Array(N3), k = f / N, q = t => t * t * t * (t * (t * 6 - 15) + 10);
    const g = (ix, iy, iz, fx, fy, fz) => { const i = (((iz % f) * f + (iy % f)) * f + (ix % f)) * 3; return gr[i] * fx + gr[i + 1] * fy + gr[i + 2] * fz; };
    for (let z = 0, o = 0; z < N; z++) { const pz = (z + 0.5) * k, iz = pz | 0, fz = pz - iz, wz = q(fz);
      for (let y = 0; y < N; y++) { const py = (y + 0.5) * k, iy = py | 0, fy = py - iy, wy = q(fy);
        for (let x = 0; x < N; x++, o++) { const px = (x + 0.5) * k, ix = px | 0, fx = px - ix, wx = q(fx);
          const a = g(ix, iy, iz, fx, fy, fz), b = g(ix + 1, iy, iz, fx - 1, fy, fz), c = g(ix, iy + 1, iz, fx, fy - 1, fz), d = g(ix + 1, iy + 1, iz, fx - 1, fy - 1, fz);
          const e = g(ix, iy, iz + 1, fx, fy, fz - 1), h = g(ix + 1, iy, iz + 1, fx - 1, fy, fz - 1), i2 = g(ix, iy + 1, iz + 1, fx, fy - 1, fz - 1), j = g(ix + 1, iy + 1, iz + 1, fx - 1, fy - 1, fz - 1);
          const l0 = a + (b - a) * wx, l1 = c + (d - c) * wx, l2 = e + (h - e) * wx, l3 = i2 + (j - i2) * wx, m0 = l0 + (l1 - l0) * wy, m1 = l2 + (l3 - l2) * wy;
          out[o] = m0 + (m1 - m0) * wz; } } }
    return out;
  };
  const w4 = worley(4), w8 = worley(8), w16 = worley(16), v3 = worley(3), p3 = perlin(3), p6 = perlin(6), p12 = perlin(12);
  const data = new Uint8Array(N3 * 2);
  for (let i = 0; i < N3; i++) {
    const pf = Math.max(0, Math.min(1, 0.5 + (p3[i] + 0.5 * p6[i] + 0.25 * p12[i]) * 0.75));
    const wf = v3[i] * 0.15 + w4[i] * 0.35 + w8[i] * 0.32 + w16[i] * 0.18;
    // Perlin-Worley: the Perlin fbm dilated by the Worley fbm (billowy, connected)
    const pw = Math.max(0, Math.min(1, (pf * 0.45 + wf * 0.55 - 0.2) / 0.6));
    data[i * 2] = Math.round(pw * 255);
    data[i * 2 + 1] = Math.round(Math.max(0, Math.min(1, w8[i] * 0.6 + w16[i] * 0.4)) * 255);
  }
  const tex = new THREE.Data3DTexture(data, N, N, N);
  tex.format = THREE.RGFormat; tex.type = THREE.UnsignedByteType; tex.unpackAlignment = 1;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
const VOL_FS = /* glsl */`
precision highp sampler3D;
layout(location = 1) out highp vec4 gDist;
uniform sampler3D tVol;
uniform mat4 uProjInv, uCamWorld;
uniform vec3 uCamPos;
uniform float uPix, uFrame;
varying vec2 vUv;
${ATMOS_GLSL}
#define MAXD 56000.0
#define SIG 0.045
#define SIGL 0.030
float cuB, cuTH, cuT0, cuSharp = 14.0;
vec3 cuL, cuWind;
// density 0..1 at p; -1 = outside every cloud's smooth envelope (footprint x profile: safe to cross with long steps).
// detail: 0 = shape only (light march), 1 = + second billow octave and small-scale erosion
float cuDens(vec3 p, float lod, int detail) {
  float h = (p.y - cuB) / cuTH;
  if (h <= 0.0 || h >= 1.0) return -1.0;
  float hT = textureLod(atmHeightTex, p.xz * atmShadowXf.xy + atmShadowXf.zw, 0.0).r * 3000.0 + 400.0;
  float e = (atmCuCov(p.xz, lod) + 0.06 * smoothstep(1300.0, 2400.0, hT) - cuT0) * 4.5;   // 0 = edge of the cell's footprint
  if (e <= 0.0) return -1.0;
  float c = smoothstep(0.0, 1.0, e);
  float top = 0.45 + 0.55 * smoothstep(1.0, 2.6, e);                 // only the core of a big cell grows into a tower
  // how much of the billow noise survives here: all of it in the middle of a cell at its base, less and less towards
  // the footprint's edge and with height (subtractive: the cloud narrows upwards into a dome instead of a column)
  float g = (c - 0.85 * pow(h / top, 1.25)) * smoothstep(hT + 250.0, hT + 500.0, p.y);   // (never down on the mountains)
  if (g <= 0.12) return -1.0;
  // flat base: below 15 % of the layer the billows are sampled at one height (ragged outline, level underside)
  vec3 q = (vec3(p.x, cuB + cuTH * max(h, 0.15), p.z) + cuWind) * (1.0 / 4300.0);
  float n = textureLod(tVol, q, lod).r;
  if (detail > 0) n = n * 0.68 + textureLod(tVol, q * 2.3 + vec3(0.19, 0.53, 0.31), lod).r * 0.32;   // second billow octave (~450 / 230 / 115 m)
  n = clamp((n - 0.27) * 2.5, 0.0, 1.0);
  // the noise makes the surface (cauliflower); coverage x profile only say how much of it survives at this place and height
  float d = n - (1.0 - 1.12 * g);
  if (d <= 0.0) return 0.0;
  if (detail > 0) {
    float hf = textureLod(tVol, q * 5.1 + vec3(0.37, 0.11, 0.73), lod).g;
    d -= hf * 0.5 * (1.0 - min(d * 1.3, 1.0));
    if (d <= 0.0) return 0.0;
  }
  return min(d * cuSharp, 1.0) * smoothstep(0.0, 0.04, h) * (0.6 + 0.4 * smoothstep(0.0, 0.5, h));
}
float cuTau(vec3 p, float lod, float jit) {
  float tau = 0.0, s = 50.0, t = 0.0;
  for (int j = 0; j < LSTEPS; j++) {
    tau += max(cuDens(p + cuL * (t + s * (0.2 + 0.8 * jit)), lod + 0.6 + 0.4 * float(j), 0), 0.0) * s;
    t += s; s *= 1.9;
  }
  return tau * SIGL;
}
void main() {
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(v.xyz / v.w);
  vec3 rd = normalize(mat3(uCamWorld) * vd), ro = uCamPos;
  gl_FragColor = vec4(0.0); gDist = vec4(0.0);
  float frac = clamp(atmCloud.x / 0.42, 0.0, 1.0) * (1.0 - atmWx.w);
  if (frac <= 0.002) return;
  cuB = atmCloud.y; cuTH = atmCloud.z; cuT0 = atmCuThr() + 0.12 * atmWx.w;
  cuL = normalize(vec3(atmSun.x, max(atmSun.y, 0.05), atmSun.z));
  cuWind = vec3(atmCirrus.z * 4.5, atmCirrus.z * 0.6, atmCirrus.z * -1.5);
  float tA, tB;
  if (abs(rd.y) < 1e-5) { if (ro.y <= cuB || ro.y >= cuB + cuTH) return; tA = 0.0; tB = MAXD; }
  else {
    float ta = (cuB - ro.y) / rd.y, tb = (cuB + cuTH - ro.y) / rd.y;
    tA = max(min(ta, tb), 0.0); tB = min(max(ta, tb), MAXD);
  }
  if (tB <= tA) return;
  float mu = dot(rd, atmSun);
  // phase (isotropic = 1), three scattering octaves; the forward peak is capped (the sun glare is drawn by the flare pass)
  float ph0 = min(mix(atmHG(mu, 0.72), atmHG(mu, -0.22), 0.35) * 12.566, 2.6);
  float ph1 = min(mix(atmHG(mu, 0.36), atmHG(mu, -0.11), 0.35) * 12.566, 1.7);
  float sunUp = smoothstep(-0.06, 0.02, atmSun.y), litHi = smoothstep(-0.14, -0.02, atmSun.y);
  float lowSun = 1.0 - smoothstep(0.05, 0.40, atmSun.y);
  float dk = clamp(atmCloud.w, 0.0, 2.0);
  vec3 ambTop = atmAmbSky * 0.95 + atmZenith * 0.55;
  vec3 ambBot = atmAmbGround * 1.0 + atmAmbSky * (0.40 - 0.12 * dk);
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uFrame * 0.61803399);   // new offset every frame: VOLT_FS averages them
  float t = tA;
  vec3 col = vec3(0.0); float T = 1.0, tSum = 0.0; int coarse = 1, hold = 0;
  // step: fine (DS0, growing with the distance) inside the cloud envelopes, 2.2-4x longer through clear air. The last NFAR
  // steps are spread geometrically over whatever is left of a long grazing ray, so the budget always reaches the far end
  // (coarse, but that part is far away and hazy). Every sample is jittered inside its own interval.
  for (int i = 0; i < STEPS; i++) {
    if (t >= tB || T < 0.02) break;
    float ds = max(DS0, t * DSK);
    if (i >= STEPS - NFAR) ds = max(ds, max(t, 400.0) * (pow(tB / max(t, 400.0), 1.0 / float(STEPS - i)) - 1.0));
    float dsc = coarse > 0 ? max(ds * 2.2, min(ds * 4.0, 300.0)) : ds;
    float ts = t + jit * dsc;
    vec3 p = ro + rd * ts;
    float lod = max(0.0, log2(max(ts * uPix, ds * 0.35) / 90.0));
    cuSharp = mix(36.0, 14.0, smoothstep(1200.0, 7000.0, ts));   // crisp edges on near clouds (the noise has no finer detail to offer)
    float d = cuDens(p, lod, 1);
    if (d < 0.0) { if (hold > 0) hold--; else coarse = 1; t += dsc; continue; }
    if (coarse > 0 && t > tA) { coarse = 0; hold = 2; t = max(tA, t - ds * 1.2); continue; }   // came in with a long step: redo the edge finely
    coarse = 0;
    if (d <= 0.0) { t += ds; continue; }
    float h = (p.y - cuB) / cuTH;
    float tau = cuTau(p, lod, fract(jit + 0.37 + float(i) * 0.618));
    float ms = exp(-tau) * ph0 + 0.4 * exp(-tau * 0.30) * ph1 + 0.18 * exp(-tau * 0.07);
    ms *= mix(1.0, 1.0 - exp(-d * 2.4 - tau * 2.0) * 0.7, 0.35 * (1.0 - max(mu, 0.0)));   // powder: thin sun-facing fringes stay dim
    vec3 sunC = (atmSunCol * sunUp * mix(1.0, 0.3 + 0.1 * atmLight.y, lowSun) + atmHiSun * litHi * (1.0 - sunUp) * 0.5 * smoothstep(0.2, 0.9, h)) * atmSunVisNC(p);
    vec3 amb = mix(ambBot, ambTop, smoothstep(0.0, 0.8, h)) * (0.5 + 0.5 * exp(-tau * 0.25));
    vec3 L = sunC * ms * 1.0 + amb;
    float a = 1.0 - exp(-d * SIG * ds);
    col += T * a * L; tSum += T * a * ts; T *= 1.0 - a;
    t += ds;
  }
  float al = 1.0 - T;
  if (al < 0.003) return;
  float tm = tSum / al;
  col = atmApply(col / al, ro, rd * tm);
  al *= (1.0 - smoothstep(MAXD * 0.55, MAXD * 0.95, tm)) * smoothstep(0.0, 0.25, frac);
  gl_FragColor = vec4(col * al, al);
  gDist = vec4(tm * al * 0.001, 0.0, 0.0, 1.0);
}`;
// temporal accumulation: the march jitters its samples differently every frame; this pass reprojects last frame's result
// (through the cloud's own distance, camera-relative) and blends 8 % of the new frame in. The running average is the
// march with ~12x the samples: no grain, crisp billows at 70 m steps. History is clamped to the new frame's 3x3
// neighbourhood (padded: the new frame is noisy), so what the camera's motion uncovers does not ghost.
const VOLT_FS = /* glsl */`
layout(location = 1) out highp vec4 gDist;
uniform sampler2D tCur, tCurD, tHist, tHistD;
uniform mat4 uProjInv, uCamWorld, uPrevVP;   // uPrevVP: previous projection x view rotation (camera-relative)
uniform vec3 uDelta;                         // camera position - previous camera position
uniform vec2 uTexel, uCUV, uCUVMax; uniform float uBlend;
varying vec2 vUv;
void main() {
  vec2 uv = min(vUv * uCUV, uCUVMax);
  vec4 c = texture2D(tCur, uv); float cd = texture2D(tCurD, uv).r;
  gl_FragColor = c; gDist = vec4(cd, 0.0, 0.0, 1.0);
  if (uBlend >= 1.0) return;
  vec4 mn = c, mx = c, cs = c * 0.36; float am = c.a, dm = cd, ds = cd * 0.36;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    if (i == 0 && j == 0) continue;
    vec2 o = min(uv + vec2(float(i), float(j)) * uTexel, uCUVMax);
    vec4 n = texture2D(tCur, o); float nd = texture2D(tCurD, o).r; mn = min(mn, n); mx = max(mx, n);
    am += n.a; dm += nd;
    float w = (i == 0 || j == 0) ? 0.11 : 0.05;   // the new frame goes in through a small tent: its jitter pattern is spatially regular
    cs += n * w; ds += nd * w;
  }
  c = cs; cd = ds;
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 rd = normalize(mat3(uCamWorld) * normalize(v.xyz / v.w));
  float tm = am > 0.02 ? dm / am * 1000.0 : 30000.0;
  vec4 pc = uPrevVP * vec4(uDelta + rd * tm, 1.0);
  vec2 pu = pc.xy / pc.w * 0.5 + 0.5;
  if (pc.w <= 0.0 || pu.x < 0.0 || pu.y < 0.0 || pu.x > 1.0 || pu.y > 1.0) return;
  vec2 hu = min(pu * uCUV, uCUVMax);
  vec4 h = texture2D(tHist, hu); float hd = texture2D(tHistD, hu).r;
  vec4 pad = (mx - mn) * 0.35 + 0.015;
  vec4 hc = clamp(h, mn - pad, mx + pad);
  hd *= h.a > 1e-3 ? hc.a / h.a : 1.0;
  gl_FragColor = mix(hc, c, uBlend);
  gDist = vec4(mix(hd, cd, uBlend), 0.0, 0.0, 1.0);
}`;
// in-scene composite: bilinear upsample + depth from the cloud distance
const VOLC_VS = /* glsl */`varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const VOLC_FS = /* glsl */`
uniform sampler2D tCloud, tDist; uniform vec2 uCUV, uCUVMax; uniform mat4 uProjInv;
#include <tj_depth>
varying vec2 vUv;
void main() {
  vec2 uv = min(vUv * uCUV, uCUVMax);
  vec4 col = texture2D(tCloud, uv);
  if (col.a < 0.004) discard;
  float km = texture2D(tDist, uv).r / col.a;
  vec4 v = uProjInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 vd = normalize(v.xyz / v.w);
  gl_FragDepth = tjD(max(km * 1000.0 * -vd.z, 1.0));
  gl_FragColor = col;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
class VolClouds {
  constructor() {
    this.level = null; this.active = false; this.w = 1; this.h = 1; this.view = 1; this.ch = 1; this.scale = 0.4; this.up = 1;   // up: history (and composite) resolution over the march's
    const mk = () => new THREE.WebGLRenderTarget(1, 1, { count: 2, type: THREE.HalfFloatType, depthBuffer: false });
    this.rt = mk(); this.hist = [mk(), mk()]; this.hi = 0; this.frame = 0; this.reset = true;
    this.map = CU2 ? new CloudMap() : null; this.vol = CU2 ? makeCloudNoise(ctx.renderer) : makeCloudVolume();
    const M4 = () => ({ value: new THREE.Matrix4() }), V2 = (x = 1, y = 1) => ({ value: new THREE.Vector2(x, y) });
    this.mat = new THREE.ShaderMaterial({
      defines: { ATM_U: '', STEPS: 44, LSTEPS: 4, NFAR: 10, DS0: '70.0', DSK: CU2 ? '0.0055' : '0.014' }, vertexShader: QUAD_VS, fragmentShader: CU2 ? CUMULUS_FS : VOL_FS, depthTest: false, depthWrite: false,
      uniforms: { ...ATM_UNIFORMS, ...this.map?.uniforms, tVol: { value: this.vol }, uProjInv: M4(), uCamWorld: M4(), uCamPos: { value: new THREE.Vector3() }, uPix: { value: 0.002 }, uFrame: { value: 0 }, uJit: V2(0, 0) },
    });
    const U = this.mat.uniforms;
    this.acc = new THREE.ShaderMaterial({
      vertexShader: QUAD_VS, fragmentShader: CU2 ? CUMULUS_ACC_FS : VOLT_FS, depthTest: false, depthWrite: false,
      uniforms: { uJit: U.uJit, uCurN: V2(), tCur: { value: this.rt.textures[0] }, tCurD: { value: this.rt.textures[1] }, tHist: { value: null }, tHistD: { value: null },
        uProjInv: U.uProjInv, uCamWorld: U.uCamWorld, uPrevVP: M4(), uDelta: { value: new THREE.Vector3() }, uTexel: V2(), uCUV: V2(), uCUVMax: V2(), uBlend: { value: 1 } },
    });
    this.quad = new FullScreenQuad(this.mat);
    this.prevPos = new THREE.Vector3(); this.prevVP = new THREE.Matrix4(); this.pos = new THREE.Vector3();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.comp = new THREE.ShaderMaterial({
      vertexShader: VOLC_VS, fragmentShader: VOLC_FS, transparent: true, premultipliedAlpha: true, depthWrite: false, depthTest: true, fog: false,
      uniforms: { tCloud: { value: null }, tDist: { value: null }, uCUV: this.acc.uniforms.uCUV, uCUVMax: this.acc.uniforms.uCUVMax, uProjInv: U.uProjInv, uLogF: { value: 1 } },
    });
    this.mesh = new THREE.Mesh(g, this.comp);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = -5; this.mesh.name = 'cumulusVol'; this.mesh.visible = false;
    ctx.scene.add(this.mesh);
  }
  setQuality(lvl) {
    if (lvl === this.level) return;
    const Q2 = CU2 ? VOL_Q2 : VOL_Q, q = Q2[lvl] || Q2.medium, D = this.mat.defines;
    this.level = lvl;
    if (CU2 && D.STEPS !== q.steps) { D.DS0 = q.ds0.toFixed(1); this.mat.needsUpdate = true; }
    if (D.STEPS !== q.steps || D.LSTEPS !== (q.lsteps ?? 0)) { D.STEPS = q.steps; D.LSTEPS = q.lsteps ?? 0; this.mat.needsUpdate = true; }
    if (q.scale !== this.scale || (q.up ?? 1) !== this.up) { this.scale = q.scale; this.up = q.up ?? 1; this.setSize(this.w, this.h); }
  }
  setSize(w, h) {
    this.w = w; this.h = h;
    const cw = Math.max(1, Math.round(w * this.scale)), ch = Math.max(1, Math.round(h * this.scale));
    this.rt.setSize(cw, ch); for (const rt of this.hist) rt.setSize(cw * this.up, ch * this.up);
    this.acc.uniforms.uTexel.value.set(1 / cw, 1 / ch);
    this.setView(null, null, this.view);
  }
  // dynamic resolution (postfx.js): the cloud buffers use the same fraction of their size as the scene targets (viewport only)
  setView(uv, uvMax, s) {
    const U = this.acc.uniforms, cw = this.rt.width, ch = this.rt.height, vw = Math.max(1, Math.round(cw * s)), vh = Math.max(1, Math.round(ch * s));
    this.view = s; this.ch = vh; this.reset = true;
    this.rt.viewport.set(0, 0, vw, vh); for (const rt of this.hist) rt.viewport.set(0, 0, vw * this.up, vh * this.up);
    U.uCurN.value.set(vw, vh); U.uCUV.value.set(vw / cw, vh / ch); U.uCUVMax.value.set((vw - 0.5 / this.up) / cw, (vh - 0.5 / this.up) / ch);
  }
  // per frame, before the scene is drawn: march, then blend into the history
  prepare(renderer, force = false) {
    this.mesh.visible = this.active;
    if (!this.active && !force) { this.reset = true; return; }
    const cam = ctx.camera, U = this.mat.uniforms, A = this.acc.uniforms;
    cam.updateMatrixWorld();
    U.uProjInv.value.copy(cam.projectionMatrixInverse); U.uCamWorld.value.copy(cam.matrixWorld); U.uCamPos.value.setFromMatrixPosition(cam.matrixWorld);
    U.uPix.value = 2 * Math.tan(cam.fov * Math.PI / 360) / Math.max(1, this.ch * this.up);
    U.uFrame.value = this.frame = (this.frame + 1) % 1024;
    if (CU2) U.uJit.value.set((halton(this.frame % 16 + 1, 2) - 0.5) / A.uCurN.value.x, (halton(this.frame % 16 + 1, 3) - 0.5) / A.uCurN.value.y);
    this.comp.uniforms.uLogF.value = ctx.depthK(cam);
    const prev = renderer.getRenderTarget(), src = this.hist[this.hi], dst = this.hist[this.hi ^ 1];
    this.map?.update(renderer, U.uCamPos.value);
    this.quad.material = this.mat; renderer.setRenderTarget(this.rt); this.quad.render(renderer);
    this.pos.copy(U.uCamPos.value);
    A.tHist.value = src.textures[0]; A.tHistD.value = src.textures[1];
    A.uPrevVP.value.copy(this.prevVP); A.uDelta.value.subVectors(this.pos, this.prevPos);
    A.uBlend.value = this.reset || A.uDelta.value.lengthSq() > 4e6 ? 1 : VolClouds.BLEND;
    this.quad.material = this.acc; renderer.setRenderTarget(dst); this.quad.render(renderer);
    renderer.setRenderTarget(prev);
    this.hi ^= 1; this.reset = false;
    this.comp.uniforms.tCloud.value = dst.textures[0]; this.comp.uniforms.tDist.value = dst.textures[1];
    // for the next frame: projection x view rotation (translation removed: the shader works relative to the camera)
    this.prevPos.copy(this.pos);
    _m4.copy(cam.matrixWorldInverse).setPosition(0, 0, 0); this.prevVP.multiplyMatrices(cam.projectionMatrix, _m4);
  }
}
VolClouds.BLEND = 0.08;
const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const _m4 = new THREE.Matrix4();
// CPU twin of the cumulus shape (no noise volume): transmittance along a ray, for the sun-glare occlusion
const cuRidgeAt = (x, z) => { const h = heightLoAt(x, z), b = ATM_UNIFORMS.atmCloud.value.y; return 0.075 * sstep(1000, 2100, h) - 0.3 * sstep(b - 600, b - 250, h); };   // twin of atmCuRidge (sky.js)
function volTransmittance(o, d) {
  if (CU2) return cumulusTransmit(o, d, cuRidgeAt);
  const C = ATM_UNIFORMS.atmCloud.value, sheet = ATM_UNIFORMS.atmWx.value.w, frac = Math.max(0, Math.min(1, C.x / 0.42)) * (1 - sheet);
  if (frac <= 0.002 || Math.abs(d.y) < 1e-4) return 1;
  const ta = (C.y - o.y) / d.y, tb = (C.y + C.z - o.y) / d.y, tA = Math.max(0, Math.min(ta, tb)), tB = Math.min(60000, Math.max(ta, tb));
  if (tB <= tA) return 1;
  const thr = cuThr(), n = 10, ds = (tB - tA) / n;
  let tau = 0;
  for (let i = 0; i < n; i++) {
    const t = tA + (i + 0.5) * ds, x = o.x + d.x * t, z = o.z + d.z * t, h = (o.y + d.y * t - C.y) / C.z;
    const e = (cuCovAt(x, z) + 0.06 * sstep(1300, 2400, heightLoAt(x, z)) - thr) * 4.5;
    if (e <= 0) continue;
    const top = 0.45 + 0.55 * sstep(1.0, 2.6, e), g = sstep(0, 1, e) - 0.85 * Math.pow(Math.max(h, 0) / top, 1.25);
    if (h > 0 && h < 1) tau += Math.max(0, Math.min(1, (0.5 - (1 - 1.12 * g)) * 24)) * ds * 0.045;
  }
  return 1 - (1 - Math.exp(-tau)) * sstep(0, 0.25, frac);
}

// ------------------------------------------------------------------------------------------------ post-processing
let pipe, flare, clouds, vol = null, pmrem, envScene, envRT = null, post = true, pmremKept = null;
let sunVisSm = 0, envT = 0, cloudMode = 'vol';
const _v = new THREE.Vector3(), _o = new THREE.Vector3();

function setupPost() {
  const { renderer, scene, camera } = ctx;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;   // only for direct-to-screen renders; the pipeline tone-maps itself
  renderer.toneMappingExposure = timeOfDay.exposure;
  clouds = new CloudPass();
  pipe = new PostPipeline({ renderer, scene, camera, clouds, vol });
  flare = { uniforms: pipe.uniforms };   // flare / grade / vignette uniforms of the merged final pass
  ctx.post = pipe;
  ctx.onResize.push(() => pipe.setSize());
  ctx.onQualityChange?.push(q => pipe.configure(q));
  let last = performance.now();
  ctx.render = () => {
    const t = performance.now(), dt = Math.min(0.1, (t - last) / 1000); last = t;
    if (post) pipe.render(dt); else { vol?.prepare(renderer); renderShadows(); renderer.render(scene, camera); }
  };
}

function updateEnv() {
  if (!pmrem) {
    pmrem = new THREE.PMREMGenerator(ctx.renderer);
    envScene = new THREE.Scene();
    envScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), makeSkyMaterial(0, true)));
  }
  // three.js makes + disposes a 'PMREM.Background' material in every fromScene(): the first one is kept (never disposed) so its
  // program stays cached - else every env rebuild (time of day / weather change) relinks it during the game
  const md = THREE.Material.prototype.dispose;
  if (!pmremKept) THREE.Material.prototype.dispose = function () { if (!pmremKept && this.name === 'PMREM.Background') { pmremKept = this; return; } md.call(this); };
  let rt;
  try { rt = pmrem.fromScene(envScene, 0.02, 0.1, 200); } finally { THREE.Material.prototype.dispose = md; }
  ctx.scene.environment = rt.texture;
  envRT?.dispose(); envRT = rt;
}

// ---- sun glare visibility: terrain ray march (soft by angular clearance) × cloud transmittance
function sunVisibility() {
  const o = ctx.camera.position, d = SUN_DIR, hAt = ctx.world.heightAt;
  if (d.y < -0.03) return 0;
  let minAng = 1, t = 25;
  for (let i = 0; i < 80 && t < 70000; i++) {
    const y = o.y + d.y * t;
    minAng = Math.min(minAng, (y - hAt(o.x + d.x * t, o.z + d.z * t)) / t);
    if (y > 3200) break;
    t = t * 1.11 + 15;
  }
  minAng = Math.min(minAng, d.y + 0.004);   // the true horizon
  const R = 0.006, s = Math.max(0, Math.min(1, (minAng + R) / (2 * R)));
  return s * s * (3 - 2 * s) * cloudTransmittance(o, d, timeUniform.value) * (cloudMode === 'sprites' ? cumulusTransmittance(o, d) : cloudMode === 'vol' ? volTransmittance(o, d) : 1) * wxSunFactor(o.y);
}

// ------------------------------------------------------------------------------------------------ debug camera
let dbgCam = null;
if (Q.get('cam')) {
  const [lat, lon, alt, hdg = 90, pitch = 0] = Q.get('cam').split(',').map(Number);
  dbgCam = { lat, lon, alt, hdg, pitch };
}

// ------------------------------------------------------------------------------------------------ init / update
// ground ring beyond the map edge (world.js): lit with the terrain's own model (flat normal), albedo tuned to the edge photos
// (sRGB). The old dark Lambert ring (0x46523c), seen through the haze, read as a dark
// blue sea band on the horizon north of Munich (the map edge is ~11 km from Marienplatz)
const RING_VS = /* glsl */`
varying vec3 vW;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}`;
const RING_FS = /* glsl */`
uniform vec3 uAlb; uniform sampler2D map; uniform vec4 uvK, uFold;
varying vec3 vW;
#include <common>
#include <logdepthbuf_pars_fragment>
${ATMOS_GLSL}
void main() {
  #include <logdepthbuf_fragment>
  float lam = clamp((atmSun.y + atmLight.x) / (1.0 + atmLight.x), 0.0, 1.0);
  vec3 E = atmAmbSky + atmSunCol * (lam * atmLight.y * atmWxSun(vW.y));   // (no terrain-shadow lookup: outside its texture)
  // ground beyond the map: the overview photo's border strip (uFold.z m deep) mirrored back and forth, so the land simply
  // goes on past the edge (fields / suburbs / forest in the edge's own colours) instead of a flat haze-coloured plain
  vec2 d = max(max(uFold.xy - vW.xz, vW.xz - uFold.xy - 1.0 / abs(uvK.xy)), 0.0);     // metres outside the map (x, z)
  vec2 f = uFold.z - abs(mod(d, 2.0 * uFold.z) - uFold.z);                           // triangle wave 0..S..0
  vec2 q = clamp(vW.xz, uFold.xy, uFold.xy + 1.0 / abs(uvK.xy)) - sign(vW.xz - uFold.xy - 0.5 / abs(uvK.xy)) * f * step(0.001, d);
  vec3 alb = texture2D(map, vec2((q.x - uFold.x) * uvK.x, 1.0 + (q.y - uFold.y) * uvK.y)).rgb;
  alb = mix(alb, uAlb, 0.25);${LOOK ? ' alb = photoAlbedo(alb);' : ''}
  gl_FragColor = vec4(atmApply(alb * E, cameraPosition, vW - cameraPosition), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
function makeRingMaterial() {
  return new THREE.ShaderMaterial({ defines: { ATM_U: '' }, vertexShader: RING_VS, fragmentShader: RING_FS,
    uniforms: { ...ATM_UNIFORMS, uAlb: { value: new THREE.Color(0x8c9784) }, map: { value: ctx.orthoTex },
      uvK: { value: new THREE.Vector4(1 / ctx.world.WM, -1 / ctx.world.DM, 0, 0) }, uFold: { value: new THREE.Vector4(ctx.world.X0, ctx.world.Z0, 7000, 0) } } });   // (sRGB hex -> linear; brighter than the mean border photo 0x667263: matches the relit edge chunks)
}
export async function init() {
  const { world, scene } = ctx;
  { const c = world.ll2world(48.1374, 11.5755); if (Q.get('citytone') !== '0') cityUniform.value.set(c.x, c.z, 8000, 12500); }   // Marienplatz
  // terrain materials
  for (const m of world.chunks) {
    const mat = makeTerrainMaterial(ctx.orthoTex, m.userData.cx, m.userData.cy);
    m.material.dispose(); m.material = mat;
    terrainMats.set(`${m.userData.cx},${m.userData.cy}`, mat);
  }
  for (const c of world.terrain.children) if (!world.chunks.includes(c)) c.material = c.name === 'groundRing' ? makeRingMaterial() : new THREE.MeshLambertMaterial({ color: 0x46523c });
  // the OSM water module (water.js, window.WATER) draws the Inn as a mesh: then no colour-based mask (waterMap.b stays 0 -> the
  // shader's water branch is never taken, no double glint)
  if (window.WATER && HEIGHT_LO.data) waterUniform.value = heightAndSky(HEIGHT_LO);
  setTimeout(() => { try { if (!window.WATER) buildWaterMask(); } catch (e) { console.warn('water mask', e); } }, 50);
  if (LOOK && window.WATER && Q.get('skyvis') !== '0') bakeSkyVis(world, HEIGHT_LO).then(t => { if (t) { ctx.renderer.initTexture(t); waterUniform.value = t; } }).catch(e => console.warn('sky visibility', e));
  setTimeout(() => buildForestMap(forestUniform).catch(e => console.warn('forest map', e)), 60);   // canopy.js
  chunkPhotoInit();
  ctx.chunkPhotos = photo;
  ctx.onQualityChange?.push(() => { for (const m of terrainMats.values()) if (m.defines.detQ !== detQOf()) { m.defines = terrainDefines(); m.needsUpdate = true; } });
  setTimeout(() => { try { makeDetailTextures(); } catch (e) { console.warn("detail textures", e); } }, 120);
  ctx.onQualityChange?.push(() => {
    const a = anisoOf();
    if ([...hiTextures].some(t => t.anisotropy !== a)) for (const it of photo.list) if (it.state) dropChunkPhoto(it);   // reload (no CPU copies)
  });

  // clouds: volumetric (default) | the old impostor sprites (?clouds=sprites) | none (?clouds=0); live: ctx.clouds.mode
  cloudMode = Q.get('clouds') === 'sprites' ? 'sprites' : Q.get('clouds') === '0' ? 'off' : 'vol';
  if (cloudMode === 'sprites') makeCumulus(); else if (cloudMode === 'vol') vol = new VolClouds();
  ctx.clouds = { get mode() { return cloudMode; }, set mode(m) { if (m === 'sprites' && !cu.mesh) makeCumulus(); if (m === 'vol' && !vol) { vol = new VolClouds(); if (pipe) { pipe.vol = vol; pipe.setSize(); } } cloudMode = m; }, get vol() { return vol; } };
  initShadows();
  if (Q.get('post') !== '0') setupPost(); else { post = false; vol?.setSize(Math.round(innerWidth * ctx.renderer.getPixelRatio()), Math.round(innerHeight * ctx.renderer.getPixelRatio())); ctx.render = () => { vol?.prepare(ctx.renderer); renderShadows(); ctx.renderer.render(ctx.scene, ctx.camera); }; }
  updateEnv(); consumeEnvDirty();

  ctx.input.onPress(code => {
    if (code === 'KeyT') ctx.showMsg(`🌅 ${cycleTimeOfDay()}`, 1.6);
  });
  if (Q.get('hud') === '0') {
    const st = document.createElement('style');
    st.textContent = '#hud,#labels,#stats,#mission,#msg,#minimap,#warn,#credits{display:none!important}';
    document.head.appendChild(st);
  }
}

export function update(dt, now) {
  const { camera, renderer } = ctx;
  timeUniform.value = now;
  if (dbgCam) {
    const p = ctx.world.ll2world(dbgCam.lat, dbgCam.lon);
    camera.position.set(p.x, dbgCam.alt, p.z);
    camera.rotation.set(dbgCam.pitch * DEG, -dbgCam.hdg * DEG, 0, 'YXZ');
    camera.updateMatrixWorld();
  }
  pumpChunkPhotos(dt);
  updateShadows(dt);
  // environment map after time-of-day changes (throttled)
  envT -= dt;
  if (envT <= 0 && consumeEnvDirty()) { updateEnv(); envT = 0.4; }
  ctx.scene.environmentIntensity = timeOfDay.envIntensity;
  const q = ctx.quality, lvl = typeof q === 'string' ? q : q?.clouds ?? q?.level ?? 'high';
  const [frac, storm] = cuMix();
  if (cloudMode === 'sprites') updateCumulus(lvl, now); else if (cu.mesh) cu.mesh.visible = false;
  if (vol) { vol.setQuality(lvl); vol.active = cloudMode === 'vol' && frac > 0.002; }
  if (cloudShadow.on !== (cloudMode === 'vol')) { cloudShadow.on = cloudMode === 'vol'; refreshAtmosphere(); }
  if (!post) return;
  clouds.setScale(lvl === 'low' ? 0.5 : lvl === 'medium' ? 0.75 : 1);
  clouds.enabled = ATM_UNIFORMS.atmWx.value.w - (cloudMode === 'vol' ? storm : 0) > 0.001;   // the overcast sheet only runs in overcast weather (a broken storm deck is volumetric)
  renderer.toneMappingExposure += (timeOfDay.exposure - renderer.toneMappingExposure) * Math.min(1, dt * 3);
  // sun glare
  const U = flare.uniforms;
  _o.copy(camera.position).addScaledVector(SUN_DIR, 1000).project(camera);
  camera.getWorldDirection(_v);
  const front = _v.dot(SUN_DIR) > 0.05;
  const target = front ? sunVisibility() : 0;
  sunVisSm += (target - sunVisSm) * Math.min(1, dt * 10);
  const onScr = Math.max(0, 1 - Math.max(0, Math.max(Math.abs(_o.x), Math.abs(_o.y)) - 1) * 2.5);
  U.uVis.value = sunVisSm * onScr * (front ? 1 : 0);
  U.uSun.value.set(_o.x * 0.5 + 0.5, _o.y * 0.5 + 0.5);
  U.uSunCol.value.set(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b);
  // light shafts (postfx FINAL_FS): sun in front, on or near the screen, above the horizon, not on 'low'
  if (U.uRays) U.uRays.value = RAYS_ON && lvl !== 'low' && front ? Math.max(0, 1 - Math.max(0, Math.max(Math.abs(_o.x), Math.abs(_o.y)) - 1) * 1.3)
    * Math.min(1, Math.max(0, SUN_DIR.y * 12 + 0.3)) * (1 - (timeOfDay.nightFactor || 0)) : 0;
  // one grade for every time of day (the presets differ by light, not by grading): saturation, contrast, split tone, vignette
  const wg = ctx.weather?.grade;   // weather: { sat, tint: [r, g, b] }
  U.uGrade.value.set((LOOK ? 1 : 0.97) * (wg?.sat ?? 1), 1.05, LOOK ? 0.18 : 0.3, 0.14);
  if (wg) U.uTint.value.fromArray(wg.tint);
  // bloom threshold in exposed units: only what ends up really bright on screen blooms, whatever the preset exposure
  pipe.bloom.threshold = 2.0 / Math.max(0.3, renderer.toneMappingExposure);
  // auto exposure key (exposed mean luminance the pipeline steers towards, 40 % strength, clamped 0.72..1.4): follows the
  // night factor, so every preset's typical view stays at its hand-tuned exposure and only deviations from it adapt
  // (looking into the bright sky / a dark valley, overcast weather)
  U.uAuto.value.x = 0.22 * Math.exp(-1.75 * timeOfDay.nightFactor);
}
