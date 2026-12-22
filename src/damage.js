// Persistent blast damage: scorch areas on the terrain, ground / roof fires, burnt-area stat, minimap blotches.
// Optional module (auto-loaded by main.js): export init() + update(dt).
//
// bombs.js calls ctx.damage.blast(p, blastR, k) on every detonation (blastR = zero-damage radius, k = energy scale).
// Each blast adds a burn circle to ctx.damage.areas = [{x, z, r, t, id, k, seed}] (newest last, the latest MAX_AREAS kept;
// r = burn edge ≈ SCORCH_K × blastR, t = ctx.damage.now at the blast). Consumers:
//   - this module: one terrain-draped multiply decal per area (charred centre ~0.33 r, brown burnt ring ~0.66 r,
//     ash-grey fringe to r, noisy edge; 4 canvas variants, random rotation) + flame/smoke emitters on vegetation.
//   - trees.js: re-applies the circles whenever it (re)builds instances (knocked down < ~0.3 r, burnt snags < ~0.6 r,
//     scorched brown crowns to the edge). ctx.damage.version changes on every add, ctx.damage.epoch on reset.
//   - buildings.js: cosmetic soot / blown windows / roof holes from the latest 32 circles (shader uniforms only).
// Particles go through bombs.js' GPU ring buffer (ctx.bombs.emit) — glow particles start HDR white-hot → bloom.
// Debug: ?dmgcam  parks the camera high above the ?autobomb site so the whole burnt area is in view
//        (or at ctx.damage.cam = {p: [x,y,z], look: [x,y,z]} when set from the console).
import { ctx, THREE } from './ctx.js';

const MAX_AREAS = 80, MAX_FIRES = 72, DECAL_N = 40;
const SCORCH_K = 1.5;          // burn-edge radius / blast zero-damage radius
const EDGE = 0.8;              // nominal burn edge in the decal texture (fraction of the decal half-size)
const BURN_CELL = 20;          // m, raster for the burnt-area stat
const Q = new URLSearchParams(location.search);
const DMGCAM = Q.has('dmgcam');

const rnd = (a, b) => a + Math.random() * (b - a);
const night = () => Math.min(1, Math.max(0, ctx.timeOfDay?.nightFactor || 0));

const areas = [], decals = [], fires = [], burnt = new Set();
const D = { areas, version: 0, epoch: 0, lastId: 0, now: 0, fires, blast, reset, burntHa: () => burnt.size * BURN_CELL * BURN_CELL / 1e4 };
let mats = [], group;

// exact height of the rendered terrain triangles (same as bombs.js)
function triHeight(x, z) {
  const w = ctx.world, W = w.W, H = w.H, hts = w.hts;
  let fi = (x - w.X0) / w.cell - 0.5, fj = (z - w.Z0) / w.cell - 0.5;
  fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
  const h00 = hts[k], h10 = hts[k + 1], h01 = hts[k + W], h11 = hts[k + W + 1];
  return a + b <= 1 ? h00 + a * (h10 - h00) + b * (h01 - h00) : h11 + (1 - a) * (h01 - h11) + (1 - b) * (h10 - h11);
}

