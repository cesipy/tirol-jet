// Lock-on homing missiles, target drones that drop flares, smoke trails and explosions.
// Optional module (auto-loaded by main.js): export init() + update(dt, now).
// Keys: X / Enter = fire missile (no lock ahead + bandit on the six = over-the-shoulder shot), Tab / Shift+Tab = next /
// previous target, Y = target nearest the gun cross.
import { ctx, THREE, DEG } from './ctx.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const V3 = THREE.Vector3;
// ---- tuning
const MAX_STOCK = 8, RELOAD_T = 6, FIRE_CD = 0.3;
const SEEK_COS = Math.cos(30 * DEG), KEEP_COS = Math.cos(35 * DEG), SEEK_RANGE = 8000, LOCK_TIME = 1.0;
const PN_N = 4, MAX_ACC = 30 * 9.81, DROP_T = 0.2, BOOST_T = 2.4, BOOST_ACC = 260, VMAX = 850, LIFE = 12, FUSE = 15;
const GIMBAL_COS = Math.cos(65 * DEG), DECOY_P = 0.11, DECOY_COS = Math.cos(30 * DEG);
// retargeting: a guided missile that lost its target (killed by another missile, decoy burnt out, overshoot, left the seeker)
// searches its own seeker cone for a new one: ≤ RETGT_RANGE, terrain line of sight, not already chased by another of our
// missiles (unless nothing else is left), not a flare; at most RETGT_MAX times per missile, and only with enough life + speed
const RETGT_COS = Math.cos(35 * DEG), RETGT_RANGE = 4500, RETGT_MAX = 2, RETGT_SCAN = 0.1, RETGT_MIN_LIFE = 2, RETGT_MIN_V = 250;
// over-the-shoulder (OTS) shot at a bandit behind the jet (IRIS-T style lock-on-after-launch): the jet's sensors (MAWS /
// datalink) track an air target in the rear hemisphere (> REAR_ANG off the nose, REAR_MIN..REAR_MAX m, terrain LOS) for
// REAR_TRACK s -> "OTS RDY"; X then launches a missile that pulls a thrust-vectored turn (≤ OTS_ACC while the motor burns,
// aerodynamic MAX_ACC after burn-out) back towards the bandit and switches to normal proportional navigation once the bandit
// is within OTS_CAPT of its nose. While turning, the motor's energy goes into the turn (induced drag): speed ≤ OTS_VMAX,
// so the turn stays tight (60 g at 300 m/s ≈ 2 rad/s, ~1.6 s for a dead-six shot).
const REAR_COS = Math.cos(100 * DEG), REAR_MIN = 250, REAR_MAX = 4500, REAR_TRACK = 0.6;
const REAR_KIND = { drone: true, fighter: true, ace: true, bomber: true, heli: true };   // air targets (missiles.js drones + combat.js)
const OTS_ACC = 60 * 9.81, OTS_CAPT = Math.cos(25 * DEG), OTS_VMAX = 300;
const FLARE_MAX = 6, FLARE_REGEN = 30, REJOIN_T = 8;   // drone flare supply, seconds per recharged flare
const PYLON = [new V3(-4.6, -0.5, 2.6), new V3(4.6, -0.5, 2.6)];
// debug/test only: ?msltest#free parks a drone in front of the plane and auto-fires two missiles;
// ?msltest=N additionally runs the missile simulation N× per frame (fast-forward for slow headless renderers) and logs events.
const TEST = /msltest/.test(location.search), TEST_SUB = +(location.search.match(/msltest=(\d+)/) || [])[1] || 1;
const tlog = TEST ? (...a) => console.log('[msl]', ...a) : () => {};

// ---- temporaries (no allocations in hot loops)
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _e = new V3(), _f = new V3(), _u = new V3(), _r = new V3();
const _q = new THREE.Quaternion(), _m4 = new THREE.Matrix4(), NEGZ = new V3(0, 0, -1);
const rnd = (a, b) => a + Math.random() * (b - a);
const night = () => THREE.MathUtils.clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
const canUse = () => ctx.plane.alive && !ctx.plane.onGround && !ctx.plane.doomed;   // no lock / launch while taxiing on the runway / after integrity 0
// allocation-free version of ctx.toScreen (CSS px), writes into o
const _sv = new V3(), SCR = { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 };
function proj(p, w, h, o = SCR) {
  const cam = ctx.camera;
  _sv.copy(p).applyMatrix4(cam.matrixWorldInverse);
  o.behind = _sv.z > 0; o.cx = _sv.x; o.cy = -_sv.y; o.dist = _sv.length();
  _sv.applyMatrix4(cam.projectionMatrix);
  o.x = (_sv.x + 1) / 2 * w; o.y = (1 - _sv.y) / 2 * h; return o;
}

// ---- state
let stock = MAX_STOCK, reloadT = 0, fireCd = 0, side = 0, kills = 0, simT = 0, prevAlive = true, toneT = 0, testT = 0;
const railCd = [0, 0];
const lock = { tgt: null, t: 0, locked: false, manual: false, lockedT: 0, vis: false };
let scanT = 0;
const rear = { tgt: null, t: 0, ready: false, toneT: 0, scanT: 0 };   // bandit in the rear hemisphere (OTS shot)

// =====================================================================
// Particle system: one THREE.Points ring buffer for smoke trails, fireballs, flare sparks.
// Per particle: start pos, initial velocity (decays with drag), birth time, life, size start/end, colour, alpha,
// glow (0 = normal smoke, 1 = additive fire that cools into smoke over coolT seconds).
// Premultiplied-alpha blending (ONE, ONE_MINUS_SRC_ALPHA) lets additive and normal particles share one draw call.
// =====================================================================
// Ring buffer capacity: MAXP at high quality; ctx.quality (performance module, optional) can shrink the active part.
const MAXP = 22000;
let pCap = MAXP;
// particle budget factor 0.3..1 from ctx.quality: accepts {particles: number|bool|'low'..}, {level:'low'..} or a plain string
function particleQ() {
  const q = ctx.quality; if (!q) return 1;
  const lv = s => (s === 'low' ? 0.4 : s === 'medium' || s === 'med' ? 0.7 : 1);
  if (typeof q === 'string') return lv(q);
  const p = q.particles;
  if (typeof p === 'number') return THREE.MathUtils.clamp(p > 2 ? p / MAXP : p, 0.3, 1);
  if (typeof p === 'string') return lv(p);
  if (p === false) return 0.4;
  return lv(q.level ?? q.name ?? q.preset);
}
let partQ = 1;
const pPos = new Float32Array(MAXP * 3), pVel = new Float32Array(MAXP * 3), pData = new Float32Array(MAXP * 4),
  pCol = new Float32Array(MAXP * 4), pMisc = new Float32Array(MAXP * 3);
for (let i = 0; i < MAXP; i++) { pData[4 * i] = -1e6; pData[4 * i + 1] = 1; pMisc[3 * i + 2] = 1; }
let pHead = 0, pFrameStart = 0, pEmitted = 0, pGeo, pMat, pAttrs, pPts;
// Draw range: only slots 0..pUsed-1 can hold particles (pUsed = high-water mark of the ring: the whole ring once it has
// wrapped). When nothing was emitted for longer than the longest particle life, every particle has expired: the ring
// restarts at slot 0 and the Points object is hidden, so an idle sky costs no vertex work at all.
let pUsed = 0, pDrawN = -1, pLastT = -1e9, pMaxLife = 0;
function emit(birth, x, y, z, vx, vy, vz, life, s0, s1, r, g, b, a, glow, coolT, drag) {
  const i = pHead; pHead = (pHead + 1) % pCap; pEmitted++;
  if (i >= pUsed) pUsed = i + 1;
  if (birth > pLastT) pLastT = birth;
  if (life > pMaxLife) pMaxLife = life;
  let k = 3 * i;
  pPos[k] = x; pPos[k + 1] = y; pPos[k + 2] = z; pVel[k] = vx; pVel[k + 1] = vy; pVel[k + 2] = vz;
  pMisc[k] = glow; pMisc[k + 1] = coolT; pMisc[k + 2] = drag;
  k = 4 * i;
  pData[k] = birth; pData[k + 1] = life; pData[k + 2] = s0; pData[k + 3] = s1;
  pCol[k] = r; pCol[k + 1] = g; pCol[k + 2] = b; pCol[k + 3] = a;
}
function flushParticles() {
  if (!pEmitted) return;
  for (const at of pAttrs) {
    at.clearUpdateRanges();
    const n = at.itemSize;
    if (pEmitted < pCap) {
      if (pFrameStart + pEmitted <= pCap) at.addUpdateRange(pFrameStart * n, pEmitted * n);
      else { at.addUpdateRange(pFrameStart * n, (pCap - pFrameStart) * n); at.addUpdateRange(0, (pEmitted - (pCap - pFrameStart)) * n); }
    }
    at.needsUpdate = true;
  }
  pFrameStart = pHead; pEmitted = 0;
}
function setDrawN(n) {   // draw slots 0..n-1 only; nothing to draw -> hide the Points object
  if (n === pDrawN || !pGeo) return;
  pDrawN = n; pGeo.setDrawRange(0, n); pPts.visible = n > 0;
}
function updateDrawRange() {   // once per frame, right after flushParticles()
  if (pUsed && !pEmitted && simT - pLastT > pMaxLife) { pUsed = 0; pHead = 0; pFrameStart = 0; }   // all expired: restart the ring
  setDrawN(pUsed);
}
function clearParticles() {
  for (let i = 0; i < MAXP; i++) pData[4 * i] = -1e6;
  pHead = 0; pFrameStart = 0; pUsed = 0; pEmitted = MAXP; flushParticles(); pEmitted = 0;
  setDrawN(0);
}
function applyQuality() {
  const q = particleQ(); if (q === partQ) return;
  partQ = q; pCap = Math.round(MAXP * q); clearParticles();
}
function smokeTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128; const x = c.getContext('2d');
  for (let i = 0; i < 14; i++) {
    const a = Math.random() * 6.28, r = Math.random() * 26, px = 64 + Math.cos(a) * r, py = 64 + Math.sin(a) * r, rr = 22 + Math.random() * 22;
    const g = x.createRadialGradient(px, py, 0, px, py, rr);
    g.addColorStop(0, 'rgba(255,255,255,0.32)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  }
  x.globalCompositeOperation = 'destination-in';
  const m = x.createRadialGradient(64, 64, 20, 64, 64, 63); m.addColorStop(0, 'rgba(0,0,0,1)'); m.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = m; x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.needsUpdate = true; return t;
}
function buildParticles() {
  pGeo = new THREE.BufferGeometry();
  const mk = (arr, n) => { const a = new THREE.BufferAttribute(arr, n); a.setUsage(THREE.DynamicDrawUsage); return a; };
  pAttrs = [mk(pPos, 3), mk(pVel, 3), mk(pData, 4), mk(pCol, 4), mk(pMisc, 3)];
  pGeo.setAttribute('position', pAttrs[0]); pGeo.setAttribute('aVel', pAttrs[1]); pGeo.setAttribute('aData', pAttrs[2]);
  pGeo.setAttribute('aCol', pAttrs[3]); pGeo.setAttribute('aMisc', pAttrs[4]);
  const uniforms = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
    uTime: { value: 0 }, uHot: { value: HOT }, uPx: { value: 500 }, uMaxPt: { value: 256 }, uWind: { value: new V3(1.2, 0.6, 0.6) }, uTex: { value: null },
  }]);
  uniforms.uTex.value = smokeTexture();
  pMat = new THREE.ShaderMaterial({
    uniforms, fog: true, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    vertexShader: /* glsl */`
      attribute vec3 aVel; attribute vec4 aData; attribute vec4 aCol; attribute vec3 aMisc;
      uniform float uTime, uPx, uMaxPt; uniform vec3 uWind;
      varying vec4 vCol; varying float vGlow, vCool, vRot;
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      void main() {
        float age = uTime - aData.x, t = age / aData.y;
        if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
        float k = aMisc.z;
        vec3 p = position + aVel * ((1.0 - exp(-k * age)) / k) + uWind * age;
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        float sz = aData.z + (aData.w - aData.z) * (1.0 - exp(-4.0 * t)) / 0.98168;
        gl_PointSize = min(sz * uPx / max(-mvPosition.z, 0.5), uMaxPt);
        float cool = aMisc.y > 0.0 ? smoothstep(0.0, aMisc.y, age) : 1.0;
        vGlow = aMisc.x * (1.0 - cool); vCool = cool;
        vCol = vec4(aCol.rgb, aCol.a * pow(1.0 - t, 1.4));
        vRot = fract(sin(dot(position.xz, vec2(12.9898, 78.233))) * 43758.5453) * 6.2832;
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
        vec3 hot = mix(vec3(1.0, 0.92, 0.7), vec3(1.0, 0.38, 0.07), clamp(vCool * 1.8, 0.0, 1.0)) * uHot;
        vec3 col = mix(hot, vCol.rgb, smoothstep(0.25, 1.0, vCool));
        gl_FragColor = vec4(col, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
        gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - vGlow));
      }`,
  });
  const pts = new THREE.Points(pGeo, pMat); pts.frustumCulled = false; pts.renderOrder = 5;
  ctx.scene.add(pts); pPts = pts; setDrawN(0);   // nothing emitted yet: draw nothing until the first puff
  try { const r = ctx.renderer.getContext().getParameter(ctx.renderer.getContext().ALIASED_POINT_SIZE_RANGE); uniforms.uMaxPt.value = Math.min(r[1], 512); } catch (e) { /* keep default */ }
}

// ---- sprite textures
function glowTexture(stops) {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32); stops.forEach(([o, s]) => g.addColorStop(o, s));
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
}
const glowTex = glowTexture([[0, 'rgba(255,255,255,1)'], [0.18, 'rgba(255,235,190,0.95)'], [0.45, 'rgba(255,150,50,0.35)'], [1, 'rgba(255,90,0,0)']]);
const ringTex = glowTexture([[0, 'rgba(255,255,255,0)'], [0.72, 'rgba(255,255,255,0)'], [0.86, 'rgba(255,255,255,0.7)'], [0.93, 'rgba(255,255,255,0.25)'], [1, 'rgba(255,255,255,0)']]);
// Emissive colours are HDR (linear values far above 1): the bloom pass (graphics.js) only picks up luminance above ~1.4,
// full strength from ~2.6. Tone mapping stays on, so the highlights roll off instead of clipping. Glow sprites keep fog:false.
const hdr = (r, g, b, k) => new THREE.Color().setRGB(r, g, b).multiplyScalar(k);
const HOT = 5;   // white-hot -> orange fire in the particle shader (motor flame, decoy flares, fireball); a little more at night, see sim()
const glowMat = color => new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
const flareMat = glowMat(hdr(1.0, 0.68, 0.34, 5));         // missile exhaust flare (sprite at the tail)
const droneGlowMat = glowMat(hdr(1.0, 0.69, 0.35, 2.2));   // drone engine glow: unchanged, stays dim

