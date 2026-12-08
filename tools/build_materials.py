"""Facade materials for the Bavarian building tiles: OSM building:material -> data/bld/materials.json (small sidecar, ODbL).

The LoD2 models (and data/bld/*.bin) carry no facade material. OSM has building:material on a few thousand Munich
buildings (2026-12: plaster ~3100, concrete ~340, brick ~160, glass ~130, metal ~75, stone ~30). The non-default ones
(everything but plaster) are written as sample points inside each tagged OSM footprint, bucketed per z12 tile; buildings.js
assigns the material to every building whose footprint contains one of the points (LoD2 footprints are split differently
from OSM ones: a big footprint gets up to 6 points, so e.g. the Frauenkirche nave and both towers are found).

usage: python3 tools/build_materials.py [region_buildings.json] [out.json]
       (default: tools/.cache/region_buildings.json from osm_region.py -> data/bld/materials.json)
format: {"v": 1, "codes": {name: code}, "tiles": {"TX_TY": [x, z, code, x, z, code, ...]}} (world metres, 0.1 m)
codes: 1 brick, 2 glass, 3 concrete, 4 stone, 5 metal, 6 wood (0 / missing = plaster, the renderer's default)
"""
import json, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe as MF

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, ".cache", "region_buildings.json")
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "..", "data", "bld", "materials.json")
CODES = {"brick": 1, "bricks": 1, "clinker": 1, "glass": 2, "concrete": 3, "cement_block": 3, "reinforced_concrete": 3,
         "stone": 4, "limestone": 4, "sandstone": 4, "marble": 4, "granite": 4, "masonry": 4,
         "metal": 5, "steel": 5, "aluminium": 5, "metal_plates": 5, "wood": 6, "timber_framing": 6}


def inside(P, x, z):
    c = False
    for i in range(len(P)):
        (xi, zi), (xj, zj) = P[i], P[i - 1]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
    return c


def edge_dist(P, x, z):
    d = 1e18
    for i in range(len(P)):
        (ax, az), (bx, bz) = P[i - 1], P[i]
        dx, dz = bx - ax, bz - az; L2 = dx * dx + dz * dz or 1e-9
        t = max(0.0, min(1.0, ((x - ax) * dx + (z - az) * dz) / L2))
        d = min(d, math.hypot(ax + dx * t - x, az + dz * t - z))
    return d


def samples(P):
    """up to 6 points well inside the polygon (grid candidates, farthest from the edges first, spread out)"""
    xs, zs = [p[0] for p in P], [p[1] for p in P]
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    area = abs(sum(P[i - 1][0] * P[i][1] - P[i][0] * P[i - 1][1] for i in range(len(P)))) / 2
    n = 1 if area < 600 else 3 if area < 2500 else 6
    step = max(1.0, min(x1 - x0, z1 - z0) / 12)
    cand = []
    z = z0 + step / 2
    while z < z1:
        x = x0 + step / 2
        while x < x1:
            if inside(P, x, z): cand.append((edge_dist(P, x, z), x, z))
            x += step
        z += step
    if not cand:
        cx, cz = sum(xs) / len(xs), sum(zs) / len(zs)
        return [(cx, cz)] if inside(P, cx, cz) else []
    cand.sort(reverse=True)
    out, sep = [], math.sqrt(area / n) * 0.6
    for d, x, z in cand:
        if d < 1.0 and out: break
        if all(math.hypot(x - a, z - b) > sep for a, b in out): out.append((x, z))
        if len(out) >= n: break
    return out


def main():
    els = json.load(open(SRC))["elements"]
    tiles, counts = {}, {}
    for e in els:
        t = e.get("tags", {})
        m = (t.get("building:material") or t.get("building:facade:material") or "").strip().lower()
        code = CODES.get(m)
        g = e.get("geometry") or []
        if not code or len(g) < 3: continue
        P = [MF.ll2w(p["lat"], p["lon"]) for p in g]
        if P[0] == P[-1]: P = P[:-1]
        if len(P) < 3 or not MF.in_map(P[0][0], P[0][1]) or P[0][1] >= MF.CORE_MZ0: continue   # Bavarian rows only
        for x, z in samples(P):
            tx, ty = MF.tile_of(x, z)
            tiles.setdefault(f"{tx}_{ty}", []).extend([round(x, 1), round(z, 1), code])
        counts[m] = counts.get(m, 0) + 1
    json.dump({"v": 1, "src": "OpenStreetMap building:material (ODbL), tools/build_materials.py",
               "codes": {"brick": 1, "glass": 2, "concrete": 3, "stone": 4, "metal": 5, "wood": 6}, "tiles": tiles},
              open(OUT, "w"), separators=(",", ":"))
    print("materials:", sum(counts.values()), "footprints", sorted(counts.items(), key=lambda kv: -kv[1]),
          "->", OUT, os.path.getsize(OUT), "bytes")


main()
