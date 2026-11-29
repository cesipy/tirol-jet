# Tirol Jet – architecture

Plain JavaScript ES modules + three.js 0.170 (from unpkg via the import map in `index.html`). No build step.
Run with `./play.command` (or `python3 -m http.server` in this folder) — ES modules need http://, not file://.

## Data (built by Python in `tools/`, loaded as classic <script>s that set globals)
| global | file | content |
|---|---|---|
| `TERRAIN` | data/terrain.js | 1280×1024 heights (uint16 LE, metres×4, base64), bounds west/east/north/south (Web-Mercator z12 tiles x 2176–2180, y 1434–1437) |
| `ORTHO` | data/ortho.js | 4096×3276 JPEG data-URL of the whole map (basemap.at orthophoto, ~8 m/px) |
| `HIRES` | data/hires_*.js | array of `{cx, cy, img}`: 2048² JPEG for terrain chunk (cx,cy) (~3.2 m/px). 8 chunks: cx 0–3, cy 1–2 |
| `BUILDINGS` | data/buildings.js | `{n, v:2, data, ext}` (built by `tools/encode_buildings.py` from OSM + Land Tirol laser heights). `data` base64 (unchanged legacy layout): per building `u8 npts, u8 height_m (roof top above ground), u8 type`, then npts × (`i16 x, i16 z`) world metres, ring not closed. type: 0 house,1 apartments/public,2 commercial/industrial,3 farm,4 church,5 garage/shed/hut. `ext` base64, same order, per building 8 bytes `u16 height_dm, u16 eave_dm, u8 roof (0 flat,1 gabled,2 hipped,3 pyramidal,4 dome,5 skillion,6 half-hipped), u8 flags (1 laser-measured, 2 roof colour follows, 4 wall colour follows, 8 tower, 16 ridge across short axis, 32 church w/o tower polygon, 64 roof colour sampled from the orthophoto), u8 levels, u8 0` + optional `u8 r,g,b` roof colour (tag, else photo median, white-balanced), then optional `u8 r,g,b` wall colour (sRGB). Runtime: `ctx.buildings = {list, query(x,z,r), topAt(x,z)→roof-top y or -Infinity, stats}` (set once footprints are prepared; geometry streams in afterwards, `ctx.buildingsReady` = promise) (buildings.js; list items have `pts` world ring, `x0..z1` bbox, `base`, `g0` ground, `top`, `h`, `eave`, `roof`, `type`) |
| `FOREST` | data/forest.js | `{w,h,data}` 1-bit mask (LSB-first, row-major) same extent/size as ORTHO: 1 = tree pixel |

## World frame
x = east (m), y = up (real metres above sea level), z = south (m); north = −z. Map is ~33.8 × 27 km centred on 0,0.
Objects face −Z (three.js convention). Heading in degrees = `atan2(dir.x, -dir.z)`.
Terrain = 5×4 chunk meshes (`world.chunks`, each 256×256 cells of ~26.4 m, `mesh.userData = {cx, cy}`),
attributes `position (f32), normal (i8 normalised), uv (whole-map), uvHi (0..1 within chunk), color (u8 = baked shade / 1.12)`.
LOD: each chunk has `userData.lods` = 3 geometries (grid stride 1/2/4) sharing the same attributes; `world.updateTerrainLod(camPos, quality.terrainLod)`
(main loop) swaps `mesh.geometry` by camera distance (`LOD_DIST` 3/9 km). A vertical skirt around each chunk hides LOD cracks
(on the map border it reaches the flat ground ring at `GROUND_Y` = 560 m, which has a hole under the map: no overdraw).
Read terrain heights from `world.hts`/`heightAt`, never from the mesh (far chunks are coarse).

## Modules (src/)
- `ctx.js` – shared `ctx` object (see comments there). Everything talks through it.
- `main.js` – renderer, boot, menu, modes, main loop. **Integration file – only the lead edits it.**
- `world.js` – terrain data, `heightAt(x,z)`, `ll2world(lat,lon)`, places, `RUNWAY {a,b,width,elev,hdg,length}`.
- `sky.js` – fog, lights, sky dome, clouds. `SUN_DIR` = direction towards the sun.
- `flight.js`, `jet.js` – plane state (`ctx.plane`), flight model, camera, jet model.
- `weapons.js` – cannon, balloons, `ctx.fx.explode`. `race.js` – ring race. `hud.js` – HUD/minimap/labels/stats.
- `input.js` (`ctx.input.key(...codes)`, `ctx.input.onPress(fn)`), `audio.js` (`ctx.audio.burst/tone`).

