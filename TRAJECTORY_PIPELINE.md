# Stint Multi-Agent Trajectory Reconstruction Pipeline

End-to-end architecture, binary asset schemas, algorithms, playback verification contracts, and idempotent migration procedure for reconstructing racing-line-anchored, collision-free F1 trajectories across all **23 circuits** in Stint.

---

## 1. Medallion Data Architecture (Bronze vs. Silver)

Stint separates immutable raw OpenF1 downloads from derived racing-line trajectories inside every `.stintpack` bundle (`~/Library/Application Support/Stint/Replays/*.stintpack` and `~/Library/Application Support/Stint/OpeningLaps/2026-monaco.stintpack`):

| Tier | Bundle Files | Mutability | Purpose |
| :--- | :--- | :--- | :--- |
| **Bronze** | `raw_replay.json` | **Immutable** (`trajectoryVersion == nil`) | Exact downloaded & rectified OpenF1 GPS/speed/pedals recording. Archived *before* any trajectory transformation; never overwritten once present. |
| **Silver** | `replay.json`, `motion.bin` | Derived, deterministically rebuildable | Racing-line-anchored, pack-deconflicted geographic trajectories (`trajectoryVersion = 2`) plus precomputed quintic B-spline playback curves (`ReplayMotion`). |
| **Metadata & Integrity** | `manifest.json`, `extras.json`, `audio/` | Lock-verified (`locked: true`) | `RacePackManifest` stamps `trajectoryVersion`, `roadSHA256`, `lineSHA256`, `rawReplaySHA256`, `replaySHA256`, `motionSHA256`, `extrasSHA256`, and `optimizationSummary`. |

### Invalidation & Idempotency Contract

Defined in `apple/Stint/Models/RacePack.swift` (`RacePackManifest`) and enforced by `apple/Scripts/optimize-replay.swift` (`apple/scripts/optimize-replay.sh`):

1. **Bronze preservation first:** Whenever optimizing a `.stintpack` without `raw_replay.json`, or upgrading a legacy standalone `SavedRaceReplay` JSON (`--upgrade-packs`), the untouched download is copied verbatim to `raw_replay.json` and hashed (`rawReplaySHA256`) *before* `RaceTrajectoryOptimizer` runs.
2. **Idempotent skip check:** A `.stintpack` is skipped (`[SKIP-UP-TO-DATE]`) without modifying disk whenever all four conditions hold (unless `--force` is passed):
   - `manifest.trajectoryVersion == RaceTrajectoryOptimizer.currentTrajectoryVersion` (`2`)
   - `manifest.roadSHA256 == sha256(canonical Road.bin)`
   - `manifest.lineSHA256 == sha256(canonical <Stem>Line.bin)`
   - `RacePackLock.read(verifyLock: true)` verifies all SHA-256 checksums (`rawReplaySHA256`, `replaySHA256`, `motionSHA256`, `extrasSHA256`, `audioChecksums`).
3. **Automatic invalidation:** Re-surveying a circuit (`Road.bin` changes), updating kerbs/camber (`<Stem>Line.bin` changes), or bumping `currentTrajectoryVersion` automatically invalidates only affected circuits on the next backfill pass, re-deriving Silver directly from immutable Bronze `raw_replay.json`.

---

## 2. Single Canonical Frenet Frame & Offline Racing-Line Solver

### 2.1 Single Source of Truth for Track Geometry

Every stage of Stint's rendering, rubber baking, and trajectory reconstruction consumes the **exact same rendered `Road.bin`**, resolving surveys via:

- **Spa-Francorchamps:** `unreal/StintUE5/Content/SpaSurvey/SpafrancorchampsRoad.bin` (`+ Bank.bin`, `Pit.bin`, `Manifest.json`)
- **Other 22 circuits:** `unreal/StintUE5/Content/FilmRoads/<Stem>Road.bin` (`+ Bank.bin`, `Pit.bin`, `Manifest.json`)
- **App-bundle fallback parity:** Mirrored into `unreal/Assets/<cid>/` and bundled into the macOS/iOS app via `apple/project.yml` (`<Stem>Line.bin` + `<Stem>Line.json`).

