"""Bavarian LoD2 CityGML (tools/.cache/lod2/E_N.gml, tools/fetch_lod2.py) -> tools/.cache/lod2/parsed/E_N.json, the compact
per-building records that `encode_buildings.py --region` merges into data/bld/ (LoD2 replaces OSM inside the parsed tiles).

Data: 3D-Gebaeudemodelle LoD2 (c) Bayerische Vermessungsverwaltung - geodaten.bayern.de, CC BY 4.0.

  python3 tools/encode_lod2.py            parse every downloaded tile that has no (or an older) parsed/ file
  python3 tools/encode_lod2.py --force    re-parse all

Needs a Python whose xml.etree works (pyexpat; some Homebrew builds ship a broken one - then run it with /usr/bin/python3,
it needs no other packages). The CityGML is untrusted data: parsed with the standard streaming parser (iterparse; expat does
not fetch external entities), nothing in it is executed; tiles are processed one Building element at a time.

What is kept per bldg:Building (CityGML 1.0, AdV LoD2 profile; one Building per object, BuildingParts are flattened):
  id, name (gml:name: landmarks / public buildings), fn (bldg:function, ALKIS Gebaeudefunktion "31001_xxxx" or Bauwerk
  "51009_xxxx"), rt (bldg:roofType: 1000 flat, 2100 skillion, 2200 offset skillion, 3100 gabled, 3200 hipped, 3300
  half-hipped, 3400 mansard, 3500 pyramid, 3600 cone, 3700 dome, 3800 saw-tooth, 3900 barrel, 4000 tower roof, 5000 mixed,
  9999 other), st (storeysAboveGround), mh (measuredHeight), eave (NiedrigsteTraufeDesGebaeudes - ground),
  ground: [outer ring, hole rings...] of the GroundSurface (world x/z metres, tools/mapframe.py frame; courtyards = holes),
  g (ground surface height, m above sea level: relative heights between neighbours stay exact in the game),
  roofs: [[outer ring, holes...], ...] of every RoofSurface polygon, vertices (x, z, y) with y = metres above the ground
  surface. WallSurfaces are NOT kept: the renderer derives the walls from the roof outline (edges not shared by two roof
  polygons are extruded down to the ground).
"""
import json, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe as MF
from fetch_lod2 import utm2ll, DIR

OUT = os.path.join(DIR, "parsed")
NS = {"gml": "http://www.opengis.net/gml", "bldg": "http://www.opengis.net/citygml/building/1.0",
      "gen": "http://www.opengis.net/citygml/generics/1.0", "core": "http://www.opengis.net/citygml/1.0"}
G, B, GEN = "{%s}" % NS["gml"], "{%s}" % NS["bldg"], "{%s}" % NS["gen"]


class Proj:
    """UTM 32N -> world (x, z): exact per 2 km tile corner grid, bilinear inside (error < 1 mm; ~50x faster than per vertex)"""
    def __init__(self, e0, n0, step=250):
        self.e0, self.n0, self.s = e0, n0, step
        self.k = int(2000 / step) + 3
        self.g = [[MF.ll2w(*utm2ll(e0 + (i - 1) * step, n0 + (j - 1) * step)) for i in range(self.k)] for j in range(self.k)]

    def __call__(self, e, n):
        fi, fj = (e - self.e0) / self.s + 1, (n - self.n0) / self.s + 1
        if not (0 <= fi < self.k - 1 and 0 <= fj < self.k - 1):
            return MF.ll2w(*utm2ll(e, n))
        i, j = int(fi), int(fj); a, b = fi - i, fj - j
        g = self.g
        x = (g[j][i][0] * (1 - a) + g[j][i + 1][0] * a) * (1 - b) + (g[j + 1][i][0] * (1 - a) + g[j + 1][i + 1][0] * a) * b
        z = (g[j][i][1] * (1 - a) + g[j][i + 1][1] * a) * (1 - b) + (g[j + 1][i][1] * (1 - a) + g[j + 1][i + 1][1] * a) * b
        return x, z


def rings(poly):
    """gml:Polygon -> [exterior posList floats, interior...]"""
    out = []
    for tag in ("exterior", "interior"):
        for r in poly.findall(f"{G}{tag}"):
            pl = r.find(f"{G}LinearRing/{G}posList")
            if pl is None or not pl.text: continue
            v = [float(t) for t in pl.text.split()]
            if len(v) % 3 or len(v) < 12: continue
            pts = [tuple(v[i:i + 3]) for i in range(0, len(v), 3)]
            if pts[0] == pts[-1]: pts = pts[:-1]
            if tag == "exterior": out.insert(0, pts)
            elif out or True: out.append(pts)
    return out


def area2(r):
    return sum(r[k][0] * r[(k + 1) % len(r)][1] - r[(k + 1) % len(r)][0] * r[k][1] for k in range(len(r))) / 2