### Optional feature modules
main.js dynamically imports, if present, `graphics.js, buildings.js, trees.js, missiles.js, effects.js, environment.js, bombs.js`
(all fetched in parallel, initialised in this order). Each may export `async init()` (called once after core init) and
`update(dt, now)` (every frame, after camera update). **`buildings` and `trees` are deferred**: their `init()` runs after the menu
is on screen (the loading screen does not wait for them); they join the update loop when ready (`ctx.deferredReady` = all done).
Other modules must not assume `ctx.buildings` / trees exist during their own `init()`.

## Performance / ctx.quality (`perf.js`)
`perf.js` is imported by main.js before the renderer and all modules, so `ctx.quality` is ready in every `init()`.
Levels `low | medium | high`: auto-detected (GPU name via WEBGL_debug_renderer_info, cores; never auto-high; M1 Pro → medium),
overridable with `?q=low|medium|high`, saved in localStorage `tiroljet_quality` when the player picks one (menu `<select id="quality">`, key **P**/F3).

| field | low | medium | high | meaning |
|---|---|---|---|---|
| pixelRatio | 1.0 | 1.25 | 2.0 | cap, min(devicePixelRatio, x); dynamic resolution lowers it (≥ 0.75) |
| fpsCap | 30 | 60 | 0 (display) | frame limiter; the menu always runs at 30 |
| antialias | – | – | MSAA | canvas MSAA (reload); post-processing uses FXAA |
| bloom / bloomRes | off / .25 | on / .5 | on / 1 | graphics.js |
| clouds / cloudSteps | low / 12 | medium / 18 | high / 26 | graphics.js cloud pass |
| shadows | – | – | on | shadow maps (if a module adds them) |
| trees / treeRadius / treeMax | on / 1.5 km / 15 k | on / 3.5 km / 60 k | on / 6 km / 150 k | trees.js |
| buildingDetail / buildingLodDist | 0 / 4.5 km | 1 / 9 km | 2 / 16 km | buildings.js |
| particles / particlesMax | 0.4 / 6 k | 0.7 / 12 k | 1 / 22 k | budget fraction / count (missiles.js, bombs.js) |
| hiresPhotos / anisotropy | – / 2 | on / 8 | on / 16 | graphics.js hi-res chunk photos; texture anisotropy |
| terrainLod | 0.6 | 1.0 | 1.6 | multiplies the terrain LOD distances |
| hudPixelRatio | 1 | 1.5 | 2 | suggested cap for the 2D HUD canvas (hud.js) |

`ctx.quality` is one object mutated in place on change (keep the reference, or re-read fields each frame). On a change,
main/perf apply pixel ratio, frame cap, terrain LOD, anisotropy and particle budget live, then call `ctx.onQualityChange` hooks
`fn(q, prev)`; things a module can't rebuild live (trees, buildings, AA, hi-res photos) apply after a reload (the message says so).
Dynamic resolution: EMA of the rendered-frame interval; > 1.12× budget (≈ 18.7 ms at 60 fps) for 1.25 s → pixel ratio −0.125
(min 0.75); headroom for 4 s → +0.125 (back-off doubles if a raise doesn't hold). Every change calls `renderer.setPixelRatio`,
`setSize` and all `ctx.onResize` hooks (EffectComposer passes must re-read `renderer.getPixelRatio()` there).
Profiler overlay: **F2** or **`** (also `?perf=1`): FPS, frame/CPU ms, renderer.info (counted over all composer passes:
`info.autoReset` is off and reset once per frame), pixel ratio, terrain LOD counts, per-module update ms, boot timings.
`ctx.perf`: `mark(name)` boot timing, `addTime(name, ms)`, `shouldYield(ms)` / `await yield()` for long init loops,
`setQuality(level)`, `toggleOverlay()`, `holdDynRes(secs)` (call before a known hitch). Tab hidden → no rendering.

### Hooks on ctx
`hudHooks` fn(hx,w,h) · `miniHooks` fn(mx,toMini) · `resetHooks` fn(mode) · `statHooks` fn()→html ·
`targets` [{pos,vel,radius,alive,kind,hit(src)}] · `toScreen(p)`→{x,y,behind,cx,cy,dist} ·
`render()` (replace for post-processing) · `onResize` [fn] · `warning()`→string · `spawnPlane(mode)` ·
`showMsg(html,secs)` · `crash(reason)` · `fmt(t)` · `orthoTex`, `orthoImg`, `jet`.
