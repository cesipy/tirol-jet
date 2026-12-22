// Hangar (J2, optional module): the Eurofighter on a turntable in an open hangar on the LOWI apron at dusk; pick a livery (J1).
//  · ctx.openHangar() / ctx.closeHangar() (the menu's "Hangar" button, ui.js); ?hangar opens it on start (?hangar=adler also selects).
//  · Own small scene, built on open and disposed on close: barrel-vault hangar, epoxy floor, turntable, warm lamps (HDR -> bloom),
//    the real dusk sky (sky.js) and the real terrain seen through the door (meshes sharing the terrain chunks' geometry + material).
//    ctx.jet is borrowed: moved into the hangar scene while open, back into ctx.scene on close. Own composer (bloom + FXAA).
//    While open ctx.render (a permanent gate installed in init) draws only the hangar; the valley is not rendered at all.
//  · Drag = orbit, wheel / pinch = zoom, idle = the turntable turns. Esc or "Fertig" closes (back to the menu).
//  · UI = DOM built here with its own <style> (menu fonts/colours via the CSS variables of index.html).
//    Locked liveries show a lock + the unlock condition (progress.js UNLOCKS: rank / ring-race medal) and the XP still missing;
//    logbook.js calls ctx.unlockLivery(id) (eurofighter.js; save profile unlocks.liveries) when a condition is met.
import { ctx, THREE, DEG } from './ctx.js';
import { LIVERIES, CUSTOM_PATTERNS, setLivery, getLivery, resolveLivery, liveryPreview, liveryUnlocked, animateJet } from './eurofighter.js';
import { makeSkyMaterial, setTimeOfDay, timeOfDay } from './sky.js';
import { UNLOCKS, rankIndex, XP_PER_RANK } from './progress.js';
import { save } from './save.js';
import { L } from './i18n.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';

const Q = new URLSearchParams(location.search);
// hangar site: LOWI south apron, in the airport.js layout frame F (along from the 08 threshold, across = south)
const F_A = [47.25914, 11.33154], F_B = [47.26176, 11.35763], SITE = { along: 1060, across: 300 };
const HW = 27, HL0 = -26, HL1 = 26, ARCH_H = 16;          // half width, door z, back wall z (local), arch height
const TABLE_R = 9.6, TABLE_H = 0.14, GEAR_H = 2.5;        // turntable; wheels touch y = -2.5 in jet space
const FAKE = { engine: 0, throttle: 0, gear: true, gearPos: 1, onGround: true, gSpeed: 0, speed: 0, aoa: 0, airbrake: 0, ctl: { pitch: 0, roll: 0, yaw: 0 } };

let H = null;   // open state

