// Enemy air defences that fire back (.todo W2), the player's damage model (W3, first part), flares and the RWR.
// Optional module (auto-loaded by main.js): export init() + update(dt, now). Everything is live in FREE mode only.
// Keys: Z = countermeasure salvo (3 flares + 2 chaff; 24 flares / 30 chaff on board, full again on respawn, regen +1 flare
// every 15 s, +1 chaff every 25 s). L = countermeasure mode MAN → SEMI → AUTO (default SEMI, Eurofighter DASS style):
//   MAN  – only Z.
//   SEMI – missile inbound → HUD cue "FLARES!" + chime; Z releases.
//   AUTO – the system releases by itself: 1 bundle at launch detection, a salvo ~2–3 s before impact and again 1 s later if
//          the missile still tracks (chaff vs radar missiles, flares vs IR). It also streams a towed radar decoy (2 per sortie,
//          ~100 m behind on a line) while a radar missile is inbound: it seduces ~20 % of them in the end game, destroyed on use.
//
// ---- Gameplay (numbers for difficulty 'normal'; ctx.game.difficulty = 'easy' | 'normal' | 'hard' scales them, see DIFF)
// Radar sites (bombs.js, kind 'radar') search 360° out to 12 km. They see the jet only with terrain line of sight (ray
// sampled every ~120 m against world.heightAt) and only above 150 m AGL (ground clutter) unless it is within 2.5 km.
// SAM sites (kind 'sam') have their own search radar (10 km, same rules). A SAM engages a painted jet within 8 km if a
// radar site is tracking it too (or on its own inside 5 km): ~3.5 s lock (RWR flashes, steady lock tone, "SAM LOCK"), then
// it launches one missile. Cool-down 15–25 s per site, at most 2 SAM missiles in the air (3 in total incl. drones),
// ≥ 5 s between launches. Destroyed sites stop. Nothing within 2 km of the runway, nothing on the ground, nothing in the
// first 20 s after a (re)spawn.
// Enemy missile: ~Mach 1.8 after a 6 s boost, then coasts and bleeds speed (drag ∝ ρv², plus induced drag in turns);
// pulls at most 20 G (less when slow); proportional navigation. It is beaten by
//   - beaming: flying ⟂ to the missile's line of sight (radial speed < 30 %) → each 0.2 s an 8 % chance to break lock
//     (more when below 200 m AGL), plus the hard turn itself costs the missile energy;
//   - terrain masking: no seeker line of sight for 0.6 s → lock lost; the launching SAM also has to keep painting you;
//   - decoys (inside the seeker's ±30° view): every missile has a seeker type – SAM missiles are semi-active 'radar', drone
//     missiles (launchEnemyMissile) 'ir' unless opt.seeker says otherwise. Flare vs IR 30 %, flare vs radar 4 %; chaff vs
//     radar 35 % per bundle when you beam it … 15 % head-on (halved beyond 3 km), chaff vs IR 0. Chaff = glittering cloud
//     of tiny metallic sparkles (Points, ~4 s, no bloom);
//   - running: it falls below ~210 m/s after the boost and self-destructs; overshoots.
// Proximity fuse 30 m: 70 damage at ≤ 8 m … 35 at 30 m (ctx.player). Health < 50: smoke trail; < 25: engine fire + 70 %
// thrust; ≤ 0: ctx.crash('Shot down!'). Health resets on respawn.
//
// ---- API
// ctx.player = {
//   health (0..100, read-only by convention), max: 100,
//   damage(amount, source = 'unknown', hitPos?)  – subtract health, red vignette + camera shake (scaled by amount),
//                                                   ≤ 0 → ctx.crash('Shot down!'). No-op while dead / no game.
//   reset()                                       – full health (called on respawn / new game)
// }
// ctx.threats = {
//   registerThreat(id, { pos: Vector3 (kept by reference: keep updating it), kind: 'drone'|'sam'|'missile',
//                        state: 'search'|'lock'|'launch' })  – shows on the RWR (D / S / M), 'lock' flashes + lock tone,
//                        kind 'missile' or state 'launch' = missile warning. Call again to change fields. → entry
//   unregisterThreat(id)
//   launchEnemyMissile(fromPos, fromVel, opt?)   – fire an enemy missile at the player (same kinematics as the SAM's; opt
//                        { burn, speed } override boost time / launch speed). Respects the in-air cap and the safe rules:
//                        returns the missile object or null.
//   active() → bool     – threats are live right now (free mode, airborne, outside the grace period / runway bubble)
//   dropFlares()        – same as key Z (flares + chaff)
//   cmMode / setCmMode('MAN'|'SEMI'|'AUTO') – countermeasure mode (key L cycles); chaff / tow – debug pools
//   state.stats         – { launch, out: { hit, miss, flare, chaff, tow, notch, masked, energy, gimbal, … }, flaresUsed,
//                           chaffUsed, autoSalvos } outcome counters (first outcome per missile aimed at the player)
//   difficulty          – current difficulty name; tune = mutable tuning table T; state / emitters / missiles / flares (debug)
//   rwrRect             – {x, y, r} last drawn RWR circle (CSS px) for HUD keep-out zones
// }
import { ctx, THREE, DEG } from './ctx.js';
import { FM } from './flight.js';
const FIGHT = m => m === 'free' || m === 'combat';   // modes with enemy defences

const V3 = THREE.Vector3;
// ---- tuning (normal difficulty); exposed as ctx.threats.tune
const T = {
  radarRange: 12000, samSearch: 10000, samEngage: 8000, samAutonomous: 5000,
  minAgl: 150, closeRange: 2500, trackHold: 2,
  lockTime: 3.5, cdMin: 15, cdMax: 25, launchGap: 5, maxTotal: 3,
  grace: 20, safeRadius: 2000, illumLost: 1.5,
  burn: 6, thrustAcc: 135, vmax: 615, dragK: 1.0e-4, induced: 0.08, maxG: 20, pn: 3.5, gimbalCos: Math.cos(60 * DEG),
  life: 45, minSpeed: 210, fuse: 30, fuseFull: 8, dmgMin: 35, dmgMax: 70, blockT: 0.6,
  notchCos: 0.3, notchP: 0.08,
  flares: 24, salvo: 3, salvoGap: 0.12, flareCd: 0.7, flareRegen: 15, flareLife: 3.6, decoyP: 0.3, decoyCos: Math.cos(30 * DEG),
  chaff: 30, chaffSalvo: 2, chaffRegen: 25, chaffLife: 4, chaffBeam: 0.35, chaffHead: 0.15, chaffFar: 3000, flareVsRadar: 0.04,
  autoTti: [2, 3], autoGap: 1, towed: 2, towLen: 100, towP: 0.2, towRange: 500,
};
const DIFF = {
  easy: { range: 0.8, cd: 1.4, lock: 1.3, maxAir: 1, decoy: 1.3, dmg: 0.75, notch: 1.5 },
  normal: { range: 1, cd: 1, lock: 1, maxAir: 2, decoy: 1, dmg: 1, notch: 1 },
  hard: { range: 1.15, cd: 0.7, lock: 0.8, maxAir: 2, decoy: 0.75, dmg: 1.15, notch: 0.7 },
};
const diff = () => DIFF[ctx.game.difficulty] || DIFF.normal;
const PLAYER = { kind: 'player' };   // missile target marker
const MAX_MSL = 4, MAX_FLARES = 30, MAX_CHAFF = 16, MAXP = 6000, MAXCP = 2400;

// ---- temporaries
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _e = new V3(), _f = new V3();
const _q = new THREE.Quaternion(), _eu = new THREE.Euler(), NEGZ = new V3(0, 0, -1);
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = THREE.MathUtils.clamp;
const night = () => clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);

// ---- state (ctx.threats.state)
const S = {
  simT: 0, sinceSpawn: 0, active: false, tracked: false, trackT: -1e9, lastLaunch: -1e9, prevAlive: true,
  flares: T.flares, flareRegenT: 0, flareCd: 0,
  toneT: 0, warble: false, inbound: false, flashT: 0, flashK: 0, shake: 0, lowMsg: 0, msg: '',
  losIdx: 0, thrustBase: 0, damaged: 0,
  chaff: T.chaff, chaffRegenT: 0, qF: 0, qC: 0, qT: 0, cm: 'SEMI', cue: false, cueT: 0, cueOff: 0, autoFlash: 0, towLeft: T.towed,
  stats: { launch: 0, out: {}, flaresUsed: 0, chaffUsed: 0, autoSalvos: 0 },
};
const CM_MODES = ['MAN', 'SEMI', 'AUTO'];
const emitters = [];   // radar + SAM sites: { site, kind, pos, sees, seenT, dist, state, lockT, cd, missile, painted, pingT, nextL }
const missiles = [], flares = [], chaffs = [];
const ext = [], extById = new Map();   // registered external threats (drones etc.)
let group, sitesRef = null;

