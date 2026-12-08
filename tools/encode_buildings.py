"""Encode OSM buildings (+ optional airborne-laser heights) into data/buildings.js; --region: the Bavarian rows into data/bld/
(OSM + courtyards, replaced by Bavarian LoD2 models where tools/encode_lod2.py parsed tiles, 3D-Gebaeudemodelle LoD2 (c)
Bayerische Vermessungsverwaltung, CC BY 4.0).  Buildings © OpenStreetMap contributors (ODbL),
laser heights © Land Tirol (CC BY 4.0).

Inputs (no downloads here):
  tools/.cache/buildings.json      raw Overpass result (written by build_extras.py)
  data/hires_*.js, data/ortho.js   orthophotos for the roof colours (decoded with PIL)
  tools/.cache/laser_heights.json  OPTIONAL {"<osm way id>": {"h": roof top above ground (m, 95th pct), "eave": eave height (m),
                                    "ground": DGM elevation (m), "ridge": 0..1 how pitched the roof looks}}
Re-run after laser_heights.json appears/changes:  python3 tools/encode_buildings.py

OUTPUT FORMAT  window.BUILDINGS = {n, v: 2, data: '<base64>', ext: '<base64>'}
  data  (legacy, unchanged -> old decoders keep working), per building:
          u8 npts, u8 height_m (roof top above ground, rounded, >= 2), u8 type,
          npts x (i16 x, i16 z) little-endian, world metres (x east, z south; ring NOT closed)
          type: 0 house, 1 apartments/public, 2 commercial/industrial, 3 farm, 4 church, 5 garage/shed/hut
  ext   (v2 extension, same building order as data), per building 8 bytes + optional colours:
          u16 LE height_dm   roof top above ground, decimetres
          u16 LE eave_dm     wall (eave) height above ground, decimetres (== height for flat roofs)
          u8  roof           0 flat, 1 gabled, 2 hipped, 3 pyramidal, 4 dome/onion, 5 skillion, 6 half-hipped
          u8  flags          bit0 measured (laser), bit1 roof colour follows, bit2 wall colour follows,
                             bit3 tower (slender tall structure: bell/defensive tower), bit4 ridge across the short axis,
                             bit5 church without its own tower polygon (renderer may add a tower),
                             bit6 the roof colour was sampled from the orthophoto (white-balanced), not tagged
          u8  levels         building:levels (0 = unknown)
          u8  reserved (0)
          [u8 r,g,b]         roof colour (sRGB) if bit1 (OSM roof:colour tag, else median of the hi-res orthophoto
                             under the roof interior, grey-world white-balanced over all roofs)
          [u8 r,g,b]         wall colour (sRGB) if bit2
"""
import base64, json, math, os, struct, zlib
REGION = "--region" in __import__("sys").argv

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
CACHE = os.path.join(HERE, ".cache")

# ---- world frame: identical to build_extras.py ll2w
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mapframe import X0, Y0, NX, NY, WEST, EAST, NORTH, SOUTH, WM, DM, ll2w, tile2lon, tile2lat, merc   # extent + world frame (tools/mapframe.py)
import mapframe as MF

TYPES = {"house": 0, "detached": 0, "residential": 0, "semidetached_house": 0, "terrace": 0, "cabin": 0, "bungalow": 0,
         "farm": 3, "barn": 3, "farm_auxiliary": 3, "cowshed": 3, "stable": 3, "sty": 3,
         "apartments": 1, "school": 1, "university": 1, "hospital": 1, "hotel": 1, "dormitory": 1, "kindergarten": 1,
         "public": 1, "civic": 1, "government": 1, "college": 1,
         "commercial": 2, "retail": 2, "office": 2, "industrial": 2, "warehouse": 2, "construction": 2,
         "train_station": 2, "transportation": 2, "sports_hall": 2, "supermarket": 2, "manufacture": 2, "hangar": 2,
         "church": 4, "chapel": 4, "cathedral": 4, "basilica": 4, "monastery": 4,
         "garage": 5, "garages": 5, "shed": 5, "hut": 5, "roof": 5, "carport": 5, "allotment_house": 5, "service": 5,
         "greenhouse": 5, "kiosk": 5, "container": 5, "wayside_shrine": 5, "bunker": 5}
ROOFS = {"flat": 0, "gabled": 1, "saltbox": 1, "double_saltbox": 1, "gambrel": 1, "hipped": 2, "mansard": 2,
         "quadruple_saltbox": 2, "many": 2, "side_hipped": 2, "pyramidal": 3, "cone": 3, "dome": 4, "onion": 4,
         "round": 4, "skillion": 5, "lean_to": 5, "half-hipped": 6, "half_hipped": 6}
PITCH = {0: 30, 1: 26, 2: 22, 3: 26, 4: 42, 5: 22}           # default roof pitch (deg) per type
NAMED = {"white": (245, 245, 240), "grey": (128, 128, 128), "gray": (128, 128, 128), "lightgrey": (211, 211, 211),
         "lightgray": (211, 211, 211), "darkgrey": (90, 90, 90), "darkgray": (90, 90, 90), "silver": (192, 192, 192),
         "black": (40, 40, 40), "brown": (120, 72, 45), "red": (175, 60, 45), "maroon": (120, 30, 25),
         "orange": (230, 150, 70), "yellow": (240, 220, 120), "lightyellow": (250, 240, 190), "beige": (235, 225, 195),
         "tan": (210, 180, 140), "green": (90, 140, 90), "lime": (170, 210, 120), "olive": (128, 128, 60),
         "blue": (90, 120, 170), "aqua": (150, 210, 210), "cyan": (150, 210, 210), "pink": (240, 190, 190),
         "cream": (245, 235, 205), "ochre": (215, 170, 90), "salmon": (240, 160, 130), "teal": (60, 130, 130)}

def colour(s, wall=False):
    if not s: return None
    s = str(s).strip().lower().split(";")[0]
    c = None
    if s.startswith("#") and len(s) in (4, 7):
        try:
            c = tuple(int(s[1 + i] * 2, 16) for i in range(3)) if len(s) == 4 else tuple(int(s[1 + 2 * i:3 + 2 * i], 16) for i in range(3))
        except ValueError: return None
    else: c = NAMED.get(s.replace(" ", "").replace("_", ""))
    if c and wall:   # tagged plaster colours are often pure CSS names -> soften towards a real facade tone
        c = tuple(int(v * 0.6 + 235 * 0.4) for v in c)
    return c

