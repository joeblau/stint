# Prepare one historical 2026 race

Run these commands from the repository root on macOS with the Swift toolchain
and Bun installed. They compile Stint’s existing downloader, rectifier,
trajectory optimizer and pack writer. The native app can stay uninstalled.
Neither a browser request nor a normal web build runs ingestion.

Choose a 2026 circuit ID from [Season2026.swift](../../../apple/Stint/Models/Season2026.swift).
For an existing archive, the following command works offline.

```sh
bun run web:ingest --circuit monaco --archive /path/to/archive
```

Only use the network option for historical data you are authorized to access.
This is the only mode that contacts [OpenF1](https://openf1.org/).

```sh
bun run web:ingest --circuit monaco --download
```

The native client requires a matching race whose scheduled end was at least
30 minutes ago. It spaces requests by 2.1 seconds and retries transient
failures up to three times. It honors numeric
`Retry-After` values and reuses successful historical responses for up to 24
hours in `build/web-library/OpenF1/`. If interrupted, rerun the same command.
Run one ingestion at a time per checkout. A second job exits while the client
lock is held. Access to live or account-only feeds is outside this tool.

## Verify and export

The staged pack is `build/web-library/Replays/2026-monaco.stintpack`.
Keep the entire library private. It contains source telemetry and may contain
cached API responses. The following commands verify it and create a separate
browser export. Choose a fresh destination for `--export`.

```sh
bun run web:ingest --circuit monaco --check
bun run web:ingest --circuit monaco --check --export build/monaco-browser
bun run web:replays --check --out build/monaco-browser
```

You can also append `--export PATH` to an archive or download command.
It runs the existing exporter with the verified library. To export directly,
including several previously ingested races, use the same library root.

```sh
bun run web:replays --stint-dir build/web-library --circuit monaco,monza --out build/browser-library
```

Ingestion verifies an existing pack and reuses it without fetching or replacing
the race. To ingest another revision, pass a new private library such as
`--stint-dir build/web-library-v2` and use that path for later checks and exports.
The tool accepts staging directories under this checkout’s ignored `build/`.
Keep published assets and the app’s Application Support folder separate.

The downloader matches the race weekend, checks location coverage against
recorded laps and rejects incomplete driver feeds. Other drivers may still be
available. Read the final driver count and rectification summary. A race with
no usable feed fails. Before a new pack becomes visible to the exporter, Stint
checks the pack lock, original and optimized data, extras, motion, trajectory
version, circuit identity, and road and racing-line hashes against the
calibrated survey. Individual sources can be missing, including optional
weather or results. This tool omits team radio. Review [data notices](../../../workers/public/credits/notices.txt)
and applicable distribution rights before sharing an export.

## Offline archive layout

Each file contains a JSON array in the [OpenF1 API format](https://openf1.org/docs/).
Place the 2026 race session list at the top level. Use the numeric session key
as the directory name and split both feeds by driver number. For example,
the Monaco test uses session 11299 and driver 16.

```text
archive/
  sessions.json
  11299/
    drivers.json
    laps.json
    position.json
    intervals.json
    stints.json
    location-16.json
    car_data-16.json
```

Include the two per-driver files for each starter. Optional files in the same
session directory are `pit.json`, `starting_grid.json`, `race_control.json`,
`weather.json`, `overtakes.json` and `session_result.json`. Archive mode
never falls back to the network or a prior download cache.

## Local integration test

```sh
bun tools/web-export/ingest/test.ts
```

The test builds a disposable archive from the tracked Monaco lap and synthetic
timing rows. It checks all 23 surveys, rejects insufficient coverage and damaged
packs, verifies reuse and runs the full pack-to-browser export without network
access. The single-driver lap is a test fixture and is discarded with its export.
