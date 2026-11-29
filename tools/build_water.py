"""OSM water for the whole map -> data/water.js (window.WATER).
Water areas (natural=water incl. water=river/lake/pond, waterway=riverbank; multipolygon relations assembled from their
outer/inner member ways), river/stream centrelines (flow direction = way direction, OSM waterways point downstream) and
bridges (highway/railway bridge ways crossing a river area). Coordinates use the same world frame as build_extras.py
(ll2w: x east, z south, metres). Pure python (no numpy/shapely): rings are simplified (Douglas-Peucker, ~2 m) and the
JS side (src/water.js) triangulates them at load. Water: © OpenStreetMap contributors (ODbL).

Run: python3 tools/build_water.py     (Overpass result cached in tools/.cache/water.json; delete it to refresh)

Output layout (all base64, little endian):
  WATER.polys: per area   u8 kind (0 river, 1 lake/reservoir, 2 pond/basin, 3 stream/canal area), u8 nrings,
                          per ring u16 npts, npts x (i16 x, i16 z) world metres (ring 0 = outer CCW-agnostic, others holes)
  WATER.lines: per line   u8 kind (0 river, 1 stream, 2 canal/ditch), u8 width_m (0 = unknown), u16 npts,
                          npts x (i16 x, i16 z) in flow (downstream) order
  WATER.bridges: per deck u8 kind (0 road, 1 rail, 2 path), u8 width_m, u8 layer, u8 0, u16 npts, npts x (i16 x, i16 z)
"""
import base64, json, math, os, struct, time, urllib.parse, urllib.request

HERE = os.path.dirname(__file__)
OUT = os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
X0, Y0, NX, NY = 2176, 1434, 5, 4               # whole map, z12 tiles (same as build_map.py / build_extras.py)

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

MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
           "https://overpass.private.coffee/api/interpreter"]
BB = f"{SOUTH},{WEST},{NORTH},{EAST}"
QUERY = f"""[out:json][timeout:300];
(
  way["natural"="water"]({BB});
  way["waterway"="riverbank"]({BB});
  way["waterway"~"^(river|stream|canal)$"]({BB});
  way["bridge"]["bridge"!="no"]["highway"]({BB});
  way["bridge"]["bridge"!="no"]["railway"]({BB});
);
out tags geom;
(
  relation["natural"="water"]({BB});
  relation["waterway"="riverbank"]({BB});
);
out geom;"""

def overpass():
    p = os.path.join(CACHE, "water.json")
    if os.path.exists(p): return json.load(open(p))["elements"]
    delay = 5
    for attempt in range(9):
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                         headers={"User-Agent": "tirol-jet-game/1.0"})
            with urllib.request.urlopen(req, timeout=400) as r: data = json.load(r)
            els = data["elements"]
            if not els and "remark" in data: raise RuntimeError(data["remark"])
            os.makedirs(CACHE, exist_ok=True); json.dump({"elements": els}, open(p, "w"))
            print("overpass", len(els), "elements via", url)
            return els
        except Exception as ex:
            print("retry", attempt, url, ex); time.sleep(delay); delay = min(delay * 2, 60)
    raise SystemExit("overpass failed")

# ---------------------------------------------------------------- geometry helpers (world metres)
def area(r):
    return 0.5 * sum(r[i][0] * r[i - 1][1] - r[i - 1][0] * r[i][1] for i in range(len(r)))

def dp(pts, tol):
    """Douglas-Peucker on an open polyline (iterative)."""
    if len(pts) < 3: return pts[:]
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        a, b = st.pop()
        ax, az = pts[a]; bx, bz = pts[b]; dx, dz = bx - ax, bz - az; L2 = dx * dx + dz * dz
        best, bi = -1, -1
        for i in range(a + 1, b):
            px, pz = pts[i]
            if L2 == 0: d = math.hypot(px - ax, pz - az)
            else:
                t = max(0, min(1, ((px - ax) * dx + (pz - az) * dz) / L2))
                d = math.hypot(px - ax - t * dx, pz - az - t * dz)
            if d > best: best, bi = d, i
        if best > tol: keep[bi] = True; st += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]