def num(v):
    if v is None: return None
    try: return float(str(v).replace(",", ".").replace("m", "").strip().split(";")[0])
    except ValueError: return None

def obb(pts):
    """oriented bounding box via edge directions: returns (length, width, angle of long axis)"""
    best = None
    for k in range(len(pts)):
        (x0, z0), (x1, z1) = pts[k], pts[(k + 1) % len(pts)]
        a = math.atan2(z1 - z0, x1 - x0); c, s = math.cos(a), math.sin(a)
        us = [x * c + z * s for x, z in pts]; vs = [-x * s + z * c for x, z in pts]
        du, dv = max(us) - min(us), max(vs) - min(vs)
        if best is None or du * dv < best[0]:
            best = (du * dv, du, dv, a)
    _, du, dv, a = best
    return (du, dv, a) if du >= dv else (dv, du, a + math.pi / 2)

lp = os.path.join(CACHE, "laser_heights.json")
LASER = json.load(open(lp)) if os.path.exists(lp) else {}
els = json.load(open(os.path.join(CACHE, "region_buildings.json" if REGION else "buildings.json")))["elements"]
if REGION: LASER = {}
print("osm buildings", len(els), "laser entries", len(LASER))

# ---- Bavarian LoD2 (tools/fetch_lod2.py -> tools/encode_lod2.py -> .cache/lod2/parsed/E_N.json): inside every parsed 2 km
# UTM tile the LoD2 models replace the OSM footprints; the OSM ways there are kept only to lend their tags (building type,
# levels, colours) to the LoD2 building they overlap. The tiles are processed one at a time in worker processes (see
# lod2_run below): Munich city = 107 tiles / ~250 k LoD2 buildings would not fit in memory as Python objects at once.
LOD2_TILES, LOD2_COV, OSM_COV = [], set(), []
if REGION and os.environ.get("TJ_NO_LOD2") != "1":
    from fetch_lod2 import ll2utm
    pdir = os.path.join(CACHE, "lod2", "parsed")
    LOD2_TILES = sorted(f[:-5] for f in os.listdir(pdir) if f.endswith(".json")) if os.path.isdir(pdir) else []
    LOD2_COV = set(LOD2_TILES)
    if LOD2_COV:
        keep = []
        for el in els:
            g = el.get("geometry") or []
            if not g: continue
            e, n = ll2utm(sum(p["lat"] for p in g) / len(g), sum(p["lon"] for p in g) / len(g))
            (OSM_COV if f"{int(e // 2000) * 2}_{int(n // 2000) * 2}" in LOD2_COV else keep).append(el)
        els = keep
    print("LoD2 tiles", len(LOD2_COV), "- OSM buildings replaced there:", len(OSM_COV))

# separate tower polygons (to know which churches already have one)
towers = []
for el in els:
    t = el.get("tags", {})
    if t.get("man_made") in ("tower", "campanile") or t.get("tower:type") in ("bell_tower", "defensive") or t.get("building") == "tower":
        g = el.get("geometry") or []
        if g: towers.append(ll2w(sum(p["lat"] for p in g) / len(g), sum(p["lon"] for p in g) / len(g)))