// =====================================================================
// Particles: one THREE.Points ring buffer (same shader idea as missiles.js): smoke trails, flare smoke, jet damage smoke/fire.
// =====================================================================
const pPos = new Float32Array(MAXP * 3), pVel = new Float32Array(MAXP * 3), pData = new Float32Array(MAXP * 4),
  pCol = new Float32Array(MAXP * 4), pMisc = new Float32Array(MAXP * 3);
for (let i = 0; i < MAXP; i++) { pData[4 * i] = -1e6; pData[4 * i + 1] = 1; pMisc[3 * i + 2] = 1; }
let pHead = 0, pFrameStart = 0, pEmitted = 0, pUsed = 0, pLastT = -1e9, pMaxLife = 0, pDrawN = -1, pCap = MAXP, partQ = 1;
let pGeo, pMat, pAttrs, pPts;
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
  if (pEmitted) {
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
  if (pUsed && S.simT - pLastT > pMaxLife) { pUsed = 0; pHead = 0; pFrameStart = 0; pMaxLife = 0; }   // all expired
  if (pUsed !== pDrawN) { pDrawN = pUsed; pGeo.setDrawRange(0, pUsed); pPts.visible = pUsed > 0; }
}
function clearParticles() {
  for (let i = 0; i < MAXP; i++) pData[4 * i] = -1e6;
  pHead = 0; pFrameStart = 0; pUsed = 0; pEmitted = MAXP; const cap = pCap; pCap = MAXP; flushParticles(); pCap = cap; pEmitted = 0;
}
function applyQuality() {
  const p = ctx.quality?.particles, q = typeof p === 'number' ? clamp(p, 0.3, 1) : 1;
  if (q === partQ) return;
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
const HOT = 5;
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
  pPts = new THREE.Points(pGeo, pMat); pPts.frustumCulled = false; pPts.renderOrder = 5;
  ctx.scene.add(pPts); pGeo.setDrawRange(0, 0); pDrawN = 0;
  try { const gl = ctx.renderer.getContext(); uniforms.uMaxPt.value = Math.min(gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1], 512); } catch (e) { /* keep */ }
}

// ---- chaff: a second, tiny Points buffer of metallic glints (LDR, normal blending → never blooms)
const cPos = new Float32Array(MAXCP * 3), cVel = new Float32Array(MAXCP * 3), cData = new Float32Array(MAXCP * 2);
for (let i = 0; i < MAXCP; i++) cData[2 * i] = -1e6;
let cHead = 0, cUsed = 0, cDirty = false, cLastT = -1e9, cGeo, cMat, cPts;
const CHAFF_K = 4;   // drag rate (1/s) of the dipoles towards the air mass
function buildChaff() {
  cGeo = new THREE.BufferGeometry();
  cGeo.setAttribute('position', new THREE.BufferAttribute(cPos, 3).setUsage(THREE.DynamicDrawUsage));
  cGeo.setAttribute('aVel', new THREE.BufferAttribute(cVel, 3).setUsage(THREE.DynamicDrawUsage));
  cGeo.setAttribute('aData', new THREE.BufferAttribute(cData, 2).setUsage(THREE.DynamicDrawUsage));
  const uniforms = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
    uTime: { value: 0 }, uPx: { value: 500 }, uLife: { value: T.chaffLife }, uWind: { value: new V3() }, uLight: { value: 1 },
  }]);
  cMat = new THREE.ShaderMaterial({
    uniforms, fog: true, transparent: true, depthWrite: false,
    vertexShader: /* glsl */`
      attribute vec3 aVel; attribute vec2 aData;
      uniform float uTime, uPx, uLife; uniform vec3 uWind;
      varying float vA, vB;
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      void main() {
        float age = uTime - aData.x, t = age / uLife;
        if (t < 0.0 || t >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
        vec3 p = position + aVel * ((1.0 - exp(-${CHAFF_K.toFixed(1)} * age)) / ${CHAFF_K.toFixed(1)}) + (uWind + vec3(0.0, -1.1, 0.0)) * age;
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        gl_PointSize = clamp(0.25 * uPx / max(-mvPosition.z, 0.5), 1.0, 3.0);
        float s = aData.y, g = pow(max(0.0, sin(uTime * (9.0 + 14.0 * s) + s * 61.0)), 14.0);
        vB = 0.3 + 0.7 * g;
        vA = pow(1.0 - t, 1.3) * smoothstep(0.0, 0.06, age) * (0.45 + 0.55 * g);
        #include <logdepthbuf_vertex>
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform float uLight;
      varying float vA, vB;
      #include <common>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        if (vA < 0.01) discard;
        gl_FragColor = vec4(vec3(0.78, 0.8, 0.84) * vB * uLight, vA);
        #include <fog_fragment>
      }`,
  });
  cPts = new THREE.Points(cGeo, cMat); cPts.frustumCulled = false; cPts.renderOrder = 6; cPts.visible = false;
  ctx.scene.add(cPts); cGeo.setDrawRange(0, 0);
}
function emitChaff(x, y, z, vx, vy, vz, n) {
  for (let j = 0; j < n; j++) {
    const i = cHead; cHead = (cHead + 1) % MAXCP; if (i >= cUsed) cUsed = i + 1;
    _f.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)); if (_f.lengthSq() > 1) _f.normalize(); _f.multiplyScalar(rnd(10, 45));
    cPos[3 * i] = x + rnd(-1, 1); cPos[3 * i + 1] = y + rnd(-1, 1); cPos[3 * i + 2] = z + rnd(-1, 1);
    cVel[3 * i] = vx + _f.x; cVel[3 * i + 1] = vy + _f.y; cVel[3 * i + 2] = vz + _f.z;
    cData[2 * i] = S.simT - rnd(0, 0.05); cData[2 * i + 1] = Math.random();
  }
  cDirty = true; cLastT = S.simT;
}
function flushChaff() {
  if (cDirty) { for (const k of ['position', 'aVel', 'aData']) cGeo.attributes[k].needsUpdate = true; cDirty = false; }
  if (cUsed && S.simT - cLastT > T.chaffLife + 0.2) { cUsed = 0; cHead = 0; }
  cGeo.setDrawRange(0, cUsed); cPts.visible = cUsed > 0;
}
function clearChaff() { for (let i = 0; i < MAXCP; i++) cData[2 * i] = -1e6; cUsed = 0; cHead = 0; cDirty = true; }

// ---- sprites (HDR: graphics.js blooms linear luminance above ~1.4)
function glowTexture(stops) {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32); stops.forEach(([o, s]) => g.addColorStop(o, s));
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
}
let glowTex, flareMat, exhaustMat, fireMat, fireSprite;
const hdr = (r, g, b, k) => new THREE.Color().setRGB(r, g, b).multiplyScalar(k);
const glowMat = color => new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });

// =====================================================================
// Enemy missile mesh (olive-grey SAM, ~5.6 m) – pooled
// =====================================================================
function buildMissileMesh(mats, geos) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geos.body, mats.body), new THREE.Mesh(geos.dark, mats.dark));
  const glow = new THREE.Mesh(geos.glow, mats.glow); g.add(glow); g.userData.glow = glow;
  g.visible = false; return g;
}
function missileGeos() {
  const noUv = x => { x.deleteAttribute('uv'); return x; };
  const parts = [noUv(new THREE.CylinderGeometry(0.22, 0.22, 4.6, 10)).rotateX(Math.PI / 2)];
  for (let k = 0; k < 4; k++) {
    parts.push(noUv(new THREE.BoxGeometry(0.03, 0.42, 0.7)).translate(0, 0.42, 1.9).rotateZ(k * Math.PI / 2 + Math.PI / 4));
    parts.push(noUv(new THREE.BoxGeometry(0.03, 0.3, 1.2)).translate(0, 0.34, -0.4).rotateZ(k * Math.PI / 2 + Math.PI / 4));
  }
  const merge = list => {   // tiny merge (non-indexed) to keep this module free of extra imports
    const geos = list.map(x => (x.index ? x.toNonIndexed() : x));
    let n = 0; for (const x of geos) n += x.attributes.position.count;
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3); let o = 0;
    for (const x of geos) { pos.set(x.attributes.position.array, o * 3); nor.set(x.attributes.normal.array, o * 3); o += x.attributes.position.count; }
    const out = new THREE.BufferGeometry(); out.setAttribute('position', new THREE.BufferAttribute(pos, 3)); out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    return out;
  };
  return {
    body: merge(parts),
    dark: merge([noUv(new THREE.ConeGeometry(0.22, 0.8, 10)).rotateX(-Math.PI / 2).translate(0, 0, -2.7),
      noUv(new THREE.CylinderGeometry(0.2, 0.16, 0.2, 10, 1, true)).rotateX(Math.PI / 2).translate(0, 0, 2.38)]),
    glow: noUv(new THREE.CircleGeometry(0.15, 10)).translate(0, 0, 2.45),
  };
}

