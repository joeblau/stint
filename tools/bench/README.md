# Stint browser performance

Use an Apple silicon Mac on power, with Low Power Mode disabled. Close competing GPU applications. Keep the display awake and the viewer in the foreground. Use a full 22-driver Monza historical pack and all 23 venue packages. A clean checkout supplies a short preview only. A benchmark against a preview will stop with an error.

Build once and serve the production app in its own terminal.

```sh
bun install --frozen-lockfile
bunx playwright install chromium webkit
bun run web:build
bun run --cwd workers start
```

Run these separately to avoid contention. Set `STINT_BASE_URL` to test an isolated staging origin with the same approved assets.

```sh
bun run web:bench --quick
bun run web:bench
bun run web:bench --webkit
bun run web:bench:check build/bench/<report>.json
```

A fresh Chromium browser context starts at 20 Mbps and 50 ms simulated latency with browser and service-worker caches disabled. The runner starts the clock at navigation and immediately switches from the first interactive 22-car map to Chase. It counts CDP encoded bytes through that first frame, including the shell. Deferred surroundings, stands, city and forest meshes are tracked separately. It removes throttling after this measurement. WebKit reports Resource Timing values and needs an external network conditioner for a comparable cold run. Playwright WebKit provides an additional browser check. Record the shipping Safari version and hardware separately.

The page measures dispatched 3D frames after a five-second warmup, with night lighting, heavy rain, sound and five broadcast lenses. The 60-second smoke run is useful for development. Release sign-off requires 300 seconds. Twenty seeded jumps alternate between two prewarmed 30-second chunks. Seek latency includes both the rendered time and HUD update, then one animation frame for presentation. The memory phase uses the same demo, resolution, time and camera for both Monza samples, visits ten distinct venues and returns to Monza within one document. Chromium runs garbage collection before reading each JS heap sample. CDP queries retained ImageBitmap, AbortController, ResizeObserver and AudioBuffer objects and releases each query group after counting. Safari needs a separate Instruments trace.

The opt-in probe runs only on `?bench=1` or when the harness property exists at page load. It samples Three.js backend timers once per 60 frames on devices that expose timestamp queries. Decode and compile spans overlap and should be interpreted separately. Missing timers stay null. Worklet underruns measure missed processor deadlines. If Chromium withholds the worklet clock during warmup, the runner automatically collects native processor durations using CDP tracing. The JSON field `audio.trace` records the event name, number of measured quanta and recording window. Author-script timing takes precedence over the broader native processor span. Missing, ambiguous or incomplete timing leaves the maximum duration null and the gate fails. Inspect device output for audible pops and verify the 20 ms pause ramp separately.

Each run writes a dated JSON file under `build/bench/`. The comparator writes a sibling Markdown table and fails on budget breaches, invalid measurements or regressions over 10%. With no arguments it selects the newest report. For development reports use `--quick`. Store reviewed release metrics at `tools/bench/baselines/<target>.json` or pass `--baseline=path`. Keep separate baselines for `mac-chromium`, `mac-webkit` and `ipad-safari`. No performance claim follows from the synthetic unit fixtures.

[Physical iPad procedure and test log](../../workers/tests/e2e/ipad-manual-and-remote.md)

Treat the printed iPad URL as private. The launch link grants Safari a one-hour, host-only session cookie for this run. The collector accepts a single report and stops. Use a fresh Safari profile for each run to avoid retained service workers and cached assets. The proxy strips the link identifier and browser cookies from upstream requests.

## Dedicated release runner

Public pull requests use the bundled Monza preview for trajectory checks and an empty replay index for the local Worker smoke test. The release matrix runs only through a manual **Web QA** dispatch with **full** selected on the default branch. Use a dedicated, isolated Apple silicon runner with the `stint-qa` label. Keep its approved fixtures outside the checkout. The runner must have access to the following directories.

- `STINT_QA_REPLAYS` contains a reviewed export index, manifests and their declared files. Include historical Monza, Spa, Yas Marina, Miami and Las Vegas plus the Monaco preview. Review radio rights before including audio.
- `STINT_QA_DATA` contains the generated `cars/` and `venues/` from the full-detail export used for the [reference frames](../../workers/tests/e2e/goldens/README.md). The default is the parent of `STINT_QA_REPLAYS`. Portable assets have different geometry and materials.

After the public build, the job verifies the source manifests and copies only their declared files for loopback testing. The checkout and temporary logs stay on the runner. The cleanup step removes the staged data and Playwright results. Keep the original fixture directories read-only. Budget reports under `build/bench/` contain aggregate timings and counts. To diagnose pipeline growth locally, use `STINT_PIPELINE_STATS=1 bun run web:bench --quick` to include the shader and object names for every venue in the report.

## Daylight color calibration

Capture the paused Monza historical start at 1280 × 720 with the LEC chase camera, dry daylight and the HUD hidden. The baked WebGL2 tier supplies a repeatable baseline. The reference is Gian Luca Sgaggero’s [Monza start line photograph](https://commons.wikimedia.org/wiki/File:Monza_start_line.jpg) (CC BY 2.0). The cameras face different directions. Each pair of coordinates selects the same kind of surface in its own image.

```sh
bun tools/bench/venue-color.ts monza-reference.jpg monza-replay.png \
  'grass:.14,.66:.042,.47:.006' 'asphalt:.87,.87:.80,.85:.017' \
  'sky:.69,.08:.48,.042:.012' 'shade:.28,.29:.161,.102:.009' \
  'white-paint:.12,.962:.347,.544:.003'
```

Each region specifies its reference center, replay center and half-size as fractions of image dimensions. The tool decodes sRGB before averaging and fits one gain per channel with equal weight per patch. For the ungraded capture the fitted gains were 0.788, 0.758 and 0.815. A fresh capture with the fitted grade reduced five-patch linear RGB RMSE from 0.187 to 0.145. The daylight print uses these gains at full strength in dry daylight and fades them with darkness and rain. For a new reference, select matching patches and retain a bright diffuse surface to constrain highlights. A water or tunnel reference needs its own capture and sample positions.

For the water material, capture the dry Monaco preview at 71 seconds with ALB selected and the aerial camera. Sample the open water in Niels Mickers’ [Monaco race-weekend harbour panorama](https://commons.wikimedia.org/wiki/File:Panorama_Monaco.jpg) (CC BY 3.0 NL) with these regions.

```sh
bun tools/bench/venue-color.ts monaco-reference.jpg monaco-replay.png \
  'harbour-water:.714,.518:.289,.593:.006' 'distant-water:.765,.439:.238,.385:.005'
```

The two sampled water regions use the authored normal map and the Fresnel response of a dielectric with IOR 1.333. Adjusting the water column’s color reduced the measured display-linear RMSE from 0.077 to 0.015. Geometry, view angle and surface motion differ between the photograph and replay.