// ------------------------------------------------------------------------------------------------ textures
const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
function floorTexture() {
  const S = 1024, c = canvas(S, S), x = c.getContext('2d'), m = S / 48;   // 48 m square
  x.fillStyle = '#6d7170'; x.fillRect(0, 0, S, S);
  let seed = 3; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2600; i++) { x.fillStyle = `rgba(${r() < 0.5 ? '30,32,34' : '200,204,206'},${0.02 + r() * 0.04})`; const s = 4 + r() * 40; x.fillRect(r() * S, r() * S, s, s * (0.3 + r())); }
  x.strokeStyle = 'rgba(30,32,34,0.35)'; x.lineWidth = 1.2;                       // slab joints every 6 m
  for (let k = 0; k <= 8; k++) { x.beginPath(); x.moveTo(k * 6 * m, 0); x.lineTo(k * 6 * m, S); x.stroke(); x.beginPath(); x.moveTo(0, k * 6 * m); x.lineTo(S, k * 6 * m); x.stroke(); }
  x.strokeStyle = '#d9a92e'; x.lineWidth = 0.22 * m;                             // yellow safety lines
  x.strokeRect(2 * m, 2 * m, S - 4 * m, S - 4 * m);
  x.beginPath(); x.arc(S / 2, S / 2, (TABLE_R + 1.2) * m, 0, 7); x.stroke();
  x.lineWidth = 0.14 * m; x.setLineDash([1 * m, 0.7 * m]); x.beginPath(); x.moveTo(S / 2, 2 * m); x.lineTo(S / 2, S / 2 - (TABLE_R + 1.2) * m); x.stroke(); x.setLineDash([]);
  for (let k = 0; k < 24; k++) { x.fillStyle = k % 2 ? '#1b1c1d' : '#d9a92e'; x.fillRect(k * 2 * m, 0, 2 * m, 1.1 * m); }   // door hatch
  // tyre marks
  for (let i = 0; i < 6; i++) { x.strokeStyle = 'rgba(20,20,20,0.07)'; x.lineWidth = 0.4 * m; x.beginPath(); x.moveTo(S / 2 + (i - 3) * 1.5 * m, 0); x.quadraticCurveTo(S / 2 + (i - 3) * 2 * m, S * 0.25, S / 2 + (i - 3) * 0.6 * m, S * 0.4); x.stroke(); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
function corrugated(w, h, rep) {   // vertical corrugated metal + a few stains; colour + bump-ish shading
  const c = canvas(w, h), x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, w / rep, 0);
  g.addColorStop(0, '#a3aab0'); g.addColorStop(0.5, '#737b82'); g.addColorStop(1, '#a3aab0');
  x.fillStyle = g; x.fillRect(0, 0, w, h);
  let seed = 9; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 60; i++) { x.fillStyle = `rgba(50,48,46,${0.03 + r() * 0.04})`; x.fillRect(r() * w, r() * h, 2 + r() * 30, 20 + r() * 200); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; return t;
}
function backWallTexture() {
  const c = canvas(1024, 512), x = c.getContext('2d');
  x.fillStyle = '#5e6468'; x.fillRect(0, 0, 1024, 512);
  for (let i = 0; i < 1024; i += 16) { x.fillStyle = i % 32 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.12)'; x.fillRect(i, 0, 8, 512); }
  // red-white-red band + lettering
  x.fillStyle = '#c8102e'; x.fillRect(0, 300, 1024, 26); x.fillStyle = '#e6dcc4'; x.fillRect(0, 326, 1024, 26); x.fillStyle = '#c8102e'; x.fillRect(0, 352, 1024, 26);
  x.fillStyle = 'rgba(230,220,196,0.92)'; x.font = '800 64px "Big Shoulders Display", "Arial Narrow", sans-serif'; x.textAlign = 'center';
  x.fillText('FLIEGERHORST  INNSBRUCK', 512, 270);
  x.font = '700 30px "Big Shoulders Display", "Arial Narrow", sans-serif'; x.fillStyle = 'rgba(201,164,92,0.95)'; x.fillText('HANGAR 3  ·  LOWI  ·  581 M', 512, 430);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
function blobTexture() {
  const c = canvas(128, 128), x = c.getContext('2d'), g = x.createRadialGradient(64, 64, 4, 64, 64, 64);
  g.addColorStop(0, 'rgba(0,0,0,0.75)'); g.addColorStop(0.55, 'rgba(0,0,0,0.35)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128); return new THREE.CanvasTexture(c);
}

// ------------------------------------------------------------------------------------------------ scene
function buildScene() {
  const w = ctx.world, own = { geos: [], mats: [], texs: [] };
  const G = g => (own.geos.push(g), g), Mt = m => (own.mats.push(m), m), T = t => (own.texs.push(t), t);
  const FA = w.ll2world(...F_A), Fdir = w.ll2world(...F_B).sub(FA).setY(0).normalize(), Fn = new THREE.Vector3(-Fdir.z, 0, Fdir.x);
  const c = FA.clone().addScaledVector(Fdir, SITE.along).addScaledVector(Fn, SITE.across);
  // floor height: highest terrain in the footprint (so no terrain pokes through), + a little
  let fy = -Infinity;
  for (let a = -HW; a <= HW; a += 4) for (let b = HL0 - 30; b <= HL1; b += 4) { const p = c.clone().addScaledVector(Fdir, a).addScaledVector(Fn, b); fy = Math.max(fy, w.heightAt(p.x, p.z)); }
  c.y = fy + 0.12;
  const scene = new THREE.Scene();
  const root = new THREE.Group(); root.position.copy(c); root.rotation.y = Math.atan2(-Fdir.z, Fdir.x); scene.add(root);
  // the hangar (local: x along the runway, -z = door towards the runway / Nordkette, y up, floor y = 0)
  const steel = Mt(new THREE.MeshStandardMaterial({ color: 0x3a3e42, roughness: 0.55, metalness: 0.7 }));
  const skinTex = T(corrugated(512, 256, 16)); skinTex.repeat.set(10, 3);
  const shell = Mt(new THREE.MeshStandardMaterial({ map: skinTex, roughness: 0.55, metalness: 0.55, side: THREE.BackSide }));
  const arch = G(new THREE.CylinderGeometry(HW, HW, HL1 - HL0, 64, 1, true, -Math.PI / 2, Math.PI).rotateX(-Math.PI / 2).scale(1, ARCH_H / HW, 1).translate(0, 0, (HL0 + HL1) / 2));
  root.add(new THREE.Mesh(arch, shell));
  const ribGeo = G(new THREE.TorusGeometry(HW - 0.25, 0.22, 6, 48, Math.PI).scale(1, (ARCH_H - 0.25) / (HW - 0.25), 1));
  for (let z = HL0 + 0.3; z <= HL1; z += 6) { const r = new THREE.Mesh(ribGeo, steel); r.position.z = z; root.add(r); }
  // purlins along the vault
  const purl = G(new THREE.BoxGeometry(0.18, 0.18, HL1 - HL0));
  for (const t of [0.22, 0.42, 0.62, 0.8, 0.94]) for (const s of [-1, 1]) {
    const a = Math.PI / 2 - t * Math.PI / 2 * s, p = new THREE.Mesh(purl, steel);
    p.position.set(Math.cos(a) * (HW - 0.5), Math.sin(a) * (ARCH_H - 0.4), (HL0 + HL1) / 2); root.add(p);
  }
  // back wall (half ellipse) with the banner
  const sh = new THREE.Shape(); sh.moveTo(-HW, 0); sh.absellipse(0, 0, HW, ARCH_H, Math.PI, 0, true); sh.lineTo(-HW, 0);
  const bwg = G(new THREE.ShapeGeometry(sh, 48)), uv = bwg.attributes.uv, pos = bwg.attributes.position;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, (pos.getX(i) + HW) / (2 * HW), pos.getY(i) / ARCH_H);
  const back = new THREE.Mesh(bwg, Mt(new THREE.MeshStandardMaterial({ map: T(backWallTexture()), roughness: 0.7, metalness: 0.3, side: THREE.DoubleSide })));
  back.position.z = HL1; back.rotation.y = Math.PI; root.add(back);
  // door: open, the two leaves parked outside the arch, a heavy lintel arch
  const leafMat = Mt(new THREE.MeshStandardMaterial({ map: skinTex, color: 0xb8bcc0, roughness: 0.5, metalness: 0.6 }));
  const leaf = G(new THREE.BoxGeometry(8, ARCH_H * 0.62, 0.5));
  for (const s of [-1, 1]) { const l = new THREE.Mesh(leaf, leafMat); l.position.set(s * (HW + 4.2), ARCH_H * 0.31, HL0 - 0.6); root.add(l); }
  const lintel = new THREE.Mesh(G(new THREE.TorusGeometry(HW + 0.2, 0.55, 8, 64, Math.PI).scale(1, (ARCH_H + 0.2) / (HW + 0.2), 1)), steel);
  lintel.position.z = HL0; root.add(lintel);
  // floor + apron slab in front of the door (hides any terrain step)
  const floorTex = T(floorTexture());
  const floor = new THREE.Mesh(G(new THREE.PlaneGeometry(2 * HW, 2 * HW).rotateX(-Math.PI / 2)), Mt(new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.32, metalness: 0.05 })));
  floor.position.z = (HL0 + HL1) / 2 + 1; root.add(floor);
  const apron = new THREE.Mesh(G(new THREE.BoxGeometry(90, 4, 60).translate(0, -2.01, HL0 - 30)), Mt(new THREE.MeshStandardMaterial({ color: 0x8c8f8c, roughness: 0.85 })));
  root.add(apron);
  // turntable
  const table = new THREE.Group(); root.add(table);
  const tm = Mt(new THREE.MeshStandardMaterial({ color: 0x2a2d30, roughness: 0.38, metalness: 0.8 }));
  table.add(new THREE.Mesh(G(new THREE.CylinderGeometry(TABLE_R, TABLE_R + 0.15, TABLE_H, 96).translate(0, TABLE_H / 2, 0)), tm));
  const ringM = Mt(new THREE.MeshBasicMaterial({ color: new THREE.Color(1.1, 0.75, 0.35) }));
  const ring = new THREE.Mesh(G(new THREE.TorusGeometry(TABLE_R + 0.08, 0.035, 6, 128).rotateX(Math.PI / 2)), ringM); ring.position.y = TABLE_H; root.add(ring);
  for (let k = 0; k < 12; k++) {   // radial seams
    const s = new THREE.Mesh(G(new THREE.BoxGeometry(0.04, 0.01, TABLE_R - 0.4)), steel);
    s.position.set(Math.sin(k * Math.PI / 6) * TABLE_R / 2, TABLE_H + 0.003, Math.cos(k * Math.PI / 6) * TABLE_R / 2); s.rotation.y = k * Math.PI / 6; table.add(s);
  }
  const blob = new THREE.Mesh(G(new THREE.PlaneGeometry(13, 18).rotateX(-Math.PI / 2)), Mt(new THREE.MeshBasicMaterial({ map: T(blobTexture()), transparent: true, depthWrite: false })));
  blob.position.y = TABLE_H + 0.01; blob.renderOrder = 1; table.add(blob);
  // lamps: emissive fixtures under the vault (bloom) + a few real lights
  const lampM = Mt(new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 3.0, 2.6) }));
  const lampG = G(new THREE.BoxGeometry(0.7, 0.12, 2.6)), housG = G(new THREE.BoxGeometry(0.9, 0.3, 2.8)), wire = G(new THREE.CylinderGeometry(0.015, 0.015, 1, 4));
  const lampY = ARCH_H - 3.2;
  for (const lx of [-10, 0, 10]) for (const lz of [-16, -5, 6, 17]) {
    const hy = ARCH_H * Math.sqrt(Math.max(0, 1 - (lx / HW) ** 2));
    const ho = new THREE.Mesh(housG, steel); ho.position.set(lx, lampY + 0.2, lz); root.add(ho);
    const la = new THREE.Mesh(lampG, lampM); la.position.set(lx, lampY, lz); root.add(la);
    const wr = new THREE.Mesh(wire, steel); wr.scale.y = hy - lampY; wr.position.set(lx, (hy + lampY) / 2, lz); root.add(wr);
  }
  root.add(new THREE.HemisphereLight(0xe4e8ee, 0x403c38, 0.8));
  for (const [x, z, i] of [[-8, -7, 1], [8, 5, 1], [0, 14, 0.8]]) {
    const s = new THREE.SpotLight(0xfff0de, 110 * i, 0, 0.75, 0.7, 2); s.position.set(x, lampY, z); s.target.position.set(0, 1.5, 0);
    root.add(s, s.target);
  }
  const door = new THREE.DirectionalLight(0x9fb4e0, 0.9); door.position.set(-4, 6, HL0 - 20); door.target.position.set(0, 2, 0); root.add(door, door.target);
  const rim = new THREE.DirectionalLight(0xffa868, 0.8); rim.position.set(15, 8, -10); rim.target.position.set(0, 2, 0); root.add(rim, rim.target);
  // the dusk sky + the real terrain through the door
  const skyMat = Mt(makeSkyMaterial(1, true));
  const sky = new THREE.Mesh(G(new THREE.SphereGeometry(50000, 48, 24)), skyMat);
  sky.renderOrder = -10; sky.frustumCulled = false; sky.position.copy(c); scene.add(sky);
  for (const ch of w.terrain.children) {
    if (!ch.isMesh) continue;
    let g = ch.geometry;
    const L = ch.userData?.lods;
    if (L) g = L[2] || L[L.length - 1];   // the coarse LOD: always resident (world.js streams / disposes the fine ones)
    const m = new THREE.Mesh(g, ch.material); m.matrixAutoUpdate = false; ch.updateMatrixWorld(); m.matrix.copy(ch.matrixWorld); m.frustumCulled = ch.frustumCulled;
    scene.add(m);
  }
  return { scene, root, table, sky, own, centre: c };
}

