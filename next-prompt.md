# Photoreal venues for Stint: vocabulary and next prompt

Stint already has an embedded Unreal renderer: `unreal/StintUE5` runs offscreen and hands frames to the app through IOSurface. So this isn't about building something in Unreal. It's about making the scenes it already draws look real. Every link below was opened and checked to use the term the way it's described here.

## Repository and history audit

Commit `7727e88` introduced the complete Unreal pipeline and this roadmap together; its parent `de9bec8` had no `unreal/` tree, and there are no later rendering commits to use as an incremental history. The same commit already contained hardware-Lumen and path-trace modes, selective Nanite and nearby Mass spectators, so several requests below were stale when written. The geometry/contact repair evidence is in `track-realism-audit.md` and `track-realism-results.md`.

On 16 December 2026, an M3 Max successfully rendered the matched Spa comparison in `build/photoreal-2026-12-16/baseline`. It confirmed working path tracing and exposed missing trees, spectators and fence infill in that renderer. The fixes preserve interactive instance exclusions but include those instances in offline path captures, and use Unreal's dithered-opacity path for chain-link materials. The packaged follow-up captures in `build/photoreal-2026-12-16/corrected-spa` and `corrected-monaco` confirm that trees, spectators and fence infill now appear in both renderers.

## Which problem is this?

1. **Content fidelity.** The scene contents are invented. Sign: one frame, paused, still looks fake (box buildings, flat tree cards, photo crowds).
2. **Lighting fidelity.** The shapes are right, but they're lit like a game. Sign: render the same frame with Unreal's path tracer and it looks far better.
3. **Motion fidelity.** Stills look fine and playback gives it away. Sign: a paused frame looks good, but cars slide, float or cut kerbs while moving.

**Confirmed #1.** The "Remaining realism limits" section of `unreal/GROUND.md` is almost all about content: coarse elevation where higher-resolution surveys are unavailable, generic barrier setbacks, placeholder facades, one shared car shape, repeated distant crowd imagery and generated structures. The repository already has an optional hardware-Lumen Photoreal tier and path-traced comparisons. A matched Spa capture on 16 December 2026 also showed that path tracing omitted trees and fence infill; content visibility must match before that image can serve as ground truth.

## Rendering technique coverage

- **RT, GI and reflections:** Lumen GI/reflections and optional hardware tracing already exist. The current pass adds ray-cone texture LOD. Reflection hit lighting and hardware-traced short-range AO are enabled for offline Film/path captures; interactive Photoreal retains the cheaper surface-cache/contact-AO path based on measured A/B performance. Software Lumen remains the fallback.
- **Path tracing:** available for offline stills, with strict camera/weather/launch-flag/resolution checks. Instance visibility and chain-link opacity needed correction before the whole scene could be compared. Effective auto-exposure can still converge differently between renderers and needs visual inspection.
- **AO and contact shadows:** screen/contact occlusion was already enabled. Facade and bodywork baked AO channels are now connected, and hardware Lumen can trace short-range occlusion.
- **Volumetric lighting:** weather haze and clouds already existed. Night mode now enables bounded volumetric fog, with scattering limited to the nearest shadowed floodlights.
- **SSR:** Lumen screen traces supply the real-time screen-space reflection path; hardware hit lighting improves off-screen reflections in offline Film/path captures.
- **Specular and Fresnel:** Unreal's dielectric/clear-coat models already provide these. Carbon-resin metallic is now correctly forced to zero instead of using the paint atlas's small nonzero value.
- **Refraction:** Single Layer Water provides water refraction, absorption and scattering. Car visors and building glass remain opaque approximations; proper visor refraction needs a separate material slot.
- **PBR, normals and height:** scanned albedo/normal/ORM materials are extensive. Dry-grass normal selection/rotation, wet-grass response and normal/ARM texture encoding are corrected. Height masks drive detail and puddles; kerb relief is geometric rather than displaced.
- **Filtering and baking:** TSR, 16× anisotropy, derivative-aware sampling and filtered wheel/fence/carbon shaders already exist. Normal and ARM bakes now use rounded, 4:4:4 output. Geometry and surface detail are baked; static lightmaps remain disabled in favor of dynamic Lumen.
- **LOD:** selective static Nanite, three vegetation tiers and four fleet LODs already exist. Drivable runoff now follows the same exact-LOD policy as asphalt and kerbs.
- **Subsurface scattering:** two-sided foliage already uses subsurface color. Spectator skin has no dedicated subsurface profile.

