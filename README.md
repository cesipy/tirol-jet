# Tirol Jet ✈️

Fly a fighter jet over **Innsbruck** and the Inn valley — real terrain (AWS Terrain Tiles),
real aerial photos (basemap.at, CC BY 4.0) and real buildings (© OpenStreetMap contributors).

## Play
**Play online: https://cesipy.github.io/tirol-combat/** (desktop browser with a keyboard; first load ~25 MB).

Locally: double-click **`play.command`** (first time: right-click → Open). It starts a tiny local web server
and opens the game in your browser (three.js is bundled in vendor/; only the web fonts come from the internet).

## Controls
| keys | |
|---|---|
| `Shift`/`R` · `F` | throttle up (full = afterburner) · down |
| `W` `S` / `↑` `↓` · `A` `D` / `←` `→` · `Q` `E` | pitch · roll · rudder (`I` inverts pitch) |
| `G` · `B` | landing gear · air brake / wheel brakes |
| `Space` · `X`/`Enter` · `V` | cannon · missile (hold = salvo lock) · bomb |
| `Tab` / `Y` | next target / target nearest the gun cross |
| `Z` · `L` | flares + chaff · countermeasure mode |
| `C` · `H` · `O` | chase/cockpit view · HUD on/off · photo mode (drag/wheel to orbit, `Enter` saves a PNG) |
| `T` · `P` · `M` · `Esc` | time of day · graphics quality · sound · pause/menu |

Settings (graphics, difficulty, kill cam, invert, sound) are under **Einstellungen** in the menu.

## Rebuild the map data
```
python3 tools/build_map.py      # terrain + base photo
python3 tools/build_extras.py   # hi-res photos, buildings, forest mask
```
See ARCHITECTURE.md for how the code is organised.
# tirol-jet