// ---- explosion flashes + shock rings (pooled sprites)
const fxSprites = [];
let fxIdx = 0;
function fxSprite(pos, kind, size) {
  const s = fxSprites[fxIdx]; fxIdx = (fxIdx + 1) % fxSprites.length;
  s.sp.position.copy(pos); s.sp.visible = true; s.t = 0; s.kind = kind; s.size = size;
  s.sp.material.map = kind === 'ring' ? ringTex : glowTex; s.max = kind === 'ring' ? 0.7 : 0.22;
  if (kind === 'ring') s.sp.material.color.setScalar(1);
  else s.sp.material.color.setRGB(1.0, 0.84, 0.58).multiplyScalar(4.5 * (1 + 0.5 * night()));   // warm-white HDR flash -> bloom
}
// one pooled point light for explosion flashes (lights up terrain / smoke, stronger at dusk)
let boomLight = null, boomLightT = 1, boomLightI = 0;
function flashLight(pos, scale) {
  if (!boomLight) return;
  const cd = ctx.camera.position.distanceTo(pos);
  if (boomLightT < 0.25 && cd > ctx.camera.position.distanceTo(boomLight.position)) return;   // keep the nearer one
  boomLight.position.copy(pos); boomLightT = 0;
  boomLightI = 4e5 * scale * (0.35 + 1.4 * night());
}
function updateBoomLight(dt) {
  if (!boomLight) return;
  boomLightT += dt;
  boomLight.intensity = boomLightT < 0.6 ? boomLightI * Math.exp(-boomLightT * 7) : 0;
}
function updateFxSprites(dt) {
  for (const s of fxSprites) {
    if (!s.sp.visible) continue;
    s.t += dt; const k = s.t / s.max;
    if (k >= 1) { s.sp.visible = false; continue; }
    if (s.kind === 'ring') { s.sp.scale.setScalar(s.size * (0.08 + 0.92 * Math.sqrt(k))); s.sp.material.opacity = 0.55 * (1 - k); }
    else { s.sp.scale.setScalar(s.size * (0.6 + 0.6 * k)); s.sp.material.opacity = 1 - k * k; }
  }
}

// big explosion: flash, shock ring, fireball that cools into dark smoke, sparks, sound
export function boom(pos, scale = 1, ground = false) {
  const nf = night();
  fxSprite(pos, 'flash', 70 * scale * (1 + 0.4 * nf)); fxSprite(pos, 'ring', 260 * scale);
  flashLight(pos, scale);
  const n = Math.round(22 * scale * partQ);
  for (let i = 0; i < n; i++) {
    _e.set(rnd(-1, 1), rnd(-0.6, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(15, 70) * scale);
    emit(simT, pos.x, pos.y, pos.z, _e.x, _e.y, _e.z, rnd(1.6, 3), 7 * scale, rnd(26, 40) * scale,
      0.09, 0.085, 0.08, 0.95, 1, rnd(0.35, 0.8), 2.4);
  }
  for (let i = 0; i < 10 * scale * partQ; i++) {
    _e.set(rnd(-1, 1), rnd(0, 1), rnd(-1, 1)).multiplyScalar(18 * scale);
    const g = ground ? 0.42 : 0.2;
    emit(simT, pos.x, pos.y, pos.z, _e.x, _e.y + 6, _e.z, rnd(5, 8), 14 * scale, rnd(45, 70) * scale,
      g, g * 0.95, g * 0.88, 0.55, 0, 0, 1.2);
  }
  ctx.fx.explode(pos, Math.round(50 * scale), 6, 0xffcc77, 130 * scale);
  if (ctx.audio.at) { ctx.audio.at(pos, 'explosion', scale); return; }   // positional, distance-delayed (audio.js)
  const d = ctx.camera.position.distanceTo(pos), vol = Math.max(0.06, 1 - d / 9000);
  const snd = () => { ctx.audio.burst(1.8 * Math.min(scale, 1.3), 380, 'lowpass', 0.95 * vol); ctx.audio.burst(0.45, 1400, 'bandpass', 0.4 * vol); };
  if (d > 400) setTimeout(snd, Math.min(d / 340, 5) * 1000); else snd();
}

// =====================================================================
// Meshes
// =====================================================================
const merge = list => mergeGeometries(list.map(g => (g.index ? g.toNonIndexed() : g)));
const flat = (pts, depth) => {
  const s = new THREE.Shape(); s.moveTo(pts[0][0], pts[0][1]); pts.slice(1).forEach(p => s.lineTo(p[0], p[1]));
  const g = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: false }); g.deleteAttribute('uv');
  g.rotateX(Math.PI / 2); return g;
};
const noUv = g => { g.deleteAttribute('uv'); return g; };
const MAT = {};
let missileGeoWhite, missileGeoDark, missileGeoGlow;
function buildMissileGeos() {
  const w = [];
  w.push(noUv(new THREE.CylinderGeometry(0.14, 0.14, 2.9, 10)).rotateX(Math.PI / 2));
  for (let k = 0; k < 4; k++) {
    w.push(noUv(new THREE.BoxGeometry(0.025, 0.3, 0.45)).translate(0, 0.28, 1.15).rotateZ(k * Math.PI / 2 + Math.PI / 4));
    w.push(noUv(new THREE.BoxGeometry(0.02, 0.16, 0.22)).translate(0, 0.21, -0.95).rotateZ(k * Math.PI / 2 + Math.PI / 4));
  }
  missileGeoWhite = merge(w);
  missileGeoDark = merge([
    noUv(new THREE.ConeGeometry(0.14, 0.5, 10)).rotateX(-Math.PI / 2).translate(0, 0, -1.7),
    noUv(new THREE.CylinderGeometry(0.145, 0.145, 0.08, 10)).rotateX(Math.PI / 2).translate(0, 0, -1.2),
    noUv(new THREE.CylinderGeometry(0.12, 0.1, 0.12, 10, 1, true)).rotateX(Math.PI / 2).translate(0, 0, 1.5),
  ]);
  missileGeoGlow = noUv(new THREE.CircleGeometry(0.1, 10)).translate(0, 0, 1.53);
  MAT.white = new THREE.MeshStandardMaterial({ color: 0xf2f2ee, roughness: 0.45, metalness: 0.1 });
  MAT.dark = new THREE.MeshStandardMaterial({ color: 0x4a4d52, roughness: 0.5, metalness: 0.5 });
  MAT.glow = new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.53, 0.16, 5.5), fog: false });   // motor nozzle: HDR orange-white
  MAT.rail = new THREE.MeshStandardMaterial({ color: 0x5a6068, roughness: 0.6, metalness: 0.4 });
}
function buildMissileMesh(withRail) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(missileGeoWhite, MAT.white), new THREE.Mesh(missileGeoDark, MAT.dark));
  const glow = new THREE.Mesh(missileGeoGlow, MAT.glow); g.add(glow); g.userData.glow = glow;
  if (withRail) { const r = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.28, 1.9), MAT.rail); r.position.y = 0.26; g.add(r); glow.visible = false; }
  return g;
}
let droneGeos;
function buildDroneGeos() {
  const orange = [
    noUv(new THREE.CylinderGeometry(0.55, 0.72, 6.6, 10)).rotateX(Math.PI / 2),
    noUv(new THREE.ConeGeometry(0.55, 2.4, 10)).rotateX(-Math.PI / 2).translate(0, 0, -4.5),
    flat([[3.9, 0.9], [4.6, 1.2], [4.6, 2.0], [3.9, 2.0]], 0.16).translate(0, 0.02, 0),
    flat([[-3.9, 0.9], [-4.6, 1.2], [-4.6, 2.0], [-3.9, 2.0]], 0.16).translate(0, 0.02, 0),
  ];
  const white = [
    flat([[0, -1.6], [3.9, 0.9], [3.9, 2.0], [-3.9, 2.0], [-3.9, 0.9]], 0.14),
    noUv(new THREE.BoxGeometry(0.12, 1.9, 1.3)).translate(0, 0.95, 0).rotateZ(0.62).translate(0.4, 0.4, 3.0),
    noUv(new THREE.BoxGeometry(0.12, 1.9, 1.3)).translate(0, 0.95, 0).rotateZ(-0.62).translate(-0.4, 0.4, 3.0),
  ];
  const dark = [
    noUv(new THREE.CylinderGeometry(0.42, 0.38, 2.8, 10)).rotateX(Math.PI / 2).translate(0, 0.85, 1.7),
    noUv(new THREE.CylinderGeometry(0.3, 0.3, 0.3, 10, 1, true)).rotateX(Math.PI / 2).translate(0, 0.85, 3.2),
  ];
  droneGeos = { orange: merge(orange), white: merge(white), dark: merge(dark) };
  MAT.dOrange = new THREE.MeshStandardMaterial({ color: 0xff5a1a, roughness: 0.5 });
  MAT.dWhite = new THREE.MeshStandardMaterial({ color: 0xe9e9e4, roughness: 0.55 });
  MAT.dDark = new THREE.MeshStandardMaterial({ color: 0x33373d, roughness: 0.6, metalness: 0.4 });
}
function buildDroneMesh() {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(droneGeos.orange, MAT.dOrange), new THREE.Mesh(droneGeos.white, MAT.dWhite), new THREE.Mesh(droneGeos.dark, MAT.dDark));
  const fl = new THREE.Sprite(droneGlowMat); fl.position.set(0, 0.85, 3.6); fl.scale.setScalar(2.2); g.add(fl);
  g.scale.setScalar(1.25);
  return g;
}

// =====================================================================
// Missiles
// =====================================================================
const missiles = [];
const msGroup = new THREE.Group();
const rails = [];
function freeMissile() { for (const m of missiles) if (!m.alive) return m; return null; }

// tg: fire at this target (salvo, weapons.js) instead of the current lock; force: ignore the rail cooldown (salvo ripple).
// Returns true when a missile left the rail.
function fire(tg = null, force = false) {
  const { plane, game } = ctx;
  if (!game.mode || game.paused || !plane.alive || plane.doomed || (fireCd > 0 && !force)) return false;
  if (plane.onGround) { ctx.audio.tone(180, 160, 0.08, 0.06, 'square'); return false; }   // weight-on-wheels interlock
  if (stock <= 0) { ctx.audio.tone(180, 160, 0.12, 0.08, 'square'); ctx.showMsg('<span style="font-size:22px">No missiles – reloading…</span>', 1); return false; }
  const m = freeMissile(); if (!m) return false;
  stock--; fireCd = FIRE_CD; railCd[side] = 0.9;
  m.pos.copy(PYLON[side]).applyQuaternion(plane.q).add(plane.pos);
  side ^= 1;
  m.vel.copy(plane.vel).addScaledVector(plane.up, -7);
  m.dir.copy(plane.fwd);
  m.alive = true; m.t = 0; m.lit = false; m.noticed = false; m.trailT = 0;
  m.target = tg && tg.alive ? tg : lock.locked && lock.tgt && lock.tgt.alive ? lock.tgt : null;
  m.ots = m.tvc = false;
  if (!tg && otsReady()) {   // bandit on our six and no air target locked ahead: over-the-shoulder shot
    m.target = rear.tgt; m.ots = m.tvc = true;
    tlog('OTS launch', rear.tgt.kind, rear.tgt.pos.distanceTo(plane.pos).toFixed(0));
  }
  m.guided = !!m.target; m.retgt = 0; m.scanT = 0;
  m.lastEmit.copy(m.pos); m.prev.copy(m.pos);
  m.g.position.copy(m.pos); m.g.quaternion.copy(plane.q); m.g.visible = true; m.g.userData.glow.visible = false; m.flare.visible = false;
  ctx.audio.burst(0.12, 600, 'lowpass', 0.5);
  ctx.audio.tone(140, 70, 0.25, 0.12, 'triangle');
  ctx.audio.at?.(m.pos, 'launch');
  ctx.audio.radio?.('fox2');   // audio.js de-duplicates: one "Fox Two" per salvo
  ctx.emit('launch', { weapon: 'missile', target: m.target?.kind || null, ots: m.ots, stock });
  if (stock === 0) { ctx.showMsg('<span style="font-size:22px">Last missile away – reloading</span>', 1.4); ctx.audio.radio?.('winchester'); }
  return true;
}
// a hit by one of our missiles; "Splash" on the radio when it killed the target
function hitTarget(tg) {
  const was = tg.alive;
  tg.hit('missile');
  if (was && !tg.alive && tg.kind !== 'flare') ctx.audio.radio?.('splash');
  if (was && tg.kind !== 'flare') ctx.emit('missileHit', { what: tg.kind, kill: !tg.alive });
}

function detonate(m, scale, ground) {
  tlog('detonate t=' + m.t.toFixed(2), 'scale', scale, ground ? 'ground' : '', 'target', m.target?.kind || '-', m.pos.distanceTo(ctx.plane.pos).toFixed(0) + ' m from plane');
  m.alive = false; m.g.visible = false; m.flare.visible = false;
  boom(m.pos, scale, ground);
  // splash damage
  for (const tg of ctx.targets) if (tg.alive && tg.pos.distanceToSquared(m.pos) < (40 + tg.radius) ** 2) hitTarget(tg);
}

// closest distance from point c to segment a->b (dir d normalised, length len); writes closest point into out
function segDist(a, d, len, c, out) {
  const t = THREE.MathUtils.clamp(_d.copy(c).sub(a).dot(d), 0, len);
  out.copy(a).addScaledVector(d, t); return out.distanceTo(c);
}

