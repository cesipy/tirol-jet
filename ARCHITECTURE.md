# Tirol Jet – architecture

Plain JavaScript ES modules + three.js 0.170 (from unpkg via the import map in `index.html`). No build step.
Run with `./play.command` (or `python3 -m http.server` in this folder) — ES modules need http://, not file://.

## Data (built by Python in `tools/`, loaded as classic <script>s that set globals)
| global | file | content |
|---|---|---|
| `TERRAIN` | data/terrain.js + data/terrain.bin | terrain.js = metadata `{w: 1792, h: 4864, scale: 4, tx0, ty0, coreTy0, west/east/north/south, bin}`; terrain.bin = heights uint16 LE (metres×4), row-major, 256 samples per z12 tile, fetched by world.js (top-level await; node tests: `tests/lib/setup.mjs` puts the bytes in `TERRAIN.buf`). Web-Mercator z12 tiles x 2175–2181, y 1420–1438 (Innsbruck → Munich; extent in `tools/mapframe.py`, built by `tools/build_map.py`). The browser loads the packed copy `data/terrain.z` (4.8 instead of 17 MB, same heights; `terrain.bin` is the fallback) |
| relief | data/relief.bin | fine mountain relief from the Land Tirol 5 m laser terrain (CC BY 4.0), 13 MB: 2610 steep blocks of 32×32 cells at 4× (gentle ones 2×) the grid resolution, as residuals to the grid. Built by `tools/encode_relief.py`, which also moves the grid samples in those blocks onto the laser terrain and writes `terrain.bin` + `terrain.z`. **After every `build_map.py` run that changes the elevations: delete `tools/.cache/terrain_base.bin` and run it again** |
| `ORTHO` | data/img/overview.jpg | whole-map overview photo, 256 px per z12 tile (1792×4864, ~26 m/px): far terrain (`map` sampler), minimap, tree tints, damage vegetation (`ctx.orthoImg`) |
| tile photos | data/img/t/TX_TY.jpg | 768² base photo per z12 tile (~8.7 m/px) = the terrain chunk's own texture, streamed by graphics.js. Austria: basemap.at; Bavaria: DOP40 (geodaten.bayern.de) colour-harmonised (see Data pipeline); core tiles cut unchanged from the old whole-map photo |
| `HIRES` | data/img/hires_TX_TY.jpg (list in index.html, cx/cy = tile − `TERRAIN.tx0/ty0`) / data/hires_*.js | 2048² JPEG for terrain chunk (cx,cy) (~3.2 m/px), used instead of the 768² tile photo when `quality.hiresPhotos`. 8 chunks: z12 tiles x 2176–2179, y 1435–1436 |
| aux | data/img/bavaria.png, data/img/dopfix.png | photostream.js: where the DOP has data (64 px/tile) and the DOP colour-correction field (128 px/tile, RGB = 128 + 64·log2 gain) |
| `BUILDINGS` | data/buildings.js | `{n, v:2, data, ext}` (built by `tools/encode_buildings.py` from OSM + Land Tirol laser heights). `data` base64 (unchanged legacy layout): per building `u8 npts, u8 height_m (roof top above ground), u8 type`, then npts × (`i16 x, i16 z`) world metres, ring not closed. type: 0 house,1 apartments/public,2 commercial/industrial,3 farm,4 church,5 garage/shed/hut. `ext` base64, same order, per building 8 bytes `u16 height_dm, u16 eave_dm, u8 roof (0 flat,1 gabled,2 hipped,3 pyramidal,4 dome,5 skillion,6 half-hipped), u8 flags (1 laser-measured, 2 roof colour follows, 4 wall colour follows, 8 tower, 16 ridge across short axis, 32 church w/o tower polygon, 64 roof colour sampled from the orthophoto), u8 levels, u8 0` + optional `u8 r,g,b` roof colour (tag, else photo median, white-balanced), then optional `u8 r,g,b` wall colour (sRGB). Runtime: `ctx.buildings = {list, query(x,z,r), topAt(x,z)→roof-top y or -Infinity, stats}` (set once footprints are prepared; geometry streams in afterwards, `ctx.buildingsReady` = promise) (buildings.js; list items have `pts` world ring, `x0..z1` bbox, `base`, `g0` ground, `top`, `h`, `eave`, `roof`, `type`) |
| `BUILDINGS` (Bavaria) | data/bld/TX_TY.bin + data/bld/index.json | the Bavarian rows (y < 1433), one gzip-compressed file per z12 tile (`tools/encode_buildings.py --region`; the browser inflates it with DecompressionStream, an uncompressed file decodes too): OSM footprints, replaced by the Bavarian LoD2 models (3D-Gebäudemodelle LoD2, Bayerische Vermessungsverwaltung, CC BY 4.0) inside every 2 km UTM tile parsed into tools/.cache/lod2/parsed/ (all of München city, Kreis 09162: 107 tiles, UTM E 674–704 / N 5326–5346 km, ~370 k LoD2 buildings; the OSM buildings outside overlapping a LoD2 footprint across that border are dropped). "TJB3" (inside the gzip): `"TJB3", u32 n, f32 ox, f32 oz` (tile centre) then per building varints (vu = LEB128, vs = zigzag) `vu npts, u8 type, vu h_dm, vs (h_dm - eave_dm), u8 roof, u8 flags, vu levels, vu nholes, [rgb roof], [rgb wall]`, the outer ring + `nholes × (vu n, ring)` courtyards as `vs dx, vs dz` differences (0.25 m) to the record's previous point (first to (ox, oz)); flags bit 128 = LoD2 block: `vs (ground_cm - 50000), vu nv` (0 = flat roof, parametric), `nv × (vs dx, vs dz, vs dy_cm)` roof vertices (continuing the differences; y above ground), `vu npoly`, per polygon `vu nrings`, per ring `vu k, k × vs (index - previous index), ceil(k/4) bytes 2-bit wall codes` (edge i→i+1: 0 hidden, 1 wall to the ground, 2 wall down to the building's own lower roof). Full layout in encode_buildings.py. TJB2 (fixed-width, uncompressed) / TJB1 still decode. 666 k buildings, 26 MB |
| `FOREST` | data/forest.js + data/forest.bin | forest.js = `{w: 5376, h: 14592, bin}`; forest.bin = 1-bit mask (LSB-first, row-major), 768 px per z12 tile: 1 = tree pixel. Core rows: photo classifier (`tools/encode_forest.py`), Bavarian rows: OSM forest/wood polygons (`tools/encode_forest_region.py`). Loaded once by `world.loadForest()` → `world.forest {w, h, bits}` |
| `WATER` | data/water.js | v2: points are i32 world metres (v1 i16) |
| roads | data/roads.bin | "TJR2": i32 coordinates (TJR1 i16); Bavarian rows: residential streets only within 8 km of Munich |

Data pipeline (extent + frame: `tools/mapframe.py`; `TJ_DATA_OUT=dir` writes elsewhere; Python tools need Pillow, build_map /
forest-region also numpy, osm_region pyosmium). 2026-12b (Innsbruck → Munich): `osm_region.py tirol.pbf oberbayern.pbf` (one pass
over Geofabrik / openstreetmap.fr extracts → `.cache/region_buildings.json, water.json, roads.json, forest_osm.json`) →
`TJ_OLD_ORTHO=<old 7×6 ortho.jpg> build_map.py` (terrain.bin + per-tile photos + overview + bavaria.png/dopfix.png;
`TJ_SKIP_ELEV=1` keeps terrain.bin) → `TJ_OLD_FOREST=<old forest.js> encode_forest_region.py` → [`/usr/bin/python3 fetch_lod2.py --munich --pipeline` (download sha256-checked → `encode_lod2.parse_tile` in a process pool → parsed/E_N.json → raw .gml deleted at once; ≤ `--raw-gb` 2 of raw CityGML on disk, Munich: 10 min, raw peak 0.8 GB, parsed cache 240 MB; `--plan` = sizes: whole Bavarian part 979 tiles / 14 GB, Munich city 107 / 6.5 GB; needs a Python with working pyexpat, e.g. /usr/bin/python3; `--tiles/--bbox` = download only, then `encode_lod2.py`)] → `encode_buildings.py --region` (`TJ_NO_LOD2=1` = OSM only) →
`build_water.py` → `encode_roads.py`. Bavarian photos: the DOP is a patchwork of flight campaigns (season, sun height); its low
frequencies (σ ≈ 250 m) are replaced by those of Sentinel-2 cloudless 2016 (EOX, CC BY 4.0) mapped to basemap.at tones by a
per-channel power law fitted on the Austrian core pixels (brightness fully, hue clamped ×0.72–1.38, DOP desaturated ×0.85);
the DOP/basemap border is feathered. The core (Tyrol) data below is unchanged from 2026-12 (photo, buildings.js + laser heights):
`build_map.py` (terrain + base photo) →
`build_extras.py` (hi-res chunks; OSM buildings per z12 tile into `.cache/buildings.json`) → `fetch_laser.py` → `encode_buildings.py`
→ `encode_forest.py` (after build_extras, which still writes a legacy forest.js) · `build_water.py` · `encode_roads.py`.
Overpass is often at capacity for whole-map requests: `tools/osm_extract.py` (pyosmium) writes the same `.cache/*.json` from a
.pbf extract (Tirol: download.openstreetmap.fr) merged with a small Overpass result for the Bavarian corner.

