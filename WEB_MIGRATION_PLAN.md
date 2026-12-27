# Stint on the web

**Recommendation**

Turn [the existing Next.js site](workers/) into the primary Stint app. Keep the map-first experience, add a Three.js trackside renderer, and give both views a single replay clock. A spectator should be able to open a link, follow a driver, rewind a pass, switch to onboard and return to the map at the same instant.

**First deliverable**

Ship an internal Monza replay at `/stint/race/2026/monza`. Start with all 22 cars on the circuit map, standings, play, seek and driver selection. Then add chase and onboard views using the surveyed track. Prove this works on a Mac and a physical iPad before converting the rest of the season.

**Scope**

Cover the 23-round season snapshot, all 40 simulated circuits, saved historical replays, the calendar globe, maps, venue cameras, films, race information, audio and offline use. Keep the native apps available through the rollout. Live broadcasting, an F1 authentication integration and matching Unreal's ray-traced output pixel for pixel are outside the current product baseline. [The account action](apple/Stint/Models/F1Account.swift) opens an external login page.

## What the repository already gives us

Inspected at `d8323d1`. Measurements below are from this checkout, before web optimization.

| Existing work | Migration decision |
| --- | --- |
| [Bun and Turbo](package.json), [Next.js App Router](workers/app/), [Cloudflare config](workers/wrangler.jsonc) | Extend `workers/`. Keep the `/stint` base path, local port 20000 and existing preview workflow. Retain the Mac download during beta. |
| [Swift race session](apple/Stint/Models/RaceSession.swift), [motion](apple/Stint/Models/ReplayMotion.swift), [timing](apple/Stint/Models/RaceTiming.swift) and [3D placement](apple/Stint/Miami/MiamiReplay.swift) | Use Swift to export reference data and expected frames. Port the playback and interaction logic to TypeScript. Keep the expensive fitting and optimization offline. |
| [TypeScript telemetry](telemetry/README.md) and [playback API](telemetry/src/playback.ts) | Reuse time indexing, event lookup, missing-data handling, tests and audit tools. Its route interpolation and experimental geometry differ from the native v2 trajectory pipeline. Use native results to validate the web player. |
| [Monza fixture](apple/races/2026-09-06-monza.json) | 61.25 MiB, 511,353 samples, 22 drivers and 7,314 seconds. Samples contain time, coordinates, heading and position. Use a separate full race pack or synthetic fixture for pedals, RPM, weather, flags and radio timing. |
| [Circuit assets](apple/Stint/Resources/), [season](apple/Stint/Models/Season2026.swift) and [grid](apple/Stint/Models/Grid2026.swift) | Export one versioned catalog with circuit IDs, slug aliases, time zones, starts, teams, driver numbers, colors and asset availability. All 40 outlines have surface overlays. Only the 23 surveyed venues get full trackside mode. |
| [WebGL preview](unreal/Tools/viewer.html) and [Python builders](unreal/Tools/circuit_builder/) | Reuse geometry, camera and shading experiments. The preview loads a different track format and animates a demonstration field. Replace its playback loop with the shared race session. |

## The critical asset decision

Use the **final film meshes** for the driving surface. The 23 base `*Venue.glb` files in `unreal/Assets/` match the GLB hashes in the track manifests, yet **17 of 23** adjacent `Road.bin` files differ from the canonical surveys. The [season bake](unreal/StintUE5/Scripts/Film/Season/bake.py) adjusts road height, scenery, pit lanes and cameras together. The base GLB hash alone cannot establish that a car will sit on the road.

| Venue | Geometry input | Matching survey |
| --- | --- | --- |
| 22 regular sets | `build/season-film/sets/Film<Stem>.glb` and declared trim meshes | [FilmRoads](unreal/StintUE5/Content/FilmRoads/) |
| Spa-Francorchamps | `build/raidillon/live/Ardennes.glb` and relevant [Spa set](unreal/StintUE5/Scripts/Film/set.py) layers | [SpaSurvey](unreal/StintUE5/Content/SpaSurvey/) |

The 23 final meshes total **531.45 MiB**. Seven exceed 25 MiB, and all 23 have **zero embedded images**. They rely on material assignments supplied later in the Unreal pipeline. All 23 passed the repository's contact-surface and start-signal checks locally. That validates the source pairing. The converted web assets need the same checks.