// =====================================================================
// Line of sight against the terrain (bilinear world.heightAt), ~120 m steps, max 110 samples
// =====================================================================
function losClear(a, b, margin = 4) {
  const hAt = ctx.world.heightAt;
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, d = Math.hypot(dx, dz);
  const n = Math.min(110, Math.max(2, Math.ceil(d / 120)));
  for (let i = 1; i < n; i++) {
    const t = i / n;
    if (hAt(a.x + dx * t, a.z + dz * t) > a.y + dy * t - margin) return false;
  }
  return true;
}
const aglOf = p => p.y - ctx.world.heightAt(p.x, p.z);
function runwayDist(p) {
  const R = ctx.world.RUNWAY; if (!R) return 1e9;
  const dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
  const rx = p.x - R.a.x, rz = p.z - R.a.z, along = clamp(rx * ux + rz * uz, 0, L);
  return Math.hypot(rx - ux * along, rz - uz * along);
}

// =====================================================================
// Emitters (radar + SAM sites from bombs.js)
// =====================================================================
function buildEmitters() {
  const sites = ctx.bombs?.sites;
  if (!sites || sites === sitesRef) return;
  sitesRef = sites; emitters.length = 0;
  for (const s of sites) {
    if (s.kind !== 'radar' && s.kind !== 'sam') continue;
    emitters.push({
      site: s, kind: s.kind, pos: new V3(s.center.x, s.center.y + (s.kind === 'radar' ? 15 : 6), s.center.z),
      sees: false, seenT: -1e9, dist: 1e9, state: 'off', lockT: 0, cd: 0, missile: null, painted: false, pingT: 0, nextL: 0,
    });
  }
}
const siteLive = e => e.site.alive && e.site.active !== false;
function updateSees(e) {
  const p = ctx.plane.pos;
  e.dist = e.pos.distanceTo(p);
  if (!S.active || !siteLive(e)) { e.sees = false; return; }
  const range = (e.kind === 'radar' ? T.radarRange : T.samSearch) * diff().range;
  if (e.dist > range || (e.dist > T.closeRange && aglOf(p) < T.minAgl)) { e.sees = false; return; }
  e.sees = losClear(e.pos, p);
  if (e.sees) e.seenT = S.simT;
}

function samAir() { let n = 0; for (const m of missiles) if (m.alive && m.site) n++; return n; }
function totalAir() { let n = 0; for (const m of missiles) if (m.alive) n++; return n; }
function updateSams(dt) {
  const D = diff();
  for (const e of emitters) {
    e.cd -= dt;
    const live = S.active && siteLive(e);
    const painted = live && S.simT - e.seenT < 0.6;
    if (painted && !e.painted && e.kind === 'sam') e.pingT = 0;   // new emitter: ping now
    e.painted = painted;
    if (e.kind !== 'sam') { e.state = painted ? 'search' : 'off'; continue; }
    const m = e.missile;
    if (m && m.alive && m.site === e && m.guided && m.target === PLAYER) {
      e.state = 'launch';
      if (!siteLive(e)) loseMissile(m, 'site');                                      // semi-active: needs the SAM radar
      else if (S.active && S.simT - e.seenT > T.illumLost) loseMissile(m, 'masked');
      continue;
    }
    if (!painted) { e.state = 'off'; e.lockT = Math.max(0, e.lockT - 2 * dt); continue; }
    const dist = ctx.plane.pos.distanceTo(e.pos);
    const cue = S.tracked || dist < T.samAutonomous * D.range;
    const can = dist < T.samEngage * D.range && cue && e.cd <= 0 && samAir() < D.maxAir && totalAir() < T.maxTotal && S.simT - S.lastLaunch > T.launchGap;
    if (can) {
      if (e.state !== 'lock') e.lockT = Math.min(e.lockT, T.lockTime * D.lock * 0.5);
      e.state = 'lock'; e.lockT += dt;
      if (e.lockT >= T.lockTime * D.lock) samLaunch(e);
    } else { e.state = 'search'; e.lockT = Math.max(0, e.lockT - dt); }
  }
}
function samLaunch(e) {
  const s = e.site, i = e.nextL++ % 4, a = i / 4 * 6.283 + 0.785, lx = Math.cos(a) * 17, lz = Math.sin(a) * 17;
  const c = Math.cos(s.yaw || 0), sn = Math.sin(s.yaw || 0);
  _a.set(s.center.x + lx * c + lz * sn, s.center.y + 3.2, s.center.z - lx * sn + lz * c);
  _b.copy(ctx.plane.pos).sub(_a).normalize(); _b.y = Math.max(_b.y, 0) + 0.75; _b.normalize().multiplyScalar(45);
  const m = spawnMissile(_a, _b, e, null);
  if (!m) return;
  e.missile = m; e.cd = rnd(T.cdMin, T.cdMax) * diff().cd; e.lockT = 0; e.state = 'launch';
  // launch blast: dust + white smoke around the launcher
  for (let k = 0; k < 26 * partQ; k++) {
    _c.set(rnd(-1, 1), rnd(0, 0.5), rnd(-1, 1)).normalize().multiplyScalar(rnd(8, 30));
    emit(S.simT, _a.x, _a.y, _a.z, _c.x, _c.y, _c.z, rnd(4, 7), 4, rnd(18, 30), 0.78, 0.74, 0.68, 0.55, 0, 0, 1.4);
  }
  ctx.audio.at?.(_a, 'launch', 1.6);
}

// =====================================================================
// Enemy missiles
// =====================================================================
function spawnMissile(pos, vel, site, opt) {
  if (totalAir() >= T.maxTotal) return null;
  const m = missiles.find(x => !x.alive); if (!m) return null;
  m.alive = true; m.pos.copy(pos); m.prev.copy(pos); m.vel.copy(vel); if (m.vel.lengthSq() < 1) m.vel.set(0, 40, 0);
  m.dir.copy(m.vel).normalize(); m.t = 0; m.burn = opt?.burn ?? T.burn; m.guided = true; m.target = PLAYER; m.site = site;
  m.lostT = 0; m.checkT = 0; m.blockT = 0; m.aLat = 0; m.lastEmit.copy(pos); m.reason = ''; m.minD = 1e9;
  if (opt?.speed) m.vel.setLength(opt.speed);
  m.seeker = opt?.seeker === 'radar' || opt?.seeker === 'ir' ? opt.seeker : site ? 'radar' : 'ir';
  m.seen = false; m.cued = false; m.autoN = 0; m.autoAt = rnd(T.autoTti[0], T.autoTti[1]); m.autoNext = 0; m.towRoll = false; m.outcome = '';
  S.stats.launch++;
  m.g.visible = true; m.g.userData.glow.visible = true; m.g.position.copy(pos); m.g.quaternion.setFromUnitVectors(NEGZ, m.dir); m.flare.visible = true;
  S.lastLaunch = S.simT;
  return m;
}
const REASON = { notch: 'beamed – lost in the notch', masked: 'terrain masked', flare: 'decoyed by flares', chaff: 'decoyed by chaff',
  tow: 'seduced by the towed decoy', energy: 'out of energy', gimbal: 'outmanoeuvred', site: 'radar destroyed', dead: '' };
