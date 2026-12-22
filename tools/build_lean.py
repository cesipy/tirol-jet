#!/usr/bin/env python3
"""Estimate the relief displacement ("lean") of buildings and the baked sun-shadow vector in the aerial photos.

Offline tool, Python 3 + Pillow only (no numpy).

THE PROBLEM. In an ordinary (not true) orthophoto a point at height y above the ground shows up displaced by y x L
(L = "lean", world metres per metre of height, east / south components) from its true x/z, and every building casts a
baked sun shadow whose tip lies y x S from the shadowing point (S = "sun", same units). FINDING (2026-12 run): the
Munich DOP is a true orthophoto (L = 0 everywhere sampled) and the Innsbruck basemap.at photo nearly so; Tyrolean
villages show small residual displacements, partly a constant offset between the OSM footprints and the photo. This tool measures L and S from the photos and the game's own
building footprints + heights (data/buildings.js for the Tyrol core, data/bld/*.bin for Bavaria) and writes a small
grid (data/lean.json).

METHOD
  1. Sample areas (AREAS below: Innsbruck, Hall / Absam, Tyrolean villages, Munich districts, ...) are rectangles of z18
     photo tiles (0.405 world m / px). Tiles are fetched once into a disk cache (<= 4 requests in parallel, never again).
  2. Per area the tiles are mosaicked, slightly blurred, and four signed directional Sobel derivatives (E, SE, S, SW) are
     computed (Pillow kernels).
  3. LEAN per building (eave height >= MIN_H, footprint >= MIN_AREA): the outline (outer ring + courtyards) is sampled
     every ~0.8 m, points whose outside neighbour is another building (party walls) are dropped. For every shift d
     score(d) = mean |derivative across the outline normal| at the shifted points.
     Evaluated on a lean grid (+-0.45 m/m, 0.025 steps; d = lean x eave height, since the roof outline is at eave height)
     and stored z-scored per building.
  4. SUN: for every building and candidate S (grid in shadow-per-metre space), the SIGNED derivative (brighter outward) at
     outline points facing away from the sun shifted by S x eave height; stored z-scored per building.
  5. FIELD (250 m cells, buildings within 300 m, Gaussian): the per-building lean maps are summed per eave-height class and
     a joint model is fitted: roof shows at footprint + o + h x L (o = constant footprint-to-photo offset, e.g. OSM traced
     on other imagery; L = lean), by alternating grid search. Spatial hold-out (every 125 m block refitted without its own
     buildings) scores the model on unseen buildings vs. "no displacement"; a sample area whose model does not beat zero
     gets exactly 0 (true orthophoto). Sun = argmax of the summed sun maps within 700 m (tall buildings weighted up).
     Cells without enough buildings are not written (no extrapolation).

USAGE
  python3 tools/build_lean.py --cache DIR [--areas name,name] [--val DIR] [--out data/lean.json] [--jobs 6] [--reuse]
     --cache DIR       tile cache (DIR/bm/<x>_<y>.jpg basemap z18, DIR/dop/<x>_<y>.jpg DOP z18); created if missing
     --extra-cache DIR read-only extra basemap z18 cache with <x>_<y>.jpg files (e.g. an older download)
     --val DIR         write validation crops (PNG) there
     --list            print the sample areas and the number of tiles they need, no downloads
     --work DIR        per-area building results (default <cache>/../work); --reuse skips areas already there
  Full run: ~15 min downloading ~3000 tiles (polite, 4 parallel) + ~1 min analysis (6 processes) + ~1 min field/crops.

OUTPUT data/lean.json  (format: FORMAT_SPARSE below, also stored in the file's "format" key)
"""
import argparse, base64, gzip, json, math, os, struct, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from multiprocessing import Pool

from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mapframe as MF  # noqa: E402

DATA = os.path.join(HERE, "..", "data")
T12 = 360 / 4096 * MF.KX            # z12 tile size in world metres
Z = 18
PX = T12 / 2 ** (Z - 12) / 256      # world metres per z18 pixel (~0.405)
UA = "Mozilla/5.0 (compatible; tile-cache)"
PHOTO_URL = "https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg"

MIN_H = 5.5          # eave height (m) for the lean search
MIN_AREA = 60.0      # footprint area (m^2)
CELL = 1000.0        # field cell size (world m)

FORMAT_SPARSE = (
    "lean.json v1 (tools/build_lean.py). Sparse grid: cell size `cell` world m, origin (x0, z0) = map NW corner (world.X0, "
    "world.Z0), nx x nz cells; cell (i, j) covers x in [x0 + i*cell, x0 + (i+1)*cell), z in [z0 + j*cell, z0 + (j+1)*cell). "
    "Only measured cells are listed: entry e (0 <= e < k.length) is cell k[e] = j*nx + i. "
    "lean[2e], lean[2e+1] = east, south displacement in the photo per metre of height above ground (world m / m). "
    "offset[2e], offset[2e+1] = constant displacement (world m) between the game's footprints and the photo (footprint "
    "registration error, independent of height). The photo shows a point of a building at height y above ground at "
    "(x + offset_e + y*lean_e, z + offset_s + y*lean_s); its ground point at (x + offset_e, z + offset_s). "
    "sun[2e], sun[2e+1] = baked shadow offset per metre of height: the shadow of a point at height y lies at "
    "(x + offset_e + y*sun_e, z + offset_s + y*sun_s). conf[e] (lean + offset) / sunConf[e] 0..1; n[e] = buildings used; "
    "spread[e] = 1.4826 x median distance (m/m) of the single-building lean estimates from the emitted model (measurement "
    "noise + real variation; 0.2-0.4 typical: single buildings are noisy); src[e] 0 = basemap.at, 1 = Bavarian DOP. "
    "Cells not listed: not measured (no correction, or `defaults[src]` at low confidence). `areas` = per sample area "
    "summary: mode 'zero' = the fitted model did not beat 'no displacement' on held-out buildings, so 0 is emitted there "
    "(true orthophoto); holdout = spatial hold-out check (own z-score of held-out buildings at the emitted model `z` vs. "
    "at zero displacement `z0`).")


def ll2tile(lat, lon, z=Z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) / math.pi) / 2 * n


def w2g(x, z):
    """world (x, z) -> global z18 pixel coordinates"""
    s = 2 ** (Z - 12) * 256
    return (MF.FRAME_TX + x / T12) * s, (MF.FRAME_TY + z / T12) * s


