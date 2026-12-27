# Stint

Stint is a browser-based race viewer. Pick a circuit on the season globe, follow a driver on the map and switch to an onboard camera without losing your place. The repository includes a 2026 season snapshot, 40 circuit maps, 23 season venues and a short Monza preview. Full historical sessions and live timing need separate data.

**[Open Stint locally](http://127.0.0.1:20000/stint)** after starting the server below. [Download for Mac](https://github.com/joeblau/stint/releases/latest/download/Stint-macOS.zip) remains available during the web beta (macOS 15+, unsigned).

Use Bun 1.4.4 to match the web QA environment.

```sh
bun install --frozen-lockfile
bun run dev
```

Open the [calendar](http://127.0.0.1:20000/stint/calendar) or [try a paused Monza simulation](http://127.0.0.1:20000/stint/race/2026/monza?source=demo&driver=LEC&t=92.5&paused=1). Space toggles playback, arrows seek, F follows the selected car and C changes cameras. The Mac download page lives at `/stint/mac`.

## How the viewer fits together

- [workers](workers/) hosts the Next.js viewer, React HUD, audio worklets, offline storage and OpenNext Cloudflare Worker.
- [packages/replay-core](packages/replay-core/) owns time, race sampling, timing, trajectories and the circuit catalog. [packages/scene](packages/scene/) renders the globe, map, cars and venues with Three.js.
- [tools/web-export](tools/web-export/) prepares assets, converts historical races and stages releases. [tools/bench](tools/bench/) measures browser performance.
- [apple](apple/README.md) contains the SwiftUI Mac and iPad apps and native replay reference. [unreal](unreal/) contains the venue surveys and film pipeline. [telemetry](telemetry/README.md) remains a standalone OpenF1 normalization and audit workspace.

The [migration design](https://github.com/joeblau/stint/issues/4) uses Three.js WebGPU and TSL with WebGL2 and simplified Canvas2D fallback (ADR-1). The globe and map share the rendering stack (ADR-2). Historical downloads and live transport stay separate from the external account handoff (ADR-3). Portable motion fitting and collision audits compare against native references (ADR-4). A 48 kHz Web Audio graph mixes the synthesized power unit, ambience, soundtrack and radio (ADR-5). See the [issue-by-issue migration status](docs/WEB_MIGRATION_STATUS.md), [developer runbook](docs/WEB_RUNBOOK.md) and [release gates](docs/CUTOVER_CHECKLIST.md) for build and verification requirements.

## Root commands

Run each script with `bun run <script>` from the repository root.

| Script | Purpose |
| --- | --- |
| `dev` | Start the workspace development server on port 20000. |
| `web:assets` | Refresh the catalog, maps, fleet, venues, audio and preview assets. |
| `web:ingest` | Prepare a historical pack with the Swift pipeline. |
| `web:replays` | Export or verify native replay chunks on macOS. |
| `web:replays:portable` | Convert a native folder or JSON with Bun. |
| `trajectory:audit` | Audit replay poses for collisions. |
| `trajectory:parity` | Compare browser playback with the native Monza fixture. |
| `web:check`, `web:test` | Type-check the web workspaces, verify attribution and run unit and exporter tests. |
| `web:e2e` | Run Playwright against browser and fallback projects. |
| `web:build`, `web:worker` | Build Next.js or stage the OpenNext Worker and public shell. |
| `web:smoke` | Test an already running Worker on port 8787. |
| `web:bundle` | Stage a versioned asset bundle under `build/web-release`. |
| `web:deploy:r2`, `web:rollback` | Validate a release or an existing rollback target. Publishing and rollback require explicit flags. |
| `web:bench`, `web:bench:ipad`, `web:bench:check` | Capture Mac or physical iPad reports and compare with budgets. |
| `mac:stint`, `ipad:stint`, `ipad:stint:sim` | Build and launch native apps with Xcode. |

See [source and license notices](workers/public/credits/notices.txt) before distributing any assets or replay. The same notices are available offline through Settings → Credits.
