// Wingman "Falke 2" (src/wingman.js): formation slot, target selection, never firing through the player, terrain
// avoidance, the point-mass flight model's g limit, PN missile guidance.
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: ctxMod } = await tryImport('ctx.js');
const { mod: wm, err } = await tryImport('wingman.js');
const { THREE } = ctxMod;
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const skip = err || (!wm?.formationSlot && 'no exports');

test('formation slot: right-rear quarter of the lead track, 150-300 m away', { skip }, () => {
  const lead = V(1000, 2000, 500), out = V();
  // heading north (-z): right = east (+x), behind = south (+z)
  wm.formationSlot(lead, V(0, 0, -250), V(0, 0, -1), out);
  assert.ok(out.x > lead.x + 100, 'right of the lead');
  assert.ok(out.z > lead.z + 100, 'behind the lead');
  assert.ok(Math.abs(out.y - lead.y) < 30, 'about co-altitude');
  const d = out.distanceTo(lead); assert.ok(d >= 150 && d <= 300, `distance ${d}`);
  // heading east (+x): right = south (+z), behind = west (-x)
  wm.formationSlot(lead, V(300, 0, 0), V(1, 0, 0), out);
  assert.ok(out.z > lead.z + 100 && out.x < lead.x - 100);
  // climbing steeply: the slot still follows the horizontal track, not the pitch
  wm.formationSlot(lead, V(0, 200, -150), V(0, 0.8, -0.6), out);
  assert.ok(out.x > lead.x + 100 && out.z > lead.z + 100);
  // slow lead (taxiing / hovering speed): uses the nose direction
  wm.formationSlot(lead, V(0.5, 0, 0), V(0, 0, -1), out);
  assert.ok(out.x > lead.x + 100 && out.z > lead.z + 100);
});

const unit = (kind, x, z, extra = {}) => ({ kind, alive: true, combat: true, pos: V(x, 2000, z), vel: V(), radius: 9, hit() {}, ...extra });
test('target selection: nearest live enemy aircraft within 4 km of the wingman or the player', { skip }, () => {
  const wing = V(0, 2000, 0), player = V(10000, 2000, 0);
  const near = unit('fighter', 2500, 0), nearer = unit('heli', 1500, 0), dead = unit('fighter', 200, 0, { alive: false });
  const ground = unit('vehicle', 100, 0), sam = unit('sam', 300, 0), far = unit('fighter', 20000, 0), drone = unit('drone', 50, 0, { combat: undefined });
  assert.equal(wm.selectTarget([near, nearer, dead, ground, sam, far, drone], wing, player), nearer);
  assert.equal(wm.selectTarget([near, dead, ground], wing, player), near);
  assert.equal(wm.selectTarget([dead, ground, sam, far, drone], wing, player), null, 'dead / ground / out of range ignored');
  // out of range of the wingman, but within 4 km of the player
  const byPlayer = unit('bomber', 12500, 0);
  assert.equal(wm.selectTarget([far, byPlayer], wing, player), byPlayer);
  assert.ok(wm.selectTarget([unit('ace', 3900, 0)], wing, null), 'ace counts');
  assert.equal(wm.selectTarget([unit('fighter', 4100, 0)], wing, null), null);
});

