# Viewer verification

Install the Playwright browser binaries with `bunx playwright install chromium firefox webkit`. Use `bun run web:e2e --list` for the matrix. Run a focused developer test with `bun run web:e2e --project=chromium-canvas2d-fallback --grep "keyboard controls"`. The development server starts automatically unless `STINT_BASE_URL` is set. Run `bun run web:build` first and set `STINT_PRODUCTION=1` for the production shell. Use a separate output directory via `--output` for concurrent jobs.

All projects use the same browser error guard. The Chromium projects require matching WebGPU, WebGL2 or Canvas2D application telemetry. macOS uses Metal-backed Chromium for the matched scenes. Set `STINT_SWIFTSHADER=1` with `--project=chromium-webgl2-fallback` to test the software adapter. Other hosts use SwiftShader by default for this project. Safari-engine WebKit and Firefox negotiate the backend. The device-loss tests resolve the actual WebGPU lost promise with an unexpected reason and exercise the WebGL loss extension. A deliberate device disposal would be ignored in production. Chromium uses real multipointer CDP input. Desktop WebKit exercises the Safari gesture adapter. Verify actual touch input using the [iPad checklist](ipad-manual-and-remote.md).

## Matched-frame baselines

Use a dedicated Mac and approved local replay fixtures. The visual suite uses historical Monza, Spa, Yas Marina, Miami and Las Vegas plus the Monaco preview. The selector for each shot is a driver and an exact session time in microseconds. Monaco samples ALB near station 1649 m. Spa samples LEC near station 799 m. Yas Marina samples LEC at the surveyed pit underpass low point near −4 m. Monza exports lacking a launch signal receive a deterministic 294 ms test signal with recomputed fixture hashes. This change applies only to the intercepted test response.

```sh
STINT_PRODUCTION=1 bun run web:e2e visual.spec.ts --workers=1 --update-snapshots=missing
STINT_PRODUCTION=1 bun run web:e2e visual.spec.ts --workers=1 --update-snapshots=none
```

Review all twelve 1280×720 PNGs in `goldens/<project>/` before accepting a baseline. Inspect grid contact and reds, tunnel sheltering, Eau Rouge banking, lower-deck clearance, wet asphalt and spray, and floodlight halos against the reference. Record browser version, Mac model, build and pack revisions in the review. Keep changes to approved baselines separate from feature fixes. The threshold is 0.15 per pixel with a maximum differing fraction of 0.015. A missing golden fails release CI.

## Worker preview

```sh
bun run web:worker
cd workers && bunx opennextjs-cloudflare preview --port 8787
```

From another terminal run `bun run web:smoke`. The default target is local workerd. Override it with `STINT_WORKER_URL` to test a staging Worker. For CDN builds use the same `NEXT_PUBLIC_STINT_DATA_URL` at build and verification time plus `STINT_CORS_ORIGIN` for the approved app origin. To rehearse rollback, run the checks against the current staging Worker, switch staging to the previous complete Worker revision, repeat with its asset URL and verify the previous and current releases still resolve in already-open tabs. The smoke test performs no uploads or rollbacks.
