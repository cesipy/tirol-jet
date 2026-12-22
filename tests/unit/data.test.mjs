// Integrity of the generated data files (tools/build_map.py, tools/build_extras.py, tools/fetch_laser.py).
import { loadData, hasData, ROOT } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeBuildings } from '../lib/decode.mjs';

loadData('terrain');
const T = globalThis.TERRAIN;
// fixed world scale (tools/mapframe.py, src/world.js FRAME): m per degree of longitude at the original map's mid latitude
const KX = 111320 * Math.cos(47.279094606701776 * Math.PI / 180), WM = (T.east - T.west) * KX, DM = WM / T.w * T.h;

test('terrain.js + terrain.bin: size, bounds, height range (Innsbruck -> Munich)', () => {
  assert.equal(T.w, 1792); assert.equal(T.h, 4864); assert.equal(T.tx0, 2175); assert.equal(T.ty0, 1420); assert.equal(T.coreTy0, 1433);
  const bin = T.data ? Buffer.from(T.data, 'base64') : Buffer.from(T.buf);
  assert.equal(bin.length, T.w * T.h * 2, 'uint16 per sample');
  let mn = 1e9, mx = -1e9, zeros = 0, spikes = 0;
  const h = new Float32Array(T.w * T.h);
  for (let k = 0; k < T.w * T.h; k++) { h[k] = bin.readUInt16LE(2 * k) / T.scale; mn = Math.min(mn, h[k]); mx = Math.max(mx, h[k]); if (h[k] === 0) zeros++; }
  // spikes: a sample > 150 m above/below all 4 neighbours (DEM artefacts)
  for (let j = 1; j < T.h - 1; j++) for (let i = 1; i < T.w - 1; i++) {
    const k = j * T.w + i, n = [h[k - 1], h[k + 1], h[k - T.w], h[k + T.w]];
    if (n.every(v => h[k] - v > 150) || n.every(v => v - h[k] > 150)) spikes++;
  }
  assert.ok(mn > 450 && mn < 620, `min height ${mn} (Isar near Munich ~480, Inn valley ~560)`);
  assert.ok(mx > 2600 && mx < 3300, `max height ${mx} (Karwendel/Tuxer Alps ≤ ~3000)`);
  assert.equal(zeros, 0, 'no zero-height holes');
  assert.equal(spikes, 0, 'no single-sample spikes');
});