function record(m, why) { if (m.outcome) return; m.outcome = why; S.stats.out[why] = (S.stats.out[why] || 0) + 1; }
function loseMissile(m, why) {
  if (!m.guided) return;
  const onPlayer = m.target === PLAYER;
  if (onPlayer) record(m, why);
  m.guided = false; m.lostT = m.t; m.reason = why;
  if (onPlayer && ctx.plane.alive && REASON[why]) ctx.showMsg(`Missile defeated<br><span style="font-size:20px">${REASON[why]}</span>`, 1.8);
}
function detonate(m, scale, ground) {
  m.alive = false; m.g.visible = false; m.flare.visible = false;
  if (ctx.missiles?.boom) ctx.missiles.boom(m.pos, scale, ground);
  else { ctx.fx.explode(m.pos, 60, 8, 0xffaa55, 90 * scale); ctx.audio.at?.(m.pos, 'explosion', scale); }
  const d = m.pos.distanceTo(ctx.plane.pos);
  record(m, ctx.plane.alive && d < T.fuse ? 'hit' : 'miss');
  if (ctx.plane.alive && d < T.fuse) {
    const k = clamp((d - T.fuseFull) / (T.fuse - T.fuseFull), 0, 1);
    player.damage((T.dmgMax + (T.dmgMin - T.dmgMax) * k) * diff().dmg, m.site ? 'sam' : 'missile', m.pos);
  }
}
function updateMissile(m, dt) {
  const plane = ctx.plane, D = diff();
  m.t += dt; m.prev.copy(m.pos);
  let speed = m.vel.length();
  const dir = m.dir.copy(m.vel).divideScalar(Math.max(speed, 1));
  const rho = Math.exp(-m.pos.y / 8500);
  const thrust = m.t < m.burn ? T.thrustAcc : 0;
  speed += (thrust - T.dragK * rho * speed * speed - T.induced * m.aLat - 9.81 * dir.y) * dt;
  speed = clamp(speed, 30, T.vmax);
  // ---- guidance: proportional navigation a = N·Vc·(Ω × r̂), Ω = r × v_rel / |r|²
  _a.set(0, 0, 0);
  if (m.guided && m.t > 0.5) {
    let tp, tv;
    if (m.target === PLAYER) { if (!plane.alive) loseMissile(m, 'dead'); tp = plane.pos; tv = plane.vel; }
    else { if (!m.target.alive) loseMissile(m, 'dead'); tp = m.target.pos; tv = m.target.vel; }
    if (m.guided) {
      const r = _b.copy(tp).sub(m.pos), dist = r.length(), vr = _c.copy(tv).sub(m.vel), vc = -r.dot(vr) / dist;
      if (dist < 1) { /* fuse handles it */ }
      else if (r.dot(dir) / dist < T.gimbalCos) loseMissile(m, 'gimbal');
      else {
        const om = _d.copy(r).cross(vr).divideScalar(dist * dist);
        r.divideScalar(dist);
        _a.copy(om).cross(r).multiplyScalar(T.pn * Math.max(vc, 250));
        _a.addScaledVector(dir, -_a.dot(dir));
        _a.y += 9.81 * 0.9;
        const lim = T.maxG * 9.81 * clamp((speed / 420) ** 2, 0.08, 1) * Math.sqrt(rho), al = _a.length();
        if (al > lim) _a.multiplyScalar(lim / al);
      }
      // seeker checks (5 Hz): terrain line of sight, Doppler notch when the target flies ⟂ to the line of sight
      if (m.guided && m.target === PLAYER && (m.checkT -= dt) <= 0) {
        m.checkT = 0.2;
        if (losClear(m.pos, plane.pos, 2)) m.blockT = 0; else if ((m.blockT += 0.2) >= T.blockT) loseMissile(m, 'masked');
        const pv = plane.vel.length(), d2 = plane.pos.distanceTo(m.pos);
        if (m.guided && pv > 50 && d2 > 700) {
          const radial = Math.abs(_e.copy(plane.pos).sub(m.pos).dot(plane.vel)) / (d2 * pv);
          if (radial < T.notchCos && Math.random() < T.notchP * D.notch * (aglOf(plane.pos) < 200 ? 1.8 : 1)) loseMissile(m, 'notch');
        }
      }
    }
  }
  m.aLat = _a.length();
  m.vel.copy(dir).multiplyScalar(speed).addScaledVector(_a, dt);
  m.vel.y -= 9.81 * dt;
  m.vel.setLength(speed);
  m.pos.addScaledVector(m.vel, dt);
  m.dir.copy(m.vel).normalize();
  m.g.position.copy(m.pos); m.g.quaternion.setFromUnitVectors(NEGZ, m.dir);
  if (m.t > m.burn && speed < T.minSpeed) loseMissile(m, 'energy');

  // ---- proximity fuse vs the player: closest approach of the relative motion during this frame
  if (plane.alive && m.t > 1) {
    const p0 = _b.copy(m.prev).sub(plane.pos).addScaledVector(plane.vel, dt), p1 = _c.copy(m.pos).sub(plane.pos);
    const seg = _d.copy(p1).sub(p0), L2 = seg.lengthSq();
    const k = L2 > 1e-6 ? clamp(-p0.dot(seg) / L2, 0, 1) : 1;
    const cl = p0.addScaledVector(seg, k), d = cl.length();
    if (d < m.minD) m.minD = d;
    if (d < T.fuse) { m.pos.copy(plane.pos).add(cl); detonate(m, 1.1); return; }
    // passing by (opening again): detonate as a near miss, harmless beyond the fuse radius
    if (m.minD < 90 && p1.length() > m.minD + 15) { detonate(m, 0.9); return; }
  }
  if (m.target !== PLAYER && m.target && m.target.alive && m.pos.distanceToSquared(m.target.pos) < 15 * 15) { detonate(m, 0.7); m.target.life = 0; return; }
  const gh = ctx.world.heightAt(m.pos.x, m.pos.z);
  if (m.pos.y < gh) { m.pos.y = gh + 2; detonate(m, 0.9, true); return; }
  if (m.t > T.life || (!m.guided && m.t - m.lostT > 3.5)) { detonate(m, 0.6); return; }

  // ---- exhaust flare + smoke trail
  const tail = _e.copy(m.pos).addScaledVector(m.dir, 2.6), boost = m.t < m.burn;
  if (boost) {
    m.flare.visible = true; m.flare.position.copy(tail);
    const cd = ctx.camera.position.distanceTo(tail);
    m.flare.scale.setScalar((3.2 + cd * 0.006) * (0.85 + Math.random() * 0.3));
  } else { m.flare.visible = false; m.g.userData.glow.visible = false; }
  const fade = boost ? 1 : clamp(1 - (m.t - m.burn) / 1.5, 0, 1);
  if (fade > 0) {
    const sp = clamp(speed * 0.006, 1.8, 4.2) / Math.max(0.5, partQ);
    const dx = tail.x - m.lastEmit.x, dy = tail.y - m.lastEmit.y, dz = tail.z - m.lastEmit.z, sl = Math.hypot(dx, dy, dz);
    if (sl > 3000) m.lastEmit.copy(tail);
    else if (sl >= sp) {
      const n = Math.floor(sl / sp);
      for (let i = 1; i <= n; i++) {
        const f = i * sp / sl;
        emit(S.simT - dt * (1 - f), m.lastEmit.x + dx * f, m.lastEmit.y + dy * f, m.lastEmit.z + dz * f,
          rnd(-1.5, 1.5), rnd(-1, 1.6), rnd(-1.5, 1.5), rnd(6, 8.5) * (0.4 + 0.6 * fade), 2.2, rnd(12, 18),
          0.9, 0.9, 0.92, 0.7 * fade, boost ? 0.8 : 0, 0.08, 0.6);
      }
      m.lastEmit.x += dx * n * sp / sl; m.lastEmit.y += dy * n * sp / sl; m.lastEmit.z += dz * n * sp / sl;
    }
  } else m.lastEmit.copy(tail);
}
function clearMissiles() { for (const m of missiles) { m.alive = false; m.g.visible = false; m.flare.visible = false; } for (const e of emitters) e.missile = null; }

