# Web venue assets

Run from the repository root with Bun. The ordinary app build selects a complete local film set when available, then the checked-in portable scene, then the survey alone. The portable command uses only tracked venue inputs and installed dependencies.

```sh
bun tools/web-export/venues/index.ts --portable --out=build/portable/data
bun tools/web-export/venues/index.ts --strict monza spafrancorchamps
bun tools/web-export/venues/index.ts --minimal --out=build/survey/data
bun test tools/web-export/venues
STINT_VERIFY_FILM=1 bun test tools/web-export/venues
bun tools/web-export/venues/verify-browser.ts spafrancorchamps monza
```

The default destination is `workers/public/data`. Circuit IDs after the flags select a subset. With no IDs, the command builds all 23 rounds. Use a fresh output directory to stage a release. Files are content-addressed and the command publishes each manifest last. Older revisions can coexist for open sessions.

An optional browser check uses installed Playwright Chromium to actually draw the road, streamed scenery and KTX2 maps on WebGPU and on the WebGL2 fallback. Omit circuit arguments to cover all 23 sets. At Spa it reads back each indexed indirect draw's instance count and compares it with the CPU frustum culler from three positions. Each run also compares Three.js memory accounting for resident mip chains with RGBA8 at the same resolutions and checks geometry, storage and venue textures after disposal. Run it on a WebGPU-capable machine.

## Texture and geometry tiers

| Mode | Tier | Input |
| --- | --- | --- |
| `--portable` | portable | Vendored Brotli bundles, 768 px orthophotos and 512 px PBR maps |
| `--strict` | photoreal | Local film sets, 2048 px orthophotos, up to 2048 px surface maps and full-density instances |
| `--minimal` | survey | Contact triangles, banked road, grid, signals and inferred scenery |

[The Basis encoder](../ktx2.ts) builds mip chains from block-aligned images and caches encoded bytes and their checksums under `build/web-ktx2/`. Base color, alpha and aerial data use sRGB ETC1S. Normals, packed metalness/roughness and track wear use linear UASTC with Zstandard. Use `uv run unreal/Tools/bake-rubber.py --all` when the road or line changes. The exporter checks those hashes before turning both native lap profiles into a three-channel rubber, marbles and braking mask. No Basis encoder is needed to unpack portable venue bundles.

## Native authoring inputs

A clean checkout includes the calibrated survey files in `unreal/StintUE5/Content/{FilmRoads,SpaSurvey}`, `apple/Stint/Resources/VenueAcoustics.json` and the portable bundles in this directory. Both the portable release and the survey-only export work from those files. Keep the native film cache outside Git. To run `--strict` or regenerate bundles, restore the matching authoring assets at these repository-relative paths.

| Input | Location |
| --- | --- |
| Final scenery and bridge trims | `build/season-film/sets/Film<Stem>.glb`, plus `Trim<Stem>.glb` for surveys with bridges. Spa uses `build/raidillon/live/Ardennes.glb`. |
| Venue meshes and materials | `unreal/Assets/<id>/<Stem>Venue.glb` |
| Ground, detail and spectators | `build/cinema/art/{Ground,VenueDetail,Grandstand}.glb` |
| Scenery and seating | `unreal/StintUE5/Content/StintLand/{Film<Stem>,<Stem>Seats}.bin`. Spa uses `SpaArdennes.bin` and `SpafrancorchampsSeats.bin`. |
| Calibrated aerial image | `build/geospatial/<id>/ortho_4096_v1.jpg` or `ortho_2048_v1.jpg`. Spa uses `build/cinema/art/SpaOrtho.jpg`. |
| Native wear profiles | `unreal/Assets/_shared/textures/rubber/<Stem>Rubber.{png,json}` |

For matching authoring output also restore `build/textures/{asphalt_main_norm,concrete_norm}.jpg`. If these smaller normal maps are unavailable, the encoder resizes the original embedded maps. The stem capitalizes only the first character of the circuit ID. A partial cache falls back to the portable scene in automatic mode. Strict mode lists missing required paths.