function makeEnv(S, renderer) {
  // reflections: a cube capture of the hangar (jet hidden) moved to the origin, where PMREMGenerator.fromScene looks from
  const pm = new THREE.PMREMGenerator(renderer), env = new THREE.Scene();
  const pos = S.root.position.clone();
  S.root.position.set(0, -2.6, 0); S.root.updateMatrixWorld(true);
  env.add(S.root);
  const sky = new THREE.Mesh(S.sky.geometry, S.sky.material); sky.frustumCulled = false; sky.renderOrder = -10; env.add(sky);
  const rt = pm.fromScene(env, 0.035, 0.1, 60000);
  S.scene.add(S.root); S.root.position.copy(pos); S.root.updateMatrixWorld(true);
  pm.dispose();
  return rt;
}

// ------------------------------------------------------------------------------------------------ UI
const CSS = `
body.tj-hangar #menu { visibility: hidden !important; }
body.tj-hangar :is(#labels, #credits, #hud, #stats, #mission, #msg, #warn, #minimap) { display: none !important; }
#hangar { position: fixed; inset: 0; z-index: 8; color: var(--cream, #E6DCC4); font-family: var(--serif, Georgia, serif); user-select: none; }
#hangar .hg-stage { position: absolute; inset: 0; cursor: grab; touch-action: none; }
#hangar .hg-stage.drag { cursor: grabbing; }
#hangar .hg-frame { position: absolute; inset: 16px; border: 1px solid rgba(243,233,210,.22); pointer-events: none; }
#hangar .hg-head { position: absolute; left: clamp(24px, 4vw, 56px); top: clamp(22px, 4vh, 44px); pointer-events: none; text-shadow: 0 2px 18px rgba(7,12,23,.65); }
#hangar .hg-kicker { font: 700 13px/1 var(--disp, sans-serif); letter-spacing: .34em; text-transform: uppercase; color: var(--brass, #C9A45C); }
#hangar h2 { margin: 8px 0 0; font: 900 clamp(54px, 9vh, 92px)/.84 var(--disp, sans-serif); text-transform: uppercase; color: var(--cream, #E6DCC4); }
#hangar h2 span { color: var(--red-hi, #E2283F); }
#hangar .hg-cur { margin-top: 12px; font: italic 400 clamp(18px, 2.4vh, 24px)/1.15 var(--serif, serif); color: var(--amber, #FFC86B); max-width: 46vw; }
#hangar .hg-cur b { font: 800 .95em/1 var(--disp, sans-serif); font-style: normal; letter-spacing: .06em; text-transform: uppercase; color: var(--cream, #E6DCC4); margin-right: .45em; }
#hangar .hg-panel { position: absolute; right: clamp(20px, 3vw, 44px); top: clamp(20px, 4vh, 44px); bottom: clamp(20px, 4vh, 44px); width: clamp(300px, 27vw, 380px);
  display: flex; flex-direction: column; gap: 12px; padding: 18px 16px 16px; box-sizing: border-box; border-radius: 3px;
  background: linear-gradient(180deg, rgba(20,33,58,.92), rgba(12,21,39,.92)); box-shadow: inset 0 0 0 1px rgba(201,164,92,.45), 0 18px 50px rgba(0,0,0,.45); }
#hangar .hg-panel h3 { margin: 0 2px; font: 800 15px/1 var(--disp, sans-serif); letter-spacing: .3em; text-transform: uppercase; color: var(--brass, #C9A45C); display: flex; justify-content: space-between; }
#hangar .hg-panel h3 small { font: italic 400 14px/1 var(--serif, serif); letter-spacing: 0; text-transform: none; color: var(--muted, #A8987A); }
#hangar .hg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; overflow-y: auto; padding: 2px; min-height: 0; flex: 1 1 auto; scrollbar-width: thin; scrollbar-color: rgba(201,164,92,.5) transparent; }
#hangar .hg-card { all: unset; box-sizing: border-box; position: relative; cursor: pointer; display: flex; flex-direction: column; gap: 6px; padding: 7px 7px 8px; border-radius: 3px;
  background: rgba(7,12,23,.55); box-shadow: inset 0 0 0 1px rgba(230,220,196,.14); transition: transform .15s, box-shadow .15s, background .15s; }
#hangar .hg-card:hover, #hangar .hg-card:focus-visible { transform: translateY(-2px); box-shadow: inset 0 0 0 1px rgba(201,164,92,.75); background: rgba(28,40,66,.8); }
#hangar .hg-card.on { box-shadow: inset 0 0 0 2px var(--red-hi, #E2283F); background: rgba(40,28,40,.7); }
#hangar .hg-card canvas { width: 100%; height: auto; aspect-ratio: 132 / 84; display: block; border-radius: 2px;
  background: radial-gradient(ellipse at 50% 45%, rgba(230,220,196,.10), rgba(0,0,0,0) 70%), #0b1323; }
#hangar .hg-card .nm { font: 700 15px/1 var(--disp, sans-serif); letter-spacing: .08em; text-transform: uppercase; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
#hangar .hg-card .sw { display: flex; gap: 3px; }
#hangar .hg-card .sw i { width: 9px; height: 9px; border-radius: 50%; box-shadow: 0 0 0 1px rgba(0,0,0,.4); }
#hangar .hg-card.locked canvas { filter: grayscale(.85) brightness(.45); }
#hangar .hg-card.locked .nm { color: var(--muted, #A8987A); }
#hangar .hg-card .lk { position: absolute; left: 7px; right: 7px; top: 7px; aspect-ratio: 132 / 84; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  font: italic 400 12.5px/1.15 var(--serif, serif); color: var(--cream, #E6DCC4); text-align: center; padding: 0 8px; box-sizing: border-box; }
#hangar .hg-card .lk .xp { font: 700 10.5px/1 var(--disp, sans-serif); letter-spacing: .2em; text-transform: uppercase; color: var(--brass, #C9A45C); font-style: normal; }
#hangar .hg-card .lk svg { width: 20px; height: 20px; fill: var(--brass, #C9A45C); }
#hangar .hg-custom { display: grid; grid-template-columns: auto 1fr; gap: 8px 10px; align-items: center; padding: 10px; border-radius: 3px; background: rgba(7,12,23,.55); box-shadow: inset 0 0 0 1px rgba(230,220,196,.14); font: 400 15px/1 var(--serif, serif); }
#hangar .hg-custom[hidden] { display: none; }
#hangar .hg-custom label { font: 700 12px/1 var(--disp, sans-serif); letter-spacing: .22em; text-transform: uppercase; color: var(--muted, #A8987A); }
#hangar .hg-custom .row { display: flex; gap: 8px; align-items: center; }
#hangar .hg-custom input[type=color] { width: 44px; height: 26px; border: 0; padding: 0; background: none; cursor: pointer; }
#hangar .hg-custom select { font: 600 14px/1 var(--disp, sans-serif); letter-spacing: .08em; background: var(--night2, #0C1527); color: var(--cream, #E6DCC4); border: 1px solid rgba(201,164,92,.5); border-radius: 2px; padding: 4px 6px; }
#hangar .hg-done { all: unset; box-sizing: border-box; cursor: pointer; text-align: center; padding: 12px 18px 11px; border-radius: 3px; background: var(--brass, #C9A45C); color: var(--char, #0A101C);
  font: 800 18px/1 var(--disp, sans-serif); letter-spacing: .34em; text-transform: uppercase; transition: background .15s, transform .15s; }
#hangar .hg-done:hover, #hangar .hg-done:focus-visible { background: #DDBA70; transform: translateY(-2px); }
#hangar .hg-done kbd { margin-left: 10px; font: 700 11px/1 var(--disp, sans-serif); letter-spacing: .1em; padding: 3px 5px; border-radius: 2px; background: var(--char, #0A101C); color: var(--cream, #E6DCC4); }
#hangar .hg-hint { position: absolute; left: clamp(24px, 4vw, 56px); bottom: clamp(22px, 4vh, 40px); pointer-events: none; font: 700 12px/1 var(--disp, sans-serif); letter-spacing: .3em; text-transform: uppercase; color: rgba(230,220,196,.62); }
#hangar .hg-toast { position: absolute; left: 50%; bottom: 12vh; transform: translateX(-50%); pointer-events: none; padding: 9px 16px; border-radius: 3px; background: rgba(12,21,39,.9); box-shadow: inset 0 0 0 1px rgba(201,164,92,.6);
  font: italic 400 17px/1.2 var(--serif, serif); color: var(--cream, #E6DCC4); opacity: 0; transition: opacity .25s; }
#hangar .hg-toast.show { opacity: 1; }
`;
const LOCK_SVG = '<svg viewBox="0 0 24 24"><path d="M7 10V7a5 5 0 0 1 10 0v3h1.5c.8 0 1.5.7 1.5 1.5v9c0 .8-.7 1.5-1.5 1.5h-13C4.7 22 4 21.3 4 20.5v-9c0-.8.7-1.5 1.5-1.5H7Zm2 0h6V7a3 3 0 0 0-6 0v3Z"/></svg>';
const esc = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
// 'noch 1.240 XP' under a lock whose rule has a rank
function missingXp(id) {
  const u = UNLOCKS[id]; if (!u?.rank) return '';
  const left = rankIndex(u.rank) * XP_PER_RANK - (+save.get('xp', 0) || 0);
  return left > 0 ? L(`<small class="xp">${left.toLocaleString('en-US')} XP to go</small>`, `<small class="xp">noch ${left.toLocaleString('de-AT')} XP</small>`) : '';
}
const LOCKED = L('Locked', 'Gesperrt'), NOT_YET = L('not unlocked yet', 'noch nicht freigeschaltet');   // (L is a livery inside fillGrid)
const swatchOf = L => (L.custom ? [L.a, L.b] : [L.top, L.bot, ...(L.colors || [])]).slice(0, 4);

