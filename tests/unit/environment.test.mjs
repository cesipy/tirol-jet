// environment.js: wind field sanity + building collision grid must agree with the reference decoder.
import { loadData, tryImport, hasData, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeBuildings } from '../lib/decode.mjs';

loadData('terrain'); loadData('buildings');
const { mod: ctxMod } = await tryImport('ctx.js');
const { mod: wmod } = await tryImport('world.js');
const { mod: env, err } = await tryImport('environment.js');
const { ctx, THREE } = ctxMod;
const world = wmod?.world;
ctx.statHooks ??= []; ctx.hudHooks ??= []; ctx.resetHooks ??= []; ctx.miniHooks ??= [];
let initErr = err || (!world && 'world.js failed to import');
if (env && world) { try { await env.init(); } catch (e) { initErr = 'environment.init() threw: ' + e.stack; } }
const skip = initErr || (!ctx.windAt && "ctx.windAt not provided") || undefined;

test('windAt: finite everywhere, bounded, calm on the runway', { skip }, () => {
  const p = new THREE.Vector3(), w = new THREE.Vector3();
  let maxH = 0, maxV = 0;
  for (let x = -world.WM / 2 + 300; x < world.WM / 2; x += 700) for (let z = -world.DM / 2 + 300; z < world.DM / 2; z += 700) for (const a of [1, 80, 600, 2500]) {
    p.set(x, world.heightAt(x, z) + a, z); ctx.windAt(p, w);
    assert.ok(Number.isFinite(w.x + w.y + w.z), `finite at ${x},${z},${a}`);
    maxH = Math.max(maxH, Math.hypot(w.x, w.z)); maxV = Math.max(maxV, Math.abs(w.y));
  }
  assert.ok(maxH < 30, `max horizontal wind ${maxH.toFixed(1)} m/s (< 30 for a playable Föhn)`);
  assert.ok(maxV < 12, `max vertical wind ${maxV.toFixed(1)} m/s`);
  const R = world.RUNWAY; let rw = 0;
  for (let t = 0; t <= 1; t += 0.05) { p.copy(R.a).lerp(R.b, t); p.y = R.elev + 3; for (let k = 0; k < 10; k++) rw = Math.max(rw, ctx.windAt(p, w, k * 2.3).length()); }
  assert.ok(rw < 4, `runway low-level wind ${rw.toFixed(2)} m/s (< 4 for easy take-off)`);
});

test('building collider agrees with data/buildings.js (decoder matches format version)', { skip: (!hasData("buildings") && "no buildings") || (!ctx.buildingTopAt && "ctx.buildingTopAt not provided") || initErr || undefined }, () => {
  const { recs } = decodeBuildings(globalThis.BUILDINGS);
  assert.equal(ctx.env?.buildings, recs.length, `environment decoded ${ctx.env?.buildings} buildings, reference decoder ${recs.length}`);
  // roof top at the centroid of big-enough buildings should be ground + h (± a few m because base = min ground under footprint)
  let ok = 0, tot = 0; const bad = [];
  for (let i = 0; i < recs.length && tot < 400; i += 97) {
    const r = recs[i]; if (r.npts < 4) continue;
    let cx = 0, cz = 0; for (const [x, z] of r.pts) { cx += x; cz += z; } cx /= r.npts; cz /= r.npts;
    const top = ctx.buildingTopAt(cx, cz); if (top === -Infinity) continue;   // concave footprint, centroid outside
    tot++;
    const g = world.heightAt(cx, cz), h = r.hdm ?? r.h;
    if (Math.abs(top - (g + h)) < Math.max(6, h * 0.5)) ok++; else if (bad.length < 5) bad.push(`#${i} top ${top.toFixed(0)} vs ground+h ${(g + h).toFixed(0)}`);
  }
  assert.ok(tot > 50, `centroid probes found roofs: ${tot}`);
  assert.ok(ok / tot > 0.9, `roof heights consistent ${ok}/${tot}; e.g. ${bad.join('; ')}`);
});

test('crash through Innsbruck at 12 m AGL is detected (building collisions active)', { skip: (!ctx.buildingHit && "ctx.buildingHit not provided") || initErr || undefined }, () => {
  const pl = { pos: new THREE.Vector3(), fwd: new THREE.Vector3(1, 0, 0), right: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0), vel: new THREE.Vector3(250, 0, 0), alive: true, onGround: false };
  const save = { plane: ctx.plane, game: ctx.game, crash: ctx.crash };
  ctx.plane = pl; ctx.game = { mode: 'free', paused: false }; let crashed = null; ctx.crash = r => { crashed = r; pl.alive = false; };
  const c = world.place('Innsbruck').p; pl.pos.set(c.x - 3000, 0, c.z);
  for (let f = 0; f < 600 && !crashed; f++) { pl.pos.x += 250 / 30; pl.pos.y = world.heightAt(pl.pos.x, pl.pos.z) + 12; env.update(1 / 30, f / 30); }
  Object.assign(ctx, save);
  assert.ok(crashed, 'expected a building crash flying 12 m AGL across Innsbruck');
});

test('no phantom building hits: 150 m AGL over Innsbruck and 15 m AGL along the runway', { skip: (!ctx.buildingHit && 'ctx.buildingHit not provided') || initErr || undefined }, () => {
  const p = new THREE.Vector3(), c = world.place('Innsbruck').p; let hits = 0;
  for (let x = c.x - 3000; x < c.x + 3000; x += 5) { p.set(x, world.heightAt(x, c.z) + 150, c.z); if (ctx.buildingHit(p)) hits++; }
  assert.equal(hits, 0, `${hits} hits at 150 m AGL (tallest real building ~ 80 m)`);
  const R = world.RUNWAY;
  for (let t = 0; t <= 1; t += 0.002) { p.copy(R.a).lerp(R.b, t); p.y = R.elev + 15; if (ctx.buildingHit(p)) hits++; }
  assert.equal(hits, 0, `${hits} building hits on the runway centreline at 15 m`);
});

await assertImports(test);