// =====================================================================
// Flares (player countermeasures): internal objects, NOT in ctx.targets (the player's own missiles must not chase them)
// =====================================================================
const canDispense = () => { const { plane, game } = ctx; return FIGHT(game.mode) && !game.paused && plane.alive && !plane.onGround; };
// queue nF flares + nC chaff bundles (clamped to the stock); the dispenser fires them alternately every salvoGap s
function release(nF, nC) {
  nF = Math.min(nF, S.flares); nC = Math.min(nC, S.chaff);
  S.flares -= nF; S.chaff -= nC; S.qF += nF; S.qC += nC; if (S.qT > T.salvoGap) S.qT = 0;
  S.stats.flaresUsed += nF; S.stats.chaffUsed += nC;
  return nF + nC;
}
function dropFlares() {   // key Z: combined salvo
  if (!canDispense() || S.flareCd > 0 || S.qF + S.qC > 0) return;
  if (S.flares <= 0 && S.chaff <= 0) { ctx.audio.tone(300, 300, 0.06, 0.05, 'square'); ctx.showMsg('<span style="font-size:22px">No flares or chaff left – reloading…</span>', 1); return; }
  release(T.salvo, T.chaffSalvo); S.qT = 0; S.flareCd = T.flareCd; S.cueOff = 1.5;
}
// AUTO salvo of the right type for this seeker (falls back to the other type when that stock is empty)
function autoRelease(m, big) {
  const radar = m.seeker === 'radar';
  let nF = radar ? 0 : big ? 3 : 1, nC = radar ? (big ? 2 : 1) : 0;
  if (radar && S.chaff <= 0) { nF = nC; nC = 0; } else if (!radar && S.flares <= 0) { nC = nF; nF = 0; }
  if (release(nF, nC)) { S.stats.autoSalvos++; S.autoFlash = 0.9; }
}
// a fresh decoy (flare or chaff cloud) may seduce enemy missiles that see it inside their seeker view
function tryDecoy(c) {
  const plane = ctx.plane, D = diff();
  for (const m of missiles) {
    if (!m.alive || !m.guided || m.target !== PLAYER) continue;
    const r = _a.copy(c.pos).sub(m.pos), d = r.length();
    if (d > 7000 || r.dot(m.dir) / d < T.decoyCos) continue;
    let p;
    if (c.kind === 'flare') p = m.seeker === 'ir' ? T.decoyP : T.flareVsRadar;
    else {
      if (m.seeker !== 'radar') continue;
      // chaff works best when the jet beams the radar (its Doppler hides in the slow chaff cloud's)
      const pv = plane.vel.length(), dp = Math.max(plane.pos.distanceTo(m.pos), 1);
      const radial = pv > 1 ? Math.abs(_e.copy(plane.pos).sub(m.pos).dot(plane.vel)) / (dp * pv) : 1;
      p = T.chaffHead + (T.chaffBeam - T.chaffHead) * clamp((0.9 - radial) / 0.6, 0, 1);
      if (d > T.chaffFar) p *= 0.5;
    }
    if (Math.random() < p * D.decoy) {
      m.target = c; record(m, c.kind);
      if (plane.alive) ctx.showMsg(`Missile defeated<br><span style="font-size:20px">${REASON[c.kind]}</span>`, 1.8);
    }
  }
}
function spawnChaff() {
  const plane = ctx.plane, c = chaffs.find(x => !x.alive); if (!c) return;
  c.alive = true; c.life = T.chaffLife; c.t = 0;
  c.pos.copy(plane.pos).addScaledVector(plane.fwd, -4).addScaledVector(plane.up, -0.6);
  c.vel.copy(plane.vel).addScaledVector(plane.right, rnd(-12, 12)).addScaledVector(plane.up, -rnd(6, 12));
  emitChaff(c.pos.x, c.pos.y, c.pos.z, c.vel.x, c.vel.y, c.vel.z, Math.round(90 * partQ));
  tryDecoy(c);
  if (ctx.audio.at) ctx.audio.at(c.pos, 'flare', 0.5); else ctx.audio.burst(0.08, 1800, 'highpass', 0.12);
}
function updateChaff(dt) {
  const w = ctx.wind, k = Math.exp(-CHAFF_K * dt);
  for (const c of chaffs) {
    if (!c.alive) continue;
    c.t += dt; c.life -= dt;
    if (c.life <= 0) { c.alive = false; for (const m of missiles) if (m.alive && m.target === c) loseMissile(m, 'chaff'); continue; }
    c.vel.x = (c.vel.x - (w ? w.x : 0)) * k + (w ? w.x : 0); c.vel.z = (c.vel.z - (w ? w.z : 0)) * k + (w ? w.z : 0);
    c.vel.y = (c.vel.y + 1.1) * k - 1.1;
    c.pos.addScaledVector(c.vel, dt);
  }
}

// ---- towed radar decoy (AUTO): a small pod on a ~100 m line, follows the jet's path (rope constraint)
const tow = { out: false, alive: false, life: 1, len: 0, pos: new V3(), vel: new V3(), prev: new V3(), kind: 'tow', mesh: null, line: null };
function radarInbound() { for (const m of missiles) if (m.alive && m.guided && m.target === PLAYER && m.seeker === 'radar') return true; return false; }
function cutTow(destroyed) {
  if (!tow.out) return;
  tow.out = tow.alive = false; tow.mesh.visible = tow.line.visible = false;
  for (const m of missiles) if (m.alive && m.target === tow) loseMissile(m, 'tow');
  if (destroyed && ctx.plane.alive) ctx.showMsg(`Towed decoy destroyed<br><span style="font-size:20px">${S.towLeft} left</span>`, 1.8);
}
function updateTow(dt) {
  const plane = ctx.plane, agl = plane.alive ? aglOf(plane.pos) : 0;
  if (tow.out && (tow.life <= 0 || !plane.alive || plane.onGround || agl < 25 || !FIGHT(ctx.game.mode))) cutTow(tow.life <= 0);
  if (!tow.out && S.cm === 'AUTO' && S.towLeft > 0 && S.active && plane.alive && agl > 60 && radarInbound()) {
    tow.out = tow.alive = true; tow.life = 1; tow.len = 3; S.towLeft--;
    tow.pos.copy(plane.pos).addScaledVector(plane.fwd, -10); tow.vel.copy(plane.vel);
    tow.mesh.visible = tow.line.visible = true;
  }
  if (!tow.out) return;
  tow.len = Math.min(T.towLen, tow.len + 40 * dt);
  const att = _a.copy(plane.pos).addScaledVector(plane.fwd, -7).addScaledVector(plane.up, -0.6);
  tow.prev.copy(tow.pos); tow.pos.y -= 3 * dt;   // a little sag
  const dir = _b.copy(tow.pos).sub(att); if (dir.lengthSq() < 1e-4) dir.copy(plane.fwd).negate();
  tow.pos.copy(att).addScaledVector(dir.normalize(), tow.len);
  const gh = ctx.world.heightAt(tow.pos.x, tow.pos.z); if (tow.pos.y < gh + 2) tow.pos.y = gh + 2;
  if (dt > 0) tow.vel.copy(tow.pos).sub(tow.prev).divideScalar(dt);
  tow.mesh.position.copy(tow.pos); tow.mesh.lookAt(att);
  const lp = tow.line.geometry.attributes.position;
  lp.setXYZ(0, att.x, att.y, att.z); lp.setXYZ(1, tow.pos.x, tow.pos.y, tow.pos.z); lp.needsUpdate = true;
  for (const m of missiles) {
    if (!m.alive) continue;
    if (m.target === tow) { if (m.pos.distanceToSquared(tow.pos) < 40 * 40) { m.pos.copy(tow.pos); detonate(m, 0.8); tow.life = 0; } continue; }
    // end game: a radar missile closing within towRange may lock onto the pod's stronger return
    if (m.guided && m.target === PLAYER && m.seeker === 'radar' && !m.towRoll && m.pos.distanceToSquared(plane.pos) < T.towRange * T.towRange) {
      m.towRoll = true;
      if (Math.random() < T.towP) { m.target = tow; record(m, 'tow'); ctx.showMsg(`Missile defeated<br><span style="font-size:20px">${REASON.tow}</span>`, 1.8); }
    }
  }
}

// ---- countermeasure management: SEMI cue, AUTO programme
function setCmMode(mode) {
  if (!CM_MODES.includes(mode)) return S.cm;
  S.cm = mode;
  const desc = { MAN: 'manual – Z only', SEMI: 'cue on inbound missile – Z releases', AUTO: 'automatic flares + chaff · towed decoy' }[mode];
  ctx.showMsg(`CM ${mode}<br><span style="font-size:20px">${desc}</span>`, 1.6);
  ctx.audio.tone(900, 900, 0.05, 0.05, 'square');
  return mode;
}
function updateCms(dt) {
  S.cueOff -= dt; S.autoFlash -= dt; S.cueT -= dt;
  const plane = ctx.plane, ok = canDispense() && S.active;
  let tti = 1e9;
  for (const m of missiles) {
    if (!m.alive || !m.guided || m.target !== PLAYER) continue;
    const r = _a.copy(plane.pos).sub(m.pos), d = r.length(), vc = -r.dot(_b.copy(plane.vel).sub(m.vel)) / Math.max(d, 1);
    const t = vc > 50 ? d / vc : 1e9; if (t < tti) tti = t;
    if (S.cm !== 'AUTO' || !ok || m.t < 0.5) continue;
    if (!m.seen) { m.seen = true; autoRelease(m, false); }                                   // launch detected
    else if (m.autoN === 0 && t <= m.autoAt) { m.autoN = 1; m.autoNext = S.simT + T.autoGap; autoRelease(m, true); }
    else if (m.autoN === 1 && S.simT >= m.autoNext) { m.autoN = 2; autoRelease(m, true); }
  }
  const cue = S.cm === 'SEMI' && ok && missileOnPlayer();
  if (cue && (!S.cue || (tti < 4 && S.cueT <= 0)) && S.cueOff <= 0) {   // chime on a new threat, then every 1.5 s in the end game
    ctx.audio.tone(760, 1140, 0.12, 0.07, 'triangle'); setTimeout(() => ctx.audio.tone(760, 1140, 0.12, 0.07, 'triangle'), 160);
    S.cueT = 1.5;
  }
  S.cue = cue;
}
function spawnFlare() {
  const plane = ctx.plane, f = flares.find(x => !x.alive); if (!f) return;
  f.alive = true; f.life = T.flareLife; f.t = 0; f.smokeT = 0;
  f.pos.copy(plane.pos).addScaledVector(plane.fwd, -5).addScaledVector(plane.up, -1);
  f.vel.copy(plane.vel).addScaledVector(plane.up, -rnd(18, 28)).addScaledVector(plane.right, rnd(-16, 16)).addScaledVector(plane.fwd, -rnd(5, 12));
  f.sp.visible = true; f.sp.position.copy(f.pos);
  tryDecoy(f);
  if (ctx.audio.at) ctx.audio.at(f.pos, 'flare', 1); else ctx.audio.burst(0.15, 2500, 'highpass', 0.25);
}
function updateFlares(dt) {
  if (S.qF + S.qC > 0 && (S.qT -= dt) <= 0) {
    if (!canDispense()) { S.qF = S.qC = 0; }
    else if (S.qC > 0 && (S.qC >= S.qF || S.qF === 0)) { spawnChaff(); S.qC--; } else { spawnFlare(); S.qF--; }
    S.qT = T.salvoGap;
  }
  const w = ctx.wind, cam = ctx.camera.position;
  for (const f of flares) {
    if (!f.alive) continue;
    f.t += dt; f.life -= dt;
    if (f.life <= 0) {
      f.alive = false; f.sp.visible = false;
      for (const m of missiles) if (m.alive && m.target === f) loseMissile(m, 'flare');
      continue;
    }
    const k = Math.exp(-1.5 * dt);   // strong drag towards the air mass
    f.vel.x = (f.vel.x - (w ? w.x : 0)) * k + (w ? w.x : 0); f.vel.z = (f.vel.z - (w ? w.z : 0)) * k + (w ? w.z : 0);
    f.vel.y = f.vel.y * k - 9.81 * dt * 0.7;
    f.pos.addScaledVector(f.vel, dt);
    const gh = ctx.world.heightAt(f.pos.x, f.pos.z); if (f.pos.y < gh + 0.5) { f.pos.y = gh + 0.5; f.vel.set(0, 0, 0); }
    const burn = clamp(f.life / 0.6, 0, 1) * clamp(f.t / 0.08, 0, 1);
    f.sp.position.copy(f.pos);
    f.sp.scale.setScalar((5 + cam.distanceTo(f.pos) * 0.005) * (0.8 + Math.random() * 0.4) * (0.4 + 0.6 * burn));
    if ((f.smokeT -= dt) <= 0) {
      f.smokeT = 0.035 / Math.max(0.5, partQ);
      emit(S.simT, f.pos.x, f.pos.y, f.pos.z, rnd(-1, 1), rnd(-0.5, 1.5), rnd(-1, 1), rnd(3, 4.5), 1.2, rnd(6, 10), 0.86, 0.86, 0.88, 0.5 * burn, 0, 0, 0.8);
      emit(S.simT, f.pos.x, f.pos.y, f.pos.z, rnd(-4, 4), rnd(-4, 2), rnd(-4, 4), rnd(0.25, 0.45), 1.6, 0.6, 1, 0.6, 0.2, 0.9 * burn, 1, 0.5, 1.5);
    }
  }
}

