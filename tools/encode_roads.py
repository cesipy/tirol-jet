"""OSM roads, railways and aerialways for the whole map -> data/roads.bin + data/roads.json (src/traffic.js, later X3).
Highways (motorway .. tertiary + links, unclassified/residential/living_street with a coarser simplification), railways
(rail, light_rail, tram, funicular, narrow_gauge; service tracks/sidings dropped), aerialways (cable_car, gondola,
chair_lift, mixed_lift). Ways of the same class are joined end-to-end into long chains (straightest continuation at
junctions; oneways only in their direction) so traffic can flow along them; per segment bridge/tunnel flag + layer.
World frame identical to build_water.py / build_extras.py (ll2w: x east, z south, metres). © OpenStreetMap contributors.

Run: python3 tools/encode_roads.py   (Overpass result cached in tools/.cache/roads.json; delete it to refresh)

roads.bin (little endian): "TJR2", u32 nchains, then per chain
    u8 class, u8 flags (1 oneway, 2 link road, 4 reversed oneway already applied = 0), u8 lanes (0 unknown), u8 maxspeed/5,
    u16 npts, u16 name index (0xffff none, into roads.json names), then npts x (i32 x, i32 z, u8 seg flags, i8 layer)
    (TJR1 = the same with i16 x, z: only for maps within +-32 km of the origin)
    seg flags of point i describe the segment i -> i+1: 1 bridge, 2 tunnel, 4 covered/embankment-free (unused).
classes: 0 motorway 1 trunk 2 primary 3 secondary 4 tertiary 5 unclassified 6 residential 7 living_street
         10 rail 11 light_rail 12 tram 13 funicular 14 narrow_gauge   20 cable_car 21 gondola 22 chair_lift 23 mixed_lift
"""
import json, math, os, struct, time, urllib.parse, urllib.request

HERE = os.path.dirname(__file__)
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mapframe import X0, Y0, NX, NY, WEST, EAST, NORTH, SOUTH, WM, DM, ll2w, tile2lon, tile2lat, merc   # extent + world frame (tools/mapframe.py)

MIRRORS = ["https://overpass-api.de/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
           "https://overpass.private.coffee/api/interpreter"]
BB = f"{SOUTH},{WEST},{NORTH},{EAST}"
HW = "motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street"
QUERY = f"""[out:json][timeout:300];
(
  way["highway"~"^({HW})$"]({BB});
  way["railway"~"^(rail|light_rail|tram|funicular|narrow_gauge)$"]({BB});
  way["aerialway"~"^(cable_car|gondola|chair_lift|mixed_lift)$"]({BB});
);
out tags geom;"""

def overpass():
    p = os.path.join(CACHE, "roads.json")
    if os.path.exists(p): return json.load(open(p))["elements"]
    delay = 5
    for attempt in range(40):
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
            print("retry", attempt, url, ex); time.sleep(delay); delay = min(delay * 2, 240)
    raise SystemExit("overpass failed")

ROAD = {"motorway": 0, "trunk": 1, "primary": 2, "secondary": 3, "tertiary": 4, "unclassified": 5, "residential": 6, "living_street": 7}
RAIL = {"rail": 10, "light_rail": 11, "tram": 12, "funicular": 13, "narrow_gauge": 14}
AIR = {"cable_car": 20, "gondola": 21, "chair_lift": 22, "mixed_lift": 23}
TOL = {0: 2.0, 1: 2.0, 2: 2.5, 3: 2.5, 4: 3.0, 5: 4.0, 6: 4.5, 7: 5.0}   # Douglas-Peucker tolerance (m) per road class

def dp(pts, tol, keepf=None):
    """Douglas-Peucker on an open polyline; keepf(i) forces a vertex (flag changes)."""
    if len(pts) < 3: return list(range(len(pts)))
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    if keepf:
        for i in range(len(pts)):
            if keepf(i): keep[i] = True
    idx = [i for i, k in enumerate(keep) if k]
    st = [(idx[k], idx[k + 1]) for k in range(len(idx) - 1)]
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
    return [i for i, k in enumerate(keep) if k]

def num(s, d=0):
    try: return float(str(s).split(";")[0].replace(",", ".").split()[0])
    except (ValueError, IndexError): return d

