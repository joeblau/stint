# Stint race replays on Mac

The Mac app can display a packaged Unreal game in its race view. Stint owns the replay clock, driver selection, cameras, lighting choice, telemetry, audio and controls. The game renders the selected venue offscreen and returns images to a Metal layer in the same window. The map is removed while the race view is open. Returning to the map stops the game.

## Build and run on Mac

Install Xcode, XcodeGen, Bun and [Unreal Engine via Epic Games Launcher](https://dev.epicgames.com/documentation/en-us/unreal-engine/install-unreal-engine). The project targets UE 5.9 on Apple Silicon. The engine build requires Epic account access. The helper targets local development builds. Shipping a signed app with nested code requires separate signing and distribution work.

For the full 23-circuit build, use the season script from the repository root. It needs the season data, uv, XcodeGen and rsvg-convert (librsvg). Set UE5_ROOT if you installed the engine outside the default location. The first build can take a while.

```sh
bash unreal/StintUE5/Scripts/build-stint-venues.sh
open -n --env STINT_CIRCUIT=miami --env STINT_MIAMI_VIEW=1 apple/build/Build/Products/Release/Stint.app
```

With all base maps and fleet already imported, use `SKIP_GEOSPATIAL=1 STINT_DETAILS_ONLY=1` before the build command to refresh the scenery and shaders. For C++ changes alone, use `SKIP_GEOSPATIAL=1 SKIP_IMPORT=1`. The legacy Miami script is for a two-map build only.

The season pass uses the baked mesh coordinates and circuit profiles for seat rows, grandstand supports, facade details, signs and paint. Some details are illustrative. The crowds use masked photos and the event signs use original artwork. The detail bake also writes `apple/Stint/Resources/VenueAcoustics.json` with crowd levels and tunnel spans. The app samples these along the lap. Replay rain and wind control the road, spray and sound. Cloud cover is inferred from rainfall unless overridden. Braking dive and roll are estimates from motion and controls. The source recordings are unchanged.

To capture all circuits and report delivered frame intervals, run `uv run unreal/StintUE5/Scripts/benchmark_renderer.py $(ls unreal/Assets) --out build/cinema/season`. Add `--wetness 0.75` to review rain, wet paint, warning lights and wheel spray. Use `--photoreal --resolution 2560x1440` to measure the app's high-quality output, and `--cvars NAME=VALUE,...` for controlled renderer A/B tests. The benchmark sends synthetic motion at 120 Hz. Its delivered frame rate depends on the Mac and its current load.

Subsequent `bun run mac:stint` builds from `apple` reuse the game in `apple/build/Unreal/StintUE5.app`. Run the season build again after changing Unreal code or content. A direct Xcode build lacks the helper packaging step.

## Watch a race

Open Miami or Monaco from the calendar. Choose the video camera, select a driver from the standings, then use **Switch camera** to cycle through Chase, Onboard, Trackside, Aerial and Rear quarter. Rear quarter shows the right rear tyre, diffuser and suspension close up. The speaker enables [sampled stereo engine audio](../apple/README.md#engine-audio) with synthesized shifts, wind, braking, kerbs, skid contact, crowds and nearby cars. Playback and seeking use the same time as the map. The map icon returns to MapKit.

The badge says **Unreal Engine** only after a frame arrives. **Stint 3D** identifies the SceneKit renderer on iPad or a Mac where the helper is absent or fails to respond. To open the saved race directly, use `STINT_CIRCUIT=miami STINT_MIAMI_VIEW=1 bun run mac:stint` from `apple`. Substitute `STINT_CIRCUIT=monaco` to start in Monaco. The app uses the simulated grid if there is no saved race.

## Data and rendering

See the [trackside assessment and rebuild guide](GROUND.md) for the survey sources, surface estimates, terrain clearance checks and vegetation workflow. Benchmark the Kemmel Straight with `uv run unreal/StintUE5/Scripts/benchmark_renderer.py spafrancorchamps --start-fraction .208 --duration 10`.

- Standard Mac replay outputs 1600 × 900 with adaptive internal resolution. Photoreal mode negotiates 2560 × 1440 output at 100% internal resolution, with Unreal’s higher lighting, reflection, shadow and post-processing settings. The host samples a [continuous replay path](../apple/README.md) and smooths final positions after lane and pit placement. The car combines the fitted heading with an estimated slip angle. The chase and rear-quarter cameras trail its turn using the local yaw rate. Both return to the same pose after a seek. The onboard camera stays mounted to the car.
- A post-process material projects camera motion over an exposure of up to 1/125 second. It samples the current frame along the path of motion and tests scene and custom depth to keep nearby scenery off the selected car and cars travelling alongside it. Streaks are capped at 32 pixels. SceneKit uses its own camera blur. Pausing closes the shutter. Reduce Motion disables blur, camera lag and speed-based field of view changes.
- The replay uses a warm daylight key, cooler shadows, directional haze and highlight bloom. At night the lamp housings and rear lights emit light, and local lights fade out beyond 90 m. The car paint uses a second specular layer over the livery. These choices draw on the lighting and surface treatment in [Storm Passage](https://github.com/heldeneye/storm-passage). Stint uses its own Unreal materials and preserves the dry Miami conditions.
- The build runs `uv run unreal/Tools/bake-rubber.py` when the survey changes. It estimates apexes from the road geometry and generates a repeatable pattern of rubber, skid marks and patchy asphalt. These marks are simulated. The Unreal material samples all three channels of `build/miami/T_MiamiWear.png` over one lap. SceneKit uses the smaller `MiamiRubber.jpg`. Both leave the pit lane clear.
- `MiamiCockpit.glb` is an extra fairing for the onboard view, shared by the whole grid. It includes carbon twill, a tapered stanchion, mirror stays and recessed fasteners. Rebuild just this mesh with `uv run unreal/Tools/bake-cockpit.py`. The Mac packaging script imports it and builds the replay shutter and spark materials.
- `MiamiVenue.glb` includes the track, pit lane, stands, garages, stadium, marina, surroundings and material textures. `MiamiFleet.glb` contains 22 driver-specific paint schemes on a shared modified 2026 car model. The level importer uses `MiamiInstances.json` to place repeated objects. Two ten-metre markers verify the imported axes and scale.
- The Mac host opens two temporary memory-mapped files. It passes independent file descriptors to the sandboxed game at launch. The game duplicates them and redirects logging to standard error. The app writes a 912-byte STN2 block at the start of the 4 KiB `state` mapping containing the camera and up to 24 car poses in metres, east, up and south. Each 36-byte pose includes wheel rotation and steering in radians and speed in metres per second. The remaining payload starts with a UInt32 spark count at byte 912 and up to 96 records of eight floats each (two 3D endpoints in metres, diameter in metres and normalized heat). Four floats at byte 3988 describe projected camera travel in centimetres and horizontal pan in screen widths. The game converts world geometry to centimetres, east, south and up. It returns BGRA pixels and a 16-byte header in `video`. A GPU readback ring and nonblocking file locks let a busy renderer drop frames. The host retains the latest complete frame. The audio callback runs independently.
- Each car has four independently rotating wheel components. The meshes share a 359 mm rolling radius. Rolling angle comes from the smoothed cumulative distance along the recorded path, so pausing, seeking and crossing the line are deterministic. Front steering uses the curve of the road and the model’s axle spacing. Three angular filters on the rubber, rim and sidewall reduce spoke aliasing as speed increases. The yellow sidewall is a visual approximation. The wheels assume rolling contact, without tyre slip or brake lock-ups.
- Stint estimates skid-block contact on straights above 67 m/s from speed, braking, curvature and distance. The replay lacks measured floor clearance. Each burst follows the odometer so pause and seek reproduce it. The Mac renderer uses three instanced batches with the additive material generated by `Content/Python/build_spark.py`. SceneKit reuses a fixed pool of streaks on iPad and other native previews.
- Car positions, lateral spacing, pit entry, pit exit, elevation and surroundings are approximations. Positions outside the modeled surfaces are omitted from the race grid. The venue does not model every garage, pit crew or individual team chassis. Native preview footage cannot establish Unreal image quality or performance.

## Race weekend details

Monaco uses building outlines, heights, coastlines and pier locations from [OpenStreetMap](https://www.openstreetmap.org/copyright). The offline bake clips buildings around the track, pit road and grandstands. It keeps the space inside the tunnel clear. Around Casino Square and the Fairmont, hand-placed geometry fills gaps in the survey. [Mapzen elevations](https://github.com/tilezen/joerd/blob/master/docs/attribution.md) shape the surrounding hills. Berths fit the mapped quays, with procedural hulls and fittings. Boat positions, styles, landmark exteriors, the [Miami Yacht Club](https://f1miamigp.com/tickets/hospitality/msc-yacht-club/) and event structures are visual approximations. They do not establish the layout of a particular race day.

The two scenes share a generated spectator atlas, arranged in short staggered rows on the stands and balconies. It represents seated spectators, with no animation of individual people. The balcony texture is generated. Instanced trees use the venue data and the additional woodland pass described in the assessment. The 22 liveries use one detailed chassis. The Unreal renderer adds a ripple shader to the water and close-up camera, exhaust, linkage and diffuser details to the fleet.

The replay mixes a [recorded passing car](https://freesound.org/people/Geoff-Bremner-Audio/sounds/752118/) and [crowd recording](https://freesound.org/people/craigsmith/sounds/486218/) with the selected engine. Stereo reflections respond to the street circuit and its tunnel, with a softer high end onboard. These are designed effects. See [audio credits](../apple/Stint/Resources/Audio/Engine-LICENSE.txt) and [venue data credits](../apple/Stint/Resources/Venue-Attribution.txt).

## Rebuild the shared assets

The baked data is included. To regenerate it on macOS with Xcode and uv, run `bash unreal/Tools/bake-venue.sh` from the repository root. To rebuild the base track first, run `bun run --cwd telemetry bake:ue5 miami`. The tool caches checksummed downloads under `build/miami/sources`. The asset build checks stands, pit buildings, sign supports and highway piers against the entire lap and pit lane. The race recording stays in Stint's replay library.

The source models are [concrete barrier](https://polyhaven.com/a/concrete_road_barrier), [chain-link fence](https://polyhaven.com/a/modular_chainlink_fence), [street lamp](https://polyhaven.com/a/street_lamp_01), [island tree](https://polyhaven.com/a/island_tree_02) and [shrub](https://polyhaven.com/a/shrub_01). The materials use [clean asphalt](https://polyhaven.com/a/clean_asphalt), [asphalt track](https://polyhaven.com/a/asphalt_track), [precast concrete](https://polyhaven.com/a/precast_concrete_wall) and [afternoon sky](https://polyhaven.com/a/qwantani_afternoon_puresky) from [Poly Haven under CC0](https://polyhaven.com/license).

The fleet adapts [2026 Aston Martin AMR26 by Dave Love SketchFab](https://sketchfab.com/3d-models/2026-aston-martin-amr26-be9fbc27a1fd4e97ad4302f5aa5125d5) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). See the [model credits and modifications](../apple/Stint/Resources/Car/Car-LICENSE.txt). The ground uses [Miami-Dade County | GIS Groups](https://gisweb.miamidade.gov/arcgis/rest/services/MapCache/MDCImagery_WebMercator/MapServer) imagery for illustration. See the [track source notes](../apple/Stint/Resources/MiamiSurface-SOURCE.txt) for the centerline, timing, imagery and survey limitations.

### Monaco surroundings

Monaco is built by the same circuit builder as the other 22 venues: run `uv run unreal/Tools/circuit_builder/build_circuit.py monaco`. Its circuit-specific values (the Tunnel Louis II span, sea-level base, water datum, pit and barrier settings) live in `unreal/Tools/circuit_builder/circuits/monaco.json`, and its bespoke structures in `unreal/Tools/circuit_builder/venues/monaco.py`. Use `bash unreal/StintUE5/Scripts/build-stint-miami.sh` to reimport changed venues, cook both maps and check the Mac renderer. The old hand-tuned Monaco venue baker in `unreal/Tools` is retired: it exits with an error and no longer writes `unreal/Assets/monaco` (its `--legacy-write-to DIR` option bakes the old venue elsewhere, for comparison only). Relief tiles under `Relief` use the Terrarium format at zoom 12, with X and Y in each filename.

### Verify a venue

These checks run without Unreal and read `unreal/Assets/<cid>/`:

- `uv run unreal/Tools/circuit_builder/qa/qa_geometry.py <cid> --out build/track-audit/<cid>/qa.json` measures corridor intrusions, terrain holes, lap and centerline deviation, grid slots, pit side, barrier coverage, overhead clearances, tunnels, instance heights, water levels and banking. Add `--film STAGE_DIR` to check the film-shifted outputs of a `--scratch` bake.
- `uv run unreal/Tools/circuit_builder/qa/qa_render.py <cid> --out build/track-audit/<cid>/preview --at 1200 --at 2400` renders a top-down overview plus oblique and onboard previews with a software rasteriser.
- `uv run unreal/StintUE5/Scripts/trackshot.py <cid> --out DIR --s 1200 --s 2400:onboard` captures the staged game. It launches with `-StintCinema` (`-StintSpa` at Spa-Francorchamps) and the film road, like the Mac app; `--plain` restores the base venue. `--dry-run` prints the command line and shot plan without rendering.

### Check Monaco's casino and tunnel

Run `uv run unreal/Tools/circuit_builder/qa/test_monaco.py` after generating the venue and baking its film set. It checks that the walls meet the copper roof and extend below the eaves in both meshes. For a visual check, capture the approach to Massenet, the tunnel entrance, the seaward arches and the harbour exit.

```sh
uv run unreal/StintUE5/Scripts/trackshot.py monaco --out build/monaco-check \
  --s 697:onboard --s 1464:onboard --s 1740:onboard --s 1842:onboard
```

### Check a pit underpass

At Yas Marina, `pit.tunnels[].depth_m` sets the modeled floor depth below the adjacent racing surface. The tunnel roof supports the road edge above it. The approach and exit ramps use the pit path in `Pit.bin`.

Run `uv run unreal/Tools/circuit_builder/qa/qa_geometry.py yasmarina --strict` before packaging and repeat with `--film canonical` after baking the season set. The check requires 4.5 m between the driving surfaces and checks the first 4 m of the bore for obstructions. Run `uv run unreal/Tools/circuit_builder/qa/test_underpass.py` for the synthetic crossing and roof support tests.
