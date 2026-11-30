// Cascaded sun shadows (used by graphics.js; not an OPTIONAL module of its own).
//
// 2-3 stable cascades in ONE depth atlas (DepthTexture with hardware compare -> sampler2DShadow, 5 bilinear PCF taps).
// Each cascade is the bounding sphere of a slice of the view frustum (rotation-invariant size), its centre snapped to the
// shadow-map texel grid in light space -> no shimmer while the camera moves or turns.
// Casters: every Mesh with castShadow (jet, buildings, trees, bridges, traffic ...) - found by a scan twice a second and
// tagged with a render layer, so the shadow cameras only see them. Each caster draws with a depth-only twin of its own
// material (same vertex shader incl. the module's onBeforeCompile - instanced trees, sinking buildings - but a trivial
// fragment shader), back faces of closed meshes (no acne on lit faces). Trees only go into the first two cascades,
// buildings use their simple far-LOD boxes in the last cascade; that cascade is refreshed every second frame.
// Receivers: every lit built-in material that has the atmosphere uniforms (ATM_U, see sky.js) - the patched three.js
// lights chunk multiplies the direct light of the sun (directional light 0) by tjSunShadow(); the terrain and water
// shaders call it next to their terrain sun-shadow atmSunVis(). Ambient / sky light is never shadowed.
//   quality.shadows (bool), quality.shadowCascades (2|3), quality.shadowMapSize (px per cascade) - applied live.
//   ?shadows=0 disables them (debug).
import { ctx, THREE, DEG } from './ctx.js';
import { ATM_UNIFORMS, SUN_DIR } from './sky.js';

const LAYER = 5, LAYER_TREES = 6;   // caster layers (the main camera only renders layer 0)
const MAXC = 3;
const OFF = new URLSearchParams(location.search).get('shadows') === '0';

// shared uniforms: merged into ATM_UNIFORMS, so every program that gets the atmosphere uniforms also gets these
export const SHADOW_UNIFORMS = {
  tjShadowMap: { value: null },
  tjShMat: { value: [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4()] },   // world -> tile uv (xy) + depth (z)
  tjShSplit: { value: new THREE.Vector4(1, 1, 1, 0) },   // far view depth of cascade 0..2, w = cascade count
  tjShTexel: { value: new THREE.Vector4(1, 1, 1, 0) },   // world size of one texel per cascade, w = strength (0 = off)
  tjShAtlas: { value: new THREE.Vector4(1, 1, 1, 0) },   // 1 / cascades, 1 / tile px, unused x2
  tjCamFwd: { value: new THREE.Vector3(0, 0, -1) },
};
Object.assign(ATM_UNIFORMS, SHADOW_UNIFORMS);

// GLSL: tjSunShadow(world position, world normal) -> 1 lit .. 0 in shadow (already faded by distance and strength)
export const SHADOW_GLSL = /* glsl */`
#ifndef TJ_SHADOW_DEFINED
#define TJ_SHADOW_DEFINED
uniform highp sampler2DShadow tjShadowMap;
uniform mat4 tjShMat[3];
uniform vec4 tjShSplit, tjShTexel, tjShAtlas;
uniform vec3 tjCamFwd;
float tjShTile(int i, vec3 wp, vec3 wn) {
  vec3 p = (tjShMat[i] * vec4(wp + wn * (tjShTexel[i] * 1.4), 1.0)).xyz;
  float m = 2.0 * tjShAtlas.y;
  if (p.x < m || p.y < m || p.x > 1.0 - m || p.y > 1.0 - m || p.z > 1.0) return 1.0;
  vec2 uv = vec2((p.x + float(i)) * tjShAtlas.x, p.y), t = vec2(tjShAtlas.x * tjShAtlas.y, tjShAtlas.y);
  // 4 bilinear compare taps (= 16 depth tests) on a rotated grid: ~3x3 texel soft PCF
  float s = texture(tjShadowMap, vec3(uv + t * vec2(-0.9, -0.35), p.z));
  s += texture(tjShadowMap, vec3(uv + t * vec2(0.35, -0.9), p.z));
  s += texture(tjShadowMap, vec3(uv + t * vec2(0.9, 0.35), p.z));
  s += texture(tjShadowMap, vec3(uv + t * vec2(-0.35, 0.9), p.z));
  return s * 0.25;
}
float tjSunShadow(vec3 wp, vec3 wn) {
  if (tjShTexel.w <= 0.0) return 1.0;
  float d = dot(wp - cameraPosition, tjCamFwd);
  int n = int(tjShSplit.w);
  float far = tjShSplit[n - 1];
  if (d >= far || d < 0.0) return 1.0;
  int i = d < tjShSplit.x ? 0 : (d < tjShSplit.y ? 1 : 2);
  float s = tjShTile(i, wp, wn);
  float b = smoothstep(tjShSplit[i] * 0.82, tjShSplit[i], d);   // blend into the next cascade near the edge
  if (b > 0.0 && i + 1 < n) s = mix(s, tjShTile(i + 1, wp, wn), b);
  return mix(1.0, s, tjShTexel.w * (1.0 - smoothstep(far * 0.78, far, d)));
}
#endif
`;

