"""Downloads real elevation + orthophoto for the map (Innsbruck -> Munich) and bakes them into
  data/terrain.bin   heights, uint16 LE (metres x 4), row-major, W x H (256 samples per z12 tile)
  data/terrain.js    window.TERRAIN = {w, h, scale, tx0, ty0, west, east, north, south, bin: 'data/terrain.bin'} (metadata;
                     the game fetches the .bin, node tests read it from disk: tests/lib/setup.mjs)
  data/img/t/TX_TY.jpg   base photo per z12 tile, 768 x 768 px (~8.7 m/px) = the terrain chunk's own texture (streamed)
  data/img/overview.jpg  whole map, 256 px per z12 tile (~26 m/px): far terrain, minimap, tree tints (ctx.orthoImg)

Elevation: AWS Terrain Tiles (Terrarium, open data, Mapzen/AWS)
Orthophoto: basemap.at (CC BY 4.0) in Austria; Bavaria: DOP40 Bayerische Vermessungsverwaltung (geodaten.bayern.de, CC BY 4.0),
colour-matched to basemap.at (per-channel gain measured on the tiles along the border).
The core tiles (y >= mapframe.CORE_Y0) are cut unchanged from the previous whole-map photo (TJ_OLD_ORTHO, if given), so the
Tyrol part looks exactly as before; otherwise they are rebuilt from the sources.
Extent + world frame: tools/mapframe.py. Needs numpy + Pillow.
"""
import io, math, os, struct, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageChops, ImageFilter

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe   # shared extent + world frame (tools/mapframe.py)

Z_ELEV = 12
X0, X1 = mapframe.X0, mapframe.X0 + mapframe.NX - 1   # inclusive, z12
Y0, Y1 = mapframe.Y0, mapframe.Y0 + mapframe.NY - 1   # inclusive, z12
Z_ORTHO = 14
TILE_PX = 768         # base photo pixels per z12 tile
OV_PX = 256           # overview pixels per z12 tile
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(os.path.dirname(__file__), "..", "data")
CACHE = os.path.join(os.path.dirname(__file__), ".cache")
OLD_ORTHO = os.environ.get("TJ_OLD_ORTHO")   # previous data/img/ortho.jpg of the 7 x 6 core map (x 2175-2181, y 1433-1438)
os.makedirs(CACHE, exist_ok=True)
os.makedirs(os.path.join(OUT, "img", "t"), exist_ok=True)

def fetch(url, name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p):
        req = urllib.request.Request(url, headers={"User-Agent": "absam-flight-game/1.0"})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=60) as r: data = r.read()
                break
            except Exception:
                if attempt == 3: raise
        with open(p, "wb") as f: f.write(data)
    return Image.open(p)

def tile2lon(x, z): return x / 2**z * 360 - 180
def tile2lat(y, z): return math.degrees(math.atan(math.sinh(math.pi - 2 * math.pi * y / 2**z)))

# ---- elevation ---- (TJ_SKIP_ELEV=1: keep data/terrain.bin, only redo the photos)
nx, ny = X1 - X0 + 1, Y1 - Y0 + 1
W, H = nx * 256, ny * 256
jobs = [(x, y) for y in range(Y0, Y1 + 1) for x in range(X0, X1 + 1)]
SKIP_ELEV = bool(os.environ.get("TJ_SKIP_ELEV"))
def get_e(xy):
    x, y = xy
    return xy, fetch(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z_ELEV}/{x}/{y}.png", f"e{Z_ELEV}_{x}_{y}.png").convert("RGB")
buf = bytearray(W * H * 2)
mn, mxv = 1e9, -1e9
with ThreadPoolExecutor(8) as ex:
    for (x, y), im in ([] if SKIP_ELEV else ex.map(get_e, jobs)):
        px = im.tobytes()
        for j in range(256):
            row = ((y - Y0) * 256 + j) * W + (x - X0) * 256
            for i in range(256):
                k = 3 * (j * 256 + i)
                h = px[k] * 256 + px[k + 1] + px[k + 2] / 256 - 32768
                if h < mn: mn = h
                if h > mxv: mxv = h
                struct.pack_into("<H", buf, 2 * (row + i), max(0, min(65535, int(round(h * 4)))))
