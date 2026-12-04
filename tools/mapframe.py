"""Shared map extent + world frame for every tools/ script (import mapframe).

Map extent (what is baked): Web-Mercator z12 tiles X0 .. X0+NX-1, Y0 .. Y0+NY-1.
  2026-12b: 7 x 19 tiles (x 2175-2181, y 1420-1438, ~46.5 x 126 km: Innsbruck -> Munich). The extent is NOT centred on the
  world origin any more: use MX0/MX1/MZ0/MZ1 (src: world.X0/X1/Z0/Z1), never +-WM/2.
  The "core" = the 7 x 6 tile map of 2026-12 (y 1433-1438): data/buildings.js + the hi-res photos cover it; the Bavarian rows
  north of it (y 1420-1432) have per-tile building files (data/bld/, tools/encode_buildings.py --region).
  Before: 7 x 6 (x 2175-2181, y 1433-1438), 5 x 4 tiles (x 2176-2180, y 1434-1437).

World frame (NEVER changes when the extent changes - every hard-coded world coordinate in src/ depends on it):
  origin (0, 0) = centre of the original 5 x 4 tile block = z12 tile coordinate (2178.5, 1436.0),
  scale = metres per degree of longitude at the original map's mid latitude (REF_LAT), the same factor for x and z
  (Mercator: 1 unit of mercator-y = 1 radian of longitude), x = east, z = south.
src/world.js implements the identical frame (FRAME there).
"""
import math, os

X0, Y0, NX, NY = 2175, 1420, 7, 19         # baked extent, z12 tiles (inclusive start, count)
CORE_Y0 = 1433                             # first tile row of the core (Tyrol) map: data/buildings.js covers y >= CORE_Y0
FRAME_TX, FRAME_TY = 2178.5, 1436.0        # world origin in z12 tile units (fixed)


def tile2lon(x, z=12): return x / 2**z * 360 - 180
def tile2lat(y, z=12): return math.degrees(math.atan(math.sinh(math.pi - 2 * math.pi * y / 2**z)))
merc = lambda lat: math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))

REF_LAT = (tile2lat(1434) + tile2lat(1438)) / 2              # mid latitude of the original map (fixed scale)
KX = 111320 * math.cos(math.radians(REF_LAT))                 # metres per degree of longitude
KM = KX * 180 / math.pi                                       # metres per unit of mercator y
LON0 = tile2lon(FRAME_TX)
MERC0 = math.pi - 2 * math.pi * FRAME_TY / 2**12              # mercator y of the origin

WEST, EAST = tile2lon(X0), tile2lon(X0 + NX)
NORTH, SOUTH = tile2lat(Y0), tile2lat(Y0 + NY)


def ll2w(lat, lon):
    """lat/lon (deg) -> world (x east, z south) metres."""
    return (lon - LON0) * KX, (MERC0 - merc(lat)) * KM


def w2ll(x, z):
    lon = LON0 + x / KX
    m = MERC0 - z / KM
    return math.degrees(2 * math.atan(math.exp(m)) - math.pi / 2), lon


# map rectangle in world metres
MX0, MZ0 = ll2w(NORTH, WEST)
MX1, MZ1 = ll2w(SOUTH, EAST)
WM, DM = MX1 - MX0, MZ1 - MZ0
CORE_MZ0 = ll2w(tile2lat(CORE_Y0), WEST)[1]   # north edge of the core map (z)


def in_map(x, z, m=0.0): return MX0 - m <= x <= MX1 + m and MZ0 - m <= z <= MZ1 + m


def tile_of(x, z):
    """z12 tile (tx, ty) containing world (x, z)"""
    T = 360 / 4096 * KX   # tile size in world metres (x and z: Mercator, fixed scale)
    return int(math.floor(FRAME_TX + x / T)), int(math.floor(FRAME_TY + z / T))


def tile_centre(tx, ty):
    T = 360 / 4096 * KX
    return (tx + 0.5 - FRAME_TX) * T, (ty + 0.5 - FRAME_TY) * T


def load_photo(px_per_tile=768, rows=None):
    """whole-map base photo (PIL RGB) assembled from data/img/t/TX_TY.jpg (768 px per z12 tile), optionally only tile rows
    `rows` (range of ty) and resized to px_per_tile"""
    from PIL import Image
    out_dir = os.environ.get("TJ_DATA_OUT") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data")
    rows = rows or range(Y0, Y0 + NY)
    im = Image.new("RGB", (NX * px_per_tile, len(rows) * px_per_tile))
    for j, ty in enumerate(rows):
        for i in range(NX):
            t = Image.open(os.path.join(out_dir, "img", "t", f"{X0 + i}_{ty}.jpg")).convert("RGB")
            if t.size[0] != px_per_tile: t = t.resize((px_per_tile, px_per_tile), Image.LANCZOS)
            im.paste(t, (i * px_per_tile, j * px_per_tile))
    return im

BB = f"{SOUTH},{WEST},{NORTH},{EAST}"      # Overpass bbox (s,w,n,e)

if __name__ == "__main__":
    print(f"extent x {X0}-{X0 + NX - 1}, y {Y0}-{Y0 + NY - 1}: {WM:.0f} x {DM:.0f} m, bbox {BB}")
    print("Absam", ll2w(47.2964, 11.5058))