// ---- receivers: patch the three.js light loop once (before any lit program compiles). Directional light 0 is the sun
// (sky.js adds it first; the hangar scene has its own lights but the strength is 0 while it renders).
{
  const SC = THREE.ShaderChunk;
  if (!SC.lights_pars_begin.includes('TJ_SHADOW_DEFINED')) {
    SC.lights_pars_begin += `\n#ifdef ATM_U\n${SHADOW_GLSL}\n#endif\n`;
    SC.lights_fragment_begin = SC.lights_fragment_begin
      .replace('IncidentLight directLight;', `IncidentLight directLight;
#ifdef ATM_U
	float tjShVis = 1.0;
	#if NUM_DIR_LIGHTS > 0
	if ( dot( geometryNormal, directionalLights[ 0 ].direction ) > 0.0 )   // faces turned away get no sun anyway
		tjShVis = tjSunShadow( cameraPosition + geometryPosition * mat3( viewMatrix ), normalize( geometryNormal * mat3( viewMatrix ) ) );
	#endif
#endif`)
      .replace('getDirectionalLightInfo( directionalLight, directLight );', `getDirectionalLightInfo( directionalLight, directLight );
		#if defined( ATM_U ) && ( UNROLLED_LOOP_INDEX == 0 )
		directLight.color *= tjShVis;
		#endif`);
  }
}

// ---- depth-only caster materials
const DEPTH_FS = 'void main() { gl_FragColor = vec4(1.0); }';
const flipSide = s => (s === THREE.FrontSide ? THREE.BackSide : s === THREE.BackSide ? THREE.FrontSide : THREE.DoubleSide);
const plainDepth = new Map();   // side -> shared material for materials without their own shader hooks
const depthOf = new WeakMap();  // source material -> depth twin
const hasOwnHook = m => m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile;
function depthMaterial(src) {
  let d = depthOf.get(src);
  if (d) return d;
  const side = src.shadowSide ?? flipSide(src.side);
  if (!hasOwnHook(src)) {
    d = plainDepth.get(side);
    if (!d) {
      d = new THREE.MeshBasicMaterial({ colorWrite: false, fog: false, side });
      d.onBeforeCompile = sh => { sh.fragmentShader = DEPTH_FS; };
      d.customProgramCacheKey = () => 'tjsh-plain';
      plainDepth.set(side, d);
    }
  } else {
    // own vertex hooks (instanced trees, sinking buildings ...): clone the material so the vertex shader is identical
    d = src.clone();
    Object.assign(d, { colorWrite: false, fog: false, side, transparent: false, depthWrite: true, depthTest: true });
    const key = 'tjsh|' + src.customProgramCacheKey();
    d.onBeforeCompile = function (sh, r) { src.onBeforeCompile.call(this, sh, r); sh.fragmentShader = DEPTH_FS; };
    d.customProgramCacheKey = () => key;
    d.userData = { ...src.userData, atmWrapped: true };
  }
  depthOf.set(src, d);
  return d;
}

// depth atlas: hardware-compare depth texture; the colour attachment is never written (colorWrite off): smallest format
function depthTarget(w, h) {
  const dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  dt.compareFunction = THREE.LessEqualCompare;
  dt.minFilter = dt.magFilter = THREE.LinearFilter;
  return new THREE.WebGLRenderTarget(w, h, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: true, depthTexture: dt, generateMipmaps: false });
}

const _lastL = new THREE.Vector3();
// ---- state
const S = {
  on: false, n: 0, size: 0, rt: null, dummy: null, cams: [], splits: [0, 0, 0], texel: [1, 1, 1], casters: [], scanT: 0,
  frame: 0, strength: 0, lodPairs: [], stats: { casters: 0, ms: 0 }, treeCascades: 1, lazyLast: true, dbg: { skip: -1 },
};
const _c = new THREE.Vector3(), _f = new THREE.Vector3(), _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3();
const _m = new THREE.Matrix4(), _bias = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);