## World frame
x = east (m), y = up (real metres above sea level), z = south (m); north = −z. Map is ~46.5 × 126 km: x −23.2…+23.2 km,
z −106.2 km (48.22 N, north of Munich) … +19.9 km. **Not centred on 0,0: always use `world.X0/X1/Z0/Z1`, `world.inMap(x, z, m)`**.
The frame is FIXED and independent of the baked extent (`world.FRAME`, `tools/mapframe.py`): origin = z12 tile coordinate
(2178.5, 1436) = centre of the original 5×4 tile map, scale = m per degree of longitude at that map's mid latitude (47.2791°),
same factor for x and z (Mercator). So hard-coded world coordinates never move when the map grows. `world.X0/X1/Z0/Z1` = map
edges. `world.CORE_Z0` = north edge of the core (Tyrol) map of 2026-12: data/buildings.js / the environment.js collider grid
cover z ≥ CORE_Z0, the Bavarian rows north of it are streamed per tile.
`world.CORE {hx, hz}` = half extents of the original 33.2 × 26.6 km map (combat spawn distances are tuned to it).
`world.world2ll(x, z)` is the inverse of `ll2world`. basemap.at covers Austria only, the DOP Bavaria only: photostream.js picks
the source per tile (data/img/bavaria.png), see below.
Objects face −Z (three.js convention). Heading in degrees = `atan2(dir.x, -dir.z)`.
Terrain = 7×19 chunk meshes (`world.chunks`, each 256×256 cells of ~26.4 m = one z12 tile, `mesh.userData = {cx, cy, lods, lod, full,
box, skirt, d}`), attributes `position (f32), normal (i8 normalised), uv (whole-map), color (u8 = baked shade / 1.12)` (the
per-chunk photo uv is derived from `uv` in the shader, uniform `hiXf`). **Streamed** (`world.updateTerrainLod(camPos,
quality.terrainLod)`, main loop): `userData.lods` = 4 geometries, grid stride 1/2/4/8, switched by camera distance (`LOD_DIST`
3/9/24 km). Stride 4/8 share a COARSE vertex buffer (~4.5 k vertices) that every chunk has from boot; stride 1/2 share the FULL
buffer (66 k vertices) that only exists near the camera: built in time slices (generator, ~2 ms/frame, 6 ms when a chunk that
should be fine is missing) for chunks within 9 km × terrainLod + 3.5 km of the camera or of the look-ahead point (6 s along the
camera velocity, `world.stream.ahead`), uploaded ahead via `ctx.perf.preupload`, disposed past +9 km (cap 48). Until then a
chunk draws its coarse LOD. Index buffers are shared by all chunks of a grid size; vertex CPU copies are dropped once uploaded
(`attribute.onUpload`). `world.terrainStats()`, `world.streamBusy()` (tests). A vertical skirt around each chunk (depth = the
stride-8 worst edge error) hides LOD cracks (on the map border it reaches the flat ground ring at `GROUND_Y` = 560 m, which has
a hole under the map: no overdraw).
**Fine relief** (`relief.js`, `reliefmesh.js`; not on low, `?relief=0` turns it off): `world.heightAt` (smooth) and
`world.triHeight` (exactly the drawn triangles at full detail) include it, so physics, trees, houses and craters agree. Never
interpolate `world.hts` yourself for something that lies on the ground. `world.reliefMesh` draws one mesh per steep block within
14 km, cells of 26 / 13 / 6.6 m by the error on screen (`TOL`), cuts the block out of the chunk's index (`cut`) and lays its
edges onto coarser neighbours (`stitch`: no cracks). Blocks and chunks get a `renderOrder` of 0 .. 0.5 by distance, so near
ground hides far slopes before they are shaded. No relief around the runway, in the valley floor and in Bavaria.
Read terrain heights from `world.hts`/`heightAt`, never from the mesh (far chunks are coarse).

## Modules (src/)
- `ctx.js` – shared `ctx` object (see comments there). Everything talks through it.
- `main.js` – renderer, boot, menu, modes, main loop. **Integration file – only the lead edits it.**
- `world.js` – terrain data, `heightAt(x,z)`, `ll2world(lat,lon)`, places, `RUNWAY {a,b,width,elev,hdg,length}`.
- `sky.js` – fog, lights, sky dome, clouds. `SUN_DIR` = direction towards the sun. Aerial perspective `atmApply` (ATMOS_GLSL,
  used by every material): low haze layer (preset `beta` / `base` / `scale`) + a molecular Rayleigh term (sea-level β 5.8 / 13.5 /
  33.1 e-6 /m, 8 km scale height, strength = preset `ray` → `atmShape.z`; Midday 1, Golden hour 0.8, Dusk / Blue hour 0): distant
  ridges turn blue and pale also when seen from altitude. The sky dome is drawn after the opaque geometry (`SKY_ORDER`, depth
  test on, no depth write, `gl_Position.z = w` → depth exactly 1.0 without logdepth chunks; log-depth geometry writes < 1), so
  early-z skips the sky behind terrain / buildings; transparents (cumulus −5, ground lights −6) still come after it.
- Clouds / sky (2026-12): fair-weather cumulus are **ray-marched volumetrics** (graphics.js `VolClouds`, `VOL_FS`; all quality
  levels; `?clouds=sprites` = old impostor field, `?clouds=0` none, live `ctx.clouds.mode`). Density = shared 2D coverage field
  `atmCuCov` / `atmCuThr` (sky.js ATMOS_GLSL, only `atmNoise`; CPU twins `cuCovAt` / `cuThr`) x subtractive height profile (flat
  base at `atmCloud.y`, domes) carved by a 64^3 RG Perlin-Worley `Data3DTexture` built at boot (`makeCloudVolume`, ~230 ms CPU).
  Light: LSTEPS sun samples, Beer-Lambert in 3 scattering octaves x dual-lobe HG, powder, sky / ground ambient, terrain shadow.
  Order per frame: `VolClouds.prepare()` (called by postfx.js BEFORE the scene) marches into a low-res 2-target MRT (premultiplied
  radiance + alpha, alpha-weighted distance in km; `VOL_Q` scale / steps: low .34 / 30, medium .4 / 44, high .5 / 64), then
  `VOLT_FS` reprojects last frame's result and blends 8 % of the new, per-frame-jittered march in (history clamped to the 3x3
  neighbourhood). The scene holds one full-screen triangle `cumulusVol` (renderOrder -5, where the sprites were) that upsamples
  the buffer and writes the cloud distance as log `gl_FragDepth`: the hardware depth test occludes it per full-res pixel, later
  transparents draw over it. Overcast weather (sheet > 0) still uses the 2.5D `CloudPass` after the scene.
  **Cloud shadows**: `atmSunVis()` = terrain shadow x `atmCloudShadow()` (coverage where the sun ray leaves the layer, strength
  `atmCirrus.w`, 0 for sprites / overcast / sun below ~2 deg; no extra sampler: terrain stays at 16 units); `atmSunVisNC()` = without.
  The mountain build-up term of the volume (atmHeightTex) is not in the shadow. Sun-glare occlusion: `volTransmittance` (CPU).
  Cirrus (`atmCirrusLayer`): spherical shell, two fibre families ~35 deg apart in separate patches, gentle warp. Sky: zenith
  darkens upwards, low sun shifts the haze colour towards blue above the horizon band (no purple mix). Not in the PMREM env map:
  the cumulus (cirrus is). Any `pow()` of `atmAz()` must be clamped >= 0 (a NaN there blackens every PBR material via the env map).
- `graphics.js` terrain shader – **16 texture units in use is the WebGL2 limit on Apple / ANGLE-D3D11** (16 now, FULL: base photo,
  hi-res chunk photo, water mask, 2 detail, terrain shadow, noise, cascade shadows, elevation + mask, shared photo-ring mask, 4 photo
  rings, ground mask): anything new in that shader must reuse a sampler. Extension hooks `ctx.terrainExt.set({pars, normal, pre,
  cover, albedo, ...})` (photostream.js) + `ctx.terrainExt.add(name, ext)` (further parts, concatenated in order): `pre` may move
  the photo sample position `pXZ` / widen the filter `pBlur` (every photo read follows, baked ones via uniform `uvK`); `cover`
  composites streamed photos into `extAcc` / `extRem` BEFORE the baked photos, which are only sampled where `extRem > 0`.
  Munich ground tone (uniform `uCity` = Marienplatz x, z, 8 / 12.5 km fade; `?citytone=0` off): after `ext.albedo`, bright
  weakly saturated photo ground (the DOP's near-white beige streets / squares) is desaturated 40 % and darkened ≤ 35 %.
  The ground ring beyond the map edge (world.js `groundRing`) gets `makeRingMaterial()`: the terrain's own lighting for a flat
  normal + atmosphere (the old dark Lambert ring hazed into a blue "sea" band on the horizon north of Munich).
- `groundmask.js` (optional, after photostream; core `groundmask_core.js`, module worker `groundmask_worker.js`) – the photos show
  the roofs (with their lean), so between the 3D houses the ground would show roofs. A 2048² RGBA8 field at 0.8 m/texel (≈1.6 km,
  ~300 m ahead of the camera; rebuilt after 250 m or when Bavarian building tiles in it change; footprints from
  `ctx.buildings.query`, packed in 64 sub-rectangles / frames, rasterised + exact Euclidean feature transform in the worker
  ~0.25 s, uploaded in 128-row slices into a back texture, swapped): mask = footprints minus courtyards, dilated per building by
  `dilationOf(h)` = 0.5 m + 0.1 × height (≤ 3.5 m; relief displacement); RG = offset to the nearest free texel. Under the mask the
  photo is read at that ground point mirrored ≤ 2.5 m outward (fallback: the edge if that is under another building), blurred
  with the depth into the mask, desaturated 20 %, darkened ≤ 20 % towards the wall. BA = OSM carriageway edge distance /
  centre-line lateral (data/roads.bin, half width from lanes × 3–3.5 m): below ~650 m AGL within ~650 m a slightly darker
  asphalt tone, faint kerb + gutter, dashed centre line (3 m / 6 m) on 2-lane carriageways. Off on `low` and above ~2.6 km AGL.
  `?gm=0`, `?gmroads=0`, `?gmdebug` (mask red, carriageways blue), `?gmshadow=0|debug` (below). Shots: `tests/_ground_shots.mjs`.
  `ctx.groundmask.stats.workerMs` (whole window) / `.shadowMs` (shadow field part).
  Ground AO (`?gmao=0` off): the worker also builds a half-res (1.6 m) sky-view field `skyView()` from the footprints with
  occluder heights (eave/ridge mean): V = mean cos² of the horizon elevation over 8 azimuths up to ~44 m, packed 4 values per
  texel into N/8 extra rows of the same texture (sampler budget: the terrain has 16). The terrain multiplies its ambient
  (sky) term by it (`skyOcc`, fades out 500–850 m from the camera): a few metres at wall feet, much darker in narrow courtyards,
  the direct sun keeps its shadow map. The old flat "darken towards the wall" under the mask is reduced when AO is on.
  Baked photo shadows (`?gmshadow=0` off, `?gmshadow=debug` = bare photo, roofs included, with the shadow field tinted
  magenta): the photos carry the building shadows of their flight campaign's sun next to the game's own. The worker
  rasterises for every building the ground shadow of its prism (footprint swept by caster height × sun vector; height =
  eave + half the roof, flat roofs h) at 0.8 m (`bakedShadow`), copies the nearest free texel's value under the ground mask
  (roofs never count), averages 2 × 2 and stores the 1.6 m field in the unused right half of the AO rows (same layout,
  columns M..N-1: no texture growth, no sampler; ~30-90 ms of worker time per window). Sun vector per building from
  data/lean.json (`sunField`: 250 m cells, sunConf ≥ 0.4 → own sun at strength 0.75-1; low sunConf / unmeasured → a good
  cell of the same photo source within 2 cells, else `defaults[src]`, strength 0.5; source from data/img/bavaria.png like
  photostream.js; Bavarian DOP only within 13 km of Marienplatz, rural Bavaria off; lean.json missing → off). Terrain
  (ext.albedo, 1-2 reads at `pXZ`, inside the window only): a dark pixel (luminance < 0.05..0.12) under the field is
  lifted per channel by `gmSh.rgb` (sky-lit → sun + sky; window uniform by the casters' photo source, basemap.at vs DOP),
  40 % of its chroma dropped, capped at luminance 0.32; vegetation only 30 %. Tree shadows are not in the field.
- `trees.js` + `trees.worker.js` – instanced trees as alpha-tested foliage cards (no blending), own ShaderMaterial. One
  procedural RGBA atlas built at init (`buildAtlas`, ~0.5 s in slices: R = leaf shade, GB = normal, A = coverage, own mip
  chain with per-cell coverage-preserving alpha): canvas-painted spruce branch fans + leaf clusters, and the far-LOD
  impostors, software-rasterised from the near meshes (2 variants × side / top view per kind). Near LOD (< `uLodD.x`,
  170 m on medium): spruce = stem + dark core + ~46 drooping branch cards on a spiral + twig curtains, broadleaf = stem,
  limbs, 23 leaf cards moved per tree; drawn from a small near instance set (`refillNear`: copied from the tile pools
  around the camera, so the 400-vertex mesh never runs for far instances). Far LOD: per instance a camera-facing side
  impostor + a horizontal top card, ×3 (two satellite trees grow in as the instance density `(D0/d)^KEEP_P` thins out,
  on the slope via `iExt` = terrain gradient) → closed canopy out to the tree radius. LODs cross-fade with a
  complementary dither. Light: sphere normals, wrapped sun + light through the leaves, baked shade as AO / albedo;
  aerial perspective, terrain shadow and (far) the cascaded shadow per vertex, near: cascaded shadow per fragment.
  Depth is the renderer's log depth written per vertex (no `gl_FragDepth` → early Z; `renderOrder` 1 / 2 after the
  terrain). Shadow twin (`TREE_DEPTH`): own vertex shader, far impostors face the sun, and its fragment shader keeps
  the alpha test (trees.js pins `fragmentShader` on the program parameters, since shadows.js assigns a trivial one).
  In the photo area
  (z12 tiles `data/img/t/`) the worker reads each tree's photo pixel: colour (warmed, clamped) per tree + species tone,
  rejects bright / grey forest-mask pixels in Bavaria, conifer share from altitude + dark-bluish cue. Within 11 km of
  Marienplatz it also plants urban trees on non-forest photo canopy (darker green than the 5×5 surroundings; `?urbantrees=0`),
  2.5 m clear of footprints; streamed Bavarian building tiles are sent to the worker (`bldR`) and the tree tiles below
  rebuilt so no tree stands in a house. `?treephoto=0`: old coarse tints.
- graphics.js per-chunk photos: the `mapHi` sampler of each chunk material holds the chunk's own photo (2048² hi-res if any, else
  the 768² tile photo), streamed within 7 / 12 / 18 km (low / medium / high; +6 km hysteresis) of the camera or the look-ahead
  point, one upload per frame, faded in, no CPU copy kept (`ctx.chunkPhotos`). `map` = the overview photo.
