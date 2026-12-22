// Ground mask worker (module worker, src/groundmask.js): building footprints (+ height-scaled dilation) -> mask -> nearest
// free texel offsets (R, G) + road edge / centre line fields (B, A) from data/roads.bin + (with H) the sky-view field of the
// ground in N / 8 extra rows (skyView) + (with HS / sh) the baked photo shadow field in the unused right half of those rows
// (bakedShadow; sun vectors from data/lean.json, photo source per place from data/img/bavaria.png). Message in:
//   { id, N, res, ox, oz, P (packed buildings, groundmask_core.js), H (occluder height per building, m) | null,
//     HS (shadow caster height per building, m) | null, sh: { leanUrl, bavUrl, map: {X0, Z0, X1, Z1}, city: [x, z, r] } | null,
//     roadsUrl }
//   -> out: { id, px (Uint8Array N × (N [+ N / 8]) × 4), ms, shMs, shSrc (DOP share of the shadow casters; -1 = no shadow field) }
import { rasterBuildings, nearestFree, decodeRoads, rasterRoads, skyView, sunField, shadowVectors, bakedShadow } from './groundmask_core.js';

let roads = null, roadsP = null;
function loadRoads(url) {
  roadsP ??= fetch(url).then(r => r.ok ? r.arrayBuffer() : null).then(b => (roads = b ? decodeRoads(b) : [])).catch(() => (roads = []));
  return roadsP;
}
// sun vectors of the baked photo shadows: data/lean.json (absent -> no shadow field) + photo source per place
let sunAt = null, sunP = null;
function loadSun(sh) {
  sunP ??= (async () => {
    let lean = null, bav = null;
    try { const r = await fetch(sh.leanUrl); if (r.ok) lean = await r.json(); } catch { lean = null; }
    if (!lean || !lean.k) return;
    try {
      const r = await fetch(sh.bavUrl);
      if (r.ok) {
        const b = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        const c = new OffscreenCanvas(b.width, b.height).getContext('2d'); c.drawImage(b, 0, 0);
        bav = { d: c.getImageData(0, 0, b.width, b.height).data, w: b.width, h: b.height }; b.close();
      }
    } catch { bav = null; }
    const { X0, Z0, X1, Z1 } = sh.map, [cx, cz, cr] = sh.city;
    // photo source as photostream.js picks it (bavaria.png > 127: the Bavarian DOP); without the mask: unknown (off)
    const srcAt = (x, z) => {
      if (!bav) return -1;
      const i = Math.floor((x - X0) / (X1 - X0) * bav.w), j = Math.floor((z - Z0) / (Z1 - Z0) * bav.h);
      if (i < 0 || j < 0 || i >= bav.w || j >= bav.h) return -1;
      return bav.d[4 * (j * bav.w + i)] > 127 ? 1 : 0;
    };
    sunAt = sunField(lean, srcAt, (x, z) => (x - cx) ** 2 + (z - cz) ** 2 < cr * cr);
  })();
  return sunP;
}
let maskBuf = null, rawBuf = null;
self.onmessage = async e => {
  const { id, N, res, ox, oz, P, H, HS, sh, roadsUrl } = e.data;
  try {
    const t0 = performance.now();
    if (roadsUrl) await loadRoads(roadsUrl);
    if (HS && sh) await loadSun(sh);
    if (!maskBuf || maskBuf.length !== N * N) maskBuf = new Uint8Array(N * N); else maskBuf.fill(0);
    const px = new Uint8Array(N * (H || HS ? N + N / 8 : N) * 4);
    rasterBuildings(maskBuf, N, P);
    nearestFree(maskBuf, N, px);
    if (roads && roads.length) rasterRoads(roads, N, ox, oz, res, px);
    else for (let k = 0; k < N * N; k++) { px[4 * k + 2] = 255; px[4 * k + 3] = 255; }
    if (H) skyView(P, H, N, res, px);
    let shSrc = -1, shMs = 0;
    if (HS && sunAt) {
      const t2 = performance.now(), S = shadowVectors(P, HS, ox, oz, res, sunAt);
      rawBuf ??= new Uint8Array(N * N);
      bakedShadow(P, S, N, px, maskBuf, rawBuf);
      shSrc = S.src; shMs = performance.now() - t2;
    }
    self.postMessage({ id, px, ms: performance.now() - t0, shMs, shSrc }, [px.buffer]);
  } catch (err) { self.postMessage({ id, err: String(err && err.stack || err) }); }
};