## Validation snapshot

- The full circuit build and the final `SKIP_IMPORT` build completed with zero cook errors; the macOS app and Unreal helper pass deep signature verification. The packaged functional check passed wheel rotation, cameras, fairing, relative blur and lighting.
- Corrected Spa and Monaco comparisons retain trees, spectators and fence infill in both Lumen and the path tracer. Wet Spa and night Las Vegas captures were inspected, and the offline log confirms reflection hit-lighting plus traced short-range AO.
- The non-UI Swift target passed 248 tests with one skipped. The UI runner did not initialize because macOS timed out enabling automation mode.
- Six-second Spa measurements across tuning runs varied substantially with host load: Standard 36.2–113 fps, 1600×900 Photoreal 5.7–16.7 fps, and 2560×1440 Photoreal 3.3–7.7 fps. These are not sustained-performance claims. In the controlled RT A/B, disabling reflection hit-lighting and RTAO restored 15.8 fps versus 9.3 fps with both enabled, motivating their offline-only placement.

## Terms, ranked by how much they'd change what gets built

**1. Reality capture**
- **Meaning:** build the venue by measuring the real place, with laser scans or photogrammetry, instead of generating it from map data.
- **What it names:** "a photorealistic environment from the current environments". Today's venues are OpenStreetMap footprints pushed up into generated structures. Elevation uses local DTM/LiDAR or USGS 1 m data where available, with Copernicus 30 m as the fallback; comprehensive road-level capture is still missing.
- **Where it's used:** [RealityScan](https://www.realityscan.com/en-US) builds "3D models from images and laser scans". iRacing names "three-dimensional laser-scanning" as the basis of its [tracks](https://www.iracing.com/track-technology/).
- **Ask an agent for:** "For Spa, list every asset in `unreal/Assets/spafrancorchamps` that is generated, and what a captured replacement would need: sources, coverage and resolution."

**2. Photorealistic 3D Tiles (streamed through Cesium for Unreal)**
- **Meaning:** Google's photogrammetry mesh of real cities, streamed into Unreal tile by tile at the right level of detail.
- **What it names:** "from the current environments". Stint already has the latitude and longitude of all 23 circuits.
- **Where it's used:** [Cesium's tutorial](https://cesium.com/learn/unreal/unreal-photorealistic-3d-tiles/) brings these tiles into Unreal.
- **Ask an agent for:** "Stream Google tiles as the backdrop beyond the barrier line at Miami."
- **Catch:** Google's [policies](https://developers.google.com/maps/documentation/tile/policies) say not to pre-fetch, store or redistribute its content outside its services. That conflicts with Stint's baked, offline venue packs.

**3. 3D Gaussian Splatting**
- **Meaning:** the scene is stored as millions of small, view-dependent blobs fitted to photos or video, and it renders photoreal new viewpoints in real time.
- **What it names:** "photorealistic".
- **Where it's used:** [Kerbl et al., SIGGRAPH 2023](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/). Cesium for Unreal also streams [splat tilesets with LODs](https://cesium.com/learn/unreal/3d-gaussian-splat-tilesets-lods/).
- **Ask an agent for:** "Splat only the far backdrop. Keep the road, kerbs and barriers as meshes that can be relit."
- **Catch:** the lighting is fixed at capture time, which fights the Day / Night / Race time setting and rain.

**4. Nanite**
- **Meaning:** Unreal's virtualized geometry. It draws scan-density meshes with automatic level of detail.
- **What it names:** "much higher fidelity".
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-virtualized-geometry-in-unreal-engine) say it lets you import "photogrammetry scans" directly.
- **In the repo today:** Nanite is enabled selectively for grandstands, barriers and pit walls. The car fleet uses four conventional LODs to protect thin suspension geometry. Roads, kerbs, markings, runoff and building edges deliberately keep exact non-Nanite meshes so rendered contact surfaces agree with the replay.
- **Ask an agent for:** "Use Nanite for captured static structures where it preserves silhouettes, keep exact contact surfaces, and measure the change with `benchmark_renderer.py`."

