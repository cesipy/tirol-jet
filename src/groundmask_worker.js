// Ground mask worker (module worker, src/groundmask.js): building footprints (+ height-scaled dilation) -> mask -> nearest
// free texel offsets (R, G) + road edge / centre line fields (B, A) from data/roads.bin + (with H) the sky-view field of the
// ground in N / 8 extra rows (skyView). Message in:
//   { id, N, res, ox, oz, P (packed buildings, groundmask_core.js), H (occluder height per building, m) | null, roadsUrl }
//   -> out: { id, px (Uint8Array N × (N [+ N / 8]) × 4), ms }
import { rasterBuildings, nearestFree, decodeRoads, rasterRoads, skyView } from './groundmask_core.js';

let roads = null, roadsP = null;
function loadRoads(url) {
  roadsP ??= fetch(url).then(r => r.ok ? r.arrayBuffer() : null).then(b => (roads = b ? decodeRoads(b) : [])).catch(() => (roads = []));
  return roadsP;
}
let maskBuf = null;
self.onmessage = async e => {
  const { id, N, res, ox, oz, P, H, roadsUrl } = e.data;
  try {
    const t0 = performance.now();
    if (roadsUrl) await loadRoads(roadsUrl);
    if (!maskBuf || maskBuf.length !== N * N) maskBuf = new Uint8Array(N * N); else maskBuf.fill(0);
    const px = new Uint8Array(N * (H ? N + N / 8 : N) * 4);
    rasterBuildings(maskBuf, N, P);
    nearestFree(maskBuf, N, px);
    if (roads && roads.length) rasterRoads(roads, N, ox, oz, res, px);
    else for (let k = 0; k < N * N; k++) { px[4 * k + 2] = 255; px[4 * k + 3] = 255; }
    if (H) skyView(P, H, N, res, px);
    self.postMessage({ id, px, ms: performance.now() - t0 }, [px.buffer]);
  } catch (err) { self.postMessage({ id, err: String(err && err.stack || err) }); }
};
