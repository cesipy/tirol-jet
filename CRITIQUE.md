# Tirol Jet: QA critique

Living document from the QA agent. Severity: **P0** = broken / crash / unplayable · **P1** = clearly hurts play or looks wrong ·
**P2** = noticeable polish item · **P3** = nice-to-have / hygiene. Each item names the owning file, the evidence and a concrete fix.

Screenshots are in the QA scratchpad (`…/scratchpad/qa/NN-name.png`; regenerate them with `tests/run.sh --shots`).
They are captured headless at 1024×640 on the M1 GPU (ANGLE/Metal), 60 fps, dusk preset.

**How to test:** `tests/run.sh` (unit + smoke) · `tests/run.sh --unit` (2 s, no browser) · `tests/run.sh --shots` (adds the screenshot tour).
Details are at the bottom.

---

## Overall verdict (first pass, 12:20)

The game already looks good. The dusk Inn valley with alpenglow on the Nordkette, lit windows and a low sun behind the airport
(`17-sun-glare.png`, `06-crash.png`) is genuinely atmospheric. The flight model is solid: take-off, landing, 9 G limit, roll rate,
supersonic only with afterburner and at altitude all pass the bench. The main weaknesses are **clutter and overlap in the HUD**,
**the start on an invisible runway**, **weak crash and impact feedback**, and **performance headroom**: 3.8 M triangles and about 400 draw calls
at the spawn point, mostly full-resolution terrain.

## Top 5 improvements that would make it feel much better

1. **Declutter the HUD centre** (hud.js, missiles.js, bombs.js, race.js). Today the town labels, peak labels, target boxes, the
   ring marker, lock symbology and the start banner all fight for the same 200 px around the boresight (`20-missile-lock.png`,
   `22-missile-impact.png`, `07-race-start.png`). Fade place labels within ±12° of the boresight. Hide town labels when a target is
   locked. Move the banner to the top third. Drop the per-target "DRONE 15.5" text unless that target is selected.
2. **Make the runway visible and fun to leave** (flight.js / graphics.js). Add tarmac, threshold bars, "08"/"26" numbers, a centreline
   and dusk edge lights (green/white/red). The first thing the player sees is a brown blur (`10-runway-start.png`). Respawn
   **airborne** after a crash in free mode (see G1).
3. **Real crash and impact feedback** (flight.js → reuse `ctx.missiles.boom`). The crash shot shows no fireball at all (`06-crash.png`).
   Bomb hits are small grey puffs (`23-bomb-impact.png`). Add a fireball, a flash, a shock ring, burning debris and a short camera
   pull-back.
