# Replay ground contact checks

The offline sweep compiles the same `StintContact::Surface` used by the macOS renderer. It needs the road, bank and contact files from the same build as the app. Use `Content/SpaSurvey` for Spa and `Content/FilmRoads` for the other venues. These tests do not require a running editor or change the recordings.

From the repository root, run the small, independent solver fixtures first.

```sh
tool=unreal/StintUE5/Scripts/ContactQA
work=build/fix-audit/dynamics
mkdir -p "$work"
clang++ -std=c++17 -O2 "$tool/test_surface.cpp" -o "$work/test_surface"
"$work/test_surface"
```

## Recorded sessions

The Swift exporter reads the same replay store, formation model, racing line and motion interpolator as Stint. Each driver is included between their first and last telemetry samples while the host considers them on the track or in the pits. It reads an opening-lap pack when a full recording is absent. Metadata distinguishes these cases. To test a short list of venues, append their IDs to both commands.

```sh
CONTACT_HZ=6 CONTACT_JOBS=2 "$tool/export.sh"
uv run "$tool/check.py" --mode session --retain --jobs 1
uv run "$tool/lifts.py" --mode session
uv run "$tool/transitions.py" --mode session
uv run "$tool/coverage.py" --mode session
```

The default rate samples every 6 Hz motion key. Increase `CONTACT_HZ` to check intervening interpolated frames. The exporter verifies repeated positions after a random-access seek every 45 s. The C++ wrapper additionally compares the moving station cache with a fresh, full 3D station search every 2 s. The wrapper mirrors the engine’s bank interpolation in metres, so a sub-millimetre discrepancy against the centimetre interpolation in Unreal is possible.

The exporter writes a metadata file and a compact binary array per track to `build/fix-audit/dynamics/session`. For another location set `CONTACT_OUT` and pass the same path as `--input`. A row is 13 little-endian 32-bit words. The first four are unsigned integers for sample tick, three-letter driver identifier, pit flag and host road station. The rest are floats for east, up, south, heading, grade, steering, speed, dive and roll. Angles use radians, positions use metres and speed uses metres per second.

## Matched replay controls

Use the audit’s 4096-byte bridge frame recordings for a matched comparison. The last command also requires the packaged helper's `-StintContactLog` output for the three controls at the recorded tick and ±0.1 s, each in both quality modes.

```sh
uv run "$tool/check.py" --mode clip --input build/reframe-2026/packets --retain
uv run "$tool/lifts.py" --mode clip
uv run "$tool/transitions.py" --mode clip
uv run "$tool/coverage.py" --mode clip
uv run "$tool/runtime.py" --controls-only
uv run "$tool/runtime.py" --logs build/fix-audit/visual/after
```

The replay controls keep the original input fixed to isolate the engine changes. The recorded-session pass exercises current Swift placement too. Checks use each venue’s actual road survey and all visible cars in a packet. A physical car’s alias in the packet can differ from the driver identifier in session data.

## Interpretation

Each run creates `results/clip` or `results/session` beneath the output folder. Read `summary.csv` for aggregate counts and the per-venue JSON files for the solver and asset digests, telemetry coverage and signed percentiles. Pass `--resume` to reuse matching input and solver results. Use `--content` to select another staged Content directory. Repeat the Swift export for affected circuits after changes to the host, recordings, road, bank or pit lane.

- Negative gap indicates penetration. Positive gap indicates lift. Wheel gap uses the limiting point at the tread centre or either shoulder after the bounded suspension adjustment. Floor gap uses the lowest supported underside probe after load, pitch and roll.
- Missing wheel support and missing floor support are counted separately. They never enter the gap percentiles as zero. Terrain beyond the sampled asphalt, pit and kerb layers remains outside this test.
- `host_off_1m` and `host_off_1800mm` count non-pit car positions whose incoming height differs from the host’s road station by more than 1 m and 1.8 m respectively. The pit lane uses its own height reference. These checks catch invalid replay interpolation before the solver corrects the pose.
- `<circuit>-events.csv` groups contiguous samples by driver, wheel or floor, event type and pit flag. It records unsupported points, wheel excursions over 10 mm, any floor penetration and pit visits. Each run lasts its sample count divided by its rate, so a single flagged sample spans one nominal sample interval. A pit visit means a continuous run of detected pit poses and can differ from the count of recorded stops.
- `--retain` saves result arrays with columns for projected station, bank-adjusted base, fitted height, pitch and bank, supported wheel mask, floor probe count, minimum floor gap, four wheel travels, four wheel gaps and repeated-seek height and angle differences. The order is front left, front right, rear left, rear right.
- `lifts.py` independently samples the triangles below the fitted tyres and floor whenever a supported wheel lifts more than 10 mm. `lifts.csv` and `lift-samples.csv` flag a kerb or pit surface within 12 mm of any probe, in that order of precedence. Remaining samples are split by whether all four tyres have local support. These categories describe nearby geometry and cannot establish why the tyre lifted.
- `all_four_gt10` and `all_four_gt50` count poses with all four tyres simultaneously clear by more than 10 or 50 mm. `all_four_peak_mm` reports the largest minimum tyre gap among those exceeding 10 mm, or zero if there were none. Check the corresponding floor gap to identify a car resting on the underside.
- `transitions.csv` and `transition-events.csv` compare consecutive fitted heights. A step exceeds 0.35 m plus 20% of the horizontal travel. A cut would imply at least 150 m/s of horizontal movement and gets its own category. Review these events for deck switches, pit transitions and source discontinuities. These thresholds only select frames for inspection.
- `coverage.csv` lists the longest unsupported interval in each category and separates recorded pit stops from runs of geometry-based pit flags. `longest-unsupported.csv` includes the driver, time, speed range and location. An unsupported point has no local survey triangle. Its actual gap is unknown.
- `runtime.csv` compares matching release logs and offline poses. Matching signed gaps do not establish the final rasterized road height or tyre appearance. Always inspect the matched screenshots for the same frames.
