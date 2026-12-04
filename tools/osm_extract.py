"""Offline alternative to the Overpass queries (Overpass is often at capacity for whole-map requests):
reads an OSM .pbf extract (e.g. https://download.openstreetmap.fr/extracts/europe/austria/tirol-latest.osm.pbf) with
pyosmium and writes Overpass-style JSON ({"elements": [{type: way, id, tags, geometry: [{lat, lon}]}]}) for the map
extent (tools/mapframe.py) into tools/.cache/ - the files build_extras.py / fetch_laser.py / encode_buildings.py and
encode_roads.py read. Ways of several extracts (e.g. Tirol + a small Overpass result for the Bavarian corner) are
merged by id.  Data: (c) OpenStreetMap contributors (ODbL).

Usage: python3 tools/osm_extract.py buildings|roads OUT.json EXTRACT.pbf|OVERPASS.json [...]
(needs `pip install osmium`; runs in any venv, the other tools only need the JSON)
"""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mapframe import WEST, EAST, NORTH, SOUTH

HW = "motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street"
KINDS = {
    "buildings": lambda t: "building" in t,
    "roads": lambda t: (re.fullmatch(f"({HW})", t.get("highway", "")) is not None
                        or t.get("railway") in ("rail", "light_rail", "tram", "funicular", "narrow_gauge")
                        or t.get("aerialway") in ("cable_car", "gondola", "chair_lift", "mixed_lift")),
}
M = 0.002   # bbox margin (deg)


def inside(lat, lon): return SOUTH - M <= lat <= NORTH + M and WEST - M <= lon <= EAST + M


def from_pbf(path, keep):
    import osmium
    out = {}
    class H(osmium.SimpleHandler):
        def way(self, w):
            t = {tg.k: tg.v for tg in w.tags}
            if not keep(t): return
            try: g = [{"lat": n.location.lat, "lon": n.location.lon} for n in w.nodes]
            except osmium.InvalidLocationError: return
            if g and any(inside(p["lat"], p["lon"]) for p in g):
                out[w.id] = {"type": "way", "id": w.id, "tags": t, "geometry": g}
    H().apply_file(path, locations=True)
    return out


def main():
    kind, dst, srcs = sys.argv[1], sys.argv[2], sys.argv[3:]
    keep, allel = KINDS[kind], {}
    for s in srcs:
        if s.endswith(".pbf"): got = from_pbf(s, keep)
        else: got = {e["id"]: e for e in json.load(open(s))["elements"] if e.get("type", "way") == "way" and keep(e.get("tags", {}))}
        print(s, len(got), "ways")
        allel.update(got)
    json.dump({"elements": list(allel.values())}, open(dst, "w"))
    print(dst, len(allel), "ways")


if __name__ == "__main__": main()