1. Create a reproducible asset job using the pre-Unreal stages of [the season build](unreal/StintUE5/Scripts/build-stint-venues.sh). Both `build/` and `unreal/Assets/` are ignored by Git. Store versioned build inputs or artifacts separately. A clean checkout must run the Monza test using a small generated fixture built from tracked `MonzaContact.bin` and the survey alone.
2. Resolve each final mesh by name and primitive slot against base materials, shared textures and the [surface definitions](unreal/StintUE5/Content/Python/build_surfaces.py). Supply explicit mappings for ground, details, glass, fences, lights and trim. Report missing slots. Use the final layer list to prevent duplicate asphalt and buildings.
3. Export a small road, grid, pit and barrier package first. Stream scenery by track sector, then optional high-detail assets. Preserve road and kerb vertices, winding, long UVs and contact precision. Simplify distant scenery, instance repeating props and share textures and car geometry. Use [Three.js GLTFLoader with Meshopt and KTX2](https://threejs.org/docs/pages/GLTFLoader.html) and validate decompressed geometry.
4. Reuse the [fleet bake](unreal/Tools/bake-fleet.py) and [cockpit](unreal/Tools/bake-cockpit.py). Split the local `MiamiFleet.glb` into shared wheels, car bodies and livery textures. Use the [smaller overview car](apple/Stint/Resources/Car/) for the map. Load fine detail for the selected car first. Drive wheel angle from distance so jumping backward restores the same pose.
5. Hash the final scene, materials, survey, road, bank, pit, line, contact, signals and exporter version together. Bind each race revision to its matching geometry. Publish only complete sets. Retain the previous revision for rollback.

## Target architecture

```mermaid
flowchart LR
  A[Verified race packs and demos] --> B[Offline replay exporter]
  C[Film sets and surveys] --> D[Offline Three.js asset build]
  B --> E[Versioned manifests and chunks]
  D --> E
  E --> F[Cloudflare R2 and cache]
  G[Next.js routes on Workers] --> H[Browser race session]
  F --> I[Browser worker and local cache]
  I --> H
  H --> J[MapLibre globe and circuit map]
  H --> K[Three.js venue]
  H --> L[React controls and Web Audio]
```

### App and rendering

- **Next.js** serves the welcome screen, catalog, metadata, loading and error states. Put calendar and race routes under a persistent `workers/app/(viewer)/layout.tsx` with a client session provider. Load graphics, decoders and audio inside [client boundaries](https://nextjs.org/docs/app/guides/lazy-loading). The landing page loads no race data or renderer.
- **Navigation** keeps `/stint` as the entry point, with `/stint/calendar` and `/stint/race/[year]/[circuit]`. A link such as `/stint/race/2026/monza?driver=16&camera=onboard&t=92.5` restores a moment in seconds. Include the source or revision when necessary. Update links on deliberate actions. Keep frame updates out of router history.
- **MapLibre GL JS** owns the [globe projection](https://maplibre.org/maplibre-gl-js/docs/examples/add-a-custom-layer-with-tiles-to-a-globe/), basemap, buildings and gestures. Use a [Three.js map layer](https://maplibre.org/maplibre-gl-js/docs/examples/add-3d-tiles-3d-objects-and-models-using-threejs/) for the jet and cars. Test globe-to-track handoff, projection accuracy and depth early. Select licensed vector and satellite sources with attribution, cost and caching terms documented. Keep a tile-free circuit view available.
- **Three.js** owns an independent WebGL2 scene for close cameras. Use its imperative API so the same car and material code works inside the map layer and standalone. Only the visible view drives drawing. Release inactive GPU resources, cancel obsolete loads and recover from context loss. Offer a simplified 2D circuit and timing view without WebGL2.
- **React and CSS** own the HUD, dialogs and settings. Reuse Stint's palette, contrast by daylight and translucent panels. Keep controls operable with touch, keyboard and screen readers. On narrow screens use a collapsible standings sheet and compact gauge.

### Replay and data contract

Add `packages/*` to the [root workspaces](package.json). Keep the standalone telemetry CLI and lockfile intact while extracting tested browser-safe functions. Add Turbo tasks for type checking, fixture export, unit tests, viewer tests and the web build.

| Proposed location | Responsibility |
| --- | --- |
| `packages/replay-core` | Pure TypeScript clock, seek, sample lookup, timing, telemetry, flags, weather, camera inputs and selection. No DOM, filesystem or renderer dependencies. |
| `packages/scene` | Coordinate transforms, car articulation, map overlay, venue assets, cameras, lighting and quality controls. |
| `workers/app/(viewer)` | React UI, persistent session, browser worker, downloads, local storage, audio and route integration. |
| `tools/web-export` | Swift pack reader and reference sampler, Bun packaging, Python geometry conversion, validation and release manifest generation. |

**One race time.** Convert native seconds to integer session-relative microseconds at export. Record the origin and any offset from OpenF1 session time explicitly. Preserve delayed starts, gaps and red flags. Sample the whole field at one timestamp per frame, publish React snapshots at 10 Hz as [the native session](apple/Stint/Models/RaceSession.swift) does, and update immediately on seeks. Pause on Calendar or backgrounding. On resume discard elapsed background time.

**One export per revision.** Start from [verified packs](apple/Stint/Models/RacePack.swift) and the [v2 optimizer](TRAJECTORY_PIPELINE.md). Read the version 5 binary property list offline. Export spline controls, run origins, time steps, distances and fallback samples in typed binary arrays. Build missing controls for the standalone Monza fixture in scratch space. Preserve the original pack, archive and hashes. Keep the browser free of Swift, Unreal and bulk JSON parsing.

**Random access.** Start with 30-second all-driver chunks. Include spline support across boundaries, prior event state and timing checkpoints so a direct seek matches continuous playback. Store session ID, source, schema, duration, available streams, driver list, omitted drivers, survey revision, sizes, time ranges and hashes in the manifest. A Web Worker verifies and decodes chunks, transfers buffers and prefetches ahead. Seek cancels stale fetches. Buffer on a missing chunk and resume at the requested time.

**Placement.** Evaluate native quintic motion for the map. Preserve the separate road, pit, bank, contact and final smoothing steps from `MiamiMotion` for the venue. Precompute expensive placement controls offline if necessary. Keep all local geometry in meters with east, up and south as X, Y and Z. Convert to WGS84 using each survey's origin and scales. Apply map label separation only on screen. Skip a second racing-line correction for optimized v2 data.

**Telemetry and timing.** Distinguish historical, opening-lap preview and simulated sessions. Mark each value recorded, derived, estimated or unknown. Keep recorded overrides, use a dash for unavailable data and label estimates. Resolve standings and events as of the current time so rewinding never reveals a later result.

### Hosting and offline use

Keep the existing [OpenNext deployment](https://opennext.js.org/cloudflare) for the first slice. Verify the pinned Next.js, React and adapter versions together in `workerd`. Evaluate [Cloudflare's recommended vinext path](https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/) separately after routing, worker URLs and the `/stint` asset prefix have regression tests.

Use a scheduled build runner for historical ingestion, rectification, optimization and venue baking. Deduplicate jobs per session and reuse the downloader's coverage checks, rate limiting and retries. The browser downloads one prepared revision. Keep raw archives private. Review [OpenF1 access and usage](https://openf1.org/), radio, models, music, imagery and [venue credits](apple/Stint/Resources/Venue-Attribution.txt) before publishing. Use simulated sessions and cleared assets for public demos until distribution is confirmed.

Serve approved immutable chunks through [R2 with a cached custom domain](https://developers.cloudflare.com/r2/buckets/public-buckets/). [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) include 25 MiB per static file and 128 MB of memory per isolate. Keep large assets outside the app deployment. Set content types, CORS and immutable cache headers explicitly. Revalidate the small catalog. Use a separate private store for restricted inputs.

Scope a service worker to `/stint/`. Cache the app shell and selected replay assets, with IndexedDB tracking revisions, preferences, progress and integrity. Offer save, cancel, resume, retry and delete. Commit the saved revision only after validation. Handle [storage limits and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria) and show exactly what works offline. Include the circuit, car models and selected venue detail. Leave third-party map tiles online unless the provider permits caching. Provide a local conversion path for existing personal packs without uploading them.

## Delivery sequence

**First pull request** — Add a read-only Monza exporter beside the [optimizer CLI](apple/Scripts/optimize-replay.sh), a small schema and a TypeScript test in `packages/replay-core`. Export three 30-second chunks and expected map and venue poses for all 22 cars. Seek in reverse order across the 30- and 60-second boundaries. Require the same results as forward playback. This gives the map and Three.js implementations a shared, testable input before either UI is built.

Estimates assume one experienced full-time engineer, existing assets and access to device testing. Re-estimate after the first venue. External approvals and new photoreal content are excluded.

| Phase | Effort | Deliverable and exit test |
| --- | --- | --- |
| 0. Establish the reference | 1 week | Export a 90-second Monza sample, full-race checkpoints and Swift reference poses. Pair the final mesh with its survey. Verify a clean checkout can exercise the small fixture. |
| 1. Play Monza on the map | 2–3 weeks | Full race, 22 cars, selection, standings, follow, overview, pause, restart, scrub, 0.5×–4× speeds and shareable links. Direct seeks agree with Swift and crossing the line preserves order. |
| 2. Prove trackside playback | 2–3 weeks | Load the calibrated Monza road, car liveries and cockpit. Chase and onboard work on desktop and physical iPad. Switching map → onboard → map preserves the driver, time and playback state. **First playable 3D milestone at 5–7 weeks.** |
| 3. Restore season navigation | 2–3 weeks | Welcome, local-time weekend calendar, schedule, globe clusters, routes, neighboring-round jet flights, interruptible flyovers and all 40 demos. Test gesture cancellation, reduced motion, day/night, satellite, rotation, tilt and selected-driver fallback. |
| 4. Complete the race experience | 3–5 weeks | Historical pack pipeline, preview and saved races, all nine standings columns and favorites, units, pedals, DRS, flags, start lights, overtakes, weather overrides, radio timeline and auto-hide. Test with a full pack, missing feeds, corrupt downloads and offline reopening. |
| 5. Finish the 23 venues | 4–7 weeks | Add trackside, aerial and rear-quarter views plus [30-second films](apple/Stint/Miami/CircuitFilm.swift). Restore wheel roll, steering, wing movement, lighting by race time, wet roads, spray, sparks and scenery. Add user-initiated Web Audio for cleared engine, ambience, radio and soundtrack assets with independent mute controls. Pause and seek must silence or resync playback. |
| 6. Release and cut over | 2–3 weeks | Run the season audit, browser tests and device traces. Publish a beta, then make **Open Stint** the main action. Keep the Mac download and previous catalog available for rollback. Update root commands, credits, onboarding and release docs. |

**Planning range for web parity is 16–25 engineering weeks.** The offline producer initially still uses Swift on macOS and the Python builders. After parity, isolate those tools from Apple and Unreal project directories. If eliminating macOS from production builds is required, port the remaining Swift importer, rectifier, optimizer and exporter behind the same fixture suite. Estimate that separately. Retire native release jobs only after reproducible season builds and a tested saved-race migration.

## Release checks

These are proposed acceptance targets. Browser performance has yet to be measured.

| Check | Proposed threshold or test |
| --- | --- |
| Timing and motion | Compare continuous playback, cold seeks and chunk seams at 30, 60 and 120 Hz. Target ≤10 cm position and ≤1° heading error against each corresponding native view for valid moving poses. Match event order and discrete telemetry exactly. Investigate every new contact or off-track regression against the [existing audit](TRAJECTORY_PIPELINE.md). |
| Loading | On a cold cache at 20 Mbps and 50 ms round-trip latency, target a controllable circuit replay in 4 seconds and first chase view in 8 seconds. Keep first-play transfers under 5 MiB and defer optional scenery. Measure bytes and decode time separately. |
| Responsiveness | Target p95 frame intervals ≤18 ms on an M-series Mac and ≤34 ms on the reference iPad during a five-minute full-field run. Target cached seeks under 100 ms. Lower resolution, shadows and scenery density before reducing motion quality. Check resource growth after ten venue switches. |
| Visual fidelity | Compare matched frames at Monza's grid, Monaco's tunnel, Spa's elevation changes, Yas Marina's pit underpass, wet Miami and night Las Vegas. Check tyre contact, start lights, pit routing, fence detail, rain and camera clipping. |
| Reliability | Playwright coverage for Chromium, Firefox and WebKit plus physical Safari on Mac and iPad. Test touch, keyboard, reduced motion, offline mode, interrupted saves, low storage, stale revisions, context loss and a deployment rollback. |

**Baseline verified during planning**

`bun test telemetry/tests` passed 91 tests. `uv run --offline unreal/StintUE5/Scripts/Film/contact_surface.py --check` passed for all 23 locally generated sets. CI should assert the expected circuit IDs explicitly because the checker discovers available film files.