# despike: Terrarium has rare single-sample outliers (one +1500 m spike in the Karwendel): replace samples that differ by
# > 350 m from the mean of their 4 neighbours, or > 150 m above / below all 4 of them, by that mean
def hget(i, j): return struct.unpack_from("<H", buf, 2 * (j * W + i))[0]
if SKIP_ELEV: buf = bytearray(open(os.path.join(OUT, "terrain.bin"), "rb").read())
spikes = 0
for j in range(1, H - 1 if not SKIP_ELEV else 1):
    for i in range(1, W - 1):
        c = hget(i, j); nb = (hget(i - 1, j), hget(i + 1, j), hget(i, j - 1), hget(i, j + 1)); m = sum(nb) / 4
        if abs(c - m) > 350 * 4 or all(c - v > 150 * 4 for v in nb) or all(v - c > 150 * 4 for v in nb):
            struct.pack_into("<H", buf, 2 * (j * W + i), int(round(m))); spikes += 1
print("despiked", spikes, "samples")
bounds = dict(west=tile2lon(X0, Z_ELEV), east=tile2lon(X1 + 1, Z_ELEV), north=tile2lat(Y0, Z_ELEV), south=tile2lat(Y1 + 1, Z_ELEV))
print("bounds", bounds, "elev", mn, mxv)
open(os.path.join(OUT, "terrain.bin"), "wb").write(bytes(buf))
with open(os.path.join(OUT, "terrain.js"), "w") as f:
    f.write("window.TERRAIN={w:%d,h:%d,scale:4,tx0:%d,ty0:%d,coreTy0:%d,west:%r,east:%r,north:%r,south:%r,bin:'data/terrain.bin'};\n" % (
        W, H, X0, Y0, mapframe.CORE_Y0, bounds["west"], bounds["east"], bounds["north"], bounds["south"]))

# ---- orthophoto, one z12 tile at a time ----
f = 2 ** (Z_ORTHO - Z_ELEV)
def merc_m(t, z): return t / 2**z * 2 * math.pi * 6378137 - math.pi * 6378137
DOP_WMS = ("https://geoservices.bayern.de/od/wms/dop/v1/dop40?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c"
           "&STYLES=&SRS=EPSG:3857&FORMAT=image/jpeg")
def dop(x0, y0, x1, y1, z, px, name):
    bb = f"{merc_m(x0, z)},{-merc_m(y1, z)},{merc_m(x1, z)},{-merc_m(y0, z)}"
    return fetch(f"{DOP_WMS}&WIDTH={px}&HEIGHT={px}&BBOX={bb}", name).convert("RGB")
def basemap(x, y):
    try: return fetch(f"https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{Z_ORTHO}/{y}/{x}.jpeg", f"o{Z_ORTHO}_{x}_{y}.jpg").convert("RGB")
    except Exception: return None
def white(im, thr=250):   # 255 where the image is no-data white, grown by 1 px (JPEG ringing at the border)
    l = ImageChops.darker(ImageChops.darker(*im.split()[:2]), im.split()[2])
    return l.point(lambda v: 255 if v >= thr else 0).filter(ImageFilter.MaxFilter(3))
def white_share(im):
    h = white(im).histogram(); return h[255] / max(1, sum(h))

# colour gain DOP -> basemap: measured on the z14 tiles of the old NW corner (both sources cached by earlier builds)
def measure_gain():
    sa, sb, n = [0.0] * 3, [0.0] * 3, 0
    for fn in sorted(os.listdir(CACHE)):
        if not fn.startswith("dop14_"): continue
        x, y = map(int, fn[6:-4].split("_"))
        b = basemap(x, y)
        if b is None: continue
        d = Image.open(os.path.join(CACHE, fn)).convert("RGB").resize((256, 256), Image.LANCZOS)
        a, q, wa, wd = b.load(), d.load(), white(b).load(), white(d).load()
        for j in range(0, 256, 2):
            for i in range(0, 256, 2):
                if wa[i, j] or wd[i, j]: continue
                p, r = a[i, j], q[i, j]
                if 30 < sum(r) and min(r) < 240 and min(p) < 240:
                    for c in range(3): sa[c] += p[c]; sb[c] += r[c]
                    n += 1
    g = [max(0.6, min(1.4, sa[c] / sb[c])) if n > 1000 else 1.0 for c in range(3)]
    print("DOP gain", [round(v, 3) for v in g], "from", n, "px")
    return g
GAIN = measure_gain()
LUT = sum(([min(255, int(v * GAIN[c] + 0.5)) for v in range(256)] for c in range(3)), [])

