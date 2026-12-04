"""Shared map extent + world frame for every tools/ script (import mapframe).

Map extent (what is baked): Web-Mercator z12 tiles X0 .. X0+NX-1, Y0 .. Y0+NY-1.
  2026-12: 7 x 6 tiles (x 2175-2181, y 1433-1438, ~46.5 x 39.8 km); before: 5 x 4 tiles (x 2176-2180, y 1434-1437).

World frame (NEVER changes when the extent changes - every hard-coded world coordinate in src/ depends on it):
  origin (0, 0) = centre of the original 5 x 4 tile block = z12 tile coordinate (2178.5, 1436.0),
  scale = metres per degree of longitude at the original map's mid latitude (REF_LAT), the same factor for x and z
  (Mercator: 1 unit of mercator-y = 1 radian of longitude), x = east, z = south.
src/world.js implements the identical frame (FRAME there).
"""
import math

X0, Y0, NX, NY = 2175, 1433, 7, 6          # baked extent, z12 tiles (inclusive start, count)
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
HX, HZ = WM / 2, DM / 2           # half extents (the extent is symmetric about the origin: MX0 = -HX, MZ0 = -HZ)
assert abs(MX0 + MX1) < 1e-6 and abs(MZ0 + MZ1) < 1e-6, "extent must stay centred on the world origin (src/ uses +-WM/2)"

BB = f"{SOUTH},{WEST},{NORTH},{EAST}"      # Overpass bbox (s,w,n,e)

if __name__ == "__main__":
    print(f"extent x {X0}-{X0 + NX - 1}, y {Y0}-{Y0 + NY - 1}: {WM:.0f} x {DM:.0f} m, bbox {BB}")
    print("Absam", ll2w(47.2964, 11.5058))
