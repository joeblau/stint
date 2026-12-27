# Portable trajectories

The offline converter runs rectification, traffic matching, fitting and binary encoding inside its dedicated worker. Terminating that worker cancels the rebuild. The same TypeScript modules run under Bun without a browser, Xcode, a GPU or a shared-memory requirement.

- `rectify` accepts version 1 race data. It returns a clean copy and a per-driver report. `inspectFile` classifies JSON or an already parsed raw or saved replay without throwing.
- `optimize` accepts rectified data, a versioned survey and optional race extras. It preserves a prepared version 2 replay by default. Pass `--reoptimize` to the portable exporter to build a separate revision. The optimizer samples in SI units at 5 Hz, uses bounded lane ordering and swept SAT passes, then checks the fitted curves at up to 60 Hz. The solver has finite iteration limits. Run the independent audit before promoting a revision.
- `ReplayMotion` prepares one driver's immutable sampling index. Supply `optimizedTrajectory: true` for version 2 poses. Times are seconds, heading is clockwise in degrees from north, yaw rate is radians per second and odometer values are meters. The binary archive stores little-endian doubles and four doubles per control. Restoring an archive requires the original recording. The offline cache keys include the source digest and survey versions.
- `TrackFrame` projects ground fixes in east/south meters and returns signed right-positive offsets. The catalog exporter verifies canonical line, road and bank inputs. Missing line data uses a periodic constrained curvature solve.

### Final clearance

The portable exporter and the raw audit share the same session builder. Fresh fits run a 60 Hz contact check before chunk encoding. A smooth lane change solves most passes. For remaining conflicts the solver also adjusts distance along the surveyed road for up to two seconds on each side of a contact. It alternates sweep direction to account for cars entering and leaving a group. It preserves hidden cars, pit routes, other decks and stationary fixes beyond the asphalt.

The final correction can move a car by up to 6.65 m longitudinally. The lateral allowance is 2.4 m for a moving pair and up to 3.2 m when one car cannot move off the shoulder. The correction tables limit changes to 5.5 m/s longitudinally and 3.2 m/s laterally. These are limits on corrections to the fitted trajectory. Every seek interpolates the same immutable tables. Existing prepared recordings bypass the planner unless explicitly reoptimized.

The independent audit still evaluates the 5.6 × 2.0 m chassis through both playback paths. A collision-free map does not guarantee an overlap-free venue or correct interpolation after binary encoding. Verify the exported directory separately.

## Verification

Run from the repository root.

```sh
bun test --timeout=90000 packages/replay-core/trajectory tools/web-export/replays/{audit,ccd}.test.ts
bun run trajectory:parity
bun run trajectory:audit --motion-audit --report build/trajectory/ccd.json
bun run trajectory:audit --motion-audit --circuit monza --diagnostics apple/races/2026-09-06-monza.json
bun run trajectory:audit --motion-audit --strict-zero --reoptimize --circuit monza apple/races/2026-09-06-monza.json
bun run web:replays:portable --reoptimize --out build/refined
bun run trajectory:audit --motion-audit --strict-zero build/refined --report build/trajectory/refined.json
bun run trajectory:audit --motion-audit workers/public/data/replays --report build/trajectory/local-season.json
```

The default audit uses the 23 three-lap demo fields, the full native Monza recording and a separately re-fitted 90-second Monza opening. The original fixture contains known historical overlaps and lacks measured speed. Its zero eligible moving samples mean line and kerb metrics cannot establish adherence. The original and refined fixtures are excluded from the 23-survey median. The refined opening and demo fields require zero collisions and zero kerb excursions. Historical packs use the per-circuit upper bounds in `tools/web-export/replays/ccd-baselines.json` from the native trajectory audit. The four values are instantaneous map overlaps, swept map overlaps, swept venue overlaps and kerb excursions. The venue must never add collisions. A full season also requires median line adherence of at least 98% and median mean error at most 5 cm.

Use `--motion-audit --strict-zero` before promoting a candidate. Any instantaneous overlap, swept map or venue overlap, or kerb excursion fails the gate with exit status 1, including counts inside the native regression bounds. The report still records every selected race. The original Monza archive is expected to fail this check. For a single JSON or `.stintpack` file, `--reoptimize` refits its full duration in memory before auditing and always uses zero bounds. For an exported directory, run the portable exporter into a separate location first.

Supply the local replay directory containing `index.json` to audit historical chunks. The runner checks asset hashes and adjacent chunk overlap bytes before replaying frames through the browser decoder. It reads year-prefixed entries as well as the default 2026 files. The `--circuit` filter selects that circuit across every included year. Each complete season is evaluated separately. Reference snapshots are tested independently by `trajectory:parity` in both seek directions. The checked-in Swift snapshots cover the first 90 seconds of Monza. Additional reference directories can be verified with `bun packages/replay-core/history/tests/parity.ts REFERENCES PACKS`.

This implementation uses one worker per import. It does not require or currently use a separate Rust/WASM SIMD kernel. The in-memory traffic solver currently accepts up to 2.5 million driver ticks. The canonical race archive and the original web chunks stay unchanged during audits.
