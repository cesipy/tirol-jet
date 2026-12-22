// FAEB (fuel-air explosive bomb): payload cycling (N: GP -> CLU -> FAEB), mass (fuel.js stores), stock (1 per sortie, no air
// reload, refill), blast-radius kill rule (faeb.js faebCatches + bombs.js / combat.js wiring), shock-front arrival time and
// the effect on the jet. Runs the real bombs.js on a flat stub terrain (like blast_wiring.test.mjs).
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: C } = await tryImport('ctx.js');
await tryImport('input.js');
const { mod: FA, err: faErr } = await tryImport('faeb.js');
const { mod: FU } = await tryImport('fuel.js');
const { mod: B, err } = await tryImport('bombs.js');
const { ctx, THREE } = C;
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const GROUND = 500;

const Wn = 64;
ctx.world = { W: Wn, H: Wn, hts: new Float32Array(Wn * Wn).fill(GROUND), WM: Wn * 100, DM: Wn * 100, X0: -Wn * 50, Z0: -Wn * 50, X1: Wn * 50, Z1: Wn * 50, cell: 100, places: [], heightAt: () => GROUND, triHeight: () => GROUND };
ctx.scene = new THREE.Scene(); ctx.camera = new THREE.PerspectiveCamera(); ctx.camera.position.set(0, GROUND + 300, 3000);
ctx.renderer = { domElement: { height: 720 } };
ctx.input = { onPress() {}, onRelease() {}, key: () => false };
ctx.statHooks ??= [];
ctx.plane = { alive: true, onGround: false, pos: V(0, 3000, 0), vel: V(200, 0, 0), q: new THREE.Quaternion(), fwd: V(1, 0, 0), up: V(0, 1, 0), right: V(0, 0, 1) };
ctx.game.mode = 'free'; ctx.game.paused = false;
ctx.render = () => {};
const sounds = [];
ctx.audio = { burst() {}, tone() {}, at: (p, kind, e, opt) => { sounds.push({ kind, opt }); return opt?.delay ?? 1; } };
ctx.showMsg = () => {};
let ready = !!B?.init;
if (ready) try { await B.init(); } catch (e) { ready = false; console.log('bombs init failed under node:', e.message); }
const skip = err || faErr || (!ready && 'bombs.js init failed') || undefined;

test('faeb.js: payload cycling GP -> CLU -> FAEB -> GP', { skip: faErr || undefined }, () => {
  assert.deepEqual(FA.BOMB_MODES, ['GP', 'CLU', 'FAEB']);
  assert.equal(FA.nextMode('GP'), 'CLU'); assert.equal(FA.nextMode('CLU'), 'FAEB'); assert.equal(FA.nextMode('FAEB'), 'GP');
});

test('faeb.js: shock front radius / speed / arrival time', { skip: faErr || undefined }, () => {
  const F = FA.FAEB;
  assert.equal(FA.shockRadius(0), 0);
  // supersonic near the core, Mach 1 far out
  assert.ok(FA.shockSpeed(0) > 1000 && FA.shockSpeed(0) < 1500, `edge speed ${FA.shockSpeed(0)}`);
  assert.ok(Math.abs(FA.shockSpeed(2) - F.c) < 1, 'acoustic after ~1 s');
  // arrival = exact inverse, monotonic
  let prev = 0;
  for (const d of [10, 100, 300, 450, 700, 900, 2000, 5000]) {
    const t = FA.shockArrival(d);
    assert.ok(Math.abs(FA.shockRadius(t) - d) < 1e-3, `R(arrival(${d})) = ${FA.shockRadius(t)}`);
    assert.ok(t > prev); prev = t;
  }
  // faster than sound close in, ≈ (d - r0) / c far out, never later than plain d / c
  assert.ok(FA.shockArrival(450) < 450 / F.c * 0.85, `450 m in ${FA.shockArrival(450).toFixed(3)} s`);
  assert.ok(Math.abs(FA.shockArrival(5000) - (5000 - F.r0) / F.c) < 1e-3);
  for (const d of [50, 700, 3000]) assert.ok(FA.shockArrival(d) <= d / F.c);
  // the dust ring reaches its 2.1 km in ~5.8 s, the danger radius (2.7 km) in ~7.6 s, the dome its 3 km in ~8.4 s
  assert.ok(FA.shockArrival(F.ringR) > 5.5 && FA.shockArrival(F.ringR) < 6.1);
  assert.ok(FA.shockArrival(F.dangerR) > 7.3 && FA.shockArrival(F.dangerR) < 7.9);
  assert.ok(FA.shockArrival(F.domeR) > 8.1 && FA.shockArrival(F.domeR) < 8.7);
  assert.ok(F.ringR < F.dangerR && F.dangerR < F.domeR && F.domeR < F.effectR);
});