// ---------------------------------------------------------------- decals
function decalGeometry(N) {
  const g = new THREE.BufferGeometry(), n = N + 1;
  const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), idx = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = j * n + i; uv[2 * k] = i / N; uv[2 * k + 1] = 1 - j / N; }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const a = j * n + i, b = a + 1, c = a + n, d = c + 1; idx.push(a, c, b, b, c, d); }
  const pa = new THREE.BufferAttribute(pos, 3); pa.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pa); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.setIndex(idx);
  g.userData.N = N;
  return g;
}
function drape(mesh, cx, cz, half, ang) {
  const g = mesh.geometry, N = g.userData.N, n = N + 1, pos = g.attributes.position.array;
  const c = Math.cos(ang), s = Math.sin(ang), h0 = triHeight(cx, cz);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const u = (i / N * 2 - 1) * half, v = (j / N * 2 - 1) * half;
    const x = cx + u * c - v * s, z = cz + u * s + v * c, k = 3 * (j * n + i);
    pos[k] = x - cx; pos[k + 1] = triHeight(x, z) - h0 + 0.3; pos[k + 2] = z - cz;
  }
  g.attributes.position.needsUpdate = true; g.computeBoundingSphere();
  mesh.position.set(cx, h0, cz); mesh.updateMatrix(); mesh.updateMatrixWorld();
}
// texture = multiply factor for the terrain colour (white = untouched), painted in sRGB
function scorchTexture() {
  const N = 512, c = document.createElement('canvas'); c.width = c.height = N;
  const g = c.getContext('2d'), m = N / 2, R0 = m * EDGE;
  g.fillStyle = '#fff'; g.fillRect(0, 0, N, N);
  const ph = Array.from({ length: 15 }, () => Math.random() * 6.283);
  const edge = (a, s, o) => 1 + s * (0.10 * Math.sin(3 * a + ph[o]) + 0.07 * Math.sin(5 * a + ph[o + 1]) + 0.05 * Math.sin(9 * a + ph[o + 2])
    + 0.035 * Math.sin(17 * a + ph[o + 3]) + 0.02 * Math.sin(31 * a + ph[o + 4]));
  const blob = (rad, s, o, col, blur) => {
    g.filter = blur ? `blur(${blur}px)` : 'none'; g.fillStyle = col; g.beginPath();
    for (let i = 0; i <= 160; i++) { const a = i / 160 * 6.2832, rr = rad * edge(a, s, o); g.lineTo(m + Math.cos(a) * rr, m + Math.sin(a) * rr); }
    g.closePath(); g.fill();
  };
  const dot = (r0, r1, rad, col, blur) => {
    const a = Math.random() * 6.283, r = rnd(r0, r1) * R0;
    g.filter = blur ? `blur(${blur}px)` : 'none'; g.fillStyle = col;
    g.beginPath(); g.arc(m + Math.cos(a) * r, m + Math.sin(a) * r, rad, 0, 7); g.fill();
  };
  blob(R0, 0.5, 0, 'rgb(234,216,204)', 10);                                     // ash-grey scorched fringe
  for (let i = 0; i < 26; i++) dot(0.6, 1.02, rnd(8, 26), Math.random() < 0.55 ? 'rgb(250,246,240)' : 'rgb(206,174,150)', 7);   // patchy burn
  blob(R0 * 0.66, 0.8, 5, 'rgb(184,138,104)', 9);                               // brown burnt ring
  for (let i = 0; i < 70; i++) dot(0.25, 0.72, rnd(4, 14), Math.random() < 0.5 ? 'rgb(130,96,72)' : 'rgb(206,166,134)', 4);
  blob(R0 * 0.33, 1.0, 10, 'rgb(72,64,58)', 6);                                 // charred centre
  g.filter = 'none';
  g.lineCap = 'round';
  for (let i = 0; i < 70; i++) {                                                // radial blast streaks
    const a = Math.random() * 6.283, r0 = R0 * rnd(0.05, 0.2), r1 = R0 * rnd(0.35, 0.8);
    g.strokeStyle = `rgba(40,32,26,${rnd(0.08, 0.22)})`; g.lineWidth = rnd(2, 6);
    g.beginPath(); g.moveTo(m + Math.cos(a) * r0, m + Math.sin(a) * r0); g.lineTo(m + Math.cos(a) * r1, m + Math.sin(a) * r1); g.stroke();
  }
  for (let i = 0; i < 160; i++) dot(0, 0.4, rnd(1.5, 5), `rgba(150,146,140,${rnd(0.3, 0.7)})`, 0);   // ash flecks in the char
  g.filter = 'none';
  const e = g.createRadialGradient(m, m, m * 0.9, m, m, m); e.addColorStop(0, 'rgba(255,255,255,0)'); e.addColorStop(1, '#fff');
  g.fillStyle = e; g.fillRect(0, 0, N, N);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}
function decalMaterial(map) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uFade: { value: new THREE.Vector2(9000, 17000) } },
    transparent: true, depthWrite: false, fog: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor,   // out = terrain × factor (keeps its lighting / atmosphere)
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    vertexShader: /* glsl */`
      varying vec2 vUv; varying float vDist;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() {
        vUv = uv;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float d = length(mv.xyz); vDist = d;
        mv.xyz *= 1.0 - min(0.3 + d * 0.0025, d * 0.5) / max(d, 1e-3);   // pull towards the camera (coarse far terrain LODs)
        gl_Position = projectionMatrix * mv;
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D map; uniform vec2 uFade;
      varying vec2 vUv; varying float vDist;
      #include <common>
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        vec3 f = texture2D(map, vUv).rgb;
        f = mix(f, vec3(1.0), smoothstep(uFade.x, uFade.y, vDist));
        gl_FragColor = vec4(f, 1.0);
      }`,
  });
}

