"""Measured building heights from Land Tirol airborne laser scanning (CC BY 4.0, Land Tirol – data.tirol.gv.at).

Downloads DOM (surface) and DGM (terrain) at ~2 m for every ~300 m tile that contains an OSM building,
then computes per building (OSM way id):
    h      roof top above ground (95th percentile of DOM-DGM inside the footprint)
    eave   approx. eave height (35th percentile)
    ground terrain elevation (median DGM) in metres
    ridge  0..1, (h-eave)/h — high = pitched roof, ~0 = flat roof
Output: tools/.cache/laser_heights.json   (then re-run tools/encode_buildings.py)

Tiles are cached gzip-compressed in tools/.cache/laser/ so the script can be resumed.
"""
import gzip, io, json, math, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, ".cache")
TILES = os.path.join(CACHE, "laser")
os.makedirs(TILES, exist_ok=True)
WCS = ("https://gis.tirol.gv.at/arcgis/services/Service_Public/terrain/MapServer/WCSServer"
       "?service=WCS&version=1.0.0&request=GetCoverage&CRS=EPSG:4326&RESPONSE_CRS=EPSG:4326&FORMAT=GeoTIFF")
COV = {"dom": "8", "dgm": "7"}   # Oberflaechenmodell_50cm_M28, Gelaendemodell_50cm_M28 (numbers since 2026: the names give 404)
TW, TH = 0.004, 0.003          # tile size in degrees (~300 x 330 m)
PW, PH = 150, 167              # pixels per tile (~2 m)

els = json.load(open(os.path.join(CACHE, "buildings.json")))["elements"]
els = [e for e in els if e.get("geometry") and len(e["geometry"]) >= 4]
tiles = set()
for e in els:
    for p in e["geometry"]:
        tiles.add((math.floor(p["lon"] / TW), math.floor(p["lat"] / TH)))
tiles = sorted(tiles)

def path(t, kind): return os.path.join(TILES, f"{t[0]}_{t[1]}_{kind}.tif.gz")

def download(job):
    t, kind = job
    p = path(t, kind)
    if os.path.exists(p): return 0
    bbox = f"{t[0]*TW:.6f},{t[1]*TH:.6f},{(t[0]+1)*TW:.6f},{(t[1]+1)*TH:.6f}"
    url = f"{WCS}&COVERAGE={COV[kind]}&BBOX={bbox}&WIDTH={PW}&HEIGHT={PH}"
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers={"Accept-Encoding": "gzip", "User-Agent": "absam-flight-game/1.0"})
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
                if r.headers.get("Content-Encoding") != "gzip": data = gzip.compress(data)
            if len(data) < 1000: raise ValueError("tiny response")
            open(p + ".part", "wb").write(data); os.replace(p + ".part", p)
            return len(data)
        except Exception as ex:
            time.sleep(3 + attempt * 5)
    print("FAILED", t, kind); return 0

jobs = [(t, k) for t in tiles for k in ("dom", "dgm")]
todo = [j for j in jobs if not os.path.exists(path(*j))]
print(f"{len(tiles)} tiles, {len(todo)} files to download (~{len(todo)*76//1024} MB)", flush=True)
t0, got = time.time(), 0
with ThreadPoolExecutor(16) as ex:
    for n, b in enumerate(ex.map(download, todo), 1):
        got += b
        if n % 50 == 0 or n == len(todo):
            el = time.time() - t0
            print(f"  {n}/{len(todo)}  {got/1e6:.0f} MB  {got/1e6/max(el,1)*8:.1f} Mbit/s  eta {el/n*(len(todo)-n)/60:.1f} min", flush=True)

# ---- per-building statistics
cache = {}
def tile_data(t):
    if t not in cache:
        if len(cache) > 400: cache.clear()
        try:
            dom = list(Image.open(io.BytesIO(gzip.decompress(open(path(t, "dom"), "rb").read()))).getdata())
            dgm = list(Image.open(io.BytesIO(gzip.decompress(open(path(t, "dgm"), "rb").read()))).getdata())
            cache[t] = (dom, dgm)
        except Exception:
            cache[t] = None
    return cache[t]

def sample(lon, lat):
    t = (math.floor(lon / TW), math.floor(lat / TH))
    d = tile_data(t)
    if not d: return None
    i = int((lon - t[0] * TW) / TW * PW); j = int(((t[1] + 1) * TH - lat) / TH * PH)
    if not (0 <= i < PW and 0 <= j < PH): return None
    k = j * PW + i
    return d[0][k], d[1][k]

def inside(x, y, poly):
    c = False
    for k in range(len(poly)):
        x1, y1 = poly[k]; x2, y2 = poly[k - 1]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1: c = not c
    return c

def pct(v, q): return v[min(len(v) - 1, int(q * (len(v) - 1) + 0.5))]

out = {}
els.sort(key=lambda e: (math.floor(e["geometry"][0]["lon"] / TW), math.floor(e["geometry"][0]["lat"] / TH)))
dx, dy = TW / PW, TH / PH
for n, e in enumerate(els):
    poly = [(p["lon"], p["lat"]) for p in e["geometry"]]
    lo0, lo1 = min(p[0] for p in poly), max(p[0] for p in poly)
    la0, la1 = min(p[1] for p in poly), max(p[1] for p in poly)
    diffs, grounds = [], []
    lat = la0 + dy / 2
    while lat < la1:
        lon = lo0 + dx / 2
        while lon < lo1:
            if inside(lon, lat, poly):
                s = sample(lon, lat)
                if s and -5 < s[0] - s[1] < 200 and s[1] > 100: diffs.append(s[0] - s[1]); grounds.append(s[1])
            lon += dx
        lat += dy
    if len(diffs) < 3:   # tiny footprint: sample the centroid neighbourhood
        cx, cy = sum(p[0] for p in poly) / len(poly), sum(p[1] for p in poly) / len(poly)
        for ox in (-dx, 0, dx):
            for oy in (-dy, 0, dy):
                s = sample(cx + ox, cy + oy)
                if s and -5 < s[0] - s[1] < 200 and s[1] > 100: diffs.append(s[0] - s[1]); grounds.append(s[1])
    if not diffs: continue
    diffs.sort(); grounds.sort()
    h = max(0.0, pct(diffs, 0.95)); eave = max(0.0, pct(diffs, 0.35))
    out[str(e["id"])] = {"h": round(h, 1), "eave": round(min(eave, h), 1), "ground": round(pct(grounds, 0.5), 1),
                         "ridge": round((h - eave) / h, 2) if h > 1 else 0}
    if n % 5000 == 0: print(f"  buildings {n}/{len(els)}", flush=True)

json.dump(out, open(os.path.join(CACHE, "laser_heights.json"), "w"))
hs = sorted(v["h"] for v in out.values())
print(f"measured {len(out)}/{len(els)} buildings; median height {pct(hs,0.5)} m, 99th pct {pct(hs,0.99)} m")