- `photostream.js` – streamed basemap.at / Bavarian DOP orthophoto rings (source per tile from data/img/bavaria.png: a tile mostly
  in Bavaria comes from the DOP WMS 256² GetMap and gets the same colour correction as the baked photos, data/img/dopfix.png,
  in the photostream worker (fetch + no-data check + correction, returned as RGBA bytes → ImageData; no main-thread pixel loop)
  before upload; tiles straddling the border with > 1 % no-data white are rejected → coarser ring / baked photo) z15 / z16 / z17 / **z18 (0.4 m/px)** (low: one z16 ring) + Terrarium z14
  elevation ring around the camera; all photo rings of a level share one N×N RGBA mask (channel = ring slot), so they have the
  same N (medium 12, high 14). Rings are composited finest → coarsest with an early-out (`extRem`). GPU memory ≈ 200 MB (medium) /
  275 MB (high); z18 tiles are ~10–25 KB (~30 tiles/s at 260 m/s low level). Debug `?psdebug` (tint: blue z15, green z16, red z17,
  yellow z18), `?ps=0` off. Note: the z17/z18 tiles carry a small year stamp ("2025") in some fields (in the source tiles).
- `postfx.js` (used by graphics.js) – post pipeline: shadows → scene (HDR + depth) → [cloud pass] → AO (half res, log depth,
  depth-aware blur) → dual-filter bloom → log-luma + 1×1 adapted exposure → ONE final pass (AO + bloom + sun flare + grade +
  vignette + exposure × gentle auto exposure + ACES + sRGB + dither) → SMAA / FXAA. `ctx.post` (`configure(q)`, `setSize()`,
  `uniforms` = final-pass uniforms, `readLum()`, `flash {gain, veil, hold}` = whiteout: exposure gain + additive veil (`uFlash`),
  `hold` 0..1 freezes the auto-exposure adaptation so it cannot cancel the flash; blast.js drives it for the FAEB). Debug: `?ao=0 ?aa=fxaa|smaa|none ?autoexp=0`.
- `shadows.js` (used by graphics.js) – cascaded sun shadows: 2–3 texel-snapped bounding-sphere cascades in one depth atlas
  (hardware PCF), casters = meshes with `castShadow` (scan 2×/s, own render layers; `userData.shadowLayer = 'trees'` → near
  cascades only; buildings.js far-LOD boxes in the last cascade, refreshed every 2nd frame), drawn with depth-only twins of their
  materials (same vertex hooks). Receivers: every lit material with the atmosphere uniforms (patched three.js light loop: sun =
  directional light 0, direct light only), plus `tjSunShadow(worldPos, worldNormal)` in the terrain / water shaders
  (`SHADOW_GLSL`). `ctx.shadows` (`state`, `configure(q)`, `render()`). `?shadows=0` disables.
- `buildings.js` streaming (2026-12b): footprints of the core (data/buildings.js) are decoded + prepared at start (deferred);
  the Bavarian tiles (data/bld/) are fetched + prepared per z12 tile when within the far-LOD range + 2.5 km (dropped past +4.5
  km). Geometry is NOT built up front any more: per cell (core 3 km, Bavaria ¼ tile) and variant (far boxes / near / small) it
  is built in update() inside its visibility range + 1.5 km (one generator job at a time, ~3 ms/frame) and disposed past +4.5 km;
  the attribute copies into the mesh are sliced across frames inside the same budget, the bounding sphere comes from the
  buildings' bounds (no vertex pass); CPU copies dropped after upload. Roof furniture (chimneys, rooftop units) is a 4th
  variant `furn` per cell: visible within `FURN_R` 1.2 km (built within +1 km, dropped past +2.5 km), casts no shadow,
  counted in `stats.furnTris`, not in `stats.tris` / the budget; `?furn=0` = none. `ctx.buildings.query / topAt` include loaded Bavarian tiles; `regionTopAt / regionHit` serve
  environment.js collisions north of CORE_Z0; `ctx.buildings.region.stats` (`tris` = resident building triangles, `resident`
  cells). Bavarian tiles: far range capped at 4.5 / 6 / 9 km (low / medium / high, `REGION_FAR`); a triangle budget for all
  resident building geometry (1.5 / 3.5 / 6 M, `BUDGET_TRIS`): above 85 % no far cells beyond 4 km are built, above 100 % they are
  dropped beyond 5.5 km (Munich would otherwise reach ~7 M triangles). Records keep no per-building local ring (`locOf()` makes it
  while emitting).