// buildings (environment.js): sample the path flown this frame in ~5 m steps so fast missiles can't tunnel through houses
function hitsBuilding(m) {
  const n = Math.min(40, Math.ceil(m.prev.distanceTo(m.pos) / 5));
  for (let i = 1; i <= n; i++) if (ctx.buildingHit(_u.copy(m.prev).lerp(m.pos, i / n))) { m.pos.copy(_u); return true; }
  return false;
}

// pick the best new target in the missile's seeker cone (closest to its nose; targets nobody else is chasing first)
function retarget(m, dir, speed) {
  if (m.retgt >= RETGT_MAX || LIFE - m.t < RETGT_MIN_LIFE || speed < RETGT_MIN_V) return;
  let best = null, bs = -1e9;
  for (const tg of ctx.targets) {
    if (!tg.alive || tg.kind === 'flare' || tg.kind === 'player') continue;
    const r = _r.copy(tg.pos).sub(m.pos), d = r.length();
    if (d > RETGT_RANGE || d < 30) continue;
    const c = r.dot(dir) / d; if (c < RETGT_COS) continue;
    let chased = false;
    for (const o of missiles) if (o !== m && o.alive && o.target === tg) { chased = true; break; }
    const score = c - d / RETGT_RANGE * 0.3 - (chased ? 1 : 0) + (tg.kind === 'balloon' ? -0.5 : 0);
    if (score > bs && losClear(m.pos, tg.pos, d)) { bs = score; best = tg; }
  }
  if (!best) return;
  m.target = best; m.retgt++;
  tlog('retarget', best.kind, best.pos.distanceTo(m.pos).toFixed(0));
}
function updateMissile(m, dt) {
  const world = ctx.world;
  m.t += dt; m.prev.copy(m.pos);
  let speed = m.vel.length();
  if (m.t < DROP_T) {
    m.vel.y -= 9.81 * dt;
  } else {
    if (!m.lit) {
      m.lit = true; m.g.userData.glow.visible = true; m.flare.visible = true; m.lastEmit.copy(m.pos);
      ctx.audio.burst(1.4, 1100, 'bandpass', 0.55); ctx.audio.burst(0.5, 3000, 'highpass', 0.25);
    }
    const dir = _f.copy(m.vel).divideScalar(Math.max(speed, 1));
    // thrust / drag
    if (m.t < BOOST_T) speed += BOOST_ACC * dt; else speed -= (6 + speed * speed * 1.2e-5) * dt;
    speed = THREE.MathUtils.clamp(speed, 120, VMAX);
    // guidance: proportional navigation  a = N * Vc * (Ω × r̂),  Ω = (r × v_rel) / |r|²
    const tg = m.target;
    _a.set(0, 0, 0);
    if (tg) {
      if (!tg.alive) { m.target = null; m.ots = false; }
      else {
        const r = _b.copy(tg.pos).sub(m.pos), dist = r.length();
        const vr = _c.copy(tg.vel).sub(m.vel);
        const vc = -r.dot(vr) / dist;
        if (m.ots && r.dot(dir) / dist < OTS_CAPT) {
          // over the shoulder: thrust-vectored max-g turn towards the line of sight (no seeker gimbal / overshoot check yet)
          _a.copy(r).divideScalar(dist).addScaledVector(dir, -r.dot(dir) / dist);
          if (_a.lengthSq() < 1e-6) _a.copy(ctx.plane.up);   // bandit exactly behind the missile: pull "up" relative to the jet
          speed = Math.min(speed, OTS_VMAX);
          _a.setLength((m.t < BOOST_T ? OTS_ACC : MAX_ACC) * Math.min(1, speed / 220));
          if (m.t > LIFE * 0.6) m.ots = false;   // turn never completed: let the normal seeker logic give up
        } else if (r.dot(dir) / dist < GIMBAL_COS || (vc < 0 && dist > 60)) m.target = null;   // target left the seeker / overshot
        else {
          const om = _d.copy(r).cross(vr).divideScalar(dist * dist);
          r.divideScalar(dist);
          _a.copy(om).cross(r).multiplyScalar(PN_N * vc);
          _a.addScaledVector(dir, -_a.dot(dir));                       // lateral only
          _a.y += 9.81 * 0.8;                                           // gravity compensation
          const lim = (m.tvc && m.t < BOOST_T ? OTS_ACC : MAX_ACC) * Math.min(1, speed / 350), al = _a.length();   // TVC while the motor burns (OTS)
          if (al > lim) _a.multiplyScalar(lim / al);
          if (m.ots) { m.ots = false; tlog('OTS captured', dist.toFixed(0)); }
        }
      }
    }
    if (!m.target && m.guided && (m.scanT -= dt) <= 0) { m.scanT = RETGT_SCAN; retarget(m, dir, speed); }
    m.vel.copy(dir).multiplyScalar(speed).addScaledVector(_a, dt);
    m.vel.y -= 9.81 * dt * (m.target ? 0.8 : 0.35);
    m.vel.setLength(speed);
  }
  m.pos.addScaledVector(m.vel, dt);
  m.dir.copy(m.vel).normalize();
  m.g.position.copy(m.pos);
  m.g.quaternion.setFromUnitVectors(NEGZ, m.dir);

  // fuse: segment prev -> pos against targets
  const seg = _e.copy(m.pos).sub(m.prev), len = seg.length();
  if (len > 1e-3) {
    seg.divideScalar(len);
    const tg = m.target;
    if (tg && tg.alive && segDist(m.prev, seg, len, tg.pos, _u) < FUSE + (tg.radius || 0) * 0.5) {
      m.pos.copy(_u); hitTarget(tg); detonate(m, tg.kind === 'flare' ? 0.7 : 1.15); return;
    }
    for (const t2 of ctx.targets) {
      if (!t2.alive || t2.pos.distanceToSquared(m.pos) > (len + 80) ** 2) continue;
      if (segDist(m.prev, seg, len, t2.pos, _u) < t2.radius + 4) { m.pos.copy(_u); hitTarget(t2); detonate(m, 1.15); return; }
    }
  }
  const gh = world.heightAt(m.pos.x, m.pos.z);
  if (m.pos.y < gh) { m.pos.y = gh + 2; detonate(m, 0.9, true); return; }
  if (ctx.buildingHit && m.pos.y - gh < 120 && hitsBuilding(m)) { detonate(m, 0.9, true); return; }
  if (m.t > LIFE) { detonate(m, 0.6); return; }

  // smoke trail: particles every few metres along the tail path, with interpolated birth time
  if (m.lit) {
    const tail = _c.copy(m.pos).addScaledVector(m.dir, 1.8);
    m.flare.position.copy(tail);
    const cd = ctx.camera.position.distanceTo(tail);
    m.flare.scale.setScalar((2.8 + cd * 0.006) * (m.t < BOOST_T ? 1.25 : 0.85) * (0.85 + Math.random() * 0.3));
    const sp = THREE.MathUtils.clamp(speed * 0.005, 1.6, 4.5) / Math.max(0.5, partQ);   // fewer, (already big) puffs on low quality
    const dx = tail.x - m.lastEmit.x, dy = tail.y - m.lastEmit.y, dz = tail.z - m.lastEmit.z, sl = Math.hypot(dx, dy, dz);
    if (sl > 3000) m.lastEmit.copy(tail);
    else if (sl >= sp) {
      const n = Math.floor(sl / sp), boost = m.t < BOOST_T;
      for (let i = 1; i <= n; i++) {
        const f = i * sp / sl;
        emit(simT - dt * (1 - f), m.lastEmit.x + dx * f, m.lastEmit.y + dy * f, m.lastEmit.z + dz * f,
          rnd(-1.5, 1.5), rnd(-1, 1.6), rnd(-1.5, 1.5), rnd(4.2, 6), boost ? 1.8 : 1.4, rnd(9, 14),
          0.88, 0.88, 0.9, boost ? 0.62 : 0.45, 0.7, 0.07, 0.6);
      }
      m.lastEmit.x += dx * n * sp / sl; m.lastEmit.y += dy * n * sp / sl; m.lastEmit.z += dz * n * sp / sl;
    }
  }
}

// =====================================================================
// Flares (heat decoys dropped by drones). Internal targets: {pos, vel, alive, kind:'flare', radius, hit}
// =====================================================================
const flares = [];
function spawnFlare(d) {
  const f = flares.find(f => !f.alive); if (!f) return;
  _f.copy(d.vel).normalize(); _u.set(0, 1, 0).applyQuaternion(d.g.quaternion); _r.crossVectors(_f, _u);
  f.pos.copy(d.pos).addScaledVector(_f, -6);
  f.vel.copy(d.vel).multiplyScalar(0.55).addScaledVector(_u, -rnd(15, 30)).addScaledVector(_r, rnd(-30, 30));
  f.alive = true; f.life = rnd(3.2, 4.2); f.smokeT = 0;
  // decoy: each flare may seduce a missile homing on this drone if the flare is inside the missile's seeker field of view
  for (const m of missiles) {
    if (!m.alive || m.target !== d.target) continue;
    const r = _b.copy(f.pos).sub(m.pos), dist = r.length();
    if (r.dot(m.dir) / dist > DECOY_COS && Math.random() < DECOY_P) { m.target = f; tlog('missile decoyed by flare'); }
  }
  if (ctx.audio.at) ctx.audio.at(f.pos, 'flare');
  else if (ctx.camera.position.distanceToSquared(d.pos) < 2500 ** 2) ctx.audio.burst(0.15, 2500, 'highpass', 0.2);
}
function updateFlares(dt) {
  const fk = 1 + 0.6 * night();
  for (const f of flares) {
    if (!f.alive) continue;
    f.life -= dt; if (f.life <= 0) { f.alive = false; continue; }
    f.vel.y -= 9.81 * 0.5 * dt; f.vel.multiplyScalar(1 - dt * 0.7);
    f.pos.addScaledVector(f.vel, dt);
    const k = Math.min(1, f.life);
    emit(simT, f.pos.x, f.pos.y, f.pos.z, 0, 0, 0, 0.3, 7 * k * fk, 3, 0.8, 0.8, 0.8, 0.9, 1, 0.22, 1);
    if ((f.smokeT -= dt) <= 0) { f.smokeT = 0.05 / partQ; emit(simT, f.pos.x, f.pos.y, f.pos.z, 0, 1, 0, 3, 2, 9, 0.85, 0.85, 0.86, 0.3, 0, 0, 1); }
  }
}

// =====================================================================
// Drones: generic orange target drones flying patrol loops; register in ctx.targets (kind 'drone')
// =====================================================================
const PATROLS = [
  { at: 'Innsbruck', dx: 0, dz: 600, rx: 3200, rz: 1500, rot: 0.15, agl: 1100, shape: 'oval', speed: 165, dir: 1 },
  { at: 'Absam', dx: 0, dz: 1200, rx: 2600, rz: 1400, rot: -0.3, agl: 1500, shape: 'eight', speed: 180, dir: 1 },
  { at: 'Gnadenwald', dx: 0, dz: 1400, rx: 2400, rz: 1300, rot: 0.4, agl: 1700, shape: 'oval', speed: 150, dir: -1 },
  { at: 'Hall in Tirol', dx: -1500, dz: 300, rx: 3800, rz: 900, rot: 0.1, agl: 1000, shape: 'oval', speed: 190, dir: 1 },
  { at: 'Innsbruck', dx: 2500, dz: 400, rx: 4500, rz: 2400, rot: -0.1, agl: 2400, shape: 'eight', speed: 200, dir: -1 },
  { at: 'Rum', dx: 0, dz: 500, rx: 2000, rz: 1800, rot: 0, agl: 1300, shape: 'oval', speed: 160, dir: 1 },
];
const drones = [];
const droneGroup = new THREE.Group();
const debris = [];