**5. Hardware ray-traced Lumen**
- **Meaning:** lighting bounces and reflections are traced against real triangles on the GPU's ray-tracing hardware.
- **In the repo today:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) say software Lumen "uses Mesh Distance Fields". `DefaultEngine.ini` generates those fields. Standard replay uses software Lumen and adaptive resolution, with mesh-SDF detail traces enabled selectively; **Settings → 3D replay → Photoreal lighting** requests hardware Lumen, full internal resolution, finer probes and full-resolution reflections on supported Macs.
- **Ask an agent for:** "Use the renderer diagnostics in `benchmark_renderer.py` to compare Standard and Photoreal on Kemmel, and add an isolated software/hardware-Lumen A/B before changing the quality defaults."

**6. Path-traced ground truth**
- **Meaning:** render the same frame with Unreal's offline-quality path tracer to see what correct lighting looks like, then tune real-time rendering toward it.
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/path-tracer-in-unreal-engine) describe it for "ground truth comparisons against the real-time rendered scenes".
- **In the repo today:** `trackshot.py --compare --path-trace N` already writes matched Lumen/path-traced stills, metadata, logs and side-by-side images, and fails unsupported captures explicitly.
- **Ask an agent for:** "Verify that foliage, transparent fences, exposure and weather match between Lumen and the path tracer before using the result as ground truth; then compare against dated reference photographs."
- **Catch:** it needs ray-tracing hardware and cooked shaders. The M3 Max validation machine confirmed both hardware Lumen and path tracing; other Macs retain software Lumen and must fail unsupported path captures explicitly.

**7. Pixel Streaming**
- **Meaning:** Unreal renders on one machine and streams the frames and input to a browser on another device.
- **What it names:** "build that into our application". iPads can't run the Unreal helper and fall back to the SceneKit renderer (Stint 3D).
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/pixel-streaming-in-unreal-engine); the browser client accepts touch input.
- **Ask an agent for:** "Spike iPad viewing of the Mac's Unreal render."

**8. Mass crowds**
- **Meaning:** Unreal's Mass system runs and animates thousands of crowd agents.
- **Where it's used:** [City Sample](https://dev.epicgames.com/documentation/en-us/unreal-engine/city-sample-project-unreal-engine-demonstration) uses it for MetaHuman-based crowds and traffic.
- **In the repo today:** nearby spectators already use fixed Mass entities in three poses with instanced meshes; distant rows still use photo strips.
- **Ask an agent for:** "Animate the nearby Mass spectators, add appearance variety, replace distant photo rows, and make sure both render in Lumen and path-traced comparisons."

**9. Procedural Content Generation (PCG) framework**
- **Meaning:** Unreal's built-in rule graphs for placing content from data.
- **In the repo today:** the Python bakers in `unreal/Tools` do this outside the engine.
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/procedural-content-generation-framework-in-unreal-engine).
- **Ask an agent for:** "Port the woodland pass to a PCG graph so tree placement can be tuned in the editor."

**10. Photorealism enhancement**
- **Meaning:** a neural network, trained on real photos and fed the engine's internal buffers, re-renders game frames to look like camera footage.
- **Where it's used:** [Intel Labs, GTA V → Cityscapes](https://isl-org.github.io/PhotorealismEnhancement/).
- **Ask an agent for:** "Run the circuit-film frames through an image-to-image model offline as a look target." Running it live in the replay is a research problem.

