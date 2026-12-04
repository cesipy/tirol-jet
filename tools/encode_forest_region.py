"""Whole-map forest mask (Innsbruck -> Munich) -> data/forest.bin + data/forest.js.

  data/forest.bin  1-bit mask, LSB-first, row-major, w x h = 768 px per z12 tile (same grid as the base photos data/img/t/)
                   pixel (i, j) -> world x = X0 + (i + 0.5) / w * WM, z = Z0 + (j + 0.5) / h * DM   (world.X0 / Z0)
  data/forest.js   window.FOREST = {w, h, bin: 'data/forest.bin'}   (the game fetches the .bin: world.loadForest())

Core rows (y >= mapframe.CORE_Y0, Tyrol): the photo classifier mask of tools/encode_forest.py, unchanged (TJ_OLD_FOREST =
the previous data/forest.js of the 7 x 6 core map). Bavarian rows: OSM landuse=forest / natural=wood polygons
(tools/.cache/forest_osm.json, tools/osm_region.py) rasterised, minus tree line (1950 m) and slopes > 47 deg.
Forest data: (c) OpenStreetMap contributors (ODbL).  Needs numpy + Pillow.
"""
import base64, json, os, re, sys
import numpy as np
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mapframe as M

OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
PX = 768
W, H = M.NX * PX, M.NY * PX
TREELINE, MAX_SLOPE = 1950.0, 47.0
mask = np.zeros((H, W), np.uint8)

# ---- core rows: previous classifier mask
old_p = os.environ.get("TJ_OLD_FOREST")
cj = (M.CORE_Y0 - M.Y0) * PX
if old_p:
    s = open(old_p).read()
    ow, oh = int(re.search(r"w:(\d+)", s).group(1)), int(re.search(r"h:(\d+)", s).group(1))
    bits = np.frombuffer(base64.b64decode(re.search(r"data:'([^']+)'", s).group(1)), np.uint8)
    old = np.unpackbits(bits, bitorder="little")[:ow * oh].reshape(oh, ow)
    assert ow == W and oh == H - cj, (ow, oh)
    mask[cj:] = old

# ---- Bavarian rows: OSM polygons
img = Image.new("L", (W, cj), 0)
dr = ImageDraw.Draw(img)
def px(lat, lon):
    x, z = M.ll2w(lat, lon)
    return ((x - M.MX0) / M.WM * W, (z - M.MZ0) / M.DM * H)
polys = json.load(open(os.path.join(CACHE, "forest_osm.json")))
for rings in polys:
    outer = [px(a, b) for a, b in rings[0]]
    if len(outer) < 3 or min(p[1] for p in outer) > cj: continue
    dr.polygon(outer, fill=255)
for rings in polys:
    for h in rings[1:]:
        hp = [px(a, b) for a, b in h]
        if len(hp) >= 3: dr.polygon(hp, fill=0)
osm = np.asarray(img) > 0
# terrain limits (tree line, steep rock) from the height grid, upsampled
TW, TH = M.NX * 256, M.NY * 256
hts = np.fromfile(os.path.join(OUT, "terrain.bin"), "<u2").reshape(TH, TW).astype(np.float32) / 4
cell = M.WM / TW
gz, gx = np.gradient(hts, cell)
slope = np.degrees(np.arctan(np.hypot(gx, gz)))
ok = (hts <= TREELINE) & (slope <= MAX_SLOPE)
okI = np.asarray(Image.fromarray(ok.astype(np.uint8) * 255).resize((W, H), Image.NEAREST))[:cj] > 0
mask[:cj] = (osm & okI).astype(np.uint8)
print("forest share: core %.3f, bavarian rows %.3f" % (mask[cj:].mean(), mask[:cj].mean()))

packed = np.packbits(mask.reshape(-1), bitorder="little")
open(os.path.join(OUT, "forest.bin"), "wb").write(packed.tobytes())
open(os.path.join(OUT, "forest.js"), "w").write("window.FOREST={w:%d,h:%d,bin:'data/forest.bin'};\n" % (W, H))
Image.fromarray(mask[::12, ::12] * 255).save(os.path.join(CACHE, "forest_preview.png"))
print("forest.bin", W, H, len(packed) // 1024, "KB")