function curveXZ(d, th, out) {
  let lx, lz;
  if (d.shape === 'eight') { lx = d.rx * Math.sin(th); lz = 2 * d.rz * Math.sin(th) * Math.cos(th); }
  else { lx = d.rx * Math.cos(th); lz = d.rz * Math.sin(th); }
  const c = Math.cos(d.rot), s = Math.sin(d.rot);
  out.x = d.cx + lx * c - lz * s; out.z = d.cz + lx * s + lz * c; return out;
}
// patrol-curve arc length per unit of the curve parameter at th
function dlAt(d, th) {
  curveXZ(d, th, _r); const x = _r.x, z = _r.z; curveXZ(d, th + 0.001, _r);
  return Math.max(1, Math.hypot(_r.x - x, _r.z - z) / 0.001);
}
// curve parameter nearest to the drone (full scan, or a local search around th)
function nearestTh(d, th, full) {
  let best = th, bd = 1e18;
  const n = full ? 180 : 24, span = full ? Math.PI * 2 : 1200 / dlAt(d, th);
  for (let i = 0; i <= n; i++) {
    const t = full ? i / n * span : th + (i / n - 0.5) * span;
    curveXZ(d, t, _r); const dd = (_r.x - d.pos.x) ** 2 + (_r.z - d.pos.z) ** 2;
    if (dd < bd) { bd = dd; best = t; }
  }
  return best;
}
// ---------------------------------------------------------------------
// Dogfight AI (free mode). Per drone a small state machine:
//   PATROL    – flies its patrol loop (above). Every 0.5 s (staggered) it checks range + terrain line of sight to the player.
//   ENGAGE    – pursuit: tail chase from far (aim point behind the player), lead pursuit inside 1.8 km (aim = gun solution),
//               throttle back against overshoots, guns in a ±4° cone inside 900 m. Registered as an RWR threat.
//   DEFENSIVE – the player sits behind it (< 2.5 km) pointing at it: break turns across the line of sight, jinks/reversals,
//               vertical pulls when fast, dives into the valley (side with lower terrain) when high.
//   EXTEND    – low energy, damaged or tired: unload nose-low away from the player, then re-engage (or return to patrol).
// Point-mass flight: velocity direction rotates towards the wanted direction with a G limit, speed follows a simple
// energy equation (thrust − drag − g·sinγ − induced loss per G), clamped to 600–900 km/h.
// At most DIFF.atk drones are out of PATROL at a time; the second one flies a bracket (offset) approach.
// ---------------------------------------------------------------------
const AI_PATROL = 0, AI_ENGAGE = 1, AI_DEFENSIVE = 2, AI_EXTEND = 3, AI_NAME = ['patrol', 'engage', 'defensive', 'extend'];
const DIFF = {   // ctx.game.difficulty
  easy: { atk: 1, engR: 4000, g: 5.5, acc: 0.2, cd: [2.6, 4.2], lead: 0.75, jink: 0.5, dmg: [4, 6], burst: [0.4, 0.7] },
  normal: { atk: 2, engR: 5000, g: 6.5, acc: 0.33, cd: [1.6, 2.8], lead: 0.9, jink: 0.75, dmg: [4, 8], burst: [0.5, 0.9] },
  hard: { atk: 2, engR: 6000, g: 7.2, acc: 0.45, cd: [1.0, 2.0], lead: 1, jink: 1, dmg: [5, 8], burst: [0.6, 1.0] },
};
const diff = () => DIFF[ctx.game.difficulty] || DIFF.normal;
const DRONE_HP = 3;   // cannon hits to kill; any missile hit / splash kills
const DF_ON = !TEST || /dogfight/.test(location.search);   // the ?msltest missile test keeps the passive drones
const DF_VMIN = 167, DF_VMAX = 250, DF_THRUST = 16, DF_DRAG = DF_THRUST / (DF_VMAX * DF_VMAX), DF_IND = 1.3;
const MIN_AGL = 120, LOOK_AGL = 260;   // hard floor / look-ahead clearance
const GUN_R = 900, GUN_COS = Math.cos(4 * DEG), GUN_KEEP_COS = Math.cos(6 * DEG), BUL_V = 1000, TRACER_RATE = 12, HIT_TOL = 18;
const DEF_R = 2500, TAIL_COS = Math.cos(70 * DEG), POINT_COS = Math.cos(25 * DEG);
const _t1 = new V3(), _t2 = new V3(), _t3 = new V3(), _des = new V3(), _ax = new V3(), _pd = new V3();
let nAtk = 0, pOmega = 0, pdOk = false;
const aiLog = [], aiStats = { bursts: 0, rounds: 0, hits: 0, dmg: 0, minAgl: 1e9, nan: 0 };
function logAi(d, from, to, why, dist) {
  aiLog.push({ t: +simT.toFixed(2), i: d.idx, from: AI_NAME[from], to: AI_NAME[to], why, dist: Math.round(dist) });
  if (aiLog.length > 200) aiLog.shift();
  tlog('drone', d.idx, AI_NAME[from], '->', AI_NAME[to], why);
}
function rwr(d, on) {   // radar-warning registration (threats.js, optional)
  const T = ctx.threats;
  if (on) { if (!d.rwrOn) { d.rwrInfo.guns = false; T?.registerThreat?.(d.rwrId, d.rwrInfo); d.rwrOn = true; } }
  else if (d.rwrOn) { T?.unregisterThreat?.(d.rwrId); d.rwrOn = false; d.rwrInfo.guns = false; }
}
function setAi(d, s, why, dist = 0) {
  const from = d.ai; if (from === s) return;
  if (from === AI_PATROL) {   // into dogfight flight: start from the current velocity
    d.fdir.copy(d.vel).normalize(); d.V = THREE.MathUtils.clamp(d.vel.length(), DF_VMIN, DF_VMAX); d.n = 1; d.lowE = 0;
    let lead = false; for (const o of drones) if (o !== d && o.alive && o.ai !== AI_PATROL && o.role === 0) lead = true;
    d.role = lead ? 1 : 0; d.side = Math.random() < 0.5 ? -1 : 1; nAtk++;
  }
  if (s === AI_PATROL) {   // back to the patrol loop via the existing rejoin steering; speed difference fades out
    d.rejoin = true; d.th = nearestTh(d, d.th, true); d.vy = d.vel.y; d.spdX = d.V - d.speed * d.boost; d.burst = 0; nAtk--;
  }
  logAi(d, from, s, why, dist);
  d.ai = s; d.aiTime = 0; d.safeT = 0; d.lowE = 0; d.jinkT = 0; d.extendT = rnd(6, 9);
  rwr(d, s === AI_ENGAGE);
}
function aiOff(d) { if (d.ai !== AI_PATROL) nAtk--; rwr(d, false); d.ai = AI_PATROL; d.burst = 0; }

// state transitions (once per sim step per drone; LOS sampled every 0.25–0.5 s, staggered)
function aiThink(d, dt, pOk) {
  const P = ctx.plane, D = diff();
  d.aiTime += dt; if (d.engCd > 0) d.engCd -= dt;
  const rel = _t1.copy(P.pos).sub(d.pos), dist = rel.length();
  if ((d.aiT -= dt) <= 0) { d.aiT = d.ai ? 0.25 : 0.5; d.los = pOk && dist < 9000 && losClear(d.pos, P.pos, dist); }
  if (!pOk) { if (d.ai) setAi(d, AI_PATROL, 'player gone', dist); return; }
  d.losLost = d.los ? 0 : d.losLost + dt;
  // player behind this drone (rear 70° cone), close, nose on it
  const fw = d.ai ? d.fdir : _t2.copy(d.vel).normalize();
  const threat = d.los && dist < DEF_R && rel.dot(fw) / dist < -TAIL_COS && -rel.dot(P.fwd) / dist > POINT_COS;
  const far = dist > D.engR * 1.8 || d.losLost > 8;
  switch (d.ai) {
    case AI_PATROL:
      if (d.shape === 'line' || d.evadeT > 0 || d.engCd > 0 || !d.los || nAtk >= D.atk) return;
      if (threat) setAi(d, AI_DEFENSIVE, 'player on tail', dist);
      else if (dist < D.engR) setAi(d, AI_ENGAGE, 'contact', dist);
      return;
    case AI_ENGAGE:
      if (d.hp <= 1) { d.bail = true; setAi(d, AI_EXTEND, 'damaged', dist); }
      else if (threat) setAi(d, AI_DEFENSIVE, 'player on tail', dist);
      else if (far) { d.engCd = 10; setAi(d, AI_PATROL, 'lost contact', dist); }
      else if (d.lowE > 2.5 && d.aiTime > 8 && dist > 600 && dist < 2500) setAi(d, AI_EXTEND, 'low energy', dist);
      else if (d.aiTime > 75) { d.bail = true; setAi(d, AI_EXTEND, 'break off', dist); }
      return;
    case AI_DEFENSIVE:
      if (far) { d.engCd = 10; setAi(d, AI_PATROL, 'escaped', dist); return; }
      if (threat) { d.safeT = 0; return; }
      if ((d.safeT += dt) < 2) return;
      if (d.hp <= 1) { d.bail = true; setAi(d, AI_EXTEND, 'damaged', dist); }
      else if (d.V < 185) setAi(d, AI_EXTEND, 'low energy', dist);
      else setAi(d, AI_ENGAGE, 'reversal', dist);
      return;
    case AI_EXTEND:
      if (threat && dist < 1500) { setAi(d, AI_DEFENSIVE, 'player on tail', dist); return; }
      if (((d.extendT -= dt) > 0 && !(dist > 3000 && d.V > 215)) || (d.V < 215 && d.aiTime < 10)) return;
      if (d.bail) { d.bail = false; d.engCd = 25; setAi(d, AI_PATROL, 'rtb', dist); }
      else if (!far && d.los) setAi(d, AI_ENGAGE, 're-engage', dist);
      else { d.engCd = 8; setAi(d, AI_PATROL, 'lost contact', dist); }
  }
}

// dogfight flight: wanted direction -> G-limited turn -> energy -> terrain / map limits
function dfMove(d, dt) {
  const P = ctx.plane, D = diff(), world = ctx.world, f = d.fdir;
  const rel = _t1.copy(P.pos).sub(d.pos), dist = Math.max(rel.length(), 1);
  let thr = 1, brake = 0, nMax = D.g, climbOk = true;
  if (d.evadeT > 0) {   // missile inbound (reaction + flares above): beam it and dive
    d.evadeT -= dt; _des.copy(d.evDir); _des.y = -0.35; nMax = D.g + 0.5;
  } else if (d.ai === AI_ENGAGE) {
    if (dist > 1800) {   // tail chase: aim at a point behind the player (bracket offset for the second attacker)
      _des.copy(P.pos).addScaledVector(P.fwd, -600).addScaledVector(P.vel, 1.2);
      if (d.role === 1) _des.addScaledVector(P.right, 800 * d.side);
    } else {             // lead pursuit = gun solution  aim = P + (vP − vD)·tof
      const tof = dist / BUL_V;
      _des.copy(P.vel).sub(d.vel).multiplyScalar(tof * D.lead).add(P.pos);
    }
    _des.sub(d.pos).normalize();
    if (dist < 1800) {   // speed control: close in to ~350 m behind, match the player's speed there (no overshoot)
      const vw = P.vel.length() + THREE.MathUtils.clamp((dist - 350) * 0.08, -40, 60);
      thr = THREE.MathUtils.clamp(0.55 + (vw - d.V) * 0.08, 0, 1);
      if (d.V - vw > 20) brake = Math.min(10, (d.V - vw - 20) * 0.3);
    }
    if (dist < 160) { _des.copy(rel).multiplyScalar(-1 / dist); _des.y = Math.abs(_des.y) + 0.6; _des.normalize(); }   // no collisions
  } else if (d.ai === AI_DEFENSIVE) {
    nMax = D.g + 0.5;
    if ((d.jinkT -= dt) <= 0) {   // new break direction: across the line of sight, sometimes reversed, vertical or into the valley
      d.jinkT = rnd(1.2, 2.4) / (0.6 + 0.4 * D.jink);
      const hl = Math.hypot(rel.x, rel.z) || 1, lx = -rel.z / hl, lz = rel.x / hl;
      if (Math.random() < 0.35 * D.jink) d.side = -d.side;   // reversal
      const agl = d.pos.y - world.heightAt(d.pos.x, d.pos.z);
      if (agl > 400) {
        const hA = world.heightAt(d.pos.x + lx * 1500, d.pos.z + lz * 1500), hB = world.heightAt(d.pos.x - lx * 1500, d.pos.z - lz * 1500);
        if (Math.abs(hA - hB) > 150 && Math.random() < 0.7) d.side = hA < hB ? 1 : -1;   // break towards the lower terrain
      }
      const r = Math.random();
      const vy = r < 0.22 * D.jink && d.V > 210 ? 0.85 : agl > 500 ? -0.45 : rnd(-0.1, 0.25);
      d.jink.set(lx * d.side, vy, lz * d.side);
    }
    _des.copy(d.jink).normalize(); climbOk = d.jink.y > 0.8;
  } else {   // EXTEND: unload nose-low away from the player
    const hl = Math.hypot(rel.x, rel.z) || 1;
    _des.set(-rel.x / hl, -0.12, -rel.z / hl).normalize();
  }
  // energy: no zoom climbs when slow (vertical pulls in DEFENSIVE are only started when fast)
  const hl = Math.hypot(_des.x, _des.z), maxClimb = THREE.MathUtils.clamp((d.V - DF_VMIN) / 60, 0.1, 0.9);
  if (!climbOk && hl > 1e-3 && _des.y > maxClimb) { _des.y = maxClimb; _des.normalize(); }
  // map limits: steer back towards the centre
  const lx = world.WM / 2 - 2500, lz = world.DM / 2 - 2500, rx = d.pos.x - (world.X0 + world.X1) / 2, rz = d.pos.z - (world.Z0 + world.Z1) / 2;
  if (Math.abs(rx) > lx) _des.x -= Math.sign(rx) * (Math.abs(rx) - lx) / 600;
  if (Math.abs(rz) > lz) _des.z -= Math.sign(rz) * (Math.abs(rz) - lz) / 600;
  _des.normalize();
  // terrain look-ahead (1.2–6 s along the current velocity): required climb gradient
  let need = -9;
  for (let i = 1; i <= 5; i++) {
    const t = i * 1.2, x = d.pos.x + d.vel.x * t, z = d.pos.z + d.vel.z * t;
    const g = (world.heightAt(x, z) + LOOK_AGL - d.pos.y) / (d.V * t);
    if (g > need) need = g;
  }
  const gNow = (world.heightAt(d.pos.x, d.pos.z) + LOOK_AGL - d.pos.y) / (d.V * 1.2);
  if (gNow > need) need = gNow;
  const dh = Math.hypot(_des.x, _des.z);
  if (need > -1 && _des.y < need * dh) {
    _des.y = Math.min(need, 3) * Math.max(dh, 0.3); _des.normalize();
    if (need > f.y + 0.05) nMax = Math.max(nMax, 8.5);   // terrain: emergency pull
  }
  // G-limited rotation of the flight direction
  const c = THREE.MathUtils.clamp(f.dot(_des), -1, 1), ang = Math.acos(c);
  const om = Math.min(ang * 2.4, nMax * 9.81 / d.V);
  if (ang > 1e-4) {
    _ax.crossVectors(f, _des); let al = _ax.length();
    if (al < 1e-4) { _ax.set(-f.z, 0, f.x); al = _ax.length() || 1; }   // reversal: turn horizontally
    _ax.divideScalar(al); f.applyAxisAngle(_ax, Math.min(om * dt, ang)).normalize();
  }
  d.n = om * d.V / 9.81;
  d.V += (DF_THRUST * thr - DF_DRAG * d.V * d.V - 9.81 * f.y - DF_IND * Math.max(0, d.n - 1) - brake) * dt;
  d.V = THREE.MathUtils.clamp(d.V, DF_VMIN, DF_VMAX);
  d.lowE = d.V < 178 && d.n > 2.5 ? d.lowE + dt : Math.max(0, d.lowE - dt);   // slow AND bleeding energy in a hard turn
  d.vel.copy(f).multiplyScalar(d.V);
  d.pos.addScaledVector(d.vel, dt);
  // hard limits: floor 120 m AGL, map border
  const fl = world.heightAt(d.pos.x, d.pos.z) + MIN_AGL;
  if (d.pos.y < fl) { d.pos.y = fl; if (f.y < 0.05) { f.y = 0.05; f.normalize(); d.vel.copy(f).multiplyScalar(d.V); } }
  d.pos.x = THREE.MathUtils.clamp(d.pos.x, world.X0 + 600, world.X1 - 600); d.pos.z = THREE.MathUtils.clamp(d.pos.z, world.Z0 + 600, world.Z1 - 600);
  d.vy = d.vel.y;
}

