"""Inn valley main line (OSM railway=rail, usage=main, name=Unterinntalbahn, east of x = 9 km) through the map -> polyline for src/combat.js (TRAIN_LINE).
Same world frame as build_water.py (ll2w: x east, z south, metres). Ways are joined into chains, the longest chain is kept,
resampled to ~150 m spacing and printed as a flat JS int array. Rail: (c) OpenStreetMap contributors (ODbL).

Run: python3 tools/build_rail.py     (Overpass result cached in tools/.cache/rail.json; delete it to refresh)
"""
import json, math, os, sys, time, urllib.parse, urllib.request

# ---- projection + helpers: copies of build_water.py (importing it would run its whole build)
HERE = os.path.dirname(__file__)
CACHE = os.path.join(HERE, ".cache")
X0, Y0, NX, NY = 2176, 1434, 5, 4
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
def dp(pts, tol):
    if len(pts) < 3: return pts[:]
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        a, b = st.pop()
        ax, az = pts[a]; bx, bz = pts[b]; dx, dz = bx - ax, bz - az; L2 = dx * dx + dz * dz
        best, bi = -1, -1
        for i in range(a + 1, b):
            px, pz = pts[i]
            t = 0 if L2 == 0 else max(0, min(1, ((px - ax) * dx + (pz - az) * dz) / L2))
            d = math.hypot(px - ax - t * dx, pz - az - t * dz)
            if d > best: best, bi = d, i
        if best > tol: keep[bi] = True; st += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]

QUERY = f"""[out:json][timeout:120];
way["railway"="rail"]["usage"="main"]["service"!~"."]({BB});
out tags geom;"""

def overpass():
    p = os.path.join(CACHE, "rail.json")
    if os.path.exists(p): return json.load(open(p))["elements"]
    for attempt in range(6):
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                         headers={"User-Agent": "tirol-jet-game/1.0"})
            with urllib.request.urlopen(req, timeout=180) as r: els = json.load(r)["elements"]
            os.makedirs(CACHE, exist_ok=True); json.dump({"elements": els}, open(p, "w"))
            return els
        except Exception as ex:
            print("retry", attempt, url, ex, file=sys.stderr); time.sleep(5 * (attempt + 1))
    raise SystemExit("overpass failed")

NAME, X_MIN = "Unterinntalbahn", 9000   # the remote east stretch (see src/combat.js TRAIN_LINE)

def key(p): return (round(p[0], 1), round(p[1], 1))

def main():
    els = [e for e in overpass() if e.get("type") == "way" and e.get("geometry") and e["tags"].get("name") == NAME]
    ways = [[ll2w(g["lat"], g["lon"]) for g in e["geometry"]] for e in els]
    tun = [((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) for e, w in zip(els, ways) if e["tags"].get("tunnel") == "yes" for a, b in [(w[0], w[-1])]]
    tunEnds = [p for e, w in zip(els, ways) if e["tags"].get("tunnel") == "yes" for p in (w[0], w[-1])]
    # join ways end to end (greedy, by shared end nodes)
    ends = {}
    for i, w in enumerate(ways):
        ends.setdefault(key(w[0]), []).append(i); ends.setdefault(key(w[-1]), []).append(i)
    used, chains = set(), []
    for i in range(len(ways)):
        if i in used: continue
        used.add(i); ch = list(ways[i])
        for side in (1, 0):
            while True:
                k = key(ch[-1] if side else ch[0]); nxt = None
                for j in ends.get(k, []):
                    if j not in used: nxt = j; break
                if nxt is None: break
                used.add(nxt); w = ways[nxt]
                if side:
                    ch += (w if key(w[0]) == k else w[::-1])[1:]
                else:
                    ch = (w if key(w[-1]) == k else w[::-1])[:-1] + ch
        chains.append(ch)
    def length(c): return sum(math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]) for i in range(1, len(c)))
    chains.sort(key=length, reverse=True)
    for c in chains[:5]: print("chain", round(length(c)), "m", [round(v) for v in c[0]], "->", [round(v) for v in c[-1]], file=sys.stderr)
    c = [p for p in chains[0] if p[0] >= X_MIN]
    c = dp(c, 8)
    # resample ~150 m
    out, acc = [c[0]], 0.0
    for i in range(1, len(c)):
        a, b = c[i - 1], c[i]; L = math.hypot(b[0] - a[0], b[1] - a[1]); t = 0.0
        while acc + (L - t) >= 150:
            t += 150 - acc; acc = 0
            out.append((a[0] + (b[0] - a[0]) * t / L, a[1] + (b[1] - a[1]) * t / L))
        acc += L - t
    out.append(c[-1])
    if out[0][0] > out[-1][0]: out.reverse()   # west -> east
    print("[" + ",".join(f"{round(x)},{round(z)}" for x, z in out) + "]")
    for p in tunEnds:
        if p[0] >= X_MIN: print("tunnel end", [round(v) for v in p], file=sys.stderr)
    print(len(out), "points", round(length(out)), "m", file=sys.stderr)

if __name__ == "__main__": main()