4. **One coherent amber HUD at every window size** (hud.js + modules' HUD hooks). Several modules still draw in the old green palette,
   and the tapes collide with the instrument panel and minimap at 1024×640 (see U1–U3).
5. **Terrain LOD** (world.js / graphics.js). 2.6 M of the 3.8 M triangles per frame are full-resolution terrain chunks,
   including chunks 20 km away. A 2-level LOD (or skipping every other vertex beyond 6 km) frees headroom for trees and effects.

---

## Bugs

| # | Sev | Owner | Problem | Evidence | Fix |
|---|---|---|---|---|---|
| B1 | ~~P0~~ fixed 12:20 | environment.js | Buildings v2 decoded with a 4-byte header: 3610 instead of 49510 buildings, so phantom building hits occurred at 150 m AGL over Innsbruck | `unit/environment.test.mjs` | Fixed by owner; the test now guards it |
| B2 | P1 | flight.js | Crash shows **no visible explosion**. `crash()` calls the legacy `ctx.fx.explode` (weapons.js additive `PointsMaterial`), which is nearly invisible after ACES/exposure at dusk | `06-crash.png` (0.6 s after the "HIT A BUILDING!" crash: no fire, no smoke) | In `crash()` call `ctx.missiles?.boom?.(plane.pos, 2.5, true) ?? ctx.fx.explode(...)`, or move a shared `fx.boom` into effects.js. Also leave a burning wreck / smoke column for the 3 s respawn delay |
| B3 | P2 | index.html (menu) | Kneeboard and boarding passes say **"GATE RWY 26"**, but `spawnOnRunway()` puts the jet at the west threshold heading 082°. That is **runway 08** | `01-menu.png`, `10-runway-start.png` (HDG 082) | Say "RWY 08", or spawn at the east end heading 262° if 26 was intended (26 is the usual departure with the up-valley wind) |
| B4 | P2 | index.html | The kneeboard lists no **V = bomb** and no **Y** (missile target key) | `01-menu.png` | Add "V · Drop bomb" and "Y · …" rows |
| B5 | P3 | flight.js / hud.js | On the ground at 0 kt the HUD shows **AoA −5°** and speed tape "5" while SPD is 0. AoA is computed from the 3 kt wind | `10-runway-start.png` | Show AoA "--" below 30 m/s. The tape shows airspeed, so label it IAS, or show ground speed on the ground |
| B6 | P3 | hud.js | Tape side-labels "M 0.00 / 1.0 g" (left) and "R 431 / VS" (right) are half hidden under the instrument panel and minimap at 1024×640 | every in-flight shot, e.g. `14-nordkette-ridge.png` | Derive tape height `H` from the free space between the top bar and the panel/minimap, or move those labels above the tapes |
| B7 | P3 | main.js | Absent optional modules (`trees.js` today) produce red 404 errors in the console on every load | smoke log | Keep a manifest (`src/modules.json`) or `fetch(HEAD)` before `import()` |

## UX / gameplay

| # | Sev | Owner | Problem | Evidence | Fix |
|---|---|---|---|---|---|
| U1 | P1 | hud.js, missiles.js, race.js | **Centre clutter**: labels, target boxes, range texts, the lock diamond and the ring marker all overlap. "DRONE 15.5" sits on top of "HALL IN TIROL" sits on top of "ABSAM" | `20-missile-lock.png`, `22-missile-impact.png`, `16-labels-vs-photo.png` | Label declutter pass: screen-space collision test, drop the lower-priority label. Fade place labels near the boresight and when a lock is active. Cap target boxes to the 4 nearest |
| U2 | P1 | missiles.js, environment.js | Legacy **green** HUD elements ("TARGETS" list, "MSL 8/8 SAFE", WIND rose) clash with the amber design. "MSL 6/8 LOCKING" is drawn *under* the instrument panel | `22-missile-impact.png` (bottom centre), `10-runway-start.png` | Use hud.js colours (`#FFD891` + dark halo). Draw module text through a shared `ctx.hud.txt()` helper. Place the MSL line above the panel or inside it (the panel already has an MSL cell, so remove the duplicate) |
| U3 | P1 | hud.js | Instrument panel is ~45 % of the width and ~25 % of the height at 1024×640 and duplicates the tapes and the MSL line | all shots | Collapse it to 2 rows (THR · GEAR · G · M) at < 1280 px width. Hide KILL/TGT/BMB counters except when they change (flash for 3 s) |
| U4 | P1 | main.js / flight.js | **Respawn = runway, park brake, idle** after every crash in free mode, so each death costs ~15 s of taxi/take-off before you can play again | `free: respawns after crash — onGround=true` | Free mode: respawn airborne near the last safe position (like race mode does). Keep the runway start for the first spawn and for a "Land/Restart at LOWI" option |
| U5 | P2 | main.js | Start banners ("POP ALL 30 BALLOONS!", "BLUE HOUR") sit exactly over the boresight / horizon for 1.6–3 s | `10-runway-start.png`, `04-view-cockpit.png` | Move `#msg` to ~18 % from the top, smaller for non-critical toasts (time of day, sound) |
| U6 | P2 | race.js | First ring marker "Airport 0.9 km" is hidden behind the start banner. The race timer runs while you sit on the park brake | `07-race-start.png` | Start the race clock at lift-off (or the first throttle input). Show the ring marker above the banner |
| U7 | P2 | bombs.js | Bomb impact reads as 4 small grey puffs. There is no flash or fireball at dusk, and the crater is not visible from 500 m | `23-bomb-impact.png`, `24-bomb-aftermath.png` | Additive fireball sprite (0.3 s, ~60 m), dust ring, dark crater decal with bigger contrast. Also a camera shake when within 1.5 km (exists, verify) |
| U8 | P2 | graphics.js / sky.js | At dusk the shadowed slopes are nearly black (19–23 % of pixels < 6/255) and low passes over Gnadenwald lose all depth cues | `13-gnadenwald-slopes.png` | Raise the ambient/sky fill in shadow by ~30 %, or add subtle contour/aerial-perspective contrast. Make the terrain AGL warning more prominent below 150 m at night |
| U9 | P3 | hud.js | Heading-tape beacon codes overlap when bearings are close ("GNW"+"ABS" become "GNWBS" in `02-free-spawn` 1280 px) | `02-free-spawn.png` | The `used` spacing check exists for labels but triangles still overlap. Stagger vertically |

## Gameplay / fun

| # | Sev | Owner | Problem | Fix |
|---|---|---|---|---|
| G1 | P1 | missiles.js, bombs.js | **Nothing shoots back.** Drones only evade, and SAM/radar sites are passive. There is no threat, no reason to fly low through valleys, and the flares mechanic is one-sided. This is the biggest fun gap | SAM sites launch a slow, beatable missile when you're within ~6 km and above 300 m AGL: RWR tone, "MISSILE" warning, break turn or terrain masking defeats it. Give the player flares on F/Shift+X with the same decoy logic the drones use. Radar sites "paint" you (HUD caret) so terrain masking matters |
| G2 | P2 | main.js / flight.js | A crash costs ~20 s: 3 s respawn, then the runway, park brake and take-off (see U4). In race mode respawn is airborne (good) | Airborne respawn in free mode, or a "Quick start: airborne" option in the menu |
| G3 | P2 | bombs.js / hud.js | No score or progression connecting the three activities (balloons, drones, sites). Each has its own counter in the panel | One mission score + a short debrief on Esc (time, hits, accuracy, landings). Best scores in localStorage |
| G4 | P3 | flight.js | Landing is modelled well (touchdown, hard landing, roll-out, "Landed – nice!") but nothing rewards it | Score/medal for a smooth landing (sink < 2 m/s, on the centreline). Re-arm/refuel on landing (.todo "Next") gives it purpose |

## Visual

| # | Sev | Owner | Problem | Evidence | Fix |
|---|---|---|---|---|---|
| V1 | P1 | flight.js/graphics.js | **Runway not visible**: the orthophoto at grazing angle is a brown smear with no markings or lights | `10-runway-start.png`, `07-race-start.png` | Runway mesh (45 m × 2000 m, 0.3 m above the flattened terrain, polygonOffset), threshold piano keys, numbers, centreline, plus edge/threshold/approach lights (instanced sprites) that bloom at dusk |
| V2 | P2 | sky.js | Cumulus puffs read as flat peach **cotton balls**: uniform, round, the same brightness everywhere, no dark bases | `12-lowpass-absam.png`, `18-cockpit.png` | Darker flat bases (shade by `hrel`), stronger self-shadowing away from the sun, fewer and bigger clusters, and fade the far ones into haze |
| V3 | P2 | jet.js / sky.js | The jet in the valley at dusk is a near-black silhouette (terrain shadow kills direct sun). Correct, but it loses the model | `10-runway-start.png` | Add a small rim/fill light that follows the camera (or raise env-map intensity on the jet material), plus nav lights (red/green wingtips, white strobe) |
| V4 | P3 | buildings.js | Buildings at distance have identical cream walls and form a bright band at the horizon in the shaded valley | `10-runway-start.png`, `15-innsbruck-city-low.png` | Darken walls with distance or AO-by-height. Apply the same terrain shadow term (`sunVisibility`) to buildings |

## Realism (physics bench: `tests/unit/flight.test.mjs`)

Measured with `flightStep`:
- hands-off trim at 200 m/s holds the flight path (Δalt +80 m in 30 s)
- 9 G limit (peak ≤ 9.5)
- roll rate 150–280 °/s
- top speed: dry M 0.88 at 1500 m, afterburner M 1.24 at 1500 m and M 1.89 at 9000 m
- take-off roll 418 m, lift-off 91 m/s (178 kt) after 10.8 s
- 3° approach at 76 m/s: touchdown 80 m/s (155 kt), roll-out 779 m with brakes
- hard landing (8 m/s) and belly landing both crash correctly

| # | Sev | Owner | Item | Fix |
|---|---|---|---|---|
| R1 | P3 | flight.js | Lift-off 178 kt is ~25 kt faster than a real Typhoon (~150 kt) | Pitch authority on the ground needs `qbar > 1400` before it starts. Lower it to ~1000, or raise `CLflaps` with gear down |
| R2 | P3 | flight.js | 30 s hands-off drift of +80 m at trim: the FBW path-hold integrator is a bit loose | Add a small integral term on the flight-path error |
| R3 | info | world.js | Map is 33.2 × 26.6 km (ARCHITECTURE.md says 33.8 × 27). The runway is 2000 ± 120 m long, heading 81° true, elevation ~581 m. Peaks: Hafelekar, Patscherkofel and Bettelwurf within 90–120 m of the real heights (26 m DEM). All tests pass | Update ARCHITECTURE.md numbers |

## Performance (for the performance agent)

Measured headless on the M1 Pro GPU at 1024×640, pixelRatio 1 (so a Retina laptop at pr 1.5 shades **2.25×** these pixels):

| scene | draw calls | triangles | visible renderables | notes |
|---|---|---|---|---|
| menu fly-by | 124 | 2.97 M | 471 | |
| runway spawn | 397 | 3.81 M | 561 | heap 374–407 MB |
| low pass Absam | 216 | 1.81 M | | |
| Nordkette ridge | 248 | 2.95 M | | |
| cockpit over Innsbruck | 390 | 3.77 M | | |

FPS is vsync-capped at 60 on the M1, so there is no headroom figure. SwiftShader (CPU) renders the same scene at **0.5–0.9 fps**,
which means weak iGPUs will struggle. The GPU ms per frame (post vs scene) from the forced-sync bench will be added after the next run.

Ranked by expected cost, from code review:
1. **Terrain: 20 chunks × 131 k triangles = 2.6 M tris, always full resolution, no LOD** (world.js). Chunks 20 km away get the same
   26 m grid as the one under the jet, and the TERRAIN_FS shader (photo + hi-res + detail noise + snow/rock + water + atmosphere +
   shadow lookup) runs on all of them. **Fix:** per chunk, build 3 index buffers (stride 1/2/4 with skirts) and pick one by distance,
   for roughly −60 % triangles. Also cut far chunks by `camera.far` / fog distance.
2. **Post chain is ~13 full-screen passes**: RenderPass → UnrealBloom (5 mips × 2 blur passes + composite) → flare → OutputPass → FXAA
   (graphics.js `setupPost`), all at full resolution × pixelRatio. **Fix:** cap the composer pixel ratio at 1 (FXAA already smooths), run
   bloom at half resolution (`new UnrealBloomPass(new Vector2(w/2, h/2), …)`), fold flare + grade + vignette into the OutputPass (one
   pass instead of three), and offer a "Quality: low" menu toggle that disables bloom.
3. **Time-of-day transitions hitch**: `sky.js computeShadow()` sweeps 1.3 M cells and converts each to half float **every 0.35 s during a
   transition**. In node that is 25–35 ms CPU per call, plus a 2.6 MB texture upload, so expect a dropped frame 3× per second during each
   T transition. **Fix:** compute it in a Web Worker (or a fragment shader into a render target). At minimum use a FloatType texture
   (skip `toHalfFloat`) and time-slice over several frames.
3b. **trees.js regenerates almost continuously at speed**: `REFRESH = 220 m`, so at 250 m/s a new candidate job starts every
   ~0.9 s, and each job runs a 3 ms/frame slice. That is ~18 % of a 60 fps frame budget, spent permanently during normal flight.
   **Fix:** scale REFRESH with speed and altitude (above ~1500 m AGL, trees within 4 km are sub-pixel anyway), or only regenerate
   rows that left/entered the radius (ring-buffer by forest tile).
4. **Draw calls 300–400**: buildings are merged per 1.5 km cell (good). The rest is many small objects: 90 bullet meshes, 16 missile
   groups, 48+28 debris boxes, 12+10 sprites, balloons (2 meshes each × 30), drones, sites, rails, jet parts (~40 meshes). Most are
   hidden pools. **Fix:** InstancedMesh for bullets, debris and balloons. Merge the jet's static parts into ~5 meshes by material.
5. **Two separate full particle systems**: missiles.js 22 000 points + bombs.js 16 000 points, each with its own shader, glow texture
   and smoke texture. They are always drawn at the full MAXP range: 38 k vertices per frame even when no particles are alive. Smoke
   puffs near the camera cause heavy transparent **overdraw** (`22-missile-impact.png`: the trail fills the bottom third). **Fix:**
   one shared fx module (effects.js) with one particle buffer; `setDrawRange` only over the live window; clamp the on-screen point
   size (e.g. ≤ 25 % of viewport height) so a puff at 5 m does not cover the screen.
6. **weapons.js `explode()` allocates** a new BufferGeometry + PointsMaterial (+ GPU buffer) per call, and is called for *every cannon
   round that hits the ground* (≈16/s while strafing) and for every crash. **Fix:** route it to the pooled particle system above.
7. **CPU per frame, smaller items:**
   - `updateLabels` writes `style.left/top/opacity/display` for 15 labels plus the target labels every frame. Use `transform: translate()` and skip unchanged values.
   - `hud.js toScreen()` returns a new object per call; missiles.js already has an allocation-free `proj()`, so share it.
   - Canvas-2D HUD: every glyph is drawn twice (halo stroke + fill), which is ~150 text draws per frame. Cache static tape labels in an offscreen canvas.
   - `sortClouds` uses a closure comparator every 3 frames (fine).
   - `graphics.js sunVisibility()` does an 80-step terrain march plus a loop over all cloud puffs every frame (fine, ~0.1 ms).
8. **Memory: 370–410 MB JS heap.** The data globals (`window.ORTHO` 5.7 MB, 8× `HIRES` 1.2 MB, `TERRAIN`, `BUILDINGS`, `FOREST`
   strings) stay alive after decoding. **Fix:** `delete window.ORTHO` etc. once uploaded, and null `HIRES[i].img` after the texture is
   created.
9. `castShadow/receiveShadow` are set on buildings and the jet, but `renderer.shadowMap` is never enabled. This is harmless today, but
   if someone enables it, the merged building cells will cast into a single huge shadow camera. Remove the flags or plan cascades.

## Code / architecture

| # | Sev | Owner | Item | Fix |
|---|---|---|---|---|
| A1 | P2 | environment.js ↔ buildings.js | **Two independent building decoders and two spatial indices** (environment.js `decodeBuildings` + grid, and buildings.js `decode()` + `ctx.buildings`). B1 happened because they drifted apart | environment.js should use `ctx.buildings` (buildings.js loads first) and keep its own decoder only as a fallback. Put the format in one shared `src/data.js` |
| A2 | P2 | missiles.js ↔ bombs.js | Copy-pasted subsystems: particle ring buffer + shader, glow/smoke textures, debris pool, flash sprites, `attachRails`, `night()` | Extract into effects.js (`ctx.fx.emit`, `ctx.fx.boom`, `ctx.fx.debris`) |
| A3 | P3 | ctx.js | Comments are shifted: the `resetHooks` comment sits on the `targets` line. `ctx.missiles` / `ctx.bombs` / `ctx.buildings` / `ctx.timeOfDay` / `ctx.windAt` are not in the ARCHITECTURE.md hook list | Document every ctx field a module publishes |
| A4 | P3 | several | Debug camera URL params in three places (`?cam=` graphics, `?bcam=` buildings, `&bombcam` bombs) each override the camera inside `update()` | One `?cam=` handled in main.js |
| A5 | P3 | main.js | `window.__tj = ctx` exists, thanks. Tests rely on it | Keep it |

---

## Re-test 1 (12:30): unit 34/34 pass · smoke 48/49 (1 threshold too strict, fixed in the test)

**Fixed since the first pass (12:20)**
- B1 environment.js building decoder: fixed, guarded by `unit/environment.test.mjs`.
- U3 / B6 hud.js: the instrument panel is now 2 compact rows, and the tape side labels moved above the tapes. No more overlap with the panel/minimap at 1024×640.
- trees.js is now present. No console errors on load in menu, #free or #race.
- world.js now builds 3 LODs per chunk (2.66 M / 0.68 M / 0.17 M triangles at stride 1/2/4; indices valid, skirts < 400 m:
  new test `terrain mesh: every chunk / LOD …`).
- V2 sky.js: a new high cloud deck replaces the cotton-ball look in most views (`13-gnadenwald-slopes.png`). Much more dramatic.

**Still open / new**
- **P1 perf: `world.updateTerrainLod()` is never called** (grep: only its definition in world.js). Every visible chunk is still
  at LOD 0: at the runway the triangle breakdown is terrain 17 calls / **2.26 M tris**, buildings (MeshStandardMaterial) 276
  calls / 1.64 M tris, total 3.9 M. Wire it in main.js's frame loop (or graphics.js `update`) with `camera.position`.
- **P1 perf: GPU frame cost is 7–9 ms at 1024×640** on the M1 Pro (forced-sync bench, `smoke-results.json → perf.runway.gpu`).
  A full-screen MacBook window at pixelRatio 1.5 shades ~4.5× the pixels, so expect 25–35 ms (≈ 30–40 fps) unless bloom and FXAA
  run at reduced resolution (see Performance #2).
- B2 crash still has no visible explosion (`06-crash.png` re-shot). Trees and lit windows look great in the same shot.
- V1 runway still not visible. U2 green TARGETS/MSL/WIND elements are unchanged. U5 the start banner ("LOS GEHT'S — POP THE
  BALLOONS, HUNT THE DRONES!") still covers the boresight and the first ring marker.
- New P3 (hud.js): the left tape's top label "1.0 g / M 0.00" now overlaps peak labels at the left horizon
  (`10-runway-start.png`). Harmless, but it adds to U1.
- Test infra: a mid-edit syntax error in world.js (12:25) made the game hang on "Loading Tyrol…". The smoke test now reports
  a boot timeout with the captured errors, and unit tests FAIL (not skip) when an existing src module fails to import.

## Re-test 2 (12:46): unit 34/34 · smoke 43/49. All 6 failures were one test-infra false alarm (fixed)

The new optional module `photostream` is listed in main.js but not written yet, so the expected 404 was counted as an error.
The smoke test now reads the optional-module list from main.js itself.

**Fixed since re-test 1**
- **Terrain LOD is live** (perf.js + `world.updateTerrainLod` wired in main.js). At the runway, terrain went from 17 calls /
  2.26 M tris to **17 calls / 0.65 M tris**. Total triangles 3.9 M → **1.6 M**. GPU (forced sync, 1024×640, M1 Pro): **7.9 ms =
  5.9 ms scene + 2.0 ms post**. Other scenes 4.9–9.1 ms. Busiest: the low Innsbruck pass, 2.06 M tris / 289 calls / 9.1 ms.
  Buildings are now the biggest item: 259 calls / 0.98 M tris at the runway.
- **U2 fixed**: TARGETS list, MSL line and WIND rose are now amber with dark boxes (`20-missile-lock.png`, `10-runway-start.png`).
- **U8 fixed**: the dusk exposure went 0.8 → 1.05. Shadowed slopes are readable now (0–0.2 % black pixels instead of 12–23 %).

**Still open (unchanged in the screenshots)**
- **B2 P1**: the crash still shows no fireball (`06-crash.png`). Only the lit town is visible.
- **V1 P1**: runway still a smear, no markings or lights (`10-runway-start.png`).
- **U1 P1**: centre clutter at lock: "DRONE 15.5" over "HALL IN TIROL" under the lock box, and "1.0 g / M 0.61" over the
  "GROSSER BETTELWURF" label (`20-missile-lock.png`).
- **U5 P2**: the start banner still sits over the boresight. **G1 P1**: nothing shoots back yet.
- **New P2 (sky.js / graphics.js): "Dusk" now reads as late afternoon.** The brighter exposure is right for the terrain, but the sky
  is a saturated mid-blue with white-lit cloud tops (`12-lowpass-absam.png`, `10-runway-start.png`). The user asked for a *darker dusk
  mood*. Keep the terrain exposure, and deepen the zenith towards indigo (`zenith ≈ [0.03, 0.05, 0.16]`). Tint the cloud deck
  rose/grey with a darker underside away from the sun, and keep the bright band low on the western horizon only.

## Re-test 3 (12:59): unit 43/44 (1 skip) · smoke 49/49, all green

## Re-test 4: consolidated (15:32): unit 44 pass / 1 skip · smoke 49/49 · RESULT: PASS

Rendered headless on the M1 GPU (ANGLE/Metal) at 1024×640. All 9 optional modules except `photostream` (listed in main.js, not
written yet) are present: graphics, buildings, trees, missiles, effects, environment, bombs, water.

**Fixed since re-test 2**
- **B3** index.html: boarding passes and the kneeboard now say **RWY 08**, matching the spawn heading 082°.
- **B4** index.html: the kneeboard lists V (bomb + CCIP), X/Enter, Tab/⇧Tab and Y, and has a **graphics-quality selector**
  (GRAFIK: MITTEL) (`01-menu.png`).
- **U7** bombs.js: impacts now read well, with debris streaks, smoke columns and a burning wreck (`23-bomb-impact.png`).
- Performance (perf.js): terrain LOD, deferred buildings/trees, quality presets. Spawn frame **8.4 ms GPU** at 1024×640
  (7.7 scene + 0.7 post). Post-processing dropped from 2.0 to 0.7 ms. All scenes 4.8–8.9 ms. Load 3.6 s, steady 60 fps.

**Still open**
| # | Sev | Owner | Item |
|---|---|---|---|
| B2 | **P1** | flight.js | Crash still has **no visible fireball** (`06-crash.png`). `crash()` still calls the legacy `ctx.fx.explode` (flight.js:374). Call `ctx.missiles?.boom?.(plane.pos, 2.5, true)` or the bombs.js detonation effect instead, and leave a burning wreck for the respawn delay |
| V1 | **P1** | flight.js / graphics.js | **Runway still invisible**: brown smear, no tarmac, markings or lights (`10-runway-start.png`). The game *starts* there |
| U1 | **P1** | hud.js / missiles.js | Lock clutter: "DRONE 15.5" on top of "HALL IN TIROL" next to "ABSAM", and target boxes everywhere (`20-missile-lock.png`). Needs a label-collision / priority pass |
| G1 | **P1** | missiles.js / bombs.js | Nothing shoots back, so there is no tension. SAM sites should launch beatable missiles (RWR, flares, terrain masking) |
| U4/G2 | P1 | main.js / flight.js | Free-mode respawn is still on the runway with the park brake set: ~20 s lost per crash |
| U5 | P2 | main.js | Start banner over the boresight for 3 s (`10-runway-start.png`) |
| Dusk | P2 | sky.js / graphics.js | "Dusk" reads as late afternoon: saturated blue zenith, white-lit cloud deck (`12-lowpass-absam.png`, `15-innsbruck-city-low.png`). Deepen the zenith towards indigo and darken the cloud undersides. Keep the terrain exposure |

**New**
| # | Sev | Owner | Item |
|---|---|---|---|
| N1 | **P1 perf** | water.js | Water is **one mesh with 0.77 M triangles in a single draw call** at the runway: more than all visible terrain (0.65 M). It is refined to ~14 m triangles everywhere, with no culling or LOD. Split it into ~1.5 km cells like buildings.js (frustum culling), and refine only near the camera (or 2 LODs: 14 m within 3 km, unrefined ear-clip beyond) |
| N2 | P3 | index.html / hud.js | Place labels show through the menu backdrop ("GROSSER BETTELWURF" behind the title, `01-menu.png`). Hide `#labels` while the menu is open |
| N3 | P3 | ARCHITECTURE.md | Undocumented ctx fields (from `unit/contract.test.mjs`): SPAWN, missionText, hudStyle, timeOfDay, sunLight, hemiLight, lastTurbAt, env, windAt, buildingHit, buildingTopAt, plus ctx.missiles/bombs/buildings/quality |
| N4 | P3 | .gitignore (lead) | Add `tests/node_modules/` |

---

## Test suite (tests/)

```
tests/run.sh              # unit tests + headless smoke test (starts python http.server :8766 if needed)
tests/run.sh --unit       # node unit tests only (~2 s)
tests/run.sh --shots      # + screenshot tour (menu, runway, climb-out, Absam, Gnadenwald, Nordkette, sun glare, cockpit, ToD ×3, missile, bomb)
tests/run.sh --swiftshader  # CPU rendering instead of the GPU (< 1 fps – load/error checks only)
```
- `unit/world.test.mjs`: map extent, ll2world vs haversine, runway length/heading/elevation/flatness, peak and valley elevations,
  heightAt continuity across chunk seams, heightAt == mesh vertices, places.
- `unit/data.test.mjs`: terrain (size, range, holes, spikes), ortho, hi-res chunks, buildings (record count, v2 ext stream, bounds,
  heights, roof types), forest mask share.
- `unit/environment.test.mjs`: wind finite/bounded/calm on the runway, building collider matches the data, crash through the city,
  no phantom hits.
- `unit/flight.test.mjs`: flightStep trim, G limit, roll rate, top speeds, stall, take-off, park brake, gear, landing, hard/belly
  landing, 5-min fuzz, cost.
- `unit/contract.test.mjs`: optional modules export init/update and don't import main.js; reports undocumented ctx fields.
- `smoke/smoke.mjs`: menu/free/race load without errors, non-trivial pixels, fps/draw calls/heap, controls (Shift, G, S, D, Space, X,
  V, T, C, Esc), crash + respawn, screenshot tour. ONE Chrome at a time, always closed.
