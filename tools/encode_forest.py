"""Forest mask classifier (replaces the simple colour threshold of build_extras.py).
Writes data/forest.js  ->  window.FOREST = {w, h, data}: 1-bit mask (LSB-first, row-major), same extent/size as ORTHO,
1 = tree pixel. Pixel (i, j) -> world x = (i+0.5)/w*WM - WM/2, z = (j+0.5)/h*DM - DM/2.

Inputs: data/img/t/ (core rows of the base photo, ~8.7 m/px) and data/terrain.bin (elevation, for the tree line and slope).
Since 2026-12b this only classifies the core (Tyrol) rows -> tools/.cache/forest_core.js; run encode_forest_region.py after it.
Classifier (sRGB 0..255; the photo is slightly hazy/bluish, forest canopy is only a few counts greener than rock):
  * colour: dark-ish (lum 14..108), green above red, not clearly bluer than green (shaded rock is blue-grey),
    deep shadow allowed to be a bit bluish if still greener than red
  * texture: canopy is rough at 8 m/px (local mean abs deviation of luminance), meadows / water / asphalt are smooth
  * terrain: no trees above ~1950 m (tree line Karwendel / Tuxer Alpen) or on slopes > 47 deg
  * cleanup: 5x5 majority smoothing
Also writes tools/.cache/forest_preview.png (mask) and tools/.cache/forest_overlay.png (mask tinted over the photo).
Usage: python3 tools/encode_forest.py
"""
import base64, io, math, os
from PIL import Image, ImageChops, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
TREELINE, MAX_SLOPE = 1950.0, 47.0

import sys as _s; _s.path.insert(0, HERE)
import mapframe as _M
# the core (Tyrol) rows of the base photo (data/img/t/), 768 px per tile; output -> tools/.cache/forest_core.js, the input
# (TJ_OLD_FOREST) of tools/encode_forest_region.py, which writes the whole-map data/forest.bin
im = _M.load_photo(768, rows=range(_M.CORE_Y0, _M.Y0 + _M.NY))
MW, MH = im.size

# ---- terrain: elevation + slope on the height grid, upsampled to the photo size
tj = open(os.path.join(OUT, "terrain.js")).read()
def field(name):
    k = tj.index(name + ":") + len(name) + 1
    e = min(x for x in (tj.find(",", k), tj.find("}", k)) if x > 0)
    return tj[k:e].strip().strip("'\"")
TW, TH, TS = int(field("w")), int(field("h")), float(field("scale"))
north, south, west, east = (float(field(n)) for n in ("north", "south", "west", "east"))
# core rows only (terrain.bin covers the whole Innsbruck -> Munich map)
r0 = (_M.CORE_Y0 - _M.Y0) * 256
raw = open(os.path.join(OUT, "terrain.bin"), "rb").read()[2 * r0 * TW:]
TH -= r0
hts = [(raw[2 * k] | raw[2 * k + 1] << 8) / TS for k in range(TW * TH)]
import sys
sys.path.insert(0, HERE)
from mapframe import KX
cell = (east - west) * KX / TW   # grid spacing (m), fixed world scale (tools/mapframe.py)
slope = [0.0] * (TW * TH)
for j in range(TH):
    for i in range(TW):
        dx = hts[j * TW + min(i + 1, TW - 1)] - hts[j * TW + max(i - 1, 0)]
        dz = hts[min(j + 1, TH - 1) * TW + i] - hts[max(j - 1, 0) * TW + i]
        slope[j * TW + i] = math.degrees(math.atan(math.hypot(dx, dz) / (2 * cell)))
def fimg(vals):
    f = Image.new("F", (TW, TH)); f.putdata(vals); return f.resize((MW, MH), Image.BILINEAR)
elev = fimg(hts).tobytes(); slp = fimg(slope).tobytes()   # float32 native-endian
import array
elev = array.array("f", elev); slp = array.array("f", slp)

# ---- texture: mean absolute deviation of luminance in a 5x5 window
lumI = im.convert("L")
dev = ImageChops.difference(lumI, lumI.filter(ImageFilter.BoxBlur(2))).filter(ImageFilter.BoxBlur(2)).tobytes()

px = im.tobytes()
m0 = bytearray(MW * MH)
for k in range(MW * MH):
    if elev[k] > TREELINE or slp[k] > MAX_SLOPE: continue
    r, g, b = px[3 * k], px[3 * k + 1], px[3 * k + 2]
    lum = (r + g + b) / 3
    if lum < 8 or lum > 108: continue
    gr, gb = g - r, g - b
    if lum < 58: ok = gr >= 2 and gb >= -7          # shade: bluish ambient light
    else: ok = gr >= 4 and gb >= -1 and (g < 135)
    if not ok: continue
    if dev[k] < 3 and lum > 40: continue             # smooth -> meadow / water / road
    m0[k] = 255
mask = Image.frombytes("L", (MW, MH), bytes(m0))
# majority smoothing: fills canopy gaps, removes isolated speckles (hedges stay if >~ 2 px wide)
mask = mask.filter(ImageFilter.BoxBlur(2)).point(lambda v: 255 if v >= 118 else 0)
mb = mask.tobytes()
bits = bytearray((MW * MH + 7) // 8)
cnt = 0
for k in range(MW * MH):
    if mb[k]: bits[k >> 3] |= 1 << (k & 7); cnt += 1
mask.resize((1024, 1024 * MH // MW)).save(os.path.join(CACHE, "forest_preview.png"))
tint = Image.new("RGB", (MW, MH), (255, 40, 200))
Image.composite(Image.blend(im, tint, 0.45), im, mask).save(os.path.join(CACHE, "forest_overlay.png"))
open(os.path.join(CACHE, "forest_core.js"), "w").write("window.FOREST={w:%d,h:%d,data:'%s'};\n" % (MW, MH, base64.b64encode(bytes(bits)).decode()))
print("forest mask", MW, MH, "tree pixels %.1f%%" % (100 * cnt / (MW * MH)))