data, ext = bytearray(), bytearray()
recs = []
count = measured = 0
stats = {}
for el in els:
    g = el.get("geometry")
    if not g or len(g) < 4: continue
    pts = [ll2w(p["lat"], p["lon"]) for p in g]
    if pts[0] == pts[-1] or math.dist(pts[0], pts[-1]) < 0.01: pts = pts[:-1]
    if len(pts) < 3 or len(pts) > 250: continue
    if REGION:   # Bavarian rows: centroid north of the core map, inside the map
        cx_, cz_ = sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
        if cz_ >= MF.CORE_MZ0 or not MF.in_map(cx_, cz_): continue
    elif any(x < MF.MX0 - 60 or x > MF.MX1 + 60 or z < MF.CORE_MZ0 - 60 or z > MF.MZ1 + 60 for x, z in pts): continue   # outside the core map (edge-straddling ok)
    area = abs(sum(pts[k][0] * pts[(k + 1) % len(pts)][1] - pts[(k + 1) % len(pts)][0] * pts[k][1] for k in range(len(pts)))) / 2
    if area < 6: continue
    t = el.get("tags", {})
    bt = t.get("building", "yes")
    typ = TYPES.get(bt, 0)
    if bt == "yes" and t.get("amenity") == "place_of_worship" and area > 60: typ = 4
    if bt == "yes" and area < 30: typ = 5
    if bt == "yes" and area > 1800: typ = 2
    L, W, ang = obb(pts)
    hid = zlib.crc32(str(el["id"]).encode()) / 2**32       # stable pseudo-random 0..1
    tower = t.get("man_made") in ("tower", "campanile") or t.get("tower:type") in ("bell_tower", "defensive") or bt == "tower"
    tower = tower and area < 250
    levels = num(t.get("building:levels"))
    rlevels = num(t.get("roof:levels"))
    roof = ROOFS.get(t.get("roof:shape"))
    flags = 0

    # --- heights
    las = LASER.get(str(el["id"]))
    h = eave = None
    if las and num(las.get("h")) and 1.5 <= las["h"] <= 160:
        h = float(las["h"]); flags |= 1
        e = num(las.get("eave"))
        eave = min(h, max(1.5, e)) if e else None
        ridge = num(las.get("ridge"))                     # (h - eave) / h
        if ridge is None and eave is not None: ridge = (h - eave) / h
        if roof is None:
            rh = h - (eave if eave is not None else h)
            if tower: roof = 3
            elif (ridge is not None and ridge < 0.12) or rh < 0.8 or (typ == 2 and area > 1500 and (ridge or 0) < 0.3): roof = 0
            elif (ridge or 0) > 0.6 and area > 600: roof = 0       # slope structures (ski jump, stands): flat with height
            elif tower or (L / max(W, 1) < 1.25 and area < 200 and rh > 0.5 * W): roof = 3
            elif (typ == 1 and area > 350) or (L / max(W, 1) < 1.35 and area > 150 and hid < 0.5): roof = 2
            else: roof = 1
        if tower and roof == 3: eave = max(h * 0.6, h - max(W * 1.6, 0.25 * h))   # spire / onion cap
        elif eave is None: eave = h if roof == 0 else max(1.5, h - 0.5 * W * math.tan(math.radians(PITCH[typ])))
        elif roof == 0: eave = h
        elif roof in (1, 2, 6):
            # p95 / p35 of a uniformly sloped roof surface: p = eave + q * rise  ->  solve for the true eave and ridge
            # (complex roofs of big blocks: dormers, flat parts, courtyards -> use p35 as eave directly)
            r = (h - eave) / (0.6 if area < 450 else 1.0)
            r = min(r, 0.5 * W * math.tan(math.radians(58)) + 0.5)
            eave = max(1.8, h - 0.95 * r); h = eave + r
        measured += 1
    else:
        if roof is None:   # infer from type / size (Tyrol: pitched roofs everywhere except big commercial blocks)
            if tower: roof = 3
            elif typ in (0, 3): roof = 0 if area > 1500 else (2 if hid < 0.22 and L / W < 1.7 and area > 120 else 1)
            elif typ == 4: roof = 1
            elif typ == 1: roof = 0 if area > 900 or hid < 0.3 else (2 if hid < 0.65 else 1)
            elif typ == 2: roof = 0 if area > 350 or hid < 0.5 else 1
            else: roof = 0 if (bt in ("garage", "garages", "carport", "roof", "service", "container") and hid < 0.7) else 1
        pitch = PITCH[typ] + (14 if roof == 3 else 0) + (25 if tower else 0)
        rh = 0 if roof == 0 else min(14, 0.5 * W * math.tan(math.radians(pitch)) * (0.5 if roof == 5 else 1))
        if roof == 5: rh = min(4, W * math.tan(math.radians(12)))
        if roof == 4: rh = 0.5 * W
        hh = num(t.get("height"))
        rht = num(t.get("roof:height"))
        if rht is not None and roof: rh = rht
        if hh and 2 <= hh <= 160:
            h = hh; eave = max(1.5, h - rh) if roof else h
        else:
            if levels: eave = levels * (3.6 if typ == 2 else 3.0) + 0.6
            elif tower: eave = 22 + hid * 12
            else:
                eave = {0: 6.2, 1: 12.5, 2: 8.5, 3: 7.0, 4: 11.0, 5: 2.7}[typ]
                if typ == 0 and area < 70: eave = 3.2
                elif typ == 0 and area > 260: eave = 9.0
                elif typ == 1: eave += (hid - 0.5) * 6
                elif typ == 5 and bt == "roof": eave = 4.5
            if rlevels and roof: rh = max(rh, rlevels * 2.6)
            h = eave + rh
    if bt == "roof" and roof == 0: pass
    if typ == 4 and bt in ("church", "cathedral", "basilica") and area >= 180 and not tower \
            and not any(math.dist(c, pts[0]) < 60 for c in towers):
        flags |= 32
    if tower: flags |= 8
    if t.get("roof:orientation") == "across": flags |= 16
    rc = colour(t.get("roof:colour") or t.get("roof:color"))
    wc = colour(t.get("building:colour") or t.get("building:color"), wall=True)
    h = max(2.0, min(250.0, h)); eave = max(1.0, min(h, eave))
    holes = []
    for hr in (el.get("holes") or []) if REGION else []:   # inner rings (courtyards) of multipolygon buildings (osm_region.py)
        hp = [ll2w(p["lat"], p["lon"]) for p in hr]
        if len(hp) > 1 and math.dist(hp[0], hp[-1]) < 0.01: hp = hp[:-1]
        if 3 <= len(hp) <= 250 and abs(sum(hp[k][0] * hp[k - 1][1] - hp[k - 1][0] * hp[k][1] for k in range(len(hp)))) / 2 >= 4: holes.append(hp)
    recs.append(dict(pts=pts, holes=holes, h=h, eave=eave, typ=typ, roof=roof, flags=flags, levels=levels, rc=rc, wc=wc))
    stats[roof] = stats.get(roof, 0) + 1

# ---- LoD2 buildings (Bavaria): real footprints with courtyards, real eave / ridge heights, real roof surfaces
LOD2_ROOF = {1000: 0, 2100: 5, 2200: 5, 3100: 1, 3200: 2, 3300: 6, 3400: 2, 3500: 3, 3600: 3, 3700: 4, 3800: 5, 3900: 1,
             4000: 3, 5000: 1, 9999: 1}
CHURCH_FN = (3041, 3042, 3043, 3046, 3047, 3048)   # ALKIS Gebaeudefunktion: Kirche, Synagoge, Kapelle, Moschee, Tempel, Kloster


def lod2_type(fn, area, st):
    """ALKIS function code -> renderer type (None = not specified: OSM tags / size decide)"""
    try: grp, code = fn.split("_"); code = int(code)
    except ValueError: return None
    if grp == "51009": return 5                                    # Bauwerk (canopies, roofs over platforms / pumps ...)
    if grp != "31001" or code == 9998: return None
    if code < 2000: return 0 if st <= 2 and area < 300 else 1      # Wohngebaeude
    if code < 3000:
        if 2460 <= code <= 2465: return 5 if area < 250 else 2     # garages / parking
        if 2700 <= code < 2800: return 3                           # agriculture / forestry
        if 2500 <= code < 2600 and area < 80: return 5             # supply (transformer stations ...)
        return 2
    if code in CHURCH_FN: return 4
    return 1                                                       # public (schools, offices, museums, hospitals ...)


def ring_clean(r, q=0.25, closed=True):
    """quantise to the tile grid (q m), drop repeated + collinear points"""
    o = []
    for x, z in r:
        p = (round(x / q) * q, round(z / q) * q)
        if not o or p != o[-1]: o.append(p)
    while len(o) > 1 and o[0] == o[-1]: o.pop()
    k = 0
    while len(o) >= 3 and k < len(o):
        a, b, c = o[k - 1], o[k], o[(k + 1) % len(o)]
        cr = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(cr) / max(math.dist(a, c), 1e-6) < 0.05: o.pop(k)    # b closer than 5 cm to the line a-c
        else: k += 1
    return o