test('base photos: overview + one 768² JPEG per z12 tile, Bavaria mask, DOP colour field', () => {
  const jpeg = f => { const b = readFileSync(new URL(f, ROOT)); assert.ok(b[0] === 0xff && b[1] === 0xd8, `${f} is a JPEG`); return b; };
  const sof = b => { for (let i = 2; i < b.length - 9; i++) if (b[i] === 0xff && (b[i + 1] === 0xc0 || b[i + 1] === 0xc2)) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; return null; };
  assert.deepEqual(sof(jpeg('data/img/overview.jpg')), [T.w, T.h], 'overview = 256 px per tile');
  let n = 0;
  for (let ty = T.ty0; ty < T.ty0 + T.h / 256; ty++) for (let tx = T.tx0; tx < T.tx0 + T.w / 256; tx++) {
    const b = jpeg(`data/img/t/${tx}_${ty}.jpg`); assert.deepEqual(sof(b), [768, 768], `tile ${tx}_${ty}`); n++;
  }
  assert.equal(n, 133);
  for (const f of ['data/img/bavaria.png', 'data/img/dopfix.png']) assert.ok(existsSync(new URL(f, ROOT)), f);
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

test('forest.js + forest.bin: bitmask size = 768 px per tile, plausible forest share', { skip: !hasData('forest') && 'no data/forest.js' }, () => {
  loadData('forest');
  const F = globalThis.FOREST, bits = F.data ? Buffer.from(F.data, 'base64') : Buffer.from(F.buf);
  assert.equal(F.w, 5376); assert.equal(F.h, 14592);   // = the per-tile base photos data/img/t (768 px per z12 tile)
  assert.ok(bits.length >= Math.ceil(F.w * F.h / 8), `mask bytes ${bits.length} ≥ ${Math.ceil(F.w * F.h / 8)}`);
  let ones = 0; for (const b of bits) { let v = b; while (v) { ones += v & 1; v >>= 1; } }
  const share = ones / (F.w * F.h);
  console.log(`  forest share ${(share * 100).toFixed(1)} %`);
  assert.ok(share > 0.15 && share < 0.7, `forest share ${(share * 100).toFixed(1)} % (Tyrol ~40 %)`);
});

test('Bavarian building tiles (data/bld): index matches the files, records decode, footprints inside their tile', () => {
  const idx = JSON.parse(readFileSync(new URL('data/bld/index.json', ROOT), 'utf8'));
  const keys = Object.keys(idx.tiles);
  assert.ok(keys.length >= 80, `${keys.length} tiles`);
  let total = 0;
  for (const k of keys) {
    const [tx, ty] = k.split('_').map(Number);
    assert.ok(ty >= T.ty0 && ty < T.coreTy0 && tx >= T.tx0 && tx < T.tx0 + T.w / 256, `tile ${k} in the Bavarian rows`);
    let b = readFileSync(new URL(`data/bld/${k}.bin`, ROOT));
    if (b[0] === 0x1f && b[1] === 0x8b) b = gunzipSync(b);   // (tiles are stored gzip-compressed)
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const magic = b.toString('latin1', 0, 4), v2 = magic === 'TJB2', v3 = magic === 'TJB3';
    assert.ok(v3 || v2 || magic === 'TJB1', `${k}: magic ${magic}`);
    const n = dv.getUint32(4, true); assert.equal(n, idx.tiles[k]);
    let o = 16, far = 0;
    if (v3) {   // varints + coordinate differences (tools/encode_buildings.py)
      const vu = () => { let v = 0, s = 0, c; do { c = b[o++]; v |= (c & 127) << s; s += 7; } while (c & 128); return v >>> 0; };
      const vs = () => { const v = vu(); return (v >>> 1) ^ -(v & 1); };
      for (let i = 0; i < n; i++) {
        const np = vu(); o++; const hd = vu(), h = hd / 10, eave = (hd - vs()) / 10, roof = b[o++], fl = b[o++]; vu(); const nh = vu();
        assert.ok(np >= 3 && h >= 2 && eave <= h + 0.05 && roof <= 6, `record ${i} of ${k}`);
        if (fl & 2) o += 3; if (fl & 4) o += 3;
        let px = 0, pz = 0;
        const ring = m => { for (let p = 0; p < m; p++) { px += vs(); pz += vs(); if (Math.abs(px / 4) > 3600 || Math.abs(pz / 4) > 3600) far++; } };
        ring(np);
        for (let r = 0; r < nh; r++) { const m = vu(); assert.ok(m >= 3, `${k} record ${i}: hole ring`); ring(m); }
        if (fl & 128) {
          const g = (vs() + 50000) / 100, nv = vu();
          assert.ok(g > 300 && g < 3000, `${k} record ${i}: LoD2 ground ${g} m a.s.l.`);
          if (nv) {
            let py = 0;
            for (let v = 0; v < nv; v++) { vs(); vs(); py += vs(); assert.ok(py / 100 <= h + 0.15 && py >= 0, `${k} record ${i}: roof vertex above the top`); }
            const np2 = vu(); assert.ok(np2 >= 1, `${k} record ${i}: roof polygons`); let pi = 0;
            for (let p = 0; p < np2; p++) { const nr = vu(); for (let r = 0; r < nr; r++) { const kk = vu(); assert.ok(kk >= 3);
              for (let j = 0; j < kk; j++) { pi += vs(); assert.ok(pi >= 0 && pi < nv, `${k} record ${i}: index`); }
              o += (kk + 3) >> 2; } }
          }
        }
      }
    } else {
    const ring = np => { for (let p = 0; p < np; p++, o += 4) if (Math.abs(dv.getInt16(o, true) / 4) > 3600 || Math.abs(dv.getInt16(o + 2, true) / 4) > 3600) far++; };
    for (let i = 0; i < n; i++) {
      let np, h, eave, roof, fl, nh = 0;
      if (v2) { np = dv.getUint16(o, true); h = dv.getUint16(o + 3, true) / 10; eave = dv.getUint16(o + 5, true) / 10; roof = dv.getUint8(o + 7); fl = dv.getUint8(o + 8); nh = dv.getUint8(o + 10); o += 11; }
      else { np = dv.getUint8(o); h = dv.getUint16(o + 2, true) / 10; eave = dv.getUint16(o + 4, true) / 10; roof = dv.getUint8(o + 6); fl = dv.getUint8(o + 7); o += 10; }
      assert.ok(np >= 3 && h >= 2 && eave <= h + 0.05 && roof <= 6, `record ${i} of ${k}`);
      if (fl & 2) o += 3; if (fl & 4) o += 3;
      ring(np);
      for (let r = 0; r < nh; r++) { const m = dv.getUint16(o, true); o += 2; assert.ok(m >= 3, `${k} record ${i}: hole ring`); ring(m); }
      if (fl & 128) {   // LoD2: ground a.s.l., roof surfaces: vertices + polygons (indices in range) + wall codes
        const g = dv.getInt32(o, true) / 100, nv = dv.getUint16(o + 4, true), wide = nv > 256; o += 6;
        assert.ok(g > 300 && g < 3000, `${k} record ${i}: LoD2 ground ${g} m a.s.l.`);
        if (nv) {
          for (let v = 0; v < nv; v++, o += 6) assert.ok(dv.getUint16(o + 4, true) / 100 <= h + 0.15, `${k} record ${i}: roof vertex above the top`);
          const np2 = dv.getUint16(o, true); o += 2; assert.ok(np2 >= 1, `${k} record ${i}: roof polygons`);
          for (let p = 0; p < np2; p++) { const nr = dv.getUint8(o++); for (let r = 0; r < nr; r++) { const kk = dv.getUint8(o++); assert.ok(kk >= 3);
            for (let j = 0; j < kk; j++) { const ix = wide ? dv.getUint16(o, true) : dv.getUint8(o); o += wide ? 2 : 1; assert.ok(ix < nv, `${k} record ${i}: index`); }
            o += (kk + 3) >> 2; } }
        }
      }
    }
    }
    assert.equal(o, b.length, `${k}: no trailing bytes`);
    assert.ok(far / n < 0.01, `${k}: footprints near their tile`);
    total += n;
  }
  console.log(`  Bavarian buildings: ${total} in ${keys.length} tiles`);
  assert.ok(total > 300000, 'Munich + Upper Bavaria: several 100 k buildings');
});

test('treeheight.bin: matches the forest mask, heights plausible and falling towards the tree line', async () => {
  const { readFileSync } = await import('node:fs'), { gunzipSync } = await import('node:zlib'), rd = f => readFileSync(new URL('../../data/' + f, import.meta.url));
  const b = gunzipSync(rd('treeheight.bin')), F = globalThis.FOREST || (loadData('forest'), globalThis.FOREST), w = F.w >> 1, h = F.h >> 1, bits = rd('forest.bin'), T = rd('terrain.bin');
  assert.equal(b.toString('latin1', 0, 4), 'TJTH'); assert.equal(b.readUInt32LE(8), w); assert.equal(b.readUInt32LE(12), h); assert.equal(b.length, 16 + w * h);
  let miss = 0, n = 0; const low = [], high = [];
  for (let y = 3; y < h; y += 5) for (let x = 1; x < w; x += 3) {
    const v = b[16 + y * w + x], k = 2 * y * F.w + 2 * x; if (!(bits[k >> 3] >> (k & 7) & 1)) continue;
    n++; if (!v) miss++;
    if (v > 128) { const alt = T.readUInt16LE(2 * (Math.floor((y + 0.5) / 1.5) * (F.w / 3) + Math.floor((x + 0.5) / 1.5))) / 4; if (alt < 1300) low.push(v - 128); else if (alt > 1800) high.push(v - 128); }
  }
  const med = a => a.sort((p, q) => p - q)[a.length >> 1];
  assert.equal(miss, 0, `${miss} of ${n} forest pixels without a height`);
  assert.ok(med(low) > 14 && med(low) < 26, `valley ${med(low)} m`); assert.ok(med(high) < med(low) - 5, `tree line ${med(high)} m`);
});
