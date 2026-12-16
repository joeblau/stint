# Replay investigation at handoff

[Before](before.csv) and [after](after.csv) compare 33 sampled laps from 23 rounds. IDs encode venue, driver number and lap. The Swift harness evaluated the motion interpolator at 120 Hz, producing 338,844 measured frame intervals. It used relative OpenF1 positions in decimetres converted to metres and time-aligned speed. It bypassed full race import, rendering and display presentation.

Across the 32 ordinary laps, the median of per-lap 95th-percentile spatial jerk fell from 198.27 to 123.35 m/s³, a 37.8% reduction. Across all 33 laps, intervals exceeding 110 m/s fell from 166 to zero. This is a discontinuity check, not validation of the real racing line.

Hungaroring, driver 16, lap 58 had 315 samples and 26 distinct XY fixes. The test aligned the open circuit to these fixes separately. A speed integral constrained by the ordered positions replaced long holds and jumps. The inferred path removed 162 extreme intervals on this lap. The exact line and corner timing remain unknown. Production alignment can reject severely degraded laps before this stage.

## Existing work left in the workspace

- The Swift changes in `apple/Stint/Models` cover sparse-fix recovery in ReplayRectifier and ReplayMotion, spike correction, short curved gaps, symmetric smoothing, acceleration and yaw constraints, and motion cache version 3. New imports can replace positions during rectification. Retain the raw source separately. Earlier cleaned bundles can lack the old speed ticks needed for recovery.
- The camera work in `apple/Stint/Miami` uses replay time to smooth external views across seeks. DisplayClock and the Unreal bridge can request up to 120 Hz on compatible screens. Map playback retains its own cap. The matching Unreal source is `unreal/StintUE5/Source/StintUE5/StintMode.cpp`.
- 33 focused tests passed **before** the last sparse-feed changes. The later full test run and renderer profiling were stopped on handoff. The final source has not been verified end to end. The earlier release build predates those last changes. A heavily loaded run missed the frame budget. There is no sustained 120 fps result. A 120 Hz display requires a new frame every 8.33 ms, including render, readback and presentation.
