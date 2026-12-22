// Fine mountain relief: decoding, heights, block meshes against the height function, no cracks between blocks and chunks.
import { loadData, tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

loadData('terrain');
const { mod, err } = await tryImport('world.js');
const world = mod?.world, THREE = await import('three'), skip = err || (!world?.relief && 'no relief data') || undefined;

test('terrain.z holds exactly the heights of terrain.bin', { skip }, async () => {
  const { gunzip, unpack } = await import('../../src/relief.js'), rd = f => readFileSync(new URL('../../data/' + f, import.meta.url));
  const a = rd('terrain.bin'), b = await gunzip(rd('terrain.z')), n = world.W * world.H, u = unpack(b.subarray(0, n), b.subarray(n), world.W, world.H, new Uint16Array(n));
  assert.ok(Buffer.compare(a, Buffer.from(u.buffer)) === 0);
});
test('summits are where and as high as in reality (5 m laser model)', { skip }, () => {
  for (const [n, la, lo, h] of [['Hafelekar area', 47.3128, 11.3835, 2380], ['Bettelwurf', 47.3447, 11.5202, 2726], ['Frau Hitt', 47.3083, 11.3530, 2370], ['Serles', 47.1236, 11.3810, 2717]]) {
    const c = world.ll2world(la, lo); let m = 0;
    for (let x = -500; x <= 500; x += 4) for (let z = -500; z <= 500; z += 4) m = Math.max(m, world.heightAt(c.x + x, c.z + z));
    assert.ok(Math.abs(m - h) < 6, `${n}: ${m.toFixed(0)} m, laser ${h} m`);
  }
});
test('heights are continuous across every block border; runway and valley floor have no relief', { skip }, () => {
  const R = world.relief, c = world.cell; let worst = 0;
  for (let k = 0; k < R.n; k += 3) {
    const x = ((R.blk[k] % R.bw) * R.B + 0.5) * c + world.X0, z = (((R.blk[k] / R.bw) | 0) * R.B + 0.5) * c + world.Z0;
    for (let t = 1; t < R.B * c; t += 23) for (const f of [world.heightAt, world.triHeight]) worst = Math.max(worst, Math.abs(f(x - 0.01, z + t) - f(x + 0.01, z + t)), Math.abs(f(x + t, z - 0.01) - f(x + t, z + 0.01)));
  }
  assert.ok(worst < 1.2, `step ${worst.toFixed(2)} m`);
  const at = p => R.at[Math.floor(((p.z - world.Z0) / c - 0.5) / R.B) * R.bw + Math.floor(((p.x - world.X0) / c - 0.5) / R.B)];
  for (const p of [world.RUNWAY.a, world.RUNWAY.b, world.place('Innsbruck').p, world.place('Hall').p]) assert.equal(at(p), -1);
});
test('block meshes: on the height function, watertight with their neighbours, chunk index has exactly the holes', { skip }, () => {
  if (!world.chunks.length) world.buildTerrain(new THREE.Texture());
  for (const m of world.chunks) m.material = new THREE.ShaderMaterial();
  const RM = world.reliefMesh, p = world.ll2world(47.3128, 11.3835).setY(2600);
  const go = () => { for (let k = 0; k < 3; k++) world.updateTerrainLod(p, 1, Infinity); };
  go(); assert.ok(RM.live.size > 40, `${RM.live.size} blocks`); assert.equal(RM.stats.pending, 0);
  const levels = new Set([...RM.live].map(b => b.level)); assert.ok(levels.has(3) && levels.has(2), 'near blocks fine, others medium');
  console.log(`  ${RM.live.size} blocks, ${(RM.stats.tris / 1e6).toFixed(2)} M triangles (before culling)`);
  let worst = 0, gap = 0;
  const edgeY = (b, sd, f) => { const e = b.edge[sd], y = b.mesh.geometry.attributes.position.array, q = f * (e.v.length - 1), a = Math.min(Math.floor(q), e.v.length - 2); return y[3 * e.v[a] + 1] * (1 - q + a) + y[3 * e.v[a + 1] + 1] * (q - a); };
  for (const b of RM.live) {
    const P = b.mesh.geometry.attributes.position.array, n = b.edge[0].v.length;
    if (b.level === 3) for (let j = 1; j < n - 1; j += 7) for (let i = 1; i < n - 1; i += 7) { const v = 3 * (j * n + i); worst = Math.max(worst, Math.abs(P[v + 1] - world.triHeight(P[v], P[v + 2]))); }
    for (const [sd, di, dj, op] of [[1, 1, 0, 3], [2, 0, 1, 0]]) {
      const k = world.relief.at[(b.bj + dj) * world.relief.bw + b.bi + di], o = k >= 0 ? RM.blocks[k] : null;
      for (let f = 0; f <= 1; f += 1 / 64) {
        let y; if (o?.level) y = edgeY(o, op, f);
        else {   // the chunk's own edge at its stride
          const st = 1 << world.chunks[(((b.bj + dj) / 8) | 0) * world.NCX + (((b.bi + di) / 8) | 0)].userData.lod, q = f * 32, a = Math.min(32 - st, Math.floor(q / st) * st), h = c => world.hts[(b.bj * 32 + (sd === 2 ? 32 : c)) * world.W + b.bi * 32 + (sd === 2 ? c : 32)];
          y = h(a) + (h(a + st) - h(a)) * (q - a) / st;
        }
        gap = Math.max(gap, Math.abs(edgeY(b, sd, f) - y));
      }
    }
  }
  assert.ok(worst < 0.02, `mesh against triHeight ${worst.toFixed(3)} m`); assert.ok(gap < 0.3, `gap at a block edge ${gap.toFixed(2)} m`);
  for (const m of world.chunks) {   // every chunk: surface triangles + holes = the whole chunk
    const g = m.geometry, own = g.userData.mask; if (!own) continue;
    const holes = own.split(',').length - 1, st = 1 << m.userData.lod, full = g.userData.shared.count, cells = (32 / st) ** 2 * 6;
    assert.ok(g.drawRange.count <= full - holes * cells && g.drawRange.count >= full - holes * (cells + 4 * 32 / st * 6), 'index size'); assert.equal(g.index, g.userData.own);
  }
  p.copy(world.ll2world(48.1374, 11.5755)).setY(900); go();
  assert.equal(RM.live.size, 0, 'nothing left over Munich'); assert.ok(world.chunks.every(m => !m.geometry.userData.mask), 'chunks whole again');
});
await assertImports(test);
