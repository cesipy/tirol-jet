"""Fine mountain relief from the Land Tirol terrain model (5 m, airborne laser scanning, CC BY 4.0, Land Tirol - data.tirol.gv.at).

  uv run --with numpy --with rasterio tools/encode_relief.py

The game's height grid (data/terrain.bin, ~26 m) rounds ridges and summits off by 5-8 m rms. This script
  1. picks the BLOCKS of 32 x 32 cells where the grid is clearly wrong (steep ground; valleys, runway and river are not touched:
     everything placed there is fitted to the old grid),
  2. moves the grid's own samples inside those blocks onto the laser terrain (data/terrain.bin is rewritten),
  3. stores the rest as residuals at 4 x the grid resolution (~6.6 m): data/relief.bin.
Towards blocks without relief everything fades back to the old grid within 4 cells, so there are no steps.

data/relief.bin (gzip): "TJRL", u32 version, bw, bh (blocks), n (blocks with relief), sub (4), B (32), scale (4 per metre), then
  n x u16 block index (bj * bw + bi) | 0x8000 for blocks stored at half resolution (gentle ground: every 2nd sample),
  n x 2 x u8 error of the block when drawn at stride 1 / at half cells (0.25 m units, 98.5 %),
  low bytes, then high bytes, of the zigzag prediction errors (pack()) of the residuals
  height - triangle interpolation of the grid, (B * sub + 1)^2 or (B * sub / 2 + 1)^2 per block, row-major. Decoder: src/relief.js.
data/terrain.z = data/terrain.bin (17 MB) with the same packing, for the browser (6 MB); terrain.bin stays the file for tools and tests.

Source: tools/.cache/dgm5/DGM_Tirol_5m_epsg31254.zip (https://www.data.gv.at/katalog/dataset/0454f5f3-1d8c-464e-847d-541901eb021a).
The untouched grid is kept in tools/.cache/terrain_base.bin, so the script can run again.
"""
import glob, gzip, math, os, re, shutil, struct, sys
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import Affine
from rasterio.vrt import WarpedVRT

HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, "..", "data"); CACHE = os.path.join(HERE, ".cache")
B, SUB, SCALE = 32, 4, 4
THR_OLD, THR_NEW, MIN_RELIEF, HALF = 3.0, 1.6, 160.0, 2.0      # metres: error of the grid (98.5 %) / what it cannot show even when it is right / height range of a block / below this error half resolution is enough
RUNWAY = (47.2602, 11.3444, 3000.0)   # no relief within this radius (m)

js = open(os.path.join(DATA, "terrain.js")).read()
g = lambda k: float(re.search(r'"?%s"?\s*:\s*(-?[\d.]+)' % k, js).group(1))
W, H, tx0, ty0 = int(g("w")), int(g("h")), int(g("tx0")), int(g("ty0"))
base_path = os.path.join(CACHE, "terrain_base.bin")
if not os.path.exists(base_path): shutil.copy(os.path.join(DATA, "terrain.bin"), base_path)
old = np.fromfile(base_path, "<u2", W * H).reshape(H, W).astype(np.float32) / SCALE

# ---- laser terrain on the 4 x grid. Fine sample n = grid coordinate n / 4 (grid sample i: centre of its Web Mercator pixel)
R = 20037508.342789244; CELL = 2 * R / 4096 / 256; F = CELL / SUB
x0, y0 = -R + tx0 * 256 * CELL + CELL / 2, R - ty0 * 256 * CELL - CELL / 2      # position of grid sample (0, 0)
src_path = sys.argv[1] if len(sys.argv) > 1 else None
if not src_path:
    tifs = glob.glob(os.path.join(CACHE, "dgm5", "**", "*.tif"), recursive=True)
    src_path = tifs[0] if tifs else None
if not src_path: sys.exit("unzip DGM_Tirol_5m_epsg31254.zip into tools/.cache/dgm5 first")
bw, bh = W // B, H // B
print("source", os.path.basename(src_path), "blocks", bw, bh)


