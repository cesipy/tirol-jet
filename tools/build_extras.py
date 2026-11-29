"""Extra realism data: hi-res orthophoto chunks (z15), OSM buildings, forest mask.
Run after build_map.py. Writes data/hires_*.js, data/buildings.js, data/forest.js
Buildings: © OpenStreetMap contributors (ODbL)."""
import base64, io, json, math, os, struct, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

HERE = os.path.dirname(__file__)
OUT = os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
X0, Y0, NX, NY = 2176, 1434, 5, 4               # whole map, z12 tiles (same as build_map.py)
HIRES = [(x, y) for y in (1435, 1436) for x in (2176, 2177, 2178, 2179)]   # z12 tiles to refine
Z = 15

def tile2lon(x, z): return x / 2**z * 360 - 180
def tile2lat(y, z): return math.degrees(math.atan(math.sinh(math.pi - 2 * math.pi * y / 2**z)))
WEST, EAST = tile2lon(X0, 12), tile2lon(X0 + NX, 12)
NORTH, SOUTH = tile2lat(Y0, 12), tile2lat(Y0 + NY, 12)
merc = lambda lat: math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
WM = (EAST - WEST) * 111320 * math.cos(math.radians((NORTH + SOUTH) / 2))
DM = WM * NY / NX
def ll2w(lat, lon):
    u = (lon - WEST) / (EAST - WEST)
    v = (merc(NORTH) - merc(lat)) / (merc(NORTH) - merc(SOUTH))
    return (u - 0.5) * WM, (v - 0.5) * DM

def fetch(url, name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p):
        req = urllib.request.Request(url, headers={"User-Agent": "absam-flight-game/1.0"})
        with urllib.request.urlopen(req, timeout=60) as r: data = r.read()
        open(p, "wb").write(data)
    return p

# ---------- hi-res orthophoto chunks
def ortho(xy):
    x, y = xy
    try:
        return xy, Image.open(fetch(f"https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{Z}/{y}/{x}.jpeg", f"o{Z}_{x}_{y}.jpg")).convert("RGB")
    except Exception as e:
        print("miss", xy, e); return xy, None
for (cx, cy) in HIRES:
    out = os.path.join(OUT, f"hires_{cx}_{cy}.js")
    if os.path.exists(out): continue
    im = Image.new("RGB", (2048, 2048))
    jobs = [(cx * 8 + i, cy * 8 + j) for j in range(8) for i in range(8)]
    with ThreadPoolExecutor(6) as ex:
        for (x, y), t in ex.map(ortho, jobs):
            if t: im.paste(t, ((x - cx * 8) * 256, (y - cy * 8) * 256))
    b = io.BytesIO(); im.save(b, "JPEG", quality=82)
    open(out, "w").write("(window.HIRES=window.HIRES||[]).push({cx:%d,cy:%d,img:'data:image/jpeg;base64,%s'});\n"
                         % (cx - X0, cy - Y0, base64.b64encode(b.getvalue()).decode()))
    print("hires", cx, cy, len(b.getvalue()) // 1024, "KB")

# ---------- buildings (OSM via Overpass)
s, n = tile2lat(1437, 12), tile2lat(1435, 12)
w, e = tile2lon(2176, 12), tile2lon(2180, 12)
osm = os.path.join(CACHE, "buildings.json")
MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
           "https://overpass.kumi.systems/api/interpreter"]
if not os.path.exists(osm):
    import time
    allel = {}
    for k in range(4):                       # 4 strips west->east to keep requests small
        ww, ee = w + (e - w) * k / 4, w + (e - w) * (k + 1) / 4
        q = f'[out:json][timeout:300];way["building"]({s},{ww},{n},{ee});out tags geom;'
        for attempt in range(6):
            url = MIRRORS[attempt % len(MIRRORS)]
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                             headers={"User-Agent": "absam-flight-game/1.0"})
                with urllib.request.urlopen(req, timeout=400) as r: part = json.load(r)["elements"]
                for el in part: allel[el["id"]] = el
                print("strip", k, len(part), "via", url); break
            except Exception as ex:
                print("retry", k, url, ex); time.sleep(10)
        else: raise SystemExit("overpass failed")
    json.dump({"elements": list(allel.values())}, open(osm, "w"))
els = json.load(open(osm))["elements"]
TYPES = {"house": 0, "detached": 0, "residential": 0, "semidetached_house": 0, "farm": 3, "barn": 3, "farm_auxiliary": 3,
         "apartments": 1, "commercial": 2, "retail": 2, "office": 2, "industrial": 2, "warehouse": 2, "church": 4, "chapel": 4,
         "garage": 5, "garages": 5, "shed": 5, "hut": 5, "roof": 5, "school": 1, "university": 1, "hospital": 1, "hotel": 1}
DEFH = {0: 8, 1: 16, 2: 10, 3: 8, 4: 16, 5: 3.5}
buf = bytearray(); count = 0
for el in els:
    g = el.get("geometry")
    if not g or len(g) < 4: continue
    t = el.get("tags", {})
    typ = TYPES.get(t.get("building"), 0)
    h = None
    try: h = float(str(t.get("height", "")).replace("m", "").strip())
    except ValueError: pass
    if not h:
        try: h = float(t.get("building:levels")) * 3.1 + 2
        except (TypeError, ValueError): h = DEFH[typ]
    if typ == 4 and "tower" in str(t.get("building:part", "")): h = max(h, 30)
    pts = [ll2w(p["lat"], p["lon"]) for p in g][:-1]
    if len(pts) > 250: continue
    buf += struct.pack("<BBB", len(pts), max(2, min(255, int(round(h)))), typ)
    for x, z in pts: buf += struct.pack("<hh", int(round(x)), int(round(z)))
    count += 1
open(os.path.join(OUT, "buildings.js"), "w").write("window.BUILDINGS={n:%d,data:'%s'};\n" % (count, base64.b64encode(bytes(buf)).decode()))
print("buildings", count, len(buf) // 1024, "KB")

# ---------- forest mask from the base orthophoto (8 m / px)
src = open(os.path.join(OUT, "ortho.js")).read().split(",", 1)[1].rstrip("';\n")
im = Image.open(io.BytesIO(base64.b64decode(src))).convert("RGB")
MW, MH = im.size
px = im.load()
bits = bytearray((MW * MH + 7) // 8)
mask = Image.new("L", (MW, MH))
mp = mask.load()
for j in range(MH):
    for i in range(MW):
        r, g, b = px[i, j]
        lum = (r + g + b) / 3
        if 18 < lum < 78 and g >= r - 2 and g >= b - 6 and (g - r) + (g - b) > -4:
            k = j * MW + i; bits[k >> 3] |= 1 << (k & 7); mp[i, j] = 255
mask.resize((1024, 819)).save(os.path.join(CACHE, "forest_preview.png"))
open(os.path.join(OUT, "forest.js"), "w").write("window.FOREST={w:%d,h:%d,data:'%s'};\n" % (MW, MH, base64.b64encode(bytes(bits)).decode()))
print("forest mask", MW, MH)
