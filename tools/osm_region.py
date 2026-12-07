"""OSM extracts (.pbf) -> the Overpass-style JSON caches the other tools read, for the whole map (tools/mapframe.py), in ONE
pass over each extract (Overpass is too slow / at capacity for the 46 x 126 km map). Needs pyosmium (`pip install osmium`).

  python3 tools/osm_region.py tirol-latest.osm.pbf oberbayern-latest.osm.pbf
  (extracts: download.openstreetmap.fr/extracts/europe/austria/tirol-latest.osm.pbf,
             download.geofabrik.de/europe/germany/bayern/oberbayern-latest.osm.pbf)

Writes into tools/.cache/:
  region_buildings.json  building outer rings (+ "holes": inner rings / courtyards) north of the core map (y < mapframe.CORE_Y0)  -> encode_buildings.py --region
  water.json             water areas (ways + assembled multipolygons as relations with outer/inner member rings),
                         river/stream/canal centrelines, bridges                         -> build_water.py
  roads.json             highways / railways / aerialways                                -> encode_roads.py, build_rail.py
  forest_osm.json        forest / wood areas [[outer, holes...], ...] (lat, lon)        -> encode_forest.py (Bavarian rows)
Ways of several extracts are merged by id.  Data: (c) OpenStreetMap contributors (ODbL).
"""
import json, os, re, sys
import osmium
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe
from mapframe import WEST, EAST, NORTH, SOUTH

CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache")
M = 0.003
CORE_N = mapframe.tile2lat(mapframe.CORE_Y0)
HW = "motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street"
RAIL = ("rail", "light_rail", "tram", "funicular", "narrow_gauge", "subway")
AIR = ("cable_car", "gondola", "chair_lift", "mixed_lift")


def inside(lat, lon): return SOUTH - M <= lat <= NORTH + M and WEST - M <= lon <= EAST + M


def is_road(t):
    return (re.fullmatch(f"({HW})", t.get("highway", "")) is not None or t.get("railway") in RAIL or t.get("aerialway") in AIR)


def is_water_area(t): return t.get("natural") == "water" or t.get("waterway") == "riverbank"
def is_forest(t): return t.get("landuse") == "forest" or t.get("natural") == "wood"


out = {"bld": {}, "water": {}, "roads": {}, "forest": {}}


def geom(nodes):
    try: g = [(n.location.lat, n.location.lon) for n in nodes]
    except osmium.InvalidLocationError: return None
    return g if g and any(inside(*p) for p in g) else None


def run(path):
    fp = (osmium.FileProcessor(path).with_locations().with_areas()
          .with_filter(osmium.filter.KeyFilter("building", "landuse", "natural", "waterway", "highway", "railway", "aerialway", "bridge")))
    nb = 0
    for o in fp:
        if o.is_way():
            t = {tg.k: tg.v for tg in o.tags}
            road, wline = is_road(t), t.get("waterway") in ("river", "stream", "canal")
            bridge = t.get("bridge") and t.get("bridge") != "no" and ("highway" in t or "railway" in t)
            if not (road or wline or bridge): continue
            g = geom(o.nodes)
            if not g: continue
            el = {"type": "way", "id": o.id, "tags": t, "geometry": [{"lat": a, "lon": b} for a, b in g]}
            if road: out["roads"][o.id] = el
            if wline or bridge: out["water"][o.id] = el
        elif o.is_area():
            t = {tg.k: tg.v for tg in o.tags}
            bld, wat, fo = "building" in t, is_water_area(t), is_forest(t)
            if not (bld or wat or fo): continue
            rings = []
            for outer in o.outer_rings():
                og = geom(outer)
                if not og: continue
                inner = [ig for ig in (geom_inner(ir) for ir in o.inner_rings(outer)) if ig]
                rings.append((og, inner))
            if not rings: continue
            oid = ("w" if o.from_way() else "r") + str(o.orig_id())
            if bld:
                for k, (og, inner) in enumerate(rings):
                    c = (sum(p[0] for p in og) / len(og), sum(p[1] for p in og) / len(og))
                    if c[0] <= CORE_N or not inside(*c): continue   # core map: data/buildings.js (with laser heights)
                    oid_k = o.orig_id() if o.from_way() else f"r{o.orig_id()}_{k}"
                    out["bld"][oid_k] = {"type": "way", "id": oid_k, "tags": t, "geometry": [{"lat": a, "lon": b} for a, b in og]}
                    if inner:   # courtyards of multipolygon buildings (encode_buildings.py: walls facing in, roof around them)
                        out["bld"][oid_k]["holes"] = [[{"lat": a, "lon": b} for a, b in ig] for ig in inner]
                    nb += 1
            if wat:
                mem = []
                for og, inner in rings:
                    mem.append({"type": "way", "role": "outer", "geometry": [{"lat": a, "lon": b} for a, b in og]})
                    for ig in inner: mem.append({"type": "way", "role": "inner", "geometry": [{"lat": a, "lon": b} for a, b in ig]})
                out["water"][oid] = {"type": "relation", "id": oid, "tags": t, "members": mem}
            if fo:
                rnd = lambda r: [[round(a, 6), round(b, 6)] for a, b in r]
                out["forest"][oid] = [[rnd(og)] + [rnd(ig) for ig in inner] for og, inner in rings]
    print(path, "buildings", nb, {k: len(v) for k, v in out.items()}, flush=True)


def geom_inner(ring):
    try: return [(n.location.lat, n.location.lon) for n in ring]
    except osmium.InvalidLocationError: return None


for p in sys.argv[1:]: run(p)
json.dump({"elements": list(out["bld"].values())}, open(os.path.join(CACHE, "region_buildings.json"), "w"))
json.dump({"elements": list(out["water"].values())}, open(os.path.join(CACHE, "water.json"), "w"))
json.dump({"elements": list(out["roads"].values())}, open(os.path.join(CACHE, "roads.json"), "w"))
json.dump([poly for polys in out["forest"].values() for poly in polys], open(os.path.join(CACHE, "forest_osm.json"), "w"))
print("written", {k: len(v) for k, v in out.items()})