- `buildings.js` courtyards + LoD2 (2026-12c): records may carry `holes` (inner rings, oriented opposite to the outer ring so
  their walls face into the courtyard; flat roofs / far boxes triangulated around them; a parametric pitched roof over a
  courtyard becomes flat at mid-roof height). `inFoot()` (footprint minus holes) serves `query/topAt/regionHit`. LoD2 records
  (`rv` roof vertices, `rp` packed polygons + wall codes, `gasl` ground) are emitted by `emitLod2()` in the near / small
  variants: the real roof surfaces (Newell normal, triangulated in x/z with holes) + walls under the roof edges the encoder
  marked (offline probe 0.3 m outside every boundary edge against all LoD2 roofs: party walls inside a block / T-junctions are
  dropped); far boxes = footprint at eave + 45 % of the roof. `lod2Ground()` puts LoD2 buildings on their LoD2 ground + a
  smooth local offset to the game terrain (200 m cells, bilinear), so neighbours keep exact relative heights.
  `topAt / regionHit` use the real roof height (`topOf()`: a tower no longer lifts the whole block). Tile decode, styling,
  roof colours and the spatial index of a tile run inside the time-sliced tile job.
  encode_buildings.py processes the LoD2 tiles in fork workers (phase A: convert + OSM tags → .cache/lod2/conv/*.pkl;
  phase B: wall codes with the neighbour tiles' border roofs, photo roof colour, seam test, encoded bodies; ~30 s for Munich).
- `buildings.js` LoD2 LOD (2026-12d): a tile with ≥ `L2_MIN` LoD2 buildings is cut into `FINE`×`FINE` cells (~1.1 km)
  instead of 2×2, variants per cell: `near` (all buildings, full LoD2 surfaces + walls, roof furniture) within `L2_NEAR`
  (350 / 600 / 1000 m by quality), `mid` (big buildings: `simplifyPolys` drops roof vertices within `MID_TOL` 0.6 m of
  their neighbours' chord in every ring using them, walls straight to the ground, no furniture) out to `L2_MID` (1.2 / 2 /
  3 km), `small` (simplified) from L2_NEAR to the sink range, `far` boxes beyond L2_MID: a near-rectangular LoD2 footprint
  (≥ 75 % of its OBB) becomes its OBB (10 triangles), others Douglas-Peucker 1.5 m (`dpRing`), courtyards < 40 m² dropped.
  Munich medium: resident ~3 M triangles (was 5.65 M with 9 LoD2 tiles). Time slicing: every REG job step yields after
  `SLICE_STEP` 0.5 ms; the job loop stops `SLICE_STEP` before `REG.budget` (2.2 ms); `stats.stepMax / stepKind` = longest step.
  The OBB of a big footprint uses its convex hull's points (`hullOf`).
- Munich look (2026-12e): Bavarian tiles are styled with `styleAll(list, city)` / `roofColours(list, city)`: LoD2 houses /
  apartments / commercial get the muted `CITY` / `CITY_COM` render palette, every Bavarian wall is capped by `cityWall()`
  (linear luminance ≤ 0.46–0.6, −15 % chroma; fresh-white plaster glowed brighter than the sunlit street even in shade), tagged
  `roof:colour` values go through `tameRoof()` (warm → the clay mapping of `roofMaterial()`, others −30 % chroma, capped).
  Shader: `bSkyOcc` = street-canyon sky occlusion of walls (multi-storey only, ~0.5 at the foot of a 16 m+ block) multiplies
  the INDIRECT light (injected after `aomap_fragment`) and the window sky reflections; distant facades keep a sky reflection
  in their averaged windows; pitched roofs get skylights (3.6 m × 2.6 m-rise grid, ~1 in 4 cells, a few lit at night) and are
  matte (roughness 0.9: the 0.75 sheen made clay tiles salmon-pink); photo-grey roofs are a bit warmer (lilac cast). The
  palette / wall cap / tag taming apply to Bavarian tiles only; skylights, roof roughness and grey warmth everywhere.
- Munich facades (2026-12f): `styleAll` gives LoD2 city buildings a facade family (no age in the data: distance to
  Marienplatz, roof shape, storey height from `levels`, height): 10 Gründerzeit / Altbau (stucco surrounds, hood mouldings,
  a string course per storey, rusticated darker ground floor, 0.24 m deep reveals, casement bars), 11 post-war (paler
  `POSTWAR` render, wide plain windows, thin reveals), 12 office ribbons (`OFFICE` spandrels, mullions every 1.35 m,
  pilasters), 13 glass curtain walls (tinted glass, mullion grid, spandrel band, panels slightly out of plane), 8 halls.
  Walls know whether they face a street: `loadStreets()` reads data/roads.bin once (segments north of the core in a 64 m
  grid), `streetOf()` per emitted wall → part code +16 (street) / +32 (main street, motorway..tertiary): shop fronts (dark
  piers, sign band, lit displays) on main streets / some side streets, office lobbies, doors only on street facades.
  Facade materials: `tools/build_materials.py` writes OSM `building:material` (non-plaster: brick, glass, concrete, stone,
  metal, wood; ODbL) as sample points per z12 tile into data/bld/materials.json (~47 KB); `applyMaterials(t)` (tile job, after
  the index) restyles every building whose footprint contains a point (`setMaterial`: brick = style bit 64 + `BRICK` colour,
  glass = 13, metal = 12, ...), then the explicit `LANDMARKS` list (lat/lon, radius, type filter: Frauenkirche brick,
  Neues Rathaus limestone, Salvatorkirche / St. Bonifaz brick, Alter Peter plaster; `dome: [y, colour]` recolours LoD2 roof
  polygons above y, e.g. the Frauenkirche's green copper Welsche Hauben). Shader (`SHADER_FRAG_MAIN`): the full
  facade only within ~600-950 m (`detail`, a real dynamic branch), beyond it the average colour; inside it the window-local
  work (opening, reveals, frames, surrounds, sills, glass) runs only for pixels near an opening (`nearWin`: most wall pixels
  are plain render; this branch was ~8 ms of the facade cost at Marienplatz); parallax reveals (the glass
  plane `rev` m behind the facade: where the view ray meets it outside the opening, the jamb / sill / lintel shows, shaded
  through its own normal); a second tier `fineD` (< 450 m) gates the sub-pixel parts (parallax, casement bars, single bricks,
  plaster grain); reliefs tilt the shading normal (`bump`, world space, written into `normal` before the light loop) only on
  sun-facing walls: a tilted normal on a sun-averted wall passes shadows.js' `dot(geometryNormal, sunDir)` test pixel by pixel
  and whole SIMD groups then run the shadow PCF (~7 ms at Marienplatz); AA boxes / bands are linear ramps, not smoothsteps; plaster grain + rain / sill / eave streaks from the shared `atmNoise` texture
  (textureGrad, was 8 hashes); window sky reflection `bSky()` = cheap gradient from the atmosphere uniforms (was atmSky per
  pixel); night: per building 10–40 % lit rooms, per-floor variation, flats = 2 window columns, warm / neutral / LED tints,
  ~5 % flickering TVs (`uTime`), offices dark except a few late floors, shops lit; a cheap window mask keeps the single lit
  windows beyond the detail range; blackout: bDamage().z cuts the power (windows, shops, street glow, floodlights, skylights;
  not the fires) out to ~1.15 r of every damage.js area when the shock front reaches the building, after a short flicker
  (GP ~280 m, FAEB ~1.4 km), for good. Perf (medium, M1, buildings-only ms = full - buildings hidden, best of 2, A/B vs the plain
  previous facades): Munich 10.4 vs 10.5, Schwabing 11.1 vs 10.8, overview 8.9 vs 9.9, Marienplatz 17.1 vs 15.9.
- Map streaming test: `tests/_map_measure.mjs <outDir> <tag> [--shots=airport,munich,...] [--run] [--q=medium] [--extra=tod=midday]`
  (boot time to menu, JS heap, fixed-camera screenshots, `--run` = 300 m/s low-level flight Innsbruck → Seefeld → Mittenwald →
  Walchensee → Bad Tölz → Munich with frame-time p50/p95/p99/max, heap series; a stuck main thread is reported with its stack).
- `flight.js`, `jet.js` – plane state (`ctx.plane`), flight model, camera, jet model.
- `weapons.js` – cannon, balloons, `ctx.fx.explode`. `race.js` – ring race. `hud.js` – HUD/minimap/labels/stats.
- `input.js` (`ctx.input.key(...codes)`, `ctx.input.onPress(fn)`), `audio.js` (`ctx.audio.burst/tone`).
- Keys taken (check before adding one; letters follow the printed label, others `e.code`): all letters A–Z, `Shift`, `Space`,
  `Tab`, `Enter`, `Esc`, `Backspace` (tutorial), arrows, `0`–`5`, `9`, `.`, `` ` ``, F2–F4. Shift is a throttle key: Shift+key
  combos must be listed in flight.js `SHIFT_COMBOS` (Tab, I), which puts the throttle back to where it was when Shift went down.
- main.js QoL: `ctx.restartGame()` (pause-menu **Neu starten**, key **9** - in flight twice within 2.5 s, race finish / combat
  debrief button), auto-pause (window `blur` / tab hidden → `openMenu()`, not while paused / photo / hangar / a start hold / after
  the end; `?noautopause`), start hold: a free-flight start at München (`ctx.game.start`, flight.js `STARTS` / `startOf` /
  `spawnStart`; the tutorial always starts on the runway) builds the terrain around the spawn synchronously, then holds the game
  paused behind `#holdScreen` until `ctx.streaming.pending()` is 0 for 0.4 s (≤ 12 s; buildings.js region budget raised meanwhile).
- Boundary autopilot (flight.js `returnPoint`): outside the map shrunk by 1.8 km it steers to where the jet would be in 6 km,
  clamped into the map shrunk by 4.8 km (turns back just enough; unit test in flight.test.mjs).
- `ui.js` (optional, last) – menu sheets Steuerung/Einstellungen (`ctx.ui.openSheet`), persisted settings (difficulty, invert, sound, kill cam, free-flight start; all in the save profile, see below), Spielstand export / import, weak-GPU tip, HUD toggle **H** (`ctx.hudHidden`, `body.hud-off`), photo mode **O** (`ctx.photo`: pauses the game, main.js calls `ctx.photo.updateCamera` instead of the chase camera; orbit by drag/wheel, WASD/QE, 1–4 presets, Enter = PNG). A handled Escape sets `e.tjHandled` so main.js skips it. The menu shows a **Hangar** button only when a module defines `ctx.openHangar()`.

### Event bus (`ctx.on` / `ctx.emit`, ctx.js)
`ctx.on(name, fn) → unsubscribe`, `ctx.emit(name, data = {}) → listener count`. Listeners get `fn(data, name)`; one that throws is
logged (`console.error`) and skipped, the emitter and the other listeners carry on; `ctx.on('*', fn)` sees every event (debug).
Existing direct calls (radio captions, kill feed, combat score) stay; new consumers (logbook.js; later radio, medals, replay) subscribe.
| event | emitted by | payload |
|---|---|---|
| `modeStart` | main.js startGame (after resetHooks, before the spawn) | `{mode, start}` (`start` = flight.js start id: lowi / muc) |
| `modeQuit` | main.js startGame, when a mode was running (new mode / restart) | `{mode, t, done}` |
| `modeEnd` | race.js finish · combat.js 3rd loss · weapons.js last balloon · landing.js check ride graded | `{mode:'race', result:{time, record, prevBest}}` · `{mode:'combat', section (card HTML rows), result:{score, best, record, waves, kills, wingKills}}` · `{mode:'free', result:{balloons, time}}` · `{mode:'landing', section, result:{grade, score, pts, lines[{k, name, value, s}], best, record, prevBest}}` |
| `liftoff` | flight.js stepPlane | `{speed, along, across, on}` (runway position, see `runwayPos`) |
| `touchdown` | flight.js (wheels down after > 3 s airborne) | `{sink (m/s), offset (m from the centreline, signed), along, onRunway, speed}` |
| `landed` | flight.js (stopped after a landing roll) | `{onRunway, offset, along}` |
| `crash` | flight.js `crash()` (every crash path: terrain, buildings, bridges, airliners, shot down) | `{cause (English reason string), mode, ejected, speed, agl}` |
| `eject` | effects.js eject() | `{speed, alt}` |
| `damage` | threats.js `ctx.player.damage` · combat.js fallback | `{amount, source, health}` |
| `kill` | weapons.js balloons · missiles.js drones · combat.js units | `{what: 'balloon'|'drone'|fighter|ace|bomber|heli|vehicle|train|aa|sam|radar, by: 'gun'|'missile'|'bomb'|'faeb'|'wingman'|…, pts?, combat?}` |
| `siteDestroyed` | bombs.js damageSite (target sites) | `{name, kind, by, left}` (not also a `kill`) |
| `lock` | missiles.js (seeker lock achieved) | `{what, dist}` |
| `launch` | missiles.js fire() | `{weapon:'missile', target (kind or null), ots, stock}` |
| `missileHit` | missiles.js hitTarget (direct or splash, not flares) | `{what, kill}` |
| `gunFire` | weapons.js, one per round (~16/s while Space is held) | `{}` |
| `gunHit` | weapons.js cannon round hits a target | `{what, kill}` |
| `bombDrop` | bombs.js drop() | `{mode: 'GP'|'CLU'|'FAEB', stock}` |
| `bombImpact` | bombs.js detonate() (GP) / burstCluster() (CLU, predicted impact) / detonateFaeb() (emitted before its kills) | `{pos, cluster, faeb, miss (m to the nearest live site centre ≤ 2 km, else null), site, hit}` |
| `faebBlast` | bombs.js detonateFaeb() | `{pos, kills, dist (m to the jet)}` |
| `faebShock` | bombs.js updateFaeb(): the shock front (`shockRadius(t)`) reaches the jet | `{dist, k (0..1 strength), dmg, t}` |
| `ring` | race.js | `{idx, n, name, t}` |
| `saveImported` | save.js importJSON | `{}` |
| `bingo` | fuel.js (airborne, fuel ≤ way home to LOWI + reserve) | `{fuel, dist, need}` (kg, m, kg) |
| `fuelLow` | fuel.js (≤ `FUEL.lowKg`) | `{fuel}` |
| `fuelOut` | fuel.js (tank dry → `plane.flameout`) | `{}` |
| `refuel` | fuel.js ground service done at LOWI (also rearm + repair; combat.js resets its health on it) | `{kg (fuel added, 0 when unlimited), fuel, mode}` |

### Save profile (`save.js`)
One localStorage key `tiroljet.v1` = `{v:1, settings, records, stats, livery, unlocks, medals, xp, logbook, hints, home, meta}`.
`ctx.save` / `import { save } from './save.js'`: `get(path, def)`, `set(path, v)` (debounced write ~0.3 s, flushed on pagehide),
`update(path, fn, def)`, `del`, `flush()`, `exportJSON()`, `importJSON(text) → bool` (version 1 only, replaces the profile; the menu
reloads after an import). Paths in use: `settings.{quality, sound, invert, difficulty, start, killcam, minizoom, weather, tod, view, fuel}`,
`hints.{tutorialDone, gputipDismissed}`, `records.{raceBest, combatBest, landingBest {grade, score}}`, `livery.{id, custom}`, `unlocks.liveries[]`, `medals.race`,
`xp`, `stats.{flights, time, kills, …}`, `logbook[]` (≤ 200 flights). Migration: each legacy key (`OLD_KEYS`: tiroljet_quality, _sound,
_invert, _difficulty, _start, _killcam, _minizoom, _weather, _gputip, _tutorial_done, _best, _combat_best, _livery, _livery_custom,
_unlocks) is read once, on the first load that sees it (`meta.migrated`); a value already in the profile wins; the old keys are not
deleted. save.js is imported by perf.js / hud.js first (module evaluation order), so every module can read it at load time.
New in the profile: time of day (`T`, sky.js `cycleTimeOfDay`; `?tod=` wins) and chase / cockpit view (`C`, main.js).
Menu: Einstellungen → Spielstand Export (downloads `tirol-jet-spielstand-YYYYMMDD.json`) / Import (file picker).

### Debrief, Flugbuch, ranks (`logbook.js` optional module, `progress.js` pure rules)
logbook.js keeps a per-flight record from the bus + a per-frame sample (duration, max g, max Mach, lowest AGL above 50 km/h airborne,
gun / missile / bomb shots and hits, kills, balloons, sites, rings, landings with touchdown grade, crash cause / ejection, XP).
A flight ends with: crash (free / race), ejection, race finish, combat end (`modeEnd`; combat crashes only count losses) and a full
stop on the runway after ≥ 45 s in the air (free / race). Then the **Nachbesprechung** card (`#debrief`, same look as the old
combat card; combat.js' rows are a section of it, its own `#combatDebrief` overlay is only the fallback without logbook.js) pauses
the game: Weiterfliegen (Enter; not after combat), Neu starten (9, `ctx.restartGame`), Menü (Esc, `ctx.openMenu`). The next
flight starts when the jet flies again (respawn / continue). Each flight is appended to `logbook`; totals in `stats`; menu:
rank + XP bar (`#rankBar`) and the **Flugbuch** sheet (`#sheetLogbook`). `ctx.debrief {open, show, hide, flight, last}`,
`ctx.logbook {entries, totals, renderSheet, menuOpened, finish, rank, checkUnlocks}`.
progress.js: ranks (Bundesheer order Rekrut … Major, 1,000 XP each), `xpFor(event, data)` (balloon 25, drone 100 / gun 150,
site 250 + 150 for a bomb ≤ 10 m from the centre, ring 50, race finish 100 + medal 300/200/100, LOWI landing up to 300 from
sink rate + centreline offset (`landingGrade` A–D), combat kills 100–200 by type, wingman kills 0, crash 0), race medals
(gold ≤ 3:30, silver ≤ 4:30, bronze ≤ 6:00), livery unlock rules `UNLOCKS` (Nachtschicht: Gefreiter, Retro 60s: Korporal,
Alpen-Poster: Wachtmeister, Goldenes Dachl: Hauptmann or race gold; the rest free; a livery picked before the rules is kept).
Tests: tests/unit/plumbing.test.mjs, tests/_plumbing_check.mjs.
Logbook entries carry `fuel` (kg burnt in the flight, from `ctx.fuel.total`, counted also with unlimited fuel), totals `stats.fuel`.

### Fuel, bingo, live mass, ground service (`fuel.js`, optional module) — W4
`plane.mass` (flight.js state, default `FM.mass` = 16 t without this module) = `FUEL.emptyKg` 11,000 + internal fuel (≤ 4,996 kg) +
missiles × 120 kg (`ctx.missiles.stock`) + bombs × 230 kg (`ctx.bombs.stock`) + FAEB × 950 kg (`ctx.bombs.faebStock`) + gun rounds × 0.52 kg (150, counted from `gunFire`):
~19.4 t full (with the FAEB), ~14.4 t with dry tanks and full stores. Fuel flow = `plane.thrust` × TSFC (EJ200: dry 22, reheat 49 g/kN·s, × (1 + 0.5·Mach) for ram drag), ≥ idle
0.12 kg/s: at 600 m ~4 min of full reheat, ~21 min at max dry, ~25 min mixed (tests/unit/fuel.test.mjs). Tank dry → `plane.flameout`
(flight.js: engine target 0, thrust spools to 0, the jet glides). Bingo = 400 kg + straight distance to LOWI × 1.2 / 230 m/s × 1.6 kg/s.
HUD: FUEL cell (kg · minutes at the smoothed current flow) + BINGO / FUEL LOW / FLAMEOUT annunciators, timed master warnings
(`ctx.warning`), bingo radio caption. Ground service: on the ground within 450 m of the runway centreline, < 1 m/s, not in a landing
roll, something to fill → 6 s refuel with a progress message, then `ctx.missiles.refill()`, `ctx.bombs.refill()` (new: `ctx.bombs.{refill,
stock, max}`), gun, illumination flares, `ctx.player.reset()`; once per stop (re-armed after the next take-off); every mode except the
check ride (combat.js' own `rearm()` is only the fallback without fuel.js). Limits: `settings.fuel` 'real' | 'unlimited' (Einstellungen →
Treibstoff); unset = by difficulty (Leicht: unbegrenzt); picking a difficulty clears it. Race mode / tutorial never burn. Debug: `?fuelfast=N`
or `ctx.fuel.fast` (burn multiplier). `ctx.fuel = { state, FUEL, limited(), setting(), setSetting(v), refill(), mass(), bingoKg(), total, fast }`.

### Landeprüfung (`landing.js`, optional module; mode 'landing', menu ticket TJ 04) — G5
Start 10 km east of the RWY 26 threshold on the extended centreline, on the 3.5° PAPI path (LOWI 581 m; the RWY 26 PAPI in airport.js
is now 3.5°, 08 stays 3°: progress.js `PAPI_26 / PAPI_08 / PAPI_DIST`), ~1,213 m, heading 261°, gear up, 320 km/h, 1,500 kg fuel; briefing
message + tower caption with the wind. Sampled: RMS glide path deviation (elevation angle of the jet seen from the PAPI, 8 – 0.4 km),
RMS centreline offset (last 5 km), mean |airspeed − 270 km/h| (last 3 km); touchdown (sink, offset, metres past the threshold,
crosswind) and the full stop on the runway. progress.js `checkRideGrade` (weights 0.22 / 0.13 / 0.13 / sink 0.2 / touchdown zone 0.14 /
offset 0.08 / stop 0.1, crosswind widens the centreline tolerances; A ≥ 0.88, B ≥ 0.72, C ≥ 0.5) → `modeEnd` → logbook.js debrief
(`end: 'checkride'`, grade box + per-criterion bars, XP = score × 500, no Weiterfliegen), `records.landingBest`. Touch-and-go clears the
touchdown, a crash restarts the approach. Hard: gusty Föhn near the runway (environment.js runway clamp 8 m/s, gusts × 2.2 while the
mode runs). HUD guidance line (GS deviation, LOC offset, distance). `ctx.landing = { state, spawn(), missionText(), result(), briefing(),
approachState(pos) }`. Tests: tests/unit/fuel.test.mjs, tests/_fuel_check.mjs (bingo → flameout → refuel, scripted approach → graded debrief).

### Optional feature modules
main.js dynamically imports, if present, `graphics.js, buildings.js, trees.js, missiles.js, effects.js, environment.js, bombs.js`
(all fetched in parallel, initialised in this order). Each may export `async init()` (called once after core init) and
`update(dt, now)` (every frame, after camera update). **`buildings` and `trees` are deferred**: their `init()` runs after the menu
is on screen (the loading screen does not wait for them); they join the update loop when ready (`ctx.deferredReady` = all done).
Other modules must not assume `ctx.buildings` / trees exist during their own `init()`.

## Graphics package 2026-12-22 (light, depth, clouds, city, ground, jet, forest)

Seven parts, tuned to each other. Each has a URL switch that brings the old look back for comparison: `?look=0` `?skyvis=0` `?revz=0`
`?warm=0` `?cumulus=0` `?bld=0` `?ground=0` `?water=0` `?pave=0` `?smoke=0` `?jetfx=0` `?canopy=0`. Where older notes in this file
disagree (log depth, cumulus sprites, facade material, flame cones, tree satellites), this section wins.

- **Light** (`sky.js` `LOOK`, `skyvis.js`): clearer air, stronger sun against the sky light. `photoAlbedo()` takes the haze and part of the
  baked light out of every aerial photo colour (terrain, roofs, photo mesh): photo colours must go through it exactly once.
  `skyvis.js` bakes sky visibility in a worker (~3 s in the background) into G of the `waterMap` sampler; R = smoothed terrain height.
- **Depth** (`main.js`): reversed depth, 32-bit float, needs `EXT_clip_control`; otherwise the logarithmic depth of before. No material writes
  `gl_FragDepth` in the reversed mode. Rules for new shaders: vertex `#include <logdepthbuf_vertex>`, on the far plane
  `#include <tj_far_vertex>`; reading depth `#include <tj_depth>` -> `tjW(d)` metres (sky 1e6), `tjD(w)` back, `uLogF = ctx.depthK(camera)`;
  `polygonOffset` flips its sign with `ctx.revZ`. `ctx.revZ` is set in main.js' body: modules it imports statically must not read it at load.
- **Boot** (`perf.js`): `perf.stub()` puts a one-triangle stand-in into the scene so that late materials compile behind the loading screen;
  `perf.uploadSliced()` uploads big data textures over several frames.
- **Output** (`postfx.js` `UPSCALE_FS`, medium and up; `?up=0` off, `?sharp=n` strength): the canvas has the screen's own resolution
  (`perf.outPR()`, at most 2), the pipeline renders at `perf.basePR` x `perf.fineScale`, the last pass upscales edge-aware and sharpens. So
  `renderer.getPixelRatio()` is NOT the render resolution: use `perf.renderPR()`, or `domElement.height * perf.renderScale` for point sizes.
  On low the canvas has the render resolution as before.
- **Clouds** (`clouds.js`, drawn by graphics.js `VolClouds`): a cloud = pseudo distance field in metres (coverage excess minus the parabola of
  the height above a flat base), displaced by round Worley caps. `CloudMap` bakes coverage, gradient and cloud-on-cloud shade into a 1024^2
  map over 112 km around the camera (rebuilt over 8 frames after 3 km, 8 s or a sun change); the march reads one texel per step.
- **City** (`buildings_look.js`): own material; everything constant or smooth over a facade is computed per vertex, a pixel does the window
  pattern, the roof photo and the shadow lookup. Windows are pulse trains filtered over the pixel footprint. Values that are constant per
  building arrive through interpolated varyings: round them before hashing. Cells are sorted into ~300 m clusters, drawn by multi-draw.
- **Ground** (`grounddetail.js`): grass, soil, rock, snow and tree crowns as layers of ONE texture array `detT` (made in a worker). `detQ` is a define:
  1.0 = material layers (medium and up), 0.0 = the older detail (low). **The terrain shader uses 16 of 16 texture units: the next map has to
  become a layer of an existing array.**
- **Water / runway** (`water.js`, `airport.js`): flow map in two phases, mirrored mountains and banks, foam; low keeps the older shader. Runway:
  tyre marks, joints, patches, worn paint.
- **Forest** (`canopy.js`, `trees.js`): beyond the full-density range of the instanced trees the terrain inside the forest mask is lifted to the crowns
  and ray-marched through the crown layer; from ~1.3 to 2.7 km it returns to the photo. `forestMap` = coverage from `data/forest.bin`.
  `setSurface()` in trees.js thins the instances where the surface is on; on low it is off and the trees keep their old density.
  `data/forest.bin` (Tyrol rows) comes from `tools/encode_forest_core.py`: OSM forest polygons + photo + garden trees near buildings, water
  cut out. It needs the forest.bin of `encode_forest_region.py` as input, so never run it twice in a row.
- **Tree heights** (`data/treeheight.bin`, 3 MB, `world.forest.top`, `?treeheights=0` = off): laser surface minus terrain model (Land Tirol 5 m,
  CC BY 4.0) per ~17 m cell, by `tools/encode_trees.py`, which also clears forest pixels on bare ground (~10 %) in `forest.bin`. Run it last,
  after any rebuild of `forest.bin` (delete `tools/.cache/forest_base.bin` first). The worker sizes every measured tree by it, `forestMap`.g
  (height × 4 m) lifts the canopy surface. Bavaria: sizes by chance as before.
- **Clean-up of 2026-12-22** (old look: `?crumbs=1` `?unshade=0` `?roofs=0` `?gold=0`): clouds.js `SHAPE_FS` sinks lone scraps below the threshold by
  the mean coverage within 900 m (a smooth measure: a hard one cuts slivers); `photoAlbedo()` takes the navy cast off dark photo shadows and lifts
  them; roofs close up follow the roofing pattern, the photo only tints (`cl` in buildings_look.js); Golden hour has its own warmer light.
- **Smoke, fire, exhaust** (`smoke.js`, `plume.js`, `effects.js`): one lighting model for all sprite systems, `data/img/smoke.webp`
  (`tools/build_smoke.mjs`) holds the light from right-left / top-below + opacity of four billows. Both afterburners are one ray-marched box.
  Heat haze replaces one line of postfx.js `FINAL_FS` before it is compiled. Such exact-text patches are guarded by
  tests/unit/smoke.test.mjs and shader_hooks.test.mjs.
- **Draw order of the transparents**: burn marks -8.5, water -8 (writes depth), pads / scorch / craters -7.9 .. -7.7, lamp pools -7, light points -6,
  storm deck -5.5, clouds -5, everything else from 0 up. Whatever lies on the ground has to come before the clouds, otherwise it shines through them.
- **NaN**: one bad pixel becomes a white bloom star. Clamp the base of every `pow`, `sqrt`, `acos` whose input is interpolated or a dot product.

### Landmarks (`landmarks.js`, optional module after `water`; `?landmarks=0` = generic buildings)
Bergisel ski jump with its stadium (Innsbruck), Goldenes Dachl, Stadtturm, Münzerturm (Hall). Positions / outlines from OSM, heights
and the in-run / landing-hill profiles (`INRUN`, `HILL`) from the Land Tirol laser scan; colours and small details are by eye.
- `hideLandmarks(list, world)` is called by buildings.js before the core's cells are made: a record at a site gets `b.lm` (not drawn)
  and `b.lmTop(x, z)` (roof height for `topOf`, so collisions follow the model); the stadium ring is dropped, the Goldenes Dachl's
  bump in the house outline is pushed back to the facade.
- `Geo` collects flat-shaded triangles in local metres east / north of the site, one mesh per site and material (stone, steel, gold,
  glass; standard materials, haze from sky.js). Glass glows with `ctx.timeOfDay.nightFactor`.

## Performance / ctx.quality (`perf.js`)
`perf.js` is imported by main.js before the renderer and all modules, so `ctx.quality` is ready in every `init()`.
Levels `low | medium | high`: auto-detected by `detectLevel(gpu, {cores, pixels})` from the unmasked GPU name (WEBGL_debug_renderer_info;
ANGLE-D3D11 / Metal / Mesa / Firefox "or similar" strings), core count and physical screen pixels (unit test: tests/unit/perf.test.mjs):
Apple Silicon → medium (≤ 4 cores → low); NVIDIA RTX ≥ xx60 (≥ xx70 on > 5.2 M px, i.e. 4K/5K) and workstation RTX → high, RTX xx50 /
GTX 16xx / 1060–1080 / 970–980 → medium, GTX ≤ 1050 / MX / GT → low; AMD RX 6700+ / 7700+ / 9060+ → high (6700/7700 medium on 4K+),
RX 5500–6650 / 7600 / Polaris / Vega 56/64 / 680M–890M APUs → medium, other APUs ("Radeon(TM) Graphics", Vega 3–11) → low; Intel
Arc A7xx / B-series → high, Arc A3xx/A5xx and Xe / Arc iGPUs → medium (≤ 4 cores → low), UHD / HD / Iris Plus → low; software
renderers and mobile GPUs → low; unknown → medium. M1 Pro → medium,
overridable with `?q=low|medium|high`, saved in the save profile (`settings.quality`, save.js) when the player picks one (menu `<select id="quality">`, key **P**/F3).