def simplify_ring(r, tol):
    if len(r) < 4: return r
    # split at the point farthest from r[0] so DP sees two open chains
    far = max(range(len(r)), key=lambda i: (r[i][0] - r[0][0]) ** 2 + (r[i][1] - r[0][1]) ** 2)
    a = dp(r[:far + 1], tol); b = dp(r[far:] + [r[0]], tol)
    out = a[:-1] + b[:-1]
    return out

def quant(pts):
    """round to whole metres, drop consecutive duplicates, clamp to int16"""
    out = []
    for x, z in pts:
        q = (max(-32767, min(32767, int(round(x)))), max(-32767, min(32767, int(round(z)))))
        if not out or out[-1] != q: out.append(q)
    if len(out) > 1 and out[0] == out[-1]: out.pop()
    return out

def join_ways(ways):
    """join member ways (lists of (lat,lon)) into closed rings by matching end points"""
    segs = [w[:] for w in ways if len(w) >= 2]
    rings = []
    while segs:
        cur = segs.pop()
        changed = True
        while cur[0] != cur[-1] and changed:
            changed = False
            for i, s in enumerate(segs):
                if s[0] == cur[-1]: cur += s[1:]
                elif s[-1] == cur[-1]: cur += s[::-1][1:]
                elif s[-1] == cur[0]: cur = s + cur[1:]
                elif s[0] == cur[0]: cur = s[::-1] + cur[1:]
                else: continue
                segs.pop(i); changed = True; break
        if cur[0] == cur[-1] and len(cur) >= 4: rings.append(cur[:-1])
        elif len(cur) >= 3: rings.append(cur)   # unclosed (cut by the bbox): close it straight
    return rings

def pip(pt, ring):
    x, z = pt; c = False; n = len(ring)
    for i in range(n):
        x1, z1 = ring[i]; x2, z2 = ring[i - 1]
        if (z1 > z) != (z2 > z) and x < (x2 - x1) * (z - z1) / (z2 - z1) + x1: c = not c
    return c

def seg_hits_ring(a, b, ring):
    def cr(p, q, r): return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    for i in range(len(ring)):
        c, d = ring[i - 1], ring[i]
        if (cr(a, b, c) > 0) != (cr(a, b, d) > 0) and (cr(c, d, a) > 0) != (cr(c, d, b) > 0): return True
    return False

# ---------------------------------------------------------------- main
els = overpass()
ll = lambda g: [(p["lat"], p["lon"]) for p in g if p]

def kind_of(t):
    w, n, ww = t.get("water", ""), t.get("natural", ""), t.get("waterway", "")
    if ww == "riverbank" or w in ("river", "oxbow"): return 0
    if w in ("stream", "canal", "ditch", "drain"): return 3
    if w in ("pond", "basin", "reflecting_pool", "wastewater", "fishpond") or t.get("leisure") == "swimming_pool": return 2
    return 1

