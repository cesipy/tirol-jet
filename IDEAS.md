# Tirol Jet: ideas and next steps

Product brainstorm, 2026-11-29, against the code and `.todo` as of ~12:50. Nothing below is built unless stated. IDs: QW quick win, BF big feature, GM mode, SK skin, TQ tech; "= W2" marks the matching `.todo` item (this adds the how). Effort: S = 1-3 h, M = half a day, L = 2-3 days, XL = a week or more. Being edited or queued: audio (T7), jet glows (F11), HUD labels (F9), terrain shader (P9), menu (F10).

Ground rules kept: the conflict stays fictional (drones, OPFOR sites in fields and on slopes, OSM buildings never damaged); civil things (airliners, cable cars, rescue helicopter) are never targets. Free keys: H J K L N O U Z and digits (P/F3 cycle quality, F2 and ` the profiler). Download sizes are given where they matter (wifi ~10 Mbit/s).

## 1. Quick wins (1 hour or less each)

| ID | Idea | Time | Where / notes |
|---|---|---|---|
| QW1 | **Event bus** `ctx.on/emit` (10 lines in ctx.js): `kill, lock, launch, siteDestroyed, bombDrop, liftoff, touchdown, landed, crash, ring`. Radio, debrief, medals, replay subscribe instead of importing each other. | 30 min | emits in missiles, bombs, flight, race; unblocks QW8, QW12, BF2 |
| QW2 | **Profile** (= T4): one `localStorage` key `tiroljet.v1` (settings `I`/`M`/time of day, records, stats, skin, medals, home) + JSON export/import; migrates `tiroljet_best` (main.js, race.js) and `tiroljet_quality` (perf.js). | 40 min | new save.js; 3 lines in main.js |
| QW3 | **Photo `O` + HUD toggle `H`** (cheap slice of G7): PNG named by nearest place and time of day (`ctx.render()` then `toBlob` in one task; `#hud` canvas composited on request). | 45 min | new photo.js |
| QW4 | **Strobes and bloom lights**: 1 Hz white flash on fin and belly, wing-tip lights at HDR 3x so bloom catches them at dusk. | 25 min | `animateJet()` in jet.js; after F11 |
| QW5 | **LOWI furniture**: PAPI (4 lamps at path angle +0.5/+0.17/-0.17/-0.5 deg; use LOWI's real angle, steeper than 3 deg), windsock from `ctx.windAt`, edge and threshold lights fading in with `nightFactor` (part of L6). | 1 h | new airport.js, `world.RUNWAY` |
| QW6 | **G-LOC vignette**: CSS radial gradient from `plane.gLoad`: tunnel vision above 5 g, grey-out after ~3 s above 7 g, red-out below -1.5 g, 2 s recovery, breathing noise. | 45 min | new gloc.js |
| QW7 | **Feedback numbers**: after every bomb "IMPACT 8 m from centre" or "MISS 41 m" (distance to `site.center`), missile miss distance, and Ring Race splits (plus or minus seconds vs your best at every ring, per-ring bests in the profile). | 50 min | bombs.js `detonate`, race.js, QW2 |
| QW8 | **Text radio with squelch clicks** (text slice of L8): "Tirol Jet 1, Innsbruck Tower, wind 070 at 8 knots, runway 08, cleared for take-off" (from `ctx.wind`); gear, touchdown, "Splash one", "Bandit has flares". | 1 h | new radio.js on QW1 events |
| QW9 | **~10 landmarks in `world.places`** (small `poi` label, heading-tape beacon; L1 is the 3D-model version): Goldenes Dachl, Europabrücke (47.2022 N 11.4019 E), Schloss Ambras, Seegrube, Hungerburg, Frau Hitt, Kristallwelten Wattens, Burg Hasegg, Absam basilica; coordinates from OSM. | 30 min | world.js; append, `world.place()` returns the first match |
| QW10 | **Home pin**: `?home=lat,lon` or one minimap click gives a "Zuhause" label, ring, minimap marker and a lit-window beacon at night on the nearest OSM building. Your own house at dusk is what you show friends first. | 45 min | `world.ll2world`, `ctx.miniHooks`, `ctx.buildings`, QW2 |
| QW11 | **Missile cam `K`**: camera rides the newest missile until impact + 1.2 s, then cuts back. | 1 h | missiles.js + 3-line `ctx.cameraHook` in main.js |
| QW12 | **Debrief card** ("Nachbesprechung", part of G1) on crash, finish or landing: time, max g and Mach, lowest AGL, shots fired/hit, kills; appended to a "Flugbuch" logbook. | 1 h | QW1 + QW2 |

Paper cuts: (a) menu tickets say "Gate RWY 26" but the spawn is the west threshold heading east = RWY 08 (~80 deg); (b) Shift+Tab also moves the throttle (= F1); (c) every respawn returns to the runway: offer an airborne restart at `ctx.SPAWN` for combat practice.

## 2. Big features

**BF1 Threat system: radar, SAM, RWR, flares (L) (= W2).** The 2 SAM and 2 radar sites in bombs.js shoot back: radar needs terrain line of sight, a tracked SAM launches a missile, a HUD RWR ring shows bearings, flares (`Z`) or terrain beat it. *Fun:* the real mountains get a job (the Inn valley hides you from Radar Nordkette only if you hug the slope). *Needs:* `ctx.bombs.sites`, a public `ctx.missiles.launch()` (missile and flare code is private today), `world.heightAt` line-of-sight march, `ctx.hudHooks`, `ctx.warning()`. *Risk:* balance (Rookie level); missiles.js has one owner.

**BF2 Sortie mode: briefing, objectives, debrief, medals (L) (= G1).** 6-8 JSON sorties in a fictional training exercise ("Übung Alpenschild", OPFOR drones): kill drones, destroy sites in order, fly a ring leg, land at LOWI; par score, medals, poster-style briefing map. *Fun:* the weapons get a purpose, medals unlock skins. *Needs:* a `ctx.modes` registry replacing `startGame(mode)` in main.js, `ctx.bombs.sites`, `ctx.missiles.drones` + public `spawnDrones(n, area)`, race.js, QW1, QW2, QW12. *Risk:* scope creep: ship 5 missions first.

**BF3 Hangar, liveries, loadout (M; loadout L) (= J1-J4).** A "Hangar" button on the menu: jet on the LOWI apron, 11 liveries, loadout (section 5). *Fun:* you asked for it; on screen every second of chase view; zero physics risk. *Needs:* jet.js `userData.mats`, QW2, a menu hook in main.js after F10 (the menu is being simplified, so a quiet button, not a third ticket), `FM.mass`, configurable `MAX_STOCK`/`MAX_BOMBS`. *Risk:* sky.js's global `onBeforeCompile` hook (`wrapForeignMaterials`) recompiles a patched material once; set `userData.atmWrapped = true`.

**BF4 Night ops: stars, moon, lit world, NVG, FLIR (M) (= L6, extended).** Night preset (sun -20 deg), ~1,500 real stars (15 KB), today's moon phase, road and Autobahn light lines, runway lights, landing light `L`; `N` cycles NVG (green, grain) and FLIR (white-hot engines, flares). *Fun:* the dark war-game mood; missiles.js and bombs.js already scale flashes with `night()`, buildings.js lights windows via `uNight`. *Needs:* sky.js PRESETS + `atmSky`, graphics.js composer (NVG pass), BF7 roads; after P9. *Risk:* bloom blow-outs, flat unlit terrain (add moonlight), FLIR needs heat per target.

**BF5 Weather and seasons (L) (= L4, L5).** Menu or date presets: inversion fog sea (sharp top ~1,000-1,200 m, Nordkette glowing above at dusk), Föhn day (clear air, lenticular clouds, south gusts through the Wipptal gap), storms, snow showers, a seasonal snow line (rough: ~800 m January, ~3,000 m July). *Fun:* fog sea plus alpenglow is the postcard shot. *Needs:* sky.js (fog slab in `atmApply`, PRESETS cloud params), graphics.js terrain shader (the fixed snow ramp `smoothstep(1850, 2500, y)` becomes `uSnowLine`; after P9), environment.js (`ENV.foehn.max` is 6 m/s), effects.js rain. Slice 1 (inversion + snow line) = M. *Risk:* the photo is summer, so snow is procedural.

**BF6 Airliner traffic, ATC, graded LOWI approach (M-L) (= L3 + G5 + L8).** A scripted airliner every ~8 min flies the arrival from the east down the Inn valley to RWY 26 (or departs); Tower talks to you; a Landing Test grades PAPI path, centreline, sink rate. Never targetable; hitting one fails the sortie. *Fun:* LOWI is a Category C airport with a low approach over the inner city; an airliner threading the valley beside you is the "from my window in Absam" moment. *Needs:* `world.RUNWAY`, an airliner mesh built like jet.js, `ctx.targets` `kind:'civil'` (skipped by missiles.js `cycleTarget`/`updateLock` and bombs.js), QW8. *Risk:* every weapon module must honour the flag.

**BF7 Alive valley: traffic, trains, gondolas, town lights (M) (extends L7, L2, X3).** One `Points` draw call moves ~20k light dots along OSM roads (white/red, A12/A13 busiest), ÖBB trains as lit strips, Nordkettenbahn and Patscherkofel cabins on ropes. *Fun:* at dusk the Inn valley is a glowing artery and you find Absam by its Autobahn exit. *Needs:* `tools/encode_roads.py` (Overpass `highway`, `railway`, `aerialway`; ~1 MB), traffic.js (vertex-shader animation from a data texture), `nightFactor`, `world.heightAt`. *Risk:* the 26 m terrain makes roads float or sink.

**BF8 AI bandits and a wingman on the real flight model (L) (extends W5).** AI jets call the same pure `flightStep(state, controls, env, dt)` as you (lead pursuit, flares, energy limits), plus a wingman ("Fox 2"). *Fun:* tools/physics already validates the model, so the AI stalls and bleeds energy like you; a 2v2 down the dusk valley. *Needs:* flight.js `makeState`/`flightStep`, jet.js `buildJet` + skin, missiles.js generalised to any shooter, IFF in `ctx.targets`. *Risk:* AI tuning; missiles.js assumes one player.

**BF9 Damage, fuel, rearm, eject (M-L) (= W3, W4).** Hits cost thrust or control and smoke; fuel burns with throttle and afterburner ("bingo" forces a return); landing at LOWI rearms and refuels; eject with a parachute over Tyrol. *Fun:* LOWI landings matter in every sortie. *Needs:* `FM.mass` (constant 16,000 today) = empty + fuel + stores, `touchdown`/`landed` events, a refill API for missiles and bombs (`stock` is private), effects.js smoke. *Risk:* fuel anxiety (difficulty setting).

**BF10 Replay, free camera, ghost laps (M-L) (= G6, G7).** Last 60 s of player, missiles, drones, bombs (~1-2 MB at 30 Hz) replayed with orbit cam, depth of field, slow-mo; best Ring Race lap as a translucent ghost jet (10 Hz, ~50 KB), JSON export to race friends. *Fun:* cinematic dusk missile hits; a ghost is multiplayer without a server. *Needs:* `ctx.plane`, `updateJetModel`, `ctx.missiles`, `ctx.bombs.bombs`, composer BokehPass, a time-scale hook in main.js, QW3, TQ6. *Risk:* missiles.js smoke is `uTime`-driven: record positions and events, re-emit effects.

**BF11 Laser-grade world (XL, three stages) (= X2, extended).** Use the Land Tirol laser that tools/fetch_laser.py already pulls (50 cm source, 2 m tiles): (1) canopy heights (DOM minus DGM minus buildings) replacing the 1-bit colour-classified forest mask in trees.js, (2) DOM crops as meshes for Bergisel, Europabrücke, cable-car stations (L1), (3) a 5 m inner terrain for Innsbruck-Hall (12 x 8 km = 3.8 M samples = 7.7 MB). *Fun:* the 26 m grid smooths the Inn gorge, Bergisel and the Nordkette faces; real tree heights make low flying believable (your top priority). *Needs:* the cache holds 3,402 tiles (249 MB, ~170 km2 built-up); the rest of the map is ~1.1 GB at 2 m or ~200 MB at 5 m (my estimate); `world.hts/heightAt` is read by flight, environment, bombs (`triHeight`), graphics, buildings. *Risk:* biggest refactor; the inner grid must plug into world.js's new chunk LOD (strides 1/2/4); do stages 1-2 first.

**BF12 Terrain-aware audio (M) (extends T7).** Slap-back echo off the nearest rock wall within 400 m (`world.heightAt` ray-march, delay 2d/343 = 2.3 s at 400 m), explosions heard d/343 s after the flash (bomb 3 km away = 8.8 s) with `absorptionHz(d)` from audio/mix.js, distant thunder. Doppler, wind, boom and church bells are already in T7's mix.js. *Fun:* only this game can echo the Nordkette back at you. *Needs:* audio.js after T7, QW1 events, `world.heightAt`. *Risk:* mixing taste.

## 3. Local flavour

EASY = OSM or a lookup, MED = modelling or laser data needed. OSM, basemap.at and Land Tirol laser are already credited; add a line for any new source.

| Place / thing | What the game does with it | Data and feasibility |
|---|---|---|
| **Bergisel ski jump** (Zaha Hadid 2002, K120/HS128, 50 m tower) | GM5 challenge, floodlit at night | place exists; shape from cached laser DOM. MED |
| **Nordkettenbahn**: Hungerburgbahn funicular, cable cars to Seegrube (1,905 m) and Hafelekar (~2,260 m) | moving cabins as scenery (never targets); ropes a wire hazard for the player only | OSM `aerialway=*` + pylon nodes. EASY-MED |
| **Goldenes Dachl** (2,657 gilded copper tiles) | glint sprite in the low sun; final skin | OSM node. EASY |
| **Hall**: Burg Hasegg with Münzerturm (mint from 1477, first Taler 1486), Halltal salt mine | a "Taler" ring on the tower; GM3 | OSM. EASY |
| **Absam**: St. Michael basilica (minor basilica since 2000, Gnadenbild 1797), violin maker Jakob Stainer (workshop from 1645); the Absam arms show a violin and the Gnadenbild | skin SK9; floodlit spire (buildings.js already lights church towers) | OSM. EASY |
| **LOWI**: RWY 08/26, 2,000 x 45 m, ~581 m, Category C, arrivals from the east low over the inner city | BF6, QW5; tower, hangars, apron | OSM `aeroway=*`. EASY-MED |
| **Inn bridges, Europabrücke** (A13, 47.2022 N 11.4019 E, 190 m above the Sill valley, 777 m) | GM4 fly-unders; only bridges with >= ~14 m measured clearance count (the jet spans 11 m) | OSM `bridge=yes`, deck = DOM minus DGM, procedural deck + collision boxes. MED |
| **Patscherkofel** tower, **Frau Hitt** needle (~2,270 m, giant queen turned to stone) | tower hazard, slalom gate, legend labels | OSM `man_made=mast` / `natural=peak`; hand-placed spike (the 26 m DEM cannot hold a needle). EASY |
| **Christophorus 1**, yellow ÖAMTC rescue helicopter (Innsbruck-based) | neutral traffic, keep clear 1 km | scripted. EASY |

- **Sun by date**: sunset azimuth swings from 235 deg (Dec) to 307 deg (Jun) and sits on the valley axis (~250 deg) around 31 Oct and 12 Feb, which is the current Dusk preset (az 251, sky.js). A "Live" preset from date and clock (50-line SunCalc-style code, no data) shows today's real sunset, and the terrain shadows make the sun vanish behind the real ridge. S-M.
- **Real weather (online, optional)**: GeoSphere Austria open API `dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min?parameters=...&station_ids=11121` (11121 = Innsbruck airport per UIBK/R docs; confirm in `/metadata`) drives `ENV.synoptic`; today's model is the offline fallback. CORS unknown (maybe a one-route proxy in the local server). MED.
- **Seasonal events from the system clock**: Herz-Jesu-Feuer in June (mountain fires renewing the 1796 vow: 30-40 flickering lights and smoke on the Nordkette at dusk), New Year fireworks over Innsbruck, Four Hills night at Bergisel (early January), Advent lights. EASY each.
- **Air traffic**: scripted LOWI traffic (BF6) needs no data (true track: Austro Control AIP). Optional live ghosts via OpenSky: anonymous = 400 credits a day at 10 s resolution, so poll rarely and dead-reckon. MED, online only.

## 4. Game modes and progression

**Scoring** (par-based, via QW1 events): balloon 25; drone 100 (gun 150); site 250 (+150 if the first bomb lands within 10 m of the centre); first radar or SAM +100; ring 50 + time bonus; LOWI landing up to 300 (sink under 1.5 m/s, on centreline); 1 point per second below 150 m AGL inside radar cover; crash -200; hitting anything civil aborts. Medals at 60 / 80 / 100 % of par. Levels: Rookie, Pilot, Ace (G-LOC on, fuel limits, no out-of-area autopilot).

| ID | Mode | Idea | Effort |
|---|---|---|---|
| GM1 | **Sortie** (= G1, BF2) | Erstflug (take-off, 10 balloons, landing), Talwache (6 drones, 5:00), Radarloch (2 radars by terrain masking, then 2 depots), Schwarm (waves of 6/10/14), Nachtjagd (NVG), Geleitschutz (escort an airliner, needs BF6) | L |
| GM2 | **Inntal-Tiefflug** (= G2) | 12 gates along the Inn from Kematen to Wattens (~30 km) under 150 m AGL; time + clean-run bonus; rings from race.js | S-M |
| GM3 | **Halltal canyon run** (new) | from Hall into the Halltal gorge towards Bettelwurf, 8 rings, high-g pull-out over the saddle | S |
| GM4 | **Brückenflug** (= G3) | 5 bridges in 3 minutes, ending under the Europabrücke | M |
| GM5 | **Schanzen-Challenge** (= G4) | gates along the Bergisel in-run and flight curve, scored like the real thing: 60 points at the K-point (K120), 1.8 per metre, 5 style judges x 20 with highest and lowest dropped (bank stability, AoA smoothness, terrain hugging), wind compensation from `ctx.wind` | S-M |
| GM6 | **LOWI landing test** (= G5) | start 10 km east at ~1,200 m; graded on PAPI path, centreline, sink rate (BF6) | M |
| GM7 | **Postkarten** (extends G7) | photo flight: Goldenes Dachl, Absam basilica, Bergisel, Europabrücke, Frau Hitt; a shot counts when `ctx.toScreen` puts the landmark in the middle 30 % of the frame from 300-1,500 m, sun behind you (QW3) | S-M |
| GM8 | **Daily sortie** (new) | seeded by date (TQ6), same drones and balloons for everyone, share a score string | S-M |

Progression (= J4): medals unlock skins (section 5); XP gives Austrian ranks (Rekrut, Gefreiter, Fähnrich, Leutnant, Oberleutnant, Hauptmann, Major; ~1,000 XP each); the Flugbuch (QW12) lists every flight.

## 5. Jet skins and hangar

**Cheap implementation** (no downloads):
1. `src/skins.js` as data: `{id, name, top, bottom, pattern (none|blotch|splinter|stripe|gradient), colors[], decals, metal, unlock}`.
2. jet.js exposes `userData.mats = {body, dark, radome, glass, roundMat, flagMat}`. The baked `twoTone()` vertex colours become an `onBeforeCompile` patch on `body`: `mix(uBottom, uTop, smoothstep(-0.35, 0.35, objectNormal.y))` plus 3-octave value noise of the object-space position for camo (16 m jet: 0.35-0.6 cycles per metre; the parts share no UVs, hence procedural). Vertex colours stay as shading.
3. Decals via the existing `decalTexture(draw)` canvases (128 to 512 px), planes with `polygonOffset` like the fin flag at (±0.125, 3.15, 5.9).
4. QW2 stores `skin` and `custom`; switching only updates uniforms and decal textures: instant, no rebuild.

| ID | Livery | Look | Unlock |
|---|---|---|---|
| SK1 | Standard Grau | current grey #6f7880 / #aab2b9, roundels, flag | default |
| SK2 | Tiroler Adler | white-grey #e4e7ea / #f4f5f4, red eagle on the fin, red wing-tip and tailplane bands | any bronze |
| SK3 | Nachtschicht | near-black #1c1f23 / #2a2f35, low-visibility roundels #40454b, no flag | finish Nachtjagd |
| SK4 | Schneetarn | white #dfe6ea / #f2f5f6, irregular blue-grey blotches #a9b8c4 (30 %) | gold in a winter sortie |
| SK5 | Latschen-Tarn | alpine splinter olive #4b5a3c, khaki #6b6a52, dark #343a30, light grey-blue below | silver in Radarloch |
| SK6 | Alpen-Poster | navy #14213A top, cream #E6DCC4 belly, brass #C9A45C roundel ring, red stripe: the menu poster palette | 3 medals |
| SK7 | Retro '70 | natural metal (metalness 1, roughness 0.35), red nose cone, Day-Glo orange #FF6A13 tail band, black anti-glare panel | 10 flights |
| SK8 | Alpenglühen | gradient #e8706b to #f6b17a to #f4e9d8, the evening-sky look | 10 min of dusk flying |
| SK9 | Absam Geige | violin-varnish gradient #7a3f17 to #c47a2c, cream violin silhouette, "ABSAM" on the fin | gold in GM5, or a home pin in Absam |
| SK10 | Goldenes Dachl | polished gold #d8a93b, metalness 1, roughness 0.25, black roundels | all golds |
| SK11 | Eigenbau | 3 colour pickers, pattern, 4-letter tail code on a canvas | default |

**Hangar screen**: a quiet "Hangar / Werkstatt" button under the mission tickets (F10 wants a cleaner menu). The jet stands on the LOWI apron at golden hour on the real renderer (main.js gets a `ctx.menuCamera?.(camera, now)` branch next to the menu fly-by); drag to orbit, idle turntable. Left: livery swatches with lock icons and unlock hints. Right: loadout (missiles 2/4/6/8, bombs 0/2/4/6, drop tank) with live weight and range (missile ~90 kg, Mk-82 ~227 kg, tank ~800 kg fuel). Bottom: callsign ("Edelweiss 1") for the radio.

## 6. Tech and quality

| ID | Idea | Effort | Notes |
|---|---|---|---|
| TQ1 | **Vendor three.js and fonts** (= F4, F15): copy `build/three.module.js` (1.3 MB) + the addons used (composer, bloom, FXAA, BufferGeometryUtils) from `tests/node_modules/three` (same 0.170.0) to `vendor/`, edit the import map, self-host the two Google fonts (~100 KB). Today unpkg and Google Fonts are needed. | S | |
| TQ2 | **Module manifest** `src/modules.json` instead of main.js's hard-coded `OPTIONAL` list, so agents add modules without touching the integration file. | S | |
| TQ3 | **PWA** (= T5): manifest + service worker caching the 23 MB of data and three.js; installs as an app (Dock icon, no terminal window), runs offline. | M | needs TQ1 |
| TQ4 | **Input layer** (= T1, T2, T3): actions bound to keys, Gamepad API (DualSense/Xbox "standard" mapping) and mouse; analog axes (0.08 deadzone, expo); rebinding UI; HOTAS as generic HID ("press to bind"); keyboard ramp (a held key reaches full deflection over 0.3 s) for finer gun and bomb aim. | M | input.js, flight.js `controls` |
| TQ5 | **Visual regression** (= T6): `tests/smoke --shots` plus 8 fixed poses via the existing URL params (`?cam=lat,lon,alt,hdg,pitch&tod=...&hud=0`; e.g. runway dusk, old town low pass, alpenglow, crater, missile smoke, HUD, hangar), seeded RNG, frozen time, pixelmatch against per-machine baselines (GPU output differs), ~1.5 % threshold, HTML diff. | M | smoke.mjs |
| TQ6 | **Seeded RNG** `ctx.rand` instead of `Math.random` (weapons, missiles, bombs); `?seed=`; daily seed. Needed by TQ5, BF10, GM8. | S-M | |
| TQ7 | **Contracts without a build**: `// @ts-check` + JSDoc typedef of `ctx`; `tsc --noEmit --allowJs --checkJs` in tests/run.sh catches hook misuse between parallel agents. | S-M | |
| TQ8 | **WebGPU** (= T8): three r170 ships `three.webgpu.js`, but the GLSL in sky, graphics and buildings must be ported to TSL. Only if still GPU-bound after the performance work. | XL | later |

Not recommended now: real-time multiplayer (WebRTC, XL); ghost sharing (BF10) gives most of the fun.

## 7. Recommended next 5

1. **Polish bundle: QW1 + QW2 + QW3 + QW4 + QW10 (S, ~3 h).** Event bus and profile are the plumbing everything else needs; screenshots and your own house at dusk are the most shareable delights; strobes make the dusk look alive (QW4 after F11).
2. **BF3 Hangar + livery v1 (M).** You asked for it, it is on screen every second, it cannot break physics, and medal unlocks plug in later; hook the menu after F10.
3. **BF1 Threat system v1: radar + SAM + RWR + flares (M for v1, L complete).** Turns your best toys (lock-on, flares) into a duel and gives the real terrain a tactical meaning (terrain masking).
4. **BF2 Sortie mode v1: 5 missions, medals, skin unlocks (L).** Ties 1-3 into a game with goals; start after QW1, QW2, QW12.
5. **BF4 Night ops + QW5 airport lights (M).** Completes the dusk-to-night arc of the dark war-game mood; other files than 3-4, so it can run in parallel, but after P9 (terrain shader).

Next after these: BF6 LOWI traffic + landing test, BF7 alive valley, BF5 slice 1 (inversion fog + snow line), BF11 stage 1 (canopy heights), GM5 and GM7, TQ1 whenever you want offline play.
