# Stint web developer runbook

Use the repository root unless a command specifies another directory. The [command index](../README.md#root-commands) covers the workspace scripts. Keep local libraries and build credentials outside the public tree.

## Start from a clean checkout

Install Bun 1.4, Node.js compatible with the installed Next.js and Wrangler packages, and the platform libraries needed by Playwright. Python 3 enables the full map exporter. Swift/Xcode and Unreal are optional for ordinary browser development.

```sh
bun install --frozen-lockfile
bunx playwright install chromium webkit firefox
bun run web:check
bun run web:assets
bun run web:test
bun run dev
```

Open [Stint](http://127.0.0.1:20000/stint). The first bake may take several minutes. Check for a 22-driver Monza simulation and a separate opening-laps preview. If port 20000 is occupied, stop the competing dev server before starting a production build. Run `bun run web:build` then `bun run --cwd workers start` for production Next.js. The [native guide](../apple/README.md) covers `bun run mac:stint`, `bun run ipad:stint` and `bun run ipad:stint:sim`.

The [architecture decisions](https://github.com/joeblau/stint/issues/4) determine which subsystem to inspect.

| Decision | What to check |
| --- | --- |
| ADR-1 | Read the scene canvas’s `data-backend` for WebGPU, WebGL2 or Canvas2D. Record renderer errors before switching quality. |
| ADR-2 | The globe and local circuit views use Three.js. Check track coordinates, attribution and imagery in the atlas before diagnosing cameras or TSL lighting. |
| ADR-3 | F1 account handoff opens an external site. Historical OpenF1 downloads use the HTTP proxy. Live transport requires an authorized provider session and a Worker with the `LIVE_HUB` binding. Test the live endpoint in workerd or staging. |
| ADR-4 | Compare the same replay revision and driver at the same clock value across both views. Audit both trajectory outputs against native samples. |
| ADR-5 | Enable sound from a user gesture. Check worklet loading, route recovery, radio ducking and silence on pause. A user-selected soundtrack stays local. |

## Rebuild geometry and maps

```sh
bun tools/web-export/catalog.ts
python3 packages/scene/map/export.py --all-40
bun tools/web-export/venues/index.ts --portable --out=build/portable/data
bun test tools/web-export/venues packages/scene/map
```

The 40 checked-in map extracts carry source arrays. The archive circuits also include calibrated JPEG files and digest metadata. For a source rebuild, follow the [atlas instructions](../packages/scene/map/atlas/README.md) with the local survey cache, then run `bun run web:assets`. This regenerates measured surface overlays and stages the Basis transcoder. Remote XYZ or PMTiles layers are optional. Set `NEXT_PUBLIC_STINT_VECTOR_TILES`, `NEXT_PUBLIC_STINT_SATELLITE_TILES` and the matching `NEXT_PUBLIC_STINT_TILE_CREDIT` at build time only for sources approved for that use. Keep the bundled maps available offline.

Use the [venue guide](../tools/web-export/venues/README.md) for the full local bake. With calibrated Film meshes and the Spa Ardennes set available, run `bun tools/web-export/venues/index.ts --strict --out=build/film/data` and `STINT_VERIFY_FILM=1 bun test tools/web-export/venues`. Meshopt compresses geometry. Basis builds mipmapped KTX2 textures, caching verified outputs under `build/web-ktx2`. A missing platform encoder or mismatched road/contact hash is a failed bake. Check the source survey, mesh pair and asset hashes before retrying.

When dependencies, credits or atlas sources change, run `bun tools/web-export/notices.ts`, review the diff and run `bun tools/web-export/notices.ts --check`. It checks workspace runtime dependencies and their standard dependency trees, supplementary build tools, all 40 source lists, native attribution files and the offline shell entry. Review any newly shipped native binaries, optional packages, third-party data and redistribution terms separately.

## Convert or import a historical race

Use Settings → Data & Storage for browser imports and downloads. Choose the folder containing the pack manifest and data. A converted browser export can also be imported. Keep the original files until verification succeeds. The portable CLI accepts a native pack directory or a replay JSON file and writes a fresh directory.

```sh
bun run web:replays:portable --pack /path/to/2026-monza.stintpack --out build/monza-portable
bun run web:replays:portable --replay apple/races/2026-09-06-monza.json --circuit monza --year 2026 --seconds 90 --out build/monza-sample
bun run trajectory:parity
```

For a Swift reference on macOS, use an existing archive or replace the archive flag with `--download` for authorized historical access. Follow [ingestion](../tools/web-export/ingest/README.md) and [replay export](../tools/web-export/replays/README.md) for supported layouts.

```sh
bun run web:ingest --circuit monaco --archive /path/to/archive
bun run web:ingest --circuit monaco --check
bun run web:replays --stint-dir build/web-library --circuit monaco --out build/monaco-reference
bun run web:replays --check --out build/monaco-reference
bun run trajectory:audit --motion-audit --report build/audit/season.json
```

The default motion audit uses season demos and a Monza fixture. Pass a verified browser export directory after the flags to audit real sessions. For a release, run `bun run trajectory:audit --motion-audit --strict-zero /path/to/approved-export --report build/audit/strict.json`. Strict mode rejects every overlap or kerb excursion. Preserve the native originals and validate experimental `--reoptimize` outputs separately. See the [trajectory guide](../packages/replay-core/trajectory/README.md) for inputs and baseline semantics.

Only include reviewed radio clips with `--radio`. Keep API responses, pack directories, personal recordings and local conversion results private. The default Swift export writes to the served development data folder. Use an isolated test origin for those files. If an upstream request is rate limited, honor its retry delay. Verify the expected year, circuit ID, session key, replay source, digest and clock before comparing results.

## Verify offline behavior

Development shell generation runs before Next dev. The service worker picks up requested lazy chunks as they load. Production builds inventory the immutable JS, CSS and fonts up front. Use production builds for offline acceptance.

1. Inspect `/stint/shell.json`, confirm the expected `dataRoot`, shell version and `/stint/credits/notices.txt`. Check the active worker scope `/stint/` and version query on `sw.js`.
2. Save a replay, wait for completion and inspect Settings → Data & Storage. In browser developer tools check IndexedDB `stint-db-v2` stores `packs` and `blobs`. OPFS files live under `stint/content/<sha256>` when supported. Cache Storage fallback uses `stint-content-v1`. The shell and transient responses have separate caches.
3. Disable networking, reload a saved session, seek across a chunk boundary and check map, timing, audio and Credits. Restore networking and test interrupted download recovery. A partial entry requires resume or a new import from its original folder.
4. For an apparent stale shell, compare the active version, shell description and asset origin. Retry online with an intact previous shell. Inspect quota and content hashes before removing a single broken download. Site-wide storage clearing can destroy imported replays and music. Restrict destructive tests to disposable profiles.

## Test hardware and browsers

```sh
bun run web:build
STINT_PRODUCTION=1 bun run web:e2e
```

Use a separate server terminal for `bun run --cwd workers start`. Benchmarks require a full 22-driver historical Monza session. Run `bun run web:bench` and `bun run web:bench --webkit` sequentially on the Mac. To serve the production viewer to Safari on the same private LAN, supply a trusted HTTPS certificate containing the Mac’s LAN address. Keep the private key outside this repository.

```sh
STINT_LAN_IP=192.168.1.42 STINT_TLS_CERT=/private/path/lan.pem STINT_TLS_KEY=/private/path/lan-key.pem bun run web:bench:ipad
bun run web:bench:check
```

Open the printed URL on the physical iPad, tap Start and leave Safari foregrounded. Save traces alongside the JSON and Markdown under `build/bench/`. Follow the [device procedure](../workers/tests/e2e/ipad-manual-and-remote.md) and [benchmark guide](../tools/bench/README.md). Short runs and simulator captures are development evidence only.

## Stage a release

Build and test a local Worker first. Keep one terminal open for preview.

```sh
bun run web:worker
bun run --cwd workers preview
```

From a second terminal run `bun run web:smoke` against workerd on port 8787. Use `STINT_WORKER_URL` if the local URL differs. Workers serve the allowlisted `workers/.open-next/release` tree. Avoid deploying the original development public folder.

For CDN delivery use the [cutover checklist](CUTOVER_CHECKLIST.md). First run `bun run web:bundle` or explicitly supply `--approved-replays /path/to/cleared-export`. The default includes no personal replay data. Copy the 24-character revision from the output. Validate locally with `bun run web:deploy:r2 --revision "$REVISION"`. The signed R2 uploader needs `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `STINT_CDN_ORIGIN` and `STINT_APP_ORIGIN` in the release process. Keep credentials server-side. The two origins are HTTPS URLs without trailing slashes or a revision.

The release operator first publishes the immutable revision and verifies its marker. Only then build the shell with `NEXT_PUBLIC_STINT_DATA_URL` and bind `STINT_DATA_URL` to the same URL. Record the Worker version UUID and asset revision together. On incidents collect the failing URL without credentials, version pair, backend, network response and GPU errors. Freeze promotion. For a broken revision follow `bun run web:rollback` in the checklist. For rate limiting suspend new downloads and preserve offline sessions.