| field | low | medium | high | meaning |
|---|---|---|---|---|
| pixelRatio | 1.0 | 1.25 | 2.0 | cap, min(devicePixelRatio, x); dynamic resolution lowers it (≥ 0.75) |
| fpsCap | 30 | 60 | 0 (display) | frame limiter; the menu always runs at 30 |
| antialias | – | – | – | canvas MSAA (reload); unused with post-processing (the pipeline does AA) |
| aa / msaa | fxaa / 0 | smaa / 0 | smaa / 4 | postfx.js: final AA pass; MSAA samples of the HDR scene target (live) |
| ao | – | on | on | postfx.js: half-res AO from the log depth (live) |
| bloom / bloomRes | off / .25 | on / .5 | on / 1 | postfx.js dual-filter bloom; level 0 = screen × bloomRes / 2 (live) |
| clouds | low | medium | high | graphics.js `VOL_Q[level]`: volumetric cumulus buffer scale / steps / light steps (`cloudSteps` unused) |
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
the bottleneck → `ctx.perf.renderScale` −1/16 of the base (effective pixel ratio ≥ 0.75); headroom for 4 s → +1/16; ≥ 2 s
between changes, the up-wait doubles (≤ 60 s) when a raise is undone within 8 s (no churn). Two tiers: the fine one is free -
postfx.js draws the scene, cloud and AO passes into the top-left sub-rectangle of its targets (viewport + scissor + uv scale
uniforms, no reallocation; three.js resolves MSAA while the scissor is set and GLES3 clips the blit to it: q=high at 0.5
−0.6…−0.8 ms vs no scissor, no difference on medium) and the final pass upsamples bilinearly. When the scale drops below 0.7
the renderer's pixel ratio itself is moved (`dyn.base`, one reallocation) so the same effective ratio sits at scale 0.85: then
the canvas, MSAA buffers, bloom, final pass and SMAA shrink too (~3.5 ms/frame at an effective 0.75 on a 3840×1818 canvas, M1
Pro). Back up: scale to 1 first, then the base grows by 1/16 of quality.pixelRatio per step (scale stays 1), only with clear
headroom (EMA < 0.6 × budget, or twice the up-wait when vsync-locked) - never one jump back to the full ratio. Pixel-size uniforms of point
sprites use `renderer.domElement.height * perf.renderScale` / `perf.renderPR()` (airport, traffic, bombs, missiles, threats).
Shader / pipeline warm-up (main.js `precompile()`, at boot and after the deferred modules): `compileAsync` of the whole scene
(hidden objects made visible) + the shadow depth twins (`ctx.shadows.scan()` first), then `perf.warmDraw()` draws every
object once - hidden pools, all LOD levels, empty instanced / ranged buffers with one element - into an 8×8 corner of the HDR
scene target and the shadow atlas (ANGLE/Metal builds a program's GPU pipeline at its first draw). weather.js builds all
weather layers at init (hidden), graphics.js keeps the PMREM background program alive: no program link during play.
Draw-call budget: eurofighter.js batches each LOD level into 3 meshes (skin / standard parts with per-vertex material slots /
unlit lights) with per-vertex part ids + `tjPart[]` matrices for the moving parts (`?jetbatch=0` = old scene graph) and the
afterburner plumes into 3 (shadow casters: 2 per cascade).
Transparent order: ground light points (traffic, airport: renderOrder −6) → volumetric cumulus composite / sprites (−5) → everything else, so clouds
and the fog sea cover the lights; the airport lights also get the weather fog transmittance (fog sea, overcast deck).
Profiler overlay: **F2** or **`** (also `?perf=1`): FPS, frame/CPU ms, renderer.info (counted over all composer passes:
`info.autoReset` is off and reset once per frame), pixel ratio, terrain LOD counts, per-module update ms, boot timings.
GPU profiling (headless Chrome on the real GPU, Metal): `tests/_gfx_profile.mjs <q> <outDir> <tag> [--shots] [--nofly] [--extra=tod=midday]`
(uncapped low-level flight down the Inn valley: frame / CPU ms, calls, triangles, per-module ms; `--shots` = 5 fixed cameras, the camera
driven through the `ctx.photo` hook so streaming follows it), `tests/_gfx_bench.mjs <q>` (synced full-frame ms with one feature off at a
time), `tests/_gfx_ab.mjs <q> <portA> <portB>` (A/B of two servers, min of medians). M1 Pro, medium, 1800×1125: ~11–12 ms GPU in town
views; buildings ~4 ms (cost follows their triangle count, not the pixels: swapping the near LOD for boxes or skipping facade code
gains nothing measurable), terrain ~2.5, shadows ~1.3, AO ~0.5, bloom / SMAA ~0.3 each; CPU ~1.3 ms update + HUD 0.6.
`ctx.perf`: `mark(name)` boot timing, `addTime(name, ms)`, `shouldYield(ms)` / `await yield()` for long init loops,
`setQuality(level)`, `toggleOverlay()`, `holdDynRes(secs)` (call before a known hitch). Tab hidden → no rendering.
Hitch avoidance (fast flight / quick turns): `ctx.perf.preupload(mesh)` queues a mesh whose buffers should be on the GPU before
it is first seen; `pumpPreupload()` (main loop, once per frame) uploads ≤ ~3 MB per frame by drawing the queued meshes with an
override material into a 1×1 target (world.js: all terrain LOD geometries at boot; buildings.js: each cell one cell before its
visibility range). shadows.js renders the cascades through a proxy scene sharing `scene.children` (three.js keeps the light
setup per scene: rendering the main scene with light-less shadow cameras re-derived every lit material's program every frame
→ ~1 MB garbage/frame). photostream.js uploads ≤ `maxTiles` (2/4/5) tiles per frame on top of its ms budget and centres its
rings on a low-passed look-ahead direction. graphics.js cumulus: full O(n log n) sort when the puff count changes.

### Combat polish (salvo lock, CCIP circle + cluster bombs, gun lead, impacts, high-G, ejection, radio)
| feature | logic | drawing / sound |
|---|---|---|
| Missile salvo: X/Enter press = 1 missile at once (slot 1 = its target); held > 0.3 s sweeps the 30° cone, one lock per 0.35 s, up to 4 slots (≤ missiles), release ripples one missile per unfired slot 0.15 s apart | `weapons.js` → `ctx.salvo {holding, active, targets[{tg,t}], lockT, queue, max}`; needs `ctx.missiles.{fire(tg, force), inView, inCone, inKeep, canUse, stock}` (missiles.js). `ctx.input.onRelease(fn)` (input.js) | hud.js: numbered red diamonds 1–4 + SALVO slot bar |
| Over-the-shoulder shot (bandit on your six: X = OTS shot): an air target (drone/fighter/ace/bomber/heli) > 100° off the nose, 0.25–4.5 km, terrain LOS, tracked 0.6 s → OTS RDY; X with no air target in the seeker cone ahead launches a missile that pulls a 60 g thrust-vectored turn (speed held ≤ 300 m/s, TVC only while the motor burns) until the bandit is < 25° off its nose, then PN (TVC limit until burn-out) | `missiles.js` updateRear() / otsReady(); `ctx.missiles.rear {tgt, t, ready}`, `ctx.missiles.otsReady()`; missile `m.ots` / `m.tvc`; weapons.js salvo slot 1 stays empty for an OTS press | missiles.js HUD: ring at the bottom centre with a caret at the bandit's clock position (top-down: 12 = nose, 6 = tail), "BANDIT n O'CLOCK [HIGH/LOW]", range, blinking OTS RDY · X; low double chirp |
| Missile retargeting: a guided missile that loses its target (killed, decoy gone, overshoot, out of the seeker) picks a new one in its own 35° cone ≤ 4.5 km with line of sight, preferring targets no other missile chases; max 2× per missile | `missiles.js` retarget() | |
| CCIP impact circle; **N** cycles bombs GP / CLU / FAEB (cluster: opens 2.4 s before impact, 12–16 bomblets on a 105 m disc, small blasts + craters, one damage.js area blast) | `bombs.js` → `ctx.bombs.ccip {valid, p, t, onTarget, radius, mode}`, `ctx.bombs.mode/setMode/subs` | hud.js: circle draped on the terrain (dashed = CLU, dash-dot = FAEB); bombs.js: pipper |
| FAEB (fuel-air explosive, 1 per sortie, 950 kg, centreline pylon, own drag `dragK` 5.2e-5 in the CCIP / ballistics): kills every ground unit / convoy / train car / SAM / radar / target site and helicopters < 300 m AGL within 1.3 km (`faebCatches`), `kill`/`siteDestroyed` by `'faeb'` (in the burst frame); 500 m crater (depth 0.4, rim 1.6×, own `faebCraterMat` with a glowing floor ~25 s: same program as `craterMat`) on the next update tick, damage.js area blast r 800 (burn edge ~1.2 km) on the tick after (no single long frame); HUD "FAEB IMPACT x.x S" + blinking BLAST DANGER (also `ctx.warning`) while the jet is < 2.7 km from the predicted / actual burst until the shock has passed it; shock arrival = `shockArrival(d)` (`shockRadius(t) = 343·t + 110·(1 − e^{−t/0.12})`): camera shake + turbulence (`ctx.flightFx.buffet`), radial Δv + rate kick (`ctx.flightFx.impulse`) out to 3.3 km (`k = 1/(1 + (d/750)²)`, tapered), damage `90·(1 − d/1100)²` inside 1.1 km. No in-air reload: LOWI ground service / respawn only | `faeb.js` (pure: `FAEB`, `nextMode`, `shockRadius/Speed/Arrival`, `faebCatches`, `shockEffect`, `whiteout`, `flashPeak`; tests/unit/faeb.test.mjs) · `bombs.js` detonateFaeb()/updateFaeb(), `ctx.bombs.{faebStock, faebMax, faeb {danger, dangerDist, tti, events, last}, FAEB, detonateFaeb}` · `combat.js` `ctx.combat.blastKill(p, R, src, heliAgl)`, `addFeed(text)` | blast.js kind `'faeb'`; audio.js kind `'faeb'` (sub-bass thunderclap + rumble tail, delayed by d / 343 m/s); radio caption + feed "FAEB — Volltreffer". Test: tests/_faeb_check.mjs |
| Gun lead pipper (target ≤ 1.2 km: missile lock, else nearest ≤ 25° off the nose); exact for the straight-flying rounds | `weapons.js` → `ctx.gunLead {valid, tg, aim, dist, tof, err, hitR, shoot}` | hud.js: pipper + range arc, SHOOT |
| Cannon impacts: terrain dust + sparks, roof sparks, water splashes (`ctx.water.isWater/levelAt`) | `weapons.js` surface test | effects.js `ctx.fx.impact(pos, surface)` (bombs.js particles) |
| High G: wing-tip + canard-tip vapour trails; tunnel-vision vignette after ~1 s above 7 g | effects.js trails; vignette state in hud.js | |
| Ejection: integrity 0 → `ctx.eject.doom()` (threats.js), `plane.doomed` (flight.js: dead stick, spiral; weapons safe), 3 s EJECT window, **J** = canopy + rocket seat + chute; no E → `crash('Shot down!')` | effects.js `ctx.eject {phase, t, window, doom(), eject()}`; also owns the camera while ejected | hud.js EJECT prompt; main.js master caution "EJECT · J" via `ctx.warning` |
| Radio callouts Fox Two / Splash / Missile Warning / Winchester | `ctx.audio.radio(kind)`; table + cooldown gate `RADIO`, `makeRadioGate` in audio/mix.js; triggers in missiles.js (launch, kill, last missile) and threats.js (new inbound) | audio.js: squelch, static, tones through a band-pass + soft-clip chain, SpeechSynthesis (`?novoice` = tones only); `ctx.radioCaption` subtitle (hud.js) |

### Bomb explosion visuals (`blast.js`)
`ctx.blast(pos, {energy, kind: 'he'|'guided'|'cluster'|'practice'|'faeb', onWater, onRoof, normal, delay, sound, points|count+radius, spread})`
→ delay (s) until the shock reaches the camera. Visuals only (no damage / craters / scorch: the caller keeps those): HDR flash
sprites + one always-present PointLight (intensity 0 when idle) + lens dirt / streak overlay, terrain-draped ground disc (light pool,
shock edge, dust skirt, grass ripples, water foam), condensation shell, fireball → billowing smoke with a mushroom cap for energy > 0.5,
earth fountain / water column, sparks, instanced ballistic debris (bounce, landing dust, trails, burning spots), 60–110 s smoke
column drifting with `ctx.wind`; camera shake + FOV punch delayed by distance / 340 m/s (render wrapper, keeps bombs.js' marker).
FAEB (`kind: 'faeb'`): whiteout through `ctx.post.flash` (~0.3 s rise, ~1.5 s decay, scaled by distance / view angle / terrain
occlusion, auto exposure held ~3 s), warm flash on the terrain / photo meshes / buildings through the shared sky.js uniforms
`atmBlast` (burst point, falloff radius) + `atmBlastCol` (HDR colour, 0 = off) read by `atmBlastLight(p, n)` in `ATMOS_GLSL` (no
extra scene light: no program rebuild), fresnel shock dome (hemisphere, refraction band + schlieren, follows `shockRadius` to
3 km, ~8.4 s), terrain-following dust ring at the front to 2.1 km, ~600 m HDR fireball (white-hot core → orange → lit grey),
thermal plume: white-grey lit cap (~1.2 km wide) + stem rising to ~2.5 km over ~60 s with a warm orange-red glowing core for
~10 s and two faint condensation rings around the column, base surge out to ~1.2 km, long light tail. All sizes in faeb.js (puff sizes × fireR/400, counts ÷ (fireR/400)^1.5).
Puffs: two GPU-animated instanced ring buffers (6144 fast / 3072 slow), lighting + aerial perspective per vertex (sky.js
`ATMOS_GLSL` / `ATM_UNIFORMS`), counts scaled by `quality.particles`. All pools are built hidden in init() → main.js precompile.
`ctx.blast.reset()`, `.stats()`, `.now`, `.cam = {p, look}` (debug camera).

### Hooks on ctx
`hudHooks` fn(hx,w,h) · `miniHooks` fn(mx,toMini) · `resetHooks` fn(mode) · `statHooks` fn()→html ·
`targets` [{pos,vel,radius,alive,kind,hit(src)}] (civil traffic is never added) · `toScreen(p)`→{x,y,behind,cx,cy,dist} ·
`render()` (replace for post-processing) · `onResize` [fn] · `warning()`→string · `spawnPlane(mode)` ·
`showMsg(html,secs)` · `crash(reason)` · `fmt(t)` · `orthoTex`, `orthoImg`, `jet` ·
`flightFx` (flight.js: `buffet(shake, turb)` = decaying camera shake (τ 0.45 s) + extra turbulence (τ 1.2 s), `impulse(dv: Vector3, pitch, yaw, roll)`, `state`).
`minimap` (hud.js: `range`, `zoom`, `setZoom(i)`, `cycle()`; 8 / 25 / 80 km, key 5 / click, save `settings.minizoom`; hooks keep pixel-sized
markers, `toMini` follows the range) · `streaming` (hud.js: `pending()` / `sources()` = terrain `world.streamBusy()` + graphics.js
chunk photos in flight / queued + `ctx.photostream.pending()` (coarsest ring slots missing beyond 2 rows) + Bavarian building tiles
being fetched / prepared (read from `ctx.buildings.region`); drives the "Lade Gelände…" note `#streamNote` under the map: on after
0.5 s pending, off after 1.5 s idle) · `restartGame()` · `openMenu()` · `on` / `emit` (event bus) · `save` · `debrief` / `logbook` (logbook.js). Test: `tests/_qol_check.mjs`.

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