// ---- drone cannon: short bursts, pooled HDR tracers; hits are rolled at firing time and must still find the player
const tracers = [];
let trIdx = 0;
function dfGuns(d, dt) {
  const P = ctx.plane, D = diff();
  if (d.burstCd > 0) d.burstCd -= dt;
  const rel = _t1.copy(P.pos).sub(d.pos), dist = rel.length(), tof = dist / BUL_V;
  const aim = _t2.copy(P.vel).sub(d.vel).multiplyScalar(tof).add(rel), cs = aim.dot(d.fdir) / aim.length();
  const can = d.ai === AI_ENGAGE && d.evadeT <= 0 && d.los && dist < GUN_R && dist > 60 && P.alive;
  if (d.burst > 0) {
    if (!can || cs < GUN_KEEP_COS) { d.burst = 0; d.rwrInfo.guns = false; return; }
    d.burst -= dt; d.tracerT -= dt;
    while (d.tracerT <= 0) { d.tracerT += 1 / TRACER_RATE; fireTracer(d, dist, tof, cs, D); }
    if (d.burst <= 0) d.rwrInfo.guns = false;
  } else if (can && cs > GUN_COS && d.burstCd <= 0) {
    d.burst = rnd(D.burst[0], D.burst[1]); d.tracerT = 0; d.burstCd = d.burst + rnd(D.cd[0], D.cd[1]); d.rwrInfo.guns = true;
    aiStats.bursts++; d.shots++;
    if (d.shots === 1 || aiLog.length < 200) logAi(d, d.ai, d.ai, 'guns', dist);
    if (!ctx.audio.at) { const cd = ctx.camera.position.distanceTo(d.pos); if (cd < 3000) ctx.audio.burst(d.burst, 700, 'bandpass', 0.3 * (1 - cd / 3000)); }
  }
}
function fireTracer(d, dist, tof, cs, D) {
  const P = ctx.plane, tr = tracers[trIdx]; trIdx = (trIdx + 1) % tracers.length;
  aiStats.rounds++;
  if ((d.roundN = (d.roundN + 1) % 3) === 0) ctx.audio.at?.(d.pos, 'impact', 0.5);   // distant cannon
  // hit probability: range, the player's turn rate (hard manoeuvring defeats the gun), aim error
  const off = Math.acos(Math.min(1, cs)) / (4 * DEG);
  const pr = D.acc * THREE.MathUtils.clamp((GUN_R - dist) / (GUN_R - 200), 0.15, 1) / (1 + (pOmega / 0.14) ** 2) * THREE.MathUtils.clamp(1 - 0.6 * off, 0.3, 1);
  tr.hit = Math.random() < pr;
  tr.hp.copy(P.pos).addScaledVector(P.vel, tof);   // where the player will be (constant velocity)
  _t3.copy(tr.hp);
  if (!tr.hit) {   // miss: pass 6–35 m beside the predicted point
    _ax.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(6, 35)); _t3.add(_ax);
  }
  tr.m.position.copy(d.pos).addScaledVector(d.fdir, 7);
  tr.v.copy(_t3).sub(tr.m.position).divideScalar(Math.max(tof, 0.05));   // reaches the aim point after tof
  tr.m.quaternion.setFromUnitVectors(NEGZ, _ax.copy(tr.v).normalize());
  tr.m.visible = true; tr.age = 0; tr.hitT = tof; tr.life = 1.6; tr.on = true; tr.src = d;
}
function updateTracers(dt) {
  const P = ctx.plane, world = ctx.world;
  for (const tr of tracers) {
    if (!tr.on) continue;
    tr.age += dt; tr.m.position.addScaledVector(tr.v, dt);
    if (tr.hit && tr.age >= tr.hitT) {
      tr.hit = false;
      if (P.alive && P.pos.distanceTo(_t3.copy(tr.hp).addScaledVector(P.vel, tr.age - tr.hitT)) < HIT_TOL) {
        const D = diff(), amt = Math.round(rnd(D.dmg[0], D.dmg[1]));
        aiStats.hits++; aiStats.dmg += amt;
        ctx.player?.damage?.(amt, 'drone gun', tr.m.position);
        for (let i = 0; i < 8 * partQ + 2; i++) emit(simT, P.pos.x, P.pos.y, P.pos.z, P.vel.x * 0.6 + rnd(-25, 25), P.vel.y * 0.6 + rnd(-25, 25), P.vel.z * 0.6 + rnd(-25, 25), rnd(0.2, 0.45), 1.4, 0.4, 0.9, 0.9, 0.9, 1, 1, 0.3, 3);
        if (ctx.audio.at) ctx.audio.at(P.pos, 'impact', 0.9); else ctx.audio.burst(0.08, 2200, 'bandpass', 0.35);
        tr.on = false; tr.m.visible = false; continue;
      }
    }
    if (tr.age > tr.life || tr.m.position.y < world.heightAt(tr.m.position.x, tr.m.position.z)) { tr.on = false; tr.m.visible = false; }
  }
}
function clearTracers() { for (const tr of tracers) { tr.on = false; tr.m.visible = false; } }

function placeDrone(d, th) {
  d.th = th; d.alive = true; d.hp = DRONE_HP; d.falling = false; d.boost = 1; d.salvo = 0;
  d.flares = FLARE_MAX; d.flareRegen = 0; d.reactT = -1; d.evadeT = 0; d.rejoin = false; d.threat = null; d.off.set(0, 0, 0); d.off0.set(0, 0, 0); d.offV.set(0, 0, 0); d.offT = 1e9; d.vy = 0;
  d.warnT = rnd(2.2, 3.6); d.slow = rnd(0, 0.45);   // per-drone "pilot": warning time before impact, extra reaction delay
  aiOff(d); d.spdX = 0; d.engCd = rnd(3, 8); d.los = false; d.losLost = 0; d.bail = false; d.burstCd = 0; d.shots = 0;
  d.target.alive = true; d.g.visible = true; d.g.rotation.set(0, 0, 0);
  curveXZ(d, th, _a); curveXZ(d, th + 0.01 * d.dir, _b);
  d.pos.set(_a.x, Math.max(d.alt, ctx.world.heightAt(_a.x, _a.z) + 350), _a.z);
  d.vel.set(_b.x - _a.x, 0, _b.z - _a.z).setLength(d.speed); d.pv.copy(d.vel); d.acc.set(0, 0, 0);
  d.g.quaternion.setFromUnitVectors(NEGZ, _f.copy(d.vel).normalize());
}
function spawnDrones() {
  clearDrones();
  for (const P of PATROLS) {
    const c = ctx.world.place(P.at).p;
    const g = buildDroneMesh(); droneGroup.add(g);
    const cx = c.x + P.dx, cz = c.z + P.dz, idx = drones.length;
    const d = { ...P, idx, cx, cz, alt: ctx.world.heightAt(cx, cz) + P.agl, g, pos: g.position, vel: new V3(), pv: new V3(), acc: new V3(), fv: new V3(),
      evDir: new V3(), off: new V3(), off0: new V3(), offV: new V3(),
      ph: Math.random() * 6, spin: 0, respawnT: 0, smokeT: 0, dmgSmokeT: 0,
      // dogfight
      ai: AI_PATROL, aiT: idx * 0.083, aiTime: 0, fdir: new V3(0, 0, -1), V: P.speed, n: 1, lowE: 0, role: 0, side: 1,
      jink: new V3(), jinkT: 0, safeT: 0, extendT: 0, burst: 0, tracerT: 0, roundN: 0, rwrOn: false, rwrId: 'drone' + idx };
    d.rwrInfo = { pos: d.pos, vel: d.vel, kind: 'drone', state: 'lock', guns: false };
    d.target = { pos: g.position, vel: d.vel, radius: 10, alive: true, kind: 'drone', hit: src => damageDrone(d, src) };
    placeDrone(d, Math.random() * 6.28);
    drones.push(d); ctx.targets.push(d.target);
  }
}
function clearDrones() {
  for (const d of drones) aiOff(d);
  nAtk = 0; clearTracers();
  for (let i = ctx.targets.length - 1; i >= 0; i--) if (ctx.targets[i].kind === 'drone') ctx.targets.splice(i, 1);
  droneGroup.clear(); drones.length = 0;
  for (const b of debris) { b.life = 0; b.m.visible = false; }
}
function damageDrone(d, src) {
  if (!d.alive) return;
  d.hp -= src === 'missile' ? 99 : 1;
  if (d.hp > 0) {   // cannon hit: sparks + a puff, the drone now smokes (see updateDrones) and wants to fight back
    ctx.fx.explode(d.pos, 6, 5, 0xffdd88, 25);
    emit(simT, d.pos.x, d.pos.y, d.pos.z, 0, 2, 0, 2.5, 4, 16, 0.2, 0.19, 0.18, 0.7, 0.6, 0.2, 1);
    d.engCd = 0; tlog('drone', d.idx, 'hit by', src, 'hp', d.hp);
    return;
  }
  d.alive = false; d.target.alive = false; d.falling = true; kills++; tlog('drone killed by', src);
  ctx.emit('kill', { what: 'drone', by: src });
  if (d.ai !== AI_PATROL) logAi(d, d.ai, AI_PATROL, 'killed', 0);
  aiOff(d);
  d.fv.copy(d.vel).multiplyScalar(0.7); d.spin = rnd(2, 5) * (Math.random() < 0.5 ? -1 : 1);
  boom(d.pos, src === 'missile' ? 1.3 : 1);
  for (let i = 0, n = 0; i < debris.length && n < 7; i++) {
    const b = debris[i]; if (b.life > 0) continue; n++;
    b.m.position.copy(d.pos); b.m.visible = true; b.life = 9; b.smokeT = 0;
    b.v.copy(d.vel).multiplyScalar(0.5).add(_e.set(rnd(-1, 1), rnd(-0.3, 1), rnd(-1, 1)).multiplyScalar(rnd(20, 70)));
    b.w.set(rnd(-8, 8), rnd(-8, 8), rnd(-8, 8)); b.m.scale.set(rnd(0.6, 2.2), rnd(0.2, 0.6), rnd(0.6, 2.2));
  }
  ctx.audio.tone(520, 880, 0.18, 0.1, 'triangle');
  ctx.showMsg(`<span style="font-size:26px">Drone destroyed · ${kills}</span>`, 1.5);
}
// orientation: coordinated turn (up = lateral accel + gravity); k = acceleration smoothing rate
function orientDrone(d, dt, k) {
  _a.copy(d.vel).sub(d.pv).divideScalar(dt); d.pv.copy(d.vel);
  d.acc.lerp(_a, 1 - Math.exp(-dt * k));
  if (!Number.isFinite(d.acc.x + d.acc.y + d.acc.z)) { if (!aiStats.nan) tlog('drone acc NaN', d.idx, AI_NAME[d.ai], dt, d.vel.x, d.pv.x); d.acc.set(0, 0, 0); aiStats.nan++; }
  _f.copy(d.vel).normalize();
  _u.copy(d.acc); _u.y += 9.81; _u.addScaledVector(_f, -_u.dot(_f));
  if (_u.lengthSq() < 4) { _u.set(0, 1, 0).applyQuaternion(d.g.quaternion); _u.addScaledVector(_f, -_u.dot(_f)); }   // ~0 g (pushover / vertical): keep the current up
  if (!(_u.lengthSq() > 1e-6)) { _u.set(0, 1, 0).addScaledVector(_f, -_f.y); if (!(_u.lengthSq() > 1e-6)) _u.set(1, 0, 0); }
  _u.normalize();
  _r.crossVectors(_f, _u); _u.crossVectors(_r, _f);
  _m4.makeBasis(_r, _u, _e.copy(_f).negate()); _q.setFromRotationMatrix(_m4);
  const gq = d.g.quaternion;
  if (!Number.isFinite(gq.x + gq.y + gq.z + gq.w)) { if (!aiStats.nan) tlog('drone quat NaN', d.idx, AI_NAME[d.ai]); gq.copy(_q); aiStats.nan++; }
  gq.slerp(_q, 1 - Math.exp(-dt * 2 * k));
}
function updateDrones(dt) {
  if (!(dt > 0)) return;
  const world = ctx.world, P = ctx.plane;
  // player state shared by all drones: alive in the air, and its smoothed velocity-vector turn rate (rad/s)
  const pOk = DF_ON && !ctx.tutorialActive && ctx.game.mode === 'free' && P.alive && !P.onGround;
  if (P.alive && P.vel.lengthSq() > 100) {
    _t1.copy(P.vel).normalize();
    if (pdOk) pOmega += (Math.acos(THREE.MathUtils.clamp(_t1.dot(_pd), -1, 1)) / dt - pOmega) * (1 - Math.exp(-dt / 0.3));
    _pd.copy(_t1); pdOk = true;
  } else pdOk = false;
  for (const d of drones) {
    if (!d.alive) {
      if (d.falling) {
        d.fv.y -= 9.81 * dt; d.fv.multiplyScalar(1 - dt * 0.07);
        d.pos.addScaledVector(d.fv, dt); d.vel.copy(d.fv);
        d.g.rotateZ(d.spin * dt); d.g.rotateX(d.spin * 0.25 * dt);
        if ((d.smokeT -= dt) <= 0) {
          d.smokeT = 0.03 / partQ;
          emit(simT, d.pos.x, d.pos.y, d.pos.z, rnd(-3, 3), rnd(-3, 3), rnd(-3, 3), rnd(0.8, 1.2), 5, 9, 0.08, 0.075, 0.07, 0.9, 1, 0.35, 1.5);
          emit(simT, d.pos.x, d.pos.y, d.pos.z, rnd(-2, 2), 2, rnd(-2, 2), rnd(5, 7), 6, rnd(22, 32), 0.12, 0.115, 0.11, 0.5, 0, 0, 1);
        }
        const gh = world.heightAt(d.pos.x, d.pos.z);
        if (d.pos.y < gh + 2) { d.pos.y = gh + 2; boom(d.pos, 0.8, true); d.falling = false; d.g.visible = false; d.respawnT = 25; }
      } else if (d.g.visible === false && (d.respawnT -= dt) <= 0) placeDrone(d, Math.random() * 6.28);
      continue;
    }
    // ---- threat reaction. Drones ignore being locked; they only react when a homing missile is actually inbound
    // and a few seconds from impact (per-drone warning time), after a short per-drone reaction delay, and not always.
    if (d.flares < FLARE_MAX && (d.flareRegen += dt) >= FLARE_REGEN) { d.flares++; d.flareRegen = 0; }
    let inb = null, tgo = 1e9;
    for (const m of missiles) {
      if (!m.alive || !m.lit || m.target !== d.target) continue;
      const r = _b.copy(d.pos).sub(m.pos), dist = r.length(), vc = -r.dot(_c.copy(d.vel).sub(m.vel)) / dist;
      if (vc > 40 && dist / vc < tgo) { tgo = dist / vc; inb = m; }
    }
    if (inb && !inb.noticed && tgo < d.warnT) {
      inb.noticed = true;
      if (d.reactT < 0 && d.evadeT <= 0 && Math.random() < 0.85) { d.reactT = rnd(0.15, 0.6) + d.slow; d.threat = inb; }
    }
    if (d.reactT >= 0 && (d.reactT -= dt) < 0) {
      const m = d.threat;
      if (m && m.alive && m.target === d.target) {
        // break turn: put the missile on the beam (90° to its line of sight), on the side needing the least turn, and dive
        _b.copy(m.pos).sub(d.pos); _b.y = 0; _b.normalize();
        d.evDir.set(-_b.z, 0, _b.x); if (d.evDir.x * d.vel.x + d.evDir.z * d.vel.z < 0) d.evDir.negate();
        d.evadeT = rnd(2.8, 4.2); d.evDive = rnd(15, 45); d.rejoin = false;
        const n = Math.min(d.flares, 2 + Math.floor(Math.random() * 3));
        d.flares -= n; d.salvo = n; d.salvoT = rnd(0, 0.12);
      }
      d.threat = null;
    }
    const evading = d.evadeT > 0;
    d.boost += ((evading ? 1.35 : 1) - d.boost) * (1 - Math.exp(-dt * 1.5));
    if (d.salvo > 0 && (d.salvoT -= dt) <= 0) { spawnFlare(d); d.salvo--; d.salvoT = rnd(0.16, 0.3); }
    // damage smoke: light grey trail after one cannon hit, dark and denser after two
    if (d.hp < DRONE_HP && (d.dmgSmokeT -= dt) <= 0) {
      const heavy = d.hp <= 1, k = heavy ? 0.1 : 0.32;
      d.dmgSmokeT = (heavy ? 0.035 : 0.07) / partQ;
      emit(simT, d.pos.x, d.pos.y, d.pos.z, rnd(-1.5, 1.5), rnd(-1, 2), rnd(-1.5, 1.5), rnd(2.5, 4), heavy ? 3 : 2, rnd(12, 20), k, k * 0.97, k * 0.94, heavy ? 0.7 : 0.4, heavy ? 0.4 : 0, 0.15, 0.8);
    }

    // ---- dogfight AI
    if (DF_ON) aiThink(d, dt, pOk);
    if (d.ai !== AI_PATROL) {
      dfMove(d, dt); dfGuns(d, dt);
      const agl = d.pos.y - world.heightAt(d.pos.x, d.pos.z); if (agl < aiStats.minAgl) aiStats.minAgl = agl;
      orientDrone(d, dt, 6);
      continue;
    }

    // ---- movement (patrol)
    let nx, nz, ny, vyT = 0;
    d.spdX *= Math.exp(-dt * 0.35);   // speed left over from a dogfight fades out
    const spd = d.speed * d.boost + d.spdX;
    if (evading || d.rejoin) {
      // free steering: turn the horizontal heading towards the wanted direction with a g-limit
      let wx, wz, handover = false;
      if (evading) {
        wx = d.evDir.x; wz = d.evDir.z;
        if ((d.evadeT -= dt) <= 0 && d.shape !== 'line') { d.rejoin = true; d.th = nearestTh(d, d.th, true); }
      } else {
        d.th = nearestTh(d, d.th, false);
        const dl = dlAt(d, d.th);
        curveXZ(d, d.th, _a);
        const lat = Math.hypot(d.pos.x - _a.x, d.pos.z - _a.z);
        curveXZ(d, d.th + d.dir * 450 / dl, _b);
        wx = _b.x - d.pos.x; wz = _b.z - d.pos.z;
        curveXZ(d, d.th + d.dir * 20 / dl, _c);   // path tangent here, to check the heading matches before handing over
        const tx = _c.x - _a.x, tz = _c.z - _a.z, cosH = (tx * d.vel.x + tz * d.vel.z) / (Math.hypot(tx, tz) * Math.hypot(d.vel.x, d.vel.z) + 1e-6);
        if (lat < 150 && cosH > 0.88) handover = true;   // close to the patrol path and heading along it
      }
      const hl = Math.hypot(d.vel.x, d.vel.z) || 1, hx = d.vel.x / hl, hz = d.vel.z / hl;
      let ang = Math.atan2(wz, wx) - Math.atan2(hz, hx);
      ang = Math.atan2(Math.sin(ang), Math.cos(ang));
      const maxT = (evading ? 7 : 3.5) * 9.81 / spd * dt, tr = THREE.MathUtils.clamp(ang, -maxT, maxT);
      const c = Math.cos(tr), s = Math.sin(tr), ux = hx * c - hz * s, uz = hx * s + hz * c;
      nx = d.pos.x + ux * spd * dt; nz = d.pos.z + uz * spd * dt;
      if (handover) {   // back to path following: position AND velocity offsets to the path fade out smoothly (no jerk)
        d.rejoin = false;
        const dl = dlAt(d, d.th); d.th += d.dir * spd * dt / dl;
        curveXZ(d, d.th, _a); curveXZ(d, d.th + d.dir * 1 / dl, _c);
        d.off0.set(nx - _a.x, 0, nz - _a.z); d.offT = 0;
        d.offV.set(ux * spd - (_c.x - _a.x) * spd, 0, uz * spd - (_c.z - _a.z) * spd);
      }
      let mh = 0; for (let i = 1; i <= 4; i++) mh = Math.max(mh, world.heightAt(d.pos.x + ux * i * 450, d.pos.z + uz * i * 450));
      const des = evading ? Math.max(d.pos.y - d.evDive, mh + 250) : Math.max(d.alt + 140 * Math.sin(d.th * 2 + d.ph), mh + 300);
      vyT = THREE.MathUtils.clamp((des - d.pos.y) * 0.6, -50, 55);
    } else if (d.shape === 'line') {
      _f.set(d.vel.x, 0, d.vel.z).setLength(spd);
      nx = d.pos.x + _f.x * dt; nz = d.pos.z + _f.z * dt;
    } else {
      const dl = dlAt(d, d.th);
      d.th += d.dir * spd * dt / dl;
      // off(t) = off0·(1 − smoothstep) + offV·t·(1 − t/T)²: continuous position and velocity at handover, zero at T
      d.offT += dt; const x = Math.min(1, d.offT / REJOIN_T), sm = x * x * (3 - 2 * x), q = (1 - x) * (1 - x) * Math.min(d.offT, REJOIN_T);
      d.off.copy(d.off0).multiplyScalar(1 - sm).addScaledVector(d.offV, q);
      curveXZ(d, d.th, _a); nx = _a.x + d.off.x; nz = _a.z + d.off.z;
      let mh = world.heightAt(nx, nz);
      for (let i = 1; i <= 4; i++) { curveXZ(d, d.th + d.dir * i * 450 / dl, _b); mh = Math.max(mh, world.heightAt(_b.x, _b.z)); }
      const des = Math.max(d.alt + 140 * Math.sin(d.th * 2 + d.ph), mh + 300);
      vyT = THREE.MathUtils.clamp((des - d.pos.y) * 0.4, -30, 55);
    }
    d.vy += THREE.MathUtils.clamp(vyT - d.vy, -18 * dt, 18 * dt);   // vertical speed changes smoothly (< 2 G) between flight modes
    ny = d.pos.y + d.vy * dt;
    const floor = world.heightAt(nx, nz) + MIN_AGL;
    if (ny < floor) { ny = floor; d.vy = Math.max(d.vy, (ny - d.pos.y) / dt); }
    d.vel.set((nx - d.pos.x) / dt, (ny - d.pos.y) / dt, (nz - d.pos.z) / dt);
    d.pos.set(nx, ny, nz);
    if (pOk) { const agl = ny - world.heightAt(nx, nz); if (agl < aiStats.minAgl) aiStats.minAgl = agl; }
    orientDrone(d, dt, 2.5);
  }
  for (const b of debris) {
    if (b.life <= 0) continue;
    b.life -= dt; b.v.y -= 9.81 * dt; b.v.multiplyScalar(1 - dt * 0.4);
    b.m.position.addScaledVector(b.v, dt);
    b.m.rotation.x += b.w.x * dt; b.m.rotation.y += b.w.y * dt; b.m.rotation.z += b.w.z * dt;
    if ((b.smokeT -= dt) <= 0) { b.smokeT = 0.06 / partQ; emit(simT, b.m.position.x, b.m.position.y, b.m.position.z, 0, 1, 0, 2.2, 1.5, 7, 0.15, 0.14, 0.13, 0.45, 0.8, 0.25, 1); }
    if (b.life <= 0 || b.m.position.y < world.heightAt(b.m.position.x, b.m.position.z)) { b.life = 0; b.m.visible = false; }
  }
}

