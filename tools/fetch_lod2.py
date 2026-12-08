"""Bavarian LoD2 building models (CityGML) for the Bavarian rows of the map -> tools/.cache/lod2/E_N.gml (raw, NOT committed).

Data: 3D-Gebaeudemodelle LoD2, Bayerische Vermessungsverwaltung - geodaten.bayern.de, CC BY 4.0
  (open data since 2023: https://geodaten.bayern.de/opengeodata/OpenDataDetail.html?pn=lod2).
Tiles: 2 x 2 km in ETRS89 / UTM 32N (EPSG:25832), named by the south-west corner in km (even numbers), e.g. 690_5334.gml
  = E 690-692 km, N 5334-5336 km; URL https://download1.bayernwolke.de/a/lod2/citygml/E_N.gml (mirror download2).
  One CityGML 1.0 file per tile (~10-160 MB, Munich centre the largest). Tile lists + sizes + sha256 per Landkreis /
  kreisfreie Stadt: https://geodaten.bayern.de/odd/a/lod2/citygml/meta/metalink/<5-digit Kreis code>.meta4 (09162 = Muenchen).

  python3 tools/fetch_lod2.py --plan                        sizes for the whole Bavarian part of the map + Munich city
  python3 tools/fetch_lod2.py --bbox 48.128,11.562,48.147,11.589 [--max-gb 2]   download the tiles touching a lat/lon box
  python3 tools/fetch_lod2.py --tiles 688_5332,690_5334      explicit tiles (prototype: E 688-692 x N 5332-5336, 1.0 GB)
  python3 tools/fetch_lod2.py --munich [--max-gb 2]         all tiles of Munich city (Kreis 09162) inside the map
  /usr/bin/python3 tools/fetch_lod2.py --munich --pipeline [--jobs 5] [--raw-gb 2]
      disk-light rollout: download (sha256) -> encode_lod2 parse -> parsed/E_N.json -> delete the raw .gml at once; tiles
      that already have a parsed file are skipped (their raw .gml, if any, is deleted). Never more than --raw-gb of raw
      CityGML on disk (downloads wait); encoding runs in --jobs processes (needs a Python with a working pyexpat).

The meta4 files are parsed with the standard XML parser (no entity expansion needed; downloads are data only). Every
downloaded tile is checked against its sha256 from the meta4 and written atomically. Next: tools/encode_lod2.py.
"""
import argparse, hashlib, math, os, re, sys, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mapframe as MF

HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.join(HERE, ".cache", "lod2")
META = "https://geodaten.bayern.de/odd/a/lod2/citygml/meta/metalink/{}.meta4"
URL = "https://download1.bayernwolke.de/a/lod2/citygml/{}.gml"
# Kreise touching the Bavarian rows of the map (y < CORE_Y0): Muenchen city + Landkreise around it down to the Alps
KREISE = ["09162", "09184", "09188", "09173", "09182", "09180", "09190", "09179", "09174", "09175", "09187", "09178", "09177"]
UA = {"User-Agent": "tirol-jet-tools/1.0"}

# ---------------------------------------------------------------- ETRS89 / UTM 32N <-> lat/lon (GRS80; Krueger series)
_a, _f = 6378137.0, 1 / 298.257222101
_n = _f / (2 - _f); _A = _a / (1 + _n) * (1 + _n ** 2 / 4 + _n ** 4 / 64)
_al = [_n / 2 - 2 * _n ** 2 / 3 + 5 * _n ** 3 / 16, 13 * _n ** 2 / 48 - 3 * _n ** 3 / 5, 61 * _n ** 3 / 240]
_be = [_n / 2 - 2 * _n ** 2 / 3 + 37 * _n ** 3 / 96, _n ** 2 / 48 + _n ** 3 / 15, 17 * _n ** 3 / 480]
_de = [2 * _n - 2 * _n ** 2 / 3 - 2 * _n ** 3, 7 * _n ** 2 / 3 - 8 * _n ** 3 / 5, 56 * _n ** 3 / 15]
K0, E0, L0 = 0.9996, 500000.0, math.radians(9.0)


def ll2utm(lat, lon):
    p, l = math.radians(lat), math.radians(lon) - L0
    e2n = 2 * math.sqrt(_n) / (1 + _n)
    t = math.sinh(math.atanh(math.sin(p)) - e2n * math.atanh(e2n * math.sin(p)))
    xi, eta = math.atan2(t, math.cos(l)), math.atanh(math.sin(l) / math.sqrt(1 + t * t))
    x = xi + sum(_al[j] * math.sin(2 * (j + 1) * xi) * math.cosh(2 * (j + 1) * eta) for j in range(3))
    y = eta + sum(_al[j] * math.cos(2 * (j + 1) * xi) * math.sinh(2 * (j + 1) * eta) for j in range(3))
    return E0 + K0 * _A * y, K0 * _A * x