## Calibration

The exporter reads the final 22 `build/season-film/sets/Film<Stem>.glb` files and Spa's `build/raidillon/live/Ardennes.glb`. It restores materials by mesh and primitive slot from the matching `unreal/Assets/<id>/<Stem>Venue.glb`, `build/cinema/art/Ground.glb` and `VenueDetail.glb`. It includes applicable bridge trims and uses the native StintLand and survey transforms for instanced vegetation, posts and lights. The original baked buildings, pit structures, markings, runoffs and kerbs stay in the same local east, up, south coordinate system in meters.

All three modes keep road, resurfaced sections, pit and kerb contact coordinates at native Float32 precision. Export verifies the complete ordered set of drivable triangles against `*Contact.bin` in `unreal/StintUE5/Content/FilmRoads` and `SpaSurvey`. It also checks the line, bank and road revisions. The runtime uses those same rendered triangles for tire contact. The test suite loads GLBs through Three.js and meshoptimizer over local HTTP, then repeats the contact comparison after decoding. Set `STINT_VERIFY_FILM=1` to include the full local film pipeline.

Survey-only mode recreates a simple gantry and grid from the native signals and starting slots. It infers barrier placement, verges and pit openings. This mode is useful on a machine missing both scene sets.

## Refreshing the portable scenes

With all calibrated film assets available, run the following commands.

```sh
bun tools/web-export/venues/bundle.ts
bun test tools/web-export/venues
```

The maintainer command writes 23 Brotli bundles and one shared texture bundle under `tools/web-export/venues/bundles` using a temporary staging directory. Review the generated `bundles/revisions.json` diff alongside bundle updates. It records a composite SHA-256 per circuit covering the survey, geometry, KTX2 textures and other files. Ordinary builds unpack those exact bytes and verify every digest. Portable venue extraction needs no network, Sharp, Basis or Unreal runtime. Film authoring and fleet texture encoding on Linux use the pinned glibc x64 or arm64 Basis binaries.

Portable scenes round off-track positions to 1/128 meter and UVs to 1/1024 units. Road UVs retain original Float32 precision. Portable sets thin far trees, tufts and three-pose 3D crowds by half. The images are resampled to a maximum edge of 768 pixels for orthophotos and 512 pixels for other materials. Source imagery, geometry, vegetation and licensing credits are listed in [Venue-Attribution.txt](../../../apple/Stint/Resources/Venue-Attribution.txt).

## Loading and offline use

`venues/<id>/manifest.json` names the first `road` chunk, ordered optional `layers`, instancing transforms, signal rows, floodlight positions, revision and source hashes. Each entry in `files` supplies the data-root-relative `path`, `bytes` and `sha256`. Save the manifest and those files for offline use. Shared textures live under `venues/common/`. The v2 manifest includes the quality tier, acoustics digest and bounds of each decorative sector. A separate portable JPEG supports the map view. All 3D textures are KTX2. The decoder also needs `basis/basis_transcoder.js` and `basis/basis_transcoder.wasm` from Three.js.

`loadTerrain(track, options)` in [packages/scene/terrain](../../../packages/scene/terrain) resolves when the drivable mesh is ready. `terrain.ready` resolves after optional scenery and image loads settle. A failed optional layer leaves the road available and calls `onWarning`. Pass an abort signal to cancel outstanding work and release resources on navigation.


## Surveyed archive circuits

Place a rolled survey matching the archive map origin in `unreal/StintUE5/Content/ArchiveSurveys/`. The manifest name is `<id>-track-manifest.json`, with the same schema as FilmRoads. Add the corresponding `<Stem>Road.bin`, `Bank.bin`, `Line.bin`, `Pit.bin`, `Signals.bin` and `Contact.bin` files, each with the same stem. When present, `<Stem>Line.json` must match those hashes. Run `bun run web:assets` to regenerate the catalog, map and contact geometry. Promotion to a survey venue keeps the historical lighting date and does not add a championship round.
