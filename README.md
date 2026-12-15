# Tirol Jet ✈️

Fly a fighter jet over **Innsbruck** and the Inn valley — real terrain (AWS Terrain Tiles),
real aerial photos (basemap.at, CC BY 4.0) and real buildings (© OpenStreetMap contributors).

## Play
**Play online: https://cesipy.github.io/tirol-jet/** (desktop browser with a keyboard; first load ~25 MB).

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
| `Backspace` | end the tutorial (first flight: take-off, climb, turn, missile + gun on a practice target, flares) |

On a Mac, F2/F3/F4 are media keys: use `` ` `` (profiler), `P` (graphics) and `.` (weather) instead.
The game pauses by itself when the window loses focus.

### Desktop app (Linux)
`app/` wraps the game in Electron: its own window, no web server, and on Linux it starts itself on the NVIDIA card
(PRIME render offload; `DRI_PRIME=1` with Mesa drivers) instead of the integrated GPU.
```
cd app && npm install
npm start                # run from the repo
npm run dist:linux       # app/dist: Tirol Jet-1.0.0.AppImage + tirol-jet_1.0.0_amd64.deb (x64; builds on macOS too)
```
Install: `sudo apt install ./tirol-jet_1.0.0_amd64.deb` (menu entry "Tirol Jet"), or `chmod +x "Tirol Jet-1.0.0.AppImage"` and run it.
`F11` = full screen. `TIROLJET_GPU=default tirol-jet` keeps the desktop's default card. **Einstellungen → Grafik** shows the card in use.

### Linux with an NVIDIA card next to an integrated GPU (in a browser)
Easiest: `./play.sh` (local copy) or `./play.sh online` (published game) starts Chrome / Chromium / Firefox as its own
instance on the fast card. By hand:

The game asks the browser for the fast GPU, but on Linux Chrome and Firefox ignore that wish and render on the integrated one.
**Einstellungen → Grafik** shows which card the game got. To use the NVIDIA card (proprietary driver), start the browser with
PRIME render offload and reload the game:
```
__NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia google-chrome --ozone-platform=x11     # or: ... firefox
```
(`--ozone-platform=x11`: on a Wayland desktop Chrome otherwise runs natively on Wayland and stays on the integrated GPU.)
(Close every browser window first, otherwise the running browser process is reused. With the open-source driver:
`DRI_PRIME=1 firefox`.) If the settings show a software renderer (llvmpipe / SwiftShader), switch on hardware acceleration in the
browser settings and check `chrome://gpu`.

The game is in English by default; **Settings → Language** switches to German (`?lang=de` / `?lang=en` for one visit).

Settings (graphics, difficulty, kill cam, invert, sound, free-flight start LOWI / München) are under **Einstellungen** in the menu.

## Rebuild the map data
```
python3 tools/build_map.py      # terrain + base photo
python3 tools/build_extras.py   # hi-res photos, buildings, forest mask
```
See ARCHITECTURE.md for how the code is organised.
# tirol-jet
