# Stint trackside rendering

## What the camera exposed

On the climb along Kemmel the pale strips were road aprons. Every permanent circuit used a painted asphalt finish almost the full width from the white line to the barrier. At Spa that width was 7.5 metres on both sides. The same material ran through forest, pit access and braking zones. The hills used a single low-resolution overhead image. The old vegetation pass sampled at most 420 land-cover cells across a venue before exclusions. Empty hills, a few straight-edged plant panels and poles drawn into fence textures made scale and distance difficult to judge.

A [photograph of the climb at Spa](https://www.speedweek.com/a/formel-1/belgien-gp-spa-f1-uebertragung-free-tv-rtl-servus-tv) shows how much of the horizon consists of tree crowns. The grandstand, grass, painted runoff, kerb and extra paved lane have different boundaries, shadows and reflectivity. The horizon changes as the driver approaches the crest. A single aerial photograph has no information about what a tree or building looks like from tyre height.

## Cities and replay quality

On Mac, **Settings → 3D replay → Photoreal lighting** takes effect when the next replay opens. This setting uses a 2560 × 1440 output at 100% internal resolution, with finer Lumen probes and full-resolution reflections. The helper requests hardware tracing when the GPU supports it. Other Macs keep software Lumen. Reflection hit lighting and hardware-traced short-range AO are reserved for offline Film/path captures after A/B measurement showed their interactive cost. Standard mode outputs 1600 × 900 and adapts internal resolution to frame time. iPad continues to use Stint 3D.

The building generator projects exterior and courtyard rings together, clips them to the lane boundaries and uses mapped building parts for setbacks, towers and open lower floors. Manual height overrides take priority. Where survey data exists, roof heights use only classified building returns within the footprint. The survey cache keeps these returns separate from elevated decks and unclassified points. Survey infill is enabled in Monaco only. It excludes the harbour, low quays, mapped lots and the race corridor. IGN data dates from 2021–2024, so check recent construction against current imagery before relying on a silhouette.

At Port Hercule the waterfront models replace five mapped shells. Their setbacks follow the local footprints and the roof break at the Yacht Club follows the laser returns. Balcony spacing, colours and piers are modeled approximations. The 2024 overhead survey shows pavement on the former chicane footprint and a diving platform beside the pool. Those two IDs are excluded from automatic extrusion in `circuits/monaco.json`.

The Nouvelle Chicane bypass runs below Beau Rivage. Its pavement and the ground beneath the apartment fronts use the lower street's grade in `venues/monaco.py`. The terrain fit keeps the upper road's embankment out of the bypass. Run `qa_geometry.py` on both the base and film set to check for steep jumps between vertices on paved escape lanes.

The live race sets use Nanite on grandstands and barriers. Building façades and roof caps keep the source geometry so their edges stay together. Asphalt, resurfaced sections, pit lanes, kerbs, runoff and road markings retain a single full-resolution mesh with 32-bit UVs. The film and Spa importers verify the rendered asphalt and pit triangle counts against the GLB and publish the current replacement layers in `<Stem>Layers.txt`. Nearby crowds use fixed Mass entities in three poses with instanced meshes. Distant rows use the photo strips. Run `uv run unreal/Tools/bake-spectators.py` after baking the season sets and Spa and before importing details. The full build script runs this step.

Wheel rotation moves the circumferential tyre texture, with a continuous transition between sharp and filtered sidewalls. Geometry still follows steering and suspension. A separate depth-aware shutter protects the car, wheels and cockpit and rejects background taps through them. Camera cuts, pause and Reduce Motion close the shutter. Check the effect with moving replay packets because a single held camera pose cannot show temporal distortion.

## Repeating a waterfront comparison

The local reference folder is `telemetry/reports/season-2026/data/monaco/photos`. For the 23 May 2022 images, the first example assumes a local time of 10:48 CEST, a 69° horizontal field of view and a camera near the left edge on approach to the chicane. The camera and lens are estimates. The second example uses lap distance from the timing line.

```sh
uv run unreal/StintUE5/Scripts/trackshot.py monaco --compare --path-trace 64 \
  --eye 382,7.4,-263 --target 333,11,-271 --fov 69 --no-cars \
  --sun-pitch=-49.7577 --sun-yaw=-157.8938 --out build/port-reference
uv run unreal/StintUE5/Scripts/trackshot.py monaco --photoreal \
  --s 2020:onboard --s 2040:chase --out build/quai-replay
uv run unreal/StintUE5/Scripts/benchmark_renderer.py monaco --photoreal \
  --resolution 2560x1440 --start-fraction .57 --duration 6 --out build/port-benchmark
uv run unreal/Tools/circuit_builder/qa/test_city.py
```

The comparison writes matching Lumen and path-traced stills, camera metadata, renderer logs and side-by-side images. Offline path captures include vegetation and spectator instances that interactive Lumen excludes from ray tracing, and chain-link materials use dithered opacity for path-traced stochastic coverage. Path tracing needs a compatible GPU and cooked shaders. An unconfirmed path tracing run fails the capture. Compare effective exposure and scene content as well as the matched capture metadata.

## How to judge a match

Use a known lap position, lens, camera height, weather and sun direction. First compare the crest, kerb and barrier silhouettes against a trackside reference. If those diverge, correct the survey alignment and road cross sections before grading the image. Then compare a stopped frame, one second at racing speed and the same second played back after a seek. Watch the movement of nearby fence posts against the tree line, the shadows under the tyres and the transition from fine grass to a continuous surface at speed. Shutter blur should follow that relative movement and leave the camera car readable.

| View inspected | Visible cue | What would improve the match further |
| --- | --- | --- |
| Spa, Kemmel Straight | Forest depth and the worn grass margin are visible. The banks remain smoothly rounded and the barriers are almost parallel to the road. | Fit a high-resolution elevation survey to the road, then trace the setbacks and service access points. |
| Spa, Eau Rouge and Raidillon | The exposed kerb and alternating painted zones make the climb legible. The repeated facade and stand sections remain visible behind it. | Match the actual building elevations, rows of seats and roof structure to race-week photographs. |
| Montréal, onboard | Mesh fences, posts and tree shadows pass at different rates. Individual crowns still appear flat from some angles. | Replace the nearest tree rows with scanned branches and compare the result during a slow pan. |
| Barcelona, chase | Long blocks repeat the same window and balcony design on both sides. | Identify the actual structures at each footprint and replace the generic facades with surveyed track buildings. |
| Las Vegas, chase | Light pools separate the asphalt from the verge. The backdrop is dark and spectators form a repeated band. | Match the building lights, stand illumination and spectator spacing from a night reference. |
| Spa, rear quarter | The main car stays sharp but repeated car shapes, flat wheel faces and the rear light stand out. | Use measured team-specific shapes and material references under matched lighting. Keep wheel motion and suspension connected to the replay. |

## What Stint now renders

* The two shoulders share the original banked road edges. Each carries a separate surface profile. Ground textures use metre-scale coordinates, broad variations in colour, worn margins, normals and different wet responses for grass, gravel and pavement. Near the camera, instanced tapered grass blades give the verge a silhouette. Their height falls away at staggered distances to hide the culling boundary.
* At Spa the [SPW Orthophotos 2024](https://geoportail.wallonie.be/catalogue/a12b5915-e56e-4827-8e4c-1f774934a2b1.html) supply the terrain colour and the basis for classifying both sides of the circuit. These are estimates. The green strip on Kemmel has a local correction for shadows. The red, yellow and black runoff bands at Raidillon follow an approximate outline traced from the survey. An aerial survey cannot establish the exact race-week layout.
* Where only broad satellite imagery is available, the generator uses curvature and pit distance to estimate verge types. The street and painted circuits listed in `PAVED` keep hard shoulders. The model still uses the existing widths and barrier positions.
* The woodland pass samples ESA WorldCover and the venue mosaic, excludes road and pit corridors and tests building and grandstand faces. Individual trunk positions, species, height and orientation are synthetic. Blender renders layers of real 3D tree assets offline. Unreal draws the layers at different depths near the track and uses simpler crossed meshes farther away. Smaller crowns fill in the lower storey at the woodland edge. This trades close-up branch geometry for lower replay cost.
* Spa has the densest forest. Its first rows keep the extra layers and cast shadows. The interior uses progressively fewer, wider crowns to keep the tree line intact while reducing the number of overlapping surfaces.
* The car bodies and rolling wheels have four levels of detail. Unreal chooses a mesh based on its projected size so the chase car remains detailed and distant cars in a pack cost less to draw. A zoomed camera can recover finer geometry.
* The terrain fit tests banked edges, verge bands, road cross sections and the pit lane against the original terrain triangles. It lowers offending vertices and preserves tunnel holes. The clearance test applies to sampled points. It does not guarantee that every triangle between samples is clear.
* All coordinates and vegetation transforms are baked before packaging. The game loads them once per circuit. The camera, driver selection, timing, recorded positions, audio clock and MapKit overlay retain the existing replay inputs.

## Rebuild and check

From the repository root with the season data and Unreal installed, run the normal `unreal/StintUE5/Scripts/build-stint-venues.sh` workflow. The ground steps use `uv` with per-script Python environments. Use `SKIP_GEOSPATIAL=1 STINT_DETAILS_ONLY=1` when the original venues, their matching `build/geospatial` mosaics and the Unreal venue imports already exist. Building needs the [Poly Haven](https://polyhaven.com/license) source downloads and SPW tiles on a cold cache. Playback is offline.

```sh
uv run unreal/StintUE5/Scripts/check-ground.py --staged
uv run unreal/StintUE5/Scripts/benchmark_renderer.py spafrancorchamps --start-fraction .208 --duration 10 --out build/kemmel
uv run unreal/StintUE5/Scripts/benchmark_renderer.py spafrancorchamps --start-fraction .208 --duration 10 --wetness .75 --out build/kemmel-wet
```

Inspect the packaged game on Metal. Confirm that the forest has transparent gaps, the verge has no repeating dark rows, and the right edge line remains visible at Eau Rouge. Check a city circuit for unintended turf and a night circuit for exposure. Compare repeated measurements under similar system load. The benchmark counts new frames observed at the renderer bridge. Neither that measurement nor an offline 60 fps export establishes the Mac display rate.

One offscreen test exited in the Unreal render graph's asynchronous cleanup task around the transition from a moving test to a fixed camera. Two identical reruns succeeded without a change. The packaged configuration keeps pass recording parallel, waits for those tasks and disables asynchronous graph destruction. This avoids the cleanup path in that crash report. Its underlying cause remains unconfirmed. Watch for additional exits during long sessions and repeated camera changes. The mesh builder also reported near-zero tangents on some car vertices, a possible source of small shading defects at close range.

The default run drives eight synthetic cars. To measure a recorded pack, use one circuit and a local file of consecutive 4 KiB `MiamiFrame.publish` packets captured at 60 Hz. The file below is the local 15-second Spa test with 21 cars. The tool consumes the file at its original speed, skipping late inputs to keep time, and recreates the shared surface IDs on each run. After timing, the screenshot checks use the same synthetic cameras as the default run.

```sh
uv run unreal/StintUE5/Scripts/benchmark_renderer.py spafrancorchamps \
  --replay-frames build/verge/reel/spafrancorchamps/poses.bin --out build/pack-benchmark
```

## Remaining realism limits

Ground detail alone cannot establish a photographic match. At Spa the height profile still comes from a coarse elevation model, barrier setbacks are generic and several buildings have placeholder facades. A more exact reconstruction requires ground-level references and measured cross sections for banking, drainage, access roads, braking boards, guardrails and race-week installations. Vegetation needs surveyed canopy heights and higher-detail nearby branches. The shared car shape, repeated crowd imagery, generated structures and approximate lighting remain visible at close range. See [asset sources](../apple/Stint/Resources/Venue-Attribution.txt).