function buildUI() {
  let style = document.getElementById('hangar-style');
  if (!style) { style = document.createElement('style'); style.id = 'hangar-style'; style.textContent = CSS; document.head.appendChild(style); }
  const el = document.createElement('div'); el.id = 'hangar';
  el.innerHTML = `<div class="hg-stage"></div><div class="hg-frame"></div>
    <div class="hg-head"><div class="hg-kicker">${L('Innsbruck air base · LOWI', 'Fliegerhorst Innsbruck · LOWI')}</div><h2>Hangar<span>.</span></h2><div class="hg-cur"></div></div>
    <aside class="hg-panel" aria-label="${L('Livery', 'Lackierung')}">
      <h3>${L('Livery', 'Lackierung')} <small>${LIVERIES.length} ${L('schemes', 'Schemata')}</small></h3>
      <div class="hg-grid"></div>
      <div class="hg-custom" hidden>
        <label for="hgA">${L('Base', 'Grund')}</label><div class="row"><input type="color" id="hgA"><span class="v"></span></div>
        <label for="hgB">${L('Accent', 'Akzent')}</label><div class="row"><input type="color" id="hgB"><span class="v"></span></div>
        <label for="hgP">${L('Pattern', 'Muster')}</label><select id="hgP">${CUSTOM_PATTERNS.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select>
      </div>
      <button class="hg-done" type="button">${L('Done', 'Fertig')}<kbd>Esc</kbd></button>
    </aside>
    <div class="hg-hint">${L('Drag: rotate · Mouse wheel: zoom', 'Ziehen: drehen · Mausrad: zoomen')}</div><div class="hg-toast"></div>`;
  document.body.appendChild(el);
  const grid = el.querySelector('.hg-grid'), cur = el.querySelector('.hg-cur'), custom = el.querySelector('.hg-custom'), toast = el.querySelector('.hg-toast');
  const inA = el.querySelector('#hgA'), inB = el.querySelector('#hgB'), inP = el.querySelector('#hgP');
  let toastT = 0;
  const say = t => { toast.textContent = t; toast.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => toast.classList.remove('show'), 2200); };
  const cards = new Map();
  function render() {
    const L = getLivery(), sel = L.custom ? 'custom' : L.id;
    for (const [id, c] of cards) { c.classList.toggle('on', id === sel); c.setAttribute('aria-pressed', id === sel); }
    cards.get(sel)?.scrollIntoView?.({ block: 'nearest' });
    cur.innerHTML = `<b>${esc(L.name)}</b>${esc(L.sub || '')}`;
    custom.hidden = !L.custom;
    if (L.custom) { inA.value = L.a; inB.value = L.b; inP.value = L.pattern; }
  }
  function fillGrid() {
    grid.textContent = ''; cards.clear();
    for (const L0 of LIVERIES) {
      const L = L0.custom ? (getLivery().custom ? getLivery() : resolveLivery('custom')) : L0, locked = !liveryUnlocked(L0.id);
      const b = document.createElement('button'); b.type = 'button'; b.className = 'hg-card' + (locked ? ' locked' : ''); b.dataset.id = L0.id;
      b.appendChild(liveryPreview(L0.custom ? { custom: true, a: L.a, b: L.b, pattern: L.pattern } : L0));
      const nm = document.createElement('div'); nm.className = 'nm';
      nm.innerHTML = `<span>${esc(L0.name)}</span><span class="sw">${swatchOf(L).map(c => `<i style="background:${c}"></i>`).join('')}</span>`;
      b.appendChild(nm);
      if (locked) { const lk = document.createElement('div'); lk.className = 'lk'; lk.innerHTML = `${LOCK_SVG}<span>${esc(L0.lock || LOCKED)}</span>${missingXp(L0.id)}`; b.appendChild(lk); b.title = `${LOCKED}: ${L0.lock || ''}`; }
      b.onclick = () => {
        if (!liveryUnlocked(L0.id)) { say(`${LOCKED} · ${L0.lock || NOT_YET}`); return; }
        pick(L0.id);
      };
      grid.appendChild(b); cards.set(L0.id, b);
    }
    render();
  }
  function pick(arg) {
    // the repaint (~0.1-0.3 s of canvas work) runs after the highlight is drawn
    requestAnimationFrame(() => setTimeout(() => { if (setLivery(arg)) { render(); if (arg && typeof arg === 'object') refreshCustomCard(); } }, 0));
    if (typeof arg === 'string') for (const [id, c] of cards) c.classList.toggle('on', id === arg);
  }
  function refreshCustomCard() {
    const c = cards.get('custom'), L = getLivery(); if (!c || !L.custom) return;
    c.replaceChild(liveryPreview({ custom: true, a: L.a, b: L.b, pattern: L.pattern }), c.querySelector('canvas'));
    c.querySelector('.sw').innerHTML = swatchOf(L).map(x => `<i style="background:${x}"></i>`).join('');
  }
  let ct = 0;
  const onCustom = () => { clearTimeout(ct); ct = setTimeout(() => pick({ a: inA.value, b: inB.value, pattern: inP.value }), 120); };
  inA.addEventListener('input', onCustom); inB.addEventListener('input', onCustom); inP.addEventListener('change', onCustom);
  el.querySelector('.hg-done').onclick = () => closeHangar();
  fillGrid();
  return { el, stage: el.querySelector('.hg-stage'), fillGrid, pick, refresh: () => { render(); refreshCustomCard(); } };
}

