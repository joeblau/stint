# Stint · 2026 circuit realism audit

15 December 2026 · 23 installed circuits · [Interactive evidence](build/reframe-2026/index.html) · [Wheel and grid measurements](build/reframe-2026/audit.csv) · [Building review locations](build/reframe-2026/review-queue.csv)

## Three problems that look similar in a replay

1. **Ground contact.** Pause at Spielberg, ANT, 10.8 seconds into the QA clip. The asphalt hides most of the chassis. At Zandvoort, COL, 0.5 seconds in, the rear tyre disappears into the bank while the front lifts. Both survive a change in lighting quality.
2. **Surface intersection.** Pause above Monaco’s starting grid with the cars hidden. Portions of the same painted box are visible and other parts disappear. The mesh contains all three bars. A missing object would have no bars to sample.
3. **Scene reconstruction.** Change to an elevated Port Hercule camera. The yachts appear, yet the trackside quay is empty. An object that stays in the wrong place across cameras points to placement. One that vanishes only at a certain angle needs a visibility check.

**Start with ground contact.** The first two failures share a question. Which surface did Stint use to place the object, and which one did Unreal actually draw? A replay car and a grid bar should agree on the top of the same asphalt. Monaco also needs evidence about what belongs beside the road.

## Findings from the current build

### Cars

[Compare Standard and Photoreal](build/reframe-2026/Modes.jpg) · [Temporary height and pitch experiment](build/reframe-2026/Trial.jpg) · [All chase views](build/reframe-2026/chase.jpg)