// =====================================================================
// Player damage model
// =====================================================================
const player = {
  health: 100, max: 100,
  damage(amount, source = 'unknown', hitPos) {
    const { plane, game } = ctx;
    if (!game.mode || !plane.alive || plane.doomed || !(amount > 0)) return;   // doomed: already at 0, ejection pending (effects.js)
    const before = player.health;
    player.health = Math.max(0, player.health - amount);
    S.flashT = 1; S.flashK = clamp(0.25 + amount / 55, 0.25, 1);
    S.shake = Math.max(S.shake, clamp(amount / 35, 0.25, 1.6));
    ctx.audio.burst(0.35, 1500, 'bandpass', clamp(amount / 60, 0.15, 0.7));
    ctx.audio.tone(210, 80, 0.3, clamp(amount / 400, 0.03, 0.15), 'sawtooth');
    void hitPos;
    ctx.emit('damage', { amount: before - player.health, source, health: player.health });
    if (player.health <= 0) { if (!ctx.eject?.doom?.()) ctx.crash('Shot down!'); return; }   // effects.js: 3 s EJECT window, else straight to the crash
    if (amount >= 15 || (before >= 25 && player.health < 25)) {
      const h = Math.round(player.health);
      ctx.showMsg(player.health < 25 ? `Hit! Engine fire – ${h} %<br><span style="font-size:20px">thrust reduced · head for home</span>`
        : player.health < 50 ? `Hit! Integrity ${h} %<br><span style="font-size:20px">you are trailing smoke</span>` : `Hit! Integrity ${h} %`, 2.2);
    }
  },
  reset() { player.health = player.max; S.flashT = 0; S.shake = 0; },
};
function updateDamageFx(dt) {
  const plane = ctx.plane;
  // engine power: 70 % thrust while on fire
  const want = plane.alive && player.health < 25 ? S.thrustBase * 0.7 : S.thrustBase;
  if (FM.thrustDry !== want && (FM.thrustDry === S.thrustBase || FM.thrustDry === S.thrustBase * 0.7)) FM.thrustDry = want;
  if (!plane.alive || player.health >= 50 || ctx.game.paused) return;
  const fire = player.health < 25;
  const tx = plane.pos.x - plane.fwd.x * 8, ty = plane.pos.y - plane.fwd.y * 8, tz = plane.pos.z - plane.fwd.z * 8;
  S.damaged += dt;
  const rate = (fire ? 70 : 40) * Math.max(0.5, partQ);
  let n = Math.floor(S.damaged * rate); S.damaged -= n / rate; n = Math.min(n, 8);
  for (let i = 0; i < n; i++) {
    const f = i / Math.max(n, 1);
    const x = tx - plane.vel.x * dt * f, y = ty - plane.vel.y * dt * f, z = tz - plane.vel.z * dt * f;
    const g = fire ? 0.12 : 0.32;
    emit(S.simT - dt * f, x, y, z, rnd(-2, 2), rnd(-1, 2), rnd(-2, 2), rnd(3, 5), 2, rnd(10, 16), g, g * 0.95, g * 0.9, fire ? 0.75 : 0.5, 0, 0, 0.7);
    if (fire) emit(S.simT - dt * f, x, y, z, rnd(-3, 3), rnd(-2, 3), rnd(-3, 3), rnd(0.35, 0.6), 2.4, 4, 0.3, 0.12, 0.05, 0.9, 1, 0.45, 1);
  }
  if (fire) {
    fireSprite.visible = true;
    fireSprite.position.set(tx + plane.fwd.x * 1.5, ty + plane.fwd.y * 1.5, tz + plane.fwd.z * 1.5);
    fireSprite.scale.setScalar(rnd(1.8, 2.8));
  }
}

// =====================================================================
// RWR, warnings, tones
// =====================================================================
function missileOnPlayer() {
  for (const m of missiles) if (m.alive && m.guided && m.target === PLAYER) return true;
  for (const x of ext) if (x.kind === 'missile' || x.state === 'launch') return true;
  return false;
}
function anyLock() {
  for (const e of emitters) if (e.state === 'lock' || e.state === 'launch') return true;
  for (const x of ext) if (x.state === 'lock') return true;
  return false;
}
function updateTones(dt) {
  S.toneT -= dt;
  if (!S.active && !ext.length) { S.inbound = false; return; }
  const vol = 0.05;
  const inbound = missileOnPlayer();
  if (inbound && !S.inbound && ctx.plane.alive && !ctx.plane.doomed) ctx.audio.radio?.('missile');   // radio callout on a new inbound
  S.inbound = inbound;
  if (inbound) {
    if (S.toneT <= 0) { S.warble = !S.warble; ctx.audio.tone(S.warble ? 1550 : 1050, S.warble ? 1300 : 850, 0.085, vol * 1.2, 'square'); S.toneT = 0.09; }
    return;
  }
  if (anyLock()) {
    if (S.toneT <= 0) { ctx.audio.tone(1020, 1020, 0.3, vol * 0.8, 'square'); S.toneT = 0.27; }
    return;
  }
  for (const e of emitters) {
    if (!e.painted) continue;
    if ((e.pingT -= dt) <= 0) {
      e.pingT = e.kind === 'sam' ? 3 : 5;
      ctx.audio.tone(e.kind === 'sam' ? 2300 : 1700, e.kind === 'sam' ? 2300 : 1700, 0.045, vol * 0.7, 'sine');
      setTimeout(() => ctx.audio.tone(e.kind === 'sam' ? 2300 : 1700, e.kind === 'sam' ? 2300 : 1700, 0.045, vol * 0.7, 'sine'), 90);
    }
  }
}
function warning() {
  if (!FIGHT(ctx.game.mode) || ctx.tutorialActive || !ctx.plane.alive || ctx.plane.danger || ctx.plane.doomed) return '';   // PULL UP (main.js) / EJECT (effects.js) win
  if (missileOnPlayer()) return 'MISSILE';
  if (anyLock()) return 'SAM LOCK';
  return '';
}