test('faeb.js: radii (kill 1.3 km, BLAST DANGER 2.7 km, shock on the jet 3.3 km, airframe damage 1.1 km)', { skip: faErr || undefined }, () => {
  const F = FA.FAEB;
  assert.equal(F.killR, 1300); assert.equal(F.dangerR, 2700); assert.equal(F.effectR, 3300); assert.equal(F.dmgR, 1100);
  assert.equal(F.domeR, 3000); assert.equal(F.ringR, 2100); assert.equal(F.craterD, 500);
  assert.ok(F.scorchR * 1.5 > 1150 && F.scorchR * 1.5 < 1250, `burn edge ${F.scorchR * 1.5} m (damage.js SCORCH_K 1.5)`);
  assert.equal(F.fireR, 600); assert.equal(F.plumeH, 2500); assert.equal(F.capW, 1200); assert.equal(F.plumeLife, 60);
});

test('faeb.js: kill rule (1.3 km, ground units, helicopters below 300 m AGL only)', { skip: faErr || undefined }, () => {
  const c = FA.faebCatches;
  for (const k of ['vehicle', 'aa', 'sam', 'radar', 'train', 'ground']) { assert.equal(c(k, 1299, 0), true, k); assert.equal(c(k, 1301, 0), false, k); }
  assert.equal(c('heli', 600, 120), true); assert.equal(c('heli', 600, 310), false, 'heli above 300 m AGL survives'); assert.equal(c('heli', 1310, 50), false);
  for (const k of ['fighter', 'ace', 'bomber', 'airliner', undefined]) assert.equal(c(k, 10, 10), false, String(k));
});

test('faeb.js: shock effect on the jet falls off with distance; damage only close in; whiteout rises ~0.3 s, decays ~1.5 s', { skip: faErr || undefined }, () => {
  const e = FA.shockEffect, F = FA.FAEB;
  const a = e(100), b = e(1050), c = e(2700), d = e(F.effectR + 1), f = e(3250);
  assert.ok(a.k > b.k && b.k > c.k && c.k > f.k && f.k > 0 && d.k === 0 && e(F.effectR - 1).k >= 0);
  assert.ok(a.shake > c.shake && a.dv > c.dv && a.turb >= c.turb);
  assert.ok(c.shake > 0.001 && c.dv > 1, `still felt at 2.7 km: ${JSON.stringify(c)}`);
  assert.ok(a.dmg > 30 && b.dmg > 0 && b.dmg < 1 && e(1110).dmg === 0 && c.dmg === 0, `dmg ${a.dmg} ${b.dmg}`);
  assert.ok(e(0).dmg <= F.dmgMax && e(0).dmg > 80);
  assert.equal(FA.whiteout(0, 1), 0);
  assert.ok(FA.whiteout(0.15, 1) > 0.3 && FA.whiteout(0.15, 1) < FA.whiteout(0.3, 1));
  assert.ok(Math.abs(FA.whiteout(0.3, 1) - 1) < 1e-9);
  assert.ok(FA.whiteout(1.0, 1) < 0.35 && FA.whiteout(1.8, 1) < 0.05 && FA.whiteout(2.5, 1) < 0.01 && FA.whiteout(4, 1) === 0);
  assert.ok(FA.flashPeak(500, 1, false) > FA.flashPeak(8000, 1, false));
  assert.ok(FA.flashPeak(500, 1, true) < FA.flashPeak(500, 1, false) && FA.flashPeak(500, 0, false) < FA.flashPeak(500, 1, false));
});

test('mass: the FAEB adds ~950 kg to the live mass (fuel.js stores)', { skip: !FU?.storesKg && 'no fuel.js' }, () => {
  assert.ok(FU.FUEL.faebKg >= 900 && FU.FUEL.faebKg <= 1000);
  assert.equal(FU.storesKg({ faeb: 1 }) - FU.storesKg({ faeb: 0 }), FU.FUEL.faebKg);
  const full = FU.massOf(FU.FUEL.internalKg, { missiles: 6, bombs: 6, faeb: 1, rounds: 150 });
  assert.ok(full > 19000 && full < 20500, `full mass ${full}`);
});