test('never fires through the player (gun and missile line of fire)', { skip }, () => {
  const from = V(0, 2000, 0), dir = V(0, 0, -1);
  assert.equal(wm.fireClear(from, dir, 700, V(0, 2003, -400)), false, 'player on the gun line before the target');
  assert.equal(wm.fireClear(from, dir, 700, V(10, 1990, -950)), false, 'player just beyond the target: rounds keep flying');
  assert.equal(wm.fireClear(from, dir, 700, V(30, 2000, 0)), false, 'player at the muzzle');
  assert.equal(wm.fireClear(from, dir, 700, V(250, 2000, -400)), true, 'player well off the line');
  assert.equal(wm.fireClear(from, dir, 700, V(0, 2000, 300)), true, 'player behind');
  assert.equal(wm.fireClear(from, dir, 700, null), true);
  const tg = V(0, 2000, -3000);
  assert.equal(wm.missileClear(from, tg, V(50, 2000, -1500)), false, 'player between wingman and target');
  assert.equal(wm.missileClear(from, tg, V(300, 2000, -2500)), false, 'player inside the seeker cone short of the target');
  assert.equal(wm.missileClear(from, tg, V(2000, 2000, -1500)), true, 'player far to the side');
  assert.equal(wm.missileClear(from, tg, V(0, 2000, 800)), true, 'player behind');
});

const flat = h => () => h;
test('terrain avoidance: look-ahead commands a climb near terrain, nothing high above it', { skip }, () => {
  const dir = V(1, 0, 0);
  assert.ok(wm.terrainPull(V(0, 2000, 0), dir, 250, flat(500)) < -0.2, '1500 m AGL over flat ground: level flight / descents allowed');
  const wall = x => (x > 800 ? 1900 : 500);
  assert.ok(wm.terrainPull(V(0, 1000, 0), dir, 250, wall) > 0.3, 'ridge ahead -> strong pull');
  assert.ok(wm.terrainPull(V(0, 600, 0), dir, 250, flat(500)) > 0.1, 'below 150 m AGL -> pull up');
  const dive = V(1, -0.5, 0).normalize();
  assert.ok(wm.terrainPull(V(0, 1100, 0), dive, 300, flat(500)) > dive.y + 0.1, 'diving at the ground from 600 m AGL -> shallower');
});

const flier = (x, y, z, dir, V0 = 250) => ({ pos: V(x, y, z), vel: dir.clone().multiplyScalar(V0), fdir: dir.clone().normalize(), upv: V(0, 1, 0), V: V0, thr: 0.6, n: 1 });
test('flight model: flies over a ridge (never below terrain) and pulls <= 7.5 g', { skip }, () => {
  const ridge = (x, z) => 500 + 2200 * Math.max(0, 1 - Math.abs(x - 6000) / 2500) + 0 * z;
  const s = flier(0, 750, 0, V(1, 0, 0));
  let minClr = Infinity, maxN = 0;
  for (let i = 0; i < 60 * 40; i++) {
    const des = V(1, -0.05, 0);   // the steering asks for level / slightly descending flight straight into the ridge
    wm.stepFlight(s, des, 7.5, 260, 1 / 60, ridge);
    minClr = Math.min(minClr, s.pos.y - ridge(s.pos.x, s.pos.z)); maxN = Math.max(maxN, s.n);
  }
  assert.ok(s.pos.x > 9000, `crossed the ridge (x ${s.pos.x.toFixed(0)})`);
  assert.ok(minClr > 50, `min clearance ${minClr.toFixed(0)} m`);
  assert.ok(maxN <= 7.5 + 1e-6, `max load ${maxN.toFixed(2)} g`);
  // hard reversal at high speed: the load factor stays at the limit
  const r = flier(0, 4000, 0, V(0, 0, -1), 330);
  let n2 = 0;
  for (let i = 0; i < 60 * 20; i++) { wm.stepFlight(r, V(0, 0, 1), 9, 330, 1 / 60, flat(500)); n2 = Math.max(n2, r.n); }
  assert.ok(n2 <= 7.5 + 1e-6 && n2 > 6, `reversal load ${n2.toFixed(2)} g`);
  assert.ok(r.fdir.z > 0.9, 'turned around');
});