// ---------------------------------------------------------------- vegetation lookup (forest mask + photo greenness)
let FM = null, FW = 0, FH = 0, photo = null, PW = 0, PH = 0, vegInit = false;
function initVeg() {
  vegInit = true;
  const F = ctx.world.forest;
  if (F?.bits) { FM = F.bits; FW = F.w; FH = F.h; } else ctx.world.loadForest?.()?.then(f => { if (f?.bits) { FM = f.bits; FW = f.w; FH = f.h; } });
  try {
    const img = ctx.orthoImg;
    if (img?.width) {
      PW = Math.round(512 * ctx.world.WM / 33190); PH = Math.round(PW * img.height / img.width);   // ~65 m/px
      const c = document.createElement('canvas'); c.width = PW; c.height = PH;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, PW, PH);
      photo = g.getImageData(0, 0, PW, PH).data;
    }
  } catch (e) { photo = null; }
}
// 0 = nothing to burn (rock, water, road, roof), 1 = meadow / field, 2 = forest
function vegetation(x, z) {
  if (!vegInit) initVeg();
  const w = ctx.world, u = (x - w.X0) / w.WM, v = (z - w.Z0) / w.DM;
  if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
  if (ctx.buildingTopAt && ctx.buildingTopAt(x, z) > -Infinity) return 0;
  if (triHeight(x, z) > 2350) return 0;
  if (FM) { const k = Math.floor(v * FH) * FW + Math.floor(u * FW); if ((FM[k >> 3] >> (k & 7)) & 1) return 2; }
  if (photo) {
    const q = 4 * (Math.floor(v * PH) * PW + Math.floor(u * PW)), r = photo[q], gg = photo[q + 1], b = photo[q + 2];
    if (gg > r * 1.02 && gg > b * 1.08 && r + gg + b < 520) return 1;
  }
  return 0;
}

// ---------------------------------------------------------------- fires
function addFire(x, y, z, kind, burnT, smoulderT, size) {
  for (const f of fires) if (f.on && Math.abs(f.x - x) < 6 && Math.abs(f.z - z) < 6) return;
  let f = fires.find(f => !f.on);
  if (!f) { f = fires[0]; for (const g of fires) if (g.t - g.burnT > f.t - f.burnT) f = g; }   // recycle the oldest smoulder
  Object.assign(f, { on: true, x, y, z, kind, burnT, smoulderT, size, t: 0, accF: 0, accS: 0, seed: Math.random() });
}
function spawnFires(a) {
  const q = ctx.quality?.particles ?? 1, n = Math.round(rnd(7, 11) * Math.max(0.45, Math.min(1, q)));
  for (let i = 0, tries = 0; i < n && tries < n * 4; tries++) {
    const ang = Math.random() * 6.283, u = rnd(0.08, 0.78) * a.r, x = a.x + Math.cos(ang) * u, z = a.z + Math.sin(ang) * u;
    const veg = vegetation(x, z); if (!veg) continue;
    i++;
    const forest = veg === 2;
    addFire(x, triHeight(x, z), z, forest ? 'forest' : 'meadow', rnd(30, 90) * (forest ? 1 : 0.7), rnd(120, 300), (forest ? 1.25 : 0.8) * rnd(0.8, 1.2));
  }
  // houses: a short roof fire + longer smoke on the 1-3 buildings closest to the impact
  const B = ctx.buildings; if (!B?.query) return;
  const near = B.query(a.x, a.z, a.r * 0.4).map(b => ({ b, d: Math.hypot((b.x0 + b.x1) / 2 - a.x, (b.z0 + b.z1) / 2 - a.z) })).filter(o => o.d < a.r * 0.4);
  near.sort((p, q) => p.d - q.d);
  for (let i = 0; i < Math.min(3, near.length); i++) {
    const { b, d } = near[i];
    if (i > 0 && Math.random() > 1 - d / (a.r * 0.4)) continue;
    addFire((b.x0 + b.x1) / 2, b.top - 0.5, (b.z0 + b.z1) / 2, 'roof', rnd(18, 45), rnd(120, 220), Math.min(1.3, 0.6 + Math.sqrt((b.x1 - b.x0) * (b.z1 - b.z0)) / 40));
  }
}
function updateFires(dt) {
  const emit = ctx.bombs?.emit; if (!emit) return;
  const cam = ctx.camera.position, nf = night();
  for (const f of fires) {
    if (!f.on) continue;
    f.t += dt;
    const t = f.t;
    if (t > f.burnT + f.smoulderT) { f.on = false; continue; }
    const dist = Math.hypot(f.x - cam.x, f.z - cam.z, f.y - cam.y);
    if (dist > 14000) continue;
    const s = f.size, J = 4 + 3 * s;
    if (t < f.burnT) {
      const I = Math.min(1, t / 2.5) * Math.min(1, (f.burnT - t) / 12);
      if (dist < 9000) {
        f.accF += dt * (f.kind === 'forest' ? 11 : f.kind === 'roof' ? 9 : 6) * I * (1 + 0.5 * nf);
        while (f.accF >= 1) {   // flame tongues: start HDR white-hot, cool to orange, then dark
          f.accF -= 1;
          const life = rnd(0.6, 1.25);
          emit(f.x + rnd(-J, J), f.y + 0.3, f.z + rnd(-J, J), rnd(-1, 1), rnd(3.5, 7.5) * s, rnd(-1, 1), life,
            rnd(1.6, 3) * s, rnd(4.5, 8.5) * s * (1 + 0.35 * nf), 0.1, 0.09, 0.085, 0.9, 1, life * (0.5 + 0.25 * nf), 0.6, 1.5);
        }
      }
      f.accS += dt * 2.2 * I * (dist > 5000 ? 0.5 : 1);
      while (f.accS >= 1) {
        f.accS -= 1;
        const l = f.kind === 'forest' ? rnd(0.06, 0.11) : rnd(0.1, 0.17);
        emit(f.x + rnd(-J, J), f.y + 4, f.z + rnd(-J, J), rnd(-1, 1), rnd(6, 11), rnd(-1, 1), rnd(12, 18),
          6 * s, rnd(30, 55) * s, l, l * 0.97, l * 0.94, 0.55, 0, 0, 0.05, 0.3);
      }
    } else {   // smouldering: thin light smoke
      const k = 1 - (t - f.burnT) / f.smoulderT;
      f.accS += dt * 0.7 * k * (dist > 5000 ? 0.5 : 1);
      while (f.accS >= 1) {
        f.accS -= 1;
        const l = rnd(0.24, 0.32);
        emit(f.x + rnd(-J, J), f.y + 1, f.z + rnd(-J, J), rnd(-0.6, 0.6), rnd(2.5, 4.5), rnd(-0.6, 0.6), rnd(14, 20),
          4 * s, rnd(20, 32) * s, l, l * 0.98, l * 0.96, 0.22 + 0.15 * k, 0, 0, 0.05, 0.2);
      }
    }
  }
}