let HS = null, mapRect = null, mapT = 0;
const rwrRect = { x: 0, y: 0, r: 0 };
function txt2(hx, t, x, y, col) { hx.lineWidth = 3; hx.strokeStyle = HS.halo; hx.strokeText(t, x, y); hx.fillStyle = col; hx.fillText(t, x, y); }
function ink2(hx, col, lw) { hx.lineWidth = lw + 2.4; hx.strokeStyle = HS.halo; hx.stroke(); hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke(); }
function drawHud(hx, w, h) {
  const { plane, game } = ctx;
  // hit flash: red vignette (also a faint pulse while burning)
  const burn = plane.alive && player.health < 25 ? 0.10 + 0.05 * Math.sin(S.simT * 6) : 0;
  const va = Math.max(S.flashT * S.flashK * 0.75, burn);
  if (va > 0.01 && game.mode) {
    const g = hx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.hypot(w, h) * 0.55);
    g.addColorStop(0, 'rgba(255,30,15,0)'); g.addColorStop(1, `rgba(200,12,6,${va.toFixed(3)})`);
    hx.fillStyle = g; hx.fillRect(0, 0, w, h);
  }
  if (!FIGHT(game.mode)) rwrRect.r = 0;   // no dial: the wind dial (environment.js) takes its place
  if (!FIGHT(game.mode) || game.paused || !plane.alive) return;
  const s = ctx.hudStyle || {};
  HS = { amber: s.amber || '#FFD891', dim: s.amberDim || 'rgba(255,216,145,0.5)', red: s.red || '#FF5A48', halo: s.halo || 'rgba(24,12,4,0.55)' };
  const font = s.font || 'sans-serif';
  // place: above the round moving map (bottom right), centred on it
  if ((mapT -= 1) <= 0) {
    mapT = 60; const el = document.getElementById('minimap');
    const r = el && el.offsetWidth ? el.getBoundingClientRect() : null;
    mapRect = r ? { x: r.left + r.width / 2, top: r.top } : null;
  }
  const R = h < 700 ? 36 : 44;
  const cx = mapRect ? mapRect.x : w - 18 - 108, cy = (mapRect ? mapRect.top : h - 250) - R - 24;
  rwrRect.x = cx; rwrRect.y = cy; rwrRect.r = R;
  const hot = missileOnPlayer(), lk = anyLock(), flash = Math.floor(S.simT * 5) % 2 === 0;
  hx.fillStyle = 'rgba(12,21,39,0.45)'; hx.beginPath(); hx.arc(cx, cy, R, 0, 7); hx.fill();
  hx.beginPath(); hx.arc(cx, cy, R, 0, 7); ink2(hx, hot ? HS.red : lk ? HS.amber : HS.dim, 1.4);
  hx.beginPath(); hx.arc(cx, cy, R * 0.5, 0, 7); hx.setLineDash([2, 4]); ink2(hx, HS.dim, 1); hx.setLineDash([]);
  hx.beginPath();
  for (let i = 0; i < 12; i++) { const a = i * Math.PI / 6, l = i % 3 ? 4 : 7; hx.moveTo(cx + Math.sin(a) * R, cy - Math.cos(a) * R); hx.lineTo(cx + Math.sin(a) * (R - l), cy - Math.cos(a) * (R - l)); }
  ink2(hx, HS.dim, 1);
  // own jet
  hx.beginPath(); hx.moveTo(cx, cy - 5); hx.lineTo(cx, cy + 5); hx.moveTo(cx - 5, cy); hx.lineTo(cx + 5, cy); hx.moveTo(cx - 2.5, cy + 4); hx.lineTo(cx + 2.5, cy + 4);
  ink2(hx, HS.amber, 1.3);
  hx.font = `800 13px ${font}`; hx.textAlign = 'center'; hx.textBaseline = 'middle';
  const hdg = Math.atan2(plane.fwd.x, -plane.fwd.z);
  const sym = (p, ch, rr, col, ring, line) => {
    const b = Math.atan2(p.x - plane.pos.x, -(p.z - plane.pos.z)) - hdg, x = cx + Math.sin(b) * rr, y = cy - Math.cos(b) * rr;
    if (line) { hx.beginPath(); hx.moveTo(cx + Math.sin(b) * 7, cy - Math.cos(b) * 7); hx.lineTo(cx + Math.sin(b) * (rr - 8), cy - Math.cos(b) * (rr - 8)); ink2(hx, col, 1.4); }
    if (ring) { hx.beginPath(); hx.moveTo(x, y - 10); hx.lineTo(x + 10, y); hx.lineTo(x, y + 10); hx.lineTo(x - 10, y); hx.closePath(); ink2(hx, col, 1.3); }
    txt2(hx, ch, x, y + 0.5, col);
  };
  for (const e of emitters) {
    if (!e.painted && e.state === 'off') continue;
    if (e.kind === 'radar') { sym(e.pos, 'R', R * 0.8, HS.dim, false, false); continue; }
    const lock = e.state === 'lock' || e.state === 'launch';
    if (lock && !flash) continue;
    sym(e.pos, 'S', R * (0.45 + 0.35 * clamp(e.dist / 10000, 0, 1)), lock ? HS.red : HS.amber, lock, false);
  }
  for (const m of missiles) {
    if (!m.alive || !m.guided || m.target !== PLAYER) continue;
    const d = m.pos.distanceTo(plane.pos);
    sym(m.pos, 'M', R * (0.3 + 0.55 * clamp(d / 8000, 0, 1)), HS.red, flash, true);
  }
  for (const x of ext) {
    if (!x.pos) continue;
    const d = x.pos.distanceTo(plane.pos), isM = x.kind === 'missile', lock = x.state === 'lock' || x.state === 'launch';
    if (lock && !isM && !flash) continue;
    sym(x.pos, isM ? 'M' : x.kind === 'sam' ? 'S' : 'D', R * (0.3 + 0.55 * clamp(d / 8000, 0, 1)), isM || lock ? HS.red : HS.amber, lock, isM);
  }
  hx.font = `700 10px ${font}`; hx.textBaseline = 'alphabetic';
  txt2(hx, hot ? 'MISSILE' : lk ? 'LOCK' : 'RWR', cx, cy + R + 13, hot || lk ? HS.red : HS.dim);
  // countermeasure cues (centre, below the flight path area)
  const qy = h / 2 + Math.min(150, h * 0.22);
  if (S.cue && S.cueOff <= 0 && Math.floor(S.simT * 4) % 2 === 0) {
    hx.font = `800 22px ${font}`; hx.textAlign = 'center'; txt2(hx, 'FLARES!', w / 2, qy, HS.red);
    hx.font = `700 11px ${font}`; txt2(hx, 'Z  ·  FLR ' + S.flares + '  CHF ' + S.chaff, w / 2, qy + 16, HS.amber);
  } else if (S.autoFlash > 0) {
    hx.font = `700 13px ${font}`; hx.textAlign = 'center'; txt2(hx, 'CMS AUTO · DISPENSE', w / 2, qy, HS.amber);
  }
}

// =====================================================================
// Shake (camera already placed by flight.js this frame; we only add a decaying offset before the render)
// =====================================================================
function applyShake(dt) {
  if (S.flashT > 0) S.flashT = Math.max(0, S.flashT - dt / 1.1);
  if (S.shake < 0.01 || !ctx.plane.alive || ctx.game.paused) { S.shake *= Math.exp(-dt * 5); return; }
  const cam = ctx.camera, a = S.shake;
  cam.position.x += rnd(-1, 1) * a * 0.9; cam.position.y += rnd(-1, 1) * a * 0.9; cam.position.z += rnd(-1, 1) * a * 0.9;
  cam.quaternion.multiply(_q.setFromEuler(_eu.set(rnd(-1, 1) * 0.012 * a, rnd(-1, 1) * 0.012 * a, rnd(-1, 1) * 0.02 * a)));
  cam.updateMatrixWorld();
  S.shake *= Math.exp(-dt * 5);
}

// =====================================================================
// Reset / respawn
// =====================================================================
function resetAll() {
  clearMissiles();
  for (const f of flares) { f.alive = false; f.sp.visible = false; }
  for (const c of chaffs) c.alive = false;
  clearChaff(); cutTow(false);
  S.chaff = T.chaff; S.chaffRegenT = 0; S.qF = S.qC = 0; S.towLeft = T.towed; S.cue = false;
  for (const e of emitters) { e.state = 'off'; e.lockT = 0; e.cd = 0; e.sees = false; e.painted = false; e.seenT = -1e9; }
  S.flares = T.flares; S.flareRegenT = 0; S.sinceSpawn = 0; S.tracked = false; S.trackT = -1e9; S.lastLaunch = -1e9;
  player.reset(); fireSprite.visible = false;
  if (S.thrustBase) FM.thrustDry = S.thrustBase;
}

function computeActive() {
  const { plane, game } = ctx;
  if (!FIGHT(game.mode) || !plane.alive || plane.onGround) return false;
  if (S.sinceSpawn < T.grace) return false;
  return runwayDist(plane.pos) > T.safeRadius;
}

