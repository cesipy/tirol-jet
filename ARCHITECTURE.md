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
- `postfx.js` (used by graphics.js) – post pipeline: shadows → scene (HDR + depth) → [cloud pass] → AO (half res, log depth,
  depth-aware blur) → dual-filter bloom → log-luma + 1×1 adapted exposure → ONE final pass (AO + bloom + sun flare + grade +
  vignette + exposure × gentle auto exposure + ACES + sRGB + dither) → SMAA / FXAA. `ctx.post` (`configure(q)`, `setSize()`,
  `uniforms` = final-pass uniforms, `readLum()`). Debug: `?ao=0 ?aa=fxaa|smaa|none ?autoexp=0`.
- `shadows.js` (used by graphics.js) – cascaded sun shadows: 2–3 texel-snapped bounding-sphere cascades in one depth atlas
  (hardware PCF), casters = meshes with `castShadow` (scan 2×/s, own render layers; `userData.shadowLayer = 'trees'` → near
  cascades only; buildings.js far-LOD boxes in the last cascade, refreshed every 2nd frame), drawn with depth-only twins of their
  materials (same vertex hooks). Receivers: every lit material with the atmosphere uniforms (patched three.js light loop: sun =
  directional light 0, direct light only), plus `tjSunShadow(worldPos, worldNormal)` in the terrain / water shaders
  (`SHADOW_GLSL`). `ctx.shadows` (`state`, `configure(q)`, `render()`). `?shadows=0` disables.
- `flight.js`, `jet.js` – plane state (`ctx.plane`), flight model, camera, jet model.
- `weapons.js` – cannon, balloons, `ctx.fx.explode`. `race.js` – ring race. `hud.js` – HUD/minimap/labels/stats.
- `input.js` (`ctx.input.key(...codes)`, `ctx.input.onPress(fn)`), `audio.js` (`ctx.audio.burst/tone`).
- `ui.js` (optional, last) – menu sheets Steuerung/Einstellungen (`ctx.ui.openSheet`), persisted settings (difficulty, invert, sound, kill cam), weak-GPU tip, HUD toggle **H** (`ctx.hudHidden`, `body.hud-off`), photo mode **O** (`ctx.photo`: pauses the game, main.js calls `ctx.photo.updateCamera` instead of the chase camera; orbit by drag/wheel, WASD/QE, 1–4 presets, Enter = PNG). A handled Escape sets `e.tjHandled` so main.js skips it. The menu shows a **Hangar** button only when a module defines `ctx.openHangar()`.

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
| antialias | – | – | – | canvas MSAA (reload); unused with post-processing (the pipeline does AA) |
| aa / msaa | fxaa / 0 | smaa / 0 | smaa / 4 | postfx.js: final AA pass; MSAA samples of the HDR scene target (live) |
| ao | – | on | on | postfx.js: half-res AO from the log depth (live) |
| bloom / bloomRes | off / .25 | on / .5 | on / 1 | postfx.js dual-filter bloom; level 0 = screen × bloomRes / 2 (live) |
| clouds / cloudSteps | low / 12 | medium / 18 | high / 26 | graphics.js cloud pass |
| shadows / shadowCascades / shadowMapSize | – | on / 2 / 2048 | on / 3 / 3072 | shadows.js cascaded sun shadows (live) |
| trees / treeRadius / treeMax | on / 1.5 km / 15 k | on / 3.5 km / 60 k | on / 6 km / 150 k | trees.js |
| buildingDetail / buildingLodDist | 0 / 4.5 km | 1 / 9 km | 2 / 16 km | buildings.js |
| particles / particlesMax | 0.4 / 6 k | 0.7 / 12 k | 1 / 22 k | budget fraction / count (missiles.js, bombs.js) |
| hiresPhotos / anisotropy | – / 2 | on / 8 | on / 16 | graphics.js hi-res chunk photos; texture anisotropy |
| terrainLod | 0.6 | 1.0 | 1.6 | multiplies the terrain LOD distances |
| hudPixelRatio | 1 | 1.5 | 2 | suggested cap for the 2D HUD canvas (hud.js) |