S.lightMoved = L => { const m = _lastL.distanceToSquared(L) > 1e-8; _lastL.copy(L); return m; };
function splitsFor(q) { return q.shadowCascades >= 3 ? [90, 650, 3400] : [240, 2900]; }
function configure(q = ctx.quality || {}) {
  const want = !OFF && q.shadows !== false && !!q.shadows;
  const n = want ? Math.min(MAXC, Math.max(1, q.shadowCascades || 2)) : 0;
  const max = ctx.renderer.capabilities.maxTextureSize;
  const size = want ? Math.min(q.shadowMapSize || 2048, Math.floor(max / n)) : 0;
  if (want === S.on && n === S.n && size === S.size && SHADOW_UNIFORMS.tjShadowMap.value) return;
  S.rt?.depthTexture?.dispose(); S.rt?.dispose(); S.rt = null;
  S.on = want; S.n = n; S.size = size;
  SHADOW_UNIFORMS.tjShTexel.value.w = 0;
  if (!want) {
    // the sampler2DShadow must always see a depth texture with compare mode (else every lit draw fails with
    // GL_INVALID_OPERATION): a cleared 1x1 one while shadows are off
    if (!S.dummy) {
      S.dummy = depthTarget(1, 1);
      const r = ctx.renderer, prev = r.getRenderTarget();
      r.setRenderTarget(S.dummy); r.clear(); r.setRenderTarget(prev);
    }
    SHADOW_UNIFORMS.tjShadowMap.value = S.dummy.depthTexture;
    return;
  }
  S.rt = depthTarget(n * size, size);
  const dt = S.rt.depthTexture;
  S.rt.scissorTest = true;
  SHADOW_UNIFORMS.tjShadowMap.value = dt;
  S.treeCascades = Math.min(n, 2);   // instanced trees: not into the 3.4 km cascade of 'high' (sub-texel there)
  S.lazyLast = true; S.valid = 0;
  const sp = splitsFor(q);
  S.splits = sp;
  SHADOW_UNIFORMS.tjShSplit.value.set(sp[0], sp[1] ?? sp[0], sp[2] ?? sp[1] ?? sp[0], n);
  SHADOW_UNIFORMS.tjShAtlas.value.set(1 / n, 1 / size, 0, 0);
  while (S.cams.length < MAXC) { const c = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); c.matrixAutoUpdate = false; S.cams.push(c); }
  S.scanT = 0;
}

// casters: tag with the shadow layer (trees separately: only the near cascades)
function scan() {
  const list = [];
  ctx.scene.traverse(o => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    // unlit bits (nav lights, glow, decals: MeshBasicMaterial) are skipped: tiny, but one draw call each per cascade
    const cast = o.castShadow && mats.every(m => m && !m.transparent && m.depthWrite !== false && m.visible !== false && !m.isMeshBasicMaterial);
    const trees = o.userData.shadowLayer === 'trees';
    o.layers.disable(LAYER); o.layers.disable(LAYER_TREES);
    if (cast) { o.layers.enable(trees ? LAYER_TREES : LAYER); list.push(o); }
  });
  S.casters = list; S.stats.casters = list.length;
  // buildings.js LOD pairs (same cell centre): the outer cascades draw the simple 'far' boxes (~40 % of the triangles)
  const far = new Map(); S.lodPairs = [];
  for (const o of list) if (o.userData.variant === 'far' && o.userData.center) far.set(o.userData.center.x + ',' + o.userData.center.z, o);
  for (const o of list) if (o.userData.variant === 'near' && o.userData.center) {
    const f = far.get(o.userData.center.x + ',' + o.userData.center.z);
    if (f) S.lodPairs.push(o, f);
  }
  precompile(list);
}
// compile the depth twins of new casters in parallel (KHR_parallel_shader_compile) instead of stalling their first frame.
// Same program variant as the shadow pass: no lights, scene environment, rendering into a target (no tone mapping).
const compiled = new WeakSet();
let tmpScene = null;
function precompile(list) {
  const r = ctx.renderer, todo = list.filter(o => !compiled.has(o.material));
  if (!todo.length || !S.rt) return;
  tmpScene ??= new THREE.Scene();
  tmpScene.environment = ctx.scene.environment;
  const prev = r.getRenderTarget();
  r.setRenderTarget(S.rt);
  for (const o of todo) {
    const m = o.material;
    o.material = Array.isArray(m) ? m.map(depthMaterial) : depthMaterial(m);
    try { r.compileAsync(o, S.cams[0], tmpScene).catch(() => {}); } catch (e) { /* compiles on first use */ }
    o.material = m; compiled.add(m);
  }
  r.setRenderTarget(prev);
}