// ------------------------------------------------------------------------------------------------ open / close
export function openHangar() {
  if (H) return true;
  const g = ctx.game, jet = ctx.jet;
  if (!jet || !ctx.world?.terrain) return false;
  if (g.mode && !g.paused) g.paused = true;
  const renderer = ctx.renderer;
  const prevTod = timeOfDay.index;
  if (prevTod !== 0) setTimeOfDay(0, 0);   // dusk
  const S = buildScene();
  const cam = new THREE.PerspectiveCamera(36, innerWidth / innerHeight, 0.1, 80000);
  const env = makeEnv(S, renderer);
  S.scene.environment = env.texture; S.scene.environmentIntensity = 0.9;
  // borrow the jet
  const jetPrev = { parent: jet.parent, visible: jet.visible };
  S.table.add(jet);
  jet.visible = true;
  // own post chain: bloom (if the quality allows) + output (tone mapping, sRGB) + FXAA
  const q = ctx.quality || {}, pr = ctx.perf?.basePR ?? renderer.getPixelRatio();
  const rt = new THREE.WebGLRenderTarget(innerWidth * pr, innerHeight * pr, { type: THREE.HalfFloatType });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(S.scene, cam));
  let bloom = null;
  if (q.bloom !== false) { bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.55, 0.45, 1.25); composer.addPass(bloom); }
  composer.addPass(new OutputPass());
  const fxaa = new ShaderPass(FXAAShader); composer.addPass(fxaa);
  const resize = () => {
    const p = ctx.perf?.basePR ?? renderer.getPixelRatio();
    cam.aspect = innerWidth / innerHeight;
    const pw = ui?.el.querySelector('.hg-panel')?.getBoundingClientRect().width || 0;   // centre the jet left of the panel
    cam.filmOffset = innerWidth > 720 ? (pw + 40) / 2 / innerWidth * cam.getFilmWidth() : 0;
    cam.updateProjectionMatrix();
    composer.setPixelRatio(p); composer.setSize(innerWidth, innerHeight);
    fxaa.material.uniforms.resolution.value.set(1 / (innerWidth * p), 1 / (innerHeight * p));
  };
  const ui = buildUI();
  resize(); ctx.onResize.push(resize);
  document.body.classList.add('tj-hangar');
  H = { S, cam, env, composer, rt, bloom, fxaa, resize, ui, jetPrev, prevTod,
    az: 35 * DEG, el: 10 * DEG, dist: 21, tAz: 35 * DEG, tEl: 10 * DEG, tDist: 21, spin: 0.6, idle: 0, drag: null, pointers: new Map(), pinch: 0 };
  bindStage(ui.stage);
  ctx.onLiveryChange.push(ui.refresh);
  ctx.perf?.holdDynRes?.(2);
  return true;
}
export function closeHangar() {
  if (!H) return;
  const h = H; H = null;
  const jet = ctx.jet;
  (h.jetPrev.parent || ctx.scene).add(jet); jet.visible = h.jetPrev.visible;
  jet.position.copy(ctx.plane?.pos || jet.position); if (ctx.plane?.q) jet.quaternion.copy(ctx.plane.q);
  const i = ctx.onResize.indexOf(h.resize); if (i >= 0) ctx.onResize.splice(i, 1);
  h.composer.dispose?.(); h.rt.dispose(); h.bloom?.dispose?.(); h.fxaa.material.dispose(); h.env.dispose();
  for (const g of h.S.own.geos) g.dispose();
  for (const m of h.S.own.mats) m.dispose();
  for (const t of h.S.own.texs) t.dispose();
  h.ui.el.remove();
  const j = ctx.onLiveryChange.indexOf(h.ui.refresh); if (j >= 0) ctx.onLiveryChange.splice(j, 1);
  document.body.classList.remove('tj-hangar');
  if (h.prevTod !== 0) setTimeOfDay(h.prevTod, 0);
  ctx.perf?.holdDynRes?.(2);
}