def ring_area(r): return sum(r[k][0] * r[k - 1][1] - r[k - 1][0] * r[k][1] for k in range(len(r))) / 2


# ---- roof colours from the orthophotos (hi-res 2048^2 per z12 tile where available, else the 8 m base photo)
from PIL import Image
import io, re, glob
def load_js_img(path):
    m = re.search(r"base64,([A-Za-z0-9+/=]+)", open(path).read())
    return Image.open(io.BytesIO(base64.b64decode(m.group(1)))).convert("RGB")
# per-tile base photos (data/img/t, 768 px per z12 tile) + the 2048 px hi-res photos of the core where they exist
tiles = {}
def tile_px(tx, ty):
    k = (tx, ty)
    if k not in tiles:
        hp = os.path.join(OUT, "img", f"hires_{tx}_{ty}.jpg")
        p = hp if os.path.exists(hp) and not REGION else os.path.join(OUT, "img", "t", f"{tx}_{ty}.jpg")
        im = Image.open(p).convert("RGB") if os.path.exists(p) else None
        tiles[k] = (im.load(), im.size[0]) if im else (None, 0)
        if len(tiles) > 24: tiles.pop(next(iter(tiles)))
    return tiles[k]
def inside(P, x, z):
    c = False; n = len(P)
    for i in range(n):
        (xi, zi), (xj, zj) = P[i], P[i - 1]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
    return c
def edge_dist(P, x, z):
    m = 1e9
    for i in range(len(P)):
        (ax, az), (bx, bz) = P[i - 1], P[i]
        dx, dz = bx - ax, bz - az; l2 = dx * dx + dz * dz or 1e-9
        t = max(0, min(1, ((x - ax) * dx + (z - az) * dz) / l2))
        m = min(m, math.hypot(x - ax - t * dx, z - az - t * dz))
    return m
TILE_M = 360 / 4096 * MF.KX
def pixel(x, z):
    tx, ty = MF.FRAME_TX + x / TILE_M, MF.FRAME_TY + z / TILE_M
    ix, iy = int(math.floor(tx)), int(math.floor(ty))
    img, n = tile_px(ix, iy)
    if img is None: return (128, 128, 128)
    return img[min(n - 1, int((tx - ix) * n)), min(n - 1, int((ty - iy) * n))]
