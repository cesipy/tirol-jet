// groundmask_core.js: footprint raster (+ courtyard holes, height dilation), exact nearest-free-texel transform, road fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rasterBuildings, nearestFree, rasterRoads, dilationOf, skyView, sunField, shadowVectors, bakedShadow } from '../../src/groundmask_core.js';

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

test('skyView: wall foot ~0.5, courtyard darker, open ground 1, layout below the main field', () => {
  const N = 256, res = 0.8, out = new Uint8Array(N * (N + N / 8) * 4);
  // a 20 m high block (main texels 40..216 x 100..140) with a 12 x 12 m courtyard; a second low shed far away
  const P = pack([
    { rings: [[40, 60, 216, 60, 216, 140, 40, 140], [120, 92, 135, 92, 135, 107, 120, 107]], r: 0 },
    { rings: [[20, 220, 30, 220, 30, 230, 20, 230]], r: 0 },
  ]);
  skyView(P, Float32Array.from([20, 3]), N, res, out);
  const M = N / 2, V = (u, v) => out[4 * ((N + (v >> 2)) * N + u) + (v & 3)] / 255;   // AO texel (u, v), 1.6 m
  const foot = V(40, 70), open = V(40, 120), yard = V(63, 49), inside = V(30, 40);
  assert.ok(foot > 0.45 && foot < 0.7, 'wall foot ' + foot);       // 0.8 m south of the long wall (8 azimuths: ~5/8)
  assert.ok(open > 0.97, 'open ' + open);                           // ~50 m away
  assert.ok(yard < 0.3, 'courtyard ' + yard);                       // 12 m courtyard in a 20 m block
  assert.ok(inside >= 0.39 && inside < 0.7, 'under the block: wall-foot value ' + inside);
  assert.ok(V(19, 112) > 0.85 && V(19, 112) < 1, 'next to the 3 m shed ' + V(19, 112));
  for (let k = 0; k < N * N; k++) assert.equal(out[4 * k], 0);    // main field untouched (only the AO rows written)
  assert.equal(M, 128);
});

test('sunField: measured / neighbour / default / rural DOP off', () => {
  const lean = { cell: 100, x0: 0, z0: 0, nx: 10, k: [0, 22], sun: [0.5, -1, -0.9, -0.5], sunConf: [0.9, 0.2], src: [0, 0],
    defaults: { bm: { sun: [0, -0.9] }, dop: { sun: [-0.4, -0.8] } } };
  const at = sunField(lean, x => (x < 500 ? 0 : 1), x => x > 900);
  assert.deepEqual(at(50, 50).slice(0, 2), [0.5, -1]);           // measured, good sunConf
  assert.ok(at(50, 50)[2] > 0.95);
  assert.deepEqual(at(150, 150).slice(0, 3), [0.5, -1, 0.5]);    // unmeasured next to a good cell: its sun, reduced
  assert.deepEqual(at(250, 250).slice(0, 3), [0.5, -1, 0.5]);    // measured but low sunConf: neighbour (2 cells away)
  assert.deepEqual(at(450, 450).slice(0, 3), [0, -0.9, 0.5]);    // nothing near: source default
  assert.equal(at(650, 50)[2], 0);                                // DOP outside the city: off
  assert.deepEqual(at(950, 50).slice(0, 4), [-0.4, -0.8, 0.5, 1]); // DOP in the city: DOP default
  assert.equal(sunField(null, () => 0, () => true)(0, 0)[2], 0);  // no data: off
});

test('bakedShadow: footprint swept along the sun, mask copies the nearest free ground, half-res layout', () => {
  const N = 64, M = N / 2, res = 1, out = new Uint8Array(N * (N + N / 8) * 4), mask = new Uint8Array(N * N);
  // 8 x 8 texel block at (20..28, 30..38), 10 m high; sun 0.6 m east, -1 m south per metre (shadow to the north-east)
  const P = pack([{ rings: [[20, 30, 28, 30, 28, 38, 20, 38]], r: 0 }]);
  const S = shadowVectors(P, Float32Array.from([10]), 0, 0, res, () => [0.6, -1, 1, 0]);
  assert.deepEqual([...S], [6, -10, 1]);
  rasterBuildings(mask, N, P); nearestFree(mask, N, out);
  const raw = new Uint8Array(N * N);
  bakedShadow(P, S, N, out, mask, raw);
  const R = (x, z) => raw[z * N + x];
  assert.equal(R(29, 22), 255);   // swept: north-east of the block
  assert.equal(R(25, 25), 255);
  assert.equal(R(31, 24), 255);   // translated footprint (26..34, 20..28)
  assert.equal(R(21, 22), 0);     // west of the sweep: lit
  assert.equal(R(24, 42), 0);     // south of the block (sun side)
  assert.equal(R(35, 22), 0);
  assert.equal(R(24, 31), 255);   // under the block (masked): copied from the nearest free texel to the north (shadow)
  assert.equal(R(21, 37), 0);     // (south-west corner: nearest free ground is lit)
  const H = (u, v) => out[4 * ((N + (v >> 2)) * N + M + u) + (v & 3)];
  assert.equal(H(14, 11), 255);   // half-res texel (28..30, 22..24)
  assert.equal(H(5, 20), 0);
  for (let v = 0; v < M; v++) for (let u = 0; u < M; u++) assert.equal(out[4 * ((N + (v >> 2)) * N + u) + (v & 3)], 0);   // AO columns untouched
  const none = new Uint8Array(N * N);
  bakedShadow(P, new Float32Array(3), N, out, mask, none);       // strength 0: nothing
  assert.equal(none.reduce((a, b) => a + b, 0), 0);
});