# ---------------------------------------------------------------- parse
els = overpass()
ways = []   # dict(cls, link, oneway, lanes, speed, name, pts[(lat,lon)], seg flags)
for el in els:
    if el["type"] != "way": continue
    t = el.get("tags", {}); g = [(p["lat"], p["lon"]) for p in el.get("geometry", []) if p]
    if len(g) < 2: continue
    hw, rw, aw = t.get("highway", ""), t.get("railway", ""), t.get("aerialway", "")
    link = False
    if hw:
        base = hw.replace("_link", ""); link = hw.endswith("_link")
        if base not in ROAD: continue
        if t.get("access") in ("private", "no") and base in ("residential", "unclassified", "living_street"): continue
        if t.get("area") == "yes": continue
        cls = ROAD[base]
    elif rw:
        if rw not in RAIL or t.get("service") or t.get("usage") in ("tourism", "military"): continue
        cls = RAIL[rw]
    elif aw:
        if aw not in AIR: continue
        cls = AIR[aw]
    else: continue
    ow = t.get("oneway", "")
    oneway = ow in ("yes", "1", "true", "-1") or (hw in ("motorway", "motorway_link") and ow != "no") or t.get("junction") == "roundabout"
    if ow == "-1": g = g[::-1]
    if cls >= 10: oneway = False   # rail tracks / ropes: direction chosen at runtime
    br = t.get("bridge", "no") not in ("no", "") or t.get("man_made") == "bridge"
    tu = t.get("tunnel", "no") not in ("no", "") and t.get("tunnel") != "building_passage" or t.get("covered") == "yes" and cls >= 10
    layer = int(max(-5, min(5, num(t.get("layer", "0"), 0))))
    lanes = int(min(8, num(t.get("lanes", "0"), 0)))
    ms = t.get("maxspeed", "")
    speed = num(ms, 0) if ms and ms[0].isdigit() else 0
    name = t.get("ref") if cls < 2 and t.get("ref") else t.get("name", "")
    ways.append(dict(cls=cls, link=link, oneway=oneway, lanes=lanes, speed=speed, name=name, pts=g,
                     sf=(1 if br else 0) | (2 if tu else 0), layer=layer, used=False))
print("ways", len(ways))

# ---------------------------------------------------------------- join ways into chains
# a chain = list of (lat,lon) + per-segment (flags, layer). Ways meet at identical node coordinates.
ends = {}
for i, w in enumerate(ways):
    ends.setdefault(w["pts"][0], []).append(i); ends.setdefault(w["pts"][-1], []).append(i)

def grp(w): return (w["cls"], w["link"], w["oneway"])
def heading(a, b): return math.atan2((b[1] - a[1]) * math.cos(math.radians(a[0])), b[0] - a[0])
def turn(h1, h2): d = abs(h1 - h2) % (2 * math.pi); return min(d, 2 * math.pi - d)

def segs_of(w, rev=False):
    p = w["pts"][::-1] if rev else w["pts"]
    return p, [(w["sf"], w["layer"])] * (len(p) - 1)

def best_next(node, h_in, g, forward, aerial):
    """unused way of group g touching node, oriented to continue the chain; returns (i, reversed) or None"""
    best, bt = None, math.radians(70 if not aerial else 20)
    for j in ends.get(node, []):
        w = ways[j]
        if w["used"] or grp(w) != g: continue
        for rev in (False, True):
            if w["oneway"] and rev: continue
            p = w["pts"][::-1] if rev else w["pts"]
            # forward: chain end == p[0]; backward: chain start == p[-1]
            if forward and p[0] != node: continue
            if not forward and p[-1] != node: continue
            h = heading(p[0], p[1]) if forward else heading(p[-2], p[-1])
            tt = turn(h_in, h)
            if tt < bt: best, bt = (j, rev), tt
    return best

chains = []
order = sorted(range(len(ways)), key=lambda i: (ways[i]["cls"], -len(ways[i]["pts"])))
for i in order:
    w = ways[i]
    if w["used"]: continue
    w["used"] = True
    g = grp(w); aerial = w["cls"] >= 20
    pts, sf = segs_of(w)
    name, lanes, speed = w["name"], w["lanes"], w["speed"]
    if not aerial:
        while True:   # forward
            nx = best_next(pts[-1], heading(pts[-2], pts[-1]), g, True, aerial)
            if not nx or pts[-1] == pts[0]: break
            j, rev = nx; ways[j]["used"] = True; p, s = segs_of(ways[j], rev)
            pts += p[1:]; sf += s
        while True:   # backward
            nx = best_next(pts[0], heading(pts[0], pts[1]), g, False, aerial)
            if not nx or pts[-1] == pts[0]: break
            j, rev = nx; ways[j]["used"] = True; p, s = segs_of(ways[j], rev)
            pts = p[:-1] + pts; sf = s + sf
    chains.append(dict(cls=w["cls"], link=w["link"], oneway=w["oneway"], lanes=lanes, speed=speed, name=name, pts=pts, sf=sf))
