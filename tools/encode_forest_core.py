"""Forest mask of the core (Tyrol) rows from OSM polygons + the photo -> rewrites those rows of data/forest.bin.

The old core rows came from a photo classifier alone (tools/encode_forest.py): it missed the canopy in the shade (the dark,
bluish half of every wooded slope) and took dark meadows for trees. Here a pixel is forest if
  * it lies in an OSM landuse=forest / natural=wood polygon and the photo does not show a clearing, road or rock there, or
  * outside of them the photo clearly shows canopy (dark, green, rough: tree rows, hedges, river woods, gardens), or
  * near buildings the old classifier had a tree there and the photo is rough (gardens, courtyards, parks: 12+ against 3-8 on
    the dark meadows it took for trees). Needs tools/.cache/buildings.json (build_extras.py); without it this step is skipped.
The Bavarian rows (encode_forest_region.py) are kept. Run after encode_forest_region.py, always on ITS forest.bin (the old rows are
an input: not twice in a row). Pillow only, ~1 min.
Last step, all rows: the water areas of data/water.js (tools/build_water.py) are cut out with half a mask pixel of margin
(islands stay): dark water inside a forest polygon looks like canopy. "--water" as the only argument = just this step.
Forest polygons: (c) OpenStreetMap contributors (ODbL).   Usage: python3 tools/encode_forest_core.py [forest_osm.json]
"""
import base64, json, math, os, re, struct, sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import mapframe as M
OUT = os.environ.get("TJ_DATA_OUT") or os.path.join(HERE, "..", "data")
def cut_water(bits, w, h, margin=0.5):
    """clear the pixels whose centre lies in a WATER.polys area (even-odd over its rings) or within margin (px) of its bank"""
    s = open(os.path.join(OUT, "water.js"), encoding="utf8").read()
    d = base64.b64decode(re.search(r"polys:'([^']*)'", s).group(1)); v = int(re.search(r"WATER=\{v:(\d+)", s).group(1))
    f, P = ("<ii", 8) if v >= 2 else ("<hh", 4)
    o = np = cut = 0; b = bytearray(bits); wet = set()
    while o < len(d):
        nr = d[o + 1]; o += 2; E = []; np += 1
        for _ in range(nr):
            n, = struct.unpack_from("<H", d, o); o += 2
            q = [((x - M.MX0) / M.WM * w - 0.5, (z - M.MZ0) / M.DM * h - 0.5) for x, z in (struct.unpack_from(f, d, o + P * i) for i in range(n))]; o += P * n   # integer = pixel centre
            E += [(q[i - 1], q[i]) for i in range(n)]
        rows = {}
        for (ax, ay), (bx, by) in E:
            for j in range(max(0, math.ceil(min(ay, by))), min(h - 1, math.floor(max(ay, by))) + 1):
                if (ay > j) != (by > j): rows.setdefault(j, []).append(ax + (bx - ax) * (j - ay) / (by - ay))
            dx, dy = bx - ax, by - ay; L = dx * dx + dy * dy
            for j in range(max(0, math.ceil(min(ay, by) - margin)), min(h - 1, math.floor(max(ay, by) + margin)) + 1):
                for i in range(max(0, math.ceil(min(ax, bx) - margin)), min(w - 1, math.floor(max(ax, bx) + margin)) + 1):
                    t = min(1, max(0, ((i - ax) * dx + (j - ay) * dy) / L)) if L else 0
                    if (i - ax - t * dx) ** 2 + (j - ay - t * dy) ** 2 <= margin * margin: wet.add(j * w + i)
        for j, xs in rows.items():
            xs.sort()
            for x0, x1 in zip(xs[::2], xs[1::2]): wet.update(range(j * w + max(0, math.ceil(x0)), j * w + min(w - 1, math.floor(x1)) + 1))
    for k in wet:
        if b[k >> 3] >> (k & 7) & 1: b[k >> 3] &= ~(1 << (k & 7)); cut += 1
    print("water: %d areas, %d mask pixels incl. margin, %d tree pixels cut" % (np, len(wet), cut)); return bytes(b)
if sys.argv[1:] == ["--water"]:
    p = os.path.join(OUT, "forest.bin"); d = open(p, "rb").read(); open(p, "wb").write(cut_water(d, M.NX * 768, M.NY * 768)); sys.exit()
OSM = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, ".cache", "forest_osm.json")
W, H, CJ = M.NX * 768, M.NY * 768, (M.CORE_Y0 - M.Y0) * 768
h = H - CJ

osm = Image.new("L", (W, h), 0); dr = ImageDraw.Draw(osm)
def px(p):
    x, z = M.ll2w(*p); return (x - M.MX0) / M.WM * W, (z - M.MZ0) / M.DM * H - CJ