def g2w(gx, gy):
    s = 2 ** (Z - 12) * 256
    return (gx / s - MF.FRAME_TX) * T12, (gy / s - MF.FRAME_TY) * T12


# ------------------------------------------------------------------------------------------------ sample areas
# (name, lat, lon, half size in z18 tiles). A 2h x 2h tile block; h = 4 -> 8 x 8 tiles = 830 m.
AREAS = [
    # Tyrol (basemap.at)
    ("absam", 47.2964, 11.5058, 7), ("hall", 47.2809, 11.5078, 7), ("hall_e", 47.2840, 11.5300, 5),
    ("ibk_centre", 47.2683, 11.3933, 6), ("ibk_west", 47.2640, 11.3650, 5), ("ibk_east", 47.2650, 11.4250, 5),
    ("ibk_north", 47.2780, 11.3950, 4), ("ibk_south", 47.2560, 11.3980, 4), ("ibk_olymp", 47.2600, 11.4350, 4),
    ("rum", 47.2869, 11.4580, 4), ("kematen", 47.2560, 11.2700, 4), ("zirl", 47.2738, 11.2397, 4),
    ("schwaz", 47.3480, 11.7080, 5), ("seefeld", 47.3297, 11.1878, 4), ("fulpmes", 47.1476, 11.3497, 4),
    ("matrei", 47.1283, 11.4519, 3), ("wattens", 47.2930, 11.5950, 4), ("volders", 47.2870, 11.5700, 4),
    ("igls", 47.2306, 11.4103, 3),
    # Bavaria (DOP40)
    ("muc_centre", 48.1374, 11.5755, 6), ("muc_maxvorst", 48.1520, 11.5700, 5), ("muc_schwabing", 48.1650, 11.5850, 5),
    ("muc_north", 48.1850, 11.5800, 5), ("muc_east", 48.1300, 11.6200, 5), ("muc_haidhausen", 48.1300, 11.5950, 4),
    ("muc_west", 48.1400, 11.5100, 5), ("muc_pasing", 48.1450, 11.4600, 4), ("muc_south", 48.1100, 11.5500, 5),
    ("muc_sendling", 48.1180, 11.5300, 4), ("muc_neuperlach", 48.1000, 11.6450, 4), ("muc_bogenhausen", 48.1500, 11.6150, 4),
    ("garmisch_mittenwald", 47.4424, 11.2614, 4), ("badtoelz", 47.7604, 11.5579, 4), ("starnberg", 47.9973, 11.3407, 4),
    ("wolfratshausen", 47.9133, 11.4214, 4), ("geretsried", 47.8580, 11.4800, 4),
]


def area_tiles(a):
    _, lat, lon, h = a
    cx, cy = ll2tile(lat, lon)
    cx, cy = int(cx), int(cy)
    return cx - h, cy - h, cx + h - 1, cy + h - 1      # inclusive


# ------------------------------------------------------------------------------------------------ Bavaria mask (like photostream.js)
_BAV = None


def bav_share(tx, ty):
    global _BAV
    if _BAV is None:
        im = Image.open(os.path.join(DATA, "img", "bavaria.png")).convert("L")
        _BAV = (im.size[0], im.size[1], im.tobytes())
    bw, bh, b = _BAV
    P = bw / MF.NX
    s = 2 ** (Z - 12)
    n = 0
    for a in (0.1, 0.5, 0.9):
        for c in (0.1, 0.5, 0.9):
            i = int(((tx + a) / s - MF.X0) * P)
            j = int(((ty + c) / s - MF.Y0) * P)
            if 0 <= i < bw and 0 <= j < bh and b[j * bw + i] > 127: n += 1
    return n / 9


# ------------------------------------------------------------------------------------------------ tile cache
def dop_url(x, y):
    m = lambda t: t / 2 ** Z * 2 * math.pi * 6378137 - math.pi * 6378137
    return ("https://geoservices.bayern.de/od/wms/dop/v1/dop40?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c"
            f"&STYLES=&SRS=EPSG:3857&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg&BBOX={m(x)},{-m(y + 1)},{m(x + 1)},{-m(y)}")


class Tiles:
    def __init__(self, cache, extra=None):
        self.cache, self.extra = cache, extra
        for s in ("bm", "dop"): os.makedirs(os.path.join(cache, s), exist_ok=True)
        self.fetched = 0

    def path(self, src, x, y):
        if src == "bm" and self.extra:
            p = os.path.join(self.extra, f"{x}_{y}.jpg")
            if os.path.exists(p): return p
        return os.path.join(self.cache, src, f"{x}_{y}.jpg")

    def _get(self, job):
        src, x, y = job
        p = self.path(src, x, y)
        if os.path.exists(p): return True
        url = dop_url(x, y) if src == "dop" else PHOTO_URL.format(z=Z, x=x, y=y)
        for attempt in range(3):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=40) as r:
                    b = r.read()
                if not b.startswith(b"\xff\xd8"): return False
                with open(p + ".part", "wb") as f: f.write(b)
                os.replace(p + ".part", p)
                self.fetched += 1
                return True
            except Exception:
                time.sleep(2 + 3 * attempt)
        return False

    def ensure(self, jobs):
        todo = [j for j in jobs if not os.path.exists(self.path(*j))]
        if todo:
            print(f"  fetching {len(todo)} tiles", flush=True)
            with ThreadPoolExecutor(4) as ex: ok = list(ex.map(self._get, todo))
            if not all(ok): print(f"  {ok.count(False)} tiles failed", flush=True)