print("chains (joined)", len(chains))

# ---------------------------------------------------------------- world coords, clip to the map, simplify
import mapframe as MF
MUC = ll2w(48.1374, 11.5755)
out = []
for c in chains:
    P = [ll2w(*p) for p in c["pts"]]
    # split where the chain leaves the map
    runs, cur = [], []
    for k, p in enumerate(P):
        inside = MF.in_map(p[0], p[1], 150)
        if inside: cur.append(k)
        elif cur: runs.append(cur); cur = []
    if cur: runs.append(cur)
    for r in runs:
        if len(r) < 2: continue
        pts = [P[k] for k in r]; sf = [c["sf"][k] for k in r[:-1]] + [c["sf"][r[-1] - 1] if r[-1] > 0 else (0, 0)]
        L = sum(math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) for k in range(len(pts) - 1))
        cls = c["cls"]
        if cls in (5, 6, 7) and L < 80: continue          # stubs: driveways, short connectors
        # Bavarian rows: residential streets only in Munich (8 km around Marienplatz): they are most of the length and the
        # traffic budget / path texture would be spread thin (the photo shows the streets anyway)
        if cls in (6, 7) and pts[0][1] < MF.CORE_MZ0 and math.dist(pts[0], MUC) > 8000: continue
        if cls < 10 and L < 25: continue
        tol = TOL.get(cls, 1.5 if cls < 20 else 0.5)
        if cls >= 20: keep = list(range(len(pts)))        # aerialways: every node is a pylon / station
        else: keep = dp(pts, tol, lambda i: 0 < i < len(sf) and sf[i] != sf[i - 1])
        q, qs = [], []
        for k in keep:
            x, z = pts[k]; qq = (int(round(x)), int(round(z)))
            if q and q[-1] == qq: continue
            q.append(qq); qs.append(sf[k])
        if len(q) >= 2: out.append(dict(c, pts=q, sf=qs, L=L))
print("chains (clipped)", len(out))

# ---------------------------------------------------------------- encode
names = [""]
nidx = {}
def name_id(n):
    if not n: return 0xFFFF
    if n not in nidx: nidx[n] = len(names); names.append(n)
    return nidx[n]
b = bytearray(b"TJR2") + struct.pack("<I", 0)
cnt = 0
for c in out:
    pts = c["pts"]
    for s in range(0, len(pts) - 1, 65000):
        ch, chs = pts[s:s + 65001], c["sf"][s:s + 65001]
        flags = (1 if c["oneway"] else 0) | (2 if c["link"] else 0)
        b += struct.pack("<BBBBHH", c["cls"], flags, c["lanes"], int(min(255, c["speed"] / 5)), len(ch), name_id(c["name"]))
        for (x, z), (f, ly) in zip(ch, chs): b += struct.pack("<iiBb", x, z, f, ly)
        cnt += 1
struct.pack_into("<I", b, 4, cnt)
open(os.path.join(OUT, "roads.bin"), "wb").write(bytes(b))

stats = {}
for c in out:
    k = c["cls"]; s = stats.setdefault(str(k), [0, 0.0]); s[0] += 1; s[1] += c["L"] / 1000
aerial = [{"i": i, "cls": c["cls"], "name": c["name"], "n": len(c["pts"])} for i, c in enumerate(out) if c["cls"] >= 20]
meta = {"v": 1, "n": cnt, "bytes": len(b), "names": names,
        "classes": {"0": "motorway", "1": "trunk", "2": "primary", "3": "secondary", "4": "tertiary", "5": "unclassified",
                    "6": "residential", "7": "living_street", "10": "rail", "11": "light_rail", "12": "tram", "13": "funicular",
                    "14": "narrow_gauge", "20": "cable_car", "21": "gondola", "22": "chair_lift", "23": "mixed_lift"},
        "stats": {k: [v[0], round(v[1], 1)] for k, v in sorted(stats.items(), key=lambda kv: int(kv[0]))},
        "aerial": aerial, "attribution": "© OpenStreetMap contributors (ODbL)"}
json.dump(meta, open(os.path.join(OUT, "roads.json"), "w"), ensure_ascii=False, separators=(",", ":"))
print(f"roads.bin {len(b) // 1024} KB, {cnt} chains, {sum(len(c['pts']) for c in out)} points, names {len(names)}")
for k, v in sorted(stats.items(), key=lambda kv: int(kv[0])): print(f"  {meta['classes'][k]:14s} {v[0]:5d} chains {v[1]:8.1f} km")
for a in aerial: print("  aerial", a)