areas = []      # (kind, [outer ring, holes...]) world coords
lines = []      # (kind, width, pts)
bridges_raw = []
for el in els:
    t = el.get("tags", {})
    is_area = t.get("natural") == "water" or t.get("waterway") == "riverbank"
    if el["type"] == "way" and is_area:
        g = ll(el.get("geometry", []))
        if len(g) >= 4: areas.append((kind_of(t), [[ll2w(*p) for p in (g[:-1] if g[0] == g[-1] else g)]]))
    elif el["type"] == "relation" and is_area:
        outer = [ll(m.get("geometry", [])) for m in el.get("members", []) if m.get("type") == "way" and m.get("role", "outer") in ("outer", "")]
        inner = [ll(m.get("geometry", [])) for m in el.get("members", []) if m.get("type") == "way" and m.get("role") == "inner"]
        orings = [[ll2w(*p) for p in r] for r in join_ways(outer)]
        irings = [[ll2w(*p) for p in r] for r in join_ways(inner)]
        for o in orings:
            holes = [h for h in irings if pip(h[0], o)]
            areas.append((kind_of(t), [o] + holes))
    elif el["type"] == "way" and t.get("waterway") in ("river", "stream", "canal"):
        g = ll(el.get("geometry", []))
        if len(g) < 2: continue
        k = {"river": 0, "stream": 1, "canal": 2}[t["waterway"]]
        try: wd = float(str(t.get("width", "0")).replace("m", "").replace(",", ".").split(";")[0])
        except ValueError: wd = 0
        lines.append((k, wd, [ll2w(*p) for p in g]))
    elif el["type"] == "way" and t.get("bridge") and t.get("bridge") != "no" and ("highway" in t or "railway" in t):
        g = ll(el.get("geometry", []))
        if len(g) >= 2: bridges_raw.append((t, [ll2w(*p) for p in g]))

# clip to the map rectangle (drop areas entirely outside, keep partial ones - the GPU clips nothing, so cut the ring by
# the rectangle with Sutherland-Hodgman: fine for the outer rings of river polygons crossing the map edge)
HX, HZ = WM / 2, DM / 2
def clip_rect(r):
    def clip(pts, inside, inter):
        out = []
        for i in range(len(pts)):
            p, q = pts[i - 1], pts[i]
            if inside(q):
                if not inside(p): out.append(inter(p, q))
                out.append(q)
            elif inside(p): out.append(inter(p, q))
        return out
    def ix(xc):
        return lambda p, q: (xc, p[1] + (q[1] - p[1]) * (xc - p[0]) / (q[0] - p[0]))
    def iz(zc):
        return lambda p, q: (p[0] + (q[0] - p[0]) * (zc - p[1]) / (q[1] - p[1]), zc)
    r = clip(r, lambda p: p[0] >= -HX, ix(-HX))
    if r: r = clip(r, lambda p: p[0] <= HX, ix(HX))
    if r: r = clip(r, lambda p: p[1] >= -HZ, iz(-HZ))
    if r: r = clip(r, lambda p: p[1] <= HZ, iz(HZ))
    return r

polys = []
seen = set()
for kind, rings in areas:
    o = rings[0]
    if all(abs(x) > HX for x, _ in o) or all(abs(z) > HZ for _, z in o):
        xs, zs = [p[0] for p in o], [p[1] for p in o]
        if max(xs) < -HX or min(xs) > HX or max(zs) < -HZ or min(zs) > HZ: continue
    out = []
    for i, r in enumerate(rings):
        if any(abs(x) > HX or abs(z) > HZ for x, z in r): r = clip_rect(r)
        r = quant(simplify_ring(r, 2.0)) if len(r) >= 3 else []
        if len(r) < 3 or len(r) > 65535 or abs(area(r)) < (4 if i else 60):   # skip tiny ponds (< 60 m²) and slivers
            if i == 0: break
            continue
        out.append(r)
    if not out: continue
    key = tuple(out[0][:4])
    if key in seen: continue
    seen.add(key)
    polys.append((kind, out))

# centrelines: only rivers and canals (mountain streams are 1-3 m wide: invisible on the 26 m terrain); join consecutive
# ways (end of one == start of the next, OSM waterways point downstream) into long chains, simplify, clip to the map
lines = [l for l in lines if l[0] != 1]
chains = []
while lines:
    k, wd, pts = lines.pop()
    grown = True
    while grown:
        grown = False
        for i, (k2, wd2, p2) in enumerate(lines):
            if k2 != k: continue
            if p2[0] == pts[-1]: pts = pts + p2[1:]
            elif p2[-1] == pts[0]: pts = p2 + pts[1:]
            else: continue
            wd = max(wd, wd2); lines.pop(i); grown = True; break
    chains.append((k, wd, pts))