test('bombs.js: N cycles the modes, stock 1/1 FAEB, one drop, no air reload, refill restores it', { skip }, () => {
  const bb = ctx.bombs;
  assert.equal(bb.mode, 'GP');
  bb.setMode('CLU'); bb.setMode('FAEB'); assert.equal(bb.mode, 'FAEB');
  assert.equal(bb.faebStock, 1); assert.equal(bb.faebMax, 1);
  const hook = ctx.statHooks.find(f => /BMB/.test(f()));
  assert.match(hook(), /BMB<\/span>1\/1 FAEB/);
  const gp0 = bb.stock;
  bb.drop();
  assert.equal(bb.faebStock, 0); assert.equal(bb.stock, gp0, 'GP stock untouched');
  const fb = bb.bombs.find(b => b.alive && b.faeb);
  assert.ok(fb, 'a FAEB is falling'); assert.equal(fb.dk, FA.FAEB.dragK, 'its own drag');
  assert.match(hook(), /0\/1 FAEB/);
  bb.drop(); assert.equal(bb.bombs.filter(b => b.alive && b.faeb).length, 1, 'no second FAEB');
  for (let i = 0; i < 60 * 30; i++) B.update(1 / 60, i / 60);   // 30 s in the air: no reload
  assert.equal(bb.faebStock, 0);
  bb.refill(); assert.equal(bb.faebStock, 1);
  bb.setMode('GP');
});

test('bombs.js: FAEB CCIP uses the FAEB drag (lands short of a GP from the same release)', { skip }, () => {
  const bb = ctx.bombs, p = V(0, GROUND + 2000, 0), v = V(250, 0, 0), out = V(), out2 = V();
  const tG = bb.predictImpact(p, v, out, null, 60), tF = bb.predictImpact(p, v, out2, null, 60, FA.FAEB.dragK);
  assert.ok(tG > 0 && tF > tG && out2.x < out.x, `GP ${out.x.toFixed(0)} m / ${tG.toFixed(2)} s, FAEB ${out2.x.toFixed(0)} m / ${tF.toFixed(2)} s`);
  ctx.plane.pos.set(0, GROUND + 1500, 0); ctx.plane.vel.set(220, 0, 0);
  bb.setMode('FAEB'); B.update(1 / 60, 0);
  assert.equal(bb.ccip.mode, 'FAEB'); assert.equal(bb.ccip.radius, FA.FAEB.killR); assert.ok(bb.ccip.valid);
  bb.setMode('GP');
});