// fit cascade i to the view-depth slice [n0, n1]: bounding sphere, texel-snapped centre
function fit(i, n0, n1, cam, L, ext) {
  const tanH = Math.tan(cam.fov * DEG / 2), k2 = tanH * tanH * (1 + cam.aspect * cam.aspect);
  const zc = Math.min(n1, (n0 + n1) * (1 + k2) / 2);
  const R = Math.sqrt(Math.max((zc - n0) ** 2 + n0 * n0 * k2, (n1 - zc) ** 2 + n1 * n1 * k2)) * 1.02;
  cam.getWorldDirection(_f);
  _c.copy(cam.position).addScaledVector(_f, zc);
  // light basis (z towards the sun), same for every cascade
  _z.copy(L); _x.set(0, 1, 0).cross(_z); if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0); _x.normalize(); _y.crossVectors(_z, _x);
  const texel = 2 * R / S.size;
  const cx = _c.dot(_x), cy = _c.dot(_y);
  _c.addScaledVector(_x, Math.floor(cx / texel) * texel - cx).addScaledVector(_y, Math.floor(cy / texel) * texel - cy);
  const sc = S.cams[i], depth = 2 * R + ext;
  sc.left = -R; sc.right = R; sc.top = R; sc.bottom = -R; sc.near = 0; sc.far = depth;
  sc.updateProjectionMatrix();
  sc.matrix.makeBasis(_x, _y, _z).setPosition(_c.x + L.x * (R + ext), _c.y + L.y * (R + ext), _c.z + L.z * (R + ext));
  sc.matrixWorld.copy(sc.matrix); sc.matrixWorldInverse.copy(sc.matrix).invert();
  // receiver matrix: world -> tile uv + depth, minus a depth bias of ~1 texel
  _m.multiplyMatrices(sc.projectionMatrix, sc.matrixWorldInverse).premultiply(_bias);
  const bias = texel * 1.0 / depth;
  _m.elements[14] -= bias;   // z' = z - bias (row 3 of the last column)
  SHADOW_UNIFORMS.tjShMat.value[i].copy(_m);
  S.texel[i] = texel;
}

export function initShadows() {
  configure();
  ctx.onQualityChange?.push(q => configure(q));
  ctx.shadows = { glsl: SHADOW_GLSL, uniforms: SHADOW_UNIFORMS, state: S, layer: LAYER, configure, scan, warm: warmShadows, render: () => renderShadows() };
}

// per frame (graphics.update): strength 0 until render() runs (the hangar renders its own scene instead)
export function updateShadows(dt) {
  SHADOW_UNIFORMS.tjShTexel.value.w = 0;
  if (!S.on) return;
  if ((S.scanT -= dt) <= 0) { S.scanT = 0.5; scan(); }
}

// pipeline warm-up (main.js precompile, inside perf.warmDraw: every object visible, no culling): draw all casters once with
// their depth twins into an 8x8 corner of the atlas, so the first real cascade frame creates no GPU pipeline state
export function warmShadows() {
  if (!S.on || !S.rt) return;
  scan();
  const { renderer, scene } = ctx, sc = S.cams[0] || new THREE.OrthographicCamera();
  for (const o of S.casters) { _saved.push(o.material); o.material = Array.isArray(o.material) ? o.material.map(depthMaterial) : depthMaterial(o.material); }
  const prevRT = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
  try {
    renderer.autoClear = false;
    S.rt.viewport.set(0, 0, 8, 8); S.rt.scissor.set(0, 0, 8, 8);
    renderer.setRenderTarget(S.rt);
    sc.layers.set(LAYER); sc.layers.enable(LAYER_TREES);
    renderer.render(proxyScene(scene), sc);
  } finally {
    for (let k = 0; k < S.casters.length; k++) S.casters[k].material = _saved[k];
    _saved.length = 0; S.valid = 0;
    renderer.autoClear = prevAuto; renderer.setRenderTarget(prevRT);
  }
}

// last cascade: the near-LOD building cells (3 km) cast with their simple far twin
const _swapped = [];
function lodSwap(on) {
  if (!on) { for (let k = 0; k < _swapped.length; k += 2) { _swapped[k].visible = true; _swapped[k + 1].visible = false; } _swapped.length = 0; return; }
  const P = S.lodPairs;
  for (let k = 0; k < P.length; k += 2) {
    const n = P[k], f = P[k + 1];
    if (!n.visible || f.visible) continue;
    n.visible = false; f.visible = true; _swapped.push(n, f);
  }
}