old = Image.open(OLD_ORTHO).convert("RGB") if OLD_ORTHO else None
# Bavarian pixels = DOP. The DOP is a patchwork of flight campaigns (seasons, sun heights: whole Landkreise come out dark,
# bluish or with long winter shadows). Its LOW frequencies are therefore replaced by those of one consistent mosaic:
# Sentinel-2 cloudless 2016 (EOX, s2maps.eu, CC BY 4.0, contains modified Copernicus Sentinel data), mapped to the
# basemap.at look by an per-channel power law M fitted (least squares on log values, linear light, both blurred) over the Austrian
# pixels of the core map:   out = dop * blur(M(s2)) / blur(dop)   (normalised convolution over valid DOP pixels, blur
# sigma ~ 250 m). The high frequencies (texture, roofs, fields) stay the DOP's. Austria stays basemap.at; the DOP/basemap
# border is feathered over ~2 px.  This also re-does the Bavarian pixels of the core tiles (Mittenwald / northern Karwendel).
import numpy as np
LP = 128                                    # px per z12 tile of the correction field (~52 m/px)
S2 = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/12/{y}/{x}.jpg"
lin = lambda a: (a.astype(np.float32) / 255.0) ** 2.2
def s2(tx, ty): return lin(np.asarray(fetch(S2.format(x=tx, y=ty), f"s2_12_{tx}_{ty}.jpg").convert("RGB").resize((LP, LP), Image.LANCZOS)))
def blur(a, r):   # 3 x box ~ gaussian, separable
    for _ in range(3):
        for ax in (0, 1):
            c = np.cumsum(np.pad(a, [(r + 1, r) if k == ax else (0, 0) for k in range(a.ndim)], mode="edge"), axis=ax)
            a = (np.take(c, range(2 * r + 1, c.shape[ax]), axis=ax) - np.take(c, range(0, c.shape[ax] - 2 * r - 1), axis=ax)) / (2 * r + 1)
    return a
def core_crop(tx, ty):
    return old.crop(((tx - X0) * TILE_PX, (ty - mapframe.CORE_Y0) * TILE_PX, (tx - X0 + 1) * TILE_PX, (ty - mapframe.CORE_Y0 + 1) * TILE_PX))