// ---------------------------------------------------------------- API
function blast(p, blastR = 160, k = 1) {
  if (!group) return null;
  const r = blastR * SCORCH_K * rnd(0.9, 1.1);
  const a = { x: p.x, z: p.z, r, t: D.now, id: ++D.lastId, k, seed: Math.random(), decal: null, dr: r, ang: 0 };
  if (areas.length >= MAX_AREAS) { const old = areas.shift(); if (old.decal) { old.decal.visible = false; old.decal.userData.free = true; } }
  areas.push(a);
  // decal: a blast close to a recent scorch grows that one (stacked multiply decals would turn the stick area pitch black)
  let host = null;
  for (const b of areas) if (b.decal && D.now - b.t < 180 && Math.hypot(b.x - a.x, b.z - a.z) < 0.45 * b.r) { host = b; break; }
  if (host) {
    const need = Math.hypot(host.x - a.x, host.z - a.z) + 0.8 * r;
    if (need > host.dr * 1.02 && host.dr < host.r * 1.45) { host.dr = Math.min(host.r * 1.45, need); drape(host.decal, host.x, host.z, host.dr / EDGE, host.ang); }
  } else {
    const d = decals.find(m => m.userData.free) || decals[0];
    d.userData.free = false; a.decal = d; a.ang = Math.random() * 6.283;
    d.material = mats[(Math.random() * mats.length) | 0];
    drape(d, a.x, a.z, r / EDGE, a.ang); d.visible = true;
  }
  const rb = r * 0.8, n = Math.ceil(rb / BURN_CELL);   // burnt-area raster
  const ci = Math.floor(a.x / BURN_CELL), cj = Math.floor(a.z / BURN_CELL);
  for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) if ((i * i + j * j) * BURN_CELL * BURN_CELL <= rb * rb) burnt.add((ci + i) * 65536 + (cj + j));
  spawnFires(a);
  D.version++;
  return a;
}
function reset() {
  areas.length = 0; burnt.clear();
  for (const d of decals) { d.visible = false; d.userData.free = true; }
  for (const f of fires) f.on = false;
  D.epoch++; D.version++;
}