// =====================================================================
// Target selection + lock-on seeker.
// The player selects a target (Tab / Shift+Tab through the nearby-target list, Y = target nearest the gun cross).
// With nothing selected, the seeker auto-selects whatever enters its 30° cone closest to the boresight.
// A selection is never switched automatically; it is only dropped when the target dies / goes out of list range
// (or, for an auto-selection, leaves the cone). Lock builds up (~1 s) only while the selected target is inside
// the seeker cone, within range and in terrain line of sight.
// =====================================================================
const LIST_RANGE = 12000, LIST_N = 6;
const tlist = [], tkey = [];   // targets in view (on screen, in front of the jet, terrain LOS), by angle off the nose
function losClear(a, b, d) {
  const n = Math.min(40, Math.max(4, Math.ceil(d / 150))), h = ctx.world.heightAt;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    if (h(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t) > a.y + (b.y - a.y) * t) return false;
  }
  return true;
}
// on screen: in front of the camera and inside its frustum (NDC), and in front of the jet
function onScreen(pos) {
  const cam = ctx.camera, pl = ctx.plane;
  if ((pos.x - pl.pos.x) * pl.fwd.x + (pos.y - pl.pos.y) * pl.fwd.y + (pos.z - pl.pos.z) * pl.fwd.z <= 0) return false;
  _sv.copy(pos).applyMatrix4(cam.matrixWorldInverse); if (_sv.z >= 0) return false;
  _sv.applyMatrix4(cam.projectionMatrix);
  return Math.abs(_sv.x) <= 1 && Math.abs(_sv.y) <= 1;
}
function buildList() {
  const { plane } = ctx, p = plane.pos;
  tlist.length = 0; tkey.length = 0;
  for (const tg of ctx.targets) {
    if (!tg.alive) continue;
    const d = tg.pos.distanceTo(p); if (d > LIST_RANGE || d < 40) continue;
    if (!onScreen(tg.pos) || !losClear(p, tg.pos, d)) continue;
    const k = -_a.copy(tg.pos).sub(p).dot(plane.fwd) / d;   // −cos(angle off the nose): closest to the gun cross first
    let i = tlist.length; tlist.push(tg); tkey.push(k);
    while (i > 0 && tkey[i - 1] > k) { tlist[i] = tlist[i - 1]; tkey[i] = tkey[i - 1]; i--; }
    tlist[i] = tg; tkey[i] = k;
  }
}
// cosine of the angle off the boresight, or -2 if out of seeker range / blocked by terrain
function seekerCos(tg) {
  const { plane } = ctx;
  const r = _a.copy(tg.pos).sub(plane.pos), d = r.length();
  if (d > SEEK_RANGE || d < 40) return -2;
  const c = r.dot(plane.fwd) / d;
  if (c < KEEP_COS || !losClear(plane.pos, tg.pos, d)) return -2;
  return c;
}
function setLock(tg, manual) {
  lock.tgt = tg; lock.t = 0; lock.locked = false; lock.manual = manual; lock.lockedT = 0; toneT = 0;
  const c = seekerCos(tg); lock.vis = c >= SEEK_COS;
}
function dropLock(sound) {
  if (lock.tgt && sound) ctx.audio.tone(520, 300, 0.12, 0.05, 'square');
  lock.tgt = null; lock.t = 0; lock.locked = false; lock.manual = false; lock.vis = false;
}
const selOk = () => { const g = ctx.game; return g.mode && !g.paused && canUse(); };
// Tab / Shift+Tab: next / previous entry of the target list (only targets in view, ordered by angle off the nose)
function cycleTarget(dir) {
  if (!selOk()) return;
  buildList();
  const n = Math.min(LIST_N, tlist.length);
  if (!n) { ctx.audio.tone(300, 300, 0.06, 0.05, 'square'); return; }
  let i = -1; for (let k = 0; k < n; k++) if (tlist[k] === lock.tgt) i = k;
  const nx = tlist[i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n];
  if (nx !== lock.tgt) { setLock(nx, true); ctx.audio.tone(760, 760, 0.04, 0.05, 'square'); }
}
// Y: the target closest to the gun cross (any range up to LIST_RANGE, within 60° of the nose)
function selectBore() {
  if (!selOk()) return;
  const { plane } = ctx;
  let best = null, bc = Math.cos(60 * DEG);
  for (const tg of ctx.targets) {
    if (!tg.alive) continue;
    const r = _a.copy(tg.pos).sub(plane.pos), d = r.length();
    if (d > LIST_RANGE || d < 40) continue;
    const c = r.dot(plane.fwd) / d;
    if (c > bc) { bc = c; best = tg; }
  }
  if (!best) { ctx.audio.tone(300, 300, 0.06, 0.05, 'square'); return; }
  if (best !== lock.tgt) setLock(best, true);
  ctx.audio.tone(760, 760, 0.04, 0.05, 'square');
}
function updateLock(dt) {
  if ((scanT -= dt) <= 0) {
    scanT = 0.1; buildList();
    const tg = lock.tgt;
    if (tg) {
      if (!tg.alive || tg.pos.distanceTo(ctx.plane.pos) > LIST_RANGE) dropLock(true);
      else {
        const c = seekerCos(tg), vis = c >= (lock.t > 0 ? KEEP_COS : SEEK_COS);
        if (!vis && lock.locked) ctx.audio.tone(700, 350, 0.18, 0.05, 'square');   // lock lost
        lock.vis = vis;
        if (!vis && !lock.manual) dropLock(false);            // auto-selection left the cone: free the seeker again
      }
    }
    if (!lock.tgt) {   // auto-acquire: the target in the 30° cone closest to the boresight
      let best = null, bc = SEEK_COS;
      for (const t of tlist) { const c = seekerCos(t); if (c >= bc) { bc = c; best = t; } }
      if (best) setLock(best, false);
    }
  }
  if (lock.tgt && !lock.tgt.alive) dropLock(false);
  if (!lock.tgt) return;
  if (!lock.vis) { lock.t = 0; lock.locked = false; lock.lockedT = 0; return; }
  lock.t += dt;
  if (!lock.locked && lock.t >= LOCK_TIME) { lock.locked = true; toneT = 0; tlog('LOCKED', lock.tgt.kind, lock.tgt.pos.distanceTo(ctx.plane.pos).toFixed(0)); ctx.emit('lock', { what: lock.tgt.kind, dist: lock.tgt.pos.distanceTo(ctx.plane.pos) }); }
  if (lock.locked) lock.lockedT += dt;
  // audio: growl that beeps faster while locking, steady high tone once locked
  if ((toneT -= dt) <= 0) {
    if (!lock.locked) { const p = lock.t / LOCK_TIME; ctx.audio.tone(380 + p * 260, 400 + p * 260, 0.07, 0.05, 'sawtooth'); toneT = 0.24 - 0.17 * p; }
    else { ctx.audio.tone(1250, 1250, 0.15, lock.lockedT < 1.5 ? 0.045 : 0.022, 'square'); toneT = 0.12; }
  }
}