cached_dop = {(int(n[6:-4].split("_")[0]) // f, int(n[6:-4].split("_")[1]) // f) for n in os.listdir(CACHE) if n.startswith("dop14_")}
BAV = {(x, y) for (x, y) in jobs if y < mapframe.CORE_Y0 or (x, y) in cached_dop}   # tiles with Bavarian pixels
def raw_tile(tx, ty):   # (dop 768 with gain, DOP-valid weight 0..1 (feathered), basemap layer 768 or None)
    d = dop(tx, ty, tx + 1, ty + 1, 12, TILE_PX, f"dop12_{tx}_{ty}.jpg").point(LUT)
    ws = white_share(d)
    bm = None
    if ty >= mapframe.CORE_Y0: bm = core_crop(tx, ty)
    elif ws >= 0.002:
        bm = Image.new("RGB", (f * 256, f * 256))
        for j in range(f):
            for i in range(f):
                t = basemap(tx * f + i, ty * f + j)
                if t: bm.paste(t, (i * 256, j * 256))
        bm = bm.resize((TILE_PX, TILE_PX), Image.LANCZOS)
    valid = ImageChops.invert(white(d)).filter(ImageFilter.GaussianBlur(1.5))
    return d, valid, bm, ws
raws = {}
with ThreadPoolExecutor(6) as ex:
    for xy, r in ex.map(lambda xy: (xy, raw_tile(*xy)), sorted(BAV)):
        raws[xy] = r
MH, MWp = ny * LP, nx * LP
D = np.zeros((MH, MWp, 3), np.float32); V = np.zeros((MH, MWp), np.float32); S = np.zeros_like(D)
for (tx, ty) in jobs:
    j, i = (ty - Y0) * LP, (tx - X0) * LP
    S[j:j + LP, i:i + LP] = s2(tx, ty)
    if (tx, ty) in raws:
        d, valid, bm, ws = raws[(tx, ty)]
        D[j:j + LP, i:i + LP] = lin(np.asarray(d.resize((LP, LP), Image.LANCZOS)))
        V[j:j + LP, i:i + LP] = np.asarray(valid.resize((LP, LP), Image.BILINEAR), np.float32) / 255
R = 5   # box radius (px of 52 m): 3 passes ~ sigma 250 m
# affine colour transform S2 -> basemap.at, fitted on the Austrian pixels of the core (blurred like the correction)
if old is not None:
    cj = (mapframe.CORE_Y0 - Y0) * LP
    core = lin(np.asarray(old.resize((MWp, MH - cj), Image.LANCZOS)))
    sb, cb, w = blur(S[cj:], R), blur(core, R), (V[cj:] < 0.01)
    w[:R * 3] = False; w[-R * 3:] = False; w[:, :R * 3] = False; w[:, -R * 3:] = False
    # per channel power law (S2 is much darker + more contrasty than basemap.at): log core = a * log s2 + b
    Mx = np.array([np.polyfit(np.log(sb[w][:, c] + 1e-4), np.log(cb[w][:, c] + 1e-4), 1) for c in range(3)], np.float32)
else: Mx = np.array([[1, 0]] * 3, np.float32)
print("S2 -> basemap per-channel power fit (a, b)", np.round(Mx, 3).tolist())
T = np.clip(np.exp(np.log(S + 1e-4) * Mx[:, 0] + Mx[:, 1]), 1e-4, 1)
LW = np.array([0.2126, 0.7152, 0.0722], np.float32)
SAT = 0.85   # the DOP is more saturated than basemap.at: pull its colours towards grey a little (linear light)
def desat(a): l = (a * LW).sum(-1, keepdims=True); return l + (a - l) * SAT
D = desat(D)
vb = blur(V, R)[..., None] + 1e-4
bt, bd = blur(T * V[..., None], R) / vb + 1e-4, blur(D * V[..., None], R) / vb + 1e-4
rl = np.clip((bt * LW).sum(-1) / (bd * LW).sum(-1), 0.4, 3.0)[..., None]   # brightness: fully corrected
ratio = rl * np.clip((bt / bd) / rl, 0.72, 1.38)                           # hue: limited (avoids pink / cyan casts)
def build_tile(xy):
    tx, ty = xy
    out = os.path.join(OUT, "img", "t", f"{tx}_{ty}.jpg")
    if os.path.exists(out): return xy, "kept"
    if xy not in raws:   # Austria only: the core photo unchanged
        if old is None: raise SystemExit("core tiles need TJ_OLD_ORTHO (or existing data/img/t files)")
        core_crop(tx, ty).save(out, "JPEG", quality=88); return xy, "core"
    d, valid, bm, ws = raws[xy]
    j, i = (ty - Y0) * LP, (tx - X0) * LP
    # ratio field of this tile (+ 1 px border for seamless bilinear upsampling)
    k = TILE_PX // LP
    rp = np.pad(ratio, ((1, 1), (1, 1), (0, 0)), mode="edge")[j:j + LP + 2, i:i + LP + 2]
    up = np.stack([np.asarray(Image.fromarray(rp[..., c]).resize(((LP + 2) * k, (LP + 2) * k), Image.BILINEAR)) for c in range(3)], -1)[k:k + TILE_PX, k:k + TILE_PX]
    c = np.clip(desat(lin(np.asarray(d))) * up, 0, 1) ** (1 / 2.2)
    im = Image.fromarray((c * 255 + 0.5).astype(np.uint8))
    if bm is not None: im = Image.composite(im, bm, valid)
    im.save(out, "JPEG", quality=88)
    return xy, "dop" if bm is None else "mix %.2f" % ws
with ThreadPoolExecutor(6) as ex:
    for (tx, ty), src in ex.map(build_tile, jobs):
        print("tile", tx, ty, src, flush=True)

ov = mapframe.load_photo(OV_PX)
ov.save(os.path.join(OUT, "img", "overview.jpg"), "JPEG", quality=88)
print("overview", ov.size, os.path.getsize(os.path.join(OUT, "img", "overview.jpg")) // 1024, "KB")

# ---- Bavaria mask (for photostream.js: which orthophoto service covers a streamed tile): 64 px per z12 tile, 255 where the
# DOP has data (Bavaria), 0 elsewhere (Austria -> basemap.at). data/img/bavaria.png, row 0 = north edge of the map.
BP = 64
bav = Image.new("L", (nx * BP, ny * BP), 0)
for (tx, ty), (d, valid, bm, ws) in raws.items():
    bav.paste(valid.resize((BP, BP), Image.BILINEAR).point(lambda v: 255 if v >= 128 else 0), ((tx - X0) * BP, (ty - Y0) * BP))
bav.save(os.path.join(OUT, "img", "bavaria.png"), optimize=True)
print("bavaria mask", bav.size, os.path.getsize(os.path.join(OUT, "img", "bavaria.png")) // 1024, "KB")

# ---- the DOP colour correction field for the live DOP tiles (photostream.js applies the same: desaturate by SAT, then x ratio,
# linear light): data/img/dopfix.png, LP px per z12 tile over the whole map, RGB = 128 + 64 * log2(ratio) per channel
enc = np.clip(np.round(128 + 64 * np.log2(np.clip(ratio, 0.25, 3.9))), 0, 255).astype(np.uint8)
Image.fromarray(enc).save(os.path.join(OUT, "img", "dopfix.png"), optimize=True)
print("dopfix", enc.shape, os.path.getsize(os.path.join(OUT, "img", "dopfix.png")) // 1024, "KB, SAT", SAT)
