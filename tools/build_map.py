"""Downloads real elevation + orthophoto for the Absam / Gnadenwald / Innsbruck area
and bakes them into data/terrain.js and data/ortho.js (so the game runs by double-click).

Elevation: AWS Terrain Tiles (Terrarium, open data, Mapzen/AWS)
Orthophoto: basemap.at (CC BY 4.0, basemap.at); outside Austria: DOP40 Bayerische Vermessungsverwaltung (CC BY 4.0)
Extent + world frame: tools/mapframe.py
"""
import base64, io, math, os, struct, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageChops

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe   # shared extent + world frame (tools/mapframe.py)

Z_ELEV = 12
X0, X1 = mapframe.X0, mapframe.X0 + mapframe.NX - 1   # inclusive, z12
Y0, Y1 = mapframe.Y0, mapframe.Y0 + mapframe.NY - 1   # inclusive, z12
Z_ORTHO = 14
ORTHO_PX = 768        # base photo pixels per z12 tile (~8.7 m/px; 5 x 4 map: 4096 px = 819/tile)
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(os.path.dirname(__file__), "..", "data")
CACHE = os.path.join(os.path.dirname(__file__), ".cache")
os.makedirs(CACHE, exist_ok=True)

def fetch(url, name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p):
        req = urllib.request.Request(url, headers={"User-Agent": "absam-flight-game/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
        with open(p, "wb") as f:
            f.write(data)
    return Image.open(p)

def tile2lon(x, z): return x / 2**z * 360 - 180
def tile2lat(y, z):
    n = math.pi - 2 * math.pi * y / 2**z
    return math.degrees(math.atan(math.sinh(n)))

# ---- elevation ----
nx, ny = X1 - X0 + 1, Y1 - Y0 + 1
W, H = nx * 256, ny * 256
elev = Image.new("RGB", (W, H))
jobs = [(x, y) for y in range(Y0, Y1 + 1) for x in range(X0, X1 + 1)]
def get_e(xy):
    x, y = xy
    return xy, fetch(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z_ELEV}/{x}/{y}.png", f"e{Z_ELEV}_{x}_{y}.png").convert("RGB")
with ThreadPoolExecutor(4) as ex:
    for (x, y), im in ex.map(get_e, jobs):
        elev.paste(im, ((x - X0) * 256, (y - Y0) * 256))
px = elev.load()
buf = bytearray()
mn, mxv = 1e9, -1e9
for j in range(H):
    for i in range(W):
        r, g, b = px[i, j]
        h = r * 256 + g + b / 256 - 32768
        mn, mxv = min(mn, h), max(mxv, h)
        buf += struct.pack("<H", max(0, min(65535, int(round(h * 4)))))
bounds = dict(west=tile2lon(X0, Z_ELEV), east=tile2lon(X1 + 1, Z_ELEV),
              north=tile2lat(Y0, Z_ELEV), south=tile2lat(Y1 + 1, Z_ELEV))
print("bounds", bounds, "elev", mn, mxv)
with open(os.path.join(OUT, "terrain.js"), "w") as f:
    f.write("window.TERRAIN={w:%d,h:%d,scale:4,tx0:%d,ty0:%d,west:%r,east:%r,north:%r,south:%r,data:'%s'};\n" % (
        W, H, X0, Y0, bounds["west"], bounds["east"], bounds["north"], bounds["south"],
        base64.b64encode(bytes(buf)).decode()))

# ---- orthophoto ----
f = 2 ** (Z_ORTHO - Z_ELEV)
ox0, oy0 = X0 * f, Y0 * f
onx, ony = nx * f, ny * f
ortho = Image.new("RGB", (onx * 256, ony * 256))
ojobs = [(x, y) for y in range(oy0, oy0 + ony) for x in range(ox0, ox0 + onx)]
def get_o(xy):
    x, y = xy
    try:
        return xy, fetch(f"https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{Z_ORTHO}/{y}/{x}.jpeg", f"o{Z_ORTHO}_{x}_{y}.jpg").convert("RGB")
    except Exception as e:
        print("miss", xy, e); return xy, None
# basemap.at covers Austria only: outside (Bavaria, NW corner: Mittenwald / northern Karwendel) its tiles are white.
# Those pixels are filled from the Bavarian open-data orthophoto DOP40 (WMS, CC BY 4.0, Bayerische Vermessungsverwaltung,
# www.geodaten.bayern.de), colour-matched to basemap.at by a per-channel gain measured on the border tiles.
DOP_WMS = ("https://geoservices.bayern.de/od/wms/dop/v1/dop40?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c"
           "&STYLES=&SRS=EPSG:3857&WIDTH=512&HEIGHT=512&FORMAT=image/jpeg&BBOX=")
def merc_m(t, z): return t / 2**z * 2 * math.pi * 6378137 - math.pi * 6378137
def white_mask(im):   # 255 where basemap.at has no data (white), grown by 1 px (JPEG ringing at the border)
    from PIL import ImageFilter
    r, g, b = im.split()
    m = Image.eval(Image.merge("RGB", (r, g, b)).convert("L"), lambda v: 0)
    px, mp = im.load(), m.load()
    for j in range(im.height):
        for i in range(im.width):
            p = px[i, j]
            if p[0] >= 250 and p[1] >= 250 and p[2] >= 250: mp[i, j] = 255
    return m.filter(ImageFilter.MaxFilter(3))
tiles = {}
with ThreadPoolExecutor(12) as ex:
    for (x, y), im in ex.map(get_o, ojobs):
        if im: tiles[(x, y)] = im
fill = {}
for (x, y), im in tiles.items():
    if sum(1 for p in im.getdata() if p[0] == 255 and p[1] == 255 and p[2] == 255) < 100: continue   # snow / roofs: no gap
    wm = white_mask(im)
    bb = f"{merc_m(x, Z_ORTHO)},{-merc_m(y + 1, Z_ORTHO)},{merc_m(x + 1, Z_ORTHO)},{-merc_m(y, Z_ORTHO)}"
    try: dop = fetch(DOP_WMS + bb, f"dop14_{x}_{y}.jpg").convert("RGB").resize((256, 256), Image.LANCZOS)
    except Exception as e: print("dop miss", x, y, e); continue
    fill[(x, y)] = (wm, dop)
if fill:   # colour match: mean of basemap vs DOP over the valid basemap pixels of the partial tiles
    sa, sb, n = [0.0] * 3, [0.0] * 3, 0
    for (x, y), (wm, dop) in fill.items():
        a, d, mm = tiles[(x, y)].load(), dop.load(), wm.load()
        for j in range(0, 256, 2):
            for i in range(0, 256, 2):
                if mm[i, j] == 0:
                    p, q = a[i, j], d[i, j]
                    if 30 < q[0] + q[1] + q[2] and min(q) < 240 and min(p) < 240:
                        for c in range(3): sa[c] += p[c]; sb[c] += q[c]
                        n += 1
    gain = [max(0.6, min(1.4, sa[c] / sb[c])) if n > 1000 else 1.0 for c in range(3)]
    print("DOP fill", len(fill), "tiles, gain", [round(g, 3) for g in gain], "from", n, "px")
    lut = sum(([min(255, int(v * gain[c] + 0.5)) for v in range(256)] for c in range(3)), [])
    for (x, y), (wm, dop) in fill.items():
        dw = Image.eval(dop.convert("L"), lambda v: 0 if v >= 250 else 255)   # DOP is white outside Bavaria
        tiles[(x, y)] = Image.composite(dop.point(lut), tiles[(x, y)], ImageChops.multiply(wm, dw))
for (x, y), im in tiles.items():
    ortho.paste(im, ((x - ox0) * 256, (y - oy0) * 256))
ortho = ortho.resize((nx * ORTHO_PX, ny * ORTHO_PX), Image.LANCZOS)
b = io.BytesIO(); ortho.save(b, "JPEG", quality=85)
with open(os.path.join(OUT, "ortho.js"), "w") as fo:   # (tools + unit tests read this; the game loads data/img/ortho.jpg)
    fo.write("window.ORTHO='data:image/jpeg;base64,%s';\n" % base64.b64encode(b.getvalue()).decode())
os.makedirs(os.path.join(OUT, "img"), exist_ok=True)
open(os.path.join(OUT, "img", "ortho.jpg"), "wb").write(b.getvalue())
print("ortho", ortho.size, len(b.getvalue()) // 1024, "KB")
