// groundmask_core.js: footprint raster (+ courtyard holes, height dilation), exact nearest-free-texel transform, road fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rasterBuildings, nearestFree, rasterRoads, dilationOf } from '../../src/groundmask_core.js';

const pack = list => {   // [{ rings: [[x, z, ...]], r }]
  const a = [];
  for (const b of list) { a.push(b.rings.length, b.r); for (const R of b.rings) a.push(R.length / 2, ...R); }
  return Float32Array.from(a);
};

test('raster: square with a courtyard, dilation by capsules', () => {
  const N = 64, m = new Uint8Array(N * N);
  rasterBuildings(m, N, pack([{ rings: [[10, 10, 50, 10, 50, 50, 10, 50], [25, 25, 35, 25, 35, 35, 25, 35]], r: 2 }]));
  const at = (x, z) => m[z * N + x];
  assert.equal(at(15, 15), 1);   // inside the block
  assert.equal(at(30, 30), 0);   // courtyard centre stays free
  assert.equal(at(24, 30), 1);   // within 2 texels inside the courtyard edge (lean into the courtyard)
  assert.equal(at(8, 30), 1);    // dilated 2 texels outward
  assert.equal(at(6, 30), 0);
  assert.equal(at(60, 60), 0);
});

test('nearestFree matches brute force', () => {
  const N = 48, m = new Uint8Array(N * N);
  let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < N * N; k++) m[k] = rnd() < 0.8 ? 1 : 0;   // dense mask, sparse free texels
  const out = new Uint8Array(N * N * 4);
  nearestFree(m, N, out);
  const free = []; for (let k = 0; k < N * N; k++) if (!m[k]) free.push([k % N, (k / N) | 0]);
  for (let k = 0; k < N * N; k++) {
    const x = k % N, z = (k / N) | 0, ox = out[4 * k] - 128, oz = out[4 * k + 1] - 128;
    if (!m[k]) { assert.equal(ox, 0); assert.equal(oz, 0); continue; }
    assert.equal(m[(z + oz) * N + x + ox], 0, 'offset points to a free texel');
    let best = Infinity; for (const [a, b] of free) best = Math.min(best, (a - x) ** 2 + (b - z) ** 2);
    assert.equal(ox * ox + oz * oz, best);
  }
});

test('roads: edge distance and centre line', () => {
  const N = 32, out = new Uint8Array(N * N * 4);
  const R = { hw: 3, line: true, pts: Float32Array.from([0, 16, 32, 16]), seg: new Uint8Array(2), x0: 0, x1: 32, z0: 16, z1: 16 };
  rasterRoads([R], N, 0, 0, 1, out);
  const B = (x, z) => (out[4 * (z * N + x) + 2] - 128) / 16, A = (x, z) => out[4 * (z * N + x) + 3];
  assert.ok(Math.abs(B(10, 16) - (0.5 - 3)) < 0.07);   // texel centre 0.5 m from the centre line: 2.5 m inside the edge
  assert.ok(Math.abs(B(10, 21) - (5.5 - 3)) < 0.07);
  assert.equal(A(10, 25), 255);                         // outside the carriageway: no line
  assert.ok(Math.abs(Math.abs(A(10, 17) - 128) - 15) <= 1);   // 1.5 m lateral
  assert.ok(dilationOf(0) >= 0.5 && dilationOf(200) <= 3.5);
});
