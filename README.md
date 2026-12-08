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
| `W` `S` / `↑` `↓` · `A` `D` / `←` `→` · `Q` `E` | pitch · roll · rudder (`Shift`+`I` inverts pitch) |
| `G` · `B` · `K` (hold) | landing gear · air brake / wheel brakes · Cobra (AoA limiter off) |
| `Space` · `X`/`Enter` · `V` · `N` | cannon · missile (hold = salvo lock) · bomb · bomb type GP / cluster / FAEB (1 fuel-air bomb, reload at LOWI) |
| `Tab` / `Shift`+`Tab` · `Y` | next / previous target · target nearest the gun cross |
| `Z` · `L` · `J` | flares + chaff · countermeasure mode · eject (only right after integrity hits 0) |
| `1` · `2` · `3` (hold) · `4` (hold) | airshow smoke · illumination flare · padlock view · look back |
| `C` · `H` · `O` | chase/cockpit view · HUD on/off · photo mode (drag/wheel to orbit, `Enter` saves a PNG) |
| `5` | moving map range 8 / 25 / 80 km (or click the map) |
| `T` · `.`/`F4` · `P`/`F3` · `` ` ``/`F2` | time of day · weather · graphics quality · profiler |
| `U` · `0` | kill cam on/off (Luftkampf) · photomesh prototype |
| `M` · `Esc` · `9` | sound · pause/menu · restart the current mode (in flight: press twice) |
| `Backspace` | skip the tutorial |

On a Mac, F2/F3/F4 are media keys: use `` ` `` (profiler), `P` (graphics) and `.` (weather) instead.
The game pauses by itself when the window loses focus.

Settings (graphics, difficulty, kill cam, invert, sound, free-flight start LOWI / München) are under **Einstellungen** in the menu.

## Rebuild the map data
```
python3 tools/build_map.py      # terrain + base photo
python3 tools/build_extras.py   # hi-res photos, buildings, forest mask
```
See ARCHITECTURE.md for how the code is organised.
# tirol-jet