// =====================================================================
export async function init() {
  glowTex = glowTexture([[0, 'rgba(255,255,255,1)'], [0.18, 'rgba(255,235,190,0.95)'], [0.45, 'rgba(255,150,50,0.35)'], [1, 'rgba(255,90,0,0)']]);
  flareMat = glowMat(hdr(1.0, 0.78, 0.5, 7));     // magnesium flare: white-hot, blooms
  exhaustMat = glowMat(hdr(1.0, 0.62, 0.3, 5));
  fireMat = glowMat(hdr(1.0, 0.38, 0.08, 2.0));   // engine fire: orange, gentle bloom
  group = new THREE.Group(); ctx.scene.add(group);
  buildParticles();
  const geos = missileGeos(), mats = {
    body: new THREE.MeshStandardMaterial({ color: 0x8a8f78, roughness: 0.55, metalness: 0.2 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x3b3f44, roughness: 0.5, metalness: 0.4 }),
    glow: new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.55, 0.2, 5), fog: false }),
  };
  for (let i = 0; i < MAX_MSL; i++) {
    const g = buildMissileMesh(mats, geos); group.add(g);
    const fl = new THREE.Sprite(exhaustMat); fl.visible = false; group.add(fl);
    missiles.push({ g, flare: fl, alive: false, pos: new V3(), prev: new V3(), vel: new V3(), dir: new V3(), lastEmit: new V3(),
      t: 0, burn: T.burn, guided: false, target: null, site: null, lostT: 0, checkT: 0, blockT: 0, aLat: 0, reason: '', minD: 1e9 });
  }
  for (let i = 0; i < MAX_FLARES; i++) {
    const sp = new THREE.Sprite(flareMat); sp.visible = false; group.add(sp);
    flares.push({ pos: new V3(), vel: new V3(), alive: false, life: 0, t: 0, smokeT: 0, sp, kind: 'flare' });
  }
  for (let i = 0; i < MAX_CHAFF; i++) chaffs.push({ pos: new V3(), vel: new V3(), alive: false, life: 0, t: 0, kind: 'chaff' });
  buildChaff();
  {   // towed decoy pod + tow line
    const pod = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.9, 8).rotateX(Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x6b6f73, roughness: 0.5, metalness: 0.5 }));
    const fins = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.12).translate(0, 0, -0.4), new THREE.MeshStandardMaterial({ color: 0x4a4d50, roughness: 0.6 }));
    pod.add(body, fins); pod.visible = false; group.add(pod);
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const line = new THREE.Line(lg, new THREE.LineBasicMaterial({ color: 0x2a2a2a, transparent: true, opacity: 0.55 }));
    line.frustumCulled = false; line.visible = false; group.add(line);
    tow.mesh = pod; tow.line = line;
  }
  fireSprite = new THREE.Sprite(fireMat); fireSprite.visible = false; group.add(fireSprite);
  S.thrustBase = FM.thrustDry;
  ctx.game.difficulty ??= 'normal';
  buildEmitters();

  ctx.player = player;
  ctx.threats = {
    registerThreat(id, o = {}) {
      let x = extById.get(id);
      if (!x) { x = { id, pos: o.pos || new V3(), kind: o.kind || 'drone', state: o.state || 'search' }; extById.set(id, x); ext.push(x); }
      else { if (o.pos) x.pos = o.pos; if (o.kind) x.kind = o.kind; if (o.state) x.state = o.state; }
      return x;
    },
    unregisterThreat(id) {
      const x = extById.get(id); if (!x) return;
      extById.delete(id); const i = ext.indexOf(x); if (i >= 0) ext.splice(i, 1);
    },
    launchEnemyMissile(fromPos, fromVel, opt) {
      if (!S.active || !fromPos) return null;
      return spawnMissile(fromPos, fromVel || _f.set(0, 40, 0), null, opt);
    },
    active: () => S.active,
    dropFlares,
    // ground service (fuel.js, combat.js): flares, chaff and towed decoys back to full
    needsRefill: () => S.flares < T.flares || S.chaff < T.chaff || S.towLeft < T.towed,
    refill() { S.flares = T.flares; S.chaff = T.chaff; S.towLeft = T.towed; S.flareRegenT = S.chaffRegenT = 0; },
    get cmMode() { return S.cm; }, setCmMode, chaff: chaffs, tow,
    get difficulty() { return DIFF[ctx.game.difficulty] ? ctx.game.difficulty : 'normal'; },
    tune: T, difficulties: DIFF, state: S, emitters, missiles, flares, rwrRect,
  };
  ctx.input.onPress(code => {
    if (code === 'KeyZ') dropFlares();
    else if (code === 'KeyL' && ctx.game.mode && !ctx.game.paused) setCmMode(CM_MODES[(CM_MODES.indexOf(S.cm) + 1) % CM_MODES.length]);
  });
  ctx.resetHooks.push(resetAll);
  ctx.hudHooks.push(drawHud);
  ctx.statHooks.push(() => {
    if (!FIGHT(ctx.game.mode)) return '';
    const hp = Math.round(player.health), col = hp < 25 ? (HS?.red || '#FF5A48') : hp < 50 ? '#FFB040' : '';
    return `<span class="k">INTEG</span>${col ? `<b style="color:${col}">${hp}%</b>` : hp + '%'} <span class="k">CM</span>${S.cm} <span class="k">FLR</span>${S.flares} <span class="k">CHF</span>${S.chaff}`;
  });
  const prevWarn = ctx.warning;
  ctx.warning = () => warning() || prevWarn?.() || '';
}

export function update(dt, now) {
  void now;
  const { game, plane, camera, renderer } = ctx;
  if (!sitesRef) buildEmitters();
  if (!game.mode) return;
  applyQuality();
  pMat.uniforms.uPx.value = camera.projectionMatrix.elements[5] * renderer.domElement.height * (ctx.perf?.renderScale ?? 1) * 0.5;
  fireSprite.visible = false;
  cMat.uniforms.uPx.value = pMat.uniforms.uPx.value;
  if (game.paused) { flushParticles(); flushChaff(); return; }
  S.simT += dt; pMat.uniforms.uTime.value = S.simT; cMat.uniforms.uTime.value = S.simT;
  cMat.uniforms.uWind.value.set(ctx.wind?.x || 0, 0, ctx.wind?.z || 0); cMat.uniforms.uLight.value = 1 - 0.8 * night();
  pMat.uniforms.uHot.value = HOT * (1 + 0.3 * night());
  const uw = pMat.uniforms.uWind.value, kw = 1 - Math.exp(-dt / 6), wd = ctx.wind;
  uw.x += ((wd ? wd.x * 0.85 : 0) + 1.2 - uw.x) * kw; uw.y += ((wd ? wd.y * 0.5 : 0) + 0.6 - uw.y) * kw; uw.z += ((wd ? wd.z * 0.85 : 0) + 0.6 - uw.z) * kw;

  // respawn / death
  if (plane.alive && !S.prevAlive) resetAll();
  if (!plane.alive && S.prevAlive) { for (const m of missiles) if (m.alive) loseMissile(m, 'dead'); S.qF = S.qC = 0; }
  S.prevAlive = plane.alive;
  if (!FIGHT(game.mode)) {   // race mode: nothing lives here
    if (missiles.some(m => m.alive) || flares.some(f => f.alive) || chaffs.some(c => c.alive) || tow.out) resetAll();
    S.active = false; flushParticles(); flushChaff(); return;
  }
  if (ctx.tutorialActive) {   // tutorial: no SAMs and no missiles, but the flares / chaff its last step asks for do work
    S.active = false; S.flareCd -= dt;
    updateFlares(dt); updateChaff(dt); flushParticles(); flushChaff(); return;
  }
  if (plane.alive) S.sinceSpawn += dt;
  S.active = computeActive();
  S.flareCd -= dt;
  if (S.flares < T.flares && plane.alive && (S.flareRegenT += dt) >= T.flareRegen) { S.flares++; S.flareRegenT = 0; }
  if (S.chaff < T.chaff && plane.alive && (S.chaffRegenT += dt) >= T.chaffRegen) { S.chaff++; S.chaffRegenT = 0; }

  // line of sight checks: 2 emitters per frame (round robin), each ≤ 110 terrain samples
  const n = emitters.length;
  for (let k = 0; k < Math.min(2, n); k++) updateSees(emitters[S.losIdx++ % n]);
  for (const e of emitters) if (e.kind === 'radar' && e.sees && siteLive(e)) S.trackT = S.simT;
  S.tracked = S.active && S.simT - S.trackT < T.trackHold;
  updateSams(dt);
  for (const m of missiles) if (m.alive) updateMissile(m, dt);
  updateCms(dt);
  updateFlares(dt);
  updateChaff(dt);
  updateTow(dt);
  updateDamageFx(dt);
  updateTones(dt);
  applyShake(dt);
  flushParticles();
  flushChaff();
}
