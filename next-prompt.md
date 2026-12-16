# Photoreal venues for Stint: vocabulary and next prompt

Stint already has an embedded Unreal renderer: `unreal/StintUE5` runs offscreen and hands frames to the app through IOSurface. So this isn't about building something in Unreal. It's about making the scenes it already draws look real. Every link below was opened and checked to use the term the way it's described here.

## Which problem is this?

1. **Content fidelity.** The scene contents are invented. Sign: one frame, paused, still looks fake (box buildings, flat tree cards, photo crowds).
2. **Lighting fidelity.** The shapes are right, but they're lit like a game. Sign: render the same frame with Unreal's path tracer and it looks far better.
3. **Motion fidelity.** Stills look fine and playback gives it away. Sign: a paused frame looks good, but cars slide, float or cut kerbs while moving.

**Most likely #1.** The "Remaining realism limits" section of `unreal/GROUND.md` is almost all about content: coarse elevation, generic barrier setbacks, placeholder facades, one shared car shape, repeated crowd imagery, generated structures. Lighting gets one mention. But #2 is cheap to fix, because `unreal/StintUE5/Config/DefaultEngine.ini` holds Lumen back, and the path-tracer test in term 6 is how to tell #1 and #2 apart.

## Terms, ranked by how much they'd change what gets built

**1. Reality capture**
- **Meaning:** build the venue by measuring the real place, with laser scans or photogrammetry, instead of generating it from map data.
- **What it names:** "a photorealistic environment from the current environments". Today's venues are OpenStreetMap footprints pushed up into boxes, on 30 m terrain.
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
- **In the repo today:** Nanite is turned off for the car fleet (`unreal/StintUE5/Content/Python/fleet_lods.py`) and for the road ribbons (`build_surfaces.py`).
- **Ask an agent for:** "Turn Nanite on for static structures and measure the change with `benchmark_renderer.py`."

**5. Hardware ray-traced Lumen**
- **Meaning:** lighting bounces and reflections are traced against real triangles on the GPU's ray-tracing hardware.
- **In the repo today:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) say software Lumen "uses Mesh Distance Fields". `DefaultEngine.ini` turns those off (`r.GenerateMeshDistanceFields=False`, `r.Lumen.TraceMeshSDFs=0`), keeps hardware ray tracing off, and sets the screen-probe downsample factor to 32. Lumen has very little scene data to light from.
- **Ask an agent for:** "A/B the Kemmel benchmark three ways: as is, with distance fields on, and with hardware ray tracing on."

**6. Path-traced ground truth**
- **Meaning:** render the same frame with Unreal's offline-quality path tracer to see what correct lighting looks like, then tune real-time rendering toward it.
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/path-tracer-in-unreal-engine) describe it for "ground truth comparisons against the real-time rendered scenes".
- **Ask an agent for:** "Add a path-trace mode to `trackshot.py` and output side-by-side images."
- **Catch:** it needs ray-tracing hardware. Epic's [macOS post](https://www.unrealengine.com/en-US/tech-blog/bringing-unreal-engine-on-macos-up-to-feature-parity-with-windowsprogress-report) has a per-chip support table, but it's an image and wasn't readable when checked. Check the target Mac against it.

**7. Pixel Streaming**
- **Meaning:** Unreal renders on one machine and streams the frames and input to a browser on another device.
- **What it names:** "build that into our application". iPads can't run the Unreal helper and fall back to the SceneKit renderer (Stint 3D).
- **Where it's used:** [Epic's docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/pixel-streaming-in-unreal-engine); the browser client accepts touch input.
- **Ask an agent for:** "Spike iPad viewing of the Mac's Unreal render."

**8. Mass crowds**
- **Meaning:** Unreal's Mass system runs and animates thousands of crowd agents.
- **Where it's used:** [City Sample](https://dev.epicgames.com/documentation/en-us/unreal-engine/city-sample-project-unreal-engine-demonstration) uses it for MetaHuman-based crowds and traffic.
- **Ask an agent for:** "Replace the masked-photo spectator atlas with animated instances on the seat rows we already bake."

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
  - *Where it breaks:* they drove the scene with cameras. Stint has no imagery of the track, only 1 Hz positions.
  - *Terms that come back:* Gaussian splatting, path-traced ground truth.

## What wasn't mentioned but matters

- **Motion becomes the weakest link.** OpenF1 positions are 1 Hz, every car shares a ±10 m offset from the centreline, and the feed has no left/right placement. In a stylized scene a car on the grass looks abstract. In a photoreal one it looks like a bug. A scanned road also brings real camber and bumps that the cars must follow; dive and roll are currently estimated.
- **Resolution caps everything.** `apple/Stint/Miami/UnrealRenderer.swift:122` fixes the output at 1600×900, and `r.ScreenPercentage=72` renders even fewer pixels than that. On a Retina Mac the image will look soft whatever the content.
- **Rights.** Photorealism increases exposure on circuit likeness, team liveries, sponsor logos and F1 trademarks, as well as Google's storage terms.
- **Platform split and size.** A photoreal Mac widens the gap with iPad. Captured venues are large, so 23 of them would need per-venue downloads.

## Next prompt

> Stint renders 23 venues in an embedded UE 5.9 helper, but the venues are generated: OSM extrusions, 30 m terrain, card trees and photo-atlas crowds. They're lit by software Lumen with mesh distance fields off, at 1600×900. I want a photoreal tier. The road, kerbs and barriers come from **reality capture**, as **Nanite** meshes. Hero structures are captured or hand-built. The far backdrop comes from **Photorealistic 3D Tiles** where the license allows, or **Gaussian splat** tilesets where the lighting is fixed. Lighting moves to **hardware ray-traced Lumen**, tuned against **path-traced ground truth** from `trackshot.py`. Crowds become **Mass** instances. Success means matching reference photos at known lap positions, lens and sun angle, and the replay motion has to hold up at that fidelity. iPad gets the same image through **Pixel Streaming** or stays on Stint 3D.