test('flight model: speed follows the commanded speed with throttle lag', { skip }, () => {
  const s = flier(0, 3000, 0, V(0, 0, -1), 200);
  for (let i = 0; i < 60; i++) wm.stepFlight(s, V(0, 0, -1), 4, 320, 1 / 60, flat(500));
  const after1 = s.V;
  for (let i = 0; i < 60 * 40; i++) wm.stepFlight(s, V(0, 0, -1), 4, 320, 1 / 60, flat(500));
  assert.ok(after1 < 230, `lag: ${after1.toFixed(0)} m/s after 1 s`);
  assert.ok(Math.abs(s.V - 320) < 30, `settles near 320 (${s.V.toFixed(0)})`);
});

test('formation keeping: closes up from behind and holds the slot while the lead turns', { skip: skip || (!wm?.formationCommand && 'no formationCommand') }, () => {
  const dt = 1 / 60, lead = { pos: V(0, 3000, 0), vel: V(0, 0, -240), fwd: V(0, 0, -1) };
  const s = flier(0, 2980, 600, V(0, 0, -1), 240);   // ~600 m behind the lead, way off the slot
  const slot = V(), des = V();
  let tIn = -1, worstTurn = 0, minSep = Infinity;
  for (let i = 0; i < 60 * 90; i++) {
    const t = i * dt;
    if (t > 40) {   // lead: steady 3 g level turn to the left (shortly also to the right)
      const w = (t < 70 ? 1 : -1) * 3 * 9.81 / 240;
      lead.vel.applyAxisAngle(V(0, 1, 0), w * dt); lead.fwd.copy(lead.vel).normalize();
    }
    lead.pos.addScaledVector(lead.vel, dt);
    const fc = wm.formationCommand(s.pos, lead.pos, lead.vel, lead.fwd, des);
    wm.stepFlight(s, des, fc.nMax, fc.Vd, dt, flat(500));
    wm.formationSlot(lead.pos, lead.vel, lead.fwd, slot);
    const e = s.pos.distanceTo(slot);
    if (tIn < 0 && e < 60) tIn = t;
    if (t > 45) worstTurn = Math.max(worstTurn, e);
    minSep = Math.min(minSep, s.pos.distanceTo(lead.pos));
    assert.ok(s.n <= 7.5 + 1e-6);
  }
  assert.ok(tIn > 0 && tIn < 35, `in position after ${tIn.toFixed(1)} s`);
  assert.ok(worstTurn < 150, `slot error in the turns ${worstTurn.toFixed(0)} m`);
  assert.ok(minSep > 100, `never closer than ${minSep.toFixed(0)} m to the lead`);
});

test('PN missile guidance steers into a crossing target and intercepts it', { skip }, () => {
  const a = V();
  wm.pnAccel(V(0, 0, 0), V(0, 0, -800), V(0, 0, -3000), V(200, 0, 0), 4, a);
  assert.ok(a.x > 0 && Math.abs(a.y) < 1e-6, 'target moving right -> accelerate right');
  const m = { p: V(0, 2000, 0), v: V(0, 0, -800) }, t = { p: V(-600, 2100, -3500), v: V(220, 0, 0) };
  let best = Infinity;
  for (let i = 0; i < 60 * 10; i++) {
    wm.pnAccel(m.p, m.v, t.p, t.v, 4, a);
    const u = m.v.clone().normalize(); a.addScaledVector(u, -a.dot(u)); if (a.length() > 400) a.setLength(400);
    m.v.addScaledVector(a, 1 / 60).setLength(800); m.p.addScaledVector(m.v, 1 / 60); t.p.addScaledVector(t.v, 1 / 60);
    best = Math.min(best, m.p.distanceTo(t.p));
  }
  assert.ok(best < 15, `miss distance ${best.toFixed(1)} m`);
  for (const k of ['fighter', 'ace', 'heli', 'bomber']) for (const d of [1500, 5000]) { const p = wm.missilePk(k, d); assert.ok(p > 0.2 && p < 0.96, `${k} ${d}: ${p}`); }
  assert.ok(wm.missilePk('fighter', 5000) < wm.missilePk('fighter', 1500), 'longer shots are less likely to hit');
});

await assertImports(test);