// render the cascades for ctx.camera; call right before the main scene render
// The cascades render a proxy scene that shares the main scene's children array: three.js keeps the light setup per scene,
// and the shadow cameras see no lights (caster layers only). Rendering ctx.scene itself would flip the light-state
// version twice per frame, which makes three.js re-derive the program parameters + cache key of EVERY lit material every
// frame (~1 MB of garbage per frame -> frequent GC pauses). Same environment -> same depth-twin programs as before.
const _saved = [];
let proxy = null;
function proxyScene(scene) {
  if (!proxy) { proxy = new THREE.Scene(); proxy.matrixWorldAutoUpdate = false; proxy.matrixAutoUpdate = false; }
  proxy.children = scene.children;   // shared array (never mutated through the proxy)
  proxy.environment = scene.environment; proxy.fog = scene.fog; proxy.background = null;
  return proxy;
}
// fresh = the caller already ran scene.updateMatrixWorld() this frame (postfx.js: one scene-graph update per frame, not two)
export function renderShadows(fresh = false) {
  if (!S.on || !S.rt) return;
  const el = Math.asin(Math.max(-1, Math.min(1, SUN_DIR.y))) / DEG;
  const strength = Math.max(0, Math.min(1, (el + 1) / 3.5)) * (ctx.timeOfDay?.nightFactor > 0.8 ? 0 : 1);
  if (strength <= 0 || !S.casters.length) { S.valid = 0; return; }
  const t0 = performance.now();
  const { renderer, scene, camera } = ctx;
  // the light never comes from below ~4° (grazing maps alias badly; the terrain shadow sweep handles the true sun)
  const L = new THREE.Vector3(SUN_DIR.x, Math.max(SUN_DIR.y, Math.sin(4 * DEG)), SUN_DIR.z).normalize();
  const ext = Math.min(3000, Math.max(400, 160 / Math.max(Math.tan(Math.asin(L.y)), 0.05)));
  camera.updateMatrixWorld();
  // the last (largest) cascade is refreshed every second frame (its texels are metres wide; the near ones carry the motion)
  S.frame++;
  const moved = S.lightMoved(L), lastI = S.n - 1, skipLast = S.n > 1 && S.lazyLast && (S.frame & 1) && S.valid === S.n && !moved;
  let n0 = camera.near;
  for (let i = 0; i < S.n; i++) { if (!(i === lastI && skipLast)) fit(i, n0, S.splits[i], camera, L, ext); n0 = S.splits[i] * 0.82; }
  // draw: swap in the depth twins, only caster layers, one viewport + scissor per cascade
  for (const o of S.casters) {
    _saved.push(o.material);
    o.material = Array.isArray(o.material) ? o.material.map(depthMaterial) : depthMaterial(o.material);
  }
  const prevRT = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevAutoUpd = scene.matrixWorldAutoUpdate;
  const prevBg = scene.background;
  renderer.autoClear = false; scene.background = null;
  if (!fresh) scene.updateMatrixWorld();
  scene.matrixWorldAutoUpdate = false;
  const shScene = proxyScene(scene);
  try {
    for (let i = 0; i < S.n; i++) {
      if ((i === lastI && skipLast) || i === S.dbg.skip) continue;
      const sc = S.cams[i], sz = S.size;
      S.rt.viewport.set(i * sz, 0, sz, sz); S.rt.scissor.set(i * sz, 0, sz, sz);
      renderer.setRenderTarget(S.rt);
      renderer.clear(false, true, false);
      sc.layers.set(LAYER); if (i < S.treeCascades) sc.layers.enable(LAYER_TREES);
      if (i === Math.max(1, S.n - 1)) lodSwap(true);   // last cascade (texels of metres): simple building boxes
      renderer.render(shScene, sc);
    }
  } finally {
    lodSwap(false);
    for (let k = 0; k < S.casters.length; k++) S.casters[k].material = _saved[k];
    _saved.length = 0;
    scene.matrixWorldAutoUpdate = prevAutoUpd; scene.background = prevBg;
    renderer.autoClear = prevAuto; renderer.setRenderTarget(prevRT);
  }
  const U = SHADOW_UNIFORMS;
  U.tjShTexel.value.set(S.texel[0], S.texel[1], S.texel[2], strength);
  camera.getWorldDirection(U.tjCamFwd.value);
  S.strength = strength; S.valid = S.n;
  S.stats.ms = performance.now() - t0;
}