polys = json.load(open(OSM))
for part, fill in ((0, 255), (1, 0)):
    for rings in polys:
        for r in (rings[1:] if part else rings[:1]):
            q = [px(p) for p in r]
            if len(q) > 2 and max(p[1] for p in q) > 0: dr.polygon(q, fill=fill)

im = Image.new("RGB", (W, h))
for b in range(M.CORE_Y0, M.Y0 + M.NY):
    for a in range(M.NX):
        t = Image.open(os.path.join(OUT, "img", "t", "%d_%d.jpg" % (M.X0 + a, b))).convert("RGB")
        im.paste(t if t.size == (768, 768) else t.resize((768, 768), Image.LANCZOS), (a * 768, (b - M.CORE_Y0) * 768))
lum = im.convert("L")
soft = lum.filter(ImageFilter.GaussianBlur(1)).tobytes()
dev = ImageChops.difference(lum, lum.filter(ImageFilter.BoxBlur(2))).filter(ImageFilter.BoxBlur(2)).tobytes()
wide = lum.filter(ImageFilter.BoxBlur(9)).tobytes()          # ~80 m surroundings
rgb = im.filter(ImageFilter.GaussianBlur(0.8)).tobytes(); o = osm.tobytes()
TW, TH = M.NX * 256, M.NY * 256
raw = open(os.path.join(OUT, "terrain.bin"), "rb").read()
hi = Image.frombytes("I;16", (TW, TH), raw).crop((0, CJ // 3, TW, TH))
elev = hi.convert("F").resize((W, h), Image.BILINEAR).convert("I;16").tobytes()   # 0.25 m
p = os.path.join(OUT, "forest.bin"); old = open(p, "rb").read(); b0 = W * CJ // 8   # old classifier: thin rows it has are kept if the photo is rough there
a = bytearray(W * h)
for k in range(W * h):
    s = soft[k]; r, g, b = rgb[3 * k], rgb[3 * k + 1], rgb[3 * k + 2]
    if o[k]:
        # clearing / road / rock: bright, or a smooth green meadow
        if s > 98 or (s > 80 and (dev[k] < 4 or g < r)): continue
        a[k] = 255
    elif (s < 82 and g - r >= 3 and g - b >= (0 if s > 50 else -5) and dev[k] >= 5 and s < wide[k] + 2) or \
         (s < 102 and g - r >= 8 and g - b >= 6 and dev[k] >= 8 and s < wide[k] - 10) or \
         (old[b0 + (k >> 3)] >> (k & 7) & 1 and s < 108 and dev[k] >= 7 and g - r >= 3 and g - b >= 3):   # (narrow tree rows: mixed with the grass)
        if (elev[2 * k] | elev[2 * k + 1] << 8) > 1750 * 4: continue
        a[k] = 255
mask = Image.frombytes("L", (W, h), bytes(a)).filter(ImageFilter.BoxBlur(1)).point(lambda v: 255 if v >= 98 else 0)
bits = bytes(int("{:08b}".format(x)[::-1], 2) for x in range(256))
BLD = os.path.join(HERE, ".cache", "buildings.json")
if os.path.exists(BLD):   # garden trees
    b = Image.new("L", (W, h), 0); dr = ImageDraw.Draw(b)
    for e in json.load(open(BLD))["elements"]:
        g = e.get("geometry") or next((m.get("geometry") for m in e.get("members", []) if m.get("role") == "outer"), None)
        q = [px((v["lat"], v["lon"])) for v in g or [] if v]
        if len(q) > 2 and max(v[1] for v in q) > 0: dr.polygon(q, fill=255, outline=255)
    on = lambda i, t: i.point(lambda v: 255 if v >= t else 0)
    was = Image.frombytes("1", (W, h), old[b0:].translate(bits)).convert("L")
    keep = ImageChops.multiply(ImageChops.multiply(was, on(Image.frombytes("L", (W, h), dev), 11)), on(b.filter(ImageFilter.BoxBlur(9)), 10))   # rough, >= 4 % built within ~165 m
    near = ImageChops.lighter(mask, keep).point(lambda v: 9 if v else 0).filter(ImageFilter.BoxBlur(1))
    keep = ImageChops.multiply(keep, on(near, 3))   # no lone pixels
    n0 = sum(mask.histogram()[128:]); mask = ImageChops.lighter(mask, keep); print("gardens: %d tree pixels" % (sum(mask.histogram()[128:]) - n0))
else: print("no tools/.cache/buildings.json: garden trees of the old mask are not kept")
new = mask.convert("1", dither=Image.Dither.NONE).tobytes().translate(bits)   # MSB-first -> LSB-first
assert len(old) == W * H // 8 and len(new) == W * h // 8
open(p, "wb").write(cut_water(old[:W * CJ // 8] + new, W, H))
print("core forest: %.1f %% (OSM alone %.1f %%)" % (100 * sum(mask.histogram()[128:]) / (W * h), 100 * sum(osm.histogram()[128:]) / (W * h)))
