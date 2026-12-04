// Integrity of the generated data files (tools/build_map.py, tools/build_extras.py, tools/fetch_laser.py).
import { loadData, hasData, ROOT } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { decodeBuildings } from '../lib/decode.mjs';

loadData('terrain');
const T = globalThis.TERRAIN;
// fixed world scale (tools/mapframe.py, src/world.js FRAME): m per degree of longitude at the original map's mid latitude
const KX = 111320 * Math.cos(47.279094606701776 * Math.PI / 180), WM = (T.east - T.west) * KX, DM = WM / T.w * T.h;

test('terrain.js: size, bounds, height range', () => {
  assert.equal(T.w, 1792); assert.equal(T.h, 1536); assert.equal(T.tx0, 2175); assert.equal(T.ty0, 1433);
  const bin = Buffer.from(T.data, 'base64');
  assert.equal(bin.length, T.w * T.h * 2, 'uint16 per sample');
  let mn = 1e9, mx = -1e9, zeros = 0, spikes = 0;
  const h = new Float32Array(T.w * T.h);
  for (let k = 0; k < T.w * T.h; k++) { h[k] = bin.readUInt16LE(2 * k) / T.scale; mn = Math.min(mn, h[k]); mx = Math.max(mx, h[k]); if (h[k] === 0) zeros++; }
  // spikes: a sample > 150 m above/below all 4 neighbours (DEM artefacts)
  for (let j = 1; j < T.h - 1; j++) for (let i = 1; i < T.w - 1; i++) {
    const k = j * T.w + i, n = [h[k - 1], h[k + 1], h[k - T.w], h[k + T.w]];
    if (n.every(v => h[k] - v > 150) || n.every(v => v - h[k] > 150)) spikes++;
  }
  assert.ok(mn > 450 && mn < 620, `min height ${mn} (Inn valley ~560)`);
  assert.ok(mx > 2600 && mx < 3300, `max height ${mx} (Karwendel/Tuxer Alps ≤ ~3000)`);
  assert.equal(zeros, 0, 'no zero-height holes');
  assert.equal(spikes, 0, 'no single-sample spikes');
});

test('ortho.js: JPEG data URL', () => {
  loadData('ortho');
  assert.match(globalThis.ORTHO.slice(0, 30), /^data:image\/jpeg;base64,/);
  assert.ok(globalThis.ORTHO.length > 1e6);
});

test('hires_*.js: 8 chunks with valid cx/cy and JPEG payloads, no duplicates', () => {
  const files = readdirSync(new URL('data/', ROOT)).filter(f => /^hires_.*\.js$/.test(f));
  globalThis.HIRES = [];
  for (const f of files) loadData(f.replace(/\.js$/, ''));
  const H = globalThis.HIRES;
  assert.ok(H.length >= 1, 'at least one hi-res chunk');
  const seen = new Set();
  for (const c of H) {
    assert.ok(c.cx >= 0 && c.cx < T.w / 256 && c.cy >= 0 && c.cy < T.h / 256, `chunk ${c.cx},${c.cy} in the ${T.w / 256}×${T.h / 256} grid`);
    assert.ok(!seen.has(`${c.cx},${c.cy}`), `duplicate chunk ${c.cx},${c.cy}`); seen.add(`${c.cx},${c.cy}`);
    assert.match(c.img.slice(0, 23), /^data:image\/jpeg;base64/);
  }
});

test('buildings.js: decodes exactly n records, sane footprints and heights inside the map', { skip: !hasData('buildings') && 'no data/buildings.js' }, () => {
  loadData('buildings');
  const B = globalThis.BUILDINGS, { recs, trailing, extTrailing, bad } = decodeBuildings(B);
  assert.equal(bad, 0, 'no truncated record'); assert.equal(trailing, 0, 'no trailing bytes in data');
  assert.equal(extTrailing, 0, 'ext stream length matches n records');
  assert.equal(recs.length, B.n, `record count ${recs.length} vs n=${B.n}`);
  let measured = 0, eaveAbove = 0, badRoof = 0; const extMismatch = [];
  let out = 0, tiny = 0, flat = 0, tall = 0, badType = 0, huge = 0, degenerate = 0;
  const hs = [];
  for (const r of recs) {
    if (r.npts < 3) degenerate++;
    for (const [x, z] of r.pts) if (Math.abs(x) > WM / 2 + 100 || Math.abs(z) > DM / 2 + 100) { out++; break; }   // edge-straddling footprints poke out ≤ ~80 m
    let area = 0; for (let a = 0, b = r.npts - 1; a < r.npts; b = a++) area += (r.pts[b][0] - r.pts[a][0]) * (r.pts[b][1] + r.pts[a][1]);
    area = Math.abs(area / 2);
    if (area < 4) tiny++; if (area > 60000) huge++;
    if (r.h <= 0) flat++; if (r.h > 120) tall++; if (r.type > 5) badType++;
    hs.push(r.h);
    if (r.hdm !== undefined) {
      if (Math.abs(r.hdm - Math.max(2, Math.min(255, Math.round(r.hdm)))) > 0.6 && r.hdm < 255) extMismatch.push(r);
      if (r.eave > r.hdm + 0.05) eaveAbove++; if (r.roof > 6) badRoof++; if (r.flags & 1) measured++;
    }
  }
  if (B.ext) {
    console.log(`  ext v2: measured(laser)=${measured} eave>top=${eaveAbove} badRoof=${badRoof}`);
    assert.equal(eaveAbove, 0, 'eave height must not exceed roof top'); assert.equal(badRoof, 0, 'roof type 0..6');
  }
  hs.sort((a, b) => a - b);
  const med = hs[hs.length >> 1], p95 = hs[Math.floor(hs.length * 0.95)];
  console.log(`  buildings: n=${recs.length} median h=${med} m p95=${p95} m tiny=${tiny} huge=${huge} flat=${flat} >120m=${tall} degenerate=${degenerate}`);
  assert.equal(out, 0, 'all vertices inside the map (+100 m slack)');
  assert.equal(badType, 0, 'type in 0..5');
  assert.ok(degenerate / recs.length < 0.001, `degenerate (<3 pts) ${degenerate}`);
  assert.ok(flat / recs.length < 0.01, `zero-height buildings ${flat}`);
  assert.ok(med >= 4 && med <= 15, `median height ${med} m (typical Tyrolean house 6–10 m)`);
  assert.ok(tall < 20, `${tall} buildings > 120 m (Innsbruck tallest ~ 80 m)`);
});

test('forest.js: bitmask size matches ORTHO, plausible forest share', { skip: !hasData('forest') && 'no data/forest.js' }, () => {
  loadData('forest');
  const F = globalThis.FOREST, bits = Buffer.from(F.data, 'base64');
  assert.equal(F.w, 5376); assert.equal(F.h, 4608);   // = data/ortho.js / data/img/ortho.jpg (768 px per z12 tile)
  assert.ok(bits.length >= Math.ceil(F.w * F.h / 8), `mask bytes ${bits.length} ≥ ${Math.ceil(F.w * F.h / 8)}`);
  let ones = 0; for (const b of bits) { let v = b; while (v) { ones += v & 1; v >>= 1; } }
  const share = ones / (F.w * F.h);
  console.log(`  forest share ${(share * 100).toFixed(1)} %`);
  assert.ok(share > 0.15 && share < 0.7, `forest share ${(share * 100).toFixed(1)} % (Tyrol ~40 %)`);
});