// an OTS shot takes priority unless an air target ahead is in the seeker cone (locking or locked); a balloon / ground lock
// never beats a bandit behind
function otsReady() {
  return rear.ready && !!rear.tgt?.alive && !(lock.vis && lock.tgt?.alive && REAR_KIND[lock.tgt.kind]);
}
// bandit on our six: the closest air target in the rear hemisphere, in range and terrain line of sight
function updateRear(dt) {
  const { plane } = ctx;
  if ((rear.scanT -= dt) <= 0) {
    rear.scanT = 0.1;
    let best = null, bd = REAR_MAX;
    for (const tg of ctx.targets) {
      if (!tg.alive || !REAR_KIND[tg.kind]) continue;
      const r = _a.copy(tg.pos).sub(plane.pos), d = r.length();
      if (d < REAR_MIN || d > bd || r.dot(plane.fwd) / d > REAR_COS) continue;
      if (!losClear(plane.pos, tg.pos, d)) continue;
      best = tg; bd = d;
    }
    if (best !== rear.tgt) { rear.tgt = best; rear.t = 0; rear.ready = false; }
  }
  if (rear.tgt && !rear.tgt.alive) { rear.tgt = null; rear.ready = false; }
  if (!rear.tgt) return;
  rear.t += dt;
  if (!rear.ready && rear.t >= REAR_TRACK) {
    rear.ready = true;
    if (otsReady()) ctx.showMsg?.('<span style="font-size:22px">Bandit on your six – <b>X</b> = over-the-shoulder shot</span>', 1.6);
  }
  // low double chirp while a rear shot is available and nothing is locked ahead (the front lock tone has priority)
  if (otsReady() && !lock.tgt && stock > 0 && (rear.toneT -= dt) <= 0) {
    ctx.audio.tone(520, 520, 0.05, 0.035, 'square'); ctx.audio.tone(430, 430, 0.05, 0.03, 'square');
    rear.toneT = 0.9;
  }
}

// =====================================================================
// HUD + minimap
// =====================================================================
// Look from hud.js (ctx.hudStyle): warm amber, every line / glyph gets a dark halo underneath (no canvas shadows or
// filters), red = LOCKED / danger / empty. The defaults below are the same constants, so without hud.js it looks the same.
const HS = { amber: '#FFD891', dim: 'rgba(255,216,145,0.5)', red: '#FF5A48', halo: 'rgba(24,12,4,0.55)', box: 'rgba(12,21,39,0.62)',
  night: '#0C1527', cream: '#E6DCC4', font: '"Big Shoulders Display", "Arial Narrow", sans-serif' };
let HSsrc = null;   // the ctx.hudStyle object HS was last read from
function style() {
  const s = ctx.hudStyle;
  if (!s || s === HSsrc) return;
  HSsrc = s;
  HS.amber = s.amber ?? HS.amber; HS.dim = s.amberDim ?? HS.dim; HS.red = s.red ?? HS.red; HS.halo = s.halo ?? HS.halo;
  HS.box = s.box ?? HS.box; HS.night = s.night ?? HS.night; HS.cream = s.cream ?? HS.cream; HS.font = s.font ?? HS.font;
}
function stroke2(hx, col, lw) {   // current path as a line: dark halo first, then the colour on top
  hx.lineWidth = lw + 2.4; hx.strokeStyle = HS.halo; hx.stroke();
  hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke();
}
function fill2(hx, col) {   // current path as a solid shape with a thin halo rim
  hx.lineWidth = 3.4; hx.strokeStyle = HS.halo; hx.stroke();
  hx.fillStyle = col; hx.fill();
}
function text2(hx, t, x, y, col) {   // text with a halo outline underneath
  hx.lineWidth = 3; hx.strokeStyle = HS.halo; hx.strokeText(t, x, y);
  hx.fillStyle = col; hx.fillText(t, x, y);
}

const KIND_NAME = { drone: 'DRONE', balloon: 'BALLOON' };
function brackets(hx, x, y, r, L) {   // corner brackets as a path (the caller strokes it)
  hx.beginPath();
  hx.moveTo(x - r, y - r + L); hx.lineTo(x - r, y - r); hx.lineTo(x - r + L, y - r);
  hx.moveTo(x + r - L, y - r); hx.lineTo(x + r, y - r); hx.lineTo(x + r, y - r + L);
  hx.moveTo(x + r, y + r - L); hx.lineTo(x + r, y + r); hx.lineTo(x + r - L, y + r);
  hx.moveTo(x - r + L, y + r); hx.lineTo(x - r, y + r); hx.lineTo(x - r, y + r - L);
}
function drawHud(hx, w, h) {
  const { plane, game, camera } = ctx;
  if (!game.mode || !plane.alive || game.paused || plane.doomed) return;
  style();
  const focal = (h / 2) / Math.tan(camera.fov * DEG / 2);
  const tg = lock.tgt, nList = Math.min(LIST_N, tlist.length);
  hx.lineJoin = hx.lineCap = 'round'; hx.textAlign = 'center'; hx.textBaseline = 'alphabetic';
  // seeker cone
  const bore = proj(_a.copy(plane.pos).addScaledVector(plane.fwd, 2000), w, h);
  if (!bore.behind) {
    hx.globalAlpha = lock.locked ? 0.5 : 0.6; hx.setLineDash([6, 8]);
    hx.beginPath(); hx.arc(bore.x, bore.y, focal * Math.tan(30 * DEG), 0, 7); stroke2(hx, lock.locked ? HS.red : HS.dim, 1.2);
    hx.setLineDash([]); hx.globalAlpha = 1;
  }
  // thin boxes around other targets in range; list members carry their list number (balloons a little dimmer than drones)
  hx.font = `700 12px ${HS.font}`;
  for (const t of ctx.targets) {
    if (!t.alive || t === tg) continue;
    const d = t.pos.distanceTo(plane.pos); if (d > LIST_RANGE) continue;
    const s = proj(t.pos, w, h); if (s.behind || s.x < 0 || s.x > w || s.y < 0 || s.y > h) continue;
    const r = Math.max(6, t.radius * focal / s.dist * 1.2), drone = t.kind === 'drone';
    let li = -1; for (let k = 0; k < nList; k++) if (tlist[k] === t) li = k;
    hx.globalAlpha = li < 0 ? 0.3 : drone ? 1 : 0.65;   // not selectable (terrain in the way / beyond the list): greyed
    hx.beginPath(); hx.rect(s.x - r, s.y - r, 2 * r, 2 * r); stroke2(hx, li < 0 ? HS.dim : HS.amber, 1);
    if (li >= 0) text2(hx, `${li + 1}`, s.x + r + 7, s.y - r + 4, HS.amber);
    if (drone) text2(hx, `${(d / 1000).toFixed(1)}`, s.x, s.y + r + 12, HS.amber);
    hx.globalAlpha = 1;
  }
  // selected target
  if (tg) {
    const s = proj(tg.pos, w, h), d = tg.pos.distanceTo(plane.pos);
    const on = !s.behind && s.x > 0 && s.x < w && s.y > 0 && s.y < h;
    const col = lock.locked ? HS.red : HS.amber;
    if (on) {
      const r = Math.max(10, tg.radius * focal / s.dist * 1.3) + 5;
      if (lock.locked) {
        hx.globalAlpha = 0.16; hx.fillStyle = HS.red; hx.fillRect(s.x - r, s.y - r, 2 * r, 2 * r); hx.globalAlpha = 1;
        hx.beginPath(); hx.rect(s.x - r, s.y - r, 2 * r, 2 * r);
        hx.moveTo(s.x - r - 9, s.y); hx.lineTo(s.x - r, s.y); hx.moveTo(s.x + r, s.y); hx.lineTo(s.x + r + 9, s.y);
        hx.moveTo(s.x, s.y - r - 9); hx.lineTo(s.x, s.y - r); hx.moveTo(s.x, s.y + r); hx.lineTo(s.x, s.y + r + 9);
        stroke2(hx, col, 2.5);
        hx.font = `800 15px ${HS.font}`;
        text2(hx, `LOCK ${(d / 1000).toFixed(2)} KM`, s.x, s.y - r - 14, col);
      } else {
        brackets(hx, s.x, s.y, r, Math.max(5, r * 0.45)); stroke2(hx, col, 2.2);
        hx.font = `700 13px ${HS.font}`;
        text2(hx, `${KIND_NAME[tg.kind] || String(tg.label || tg.name || tg.kind).toUpperCase()} ${(d / 1000).toFixed(1)} KM`, s.x, s.y - r - 8, col);
        if (lock.vis) {   // locking: diamond rotates and shrinks onto the target
          const p = Math.min(1, lock.t / LOCK_TIME), rr = 70 + (r * 1.25 - 70) * p;
          hx.save(); hx.translate(s.x, s.y); hx.rotate(p * Math.PI * 1.5);
          hx.beginPath(); hx.moveTo(0, -rr); hx.lineTo(rr, 0); hx.lineTo(0, rr); hx.lineTo(-rr, 0); hx.closePath(); stroke2(hx, col, 2); hx.restore();
          if (Math.floor(lock.t * 8) % 2) text2(hx, 'LOCKING', s.x, s.y + rr + 14, col);
        } else {
          hx.globalAlpha = 0.75; text2(hx, d > SEEK_RANGE ? 'OUT OF RANGE' : 'POINT NOSE', s.x, s.y + r + 14, col); hx.globalAlpha = 1;
        }
      }
    } else {   // off-screen: arrow at the screen edge pointing towards it
      let dx = s.cx, dy = s.cy; const L = Math.hypot(dx, dy);
      if (L < 1e-3) { dx = 0; dy = 1; } else { dx /= L; dy /= L; }
      const k = Math.min((w / 2 - 50) / Math.max(Math.abs(dx), 1e-6), (h / 2 - 50) / Math.max(Math.abs(dy), 1e-6));
      const x = w / 2 + dx * k, y = h / 2 + dy * k;
      hx.save(); hx.translate(x, y); hx.rotate(Math.atan2(dy, dx));
      hx.beginPath(); hx.moveTo(16, 0); hx.lineTo(-8, -10); hx.lineTo(-3, 0); hx.lineTo(-8, 10); hx.closePath(); fill2(hx, col); hx.restore();
      hx.font = `700 13px ${HS.font}`;
      text2(hx, `${(d / 1000).toFixed(1)} KM`, x - dx * 26, y - dy * 26 + 4, col);
    }
  }
  // bandit on our six: red caret at the bottom of the HUD showing its clock position + range, OTS cue
  if (rear.tgt) {
    const r = _a.copy(rear.tgt.pos).sub(plane.pos), d = r.length();
    // clock face seen from above: 12 = nose (up on the HUD), 3 = right wing, 6 = tail (down). The caret is drawn at +y
    // (6 o'clock) and rotated by ang: screen (−R·sin ang, R·cos ang) = R·(rx, −fx)/|…|, i.e. right of the ring for a bandit right
    const rx = r.dot(plane.right), fx = r.dot(plane.fwd), el = Math.asin(THREE.MathUtils.clamp(r.dot(plane.up) / d, -1, 1));
    const ang = Math.atan2(-rx, -fx);
    const clock = ((Math.round(Math.atan2(rx, fx) / (Math.PI / 6)) + 12) % 12) || 12;
    // bottom centre right of the flight-path marker / MSL status line (they own w/2)
    const cx = w / 2 + 175, cy = h - 150, R = 30, ready = otsReady() && stock > 0;
    const col = ready ? HS.red : HS.amber, blink = Math.floor(performance.now() / 250) % 2;
    hx.globalAlpha = 0.85; hx.beginPath(); hx.arc(cx, cy, R, 0, 7); stroke2(hx, HS.dim, 1.2);
    hx.beginPath(); hx.moveTo(cx, cy - 8); hx.lineTo(cx, cy + 6); hx.moveTo(cx - 8, cy); hx.lineTo(cx + 8, cy); hx.moveTo(cx - 4, cy + 6); hx.lineTo(cx + 4, cy + 6);
    stroke2(hx, HS.dim, 1.2); hx.globalAlpha = 1;   // own jet, nose up
    hx.save(); hx.translate(cx, cy); hx.rotate(ang);
    hx.beginPath(); hx.moveTo(0, R + 12); hx.lineTo(-8, R - 2); hx.lineTo(8, R - 2); hx.closePath(); fill2(hx, col); hx.restore();
    hx.font = `800 14px ${HS.font}`;
    text2(hx, `BANDIT ${clock} O'CLOCK${el > 0.35 ? ' HIGH' : el < -0.35 ? ' LOW' : ''}`, cx, cy + R + 30, col);
    hx.font = `700 12px ${HS.font}`;
    text2(hx, `${(d / 1000).toFixed(1)} KM`, cx, cy + R + 45, col);
    if (ready && blink) { hx.font = `800 15px ${HS.font}`; text2(hx, 'OTS RDY · X', cx, cy - R - 10, HS.red); }
  }
  // own missiles in flight
  for (const m of missiles) {
    if (!m.alive) continue;
    const s = proj(m.pos, w, h); if (s.behind || s.dist < 25) continue;
    hx.beginPath(); hx.arc(s.x, s.y, 4, 0, 7); stroke2(hx, HS.amber, 1.2);
  }
  // target list (left edge): number, type, distance; selected row highlighted (amber fill, red when locked)
  {
    const x0 = 14, y0 = Math.round(h * 0.42), rowH = 16, bw = 158;
    const rows = Math.max(1, nList);
    hx.beginPath(); hx.rect(x0 - 6, y0 - 16, bw, 22 + rows * rowH); hx.fillStyle = HS.box; hx.fill(); stroke2(hx, HS.dim, 1);
    hx.textAlign = 'left'; hx.font = `800 13px ${HS.font}`;
    text2(hx, 'TARGETS', x0, y0, HS.amber);
    hx.textAlign = 'right'; hx.font = `700 11px ${HS.font}`;
    text2(hx, 'TAB/⇧TAB · Y', x0 + bw - 14, y0, HS.dim);
    hx.font = `700 12px ${HS.font}`;
    if (!nList) { hx.textAlign = 'left'; text2(hx, 'NONE IN VIEW', x0, y0 + rowH, HS.dim); }
    for (let k = 0; k < nList; k++) {
      const t = tlist[k], y = y0 + (k + 1) * rowH, sel = t === tg, drone = t.kind === 'drone';
      const col = sel && lock.locked ? HS.red : HS.amber;
      if (sel) { hx.globalAlpha = lock.locked ? 0.3 : 0.2; hx.fillStyle = col; hx.fillRect(x0 - 4, y - 11, bw - 4, rowH - 1); }
      hx.globalAlpha = sel || drone ? 1 : 0.65;
      const d = t.pos.distanceTo(plane.pos);
      hx.textAlign = 'left';
      if (sel) text2(hx, '▶', x0, y, col);
      text2(hx, `${k + 1} ${KIND_NAME[t.kind] || String(t.label || t.name || t.kind).toUpperCase()}`, x0 + 12, y, col);
      hx.textAlign = 'right';
      text2(hx, `${(d / 1000).toFixed(1)} KM`, x0 + bw - 28, y, col);
      if (sel && lock.locked) text2(hx, '◆', x0 + bw - 12, y, col);
      hx.globalAlpha = 1;
    }
    hx.textAlign = 'center';
  }
  // weapon status
  hx.font = `800 16px ${HS.font}`;
  const st = plane.onGround ? 'SAFE' : lock.locked ? 'LOCKED' : lock.tgt ? (lock.vis ? 'LOCKING' : 'SELECTED') : 'NO TARGET';
  text2(hx, `MSL ${stock}/${MAX_STOCK}  ${st}`, w / 2, h - 70, lock.locked || !stock ? HS.red : HS.amber);
  if (stock < MAX_STOCK) {   // reload progress
    const bw = 120, bx = w / 2 - bw / 2;
    hx.fillStyle = HS.halo; hx.fillRect(bx - 1.5, h - 63.5, bw + 3, 6);
    hx.globalAlpha = 0.5; hx.fillStyle = HS.dim; hx.fillRect(bx, h - 62, bw, 3); hx.globalAlpha = 1;
    hx.fillStyle = HS.amber; hx.fillRect(bx, h - 62, bw * reloadT / RELOAD_T, 3);
  }
}
function drawMini(mx, toMini) {
  if (!ctx.game.mode) return;
  style();
  mx.lineJoin = 'round';
  for (const d of drones) {
    if (!d.alive) continue;
    const [x, y] = toMini(d.pos);
    mx.save(); mx.translate(x, y); mx.rotate(Math.atan2(d.vel.x, -d.vel.z));
    mx.fillStyle = d.target === lock.tgt ? HS.red : HS.amber; mx.strokeStyle = HS.night; mx.lineWidth = 1.2;
    mx.beginPath(); mx.moveTo(0, -5); mx.lineTo(4, 4); mx.lineTo(-4, 4); mx.closePath(); mx.fill(); mx.stroke(); mx.restore();
  }
  mx.strokeStyle = HS.cream; mx.fillStyle = HS.cream; mx.lineWidth = 1.5;
  for (const m of missiles) {
    if (!m.alive) continue;
    const [x, y] = toMini(m.pos), [x2, y2] = toMini(_a.copy(m.pos).addScaledVector(m.vel, -1.2));
    mx.beginPath(); mx.moveTo(x2, y2); mx.lineTo(x, y); mx.stroke();
    mx.beginPath(); mx.arc(x, y, 2, 0, 7); mx.fill();
  }
  if (lock.tgt) {
    const [x, y] = toMini(lock.tgt.pos);
    mx.beginPath(); mx.arc(x, y, 6, 0, 7);
    mx.lineWidth = 3.6; mx.strokeStyle = HS.night; mx.stroke();
    mx.lineWidth = 1.5; mx.strokeStyle = lock.locked ? HS.red : HS.amber; mx.stroke();
  }
}