def tri(b, jj, ii):
    """height of the drawn triangles of grid b at fine sample indices (same diagonal as src/world.js)"""
    j, i = np.minimum(jj // SUB, H - 2), np.minimum(ii // SUB, W - 2)
    a, c = (ii - i * SUB) / SUB, (jj - j * SUB) / SUB
    j, i = j[:, None], i[None, :]; a, c = a[None, :], c[:, None]
    h00, h10, h01, h11 = b[j, i], b[j, i + 1], b[j + 1, i], b[j + 1, i + 1]
    return np.where(a + c <= 1, h00 + (h10 - h00) * a + (h01 - h00) * c, h11 + (h01 - h11) * (1 - a) + (h10 - h11) * (1 - c)).astype(np.float32)


N = B * SUB
fine = {}                                                        # (bj, bi) -> (N+1)^2 laser heights
lat0, lon0, rad = RUNWAY
rwx, rwy = math.radians(lon0) * 6378137, math.log(math.tan(math.pi / 4 + math.radians(lat0) / 2)) * 6378137
rad /= math.cos(math.radians(lat0))
with rasterio.open(src_path) as src:
    print("crs", src.crs, "size", src.width, src.height, "res", src.res, "nodata", src.nodata)
    crs = src.crs or "EPSG:31254"
    with WarpedVRT(src, src_crs=crs, crs="EPSG:3857", transform=Affine(F, 0, x0 - F / 2, 0, -F, y0 + F / 2), width=W * SUB, height=H * SUB,
                   resampling=Resampling.bilinear, nodata=-9999) as vrt:
        for bj in range(bh - 1):
            rows = vrt.read(1, window=((bj * N, bj * N + N + 1), (0, W * SUB))).astype(np.float32)
            bad = ~np.isfinite(rows) | (rows < 300) | (rows > 4200)
            if bad.all(): continue
            for bi in range(1, bw - 1):
                s = slice(bi * N, bi * N + N + 1)
                if bad[:, s].any(): continue
                cx, cy = x0 + (bi + .5) * B * CELL, y0 - (bj + .5) * B * CELL
                if math.hypot(cx - rwx, cy - rwy) < rad: continue
                fine[bj, bi] = rows[:, s].copy()
print("blocks with laser data", len(fine))
q = lambda e: float(np.percentile(np.abs(e), 98.5))
grid = lambda bj, bi: (np.arange(bj * N, bj * N + N + 1), np.arange(bi * N, bi * N + N + 1))
use, hilly = np.zeros((bh, bw), bool), np.zeros((bh, bw), bool)
for (bj, bi), f in fine.items():
    jj, ii = grid(bj, bi); e = f - tri(old, jj, ii)
    # what a correct grid would still miss
    own = f[::SUB, ::SUB]; pad = np.zeros((B + 1, B + 1), np.float32) + own
    a = np.arange(N + 1); j, i = np.minimum(a // SUB, B - 1), np.minimum(a // SUB, B - 1); u = (a - i * SUB) / SUB
    lin = pad[j][:, i] * np.outer(1 - u, 1 - u) + pad[j][:, i + 1] * np.outer(1 - u, u) + pad[j + 1][:, i] * np.outer(u, 1 - u) + pad[j + 1][:, i + 1] * np.outer(u, u)
    steep = f.max() - f.min() > MIN_RELIEF; hilly[bj, bi] = steep
    use[bj, bi] = steep and q(e) > THR_OLD and q(f - lin) > THR_NEW
# close single holes, drop single blocks
nb = lambda m: sum(np.roll(np.roll(m, a, 0), b, 1).astype(int) for a in (-1, 0, 1) for b in (-1, 0, 1)) - m.astype(int)
for _ in range(2):
    n8 = nb(use)
    for bj, bi in fine: use[bj, bi] = (use[bj, bi] and n8[bj, bi] >= 2) or (hilly[bj, bi] and n8[bj, bi] >= 6)
print("relief blocks", use.sum(), "=", round(use.sum() * (B * 26.4) ** 2 / 1e6), "km2")

# ---- weight of the laser terrain at the grid samples: 0 on every border with a block without relief, 1 from 4 cells inside
free = np.ones((H, W), bool)
for bj in range(bh):
    for bi in range(bw):
        if not use[bj, bi]: free[bj * B:min(H, bj * B + B + 1), bi * B:min(W, bi * B + B + 1)] = False
free[0] = free[-1] = False; free[:, 0] = free[:, -1] = False
w, m = np.zeros((H, W), np.float32), free
for _ in range(4):
    w += m; e = m.copy()
    for a in (-1, 0, 1):
        for b in (-1, 0, 1): e &= np.roll(np.roll(m, a, 0), b, 1)
    m = e
w /= 4; w = w * w * (3 - 2 * w)
new = old.copy()
idx = [(bj, bi) for bj in range(bh) for bi in range(bw) if use[bj, bi]]
for bj, bi in idx:
    s = (slice(bj * B, bj * B + B + 1), slice(bi * B, bi * B + B + 1))
    new[s] = old[s] + w[s] * (fine[bj, bi][::SUB, ::SUB] - old[s])
new = np.round(new * SCALE) / SCALE

res = np.zeros((len(idx), N + 1, N + 1), np.int32); err = np.zeros((len(idx), 2), np.uint8); before, after = [], []
half = (np.arange(N + 1) // 2) * 2
for k, (bj, bi) in enumerate(idx):
    jj, ii = grid(bj, bi); f = fine[bj, bi]; o = tri(old, jj, ii); base = tri(new, jj, ii)
    t = o + tri(w, jj, ii) * (f - o)
    r = np.round((t - base) * SCALE).astype(np.int32); r[::SUB, ::SUB] = 0
    # borders shared by two blocks must be identical: they are (same formula, same samples), except towards blocks without relief: 0
    res[k] = r; d = base + r / SCALE
    a = np.arange(N + 1); i = np.minimum(a // 2, N // 2 - 1); u = (a - 2 * i) / 2; h = d[::2, ::2]
    lin = h[i][:, i] * np.outer(1 - u, 1 - u) + h[i][:, i + 1] * np.outer(1 - u, u) + h[i + 1][:, i] * np.outer(u, 1 - u) + h[i + 1][:, i + 1] * np.outer(u, u)
    err[k] = [min(255, round(q(r / SCALE) * 4)), min(255, round(q(d - lin) * 4))]
    before.append(np.mean((o - f) ** 2)); after.append(np.mean((d - f) ** 2))
print("rms against the laser terrain: before %.2f m, after %.2f m; largest residual %.0f m" % (math.sqrt(np.mean(before)), math.sqrt(np.mean(after)), abs(res).max() / SCALE))
for k, (bj, bi) in enumerate(idx):      # every border with a block without relief lies on the old grid
    for ok, edge in ((use[bj - 1, bi], res[k][0]), (use[bj + 1, bi], res[k][-1]), (use[bj, bi - 1], res[k][:, 0]), (use[bj, bi + 1], res[k][:, -1])):
        assert ok or abs(edge).max() <= 1, "step at the edge of the relief"
        if not ok: edge[:] = 0
is_half = err[:, 1] / 4 < HALF
hm = np.zeros((bh, bw), bool)
for k, (bj, bi) in enumerate(idx): hm[bj, bi] = is_half[k]
for k, (bj, bi) in enumerate(idx):      # a full block next to a half one: straight between every 2nd sample on the common border
    if is_half[k]: continue
    for ok, e in ((hm[bj - 1, bi], res[k][0]), (hm[bj + 1, bi], res[k][-1]), (hm[bj, bi - 1], res[k][:, 0]), (hm[bj, bi + 1], res[k][:, -1])):
        if ok: e[1::2] = np.round((e[:-1:2] + e[2::2]) / 2)


def pack(x):
    """zigzag of value - prediction: first row / column from the neighbour before, else (3 (left + up) - 2 upleft + 2) >> 2"""
    x = x.astype(np.int32); p = np.zeros_like(x); p[0, 1:] = x[0, :-1]; p[1:, 0] = x[:-1, 0]
    p[1:, 1:] = (3 * (x[1:, :-1] + x[:-1, 1:]) - 2 * x[:-1, :-1] + 2) >> 2
    e = x - p; return np.where(e >= 0, 2 * e, -2 * e - 1).astype(np.uint16).ravel()


def planes(z): return (z & 255).astype(np.uint8).tobytes() + (z >> 8).astype(np.uint8).tobytes()


z = np.concatenate([pack(res[k][::2, ::2] if is_half[k] else res[k]) for k in range(len(idx))])
raw = b"TJRL" + struct.pack("<7I", 1, bw, bh, len(idx), SUB, B, SCALE) + np.array([a * bw + b + (0x8000 if h else 0) for (a, b), h in zip(idx, is_half)], "<u2").tobytes() \
    + err.tobytes() + planes(z)
out = os.path.join(DATA, "relief.bin"); open(out, "wb").write(gzip.compress(raw, 9, mtime=0))
tz = os.path.join(DATA, "terrain.z"); open(tz, "wb").write(gzip.compress(planes(pack(np.round(new * SCALE))), 9, mtime=0))
(new * SCALE).round().astype("<u2").tofile(os.path.join(DATA, "terrain.bin"))
if ",z:" not in js: open(os.path.join(DATA, "terrain.js"), "w").write(re.sub(r"bin:'data/terrain.bin'[^}]*", "bin:'data/terrain.bin',z:'data/terrain.z',relief:'data/relief.bin'", js))
print("data/relief.bin", round(os.path.getsize(out) / 1e6, 1), "MB, terrain.z", round(os.path.getsize(tz) / 1e6, 1), "MB; half", is_half.sum(), "of", len(idx), "block errors (m) median", np.median(err, 0) / 4)