`ctx.quality` is one object mutated in place on change (keep the reference, or re-read fields each frame). On a change,
main/perf apply pixel ratio, frame cap, terrain LOD, anisotropy and particle budget live, then call `ctx.onQualityChange` hooks
`fn(q, prev)`; things a module can't rebuild live (trees, buildings, AA, hi-res photos) apply after a reload (the message says so).
Dynamic resolution: EMA of the rendered-frame interval; > 1.12× budget (≈ 18.7 ms at 60 fps) for 1.5 s while the CPU is not
the bottleneck → `ctx.perf.renderScale` −1/16 (min = 0.75 / quality.pixelRatio); headroom for 4 s → +1/16; ≥ 2 s between
changes, the up-wait doubles (≤ 60 s) when a raise is undone within 8 s (no churn). The canvas / drawing buffer never changes:
postfx.js draws the scene, cloud and AO passes into the top-left sub-rectangle of its full-size targets (viewport + uv scale
uniforms, no reallocation) and the final pass upsamples bilinearly (bloom, AA at full size). Pixel-size uniforms of point
sprites use `renderer.domElement.height * perf.renderScale` / `perf.renderPR()` (airport, traffic, bombs, missiles, threats).
Shader / pipeline warm-up (main.js `precompile()`, at boot and after the deferred modules): `compileAsync` of the whole scene
(hidden objects made visible) + the shadow depth twins (`ctx.shadows.scan()` first), then `perf.warmDraw()` draws every
object once - hidden pools, all LOD levels, empty instanced / ranged buffers with one element - into an 8×8 corner of the HDR
scene target and the shadow atlas (ANGLE/Metal builds a program's GPU pipeline at its first draw). weather.js builds all
weather layers at init (hidden), graphics.js keeps the PMREM background program alive: no program link during play.
Draw-call budget: eurofighter.js batches each LOD level into 3 meshes (skin / standard parts with per-vertex material slots /
unlit lights) with per-vertex part ids + `tjPart[]` matrices for the moving parts (`?jetbatch=0` = old scene graph) and the
afterburner plumes into 3 (shadow casters: 2 per cascade).
Transparent order: ground light points (traffic, airport: renderOrder −6) → cumulus sprites (−5) → everything else, so clouds
and the fog sea cover the lights; the airport lights also get the weather fog transmittance (fog sea, overcast deck).
Profiler overlay: **F2** or **`** (also `?perf=1`): FPS, frame/CPU ms, renderer.info (counted over all composer passes:
`info.autoReset` is off and reset once per frame), pixel ratio, terrain LOD counts, per-module update ms, boot timings.
`ctx.perf`: `mark(name)` boot timing, `addTime(name, ms)`, `shouldYield(ms)` / `await yield()` for long init loops,
`setQuality(level)`, `toggleOverlay()`, `holdDynRes(secs)` (call before a known hitch). Tab hidden → no rendering.
Hitch avoidance (fast flight / quick turns): `ctx.perf.preupload(mesh)` queues a mesh whose buffers should be on the GPU before
it is first seen; `pumpPreupload()` (main loop, once per frame) uploads ≤ ~3 MB per frame by drawing the queued meshes with an
override material into a 1×1 target (world.js: all terrain LOD geometries at boot; buildings.js: each cell one cell before its
visibility range). shadows.js renders the cascades through a proxy scene sharing `scene.children` (three.js keeps the light
setup per scene: rendering the main scene with light-less shadow cameras re-derived every lit material's program every frame
→ ~1 MB garbage/frame). photostream.js uploads ≤ `maxTiles` (2/3/4) tiles per frame on top of its ms budget and centres its
rings on a low-passed look-ahead direction. graphics.js cumulus: full O(n log n) sort when the puff count changes.

### Combat polish (salvo lock, CCIP circle + cluster bombs, gun lead, impacts, high-G, ejection, radio)
| feature | logic | drawing / sound |
|---|---|---|
| Missile salvo: X/Enter press = 1 missile at once (slot 1 = its target); held > 0.3 s sweeps the 30° cone, one lock per 0.35 s, up to 4 slots (≤ missiles), release ripples one missile per unfired slot 0.15 s apart | `weapons.js` → `ctx.salvo {holding, active, targets[{tg,t}], lockT, queue, max}`; needs `ctx.missiles.{fire(tg, force), inView, inCone, inKeep, canUse, stock}` (missiles.js). `ctx.input.onRelease(fn)` (input.js) | hud.js: numbered red diamonds 1–4 + SALVO slot bar |
| Missile retargeting: a guided missile that loses its target (killed, decoy gone, overshoot, out of the seeker) picks a new one in its own 35° cone ≤ 4.5 km with line of sight, preferring targets no other missile chases; max 2× per missile | `missiles.js` retarget() | |
| CCIP impact circle; **N** toggles bombs GP / CLU (cluster: opens 2.4 s before impact, 12–16 bomblets on a 105 m disc, small blasts + craters, one damage.js area blast) | `bombs.js` → `ctx.bombs.ccip {valid, p, t, onTarget, radius, mode}`, `ctx.bombs.mode/setMode/subs` | hud.js: circle draped on the terrain (dashed = CLU); bombs.js: pipper |
| Gun lead pipper (target ≤ 1.2 km: missile lock, else nearest ≤ 25° off the nose); exact for the straight-flying rounds | `weapons.js` → `ctx.gunLead {valid, tg, aim, dist, tof, err, hitR, shoot}` | hud.js: pipper + range arc, SHOOT |
| Cannon impacts: terrain dust + sparks, roof sparks, water splashes (`ctx.water.isWater/levelAt`) | `weapons.js` surface test | effects.js `ctx.fx.impact(pos, surface)` (bombs.js particles) |
| High G: wing-tip + canard-tip vapour trails; tunnel-vision vignette after ~1 s above 7 g | effects.js trails; vignette state in hud.js | |
| Ejection: integrity 0 → `ctx.eject.doom()` (threats.js), `plane.doomed` (flight.js: dead stick, spiral; weapons safe), 3 s EJECT window, **J** = canopy + rocket seat + chute; no E → `crash('Shot down!')` | effects.js `ctx.eject {phase, t, window, doom(), eject()}`; also owns the camera while ejected | hud.js EJECT prompt; main.js master caution "EJECT · J" via `ctx.warning` |
| Radio callouts Fox Two / Splash / Missile Warning / Winchester | `ctx.audio.radio(kind)`; table + cooldown gate `RADIO`, `makeRadioGate` in audio/mix.js; triggers in missiles.js (launch, kill, last missile) and threats.js (new inbound) | audio.js: squelch, static, tones through a band-pass + soft-clip chain, SpeechSynthesis (`?novoice` = tones only); `ctx.radioCaption` subtitle (hud.js) |

### Bomb explosion visuals (`blast.js`)
`ctx.blast(pos, {energy, kind: 'he'|'guided'|'cluster'|'practice', onWater, onRoof, normal, delay, sound, points|count+radius, spread})`
→ delay (s) until the shock reaches the camera. Visuals only (no damage / craters / scorch: the caller keeps those): HDR flash
sprites + one always-present PointLight (intensity 0 when idle) + lens dirt / streak overlay, terrain-draped ground disc (light pool,
shock edge, dust skirt, grass ripples, water foam), condensation shell, fireball → billowing smoke with a mushroom cap for energy > 0.5,
earth fountain / water column, sparks, instanced ballistic debris (bounce, landing dust, trails, burning spots), 60–110 s smoke
column drifting with `ctx.wind`; camera shake + FOV punch delayed by distance / 340 m/s (render wrapper, keeps bombs.js' marker).
Puffs: two GPU-animated instanced ring buffers (6144 fast / 2048 slow), lighting + aerial perspective per vertex (sky.js
`ATMOS_GLSL` / `ATM_UNIFORMS`), counts scaled by `quality.particles`. All pools are built hidden in init() → main.js precompile.
`ctx.blast.reset()`, `.stats()`, `.now`, `.cam = {p, look}` (debug camera).

### Hooks on ctx
`hudHooks` fn(hx,w,h) · `miniHooks` fn(mx,toMini) · `resetHooks` fn(mode) · `statHooks` fn()→html ·
`targets` [{pos,vel,radius,alive,kind,hit(src)}] · `toScreen(p)`→{x,y,behind,cx,cy,dist} ·
`render()` (replace for post-processing) · `onResize` [fn] · `warning()`→string · `spawnPlane(mode)` ·
`showMsg(html,secs)` · `crash(reason)` · `fmt(t)` · `orthoTex`, `orthoImg`, `jet`.

### Combat & stunt bundle (airshow.js, wingman.js, flight.js Cobra, combat.js waves)
| feature | key | module / API |
|---|---|---|
| Red-white-red smoke (wing tips red, tail white, ~32 s persistent ribbons, lit by ATMOS + flare light, freezes in photo mode) | **1** | `airshow.js`: `ctx.illumFlares.smoke {on, toggle(), set(v, quiet)}`; one instanced ring-buffer draw call (double-sided) |
| Parachute illumination flares (8 / sortie, ~20 s burn, 3 fixed PointLights assigned to the brightest flares) | **2** | `ctx.illumFlares {list, illuminates(pos), light(pos) → 0..1, drop(), stock, reset()}` |
| Cobra / AoA override (FCS limiter off, ~90° AoA, post-stall braking, auto-recovery on release; ~250–700 km/h, gear up, ≤ 4 s) | hold **K** | `flight.js`: `controls.cobra`, `plane.cobra {active, aoa, t, rec, block, latch}`; HUD cue via hudHooks |
| Photomesh prototype toggle (moved from K) | **0** | `photomesh.js` |
| Mach-1 shock cone (same detector as the sonic boom) | – | `effects.js`: `ctx.fx.shockCone(strength, hold)`, `.clear()`, `.state` |
| Bomb impacts → blast.js (one call per GP impact, one per cluster pattern; legacy visuals only as fallback) | – | `bombs.js` |
| Bomber/gunship escort waves (n % 4 == 3), Ace bandits, armoured-train boss on the Unterinntalbahn (n % 8 == 4, escapes into a tunnel), night ops (every 5th wave: ground units hidden unless flare-lit / < 1.2 km / firing), flak searchlights (8 pooled cones, nightFactor ≥ 0.35) | – | `combat.js`: `ctx.combat.{enemyAir(), waveSpec(n), isHidden(u), train, beams}`; rail polyline from `tools/build_rail.py` (OSM) |
| Wingman "Falke 2" (Luftkampf only, loose formation, own gun/missiles, not in ctx.targets) | – | `wingman.js`: `ctx.wingman {pos, vel, alive, hp, hit(dmg), callsign, state}`; kills via `target.hit('wingman', dmg)` → kill feed ROTTE, 50 % score |
