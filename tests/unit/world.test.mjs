// World frame / terrain sanity against real-world facts.
import { loadData, tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

loadData('terrain');
const { mod, err } = await tryImport('world.js');
const world = mod?.world;
const skip = err || undefined;
const DEG = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: got ${a.toFixed(1)}, expected ${b} ± ${tol}`);
// metres between two lat/lon (haversine) – reference for the projection
function hav(lat1, lon1, lat2, lon2) {
  const R = 6371008.8, p1 = lat1 * DEG, p2 = lat2 * DEG, dp = (lat2 - lat1) * DEG, dl = (lon2 - lon1) * DEG;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

test('world map extent ≈ 46.5 × 126 km (z12 tiles x 2175-2181, y 1420-1438: Innsbruck -> Munich), fixed frame', { skip }, () => {
  near(world.WM, 46464, 300, 'width'); near(world.DM, 126117, 300, 'depth');
  near(world.X0, -world.WM / 2, 0.01, 'west edge (x is still symmetric)');
  near(world.Z0, -106203.6, 1, 'north edge (48.2247 N)'); near(world.Z1, 19913.2, 1, 'south edge (unchanged)');
  near(world.CORE_Z0, -19913.2, 1, 'north edge of the core (Tyrol) map');
  const m = world.ll2world(48.1374, 11.5755); assert.ok(world.inMap(m.x, m.z), 'Marienplatz on the map');
  const a = world.ll2world(48.2188, 11.6247); assert.ok(world.inMap(a.x, a.z), 'Allianz Arena on the map');
});

test('world frame is fixed (independent of the baked extent): known points keep their coordinates', { skip }, () => {
  // values of the original 5 x 4 tile map (before the 2026-12 extension); every hard-coded world coordinate relies on them
  const a = world.ll2world(47.2964, 11.5058); near(a.x, 2724.36, 0.05, 'Absam x'); near(a.z, -1911.79, 0.05, 'Absam z');
  const r = world.ll2world(47.25887, 11.33160); near(r.x, -10431.67, 0.05, 'RWY 08 threshold x'); near(r.z, 2265.93, 0.05, 'RWY 08 threshold z');
  near(world.CORE.hx, 16594.3, 1, 'core half width'); near(world.CORE.hz, 13275.45, 1, 'core half depth');
  const b = world.world2ll(a.x, a.z); near(b.lat, 47.2964, 1e-7, 'inverse lat'); near(b.lon, 11.5058, 1e-7, 'inverse lon');
});

test('ll2world: north = -z, east = +x, distances match haversine within 1.5 %', { skip }, () => {
  const a = world.ll2world(47.26, 11.40), n = world.ll2world(47.30, 11.40), e = world.ll2world(47.26, 11.45);
  assert.ok(n.z < a.z, 'north must be -z'); assert.ok(e.x > a.x, 'east must be +x');
  const pairs = [[47.26, 11.40, 47.30, 11.40], [47.26, 11.40, 47.26, 11.50], [47.2096, 11.4608, 47.3125, 11.3861]];
  for (const [la1, lo1, la2, lo2] of pairs) {
    const d = world.ll2world(la1, lo1).distanceTo(world.ll2world(la2, lo2)), ref = hav(la1, lo1, la2, lo2);
    assert.ok(Math.abs(d / ref - 1) < 0.015, `distance ${d.toFixed(0)} m vs haversine ${ref.toFixed(0)} m (${((d / ref - 1) * 100).toFixed(2)} %)`);
  }
});

test('Innsbruck Airport runway 08/26: ~2000 m long, true heading ~81°, elevation ~581 m', { skip }, () => {
  const R = world.RUNWAY;
  near(R.length, 2000, 120, 'runway length (m)');
  near(R.hdg, 81, 3, 'runway heading (deg true)');
  near(R.elev, 581, 15, 'runway elevation (m)');
  // runway corridor must be flat after flattening
  for (let t = 0; t <= 1; t += 0.1) { const p = R.a.clone().lerp(R.b, t); near(world.heightAt(p.x, p.z), R.elev, 1.5, `flat at t=${t.toFixed(1)}`); }
});

test('landmark elevations are plausible (26 m DEM smooths peaks, so tolerances are loose)', { skip }, () => {
  const H = (lat, lon) => { const p = world.ll2world(lat, lon); return world.heightAt(p.x, p.z); };
  const peak = (lat, lon, r = 400) => { const p = world.snapToPeak(world.ll2world(lat, lon), r); return world.heightAt(p.x, p.z); };
  near(peak(47.3125, 11.3861), 2334, 90, 'Hafelekar');
  near(peak(47.2089, 11.4608), 2246, 90, 'Patscherkofel');
  near(peak(47.3478, 11.5247, 600), 2726, 120, 'Großer Bettelwurf');
  const inn = H(47.2683, 11.3933), hall = H(47.2809, 11.5078);
  assert.ok(inn > 540 && inn < 620, `Innsbruck centre ${inn.toFixed(0)} m should be 560–600 (valley floor)`);
  assert.ok(hall > 540 && hall < 620, `Hall ${hall.toFixed(0)} m should be 560–600`);
  const absam = H(47.2964, 11.5058), gnad = H(47.3180, 11.5620);
  assert.ok(absam > 600 && absam < 720, `Absam ${absam.toFixed(0)} m (≈632)`);
  assert.ok(gnad > 780 && gnad < 1000, `Gnadenwald ${gnad.toFixed(0)} m (≈880 terrace)`);
});

test('heightAt is continuous: no breaks across chunk seams', { skip }, () => {
  // the laser relief has real vertical walls (200 m over 5 m), so a slope bound says nothing: every steep metre is bisected
  // down to 1 mm. A slope shrinks with the step, a break in the surface stays.
  const h = world.heightAt; let worst = 0, where = '', steep = 0;
  for (let cx = 1; cx < world.NCX; cx++) for (let z = world.Z0 + 500, x0 = cx * world.CHUNK * world.cell + world.X0; z < world.Z1 - 500; z += 397) for (let dx = -40; dx < 40; dx++) {
    let a = x0 + dx, b = a + 1; if (Math.abs(h(b, z) - h(a, z)) < 0.5) continue;
    steep++;
    while (b - a > 0.001) { const m = (a + b) / 2; if (Math.abs(h(m, z) - h(a, z)) > Math.abs(h(b, z) - h(m, z))) b = m; else a = m; }
    const d = Math.abs(h(b, z) - h(a, z)); if (d > worst) { worst = d; where = `x=${a.toFixed(1)} z=${z.toFixed(0)}`; }
  }
  assert.ok(steep > 100, 'steep ground was probed');
  // (0.125 m: midpoints rounded to the 1/4 m storage step where a full block meets a half resolution one, + 1 mm of cliff)
  assert.ok(worst < 0.2, `break of ${worst.toFixed(2)} m at ${where}`);
  // NaN / out-of-bounds safety
  for (const [x, z] of [[1e7, 0], [-1e7, 0], [0, 1e7], [0, -1e7], [NaN, 0]]) {
    const h = world.heightAt(x, z);
    if (!Number.isNaN(x)) assert.ok(Number.isFinite(h), `heightAt(${x},${z}) finite`);
  }
});

test('heightAt matches the terrain mesh vertices (photo/mesh/physics share one grid)', { skip }, () => {
  // vertex (i,j) sits at ((i+.5)*cell + X0, (j+.5)*cell + Z0) with height hts[j*W+i]
  for (const [i, j] of [[10, 10], [640, 512], [255, 256], [256, 255], [1000, 900], [900, 4000]]) {
    const x = (i + 0.5) * world.cell + world.X0, z = (j + 0.5) * world.cell + world.Z0;
    near(world.heightAt(x, z), world.hts[j * world.W + i], 0.01, `vertex ${i},${j}`);
  }
});

test('named places sit on the map and above ground; peak labels carry elevation', { skip }, () => {
  for (const p of world.places) {
    assert.ok(world.inMap(p.p.x, p.p.z), `${p.n} inside map`);
    assert.ok(p.p.y > world.heightAt(p.p.x, p.p.z), `${p.n} label above ground`);
    if (p.cls === 'peak') assert.match(p.n, /\d{4} m$/, `${p.n} has elevation`);
  }
  assert.ok(world.place('Innsbruck') && world.place('Absam') && world.place('Gnadenwald'), 'key towns exist');
  assert.ok(world.place('München') && world.place('Starnberg') && world.place('Mittenwald') && world.place('Benediktenwand'), 'Bavarian places exist');
});

test('default spawn / airport label are near the real airport', { skip }, () => {
  const ap = world.place('Airport').p, R = world.RUNWAY, mid = R.a.clone().lerp(R.b, 0.5);
  assert.ok(Math.hypot(ap.x - mid.x, ap.z - mid.z) < 1200, 'airport label within 1.2 km of runway midpoint');
});

await assertImports(test);

test('terrain mesh (streamed): coarse LODs everywhere, full LODs built around the camera, valid indices, sane skirts', { skip }, async () => {
  const THREE = await import('three');
  if (!world.chunks.length) world.buildTerrain(new THREE.Texture());
  assert.equal(world.chunks.length, world.NCX * world.NCY, 'chunk count');
  const check = (m, g, l) => {
    const P = g.attributes.position.array, ix = g.index.array; let mx = 0;
    for (let i = 0; i < P.length; i++) if (!Number.isFinite(P[i])) assert.fail(`NaN position in chunk ${m.userData.cx},${m.userData.cy}`);
    for (let i = 0; i < ix.length; i++) if (ix[i] > mx) mx = ix[i];
    assert.ok(mx < g.attributes.position.count, `chunk ${m.userData.cx},${m.userData.cy} LOD${l}: index ${mx} ≥ vertex count`);
    assert.equal(ix.length % 3, 0);
    return ix.length / 3;
  };
  const tris = [0, 0, 0, 0];
  for (const m of world.chunks) {
    const L = m.userData.lods;
    assert.ok(L[2] && L[3], 'coarse LODs always present');
    tris[2] += check(m, L[2], 2); tris[3] += check(m, L[3], 3);
    assert.ok(m.userData.skirt >= 0 && m.userData.skirt < 600, `skirt depth ${m.userData.skirt}`);
  }
  assert.ok(tris[3] < tris[2] * 0.4, 'LOD3 < 40 % of LOD2');
  // stream around Munich: the nearest chunks get their full buffers (stride 1 / 2), far ones stay coarse
  const p = world.ll2world(48.1374, 11.5755).setY(1200);
  world.updateTerrainLod(p, 1, Infinity); world.updateTerrainLod(p, 1, Infinity);   // (2nd call: LOD switch once built)
  const full = world.chunks.filter(m => m.userData.full);
  assert.ok(full.length >= 4 && full.length < 40, `${full.length} full chunks around Munich`);
  for (const m of full) { tris[0] += check(m, m.userData.lods[0], 0); tris[1] += check(m, m.userData.lods[1], 1); }
  assert.ok(tris[1] < tris[0] * 0.4, 'LOD1 < 40 % of LOD0');
  const here = world.chunks.find(m => { const b = m.userData.box; return p.x >= b.x0 && p.x <= b.x1 && p.z >= b.z0 && p.z <= b.z1; });
  assert.ok(here?.userData.full && here.userData.lod === 0, 'chunk under the camera is at full detail');
  // moving far away drops them again (hysteresis)
  world.updateTerrainLod(world.ll2world(47.15, 11.3).setY(1500), 1, Infinity);
  assert.ok(!here.userData.full && here.userData.lods[0] === null, 'far chunk disposed its full buffer');
  console.log(`  terrain triangles: coarse ${(tris[2] / 1e6).toFixed(2)} M / ${(tris[3] / 1e6).toFixed(2)} M, full (around Munich) ${(tris[0] / 1e6).toFixed(2)} M`);
});
