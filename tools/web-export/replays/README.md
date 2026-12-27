# Replay exporters

The browser reads a small manifest plus one 30-second interval at a time. Both the map and the venue use the same driver order and microsecond clock. The browser worker and portable Bun CLI share the TypeScript trajectory solver and Wire v1 encoder. The Swift exporter remains available for independent reference frames.

## Portable export and import

Start in the repository root with Bun installed. Prepare the local survey data, then use a fresh output directory. These commands reproduce the Monza parity check without a Swift toolchain.

```sh
bun run web:assets
bun run web:replays:portable --seconds 90 --out build/portable-monza
bun tools/web-export/replays/audit.ts build/portable-monza
bun packages/replay-core/history/tests/parity.ts tools/web-export/replays/fixtures build/portable-monza

# Convert a locked native bundle with its verified local radio
bun run web:replays:portable --pack ./2026-monza.stintpack --radio --out build/portable-full

# Repair and optimize a raw RaceReplay JSON for another season
bun run web:replays:portable --replay ./session.json --extras ./extras.json --circuit monza --year 2025 --out build/session
```

The CLI verifies the native lock and all original stream digests. It ignores the optional Apple motion cache by default and regenerates portable curves. Add `--strict-motion` to verify the original motion checksum too. Use `--reoptimize` to force refinement from the verified raw copy. That changes the trajectory and can change parity with a native fixture. The command stores original bytes under `build/bronze/<key>/<sha256>/raw_replay.json`. Keep this archive private. Deploy only the audited output directory, subject to the source data's redistribution terms. The public encoder strips remote clip URLs and includes local clips only with `--radio`.

In **Settings → Data & Storage**, choose the portable CLI output directory or a single folder containing a web manifest and chunks. For native `.stintpack` directories from the Mac `OpeningLaps` folder, select **Save as opening laps** to keep the preview separate from the full race. Native packs can also verify the original `motion.bin` checksum before regenerating motion.

Confirm the preview to verify and save the files. Imported data stays on the device. The first save also needs the app shell and matching public map, venue, car and audio assets. If storage is reclaimed, reselect the folder to repair an imported copy. A private missing file returns HTTP 409 without a network retry.

## Native reference export

A clean checkout includes a portable [Monza preview](fixtures/monza/) with the first 90 seconds, 22 drivers and native reference frames. The web asset preparation step installs that preview if no local replay index exists. Bun runs the browser tests on any supported platform. To create native references, use macOS with Xcode's Swift compiler. Run these commands from the repository root.

```sh
# Verify the checked-in preview without Swift
bun tools/web-export/replays/audit.ts tools/web-export/replays/fixtures
bun test tools/web-export/replays packages/replay-core/history

# Prepare full Monza from the repository JSON
bun run web:replays

# Convert locked 2026 race packs already installed by Stint
bun run web:replays --library

# Optionally include verified, locally available team radio
bun run web:replays --library --radio

# Convert a single pack, or use another Stint library and a separate output
bun run web:replays --pack ./2026-monza.stintpack --out build/single-replay
bun run web:replays --stint-dir build/web-library --circuit monza,miami --out build/two-races
```

The default destination is `workers/public/data/replays/`. Treat local exports as private. Files there are available to anyone who can reach the development server. Use `--out` to keep conversions outside the web root and keep personal packs and clips out of source control and public deployments. The exporter removes remote radio URLs and includes local audio only with `--radio`.

`--library` reads `~/Library/Application Support/Stint/{Replays,OpeningLaps}/2026-<id>.stintpack`. A full replay takes priority over opening laps. The converter verifies the lock, source checksums, native trajectory version and survey hashes. Each successful export replaces only the generated directory for its circuit after validating a complete staged copy. Other valid circuit exports stay in the index. A failed conversion reports an error, leaves existing circuit files in place and excludes the failed circuit from any newly written index.

The repository Monza JSON has position and heading data. The converter prepares its trajectory in memory. A locked pack can also provide pedal inputs, engine speed, DRS, race control, weather, pit stops, timing and radio. Missing telemetry remains absent for the browser's estimator.

## Validate and reproduce

```sh
# Validate the default local output against native metadata and source geometry
bun run web:replays --check

# Decode all published assets using the browser readers
bun tools/web-export/replays/audit.ts

# Require all 23 circuits for a full local season
bun tools/web-export/replays/audit.ts --season

# Generate an independent preview and compare every byte
bun run web:replays --fixture --out build/monza-reference --workers 1
diff -rq tools/web-export/replays/fixtures build/monza-reference
bun packages/replay-core/history/tests/parity.ts build/monza-reference

# Refresh the tracked preview after changing the renderer or wire format
bun run web:replays --fixture
```

For targeted parity testing add `--reference` to any conversion and use an independent output directory. The resulting `reference.json` records direct Swift evaluations at off-grid times, chunk boundaries and the end. It is test data outside the manifest. `--seconds N` with `--out` limits an export to the opening N seconds. `--workers N` controls concurrent chunks. The optimized Swift executable is cached under `build/web-tools/`.

## Format

[Wire.swift](Wire.swift) and the [browser wire definitions](../../../packages/replay-core/history/wire.ts) specify version 1. `index.json` maps a circuit ID to `historical` or `preview`. Each circuit's `manifest.json` records the source, survey signatures, drivers, optional film, replay clock and asset inventory. Its revision is the SHA-256 of the sorted-key native manifest with an empty revision field. Each asset has a path relative to the manifest, a byte count and a SHA-256 checksum. Portable files are capped at 25 MiB. A radio pack can include up to 40 verified clips.

- **Poses** use little-endian, time-major rows of sixteen Float32 values per driver. Map and venue coordinates share the native local metre scale. Headings are clockwise radians from north. A 10 Hz cubic grid has 11 extra samples at either end for independent seeks and speed estimates. Negative gap and interval values represent whole laps.
- **Fast changes** use a sparse trailer. Each detail record contains its base row number and nine interior poses at 10 ms intervals. For abrupt native collision corrections, a second trailer contains the detail record number times ten plus its subinterval index and nine interior X/Z pairs at 1 ms intervals. Both keys are little-endian UInt32. The browser can address each refinement directly.
- **Telemetry** starts with a UInt32 offset table and then 28-byte driver-major records. The first represented microsecond of each native timestamp is stored as Float64. This keeps gear, position and DRS steps in order without truncating long races. Missing float channels use NaN and missing integer channels use -1.
- **Extras** keep native event times in seconds, per-driver timing crossings and optional starting lights. A full export retains post-finish events even if the last vehicle fix precedes them. The portable audit checks survey and asset hashes, pose and telemetry overlap at every seam, radio inventory and unexpected files.