### Padlock / look back (`padlock.js`, optional module, last in the list)
| key | what | how |
|---|---|---|
| hold **3** | Padlock: view tracks rear bandit (`ctx.missiles.rear.tgt`) → locked target (`ctx.missiles.lock.tgt`) → nearest hostile air target ≤ 8 km (sticky while held, kept ≤ 10 km); no target = look back | cockpit: head yaw ±160°, pitch −30…+90°, ≤ 200°/s + 70 ms lag, stops at the limit (HUD "LIMIT"); past ~70° the eye moves back to the pilot's head (flight.js `cockpitEye` is 0.6 m ahead of it) and the jet model is shown (canopy, wings, fins). Chase: camera orbits the jet on the line target → jet (34 m, shortest-arc swing ≤ 260°/s, blends out only once back behind the jet) |
| hold **4** | Look back over the left shoulder (right if the head is already turned right) | same head model / orbit |
| drag (mouse/trackpad, button down) while 3/4 held | extra yaw / pitch offset | `pointermove` on the canvas |
Hook: flight.js `updateCamera()` ends with `ctx.padlock?.apply(camera, dt, snap)` (both views), so frustum / LOD / photostream / shadows see
the final camera; photo mode (no updateCamera), kill cam (combat.js) and ejection camera (effects.js) override it later in the frame.
HUD (hudHooks): target corner brackets + range (red = bandit on the six) or an edge arrow, NOSE arrow / waterline mark, dashed horizon
line, head-direction ring (jet top view, view wedge, target bearing dot, pitch bar) at the left edge.
`ctx.padlock = { mode: 'off'|'padlock'|'back', tgt, yaw, pitch, limited, active, apply(), state, keys }`. Test: `tests/_padlock_check.mjs`.