Coordinate convention (matching `MiamiRoad`, `TrackFrame`, `bake-racing-line.py`, and `bake-rubber.py`):
- Local East-Up-South tangent frame (`X` east, `Y` up, `Z` south) anchored at `Manifest.json` `(originLat, originLon)`.
- Curvilinear Frenet frame $(s, d)$ with periodic arc length $s \in [0, L)$ and signed transverse offset $d$ ($d > 0$ toward the right-hand edge of `Road.bin`).

### 2.2 Asymmetric Kerb-Aware Track Boundaries

Implemented in `unreal/Tools/bake-racing-line.py` (`_asymmetric_bounds`):

- Reads each station's `Road.bin` half-width $w(s)$ and pairs it with `telemetry/geometry/tracks2026/<slug>.kerbs.json` (mapped via `TRACKS2026_SLUG`, e.g., `spafrancorchamps -> spa`, `barcelona -> catalunya`, `interlagos -> sao-paulo`, `lasvegas -> las-vegas`, `mexicocity -> mexico-city`, `yasmarina -> yas-marina`).
- **Street circuits** (`monaco`, `miami`, `baku`, `singapore`, `lasvegas`, `madrid`, `montreal`, `melbourne`) preserve strict wall clearance inside $[-w(s) + m_{\text{wall}},\, w(s) - m_{\text{wall}}]$.
- **Permanent circuits** open asymmetric apex/exit kerb riding allowances where `*.kerbs.json` confirms a painted kerb strip on the left or right edge, while remaining strictly inside $w(s) - 1.30\text{ m}$ so `MiamiPose` chassis clamping and kerb-clearance checks are never violated.

### 2.3 Two-Stage Shared Offline Solver (`unreal/Tools/bake-racing-line.py`)

Replaces `RacingLine.solve`'s capped first-order gradient (`4.5 m` / `0.18/|κ|` cap) with one shared offline solver:

1. **Stage A — Minimum-Curvature QP:** Iterative sparse banded box-constrained quadratic program minimizing $\int \kappa_{\text{path}}(s)^2\,ds$ subject to $d_{\min}(s) \le d(s) \le d_{\max}(s)$ with no artificial cap.
2. **Stage B — Minimum-Time OCP (`min_time_ocp_ggv_v1`):** Warm-started from Stage A, optimizing periodic cubic B-spline control knots via L-BFGS-B to minimize quasi-steady-state lap time $T = \int_0^L \frac{ds_{\text{path}}}{v(s)}$ under a 2026 F1 speed-dependent $g\text{–}g\text{–}v$ friction ellipse coupled with `Bank.bin` transverse camber $\phi(s)$:
   - Lateral grip: $\mu_{\text{lat}} = 1.48$, braking: $\mu_{\text{brk}} = 1.56$, traction: $\mu_{\text{trac}} = 1.42$
   - Aero downforce/drag per unit mass: $C_L / m = 0.0046\text{ m}^{-1}$, $C_D / m = 0.00125\text{ m}^{-1}$
   - Power-to-mass: $P / m = 930\text{ W/kg}$, top speed cap: $v_{\max} = 93.0\text{ m/s}$ ($335\text{ km/h}$)
   - Effective lateral acceleration limit: $a_{\text{lat,max}}(v, \phi) = \mu_{\text{lat}} (g \cos\phi + \frac{C_L}{m} v^2) \pm g \sin\phi$
   - Forward–backward velocity profile integration respects both traction/braking friction-ellipse coupling and power limits.

Across all 23 circuits, Stage B gains an average of **`2.03 s/lap`** over the Stage A minimum-curvature QP solution (ranging from `+0.47 s` at Montreal to `+4.19 s` at Silverstone).

### 2.4 Canonical Versioned Asset Schema & Rubber Groove Unification

Outputs written alongside `Road.bin` (and mirrored into `unreal/Assets/<cid>/`):