def utm2ll(e, n):
    xi, eta = n / (K0 * _A), (e - E0) / (K0 * _A)
    x = xi - sum(_be[j] * math.sin(2 * (j + 1) * xi) * math.cosh(2 * (j + 1) * eta) for j in range(3))
    y = eta - sum(_be[j] * math.cos(2 * (j + 1) * xi) * math.sinh(2 * (j + 1) * eta) for j in range(3))
    chi = math.asin(math.sin(x) / math.cosh(y))
    lat = chi + sum(_de[j] * math.sin(2 * (j + 1) * chi) for j in range(3))
    return math.degrees(lat), math.degrees(L0 + math.atan2(math.sinh(y), math.cos(x)))


def tiles_in(lat0, lon0, lat1, lon1):
    """names E_N of the 2 km tiles touching the lat/lon box"""
    cs = [ll2utm(a, b) for a in (lat0, lat1) for b in (lon0, lon1)]
    e0, e1 = min(c[0] for c in cs), max(c[0] for c in cs)
    n0, n1 = min(c[1] for c in cs), max(c[1] for c in cs)
    out = []
    for e in range(int(e0 // 2000) * 2, int(e1 // 2000) * 2 + 1, 2):
        for n in range(int(n0 // 2000) * 2, int(n1 // 2000) * 2 + 1, 2):
            out.append(f"{e}_{n}")
    return out


def tile_in_map(name):
    """does the tile overlap the Bavarian rows of the map (north of the core)?"""
    e, n = (int(v) * 1000 for v in name.split("_"))
    lls = [utm2ll(e + a, n + b) for a in (0, 2000) for b in (0, 2000)]
    s, nn = min(p[0] for p in lls), max(p[0] for p in lls)
    w, ea = min(p[1] for p in lls), max(p[1] for p in lls)
    return nn > MF.tile2lat(MF.CORE_Y0) and s < MF.NORTH and ea > MF.WEST and w < MF.EAST


# ---------------------------------------------------------------- meta4 (sizes + hashes)
def parse_meta4(data):
    try:
        import xml.etree.ElementTree as ET
        ET.XMLParser()
        root = ET.fromstring(data)
        ns = {"m": "urn:ietf:params:xml:ns:metalink"}
        out = {}
        for f in root.findall("m:file", ns):
            name = f.get("name", "")
            h = f.find("m:hash", ns)
            out[name[:-4]] = (int(f.find("m:size", ns).text), h.text.strip() if h is not None else None)
        return out
    except ImportError:   # (python builds with a broken pyexpat) the metalink layout is flat: name / size / sha-256
        out = {}
        for m in re.finditer(rb'<file name="(\d+_\d+)\.gml">\s*<size>(\d+)</size>\s*<hash type="sha-256">([0-9a-f]{64})</hash>', data):
            out[m.group(1).decode()] = (int(m.group(2)), m.group(3).decode())
        return out


def meta(kreis):
    os.makedirs(os.path.join(DIR, "meta"), exist_ok=True)
    p = os.path.join(DIR, "meta", kreis + ".meta4")
    if not os.path.exists(p):
        with urllib.request.urlopen(urllib.request.Request(META.format(kreis), headers=UA), timeout=60) as r: d = r.read()
        open(p, "wb").write(d)
    return parse_meta4(open(p, "rb").read())


def all_meta():
    m = {}
    for k in KREISE:
        try: m.update(meta(k))
        except Exception as e: print("meta4", k, e)
    return m


def download(name, size, sha):
    os.makedirs(DIR, exist_ok=True)
    p = os.path.join(DIR, name + ".gml")
    if os.path.exists(p) and os.path.getsize(p) == size: return p
    tmp = p + ".part"; h = hashlib.sha256(); got = 0
    with urllib.request.urlopen(urllib.request.Request(URL.format(name), headers=UA), timeout=120) as r, open(tmp, "wb") as f:
        while True:
            b = r.read(1 << 20)
            if not b: break
            f.write(b); h.update(b); got += len(b)
    if sha and h.hexdigest() != sha: os.remove(tmp); raise RuntimeError(f"{name}: sha256 mismatch")
    os.replace(tmp, p)
    return p


def pipeline(names, M, jobs, raw_gb, dl=4):
    """download -> parse -> delete raw, bounded raw bytes on disk, parsing in a process pool"""
    import json, threading, time
    from concurrent.futures import ProcessPoolExecutor
    import encode_lod2 as E
    os.makedirs(E.OUT, exist_ok=True)
    todo = []
    for t in names:
        raw, out = os.path.join(DIR, t + ".gml"), os.path.join(E.OUT, t + ".json")
        if os.path.exists(out):
            if os.path.exists(raw): os.remove(raw)
            continue
        todo.append(t)
    print(f"pipeline: {len(todo)} of {len(names)} tiles to do ({sum(M[t][0] for t in todo) / 1e9:.2f} GB raw), {jobs} parse jobs", flush=True)
    lock = threading.Condition(); state = {"raw": 0, "peak": 0, "done": 0, "fail": []}
    limit = raw_gb * 1e9
    pool = ProcessPoolExecutor(max_workers=jobs)
    futs = []

    def finished(t, size):
        def cb(f):
            p = os.path.join(DIR, t + ".gml")
            try:
                msg = f.result(); print(f"  [{state['done'] + 1}/{len(todo)}] {msg}", flush=True)
            except Exception as e:
                state["fail"].append(t); print(f"  {t}: parse FAILED {e}", flush=True)
            if os.path.exists(p): os.remove(p)
            with lock: state["raw"] -= size; state["done"] += 1; lock.notify_all()
        return cb

    def dl_worker(q):
        while True:
            with lock:
                if not q: return
                t = q.pop(0); size = M[t][0]
                while state["raw"] > 0 and state["raw"] + size > limit: lock.wait()
                state["raw"] += size; state["peak"] = max(state["peak"], state["raw"])
            for attempt in range(4):
                try: download(t, *M[t]); break
                except Exception as e:
                    print(f"  {t}: download attempt {attempt + 1} failed: {e}", flush=True); time.sleep(5 * (attempt + 1))
            else:
                state["fail"].append(t)
                with lock: state["raw"] -= size; lock.notify_all()
                continue
            f = pool.submit(E.parse_tile, t); f.add_done_callback(finished(t, size)); futs.append(f)

    q = sorted(todo, key=lambda t: -M[t][0])   # big ones first (better packing of the parse pool)
    th = [threading.Thread(target=dl_worker, args=(q,)) for _ in range(dl)]
    t0 = time.time()
    for x in th: x.start()
    for x in th: x.join()
    pool.shutdown(wait=True)
    print(f"pipeline done in {time.time() - t0:.0f} s; raw peak {state['peak'] / 1e9:.2f} GB; failed: {state['fail'] or 'none'}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--bbox", help="lat0,lon0,lat1,lon1")
    ap.add_argument("--munich", action="store_true")
    ap.add_argument("--tiles", help="E_N,E_N,... (tile names)")
    ap.add_argument("--max-gb", type=float, default=2.0)
    ap.add_argument("--pipeline", action="store_true")
    ap.add_argument("--jobs", type=int, default=5)
    ap.add_argument("--dl", type=int, default=4)
    ap.add_argument("--raw-gb", type=float, default=2.0)
    a = ap.parse_args()
    M = all_meta()
    muc = set(meta("09162"))
    if a.plan:
        mp = [t for t in M if tile_in_map(t)]
        tot = sum(M[t][0] for t in mp)
        mm = [t for t in muc if tile_in_map(t)]
        print(f"Bavarian part of the map: {len(mp)} tiles, {tot / 1e9:.2f} GB (from the meta4 of {len(KREISE)} Kreise)")
        print(f"Munich city (09162): {len(muc)} tiles, {sum(M[t][0] for t in muc) / 1e9:.2f} GB; inside the map {len(mm)}")
        big = sorted(mp, key=lambda t: -M[t][0])[:5]
        print("largest:", [(t, round(M[t][0] / 1e6)) for t in big])
        return
    if a.tiles: names = a.tiles.split(",")
    elif a.bbox: names = tiles_in(*map(float, a.bbox.split(",")))
    elif a.munich: names = sorted(t for t in muc if tile_in_map(t))
    else: ap.error("--plan, --tiles, --bbox or --munich")
    names = [t for t in names if t in M]
    if a.pipeline: return pipeline(names, M, a.jobs, a.raw_gb, a.dl)
    tot = sum(M[t][0] for t in names)
    print(len(names), "tiles", f"{tot / 1e9:.2f} GB")
    if tot > a.max_gb * 1e9: sys.exit(f"over the limit of {a.max_gb} GB: narrow the box or raise --max-gb")
    for i, t in enumerate(names):
        download(t, *M[t]); print(f"  {i + 1}/{len(names)} {t} {M[t][0] / 1e6:.0f} MB", flush=True)


if __name__ == "__main__":
    main()
