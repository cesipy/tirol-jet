"""Real tree heights from the Land Tirol laser scans: surface model minus terrain model (both 5 m, CC BY 4.0, Land Tirol - data.tirol.gv.at).

  uv run --with numpy --with rasterio tools/encode_trees.py [--dry]

data/treeheight.bin (gzip): "TJTH", u32 version, w, h (= half of the forest mask: ~17 m cells), then w x h x u8: tree top height in
metres, + 128 where it was measured. A cell holds the 85th percentile of the forest pixels in it
(the dominant trees). Cells without laser data (Bavaria) get a height by altitude; cells without forest repeat a neighbour (2 cells far)
or are 0. Readers: src/canopy.js (surface), src/trees.worker.js (each tree).
data/forest.bin: forest pixels where the laser finds bare ground (< 1 m, dwarf pine stays) are cleared. The untouched mask is kept in
tools/.cache/forest_base.bin: delete it after forest.bin was built anew, then run this again.
Sources: tools/.cache/dgm5/DGM_Tirol_5m_epsg31254.zip, tools/.cache/dom5/DOM_Tirol_5m_epsg31254.zip.
"""
import glob, gzip, os, re, shutil, struct, sys, zipfile
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import Affine
from rasterio.vrt import WarpedVRT

HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, "..", "data"); CACHE = os.path.join(HERE, ".cache")
BARE, TOP = 1.0, 48                     # metres: below = no tree; above = cable, mast, pylon
DRY = "--dry" in sys.argv
g = lambda f, k: int(re.search(r'\b%s:(\d+)' % k, open(os.path.join(DATA, f)).read()).group(1))
FW, FH, tx0, ty0 = g("forest.js", "w"), g("forest.js", "h"), g("terrain.js", "tx0"), g("terrain.js", "ty0")
base = os.path.join(CACHE, "forest_base.bin")
if not os.path.exists(base): shutil.copy(os.path.join(DATA, "forest.bin"), base)
mask = np.unpackbits(np.fromfile(base, np.uint8), bitorder="little").reshape(FH, FW).astype(bool)


def tif(d):
    z = os.path.abspath(glob.glob(os.path.join(CACHE, d, "*.zip"))[0])
    return "/vsizip/%s/%s" % (z, [n for n in zipfile.ZipFile(z).namelist() if n.endswith(".tif")][0])


R = 20037508.342789244; P = 2 * R / 4096 / 1536        # 1536 samples per z12 tile: 2 x 2 per forest pixel, 4 x 4 per output cell
W, H = FW // 2, FH // 2
def rows(ty):                                          # one row of z12 tiles -> heights above ground, NaN = no data
    out = []
    for d in ("dom5", "dgm5"):                         # (nearest: both models have the same 5 m raster, so a pair is one spot)
        with rasterio.open(tif(d)) as src, WarpedVRT(src, src_crs="EPSG:31254", crs="EPSG:3857", transform=Affine(P, 0, -R + tx0 * 1536 * P, 0, -P, R - ty * 1536 * P),
                                                     width=FW * 2, height=1536, resampling=Resampling.nearest, nodata=-9999) as v:
            a = v.read(1).astype(np.float32); a[(a < 300) | (a > 4200) | ~np.isfinite(a)] = np.nan; out.append(a)
    return out[0] - out[1]


hgt = np.zeros((H, W), np.float32); have = np.zeros((H, W), bool); clear = np.zeros_like(mask); val = []
nty = FH // 768
with ThreadPoolExecutor(4) as ex:
    for n, d in enumerate(ex.map(rows, range(ty0, ty0 + nty))):
        s = slice(n * 768, n * 768 + 768); m = mask[s]
        if np.isnan(d).all(): continue
        f = d.reshape(768, 2, FW, 2).transpose(0, 2, 1, 3).reshape(768, FW, 4)          # per forest pixel
        ok = ~np.isnan(f).any(2); clear[s] = m & ok & (f.max(2) < BARE)
        v = np.where((m & ok & ~clear[s])[..., None] & (f < TOP), f, np.nan)
        c = v.reshape(384, 2, W, 2, 4).transpose(0, 2, 1, 3, 4).reshape(384, W, 16)
        got = ~np.isnan(c).all(2); q = np.zeros((384, W), np.float32); q[got] = np.nanpercentile(c[got], 85, axis=1)
        t = slice(n * 384, n * 384 + 384); hgt[t] = q; have[t] = got
        print("row", ty0 + n, "laser %.0f %%" % (100 * ok.mean()), "forest px", m.sum(), "bare", clear[s].sum(), flush=True)
v = hgt[have]; print("cells", have.sum(), "height p5 25 50 75 95 max", np.percentile(v, [5, 25, 50, 75, 95, 100]).round(1))
T = np.fromfile(os.path.join(DATA, "terrain.bin"), "<u2").reshape(g("terrain.js", "h"), -1) / 4.0
alt = T[(np.arange(H) * T.shape[0] / H).astype(int)][:, (np.arange(W) * T.shape[1] / W).astype(int)]
for a in range(500, 2300, 200):
    k = have & (alt >= a) & (alt < a + 200)
    if k.any(): print("  %4d m: %7d cells, height p10 50 90" % (a, k.sum()), np.percentile(hgt[k], [10, 50, 90]).round(1))
forest = mask & ~clear; cell = forest.reshape(H, 2, W, 2).any((1, 3))
print("cleared %.1f %% of the forest with laser data" % (100 * clear.sum() / max(1, mask[np.repeat(np.repeat(have, 2, 0), 2, 1)].sum() + clear.sum())))
miss = cell & ~have; hgt[miss] = 21 * (1 - 0.55 * np.clip((alt[miss] - 1450) / 450, 0, 1))
o = np.where(cell, np.clip(np.round(hgt), 1, TOP) + 128 * have, 0).astype(np.uint8)
for _ in range(2):                                     # neighbours of the forest repeat its height (texture filtering at the edges)
    p = np.pad(o, 1); nb = np.max([p[1:-1, :-2], p[1:-1, 2:], p[:-2, 1:-1], p[2:, 1:-1]], 0); o = np.where(o == 0, nb, o)
z = gzip.compress(b"TJTH" + struct.pack("<3I", 1, W, H) + o.tobytes(), 9, mtime=0)
print("treeheight.bin %.1f MB" % (len(z) / 1e6))
if not DRY:
    open(os.path.join(DATA, "treeheight.bin"), "wb").write(z)
    np.packbits(forest, bitorder="little").tofile(os.path.join(DATA, "forest.bin"))
    p = os.path.join(DATA, "forest.js"); s = open(p).read()
    if "heights:" not in s: open(p, "w").write(s.replace("bin:'data/forest.bin'", "bin:'data/forest.bin',heights:'data/treeheight.bin'"))
