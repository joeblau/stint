# Stint circuit repairs

15 December 2026 · [Original audit](track-realism-audit.md) · [Compare matching cameras](build/fix-audit/visual/index.html) · [15-second replay comparison](build/fix-audit/motion/comparison.mp4) · [Portable review](build/fix-audit/visual/Stint-review.zip)

The circuit links open the before and after viewer. The notes link to the independent maps, images and event documents used in each region. Every camera without a dated, independently aligned reference remains **unverified for real-world appearance**. The paired app images show changes between builds.

## What changed on screen

The three original contact failures cleared in the packaged Standard and Photoreal sequences. The table uses the original QA clip clocks. At each instant all four tyres touched within the 0.001 mm log resolution. The floor column measures the smallest chassis gap at that instant.

| Case | Clip time | Previously visible | Floor clearance |
|---|---:|---|---:|
| [Spielberg · ANT](build/fix-audit/visual/index.html#spielberg/car-side) | 10.8 s | Car sank into the road | 10.76 mm |
| [Zandvoort · COL](build/fix-audit/visual/index.html#zandvoort/car-side) | 0.5 s | Rear tyre disappeared into the banking | 24.52 mm |
| [Spa · STR](build/fix-audit/visual/index.html#spafrancorchamps/car-side) | 0.5 s | Front tyre hovered | 19.92 mm |

All 234 [packaged pose comparisons](build/fix-audit/dynamics/results/clip/runtime.csv) agreed with the offline solver within tolerance. The [motion check](build/fix-audit/motion/README.md) also measured 720 wheels across 180 poses. It isolates ANT where passing traffic blocked the side camera. The capture holds each frame for inspection, so it cannot establish the quality of motion blur at live speed.

In Monaco, compare the [Casino frontage](build/fix-audit/visual/index.html#monaco/casino-front), [Sainte Dévote viaduct](build/fix-audit/visual/index.html#monaco/devote-arch), [harbour](build/fix-audit/visual/index.html#monaco/port-0), [trackside view](build/fix-audit/visual/index.html#monaco/mon-2510), [quay](build/fix-audit/visual/index.html#monaco/quay-high) and [hairpin](build/fix-audit/visual/index.html#monaco/mon-1230). The [berth plan](build/fix-audit/boats/Port.svg) reserves the access lane and keeps all measured deck footprints inside mapped water. The [Casino comparison](build/fix-audit/monaco/frontage.html) shows the entrance from the gardens and compares it with a dated photograph. The towers, clock and canopy are visible again. The ornament and garden planting are approximate. The [eight street views](build/fix-audit/monaco/sightlines.html) document the landmark and footprint work. Repeated yacht designs, façades and seating are still visible at close range. Building heights and temporary installations without survey coverage remain estimates.

The [Baku wall comparison](build/fix-audit/remaining/baku-pairs.jpg) shows the missing street fronts restored. Regrading pit surfaces put two old inspection cameras under the road at Baku and Yas Marina. The revised matched views use the corrected eye height. The [camera check](build/fix-audit/visual/camera-clearance.csv) records the clearance for each planned view.

## Measured results

- The revised grids have **0 affected slots out of 506**, down from 246. All 3,201,024 paint samples passed. The smallest gap between pole paint and the start stripe is 1.02 m. [Paint and offset measurements](build/fix-audit/grid/film.csv) · [FIA grids and references](build/fix-audit/pacific/pole-sides.md) · [Static sightlines](build/fix-audit/pacific/sightlines.csv)
- The session sweep sampled 16,465,532 car poses at 6 Hz, covering 492 driver entries and 700 recorded stops. Of 65,574,637 supported wheel probes, 0 fell more than 10 mm below their surface and 3,410 were more than 10 mm above it. The deepest measured penetration was 0.483 mm. The lowest measured floor clearance was 2.00 mm. 287,491 individual probes fell outside the measured surfaces, including 13,280 poses with no supported wheel. These are excluded from the clearance figures. [Session measurements](build/fix-audit/dynamics/results/session/summary.csv) · [Method and exclusions](unreal/StintUE5/Scripts/ContactQA/README.md)
- The fixed 60 Hz comparison clips measured 2,026,064 supported wheel probes. 0 were below by over 10 mm. Repeated seeks in the session sweep yielded 0 mismatches. [Clips](build/fix-audit/dynamics/results/clip/summary.csv) · [Original control poses](build/fix-audit/dynamics/results/clip/controls.csv)
- Austin, Mexico City and Zandvoort have sufficient pre-release data to show red lamps. Other openings leave the signal dark. No countdown was fabricated. [Replay coverage and the Sepang overlap](build/fix-audit/lights/replay-start-audit.md)
- Monaco now has 157 modelled vessels, with 33 within 50 m of the circuit. Visitor berths are representative. [Mooring checks and event plan](build/fix-audit/boats/review.md) · [Building and street checks](build/fix-audit/monaco/review.md)

### Overlapping surfaces

One defect survived the first paint check. Monaco’s pit paving rose 11.19 mm above one rail of the first grid box. The [initial render](build/fix-audit/grid/monaco-pit-overlap.jpg) shows an angled cutoff. Comparing each bar with the main asphalt alone missed this. The revised test checks the pit lane and nearby geometry too. The [grid review](build/fix-audit/grid/review.md) records 1,183 of 2,048 samples covered on that rail initially and zero after the repair. The [new release image](build/fix-audit/visual/after/monaco/standard-start-high.jpg) shows the complete box and a continuous white edge line.

The bake now intersects pit and main-road triangles and lowers the overlapping parts of the pit surface. [Layer comparisons](build/fix-audit/rail/layer-delta.json) show which geometry changed at Austin, Miami, Monaco and Zandvoort. All four retained the original driving lines and surveyed heights. The solver adjusted 374 of 2,456,463 sampled poses to follow the corrected surface. The largest vertical adjustment was 49.52 mm in Monaco. The [four-circuit rerun](build/fix-audit/dynamics/paint/README.md) found unchanged clearance counts, extrema and seek results.

### Starts and visibility

The [controlled lamp check](build/fix-audit/visual/final-lenses.csv) compares the centre of every lens against the dark housing and the same lens after release. It covers 260 lenses, with 40 at Spa and ten at each other circuit. Replay cues come from measured release times. Shanghai starts at 6.249 s, Spielberg opens with moving cars, and only three drivers have speed data within the first second of Monaco’s opening-lap archive. At Sepang, the recording puts some stopped cars in the same spot. The player preserves those positions. [Opening coverage by circuit](build/fix-audit/lights/coverage.csv)

The [startup checks](build/fix-audit/visual/render-checks.csv) cover the first published frame. The player waits for the road mesh and shader preparation before advancing the clock. It can take several seconds to show that first frame. Checks at all 23 circuits include daylight, rain and night. The night scenes at daytime venues are lighting tests.

### Visual coverage

The [viewer](build/fix-audit/visual/index.html) includes 940 Standard pairs and 18 Photoreal repeats. These include 504 bend views selected from road curvature. The [view register](build/fix-audit/visual/review.md) describes which views were recaptured after each change. A matched image pair establishes what changed in the app. It cannot independently verify the venue or establish that every officially numbered corner has a matching lens.

All 958 pairs decoded. The [image checks](build/fix-audit/visual/verified-monaco.log) flagged eight low-detail views. A barrier blocks the lead camera in Monaco. The [chase camera](build/fix-audit/visual/index.html#monaco/car-chase) shows the car and the quay. Other flags cover Sepang bends 20 and 21, Shanghai pit 0, Silverstone bends 2 and 20 and Silverstone pits 0 and 2. For adjacent views see [Sepang](build/fix-audit/visual/index.html#sepang/bend-19), [Shanghai](build/fix-audit/visual/index.html#shanghai/pit-1) and Silverstone’s [pit lane](build/fix-audit/visual/index.html#silverstone/pit-1), [bend 3](build/fix-audit/visual/index.html#silverstone/bend-03) and [bend 21](build/fix-audit/visual/index.html#silverstone/bend-21).

The building shader now lights windows by room. The previous calculation turned smooth variations in the texture into bright wavy bands. See the [night comparison](build/fix-audit/visual/Material.jpg), [Las Vegas pit lane](build/fix-audit/visual/index.html#lasvegas/pit-1), [Singapore pit entry](build/fix-audit/visual/index.html#singapore/pit-0) and [Spa lighting test](build/fix-audit/visual/index.html#spafrancorchamps/env-night). Individual rooms are representative. The Las Vegas Sphere still has uniform lighting and the Singapore hotel silhouette is simplified.

## Reading the measurements

Of the 3,410 raised tyre samples, 3,327 were near kerbs. A high kerb can support the floor or one side of the car when a wheel reaches the limit of its travel. All four tyres rose more than 10 mm at once in 23 sampled poses. None of those poses had all four more than 50 mm clear of the road. The remaining cases include incomplete surface coverage. [Lift classifications](build/fix-audit/dynamics/results/session/lifts.csv) · [Unsupported intervals](build/fix-audit/dynamics/results/session/longest-unsupported.csv)

The motion checks caught 95 abrupt changes of deck height, including the Suzuka crossover, the Spa pit approach and the Yas Marina tunnel. The final 6 Hz check detected zero such steps. It separately recorded 968 horizontal cuts in the replay positions. A source discontinuity can still cause a visible jump. [Transition measurements](build/fix-audit/dynamics/results/session/transitions.csv) · [Driver and timestamps](build/fix-audit/dynamics/results/session/transition-events.csv)

The 60 Hz full-session follow-up found no single-frame pit labels in Zandvoort. In Budapest, nine remain. Six go directly from main track to pit and back. The other three border gaps in the recording. [Full-session follow-up](build/fix-audit/dynamics/README.md#pit-lanes-and-crossings)

The Unreal import preserved every asphalt and pit-lane triangle. It discarded 32 small faces across other layers, including one of the 833 paint triangles in Madrid. There is a source triangle with a 0.031 mm edge there. The paint coverage test measures exported meshes. Use the matching app views to assess the visible result. [Import counts](build/fix-audit/logs/film-triangles.csv) · [Smallest faces in affected meshes](build/fix-audit/logs/lod-comparison.csv)

## Evidence by circuit

Grid counts are affected slots before and after. The wheel column gives the minimum and maximum signed gap in millimetres over supported session samples. Positive gaps include wheel lift over crests and kerbs. Negative gaps indicate penetration. Each range links to a file listing the driver, position and duration of large gaps. Source cuts can still appear in corrupted telemetry, including Budapest and Baku. [Control samples and limitations](build/fix-audit/dynamics/README.md) The source notes identify remaining approximations.

| Circuit | Grid | Pole | Wheel range (mm) | Cars at opening | Work and sources |
|---|---:|---|---:|---:|---|
| [Albert Park](build/fix-audit/visual/index.html#melbourne) | 0 → 0 | left | [-0.219 to 43.422](build/fix-audit/dynamics/results/session/melbourne-events.csv) | 20 | Opened the Jones seating roof and aligned start and timing. [Notes](build/fix-audit/pacific/README.md) |
| [Shanghai](build/fix-audit/visual/index.html#shanghai) | 0 → 0 | left | [-0.002 to 26.259](build/fix-audit/dynamics/results/session/shanghai-events.csv) | 1 | Separated the two stripes and removed a duplicate pit tower. First available replay time is 6.249 s. [Notes](build/fix-audit/pacific/README.md) |
| [Suzuka](build/fix-audit/visual/index.html#suzuka) | 22 → 0 | left | [-0.122 to 171.759](build/fix-audit/dynamics/results/session/suzuka-events.csv) | 22 | Matched both decks at the crossover and kept the overhead truss separate from the start. [Notes](build/fix-audit/pacific/README.md) |
| [Miami](build/fix-audit/visual/index.html#miami) | 22 → 0 | left | [-0.105 to 16.663](build/fix-audit/dynamics/results/session/miami-events.csv) | 22 | Added the five-deck marina and corrected the inside edge of the chicane. Marina position is approximate. [Notes](build/fix-audit/americas/review.md) |
| [Montréal](build/fix-audit/visual/index.html#montreal) | 0 → 0 | left | [-0.001 to 0.003](build/fix-audit/dynamics/results/session/montreal-events.csv) | 21 | Aligned the coincident stripes and kept the surveyed island and pit buildings clear. [Notes](build/fix-audit/americas/review.md) |
| [Monaco](build/fix-audit/visual/index.html#monaco) | 22 → 0 | right | [-0.001 to 12.183](build/fix-audit/dynamics/results/session/monaco-events.csv) | 3 | Rebuilt Port Hercule, Casino Square, the hairpin and the Larvotto viaduct. Only three traces are available at the opening. [Notes](build/fix-audit/monaco/review.md) |
| [Barcelona](build/fix-audit/visual/index.html#barcelona) | 5 → 0 | left | [-0.003 to 15.798](build/fix-audit/dynamics/results/session/barcelona-events.csv) | 22 | Corrected the timing line behind the grid and opened the uncovered stands. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Spielberg](build/fix-audit/visual/index.html#spielberg) | 6 → 0 | left | [-0.459 to 18.495](build/fix-audit/dynamics/results/session/spielberg-events.csv) | 22 | Regraded the tight inside kerb at Turn 3. The recording begins in motion. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Silverstone](build/fix-audit/visual/index.html#silverstone) | 9 → 0 | left | [-0.140 to 11.957](build/fix-audit/dynamics/results/session/silverstone-events.csv) | 22 | Opened 14 stands, moved the pole row clear of the stripe and corrected timing. Abbey cover is approximate. [Notes](build/fix-audit/europe/findings.md) |
| [Spa-Francorchamps](build/fix-audit/visual/index.html#spafrancorchamps) | 22 → 0 | right | [-0.415 to 105.297](build/fix-audit/dynamics/results/session/spafrancorchamps-events.csv) | 21 | Retained 25 surveyed buildings and culled 134 conflicting trees. Six building heights are estimates. [Notes](build/fix-audit/europe/findings.md) |
| [Hungaroring](build/fix-audit/visual/index.html#budapest) | 5 → 0 | left | [-0.007 to 87.728](build/fix-audit/dynamics/results/session/budapest-events.csv) | 22 | Moved the start and signal 40 m ahead of timing and cleared the first row. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Zandvoort](build/fix-audit/visual/index.html#zandvoort) | 8 → 0 | left | [-0.461 to 47.016](build/fix-audit/dynamics/results/session/zandvoort-events.csv) | 20 | Kept the main stand roof, opened the others and aligned the banked pit exit. [Notes](build/fix-audit/europe/findings.md) |
| [Monza](build/fix-audit/visual/index.html#monza) | 8 → 0 | left | [0.000 to 15.024](build/fix-audit/dynamics/results/session/monza-events.csv) | 22 | Corrected stand covers while preserving all 43 seating modules. [Notes](build/fix-audit/europe/findings.md) |
| [Madrid](build/fix-audit/visual/index.html#madrid) | 8 → 0 | right | [-0.060 to 168.215](build/fix-audit/dynamics/results/session/madrid-events.csv) | 22 | Moved timing 199 m behind the start and aligned the pit merge. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Baku](build/fix-audit/visual/index.html#baku) | 18 → 0 | right | [-0.482 to 24.962](build/fix-audit/dynamics/results/session/baku-events.csv) | 22 | Restored the main and Turn 3 stands, full wall detail and the pit merge. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Sepang](build/fix-audit/visual/index.html#sepang) | 5 → 0 | right | [-0.005 to 42.216](build/fix-audit/dynamics/results/session/sepang-events.csv) | 21 | Moved the grid and gantry to 9 m. The source still places several stopped cars together in the pits. [Notes](build/fix-audit/pacific/README.md) |
| [Singapore](build/fix-audit/visual/index.html#singapore) | 0 → 0 | right | [-0.300 to 14.315](build/fix-audit/dynamics/results/session/singapore-events.csv) | 22 | Moved grid and gantry to the mapped start and removed a redundant pit tower. [Notes](build/fix-audit/pacific/README.md) |
| [Austin](build/fix-audit/visual/index.html#austin) | 22 → 0 | right | [-0.473 to 101.551](build/fix-audit/dynamics/results/session/austin-events.csv) | 22 | Corrected the compressed inside edge at Turn 1 and the pit join. The 140 mm kerb can lift a wheel. [Notes](build/fix-audit/americas/review.md) |
| [Mexico City](build/fix-audit/visual/index.html#mexicocity) | 22 → 0 | left | [0.000 to 0.000](build/fix-audit/dynamics/results/session/mexicocity-events.csv) | 22 | Preserved the open stadium and adjusted the pit join and overhead truss. [Notes](build/fix-audit/americas/review.md) |
| [Interlagos](build/fix-audit/visual/index.html#interlagos) | 20 → 0 | right | [-0.290 to 19.017](build/fix-audit/dynamics/results/session/interlagos-events.csv) | 21 | Restored the stripe 60 m upstream of the start and corrected the pit transfer. [Notes](build/fix-audit/americas/review.md) |
| [Las Vegas](build/fix-audit/visual/index.html#lasvegas) | 13 → 0 | right | [0.000 to 0.000](build/fix-audit/dynamics/results/session/lasvegas-events.csv) | 20 | Aligned the start, cantilever and pit join. Sphere lighting is approximate. [Notes](build/fix-audit/americas/review.md) |
| [Lusail](build/fix-audit/visual/index.html#lusail) | 0 → 0 | left | [-0.483 to 151.177](build/fix-audit/dynamics/results/session/lusail-events.csv) | 22 | Added the North and Turn 16 stands and cleared the pole row. Turn 16 placement follows a plan. [Notes](build/fix-audit/remaining/FINDINGS.md) |
| [Yas Marina](build/fix-audit/visual/index.html#yasmarina) | 9 → 0 | right | [-0.021 to 33.531](build/fix-audit/dynamics/results/session/yasmarina-events.csv) | 21 | Fitted curved canopies to North and West seating and corrected the pit exit. [Notes](build/fix-audit/remaining/FINDINGS.md) |

## How the repair works

The [previous car placement](build/fix-audit/prior/unreal/StintUE5/Source/StintUE5/StintMode.cpp#L781) used a single road cross-section at the car pivot and one plane for all four hubs. That plane missed the local crown, resurfacing and changes of slope across the wheelbase. The recorded height itself was low at Spielberg. At the original problem frames, [fitting the car](build/fix-audit/dynamics/results/clip/controls.csv) changed its height relative to the incoming replay by +218.19 mm at Spielberg, −354.31 mm at Zandvoort and +325.28 mm at Spa. These differences include the banking correction.

At Spa the initial estimate from nominal tyre positions even gave the wrong sign for the gap visible on screen. The [previous import](build/fix-audit/prior/unreal/StintUE5/Content/Python/stint_nanite.py) allowed Unreal to simplify asphalt independently of the surface used for measurements. The [revised import](unreal/StintUE5/Content/Python/stint_nanite.py) keeps road detail fixed, and the [renderer](unreal/StintUE5/Source/StintUE5/StintMode.cpp#L876) measures the transformed wheels. Both changes were tested together. The old captures cannot isolate how much of the Spa error came from mesh reduction alone.

The renderer and suspension now share triangles from the final racing surface, including the separate Spa survey. The import keeps asphalt, kerbs, pit ribbons and building walls at full detail. The replay keeps its original clock and racing line. Four tyre supports set pitch, roll and height with bounded wheel travel and a floor clearance check. At launch the renderer waits for visible road geometry. The signal has a dedicated state and material.

Each paint face follows local asphalt triangles after elevation changes. The manifest stores separate positions for the grid, timing stripe, lights and gantry. The camera uses the actual gantry position. The build compares the cooked road files with the geometry passed to Unreal. [Geometry checks](build/fix-audit/film/) · [Packaged survey hashes](build/fix-audit/logs/packaged-assets.json)

## Release checks

The [packaging check](build/fix-audit/logs/front-build.log) verified 366 files across 23 circuits with no mismatches. The [85-test Swift suite](build/fix-audit/logs/swift3.log) and a later [48-test subset](build/fix-audit/logs/swift5.log) passed. The [local macOS build](apple/build/Build/Products/Release/Stint.app) passed deep signature verification. Quit any earlier instance before opening this build.

## Frame times

In the back-to-back test, the largest increase in median time was 1.38 ms at Zandvoort in Standard. Monaco improved by 0.28 ms in Standard and 2.69 ms in Photoreal. The slowest frames still matter. Zandvoort’s Photoreal 95th percentile increased by 11.28 ms. Monaco delivered only 12.8 fps in Photoreal under this load.

The table shows the previous build → revised build in [trial 3](build/fix-audit/logs/pairs3.log). Each pair used the same six-second synthetic camera path from 57% of the lap, with a 1.5-second warmup, dry track, 1600 × 900 output, a 120 Hz target and IOSurface delivery. The [runner](build/fix-audit/tools/paired.py) alternated which build ran first. Lower frame times are better. Delivered fps counts all frames over the timed interval.

| Circuit | Quality | Median ms | 95th percentile ms | Delivered fps |
|---|---|---:|---:|---:|
| Monaco | Standard | 33.4 → 33.1 | 127.7 → 123.2 | 20.0 → 22.0 |
| Monaco | Photoreal | 72.6 → 69.9 | 141.1 → 146.6 | 11.8 → 12.8 |
| Spielberg | Standard | 31.0 → 30.2 | 80.7 → 76.5 | 27.0 → 28.8 |
| Spielberg | Photoreal | 49.8 → 50.5 | 106.7 → 95.7 | 17.5 → 17.8 |
| Zandvoort | Standard | 23.5 → 24.9 | 71.8 → 66.8 | 33.7 → 33.5 |
| Zandvoort | Photoreal | 45.9 → 45.0 | 93.6 → 104.9 | 19.0 → 18.8 |
| Spa | Standard | 20.1 → 21.0 | 58.8 → 58.9 | 38.3 → 38.7 |
| Spa | Photoreal | 45.2 → 46.1 | 85.1 → 83.5 | 20.3 → 20.0 |

[All timing trials](build/fix-audit/bench/comparison.csv) · [Standard baseline](build/fix-audit/bench/before/standard-3/results.json) · [Standard release](build/fix-audit/bench/after/standard-3/results.json) · [Photoreal baseline](build/fix-audit/bench/before/photoreal-3/results.json) · [Photoreal release](build/fix-audit/bench/after/photoreal-3/results.json)

The [first trial](build/fix-audit/logs/after1.log) covered three venues during editor activity. Trial 2 ran all four venues on the [previous build](build/fix-audit/logs/before2.log) before running the [new build](build/fix-audit/logs/after2.log) later. It showed much larger slowdowns. The median of the four circuit medians went from 21.54 to 32.23 ms in Standard and 63.41 to 78.89 ms in Photoreal. In trial 3 the same measure went from 27.28 to 27.54 ms and 47.84 to 48.28 ms respectively. Even in trial 3 the one-minute system load average ranged from 57 to 218. These short tests under changing load leave sustained performance across a full replay unresolved.