def area_source(a):
    x0, y0, x1, y1 = area_tiles(a)
    return "dop" if bav_share((x0 + x1) // 2, (y0 + y1) // 2) >= 0.5 else "bm"


# ------------------------------------------------------------------------------------------------ buildings
def poly_area(p):
    a = 0.0
    for i in range(len(p)):
        x0, z0 = p[i - 1]; x1, z1 = p[i]
        a += x0 * z1 - x1 * z0
    return a / 2


def load_core():
    s = open(os.path.join(DATA, "buildings.js")).read()
    def grab(k):
        i = s.index(k + ":'") + len(k) + 2
        return base64.b64decode(s[i:s.index("'", i)])
    d, e = grab("data"), grab("ext")
    n = int(s[s.index("n:") + 2:s.index(",", s.index("n:"))])
    out, o, q = [], 0, 0
    for _ in range(n):
        np_, h8, typ = d[o], d[o + 1], d[o + 2]; o += 3
        pts = [struct.unpack_from("<hh", d, o + 4 * i) for i in range(np_)]; o += 4 * np_
        h, eave = struct.unpack_from("<HH", e, q); roof, flags, levels = e[q + 4], e[q + 5], e[q + 6]; q += 8
        if flags & 2: q += 3
        if flags & 4: q += 3
        out.append(dict(pts=[(float(x), float(z)) for x, z in pts], holes=[], h=h / 10, eave=eave / 10, roof=roof,
                        flags=flags, typ=typ, lod2=False))
    return out


def load_region_tile(tx, ty):
    p = os.path.join(DATA, "bld", f"{tx}_{ty}.bin")
    if not os.path.exists(p): return []
    u = open(p, "rb").read()
    if u[:2] == b"\x1f\x8b": u = gzip.decompress(u)
    assert u[:4] == b"TJB3", u[:4]
    n, ox, oz = struct.unpack_from("<Iff", u, 4)
    o = 16
    def vu():
        nonlocal o
        v = s = 0
        while True:
            c = u[o]; o += 1
            v |= (c & 127) << s; s += 7
            if not c & 128: return v
    def vs():
        v = vu(); return (v >> 1) ^ -(v & 1)
    out = []
    for _ in range(n):
        np_ = vu(); typ = u[o]; o += 1; hd = vu(); h = hd / 10; eave = (hd - vs()) / 10
        roof = u[o]; flags = u[o + 1]; o += 2; vu(); nh = vu()
        if flags & 2: o += 3
        if flags & 4: o += 3
        px = pz = 0
        def ring(k):
            nonlocal px, pz
            r = []
            for _ in range(k):
                px += vs(); pz += vs(); r.append((ox + px / 4, oz + pz / 4))
            return r
        pts = ring(np_)
        holes = [ring(vu()) for _ in range(nh)]
        if flags & 128:
            vs(); nv = vu()
            if nv:
                for _ in range(nv): vs(); vs(); vs()
                for _ in range(vu()):
                    for _ in range(vu()):
                        kk = vu()
                        for _ in range(kk): vs()
                        o += (kk + 3) >> 2
        out.append(dict(pts=pts, holes=holes, h=h, eave=eave, roof=roof, flags=flags, typ=typ, lod2=bool(flags & 128)))
    return out


_CORE = None


def buildings_in(gx0, gy0, gx1, gy1):
    """buildings whose bbox intersects the global z18 pixel rectangle"""
    global _CORE
    x0, z0 = g2w(gx0, gy0); x1, z1 = g2w(gx1, gy1)
    res = []
    cands = []
    if z1 > MF.CORE_MZ0:
        if _CORE is None: _CORE = load_core()
        cands += _CORE
    if z0 < MF.CORE_MZ0:
        a = MF.tile_of(x0, z0); b = MF.tile_of(x1, z1)
        for tx in range(a[0], b[0] + 1):
            for ty in range(a[1], b[1] + 1):
                if ty < MF.CORE_Y0: cands += load_region_tile(tx, ty)
    for b in cands:
        xs = [p[0] for p in b["pts"]]; zs = [p[1] for p in b["pts"]]
        if max(xs) < x0 or min(xs) > x1 or max(zs) < z0 or min(zs) > z1: continue
        res.append(b)
    return res


# ------------------------------------------------------------------------------------------------ image analysis
K_DIR = [(1, 0), (0.7071, 0.7071), (0, 1), (-0.7071, 0.7071)]    # derivative directions (image x = east, y = south)
# (Pillow's Kernel filter runs the rows bottom-up: these give +derivative towards E, SE, S, SW as checked on ramps)
SOBEL = [(-1, 0, 1, -2, 0, 2, -1, 0, 1), (0, 1, 2, -1, 0, 1, -2, -1, 0), (1, 2, 1, 0, 0, 0, -1, -2, -1), (2, 1, 0, 1, 0, -1, 0, -1, -2)]


class Mosaic:
    def __init__(self, tiles, src, tx0, ty0, tx1, ty1):
        self.tx0, self.ty0 = tx0, ty0
        self.W, self.H = (tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256
        rgb = Image.new("RGB", (self.W, self.H), (255, 255, 255))
        self.missing = 0
        for ty in range(ty0, ty1 + 1):
            for tx in range(tx0, tx1 + 1):
                p = tiles.path(src, tx, ty)
                try: rgb.paste(Image.open(p).convert("RGB"), ((tx - tx0) * 256, (ty - ty0) * 256))
                except Exception: self.missing += 1
        self.rgb = rgb
        g = rgb.convert("L").filter(ImageFilter.GaussianBlur(1.0))
        self.gray = g.tobytes()
        self.D = [g.filter(ImageFilter.Kernel((3, 3), k, scale=4, offset=128)).tobytes() for k in SOBEL]
        self.A = [bytes(abs(v - 128) for v in d) for d in self.D]
        # no-data (white) mask
        self.white = rgb.convert("L").point(lambda v: 255 if v >= 250 else 0).filter(ImageFilter.MaxFilter(5)).tobytes()

    def to_px(self, x, z):
        gx, gy = w2g(x, z)
        return gx - self.tx0 * 256, gy - self.ty0 * 256


def outline_points(b, M, occ, step_m=0.8):
    """sample points on the outline: (ix, iy, k, sign, nx, ny) with the outward normal; drops points next to another
    building (occ = occupancy bytes of all OTHER footprints in the mosaic)"""
    W = M.W
    out = []
    rings = [(b["pts"], 1)] + [(h, -1) for h in b["holes"]]
    for ring, kind in rings:
        a = poly_area(ring)
        if abs(a) < 1e-6: continue
        orient = 1 if a > 0 else -1      # a > 0: clockwise on screen (x east, z south) -> outward normal = (dz, -dx) / L
        n = len(ring)
        for i in range(n):
            x0, z0 = ring[i]; x1, z1 = ring[(i + 1) % n]
            dx, dz = x1 - x0, z1 - z0
            L = math.hypot(dx, dz)
            if L < 2.0: continue
            nx, nz = dz / L * orient * kind, -dx / L * orient * kind
            m = int((L - 1.2) / step_m)
            for j in range(m + 1):
                t = (0.6 + j * step_m) / L
                x, z = x0 + dx * t, z0 + dz * t
                px, py = M.to_px(x, z)
                ox, oy = M.to_px(x + nx * 1.6, z + nz * 1.6)
                ix, iy = int(round(px)), int(round(py))
                jx, jy = int(round(ox)), int(round(oy))
                if not (0 <= jx < W and 0 <= jy < M.H) or occ[jy * W + jx]: continue
                # nearest of 8 directions
                ang = math.atan2(nz, nx)
                kk = int(round(ang / (math.pi / 4))) % 8
                k, sg = (kk, 1) if kk < 4 else (kk - 4, -1)
                out.append((ix, iy, k, sg, nx, nz))
    return out


# lean candidates (per metre of eave height): east, south
LSTEP = 0.025
LEAN_GRID = [(i * LSTEP, j * LSTEP) for j in range(-18, 19) for i in range(-18, 19)]


def zscore(v):
    m = sum(v) / len(v)
    sd = math.sqrt(sum((a - m) ** 2 for a in v) / len(v)) + 1e-6
    return [round((a - m) / sd, 2) for a in v]


def lean_map(pts, M, h):
    """mean |derivative across the outline| at the outline shifted by lean x h, per LEAN_GRID candidate (z-scored), and
    the raw score at the best candidate / at zero; None if the window leaves the mosaic"""
    W, H = M.W, M.H
    groups = [[], [], [], []]
    for ix, iy, k, sg, nx, ny in pts: groups[k].append(iy * W + ix)
    A = M.A
    R = int(math.ceil(18 * LSTEP * h / PX)) + 1
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    if min(xs) - R < 0 or min(ys) - R < 0 or max(xs) + R >= W or max(ys) + R >= H: return None
    npt = len(pts)
    cache = {}
    out = []
    hp = h / PX
    for lx, ly in LEAN_GRID:
        dx, dy = int(round(lx * hp)), int(round(ly * hp))
        v = cache.get((dx, dy))
        if v is None:
            off = dy * W + dx
            v = 0
            for k in range(4):
                g = groups[k]
                if g:
                    a = A[k]
                    v += sum([a[i + off] for i in g])
            v = cache[(dx, dy)] = v / npt
        out.append(v)
    return out


# shadow candidates (per metre of height): east sx, south sz
SUN_GRID = [(sx / 10, sz / 10) for sz in range(-30, 7, 1) for sx in range(-30, 31, 1) if math.hypot(sx, sz) <= 30 and math.hypot(sx, sz) >= 2]


def sun_map(pts, M, h):
    """normalised signed-edge score per SUN_GRID candidate (list of floats) or None"""
    W, H = M.W, M.H
    D = M.D
    out = []
    hp = h / PX
    for sx, sz in SUN_GRID:
        L = math.hypot(sx, sz)
        ux, uz = sx / L, sz / L
        dx, dy = int(round(sx * hp)), int(round(sz * hp))
        s = 0; c = 0
        for ix, iy, k, sg, nx, ny in pts:
            if nx * ux + ny * uz < 0.5: continue
            x, y = ix + dx, iy + dy
            if 0 <= x < W and 0 <= y < H:
                s += sg * (D[k][y * W + x] - 128); c += 1
        out.append(s / c if c >= 6 else 0.0)
    m = sum(out) / len(out)
    sd = math.sqrt(sum((v - m) ** 2 for v in out) / len(out)) + 1e-6
    return [(v - m) / sd for v in out]


def occupancy(M, blds):
    im = Image.new("L", (M.W, M.H), 0)
    dr = ImageDraw.Draw(im)
    for b in blds:
        dr.polygon([M.to_px(x, z) for x, z in b["pts"]], fill=255)
        for hole in b["holes"]: dr.polygon([M.to_px(x, z) for x, z in hole], fill=0)
    return im


def analyse_area(args):
    a, cache, extra = args
    name = a[0]
    tiles = Tiles(cache, extra)
    src = area_source(a)
    tx0, ty0, tx1, ty1 = area_tiles(a)
    M = Mosaic(tiles, src, tx0, ty0, tx1, ty1)
    if M.missing > 0.2 * (tx1 - tx0 + 1) * (ty1 - ty0 + 1): return name, src, []
    blds = buildings_in(tx0 * 256, ty0 * 256, (tx1 + 1) * 256, (ty1 + 1) * 256)
    occ_all = occupancy(M, blds)
    res = []
    for bi, b in enumerate(blds):
        he = b["eave"] if b["eave"] > 0 else b["h"]
        if he < MIN_H or b["h"] > 120: continue
        area = abs(poly_area(b["pts"])) - sum(abs(poly_area(hh)) for hh in b["holes"])
        if area < MIN_AREA: continue
        # occupancy of the OTHER buildings: everything minus this one
        others = occ_all.copy()
        dr = ImageDraw.Draw(others)
        dr.polygon([M.to_px(x, z) for x, z in b["pts"]], fill=0)
        occ = others.tobytes()
        pts = outline_points(b, M, occ)
        if len(pts) < 24: continue
        # skip buildings near no-data
        if any(M.white[p[1] * M.W + p[0]] for p in pts[::5] if 0 <= p[0] < M.W and 0 <= p[1] < M.H): continue
        lm = lean_map(pts, M, he)
        if lm is None: continue
        sm = sun_map(pts, M, he)
        cx = sum(p[0] for p in b["pts"]) / len(b["pts"]); cz = sum(p[1] for p in b["pts"]) / len(b["pts"])
        kb = max(range(len(lm)), key=lm.__getitem__)
        srt = sorted(lm); med = srt[len(srt) // 2]; mad = sorted(abs(v - med) for v in lm)[len(lm) // 2] + 1e-6
        s0 = lm[len(lm) // 2]
        res.append(dict(area=name, src=src, x=round(cx, 1), z=round(cz, 1), h=b["h"], he=he, lod2=b["lod2"],
                        laser=bool(b["flags"] & 1), n=len(pts), le=LEAN_GRID[kb][0], ls=LEAN_GRID[kb][1],
                        sc=round(lm[kb], 2), s0=round(s0, 2), qc=round((lm[kb] - med) / (1.4826 * mad), 2),
                        lmap=zscore(lm), sun=[round(v, 2) for v in sm], pts=b["pts"], holes=b["holes"]))
    return name, src, res


# ------------------------------------------------------------------------------------------------ validation crops
def crop_png(path, M, b, lean, sun, own=None, scale=3, label=""):
    """side by side: photo | photo + red true footprint, green footprint shifted by lean x eave height, blue shadow outline
    (footprint swept by sun x eave height), yellow (thin) = this building's own estimate"""
    he = b["he"]
    ring = b["pts"]
    xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
    ext = [(x + dx, z + dz) for x, z in ring for dx, dz in ((0, 0), (lean[0] * he, lean[1] * he), (sun[0] * he, sun[1] * he))]
    x0 = min(p[0] for p in ext) - 8; x1 = max(p[0] for p in ext) + 8
    z0 = min(p[1] for p in ext) - 8; z1 = max(p[1] for p in ext) + 8
    p0 = M.to_px(x0, z0); p1 = M.to_px(x1, z1)
    box = (max(0, int(p0[0])), max(0, int(p0[1])), min(M.W, int(p1[0]) + 1), min(M.H, int(p1[1]) + 1))
    c = M.rgb.crop(box)
    w, h = c.size
    c = c.resize((w * scale, h * scale), Image.BICUBIC)
    over = c.copy()
    dr = ImageDraw.Draw(over)
    def P(x, z, dx=0.0, dz=0.0):
        px, py = M.to_px(x + dx, z + dz)
        return ((px - box[0]) * scale, (py - box[1]) * scale)
    def poly(r, dx, dz, col, wd):
        q = [P(x, z, dx, dz) for x, z in r]
        dr.line(q + [q[0]], fill=col, width=wd)
    # shadow outline: hull of the footprint and the footprint shifted by sun * he
    sh = convex_hull([(x, z) for x, z in ring] + [(x + sun[0] * he, z + sun[1] * he) for x, z in ring])
    poly(sh, 0, 0, (40, 90, 255), 2)
    poly(ring, 0, 0, (255, 30, 30), 2)
    if own: poly(ring, own[0] * he, own[1] * he, (255, 230, 0), 1)
    poly(ring, lean[0] * he, lean[1] * he, (0, 255, 60), 2)
    lines = label.split("\n")
    top = 4 + 12 * len(lines)
    out = Image.new("RGB", (max(2 * w * scale + 6, 560), h * scale + top), (0, 0, 0))
    out.paste(c, (0, top)); out.paste(over, (w * scale + 6, top))
    for i, t in enumerate(lines): ImageDraw.Draw(out).text((3, 2 + 12 * i), t, fill=(255, 255, 255))
    out.save(path)


def convex_hull(P):
    P = sorted(set(P))
    if len(P) < 3: return P
    def cross(o, a, b): return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lo, hi = [], []
    for p in P:
        while len(lo) >= 2 and cross(lo[-2], lo[-1], p) <= 0: lo.pop()
        lo.append(p)
    for p in reversed(P):
        while len(hi) >= 2 and cross(hi[-2], hi[-1], p) <= 0: hi.pop()
        hi.append(p)
    return lo[:-1] + hi[:-1]


# ------------------------------------------------------------------------------------------------ field
LCELL = 250.0        # lean grid cell (world m)
LR = 300.0           # lean neighbourhood radius (Gaussian sigma = LR / 2)
SR = 700.0           # sun neighbourhood radius
MIN_W = 6.0          # minimum summed weight (~ buildings) for a lean cell
ZERO_MARGIN = 0.1    # an area's fitted model must beat "no displacement" by this mean held-out z-score, else 0 is emitted


BW_POW = float(os.environ.get("LEAN_BW_POW", "1"))


def bweight(r):
    return (min(r["he"], 30.0 if BW_POW > 1 else 20.0) / 10.0) ** BW_POW


def argmax_refined(acc, grid, step):
    """argmax of a map over a regular 2D grid + parabolic refinement"""
    kb = max(range(len(acc)), key=acc.__getitem__)
    gx, gy = grid[kb]
    idx = {g: k for k, g in enumerate(grid)}
    def para(m, c, p):
        den = m - 2 * c + p
        return 0.0 if den >= 0 else max(-0.5, min(0.5, 0.5 * (m - p) / den))
    def nb(dx, dy):
        k = idx.get((round(gx + dx * step, 4), round(gy + dy * step, 4)))
        return acc[k] if k is not None else None
    ox = oy = 0.0
    a, b = nb(-1, 0), nb(1, 0)
    if a is not None and b is not None: ox = para(a, acc[kb], b)
    a, b = nb(0, -1), nb(0, 1)
    if a is not None and b is not None: oy = para(a, acc[kb], b)
    return (gx + ox * step, gy + oy * step), acc[kb]


def median(v):
    v = sorted(v); n = len(v)
    return 0.0 if not n else (v[n // 2] if n % 2 else 0.5 * (v[n // 2 - 1] + v[n // 2]))


HBINS = [5.5, 7.0, 9.0, 12.0, 18.0, 30.0, 1e9]    # eave-height classes for the joint offset + lean fit
NG = 37                                             # LEAN_GRID is NG x NG, LSTEP apart, centred on 0
OSTEP, OMAX = 0.25, 8                               # footprint offset grid: +-2 m in 0.25 m steps
OG = [(i * OSTEP, j * OSTEP) for j in range(-OMAX, OMAX + 1) for i in range(-OMAX, OMAX + 1)]
if os.environ.get("LEAN_NO_OFFSET"): OG = [(0.0, 0.0)]          # (experiment: lean-only model)


def node(le, ls):
    i = int(round(le / LSTEP)) + NG // 2; j = int(round(ls / LSTEP)) + NG // 2
    return j * NG + i if 0 <= i < NG and 0 <= j < NG else -1


def hbin(he):
    for k in range(len(HBINS) - 1):
        if he < HBINS[k + 1]: return k
    return len(HBINS) - 2


def fit_model(bins):
    """bins = [(acc map over LEAN_GRID (weighted z-scores, already / total weight), mean eave height)]. Model: the roof of a
    building with eave height h shows at footprint + o + h * L (o = footprint-to-photo offset, m; L = lean). Score =
    sum over bins of acc[node(L + o / h)]. Alternating grid search from two starts. Returns (L, o, score, score0, scoreL)."""
    def total(L, o):
        s = 0.0
        for acc, h in bins:
            k = node(L[0] + o[0] / h, L[1] + o[1] / h)
            if k >= 0: s += acc[k]
        return s
    best = None
    starts = [(0.0, 0.0)]
    oo = max(OG, key=lambda o: total((0.0, 0.0), o))
    if oo != (0.0, 0.0): starts.append(oo)
    for o in starts:
        L = (0.0, 0.0)
        for _ in range(5):
            L2 = max(LEAN_GRID, key=lambda l: total(l, o))
            o2 = max(OG, key=lambda q: total(L2, q))
            if L2 == L and o2 == o: break
            L, o = L2, o2
        sc = total(L, o)
        if best is None or sc > best[2]: best = (L, o, sc)
    L, o, sc = best
    return L, o, sc, total((0.0, 0.0), (0.0, 0.0)), total(max(LEAN_GRID, key=lambda l: total(l, (0.0, 0.0))), (0.0, 0.0))


def build_field(res, areas, out, val, tiles, work):
    SG = [(round(a, 4), round(b, 4)) for a, b in SUN_GRID]
    nL, nS = len(LEAN_GRID), len(SG)
    nb = len(HBINS) - 1
    nx = int(math.ceil(MF.WM / LCELL)); nz = int(math.ceil(MF.DM / LCELL))
    # pre-summed maps per sub-cell (SUB m) and eave-height class: every building is added once
    SUB = LCELL / 2
    sub = {}
    for r in res:
        c = (int((r["x"] - MF.MX0) // SUB), int((r["z"] - MF.MZ0) // SUB))
        if c not in sub:
            sub[c] = dict(L=[[0.0] * nL for _ in range(nb)], hw=[[0.0, 0.0] for _ in range(nb)], S=[0.0] * nS, sw=0.0, b=[])
        e = sub[c]; w = bweight(r); hb = hbin(r["he"]); a = e["L"][hb]; m = r["lmap"]
        for k in range(nL): a[k] += w * m[k]
        e["hw"][hb][0] += w * r["he"]; e["hw"][hb][1] += w
        ws = min(r["he"], 25.0) / 10.0      # sun: tall buildings dominate (a footprint offset biases short ones)
        a = e["S"]; m = r["sun"]
        for k in range(nS): a[k] += ws * m[k]
        e["sw"] += ws; e["b"].append(r)
    def near_sub(cx, cz, R, skip=None):
        m = int(math.ceil(R / SUB)) + 1
        i0 = int((cx - MF.MX0) // SUB); j0 = int((cz - MF.MZ0) // SUB)
        o = []
        for jj in range(j0 - m, j0 + m + 1):
            for ii in range(i0 - m, i0 + m + 1):
                if (ii, jj) not in sub or (ii, jj) == skip: continue
                sx, sz = MF.MX0 + (ii + 0.5) * SUB, MF.MZ0 + (jj + 0.5) * SUB
                d2 = (sx - cx) ** 2 + (sz - cz) ** 2
                if d2 <= R * R: o.append(((ii, jj), math.exp(-d2 / (2 * (R / 2) ** 2))))
        return o
    def lean_fit(cx, cz, skip=None):
        used = near_sub(cx, cz, LR, skip)
        accs = [[0.0] * nL for _ in range(nb)]; hw = [[0.0, 0.0] for _ in range(nb)]
        for c, g in used:
            e = sub[c]
            for b in range(nb):
                if e["hw"][b][1]:
                    a, s_ = accs[b], e["L"][b]
                    for k in range(nL): a[k] += g * s_[k]
                    hw[b][0] += g * e["hw"][b][0]; hw[b][1] += g * e["hw"][b][1]
        tw = sum(h[1] for h in hw)
        if tw < MIN_W: return None
        bins = [([v / tw for v in accs[b]], hw[b][0] / hw[b][1]) for b in range(nb) if hw[b][1] > 0]
        hs = [(hw[b][0] / hw[b][1], hw[b][1]) for b in range(nb) if hw[b][1] > 0]
        hm = sum(h * w for h, w in hs) / tw
        hsd = math.sqrt(sum(w * (h - hm) ** 2 for h, w in hs) / tw)
        L, o, sc, sc0, scL = fit_model(bins)
        return dict(L=L, o=o, sc=sc, sc0=sc0, scL=scL, tw=tw, used=used, hsd=hsd)
    # cells to evaluate: centres inside an area
    cells = {}
    for a in areas:
        x0, y0, x1, y1 = area_tiles(a)
        wx0, wz0 = g2w(x0 * 256, y0 * 256); wx1, wz1 = g2w((x1 + 1) * 256, (y1 + 1) * 256)
        for j in range(int((wz0 - MF.MZ0) // LCELL), int((wz1 - MF.MZ0) // LCELL) + 1):
            for i in range(int((wx0 - MF.MX0) // LCELL), int((wx1 - MF.MX0) // LCELL) + 1):
                cx, cz = MF.MX0 + (i + 0.5) * LCELL, MF.MZ0 + (j + 0.5) * LCELL
                if wx0 <= cx <= wx1 and wz0 <= cz <= wz1: cells[(i, j)] = (a[0], area_source(a))
    F = {}
    t0 = time.time()
    for (i, j), (an, src) in cells.items():
        cx, cz = MF.MX0 + (i + 0.5) * LCELL, MF.MZ0 + (j + 0.5) * LCELL
        R = lean_fit(cx, cz)
        if R is None: continue
        L, o = R["L"], R["o"]
        dev = [math.hypot(r["le"] - (L[0] + o[0] / r["he"]), r["ls"] - (L[1] + o[1] / r["he"]))
               for c, g in R["used"] if g > 0.3 for r in sub[c]["b"]]
        sused = near_sub(cx, cz, SR)
        sacc = [0.0] * nS; stw = 0.0; sn = 0
        for c, g in sused:
            e = sub[c]; stw += g * e["sw"]; sn += len(e["b"])
            for k in range(nS): sacc[k] += g * e["S"][k]
        (se, ss), spk = argmax_refined([v / stw for v in sacc], SG, 0.1)
        F[(i, j)] = dict(area=an, src=src, le=L[0], ls=L[1], oe=o[0], os=o[1], pk=R["sc"], pk0=R["sc0"], pkL=R["scL"],
                         n=sum(len(sub[c]["b"]) for c, g in R["used"]), tw=R["tw"], hsd=R["hsd"],
                         spread=1.4826 * median(dev), se=se, ss=ss, spk=spk, sn=sn)
    print(f"  field: {len(F)} cells, {time.time() - t0:.0f} s", flush=True)
    # ---- spatial hold-out check: for every sub-cell, refit its lean cell WITHOUT that sub-cell (125 m block) and score
    # the held-out buildings' own maps at the predicted displacement, vs. no correction (0) and vs. lean without offset
    stats = {}
    loo = {}
    for c, e in sub.items():
        cx, cz = MF.MX0 + (c[0] + 0.5) * SUB, MF.MZ0 + (c[1] + 0.5) * SUB
        i = int((cx - MF.MX0) // LCELL); j = int((cz - MF.MZ0) // LCELL)
        if (i, j) not in F: continue
        R = lean_fit(MF.MX0 + (i + 0.5) * LCELL, MF.MZ0 + (j + 0.5) * LCELL, skip=c)
        if R is None: continue
        L, o = R["L"], R["o"]
        for r in e["b"]:
            m = r["lmap"]
            kf = node(L[0] + o[0] / r["he"], L[1] + o[1] / r["he"]); k0 = node(0, 0)
            if kf < 0: continue
            loo[id(r)] = (L, o)
            st = stats.setdefault(r["area"], dict(n=0, z=0.0, z0=0.0, better=0, near_f=0, near_0=0, nt=0, zt=0.0, z0t=0.0))
            st["n"] += 1; st["z"] += m[kf]; st["z0"] += m[k0]; st["better"] += m[kf] > m[k0]
            if r["he"] >= 12: st["nt"] += 1; st["zt"] += m[kf]; st["z0t"] += m[k0]
            pe, ps = L[0] + o[0] / r["he"], L[1] + o[1] / r["he"]
            st["near_f"] += math.hypot(r["le"] - pe, r["ls"] - ps) <= 0.1
            st["near_0"] += math.hypot(r["le"], r["ls"]) <= 0.1
    # ---- model selection per sample area: where the fitted model does not predict held-out buildings better than "no
    # displacement at all" (true orthophoto areas, e.g. all of Munich), emit exactly zero lean and offset
    for name, st in stats.items():
        st["mode"] = "fit" if st["n"] and (st["z"] - st["z0"]) / st["n"] > ZERO_MARGIN else "zero"
    for c, f in F.items():
        st = stats.get(f["area"], {})
        f["mode"] = st.get("mode", "fit")
        if f["mode"] == "zero":
            f["le"] = f["ls"] = f["oe"] = f["os"] = 0.0
            f["spread"] = 1.4826 * median([math.hypot(r["le"], r["ls"]) for cc, g in near_sub(
                MF.MX0 + (c[0] + 0.5) * LCELL, MF.MZ0 + (c[1] + 0.5) * LCELL, LR) if g > 0.3 for r in sub[cc]["b"]])
    # ---- confidence
    for c, f in F.items():
        st = stats.get(f["area"], {})
        cv = (st["z" if f["mode"] == "fit" else "z0"] / st["n"]) if st.get("n") else 0.0   # held-out buildings' own z at the emitted shift
        q_peak = max(0.0, min(1.0, ((f["pk"] if f["mode"] == "fit" else f["pk0"]) - 0.5) / 1.0))
        q_n = max(0.0, min(1.0, f["tw"] / 25.0))
        q_cv = max(0.0, min(1.0, (cv - 0.2) / 1.0))
        q_h = max(0.0, min(1.0, (f["hsd"] - 1.0) / 3.0)) if f["mode"] == "fit" else 1.0   # offset vs lean needs a spread of heights
        q_sp = max(0.0, min(1.0, (0.35 - f["spread"]) / 0.2))
        f["conf"] = round(q_peak * q_n * q_cv * q_h * (0.5 + 0.5 * q_sp), 3)
        f["sconf"] = round(max(0.0, min(1.0, (f["spk"] - 0.3) / 1.2)) * max(0.0, min(1.0, f["sn"] / 30)), 3)
    # ---- defaults per photo source (median over the cells with some confidence)
    defaults = {}
    for src in ("bm", "dop"):
        fs = [f for f in F.values() if f["src"] == src and f["conf"] > 0.2]
        if fs:
            defaults[src] = dict(lean=[round(median([f["le"] for f in fs]), 3), round(median([f["ls"] for f in fs]), 3)],
                                 sun=[round(median([f["se"] for f in fs]), 3), round(median([f["ss"] for f in fs]), 3)],
                                 cells=len(fs))
    keys = sorted(F, key=lambda c: (c[1], c[0]))
    q = lambda v: round(v, 3)
    doc = dict(v=1, format=FORMAT_SPARSE, cell=LCELL, x0=round(MF.MX0, 3), z0=round(MF.MZ0, 3), nx=nx, nz=nz,
               k=[j * nx + i for i, j in keys],
               lean=[q(v) for c in keys for v in (F[c]["le"], F[c]["ls"])],
               offset=[q(v) for c in keys for v in (F[c]["oe"], F[c]["os"])],
               sun=[q(v) for c in keys for v in (F[c]["se"], F[c]["ss"])],
               conf=[F[c]["conf"] for c in keys], sunConf=[F[c]["sconf"] for c in keys],
               n=[F[c]["n"] for c in keys], spread=[q(F[c]["spread"]) for c in keys],
               src=[0 if F[c]["src"] == "bm" else 1 for c in keys],
               defaults=defaults, areas={})
    for a in areas:
        fs = [F[c] for c in keys if F[c]["area"] == a[0]]
        st = stats.get(a[0], {})
        if not fs: continue
        n = st.get("n", 0)
        doc["areas"][a[0]] = dict(
            src=area_source(a), mode=st.get("mode", "fit"), cells=len(fs), buildings=sum(1 for r in res if r["area"] == a[0]),
            lean=[q(median([f["le"] for f in fs])), q(median([f["ls"] for f in fs]))],
            leanRange=[[q(min(f["le"] for f in fs)), q(max(f["le"] for f in fs))], [q(min(f["ls"] for f in fs)), q(max(f["ls"] for f in fs))]],
            offset=[q(median([f["oe"] for f in fs])), q(median([f["os"] for f in fs]))],
            sun=[q(median([f["se"] for f in fs])), q(median([f["ss"] for f in fs]))],
            sunRange=[[q(min(f["se"] for f in fs)), q(max(f["se"] for f in fs))], [q(min(f["ss"] for f in fs)), q(max(f["ss"] for f in fs))]],
            conf=q(median([f["conf"] for f in fs])), sunConf=q(median([f["sconf"] for f in fs])),
            spread=q(median([f["spread"] for f in fs])),
            holdout=dict(n=n, z=q(st["z"] / n) if n else None, z0=q(st["z0"] / n) if n else None,
                         better=q(st["better"] / n) if n else None, ownNearModel=q(st["near_f"] / n) if n else None,
                         ownNearZero=q(st["near_0"] / n) if n else None, nTall=st.get("nt", 0),
                         zTall=q(st["zt"] / st["nt"]) if st.get("nt") else None, z0Tall=q(st["z0t"] / st["nt"]) if st.get("nt") else None))
    with open(out, "w") as fh: json.dump(doc, fh, separators=(",", ":"))
    print(f"wrote {out}: {len(keys)} cells, {os.path.getsize(out) / 1024:.0f} KB")
    print(f"{'area':20s} src mode cells  bld  lean(e,s)      lean range e | s             offset(m)     sun(e,s)     "
          f"conf sconf sprd | hold-out n  z   z0  better nearModel nearZero")
    for name, d in doc["areas"].items():
        Hd = d["holdout"]
        print(f"{name:20s} {d['src']:3s} {d['mode']:4s} {d['cells']:4d} {d['buildings']:5d} ({d['lean'][0]:+.3f},{d['lean'][1]:+.3f}) "
              f"[{d['leanRange'][0][0]:+.2f},{d['leanRange'][0][1]:+.2f}]|[{d['leanRange'][1][0]:+.2f},{d['leanRange'][1][1]:+.2f}] "
              f"({d['offset'][0]:+.2f},{d['offset'][1]:+.2f}) ({d['sun'][0]:+.2f},{d['sun'][1]:+.2f}) "
              f"{d['conf']:.2f} {d['sunConf']:.2f} {d['spread']:.2f} | {Hd['n']} {Hd['z']} {Hd['z0']} {Hd['better']} {Hd['ownNearModel']} {Hd['ownNearZero']} | tall {Hd['nTall']} {Hd['zTall']} {Hd['z0Tall']}")
    json.dump({f"{i},{j}": f for (i, j), f in F.items()}, open(os.path.join(work, "field_cells.json"), "w"))
    if val: validation(res, F, loo, areas, val, tiles)


def field_at(F, x, z):
    i = int((x - MF.MX0) // LCELL); j = int((z - MF.MZ0) // LCELL)
    return F.get((i, j))


VAL_AREAS = ["absam", "hall", "ibk_centre", "ibk_south", "ibk_east", "schwaz", "seefeld", "fulpmes", "volders", "zirl",
             "muc_centre", "muc_north", "muc_south", "muc_east", "muc_west", "muc_neuperlach", "badtoelz",
             "garmisch_mittenwald", "starnberg"]


def validation(res, F, loo, areas, val, tiles, per_area=2):
    os.makedirs(val, exist_ok=True)
    byname = {a[0]: a for a in areas}
    for name in VAL_AREAS:
        if name not in byname: continue
        a = byname[name]
        # unbiased pick: the tallest buildings with a long free outline (not by agreement with the field)
        cand = [r for r in res if r["area"] == name and id(r) in loo and r["n"] >= 60 and field_at(F, r["x"], r["z"])]
        cand.sort(key=lambda r: -r["he"])
        pick = []
        for r in cand:
            if all(math.hypot(r["x"] - p["x"], r["z"] - p["z"]) > 150 for p in pick): pick.append(r)
            if len(pick) >= per_area: break
        if not pick: continue
        M = Mosaic(tiles, area_source(a), *area_tiles(a))
        for k, r in enumerate(pick):
            f = field_at(F, r["x"], r["z"])
            L, o = loo[id(r)]
            if f["mode"] == "zero": L, o = (0.0, 0.0), (0.0, 0.0)
            he = r["he"]
            shift = (L[0] + o[0] / he, L[1] + o[1] / he)      # crop_png shifts the footprint by shift x eave height
            crop_png(os.path.join(val, f"{name}_{k}.png"), M, r, shift, (f["se"], f["ss"]), own=(r["le"], r["ls"]),
                     label=f"{name}#{k} eave {he:.1f} m  red: footprint  area mode: {f['mode']}\ngreen: {'hold-out model' if f['mode'] == 'fit' else 'emitted (zero)'} lean ({L[0]:+.2f},{L[1]:+.2f}) + offset "
                           f"({o[0]:+.2f},{o[1]:+.2f}) m\nyellow: own best ({r['le']:+.2f},{r['ls']:+.2f})  blue: sun ({f['se']:+.2f},{f['ss']:+.2f})")


# ------------------------------------------------------------------------------------------------ driver
def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--cache", required=True)
    ap.add_argument("--extra-cache")
    ap.add_argument("--work", help="directory for the per-building results (default: <cache>/../work)")
    ap.add_argument("--areas", help="comma separated area names (default: all)")
    ap.add_argument("--out", default=os.path.join(DATA, "lean.json"))
    ap.add_argument("--val", help="write validation crops here")
    ap.add_argument("--jobs", type=int, default=6)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--reuse", action="store_true", help="reuse per-area results in --work")
    a = ap.parse_args()
    areas = [x for x in AREAS if not a.areas or x[0] in a.areas.split(",")]
    if a.list:
        tot = 0
        for x in areas:
            x0, y0, x1, y1 = area_tiles(x); n = (x1 - x0 + 1) * (y1 - y0 + 1); tot += n
            print(f"{x[0]:22s} {area_source(x):4s} {n:4d} tiles")
        print("total", tot); return
    work = a.work or os.path.join(os.path.dirname(os.path.abspath(a.cache)), "work")
    os.makedirs(work, exist_ok=True)
    t0 = time.time()
    tiles = Tiles(a.cache, a.extra_cache)
    for x in areas:
        x0, y0, x1, y1 = area_tiles(x)
        if a.reuse and os.path.exists(os.path.join(work, x[0] + ".json")): continue
        print("tiles", x[0], flush=True)
        tiles.ensure([(area_source(x), tx, ty) for tx in range(x0, x1 + 1) for ty in range(y0, y1 + 1)])
    print(f"downloads done: {tiles.fetched} new tiles, {time.time() - t0:.0f} s", flush=True)
    todo = [x for x in areas if not (a.reuse and os.path.exists(os.path.join(work, x[0] + ".json")))]
    with Pool(a.jobs) as pool:
        for name, src, res in pool.imap_unordered(analyse_area, [(x, a.cache, a.extra_cache) for x in todo]):
            json.dump(res, open(os.path.join(work, name + ".json"), "w"))
            print(f"  {name:22s} {src:4s} {len(res):5d} buildings  {time.time() - t0:.0f} s", flush=True)
    res = []
    for x in areas: res += json.load(open(os.path.join(work, x[0] + ".json")))
    print(f"analysis done: {len(res)} buildings, {time.time() - t0:.0f} s", flush=True)
    build_field(res, areas, a.out, a.val, tiles, work)
    print(f"total {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
