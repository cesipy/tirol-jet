# Tirol Jet ✈️

Fly a fighter jet over **Absam, Gnadenwald, Hall and Innsbruck** — real terrain (AWS Terrain Tiles),
real aerial photos (basemap.at, CC BY 4.0) and real buildings (© OpenStreetMap contributors).

## Play
Double-click **`play.command`** (first time: right-click → Open). It starts a tiny local web server
and opens the game in your browser. Needs internet once for three.js (loaded from unpkg).

## Rebuild the map data
```
python3 tools/build_map.py      # terrain + base photo
python3 tools/build_extras.py   # hi-res photos, buildings, forest mask
```
See ARCHITECTURE.md for how the code is organised.
# tirol-jet