## Neighboring fields that solved the same shape of problem

- **Sim racing (iRacing).**
  - *What carries over:* the laser-scanned road surface is the one part you can't compromise on, and detail can fall off beyond the fence.
  - *Where it breaks:* they spend months per track and own the venue licenses. Stint has 23 venues and TV-style cameras.
  - *Terms that come back:* reality capture, Nanite.
- **Flight simulators.** In Microsoft Flight Simulator, Bing's photogrammetry produced exact copies of only [400 cities](https://techcrunch.com/2020/08/17/meet-the-startup-that-helped-microsoft-build-the-world-of-flight-simulator/). Blackshark generated 1.5 billion buildings from footprints, which is Stint's OpenStreetMap approach.
  - *What carries over:* tiers. Captured detail where it exists, generated detail elsewhere, and (an inference, not from the article) hand-built detail where viewers look closely: the start/finish straight, the pit building, landmark corners.
  - *Where it breaks:* flight sims look from altitude, where photogrammetry holds up. Stint's cameras sit at tyre height, where it falls apart.
  - *Terms that come back:* 3D Tiles, PCG.
- **Self-driving car simulation.** [CARLA](https://carla.org/) runs on Unreal Engine 5.8. Waymo's [Block-NeRF](https://waymo.com/research/block-nerf/) rebuilt a San Francisco neighbourhood from 2.8 million images. It used "appearance embeddings" and "controllable exposure" to handle captures taken under different conditions.
  - *What carries over:* the shape matches Stint. Recorded vehicle paths are replayed inside a rebuilt scene from new camera angles.
  - *Where it breaks:* they drove the scene with cameras. Stint has local ground-level references, orthophotos and LiDAR for some venues, but lacks comprehensive dated coverage across all 23 and receives only 1 Hz source positions.
  - *Terms that come back:* Gaussian splatting, path-traced ground truth.

## What wasn't mentioned but matters

- **Motion becomes the weakest link.** OpenF1 positions are 1 Hz and the feed has no left/right placement. The current replay optimizer fits racing lines and collision-free passing at 5 Hz, while four-wheel contact fitting keeps the cars on the final rendered road. Those reconstructed trajectories remain approximate. A scanned road also brings real camber and bumps that the cars must follow; dive and roll are still estimated.
- **Resolution caps everything.** Standard replay still outputs 1600×900 and starts at 72% internal resolution. The Photoreal host/helper path now negotiates a 2560×1440, 100%-internal-resolution tier through the existing launch arguments and IOSurface ring. Both STV1 fallback and STV2 zero-copy delivery produced real frames at both sizes. GPU cost still needs measurement alongside the added detail.
- **Rights.** Photorealism increases exposure on circuit likeness, team liveries, sponsor logos and F1 trademarks, as well as Google's storage terms.
- **Platform split and size.** A photoreal Mac widens the gap with iPad. Captured venues are large, so 23 of them would need per-venue downloads.

## Next prompt

> Stint renders 23 venues in an embedded UE 5.9 helper. The existing Photoreal tier already provides hardware ray-traced Lumen on supported Macs, path-traced `trackshot.py` comparisons, selective Nanite, PBR materials, four-LOD cars and fixed nearby Mass spectators. Keep exact non-Nanite road, kerb, marking and runoff contact surfaces. The largest remaining gap is content: roads and hero structures need **reality capture** or measured hand-built replacements, nearby vegetation needs better branch geometry, cars need team-specific shapes, and spectators need animation plus a replacement for distant photo rows. Use **Photorealistic 3D Tiles** for far backdrops where the license permits, or **Gaussian splats** where fixed captured lighting is acceptable. Validate path-traced ground truth with the same foliage, fences, crowds, exposure and weather visible in Lumen, then match dated reference photographs at known lap positions, lenses and sun angles. Preserve deterministic replay contact and measure delivered frame times. iPad gets the same image through **Pixel Streaming** or stays on Stint 3D.