// =====================================================================
// init / update
// =====================================================================
function attachRails() {
  if (!ctx.jet) return;
  for (let i = 0; i < 2; i++) { if (rails[i].parent !== ctx.jet) ctx.jet.add(rails[i]); }
}
function resetAll(mode) {
  stock = MAX_STOCK; reloadT = 0; fireCd = 0; kills = 0; testT = 0; dropLock(false); rear.tgt = null; rear.ready = false; rear.t = 0;
  for (const m of missiles) { m.alive = false; m.g.visible = false; m.flare.visible = false; }
  for (const f of flares) f.alive = false;
  for (const s of fxSprites) s.sp.visible = false;
  clearParticles();
  if (mode === 'free') spawnDrones(); else clearDrones();   // (air combat: combat.js brings its own enemies, wave by wave)
  document.activeElement?.blur?.();
}

export async function init() {
  buildParticles(); buildMissileGeos(); buildDroneGeos();
  ctx.scene.add(msGroup, droneGroup);
  boomLight = new THREE.PointLight(0xffa860, 0, 2600, 2); ctx.scene.add(boomLight);
  for (let i = 0; i < 16; i++) {
    const g = buildMissileMesh(false); g.visible = false; msGroup.add(g);
    const fl = new THREE.Sprite(flareMat); fl.visible = false; msGroup.add(fl);
    missiles.push({ g, flare: fl, alive: false, pos: new V3(), vel: new V3(), dir: new V3(), prev: new V3(), lastEmit: new V3(), t: 0, target: null, ots: false, tvc: false });
  }
  for (let i = 0; i < 2; i++) { const r = buildMissileMesh(true); r.position.copy(PYLON[i]); rails.push(r); }
  attachRails();
  for (let i = 0; i < 48; i++) flares.push({ pos: new V3(), vel: new V3(), alive: false, kind: 'flare', radius: 3, life: 0, smokeT: 0, hit() {} });
  const debGeo = new THREE.BoxGeometry(1, 1, 1);
  for (let i = 0; i < 28; i++) { const m = new THREE.Mesh(debGeo, i % 3 ? MAT.dDark : MAT.dOrange); m.visible = false; ctx.scene.add(m); debris.push({ m, v: new V3(), w: new V3(), life: 0, smokeT: 0 }); }
  // drone cannon tracers (HDR orange-red -> bloom)
  const trGeo = new THREE.BoxGeometry(0.4, 0.4, 22), trMat = new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.42, 0.12, 7), fog: false });
  for (let i = 0; i < 64; i++) { const m = new THREE.Mesh(trGeo, trMat); m.visible = false; m.frustumCulled = false; ctx.scene.add(m); tracers.push({ m, v: new V3(), hp: new V3(), age: 0, hitT: 0, life: 0, hit: false, on: false, src: null }); }
  for (let i = 0; i < 12; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
    sp.visible = false; ctx.scene.add(sp); fxSprites.push({ sp, t: 0, max: 1, kind: 'flash', size: 1 });
  }
  ctx.input.onPress((code, e) => {
    const g = ctx.game; if (!g.mode || g.paused) return;
    // X / Enter: weapons.js owns the button when present (press = one missile at once, keep holding = salvo lock up to 4 targets)
    if (!ctx.salvo && (code === 'KeyX' || code === 'Enter' || code === 'NumpadEnter')) { e?.preventDefault?.(); fire(); }
    if (code === 'Tab') { e?.preventDefault?.(); cycleTarget(e?.shiftKey ? -1 : 1); }
    if (code === 'KeyY') selectBore();
  });
  ctx.resetHooks.push(resetAll);
  ctx.hudHooks.push(drawHud);
  ctx.miniHooks.push(drawMini);
  ctx.statHooks.push(() => {
    if (!ctx.game.mode) return '';
    style();   // amber = selected / locking, red = locked (colours from hud.js via ctx.hudStyle)
    return `<span class="k">MSL</span>${stock}/${MAX_STOCK} ${lock.locked ? `<b style="color:${HS.red}">LOCK</b>` : lock.tgt ? `<b style="color:${HS.amber}">${lock.vis ? '…' : 'SEL'}</b>` : ''}`;
  });
  ctx.statHooks.push(() => ctx.game.mode === 'free' ? `<span class="k">KILL</span>${kills} drone${kills === 1 ? '' : 's'}` : '');
  ctx.missiles = { refill: () => { stock = MAX_STOCK; reloadT = 0; }, fire, boom, drones, missiles, lock, rear,
    // salvo lock (weapons.js): targets in view, seeker cone tests, rails
    inView: () => tlist, inCone: tg => seekerCos(tg) >= SEEK_COS, inKeep: tg => seekerCos(tg) >= KEEP_COS, canUse,
    otsReady, get stock() { return stock; }, max: MAX_STOCK, ai: { log: aiLog, stats: aiStats, names: AI_NAME, tracers, attackers: () => nAtk } };   // debug handle
}

export function update(dt, now) {
  const { game, plane, camera, renderer } = ctx;
  attachRails();
  // rail missiles under the wings (visible while loaded)
  for (let i = 0; i < 2; i++) {
    railCd[i] -= dt;
    rails[i].visible = railCd[i] <= 0 && stock >= (i === side ? 1 : 2);
  }
  if (!game.mode) return;
  applyQuality();
  pMat.uniforms.uPx.value = camera.projectionMatrix.elements[5] * renderer.domElement.height * (ctx.perf?.renderScale ?? 1) * 0.5;
  updateFxSprites(game.paused ? 0 : dt);
  if (game.paused) return;
  const sub = TEST_SUB * (dt > 0.05 ? 2 : 1), sdt = dt / (sub / TEST_SUB);   // (below 20 fps: two half steps, fuses and guidance need them)
  for (let i = 0; i < sub; i++) sim(sdt);
  updateBoomLight(dt);
  flushParticles(); updateDrawRange();
  void now;
}
function sim(dt) {
  const { plane } = ctx;
  simT += dt; pMat.uniforms.uTime.value = simT;
  fireCd -= dt;
  if (plane.alive && !prevAlive) { stock = MAX_STOCK; reloadT = 0; }
  if (!plane.alive && prevAlive) dropLock(false);
  prevAlive = plane.alive;
  if (stock < MAX_STOCK && (reloadT += dt) >= RELOAD_T) { stock++; reloadT = 0; ctx.audio.tone(900, 1100, 0.05, 0.05, 'square'); }
  if (stock >= MAX_STOCK) reloadT = 0;

  if (canUse()) updateLock(dt); else if (lock.tgt) dropLock(false);
  if (canUse() && !ctx.tutorialActive) updateRear(dt); else { rear.tgt = null; rear.ready = false; }   // (tutorial: the drones are peaceful, no bandit cue)
  // smoke drifts with the air mass (environment.js sets ctx.wind), slowly smoothed so old trails don't jump
  const uw = pMat.uniforms.uWind.value, kw = 1 - Math.exp(-dt / 6), wd = ctx.wind;
  uw.x += ((wd ? wd.x * 0.85 : 0) + 1.2 - uw.x) * kw; uw.y += ((wd ? wd.y * 0.5 : 0) + 0.6 - uw.y) * kw; uw.z += ((wd ? wd.z * 0.85 : 0) + 0.6 - uw.z) * kw;
  pMat.uniforms.uHot.value = HOT * (1 + 0.3 * night());
  for (const m of missiles) if (m.alive) updateMissile(m, dt);
  updateFlares(dt);
  updateDrones(dt);
  updateTracers(dt);

  if (TEST && plane.alive) {
    testT += dt;
    if (testT - dt < 0.3 && testT >= 0.3 && drones[0]) {   // park a crossing drone in front of the plane
      const d = drones[0]; d.shape = 'line';
      d.pos.copy(plane.pos).addScaledVector(plane.fwd, 1700).addScaledVector(plane.right, -150);
      d.pos.y = Math.max(plane.pos.y + 120, ctx.world.heightAt(d.pos.x, d.pos.z) + 150);
      d.vel.copy(plane.right).setLength(110); d.vel.y = 0; d.pv.copy(d.vel); d.flares = 0;
    }
    if (Math.floor(testT * 2) !== Math.floor((testT - dt) * 2)) {
      const m = missiles.find(m => m.alive);
      tlog('t=' + testT.toFixed(1), 'lock', lock.tgt?.kind || '-', lock.locked ? 'LOCKED' : '', 'stock', stock, 'msl', m ? `spd ${m.vel.length().toFixed(0)} tgt ${m.target?.kind || '-'} d ${m.target ? m.target.pos.distanceTo(m.pos).toFixed(0) : '-'}` : '-', 'kills', kills);
    }
    if ((testT - dt < 1.6 && testT >= 1.6) || (testT - dt < 2.1 && testT >= 2.1)) { tlog('fire', testT.toFixed(2), 'lock', lock.locked, lock.tgt?.kind); fire(); }
  }
}