LINES = []
for k, wd, pts in chains:
    pts = [p for p in pts if abs(p[0]) < HX + 200 and abs(p[1]) < HZ + 200]
    if len(pts) < 2: continue
    pts = quant(dp(pts, 2.0))
    if len(pts) >= 2: LINES.append((k, wd, pts))

# bridges: keep the ones that cross a river area (kind 0) or a river centreline
river_rings = [r[0] for k, r in polys if k == 0]
rbox = [(min(p[0] for p in r), max(p[0] for p in r), min(p[1] for p in r), max(p[1] for p in r)) for r in river_rings]
BR = []
for t, pts in bridges_raw:
    pts = quant(pts)
    if len(pts) < 2: continue
    x0, x1 = min(p[0] for p in pts), max(p[0] for p in pts); z0, z1 = min(p[1] for p in pts), max(p[1] for p in pts)
    hit = False
    for r, (a0, a1, b0, b1) in zip(river_rings, rbox):
        if x1 < a0 or x0 > a1 or z1 < b0 or z0 > b1: continue
        if any(seg_hits_ring(pts[i], pts[i + 1], r) for i in range(len(pts) - 1)): hit = True; break
    if not hit: continue
    rail = "railway" in t
    hw = t.get("highway", "")
    kind = 1 if rail else (2 if hw in ("footway", "cycleway", "path", "pedestrian", "steps", "track", "bridleway") else 0)
    try: wd = float(str(t.get("width", "")).replace("m", "").replace(",", ".").split(";")[0])
    except ValueError:
        wd = 0
    if not wd:
        wd = {"motorway": 15, "trunk": 13, "primary": 13, "secondary": 11, "tertiary": 9, "residential": 8, "service": 6,
              "unclassified": 7}.get(hw, 9 if rail else 4)
        if rail and t.get("tracks"): wd = 5 + 4.5 * (int(t["tracks"]) - 1) if t["tracks"].isdigit() else 9
    try: layer = int(t.get("layer", "1"))
    except ValueError: layer = 1
    BR.append((kind, int(min(60, max(2, round(wd)))), max(0, min(9, layer)), pts))

# ---------------------------------------------------------------- encode
def pack_pts(pts): return b"".join(struct.pack("<hh", x, z) for x, z in pts)
bp = bytearray()
for k, rings in polys:
    rings = rings[:255]
    bp += struct.pack("<BB", k, len(rings))
    for r in rings: bp += struct.pack("<H", len(r)) + pack_pts(r)
bl = bytearray()
for k, wd, pts in LINES:
    for s in range(0, len(pts) - 1, 65000):
        ch = pts[s:s + 65001]
        bl += struct.pack("<BBH", k, int(min(255, round(wd))), len(ch)) + pack_pts(ch)
bb = bytearray()
for k, wd, layer, pts in BR: bb += struct.pack("<BBBBH", k, wd, layer, 0, len(pts)) + pack_pts(pts)
b64 = lambda b: base64.b64encode(bytes(b)).decode()
nv = sum(len(r) for _, rs in polys for r in rs)
open(os.path.join(OUT, "water.js"), "w").write(
    "// OSM water areas, river centrelines, bridges (tools/build_water.py). © OpenStreetMap contributors (ODbL)\n"
    "window.WATER={v:1,np:%d,nl:%d,nb:%d,polys:'%s',lines:'%s',bridges:'%s'};\n"
    % (len(polys), len(LINES), len(BR), b64(bp), b64(bl), b64(bb)))
kinds = [sum(1 for k, _ in polys if k == i) for i in range(4)]
print(f"areas {len(polys)} (river {kinds[0]}, lake {kinds[1]}, pond {kinds[2]}, stream {kinds[3]}), {nv} vertices; "
      f"lines {len(LINES)}; bridges {len(BR)}; {(len(bp) + len(bl) + len(bb)) * 4 // 3 // 1024} KB")
river_area = sum(abs(area(r[0])) - sum(abs(area(h)) for h in r[1:]) for k, r in polys if k == 0)
print(f"river area {river_area / 1e6:.2f} km²")
