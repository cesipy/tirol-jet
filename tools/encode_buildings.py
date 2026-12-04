"""Encode OSM buildings (+ optional airborne-laser heights) into data/buildings.js.  Buildings © OpenStreetMap contributors (ODbL),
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
    recs.append(dict(pts=pts, h=h, eave=eave, typ=typ, roof=roof, flags=flags, levels=levels, rc=rc, wc=wc))
    stats[roof] = stats.get(roof, 0) + 1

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
sampled = []
for r in recs:
    if r["rc"]: continue
    P = r["pts"]; xs = [p[0] for p in P]; zs = [p[1] for p in P]
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    step = max(1.5, max(x1 - x0, z1 - z0) / 7)
    px = []
    for loose in (1.0, 0.0):
        z = z0 + step / 2
        while z < z1:
            x = x0 + step / 2
            while x < x1:
                if inside(P, x, z) and (loose == 0 or edge_dist(P, x, z) > 1.0): px.append(pixel(x, z))
                x += step
            z += step
        if len(px) >= 3: break
    if not px:
        cx_, cz_ = sum(xs) / len(xs), sum(zs) / len(zs); px = [pixel(cx_, cz_)]
    med = tuple(sorted(p[c] for p in px)[len(px) // 2] for c in range(3))
    r["rc"] = med; r["flags"] |= 64; sampled.append(r)
# grey-world white balance over all sampled roofs (the photos have a cyan haze cast), slight warm target, more chroma
if sampled:
    mean = [sum(r["rc"][c] for r in sampled) / len(sampled) / 255 for c in range(3)]
    ml = sum(mean) / 3
    cast = [mean[c] - ml + (-0.02, 0.0, 0.03)[c] for c in range(3)]
    for r in sampled:
        s_ = [(r["rc"][c] / 255 - cast[c] - 0.025) * 1.08 for c in range(3)]
        l = sum(s_) / 3; chroma = math.sqrt(sum((v - l) ** 2 for v in s_))
        k = 0.6 if chroma < 0.03 else 1.4
        s_ = [l + (v - l) * k for v in s_]
        # the photo is exposed for the whole scene (roofs come out far too bright as albedo): darken, cap the luminance
        f = 0.8 * min(1.0, 0.6 / max(l, 1e-3))
        r["rc"] = tuple(int(round(255 * max(0.02, min(1.0, v * f)))) for v in s_)
print("roof colours sampled from the photos:", len(sampled))

if REGION:
    # per-tile binary files data/bld/TX_TY.bin (src/buildings.js streams them in around the camera):
    #   "TJB1", u32 n, f32 ox, f32 oz (tile centre, world m), then per building:
    #   u8 npts, u8 type, u16 height_dm, u16 eave_dm, u8 roof, u8 flags, u8 levels, u8 0, [u8 rgb roof if flags&2],
    #   [u8 rgb wall if flags&4], npts x (i16 x, i16 z) in 0.25 m units relative to (ox, oz)
    by = {}
    for r in recs:
        cx_, cz_ = sum(p[0] for p in r["pts"]) / len(r["pts"]), sum(p[1] for p in r["pts"]) / len(r["pts"])
        by.setdefault(MF.tile_of(cx_, cz_), []).append(r)
    os.makedirs(os.path.join(OUT, "bld"), exist_ok=True)
    index = {}
    for (tx, ty), rs in sorted(by.items()):
        ox, oz = MF.tile_centre(tx, ty)
        b = bytearray(b"TJB1") + struct.pack("<Iff", len(rs), ox, oz)
        for r in rs:
            flags = r["flags"] | (2 if r["rc"] else 0) | (4 if r["wc"] else 0)
            b += struct.pack("<BBHHBBBB", len(r["pts"]), r["typ"], int(round(r["h"] * 10)), int(round(r["eave"] * 10)), r["roof"], flags, int(min(255, r["levels"] or 0)), 0)
            if r["rc"]: b += bytes(r["rc"])
            if r["wc"]: b += bytes(r["wc"])
            for x, z in r["pts"]: b += struct.pack("<hh", max(-32767, min(32767, int(round((x - ox) * 4)))), max(-32767, min(32767, int(round((z - oz) * 4)))))
        open(os.path.join(OUT, "bld", f"{tx}_{ty}.bin"), "wb").write(bytes(b))
        index[f"{tx}_{ty}"] = len(rs)
    json.dump({"v": 1, "tiles": index}, open(os.path.join(OUT, "bld", "index.json"), "w"))
    print("region buildings", len(recs), "in", len(index), "tiles,", sum(os.path.getsize(os.path.join(OUT, "bld", f"{k}.bin")) for k in index) // 1024, "KB",
          "roofs", {["flat", "gabled", "hipped", "pyramidal", "dome", "skillion", "half-hipped"][k]: v for k, v in sorted(stats.items())})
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