test('bombs.js: FAEB detonation - kills inside 1.3 km only, by: faeb, crater ~500 m (next frames), blast kind faeb, thunderclap on the shock', { skip }, () => {
  const bb = ctx.bombs, ev = [];
  const off = ctx.on('*', (d, n) => ev.push([n, d]));
  const calls = [];
  ctx.blast = (pos, opt) => { calls.push(opt); return opt.delay; };
  ctx.damage = { blast: (p, r, k) => calls.push({ dmg: r, k }) };
  // two target sites: one 300 m from the burst, one 1.4 km
  const s0 = bb.sites[0], s1 = bb.sites[1];
  for (const s of bb.sites) { s.active = true; s.alive = true; s.hp = 100; }
  const P = V(s0.center.x + 300, GROUND, s0.center.z);
  s1.center.set(P.x + 1400, GROUND, P.z);
  // combat units through the combat.js hook (stub using the same rule)
  const units = [{ kind: 'vehicle', d: 200, agl: 0 }, { kind: 'aa', d: 1290, agl: 0 }, { kind: 'sam', d: 1320, agl: 0 }, { kind: 'heli', d: 600, agl: 150 },
    { kind: 'heli', d: 600, agl: 400 }, { kind: 'fighter', d: 100, agl: 100 }].map(u => ({ ...u, alive: true }));
  ctx.combat = { blastKill: (p, R, src, heliAgl) => { let n = 0; for (const u of units) if (u.alive && FA.faebCatches(u.kind, u.d, u.agl, { killR: R, heliAgl })) { u.alive = false; u.by = src; n++; } return n; }, addFeed: t => calls.push({ feed: t }) };
  const used0 = bb.craters.filter(c => c.used).length;
  sounds.length = 0;
  ctx.camera.position.set(P.x + 1500, GROUND + 200, P.z);
  const used0b = bb.craters.filter(c => c.used).length;
  bb.detonateFaeb(P, 250);
  assert.equal(s0.alive, false, 'site at 300 m destroyed'); assert.equal(s1.alive, true, 'site at 1.4 km untouched');
  // crater + scorch are spread over the next frames (no single long frame): none yet, crater on tick 2, scorch on tick 3
  assert.equal(bb.craters.filter(c => c.used).length, used0b, 'no crater in the burst frame');
  assert.ok(!calls.some(c => c.dmg), 'no scorch in the burst frame');
  B.update(1 / 60, 0); assert.equal(bb.craters.filter(c => c.used).length, used0b);
  B.update(1 / 60, 1 / 60); assert.equal(bb.craters.filter(c => c.used).length, used0b + 1, 'crater on the 2nd tick'); assert.ok(!calls.some(c => c.dmg));
  B.update(1 / 60, 2 / 60);
  assert.deepEqual(units.map(u => u.alive), [false, false, true, false, true, true]);
  assert.ok(units.filter(u => !u.alive).every(u => u.by === 'faeb'));
  const sd = ev.filter(e => e[0] === 'siteDestroyed');
  assert.equal(sd.length, 1); assert.equal(sd[0][1].by, 'faeb');
  const fb = ev.find(e => e[0] === 'faebBlast'); assert.ok(fb && fb[1].kills === 4, JSON.stringify(fb?.[1]));
  const bi = ev.find(e => e[0] === 'bombImpact'); assert.ok(bi && bi[1].faeb === true);
  const opt = calls.find(c => c.kind); assert.equal(opt.kind, 'faeb'); assert.equal(opt.sound, false); assert.equal(opt.energy, FA.FAEB.energy);
  assert.ok(calls.some(c => c.dmg === FA.FAEB.scorchR), 'damage.js burn area');
  assert.ok(calls.some(c => /FAEB — (VOLLTREFFER|DIRECT HIT)/.test(c.feed || '')), 'kill feed line');
  assert.match(ctx.radioCaption.text, /FAEB — (Volltreffer|Direct hit)/);
  const snd = sounds.find(s => s.kind === 'faeb');
  const dCam = ctx.camera.position.distanceTo(P);
  assert.ok(snd && Math.abs(snd.opt.delay - FA.shockArrival(dCam)) < 1e-9, 'thunderclap timed with the shock front');
  assert.ok(Math.abs(opt.delay - FA.shockArrival(dCam)) < 1e-9);
  const cr = bb.craters.filter(c => c.used);
  assert.equal(cr.length, used0 + 1);
  const last = cr.reduce((a, c) => (c.t <= a.t ? c : a));
  assert.ok(Math.abs(last.mesh.geometry.userData.half * 0.375 * 2 - FA.FAEB.craterD) < 1, 'crater diameter ~500 m');
  assert.ok(last.faeb && last.mesh.material !== cr.find(c => !c.faeb)?.mesh.material, 'FAEB crater: own (glowing) material');
  B.update(1 / 60, 3 / 60);
  assert.ok(last.mesh.material.emissive.r > 1, `glowing crater floor ${last.mesh.material.emissive.r}`);
  off(); ctx.blast = undefined; ctx.damage = undefined; ctx.combat = undefined;
});

test('bombs.js: the shock front reaches the jet at shockArrival(d): buffet, impulse, damage only when close; BLAST DANGER meanwhile', { skip }, () => {
  const bb = ctx.bombs, jolts = [], dmg = [];
  ctx.flightFx = { buffet: (s, t) => jolts.push({ s, t }), impulse: dv => jolts.push({ dv: dv.length() }) };
  ctx.player = { damage: a => dmg.push(a) };
  ctx.warning = undefined;
  for (const [d, close] of [[1500, false], [500, true]]) {
    bb.refill(); bb.faeb.events.length = 0; jolts.length = 0; dmg.length = 0;
    const P = V(0, GROUND, 0);
    ctx.plane.pos.set(d, GROUND, 0);
    bb.detonateFaeb(P, 250);
    const tA = FA.shockArrival(d);
    let t = 0, hitAt = -1, dangerBefore = false;
    for (let i = 0; i < 60 * 6; i++) {
      B.update(1 / 60, i / 60); t += 1 / 60;
      if (hitAt < 0 && jolts.length) hitAt = t;
      if (hitAt < 0 && bb.faeb.danger) dangerBefore = true;
    }
    assert.ok(hitAt > 0 && Math.abs(hitAt - tA) < 1.5 / 60, `d ${d}: hit at ${hitAt.toFixed(3)} s, arrival ${tA.toFixed(3)} s`);
    assert.ok(dangerBefore, 'BLAST DANGER until the shock passed');
    assert.equal(bb.faeb.danger, false, 'cleared after it passed');
    assert.ok(jolts.some(j => j.s > 0) && jolts.some(j => j.dv > 0));
    assert.equal(dmg.length > 0, close, `damage at ${d} m: ${dmg}`);
  }
  ctx.flightFx = undefined; ctx.player = undefined;
});

await assertImports(test);
