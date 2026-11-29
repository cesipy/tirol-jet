"""Downloads real elevation + orthophoto for the Absam / Gnadenwald / Innsbruck area
and bakes them into data/terrain.js and data/ortho.js (so the game runs by double-click).

Elevation: AWS Terrain Tiles (Terrarium, open data, Mapzen/AWS)
Orthophoto: basemap.at (CC BY 4.0, basemap.at)
"""
import base64, io, math, os, struct, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

Z_ELEV = 12
X0, X1 = 2176, 2180   # inclusive, z12
Y0, Y1 = 1434, 1437   # inclusive, z12
Z_ORTHO = 14
OUT = os.path.join(os.path.dirname(__file__), "..", "data")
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
    f.write("window.TERRAIN={w:%d,h:%d,scale:4,west:%r,east:%r,north:%r,south:%r,data:'%s'};\n" % (
        W, H, bounds["west"], bounds["east"], bounds["north"], bounds["south"],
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
with ThreadPoolExecutor(6) as ex:
    for (x, y), im in ex.map(get_o, ojobs):
        if im: ortho.paste(im, ((x - ox0) * 256, (y - oy0) * 256))
ortho = ortho.resize((4096, 4096 * ortho.height // ortho.width), Image.LANCZOS)
b = io.BytesIO(); ortho.save(b, "JPEG", quality=85)
with open(os.path.join(OUT, "ortho.js"), "w") as fo:
    fo.write("window.ORTHO='data:image/jpeg;base64,%s';\n" % base64.b64encode(b.getvalue()).decode())
print("ortho", ortho.size, len(b.getvalue()) // 1024, "KB")
