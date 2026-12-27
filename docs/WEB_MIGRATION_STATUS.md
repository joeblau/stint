# Web migration status

[GitHub epic #4](https://github.com/joeblau/stint/issues/4) and its 46 children cover the move from the native apps to the web viewer. This is the local implementation and verification record for 26 December 2026. Keep the native downloads available through beta. Use the [runbook](WEB_RUNBOOK.md) to reproduce a build and the [cutover checklist](CUTOVER_CHECKLIST.md) before promoting a revision.

## What remains before release

- **#4 and #22–24** require zero car overlaps. The 23 simulated fields pass. The original 7,314-second Monza recording has 175 instantaneous overlaps, 414 swept map overlaps and 375 swept venue overlaps. The separate full refit reduced these to **19, 46 and 41**. It still fails strict acceptance. The source lacks recorded speed for the line and kerb statistics. Only the first 90 seconds of the refit reached zero in both pipelines. The standard regression gate compares imported native motion with its historical baseline. Passing that gate alone cannot establish zero collisions. Keep the original packs intact for comparison. The full historical season still requires a 60 Hz audit.
- **#14–19 and #26–33** need native visual review. The camera handoff uses a still frame and a short fade between scene owners. It can change pitch or framing across the transition. The portable assets have lower detail than a local film build. Some archive features have no survey data.
- **#20–21** need a real live session with an entitled OpenF1 account, real reconnections and a full browser download and reload. Signing in on the official F1 site opens a separate page. Stint has no access to that site's credentials. Live timing accepts a separate OpenF1 token and does not implement direct F1 Live Timing sign-in, SSO or token renewal.
- **#40–44 and #48–49** require physical iPad Safari, Bluetooth and output switching, sustained performance and native sound comparisons. Desktop WebKit and short development runs cannot establish these results.
- **#46 and #50** require a deployed staging version, measured Worker memory, actual CDN range and CORS checks, a timed rollback rehearsal and approval to distribute the selected assets. Local preview, mocks and automated notices checks cover only part of this work.

## Implementation by issue

| Issues | Web implementation | Checks and limits |
| --- | --- | --- |
| #5, #9 | `packages/scene/core`, `world-stage.ts`, `race-host.ts` and `cars` share a Three.js GPU canvas and instanced fleet. Device loss retries at low quality and can fall back to a simplified 2D map. | Recovery, lifecycle, aliases, steering, compression and texture fallback tests. Actual adapter behavior varies by browser. |
| #6–8 | `packages/replay-core` and `workers/lib/{player,useSession,navigation}` provide the season, 40 surveyed circuits, deterministic demos, dual clock, timing, telemetry estimates, solar lighting and layout tokens. | Unit coverage includes startup links, season paths, aliases, delayed starts, seek cancellation, negative offsets and timing on rewind. Archive circuits open in map mode. |
| #10–14 | `packages/scene/globe`, `camera` and `workers/components/CalendarView.tsx` implement the globe, pin clustering, jet, schedule, month browser, search and track flyover. | Camera and calendar tests cover redirect, looping, reduced motion and keyboard selection. Calendar and race transfer ownership of the shared canvas. |
| #15–19 | `packages/scene/map` draws the local vector atlas, buildings, aerials, measured surfaces, fleet, pack offsets and follow controls. | All 40 maps have local data. Surrounding XYZ or PMTiles coverage needs an attributed provider. Only Miami supplies measured sector-edge geometry. Follow initially enables tilt and heading lock. Both can be changed while following. |
| #20–21 | `workers/live-relay`, `workers/lib/sync` and `packages/replay-core/live` provide WebSocket and SSE transport, delayed playback and historical downloads. | Mock transport and cancellation tests, plus public Monaco and Monza alignment samples. Live classification, tyre, pit and lapped-gap coverage is incomplete. Rewind covers locally received data. Missing optional streams generate a saved warning. |
| #22–24 | `packages/replay-core/trajectory` and `tools/web-export/replays` implement fitting, traffic optimization, parity and swept collision checks. | TypeScript runs in an import worker. Forward and reverse Monza checks cover 660 samples. The Austin interpolation fix cleared a full quarter-second scan and two short swept windows. Full historical checks remain open. |
| #25, #45 | `tools/web-export/replays/portable.ts`, `workers/lib/offline` and `workers/public/sw.js` support folder and native pack imports, storage, verification, partial downloads and offline replay. | Chromium and WebKit tests cover playback offline, corruption, resumption and byte ranges. Storage quota and eviction remain browser-controlled. |
| #26–28 | `tools/web-export/venues` and `packages/scene/terrain` provide Meshopt and KTX2 assets, materials, road contact and chassis banking. | All 23 portable and full-film bundles round-tripped locally. Full film regeneration needs local art and survey inputs. Texture accounting estimates resident memory. |
| #29–33 | `packages/scene/venue` implements sky, lights, postprocessing, rain, sparks, spray, five broadcast cameras, orbit and eight-cut films. | Film and clearance tests cover 23 venues. Rendering tiers scale effects to the active backend. Native image and frame-time comparisons remain open. |
| #34–39 | `workers/components` provides onboarding, settings, standings, telemetry, transport, race control, inspector and weather. | Current replay time governs flags, retirement and standings. Explicit retirement events use synthetic fixtures. Chromium and WebKit rendered the conic gauge gradients. Banner timing and full accessibility parity still need review. |
| #40–44 | `workers/lib/audio` provides engine worklets, spatial ambience, the bundled score, custom music, team radio and arbitration. | Both transport paths were exercised in Chromium and Firefox. WebKit exercised MessagePort. The sampler targets the supplied score, custom music uses IndexedDB, and some spatial cues are inferred. A closed audio context can restart music or end a radio clip. |
| #46 | `workers/worker.ts` and `tools/web-export/{release,deploy-r2,smoke}.ts` stage the OpenNext shell, signed immutable assets and version rollback. | Public demo staging excludes local packs. Run the release checks with an explicit approved input for distribution. A rollback requires an exact Worker version and asset binding. |
| #47 | `packages/scene/map/archive.ts` and the archive exporter cover the other 17 circuits. | Map-only. Present-day OSM and Sentinel-2 imagery can differ from the historic layout. No archived pit-lane features were supplied. Sakhir, Jacarepaguá, Estoril and Indianapolis also lack measured kerb strips. |
| #48–49 | `workers/tests/e2e`, `tools/bench` and `.github/workflows` cover five desktop browser configurations, matched frames, memory, seeks, pacing and remote iPad runs. | Twelve web reference frames span two GPU backends and six scenes. Monza injects a test light signal and retains the supplied single-file grid. Approval against the native two-wide start remains open. |
| #50 | `tools/web-export/notices.ts`, Settings credits, the runbook and the cutover checklist cover attribution, verification and release operations. | The notice checker detects missing credits and dependency drift. It cannot grant redistribution rights. |

## Local verification

Type checking, attribution checks and 283 tests passed with the optional film round-trip enabled. The production build passed routing and API checks in local workerd, including each of the 220 shell URLs. The local release verifier checked 588 assets in revision `40dd8d5cc32595ca6e3ebf4d`. Its replay index was empty. No personal replay or radio recording was staged.

Focused browser tests passed on Chromium WebGPU, forced WebGL2, Canvas2D, desktop WebKit and Firefox. The full five-project matrix still needs a release run. The browser runs covered shared canvas identity, two device losses, 12 map and venue round trips, a delayed venue response while playback continued, offline credits and gesture break-out. Six WebGPU and six WebGL2 frames matched the reviewed browser baselines at unchanged thresholds. The two Miami images were updated after interpolation and texture-streaming changes. Four WebGPU references were refreshed after correcting asphalt and building texture sampling during loading. The 90-second native reference comparison recorded 660 forward and reverse driver samples with maximum errors of 1.29 cm on the map, 0.53 cm in the venue and 0.189° in heading.

The following numbers come from two 60-second Chromium WebGPU development runs on a shared Mac under a 20 Mbps link and 50 ms simulated latency. The second run defers calendar assets and detailed model loading. It also collects actual audio processor spans via the Chrome DevTools Protocol.

| Metric | Earlier build | Updated build | Release target |
| --- | ---: | ---: | ---: |
| Interactive map | 3.08 s | 2.41 s | ≤ 4 s |
| First chase frame | 4.20 s | 3.11 s | ≤ 8 s |
| Initial bytes | 8,149,196 | 3,899,588 | < 5,242,880 |
| Frame interval p95 | 16.8 ms | 16.7 ms | ≤ 18 ms |
| Frames over 50 ms | 4 | **1** | 0 |
| Cached seek p95 | 51.7 ms | 51.6 ms | < 100 ms |
| Pipeline count change after ten venue changes | −1 | **+2** | ≤ 0 |
| JavaScript heap growth | 1.27% | 1.06% | ≤ 10% |
| Audio underruns | 0 | 0 | 0 |
| Peak worklet time | Unavailable | 1.38 ms | < 1.5 ms |

The second run had a 200 ms frame and ended with 82 pipelines after starting with 80. Other measured GPU resource counts showed no growth. Investigate the long frame and repeat the full memory test before cutover. A two-pipeline difference alone cannot establish a persistent leak.

## Reproducing the checks

Start with the clean checkout instructions in the [runbook](WEB_RUNBOOK.md). On the authoring Mac, enable the extra film round-trip test with `STINT_VERIFY_FILM=1 bun run web:test`. The regular suite checks the portable bundles without those local inputs.

```sh
bun run web:check
bun run web:test
bun run trajectory:parity
bun run trajectory:audit --motion-audit --report build/trajectory/ccd.json
bun run web:worker
```

The last command prepares both the browser build and the public Worker. Use a server started from that build for the [browser matrix](../workers/tests/e2e/README.md). The regular [benchmark](../tools/bench/README.md) requires provisioned historical replays. Keep private packs off the public Worker. A clean checkout has only the short Monza preview and simulated fields.

Use the following command on a release-candidate replay directory. The original fixture is deliberately preserved for parity checks.

```sh
bun run trajectory:audit --motion-audit --strict-zero /path/to/approved-export --report build/trajectory/strict.json
```