function bindStage(st) {
  const P = () => H;
  st.addEventListener('pointerdown', e => {
    const h = P(); if (!h) return;
    st.setPointerCapture(e.pointerId); h.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    st.classList.add('drag'); h.idle = 0;
    if (h.pointers.size === 2) { const [a, b] = [...h.pointers.values()]; h.pinch = Math.hypot(a.x - b.x, a.y - b.y); }
  });
  st.addEventListener('pointermove', e => {
    const h = P(); if (!h || !h.pointers.has(e.pointerId)) return;
    const p = h.pointers.get(e.pointerId), dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (h.pointers.size === 2) {
      const [a, b] = [...h.pointers.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (h.pinch) h.tDist = clampDist(h.tDist * h.pinch / Math.max(1, d)); h.pinch = d;
    } else { h.tAz -= dx * 0.0065; h.tEl = Math.max(1 * DEG, Math.min(48 * DEG, h.tEl + dy * 0.005)); }
    h.idle = 0;
  });
  const up = e => { const h = P(); if (!h) return; h.pointers.delete(e.pointerId); if (!h.pointers.size) st.classList.remove('drag'); h.pinch = 0; };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', e => { const h = P(); if (!h) return; e.preventDefault(); h.tDist = clampDist(h.tDist * Math.exp(e.deltaY * 0.0012)); h.idle = 0; }, { passive: false });
}
const clampDist = d => Math.max(10, Math.min(23, d));

// ------------------------------------------------------------------------------------------------ module hooks
export function init() {
  ctx.openHangar = openHangar; ctx.closeHangar = closeHangar;
  // a permanent gate in the ctx.render chain (other modules wrap ctx.render later, e.g. bombs.js camera shake, so it is never
  // swapped back and forth): while the hangar is open only the hangar is drawn
  const inner = ctx.render;
  ctx.render = () => (H ? H.composer.render() : inner());
  ctx.hangar = { get open() { return !!H; } };
  ctx.input.onPress((code, e) => {
    if (code === 'Escape' && H) { closeHangar(); if (e) e.tjHandled = true; }
  });
  if (Q.has('hangar')) {
    const want = Q.get('hangar');
    let n = 0; const f = () => {
      if (++n < 12) return requestAnimationFrame(f);
      if (want && want !== '1' && LIVERIES.some(l => l.id === want)) setLivery(want);
      openHangar();
    };
    requestAnimationFrame(f);
  }
}
const _q = new THREE.Quaternion(), _y = new THREE.Vector3(0, 1, 0), _t = new THREE.Vector3();
export function update(dt) {
  if (!H) return;
  const h = H, jet = ctx.jet, rdt = Math.min(0.05, dt / Math.max(0.05, ctx.timeScale ?? 1));
  // the turntable turns while nobody touches anything
  h.idle += rdt;
  if (!h.pointers.size && h.idle > 2.5) h.spin += rdt * 0.16;
  h.S.table.rotation.y = h.spin;
  // jet parked on the table (flight.js wrote the flying pose this frame; overwrite it): gear down, engines cold
  if (jet.parent !== h.S.table) h.S.table.add(jet);
  jet.position.set(0, TABLE_H + GEAR_H, 0); jet.quaternion.identity(); jet.visible = true;
  animateJet(jet, FAKE, rdt);
  // orbit camera (smoothed); stays inside the hangar
  const k = 1 - Math.exp(-rdt * 8);
  h.az += (h.tAz - h.az) * k; h.el += (h.tEl - h.el) * k; h.dist += (h.tDist - h.dist) * k;
  const root = h.S.root;
  _t.set(Math.sin(h.az) * Math.cos(h.el) * h.dist, 2.2 + Math.sin(h.el) * h.dist, Math.cos(h.az) * Math.cos(h.el) * h.dist);
  _t.x = Math.max(-HW + 3, Math.min(HW - 3, _t.x)); _t.z = Math.max(HL0 + 1, Math.min(HL1 - 2, _t.z)); _t.y = Math.max(0.8, _t.y);
  h.cam.position.copy(_t).applyQuaternion(_q.setFromAxisAngle(_y, root.rotation.y)).add(root.position);
  _t.set(0, 2.0, 0).applyQuaternion(_q).add(root.position);
  h.cam.lookAt(_t); h.cam.updateMatrixWorld();
  ctx.renderer.toneMappingExposure = 1.0;   // hangar lighting is tuned for this; graphics.js eases back to the time of day afterwards
}