// ---------------------------------------------------------------- minimap + stats
function miniScale(toMini) { const a = toMini({ x: 0, z: 0 }), b = toMini({ x: 1000, z: 0 }); return (b[0] - a[0]) / 1000; }
function drawBurnt(mx, toMini) {   // under the bombs.js craters / site icons
  if (!ctx.game.mode || !areas.length) return;
  const s = miniScale(toMini);
  for (const a of areas) {
    const [x, y] = toMini(a), pr = Math.max(2.4, a.r * 0.8 * s);
    if (x < -pr || y < -pr || x > 400 + pr || y > 400 + pr) continue;
    mx.fillStyle = 'rgba(96,34,14,0.42)';
    for (let i = 0; i < 3; i++) {
      const an = a.seed * 20 + i * 2.1, o = pr * 0.28;
      mx.beginPath(); mx.arc(x + Math.cos(an) * o, y + Math.sin(an) * o, pr * (0.72 + 0.1 * i), 0, 7); mx.fill();
    }
    mx.fillStyle = 'rgba(28,12,6,0.6)'; mx.beginPath(); mx.arc(x, y, Math.max(1.4, pr * 0.42), 0, 7); mx.fill();
  }
}
function drawFires(mx, toMini) {
  if (!ctx.game.mode) return;
  const T = performance.now() / 1000;
  for (const f of fires) {
    if (!f.on) continue;
    const [x, y] = toMini(f);
    if (f.t < f.burnT) {
      const fl = 0.55 + 0.45 * Math.sin(T * 13 + f.seed * 50) * Math.sin(T * 7.3 + f.seed * 20);
      mx.fillStyle = `rgba(255,${120 + 70 * fl | 0},30,${0.55 + 0.45 * fl})`;
      mx.beginPath(); mx.arc(x, y, 1.3 + 0.8 * fl, 0, 7); mx.fill();
    } else { mx.fillStyle = 'rgba(170,170,170,0.45)'; mx.fillRect(x - 0.8, y - 0.8, 1.6, 1.6); }
  }
}
function stat() {
  if (!ctx.game.mode || !burnt.size) return '';
  let n = 0; for (const f of fires) if (f.on && f.t < f.burnT) n++;
  return `<span class="k">BURNT</span>${D.burntHa().toFixed(1)} ha${n ? ` · ${n} fires` : ''}`;
}

// ---------------------------------------------------------------- init / update
export async function init() {
  group = new THREE.Group(); group.name = 'damage';
  ctx.scene.add(group);
  for (let i = 0; i < 4; i++) mats.push(decalMaterial(scorchTexture()));
  const geoN = DECAL_N;
  for (let i = 0; i < MAX_AREAS; i++) {
    const m = new THREE.Mesh(decalGeometry(geoN), mats[i % mats.length]);
    m.visible = false; m.matrixAutoUpdate = false; m.userData.free = true; m.frustumCulled = true; m.renderOrder = -8.5;   // before water (-8), pads, craters (-7.9 .. -7.7) and the clouds (-5)
    group.add(m); decals.push(m);
  }
  for (let i = 0; i < MAX_FIRES; i++) fires.push({ on: false, x: 0, y: 0, z: 0, t: 0, burnT: 0, smoulderT: 0, size: 1, accF: 0, accS: 0, kind: '', seed: 0 });
  ctx.damage = D;
  ctx.resetHooks.push(reset);
  ctx.miniHooks.unshift(drawBurnt);
  ctx.miniHooks.push(drawFires);
  ctx.statHooks?.push(stat);
}

export function update(dt) {
  const g = ctx.game;
  // build the vegetation lookup (overview photo readback, ~40 ms) while the menu is up, not on the first bomb of a flight
  if (!vegInit && !g.mode && ctx.orthoImg?.width && ctx.world?.forest?.bits) initVeg();
  if (!g.mode || g.paused) return;
  D.now += dt;
  updateFires(dt);
  if (DMGCAM && D.cam) {   // debug: ctx.damage.cam = {p: [x,y,z], look: [x,y,z]}
    const cam = ctx.camera; cam.position.set(...D.cam.p); cam.lookAt(...D.cam.look); cam.updateMatrixWorld();
  } else if (DMGCAM && ctx.bombs?.sites && ctx.plane) {
    let s = null, best = 1e18;
    const i = +Q.get('autobomb');
    if (Q.get('autobomb') && ctx.bombs.sites[i]) s = ctx.bombs.sites[i];
    else for (const x of ctx.bombs.sites) { const d = x.center.distanceToSquared(ctx.plane.pos); if (d < best) { best = d; s = x; } }
    if (s) {
      const cam = ctx.camera, c = s.center;
      cam.position.set(c.x + 260, c.y + 330, c.z + 400); cam.lookAt(c.x, c.y, c.z - 40); cam.updateMatrixWorld();
    }
  }
}