def sample_rc(r):
    """median photo colour of the roof (raw: the grey-world white balance over all sampled roofs comes later)"""
    P = r["pts"]; xs = [p[0] for p in P]; zs = [p[1] for p in P]
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    step = max(1.5, max(x1 - x0, z1 - z0) / 7)
    px = []
    for loose in (1.0, 0.0):
        z = z0 + step / 2
        while z < z1:
            x = x0 + step / 2
            while x < x1:
                if inside(P, x, z) and not any(inside(H, x, z) for H in r.get("holes") or ()) and (loose == 0 or edge_dist(P, x, z) > 1.0): px.append(pixel(x, z))
                x += step
            z += step
        if len(px) >= 3: break
    if not px:
        cx_, cz_ = sum(xs) / len(xs), sum(zs) / len(zs); px = [pixel(cx_, cz_)]
    return tuple(sorted(p[c] for p in px)[len(px) // 2] for c in range(3))


# ---- TJB3 record encoding (data/bld, see the format at the writer below): zigzag LEB128 varints, coordinates as deltas
def vi(v):
    o = bytearray()
    while v >= 0x80: o.append((v & 0x7F) | 0x80); v >>= 7
    o.append(v); return o
def zz(v): return v * 2 if v >= 0 else -v * 2 - 1
def q16(v): return max(-32767, min(32767, int(round(v))))
def enc_head(r, nholes):
    hd, ed = int(round(r["h"] * 10)), int(round(r["eave"] * 10))
    return vi(len(r["pts"])) + bytes([r["typ"]]) + vi(hd) + vi(zz(hd - ed)) + bytes([r["roof"], r["flags"]]) + vi(int(min(255, r["levels"] or 0))) + vi(nholes)
def enc_body(r, ox, oz):
    """footprint ring + courtyard rings + LoD2 block, relative to the tile centre (ox, oz); self-contained per record"""
    b = bytearray(); px = pz = 0
    for R in [r["pts"]] + list(r.get("holes") or []):
        if R is not r["pts"]: b += vi(len(R))
        for x, z in R:
            qx, qz = q16((x - ox) * 4), q16((z - oz) * 4)
            b += vi(zz(qx - px)); b += vi(zz(qz - pz)); px, pz = qx, qz
    if r.get("lod2"):
        V = r.get("rv") or []
        b += vi(zz(int(round(r["g"] * 100)) - 50000)) + vi(len(V))
        if V:
            py = 0
            for kx, kz, ky in V:
                qx, qz, y = q16(kx - ox * 4), q16(kz - oz * 4), min(65535, ky)
                b += vi(zz(qx - px)); b += vi(zz(qz - pz)); b += vi(zz(y - py)); px, pz, py = qx, qz, y
            b += vi(len(r["rp"])); pi = 0
            for pp, pc in zip(r["rp"], r["rw"]):
                b += vi(len(pp))
                for ring, cs in zip(pp, pc):
                    b += vi(len(ring))
                    for i in ring: b += vi(zz(i - pi)); pi = i
                    b += bytes(sum(cs[i + j] << (2 * j) for j in range(min(4, len(cs) - i))) for i in range(0, len(cs), 4))
    return b


# ---- LoD2 buildings (Bavaria): real footprints with courtyards, real eave / ridge heights, real roof surfaces.
# Per parsed UTM tile, in worker processes (fork: they share the OSM tag grid / the OSM records read-only):
#   phase A lod2_convert: parsed JSON -> records (roof vertices / polygons, OSM tags) -> .cache/lod2/conv/E_N.pkl
#   phase B lod2_finish: + the neighbours' records along the tile border -> wall codes, photo roof colour (raw median),
#     OSM records overlapping a LoD2 footprint across the coverage border (seam: dropped), encoded record bodies.
CONV = os.path.join(CACHE, "lod2", "conv")
OG, OGS = {}, 40.0
def pip(P, x, z):
    c = False
    for i in range(len(P)):
        (xi, zi), (xj, zj) = P[i], P[i - 1]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
    return c
def osm_tags(outer, cx, cz):
    cand = {id(o): o for o in OG.get((int(cx // OGS), int(cz // OGS)), [])}.values()
    best = None
    for P, t, ox, oz in cand:
        if pip(P, cx, cz): return t
        if pip(outer, ox, oz) and best is None: best = t
    return best


def lod2_convert(name):
    import pickle
    j = json.load(open(os.path.join(CACHE, "lod2", "parsed", name + ".json")))
    out = []; st = [0, 0, 0, 0, 0]   # records, roof polygons, flat, courtyards, OSM matched
    for b in j["buildings"]:
        outer = ring_clean([(p[0], p[1]) for p in b["ground"][0]])
        if len(outer) < 3 or len(outer) > 4000: continue
        area = abs(ring_area(outer))
        holes = [h for h in (ring_clean([(p[0], p[1]) for p in r]) for r in b["ground"][1:]) if len(h) >= 3 and abs(ring_area(h)) >= 2]
        area -= sum(abs(ring_area(h)) for h in holes)
        if area < 4: continue
        cx = sum(p[0] for p in outer) / len(outer); cz = sum(p[1] for p in outer) / len(outer)
        if cz >= MF.CORE_MZ0 or not MF.in_map(cx, cz): continue
        # roof surfaces: vertices quantised (0.25 m in x/z like the footprints, 1 cm in y), shared vertices deduplicated
        vid, verts, polys = {}, [], []
        for pr in b["roofs"]:
            pp = []
            for r in pr:
                ids = []
                for x, z, y in r:
                    k = (round(x * 4), round(z * 4), max(0, round(y * 100)))
                    if k not in vid: vid[k] = len(verts); verts.append(k)
                    if not ids or ids[-1] != vid[k]: ids.append(vid[k])
                while len(ids) > 1 and ids[0] == ids[-1]: ids.pop()
                if len(ids) >= 3 and len(ids) <= 255: pp.append(ids)
                elif not pp: break   # (degenerate outer ring: drop the polygon)
            if pp: polys.append(pp)
        if not polys: continue
        # drop vertices that are collinear (3D, 5 cm) with their ring neighbours in EVERY ring using them (footprint points
        # where a neighbour's wall meets, split eaves): fewer roof triangles and wall quads, shared edges stay shared
        P3 = [(kx / 4, kz / 4, ky / 100) for kx, kz, ky in verts]
        coll = [True] * len(verts)
        for pp in polys:
            for ring in pp:
                n_ = len(ring)
                for i in range(n_):
                    a, v, c = P3[ring[i - 1]], P3[ring[i]], P3[ring[(i + 1) % n_]]
                    ac = (c[0] - a[0], c[1] - a[1], c[2] - a[2]); av = (v[0] - a[0], v[1] - a[1], v[2] - a[2])
                    l2 = ac[0] ** 2 + ac[1] ** 2 + ac[2] ** 2
                    t_ = (av[0] * ac[0] + av[1] * ac[1] + av[2] * ac[2]) / l2 if l2 > 1e-9 else -1
                    cr = (av[1] * ac[2] - av[2] * ac[1], av[2] * ac[0] - av[0] * ac[2], av[0] * ac[1] - av[1] * ac[0])
                    if not (0 < t_ < 1) or (cr[0] ** 2 + cr[1] ** 2 + cr[2] ** 2) > 0.0025 * l2: coll[ring[i]] = False
        if any(coll):
            np_ = []
            for pp in polys:
                q = [[i for i in ring if not coll[i]] for ring in pp]
                if len(q[0]) < 3: q = [pp[0]] + q[1:]   # (keep a degenerate-looking ring as it was)
                np_.append([r for k_, r in enumerate(q) if k_ == 0 or len(r) >= 3])
            used = sorted({i for pp in np_ for r in pp for i in r}); remap = {o: k_ for k_, o in enumerate(used)}
            verts = [verts[o] for o in used]; polys = [[[remap[i] for i in r] for r in pp] for pp in np_]
        ys = [v[2] / 100 for v in verts]
        top = max(ys)
        h = max(2.0, min(400.0, top))   # (Olympiaturm: 291 m)
        eave = b.get("eave")
        if eave is None or not (0.5 <= eave <= h): eave = min(ys)
        eave = max(1.0, min(h, eave))
        rt = b.get("rt", 0); roof = LOD2_ROOF.get(rt, 1)
        flat = top - min(ys) < 0.4
        if flat: roof, eave = 0, h
        t = osm_tags(outer, cx, cz) or {}
        if t: st[4] += 1
        stv = b.get("st") or 0
        typ = lod2_type(b.get("fn", ""), area, stv)
        bt = t.get("building", "yes")
        if typ is None or (typ in (0, 1, 2) and TYPES.get(bt) in (4,)):
            typ = TYPES.get(bt) if bt != "yes" and bt in TYPES else None
            if typ is None and t.get("amenity") == "place_of_worship" and area > 60: typ = 4
            if typ is None: typ = 5 if area < 30 else 2 if area > 1800 and stv <= 3 else 1 if stv >= 3 or area > 250 else 0
        levels = stv or num(t.get("building:levels")) or 0
        flags = 0
        L_, W_, _ = obb(outer)
        if (rt in (3600, 4000) or (rt == 3500 and h > 2.2 * max(W_, 1))) and area < 250 and h > 15: flags |= 8   # towers / spires
        if typ == 4 and flags & 8 == 0 and h > 30 and area < 400: flags |= 8
        rc = colour(t.get("roof:colour") or t.get("roof:color"))
        wc = colour(t.get("building:colour") or t.get("building:color"), wall=True)
        rec = dict(pts=outer, holes=holes, h=h, eave=eave, typ=typ, roof=roof, flags=flags, levels=levels, rc=rc, wc=wc, lod2=True, g=b.get("g", 0.0),
                   bb=(min(p[0] for p in outer), min(p[1] for p in outer), max(p[0] for p in outer), max(p[1] for p in outer)))
        if not flat:   # (a single flat roof plane = the parametric flat roof: no surfaces needed)
            rec["rv"], rec["rp"] = verts, polys; st[1] += len(polys)
        else: st[2] += 1
        st[3] += len(holes)
        out.append(rec); st[0] += 1
    os.makedirs(CONV, exist_ok=True)
    tmp = os.path.join(CONV, name + ".pkl.part")
    with open(tmp, "wb") as f: pickle.dump(out, f, protocol=pickle.HIGHEST_PROTOCOL)
    os.replace(tmp, os.path.join(CONV, name + ".pkl"))
    return name, st


def plane_of(P3):
    nx = ny = nz = 0.0
    for i in range(len(P3)):
        (ax, az, ay), (cx_, cz_, cy) = P3[i], P3[(i + 1) % len(P3)]
        nx += (ay - cy) * (az + cz_); ny += (az - cz_) * (ax + cx_); nz += (ax - cx_) * (ay + cy)
    if abs(ny) < 1e-9: return None
    x0, z0, y0 = P3[0]
    return (y0 + (nx * x0 + nz * z0) / ny, -nx / ny, -nz / ny), abs(ny) / math.sqrt(nx * nx + ny * ny + nz * nz)


def lod2_finish(name):
    """wall codes (needs the neighbour tiles' roofs along the border), raw photo roof colour, seam, encoded bodies"""
    import pickle
    load = lambda n: pickle.load(open(os.path.join(CONV, n + ".pkl"), "rb"))
    own = load(name)
    if not own: return name, [], [], (0, 0, 0)
    X0 = min(r["bb"][0] for r in own) - 2; Z0 = min(r["bb"][1] for r in own) - 2
    X1 = max(r["bb"][2] for r in own) + 2; Z1 = max(r["bb"][3] for r in own) + 2
    e, n = (int(v) for v in name.split("_"))
    L2 = list(own)
    for de in (-2, 0, 2):
        for dn in (-2, 0, 2):
            nb = f"{e + de}_{n + dn}"
            if (de or dn) and nb in LOD2_COV:
                L2 += [r for r in load(nb) if r["bb"][2] >= X0 and r["bb"][0] <= X1 and r["bb"][3] >= Z0 and r["bb"][1] <= Z1]
    # ---- which roof edges need a wall: the renderer extrudes walls under the boundary edges of a building's roof surface
    # set. Many are hidden: party walls between the houses of a block (the neighbour's roof is as high), steps / T-junctions
    # inside one roof. Probe 0.3 m outside each boundary edge (mid + near both ends) against every LoD2 roof (absolute
    # heights = LoD2 ground + roof height; the renderer keeps the relative ground heights, see buildings.js lod2Ground):
    # code 0 = no wall (covered), 1 = wall down to the ground, 2 = wall down to the building's own lower roof part there.
    PG = 12.0; PI = {}      # probe index: grid -> [(x0, z0, x1, z1, ring xz, a, bx, bz, owner)]  height = a + bx*x + bz*z
    def add_poly(ring, plane, owner):
        xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
        e_ = (min(xs), min(zs), max(xs), max(zs), ring, *plane, owner)
        for gx in range(int(e_[0] // PG), int(e_[2] // PG) + 1):
            for gz in range(int(e_[1] // PG), int(e_[3] // PG) + 1): PI.setdefault((gx, gz), []).append(e_)
    for k, r in enumerate(L2):
        if r.get("rv"):
            V = r["rv"]; r["_P3"] = P3 = [(kx / 4, kz / 4, r["g"] + ky / 100) for kx, kz, ky in V]
            for pp in r["rp"]:
                pl = plane_of([P3[i] for i in pp[0]])
                if pl and pl[1] >= 0.08: add_poly([(P3[i][0], P3[i][1]) for i in pp[0]], pl[0], k)
        else: add_poly(r["pts"], (r["g"] + r["h"], 0.0, 0.0), k)
    def probe(x, z, own_):
        best, mine = -1e9, False
        for e_ in PI.get((int(x // PG), int(z // PG)), ()):
            if x < e_[0] or x > e_[2] or z < e_[1] or z > e_[3]: continue
            R = e_[4]; c = False; j = len(R) - 1
            for i in range(len(R)):
                xi, zi = R[i]; xj, zj = R[j]
                if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
                j = i
            if not c: continue
            y = e_[5] + e_[6] * x + e_[7] * z
            if y > best: best = y
            if e_[8] == own_: mine = True
        return best, mine
    cnt = [0, 0, 0]
    for k, r in enumerate(own):   # (own records come first in L2: same index k)
        if not r.get("rv"): continue
        P3 = r["_P3"]; E = {}
        for pp in r["rp"]:
            for ring in pp:
                for i in range(len(ring)):
                    a, c = ring[i], ring[(i + 1) % len(ring)]; key = (a, c) if a < c else (c, a); E[key] = E.get(key, 0) + 1
        codes = []
        for pp in r["rp"]:
            pc = []
            pl = plane_of([P3[i] for i in pp[0]])
            for ri, ring in enumerate(pp):
                rc_ = []
                A = sum(P3[ring[i]][0] * P3[ring[i - 1]][1] - P3[ring[i - 1]][0] * P3[ring[i]][1] for i in range(len(ring)))   # (= -signed area in the renderer's sense)
                flip = (-A > 0) == (ri == 0)
                for i in range(len(ring)):
                    a, c = ring[i], ring[(i + 1) % len(ring)]
                    if not pl or pl[1] < 0.08 or E[(a, c) if a < c else (c, a)] != 1: rc_.append(0); continue
                    if flip: a, c = c, a
                    (x0, z0, y0), (x1, z1, y1) = P3[a], P3[c]
                    dx, dz = x1 - x0, z1 - z0; L = math.hypot(dx, dz)
                    if L < 0.05: rc_.append(0); continue
                    nx, nz = -dz / L * 0.3, dx / L * 0.3
                    hid = mine = True
                    for t in (0.5, 0.15, 0.85):
                        H, m = probe(x0 + dx * t + nx, z0 + dz * t + nz, k)
                        mine = mine and m
                        if H < y0 + (y1 - y0) * t - 0.05: hid = False
                        if not hid and not mine: break
                    code = 0 if hid else 2 if mine else 1
                    cnt[code] += 1; rc_.append(code)
                pc.append(rc_)
            codes.append(pc)
        r["rw"] = codes
    # ---- seam: OSM buildings outside the coverage (centroid in an uncovered tile) overlapping a LoD2 footprint -> dropped
    drop = set()
    for r in own:
        x0, z0, x1, z1 = r["bb"]
        for gx in range(int(x0 // OSG), int(x1 // OSG) + 1):
            for gz in range(int(z0 // OSG), int(z1 // OSG) + 1):
                for i in OSM_G.get((gx, gz), ()):
                    if i in drop: continue
                    o = recs[i]; ob = o["_bb"]
                    if ob[2] < x0 or ob[0] > x1 or ob[3] < z0 or ob[1] > z1: continue
                    P = o["pts"]; ocx = sum(p[0] for p in P) / len(P); ocz = sum(p[1] for p in P) / len(P)
                    lcx = sum(p[0] for p in r["pts"]) / len(r["pts"]); lcz = sum(p[1] for p in r["pts"]) / len(r["pts"])
                    if pip(r["pts"], ocx, ocz) or pip(P, lcx, lcz) or \
                            sum(pip(r["pts"], ocx + (x - ocx) * 0.7, ocz + (z - ocz) * 0.7) for x, z in P) >= 0.4 * len(P):
                        drop.add(i)
    # ---- photo roof colours (raw medians) + encoded record bodies
    out = []
    for r in own:
        sampled = False
        if not r["rc"]: r["rc"] = sample_rc(r); r["flags"] |= 64; sampled = True
        cx_, cz_ = sum(p[0] for p in r["pts"]) / len(r["pts"]), sum(p[1] for p in r["pts"]) / len(r["pts"])
        key = MF.tile_of(cx_, cz_); ox, oz = MF.tile_centre(*key)
        out.append((key, r["h"], r["eave"], r["typ"], r["roof"], r["flags"], r["levels"], len(r["pts"]), len(r["holes"]), r["rc"], r["wc"], sampled, bytes(enc_body(r, ox, oz))))
    return name, out, sorted(drop), tuple(cnt)


LOD2_OUT = []   # (tile key, h, eave, typ, roof, flags, levels, npts, nholes, rc, wc, sampled, body)
OSM_G, OSG = {}, 100.0
if LOD2_TILES:
    import gc, multiprocessing, time
    t0 = time.time()
    for el in OSM_COV:   # OSM ways inside the LoD2 coverage: grid by bbox for the tag lookup
        P = [ll2w(p["lat"], p["lon"]) for p in el["geometry"]]
        xs = [p[0] for p in P]; zs = [p[1] for p in P]
        o = (P, el.get("tags", {}), sum(xs) / len(xs), sum(zs) / len(zs))
        for gx in range(int(min(xs) // OGS), int(max(xs) // OGS) + 1):
            for gz in range(int(min(zs) // OGS), int(max(zs) // OGS) + 1): OG.setdefault((gx, gz), []).append(o)
    for i, r in enumerate(recs):   # OSM records (outside the coverage) by bbox, for the seam test
        xs = [p[0] for p in r["pts"]]; zs = [p[1] for p in r["pts"]]
        r["_bb"] = (min(xs), min(zs), max(xs), max(zs))
        for gx in range(int(r["_bb"][0] // OSG), int(r["_bb"][2] // OSG) + 1):
            for gz in range(int(r["_bb"][1] // OSG), int(r["_bb"][3] // OSG) + 1): OSM_G.setdefault((gx, gz), []).append(i)
    del els, OSM_COV
    gc.collect(); gc.freeze()   # (fork: the workers share these pages; keep the collector from touching them)
    NJ = int(os.environ.get("TJ_JOBS") or max(1, min(6, (os.cpu_count() or 2) - 2)))
    mp = multiprocessing.get_context("fork")
    st = [0, 0, 0, 0, 0]
    with mp.Pool(NJ) as pool:
        for k_, (nm, s_) in enumerate(pool.imap_unordered(lod2_convert, LOD2_TILES)):
            st = [a + b for a, b in zip(st, s_)]
        print(f"LoD2 records {st[0]} ({st[2]} flat w/o surfaces, {st[1]} roof polygons, {st[3]} courtyards), OSM tags matched {st[4]}; "
              f"phase A {time.time() - t0:.0f} s", flush=True)
        cnt = [0, 0, 0]; DROP = set()
        for k_, (nm, out, drop, c_) in enumerate(pool.imap_unordered(lod2_finish, LOD2_TILES)):
            LOD2_OUT.extend(out); DROP.update(drop); cnt = [a + b for a, b in zip(cnt, c_)]
            if k_ % 10 == 9: print(f"  phase B {k_ + 1}/{len(LOD2_TILES)} {time.time() - t0:.0f} s", flush=True)
    gc.unfreeze()
    print(f"LoD2 wall edges: {cnt[1]} to the ground, {cnt[2]} down to a lower roof part, {cnt[0]} hidden (skipped); "
          f"seam: {len(DROP)} OSM buildings overlapping LoD2 dropped; {time.time() - t0:.0f} s", flush=True)
    recs = [r for i, r in enumerate(recs) if i not in DROP]
    for f in os.listdir(CONV): os.remove(os.path.join(CONV, f))   # (intermediate)
    for r in LOD2_OUT: stats[r[4]] = stats.get(r[4], 0) + 1

sampled = []
for r in recs:
    if r["rc"]: continue
    r["rc"] = sample_rc(r); r["flags"] |= 64; sampled.append(r)
# grey-world white balance over all sampled roofs (the photos have a cyan haze cast), slight warm target, more chroma
SAMPLED_L2 = [r[9] for r in LOD2_OUT if r[11]]
if sampled or SAMPLED_L2:
    allc = [r["rc"] for r in sampled] + SAMPLED_L2
    mean = [sum(c[i] for c in allc) / len(allc) / 255 for i in range(3)]
    ml = sum(mean) / 3
    cast = [mean[c] - ml + (-0.02, 0.0, 0.03)[c] for c in range(3)]
    def balance(rc):
        s_ = [(rc[c] / 255 - cast[c] - 0.025) * 1.08 for c in range(3)]
        l = sum(s_) / 3; chroma = math.sqrt(sum((v - l) ** 2 for v in s_))
        k = 0.6 if chroma < 0.03 else 1.4
        s_ = [l + (v - l) * k for v in s_]
        # the photo is exposed for the whole scene (roofs come out far too bright as albedo): darken, cap the luminance
        f = 0.8 * min(1.0, 0.6 / max(l, 1e-3))
        return tuple(int(round(255 * max(0.02, min(1.0, v * f)))) for v in s_)
    for r in sampled: r["rc"] = balance(r["rc"])
    LOD2_OUT = [(r[:9] + (balance(r[9]),) + r[10:]) if r[11] else r for r in LOD2_OUT]
print("roof colours sampled from the photos:", len(sampled) + len(SAMPLED_L2))

if REGION:
    # per-tile binary files data/bld/TX_TY.bin (src/buildings.js streams them in around the camera), gzip-compressed
    # (gzip magic 1f 8b; the browser inflates them with DecompressionStream; an uncompressed file decodes as well).
    # "TJB3" (inside the gzip): "TJB3", u32 n, f32 ox, f32 oz (tile centre, world m), then per building
    #   (vu = unsigned LEB128 varint, vs = zigzag-signed varint):
    #   vu npts, u8 type, vu height_dm, vs (height_dm - eave_dm), u8 roof, u8 flags, vu levels, vu nholes,
    #   [u8 rgb roof if flags&2], [u8 rgb wall if flags&4],
    #   npts x (vs dx, vs dz) outer ring, then nholes x (vu n, n x (vs dx, vs dz)) inner rings (courtyards): x / z in 0.25 m
    #     units relative to (ox, oz), each point as the difference to the previous point of the record (the first one to 0, 0),
    #   if flags&128 (LoD2 building): vs (ground_cm - 50000) (LoD2 ground surface, cm a.s.l.), vu nv (0 = flat roof at height:
    #     no surfaces), then if nv: nv x (vs dx, vs dz, vs dy_cm) roof vertices (x / z continuing the point differences of the
    #     rings, y in cm above the ground as the difference to the previous vertex), vu npoly, per polygon vu nrings (1 + holes),
    #     per ring vu k + k x vs (vertex index - previous index of the record, starting at 0) + ceil(k / 4) bytes of 2-bit wall
    #     codes for the edges i -> i+1 (LSB first; 0 no wall, 1 wall down to the ground, 2 wall down to the building's own lower
    #     roof part).
    # (TJB2 = fixed-width little-endian i16 / u16 fields, uncompressed; TJB1 = TJB2 without courtyards / LoD2: still decoded.)
    import gzip
    by = {}
    for r in recs:
        cx_, cz_ = sum(p[0] for p in r["pts"]) / len(r["pts"]), sum(p[1] for p in r["pts"]) / len(r["pts"])
        by.setdefault(MF.tile_of(cx_, cz_), []).append(r)
    for r in LOD2_OUT: by.setdefault(r[0], []).append(r)
    os.makedirs(os.path.join(OUT, "bld"), exist_ok=True)
    index = {}; raw_total = 0
    for (tx, ty), rs in sorted(by.items()):
        ox, oz = MF.tile_centre(tx, ty)
        b = bytearray(b"TJB3") + struct.pack("<Iff", len(rs), ox, oz)
        for r in rs:
            if isinstance(r, tuple):   # LoD2 (encoded by lod2_finish)
                _, h, eave, typ, roof, flags, levels, npts, nholes, rc, wc, _s, body = r
                r = dict(h=h, eave=eave, typ=typ, roof=roof, flags=flags, levels=levels, pts=range(npts), rc=rc, wc=wc)
            else: nholes, body = len(r.get("holes") or []), None
            r["flags"] = r["flags"] | (2 if r["rc"] else 0) | (4 if r["wc"] else 0) | (128 if body is not None else 0)
            b += enc_head(r, nholes)
            if r["rc"]: b += bytes(r["rc"])
            if r["wc"]: b += bytes(r["wc"])
            b += body if body is not None else enc_body(r, ox, oz)
        raw_total += len(b)
        open(os.path.join(OUT, "bld", f"{tx}_{ty}.bin"), "wb").write(gzip.compress(bytes(b), 9, mtime=0))
        index[f"{tx}_{ty}"] = len(rs)
    for f in os.listdir(os.path.join(OUT, "bld")):   # (tiles that have no buildings any more)
        if f.endswith(".bin") and f[:-4] not in index: os.remove(os.path.join(OUT, "bld", f))
    json.dump({"v": 3, "enc": "gzip", "tiles": index}, open(os.path.join(OUT, "bld", "index.json"), "w"))
    print("region buildings", sum(index.values()), "in", len(index), "tiles,", sum(os.path.getsize(os.path.join(OUT, "bld", f"{k}.bin")) for k in index) // 1024,
          "KB gzip (", raw_total // 1024, "KB TJB3 )", "roofs", {["flat", "gabled", "hipped", "pyramidal", "dome", "skillion", "half-hipped"][k]: v for k, v in sorted(stats.items())})
    raise SystemExit(0)

for r in recs:
    flags = r["flags"] | (2 if r["rc"] else 0) | (4 if r["wc"] else 0)
    data += struct.pack("<BBB", len(r["pts"]), max(2, min(255, int(round(r["h"])))), r["typ"])
    for x, z in r["pts"]: data += struct.pack("<hh", int(round(x)), int(round(z)))
    ext += struct.pack("<HHBBBB", int(round(r["h"] * 10)), int(round(r["eave"] * 10)), r["roof"], flags, int(min(255, r["levels"] or 0)), 0)
    if r["rc"]: ext += bytes(r["rc"])
    if r["wc"]: ext += bytes(r["wc"])
    count += 1

open(os.path.join(OUT, "buildings.js"), "w").write("window.BUILDINGS={n:%d,v:2,data:'%s',ext:'%s'};\n" % (
    count, base64.b64encode(bytes(data)).decode(), base64.b64encode(bytes(ext)).decode()))
print("buildings", count, "measured", measured, "roofs", {["flat", "gabled", "hipped", "pyramidal", "dome", "skillion", "half-hipped"][k]: v for k, v in sorted(stats.items())},
      "size %d KB" % ((len(data) + len(ext)) * 4 // 3 // 1024))