def building(el, proj):
    attr = {}
    for a in el.findall(f"{GEN}stringAttribute"):
        v = a.find(f"{GEN}value")
        if v is not None: attr[a.get("name")] = v.text
    txt = lambda tag: (el.findtext(tag) or "").strip()
    grounds, roofs = [], []
    for kind, dst in (("GroundSurface", grounds), ("RoofSurface", roofs)):
        for s in el.iter(f"{B}{kind}"):
            for poly in s.iter(f"{G}Polygon"):
                rs = rings(poly)
                if rs and len(rs[0]) >= 3: dst.append(rs)
    if not grounds or not roofs: return []
    try: g_asl = min(p[2] for rs in grounds for r in rs for p in r)
    except ValueError: return []
    W = lambda p: proj(p[0], p[1])
    def num(k):
        try: return float(attr[k])
        except (KeyError, ValueError, TypeError): return None
    base = {"fn": txt(f"{B}function"), "rt": int(txt(f"{B}roofType") or 0), "mh": float(txt(f"{B}measuredHeight") or 0),
            "st": int(txt(f"{B}storeysAboveGround") or 0)}
    nm = el.findtext(f"{G}name")
    if nm: base["name"] = nm.strip()
    tr, hg = num("NiedrigsteTraufeDesGebaeudes"), num("HoeheGrund")
    if tr is not None and hg is not None: base["eave"] = round(tr - hg, 2)
    # several ground polygons (rare: BuildingParts / multi-part objects) -> one record each, roofs assigned by centroid
    gw = [[[tuple(round(c, 2) for c in W(p)) for p in r] for r in rs] for rs in grounds]
    gw.sort(key=lambda rs: -abs(area2(rs[0])))
    rw = []
    for rs in roofs:
        rr = [[(round(W(p)[0], 2), round(W(p)[1], 2), round(p[2] - g_asl, 2)) for p in r] for r in rs]
        rw.append(rr)
    out = []
    for gi, g in enumerate(gw):
        if len(gw) == 1: mine = rw
        else:
            mine = []
            for rr in rw:
                cx = sum(p[0] for p in rr[0]) / len(rr[0]); cz = sum(p[1] for p in rr[0]) / len(rr[0])
                if inside(g[0], cx, cz) or gi == 0 and not any(inside(o[0], cx, cz) for o in gw[1:]): mine.append(rr)
        if not mine: continue
        rec = dict(base, id=el.get(f"{G}id", "") + (f"_{gi}" if gi else ""), g=round(g_asl, 2), ground=g, roofs=mine)
        out.append(rec)
    return out


def inside(P, x, z):
    c = False
    for i in range(len(P)):
        (xi, zi), (xj, zj) = P[i][:2], P[i - 1][:2]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
    return c


def parse(path):
    import xml.etree.ElementTree as ET
    name = os.path.basename(path)[:-4]
    e0, n0 = (int(v) * 1000 for v in name.split("_"))
    proj = Proj(e0, n0)
    out, root = [], None
    for ev, el in ET.iterparse(path, events=("start", "end")):
        if root is None: root = el; continue
        if ev != "end" or el.tag != f"{B}Building": continue
        out.extend(building(el, proj))
        el.clear(); root.clear()   # streaming: drop what was parsed (the files are up to ~160 MB)
    return out


def parse_tile(n):
    """parse DIR/n.gml -> OUT/n.json (atomic); returns a one-line summary (used by fetch_lod2.py --pipeline)"""
    import time
    t0 = time.time()
    src, dst = os.path.join(DIR, n + ".gml"), os.path.join(OUT, n + ".json")
    recs = parse(src)
    tmp = dst + ".part"
    with open(tmp, "w") as f: json.dump({"tile": n, "buildings": recs}, f, separators=(",", ":"))
    os.replace(tmp, dst)
    nr = sum(len(r["roofs"]) for r in recs); nh = sum(len(r["ground"]) - 1 for r in recs)
    return f"{n}: {len(recs)} buildings, {nr} roof polygons, {nh} courtyards -> {os.path.getsize(dst) // 1024} KB ({time.time() - t0:.0f} s)"


def main():
    force = "--force" in sys.argv
    os.makedirs(OUT, exist_ok=True)
    names = sorted(f[:-4] for f in os.listdir(DIR) if f.endswith(".gml"))
    for n in names:
        src, dst = os.path.join(DIR, n + ".gml"), os.path.join(OUT, n + ".json")
        if not force and os.path.exists(dst) and os.path.getmtime(dst) > os.path.getmtime(src): continue
        recs = parse(src)
        tmp = dst + ".part"
        json.dump({"tile": n, "buildings": recs}, open(tmp, "w"), separators=(",", ":"))
        os.replace(tmp, dst)
        nr = sum(len(r["roofs"]) for r in recs); nh = sum(len(r["ground"]) - 1 for r in recs)
        print(f"{n}: {len(recs)} buildings, {nr} roof polygons, {nh} courtyards -> {os.path.getsize(dst) // 1024} KB", flush=True)


if __name__ == "__main__":
    main()