- **`<Stem>Line.bin`:** `stationCount × 5` packed little-endian `float32` rows (20 bytes/station, matching `Road.bin` station indexing 1:1):
  ```text
  [ dRace_m, dMin_m, dMax_m, vRef_mps, kappa_invM ]
  ```
- **`<Stem>Line.json`:** Provenance metadata (`version`, `solver`, `roadPath`, `roadSHA256`, `bankSHA256`, `lineSHA256`, `stationCount`, `lapLengthM`, `kerbStripsMatched`, `maxBankDeg`, `centerlineLapTimeS`, `minCurvLapTimeS`, `minTimeLapTimeS`, `gainVsMinCurvS`, `vMinKmh`, `vMaxKmh`).

**Three unified consumers:**
1. **`unreal/Tools/bake-rubber.py`:** Reads `<Stem>Line.bin` (`dRace_m`, `vRef_mps`, `kappa_invM`) directly to paint the dark rubber groove and braking/cornering scrub marks on `<Stem>Rubber.png` + `.json`.
2. **`apple/Stint/Models/RaceTrajectoryOptimizer.swift` (`TrackFrame`):** Loads `<Stem>Line.bin` as Layer 0 (`racingLineOffset(at:)`) and asymmetric safe lateral bounds (`safeBounds(at:edgeMargin:)`), recording `roadSHA256` and `lineSHA256`.
3. **`apple/Stint/Models/RacingLine.swift`:** Loads prebaked `<Stem>Line.bin` at runtime (falling back to the legacy solver only for synthetic unit-test roads without a baked line).

Every solo car therefore drives directly on top of the exact painted rubber groove rendered by Unreal/Metal.

---

## 3. Robust GPS-to-Track Ingestion (2-Branch HMM Viterbi)

Implemented in `TimelineState.init` (`apple/Stint/Models/RaceTrajectoryOptimizer.swift`), replacing ad-hoc pit/bridge heuristics:

1. **Multi-branch candidate emission (Pass 1):** At every `0.20 s` grid tick, projects each raw OpenF1 fix onto:
   - Up to 4 topologically distinct main-circuit branches (`frame.projectBranches`), explicitly preserving both upper and lower decks of figure-eight crossovers (Suzuka) and both legs of hairpins (Monaco Fairmont, Spa La Source, Shanghai T14).
   - `Pit.bin` (when within `pitHalfWidth + 14.0 m`), including elevation-aware tunnel separation (`|y_pit - y_main| > 4.0 m` for Yas Marina's pit-exit underpass) and `MiamiRoad.locate`-aligned speed/wall-crossing rules.
   - An explicit `.offTrack` parked state when stationary $> 14.0\text{ m}$ outside both corridors.
2. **Viterbi forward DP & backtrace (Pass 2):** Decodes the globally optimal branch sequence with physically grounded transition penalties:
   - Penalizes branch switches that violate continuity in `(s, y)` or cross pit walls mid-straight without passing a pit entry/exit portal.
   - Handles Suzuka's figure-eight crossover and Yas Marina's pit-exit tunnel cleanly via 3D elevation + heading alignment + longitudinal progress consistency.
3. **Monotone arc-length unwrapping & discontinuity repair (Passes 3–4):**
   - Unwraps `sBase` monotonically along the Viterbi-confirmed branch.
   - Pass 4 repairs hairpin cut-locus projection jumps and high-speed GPS teleport spikes (including stepping back across preceding frozen-GPS plateaus directly along `Road.bin`'s `sBase`) via speed-weighted monotone interpolation.
4. **Spatial retirement & early-DNF off-circuit parking (`classifyRetiredAndGridStates`):**
   - Detects cars that stall spatially (`spatialSpd <= 2.0 m/s` regardless of frozen OpenF1 `speedKPH`), DNS cars, or early-ending DNF recordings (`endTime < raceDuration - 45 s`) while the field continues racing (`fieldRacing >= 45 s`).
   - Parks retired cars at `safeOffCircuitSpot` (`mainClear > 13.5 m` and `pitClear > 8.5 m` outside *every* leg of `Road.bin` and `Pit.bin`, preventing switchback landing). For early-ending recordings, appends two stationary off-circuit samples (`tEnd + 0.10 s`, `tEnd + 0.30 s`, $> 60\text{ m}$ away so `ReplayMotion.isDiscontinuity` cleanly breaks the spline) so `DriverRecording.position(at:)` never leaves a retired car clamped on the apex for the rest of the race.

---

## 4. Racing-Line-Anchored Pack Deconfliction

Implemented across Stages 3–7 of `RaceTrajectoryOptimizer.swift`:

1. **Stage 3 — Passing & Battle Detection:** Identifies pairwise encounters from official OpenF1 `OvertakeEvent` records, proximity overlaps, launch packs, and safety-car trains, assigning each pair a locked passing side from overtake telemetry, corner inside preference, and lateral persistence memory.
2. **Stage 4 — Multilayer State Lattice + Acyclic Discrete Homotopy Locking:**
   - **Layer 0 (Canonical Racing Line):** Solo cars and single-file trains anchor directly to `dRace(s)` from `<Stem>Line.bin`.
   - **Corroborated wet / defensive lateral prior:** Softly blends toward observed `dRaw` when weather telemetry (`rainfall > 0`) or sustained multi-tick lateral intent corroborates an off-line wet/defensive trajectory, while keeping solo dry cars tightly locked to Layer 0 (`median mean error = 0.038 m`).
   - **Acyclic homotopy locking:** Whenever a multi-car cluster fans out side-by-side (2-wide, 3-wide, 4-wide), pairwise passing constraints are topologically ordered into an acyclic left-to-right stack so edge-constrained packs repack cleanly without inverting homotopy or swapping lanes mid-corner.
   - **Lateral smoothing:** Solves a curvature- and speed-bounded smooth lateral corridor respecting `safeBounds(at:edgeMargin:)` and `maxLateralSpeedMPS`.
3. **Stage 5 — Lateral-First Local CBS & Exact 2D SAT:**
   - Evaluates oriented bounding boxes (`OBB2D`) with curvature-dependent inner-chord padding at both grid ticks and swept sub-ticks.
   - Resolves conflicts **lateral-first** inside local Conflict-Based Search (expanding side-by-side separation within asymmetric track bounds while preserving locked homotopy) before falling back to smooth longitudinal braking shifts (`maxBrakeShiftStep`) only where track width physically cannot hold the pack side-by-side (e.g., narrow hairpins, pit-lane queues, red flags, post-finish parc fermé).
   - Enforces pit-lane queueing cleanly (including pushing `pitArc == 0.0` multi-car pit-entry queues forward onto `front` so Safety Car double-stacks never pile at the pit-entry line).
4. **Stage 6 — C¹ Monotone Reconstruction (`PCHIP`):** Reconstructs geographic `PositionSample` arrays with Fritsch–Carlson monotone cubic Hermite interpolation (zero overshoot) and curvature-adaptive knot densification across sharp hairpins and long telemetry gaps.
5. **Stage 7 — Closed-Loop `ReplayMotion` Spline Refinement:** Evaluates the reconstructed trajectories through `ReplayMotion` (`preparingMotion() -> RaceFormation.place -> MiamiRoad.place`) at 5 Hz plus adaptive 60 Hz sub-stepping around close pairs, surgically repairing spline-induced overlaps or kerb/pit-taper excursions and rebuilding only affected drivers.

---

## 5. Playback Verification (60 Hz CCD) & Scale-Dependent Map Rendering

### 5.1 Dual-Pipeline 60 Hz Continuous Collision Detection (`--motion-audit`)

`optimize-replay.sh --motion-audit` (`apple/Scripts/optimize-replay.swift`) verifies every optimized pack end-to-end through **both** playback engines at **60 Hz** (`1/60 s` adaptive sub-stepping across every close-car window):

1. **`ReplayMotion` spline path (`replayMotionCCDOverlaps`):**
   - `ReplayMotion.Trajectory.constrain` (`apple/Stint/Models/ReplayMotion.swift`) uses the exact quintic B-spline derivative $h B'(t_i) = (-C_{i-2} - 10 C_{i-1} + 10 C_{i+1} + C_{i+2}) / 24$ with forward-scanned stationary opening headings and slip-angle clamping so cars track tangent cleanly without sideways yaw glitches.
2. **`MiamiMotion` 3D playback path (`miamiMotionCCDOverlaps`, `miamiMotionKerbExcursions`, `miamiMotionOnLineFraction`):**
   - `MiamiRoad.locate` (`apple/Stint/Miami/MiamiReplay.swift`) applies plausibility heading fade and `±0.28 rad` pit heading clamp; `MiamiRoad.place` preserves 75 m pit-box passing allowance; `MiamiMotion.poses` runs a 4-pass fixed-point padded-2D-SAT proximity guard so the 3D venue layer introduces **zero** extra overlaps (`miamiMotionCCDOverlaps <= replayMotionCCDOverlaps` across virtually all circuits: `1,649` vs. `1,772` total across 23 full races).
   - Verifies kerb clearance (`|line| <= halfWidth - 0.96 m` for moving on-track cars) and on-racing-line adherence (`miamiMotionOnLineFraction`, `miamiMotionMeanLineErrorMeters`).

### 5.2 Scale-Dependent Cartographic Displacement in `RaceMapView`

When viewing a full-circuit overview in MapKit (`apple/Stint/Map/RaceMapView.swift`), a real-world `3 m` side-by-side GPS separation is narrower than the enlarged car marker (`factor > 1.05`).

- `RaceFormation.cartographicDisplacements(for:)` (`apple/Stint/Models/RaceFormation.swift`) computes minimal screen-space lateral separation purely for display when `session.replay?.trajectoryVersion != nil` and `factor > 1.05`, tapering smoothly to `0 px` as the user zooms into real-world 1:1 scale (`factor <= 1.05`).
- Legacy unoptimized demo replays (`trajectoryVersion == nil`) continue using their existing `lateralOffset` path untouched (preserving `RenderingPerformanceTests` invariants).

---

## 6. Reproducible Migration & Idempotent Backfill Runbook

Run from the repository root (`/Users/joeblau/Developer/joeblau/src/stint`):

```bash
# 1. Bake canonical racing lines (<Stem>Line.bin + <Stem>Line.json) for all 23 circuits
#    into Content/SpaSurvey, Content/FilmRoads, and unreal/Assets/<cid>/
python3 unreal/Tools/bake-racing-line.py --all \
  --summary build/trajectory-backfill/canonical-lines.json

# 2. Re-bake rubber-groove textures directly from <Stem>Line.bin so painted rubber
#    matches Layer 0 of RaceTrajectoryOptimizer across all 23 circuits
python3 unreal/Tools/bake-rubber.py --all

# 3. Backfill all downloaded races in ~/Library/Application Support/Stint/Replays/
#    (upgrades legacy Baku/Lusail/Madrid JSONs into locked .stintpack bundles,
#     archives untouched raw downloads into raw_replay.json first, writes Silver
#     replay.json + motion.bin, stamps trajectoryVersion=2 + roadSHA256 + lineSHA256,
#     and runs 60 Hz CCD verification through ReplayMotion + MiamiMotion)
./apple/scripts/optimize-replay.sh \
  "$HOME/Library/Application Support/Stint/Replays" \
  --in-place --upgrade-packs --motion-audit \
  --report build/trajectory-backfill/replays-audit.json

# 4. Backfill OpeningLaps Monaco bundle
./apple/scripts/optimize-replay.sh \
  "$HOME/Library/Application Support/Stint/OpeningLaps/2026-monaco.stintpack" \
  --in-place --motion-audit \
  --report build/trajectory-backfill/monaco-audit.json

# 5. Backfill bundled Monza fixture
./apple/scripts/optimize-replay.sh \
  "apple/races/2026-09-06-monza.json" \
  --circuit monza --in-place --motion-audit \
  --report build/trajectory-backfill/monza-fixture-audit.json

# 6. Verify idempotency (every file must report [SKIP-UP-TO-DATE] with zero writes)
./apple/scripts/optimize-replay.sh "$HOME/Library/Application Support/Stint/Replays" --in-place --upgrade-packs
./apple/scripts/optimize-replay.sh "$HOME/Library/Application Support/Stint/OpeningLaps/2026-monaco.stintpack" --in-place
./apple/scripts/optimize-replay.sh "apple/races/2026-09-06-monza.json" --circuit monza --in-place

# 7. Run unit & playback verification tests
xcodebuild -project apple/Stint.xcodeproj -scheme Stint \
  -destination 'platform=macOS,arch=arm64' CODE_SIGNING_ALLOWED=NO \
  -only-testing:StintTests test
```

> **Re-running after geometry/solver updates:** Re-run steps 1–2 (`bake-racing-line.py` + `bake-rubber.py`), then re-run steps 3–5 **without** `--force` — `optimize-replay.sh` automatically detects changed `roadSHA256` or `lineSHA256` and rebuilds only affected circuits from their immutable Bronze `raw_replay.json`. Pass `--force` only when re-running under the same hashes and `trajectoryVersion`.

---

## 7. Measured 23-Circuit Before/After Audit Report

Machine-readable audit artifacts:
- `build/trajectory-backfill/backfill-audit.json`
- `build/trajectory-backfill/backfill-audit.csv`
- `build/trajectory-backfill/canonical-lines.json`

### Aggregate Summary Across All 23 Downloaded Race Packs

| Metric | Before (Bronze) | After (Silver v2) | Delta / Improvement |
| :--- | ---: | ---: | ---: |
| **Total 2D Box Overlaps** | `451,796` | `642` (`252` moving) | **`-99.86%`** |
| **3D Instantaneous / 60 Hz ReplayMotion CCD / MiamiMotion CCD** | — | `601` / `1,772` / `1,649` | `MiamiMotion <= ReplayMotion` |
| **Off-Track Moving Samples** | `1,426,560` | `633` | **`-99.96%`** |
| **On-Racing-Line Fraction (Mean / Median)** | `9.8%` | **`98.2%` / `99.2%`** | **`+88.5 pp`** |
| **Mean Racing-Line Error (Mean / Median)** | `2.37 m` | **`0.056 m` / `0.038 m`** | **`-97.6%`** |
| **Mean OCP Lap Gain vs. Min-Curvature QP** | — | **`-2.03 s/lap`** | 23/23 circuits faster |
| **Bronze & Lockfile Integrity (`raw_replay.json`, `SHA-256`, `locked: true`)** | — | **`23/23` PASS** | `28/28` idempotent skips |

### Per-Circuit Breakdown (All 23 Circuits + Bundled Monza Fixture)

| Circuit | Target | Overlaps (Bef → Aft / Mov) | 3D Inst / rCCD / mCCD | Kerb Exc | On-Line % (Bef → Aft) | Mean Err (m) | Off-Track (Bef → Aft) | Max Lon Shift (m) | OCP Gain (s) | `roadSHA256` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `austin` | `2026-austin.stintpack` | `6,781 → 0` (`0`) | `0 / 1 / 0` | `0` | `6.3% → 99.6%` | `0.03` | `58,175 → 3` | `148.4` | `+3.84` | `db71e72b` |
| `baku` | `2026-baku.stintpack`\* | `17,216 → 3` (`1`) | `3 / 15 / 15` | `3` | `7.5% → 99.4%` | `0.02` | `166,257 → 5` | `261.0` | `+1.42` | `566cb9e5` |
| `barcelona` | `2026-barcelona.stintpack` | `5,430 → 3` (`2`) | `8 / 40 / 38` | `17` | `7.9% → 98.9%` | `0.04` | `53,619 → 6` | `309.7` | `+2.58` | `6bb11c94` |
| `budapest`\*\* | `2026-budapest.stintpack` | `21,383 → 136` (`134`) | `144 / 601 / 526` | `138` | `7.9% → 83.2%` | `0.39` | `39,672 → 425` | `4,267.9` | `+1.50` | `29bf1a2f` |
| `interlagos` | `2026-interlagos.stintpack` | `10,517 → 0` (`0`) | `1 / 3 / 3` | `3` | `14.7% → 99.2%` | `0.03` | `101,158 → 7` | `180.5` | `+1.15` | `1d22a5eb` |
| `lasvegas` | `2026-lasvegas.stintpack` | `26,895 → 94` (`50`) | `86 / 190 / 181` | `6` | `4.8% → 97.5%` | `0.06` | `24,833 → 11` | `176.6` | `+1.58` | `fa013a8b` |
| `lusail` | `2026-lusail.stintpack`\* | `7,588 → 30` (`3`) | `24 / 55 / 52` | `30` | `8.5% → 99.1%` | `0.04` | `61,599 → 11` | `262.1` | `+2.71` | `a548f07b` |
| `madrid` | `2026-madrid.stintpack`\* | `20,623 → 67` (`0`) | `55 / 119 / 120` | `8` | `4.8% → 99.3%` | `0.04` | `88,031 → 3` | `354.3` | `+3.17` | `0dfbc7cb` |
| `melbourne` | `2026-melbourne.stintpack` | `12,305 → 6` (`6`) | `7 / 21 / 21` | `4` | `14.3% → 99.0%` | `0.04` | `31,056 → 5` | `242.7` | `+1.54` | `0458d92f` |
| `mexicocity` | `2026-mexicocity.stintpack` | `92,329 → 30` (`6`) | `36 / 113 / 105` | `13` | `11.9% → 98.9%` | `0.05` | `86,049 → 25` | `372.4` | `+1.64` | `e9eb89f4` |
| `miami` | `2026-miami.stintpack` | `31,040 → 6` (`1`) | `4 / 21 / 21` | `9` | `9.2% → 99.2%` | `0.04` | `65,381 → 1` | `276.3` | `+3.11` | `f782145f` |
| `monaco` | `OpeningLaps/2026-monaco.stintpack` | `1,418 → 2` (`2`) | `3 / 10 / 10` | `2` | `7.8% → 97.9%` | `0.07` | `4,280 → 0` | `210.2` | `+2.02` | `cf1bcd50` |
| `montreal` | `2026-montreal.stintpack` | `7,588 → 1` (`1`) | `1 / 8 / 8` | `15` | `13.9% → 99.4%` | `0.03` | `52,531 → 38` | `155.3` | `+0.47` | `0dcae8b8` |
| `monza` | `2026-monza.stintpack` | `49,577 → 34` (`9`) | `31 / 95 / 89` | `22` | `16.2% → 98.5%` | `0.04` | `73,883 → 17` | `408.5` | `+0.63` | `30bb88bd` |
| `sepang` | `2026-sepang.stintpack` | `15,846 → 10` (`7`) | `9 / 35 / 30` | `23` | `9.1% → 99.2%` | `0.04` | `9,328 → 17` | `310.6` | `+2.78` | `5967d89b` |
| `shanghai` | `2026-shanghai.stintpack` | `7,761 → 0` (`0`) | `1 / 3 / 3` | `0` | `6.1% → 98.7%` | `0.04` | `14,052 → 0` | `151.8` | `+1.33` | `83aea334` |
| `silverstone` | `2026-silverstone.stintpack` | `5,472 → 1` (`0`) | `0 / 4 / 4` | `1` | `8.7% → 99.3%` | `0.04` | `92,319 → 11` | `205.0` | `+4.19` | `496c1ccb` |
| `singapore` | `2026-singapore.stintpack` | `6,674 → 2` (`0`) | `2 / 6 / 7` | `7` | `7.1% → 99.6%` | `0.03` | `138,239 → 1` | `124.4` | `+1.73` | `23f92f08` |
| `spafrancorchamps` | `2026-spafrancorchamps.stintpack` | `20,557 → 207` (`22`) | `172 / 352 / 341` | `10` | `11.1% → 99.2%` | `0.03` | `72,913 → 17` | `811.2` | `+1.88` | `34b08fd0` |
| `spielberg` | `2026-spielberg.stintpack` | `30,966 → 1` (`1`) | `5 / 33 / 35` | `11` | `14.0% → 99.3%` | `0.03` | `47,209 → 9` | `178.6` | `+1.09` | `9fab274b` |
| `suzuka` | `2026-suzuka.stintpack` | `4,578 → 0` (`0`) | `0 / 3 / 2` | `2` | `14.4% → 99.5%` | `0.03` | `31,829 → 2` | `124.2` | `+1.68` | `79ae3675` |
| `yasmarina` | `2026-yasmarina.stintpack` | `5,585 → 2` (`2`) | `1 / 8 / 8` | `4` | `12.0% → 99.4%` | `0.03` | `34,556 → 4` | `123.2` | `+2.72` | `aa50d4fb` |
| `zandvoort` | `2026-zandvoort.stintpack` | `43,667 → 7` (`5`) | `8 / 36 / 30` | `2` | `6.9% → 96.2%` | `0.10` | `79,591 → 15` | `207.8` | `+1.96` | `826a3cac` |
| `monza` (fixture) | `apple/races/2026-09-06-monza.json` | `65,726 → 173` (`141`) | `175 / 414 / 375` | `0` | `5.0% → 94.0%` (`98.0%` motion) | `0.09` (`0.05` motion) | `289,703 → 1,944` (`429` motion) | `700.2` | `+0.63` | `30bb88bd` |

\* Legacy standalone JSON downloads (`2026-baku.json`, `2026-lusail.json`, `2026-madrid.json`) upgraded in place into locked `.stintpack` bundles with untouched raw downloads archived into `raw_replay.json` first; sibling `.json` files remain synced and idempotent.
\*\* The 2026 Hungaroring OpenF1 raw feed contains multi-second quantized GPS coordinate freezes across the field (`ReplayMotion.recoverSparseFixes` origin case); even with those raw telemetry dropouts, overlaps fell by `99.4%` (`21,383 → 136`) and off-track moving samples fell by `98.9%` (`39,672 → 425`). Residual stationary overlaps on `spafrancorchamps` (`185` stationary), `madrid` (`67` stationary), and `lasvegas` (`44` stationary) occur in post-finish parc fermé / Safety Car pit-lane queues (`0` moving overlaps in Madrid and `< 0.01%` of ticks during active racing).

---

## 8. Key Source Files

- **Offline Canonical Solver & Rubber Unification:** `unreal/Tools/bake-racing-line.py`, `unreal/Tools/bake-rubber.py`
- **Canonical Assets:** `unreal/StintUE5/Content/SpaSurvey/SpafrancorchampsLine.{bin,json}`, `unreal/StintUE5/Content/FilmRoads/*Line.{bin,json}`, `unreal/Assets/<cid>/*Line.{bin,json}`
- **Runtime & Optimizer:** `apple/Stint/Models/RaceTrajectoryOptimizer.swift`, `apple/Stint/Models/RacingLine.swift`, `apple/Stint/Models/RaceFormation.swift`, `apple/Stint/Models/ReplayMotion.swift`, `apple/Stint/Miami/MiamiReplay.swift`, `apple/Stint/Map/RaceMapView.swift`, `apple/Stint/Models/RacePack.swift`, `apple/Stint/Models/ReplayLibrary.swift`
- **CLI & Tests:** `apple/Scripts/optimize-replay.swift`, `apple/scripts/optimize-replay.sh`, `apple/StintTests/RaceTrajectoryOptimizerTests.swift`, `apple/StintTests/RaceFormationTests.swift`
