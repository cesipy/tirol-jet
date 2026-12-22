// Hand-built landmarks: heights against the laser scan, generic buildings replaced, collision heights, clean geometry.
import { loadData, tryImport } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

loadData('terrain');
const W = await tryImport('world.js'), L = await tryImport('landmarks.js'), { ctx } = await import('../../src/ctx.js'), THREE = await import('three');
const world = W.mod?.world, skip = W.err || L.err || undefined;
const near = (a, b, t, m) => assert.ok(Math.abs(a - b) <= t, `${m}: ${a} should be ${b} +- ${t}`);
const box = (la, lo, r, extra = {}) => {
  const p = world.ll2world(la, lo), w = new Float64Array([p.x - r, p.z - r, p.x + r, p.z - r, p.x + r, p.z + r, p.x - r, p.z + r]);
  return { cx: p.x, cz: p.z, x0: p.x - r, x1: p.x + r, z0: p.z - r, z1: p.z + r, n: 4, world: w, pts: w, area: 4 * r * r, top: 0, ...extra };
};
test('generic blocks at the sites are replaced, a neighbour stays', { skip }, () => {
  const jump = box(47.24704, 11.39977, 20), city = box(47.26823, 11.393447, 3.2), hall = box(47.27913, 11.50716, 6), other = box(47.2600, 11.4000, 10), list = [jump, city, hall, other];
  assert.equal(L.mod.hideLandmarks(list, world), 3);
  assert.ok(jump.lm && city.lm && hall.lm && !other.lm);
  const g = b => world.triHeight(b.cx, b.cz);
  near(city.lmTop(city.cx, city.cz) - g(city), 51, 2, 'Stadtturm'); near(hall.lmTop(hall.cx, hall.cz) - g(hall), 45, 2, 'Muenzerturm');
  const t = world.ll2world(47.24671, 11.39972); near(jump.lmTop(t.x, t.z), 791, 0.1, 'top of the ski jump');
});
test('models: finite, in place, as high as measured', { skip }, async () => {
  const keep = { world: ctx.world, scene: ctx.scene }; ctx.world = world; ctx.scene = new THREE.Scene();
  try {
    await L.mod.init();
    const top = {}, low = {}; let tris = 0;
    ctx.scene.traverse(o => {
      if (!o.isMesh) return;
      const P = o.geometry.attributes.position, N = o.geometry.attributes.normal; tris += P.count / 3;
      for (let i = 0; i < P.count; i++) {
        const y = P.getY(i) + o.position.y; assert.ok(Number.isFinite(P.getX(i) + y + P.getZ(i)), o.name);
        near(Math.hypot(N.getX(i), N.getY(i), N.getZ(i)), 1, 1e-3, o.name + ' normal');
        top[o.name] = Math.max(top[o.name] ?? -1e9, y); low[o.name] = Math.min(low[o.name] ?? 1e9, y);
      }
    });
    near(top['landmark Bergisel'], 791.1, 0.5, 'Bergisel');
    near(top['landmark Muenzerturm'] - low['landmark Muenzerturm'], 49, 1, 'Muenzerturm with 3 m of footing');
    near(top['landmark Stadtturm'] - low['landmark Stadtturm'], 53, 1, 'Stadtturm with 2 m of footing');
    assert.ok(tris > 2000 && tris < 60000, `${tris} triangles`); console.log(`  landmarks: ${tris} triangles`);
  } finally { Object.assign(ctx, keep); }
});