### Civil air traffic at LOWI (`airtraffic.js`, optional module after `airport`)
Airliners (A320 / A321 / B737-800 / E195 proportions from ONE procedural model via instance scale; fictional liveries + call signs,
no real airline colours/logos). Moving aircraft / parked on the apron: low 2 / 2, medium 3 / 4, high 4 / 6 (`ctx.quality.level`).
| flow | what |
|---|---|
| arrival (RWY 26 only, as the real LOWI) | spline descent down the Inn valley from the east map edge (~2050 m), 3.2° glide path from ~13 km, 140 kt final, gear < 11 km, flaps by speed, flare from 15 m, touchdown 450 m past the threshold (tyre smoke via `ctx.bombs.emit`), reversers + braking (~2.3 m/s²), exit taxiway A (west end), parallel taxiway → free stand (nose-in), parked, engines off after 40 s |
| departure | parked aircraft: push-back (tail first) → engine start → taxi → runway-holding position (\|t\| ≈ 90 m) until the runway is free, the player is not on/near it and no arrival is < 140 s out → backtrack, U-turn on the turn pad, line up, 2 m/s² roll, rotate (8.5°), climb. RWY 26: west, left climbing turn over the Mittelgebirge, out east along the valley; RWY 08 (30 %, only with no arrival active; arrivals are held meanwhile): straight out east. Removed at the map edge |
| separation | arrival 0.4–3.5 km before touchdown with the runway occupied (other aircraft, or the player < 120 m AGL within 100 m of the centreline) → go-around (climb-out like a RWY 26 departure, then leaves). Taxiing aircraft stop behind aircraft / the player's jet on the ground (30 m corridor; a 25 s head-on stand-off ghosts through) |
| safety rules | civil aircraft are never in `ctx.targets`; the player flying/taxiing into one (fuselage / wing / fin boxes + 3.5 m) → `ctx.crash('Collision with …')` |
| radio | sparse `ctx.radioCaption = {text: 'Tower: …', kind: 'tower'}` (+ squelch burst), ≥ 12 s apart, only in a game with the player < 14 km from the airport (cleared to land, taxi, line up, take-off, go around) |
Motion: every phase follows a precomputed `Path` (ground = filleted polylines on airport.js' exported layout `TAXIWAYS / F_A / F_B`, draped
with airport.js `makeTH` (exact terrain triangles) + 0.25 m; air = centripetal Catmull-Rom) with a backward-pass speed profile (decel
limits, lateral-acceleration limit in ground turns). Heading / γ from the path tangent, pitch = γ + AoA(v) (rotation / flare / de-rotation
fall out), bank = atan(v·ψ'/g) ≤ 30°. Model origin = main-gear contact point (pitch pivots there).
Rendering: 3 draw calls (+ near LOD per shadow cascade): near / far LOD `InstancedMesh` (2.4 k / 0.5 k tris, < 2.6 km / beyond, 12 slots
each; MeshStandardMaterial + vertex colours, per-instance `iCol1/iCol2` livery and `iAnim` = gear / flaps / reverser / cabin light,
animated in the vertex shader via vertex attribute `aAnim`; near LOD casts shadows unless quality is low) + one `THREE.Points` for nav /
beacon / strobe / landing / taxi lights (HDR → bloom, landing lights directional, nightFactor-scaled, renderOrder −6 like the airport
lights). All built in init() (count 0 / empty draw range) → precompile + warmDraw. CPU ≈ 0.01 ms/frame.
`ctx.airtraffic = { flights, stands, spawnArrival({remain|frac|stand}), startDeparture(f, 26|8), goAround(f), stats(), minClearance(),
cam (debug camera fn / {p, look}, applied in update()), timeScale }`. `?airtraffic=0` disables. Tests: `tests/_airtraffic_check.mjs`
(clearance, full cycle, screenshots, draw calls), `tests/_at_func.mjs` (go-around, collision, quality caps), `tests/_at_perf.mjs`.

### Road / rail traffic (`traffic.js`, optional module)
Paths = every chain of data/roads.bin resampled every 10 m into one RGBA32F texture (970 k texels); motion runs in the vertex
shaders (see the file header). The car budget is a **density** (`LEVEL.dens` 0.3 / 0.55 / 0.8 × the `ROAD` cars-per-km table,
capped by `LEVEL.cars`), not a fixed count: ~27 k / 49 k / 71 k cars over the whole Innsbruck → Munich map, all of them light
points at dusk / night (one Points draw), bodies only for the cars within `boxR` of the camera (`selectBoxes`, every 0.4 s,
~1 ms; the radius shrinks while the instance cap is hit, e.g. over a dense city) and for the static vehicles (wagons, trams,
cabins) still wider than 1/4 px for the camera (~1.1 k of ~6 k in Munich on medium). The GPU cost of these instanced draws
is per instance and pass whether the shader culls the instance or not, so the instances are sorted by distance and each
shadow cascade draws only the prefix within its reach (`shadowPass`: split / cos(half view diagonal) + the shadow of an 8 m
caster at the clamped sun elevation; cabins always); the parked cars (streetlife.js) use the same reach with their
nearest-first cells and stay out of cascades with texels > 1.5 m. `p.region` per path: 2 = Munich (> 35 % of
the samples within 9 km of Marienplatz: main streets ×1.4–1.5, trains every 2.2 km of track at 60 % speed, trams every 1.1 km,
DB / MVG liveries via `aC.g` = 1), 1 = rural Bavaria (country roads ×0.55–0.75, DB liveries), 0 = Tyrol. Aerialway ropes /
pylons (LineSegments) fade out with distance (opaque < 600 m, gone by 2.5 km). `ctx.traffic.stats` (`?trafficlog`): cars,
`munich {cars, trains, trams}`, `boxes` (cars), `statics`, `boxR`, `selMs`. Not modelled: junction stops, parked cars, U-Bahn; trains loop on
their chain and fade in / out at its ends (no terminus stop at Hauptbahnhof).

### Street life (`streetlife.js`, optional module after `traffic`)
The static layer on the streets for low flight: parked cars, street lamps. Input = `ctx.traffic.paths` (10 m samples with
heights; traffic.js also lends `bodyMat` and its uniforms). Index once after traffic is ready (time-sliced, ~1 s): 10 m road /
rail segments of the towns in a 32 m CSR grid; a 128 m cell is *urban* when its 3×3 neighbourhood has ≥ 200 m of residential
street (= Munich within 8 km + the Tyrolean towns: roads.bin has no residential streets in rural Bavaria).
**Parked cars**: 5.7 m slots on both kerbs (lateral = carriageway half width + 0.95 m) of residential / living streets and
of secondary / tertiary / unclassified streets; kept by hash × a slow noise along the kerb (Munich ~0.8, Tyrol ~0.5), not
within half width + 6 m of another street's centre line (junctions), 2.5 m of a tram track / rail, on bridges / in tunnels, or
where the slot or the point 1.5 m outside it is in a building footprint (`ctx.buildings.topAt`; Bavarian cells wait until
their building tile is loaded). Pure function of (path, slot, side). They are instances of the traffic body shader with
speed 0 and `aB.y = 2` (→ visibility radius `uParkR` instead of `uBoxR`) in a second instanced mesh `parkedCars`
(castShadow on medium / high, per cascade only the nearest cells within `ctx.traffic.shadowPass` reach, none in
cascades with texels > 1.5 m; `aS.w` carries the terrain height difference to the centre line).
**Lamps**: every 32 m (main, 8 m poles) / 38 m (residential, 5 m), jittered, alternating sides, ~77 k for the whole map in one
static `THREE.Points` (`streetLamps`, renderOrder −6, night only: same `uI` as the car lights, per-lamp switch-on stagger,
warm white or sodium per street, thinned and dimmed with distance, off inside a blast's blackout radius once the shock
front has passed: newest 8 `ctx.damage.areas`). Near the camera: instanced poles (`lampPoles`) and additive light pools on
the ground (`lampPools`, terrain-aligned quads, medium / high).
Cells within the radius (cars 420 / 600 / 850 m, lamps 300 / 420 / 600 m; caps 3 k / 6.5 k / 13 k cars, 0.5 k / 1.1 k / 2.2 k
poles) are generated by a generator in ≤ 0.8 ms slices per frame, dropped 2.5 cells beyond, and repacked nearest-first into
the instance buffers (≤ 1.2 ms, at most every 0.35 s while cells arrive). `ctx.streetlife = { ready, stats {cars, poles,
pools, cells, lamps, genMsMax, packMs, reject} }`; `?streetlife=0`, `?streetlog`, `?poolgain=`.
