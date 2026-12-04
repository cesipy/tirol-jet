"""Extra realism data: hi-res orthophoto chunks (z15), OSM buildings, forest mask.
Run after build_map.py. Writes data/hires_*.js, data/buildings.js, data/forest.js
Buildings: © OpenStreetMap contributors (ODbL)."""
import base64, io, json, math, os, struct, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

HERE = os.path.dirname(__file__)
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mapframe import X0, Y0, NX, NY, WEST, EAST, NORTH, SOUTH, WM, DM, ll2w, tile2lon, tile2lat, merc   # extent + world frame
HIRES = [(x, y) for y in (1435, 1436) for x in (2176, 2177, 2178, 2179)]   # z12 tiles to refine (the Inn valley core)
Z = 15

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
    os.makedirs(os.path.join(OUT, "img"), exist_ok=True)   # the game loads these plain JPEGs (index.html), the .js for tools/tests
    open(os.path.join(OUT, "img", f"hires_{cx}_{cy}.jpg"), "wb").write(b.getvalue())
    print("hires", cx, cy, len(b.getvalue()) // 1024, "KB")
json.dump([{"cx": cx - X0, "cy": cy - Y0, "src": f"data/img/hires_{cx}_{cy}.jpg"} for (cx, cy) in HIRES],
          open(os.path.join(OUT, "img", "hires.json"), "w"))

# The rest (legacy buildings.js without heights + colour-threshold forest from data/ortho.js) is superseded by osm_region.py /
# encode_buildings.py / encode_forest(_region).py and would overwrite their output: only with TJ_LEGACY=1.
if not os.environ.get("TJ_LEGACY"): raise SystemExit(0)

# ---------- buildings (OSM via Overpass)
s, n = SOUTH, NORTH          # the whole map (until 2026-12: only tiles x 2176-2179, y 1435-1436)
w, e = WEST, EAST
osm = os.path.join(CACHE, "buildings.json")
MIRRORS = ["https://overpass-api.de/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
           "https://overpass.kumi.systems/api/interpreter"]
if not os.path.exists(osm):
    # one request per z12 tile (~6.6 km square), each cached in .cache/bld/ so an interrupted run resumes
    import time
    allel = {}
    os.makedirs(os.path.join(CACHE, "bld"), exist_ok=True)
    for ty in range(Y0, Y0 + NY):
        for tx in range(X0, X0 + NX):
            part_p = os.path.join(CACHE, "bld", f"{tx}_{ty}.json")
            if not os.path.exists(part_p):
                q = f'[out:json][timeout:300];way["building"]({tile2lat(ty + 1)},{tile2lon(tx)},{tile2lat(ty)},{tile2lon(tx + 1)});out tags geom;'
                for attempt in range(40):      # (Overpass is often at capacity: exponential backoff)
                    url = MIRRORS[attempt % len(MIRRORS)]
                    try:
                        req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                                     headers={"User-Agent": "tirol-jet-game/1.0"})
                        with urllib.request.urlopen(req, timeout=400) as r: data = json.load(r)
                        if "remark" in data and "error" in data["remark"].lower(): raise RuntimeError(data["remark"])
                        json.dump(data["elements"], open(part_p, "w"))
                        print("tile", tx, ty, len(data["elements"]), "via", url, flush=True); break
                    except Exception as ex:
                        print("retry", tx, ty, url, ex, flush=True); time.sleep(min(240, 5 * 1.6 ** attempt))
                else: raise SystemExit("overpass failed")
            for el in json.load(open(part_p)): allel[el["id"]] = el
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