- [MiamiReplay.swift](apple/Stint/Miami/MiamiReplay.swift#L1017) applies a lateral height correction. The [spline fit](apple/Stint/Miami/MiamiReplay.swift#L1109) adjusts the 3D trajectory and explicitly snaps pit cars back to the pit lane. On the main track it retains the fitted height.
- [StintMode.cpp](unreal/StintUE5/Source/StintUE5/StintMode.cpp#L781) takes one bank sample at the car pivot. It uses that frame for [all four hubs](unreal/StintUE5/Source/StintUE5/StintMode.cpp#L863). [SampleBank](unreal/StintUE5/Source/StintUE5/StintMode.cpp#L969) interpolates between road edges. The [asphalt builder](unreal/Tools/circuit_builder/environment.py#L1283) adds up to 25 mm of crown and another 12 mm on resurfaced sections. The replay and mesh can diverge before suspension motion even enters the picture.
- **Spielberg** shows a larger error. At station 700.33 the host pivot is at 61.215 m. The interpolated road reference is 61.476 m with zero bank. This 262 mm shortfall already exists in the incoming pose. Test the spline and the underlying station assignment separately. A temporary 218 mm lift and 2.37° pitch adjustment exposed more of the body, but the car remained partly buried.
- **Zandvoort** shows why lifting every car would fail. The front-left and front-right tread estimates sit 94 and 104 mm above the surface. The rear-left and rear-right estimates sit 227 and 153 mm below it. The test corrected height and pitch in a single temporary replay frame. It visibly reduced rear penetration.
- **Spa** is a control case. Using its dedicated `-StintSpa` survey, the front wheel visibly floats where the mesh calculation predicts penetration. The wrong `-StintCinema` test gave a misleading result and was replaced. Compare the cooked road, actual wheel transforms and depth at this frame before choosing a correction. The source mesh calculation alone cannot certify contact.

The film QA reports already show zero static corridor intrusions for all 23. That test can pass while a moving car still intersects the track. These experiments used temporary replay packets and left the app and its assets unchanged.

### Starts

[Elevated](build/reframe-2026/high.jpg) · [Onboard](build/reframe-2026/onboard.jpg) · [Aerial](build/reframe-2026/aerial.jpg)

I interpreted “missing start parts” as missing or partial grid paint, timing and start stripes, gantry and lights. A missing first segment of race playback needs a separate timing test.

- All 23 film sets contain 22 slots, a gantry mesh and a start-light mesh. In **246 of 506 slots across 18 venues**, at least one bar had more than 25% of its sampled top over 1 mm below the asphalt. [Monaco](build/reframe-2026/starts/monaco/monaco_s003277_high.jpg) shows the broken shapes. [The builder](unreal/Tools/circuit_builder/environment.py#L1357) places discrete boxes, so the asphalt can cross their top faces. Check the final film geometry after elevation changes.
- **12 circuits** separate the painted start from timing station zero. The shared settings identify Baku, Lusail, Silverstone, Spielberg, Suzuka and Zandvoort. The final meshes reveal six more through custom builders — Austin, Las Vegas, Mexico City, Miami, Shanghai and Yas Marina. For example, Austin’s paint is about 296 m beyond zero. At Suzuka the configured gantry is another 20.91 m beyond the paint. Check each item independently.
- [StintLook.cpp](unreal/StintUE5/Source/StintUE5/StintLook.cpp#L525) assigns the gantry lamps the same dynamic material as the car warning lights. [StintMode.cpp](unreal/StintUE5/Source/StintUE5/StintMode.cpp#L763) modulates it with wetness and replay time. This is a separate state problem. A full start sequence was outside the static camera test.

### Monaco and the other cities

[Port Hercule views](build/reframe-2026/Port.jpg) · [Boat positions](build/reframe-2026/boats.csv) · [Building layers by circuit](build/reframe-2026/buildings.csv)

- **Port Hercule has 43 source yacht positions.** The closest deck centre is 73.5 m from the nearest sampled road centre in plan view. The median is 171.6 m. Berth clearances require a separate measurement from the quay. [The generator](unreal/Tools/circuit_builder/venues/monaco.py#L1050) uses fixed candidates and scattered fill. The [detail pass](unreal/Tools/bake-cinema.py#L234) reconstructs boats from the decks. The released renderer shows them in open water. Compare the race-side berths with [YACHT’s 5 June 2026 Port Hercule coverage](https://www.yacht.de/en/yachts/superyachts/harbour-scene-in-a-class-of-its-own-the-most-spectacular-superyachts-at-the-monaco-formula-1-grand-prix/). Model mooring positions, headings, vessel sizes, gangways, pontoons and open navigation lanes from dated evidence.
- [Monaco’s provenance](unreal/Assets/monaco/monaco-provenance.json) records 1,577 generated buildings, including 278 survey additions. Its aerial mosaic dates to 2024. The only weak match among 213 nearby mapped footprints in this screen is OSM way `w432751363`. [Monaco’s own file](unreal/Tools/circuit_builder/circuits/monaco.json) identifies that site at Nouvelle Chicane as paved. Preserve the exclusion pending newer evidence. Six generic roof regions extend beyond mapped footprints. Check each against independent imagery and survey returns before deleting any. A correct footprint can still have the wrong height, façade, setback or roofline.
- Across 23 venues, **3,214 mapped footprints** met the screen. Of 372 weak matches, 158 are explicit exclusions. The other 214 are review candidates. The same map helped build these venues, so this comparison cannot detect everything the map itself omitted. Independent race-week views are essential.

## Circuit register

Wheel columns show estimated signed depth in millimetres, positive below asphalt. P95 is the 95th percentile. The example is the maximum for each sampled clip. FL, FR, RL and RR identify the front or rear and left or right tyre. Start is metres along the road from timing zero. Grid counts affected slots out of 22. Mapped counts nearby building polygons. Excluded counts weak matches the venue intentionally skips. Check counts other weak matches. Outside counts roof regions beyond mapped outlines.

| Circuit | P95 | Max | Driver, tyre and clip time | Start | Grid | Mapped | Excluded | Check | Outside |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|
| Austin | 56.3 | 132.3 | STR FR · 4.1 s | 296.0 | 22 | 110 | 4 | 8 | 0 |
| Baku | 47.6 | 62.1 | LAW RR · 28.1 s | 111.4 | 18 | 557 | 0 | 2 | 0 |
| Barcelona | 45.1 | 65.7 | HAD FL · 27.3 s | 0.0 | 5 | 99 | 1 | 18 | 0 |
| Budapest | 46.8 | 137.8 | HAM FR · 17.8 s | 0.0 | 5 | 50 | 14 | 3 | 0 |
| Interlagos | 56.5 | 95.8 | VER RR · 2.8 s | 0.0 | 20 | 448 | 25 | 3 | 0 |
| Las Vegas | 30.1 | 46.6 | HAM RR · 25.1 s | 91.9 | 13 | 197 | 2 | 0 | 0 |
| Lusail | 41.2 | 47.9 | LEC RR · 0.4 s | 271.4 | 0 | 98 | 1 | 1 | 0 |
| Madrid | 63.0 | 98.0 | ALB RR · 26.6 s | 0.0 | 8 | 72 | 0 | 0 | 0 |
| Melbourne | 42.0 | 50.7 | GAS RL · 27.3 s | 0.0 | 0 | 112 | 0 | 0 | 0 |
| Mexico City | 56.8 | 66.1 | NOR RL · 19.8 s | 134.1 | 22 | 191 | 2 | 15 | 0 |
| Miami | 42.2 | 136.7 | PIA RR · 27.4 s | 136.9 | 22 | 97 | 0 | 2 | 0 |
| Monaco | 45.0 | 96.2 | PIA RL · 1.8 s | 0.0 | 22 | 213 | 1 | 0 | 6 |
| Montréal | 45.0 | 49.9 | STR FR · 1.6 s | 0.0 | 0 | 22 | 2 | 0 | 0 |
| Monza | 44.4 | 73.0 | ALO RL · 4.9 s | 0.0 | 8 | 135 | 5 | 39 | 0 |
| Sepang | 45.2 | 89.1 | VER FR · 5.3 s | 0.0 | 5 | 73 | 2 | 2 | 0 |
| Shanghai | 34.1 | 49.1 | BOT RL · 28.6 s | 172.5 | 0 | 102 | 7 | 14 | 0 |
| Silverstone | 43.2 | 53.2 | LEC RL · 8.4 s | 150.6 | 9 | 141 | 0 | 29 | 0 |
| Singapore | 40.4 | 50.6 | HAM RR · 3.3 s | 0.0 | 0 | 129 | 1 | 3 | 0 |
| Spa-Francorchamps | 46.3 | 126.9 | STR FL · 0.5 s | 0.0 | 22 | 49 | 0 | 42 | 0 |
| Spielberg | 45.1 | 325.0 | ANT FR · 10.8 s | 120.1 | 6 | 29 | 0 | 9 | 0 |
| Suzuka | 56.8 | 77.0 | NOR FR · 20.1 s | 263.4 | 22 | 112 | 0 | 19 | 0 |
| Yas Marina | 44.5 | 72.0 | VER RL · 23.0 s | 110.0 | 9 | 69 | 0 | 4 | 0 |
| Zandvoort | 55.9 | 226.6 | COL RL · 0.5 s | 55.2 | 8 | 109 | 91 | 1 | 0 |

### Scope and reproducibility

- The [current Swift exporter](unreal/StintUE5/Scripts/Film/Season/CheckPlans.swift) supplied a 30-second sample per venue. Recompiling it against current Swift sources reproduced all 23 packet files byte for byte. The [probe](build/reframe-2026/measure.py) sampled at 10 Hz, retained 81,457 of 84,600 poses and compared 325,828 nominal tread points to the film asphalt. It used the [359 mm tyre radius](unreal/Tools/miami_wheels.py#L152), nearest 3D station, interpolated edges and the four hub offsets. It excluded pivots outside the road, discrepancies of at least 0.5 m at the reference height and incomplete or extreme four-wheel samples. These filters leave pits, off-road events and severe outliers for separate testing.
- The probe samples both top triangles of every paint bar on a 32 × 32 lattice per triangle. The thresholds are diagnostic choices. They measure mesh overlap. Pixel visibility depends on the camera. The [release camera checks](build/reframe-2026/proof.py) use 1600 × 900 captures. Some side views land behind a fence. Check the opposite side and chase view as well.
- The [building comparison](build/reframe-2026/roofs.py) considers above-ground polygons of at least 50 m² with a representative point within 150 m of the road centreline. A weak match has less than 25% overlap with selected permanent geometry after a 1 m tolerance. The reverse test flags contiguous generic roof regions of at least 50 m² beyond buffered map coverage. [Configured exclusions](build/reframe-2026/label.py) are identified separately. Custom structures, temporal changes and source errors can all explain differences.
- The camera sweep and local geometry screen cover the full installed roster. Full race playback, independent photo matching around every lap and an inventory of every visible structure remain open. No circuit is certified photorealistic by this pass.

## Eleven terms that change the work, ranked

| Priority and term | Plain meaning | What you noticed | What to ask the agent to do |
|---|---|---|---|
| 1 · [Road surface grid · ASAM OpenCRG](https://www.asam.net/standards/detail/opencrg/) | A grid records the road height both along and across the lap. | Cars and painted boxes disappear into the floor. | Sample the final asphalt including crown, resurfacing and local changes of slope. Make paint and contact use the same surface. |
| 2 · [Suspension sweep · Unreal Chaos Vehicles](https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/class/SweepShape?application_version=5.7) | A ray, sphere or wheel shape finds how far each wheel is from its supporting surface. | Only part of a car sinks. | Compare all four supports, then fit height, pitch and roll with bounded travel per wheel. Keep replay timing deterministic. |
| 3 · [Map matching · OSRM](https://project-osrm.org/docs/v26.6.1/http) | Map matching assigns a sequence of measured positions to the most plausible road segment. | It happens only in certain locations. | Log the road segment before and after smoothing, especially at pit merges, tight bends, crossovers and seeks. |
| 4 · [Road reference line coordinates · ASAM OpenDRIVE](https://publications.pages.asam.net/standards/ASAM_OpenDRIVE/ASAM_OpenDRIVE_Specification/1.8.0/specification/08_coordinate_systems/08_03_reference_line_coordinate_system.html) | A road feature has a distance along the route, a sideways offset and a height. | A start appears to be missing. | Export final positions for timing, start, pole, grid and gantry after all custom builders run. |
| 5 · [Errors of omission and commission · ArcGIS Pro](https://pro.arcgis.com/en/pro-app/3.6/tool-reference/spatial-analyst/compute-confusion-matrix.htm) | Omission means a real feature is missing and commission means a feature was added where it does not belong. | Some buildings are missing and others look invented. | Keep two lists with independent dated evidence and a reason for every addition, removal or approved exception. |
| 6 · [Georeferencing · ArcGIS Pro](https://pro.arcgis.com/en/pro-app/3.3/help/data/imagery/overview-of-georeferencing.htm) | Georeferencing aligns an image to known locations using fixed points. | The harbour layout feels wrong. | Register race-week aerials to stable quay corners and building corners, then measure berth positions. |
| 7 · [Reprojection error · OpenCV](https://docs.opencv.org/4.x/d5/d1f/calib3d_solvePnP.html) | This is the pixel distance between a real landmark in a photo and the projected 3D point. | Monaco still looks wrong from the driver’s seat. | Match the camera and lens first, then check the skyline, quay edge and roof corners against held-out points. |
| 8 · [Building parts · Overture](https://docs.overturemaps.org/schema/v1.18.0/reference/buildings/building_part/) | Different parts of a building can have their own outline, base and height. | An apartment block on the right lot has the wrong silhouette. | Restore stepped towers, podiums, setbacks and open lower floors on verified footprints. |
| 9 · [Occlusion culling · Unreal Engine](https://dev.epicgames.com/documentation/unreal-engine/visibility-and-occlusion-culling-reference-in-unreal-engine) | The renderer skips objects it judges to be hidden by other geometry. | A yacht appears overhead and disappears on approach. | Compare the same boat from three heights and inspect visibility, bounds and detail swaps before adding copies. |
| 10 · [Z-fighting · Godot](https://docs.godotengine.org/en/stable/tutorials/3d/3d_rendering_limitations.html) | Two surfaces too close for the depth buffer to distinguish can flicker as the view moves. | Fragments of paint shimmer or disappear. | Separate stable burial from moving flicker by sampling signed height and stepping the camera. Repair intersecting geometry first. |
| 11 · [Screenshot comparison · Unreal Engine](https://dev.epicgames.com/documentation/unreal-engine/screenshot-comparison-tool-in-unreal-engine?lang=en-US) | The same controlled view is captured twice to reveal visual changes. | A better-looking build still loses track details. | Save accepted reference cameras and repeat them after every bake in both render modes. |

## What nearby fields contribute

| Field | What transfers | Where it stops | Terms to use |
|---|---|---|---|
| Vehicle simulation | Probe each tyre on the actual road and retain the sign of the gap. | Stint replays recorded action. A free-running physics solver can change the racing line or finishing order. | Road surface grid, suspension sweep, map matching |
| Surveying and map quality | Register independent imagery and count both missing structures and unsupported additions. | A roof scan can include a temporary tent or boat. The date and race configuration matter. | Georeferencing, omission, commission, building parts |
| Film camera matching | Match lens and camera position to fixed landmarks before judging scenery. | One convincing broadcast angle can hide gaps from the cockpit or a reverse view. | Reprojection error, occlusion culling, screenshot comparison |

## What else deserves a test

- **The replay clock.** Check grid formation, the first valid pose, lights out, the first timing crossing and the first corner. Determine whether the source replay includes the opening seconds. Keep those checks separate from missing mesh reports.
- **The date of the scene.** Use the most recent verified event layout for the season depicted. Keep permanent buildings, temporary stands and moored vessels in distinct layers. Record capture dates and uncertainty, including venues without a matching event.
- **Motion and repeatability.** Recheck the same pose after pausing, seeking backward, switching drivers and changing playback speed. Inspect the floor, front wing and tyre silhouettes through a sequence. Preserve offline operation, replay timing and frame performance.

## Ready-to-use implementation prompt

> Audit and repair all 23 3D circuits shipped with Stint. Start with the evidence in this file. Keep a per-circuit record of reproduced failures, changes, before-and-after captures and unresolved items. Use the release helper and the same road survey that the app selects, including the dedicated Spa path.
>
> **First, fix ground contact.** Reproduce Spielberg ANT at 10.8 s, Zandvoort COL at 0.5 s and Spa STR at 0.5 s on the QA clip clocks. Log source position, fitted position, road station, wheel transforms, chassis floor and the final visible asphalt at each contact. Establish why the cooked render and source mesh disagree at Spa and Spielberg. Compare road detail levels and any overlapping road layers. Use one authoritative road surface for grounding and paint. Fit height, pitch and roll to four wheel supports with bounded suspension travel. Preserve the recorded line, speed, timing, overtakes and camera stability. Avoid global height offsets.
>
> **Then restore every start.** Publish the final road-relative coordinates after venue overrides. Check grid count, stagger and pole side against the relevant event, plus start and timing stripes, gantry, lamps, pit wall, pit exit and first corner. Make every painted bar follow local grade, banking, crown and resurfacing. Give the start lights their own replay state. Test the opening seconds separately. Report missing source coverage explicitly.
>
> **Use Monaco as the first city review.** Georeference dated race-week imagery. Match views at Sainte Dévote, Casino Square, the hairpin, the tunnel exit, Nouvelle Chicane, Tabac, the swimming pool and Rascasse. Check each side of the street for omissions and unsupported additions. Preserve verified openings, tunnels and the paved chicane. Check the six roof discrepancies. Rebuild Port Hercule around surveyed moorings, quay edges, pontoons, vessel dimensions, realistic headings and open channels. Verify boats from onboard, trackside and high cameras with the detail layer active.
>
> **Repeat the same review around every lap.** Use independent dated references for each venue. Match cameras at the start, pit lane, every corner, major elevation changes and distinctive landmarks. Correct geometry and sightlines before grading materials, reflections, lighting, crowds and vegetation. Check daytime, night and wet scenes where applicable. Preserve the existing offline delivery model.
>
> **Demonstrate the result.** Test all cars across available laps and pit transitions, including replay seeks. Report signed wheel and floor gaps, the location and duration of outliers, grid coverage, lighting state and all unresolved building discrepancies. Explain intentional kerb contact and wheel lift. Require continuous grid paint and no unexplained visible clipping or hovering in matched Standard and Photoreal sequences. Compare frame times against the same baseline. Return one evidence row per circuit and mark any view without a dated independent reference as unverified.
