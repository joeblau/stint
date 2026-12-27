import Foundation
import simd

/// Post-download trajectory translator that converts downloaded race coordinates into an
/// optimized racing-line + zero-collision dataset while preserving all original telemetry,
/// lap timing, stints, pit stops, and start delays.
///
/// Pipeline stages:
/// 1. Build a continuous WGS-84 track frame (`TrackFrame`) from the surveyed `MiamiRoad`
///    (when available) or the replay's circuit outline, plus its optimal minimum-curvature
///    racing line `d_race(s)`.
/// 2. Sample clean base trajectories on a unified 5 Hz timeline (`dt = 0.20 s`) and classify
///    every car tick as `.racing`, `.pitLane`, `.stationary` (grid/red flag), `.retiredOffLine`,
///    or `.inactive` (before delayed first fix / parked far off-track).
/// 3. Detect genuine passing/overtaking and wheel-to-wheel battle windows (crossings, official
///    `OvertakeEvent` corroboration, deep side-by-side running, and Lap 1 launch pack).
/// 4. Assign smooth, racing-line-anchored lateral passing trajectories: cars stay glued to
///    `d_race(s)` in clear air and single-file trains, and smoothly pull off the racing line
///    before passing (attacker takes the inside of the upcoming corner or open side; defender
///    holds the racing line wherever width allows), then smoothly merge back once clear.
/// 5. Enforce zero physical 2D oriented bounding-box (OBB) overlaps across the entire field
///    (including tight hairpins, narrow street sections, starting grids, pit lanes, and
///    swept mid-tick crossings), combining lateral separation (for passes) and smooth
///    longitudinal spacing (for single-file trains, hairpins, and pit queues).
/// 6. Reconstruct clean geographic coordinates and tangent headings at every driver sample
///    (preserving all telemetry channels and `movingStartDelay`), and stamp `trajectoryVersion`.
enum RaceTrajectoryOptimizer {
    static let currentVersion = 2

    struct Options: Equatable, Sendable {
        /// Physical F1 chassis length in meters (2026 concept ~5.4–5.5 m).
        var carLength: Double = 5.6
        /// Physical F1 chassis width in meters (wheel-to-wheel ~1.9–2.0 m).
        var carWidth: Double = 2.0
        /// Extra longitudinal buffer enforced by the solver so spline interpolation at 60/120 Hz
        /// (both `ReplayMotion` and `MiamiMotion`) never encroaches on the physical chassis length.
        var longitudinalClearance: Double = 1.05
        /// Extra lateral buffer enforced by the solver between side-by-side cars.
        var lateralClearance: Double = 0.75
        /// Preferred lateral center-to-center spacing during a pass when road width allows.
        var preferredPassSpacing: Double = 3.0
        /// Minimum distance (m) from car center to the surveyed asphalt edge (half car width + margin).
        var edgeMargin: Double = 1.36
        /// Safety margin (m) from asphalt edge used when solving the optimal racing line.
        var racingLineMargin: Double = 1.42
        /// Unified timeline step in seconds (5 Hz matches `ReplayMotion.controlInterval`).
        var gridStepSeconds: Double = 0.20
        /// Proactive pull-out lead time (s) before cars draw alongside during a pass.
        var passLeadInSeconds: Double = 2.0
        /// Smooth merge-back duration (s) onto the racing line after pulling clear.
        var passLeadOutSeconds: Double = 2.0
        /// Maximum lateral lane-change speed (m/s).
        var maxLateralSpeedMPS: Double = 3.2
        /// Maximum lateral lane-change acceleration (m/s²).
        var maxLateralAccelMPS2: Double = 7.0
        /// Duration (s) a pair remembers its left/right passing sides if they re-engage.
        var sideMemorySeconds: Double = 20.0
        /// Default asphalt half-width (m) when no surveyed `MiamiRoad` is available.
        var fallbackHalfWidthMeters: Double = 6.0
        /// Tolerance (m) from `d_race(s)` for counting a non-passing sample as on the racing line.
        var onLineToleranceMeters: Double = 0.35
        /// Insert smooth intermediate knots when a moving on-track interval exceeds 0.45 s.
        var insertGapSamples: Bool = true
        /// Whether to compute before/after audit metrics in the returned report.
        var computeAuditMetrics: Bool = true
        /// Run closed-loop verification against `ReplayMotion` + `MiamiMotion` when a surveyed
        /// `MiamiRoad` is provided, surgically repairing any spline-induced overlaps or kerb cuts.
        var verifyPlaybackSplines: Bool = true

        var solverLength: Double { carLength + longitudinalClearance }
        var solverWidth: Double { carWidth + lateralClearance }

        static let `default` = Options()
    }

    struct AuditMetrics: Codable, Equatable, Sendable {
        let ticksEvaluated: Int
        let movingBoxOverlaps: Int
        let stationaryBoxOverlaps: Int
        let totalBoxOverlaps: Int
        let minCenterDistanceMeters: Double
        let racingSamples: Int
        let nonPassingRacingSamples: Int
        let nonPassingOnLineSamples: Int
        let onRacingLineFraction: Double
        let meanRacingLineErrorMeters: Double
        let p90RacingLineErrorMeters: Double
        let offTrackMovingSamples: Int
    }

    struct Report: Codable, Equatable, Sendable {
        let title: String
        let circuitID: String?
        let trajectoryVersion: Int
        let drivers: Int
        let inputSamples: Int
        let outputSamples: Int
        let usedSurveyedRoad: Bool
        let usedCanonicalLine: Bool
        let roadSHA256: String?
        let lineSHA256: String?
        let passingEncounters: Int
        let longitudinalAdjustments: Int
        let maxLongitudinalShiftMeters: Double
        let before: AuditMetrics?
        let after: AuditMetrics?

        var summary: String {
            var parts: [String] = []
            parts.append("v\(trajectoryVersion)")
            parts.append("\(drivers) drivers")
            if let before, let after {
                parts.append("overlaps \(before.totalBoxOverlaps)→\(after.totalBoxOverlaps)")
                let pct = Int((after.onRacingLineFraction * 100).rounded())
                parts.append("\(pct)% on racing line (err \(String(format: "%.2f", after.meanRacingLineErrorMeters)) m)")
                if before.offTrackMovingSamples > 0 || after.offTrackMovingSamples > 0 {
                    parts.append("off-track \(before.offTrackMovingSamples)→\(after.offTrackMovingSamples)")
                }
            }
            if passingEncounters > 0 {
                parts.append("\(passingEncounters) passes")
            }
            return parts.joined(separator: " · ")
        }
    }

    // MARK: - Public API

    /// Translates a downloaded (and preferably rectified) `RaceReplay` into an optimized
    /// racing-line + zero-collision dataset.
    static func optimize(
        _ replay: RaceReplay,
        circuitID: String? = nil,
        road: MiamiRoad? = nil,
        overtakes: [OvertakeEvent] = [],
        weather: [WeatherSample] = [],
        options: Options = .default
    ) throws -> (replay: RaceReplay, report: Report) {
        try optimizeInternal(
            replay,
            circuitID: circuitID,
            road: road,
            overtakes: overtakes,
            weather: weather,
            options: options,
            attachFittedMotion: false
        )
    }

    private static func optimizeInternal(
        _ replay: RaceReplay,
        circuitID: String? = nil,
        road: MiamiRoad? = nil,
        overtakes: [OvertakeEvent] = [],
        weather: [WeatherSample] = [],
        options: Options = .default,
        attachFittedMotion: Bool = false
    ) throws -> (replay: RaceReplay, report: Report) {
        let validated = try replay.validated()
        let resolvedRoad: MiamiRoad? = road ?? circuitID.flatMap { VenueCircuit(rawValue: $0.lowercased()) }.flatMap { try? MiamiRoad(circuit: $0) }
        let frame = try TrackFrame(replay: validated, road: resolvedRoad, options: options)
        let beforeAudit = options.computeAuditMetrics
            ? audit(validated, frame: frame, options: options)
            : nil

        let count = validated.recordings.count
        let duration = validated.duration
        guard count > 0, duration > 0 else {
            var out = validated
            out.trajectoryVersion = currentVersion
            let report = Report(
                title: out.title, circuitID: circuitID, trajectoryVersion: currentVersion,
                drivers: count, inputSamples: validated.recordings.reduce(0) { $0 + $1.samples.count },
                outputSamples: validated.recordings.reduce(0) { $0 + $1.samples.count },
                usedSurveyedRoad: resolvedRoad != nil,
                usedCanonicalLine: frame.usedCanonicalLine,
                roadSHA256: frame.roadSHA256,
                lineSHA256: frame.lineSHA256,
                passingEncounters: 0,
                longitudinalAdjustments: 0, maxLongitudinalShiftMeters: 0,
                before: beforeAudit, after: beforeAudit
            )
            return (out, report)
        }

        let dt = max(0.05, options.gridStepSeconds)
        let tickCount = max(2, Int(ceil(duration / dt)) + 1)

        // Stage 1: Project raw fixes onto the unified 5 Hz timeline using the 2-branch HMM Viterbi map matcher.
        let sim = TimelineState(
            replay: validated,
            frame: frame,
            weather: weather,
            dt: dt,
            tickCount: tickCount,
            options: options
        )
        try Task.checkCancellation()

        // Stage 2: Detect retired-on-track tails and cleanly space overlapping starting-grid cars
        //          BEFORE pass detection & lateral blending so launch trajectories start clean.
        sim.classifyRetiredAndGridStates(options: options)
        sim.resolveStationaryGridOverlaps(options: options)
        try Task.checkCancellation()

        // Stage 3: Detect passing / overtaking / wheel-to-wheel encounters and choose persistent homotopy sides.
        let encounters = sim.detectPassingEncounters(overtakes: overtakes, options: options)
        try Task.checkCancellation()

        // Stage 4: Build smooth racing-line-anchored multilayer lattice trajectories with homotopy locking.
        sim.solveLateralTrajectories(encounters: encounters, options: options)
        try Task.checkCancellation()

        // Stage 5: Coupled exact 2D SAT OBB zero-overlap solver (lateral-first local CBS + monotone braking waves).
        let (lonAdjustments, maxLonShift) = sim.resolveAllCollisions(encounters: encounters, options: options)
        try Task.checkCancellation()

        // Stage 6: Reconstruct geographic `PositionSample`s preserving telemetry, timestamps, and start delays.
        var optimizedRecordings = sim.reconstructRecordings(from: validated, options: options)
        var optimized = RaceReplay(
            version: validated.version,
            title: validated.title,
            circuit: validated.circuit,
            recordings: optimizedRecordings,
            totalLaps: validated.totalLaps,
            startDate: validated.startDate,
            trajectoryVersion: currentVersion
        )
        optimized = try optimized.validated()

        // Stage 7: Closed-loop verification against `ReplayMotion` (`preparingMotion()` -> `MiamiRoad.locateFast`).
        // Surgically repairs the tiny fraction (< 0.05%) of ticks where C⁴ quintic B-spline
        // interpolation or pit-taper boundary transitions introduce a residual overlap or kerb cut.
        var extraLonAdj = 0
        var finalMaxLonShift = maxLonShift
        var fittedStage7Recordings: [DriverRecording]? = nil
        if let resolvedRoad, options.verifyPlaybackSplines {
            let (refinedRecs, preparedRecs, addedAdj, refinedMaxShift) = try sim.refineAgainstPlaybackSplines(
                recordings: optimizedRecordings,
                baseReplay: validated,
                road: resolvedRoad,
                currentMaxLonShift: finalMaxLonShift,
                options: options
            )
            extraLonAdj = addedAdj
            finalMaxLonShift = refinedMaxShift
            fittedStage7Recordings = preparedRecs
            if addedAdj > 0 {
                optimizedRecordings = refinedRecs
                optimized = RaceReplay(
                    version: validated.version,
                    title: validated.title,
                    circuit: validated.circuit,
                    recordings: optimizedRecordings,
                    totalLaps: validated.totalLaps,
                    startDate: validated.startDate,
                    trajectoryVersion: currentVersion
                )
                optimized = try optimized.validated()
            }
        }

        // CRITICAL: keep `optimized.recordings` with `motion == nil` during `afterAudit` so
        // piecewise-linear audit metrics match baseline bit-for-bit.
        let afterAudit = options.computeAuditMetrics
            ? audit(optimized, frame: frame, options: options)
            : nil

        // Carry Stage 7's already-fitted `ReplayMotion` directly into `RacePackLock.write`
        // so `preparingMotion()` doesn't refit all drivers from scratch.
        if attachFittedMotion, let preparedRecs = fittedStage7Recordings {
            optimized = RaceReplay(
                version: optimized.version,
                title: optimized.title,
                circuit: optimized.circuit,
                recordings: preparedRecs,
                totalLaps: optimized.totalLaps,
                startDate: optimized.startDate,
                trajectoryVersion: optimized.trajectoryVersion
            )
        }

        let inputSamples = validated.recordings.reduce(0) { $0 + $1.samples.count }
        let outputSamples = optimized.recordings.reduce(0) { $0 + $1.samples.count }
        let report = Report(
            title: optimized.title,
            circuitID: circuitID,
            trajectoryVersion: currentVersion,
            drivers: optimized.recordings.count,
            inputSamples: inputSamples,
            outputSamples: outputSamples,
            usedSurveyedRoad: resolvedRoad != nil,
            usedCanonicalLine: frame.usedCanonicalLine,
            roadSHA256: frame.roadSHA256,
            lineSHA256: frame.lineSHA256,
            passingEncounters: encounters.count,
            longitudinalAdjustments: lonAdjustments + extraLonAdj,
            maxLongitudinalShiftMeters: finalMaxLonShift,
            before: beforeAudit,
            after: afterAudit
        )
        return (optimized, report)
    }

    static func optimizeSaved(
        _ saved: SavedRaceReplay,
        road: MiamiRoad? = nil,
        overtakes: [OvertakeEvent] = [],
        weather: [WeatherSample] = [],
        options: Options = .default
    ) throws -> (saved: SavedRaceReplay, report: Report) {
        try optimizeSavedInternal(
            saved,
            road: road,
            overtakes: overtakes,
            weather: weather,
            options: options,
            attachFittedMotion: false
        )
    }

    private static func optimizeSavedInternal(
        _ saved: SavedRaceReplay,
        road: MiamiRoad? = nil,
        overtakes: [OvertakeEvent] = [],
        weather: [WeatherSample] = [],
        options: Options = .default,
        attachFittedMotion: Bool = false
    ) throws -> (saved: SavedRaceReplay, report: Report) {
        let (replay, report) = try optimizeInternal(
            saved.replay,
            circuitID: saved.circuitID,
            road: road,
            overtakes: overtakes,
            weather: weather,
            options: options,
            attachFittedMotion: attachFittedMotion
        )
        let updated = SavedRaceReplay(
            version: saved.version,
            circuitID: saved.circuitID,
            year: saved.year,
            sessionKey: saved.sessionKey,
            downloadedAt: saved.downloadedAt,
            replay: replay
        )
        return (updated, report)
    }

    /// Translates an existing downloaded `.stintpack` bundle in place (reading from `raw_replay.json`
    /// when preserved so every re-optimization starts from untouched download coordinates),
    /// rebuilds `motion.bin`, and atomically re-locks the bundle with fresh SHA-256 checksums.
    static func optimizePack(
        at bundleURL: URL,
        road: MiamiRoad? = nil,
        options: Options = .default
    ) throws -> (pack: RacePack, report: Report) {
        try optimizePack(from: bundleURL, to: nil, road: road, options: options)
    }

    static func optimizePack(
        from sourceURL: URL,
        to destinationURL: URL? = nil,
        road: MiamiRoad? = nil,
        options: Options = .default
    ) throws -> (pack: RacePack, report: Report) {
        let targetURL = destinationURL ?? sourceURL
        let input = try RacePackLock.readForOptimization(from: sourceURL, verifyLock: true)
        let preservedRaw: SavedRaceReplay?
        let preEncodedRaw: (data: Data, sha256: String)?
        let sourceSaved: SavedRaceReplay
        let rectificationSummary: String?

        if let rawSaved = input.rawReplay {
            preservedRaw = rawSaved
            preEncodedRaw = input.preEncodedRawReplay.map { ($0.data, $0.sha256) }
            let (rectified, rectReport) = try ReplayRectifier.rectifySaved(rawSaved)
            sourceSaved = rectified
            rectificationSummary = rectReport.summary
        } else if let fallback = input.fallbackSavedReplay {
            // Preserve untouched pre-optimization coordinates even when upgrading legacy packs
            // created before `raw_replay.json` was archived.
            if fallback.replay.trajectoryVersion == nil {
                preservedRaw = fallback
                preEncodedRaw = nil
                let (rectified, rectReport) = try ReplayRectifier.rectifySaved(fallback)
                sourceSaved = rectified
                rectificationSummary = rectReport.summary
            } else {
                preservedRaw = nil
                preEncodedRaw = nil
                sourceSaved = fallback
                rectificationSummary = input.manifest.rectificationSummary
            }
        } else {
            throw ReplayError.invalid("Race pack is missing replay telemetry.")
        }

        let (optimizedSaved, report) = try optimizeSavedInternal(
            sourceSaved,
            road: road,
            overtakes: input.extras.overtakes,
            weather: input.extras.weather,
            options: options,
            attachFittedMotion: true
        )

        let updatedPack = try RacePackLock.write(
            savedReplay: optimizedSaved,
            rawReplay: preservedRaw,
            preEncodedRawReplay: preEncodedRaw,
            raceName: input.manifest.raceName,
            extras: input.extras,
            preEncodedExtras: (input.preEncodedExtras.data, input.preEncodedExtras.sha256),
            audioFiles: input.audioFiles,
            preComputedAudioChecksums: input.audioChecksums,
            rectificationSummary: rectificationSummary,
            optimizationSummary: report.summary,
            roadSHA256: report.roadSHA256,
            lineSHA256: report.lineSHA256,
            to: targetURL
        )
        return (updatedPack, report)
    }

    /// Translates a standalone downloaded `.json` replay (`SavedRaceReplay` or `RaceReplay`).
    static func optimizeFile(
        at url: URL,
        outputURL: URL? = nil,
        circuitID: String? = nil,
        road: MiamiRoad? = nil,
        options: Options = .default
    ) throws -> Report {
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let destination = outputURL ?? url

        if let saved = try? decoder.decode(SavedRaceReplay.self, from: data) {
            let (rectified, _) = try ReplayRectifier.rectifySaved(saved)
            let (optimized, report) = try optimizeSaved(rectified, road: road, options: options)
            let encoded = try encoder.encode(optimized)
            try encoded.write(to: destination, options: .atomic)
            return report
        }
        let raw = try decoder.decode(RaceReplay.self, from: data)
        let (rectified, _) = try ReplayRectifier.rectify(raw)
        let (optimized, report) = try optimize(rectified, circuitID: circuitID, road: road, options: options)
        let encoded = try encoder.encode(optimized)
        try encoded.write(to: destination, options: .atomic)
        return report
    }

    /// Independently evaluates physical 2D OBB overlaps, racing-line adherence, and off-track
    /// excursions across the replay (optionally through fitted `ReplayMotion` interpolation).
    static func audit(
        _ replay: RaceReplay,
        circuitID: String? = nil,
        road: MiamiRoad? = nil,
        sampleStep: Double = 0.25,
        useMotionInterpolation: Bool = false,
        options: Options = .default
    ) throws -> AuditMetrics {
        let resolvedRoad: MiamiRoad? = road ?? circuitID.flatMap { VenueCircuit(rawValue: $0.lowercased()) }.flatMap { try? MiamiRoad(circuit: $0) }
        let frame = try TrackFrame(replay: replay, road: resolvedRoad, options: options)
        let evaluated = useMotionInterpolation ? replay.preparingMotion() : replay
        return audit(evaluated, frame: frame, sampleStep: sampleStep, options: options)
    }

    // MARK: - Internal Audit Implementation

    fileprivate static func audit(
        _ replay: RaceReplay,
        frame: TrackFrame,
        sampleStep: Double? = nil,
        options: Options
    ) -> AuditMetrics {
        let recs = replay.recordings
        let n = recs.count
        let duration = replay.duration
        guard n > 0, duration > 0 else {
            return AuditMetrics(
                ticksEvaluated: 0, movingBoxOverlaps: 0, stationaryBoxOverlaps: 0, totalBoxOverlaps: 0,
                minCenterDistanceMeters: .infinity, racingSamples: 0, nonPassingRacingSamples: 0,
                nonPassingOnLineSamples: 0, onRacingLineFraction: 1,
                meanRacingLineErrorMeters: 0, p90RacingLineErrorMeters: 0, offTrackMovingSamples: 0
            )
        }
        let dt = sampleStep ?? max(0.20, options.gridStepSeconds)
        let ticks = max(1, Int(floor(duration / dt)) + 1)
        let availableFrom = recs.map(\.movingStartDelay)
        let endTimes = recs.map { $0.samples.last?.time ?? 0 }
        let halfL = options.carLength * 0.5
        let halfW = options.carWidth * 0.5
        let checkRadiusSq = pow(hypot(halfL, halfW) * 2.0 + 0.5, 2)

        struct AuditSample {
            var xz: SIMD2<Double> = .zero
            var fwd: SIMD2<Double> = SIMD2(0, -1)
            var y: Double = 0
            var sMod: Double = 0
            var lat: Double = 0
            var halfWidth: Double = 0
            /// bit 0: active, bit 1: moving, bit 2: onTrack
            var flags: UInt8 = 0
        }

        let totalSamples = max(1, ticks * n)
        let samplesBuf = UnsafeMutablePointer<AuditSample>.allocate(capacity: totalSamples)
        defer { samplesBuf.deallocate() }

        // Phase A: Project each driver sequentially across `0..<ticks` in parallel across drivers,
        // preserving exact per-driver sequential `hint` and monotone `cursor` propagation.
        ParallelExec.parallelFor(n) { i in
            let rec = recs[i]
            let avail = availableFrom[i]
            let endT = endTimes[i]
            let pitStops = rec.pitStops
            let pitReachSq = (frame.pitHalfWidth + 4.5) * (frame.pitHalfWidth + 4.5)
            var hint: Int? = nil
            var cursor = 0

            for k in 0..<ticks {
                let cellIdx = k &* n &+ i
                let t = min(duration, Double(k) * dt)
                guard t >= avail, t <= endT else {
                    samplesBuf.advanced(by: cellIdx).initialize(to: AuditSample())
                    continue
                }
                let car = rec.kinematics(at: t, hintSegment: &cursor)
                let p = frame.geoToXZ(car.point)
                let proj = frame.project(p, headingDeg: car.heading, hintStation: hint)
                let spd: Double
                if let measured = car.speedKPH {
                    spd = measured
                } else {
                    let t0 = max(avail, t - 0.5)
                    let t1 = min(endT, t + 0.5)
                    if t1 > t0 + 0.05 {
                        var c0 = cursor
                        var c1 = cursor
                        let p0 = frame.geoToXZ(rec.kinematics(at: t0, hintSegment: &c0).point)
                        let p1 = frame.geoToXZ(rec.kinematics(at: t1, hintSegment: &c1).point)
                        spd = min(370.0, simd_distance(p0, p1) / (t1 - t0) * 3.6)
                    } else {
                        spd = 0
                    }
                }
                let isMoving = spd > 6.0
                let hw = frame.halfWidths[proj.station]
                let mainClearLim = hw + 1.5
                let mainClear = spd > 140 && proj.distSq <= mainClearLim * mainClearLim
                var carInPit = false
                var carY = proj.y
                if !mainClear, let pitProj = frame.projectPit(p) {
                    if pitProj.distSq < pitReachSq {
                        let pitStopActive = pitStops?.contains { t >= $0.entryTime - 2 && t <= $0.exitTime + 2 } ?? false
                        if pitStopActive || pitProj.distSq < proj.distSq {
                            carInPit = true
                            carY = pitProj.y
                        }
                    }
                }
                let trackLim = hw + (isMoving ? 12.0 : 5.0)
                let carOnTrack = !carInPit && proj.distSq <= trackLim * trackLim
                if !carInPit && !carOnTrack && !isMoving {
                    // Retired off-track car parked outside the circuit envelope (matches `MiamiRoad.locate`).
                    samplesBuf.advanced(by: cellIdx).initialize(to: AuditSample())
                    continue
                }
                hint = carOnTrack ? proj.station : nil
                let rad = car.heading * .pi / 180.0
                var fl: UInt8 = 1
                if isMoving { fl |= 2 }
                if carOnTrack { fl |= 4 }
                samplesBuf.advanced(by: cellIdx).initialize(to: AuditSample(
                    xz: p,
                    fwd: SIMD2(sin(rad), -cos(rad)),
                    y: carY,
                    sMod: proj.s,
                    lat: proj.lateral,
                    halfWidth: hw,
                    flags: fl
                ))
            }
        }

        // Phase B: Pairwise OBB & racing-line aggregation in parallel across up to 64 tick chunks,
        // merging counters and concatenating `lineErrors` in strict ascending chunk order.
        struct AuditChunk {
            let movingOverlaps: Int
            let stationaryOverlaps: Int
            let minDist: Double
            let racingSamples: Int
            let nonPassingSamples: Int
            let onLineSamples: Int
            let offTrackMoving: Int
            let lineErrors: [Double]
        }

        let numChunks = min(ticks, 64)
        let chunks: [AuditChunk] = ParallelExec.parallelMap(numChunks) { c in
            let kStart = c * ticks / numChunks
            let kEnd = (c + 1) * ticks / numChunks
            var cMovingOverlaps = 0
            var cStationaryOverlaps = 0
            var cMinDist = Double.infinity
            var cRacingSamples = 0
            var cNonPassingSamples = 0
            var cOnLineSamples = 0
            var cOffTrackMoving = 0
            var cLineErrors: [Double] = []
            cLineErrors.reserveCapacity((kEnd - kStart) * n / 2)
            var hasNearbyRival = [Bool](repeating: false, count: n)

            for k in kStart..<kEnd {
                let rowBase = k &* n
                for i in 0..<n { hasNearbyRival[i] = false }

                for i in 0..<n {
                    let si = samplesBuf[rowBase &+ i]
                    guard (si.flags & 1) != 0 else { continue }
                    let onTrackI = (si.flags & 4) != 0
                    let movingI = (si.flags & 2) != 0
                    for j in (i + 1)..<n {
                        let sj = samplesBuf[rowBase &+ j]
                        guard (sj.flags & 1) != 0 else { continue }
                        guard abs(si.y - sj.y) < 2.5 else { continue }
                        if onTrackI && (sj.flags & 4) != 0 {
                            let gap = abs(TrackFrame.wrappedDelta(sj.sMod - si.sMod, length: frame.lapLength))
                            if gap < 18.0 {
                                hasNearbyRival[i] = true
                                hasNearbyRival[j] = true
                            }
                        }
                        let delta = sj.xz - si.xz
                        let d2 = simd_length_squared(delta)
                        guard d2 < checkRadiusSq else { continue }
                        if OBB2D.overlaps(
                            centerA: si.xz, forwardA: si.fwd,
                            centerB: sj.xz, forwardB: sj.fwd,
                            halfLength: halfL, halfWidth: halfW
                        ) {
                            let d = sqrt(d2)
                            if d < cMinDist { cMinDist = d }
                            if movingI && (sj.flags & 2) != 0 {
                                cMovingOverlaps += 1
                            } else {
                                cStationaryOverlaps += 1
                            }
                        }
                    }
                }

                for i in 0..<n {
                    let si = samplesBuf[rowBase &+ i]
                    guard (si.flags & 7) == 7 else { continue }
                    cRacingSamples += 1
                    if abs(si.lat) > si.halfWidth - 0.96 {
                        cOffTrackMoving += 1
                    }
                    if !hasNearbyRival[i] {
                        cNonPassingSamples += 1
                        let err = abs(si.lat - frame.racingLineOffset(at: si.sMod))
                        cLineErrors.append(err)
                        if err <= options.onLineToleranceMeters {
                            cOnLineSamples += 1
                        }
                    }
                }
            }

            return AuditChunk(
                movingOverlaps: cMovingOverlaps,
                stationaryOverlaps: cStationaryOverlaps,
                minDist: cMinDist,
                racingSamples: cRacingSamples,
                nonPassingSamples: cNonPassingSamples,
                onLineSamples: cOnLineSamples,
                offTrackMoving: cOffTrackMoving,
                lineErrors: cLineErrors
            )
        }

        var movingOverlaps = 0
        var stationaryOverlaps = 0
        var minDist = Double.infinity
        var racingSamples = 0
        var nonPassingSamples = 0
        var onLineSamples = 0
        var offTrackMoving = 0
        var totalErrors = 0
        for ch in chunks {
            movingOverlaps += ch.movingOverlaps
            stationaryOverlaps += ch.stationaryOverlaps
            if ch.minDist < minDist { minDist = ch.minDist }
            racingSamples += ch.racingSamples
            nonPassingSamples += ch.nonPassingSamples
            onLineSamples += ch.onLineSamples
            offTrackMoving += ch.offTrackMoving
            totalErrors += ch.lineErrors.count
        }
        var lineErrors: [Double] = []
        lineErrors.reserveCapacity(totalErrors)
        for ch in chunks {
            lineErrors.append(contentsOf: ch.lineErrors)
        }

        lineErrors.sort()
        let meanErr = lineErrors.isEmpty ? 0 : lineErrors.reduce(0, +) / Double(lineErrors.count)
        let p90Err = lineErrors.isEmpty ? 0 : lineErrors[min(lineErrors.count - 1, Int(Double(lineErrors.count - 1) * 0.90))]
        let fraction = nonPassingSamples > 0 ? Double(onLineSamples) / Double(nonPassingSamples) : 1.0

        return AuditMetrics(
            ticksEvaluated: ticks,
            movingBoxOverlaps: movingOverlaps,
            stationaryBoxOverlaps: stationaryOverlaps,
            totalBoxOverlaps: movingOverlaps + stationaryOverlaps,
            minCenterDistanceMeters: minDist.isFinite ? minDist : 0,
            racingSamples: racingSamples,
            nonPassingRacingSamples: nonPassingSamples,
            nonPassingOnLineSamples: onLineSamples,
            onRacingLineFraction: fraction,
            meanRacingLineErrorMeters: meanErr,
            p90RacingLineErrorMeters: p90Err,
            offTrackMovingSamples: offTrackMoving
        )
    }
}

// MARK: - Exact 2D Oriented Bounding Box (SAT)

private enum OBB2D {
    /// Exact 2D Separating Axis Theorem overlap check for two equal-sized car rectangles.
    @inline(__always)
    static func overlaps(
        centerA: SIMD2<Double>, forwardA: SIMD2<Double>,
        centerB: SIMD2<Double>, forwardB: SIMD2<Double>,
        halfLength hl: Double, halfWidth hw: Double
    ) -> Bool {
        let delta = centerB - centerA
        let rMax = 2.0 * (hl * hl + hw * hw)
        if simd_length_squared(delta) >= 4.0 * rMax { return false }

        let rightA = SIMD2(-forwardA.y, forwardA.x)
        let rightB = SIMD2(-forwardB.y, forwardB.x)

        // Axis 1: forwardA
        let dFA = abs(simd_dot(delta, forwardA))
        let extFA = hl + hl * abs(simd_dot(forwardB, forwardA)) + hw * abs(simd_dot(rightB, forwardA))
        if dFA >= extFA { return false }

        // Axis 2: rightA
        let dRA = abs(simd_dot(delta, rightA))
        let extRA = hw + hl * abs(simd_dot(forwardB, rightA)) + hw * abs(simd_dot(rightB, rightA))
        if dRA >= extRA { return false }

        // Axis 3: forwardB
        let dFB = abs(simd_dot(delta, forwardB))
        let extFB = hl + hl * abs(simd_dot(forwardA, forwardB)) + hw * abs(simd_dot(rightA, forwardB))
        if dFB >= extFB { return false }

        // Axis 4: rightB
        let dRB = abs(simd_dot(delta, rightB))
        let extRB = hw + hl * abs(simd_dot(forwardA, rightB)) + hw * abs(simd_dot(rightA, rightB))
        if dRB >= extRB { return false }

        return true
    }

    /// Returns positive longitudinal & lateral penetrations in the shared road frame when two
    /// cars overlap under exact 2D SAT, or `nil` when separated.
    @inline(__always)
    static func penetration(
        centerA: SIMD2<Double>, forwardA: SIMD2<Double>,
        centerB: SIMD2<Double>, forwardB: SIMD2<Double>,
        roadForward: SIMD2<Double>, roadRight: SIMD2<Double>,
        halfLength hl: Double, halfWidth hw: Double
    ) -> (lon: Double, lat: Double)? {
        guard overlaps(
            centerA: centerA, forwardA: forwardA,
            centerB: centerB, forwardB: forwardB,
            halfLength: hl, halfWidth: hw
        ) else { return nil }

        let delta = centerB - centerA
        let rightA = SIMD2(-forwardA.y, forwardA.x)
        let rightB = SIMD2(-forwardB.y, forwardB.x)

        let extLonA = hl * abs(simd_dot(forwardA, roadForward)) + hw * abs(simd_dot(rightA, roadForward))
        let extLonB = hl * abs(simd_dot(forwardB, roadForward)) + hw * abs(simd_dot(rightB, roadForward))
        let lonPen = (extLonA + extLonB) - abs(simd_dot(delta, roadForward))

        let extLatA = hl * abs(simd_dot(forwardA, roadRight)) + hw * abs(simd_dot(rightA, roadRight))
        let extLatB = hl * abs(simd_dot(forwardB, roadRight)) + hw * abs(simd_dot(rightB, roadRight))
        let latPen = (extLatA + extLatB) - abs(simd_dot(delta, roadRight))

        return (max(0, lonPen), max(0, latPen))
    }
}

// MARK: - Track Reference Frame & Optimal Racing Line

private struct TrackFrame {
    /// 128-byte packed per-station geometry (1 Apple Silicon L1 cache line).
    struct StationRow {
        var center: SIMD2<Double>        // 16B  [0..15]
        var ab: SIMD2<Double>            // 16B  [16..31]  centers[(i+1)%n] - centers[i]
        var tangent: SIMD2<Double>       // 16B  [32..47]
        var cumDist: Double              //  8B  [48..55]  sentinel rows[n].cumDist = dists[n]
        var invSegSpan: Double           //  8B  [56..63]  span > 1e-6 ? 1.0 / span : 0.0
        var invLenSq: Double             //  8B  [64..71]  lenSq > 1e-9 ? 1.0 / lenSq : 0.0
        var elevation: Double            //  8B  [72..79]
        var halfWidth: Double            //  8B  [80..87]
        var safeHalfWidth: Double        //  8B  [88..95]
        var curvature: Double            //  8B  [96..103]
        var canonicalOffset: Double      //  8B  [104..111]
        var minLimit: Double             //  8B  [112..119]
        var maxLimit: Double             //  8B  [120..127]
    }

    /// 64-byte packed per-vertex pit polyline geometry.
    struct PitRow {
        var point: SIMD2<Double>         // 16B  [0..15]
        var ab: SIMD2<Double>            // 16B  [16..31]
        var arc: Double                  //  8B  [32..39]
        var elevation: Double            //  8B  [40..47]
        var invSegSpan: Double           //  8B  [48..55]
        var invLenSq: Double             //  8B  [56..63]
    }

    let origin: GeoPoint
    /// Positive meters per degree of longitude (East = +X).
    let lonScale: Double
    /// Positive meters per degree of latitude (South = +Z, matching `MiamiRoad`).
    let latScale: Double
    let invLonScale: Double
    let invLatScale: Double

    /// Contiguous packed rows (`stationCount + 1`, sentinel `rows[stationCount]` mirrors `rows[0]`
    /// with `cumDist = dists[stationCount]`), eliminating `% n` modulo on hot segment lookups.
    let rows: [StationRow]
    let stationCount: Int
    /// External station-indexed views preserved for callers (`audit`, Stage 1, Stage 6).
    let halfWidths: [Double]
    let globalMinHalfWidth: Double
    let maxSegmentLength: Double
    let neighborhoodMinHardLim: [Double]
    let curvatures: [Double]
    let crossoverMask: [Bool]
    let hasCrossovers: Bool

    let lapLength: Double
    let invLapLength: Double
    let halfLapLength: Double
    let stationLUT: [Int32]
    let invBinWidth: Double
    let minBranchSep: Int

    // Flat 2D CSR spatial grid for main track (32m cells).
    let gridMinX: Int
    let gridMinZ: Int
    let gridWidth: Int
    let gridHeight: Int
    let cellOffsets: [Int32]
    let cellStations: [Int32]
    let cellSingleBranch: [Bool]

    // Pit lane packed geometry, O(1) LUT, AABB guard, and flat 2D CSR grid.
    let pitRows: [PitRow]
    let pitLength: Double
    let pitHalfWidth: Double
    let pitLUT: [Int32]
    let pitInvBinWidth: Double
    let pitBoundMin: SIMD2<Double>
    let pitBoundMax: SIMD2<Double>
    let pitGridMinX: Int
    let pitGridMinZ: Int
    let pitGridWidth: Int
    let pitGridHeight: Int
    let pitCellOffsets: [Int32]
    let pitCellSegments: [Int32]

    let racingLineKnots: [Double]
    let stationsPerKnot: Double
    let usedSurveyedRoad: Bool
    let usedCanonicalLine: Bool
    let roadSHA256: String?
    let lineSHA256: String?
    let cumulativeTurnDeg: [Double]

    init(replay: RaceReplay, road: MiamiRoad?, options: RaceTrajectoryOptimizer.Options) throws {
        var rawCenters: [SIMD2<Double>] = []
        var rawElevations: [Double] = []
        var rawHalfWidths: [Double] = []
        var rawCrossovers: [Bool] = []
        var loadedRoadSHA: String?
        var loadedLineSHA: String?
        var loadedCanonical: [MiamiRoad.CanonicalLine] = []
        var pPts: [SIMD2<Double>] = []
        var pY: [Double] = []
        var pArc: [Double] = []
        var totalPit = 0.0

        if let road, road.stations.count >= 3 {
            usedSurveyedRoad = true
            loadedRoadSHA = road.roadSHA256
            loadedLineSHA = road.lineSHA256
            loadedCanonical = road.canonicalLine
            origin = road.origin
            lonScale = abs(road.scale.x)
            latScale = abs(road.scale.y)
            let n = road.stations.count
            rawCenters.reserveCapacity(n)
            rawElevations.reserveCapacity(n)
            rawHalfWidths.reserveCapacity(n)
            rawCrossovers = [Bool](repeating: false, count: n)
            for i in 0..<n {
                let st = road.stations[i]
                rawCenters.append(SIMD2(Double(st.center.x), Double(st.center.z)))
                rawElevations.append(Double(st.center.y))
                rawHalfWidths.append(Double(st.halfWidth))
            }
            for span in road.structures.crossoverBranches {
                for i in 0..<n where span.contains(i, count: n) {
                    rawCrossovers[i] = true
                }
            }

            // Pit polyline from surveyed road.
            pPts.reserveCapacity(road.pit.count)
            pY.reserveCapacity(road.pit.count)
            pArc.reserveCapacity(road.pit.count)
            for (k, pt) in road.pit.enumerated() {
                let xz = SIMD2(Double(pt.x), Double(pt.z))
                if k > 0 { totalPit += simd_distance(pPts[k - 1], xz) }
                pPts.append(xz)
                pY.append(Double(pt.y))
                pArc.append(totalPit)
            }
            pitLength = totalPit
            pitHalfWidth = Double(road.pitHalfWidth)
        } else {
            usedSurveyedRoad = false
            let denseRoute = CircuitRoute.smoothed(points: replay.circuit, spacing: 2.0)
            var pts = denseRoute.points
            if pts.count > 1, pts.first == pts.last { pts.removeLast() }
            guard pts.count >= 3 else {
                throw ReplayError.invalid("Circuit has fewer than 3 valid points.")
            }
            origin = pts[0]
            let mpd = OpenF1MapTransform.metersPerDegree(atLatitude: origin.latitude)
            lonScale = mpd.x
            latScale = mpd.y
            let n = pts.count
            rawCenters.reserveCapacity(n)
            for p in pts {
                let dLon = Self.wrapSigned180(p.longitude - origin.longitude)
                rawCenters.append(SIMD2(dLon * lonScale, -(p.latitude - origin.latitude) * latScale))
            }
            // Ensure station order follows the race driving direction.
            if Self.shouldReverseDirection(centers: rawCenters, replay: replay, origin: origin, lonScale: lonScale, latScale: latScale) {
                rawCenters.reverse()
            }
            rawElevations = [Double](repeating: 0, count: rawCenters.count)
            rawHalfWidths = [Double](repeating: options.fallbackHalfWidthMeters, count: rawCenters.count)
            rawCrossovers = [Bool](repeating: false, count: rawCenters.count)
            pitLength = 0
            pitHalfWidth = 5.0
        }

        invLonScale = 1.0 / lonScale
        invLatScale = 1.0 / latScale

        let n = rawCenters.count
        stationCount = n
        halfWidths = rawHalfWidths
        globalMinHalfWidth = rawHalfWidths.min() ?? options.fallbackHalfWidthMeters
        var safeHW = [Double](repeating: options.fallbackHalfWidthMeters, count: n)
        for i in 0..<n {
            var m = rawHalfWidths[i]
            for off in -3...3 {
                let idx = ((i + off) % n + n) % n
                if rawHalfWidths[idx] < m { m = rawHalfWidths[idx] }
            }
            safeHW[i] = m
        }
        crossoverMask = rawCrossovers
        hasCrossovers = rawCrossovers.contains(true)

        var dists = [Double](repeating: 0, count: n + 1)
        var maxSeg = 0.0
        for i in 0..<n {
            let segLen = simd_distance(rawCenters[i], rawCenters[(i + 1) % n])
            if segLen > maxSeg { maxSeg = segLen }
            dists[i + 1] = dists[i] + segLen
        }
        maxSegmentLength = maxSeg
        let computedLapLength = max(1.0, dists[n])
        lapLength = computedLapLength
        invLapLength = 1.0 / computedLapLength
        halfLapLength = 0.5 * computedLapLength

        let tanRadius = min(3, max(1, n / 3))
        var tans: [SIMD2<Double>] = []
        tans.reserveCapacity(n)
        for i in 0..<n {
            let chord = rawCenters[(i + tanRadius) % n] - rawCenters[(i + n - tanRadius) % n]
            let len = simd_length(chord)
            let t = len > 1e-6 ? chord / len : SIMD2(0, -1)
            tans.append(t)
        }

        // Curvature matching `MiamiRoad.bend` (positive = right turn).
        let bendSpacing = min(7, max(1, n / 3))
        var curvs: [Double] = []
        curvs.reserveCapacity(n)
        for i in 0..<n {
            let a = rawCenters[i] - rawCenters[(i + n - bendSpacing) % n]
            let b = rawCenters[(i + bendSpacing) % n] - rawCenters[i]
            let denom = simd_length(a) * simd_length(b) * simd_length(a + b)
            curvs.append(denom > 1e-3 ? 2.0 * (a.x * b.y - a.y * b.x) / denom : 0)
        }
        curvatures = curvs

        // Cumulative heading change in degrees for upcoming-corner detection.
        var cumTurn = [Double](repeating: 0, count: n + 1)
        for i in 0..<n {
            let a = tans[i]
            let b = tans[(i + 1) % n]
            let turnRad = atan2(a.x * b.y - a.y * b.x, simd_dot(a, b))
            cumTurn[i + 1] = cumTurn[i] + turnRad * 180.0 / .pi
        }
        cumulativeTurnDeg = cumTurn

        roadSHA256 = loadedRoadSHA
        lineSHA256 = loadedLineSHA

        // Canonical minimum-time/QP racing line + asymmetric track boundaries when <Stem>Line.bin is bundled;
        // otherwise fall back to exact banded minimum-curvature box-QP via `RacingLine.solve`.
        let canonicalOffs: [Double]
        let minLims: [Double]
        let maxLims: [Double]
        if loadedCanonical.count == n {
            usedCanonicalLine = true
            canonicalOffs = loadedCanonical.map { Double($0.offset) }
            minLims = (0..<n).map { i in
                let cap = max(0.0, safeHW[i] - 1.24)
                return max(-cap, min(0.0, Double(loadedCanonical[i].minOffset)))
            }
            maxLims = (0..<n).map { i in
                let cap = max(0.0, safeHW[i] - 1.24)
                return min(cap, max(0.0, Double(loadedCanonical[i].maxOffset)))
            }
            racingLineKnots = canonicalOffs
            stationsPerKnot = 1.0
        } else {
            usedCanonicalLine = false
            canonicalOffs = [Double](repeating: 0.0, count: n)
            minLims = (0..<n).map { -max(0.0, safeHW[$0] - options.edgeMargin) }
            maxLims = (0..<n).map { max(0.0, safeHW[$0] - options.edgeMargin) }
            let knotCount = max(3, n / 3)
            let strideVal = Double(n) / Double(knotCount)
            stationsPerKnot = strideVal
            let spacing = computedLapLength / Double(knotCount)
            let widthRadius = Int(ceil(2.0 * strideVal)) + 1
            var bends: [Double] = []
            var limits: [Double] = []
            bends.reserveCapacity(knotCount)
            limits.reserveCapacity(knotCount)
            for i in 0..<knotCount {
                let j = Int((Double(i) * strideVal).rounded()) % n
                var minW = Double.infinity
                for offset in -widthRadius...widthRadius {
                    let idx = ((j + offset) % n + n) % n
                    if rawHalfWidths[idx] < minW { minW = rawHalfWidths[idx] }
                }
                bends.append(curvs[j])
                limits.append(max(0.0, minW - options.racingLineMargin))
            }
            racingLineKnots = RacingLine.solve(curvature: bends, limits: limits, spacing: spacing)
        }

        // Pack 128-byte StationRow array with sentinel at index `n`.
        var packedRows: [StationRow] = []
        packedRows.reserveCapacity(n + 1)
        for i in 0..<n {
            let j = (i + 1 == n) ? 0 : (i + 1)
            let ab = rawCenters[j] - rawCenters[i]
            let lenSq = simd_length_squared(ab)
            let invLenSq = lenSq > 1e-9 ? 1.0 / lenSq : 0.0
            let span = dists[i + 1] - dists[i]
            let invSegSpan = span > 1e-6 ? 1.0 / span : 0.0
            packedRows.append(StationRow(
                center: rawCenters[i],
                ab: ab,
                tangent: tans[i],
                cumDist: dists[i],
                invSegSpan: invSegSpan,
                invLenSq: invLenSq,
                elevation: rawElevations[i],
                halfWidth: rawHalfWidths[i],
                safeHalfWidth: safeHW[i],
                curvature: curvs[i],
                canonicalOffset: canonicalOffs[i],
                minLimit: minLims[i],
                maxLimit: maxLims[i]
            ))
        }
        var sentinelRow = packedRows[0]
        sentinelRow.cumDist = dists[n]
        packedRows.append(sentinelRow)
        rows = packedRows

        // O(1) uniform station LUT (`stationLUT[b]` = largest station with `cumDist[i] <= b * binWidth`).
        let binWidth = computedLapLength / Double(n)
        invBinWidth = Double(n) / computedLapLength
        var sLUT = [Int32](repeating: 0, count: n)
        var curSt = 0
        for b in 0..<n {
            let target = Double(b) * binWidth
            while curSt + 1 < n && dists[curSt + 1] <= target {
                curSt += 1
            }
            sLUT[b] = Int32(curSt)
        }
        stationLUT = sLUT

        // Flat 2D CSR spatial grid for main track (32m cells).
        var gMinX = Int.max, gMaxX = Int.min
        var gMinZ = Int.max, gMaxZ = Int.min
        var stCellX = [Int](repeating: 0, count: n)
        var stCellZ = [Int](repeating: 0, count: n)
        for i in 0..<n {
            let cx = Int(floor(rawCenters[i].x * 0.03125))
            let cz = Int(floor(rawCenters[i].y * 0.03125))
            stCellX[i] = cx
            stCellZ[i] = cz
            if cx < gMinX { gMinX = cx }
            if cx > gMaxX { gMaxX = cx }
            if cz < gMinZ { gMinZ = cz }
            if cz > gMaxZ { gMaxZ = cz }
        }
        gridMinX = gMinX
        gridMinZ = gMinZ
        let gW = gMaxX - gMinX + 1
        let gH = gMaxZ - gMinZ + 1
        gridWidth = gW
        gridHeight = gH
        let cellCount = gW * gH
        var cCounts = [Int32](repeating: 0, count: cellCount)
        for i in 0..<n {
            cCounts[(stCellZ[i] - gMinZ) * gW + (stCellX[i] - gMinX)] += 1
        }
        var cOffsets = [Int32](repeating: 0, count: cellCount + 1)
        var running: Int32 = 0
        for c in 0..<cellCount {
            cOffsets[c] = running
            running += cCounts[c]
        }
        cOffsets[cellCount] = running
        var cCursor = cOffsets
        var cStations = [Int32](repeating: 0, count: n)
        for i in 0..<n {
            let cIdx = (stCellZ[i] - gMinZ) * gW + (stCellX[i] - gMinX)
            let dst = Int(cCursor[cIdx])
            cStations[dst] = Int32(i)
            cCursor[cIdx] = Int32(dst + 1)
        }
        cellOffsets = cOffsets
        cellStations = cStations

        // Precompute per-cell single-branch flag: true whenever the 3x3 neighborhood is non-empty
        // and all stations in it lie within a circular arc shorter than `minSep`.
        let minSep = min(35, max(6, n / 12))
        minBranchSep = minSep
        var singleBranch = [Bool](repeating: false, count: cellCount)
        var scratchStations: [Int] = []
        scratchStations.reserveCapacity(128)
        for gz in 0..<gH {
            let z0 = max(0, gz - 1), z1 = min(gH - 1, gz + 1)
            for gx in 0..<gW {
                let x0 = max(0, gx - 1), x1 = min(gW - 1, gx + 1)
                scratchStations.removeAll(keepingCapacity: true)
                for nz in z0...z1 {
                    let rowBase = nz * gW
                    let start = Int(cOffsets[rowBase + x0])
                    let end = Int(cOffsets[rowBase + x1 + 1])
                    for idx in start..<end {
                        scratchStations.append(Int(cStations[idx]))
                    }
                }
                guard !scratchStations.isEmpty else { continue }
                if scratchStations.count == 1 {
                    singleBranch[gz * gW + gx] = true
                    continue
                }
                scratchStations.sort()
                var maxGap = (scratchStations[0] + n) - scratchStations[scratchStations.count - 1]
                for k in 1..<scratchStations.count {
                    let gap = scratchStations[k] - scratchStations[k - 1]
                    if gap > maxGap { maxGap = gap }
                }
                if n - maxGap < minSep {
                    singleBranch[gz * gW + gx] = true
                }
            }
        }
        cellSingleBranch = singleBranch

        // Precompute exact 3x3 cell-neighborhood lower bound on Stage 6 `hardLim`
        // for triangle-inequality projection skipping.
        var hardLims = [Double](repeating: 0, count: n)
        for q in 0..<n {
            let curvPad = min(0.45, abs(curvs[q]) * 6.0)
            hardLims[q] = max(0.0, rawHalfWidths[q] - 1.24 - curvPad)
        }
        var localMinHL = [Double](repeating: 0, count: n)
        for i in 0..<n {
            let gx = stCellX[i] - gMinX
            let gz = stCellZ[i] - gMinZ
            let x0 = max(0, gx - 1), x1 = min(gW - 1, gx + 1)
            let z0 = max(0, gz - 1), z1 = min(gH - 1, gz + 1)
            var mn = hardLims[i]
            for nz in z0...z1 {
                let rowBase = nz * gW
                let start = Int(cOffsets[rowBase + x0])
                let end = Int(cOffsets[rowBase + x1 + 1])
                for idx in start..<end {
                    let hl = hardLims[Int(cStations[idx])]
                    if hl < mn { mn = hl }
                }
            }
            localMinHL[i] = mn
        }
        neighborhoodMinHardLim = localMinHL

        // Pit lane packed rows, O(1) LUT, AABB guard, and flat 2D CSR spatial grid.
        let m = pPts.count
        if m >= 2 {
            var packedPit: [PitRow] = []
            packedPit.reserveCapacity(m)
            for k in 0..<(m - 1) {
                let ab = pPts[k + 1] - pPts[k]
                let lenSq = simd_length_squared(ab)
                let invLenSq = lenSq > 1e-9 ? 1.0 / lenSq : 0.0
                let span = pArc[k + 1] - pArc[k]
                let invSegSpan = span > 1e-6 ? 1.0 / span : 0.0
                packedPit.append(PitRow(
                    point: pPts[k], ab: ab, arc: pArc[k], elevation: pY[k],
                    invSegSpan: invSegSpan, invLenSq: invLenSq
                ))
            }
            packedPit.append(PitRow(
                point: pPts[m - 1], ab: .zero, arc: pArc[m - 1], elevation: pY[m - 1],
                invSegSpan: 0.0, invLenSq: 0.0
            ))
            pitRows = packedPit

            let segCount = m - 1
            var pLUT = [Int32](repeating: 0, count: segCount)
            if totalPit > 1e-6 {
                let pitBinWidth = totalPit / Double(segCount)
                pitInvBinWidth = Double(segCount) / totalPit
                var curK = 0
                for b in 0..<segCount {
                    let target = Double(b) * pitBinWidth
                    while curK + 1 < segCount && pArc[curK + 1] <= target {
                        curK += 1
                    }
                    pLUT[b] = Int32(curK)
                }
            } else {
                pitInvBinWidth = 0.0
            }
            pitLUT = pLUT

            var pEntries: [(cx: Int, cz: Int, seg: Int32)] = []
            pEntries.reserveCapacity(segCount * 2)
            var pMinX = Int.max, pMaxX = Int.min
            var pMinZ = Int.max, pMaxZ = Int.min
            @inline(__always)
            func recordPitKey(_ p: SIMD2<Double>) -> (Int, Int) {
                let cx = Int(floor(p.x * 0.03125))
                let cz = Int(floor(p.y * 0.03125))
                if cx < pMinX { pMinX = cx }
                if cx > pMaxX { pMaxX = cx }
                if cz < pMinZ { pMinZ = cz }
                if cz > pMaxZ { pMaxZ = cz }
                return (cx, cz)
            }
            for k in 0..<segCount {
                let a = pPts[k], b = pPts[k + 1]
                let ka = recordPitKey(a)
                let kb = recordPitKey(b)
                let km = recordPitKey((a + b) * 0.5)
                let seg32 = Int32(k)
                pEntries.append((ka.0, ka.1, seg32))
                if kb != ka { pEntries.append((kb.0, kb.1, seg32)) }
                if km != ka && km != kb { pEntries.append((km.0, km.1, seg32)) }
            }
            pitGridMinX = pMinX
            pitGridMinZ = pMinZ
            let pW = pMaxX - pMinX + 1
            let pH = pMaxZ - pMinZ + 1
            pitGridWidth = pW
            pitGridHeight = pH
            let pCellCount = pW * pH
            var pCounts = [Int32](repeating: 0, count: pCellCount)
            for e in pEntries {
                pCounts[(e.cz - pMinZ) * pW + (e.cx - pMinX)] += 1
            }
            var pOffsets = [Int32](repeating: 0, count: pCellCount + 1)
            var pRun: Int32 = 0
            for c in 0..<pCellCount {
                pOffsets[c] = pRun
                pRun += pCounts[c]
            }
            pOffsets[pCellCount] = pRun
            var pCursor = pOffsets
            var pSegs = [Int32](repeating: 0, count: pEntries.count)
            for e in pEntries {
                let cIdx = (e.cz - pMinZ) * pW + (e.cx - pMinX)
                let dst = Int(pCursor[cIdx])
                pSegs[dst] = e.seg
                pCursor[cIdx] = Int32(dst + 1)
            }
            pitCellOffsets = pOffsets
            pitCellSegments = pSegs
            // Exact 3x3 cell-grid support AABB (covers all points whose 3x3 query touches pitGrid;
            // strictly >= 32m..64m beyond pit polyline so callers like `audit` never miss a hit).
            pitBoundMin = SIMD2(Double(pMinX - 1) * 32.0, Double(pMinZ - 1) * 32.0)
            pitBoundMax = SIMD2(Double(pMaxX + 2) * 32.0, Double(pMaxZ + 2) * 32.0)
        } else {
            pitRows = m == 1 ? [PitRow(point: pPts[0], ab: .zero, arc: pArc[0], elevation: pY[0], invSegSpan: 0, invLenSq: 0)] : []
            pitLUT = []
            pitInvBinWidth = 0.0
            pitGridMinX = 0
            pitGridMinZ = 0
            pitGridWidth = 0
            pitGridHeight = 0
            pitCellOffsets = []
            pitCellSegments = []
            pitBoundMin = SIMD2(.infinity, .infinity)
            pitBoundMax = SIMD2(-.infinity, -.infinity)
        }
    }

    private static func shouldReverseDirection(
        centers: [SIMD2<Double>],
        replay: RaceReplay,
        origin: GeoPoint,
        lonScale: Double,
        latScale: Double
    ) -> Bool {
        let n = centers.count
        guard n >= 6 else { return false }
        let step = max(1, n / 120)
        var votes = 0
        for rec in replay.recordings.prefix(5) {
            var prevIdx: Int?
            var count = 0
            for sample in rec.samples {
                guard (sample.speedKPH ?? 20) > 15 else { prevIdx = nil; continue }
                let dLon = Self.wrapSigned180(sample.longitude - origin.longitude)
                let p = SIMD2(dLon * lonScale, -(sample.latitude - origin.latitude) * latScale)
                var bestI = 0
                var bestD2 = Double.infinity
                var idx = 0
                while idx < n {
                    let d2 = simd_distance_squared(centers[idx], p)
                    if d2 < bestD2 { bestD2 = d2; bestI = idx }
                    idx += step
                }
                if let prev = prevIdx {
                    var delta = bestI - prev
                    if delta > n / 2 { delta -= n }
                    else if delta < -n / 2 { delta += n }
                    if abs(delta) >= step && abs(delta) < n / 4 {
                        votes += delta > 0 ? 1 : -1
                        count += 1
                    }
                }
                prevIdx = bestI
                if count >= 40 { break }
            }
        }
        return votes < 0
    }

    @inline(__always)
    private static func wrapSigned180(_ deg: Double) -> Double {
        if deg >= -180.0 && deg < 180.0 { return deg }
        var d = deg.addingProduct(-floor((deg + 180.0) * (1.0 / 360.0)), 360.0)
        if d >= 180.0 { d -= 360.0 }
        else if d < -180.0 { d += 360.0 }
        return d
    }

    @inline(__always)
    func wrapS(_ s: Double) -> Double {
        var w = s.addingProduct(-floor(s * invLapLength), lapLength)
        if w < 0.0 { w += lapLength }
        if w >= lapLength { w -= lapLength }
        return w < 0.0 ? 0.0 : w
    }

    @inline(__always)
    static func wrapS(_ s: Double, length: Double) -> Double {
        var w = s.addingProduct(-floor(s / length), length)
        if w < 0.0 { w += length }
        if w >= length { w -= length }
        return w < 0.0 ? 0.0 : w
    }

    @inline(__always)
    static func wrappedDelta(_ delta: Double, length: Double) -> Double {
        let half = length * 0.5
        if delta > -half && delta <= half { return delta }
        var w = delta.addingProduct(-floor((delta + half) / length), length)
        if w > half { w -= length }
        else if w <= -half { w += length }
        return w
    }

    @inline(__always)
    func geoToXZ(_ p: GeoPoint) -> SIMD2<Double> {
        let dLon = Self.wrapSigned180(p.longitude - origin.longitude)
        return SIMD2(dLon * lonScale, -(p.latitude - origin.latitude) * latScale)
    }

    @inline(__always)
    func xzToGeo(_ xz: SIMD2<Double>) -> GeoPoint {
        let lon = Self.wrapSigned180(origin.longitude + xz.x * invLonScale)
        return GeoPoint(latitude: origin.latitude - xz.y * invLatScale, longitude: lon)
    }

    @inline(__always)
    func stationAndFraction(for s: Double) -> (station: Int, fraction: Double) {
        let wrapped = wrapS(s)
        let n = stationCount
        let b = min(n - 1, max(0, Int(wrapped * invBinWidth)))
        var lo = Int(stationLUT[b])
        while lo + 1 < n && rows[lo + 1].cumDist <= wrapped {
            lo += 1
        }
        while lo > 0 && rows[lo].cumDist > wrapped {
            lo -= 1
        }
        let row = rows[lo]
        let frac = min(1.0, max(0.0, (wrapped - row.cumDist) * row.invSegSpan))
        return (lo, frac)
    }

    @inline(__always)
    func racingLineOffset(at s: Double) -> Double {
        let (st, frac) = stationAndFraction(for: s)
        return racingLineOffset(station: st, fraction: frac)
    }

    @inline(__always)
    func racingLineOffset(station: Int, fraction: Double) -> Double {
        if usedCanonicalLine {
            let n = stationCount
            let i = (station >= 0 && station < n) ? station : ((station % n) + n) % n
            let f = min(1.0, max(0.0, fraction))
            let a = rows[i].canonicalOffset
            return a + (rows[i + 1].canonicalOffset - a) * f
        }
        let x = (Double(station) + fraction) / stationsPerKnot
        let i = Int(floor(x))
        let n = racingLineKnots.count
        let t = x - Double(i)
        let s = 1.0 - t
        let a = racingLineKnots[((i - 1) % n + n) % n]
        let b = racingLineKnots[((i % n) + n) % n]
        let c = racingLineKnots[(((i + 1) % n) + n) % n]
        let d = racingLineKnots[(((i + 2) % n) + n) % n]
        return b + (s * s * s * (a - b) + (4.0 - 6.0 * s * s + 3.0 * s * s * s) * (c - b) + t * t * t * (d - b)) / 6.0
    }

    @inline(__always)
    func elevation(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let a = rows[i].elevation
        return a + (rows[i + 1].elevation - a) * f
    }

    @inline(__always)
    func evaluate(station i: Int, fraction f: Double, lateral: Double) -> (
        xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, halfWidth: Double, curvature: Double
    ) {
        let a = rows[i]
        let b = rows[i + 1]
        let c = a.center + a.ab * f
        let y = a.elevation + (b.elevation - a.elevation) * f
        let hw = a.halfWidth + (b.halfWidth - a.halfWidth) * f
        let curv = a.curvature + (b.curvature - a.curvature) * f
        let rawT = a.tangent + (b.tangent - a.tangent) * f
        let tLen = simd_length(rawT)
        let t = tLen > 1e-6 ? rawT / tLen : a.tangent
        let r = SIMD2(-t.y, t.x)
        return (c + r * lateral, y, t, r, hw, curv)
    }

    @inline(__always)
    func evaluate(s: Double, lateral: Double) -> (
        xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, halfWidth: Double, curvature: Double
    ) {
        let (i, f) = stationAndFraction(for: s)
        return evaluate(station: i, fraction: f, lateral: lateral)
    }

    /// Fused `clampLateral` + `evaluate` sharing a single O(1) station lookup and 128B row load.
    @inline(__always)
    func clampAndEvaluate(s: Double, d: Double, edgeMargin: Double) -> (
        d: Double, xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, halfWidth: Double, curvature: Double
    ) {
        let (i, f) = stationAndFraction(for: s)
        let bounds = safeBounds(station: i, fraction: f, edgeMargin: edgeMargin)
        let clampedD = min(bounds.max, max(bounds.min, d))
        let p = evaluate(station: i, fraction: f, lateral: clampedD)
        return (clampedD, p.xz, p.y, p.tangent, p.right, p.halfWidth, p.curvature)
    }

    /// Fused `clampLateral(racingLineOffset(at: s), at: s, edgeMargin:)` with a single station lookup.
    @inline(__always)
    func clampedRacingLineOffset(at s: Double, edgeMargin: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let r: Double
        if usedCanonicalLine {
            let a = rows[i].canonicalOffset
            r = a + (rows[i + 1].canonicalOffset - a) * f
        } else {
            r = racingLineOffset(station: i, fraction: f)
        }
        let bounds = safeBounds(station: i, fraction: f, edgeMargin: edgeMargin)
        return min(bounds.max, max(bounds.min, r))
    }

    @inline(__always)
    func halfWidth(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let a = rows[i].halfWidth
        return a + (rows[i + 1].halfWidth - a) * f
    }

    @inline(__always)
    func safeHalfWidth(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let a = rows[i].safeHalfWidth
        return a + (rows[i + 1].safeHalfWidth - a) * f
    }

    @inline(__always)
    func safeBounds(station i: Int, fraction f: Double, edgeMargin: Double) -> (min: Double, max: Double) {
        let a = rows[i]
        let b = rows[i + 1]
        let k = abs(a.curvature + (b.curvature - a.curvature) * f)
        let curvCushion = min(0.42, k * 4.8)
        let hwSafe = a.safeHalfWidth + (b.safeHalfWidth - a.safeHalfWidth) * f
        if usedCanonicalLine {
            let passMargin = max(edgeMargin, 1.36) + curvCushion * 0.65
            let hardPass = max(0.0, hwSafe - passMargin)
            let loRaw = a.minLimit + (b.minLimit - a.minLimit) * f
            let hiRaw = a.maxLimit + (b.maxLimit - a.maxLimit) * f
            let r = a.canonicalOffset + (b.canonicalOffset - a.canonicalOffset) * f
            let hardRace = max(0.0, hwSafe - 1.30 - curvCushion * 0.35)
            let rClamped = min(hardRace, max(-hardRace, r))
            let lo = min(rClamped, max(-hardPass, min(0.0, loRaw)))
            let hi = max(rClamped, min(hardPass, max(0.0, hiRaw)))
            return (min(0.0, lo), max(0.0, hi))
        }
        let lim = max(0.0, hwSafe - edgeMargin - curvCushion)
        return (-lim, lim)
    }

    /// Asymmetric drivable bounds `[min, max]` in meters at `s` (negative = left, positive = right).
    /// Respects kerb-riding bounds from `<Stem>Line.bin` while keeping `dRace(s)` strictly feasible
    /// and staying comfortably inside `MiamiPose`'s `halfWidth - 0.96 m` clamp.
    @inline(__always)
    func safeBounds(at s: Double, edgeMargin: Double) -> (min: Double, max: Double) {
        let (i, f) = stationAndFraction(for: s)
        return safeBounds(station: i, fraction: f, edgeMargin: edgeMargin)
    }

    @inline(__always)
    func safeLimit(at s: Double, edgeMargin: Double) -> Double {
        let b = safeBounds(at: s, edgeMargin: edgeMargin)
        return min(-b.min, b.max)
    }

    @inline(__always)
    func clampLateral(_ value: Double, at s: Double, edgeMargin: Double) -> Double {
        let b = safeBounds(at: s, edgeMargin: edgeMargin)
        return min(b.max, max(b.min, value))
    }

    /// Returns up to `maxCandidates` topologically distinct main-track branch projections around `point`
    /// (separated by at least 35 stations along the loop) for 2-branch HMM Viterbi map matching.
    func projectBranches(
        _ point: SIMD2<Double>,
        maxCandidates: Int = 4
    ) -> [(station: Int, s: Double, lateral: Double, y: Double, distSq: Double, tangent: SIMD2<Double>)] {
        let n = stationCount
        let baseX = Int(floor(point.x * 0.03125)) - gridMinX
        let baseZ = Int(floor(point.y * 0.03125)) - gridMinZ
        let x0 = max(0, baseX - 1), x1 = min(gridWidth - 1, baseX + 1)
        let z0 = max(0, baseZ - 1), z1 = min(gridHeight - 1, baseZ + 1)

        // Zero-allocation single-branch fast path: all stations in the 3x3 neighborhood span < minSep.
        if baseX >= 0 && baseX < gridWidth && baseZ >= 0 && baseZ < gridHeight
            && cellSingleBranch[baseZ * gridWidth + baseX] {
            var bestI = 0
            var bestF = 0.0
            var bestD2 = Double.infinity
            for gz in z0...z1 {
                let rowBase = gz * gridWidth
                let start = Int(cellOffsets[rowBase + x0])
                let end = Int(cellOffsets[rowBase + x1 + 1])
                for idx in start..<end {
                    let i = Int(cellStations[idx])
                    let row = rows[i]
                    let t = min(1.0, max(0.0, simd_dot(point - row.center, row.ab) * row.invLenSq))
                    let dSq = simd_distance_squared(point, row.center + row.ab * t)
                    if dSq < bestD2 {
                        bestD2 = dSq
                        bestI = i
                        bestF = t
                    }
                }
            }
            let fin = finishProjection(point: point, station: bestI, frac: bestF, distSq: bestD2)
            return [(fin.station, fin.s, fin.lateral, fin.y, fin.distSq, rows[bestI].tangent)]
        }

        var raw: [(station: Int, frac: Double, distSq: Double)] = []
        raw.reserveCapacity(32)
        if x0 <= x1 && z0 <= z1 {
            for gz in z0...z1 {
                let rowBase = gz * gridWidth
                let start = Int(cellOffsets[rowBase + x0])
                let end = Int(cellOffsets[rowBase + x1 + 1])
                for idx in start..<end {
                    let i = Int(cellStations[idx])
                    let row = rows[i]
                    let t = min(1.0, max(0.0, simd_dot(point - row.center, row.ab) * row.invLenSq))
                    let dSq = simd_distance_squared(point, row.center + row.ab * t)
                    raw.append((i, t, dSq))
                }
            }
        }
        if raw.isEmpty {
            var bestI = 0, bestF = 0.0, bestD2 = Double.infinity
            for i in 0..<n {
                let row = rows[i]
                let t = min(1.0, max(0.0, simd_dot(point - row.center, row.ab) * row.invLenSq))
                let dSq = simd_distance_squared(point, row.center + row.ab * t)
                if dSq < bestD2 { bestD2 = dSq; bestI = i; bestF = t }
            }
            let fin = finishProjection(point: point, station: bestI, frac: bestF, distSq: bestD2)
            return [(fin.station, fin.s, fin.lateral, fin.y, fin.distSq, rows[bestI].tangent)]
        }
        raw.sort { $0.distSq < $1.distSq }
        var branches: [(station: Int, s: Double, lateral: Double, y: Double, distSq: Double, tangent: SIMD2<Double>)] = []
        branches.reserveCapacity(maxCandidates)
        let minSep = minBranchSep
        for item in raw {
            var distinct = true
            for b in branches {
                let diff = abs(item.station - b.station)
                if min(diff, n - diff) < minSep {
                    distinct = false
                    break
                }
            }
            guard distinct else { continue }
            let fin = finishProjection(point: point, station: item.station, frac: item.frac, distSq: item.distSq)
            branches.append((fin.station, fin.s, fin.lateral, fin.y, fin.distSq, rows[item.station].tangent))
            if branches.count >= maxCandidates { break }
        }
        return branches
    }

    @inline(__always)
    func curvature(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let a = rows[i].curvature
        return a + (rows[i + 1].curvature - a) * f
    }

    /// +1 when the next major corner within `lookahead` meters turns right, -1 when left, 0 when straight.
    func upcomingCorner(from s: Double, lookahead: Double = 360.0, window: Double = 60.0) -> Int {
        let totalTurn = cumulativeTurnDeg[stationCount]
        func turnAt(_ dist: Double) -> Double {
            let laps = floor(dist * invLapLength)
            let wrapped = dist.addingProduct(-laps, lapLength)
            let (i, f) = stationAndFraction(for: wrapped)
            return laps * totalTurn + cumulativeTurnDeg[i] + (cumulativeTurnDeg[i + 1] - cumulativeTurnDeg[i]) * f
        }
        var ahead = 0.0
        while ahead < lookahead {
            let delta = turnAt(s + ahead + window) - turnAt(s + ahead)
            if abs(delta) >= 18.0 { return delta > 0 ? 1 : -1 }
            ahead += 12.0
        }
        return 0
    }

    /// Strictly projects within `±localWindow` stations around `hintStation` so a car
    /// crossing a figure-eight bridge (Suzuka) or tight parallel section can never jump decks.
    func projectLocalOnly(
        _ point: SIMD2<Double>,
        hintStation: Int,
        localWindow: Int = 35
    ) -> (station: Int, s: Double, lateral: Double, y: Double, distSq: Double) {
        let n = stationCount
        var bestDistSq = Double.infinity
        var bestStation = hintStation
        var bestFrac = 0.0
        for offset in -localWindow...localWindow {
            var i = hintStation + offset
            if i < 0 { i += n; if i < 0 { i = ((i % n) + n) % n } }
            else if i >= n { i -= n; if i >= n { i %= n } }
            let row = rows[i]
            let t = min(1.0, max(0.0, simd_dot(point - row.center, row.ab) * row.invLenSq))
            let dSq = simd_distance_squared(point, row.center + row.ab * t)
            if dSq < bestDistSq {
                bestDistSq = dSq
                bestStation = i
                bestFrac = t
            }
        }
        return finishProjection(point: point, station: bestStation, frac: bestFrac, distSq: bestDistSq)
    }

    func project(
        _ point: SIMD2<Double>,
        headingDeg: Double?,
        hintStation: Int?,
        localWindow: Int = 55
    ) -> (station: Int, s: Double, lateral: Double, y: Double, distSq: Double) {
        let n = stationCount
        var bestDistSq = Double.infinity
        var bestStation = 0
        var bestFrac = 0.0
        let headingVec: SIMD2<Double>? = hasCrossovers ? headingDeg.map {
            let r = $0 * .pi / 180.0
            return SIMD2(sin(r), -cos(r))
        } : nil

        @inline(__always)
        func consider(_ i: Int, directedOnly: Bool) {
            let row = rows[i]
            if directedOnly, let hv = headingVec, crossoverMask[i] {
                if simd_dot(row.tangent, hv) < 0.55 { return }
            }
            let t = min(1.0, max(0.0, simd_dot(point - row.center, row.ab) * row.invLenSq))
            let dSq = simd_distance_squared(point, row.center + row.ab * t)
            if dSq < bestDistSq {
                bestDistSq = dSq
                bestStation = i
                bestFrac = t
            }
        }

        if let hint = hintStation {
            for offset in -localWindow...localWindow {
                var i = hint + offset
                if i < 0 { i += n; if i < 0 { i = ((i % n) + n) % n } }
                else if i >= n { i -= n; if i >= n { i %= n } }
                consider(i, directedOnly: true)
            }
            if bestDistSq < 35.0 * 35.0 {
                return finishProjection(point: point, station: bestStation, frac: bestFrac, distSq: bestDistSq)
            }
        }

        // Flat 2D CSR spatial grid search around the point.
        bestDistSq = Double.infinity
        let baseX = Int(floor(point.x * 0.03125)) - gridMinX
        let baseZ = Int(floor(point.y * 0.03125)) - gridMinZ
        let x0 = max(0, baseX - 1), x1 = min(gridWidth - 1, baseX + 1)
        let z0 = max(0, baseZ - 1), z1 = min(gridHeight - 1, baseZ + 1)
        var foundInGrid = false
        if x0 <= x1 && z0 <= z1 {
            for gz in z0...z1 {
                let rowBase = gz * gridWidth
                let start = Int(cellOffsets[rowBase + x0])
                let end = Int(cellOffsets[rowBase + x1 + 1])
                if start < end {
                    foundInGrid = true
                    for idx in start..<end {
                        consider(Int(cellStations[idx]), directedOnly: true)
                    }
                }
            }
        }
        if foundInGrid && bestDistSq.isFinite {
            return finishProjection(point: point, station: bestStation, frac: bestFrac, distSq: bestDistSq)
        }

        // Full scan fallback (e.g., far off-track sample).
        for i in 0..<n {
            consider(i, directedOnly: false)
        }
        return finishProjection(point: point, station: bestStation, frac: bestFrac, distSq: bestDistSq)
    }

    @inline(__always)
    private func finishProjection(
        point: SIMD2<Double>,
        station i: Int,
        frac f: Double,
        distSq: Double
    ) -> (station: Int, s: Double, lateral: Double, y: Double, distSq: Double) {
        let a = rows[i]
        let b = rows[i + 1]
        let c = a.center + a.ab * f
        let y = a.elevation + (b.elevation - a.elevation) * f
        let rawT = a.tangent + (b.tangent - a.tangent) * f
        let len = simd_length(rawT)
        let t = len > 1e-6 ? rawT / len : a.tangent
        let r = SIMD2(-t.y, t.x)
        let lat = simd_dot(point - c, r)
        let s = a.cumDist + f * (b.cumDist - a.cumDist)
        return (i, s, lat, y, distSq)
    }

    func projectPit(_ point: SIMD2<Double>) -> (
        arc: Double, lateral: Double, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, distSq: Double
    )? {
        guard point.x >= pitBoundMin.x && point.x < pitBoundMax.x
            && point.y >= pitBoundMin.y && point.y < pitBoundMax.y else { return nil }
        let baseX = Int(floor(point.x * 0.03125)) - pitGridMinX
        let baseZ = Int(floor(point.y * 0.03125)) - pitGridMinZ
        let x0 = max(0, baseX - 1), x1 = min(pitGridWidth - 1, baseX + 1)
        let z0 = max(0, baseZ - 1), z1 = min(pitGridHeight - 1, baseZ + 1)
        guard x0 <= x1 && z0 <= z1 else { return nil }
        var bestDistSq = Double.infinity
        var bestSeg = -1
        var bestFrac = 0.0
        for gz in z0...z1 {
            let rowBase = gz * pitGridWidth
            let start = Int(pitCellOffsets[rowBase + x0])
            let end = Int(pitCellOffsets[rowBase + x1 + 1])
            for idx in start..<end {
                let k = Int(pitCellSegments[idx])
                let row = pitRows[k]
                let t = min(1.0, max(0.0, simd_dot(point - row.point, row.ab) * row.invLenSq))
                let d2 = simd_distance_squared(point, row.point + row.ab * t)
                if d2 < bestDistSq {
                    bestDistSq = d2
                    bestSeg = k
                    bestFrac = t
                }
            }
        }
        guard bestSeg >= 0 else { return nil }
        let row = pitRows[bestSeg]
        let nextRow = pitRows[bestSeg + 1]
        let p = row.point + row.ab * bestFrac
        let y = row.elevation + (nextRow.elevation - row.elevation) * bestFrac
        let arc = row.arc + bestFrac * (nextRow.arc - row.arc)
        let tan = pitTangent(at: arc)
        let rgt = SIMD2(-tan.y, tan.x)
        return (arc, simd_dot(point - p, rgt), y, tan, rgt, bestDistSq)
    }

    @inline(__always)
    private func pitSegmentAndFraction(for clamped: Double) -> (seg: Int, fraction: Double) {
        let segCount = pitRows.count - 1
        let b = min(segCount - 1, max(0, Int(clamped * pitInvBinWidth)))
        var lo = Int(pitLUT[b])
        while lo + 1 < segCount && pitRows[lo + 1].arc <= clamped {
            lo += 1
        }
        while lo > 0 && pitRows[lo].arc > clamped {
            lo -= 1
        }
        let row = pitRows[lo]
        let f = min(1.0, max(0.0, (clamped - row.arc) * row.invSegSpan))
        return (lo, f)
    }

    func evaluatePit(at arc: Double, lateral: Double) -> (
        xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>
    ) {
        guard pitRows.count >= 2 else { return (.zero, 0, SIMD2(0, -1), SIMD2(1, 0)) }
        let clamped = min(pitLength, max(0.0, arc))
        let (lo, f) = pitSegmentAndFraction(for: clamped)
        let row = pitRows[lo]
        let nextRow = pitRows[lo + 1]
        let c = row.point + row.ab * f
        let y = row.elevation + (nextRow.elevation - row.elevation) * f
        let t = pitTangent(at: clamped)
        let r = SIMD2(-t.y, t.x)
        return (c + r * lateral, y, t, r)
    }

    @inline(__always)
    private func pitTangent(at arc: Double) -> SIMD2<Double> {
        let a = pitPointOnly(at: arc - 6.0)
        let b = pitPointOnly(at: arc + 6.0)
        let d = b - a
        let l = simd_length(d)
        return l > 1e-6 ? d / l : SIMD2(0, -1)
    }

    @inline(__always)
    private func pitPointOnly(at arc: Double) -> SIMD2<Double> {
        guard pitRows.count >= 2 else { return pitRows.first?.point ?? .zero }
        let clamped = min(pitLength, max(0.0, arc))
        let (lo, f) = pitSegmentAndFraction(for: clamped)
        let row = pitRows[lo]
        return row.point + row.ab * f
    }
}

// MARK: - Unified Timeline Solver

private final class TimelineState {
    enum CarMode: UInt8 {
        case inactive = 0        // Before delayed first fix, past recording end, or parked far off-track
        case racing = 1          // Moving on main circuit
        case stationary = 2      // Stopped on track (starting grid / red flag / brief stop)
        case pitLane = 3         // Driving or stopped in pit lane
        case retiredShoulder = 4 // Permanently retired on track -> parked safely on shoulder off racing line
    }

    struct Encounter {
        let low: Int
        let high: Int
        let attacker: Int
        let defender: Int
        /// Sign of `d[high] - d[low]`: `+1` means `high` runs to the right of `low`.
        let sideForHigh: Int
        /// Discrete homotopy confidence: `3.0` (official overtake / confirmed pass),
        /// `2.0` (corroborated side-by-side GPS), `1.0` (pack compression / launch).
        let confidence: Double
        let leadInStart: Int
        let coreStart: Int
        let coreEnd: Int
        let leadOutEnd: Int
    }

    let frame: TrackFrame
    let dt: Double
    let count: Int
    let tickCount: Int
    let totalCells: Int
    let driverIDs: [String]
    let gridPositions: [Int?]
    let availableFrom: [Double]
    let endTimes: [Double]

    /// Flat tick-major (`k * count + i`) `let` buffers allocated once in `init` and freed in `deinit`.
    /// Eliminates Swift exclusivity (`swift_beginAccess`/`swift_endAccess`), CoW uniqueness checks,
    /// double indirection, and per-tick L1/L2 cache thrashing across all stages.
    /// `flagsBuf` packs `CarMode.rawValue` in bits `0...2` and `passingMask` in bit `3` (`0x08`).
    let flagsBuf: UnsafeMutablePointer<UInt8>
    let sBaseBuf: UnsafeMutablePointer<Double>
    let sBuf: UnsafeMutablePointer<Double>
    let dRawBuf: UnsafeMutablePointer<Double>
    let dBuf: UnsafeMutablePointer<Double>
    let speedMPSBuf: UnsafeMutablePointer<Double>
    let pitArcBuf: UnsafeMutablePointer<Double>
    let pitLatBuf: UnsafeMutablePointer<Double>
    let rawXZBuf: UnsafeMutablePointer<SIMD2<Double>>
    let rawHeadingBuf: UnsafeMutablePointer<Double>
    let yCacheBuf: UnsafeMutablePointer<Double>
    let rainfall: [Double]
    var yCacheValid: Bool = false
    var raceMoveStartTick: Int = 0
    /// Off-circuit park coordinate appended when a retired driver's recording terminates > 45 s
    /// before the race finishes while the field keeps racing (prevents clamping on the racing line).
    var retiredParkPoint: [SIMD2<Double>?]

    @inline(__always)
    func cell(_ i: Int, _ k: Int) -> Int {
        k &* count &+ i
    }

    @inline(__always)
    func getMode(_ i: Int, _ k: Int) -> CarMode {
        CarMode(rawValue: flagsBuf[k &* count &+ i] & 0x07) ?? .inactive
    }

    @inline(__always)
    func setMode(_ i: Int, _ k: Int, _ value: CarMode) {
        let idx = k &* count &+ i
        flagsBuf[idx] = (flagsBuf[idx] & 0xF8) | value.rawValue
    }

    @inline(__always)
    func isPassing(_ i: Int, _ k: Int) -> Bool {
        (flagsBuf[k &* count &+ i] & 0x08) != 0
    }

    @inline(__always)
    func setPassing(_ i: Int, _ k: Int, _ value: Bool) {
        let idx = k &* count &+ i
        if value {
            flagsBuf[idx] |= 0x08
        } else {
            flagsBuf[idx] &= ~0x08
        }
    }

    @inline(__always)
    func clearAllPassingMasks() {
        let fBuf = flagsBuf
        let nCells = totalCells
        for idx in 0..<nCells {
            fBuf[idx] &= ~0x08
        }
    }

    deinit {
        flagsBuf.deallocate()
        sBaseBuf.deallocate()
        sBuf.deallocate()
        dRawBuf.deallocate()
        dBuf.deallocate()
        speedMPSBuf.deallocate()
        pitArcBuf.deallocate()
        pitLatBuf.deallocate()
        rawXZBuf.deallocate()
        rawHeadingBuf.deallocate()
        yCacheBuf.deallocate()
    }

    private struct HMMCandidate {
        enum Branch: UInt8 { case main, pit, offTrack }
        let branch: Branch
        let station: Int32
        let s: Double
        let lateral: Double
        let y: Double
        let distSq: Double
        let mainDistSq: Double
        let pitArc: Double
        let emissionCost: Double
    }

    init(
        replay: RaceReplay,
        frame: TrackFrame,
        weather: [WeatherSample] = [],
        dt: Double,
        tickCount: Int,
        options: RaceTrajectoryOptimizer.Options
    ) {
        self.frame = frame
        self.dt = dt
        let driverCount = replay.recordings.count
        self.count = driverCount
        self.tickCount = tickCount
        let cells = max(1, driverCount * tickCount)
        self.totalCells = cells
        driverIDs = replay.recordings.map(\.driver.id)
        gridPositions = replay.recordings.map(\.gridPosition)
        availableFrom = replay.recordings.map(\.movingStartDelay)
        endTimes = replay.recordings.map { $0.samples.last?.time ?? 0 }

        flagsBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: cells)
        sBaseBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        sBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        dRawBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        dBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        speedMPSBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        pitArcBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        pitLatBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        rawXZBuf = UnsafeMutablePointer<SIMD2<Double>>.allocate(capacity: cells)
        rawHeadingBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        yCacheBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)

        flagsBuf.initialize(repeating: 0, count: cells)
        sBaseBuf.initialize(repeating: 0, count: cells)
        sBuf.initialize(repeating: 0, count: cells)
        dRawBuf.initialize(repeating: 0, count: cells)
        dBuf.initialize(repeating: 0, count: cells)
        speedMPSBuf.initialize(repeating: 0, count: cells)
        pitArcBuf.initialize(repeating: 0, count: cells)
        pitLatBuf.initialize(repeating: 0, count: cells)
        rawXZBuf.initialize(repeating: .zero, count: cells)
        rawHeadingBuf.initialize(repeating: 0, count: cells)
        yCacheBuf.initialize(repeating: 0, count: cells)

        retiredParkPoint = Array(repeating: nil, count: driverCount)

        // Precompute per-tick rainfall (0..1) from race-pack weather stream for wet-line prior.
        // O(W) short-circuit on dry races; O(T + W) two-pointer sweep on wet races (exact match to RacePackExtras.weather).
        var rainSeries = [Double](repeating: 0, count: tickCount)
        if !weather.isEmpty && weather.contains(where: { $0.rainfall > 0 }) {
            let earliest = weather.reduce(weather[0]) { $1.time < $0.time ? $1 : $0 }
            let latest = weather.reduce(weather[0]) { $1.time > $0.time ? $1 : $0 }
            let earliestRain = min(1.0, max(0.0, earliest.rainfall))
            let latestRain = min(1.0, max(0.0, latest.rainfall))
            let sortedW = weather.enumerated().sorted { lhs, rhs in
                if lhs.element.time != rhs.element.time { return lhs.element.time < rhs.element.time }
                return lhs.offset < rhs.offset
            }.map(\.element)
            let wCount = sortedW.count
            var bIdx = -1
            var aIdx = 0
            for k in 0..<tickCount {
                let t = Double(k) * dt
                while bIdx + 1 < wCount && sortedW[bIdx + 1].time <= t { bIdx += 1 }
                while aIdx < wCount && sortedW[aIdx].time < t { aIdx += 1 }
                if bIdx < 0 {
                    rainSeries[k] = earliestRain
                } else if aIdx >= wCount {
                    rainSeries[k] = latestRain
                } else {
                    let a = sortedW[bIdx]
                    let b = sortedW[aIdx]
                    let span = b.time - a.time
                    if span > 0 {
                        let frac = min(1.0, max(0.0, (t - a.time) / span))
                        rainSeries[k] = min(1.0, max(0.0, a.rainfall + (b.rainfall - a.rainfall) * frac))
                    } else {
                        rainSeries[k] = min(1.0, max(0.0, a.rainfall))
                    }
                }
            }
        }
        rainfall = rainSeries

        let L = frame.lapLength
        let pitReachSq = pow(frame.pitHalfWidth + 14.0, 2)
        let pitNearSq = pow(frame.pitHalfWidth + 4.8, 2)

        // Snapshot `let` bindings for lock-free, exclusivity-free parallel execution.
        let recs = replay.recordings
        let availArr = availableFrom
        let endArr = endTimes
        let flagsPtr = flagsBuf
        let sBasePtr = sBaseBuf
        let sPtr = sBuf
        let dRawPtr = dRawBuf
        let speedPtr = speedMPSBuf
        let pitArcPtr = pitArcBuf
        let pitLatPtr = pitLatBuf
        let rawXZPtr = rawXZBuf
        let rawHeadingPtr = rawHeadingBuf

        // Pass 1: Build HMM candidate observations and emission negative log-likelihoods in parallel
        // across `count * chunksPerDriver` chunks (saturates all 12 P-cores with near-zero allocations).
        struct Pass1Chunk {
            let kStart: Int
            let cands: [HMMCandidate]
            let candCounts: [UInt8]
            let inDeclaredPit: [UInt8]
        }

        let chunksPerDriver = tickCount >= 2048 ? 4 : 1
        let pass1Chunks: [Pass1Chunk] = ParallelExec.parallelMap(driverCount * chunksPerDriver) { taskIdx in
            let i = taskIdx / chunksPerDriver
            let chunkIdx = taskIdx % chunksPerDriver
            let kStart = chunkIdx * tickCount / chunksPerDriver
            let kEnd = (chunkIdx + 1) * tickCount / chunksPerDriver
            let span = kEnd - kStart
            let baseRec = recs[i]
            let pitStops = baseRec.pitStops ?? []
            let avail = availArr[i]
            let endT = endArr[i]

            var cands: [HMMCandidate] = []
            cands.reserveCapacity(span * 2)
            var candCounts = [UInt8](repeating: 0, count: span)
            var inDeclaredPit = [UInt8](repeating: 0, count: span)
            var cursor = 0

            for k in kStart..<kEnd {
                let t = Double(k) * dt
                let localIdx = k - kStart
                guard t >= avail, t <= endT else {
                    // `flagsPtr[k * driverCount + i]` is already 0 (`.inactive`).
                    continue
                }
                let cellIdx = k &* driverCount &+ i
                let car = baseRec.kinematics(at: t, hintSegment: &cursor)
                let p = frame.geoToXZ(car.point)
                rawXZPtr[cellIdx] = p
                rawHeadingPtr[cellIdx] = car.heading
                let rawKPH: Double
                if let measured = car.speedKPH {
                    rawKPH = measured
                } else {
                    let t0 = max(avail, t - 0.5)
                    let t1 = min(endT, t + 0.5)
                    if t1 > t0 + 0.05 {
                        var c0 = cursor
                        var c1 = cursor
                        let p0 = frame.geoToXZ(baseRec.kinematics(at: t0, hintSegment: &c0).point)
                        let p1 = frame.geoToXZ(baseRec.kinematics(at: t1, hintSegment: &c1).point)
                        let v = simd_distance(p0, p1) / (t1 - t0)
                        rawKPH = min(370.0, v * 3.6)
                    } else {
                        rawKPH = 0
                    }
                }
                let kph = rawKPH
                speedPtr[cellIdx] = kph / 3.6
                let rad = car.heading * .pi / 180.0
                let travel = SIMD2(sin(rad), -cos(rad))
                let inPitStop = pitStops.contains { t >= $0.entryTime - 2.0 && t <= $0.exitTime + 2.0 }
                inDeclaredPit[localIdx] = inPitStop ? 1 : 0

                let branches = frame.projectBranches(p, maxCandidates: 4)
                let bestMain = branches[0]
                let bestHW = frame.halfWidths[bestMain.station]
                let pitProj = frame.projectPit(p)

                let startCandIdx = cands.count
                let pitClose = pitProj.map { $0.distSq < pitNearSq } ?? false
                let multiBranch = branches.count > 1 || pitClose
                for b in branches {
                    let hw = frame.halfWidths[b.station]
                    let dist = sqrt(b.distSq)
                    let excess = max(0.0, dist - (hw + 0.5))
                    var emit = (excess / 2.2) * (excess / 2.2)
                    // Apply heading alignment only where branch topology is ambiguous (crossovers,
                    // parallel sections, or pit-wall proximity) so a brief backwards OpenF1 heading
                    // glitch on an unambiguous track leg cannot kick a car onto Pit.bin.
                    if kph > 15.0 && (multiBranch || frame.crossoverMask[b.station]) {
                        let align = simd_dot(travel, b.tangent)
                        emit += 3.2 * max(0.0, 1.0 - align)
                    }
                    if inPitStop && kph < 105.0 && pitClose {
                        emit += 5.5
                    }
                    cands.append(HMMCandidate(
                        branch: .main, station: Int32(b.station), s: b.s, lateral: b.lateral,
                        y: b.y, distSq: b.distSq, mainDistSq: b.distSq,
                        pitArc: 0, emissionCost: emit
                    ))
                }

                if let pitProj, frame.pitLength > 1.0, pitProj.distSq < pitReachSq {
                    let isTunnel = abs(pitProj.y - bestMain.y) > 4.0
                    let insideMainAsphalt = bestMain.distSq <= bestHW * bestHW && !isTunnel
                    let nearPitEnd = (pitProj.arc >= frame.pitLength - 2.5 && bestMain.distSq < pow(bestHW + 2.5, 2))
                        || (pitProj.arc >= frame.pitLength - 42.0 && bestMain.distSq < bestHW * bestHW)
                    let dist = sqrt(pitProj.distSq)
                    let excess = max(0.0, dist - (frame.pitHalfWidth + 0.4))
                    let clearlyOutsideMain = bestMain.distSq > pow(bestHW + 3.0, 2)
                    var emit = 0.25 + (excess / 1.8) * (excess / 1.8)
                    if kph > 10.0 {
                        let align = simd_dot(travel, pitProj.tangent)
                        emit += 4.0 * max(0.0, 1.0 - align)
                    }
                    // Align with `MiamiRoad.locate`: high-speed cars inside/adjacent to the main-track
                    // corridor (`<= hw + 4.5 m`) never snap over the pit wall, while cars on a physically
                    // separated pit entry/exit lane (e.g., Yas Marina's 20–27 m-separated 220 km/h pit exit
                    // or Miami's 19 m-separated 160 km/h pit entry) stay cleanly on Pit.bin!
                    let wellOutsideMain = bestMain.distSq > pow(bestHW + 4.5, 2)
                    let miamiMainCapture = !isTunnel && kph > 158.0 && bestMain.distSq <= pow(bestHW + 3.15, 2)
                    let speedCap = wellOutsideMain ? 320.0 : (clearlyOutsideMain ? 165.0 : 115.0)
                    if kph > speedCap {
                        let over = (kph - speedCap) / 8.0
                        emit += over * over
                    }
                    if nearPitEnd || insideMainAsphalt || miamiMainCapture {
                        emit += 36.0
                    } else if inPitStop && kph < 115.0 && pitProj.distSq < pitNearSq {
                        emit -= 4.0
                    } else if bestMain.distSq <= pow(bestHW + 1.0, 2) && kph > 115.0 {
                        emit += 28.0
                    } else if wellOutsideMain && pitProj.distSq < pitNearSq {
                        emit -= 3.5
                    } else if clearlyOutsideMain && pitProj.distSq < pitNearSq && kph < 185.0 {
                        emit -= 2.5
                    }
                    if !insideMainAsphalt {
                        cands.append(HMMCandidate(
                            branch: .pit, station: Int32(bestMain.station), s: bestMain.s, lateral: bestMain.lateral,
                            y: pitProj.y, distSq: pitProj.distSq, mainDistSq: bestMain.distSq,
                            pitArc: pitProj.arc, emissionCost: emit
                        ))
                    }
                }

                // Off-track / garage-parked state when stationary far outside both road corridors.
                if kph < 12.0 && bestMain.distSq > pow(bestHW + 14.0, 2) && !pitClose {
                    cands.append(HMMCandidate(
                        branch: .offTrack, station: Int32(bestMain.station), s: bestMain.s, lateral: bestMain.lateral,
                        y: bestMain.y, distSq: bestMain.distSq, mainDistSq: bestMain.distSq,
                        pitArc: 0, emissionCost: 0.1
                    ))
                }

                candCounts[localIdx] = UInt8(cands.count - startCandIdx)
            }

            return Pass1Chunk(kStart: kStart, cands: cands, candCounts: candCounts, inDeclaredPit: inDeclaredPit)
        }

        // Passes 2–5: Viterbi decoding, longitudinal unwrapping, hairpin/GPS spike repair, and
        // spatial-movement verification — 100% independent per driver, run in parallel on P-cores.
        ParallelExec.parallelFor(driverCount) { i in
            let chunkBase = i * chunksPerDriver
            var totalCands = 0
            for c in 0..<chunksPerDriver {
                totalCands += pass1Chunks[chunkBase + c].cands.count
            }

            var flatCands: [HMMCandidate] = []
            flatCands.reserveCapacity(totalCands)
            var activeTicks: [Int] = []
            activeTicks.reserveCapacity(tickCount)
            var activeCandStart: [Int] = []
            activeCandStart.reserveCapacity(tickCount)
            var activeCandCount: [UInt8] = []
            activeCandCount.reserveCapacity(tickCount)
            var inDeclaredPitTick = [UInt8](repeating: 0, count: tickCount)

            var runningCandOffset = 0
            for c in 0..<chunksPerDriver {
                let ch = pass1Chunks[chunkBase + c]
                flatCands.append(contentsOf: ch.cands)
                let span = ch.candCounts.count
                for localIdx in 0..<span {
                    let k = ch.kStart + localIdx
                    let cnt = ch.candCounts[localIdx]
                    if cnt > 0 {
                        activeTicks.append(k)
                        activeCandStart.append(runningCandOffset)
                        activeCandCount.append(cnt)
                        runningCandOffset += Int(cnt)
                        inDeclaredPitTick[k] = ch.inDeclaredPit[localIdx]
                    }
                }
            }

            var rawProjS = [Double](repeating: 0, count: tickCount)

            // Pass 2: Flat Viterbi forward DP (two 6-Double rolling buffers + flat `[UInt8]` backpointers).
            let mActive = activeTicks.count
            if mActive > 0 {
                let maxStates = 6
                var backptr = [UInt8](repeating: 0, count: mActive * maxStates)
                var prevDP = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
                var curDP = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)

                @inline(__always)
                func getDP(_ buf: (Double, Double, Double, Double, Double, Double), _ idx: Int) -> Double {
                    switch idx {
                    case 0: return buf.0
                    case 1: return buf.1
                    case 2: return buf.2
                    case 3: return buf.3
                    case 4: return buf.4
                    default: return buf.5
                    }
                }
                @inline(__always)
                func setDP(_ buf: inout (Double, Double, Double, Double, Double, Double), _ idx: Int, _ val: Double) {
                    switch idx {
                    case 0: buf.0 = val
                    case 1: buf.1 = val
                    case 2: buf.2 = val
                    case 3: buf.3 = val
                    case 4: buf.4 = val
                    default: buf.5 = val
                    }
                }

                let firstK = activeTicks[0]
                let firstStart = activeCandStart[0]
                let firstCount = Int(activeCandCount[0])
                for cIdx in 0..<firstCount {
                    let cand = flatCands[firstStart + cIdx]
                    var c = cand.emissionCost
                    // Avoid starting a grid car in `.pit` due to 1–2 ticks of opening GPS scatter near the pit wall;
                    // a genuine pit-lane starter (e.g. Miami HAD, stationary > 10 m off main track for many seconds)
                    // easily overcomes this initial prior across subsequent ticks.
                    if cand.branch == .pit && inDeclaredPitTick[firstK] == 0 {
                        let startKPH = speedPtr[firstK &* driverCount &+ i] * 3.6
                        let farOffMain = cand.mainDistSq > pow(frame.halfWidths[Int(cand.station)] + 6.0, 2)
                        if startKPH > 15.0 || !farOffMain { c += 18.0 }
                    }
                    setDP(&prevDP, cIdx, c)
                }

                for aIdx in 1..<mActive {
                    let prevK = activeTicks[aIdx - 1]
                    let curK = activeTicks[aIdx]
                    let prevStart = activeCandStart[aIdx - 1]
                    let prevCount = Int(activeCandCount[aIdx - 1])
                    let curStart = activeCandStart[aIdx]
                    let curCount = Int(activeCandCount[aIdx])
                    let prevCell = prevK &* driverCount &+ i
                    let curCell = curK &* driverCount &+ i

                    let stepDT = Double(curK - prevK) * dt
                    let gpsDisp = simd_distance(rawXZPtr[curCell], rawXZPtr[prevCell])
                    let avgSpd = 0.5 * (speedPtr[prevCell] + speedPtr[curCell])
                    let expectedDisp = avgSpd * stepDT
                    let maxPlausibleStep = max(35.0, expectedDisp * 2.2 + 22.0)
                    let curKPH = speedPtr[curCell] * 3.6
                    let inPitWin = inDeclaredPitTick[curK] != 0 || inDeclaredPitTick[prevK] != 0
                    let bpBase = aIdx &* maxStates

                    for cIdx in 0..<curCount {
                        let cur = flatCands[curStart + cIdx]
                        var bestScore = Double.infinity
                        var bestPrev = 0
                        for pIdx in 0..<prevCount {
                            let prev = flatCands[prevStart + pIdx]
                            let trans: Double
                            switch (prev.branch, cur.branch) {
                            case (.main, .main):
                                let dsNet = TrackFrame.wrappedDelta(cur.s - prev.s, length: L)
                                var cost = abs(dsNet - gpsDisp) / 4.0
                                if avgSpd > 4.0 && dsNet < -2.5 {
                                    cost += 16.0 + abs(dsNet) * 2.0
                                }
                                if abs(dsNet) > maxPlausibleStep {
                                    cost += 70.0 + abs(dsNet) * 0.25
                                }
                                if abs(cur.y - prev.y) > 3.8 && gpsDisp < 25.0 {
                                    cost += 55.0
                                }
                                trans = cost
                            case (.pit, .pit):
                                let dArc = cur.pitArc - prev.pitArc
                                var cost = abs(dArc - gpsDisp) / 3.5
                                if avgSpd > 2.5 && dArc < -2.0 {
                                    cost += 14.0 + abs(dArc) * 2.0
                                }
                                trans = cost
                            case (.main, .pit):
                                let nearEntry = cur.pitArc < 145.0
                                let deckJump = abs(cur.y - prev.y) > 3.8
                                let curOutsideMain = cur.mainDistSq > pow(frame.halfWidths[Int(cur.station)] + 2.5, 2)
                                if deckJump {
                                    trans = 85.0
                                } else if nearEntry {
                                    if curKPH < 120.0 || (curOutsideMain && cur.distSq < pitNearSq && curKPH < 205.0) {
                                        trans = 2.5
                                    } else {
                                        trans = 26.0
                                    }
                                } else if inPitWin && cur.pitArc < 165.0 && curKPH < 115.0 {
                                    trans = 5.0
                                } else {
                                    // Solid pit wall between main straight and pit lane.
                                    trans = 90.0
                                }
                            case (.pit, .main):
                                let nearExit = frame.pitLength <= 1.0 || prev.pitArc > frame.pitLength - 115.0
                                let deckJump = abs(cur.y - prev.y) > 3.8
                                let racingCleanlyOnMain = curKPH > 110.0 && cur.mainDistSq <= pow(frame.halfWidths[Int(cur.station)], 2)
                                if deckJump {
                                    trans = 85.0
                                } else if nearExit {
                                    trans = 2.0
                                } else if racingCleanlyOnMain {
                                    // Recover immediately if opening grid scatter put a main-straight car in `.pit`.
                                    trans = 14.0
                                } else {
                                    trans = 90.0
                                }
                            case (.offTrack, .offTrack):
                                trans = 0.0
                            default:
                                trans = 6.0
                            }
                            let score = getDP(prevDP, pIdx) + trans + cur.emissionCost
                            if score < bestScore {
                                bestScore = score
                                bestPrev = pIdx
                            }
                        }
                        setDP(&curDP, cIdx, bestScore)
                        backptr[bpBase &+ cIdx] = UInt8(bestPrev)
                    }
                    prevDP = curDP
                }

                // Backtrack globally optimal Viterbi branch sequence and write directly to flat buffers.
                let lastCount = Int(activeCandCount[mActive - 1])
                var chosenState = 0
                var bestEndScore = Double.infinity
                for cIdx in 0..<lastCount {
                    let sc = getDP(prevDP, cIdx)
                    if sc < bestEndScore {
                        bestEndScore = sc
                        chosenState = cIdx
                    }
                }

                for aIdx in stride(from: mActive - 1, through: 0, by: -1) {
                    let k = activeTicks[aIdx]
                    let state = flatCands[activeCandStart[aIdx] + chosenState]
                    let cellIdx = k &* driverCount &+ i
                    rawProjS[k] = state.s
                    dRawPtr[cellIdx] = state.lateral
                    switch state.branch {
                    case .main:
                        flagsPtr[cellIdx] = (speedPtr[cellIdx] < 1.67 ? CarMode.stationary.rawValue : CarMode.racing.rawValue)
                    case .pit:
                        flagsPtr[cellIdx] = CarMode.pitLane.rawValue
                        pitArcPtr[cellIdx] = state.pitArc
                        pitLatPtr[cellIdx] = 0
                    case .offTrack:
                        flagsPtr[cellIdx] = CarMode.inactive.rawValue
                    }
                    if aIdx > 0 {
                        chosenState = Int(backptr[aIdx &* maxStates &+ chosenState])
                    }
                }
            }

            // Pass 3: Unwrap longitudinal progress `sBase` using the Viterbi-confirmed branch sequence.
            var lapIndex = 0
            var prevTrackS: Double?
            var prevUnwrappedS = 0.0
            for tick in 0..<tickCount {
                let cellIdx = tick &* driverCount &+ i
                let mRaw = flagsPtr[cellIdx] & 0x07
                guard mRaw != CarMode.inactive.rawValue else { continue }
                let projS = rawProjS[tick]
                let prevModeRaw: UInt8 = tick > 0 ? (flagsPtr[(tick - 1) &* driverCount &+ i] & 0x07) : CarMode.inactive.rawValue
                let wasRacing = prevModeRaw == CarMode.racing.rawValue
                let wasPit = prevModeRaw == CarMode.pitLane.rawValue
                let cleanS: Double
                if mRaw == CarMode.pitLane.rawValue {
                    let candidate = Double(lapIndex) * L + projS
                    cleanS = prevTrackS != nil ? max(prevUnwrappedS, candidate) : candidate
                } else if wasPit && prevTrackS != nil {
                    var bestLap = lapIndex
                    var candidate = Double(bestLap) * L + projS
                    while candidate < prevUnwrappedS - 20.0 {
                        bestLap += 1
                        candidate = Double(bestLap) * L + projS
                    }
                    while candidate - L >= prevUnwrappedS - 20.0 && candidate - prevUnwrappedS > L * 0.75 {
                        bestLap -= 1
                        candidate = Double(bestLap) * L + projS
                    }
                    lapIndex = bestLap
                    cleanS = max(prevUnwrappedS, candidate)
                    prevTrackS = projS
                    prevUnwrappedS = cleanS
                } else if let prev = prevTrackS {
                    let delta = projS - prev
                    var candLap = lapIndex
                    if delta < -L * 0.5 { candLap += 1 }
                    else if delta > L * 0.5 { candLap -= 1 }
                    let unwrapped = Double(candLap) * L + projS
                    let step = unwrapped - prevUnwrappedS
                    if wasRacing && (step < 0.0 || step > 400.0) {
                        cleanS = prevUnwrappedS
                    } else {
                        lapIndex = candLap
                        cleanS = unwrapped
                        prevTrackS = projS
                    }
                    prevUnwrappedS = cleanS
                } else {
                    lapIndex = projS > L * 0.5 ? -1 : 0
                    cleanS = Double(lapIndex) * L + projS
                    prevTrackS = projS
                    prevUnwrappedS = cleanS
                }
                sBasePtr[cellIdx] = cleanS
                sPtr[cellIdx] = cleanS
            }

            // Pass 4: Repair hairpin cut-locus projection jumps (e.g., Spa La Source / Monaco Fairmont)
            // AND high-speed OpenF1 GPS teleport spikes (e.g., Spa Eau Rouge / Kemmel Straight 100–200 m
            // jumps in a single tick) using speed-weighted monotone interpolation across the jump bracket.
            var k = 1
            while k < tickCount - 1 {
                let cCur = k &* driverCount &+ i
                let cPrev = (k - 1) &* driverCount &+ i
                guard (flagsPtr[cCur] & 0x07) == CarMode.racing.rawValue && (flagsPtr[cPrev] & 0x07) == CarMode.racing.rawValue else {
                    k += 1
                    continue
                }
                let ds = sBasePtr[cCur] - sBasePtr[cPrev]
                let refSpd = max(5.0, max(speedPtr[cPrev], speedPtr[cCur]))
                let curv = max(abs(frame.curvature(at: sBasePtr[cPrev])), abs(frame.curvature(at: sBasePtr[cCur])))
                let jumpLimit = curv > 0.020 ? max(8.0, refSpd * dt * 1.65 + 2.0) : max(18.0, refSpd * dt * 1.85 + 5.0)
                if ds > jumpLimit && ds < 360.0 {
                    // Find clean entry & exit bracket around the discontinuity (`±5` ticks), stepping back
                    // across any preceding frozen-GPS plateau (e.g. Hungaroring quantized 3–6 s jumps) directly
                    // along Road.bin's canonical arc-length `sBase`.
                    var left = max(0, k - 5)
                    while left > 1 && (flagsPtr[(left - 1) &* driverCount &+ i] & 0x07) == CarMode.racing.rawValue
                        && speedPtr[(left - 1) &* driverCount &+ i] > 8.0
                        && (sBasePtr[left &* driverCount &+ i] - sBasePtr[(left - 1) &* driverCount &+ i]) < 0.15
                        && (k - left) < 40 {
                        left -= 1
                    }
                    while left < k - 1 && (flagsPtr[left &* driverCount &+ i] & 0x07) != CarMode.racing.rawValue { left += 1 }
                    var right = min(tickCount - 1, k + 5)
                    while right > k && (flagsPtr[right &* driverCount &+ i] & 0x07) != CarMode.racing.rawValue { right -= 1 }
                    let sLeft = sBasePtr[left &* driverCount &+ i]
                    let sRight = sBasePtr[right &* driverCount &+ i]
                    if right > left + 1 && sRight > sLeft {
                        let spanS = sRight - sLeft
                        var cumW = [Double](repeating: 0, count: right - left + 1)
                        for idx in 1..<(right - left + 1) {
                            let v = max(4.0, 0.5 * (speedPtr[(left + idx - 1) &* driverCount &+ i] + speedPtr[(left + idx) &* driverCount &+ i]))
                            cumW[idx] = cumW[idx - 1] + v
                        }
                        let totalW = max(1e-6, cumW.last!)
                        for idx in 1..<(right - left) {
                            let smoothS = sLeft + spanS * (cumW[idx] / totalW)
                            let targetCell = (left + idx) &* driverCount &+ i
                            sBasePtr[targetCell] = smoothS
                            sPtr[targetCell] = smoothS
                        }
                        k = right + 1
                        continue
                    }
                }
                k += 1
            }

            // Pass 5: Ensure speed-based stationary vs racing and `speedMPS` agree with actual spatial movement
            // (protects samples with missing `speedKPH` or frozen OpenF1 `car_data` streams like
            // Suzuka/Budapest/Miami where a stopped/retired car continues transmitting 10–60 km/h).
            for tick in 0..<tickCount {
                let cTick = tick &* driverCount &+ i
                let mRaw = flagsPtr[cTick] & 0x07
                guard mRaw == CarMode.stationary.rawValue || mRaw == CarMode.racing.rawValue else { continue }
                let a = max(0, tick - 2)
                let b = min(tickCount - 1, tick + 2)
                let cA = a &* driverCount &+ i
                let cB = b &* driverCount &+ i
                if b > a && (flagsPtr[cA] & 0x07) != CarMode.inactive.rawValue && (flagsPtr[cB] & 0x07) != CarMode.inactive.rawValue {
                    let moved = abs(sPtr[cB] - sPtr[cA])
                    let span = Double(b - a) * dt
                    let impliedSpeed = moved / max(dt, span)
                    let wa = max(0, tick - 12), wb = min(tickCount - 1, tick + 12)
                    let cWA = wa &* driverCount &+ i
                    let cWB = wb &* driverCount &+ i
                    let longMoved = (wb > wa && (flagsPtr[cWA] & 0x07) != CarMode.inactive.rawValue && (flagsPtr[cWB] & 0x07) != CarMode.inactive.rawValue)
                        ? abs(sPtr[cWB] - sPtr[cWA])
                        : moved
                    let longSpan = Double(max(1, wb - wa)) * dt
                    let longSpeed = longMoved / longSpan
                    if mRaw == CarMode.stationary.rawValue && impliedSpeed > 1.35 {
                        flagsPtr[cTick] = (flagsPtr[cTick] & 0xF8) | CarMode.racing.rawValue
                        if speedPtr[cTick] < 1.0 { speedPtr[cTick] = impliedSpeed }
                    } else if mRaw == CarMode.racing.rawValue && ((impliedSpeed < 0.5 && speedPtr[cTick] < 1.0) || (longSpan >= 3.0 && longSpeed < 0.35 && impliedSpeed < 0.5)) {
                        flagsPtr[cTick] = (flagsPtr[cTick] & 0xF8) | CarMode.stationary.rawValue
                        speedPtr[cTick] = 0
                    } else if mRaw == CarMode.racing.rawValue && abs(speedPtr[cTick] - impliedSpeed) > 12.0 && impliedSpeed < 110.0 {
                        speedPtr[cTick] = impliedSpeed
                    }
                }
            }
        }
    }

    func classifyRetiredAndGridStates(options: RaceTrajectoryOptimizer.Options) {
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let dPtr = dBuf
        let speedPtr = speedMPSBuf
        let pitArcPtr = pitArcBuf
        let n = count

        // 1. Identify when the field begins racing (first tick where >= 30% of active cars are moving).
        var moveStart = 0
        for k in 0..<tickCount {
            let row = k &* n
            var activeCount = 0
            var movingCount = 0
            for i in 0..<n {
                let mRaw = flagsPtr[row &+ i] & 0x07
                guard mRaw != CarMode.inactive.rawValue else { continue }
                activeCount += 1
                if mRaw == CarMode.racing.rawValue && speedPtr[row &+ i] > 5.0 { movingCount += 1 }
            }
            if activeCount > 0 && Double(movingCount) / Double(activeCount) >= 0.30 {
                moveStart = k
                break
            }
        }
        raceMoveStartTick = moveStart

        // 2. Compute per-tick "field actively racing" flag (so red flags / post-finish stops are NOT mistaken for retirements).
        var fieldRacing = [Bool](repeating: false, count: tickCount)
        for k in 0..<tickCount {
            let row = k &* n
            var activeCount = 0
            var movingCount = 0
            for i in 0..<n {
                let mRaw = flagsPtr[row &+ i] & 0x07
                guard mRaw != CarMode.inactive.rawValue else { continue }
                activeCount += 1
                if mRaw == CarMode.racing.rawValue && speedPtr[row &+ i] > 8.0 { movingCount += 1 }
            }
            fieldRacing[k] = activeCount >= 2 && Double(movingCount) / Double(activeCount) >= 0.45
        }

        // 3. Detect cars that permanently stop (or stall with frozen OpenF1 speedKPH, or whose telemetry
        //    recording ends early after a mid-race DNF) while the field continues racing for > 45 s, and
        //    park them cleanly outside EVERY leg of Road.bin and Pit.bin (never landing on an adjacent leg!).
        func safeOffCircuitSpot(
            origin: SIMD2<Double>,
            right: SIMD2<Double>,
            baseHalfWidth: Double,
            preferredSide: Double,
            minDistance: Double = 14.0
        ) -> SIMD2<Double> {
            let sides: [Double] = [preferredSide, -preferredSide]
            let margins: [Double] = minDistance >= 55.0
                ? [60.0, 85.0, 120.0, 170.0, 240.0]
                : [14.0, 22.0, 35.0, 55.0, 85.0, 130.0]
            var bestCand = origin + right * (preferredSide * (baseHalfWidth + margins[0]))
            var bestClearance = -Double.infinity
            for margin in margins {
                for side in sides {
                    let cand = origin + right * (side * (baseHalfWidth + margin))
                    if simd_distance(cand, origin) < minDistance { continue }
                    let mainProj = frame.project(cand, headingDeg: nil, hintStation: nil)
                    let mainClear = sqrt(mainProj.distSq) - frame.halfWidths[mainProj.station]
                    let pitClear: Double
                    if let pitProj = frame.projectPit(cand) {
                        pitClear = sqrt(pitProj.distSq) - frame.pitHalfWidth
                    } else {
                        pitClear = 100.0
                    }
                    let clear = min(mainClear - 13.5, pitClear - 8.5)
                    if mainClear > 13.5 && pitClear > 8.5 {
                        return cand
                    }
                    if clear > bestClearance {
                        bestClearance = clear
                        bestCand = cand
                    }
                }
            }
            return bestCand
        }

        let retiredThresholdTicks = Int(45.0 / dt)
        let moveWindow = max(5, Int((3.0 / dt).rounded()))
        let raceDurationSec = Double(max(0, tickCount - 1)) * dt
        for i in 0..<n {
            var lastMoving = -1
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                let cK = k &* n &+ i
                let m = getMode(i, k)
                guard m == .racing || m == .pitLane else { continue }
                let prevK = max(0, k - moveWindow)
                let cPrev = prevK &* n &+ i
                let prevM = getMode(i, prevK)
                let movedTrack = (m == .racing && prevM == .racing) ? abs(sPtr[cK] - sPtr[cPrev]) : 0.0
                let movedPit = (m == .pitLane && prevM == .pitLane) ? abs(pitArcPtr[cK] - pitArcPtr[cPrev]) : 0.0
                let spatialSpd = max(movedTrack, movedPit) / max(dt, Double(k - prevK) * dt)
                if spatialSpd > 2.0 || (k < moveWindow && speedPtr[cK] > 3.5) {
                    lastMoving = k
                    break
                }
            }
            let effectiveLastMoving: Int
            if lastMoving >= 0 {
                effectiveLastMoving = lastMoving
            } else {
                // DNS / never-moved car: check after the race launch window.
                effectiveLastMoving = min(tickCount - 1, raceMoveStartTick + Int((5.0 / dt).rounded()))
            }
            guard effectiveLastMoving + retiredThresholdTicks < tickCount else { continue }
            let endedEarly = endTimes[i] < raceDurationSec - 45.0
            // Verify the field continued racing while this car remained stalled or absent after early DNF.
            var racingTicksAfter = 0
            var stoppedInPitCount = 0
            let endK = min(tickCount - 1, max(0, Int((endTimes[i] / dt).rounded())))
            let stopK = min(endK, min(tickCount - 1, effectiveLastMoving + 1))
            let cStop = stopK &* n &+ i
            let anchorS = sPtr[cStop]
            let anchorPit = pitArcPtr[cStop]
            for k in (effectiveLastMoving + 1)..<tickCount where fieldRacing[k] {
                let cK = k &* n &+ i
                let m = getMode(i, k)
                if Double(k) * dt > endTimes[i] {
                    racingTicksAfter += 1
                } else if m == .stationary || (m == .racing && abs(sPtr[cK] - anchorS) < 12.0) {
                    racingTicksAfter += 1
                } else if m == .pitLane && (speedPtr[cK] < 1.5 || abs(pitArcPtr[cK] - anchorPit) < 6.0) {
                    racingTicksAfter += 1
                    stoppedInPitCount += 1
                }
            }
            guard racingTicksAfter >= retiredThresholdTicks else { continue }
            let minParkDist = endedEarly ? 60.0 : 14.0
            let parkXZ: SIMD2<Double>
            if stoppedInPitCount >= retiredThresholdTicks / 2 && getMode(i, stopK) == .pitLane {
                let stopPitArc = pitArcPtr[cStop]
                let pPit = frame.evaluatePit(at: stopPitArc, lateral: 0)
                let candA = pPit.xz + pPit.right * (frame.pitHalfWidth + 14.0)
                let candB = pPit.xz - pPit.right * (frame.pitHalfWidth + 14.0)
                let mainA = frame.project(candA, headingDeg: nil, hintStation: nil)
                let mainB = frame.project(candB, headingDeg: nil, hintStation: nil)
                let prefSide: Double = mainA.distSq >= mainB.distSq ? 1.0 : -1.0
                parkXZ = safeOffCircuitSpot(
                    origin: pPit.xz, right: pPit.right,
                    baseHalfWidth: frame.pitHalfWidth, preferredSide: prefSide, minDistance: minParkDist
                )
            } else {
                let stopS = sPtr[cStop]
                let hw = frame.halfWidth(at: stopS)
                let raceD = frame.racingLineOffset(at: stopS)
                let prefSide: Double = raceD >= 0 ? -1.0 : 1.0
                let stopEval = frame.evaluate(s: stopS, lateral: 0)
                parkXZ = safeOffCircuitSpot(
                    origin: stopEval.xz, right: stopEval.right,
                    baseHalfWidth: hw, preferredSide: prefSide, minDistance: minParkDist
                )
            }
            let parkProj = frame.project(parkXZ, headingDeg: nil, hintStation: nil)
            for k in (effectiveLastMoving + 1)..<tickCount where getMode(i, k) != .inactive {
                let cK = k &* n &+ i
                setMode(i, k, .retiredShoulder)
                sPtr[cK] = parkProj.s
                dPtr[cK] = parkProj.lateral
            }
            if endedEarly {
                retiredParkPoint[i] = parkXZ
            }
        }
    }

    // MARK: - Stage 3: Passing & Battle Detection

    func detectPassingEncounters(
        overtakes: [OvertakeEvent],
        options: RaceTrajectoryOptimizer.Options
    ) -> [Encounter] {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let leadInTicks = max(2, Int((options.passLeadInSeconds / dt).rounded()))
        let leadOutTicks = max(2, Int((options.passLeadOutSeconds / dt).rounded()))
        let mergeGapTicks = max(3, Int((3.5 / dt).rounded()))
        let memoryTicks = max(10, Int((options.sideMemorySeconds / dt).rounded()))
        let launchPackEnd = min(nTicks - 1, raceMoveStartTick + Int((22.0 / dt).rounded()))
        let moveStartTick = raceMoveStartTick

        // Index official OpenF1 overtake events by canonical driver pair.
        var driverIndex: [String: Int] = [:]
        for (idx, id) in driverIDs.enumerated() { driverIndex[id] = idx }
        var officialOvertakesMutable: [Int: [(tick: Int, attacker: Int)]] = [:]
        for ev in overtakes {
            guard let att = driverIndex[ev.overtakingDriverID],
                  let def = driverIndex[ev.overtakenDriverID], att != def else { continue }
            let pairKey = min(att, def) * n + max(att, def)
            let tick = max(0, min(nTicks - 1, Int((ev.time / dt).rounded())))
            officialOvertakesMutable[pairKey, default: []].append((tick, att))
        }
        let officialOvertakes = officialOvertakesMutable

        // Flatten all pairs `(i, j)` in exact ascending order and evaluate in parallel on P-cores.
        var pairs: [(Int, Int)] = []
        pairs.reserveCapacity(n * max(0, n - 1) / 2)
        for i in 0..<n {
            for j in (i + 1)..<n {
                pairs.append((i, j))
            }
        }

        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let speedPtr = speedMPSBuf
        let dRawPtr = dRawBuf
        let yCachePtr = yCacheBuf
        let frameRef = frame
        let dtVal = dt
        let racingRaw = CarMode.racing.rawValue

        // Precompute track surface elevation once per (driver, tick) in parallel for Stage 3 & Stage 4
        // (avoids ~9.5M redundant `frame.evaluate` calls inside pairwise loops).
        let yChunks = min(nTicks, 96)
        ParallelExec.parallelFor(yChunks) { c in
            let kStart = c * nTicks / yChunks
            let kEnd = (c + 1) * nTicks / yChunks
            for k in kStart..<kEnd {
                let row = k &* n
                for i in 0..<n {
                    let idx = row &+ i
                    if (flagsPtr[idx] & 0x07) == racingRaw {
                        yCachePtr[idx] = frameRef.elevation(at: sPtr[idx])
                    }
                }
            }
        }
        yCacheValid = true

        let officialWindowCross = Int(8.0 / dtVal)
        let officialWindowNear = Int(6.0 / dtVal)
        let lookDeltaTicks = Int((3.0 / dtVal).rounded())
        let minSustainedAhead = max(3, Int((1.2 / dtVal).rounded()))
        let minCorridorTwo = options.solverWidth + 0.10

        let perPairEncounters: [[Encounter]] = ParallelExec.parallelMap(pairs.count) { pairIdx in
            let (i, j) = pairs[pairIdx]
            let pairKey = i * n + j
            let pairOvertakes = officialOvertakes[pairKey] ?? []

            // Collect raw battle trigger ticks for pair (i, j).
            var triggerStart: Int?
            var triggerLast = -1
            var spans: [(start: Int, end: Int, crossing: Bool, explicitAttacker: Int?, confidence: Double)] = []
            var spanHadCrossing = false
            var spanExplicitAttacker: Int?
            var spanConfidence = 1.0
            var prevBothRacing = false
            var prevGap = 0.0
            var consecutiveClose = 0

            for k in 0..<nTicks {
                let row = k &* n
                let cI = row &+ i
                let cJ = row &+ j
                if (flagsPtr[cI] & 0x07) != racingRaw || (flagsPtr[cJ] & 0x07) != racingRaw {
                    prevBothRacing = false
                    consecutiveClose = 0
                    continue
                }
                if abs(yCachePtr[cI] - yCachePtr[cJ]) >= 2.5 {
                    prevBothRacing = false
                    consecutiveClose = 0
                    continue
                }
                let sI = sPtr[cI]
                let sJ = sPtr[cJ]
                let gap = TrackFrame.wrappedDelta(sJ - sI, length: L)
                let absGap = abs(gap)

                if absGap < 4.2 {
                    consecutiveClose += 1
                } else {
                    consecutiveClose = 0
                }

                var isTrigger = false
                var crossed = false
                var att: Int?
                var trigConfidence = 1.0

                if prevBothRacing && prevGap * gap <= 0 && abs(gap - prevGap) < 45.0 {
                    // Confirm this is a genuine pass (not 1-tick GPS jitter in a slow train):
                    // overtaker pulls >= 2.5 m ahead OR stays ahead >= 1.2 s within next 3.0 s,
                    // OR matches an official OpenF1 overtake event.
                    let candAtt = prevGap > 0 ? i : (prevGap < 0 ? j : nil)
                    let hasOfficial = pairOvertakes.contains { abs($0.tick - k) <= officialWindowCross }
                    var sustainedAhead = 0
                    var maxPast = 0.0
                    let lookTicks = min(nTicks - 1, k + lookDeltaTicks)
                    if let candAtt {
                        let candDef = candAtt == i ? j : i
                        if lookTicks >= k {
                            for m in k...lookTicks {
                                let mRow = m &* n
                                guard (flagsPtr[mRow &+ i] & 0x07) == racingRaw && (flagsPtr[mRow &+ j] & 0x07) == racingRaw else { continue }
                                let ahead = TrackFrame.wrappedDelta(sPtr[mRow &+ candAtt] - sPtr[mRow &+ candDef], length: L)
                                if ahead > 0.2 {
                                    sustainedAhead += 1
                                    if ahead > maxPast { maxPast = ahead }
                                }
                            }
                        }
                    }
                    if hasOfficial || maxPast >= 2.5 || sustainedAhead >= minSustainedAhead {
                        // Any genuine confirmed pass gets a smooth passing lane whenever the road fits 2-wide,
                        // even in corners (so faster cars are never trapped behind slower/pitting cars!).
                        let bounds = frameRef.safeBounds(at: sI, edgeMargin: options.edgeMargin)
                        if bounds.max - bounds.min >= minCorridorTwo {
                            isTrigger = true
                            crossed = true
                            att = candAtt
                            trigConfidence = hasOfficial ? 3.5 : 3.0
                        }
                    }
                } else if consecutiveClose >= 2
                    && abs(dRawPtr[cI] - dRawPtr[cJ]) > 1.5
                    && 0.5 * (speedPtr[cI] + speedPtr[cJ]) >= 14.0
                    && abs(frameRef.curvature(at: sI)) <= 0.022
                    && { let b = frameRef.safeBounds(at: sI, edgeMargin: options.edgeMargin); return b.max - b.min >= minCorridorTwo }() {
                    isTrigger = true
                    trigConfidence = 2.0
                } else if k >= moveStartTick && k <= launchPackEnd
                    && absGap < 5.0
                    && 0.5 * (speedPtr[cI] + speedPtr[cJ]) >= 14.0
                    && abs(frameRef.curvature(at: sI)) < 0.012
                    && { let b = frameRef.safeBounds(at: sI, edgeMargin: options.edgeMargin); return b.max - b.min >= minCorridorTwo }() {
                    isTrigger = true
                    trigConfidence = 1.5
                } else if absGap < 12.0 && !pairOvertakes.isEmpty,
                    let match = pairOvertakes.first(where: { abs($0.tick - k) <= officialWindowNear }),
                    { let b = frameRef.safeBounds(at: sI, edgeMargin: options.edgeMargin); return b.max - b.min >= minCorridorTwo }() {
                    isTrigger = true
                    crossed = true
                    att = match.attacker
                    trigConfidence = 3.5
                }

                prevBothRacing = true
                prevGap = gap

                if isTrigger {
                    if let start = triggerStart {
                        if k - triggerLast <= mergeGapTicks {
                            triggerLast = k
                            if crossed { spanHadCrossing = true }
                            if spanExplicitAttacker == nil { spanExplicitAttacker = att }
                            spanConfidence = max(spanConfidence, trigConfidence)
                        } else {
                            spans.append((start, triggerLast, spanHadCrossing, spanExplicitAttacker, spanConfidence))
                            triggerStart = k
                            triggerLast = k
                            spanHadCrossing = crossed
                            spanExplicitAttacker = att
                            spanConfidence = trigConfidence
                        }
                    } else {
                        triggerStart = k
                        triggerLast = k
                        spanHadCrossing = crossed
                        spanExplicitAttacker = att
                        spanConfidence = trigConfidence
                    }
                }
            }
            if let start = triggerStart {
                spans.append((start, triggerLast, spanHadCrossing, spanExplicitAttacker, spanConfidence))
            }

            guard !spans.isEmpty else { return [] }
            var localEncounters: [Encounter] = []
            localEncounters.reserveCapacity(spans.count)
            var lastMemory: (endTick: Int, sideForHigh: Int)? = nil

            for span in spans {
                // Expand core overlap window outward while cars remain within `7.8 m` longitudinally.
                var coreStart = span.start
                while coreStart > 0 {
                    let prevRow = (coreStart - 1) &* n
                    guard (flagsPtr[prevRow &+ i] & 0x07) == racingRaw && (flagsPtr[prevRow &+ j] & 0x07) == racingRaw else { break }
                    let g = abs(TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L))
                    if g > 7.8 { break }
                    if !span.crossing && abs(frameRef.curvature(at: sPtr[prevRow &+ i])) > 0.025 { break }
                    coreStart -= 1
                }
                var coreEnd = span.end
                while coreEnd + 1 < nTicks {
                    let nextRow = (coreEnd + 1) &* n
                    guard (flagsPtr[nextRow &+ i] & 0x07) == racingRaw && (flagsPtr[nextRow &+ j] & 0x07) == racingRaw else { break }
                    let g = abs(TrackFrame.wrappedDelta(sPtr[nextRow &+ j] - sPtr[nextRow &+ i], length: L))
                    if g > 7.8 { break }
                    if !span.crossing && abs(frameRef.curvature(at: sPtr[nextRow &+ i])) > 0.025 { break }
                    coreEnd += 1
                }

                // Determine attacker & defender at approach.
                let probeK = max(0, coreStart - 3)
                let probeRow = probeK &* n
                let probeGap = TrackFrame.wrappedDelta(sPtr[probeRow &+ j] - sPtr[probeRow &+ i], length: L)
                let attacker = span.explicitAttacker ?? (probeGap >= 0 ? i : j)
                let defender = attacker == i ? j : i

                // Decide persistent discrete homotopy side (`sideForHigh`: +1 if `j` runs to the right of `i`).
                let sideForHigh: Int
                if let mem = lastMemory, coreStart - mem.endTick <= memoryTicks {
                    sideForHigh = mem.sideForHigh
                } else {
                    let midK = (coreStart + coreEnd) / 2
                    let midRow = midK &* n
                    let midS = sPtr[midRow &+ defender]
                    let r = frameRef.racingLineOffset(at: midS)
                    let b = frameRef.safeBounds(at: midS, edgeMargin: options.edgeMargin)
                    let roomRight = b.max - r
                    let roomLeft = r - b.min
                    let corner = frameRef.upcomingCorner(from: midS)

                    let attackerSide: Int
                    if corner != 0 {
                        // Prefer inside of upcoming corner, unless already pinned against the inside kerb at the apex.
                        let insideRoom = corner > 0 ? roomRight : roomLeft
                        let outsideRoom = corner > 0 ? roomLeft : roomRight
                        if insideRoom >= options.solverWidth * 0.45 || outsideRoom < options.solverWidth {
                            attackerSide = corner
                        } else {
                            attackerSide = -corner
                        }
                    } else if abs(roomRight - roomLeft) > 0.6 {
                        // Straightaway: attacker takes whichever side of the racing line has more room
                        // so the defender can stay right on Layer 0 (`d_race`).
                        attackerSide = roomRight >= roomLeft ? 1 : -1
                    } else {
                        let rawLatDelta = dRawPtr[midRow &+ attacker] - dRawPtr[midRow &+ defender]
                        if abs(rawLatDelta) > 1.2 {
                            attackerSide = rawLatDelta > 0 ? 1 : -1
                        } else {
                            attackerSide = ((i + j) & 1) == 0 ? 1 : -1
                        }
                    }
                    sideForHigh = (attacker == j) ? attackerSide : -attackerSide
                }
                lastMemory = (coreEnd, sideForHigh)

                // Lead-in and lead-out ramps while both cars are racing on main track.
                var leadIn = coreStart
                let minLeadIn = max(0, coreStart - leadInTicks)
                while leadIn > minLeadIn {
                    let prevRow = (leadIn - 1) &* n
                    guard (flagsPtr[prevRow &+ i] & 0x07) == racingRaw && (flagsPtr[prevRow &+ j] & 0x07) == racingRaw else { break }
                    let g = abs(TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L))
                    if g > 55.0 { break }
                    leadIn -= 1
                }
                var leadOut = coreEnd
                let maxLeadOut = min(nTicks - 1, coreEnd + leadOutTicks)
                while leadOut < maxLeadOut {
                    let nextRow = (leadOut + 1) &* n
                    guard (flagsPtr[nextRow &+ i] & 0x07) == racingRaw && (flagsPtr[nextRow &+ j] & 0x07) == racingRaw else { break }
                    leadOut += 1
                }

                localEncounters.append(Encounter(
                    low: i, high: j, attacker: attacker, defender: defender,
                    sideForHigh: sideForHigh, confidence: span.confidence,
                    leadInStart: leadIn, coreStart: coreStart, coreEnd: coreEnd, leadOutEnd: leadOut
                ))
            }

            return localEncounters
        }

        var totalEnc = 0
        for list in perPairEncounters { totalEnc += list.count }
        var allEncounters: [Encounter] = []
        allEncounters.reserveCapacity(totalEnc)
        for list in perPairEncounters {
            allEncounters.append(contentsOf: list)
        }
        return allEncounters
    }

    // MARK: - Stage 4: Multilayer Lattice Lateral Solver with Acyclic Homotopy Locking

    func solveLateralTrajectories(
        encounters: [Encounter],
        options: RaceTrajectoryOptimizer.Options
    ) {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let cells = totalCells
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let dRawPtr = dRawBuf
        let dPtr = dBuf
        let speedPtr = speedMPSBuf
        let frameRef = frame
        let rainRef = rainfall
        let racingRaw = CarMode.racing.rawValue
        let stationaryRaw = CarMode.stationary.rawValue

        // Flat tick-major scratch buffers for Stage 4.
        let dAnchorBuf = UnsafeMutablePointer<Double>.allocate(capacity: cells)
        let softPriorBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: cells)
        let trailingBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: cells)
        let coreMaskBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: cells)
        dAnchorBuf.initialize(repeating: 0, count: cells)
        softPriorBuf.initialize(repeating: 0, count: cells)
        trailingBuf.initialize(repeating: 0, count: cells)
        coreMaskBuf.initialize(repeating: 0, count: cells)
        defer {
            dAnchorBuf.deallocate()
            softPriorBuf.deallocate()
            trailingBuf.deallocate()
            coreMaskBuf.deallocate()
        }

        let yCachePtr = yCacheBuf
        if !yCacheValid {
            let yChunks = min(nTicks, 96)
            ParallelExec.parallelFor(yChunks) { c in
                let kStart = c * nTicks / yChunks
                let kEnd = (c + 1) * nTicks / yChunks
                for k in kStart..<kEnd {
                    let row = k &* n
                    for i in 0..<n {
                        let idx = row &+ i
                        if (flagsPtr[idx] & 0x07) == racingRaw {
                            yCachePtr[idx] = frameRef.elevation(at: sPtr[idx])
                        }
                    }
                }
            }
            yCacheValid = true
        }

        // Identify per-tick close trailing rival (`6..18 m` behind on same elevation deck) in parallel.
        let trailingChunks = min(nTicks, 96)
        ParallelExec.parallelFor(trailingChunks) { c in
            let kStart = c * nTicks / trailingChunks
            let kEnd = (c + 1) * nTicks / trailingChunks
            for k in kStart..<kEnd {
                let row = k &* n
                for i in 0..<n {
                    let cI = row &+ i
                    guard (flagsPtr[cI] & 0x07) == racingRaw else { continue }
                    let sI = sPtr[cI]
                    let yI = yCachePtr[cI]
                    for j in 0..<n where j != i && (flagsPtr[row &+ j] & 0x07) == racingRaw {
                        let gapAhead = TrackFrame.wrappedDelta(sI - sPtr[row &+ j], length: L)
                        guard gapAhead >= 6.0 && gapAhead <= 18.0 else { continue }
                        if abs(yI - yCachePtr[row &+ j]) < 2.5 {
                            trailingBuf[cI] = 1
                            break
                        }
                    }
                }
            }
        }

        // Initialize Layer 0 (`dAnchor`) and base `d` inside asymmetric track boundaries `[b.min, b.max]`
        // in parallel across drivers.
        let minHoldTicks = max(6, Int((1.6 / dt).rounded()))
        let priorRampTicks = max(2, Int((0.8 / dt).rounded()))
        ParallelExec.parallelFor(n) { i in
            var smoothRaw = [Double](repeating: 0, count: nTicks)
            var corroborated = [Bool](repeating: false, count: nTicks)

            for k in 0..<nTicks {
                let cellIdx = k &* n &+ i
                let mRaw = flagsPtr[cellIdx] & 0x07
                if mRaw == racingRaw {
                    let sVal = sPtr[cellIdx]
                    let (st, frac) = frameRef.stationAndFraction(for: sVal)
                    let b = frameRef.safeBounds(station: st, fraction: frac, edgeMargin: options.edgeMargin)
                    let r = min(b.max, max(b.min, frameRef.racingLineOffset(station: st, fraction: frac)))
                    dAnchorBuf[cellIdx] = r
                    dPtr[cellIdx] = r
                    let isWet = k < rainRef.count && rainRef[k] > 0.15
                    if isWet || trailingBuf[cellIdx] != 0 {
                        // 5-tick moving mean & standard deviation of `dRaw`.
                        var sum = 0.0
                        var sumSq = 0.0
                        var cnt = 0
                        for m in max(0, k - 2)...min(nTicks - 1, k + 2) {
                            let mCell = m &* n &+ i
                            guard (flagsPtr[mCell] & 0x07) == racingRaw else { continue }
                            let v = dRawPtr[mCell]
                            sum += v
                            sumSq += v * v
                            cnt += 1
                        }
                        if cnt >= 3 {
                            let mean = sum / Double(cnt)
                            let variance = max(0.0, sumSq / Double(cnt) - mean * mean)
                            smoothRaw[k] = mean
                            if sqrt(variance) < 0.65
                                && mean >= b.min + 0.30 && mean <= b.max - 0.30
                                && abs(mean - r) > 1.35 {
                                corroborated[k] = true
                            }
                        }
                    }
                } else if mRaw == stationaryRaw {
                    let sVal = sPtr[cellIdx]
                    let clamped = frameRef.clampLateral(dRawPtr[cellIdx], at: sVal, edgeMargin: options.edgeMargin)
                    dAnchorBuf[cellIdx] = clamped
                    dPtr[cellIdx] = clamped
                }
            }

            // Apply soft wet/defensive prior only over sustained spans (`>= minHoldTicks`).
            var k = 0
            while k < nTicks {
                guard corroborated[k] else { k += 1; continue }
                var end = k
                while end < nTicks && corroborated[end] { end += 1 }
                if end - k >= minHoldTicks {
                    let wStart = max(0, k - priorRampTicks)
                    let wEnd = min(nTicks - 1, end - 1 + priorRampTicks)
                    for m in wStart...wEnd {
                        let mCell = m &* n &+ i
                        guard (flagsPtr[mCell] & 0x07) == racingRaw else { continue }
                        let rampW: Double
                        if m < k {
                            rampW = Self.smoothstep(Double(m - wStart) / Double(max(1, k - wStart)))
                        } else if m >= end {
                            rampW = Self.smoothstep(Double(wEnd - m) / Double(max(1, wEnd - (end - 1))))
                        } else {
                            rampW = 1.0
                        }
                        let blend = 0.55 * rampW
                        let sM = sPtr[mCell]
                        let target = frameRef.clampLateral(smoothRaw[min(end - 1, max(k, m))], at: sM, edgeMargin: options.edgeMargin)
                        let shifted = frameRef.clampLateral(dAnchorBuf[mCell] + blend * (target - dAnchorBuf[mCell]), at: sM, edgeMargin: options.edgeMargin)
                        dAnchorBuf[mCell] = shifted
                        dPtr[mCell] = shifted
                        softPriorBuf[mCell] = 1
                    }
                }
                k = end
            }
        }

        // Bucket active encounters per tick for O(K) lookup.
        var activeAtTick = [[Int]](repeating: [], count: nTicks)
        for (idx, enc) in encounters.enumerated() {
            for k in enc.leadInStart...enc.leadOutEnd {
                activeAtTick[k].append(idx)
            }
        }

        // Track whether tick (i, k) is part of an active passing/battle window (only these or corroborated
        // wet/defensive windows may deviate from `d_race`).
        clearAllPassingMasks()

        // Strictly serial multi-car homotopy placement (reads `d[car][k - 1]` for ready tie-breaking).
        for k in 0..<nTicks {
            let encIndices = activeAtTick[k]
            guard !encIndices.isEmpty else { continue }
            let row = k &* n

            // Collect adjacency & encounter weights for cars active at tick k.
            var adj: [Int: [(other: Int, sideForOther: Int, weight: Double, isCore: Bool, isAttacker: Bool, confidence: Double)]] = [:]
            var participants: Set<Int> = []

            for eIdx in encIndices {
                let enc = encounters[eIdx]
                guard (flagsPtr[row &+ enc.low] & 0x07) == racingRaw && (flagsPtr[row &+ enc.high] & 0x07) == racingRaw else { continue }
                let w: Double
                let isCore: Bool
                if k >= enc.coreStart && k <= enc.coreEnd {
                    w = 1.0
                    isCore = true
                } else if k < enc.coreStart {
                    let span = max(1, enc.coreStart - enc.leadInStart)
                    w = Self.smoothstep(Double(k - enc.leadInStart) / Double(span))
                    isCore = false
                } else {
                    let span = max(1, enc.leadOutEnd - enc.coreEnd)
                    w = Self.smoothstep(Double(enc.leadOutEnd - k) / Double(span))
                    isCore = false
                }
                guard w > 0 else { continue }

                participants.insert(enc.low)
                participants.insert(enc.high)
                flagsPtr[row &+ enc.low] |= 0x08
                flagsPtr[row &+ enc.high] |= 0x08
                if isCore {
                    coreMaskBuf[row &+ enc.low] = 1
                    coreMaskBuf[row &+ enc.high] = 1
                }
                adj[enc.low, default: []].append((enc.high, enc.sideForHigh, w, isCore, enc.attacker == enc.low, enc.confidence))
                adj[enc.high, default: []].append((enc.low, -enc.sideForHigh, w, isCore, enc.attacker == enc.high, enc.confidence))
            }

            // Process each connected component of battling cars at tick k.
            var visited = Set<Int>()
            for start in participants.sorted() where !visited.contains(start) {
                var component = [start]
                var queue = [start]
                visited.insert(start)
                while let cur = queue.popLast() {
                    for edge in adj[cur] ?? [] where !visited.contains(edge.other) {
                        visited.insert(edge.other)
                        component.append(edge.other)
                        queue.append(edge.other)
                    }
                }

                if component.count == 2 {
                    let a = component[0], b = component[1]
                    guard let edge = adj[a]?.first(where: { $0.other == b }) else { continue }
                    let def = edge.isAttacker ? b : a
                    let att = edge.isAttacker ? a : b
                    let attSide = (att == b) ? edge.sideForOther : -edge.sideForOther

                    let rDef = dAnchorBuf[row &+ def]
                    let rAtt = dAnchorBuf[row &+ att]
                    let sDef = sPtr[row &+ def]
                    let sAtt = sPtr[row &+ att]
                    let bDef = frameRef.safeBounds(at: sDef, edgeMargin: options.edgeMargin)
                    let bAtt = frameRef.safeBounds(at: sAtt, edgeMargin: options.edgeMargin)
                    let lo = max(bDef.min, bAtt.min)
                    let hi = min(bDef.max, bAtt.max)
                    let maxSpan = max(0.0, hi - lo)
                    let sep = min(options.preferredPassSpacing, max(min(options.solverWidth, maxSpan), maxSpan * 0.48))

                    // Layer 0 goes to the defender whenever asymmetric road width lets the attacker sit on Layer ±1!
                    let dAttFull: Double
                    let dDefFull: Double
                    if attSide > 0 {
                        dAttFull = min(hi, max(lo, rDef + sep))
                        dDefFull = max(lo, min(hi, dAttFull - sep))
                    } else {
                        dAttFull = max(lo, min(hi, rDef - sep))
                        dDefFull = min(hi, max(lo, dAttFull + sep))
                    }
                    dPtr[row &+ def] = frameRef.clampLateral(rDef + edge.weight * (dDefFull - rDef), at: sDef, edgeMargin: options.edgeMargin)
                    dPtr[row &+ att] = frameRef.clampLateral(rAtt + edge.weight * (dAttFull - rAtt), at: sAtt, edgeMargin: options.edgeMargin)
                } else {
                    // Multi-car pack (3+ cars):
                    // Step 4a: Lock an ACYCLIC discrete left-to-right homotopy DAG across the component
                    // (breaking any 3-car cycle on the lowest-confidence edge) before assigning lattice layers!
                    struct DirEdge { let left: Int; let right: Int; let conf: Double; var active: Bool }
                    var dirEdges: [DirEdge] = []
                    let compSet = Set(component)
                    var seenPairs = Set<Int>()
                    for u in component {
                        for edge in adj[u] ?? [] where compSet.contains(edge.other) {
                            let loC = min(u, edge.other), hiC = max(u, edge.other)
                            let pKey = loC * n + hiC
                            guard seenPairs.insert(pKey).inserted else { continue }
                            let leftCar = edge.sideForOther > 0 ? u : edge.other
                            let rightCar = edge.sideForOther > 0 ? edge.other : u
                            dirEdges.append(DirEdge(left: leftCar, right: rightCar, conf: edge.confidence, active: true))
                        }
                    }

                    // Kahn topological sort with cycle breaking on lowest-confidence edge.
                    func topoSort() -> [Int] {
                        var inDeg: [Int: Int] = Dictionary(uniqueKeysWithValues: component.map { ($0, 0) })
                        var outMap: [Int: [Int]] = [:]
                        for e in dirEdges where e.active {
                            inDeg[e.right, default: 0] += 1
                            outMap[e.left, default: []].append(e.right)
                        }
                        var ready = component.filter { (inDeg[$0] ?? 0) == 0 }
                        let prevRow = (k - 1) &* n
                        func readyOrder(_ a: Int, _ b: Int) -> Bool {
                            let pa = k > 0 ? dPtr[prevRow &+ a] : dRawPtr[row &+ a]
                            let pb = k > 0 ? dPtr[prevRow &+ b] : dRawPtr[row &+ b]
                            if abs(pa - pb) > 0.15 { return pa < pb }
                            return a < b
                        }
                        ready.sort(by: readyOrder)
                        var result: [Int] = []
                        while !ready.isEmpty {
                            let u = ready.removeFirst()
                            result.append(u)
                            for v in outMap[u] ?? [] {
                                inDeg[v, default: 0] -= 1
                                if inDeg[v] == 0 {
                                    ready.append(v)
                                    ready.sort(by: readyOrder)
                                }
                            }
                        }
                        return result
                    }

                    var topoOrder = topoSort()
                    while topoOrder.count < component.count {
                        let resolvedSet = Set(topoOrder)
                        var dropIdx: Int?
                        var dropScore = Double.infinity
                        for idx in dirEdges.indices where dirEdges[idx].active {
                            let e = dirEdges[idx]
                            guard !resolvedSet.contains(e.left) && !resolvedSet.contains(e.right) else { continue }
                            let score = e.conf * 100.0 + abs(dRawPtr[row &+ e.left] - dRawPtr[row &+ e.right])
                            if score < dropScore {
                                dropScore = score
                                dropIdx = idx
                            }
                        }
                        guard let idx = dropIdx else { break }
                        dirEdges[idx].active = false
                        topoOrder = topoSort()
                    }
                    // Append any stray nodes deterministically.
                    let inTopo = Set(topoOrder)
                    for c in component where !inTopo.contains(c) { topoOrder.append(c) }
                    var homotopyRank: [Int: Int] = [:]
                    for (rank, c) in topoOrder.enumerated() { homotopyRank[c] = rank }

                    // Step 4b: Assign multilayer lattice slots anchored to Layer 0 (`dAnchor`) inside asymmetric
                    // track boundaries `[lo, hi]`, prioritizing longitudinally frontmost cars up to `maxAbreast`.
                    let ordered = component.sorted { lhs, rhs in
                        let ds = TrackFrame.wrappedDelta(sPtr[row &+ lhs] - sPtr[row &+ rhs], length: L)
                        if abs(ds) > 0.25 { return ds > 0 }
                        return lhs < rhs
                    }

                    var placedFull: [Int: Double] = [:]
                    var maxWeight: [Int: Double] = [:]
                    for c in ordered {
                        maxWeight[c] = (adj[c] ?? []).map(\.weight).max() ?? 0
                    }

                    for car in ordered {
                        let rCar = dAnchorBuf[row &+ car]
                        let sCar = sPtr[row &+ car]
                        let bCar = frameRef.safeBounds(at: sCar, edgeMargin: options.edgeMargin)
                        let corridorW = max(0.0, bCar.max - bCar.min)
                        let maxAbreast = max(1, Int(floor(corridorW / options.solverWidth)) + 1)

                        let partners = ordered.filter { other in
                            guard other != car, placedFull[other] != nil else { return false }
                            let gap = abs(TrackFrame.wrappedDelta(sCar - sPtr[row &+ other], length: L))
                            if gap < 8.5 { return true }
                            return (adj[car] ?? []).contains { $0.other == other && $0.isCore }
                        }
                        if partners.isEmpty || partners.count >= maxAbreast {
                            placedFull[car] = rCar
                            continue
                        }

                        // Keep already-placed leaders anchored whenever `car` fits cleanly on its
                        // locked acyclic homotopy side; only repack the clique if `car` cannot fit
                        // beside `partners` inside `[lo, hi]` (prevents 3 m tick-to-tick repacking
                        // jumps whenever a 3rd car enters/exits the 8.5 m proximity radius!).
                        let anchor = partners.min {
                            abs(TrackFrame.wrappedDelta(sCar - sPtr[row &+ $0], length: L)) <
                            abs(TrackFrame.wrappedDelta(sCar - sPtr[row &+ $1], length: L))
                        }!
                        let rankCar = homotopyRank[car] ?? car
                        let rankAnchor = homotopyRank[anchor] ?? anchor
                        let preferredSide = rankCar >= rankAnchor ? 1 : -1

                        var lo = bCar.min
                        var hi = bCar.max
                        for m in partners {
                            let bm = frameRef.safeBounds(at: sPtr[row &+ m], edgeMargin: options.edgeMargin)
                            lo = max(lo, bm.min)
                            hi = min(hi, bm.max)
                        }
                        let usableW = max(0.0, hi - lo)
                        let mCount = partners.count + 1
                        let sep = min(options.preferredPassSpacing, max(options.solverWidth, usableW / Double(max(1, mCount - 1)) * 0.92))
                        let anchorD = placedFull[anchor]!
                        let candA = anchorD + Double(preferredSide) * sep

                        func fits(_ x: Double) -> Bool {
                            x >= bCar.min && x <= bCar.max && partners.allSatisfy { abs(x - placedFull[$0]!) >= options.solverWidth - 0.05 }
                        }

                        if fits(candA) {
                            placedFull[car] = candA
                        } else {
                            // Never invert the locked homotopy order (`candB`); repack the clique
                            // strictly in locked acyclic homotopy order inside `[lo, hi]` so cars
                            // never swap sides when longitudinal lead changes near a track edge!
                            // using the L2-optimal Layer-0-anchored block shift inside `[lo, hi]`.
                            let clique = (partners + [car]).sorted { (homotopyRank[$0] ?? $0) < (homotopyRank[$1] ?? $1) }
                            let span = min(usableW, Double(mCount - 1) * sep)
                            let step = mCount > 1 ? span / Double(mCount - 1) : 0.0
                            var optimalLeftSum = 0.0
                            for (rIdx, member) in clique.enumerated() {
                                optimalLeftSum += dAnchorBuf[row &+ member] - Double(rIdx) * step
                            }
                            let leftEdge = min(hi - span, max(lo, optimalLeftSum / Double(mCount)))
                            for (rIdx, member) in clique.enumerated() {
                                placedFull[member] = leftEdge + Double(rIdx) * step
                            }
                        }
                    }

                    for car in ordered {
                        let rCar = dAnchorBuf[row &+ car]
                        let w = maxWeight[car] ?? 0
                        let full = placedFull[car] ?? rCar
                        dPtr[row &+ car] = frameRef.clampLateral(rCar + w * (full - rCar), at: sPtr[row &+ car], edgeMargin: options.edgeMargin)
                    }
                }
            }
        }

        // Smooth lateral transitions in passing windows & launch/pit transitions (bounded lateral speed & accel)
        // while keeping pure non-passing dry racing ticks strictly glued to Layer 0 (`d_race(s)`),
        // parallelized cleanly across drivers.
        let maxDelta = options.maxLateralSpeedMPS * dt
        let maxSecondDiff = options.maxLateralAccelMPS2 * dt * dt
        let transitionMarginTicks = Int((1.5 / dt).rounded())
        let dtVal = dt
        let pitLaneRaw = CarMode.pitLane.rawValue

        ParallelExec.parallelFor(n) { i in
            // Compute deviation from Layer 0 anchor `deltaD[k] = d[i][k] - dAnchor[i][k]`.
            var deltaD = [Double](repeating: 0, count: nTicks)
            var isAdjustable = [Bool](repeating: false, count: nTicks)

            for k in 0..<nTicks {
                let cellIdx = k &* n &+ i
                let fl = flagsPtr[cellIdx]
                if (fl & 0x07) == racingRaw {
                    let r = dAnchorBuf[cellIdx]
                    deltaD[k] = dPtr[cellIdx] - r
                    if (fl & 0x08) != 0 || softPriorBuf[cellIdx] != 0 {
                        for m in max(0, k - transitionMarginTicks)...min(nTicks - 1, k + transitionMarginTicks) {
                            if (flagsPtr[m &* n &+ i] & 0x07) == racingRaw { isAdjustable[m] = true }
                        }
                    }
                    // Smooth blend for 2.5 s right after leaving stationary grid / pit lane.
                    if k > 0 {
                        let prevM = flagsPtr[(k - 1) &* n &+ i] & 0x07
                        if prevM == stationaryRaw || prevM == pitLaneRaw {
                            let blendLen = Int((2.5 / dtVal).rounded())
                            let startDelta = prevM == stationaryRaw ? (dPtr[(k - 1) &* n &+ i] - r) : (dRawPtr[cellIdx] - r)
                            let b = frameRef.safeBounds(at: sPtr[cellIdx], edgeMargin: options.edgeMargin)
                            let clampedStart = min(b.max - r, max(b.min - r, startDelta))
                            for offset in 0..<blendLen where k + offset < nTicks {
                                let offCell = (k + offset) &* n &+ i
                                let offFl = flagsPtr[offCell]
                                guard (offFl & 0x07) == racingRaw else { continue }
                                let u = Double(offset) / Double(blendLen)
                                let w = 1.0 - Self.smoothstep(u)
                                if (offFl & 0x08) == 0 {
                                    deltaD[k + offset] = clampedStart * w
                                }
                                isAdjustable[k + offset] = true
                            }
                        }
                    }
                    // Symmetric smooth blend for 2.5 s approaching pit lane entry.
                    if k + 1 < nTicks && (flagsPtr[(k + 1) &* n &+ i] & 0x07) == pitLaneRaw {
                        let blendLen = Int((2.5 / dtVal).rounded())
                        let endDelta = dRawPtr[cellIdx] - r
                        let b = frameRef.safeBounds(at: sPtr[cellIdx], edgeMargin: options.edgeMargin)
                        let clampedEnd = min(b.max - r, max(b.min - r, endDelta))
                        for offset in 0..<blendLen where k - offset >= 0 {
                            let offCell = (k - offset) &* n &+ i
                            let offFl = flagsPtr[offCell]
                            guard (offFl & 0x07) == racingRaw else { continue }
                            let u = Double(offset) / Double(blendLen)
                            let w = 1.0 - Self.smoothstep(u)
                            if (offFl & 0x08) == 0 {
                                deltaD[k - offset] = clampedEnd * w
                            }
                            isAdjustable[k - offset] = true
                        }
                    }
                }
            }

            // Smooth `deltaD` across adjustable windows: never move pure non-passing ticks off 0,
            // never shrink core side-by-side holds passively, and ALWAYS enforce bounded lateral
            // velocity (`speedCapDelta`) so no car can ever snap 3 m sideways in a single tick!
            for _ in 0..<18 {
                var changed = false
                for k in 1..<(nTicks - 1) {
                    guard isAdjustable[k] else { continue }
                    let cellIdx = k &* n &+ i
                    guard (flagsPtr[cellIdx] & 0x07) == racingRaw else { continue }
                    guard (flagsPtr[(k - 1) &* n &+ i] & 0x07) == racingRaw && (flagsPtr[(k + 1) &* n &+ i] & 0x07) == racingRaw else { continue }
                    let isCore = coreMaskBuf[cellIdx] != 0
                    if !isCore {
                        let avg = 0.25 * deltaD[k - 1] + 0.5 * deltaD[k] + 0.25 * deltaD[k + 1]
                        if abs(avg - deltaD[k]) > 1e-4 {
                            deltaD[k] = avg
                            changed = true
                        }
                    }
                    let speedCapDelta = min(maxDelta, max(1.2, speedPtr[cellIdx] * 0.18) * dtVal)
                    let stepPrev = deltaD[k] - deltaD[k - 1]
                    if abs(stepPrev) > speedCapDelta + 1e-4 {
                        if isCore {
                            // Limit extreme sideways kinks even inside core passes (without collapsing steady holds).
                            let hardCap = max(speedCapDelta, maxDelta * 1.25)
                            if abs(stepPrev) > hardCap + 1e-4 {
                                deltaD[k] = deltaD[k - 1] + copysign(hardCap, stepPrev)
                                changed = true
                            }
                        } else {
                            deltaD[k] = deltaD[k - 1] + copysign(speedCapDelta, stepPrev)
                            changed = true
                        }
                    }
                    let bend = deltaD[k - 1] - 2.0 * deltaD[k] + deltaD[k + 1]
                    if abs(bend) > maxSecondDiff + 1e-4 && !isCore {
                        deltaD[k] += 0.35 * (bend - copysign(maxSecondDiff, bend))
                        changed = true
                    }
                }
                if !changed { break }
            }

            for k in 0..<nTicks {
                let cellIdx = k &* n &+ i
                guard (flagsPtr[cellIdx] & 0x07) == racingRaw else { continue }
                let r = dAnchorBuf[cellIdx]
                if isAdjustable[k] {
                    dPtr[cellIdx] = frameRef.clampLateral(r + deltaD[k], at: sPtr[cellIdx], edgeMargin: options.edgeMargin)
                } else {
                    dPtr[cellIdx] = r
                }
            }
        }
    }

    // MARK: - Stage 5: Coupled Exact 2D SAT OBB Zero-Overlap Solver

    private struct TickBitset {
        var words: [UInt64]
        let tickCount: Int

        init(tickCount: Int, setAll: Bool) {
            self.tickCount = tickCount
            let wordCount = (tickCount + 63) >> 6
            if setAll && wordCount > 0 {
                var w = [UInt64](repeating: ~UInt64(0), count: wordCount)
                let rem = tickCount & 63
                if rem != 0 {
                    w[wordCount - 1] = (UInt64(1) &<< rem) &- 1
                }
                self.words = w
            } else {
                self.words = [UInt64](repeating: 0, count: wordCount)
            }
        }

        @inline(__always)
        mutating func set(_ k: Int) {
            words[k >> 6] |= (UInt64(1) &<< (k & 63))
        }

        @inline(__always)
        mutating func clearAll() {
            for idx in 0..<words.count {
                words[idx] = 0
            }
        }
    }

    private struct CarEval {
        var xz: SIMD2<Double> = .zero
        var y: Double = 0
        var fwd: SIMD2<Double> = .zero
        var roadTan: SIMD2<Double> = .zero
        var roadRight: SIMD2<Double> = .zero
        var curvature: Double = 0
        var hasFwd: Bool = false
    }

    private struct SubTickPos {
        var xz: SIMD2<Double> = .zero
        var y: Double = 0
        var roadTan: SIMD2<Double> = .zero
        var roadRight: SIMD2<Double> = .zero
        var s: Double = 0
        var d: Double = 0
        var curvature: Double = 0
        var fwd: SIMD2<Double> = .zero
        var hasFwd: Bool = false
    }

    private struct ClusterSortKey {
        var car: Int
        var isRetired: Bool
        var relS: Double
        var relBaseS: Double
        var grid: Int
    }

    private struct FinalSortKey {
        var car: Int
        var isPit: Bool
        var keyVal: Double
    }

    func resolveAllCollisions(
        encounters: [Encounter],
        options: RaceTrajectoryOptimizer.Options
    ) -> (adjustments: Int, maxShiftMeters: Double) {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let sBasePtr = sBaseBuf
        let dPtr = dBuf
        let speedPtr = speedMPSBuf
        let frameRef = frame
        let racingRaw = CarMode.racing.rawValue
        let stationaryRaw = CarMode.stationary.rawValue
        let retiredRaw = CarMode.retiredShoulder.rawValue

        // Index active encounters by flat `lo * n + hi` for fast lateral-vs-longitudinal decision.
        var passingPairTicks = [[(start: Int, end: Int, sideForHigh: Int)]](repeating: [], count: n * n)
        for enc in encounters {
            passingPairTicks[enc.low * n + enc.high].append((enc.leadInStart, enc.leadOutEnd, enc.sideForHigh))
        }
        @inline(__always)
        func activePassSide(_ a: Int, _ b: Int, at k: Int) -> Int? {
            let lo = min(a, b), hi = max(a, b)
            let list = passingPairTicks[lo * n + hi]
            if list.isEmpty { return nil }
            for span in list where k >= span.start && k <= span.end {
                return a < b ? span.sideForHigh : -span.sideForHigh
            }
            return nil
        }

        // 5A. Resolve mid-race stationary cluster overlaps (red flags / post-finish stops).
        resolveMidRaceStationaryOverlaps(options: options)

        // 5B. Resolve pit-lane queues and pit-box passes cleanly using exact 2D SAT.
        resolvePitLaneCollisions(options: options)

        // 5C. Monotone space-time front-to-back cluster solver + backward braking wave + mid-tick swept SAT.
        var totalLonAdjustments = 0
        var maxLonShift = 0.0

        @inline(__always)
        func refreshLateral(_ car: Int, at k: Int) {
            let cellIdx = k &* n &+ car
            let fl = flagsPtr[cellIdx]
            guard (fl & 0x07) == racingRaw else { return }
            let sVal = sPtr[cellIdx]
            if (fl & 0x08) == 0 {
                dPtr[cellIdx] = frameRef.clampedRacingLineOffset(at: sVal, edgeMargin: options.edgeMargin)
            } else {
                dPtr[cellIdx] = frameRef.clampLateral(dPtr[cellIdx], at: sVal, edgeMargin: options.edgeMargin)
            }
        }

        @inline(__always)
        func effectiveHalfExtents(curvature: Double) -> (hl: Double, hw: Double) {
            let absK = abs(curvature)
            // On tight hairpins / 90° street corners (`|k| > 0.018`), ReplayMotion & MiamiMotion's
            // cubic B-splines pull adjacent cars ~0.3–0.5 m closer across the chord; add curvature-
            // proportional padding so 60 Hz CCD stays 100% collision-free without widening straights.
            let pad = absK > 0.018 ? min(0.50, (absK - 0.018) * 10.0) : 0.0
            return (solverHL + pad, solverHW + pad * 0.65)
        }

        let maxOuterPasses = 24
        let maxLatStep = options.maxLateralSpeedMPS * dt * 1.45
        let maxBrakeShiftStep = 5.5 * dt
        let broadR = options.solverLength + 3.2
        let broadRSq = broadR * broadR
        let maxHL = solverHL + 0.50
        let maxHW = solverHW + 0.50 * 0.65
        let subBroadRSq = 4.0 * (maxHL * maxHL + maxHW * maxHW) + 1e-9

        @inline(__always)
        func propagateBackwardToPrevTick(_ car: Int, from k: Int) -> Bool {
            guard k > 0 else { return false }
            let curIdx = k &* n &+ car
            let prevIdx = (k - 1) &* n &+ car
            guard (flagsPtr[curIdx] & 0x07) == racingRaw, (flagsPtr[prevIdx] & 0x07) == racingRaw else { return false }
            let baseStep = max(0.0, sBasePtr[curIdx] - sBasePtr[prevIdx])
            let minForwardStep = min(0.08, baseStep * 0.25)
            let monoCap = sPtr[curIdx] - minForwardStep
            let shiftCur = sPtr[curIdx] - sBasePtr[curIdx]
            let smoothCap = sBasePtr[prevIdx] + shiftCur + maxBrakeShiftStep
            var cap = min(monoCap, smoothCap)
            // Never pull a launching car backward behind its own stationary grid slot.
            if k >= 2 {
                let prev2Idx = (k - 2) &* n &+ car
                if (flagsPtr[prev2Idx] & 0x07) == stationaryRaw {
                    cap = max(sPtr[prev2Idx], cap)
                }
            }
            if sPtr[prevIdx] > cap + 1e-4 {
                sPtr[prevIdx] = cap
                refreshLateral(car, at: k - 1)
                return true
            }
            return false
        }

        // Exact active-tick bitset frontiers for reverse-time Step 1 & Step 2 sweeps.
        // Pass 0 seeds each bitset via a read-only 96-chunk parallel pre-filter; passes 1..N
        // visit ONLY the tiny mutated-tick frontier (zero redundant full-timeline scans).
        var currStep1 = TickBitset(tickCount: nTicks, setAll: false)
        var nextStep1 = TickBitset(tickCount: nTicks, setAll: false)
        var currStep2 = TickBitset(tickCount: nTicks, setAll: false)
        var nextStep2 = TickBitset(tickCount: nTicks, setAll: false)

        // Earliest longitudinally shifted tick per driver (skips unshifted drivers/prefixes in Step 3).
        var minShiftedTick = [Int](repeating: nTicks, count: n)

        @inline(__always)
        func markMutatedStep1(tick m: Int, currentK k: Int) {
            let lo = max(0, m - 2)
            let hi = min(nTicks - 1, m + 2)
            for u in lo...hi {
                if u < k {
                    currStep1.set(u)
                } else {
                    nextStep1.set(u)
                }
                currStep2.set(u)
            }
        }

        @inline(__always)
        func markMutatedStep2(tick m: Int, currentK k: Int) {
            let lo = max(0, m - 2)
            let hi = min(nTicks - 1, m + 2)
            for u in lo...hi {
                nextStep1.set(u)
                if u < k {
                    currStep2.set(u)
                } else {
                    nextStep2.set(u)
                }
            }
        }

        @inline(__always)
        func markMutatedRangeStep2(lo mLo: Int, hi mHi: Int, currentK k: Int) {
            let lo = max(0, mLo - 2)
            let hi = min(nTicks - 1, mHi + 2)
            for u in lo...hi {
                nextStep1.set(u)
                if u < k {
                    currStep2.set(u)
                } else {
                    nextStep2.set(u)
                }
            }
        }

        // Hoisted scratch buffers (zero per-tick heap allocations).
        var activeMain: [Int] = []
        activeMain.reserveCapacity(n)
        var activeS: [Double] = []
        activeS.reserveCapacity(n)
        var visitedFallback = [Bool](repeating: false, count: n)
        var clusterLocal: [Int] = []
        clusterLocal.reserveCapacity(n)
        var clusterKeys: [ClusterSortKey] = []
        clusterKeys.reserveCapacity(n)
        var cluster: [Int] = []
        cluster.reserveCapacity(n)

        var carEvalCache = [CarEval](repeating: CarEval(), count: n)
        var carEvalStamp = [Int](repeating: 0, count: n)
        var evalStamp = 0

        var activeBoth: [Int] = []
        activeBoth.reserveCapacity(n)
        var subCache = [SubTickPos](repeating: SubTickPos(), count: n * 3)
        var subCacheStamp = [Int](repeating: 0, count: n * 3)
        var subStamp = 0

        struct CBSBranch {
            let dCar: Double
            let dAhead: Double
            let movedAhead: Bool
            let cost: Double
            let eCar: CarEval
            let eAhead: CarEval
        }

        let step1Chunks = min(nTicks, 96)
        let step2Span = max(0, nTicks - 1)
        let step2Chunks = min(max(1, step2Span), 96)

        for pass in 0..<maxOuterPasses {
            var spatialConflicts = 0
            var waveChanges = 0

            // Pass 0 Step 1 parallel pre-filter (read-only across 96 chunks on P-cores):
            // seeds `currStep1` with exact conflicting + backprop ticks while skipping solo cars.
            if pass == 0 {
                let step1Flags = UnsafeMutablePointer<UInt8>.allocate(capacity: max(1, nTicks))
                defer { step1Flags.deallocate() }
                let step1ChunkAny: [Bool] = ParallelExec.parallelMap(step1Chunks) { c in
                    let kStart = c * nTicks / step1Chunks
                    let kEnd = (c + 1) * nTicks / step1Chunks
                    var anyFlag = false
                    var cActiveMain: [Int] = []
                    cActiveMain.reserveCapacity(n)
                    var cActiveS: [Double] = []
                    cActiveS.reserveCapacity(n)
                    var nearIndices: [Int] = []
                    nearIndices.reserveCapacity(n)
                    var nearFallback = [Bool](repeating: false, count: n)
                    var cEval: [CarEval] = []
                    cEval.reserveCapacity(n)

                    for k in kStart..<kEnd {
                        let row = k &* n
                        var need = false
                        cActiveMain.removeAll(keepingCapacity: true)
                        cActiveS.removeAll(keepingCapacity: true)
                        for i in 0..<n {
                            let m = flagsPtr[row &+ i] & 0x07
                            if m == racingRaw || m == stationaryRaw || m == retiredRaw {
                                cActiveMain.append(i)
                                cActiveS.append(sPtr[row &+ i])
                            }
                        }

                        if k > 0 {
                            let prevRow = (k - 1) &* n
                            let prev2Row = (k - 2) &* n
                            for i in cActiveMain {
                                let curIdx = row &+ i
                                let prevIdx = prevRow &+ i
                                guard (flagsPtr[curIdx] & 0x07) == racingRaw, (flagsPtr[prevIdx] & 0x07) == racingRaw else { continue }
                                let baseStep = max(0.0, sBasePtr[curIdx] - sBasePtr[prevIdx])
                                let minForwardStep = min(0.08, baseStep * 0.25)
                                let monoCap = sPtr[curIdx] - minForwardStep
                                let shiftCur = sPtr[curIdx] - sBasePtr[curIdx]
                                let smoothCap = sBasePtr[prevIdx] + shiftCur + maxBrakeShiftStep
                                var cap = min(monoCap, smoothCap)
                                if k >= 2 && (flagsPtr[prev2Row &+ i] & 0x07) == stationaryRaw {
                                    cap = max(sPtr[prev2Row &+ i], cap)
                                }
                                if sPtr[prevIdx] > cap + 1e-4 {
                                    need = true
                                    break
                                }
                            }
                        }

                        let aCount = cActiveMain.count
                        if !need && aCount >= 2 {
                            // Only cars with a longitudinal neighbor within 45 m can belong to any Step-1 cluster.
                            nearIndices.removeAll(keepingCapacity: true)
                            if aCount <= 64 {
                                var nearMask: UInt64 = 0
                                for a in 0..<aCount {
                                    let sA = cActiveS[a]
                                    for b in (a + 1)..<aCount {
                                        if abs(TrackFrame.wrappedDelta(cActiveS[b] - sA, length: L)) < 45.0 {
                                            nearMask |= (UInt64(1) &<< a) | (UInt64(1) &<< b)
                                        }
                                    }
                                }
                                var bits = nearMask
                                while bits != 0 {
                                    let idx = bits.trailingZeroBitCount
                                    bits &= bits &- 1
                                    nearIndices.append(cActiveMain[idx])
                                }
                            } else {
                                for a in 0..<aCount { nearFallback[a] = false }
                                for a in 0..<aCount {
                                    let sA = cActiveS[a]
                                    for b in (a + 1)..<aCount {
                                        if abs(TrackFrame.wrappedDelta(cActiveS[b] - sA, length: L)) < 45.0 {
                                            nearFallback[a] = true
                                            nearFallback[b] = true
                                        }
                                    }
                                }
                                for a in 0..<aCount where nearFallback[a] {
                                    nearIndices.append(cActiveMain[a])
                                }
                            }

                            let nCount = nearIndices.count
                            if nCount >= 2 {
                                cEval.removeAll(keepingCapacity: true)
                                for car in nearIndices {
                                    cEval.append(self.evaluateCarPos(car, at: k))
                                }
                                pairSearch: for a in 0..<nCount {
                                    for b in (a + 1)..<nCount {
                                        guard abs(cEval[a].y - cEval[b].y) < 2.5 else { continue }
                                        guard simd_distance_squared(cEval[a].xz, cEval[b].xz) < broadRSq else { continue }
                                        if !cEval[a].hasFwd {
                                            self.ensureCarFwd(nearIndices[a], at: k, eval: &cEval[a])
                                        }
                                        if !cEval[b].hasFwd {
                                            self.ensureCarFwd(nearIndices[b], at: k, eval: &cEval[b])
                                        }
                                        let eA = cEval[a]
                                        let eB = cEval[b]
                                        let extA = effectiveHalfExtents(curvature: eA.curvature)
                                        let extB = effectiveHalfExtents(curvature: eB.curvature)
                                        if OBB2D.overlaps(
                                            centerA: eA.xz, forwardA: eA.fwd,
                                            centerB: eB.xz, forwardB: eB.fwd,
                                            halfLength: max(extA.hl, extB.hl),
                                            halfWidth: max(extA.hw, extB.hw)
                                        ) {
                                            need = true
                                            break pairSearch
                                        }
                                    }
                                }
                            }
                        }

                        step1Flags[k] = need ? 1 : 0
                        if need { anyFlag = true }
                    }
                    return anyFlag
                }
                if step1ChunkAny.contains(true) {
                    for k in 0..<nTicks where step1Flags[k] != 0 {
                        currStep1.set(k)
                    }
                }
            }

            // Step 1: Topological Reverse-Time Front-to-Back Space-Time Sweep over active bitset frontier.
            // Resolving future-to-past AND front-to-back follows the exact causal DAG of braking queues,
            // so even a 21-car pileup resolves monotonically with ZERO backward jumps in 1–2 passes!
            var wordIdx1 = currStep1.words.count - 1
            while wordIdx1 >= 0 {
                let w = currStep1.words[wordIdx1]
                if w == 0 {
                    wordIdx1 -= 1
                    continue
                }
                let bit = 63 - w.leadingZeroBitCount
                currStep1.words[wordIdx1] = w & ~(UInt64(1) &<< bit)
                let k = (wordIdx1 << 6) | bit
                let row = k &* n

                activeMain.removeAll(keepingCapacity: true)
                activeS.removeAll(keepingCapacity: true)
                for i in 0..<n {
                    let m = flagsPtr[row &+ i] & 0x07
                    if m == racingRaw || m == stationaryRaw || m == retiredRaw {
                        activeMain.append(i)
                        activeS.append(sPtr[row &+ i])
                    }
                }
                let mCount = activeMain.count
                if mCount >= 2 {
                    // Partition active cars into local track clusters (connected within 45 m & same elevation deck)
                    // so wrap-around across the start/finish seam is always ordered cleanly without discontinuity.
                    // Check `gap < 45.0` BEFORE lazily evaluating `y` so solo cars never call `evaluateCarPos`.
                    evalStamp += 1
                    let useMask = mCount <= 64
                    let allActiveMask: UInt64 = mCount == 64 ? ~UInt64(0) : ((UInt64(1) &<< mCount) &- 1)
                    var visitedMask: UInt64 = 0
                    if !useMask {
                        for idx in 0..<mCount { visitedFallback[idx] = false }
                    }

                    for seedIdx in 0..<mCount {
                        if useMask {
                            let sBit = UInt64(1) &<< seedIdx
                            if (visitedMask & sBit) != 0 { continue }
                            visitedMask |= sBit
                        } else {
                            if visitedFallback[seedIdx] { continue }
                            visitedFallback[seedIdx] = true
                        }

                        clusterLocal.removeAll(keepingCapacity: true)
                        clusterLocal.append(seedIdx)
                        var qHead = 0
                        while qHead < clusterLocal.count {
                            let uIdx = clusterLocal[qHead]
                            qHead += 1
                            let uCar = activeMain[uIdx]
                            let uS = activeS[uIdx]
                            var uYLoaded = (carEvalStamp[uCar] == evalStamp)
                            var uY = uYLoaded ? carEvalCache[uCar].y : 0.0

                            if useMask {
                                var rem = (~visitedMask) & allActiveMask
                                while rem != 0 {
                                    let vIdx = rem.trailingZeroBitCount
                                    rem &= rem &- 1
                                    let gap = abs(TrackFrame.wrappedDelta(activeS[vIdx] - uS, length: L))
                                    if gap >= 45.0 { continue }
                                    if !uYLoaded {
                                        carEvalCache[uCar] = evaluateCarPos(uCar, at: k)
                                        carEvalStamp[uCar] = evalStamp
                                        uY = carEvalCache[uCar].y
                                        uYLoaded = true
                                    }
                                    let vCar = activeMain[vIdx]
                                    if carEvalStamp[vCar] != evalStamp {
                                        carEvalCache[vCar] = evaluateCarPos(vCar, at: k)
                                        carEvalStamp[vCar] = evalStamp
                                    }
                                    if abs(uY - carEvalCache[vCar].y) >= 2.5 { continue }
                                    visitedMask |= (UInt64(1) &<< vIdx)
                                    clusterLocal.append(vIdx)
                                }
                            } else {
                                for vIdx in 0..<mCount where !visitedFallback[vIdx] {
                                    let gap = abs(TrackFrame.wrappedDelta(activeS[vIdx] - uS, length: L))
                                    if gap >= 45.0 { continue }
                                    if !uYLoaded {
                                        carEvalCache[uCar] = evaluateCarPos(uCar, at: k)
                                        carEvalStamp[uCar] = evalStamp
                                        uY = carEvalCache[uCar].y
                                        uYLoaded = true
                                    }
                                    let vCar = activeMain[vIdx]
                                    if carEvalStamp[vCar] != evalStamp {
                                        carEvalCache[vCar] = evaluateCarPos(vCar, at: k)
                                        carEvalStamp[vCar] = evalStamp
                                    }
                                    if abs(uY - carEvalCache[vCar].y) >= 2.5 { continue }
                                    visitedFallback[vIdx] = true
                                    clusterLocal.append(vIdx)
                                }
                            }
                        }
                        guard clusterLocal.count >= 2 else { continue }

                        // Precompute sort keys once per cluster member and sort strictly front-to-back.
                        let refCar = activeMain[clusterLocal[0]]
                        let refS = sPtr[row &+ refCar]
                        let refBaseS = sBasePtr[row &+ refCar]
                        clusterKeys.removeAll(keepingCapacity: true)
                        for localIdx in clusterLocal {
                            let c = activeMain[localIdx]
                            let cCell = row &+ c
                            clusterKeys.append(ClusterSortKey(
                                car: c,
                                isRetired: (flagsPtr[cCell] & 0x07) == retiredRaw,
                                relS: TrackFrame.wrappedDelta(sPtr[cCell] - refS, length: L),
                                relBaseS: TrackFrame.wrappedDelta(sBasePtr[cCell] - refBaseS, length: L),
                                grid: gridPositions[c] ?? Int.max
                            ))
                        }
                        clusterKeys.sort { lhs, rhs in
                            if lhs.isRetired != rhs.isRetired { return !lhs.isRetired }
                            let ds = lhs.relS - rhs.relS
                            if abs(ds) > 1e-4 { return ds > 0 }
                            let dsBase = lhs.relBaseS - rhs.relBaseS
                            if abs(dsBase) > 1e-4 { return dsBase > 0 }
                            if lhs.grid != rhs.grid { return lhs.grid < rhs.grid }
                            return lhs.car < rhs.car
                        }
                        cluster.removeAll(keepingCapacity: true)
                        for key in clusterKeys {
                            cluster.append(key.car)
                        }

                        // Resolve each car strictly against all already-placed cars ahead of it (`cluster[0..<idx]`).
                        for idx in 1..<cluster.count {
                            let car = cluster[idx]
                            let carCell = row &+ car

                            for prevIdx in 0..<idx {
                                let ahead = cluster[prevIdx]
                                let aheadCell = row &+ ahead
                                guard abs(carEvalCache[ahead].y - carEvalCache[car].y) < 2.5 else { continue }
                                guard simd_distance_squared(carEvalCache[ahead].xz, carEvalCache[car].xz) < broadRSq else { continue }
                                if !carEvalCache[ahead].hasFwd {
                                    ensureCarFwd(ahead, at: k, eval: &carEvalCache[ahead])
                                }
                                if !carEvalCache[car].hasFwd {
                                    ensureCarFwd(car, at: k, eval: &carEvalCache[car])
                                }
                                let eAhead = carEvalCache[ahead]
                                let eCar = carEvalCache[car]
                                let ext = effectiveHalfExtents(curvature: eAhead.curvature)
                                guard let pen = OBB2D.penetration(
                                    centerA: eAhead.xz, forwardA: eAhead.fwd,
                                    centerB: eCar.xz, forwardB: eCar.fwd,
                                    roadForward: eAhead.roadTan, roadRight: eAhead.roadRight,
                                    halfLength: ext.hl, halfWidth: ext.hw
                                ) else { continue }

                                spatialConflicts += 1

                                // Case 1: Retired shoulder car -> push further off-circuit.
                                if (flagsPtr[carCell] & 0x07) == retiredRaw {
                                    let dir: Double = dPtr[carCell] >= dPtr[aheadCell] ? 1.0 : -1.0
                                    dPtr[carCell] += dir * (pen.lat + 0.45)
                                    carEvalCache[car] = evaluateCarPos(car, at: k)
                                    markMutatedStep1(tick: k, currentK: k)
                                    continue
                                }

                                let bAhead = frameRef.safeBounds(at: sPtr[aheadCell], edgeMargin: options.edgeMargin)
                                let bCar = frameRef.safeBounds(at: sPtr[carCell], edgeMargin: options.edgeMargin)
                                let sharedLo = max(bAhead.min, bCar.min)
                                let sharedHi = min(bAhead.max, bCar.max)
                                let sharedWidth = sharedHi - sharedLo
                                let passSide = activePassSide(ahead, car, at: k)
                                let mAhead = flagsPtr[aheadCell] & 0x07
                                let mCar = flagsPtr[carCell] & 0x07
                                let passingStopped = (mAhead == stationaryRaw && mCar == racingRaw)
                                    || (mAhead == racingRaw && mCar == stationaryRaw)
                                let isSharpHairpin = abs(eCar.curvature) > 0.025 && speedPtr[carCell] < 13.0
                                let packWide = !isSharpHairpin && pen.lon > 1.8 && sharedWidth >= options.solverWidth + 0.35
                                let canTryLateral = (passSide != nil || passingStopped || packWide)
                                    && (sharedWidth >= options.solverWidth + 0.08)

                                // Case 2: Lateral-first Local Conflict-Based Search (CBS) inside asymmetric track
                                // boundaries `[b.min, b.max]`. Evaluates both discrete homotopy branches (`+1`/`-1`)
                                // and solo vs reciprocal 65%/35% split, ALWAYS enforcing bounded lateral velocity
                                // (`lateralSmooth`) without mutating future ticks so convergence is strictly monotone
                                // and cars never snap sideways.
                                if canTryLateral {
                                    let prefDir: Int
                                    if let ps = passSide {
                                        prefDir = ps
                                    } else if abs(dPtr[carCell] - dPtr[aheadCell]) > 0.12 {
                                        prefDir = dPtr[carCell] >= dPtr[aheadCell] ? 1 : -1
                                    } else {
                                        let rMid = frameRef.racingLineOffset(at: sPtr[carCell])
                                        prefDir = (bCar.max - rMid) >= (rMid - bCar.min) ? 1 : -1
                                    }
                                    let origDCar = dPtr[carCell]
                                    let origDAhead = dPtr[aheadCell]
                                    let rCar = frameRef.racingLineOffset(at: sPtr[carCell])
                                    let rAhead = frameRef.racingLineOffset(at: sPtr[aheadCell])
                                    let needed = pen.lat + 0.16
                                    let aheadCanMove = mAhead == racingRaw && mCar == racingRaw
                                    let carExt = effectiveHalfExtents(curvature: eCar.curvature)
                                    let carExtBroadSq = 8.0 * (carExt.hl * carExt.hl + carExt.hw * carExt.hw)
                                    let aheadExtBroadSq = 8.0 * (ext.hl * ext.hl + ext.hw * ext.hw)

                                    @inline(__always)
                                    func lateralSmooth(_ idxCar: Int, candidateD: Double) -> Bool {
                                        guard k > 0 else { return true }
                                        let cCur = row &+ idxCar
                                        let cPrev = (k - 1) &* n &+ idxCar
                                        guard (flagsPtr[cCur] & 0x07) == racingRaw && (flagsPtr[cPrev] & 0x07) == racingRaw else { return true }
                                        return abs(candidateD - dPtr[cPrev]) <= maxLatStep
                                    }

                                    var bestBranch: CBSBranch?
                                    let branchCount = (passSide != nil && !passingStopped) ? 1 : 2

                                    for bDirIdx in 0..<branchCount {
                                        let dirInt = bDirIdx == 0 ? prefDir : -prefDir
                                        let dir = Double(dirInt)
                                        let lockBonus = (passSide == dirInt) ? -8.0 : 0.0

                                        // Sub-branch A: move only `car` (keeps `ahead` anchored on its line).
                                        let soloDCar = min(bCar.max, max(bCar.min, origDCar + dir * needed))
                                        if lateralSmooth(car, candidateD: soloDCar) {
                                            dPtr[carCell] = soloDCar
                                            dPtr[aheadCell] = origDAhead
                                            var eTrialCar = evaluateCarPos(car, at: k)
                                            ensureCarFwd(car, at: k, eval: &eTrialCar)
                                            var hitAny = false
                                            for oIdx in 0..<idx {
                                                let other = cluster[oIdx]
                                                guard abs(eTrialCar.y - carEvalCache[other].y) < 2.5 else { continue }
                                                guard simd_distance_squared(eTrialCar.xz, carEvalCache[other].xz) < carExtBroadSq else { continue }
                                                if !carEvalCache[other].hasFwd {
                                                    ensureCarFwd(other, at: k, eval: &carEvalCache[other])
                                                }
                                                if OBB2D.overlaps(
                                                    centerA: eTrialCar.xz, forwardA: eTrialCar.fwd,
                                                    centerB: carEvalCache[other].xz, forwardB: carEvalCache[other].fwd,
                                                    halfLength: carExt.hl, halfWidth: carExt.hw
                                                ) {
                                                    hitAny = true
                                                    break
                                                }
                                            }
                                            if !hitAny {
                                                let c = (soloDCar - rCar) * (soloDCar - rCar) + lockBonus
                                                if bestBranch == nil || c < bestBranch!.cost {
                                                    bestBranch = CBSBranch(
                                                        dCar: soloDCar, dAhead: origDAhead,
                                                        movedAhead: false, cost: c,
                                                        eCar: eTrialCar, eAhead: eAhead
                                                    )
                                                }
                                            }
                                        }

                                        // Sub-branch B: reciprocal 65%/35% split between `car` and `ahead`.
                                        if aheadCanMove {
                                            var newDCar = origDCar + dir * needed * 0.65
                                            var newDAhead = origDAhead - dir * needed * 0.35
                                            if newDCar < bCar.min {
                                                newDAhead = min(bAhead.max, newDAhead + (bCar.min - newDCar))
                                                newDCar = bCar.min
                                            } else if newDCar > bCar.max {
                                                newDAhead = max(bAhead.min, newDAhead - (newDCar - bCar.max))
                                                newDCar = bCar.max
                                            }
                                            if newDAhead < bAhead.min {
                                                newDCar = min(bCar.max, newDCar + (bAhead.min - newDAhead))
                                                newDAhead = bAhead.min
                                            } else if newDAhead > bAhead.max {
                                                newDCar = max(bCar.min, newDCar - (newDAhead - bAhead.max))
                                                newDAhead = bAhead.max
                                            }
                                            if lateralSmooth(car, candidateD: newDCar) && lateralSmooth(ahead, candidateD: newDAhead) {
                                                dPtr[carCell] = newDCar
                                                dPtr[aheadCell] = newDAhead
                                                var eTrialAhead = evaluateCarPos(ahead, at: k)
                                                ensureCarFwd(ahead, at: k, eval: &eTrialAhead)
                                                var aheadClear = true
                                                if prevIdx > 0 {
                                                    for oIdx in 0..<prevIdx {
                                                        let other = cluster[oIdx]
                                                        guard abs(eTrialAhead.y - carEvalCache[other].y) < 2.5 else { continue }
                                                        guard simd_distance_squared(eTrialAhead.xz, carEvalCache[other].xz) < aheadExtBroadSq else { continue }
                                                        if !carEvalCache[other].hasFwd {
                                                            ensureCarFwd(other, at: k, eval: &carEvalCache[other])
                                                        }
                                                        if OBB2D.overlaps(
                                                            centerA: eTrialAhead.xz, forwardA: eTrialAhead.fwd,
                                                            centerB: carEvalCache[other].xz, forwardB: carEvalCache[other].fwd,
                                                            halfLength: ext.hl, halfWidth: ext.hw
                                                        ) {
                                                            aheadClear = false
                                                            break
                                                        }
                                                    }
                                                }
                                                if aheadClear {
                                                    var eTrialCar = evaluateCarPos(car, at: k)
                                                    ensureCarFwd(car, at: k, eval: &eTrialCar)
                                                    var carClear = true
                                                    for oIdx in 0..<idx {
                                                        let oEval: CarEval
                                                        if oIdx == prevIdx {
                                                            oEval = eTrialAhead
                                                        } else {
                                                            let other = cluster[oIdx]
                                                            guard abs(eTrialCar.y - carEvalCache[other].y) < 2.5 else { continue }
                                                            guard simd_distance_squared(eTrialCar.xz, carEvalCache[other].xz) < carExtBroadSq else { continue }
                                                            if !carEvalCache[other].hasFwd {
                                                                ensureCarFwd(other, at: k, eval: &carEvalCache[other])
                                                            }
                                                            oEval = carEvalCache[other]
                                                        }
                                                        guard abs(eTrialCar.y - oEval.y) < 2.5 else { continue }
                                                        if OBB2D.overlaps(
                                                            centerA: eTrialCar.xz, forwardA: eTrialCar.fwd,
                                                            centerB: oEval.xz, forwardB: oEval.fwd,
                                                            halfLength: carExt.hl, halfWidth: carExt.hw
                                                        ) {
                                                            carClear = false
                                                            break
                                                        }
                                                    }
                                                    if carClear {
                                                        let c = (newDCar - rCar) * (newDCar - rCar)
                                                            + 1.35 * (newDAhead - rAhead) * (newDAhead - rAhead)
                                                            + 0.4 + lockBonus
                                                        if bestBranch == nil || c < bestBranch!.cost {
                                                            bestBranch = CBSBranch(
                                                                dCar: newDCar, dAhead: newDAhead,
                                                                movedAhead: true, cost: c,
                                                                eCar: eTrialCar, eAhead: eTrialAhead
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    if let chosen = bestBranch {
                                        dPtr[carCell] = chosen.dCar
                                        dPtr[aheadCell] = chosen.dAhead
                                        flagsPtr[carCell] |= 0x08
                                        carEvalCache[car] = chosen.eCar
                                        if chosen.movedAhead {
                                            flagsPtr[aheadCell] |= 0x08
                                            carEvalCache[ahead] = chosen.eAhead
                                        }
                                        markMutatedStep1(tick: k, currentK: k)
                                        continue
                                    }

                                    // Lateral space exhausted -> revert and resolve strictly longitudinally.
                                    dPtr[carCell] = origDCar
                                    dPtr[aheadCell] = origDAhead
                                }

                                // Case 3: Strictly monotone backward longitudinal push along track `s` until clear
                                // of ALL already-placed cars ahead in the cluster.
                                var innerIter = 0
                                var curEval = carEvalCache[car]
                                var pushedAny = false
                                while innerIter < 20 {
                                    innerIter += 1
                                    if innerIter > 1 {
                                        curEval = evaluateCarPos(car, at: k)
                                        ensureCarFwd(car, at: k, eval: &curEval)
                                    }
                                    var maxStep = 0.0
                                    for checkIdx in 0..<idx {
                                        let blocker = cluster[checkIdx]
                                        guard abs(curEval.y - carEvalCache[blocker].y) < 2.5 else { continue }
                                        let bExt = effectiveHalfExtents(curvature: carEvalCache[blocker].curvature)
                                        let bBroadSq = 8.0 * (bExt.hl * bExt.hl + bExt.hw * bExt.hw)
                                        guard simd_distance_squared(carEvalCache[blocker].xz, curEval.xz) < bBroadSq else { continue }
                                        if !carEvalCache[blocker].hasFwd {
                                            ensureCarFwd(blocker, at: k, eval: &carEvalCache[blocker])
                                        }
                                        let bEval = carEvalCache[blocker]
                                        guard let bPen = OBB2D.penetration(
                                            centerA: bEval.xz, forwardA: bEval.fwd,
                                            centerB: curEval.xz, forwardB: curEval.fwd,
                                            roadForward: bEval.roadTan, roadRight: bEval.roadRight,
                                            halfLength: bExt.hl, halfWidth: bExt.hw
                                        ) else { continue }
                                        let curv = curEval.curvature
                                        let radiusScale = max(0.38, 1.0 - curv * dPtr[carCell])
                                        let stepBack = max(0.35, (bPen.lon + 0.22) / radiusScale)
                                        if stepBack > maxStep { maxStep = stepBack }
                                    }
                                    if maxStep <= 0 {
                                        carEvalCache[car] = curEval
                                        break
                                    }
                                    sPtr[carCell] -= maxStep
                                    refreshLateral(car, at: k)
                                    pushedAny = true
                                    totalLonAdjustments += 1
                                    maxLonShift = max(maxLonShift, abs(sPtr[carCell] - sBasePtr[carCell]))
                                    if innerIter == 20 {
                                        carEvalCache[car] = evaluateCarPos(car, at: k)
                                    }
                                }
                                if pushedAny && k < minShiftedTick[car] {
                                    minShiftedTick[car] = k
                                }
                                markMutatedStep1(tick: k, currentK: k)
                                break
                            }
                        }
                    }
                }

                // Immediately propagate backward monotonicity & smooth braking lead-in to tick `k - 1`
                // BEFORE tick `k - 1` is resolved (exact topological order!).
                if k > 0 {
                    for i in activeMain {
                        if propagateBackwardToPrevTick(i, from: k) {
                            waveChanges += 1
                            if k - 1 < minShiftedTick[i] {
                                minShiftedTick[i] = k - 1
                            }
                            markMutatedStep1(tick: k - 1, currentK: k)
                        }
                    }
                }
            }

            // Pass 0 Step 2 parallel pre-filter (read-only across 96 chunks on P-cores, AFTER Step 1):
            // seeds `currStep2` with exact sub-tick conflicting ticks.
            if pass == 0 && step2Span > 0 {
                currStep2.clearAll()
                let step2Flags = UnsafeMutablePointer<UInt8>.allocate(capacity: max(1, nTicks))
                defer { step2Flags.deallocate() }
                let step2ChunkAny: [Bool] = ParallelExec.parallelMap(step2Chunks) { c in
                    let kStart = 1 + c * step2Span / step2Chunks
                    let kEnd = 1 + (c + 1) * step2Span / step2Chunks
                    var anyHit = false
                    var cActiveBoth: [Int] = []
                    cActiveBoth.reserveCapacity(n)
                    var cSubCache = [SubTickPos](repeating: SubTickPos(), count: n * 3)
                    var cSubStamp = [Int](repeating: 0, count: n * 3)
                    var cStamp = 0

                    for k in kStart..<kEnd {
                        let row = k &* n
                        let prevRow = (k - 1) &* n
                        cActiveBoth.removeAll(keepingCapacity: true)
                        for i in 0..<n {
                            let m0 = flagsPtr[prevRow &+ i] & 0x07
                            let m1 = flagsPtr[row &+ i] & 0x07
                            if (m0 == racingRaw || m0 == stationaryRaw) && (m1 == racingRaw || m1 == stationaryRaw) {
                                cActiveBoth.append(i)
                            }
                        }
                        var hit = false
                        let aCount = cActiveBoth.count
                        if aCount >= 2 {
                            cStamp += 1
                            subPairSearch: for aIdx in 0..<aCount {
                                let i = cActiveBoth[aIdx]
                                for bIdx in (aIdx + 1)..<aCount {
                                    let j = cActiveBoth[bIdx]
                                    let g0 = TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L)
                                    let g1 = TrackFrame.wrappedDelta(sPtr[row &+ j] - sPtr[row &+ i], length: L)
                                    let crossing = g0 * g1 <= 0 && abs(g1 - g0) < 45.0 && abs(g1 - g0) > 1e-4
                                    if min(abs(g0), abs(g1)) > 25.0 && !crossing { continue }

                                    let probeCount = crossing ? 4 : 3
                                    let crossF = crossing ? min(0.95, max(0.05, abs(g0) / (abs(g0) + abs(g1)))) : 0.0
                                    for fracIdx in 0..<probeCount {
                                        let frac: Double
                                        switch fracIdx {
                                        case 0: frac = 0.25
                                        case 1: frac = 0.50
                                        case 2: frac = 0.75
                                        default: frac = crossF
                                        }
                                        var pI: SubTickPos
                                        var pJ: SubTickPos
                                        if fracIdx < 3 {
                                            let slotI = i * 3 + fracIdx
                                            if cSubStamp[slotI] != cStamp {
                                                cSubCache[slotI] = self.evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                                cSubStamp[slotI] = cStamp
                                            }
                                            let slotJ = j * 3 + fracIdx
                                            if cSubStamp[slotJ] != cStamp {
                                                cSubCache[slotJ] = self.evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                                cSubStamp[slotJ] = cStamp
                                            }
                                            pI = cSubCache[slotI]
                                            pJ = cSubCache[slotJ]
                                        } else {
                                            pI = self.evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                            pJ = self.evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                        }
                                        guard abs(pI.y - pJ.y) < 2.5 else { continue }
                                        guard simd_distance_squared(pI.xz, pJ.xz) < subBroadRSq else { continue }
                                        if !pI.hasFwd {
                                            self.evaluateCarSubTickFwd(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pI)
                                            if fracIdx < 3 { cSubCache[i * 3 + fracIdx] = pI }
                                        }
                                        if !pJ.hasFwd {
                                            self.evaluateCarSubTickFwd(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pJ)
                                            if fracIdx < 3 { cSubCache[j * 3 + fracIdx] = pJ }
                                        }
                                        let subExt = effectiveHalfExtents(curvature: pI.curvature)
                                        if OBB2D.overlaps(
                                            centerA: pI.xz, forwardA: pI.fwd,
                                            centerB: pJ.xz, forwardB: pJ.fwd,
                                            halfLength: subExt.hl, halfWidth: subExt.hw
                                        ) {
                                            hit = true
                                            break subPairSearch
                                        }
                                    }
                                }
                            }
                        }
                        step2Flags[k] = hit ? 1 : 0
                        if hit { anyHit = true }
                    }
                    return anyHit
                }
                if step2ChunkAny.contains(true) {
                    for k in 1..<nTicks where step2Flags[k] != 0 {
                        currStep2.set(k)
                    }
                }
            }

            // Step 2: Swept sub-tick (`0.25, 0.50, 0.75` + exact crossing fraction) 2D SAT check in reverse time
            // over active bitset frontier.
            var midTickConflicts = 0
            var wordIdx2 = currStep2.words.count - 1
            while wordIdx2 >= 0 {
                let w = currStep2.words[wordIdx2]
                if w == 0 {
                    wordIdx2 -= 1
                    continue
                }
                let bit = 63 - w.leadingZeroBitCount
                currStep2.words[wordIdx2] = w & ~(UInt64(1) &<< bit)
                let k = (wordIdx2 << 6) | bit
                if k == 0 { continue }

                let row = k &* n
                let prevRow = (k - 1) &* n
                activeBoth.removeAll(keepingCapacity: true)
                for i in 0..<n {
                    let m0 = flagsPtr[prevRow &+ i] & 0x07
                    let m1 = flagsPtr[row &+ i] & 0x07
                    if (m0 == racingRaw || m0 == stationaryRaw) && (m1 == racingRaw || m1 == stationaryRaw) {
                        activeBoth.append(i)
                    }
                }
                let bothCount = activeBoth.count
                guard bothCount >= 2 else { continue }

                subStamp += 1
                for aIdx in 0..<bothCount {
                    let i = activeBoth[aIdx]
                    for bIdx in (aIdx + 1)..<bothCount {
                        let j = activeBoth[bIdx]
                        let g0 = TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L)
                        let g1 = TrackFrame.wrappedDelta(sPtr[row &+ j] - sPtr[row &+ i], length: L)
                        let crossing = g0 * g1 <= 0 && abs(g1 - g0) < 45.0 && abs(g1 - g0) > 1e-4
                        if min(abs(g0), abs(g1)) > 25.0 && !crossing { continue }

                        let probeCount = crossing ? 4 : 3
                        let crossF = crossing ? min(0.95, max(0.05, abs(g0) / (abs(g0) + abs(g1)))) : 0.0

                        for fracIdx in 0..<probeCount {
                            let frac: Double
                            switch fracIdx {
                            case 0: frac = 0.25
                            case 1: frac = 0.50
                            case 2: frac = 0.75
                            default: frac = crossF
                            }

                            var pI: SubTickPos
                            var pJ: SubTickPos
                            if fracIdx < 3 {
                                let slotI = i * 3 + fracIdx
                                if subCacheStamp[slotI] != subStamp {
                                    subCache[slotI] = evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                    subCacheStamp[slotI] = subStamp
                                }
                                let slotJ = j * 3 + fracIdx
                                if subCacheStamp[slotJ] != subStamp {
                                    subCache[slotJ] = evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                    subCacheStamp[slotJ] = subStamp
                                }
                                pI = subCache[slotI]
                                pJ = subCache[slotJ]
                            } else {
                                pI = evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                pJ = evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                            }

                            guard abs(pI.y - pJ.y) < 2.5 else { continue }
                            guard simd_distance_squared(pI.xz, pJ.xz) < subBroadRSq else { continue }

                            if !pI.hasFwd {
                                evaluateCarSubTickFwd(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pI)
                                if fracIdx < 3 { subCache[i * 3 + fracIdx] = pI }
                            }
                            if !pJ.hasFwd {
                                evaluateCarSubTickFwd(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pJ)
                                if fracIdx < 3 { subCache[j * 3 + fracIdx] = pJ }
                            }

                            let subExt = effectiveHalfExtents(curvature: pI.curvature)
                            guard let pen = OBB2D.penetration(
                                centerA: pI.xz, forwardA: pI.fwd,
                                centerB: pJ.xz, forwardB: pJ.fwd,
                                roadForward: pI.roadTan, roadRight: pI.roadRight,
                                halfLength: subExt.hl, halfWidth: subExt.hw
                            ) else { continue }

                            midTickConflicts += 1
                            let sI = pI.s, dI = pI.d
                            let sJ = pJ.s, dJ = pJ.d
                            let bI = frameRef.safeBounds(at: sI, edgeMargin: options.edgeMargin)
                            let bJ = frameRef.safeBounds(at: sJ, edgeMargin: options.edgeMargin)
                            let sharedMidW = min(bI.max, bJ.max) - max(bI.min, bJ.min)
                            let passSide = activePassSide(i, j, at: k)
                            let subHairpin = abs(pI.curvature) > 0.025 && speedPtr[row &+ i] < 13.0
                            if !subHairpin && (passSide != nil || crossing) && (sharedMidW >= options.solverWidth + 0.10) {
                                // Smooth dynamic passing corridor (ramp over ±5 ticks so heading never spikes!).
                                let dirInt: Int
                                if let ps = passSide {
                                    dirInt = ps
                                } else if abs(dJ - dI) > 0.15 {
                                    dirInt = dJ >= dI ? 1 : -1
                                } else {
                                    let rMid = frameRef.racingLineOffset(at: sI)
                                    dirInt = (bI.max - rMid) >= (rMid - bI.min) ? 1 : -1
                                }
                                let dir = Double(dirInt)
                                let need = pen.lat + 0.22
                                let ramp = 5
                                let wStart = max(0, k - 1 - ramp)
                                let wEnd = min(nTicks - 1, k + ramp)
                                if passSide == nil {
                                    let lo = min(i, j), hi = max(i, j)
                                    let sHigh = i < j ? dirInt : -dirInt
                                    passingPairTicks[lo * n + hi].append((wStart, wEnd, sHigh))
                                }
                                for tick in wStart...wEnd {
                                    let tRow = tick &* n
                                    let tI = tRow &+ i
                                    let tJ = tRow &+ j
                                    guard (flagsPtr[tI] & 0x07) == racingRaw && (flagsPtr[tJ] & 0x07) == racingRaw else { continue }
                                    let w: Double
                                    if tick == k - 1 || tick == k {
                                        w = 1.0
                                    } else if tick < k - 1 {
                                        w = Self.smoothstep(Double(tick - wStart) / Double(max(1, (k - 1) - wStart)))
                                    } else {
                                        w = Self.smoothstep(Double(wEnd - tick) / Double(max(1, wEnd - k)))
                                    }
                                    let biT = frameRef.safeBounds(at: sPtr[tI], edgeMargin: options.edgeMargin)
                                    let bjT = frameRef.safeBounds(at: sPtr[tJ], edgeMargin: options.edgeMargin)
                                    let deltaShift = need * w
                                    var di = dPtr[tI] - dir * deltaShift * 0.5
                                    var dj = dPtr[tJ] + dir * deltaShift * 0.5
                                    if di < biT.min { dj = min(bjT.max, dj + (biT.min - di)); di = biT.min }
                                    else if di > biT.max { dj = max(bjT.min, dj - (di - biT.max)); di = biT.max }
                                    if dj < bjT.min { di = min(biT.max, di + (bjT.min - dj)); dj = bjT.min }
                                    else if dj > bjT.max { di = max(biT.min, di - (dj - bjT.max)); dj = bjT.max }
                                    dPtr[tI] = di
                                    dPtr[tJ] = dj
                                    flagsPtr[tI] |= 0x08
                                    flagsPtr[tJ] |= 0x08
                                }
                                subCacheStamp[i * 3] = 0; subCacheStamp[i * 3 + 1] = 0; subCacheStamp[i * 3 + 2] = 0
                                subCacheStamp[j * 3] = 0; subCacheStamp[j * 3 + 1] = 0; subCacheStamp[j * 3 + 2] = 0
                                markMutatedRangeStep2(lo: wStart, hi: wEnd, currentK: k)
                            } else if crossing {
                                // Road truly cannot fit 2 cars side-by-side: keep whoever was behind at k-1 behind at k.
                                let front = g0 >= 0 ? j : i
                                let back = front == i ? j : i
                                let frontCell = row &+ front
                                let backCell = row &+ back
                                let curv = frameRef.curvature(at: sPtr[frontCell])
                                let radiusScale = max(0.38, 1.0 - curv * dPtr[frontCell])
                                let targetGap = (options.solverLength + 0.35) / radiusScale
                                let curGap = TrackFrame.wrappedDelta(sPtr[frontCell] - sPtr[backCell], length: L)
                                if curGap < targetGap {
                                    sPtr[backCell] -= (targetGap - curGap)
                                    refreshLateral(back, at: k)
                                    if k < minShiftedTick[back] { minShiftedTick[back] = k }
                                    if propagateBackwardToPrevTick(back, from: k) {
                                        if k - 1 < minShiftedTick[back] { minShiftedTick[back] = k - 1 }
                                        markMutatedStep2(tick: k - 1, currentK: k)
                                    }
                                    subCacheStamp[back * 3] = 0; subCacheStamp[back * 3 + 1] = 0; subCacheStamp[back * 3 + 2] = 0
                                    markMutatedStep2(tick: k, currentK: k)
                                    totalLonAdjustments += 1
                                    maxLonShift = max(maxLonShift, abs(sPtr[backCell] - sBasePtr[backCell]))
                                } else {
                                    nextStep2.set(k)
                                }
                            } else {
                                // Non-crossing swept overlap (e.g. tight hairpin chord compression or PCHIP bulge):
                                // pull trailing car cleanly backward until sub-tick clears.
                                let back = (abs(g0) > 1e-4 ? (g0 > 0 ? i : j) : (g1 >= 0 ? i : j))
                                let backCell = row &+ back
                                let curv = frameRef.curvature(at: sPtr[backCell])
                                let radiusScale = max(0.38, 1.0 - curv * dPtr[backCell])
                                let push = max(0.50, (pen.lon + 0.28) / radiusScale)
                                sPtr[backCell] -= push
                                refreshLateral(back, at: k)
                                if k < minShiftedTick[back] { minShiftedTick[back] = k }
                                if propagateBackwardToPrevTick(back, from: k) {
                                    if k - 1 < minShiftedTick[back] { minShiftedTick[back] = k - 1 }
                                    markMutatedStep2(tick: k - 1, currentK: k)
                                }
                                subCacheStamp[back * 3] = 0; subCacheStamp[back * 3 + 1] = 0; subCacheStamp[back * 3 + 2] = 0
                                markMutatedStep2(tick: k, currentK: k)
                                totalLonAdjustments += 1
                                maxLonShift = max(maxLonShift, abs(sPtr[backCell] - sBasePtr[backCell]))
                            }
                            break
                        }
                    }
                }
            }

            // Step 3: Smooth forward acceleration recovery (ONLY pulls too-fast catchup down, NEVER reverses!).
            if pass < maxOuterPasses - 2 && (spatialConflicts > 0 || midTickConflicts > 0 || waveChanges > 0) {
                waveChanges += applySmoothForwardRecovery(
                    options: options,
                    minShiftedTick: minShiftedTick,
                    nextStep1: &nextStep1,
                    nextStep2: &nextStep2
                )
            }

            if spatialConflicts == 0 && midTickConflicts == 0 && waveChanges == 0 {
                break
            }
            swap(&currStep1, &nextStep1)
            swap(&currStep2, &nextStep2)
        }

        // 5D. Final reverse-time mixed-road 2D SAT verification (pit-lane merges with main track + final guarantee).
        var dummyDrivers = Set<Int>()
        var dummyTicks = Set<Int>()
        enforceFinalZeroOverlapGuarantee(options: options, dirtyDrivers: &dummyDrivers, dirtyTicks: &dummyTicks, maxPasses: 32)

        return (totalLonAdjustments, maxLonShift)
    }

    /// Forward smooth recovery pass: limits catch-up rate out of a negative longitudinal shift so
    /// trailing cars accelerate smoothly back toward `sBase` instead of snapping forward.
    private func applySmoothForwardRecovery(
        options: RaceTrajectoryOptimizer.Options,
        minShiftedTick: [Int],
        nextStep1: inout TickBitset,
        nextStep2: inout TickBitset
    ) -> Int {
        let maxRecoveryShiftStep = 4.2 * dt
        let n = count
        let nTicks = tickCount
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let sBasePtr = sBaseBuf
        let dPtr = dBuf
        let frameRef = frame
        let racingRaw = CarMode.racing.rawValue

        var shiftedDrivers: [Int] = []
        shiftedDrivers.reserveCapacity(n)
        for i in 0..<n where minShiftedTick[i] + 1 < nTicks {
            shiftedDrivers.append(i)
        }
        if shiftedDrivers.isEmpty { return 0 }

        let perDriverTicks: [[Int]] = ParallelExec.parallelMap(shiftedDrivers.count) { idx in
            let i = shiftedDrivers[idx]
            let startK = max(1, minShiftedTick[i] + 1)
            var mutated: [Int] = []
            for k in startK..<nTicks {
                let curIdx = k &* n &+ i
                let prevIdx = (k - 1) &* n &+ i
                let curFl = flagsPtr[curIdx]
                guard (curFl & 0x07) == racingRaw && (flagsPtr[prevIdx] & 0x07) == racingRaw else { continue }
                let shiftPrev = sPtr[prevIdx] - sBasePtr[prevIdx]
                guard shiftPrev < -0.02 else { continue }
                let recoveryCap = sBasePtr[curIdx] + shiftPrev + maxRecoveryShiftStep
                if sPtr[curIdx] > recoveryCap + 1e-4 {
                    let clamped = max(sPtr[prevIdx] + 0.02, recoveryCap)
                    if clamped < sPtr[curIdx] - 1e-4 {
                        sPtr[curIdx] = clamped
                        if (curFl & 0x08) == 0 {
                            dPtr[curIdx] = frameRef.clampedRacingLineOffset(at: clamped, edgeMargin: options.edgeMargin)
                        } else {
                            dPtr[curIdx] = frameRef.clampLateral(dPtr[curIdx], at: clamped, edgeMargin: options.edgeMargin)
                        }
                        mutated.append(k)
                    }
                }
            }
            return mutated
        }

        var changes = 0
        for list in perDriverTicks {
            changes += list.count
            for k in list {
                let lo = max(0, k - 2)
                let hi = min(nTicks - 1, k + 2)
                for u in lo...hi {
                    nextStep1.set(u)
                    nextStep2.set(u)
                }
            }
        }
        return changes
    }

    /// Cleanly spaces overlapping standing-start grid cars in realistic 2-wide staggered slots
    /// and blends any initial longitudinal shift gently after lights out so trailing grid cars
    /// never catapult into cars ahead.
    func resolveStationaryGridOverlaps(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let sPtr = sBuf
        let sBasePtr = sBaseBuf
        let dPtr = dBuf
        let dRawPtr = dRawBuf

        // Include every car whose first active tick is `.stationary` within the opening 6 s
        // (covers delayed-first-fix starting grid cars like Suzuka/Monza/Monaco `t = 0.50 s`!).
        let openLimit = min(nTicks - 1, Int((6.0 / dt).rounded()))
        var gridCars: [(car: Int, startTick: Int)] = []
        for i in 0..<n {
            for k in 0...openLimit where getMode(i, k) != .inactive {
                if getMode(i, k) == .stationary {
                    gridCars.append((i, k))
                }
                break
            }
        }
        guard gridCars.count >= 2 else { return }

        var hasGridOverlap = false
        outer: for a in 0..<gridCars.count {
            for b in (a + 1)..<gridCars.count {
                let kCheck = max(gridCars[a].startTick, gridCars[b].startTick)
                let eA = evaluateCar(gridCars[a].car, at: gridCars[a].startTick)
                let eB = evaluateCar(gridCars[b].car, at: gridCars[b].startTick)
                if abs(eA.y - eB.y) < 2.5 && OBB2D.overlaps(
                    centerA: eA.xz, forwardA: eA.fwd,
                    centerB: eB.xz, forwardB: eB.fwd,
                    halfLength: solverHL, halfWidth: solverHW
                ) {
                    _ = kCheck
                    hasGridOverlap = true
                    break outer
                }
            }
        }
        guard hasGridOverlap else { return }

        let sortedEntries = gridCars.sorted { lhs, rhs in
            let gl = gridPositions[lhs.car] ?? Int.max
            let gr = gridPositions[rhs.car] ?? Int.max
            if gl != gr { return gl < gr }
            let ds = TrackFrame.wrappedDelta(sPtr[lhs.startTick &* n &+ lhs.car] - sPtr[rhs.startTick &* n &+ rhs.car], length: L)
            return abs(ds) > 0.1 ? ds > 0 : lhs.car < rhs.car
        }
        let sorted = sortedEntries.map(\.car)
        let startTicks = Dictionary(uniqueKeysWithValues: sortedEntries.map { ($0.car, $0.startTick) })

        // Align every grid car's unwrapped `lapIndex` within `±L/2` of the pole sitter so a car
        // parked right on either side of the start/finish seam (`s ≈ 0` vs `s ≈ L`) never triggers
        // a spurious full-lap `±L` shift in `ds0`!
        let refPoleS = sPtr[startTicks[sorted[0]]! &* n &+ sorted[0]]
        for car in sorted {
            let stK = startTicks[car]!
            let curS = sPtr[stK &* n &+ car]
            let delta = TrackFrame.wrappedDelta(curS - refPoleS, length: L)
            let lapOffset = (refPoleS + delta) - curS
            if abs(lapOffset) > L * 0.5 {
                for tick in 0..<nTicks {
                    let cIdx = tick &* n &+ car
                    sBasePtr[cIdx] += lapOffset
                    sPtr[cIdx] += lapOffset
                }
            }
        }

        let poleS = sortedEntries.map { sPtr[$0.startTick &* n &+ $0.car] }.max() ?? sPtr[startTicks[sorted[0]]! &* n &+ sorted[0]]
        let poleLim = frame.safeLimit(at: poleS, edgeMargin: options.edgeMargin)
        let canTwoWide = 2.0 * poleLim >= options.solverWidth + 0.10
        let staggerLat = canTwoWide ? min(2.0, max(options.solverWidth * 0.55, poleLim * 0.55)) : 0.0
        let poleSide: Double = dRawPtr[startTicks[sorted[0]]! &* n &+ sorted[0]] <= 0 ? -1.0 : 1.0

        var placedS: [Double] = []
        var placedCol: [Int] = []
        placedS.reserveCapacity(sorted.count)
        placedCol.reserveCapacity(sorted.count)

        for (slotIdx, car) in sorted.enumerated() {
            let stK = startTicks[car]!
            let col = canTwoWide ? (slotIdx & 1) : 0
            var targetS = sPtr[stK &* n &+ car]
            if let prevS = placedS.last {
                // Real FIA F1 grid spacing: 8.0 m between consecutive grid slots (16.0 m per column)
                // so cars already have > solverLength longitudinal clearance even as they merge single-file!
                targetS = min(targetS, prevS - 8.0)
            }
            for pIdx in 0..<placedS.count where placedCol[pIdx] == col {
                targetS = min(targetS, placedS[pIdx] - 16.0)
            }

            let targetLim = frame.safeLimit(at: targetS, edgeMargin: options.edgeMargin)
            let targetD = canTwoWide
                ? (col == 0 ? poleSide : -poleSide) * min(staggerLat, targetLim)
                : 0.0

            // Verify exact 2D SAT clearance against all previously placed grid slots (e.g. curved starting grids).
            sPtr[stK &* n &+ car] = targetS
            dPtr[stK &* n &+ car] = targetD
            for _ in 0..<10 {
                let eCur = evaluateCar(car, at: stK)
                var hit = false
                for prevIdx in 0..<slotIdx {
                    let prevCar = sorted[prevIdx]
                    let ePrev = evaluateCar(prevCar, at: startTicks[prevCar]!)
                    if abs(eCur.y - ePrev.y) < 2.5 && OBB2D.overlaps(
                        centerA: eCur.xz, forwardA: eCur.fwd,
                        centerB: ePrev.xz, forwardB: ePrev.fwd,
                        halfLength: solverHL, halfWidth: solverHW
                    ) {
                        hit = true
                        break
                    }
                }
                if !hit { break }
                targetS -= 1.0
                sPtr[stK &* n &+ car] = targetS
            }

            placedS.append(targetS)
            placedCol.append(col)

            // Hold rock-steady on the grid slot while stationary.
            var k = stK
            while k < nTicks && getMode(car, k) == .stationary {
                let cIdx = k &* n &+ car
                sPtr[cIdx] = targetS
                sBasePtr[cIdx] = targetS
                dPtr[cIdx] = targetD
                k += 1
            }

            // Gently blend any grid shift after launch at <= 2.5 m/s so cars never catapult into traffic ahead.
            if k < nTicks && getMode(car, k) == .racing {
                let ds0 = targetS - sBasePtr[k &* n &+ car]
                if abs(ds0) > 1e-4 {
                    let blendSeconds = max(6.0, abs(ds0) / 2.5)
                    let blendTicks = max(1, Int((blendSeconds / dt).rounded()))
                    for offset in 0..<blendTicks where k + offset < nTicks && getMode(car, k + offset) == .racing {
                        let u = Double(offset) / Double(blendTicks)
                        let w = 1.0 - Self.smoothstep(u)
                        let cIdx = (k + offset) &* n &+ car
                        sBasePtr[cIdx] += ds0 * w
                        sPtr[cIdx] = sBasePtr[cIdx]
                    }
                }
            }
        }
    }

    private func resolveMidRaceStationaryOverlaps(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let stationaryRaw = CarMode.stationary.rawValue

        var stopped: [Int] = []
        stopped.reserveCapacity(n)
        for k in 0..<nTicks {
            let row = k &* n
            stopped.removeAll(keepingCapacity: true)
            for i in 0..<n where (flagsPtr[row &+ i] & 0x07) == stationaryRaw {
                stopped.append(i)
            }
            guard stopped.count >= 2 else { continue }

            stopped.sort { lhs, rhs in
                let ds = TrackFrame.wrappedDelta(sPtr[row &+ lhs] - sPtr[row &+ rhs], length: L)
                if abs(ds) > 1e-4 { return ds > 0 }
                return lhs < rhs
            }
            for idx in 1..<stopped.count {
                let car = stopped[idx]
                for _ in 0..<24 {
                    let eCar = evaluateCar(car, at: k)
                    var maxPush = 0.0
                    for prevIdx in 0..<idx {
                        let ahead = stopped[prevIdx]
                        let eAhead = evaluateCar(ahead, at: k)
                        guard abs(eCar.y - eAhead.y) < 2.5 else { continue }
                        if let pen = OBB2D.penetration(
                            centerA: eAhead.xz, forwardA: eAhead.fwd,
                            centerB: eCar.xz, forwardB: eCar.fwd,
                            roadForward: eAhead.roadTan, roadRight: eAhead.roadRight,
                            halfLength: solverHL, halfWidth: solverHW
                        ) {
                            maxPush = max(maxPush, pen.lon + 0.30)
                        }
                    }
                    guard maxPush > 0 else { break }
                    sPtr[row &+ car] -= maxPush
                }
            }
        }
    }

    private func resolvePitLaneCollisions(options: RaceTrajectoryOptimizer.Options) {
        guard frame.pitLength > 1.0 else { return }
        let n = count
        let nTicks = tickCount
        let minLatGap = options.solverWidth
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let maxPitLat = max(0.0, min(2.8, frame.pitHalfWidth - 0.98))
        let canPassBox = 2.0 * maxPitLat >= minLatGap + 0.15
        let targetSep = min(2.0 * maxPitLat, minLatGap + 0.55)
        let boxOffset = min(maxPitLat, targetSep * 0.65)
        let laneOffset = -min(maxPitLat, max(0.0, targetSep - boxOffset))
        let flagsPtr = flagsBuf
        let speedPtr = speedMPSBuf
        let pitArcPtr = pitArcBuf
        let pitLatPtr = pitLatBuf
        let pitRaw = CarMode.pitLane.rawValue

        // 1. Place any car stopped in its pit box (< 2.2 m/s) cleanly in its pit-box bay whenever
        //    a faster pit car approaches within 42 m, and smoothly guide passing cars into the fast
        //    lane well ahead of the pit box so there are zero mid-tick side jumps!
        if canPassBox {
            for stopped in 0..<n {
                var k = 0
                while k < nTicks {
                    let cK = k &* n &+ stopped
                    guard (flagsPtr[cK] & 0x07) == pitRaw && speedPtr[cK] < 2.2 else { k += 1; continue }
                    var endK = k
                    while endK < nTicks {
                        let cE = endK &* n &+ stopped
                        guard (flagsPtr[cE] & 0x07) == pitRaw && speedPtr[cE] < 2.2 else { break }
                        endK += 1
                    }
                    var anyPasser = false
                    for tick in k..<endK {
                        let row = tick &* n
                        let stoppedCell = row &+ stopped
                        let boxArc = pitArcPtr[stoppedCell]
                        let stoppedSpd = speedPtr[stoppedCell]
                        for other in 0..<n where other != stopped {
                            let otherCell = row &+ other
                            guard (flagsPtr[otherCell] & 0x07) == pitRaw && speedPtr[otherCell] >= stoppedSpd + 2.0 else { continue }
                            let dist = abs(pitArcPtr[otherCell] - boxArc)
                            if dist < 42.0 {
                                anyPasser = true
                                let w = dist <= 22.0 ? 1.0 : Self.smoothstep((42.0 - dist) / 20.0)
                                pitLatPtr[otherCell] = min(pitLatPtr[otherCell], laneOffset * w)
                            }
                        }
                    }
                    if anyPasser {
                        let ramp = max(3, Int((1.6 / dt).rounded()))
                        for tick in k..<endK {
                            pitLatPtr[tick &* n &+ stopped] = boxOffset
                        }
                        for offset in 1...ramp {
                            let w = Self.smoothstep(Double(ramp - offset) / Double(ramp))
                            if k - offset >= 0 {
                                let cPre = (k - offset) &* n &+ stopped
                                if (flagsPtr[cPre] & 0x07) == pitRaw {
                                    pitLatPtr[cPre] = max(pitLatPtr[cPre], boxOffset * w)
                                }
                            }
                            if endK - 1 + offset < nTicks {
                                let cPost = (endK - 1 + offset) &* n &+ stopped
                                if (flagsPtr[cPost] & 0x07) == pitRaw {
                                    pitLatPtr[cPost] = max(pitLatPtr[cPost], boxOffset * w)
                                }
                            }
                        }
                    }
                    k = endK
                }
            }
        }

        // 2. Reverse-time exact 2D SAT front-to-back pit queue solver + backward monotonicity + sub-tick check.
        // Precompute pit-active ticks once (`mode` never changes here) to skip ~98% empty ticks per pass.
        var pitTicksDesc: [Int] = []
        var pitSubTicksDesc: [Int] = []
        for k in stride(from: nTicks - 1, through: 0, by: -1) {
            let row = k &* n
            let prevRow = (k - 1) &* n
            var nPit = 0
            var nBoth = 0
            for i in 0..<n where (flagsPtr[row &+ i] & 0x07) == pitRaw {
                nPit += 1
                if k > 0 && (flagsPtr[prevRow &+ i] & 0x07) == pitRaw { nBoth += 1 }
            }
            if nPit > 0 { pitTicksDesc.append(k) }
            if nBoth >= 2 { pitSubTicksDesc.append(k) }
        }
        guard !pitTicksDesc.isEmpty else { return }

        var pitCars: [Int] = []
        pitCars.reserveCapacity(n)
        var pitBoth: [Int] = []
        pitBoth.reserveCapacity(n)
        for _ in 0..<20 {
            var anyPitFix = false
            for k in pitTicksDesc {
                let row = k &* n
                pitCars.removeAll(keepingCapacity: true)
                for i in 0..<n where (flagsPtr[row &+ i] & 0x07) == pitRaw {
                    pitCars.append(i)
                }
                if pitCars.count >= 2 {
                    pitCars.sort { lhs, rhs in
                        let aL = pitArcPtr[row &+ lhs], aR = pitArcPtr[row &+ rhs]
                        if abs(aL - aR) > 1e-4 {
                            return aL > aR
                        }
                        return lhs < rhs
                    }

                    for idx in 1..<pitCars.count {
                        let back = pitCars[idx]
                        let backCell = row &+ back
                        for _ in 0..<24 {
                            let eBack = evaluateCar(back, at: k)
                            var maxPush = 0.0
                            for prevIdx in 0..<idx {
                                let front = pitCars[prevIdx]
                                let eFront = evaluateCar(front, at: k)
                                guard abs(eBack.y - eFront.y) < 2.5 else { continue }
                                if let pen = OBB2D.penetration(
                                    centerA: eFront.xz, forwardA: eFront.fwd,
                                    centerB: eBack.xz, forwardB: eBack.fwd,
                                    roadForward: eFront.roadTan, roadRight: eFront.roadRight,
                                    halfLength: solverHL, halfWidth: solverHW
                                ) {
                                    maxPush = max(maxPush, pen.lon + 0.30)
                                }
                            }
                            guard maxPush > 0 else { break }
                            anyPitFix = true
                            if pitArcPtr[backCell] >= maxPush {
                                pitArcPtr[backCell] -= maxPush
                            } else {
                                let deficit = maxPush - pitArcPtr[backCell]
                                pitArcPtr[backCell] = 0
                                for prevIdx in 0..<idx {
                                    let fCell = row &+ pitCars[prevIdx]
                                    pitArcPtr[fCell] = min(frame.pitLength, pitArcPtr[fCell] + deficit)
                                }
                            }
                        }
                    }
                }
                // Propagate backward monotonicity along Pit.bin so pit cars never reverse between ticks!
                if k > 0 {
                    let prevRow = (k - 1) &* n
                    for i in pitCars where (flagsPtr[prevRow &+ i] & 0x07) == pitRaw {
                        if pitArcPtr[prevRow &+ i] > pitArcPtr[row &+ i] {
                            pitArcPtr[prevRow &+ i] = pitArcPtr[row &+ i]
                            anyPitFix = true
                        }
                    }
                }
            }
            // Sub-tick pit check between k-1 and k.
            for k in pitSubTicksDesc {
                let row = k &* n
                let prevRow = (k - 1) &* n
                pitBoth.removeAll(keepingCapacity: true)
                for i in 0..<n where (flagsPtr[prevRow &+ i] & 0x07) == pitRaw && (flagsPtr[row &+ i] & 0x07) == pitRaw {
                    pitBoth.append(i)
                }
                guard pitBoth.count >= 2 else { continue }
                for a in 0..<pitBoth.count {
                    let i = pitBoth[a]
                    for b in (a + 1)..<pitBoth.count {
                        let j = pitBoth[b]
                        for pIdx in 0..<3 {
                            let frac = pIdx == 0 ? 0.25 : (pIdx == 1 ? 0.50 : 0.75)
                            let arcI = pitArcPtr[prevRow &+ i] + (pitArcPtr[row &+ i] - pitArcPtr[prevRow &+ i]) * frac
                            let latI = pitLatPtr[prevRow &+ i] + (pitLatPtr[row &+ i] - pitLatPtr[prevRow &+ i]) * frac
                            let arcJ = pitArcPtr[prevRow &+ j] + (pitArcPtr[row &+ j] - pitArcPtr[prevRow &+ j]) * frac
                            let latJ = pitLatPtr[prevRow &+ j] + (pitLatPtr[row &+ j] - pitLatPtr[prevRow &+ j]) * frac
                            let pI = frame.evaluatePit(at: arcI, lateral: latI)
                            let pJ = frame.evaluatePit(at: arcJ, lateral: latJ)
                            guard abs(pI.y - pJ.y) < 2.5 else { continue }
                            if let pen = OBB2D.penetration(
                                centerA: pI.xz, forwardA: pI.tangent,
                                centerB: pJ.xz, forwardB: pJ.tangent,
                                roadForward: pI.tangent, roadRight: pI.right,
                                halfLength: solverHL, halfWidth: solverHW
                            ) {
                                let back = pitArcPtr[row &+ i] <= pitArcPtr[row &+ j] ? i : j
                                pitArcPtr[row &+ back] = max(0, pitArcPtr[row &+ back] - (pen.lon + 0.30))
                                anyPitFix = true
                                break
                            }
                        }
                    }
                }
            }
            if !anyPitFix { break }
        }
    }

    private func enforceFinalZeroOverlapGuarantee(
        options: RaceTrajectoryOptimizer.Options,
        dirtyDrivers: inout Set<Int>,
        dirtyTicks: inout Set<Int>,
        maxPasses: Int = 10,
        restrictToTicks: Set<Int>? = nil
    ) {
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let broadRSq = pow(hypot(solverHL + 0.55, solverHW + 0.35) * 2.0 + 0.5, 2)
        let maxHL = solverHL + 0.50
        let maxHW = solverHW + 0.50 * 0.65
        let subBroadRSq = 4.0 * (maxHL * maxHL + maxHW * maxHW) + 1e-9
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let sBasePtr = sBaseBuf
        let dPtr = dBuf
        let pitArcPtr = pitArcBuf
        let frameRef = frame
        let inactiveRaw = CarMode.inactive.rawValue
        let racingRaw = CarMode.racing.rawValue
        let stationaryRaw = CarMode.stationary.rawValue
        let pitRaw = CarMode.pitLane.rawValue
        let retiredRaw = CarMode.retiredShoulder.rawValue

        // Reverse-time exact 2D SAT verification with curvature-aware padding so ReplayMotion &
        // MiamiMotion cubic B-splines stay collision-free through sharp hairpins as well.
        @inline(__always)
        func finalExtents(curvature: Double) -> (hl: Double, hw: Double) {
            let absK = abs(curvature)
            let pad = absK > 0.018 ? min(0.50, (absK - 0.018) * 10.0) : 0.0
            return (solverHL + pad, solverHW + pad * 0.65)
        }

        // Exact descending bitset frontier: every read at tick `k` depends only on `{k-2, k-1, k, k+1}`.
        // When `restrictToTicks == nil` (full-race pass), seed `currActive` via a 96-chunk parallel pre-filter.
        var currActive = TickBitset(tickCount: nTicks, setAll: false)
        if let filter = restrictToTicks {
            for t in filter where t >= 0 && t < nTicks {
                currActive.set(t)
            }
        } else {
            let needsSerial = UnsafeMutablePointer<UInt8>.allocate(capacity: max(1, nTicks))
            defer { needsSerial.deallocate() }
            let numChunks = min(nTicks, 96)
            let chunkAny: [Bool] = ParallelExec.parallelMap(numChunks) { c in
                let kStart = c * nTicks / numChunks
                let kEnd = (c + 1) * nTicks / numChunks
                var anyFlag = false
                var cActive: [Int] = []
                cActive.reserveCapacity(n)
                var cEval: [CarEval] = []
                cEval.reserveCapacity(n)
                var cSubActive: [Int] = []
                cSubActive.reserveCapacity(n)
                var cSubCache = [SubTickPos](repeating: SubTickPos(), count: n * 4)
                var cSubStamp = [Int](repeating: 0, count: n * 4)
                var cStamp = 0

                for k in kStart..<kEnd {
                    let row = k &* n
                    cActive.removeAll(keepingCapacity: true)
                    for i in 0..<n where (flagsPtr[row &+ i] & 0x07) != inactiveRaw {
                        cActive.append(i)
                    }
                    let aCount = cActive.count
                    guard aCount >= 2 else {
                        needsSerial[k] = 0
                        continue
                    }

                    var need = false

                    // Check 1: Backward monotonicity onto `k - 1` (cheapest check first).
                    if k > 0 {
                        let prevRow = (k - 1) &* n
                        let prev2Row = (k - 2) &* n
                        for i in cActive {
                            let curIdx = row &+ i
                            let prevIdx = prevRow &+ i
                            let mCur = flagsPtr[curIdx] & 0x07
                            let mPrev = flagsPtr[prevIdx] & 0x07
                            if mCur == racingRaw && mPrev == racingRaw {
                                let baseStep = max(0.0, sBasePtr[curIdx] - sBasePtr[prevIdx])
                                let minStep = min(0.25, max(0.03, baseStep * 0.25))
                                let minFloor = (k >= 2 && (flagsPtr[prev2Row &+ i] & 0x07) == stationaryRaw) ? sPtr[prev2Row &+ i] : -Double.infinity
                                let cap = max(minFloor, sPtr[curIdx] - minStep)
                                if sPtr[prevIdx] > cap + 1e-4 {
                                    need = true
                                    break
                                }
                            } else if (mCur == stationaryRaw || mPrev == stationaryRaw)
                                        && (mCur == stationaryRaw || mCur == racingRaw)
                                        && (mPrev == stationaryRaw || mPrev == racingRaw)
                                        && sPtr[prevIdx] > sPtr[curIdx] + 0.05 {
                                need = true
                                break
                            } else if mCur == pitRaw && mPrev == pitRaw && pitArcPtr[prevIdx] > pitArcPtr[curIdx] {
                                need = true
                                break
                            }
                        }
                    }

                    // Check 2: Tick `k` exact 2D SAT overlap (conservative `max(extI, extJ)`).
                    if !need {
                        cEval.removeAll(keepingCapacity: true)
                        for i in cActive {
                            cEval.append(self.evaluateCarPos(i, at: k))
                        }
                        tickPairSearch: for aIdx in 0..<aCount {
                            let i = cActive[aIdx]
                            let mI = flagsPtr[row &+ i] & 0x07
                            for bIdx in (aIdx + 1)..<aCount {
                                guard abs(cEval[aIdx].y - cEval[bIdx].y) < 2.5 else { continue }
                                guard simd_distance_squared(cEval[aIdx].xz, cEval[bIdx].xz) < broadRSq else { continue }
                                let j = cActive[bIdx]
                                if !cEval[aIdx].hasFwd { self.ensureCarFwd(i, at: k, eval: &cEval[aIdx]) }
                                if !cEval[bIdx].hasFwd { self.ensureCarFwd(j, at: k, eval: &cEval[bIdx]) }
                                let eI = cEval[aIdx]
                                let eJ = cEval[bIdx]
                                let mJ = flagsPtr[row &+ j] & 0x07
                                let hl: Double
                                let hw: Double
                                if mI == pitRaw || mJ == pitRaw {
                                    hl = solverHL
                                    hw = solverHW
                                } else {
                                    let extI = finalExtents(curvature: eI.curvature)
                                    let extJ = finalExtents(curvature: eJ.curvature)
                                    hl = max(extI.hl, extJ.hl)
                                    hw = max(extI.hw, extJ.hw)
                                }
                                if OBB2D.overlaps(
                                    centerA: eI.xz, forwardA: eI.fwd,
                                    centerB: eJ.xz, forwardB: eJ.fwd,
                                    halfLength: hl, halfWidth: hw
                                ) {
                                    need = true
                                    break tickPairSearch
                                }
                            }
                        }
                    }

                    // Check 3: 4 PCHIP sub-ticks (`0.20, 0.40, 0.60, 0.80`) between `k - 1` and `k`.
                    if !need && k > 0 {
                        let prevRow = (k - 1) &* n
                        cSubActive.removeAll(keepingCapacity: true)
                        for i in cActive {
                            let m0 = flagsPtr[prevRow &+ i] & 0x07
                            let m1 = flagsPtr[row &+ i] & 0x07
                            if (m0 == racingRaw || m0 == stationaryRaw) && (m1 == racingRaw || m1 == stationaryRaw) {
                                cSubActive.append(i)
                            }
                        }
                        let sCount = cSubActive.count
                        if sCount >= 2 {
                            cStamp += 1
                            subTickSearch: for sa in 0..<sCount {
                                let i = cSubActive[sa]
                                for sb in (sa + 1)..<sCount {
                                    let j = cSubActive[sb]
                                    let g0 = TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L)
                                    let g1 = TrackFrame.wrappedDelta(sPtr[row &+ j] - sPtr[row &+ i], length: L)
                                    if min(abs(g0), abs(g1)) > 22.0 && g0 * g1 > 0 { continue }
                                    for fracIdx in 0..<4 {
                                        let frac: Double
                                        switch fracIdx {
                                        case 0: frac = 0.20
                                        case 1: frac = 0.40
                                        case 2: frac = 0.60
                                        default: frac = 0.80
                                        }
                                        let slotI = i * 4 + fracIdx
                                        if cSubStamp[slotI] != cStamp {
                                            cSubCache[slotI] = self.evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                            cSubStamp[slotI] = cStamp
                                        }
                                        let slotJ = j * 4 + fracIdx
                                        if cSubStamp[slotJ] != cStamp {
                                            cSubCache[slotJ] = self.evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                            cSubStamp[slotJ] = cStamp
                                        }
                                        var pI = cSubCache[slotI]
                                        var pJ = cSubCache[slotJ]
                                        guard abs(pI.y - pJ.y) < 2.5 else { continue }
                                        guard simd_distance_squared(pI.xz, pJ.xz) < subBroadRSq else { continue }
                                        if !pI.hasFwd {
                                            self.evaluateCarSubTickFwd(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pI)
                                            cSubCache[slotI] = pI
                                        }
                                        if !pJ.hasFwd {
                                            self.evaluateCarSubTickFwd(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pJ)
                                            cSubCache[slotJ] = pJ
                                        }
                                        let extI = finalExtents(curvature: pI.curvature)
                                        let extJ = finalExtents(curvature: pJ.curvature)
                                        if OBB2D.overlaps(
                                            centerA: pI.xz, forwardA: pI.fwd,
                                            centerB: pJ.xz, forwardB: pJ.fwd,
                                            halfLength: max(extI.hl, extJ.hl),
                                            halfWidth: max(extI.hw, extJ.hw)
                                        ) {
                                            need = true
                                            break subTickSearch
                                        }
                                    }
                                }
                            }
                        }
                    }

                    needsSerial[k] = need ? 1 : 0
                    if need { anyFlag = true }
                }
                return anyFlag
            }
            if !chunkAny.contains(true) {
                return
            }
            for k in 0..<nTicks where needsSerial[k] != 0 {
                currActive.set(k)
            }
        }

        var nextActive = TickBitset(tickCount: nTicks, setAll: false)

        @inline(__always)
        func markMutated(tick m: Int, currentK k: Int) {
            let lo = max(0, m - 2)
            let hi = min(nTicks - 1, m + 2)
            for u in lo...hi {
                if u < k {
                    currActive.set(u)
                } else {
                    nextActive.set(u)
                }
            }
        }

        @inline(__always)
        func markMutatedRange(lo mLo: Int, hi mHi: Int, currentK k: Int) {
            let lo = max(0, mLo - 2)
            let hi = min(nTicks - 1, mHi + 2)
            for u in lo...hi {
                if u < k {
                    currActive.set(u)
                } else {
                    nextActive.set(u)
                }
            }
        }

        // Hoisted scratch arrays (zero per-tick heap allocations).
        var activeIndices: [Int] = []
        activeIndices.reserveCapacity(n)
        var sortKeys: [FinalSortKey] = []
        sortKeys.reserveCapacity(n)
        var evalCache: [CarEval] = []
        evalCache.reserveCapacity(n)
        var subActive: [(car: Int, activePos: Int)] = []
        subActive.reserveCapacity(n)
        var subCache = [SubTickPos](repeating: SubTickPos(), count: n * 4)
        var subCacheStamp = [Int](repeating: 0, count: n * 4)
        var subStamp = 0

        for _ in 0..<maxPasses {
            var passFixed = false
            var wordIdx = currActive.words.count - 1
            while wordIdx >= 0 {
                let w = currActive.words[wordIdx]
                if w == 0 {
                    wordIdx -= 1
                    continue
                }
                let bit = 63 - w.leadingZeroBitCount
                currActive.words[wordIdx] = w & ~(UInt64(1) &<< bit)
                let k = (wordIdx << 6) | bit
                let row = k &* n

                activeIndices.removeAll(keepingCapacity: true)
                for i in 0..<n where (flagsPtr[row &+ i] & 0x07) != inactiveRaw {
                    activeIndices.append(i)
                }
                let activeCount = activeIndices.count
                guard activeCount >= 2 else { continue }

                // Sort front-to-back along the lap using precomputed sort keys so multi-car queues
                // (e.g., 22-car Lap 1 chicanes) resolve topologically in 1–2 iterations.
                let refS = sPtr[row &+ activeIndices[0]]
                sortKeys.removeAll(keepingCapacity: true)
                for car in activeIndices {
                    let cCell = row &+ car
                    let isPit = (flagsPtr[cCell] & 0x07) == pitRaw
                    let kv = isPit ? pitArcPtr[cCell] : TrackFrame.wrappedDelta(sPtr[cCell] - refS, length: L)
                    sortKeys.append(FinalSortKey(car: car, isPit: isPit, keyVal: kv))
                }
                sortKeys.sort { lhs, rhs in
                    if lhs.isPit != rhs.isPit { return !lhs.isPit }
                    if lhs.isPit { return lhs.keyVal > rhs.keyVal }
                    if abs(lhs.keyVal - rhs.keyVal) > 1e-4 { return lhs.keyVal > rhs.keyVal }
                    return lhs.car < rhs.car
                }
                activeIndices.removeAll(keepingCapacity: true)
                evalCache.removeAll(keepingCapacity: true)
                for sk in sortKeys {
                    activeIndices.append(sk.car)
                    evalCache.append(evaluateCarPos(sk.car, at: k))
                }

                @inline(__always)
                func resolveTickK() -> Bool {
                    var fixedHere = false
                    for _ in 0..<40 {
                        var anyOverlap = false
                        for aIdx in 0..<activeCount {
                            let i = activeIndices[aIdx]
                            let iCell = row &+ i
                            for bIdx in (aIdx + 1)..<activeCount {
                                let j = activeIndices[bIdx]
                                let jCell = row &+ j
                                guard abs(evalCache[aIdx].y - evalCache[bIdx].y) < 2.5 else { continue }
                                guard simd_distance_squared(evalCache[aIdx].xz, evalCache[bIdx].xz) < broadRSq else { continue }
                                if !evalCache[aIdx].hasFwd {
                                    ensureCarFwd(i, at: k, eval: &evalCache[aIdx])
                                }
                                if !evalCache[bIdx].hasFwd {
                                    ensureCarFwd(j, at: k, eval: &evalCache[bIdx])
                                }
                                let eI = evalCache[aIdx]
                                let eJ = evalCache[bIdx]
                                let mI = flagsPtr[iCell] & 0x07
                                let mJ = flagsPtr[jCell] & 0x07
                                let fExt = (mI == pitRaw || mJ == pitRaw)
                                    ? (hl: solverHL, hw: solverHW)
                                    : finalExtents(curvature: eI.curvature)
                                guard let pen = OBB2D.penetration(
                                    centerA: eI.xz, forwardA: eI.fwd,
                                    centerB: eJ.xz, forwardB: eJ.fwd,
                                    roadForward: eI.roadTan, roadRight: eI.roadRight,
                                    halfLength: fExt.hl, halfWidth: fExt.hw
                                ) else { continue }

                                anyOverlap = true
                                fixedHere = true
                                dirtyTicks.insert(k)
                                if mI == retiredRaw || mJ == retiredRaw {
                                    let ret = mI == retiredRaw ? i : j
                                    let other = ret == i ? j : i
                                    let dir: Double = dPtr[row &+ ret] >= dPtr[row &+ other] ? 1.0 : -1.0
                                    dPtr[row &+ ret] += dir * (pen.lat + 0.5)
                                    dirtyDrivers.insert(ret)
                                    evalCache[ret == i ? aIdx : bIdx] = evaluateCarPos(ret, at: k)
                                    markMutated(tick: k, currentK: k)
                                } else if mI == pitRaw && mJ == pitRaw {
                                    let front = pitArcPtr[iCell] >= pitArcPtr[jCell] ? i : j
                                    let back = front == i ? j : i
                                    let push = pen.lon + 0.30
                                    if pitArcPtr[row &+ back] >= push {
                                        pitArcPtr[row &+ back] -= push
                                        dirtyDrivers.insert(back)
                                        evalCache[back == i ? aIdx : bIdx] = evaluateCarPos(back, at: k)
                                    } else {
                                        pitArcPtr[row &+ front] = min(frameRef.pitLength, pitArcPtr[row &+ front] + push)
                                        dirtyDrivers.insert(front)
                                        evalCache[front == i ? aIdx : bIdx] = evaluateCarPos(front, at: k)
                                    }
                                    markMutated(tick: k, currentK: k)
                                } else if mI == pitRaw || mJ == pitRaw {
                                    let pitCar = mI == pitRaw ? i : j
                                    let mainCar = pitCar == i ? j : i
                                    let pitCell = row &+ pitCar
                                    let mainCell = row &+ mainCar
                                    let delta = eI.xz - eJ.xz
                                    let signPitBehind = simd_dot(mI == pitRaw ? delta : -delta, eI.roadTan) <= 0
                                    if signPitBehind && pitArcPtr[pitCell] > pen.lon + 0.35 {
                                        pitArcPtr[pitCell] -= (pen.lon + 0.35)
                                        dirtyDrivers.insert(pitCar)
                                        evalCache[pitCar == i ? aIdx : bIdx] = evaluateCarPos(pitCar, at: k)
                                    } else {
                                        let pitPos = (pitCar == i ? eI : eJ).xz
                                        let mainEval = mainCar == i ? eI : eJ
                                        let awayDir: Double = simd_dot(mainEval.xz - pitPos, mainEval.roadRight) >= 0 ? 1.0 : -1.0
                                        dPtr[mainCell] = frameRef.clampLateral(dPtr[mainCell] + awayDir * (pen.lat + 0.30), at: sPtr[mainCell], edgeMargin: options.edgeMargin)
                                        dirtyDrivers.insert(mainCar)
                                        let reI = evaluateCar(i, at: k)
                                        let reJ = evaluateCar(j, at: k)
                                        if OBB2D.overlaps(
                                            centerA: reI.xz, forwardA: reI.fwd,
                                            centerB: reJ.xz, forwardB: reJ.fwd,
                                            halfLength: solverHL, halfWidth: solverHW
                                        ) {
                                            if pitArcPtr[pitCell] >= pen.lon + 0.35 {
                                                pitArcPtr[pitCell] -= (pen.lon + 0.35)
                                                dirtyDrivers.insert(pitCar)
                                            } else {
                                                sPtr[mainCell] -= (pen.lon + 0.35)
                                                dirtyDrivers.insert(mainCar)
                                            }
                                        }
                                        evalCache[aIdx] = evaluateCarPos(i, at: k)
                                        evalCache[bIdx] = evaluateCarPos(j, at: k)
                                    }
                                    markMutated(tick: k, currentK: k)
                                } else {
                                    // If a moving car encounters a parked `.stationary` car on a wide track
                                    // (e.g. post-finish parc fermé or red-flag queue), route the moving car
                                    // smoothly around the parked car laterally so it never chases the crossing.
                                    let passingParked = (mI == racingRaw && mJ == stationaryRaw) || (mJ == racingRaw && mI == stationaryRaw)
                                    if passingParked {
                                        let passer = mI == racingRaw ? i : j
                                        let parked = passer == i ? j : i
                                        let passerCell = row &+ passer
                                        let parkedCell = row &+ parked
                                        let bPass = frameRef.safeBounds(at: sPtr[passerCell], edgeMargin: options.edgeMargin)
                                        let dir: Double = (bPass.max - dPtr[parkedCell]) >= (dPtr[parkedCell] - bPass.min) ? 1.0 : -1.0
                                        let targetD = min(bPass.max, max(bPass.min, dPtr[parkedCell] + dir * (options.solverWidth + 0.35)))
                                        if abs(targetD - dPtr[parkedCell]) >= options.solverWidth + 0.05 && abs(dPtr[passerCell] - targetD) > 0.05 {
                                            let savedD = dPtr[passerCell]
                                            dPtr[passerCell] = frameRef.clampLateral(targetD, at: sPtr[passerCell], edgeMargin: options.edgeMargin)
                                            var ePassNew = evaluateCarPos(passer, at: k)
                                            ensureCarFwd(passer, at: k, eval: &ePassNew)
                                            let ePark = evalCache[parked == i ? aIdx : bIdx]
                                            if !OBB2D.overlaps(
                                                centerA: ePassNew.xz, forwardA: ePassNew.fwd,
                                                centerB: ePark.xz, forwardB: ePark.fwd,
                                                halfLength: fExt.hl, halfWidth: fExt.hw
                                            ) {
                                                let wLo = max(0, k - 4), wHi = min(nTicks - 1, k + 4)
                                                for m in wLo...wHi where m != k {
                                                    let mCell = m &* n &+ passer
                                                    guard (flagsPtr[mCell] & 0x07) == racingRaw else { continue }
                                                    let w = Self.smoothstep(1.0 - Double(abs(m - k)) / 4.0)
                                                    dPtr[mCell] = frameRef.clampLateral(dPtr[mCell] + (targetD - dPtr[mCell]) * w, at: sPtr[mCell], edgeMargin: options.edgeMargin)
                                                    flagsPtr[mCell] |= 0x08
                                                }
                                                flagsPtr[passerCell] |= 0x08
                                                dirtyDrivers.insert(passer)
                                                evalCache[passer == i ? aIdx : bIdx] = ePassNew
                                                markMutatedRange(lo: wLo, hi: wHi, currentK: k)
                                                continue
                                            }
                                            dPtr[passerCell] = savedD
                                        }
                                    }
                                    // Main-track vs main-track fallback: push ONLY `back` backward (preserving leader & monotonicity).
                                    let gap = TrackFrame.wrappedDelta(sPtr[jCell] - sPtr[iCell], length: L)
                                    let back = gap >= 0 ? i : j
                                    let backCell = row &+ back
                                    let curv = (back == i ? eI : eJ).curvature
                                    let scale = max(0.38, 1.0 - curv * dPtr[backCell])
                                    let push = max(0.35, (pen.lon + 0.25) / scale)
                                    sPtr[backCell] -= push
                                    let backFl = flagsPtr[backCell]
                                    if (backFl & 0x07) == racingRaw && (backFl & 0x08) == 0 {
                                        dPtr[backCell] = frameRef.clampedRacingLineOffset(at: sPtr[backCell], edgeMargin: options.edgeMargin)
                                    } else {
                                        dPtr[backCell] = frameRef.clampLateral(dPtr[backCell], at: sPtr[backCell], edgeMargin: options.edgeMargin)
                                    }
                                    dirtyDrivers.insert(back)
                                    evalCache[back == i ? aIdx : bIdx] = evaluateCarPos(back, at: k)
                                    markMutated(tick: k, currentK: k)
                                }
                            }
                        }
                        if !anyOverlap { break }
                    }
                    return fixedHere
                }

                if resolveTickK() { passFixed = true }

                // Verify exact PCHIP sub-ticks (`0.20, 0.40, 0.60, 0.80`) between `k - 1` and `k` so
                // any 60 Hz CCD sample through ReplayMotion / MiamiMotion has ZERO physical overlap!
                if k > 0 {
                    let prevRow = (k - 1) &* n
                    let prev2Row = (k - 2) &* n
                    subActive.removeAll(keepingCapacity: true)
                    for activePos in 0..<activeCount {
                        let car = activeIndices[activePos]
                        let m0 = flagsPtr[prevRow &+ car] & 0x07
                        let m1 = flagsPtr[row &+ car] & 0x07
                        if (m0 == racingRaw || m0 == stationaryRaw) && (m1 == racingRaw || m1 == stationaryRaw) {
                            subActive.append((car, activePos))
                        }
                    }
                    let subCount = subActive.count
                    var anySubFix = false
                    if subCount >= 2 {
                        subStamp += 1
                        for _ in 0..<10 {
                            var subHit = false
                            for sa in 0..<subCount {
                                let i = subActive[sa].car
                                let aIdx = subActive[sa].activePos
                                let mI1 = flagsPtr[row &+ i] & 0x07
                                for sb in (sa + 1)..<subCount {
                                    let j = subActive[sb].car
                                    let bIdx = subActive[sb].activePos
                                    let g0 = TrackFrame.wrappedDelta(sPtr[prevRow &+ j] - sPtr[prevRow &+ i], length: L)
                                    let g1 = TrackFrame.wrappedDelta(sPtr[row &+ j] - sPtr[row &+ i], length: L)
                                    if min(abs(g0), abs(g1)) > 22.0 && g0 * g1 > 0 { continue }
                                    for fracIdx in 0..<4 {
                                        let frac: Double
                                        switch fracIdx {
                                        case 0: frac = 0.20
                                        case 1: frac = 0.40
                                        case 2: frac = 0.60
                                        default: frac = 0.80
                                        }
                                        let slotI = i * 4 + fracIdx
                                        if subCacheStamp[slotI] != subStamp {
                                            subCache[slotI] = evaluateCarSubTickPos(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                            subCacheStamp[slotI] = subStamp
                                        }
                                        let slotJ = j * 4 + fracIdx
                                        if subCacheStamp[slotJ] != subStamp {
                                            subCache[slotJ] = evaluateCarSubTickPos(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                            subCacheStamp[slotJ] = subStamp
                                        }
                                        var pI = subCache[slotI]
                                        var pJ = subCache[slotJ]
                                        guard abs(pI.y - pJ.y) < 2.5 else { continue }
                                        guard simd_distance_squared(pI.xz, pJ.xz) < subBroadRSq else { continue }
                                        if !pI.hasFwd {
                                            evaluateCarSubTickFwd(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pI)
                                            subCache[slotI] = pI
                                        }
                                        if !pJ.hasFwd {
                                            evaluateCarSubTickFwd(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin, pos: &pJ)
                                            subCache[slotJ] = pJ
                                        }
                                        let subExt = finalExtents(curvature: pI.curvature)
                                        guard let pen = OBB2D.penetration(
                                            centerA: pI.xz, forwardA: pI.fwd,
                                            centerB: pJ.xz, forwardB: pJ.fwd,
                                            roadForward: pI.roadTan, roadRight: pI.roadRight,
                                            halfLength: subExt.hl, halfWidth: subExt.hw
                                        ) else { continue }
                                        subHit = true
                                        anySubFix = true
                                        passFixed = true
                                        dirtyTicks.insert(k)
                                        // ONLY laterally bypass a parked `.stationary` car being passed by a `.racing` car
                                        // (never shove two racing cars sideways here where Stage 5 CBS already locked homotopy).
                                        let crossing = g0 * g1 <= 0 && abs(g1 - g0) > 1e-3
                                        let mJ1 = flagsPtr[row &+ j] & 0x07
                                        let passingParked = (mI1 == racingRaw && mJ1 == stationaryRaw)
                                            || (mJ1 == racingRaw && mI1 == stationaryRaw)
                                        let bI = frameRef.safeBounds(at: pI.s, edgeMargin: options.edgeMargin)
                                        let bJ = frameRef.safeBounds(at: pJ.s, edgeMargin: options.edgeMargin)
                                        let sharedW = min(bI.max, bJ.max) - max(bI.min, bJ.min)
                                        if crossing && passingParked && sharedW >= options.solverWidth + 0.15 {
                                            let passer = mI1 == racingRaw ? i : j
                                            let parked = passer == i ? j : i
                                            let passerCell = row &+ passer
                                            let parkedCell = row &+ parked
                                            let bPass = frameRef.safeBounds(at: sPtr[passerCell], edgeMargin: options.edgeMargin)
                                            let dir: Double = (bPass.max - dPtr[parkedCell]) >= (dPtr[parkedCell] - bPass.min) ? 1.0 : -1.0
                                            let targetD = min(bPass.max, max(bPass.min, dPtr[parkedCell] + dir * (options.solverWidth + 0.35)))
                                            if abs(targetD - dPtr[parkedCell]) >= options.solverWidth + 0.05 {
                                                let wLo = max(0, k - 4), wHi = min(nTicks - 1, k + 4)
                                                for m in wLo...wHi {
                                                    let mCell = m &* n &+ passer
                                                    guard (flagsPtr[mCell] & 0x07) == racingRaw else { continue }
                                                    let w = (m == k - 1 || m == k) ? 1.0 : Self.smoothstep(1.0 - Double(min(abs(m - (k - 1)), abs(m - k))) / 4.0)
                                                    dPtr[mCell] = frameRef.clampLateral(dPtr[mCell] + (targetD - dPtr[mCell]) * w, at: sPtr[mCell], edgeMargin: options.edgeMargin)
                                                    flagsPtr[mCell] |= 0x08
                                                }
                                                dirtyDrivers.insert(passer)
                                                evalCache[passer == i ? aIdx : bIdx] = evaluateCarPos(passer, at: k)
                                                let pBase = passer * 4
                                                subCacheStamp[pBase] = 0; subCacheStamp[pBase + 1] = 0; subCacheStamp[pBase + 2] = 0; subCacheStamp[pBase + 3] = 0
                                                markMutatedRange(lo: wLo, hi: wHi, currentK: k)
                                                break
                                            }
                                        }
                                        let back = (abs(g0) > 1e-4 ? (g0 > 0 ? i : j) : (g1 >= 0 ? i : j))
                                        let front = back == i ? j : i
                                        let backCell = row &+ back
                                        let frontCell = row &+ front
                                        let curv = evalCache[back == i ? aIdx : bIdx].curvature
                                        let scale = max(0.38, 1.0 - curv * dPtr[backCell])
                                        if crossing {
                                            let targetGap = (options.solverLength + 0.45) / scale
                                            let curGap = TrackFrame.wrappedDelta(sPtr[frontCell] - sPtr[backCell], length: L)
                                            if curGap < targetGap {
                                                sPtr[backCell] -= (targetGap - curGap)
                                            } else {
                                                sPtr[backCell] -= max(0.45, (pen.lon + 0.30) / scale)
                                            }
                                        } else {
                                            let push = max(0.45, (pen.lon + 0.30) / scale)
                                            sPtr[backCell] -= push
                                        }
                                        let backFl = flagsPtr[backCell]
                                        if (backFl & 0x07) == racingRaw && (backFl & 0x08) == 0 {
                                            dPtr[backCell] = frameRef.clampedRacingLineOffset(at: sPtr[backCell], edgeMargin: options.edgeMargin)
                                        } else {
                                            dPtr[backCell] = frameRef.clampLateral(dPtr[backCell], at: sPtr[backCell], edgeMargin: options.edgeMargin)
                                        }
                                        dirtyDrivers.insert(back)
                                        evalCache[back == i ? aIdx : bIdx] = evaluateCarPos(back, at: k)
                                        let bBase = back * 4
                                        subCacheStamp[bBase] = 0; subCacheStamp[bBase + 1] = 0; subCacheStamp[bBase + 2] = 0; subCacheStamp[bBase + 3] = 0
                                        markMutated(tick: k, currentK: k)
                                        break
                                    }
                                }
                            }
                            if !subHit { break }
                        }
                    }
                    if anySubFix {
                        _ = resolveTickK()
                    }

                    // Preserve strict forward monotonicity onto `k - 1` across `.racing` and `.stationary`
                    // ticks without triggering runaway multi-hundred-tick braking cascades (Stage 5 already
                    // solved smooth braking lead-ins; this final pass is a pure monotone contraction).
                    for i in activeIndices {
                        let curIdx = row &+ i
                        let prevIdx = prevRow &+ i
                        let mCur = flagsPtr[curIdx] & 0x07
                        let prevFl = flagsPtr[prevIdx]
                        let mPrev = prevFl & 0x07
                        if mCur == racingRaw && mPrev == racingRaw {
                            let baseStep = max(0.0, sBasePtr[curIdx] - sBasePtr[prevIdx])
                            let minStep = min(0.25, max(0.03, baseStep * 0.25))
                            let minFloor = (k >= 2 && (flagsPtr[prev2Row &+ i] & 0x07) == stationaryRaw) ? sPtr[prev2Row &+ i] : -Double.infinity
                            let cap = max(minFloor, sPtr[curIdx] - minStep)
                            if sPtr[prevIdx] > cap + 1e-4 {
                                sPtr[prevIdx] = cap
                                if (prevFl & 0x08) == 0 {
                                    dPtr[prevIdx] = frameRef.clampedRacingLineOffset(at: cap, edgeMargin: options.edgeMargin)
                                } else {
                                    dPtr[prevIdx] = frameRef.clampLateral(dPtr[prevIdx], at: cap, edgeMargin: options.edgeMargin)
                                }
                                dirtyDrivers.insert(i)
                                dirtyTicks.insert(k - 1)
                                markMutated(tick: k - 1, currentK: k)
                                passFixed = true
                            }
                        } else if (mCur == stationaryRaw || mPrev == stationaryRaw)
                                    && (mCur == stationaryRaw || mCur == racingRaw)
                                    && (mPrev == stationaryRaw || mPrev == racingRaw)
                                    && sPtr[prevIdx] > sPtr[curIdx] + 0.05 {
                            sPtr[prevIdx] = sPtr[curIdx]
                            dPtr[prevIdx] = frameRef.clampLateral(dPtr[prevIdx], at: sPtr[prevIdx], edgeMargin: options.edgeMargin)
                            dirtyDrivers.insert(i)
                            dirtyTicks.insert(k - 1)
                            markMutated(tick: k - 1, currentK: k)
                            passFixed = true
                        } else if mCur == pitRaw && mPrev == pitRaw && pitArcPtr[prevIdx] > pitArcPtr[curIdx] {
                            pitArcPtr[prevIdx] = pitArcPtr[curIdx]
                            dirtyDrivers.insert(i)
                            dirtyTicks.insert(k - 1)
                            markMutated(tick: k - 1, currentK: k)
                            passFixed = true
                        }
                    }
                }
            }
            if !passFixed { break }
            swap(&currActive, &nextActive)
        }
    }

    private static let cosMaxSlip = cos(0.28)
    private static let sinMaxSlip = sin(0.28)
    private static let tanMaxSlip = tan(0.28)

    /// Evaluates the position-only PCHIP sub-tick state between `k0` and `k0 + 1` (fast broad-phase path).
    @inline(__always)
    private func evaluateCarSubTickPos(
        _ i: Int,
        k0: Int,
        frac f: Double,
        edgeMargin: Double
    ) -> SubTickPos {
        let n = count
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let dPtr = dBuf
        let k1 = min(tickCount - 1, k0 + 1)
        let c0 = k0 &* n &+ i
        let c1 = k1 &* n &+ i
        let m0 = flagsPtr[c0] & 0x07
        let m1 = flagsPtr[c1] & 0x07
        let km1 = max(0, k0 - 1)
        let kp2 = min(tickCount - 1, k1 + 1)
        let cm1 = km1 &* n &+ i
        let cp2 = kp2 &* n &+ i
        let racingRaw = CarMode.racing.rawValue
        let retiredRaw = CarMode.retiredShoulder.rawValue
        let canCubic = ((flagsPtr[cm1] & 0x07) == m0) && ((flagsPtr[cp2] & 0x07) == m1) && (m0 == racingRaw) && (m1 == racingRaw)

        let sV = canCubic ? Self.pchip(sPtr[cm1], sPtr[c0], sPtr[c1], sPtr[cp2], t: f) : sPtr[c0] + (sPtr[c1] - sPtr[c0]) * f
        let dRawV = canCubic ? Self.pchip(dPtr[cm1], dPtr[c0], dPtr[c1], dPtr[cp2], t: f) : dPtr[c0] + (dPtr[c1] - dPtr[c0]) * f
        if m0 != retiredRaw && m1 != retiredRaw {
            let p = frame.clampAndEvaluate(s: sV, d: dRawV, edgeMargin: edgeMargin)
            return SubTickPos(xz: p.xz, y: p.y, roadTan: p.tangent, roadRight: p.right, s: sV, d: p.d, curvature: p.curvature, fwd: p.tangent, hasFwd: false)
        }
        let p = frame.evaluate(s: sV, lateral: dRawV)
        return SubTickPos(xz: p.xz, y: p.y, roadTan: p.tangent, roadRight: p.right, s: sV, d: dRawV, curvature: p.curvature, fwd: p.tangent, hasFwd: false)
    }

    /// Completes the yawed velocity orientation (`prev`/`next`/zero-trig algebraic slip `fwd`) for a sub-tick
    /// position only after broad-phase XZ/elevation screening passes.
    @inline(__always)
    private func evaluateCarSubTickFwd(
        _ i: Int,
        k0: Int,
        frac f: Double,
        edgeMargin: Double,
        pos: inout SubTickPos
    ) {
        if pos.hasFwd { return }
        let n = count
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let dPtr = dBuf
        let k1 = min(tickCount - 1, k0 + 1)
        let c0 = k0 &* n &+ i
        let c1 = k1 &* n &+ i
        let m0 = flagsPtr[c0] & 0x07
        let m1 = flagsPtr[c1] & 0x07
        let km1 = max(0, k0 - 1)
        let kp2 = min(tickCount - 1, k1 + 1)
        let cm1 = km1 &* n &+ i
        let cp2 = kp2 &* n &+ i
        let racingRaw = CarMode.racing.rawValue
        let retiredRaw = CarMode.retiredShoulder.rawValue
        let canCubic = ((flagsPtr[cm1] & 0x07) == m0) && ((flagsPtr[cp2] & 0x07) == m1) && (m0 == racingRaw) && (m1 == racingRaw)
        let sM1 = sPtr[cm1], s0 = sPtr[c0], s1 = sPtr[c1], sP2 = sPtr[cp2]
        let dM1 = dPtr[cm1], d0 = dPtr[c0], d1 = dPtr[c1], dP2 = dPtr[cp2]
        let clampLat = m0 != retiredRaw && m1 != retiredRaw

        @inline(__always)
        func evalXZ(_ u: Double) -> SIMD2<Double> {
            let sV = canCubic ? Self.pchip(sM1, s0, s1, sP2, t: u) : s0 + (s1 - s0) * u
            let dRawV = canCubic ? Self.pchip(dM1, d0, d1, dP2, t: u) : d0 + (d1 - d0) * u
            if clampLat {
                return frame.clampAndEvaluate(s: sV, d: dRawV, edgeMargin: edgeMargin).xz
            }
            return frame.evaluate(s: sV, lateral: dRawV).xz
        }

        let prevXZ = evalXZ(max(0.0, f - 0.08))
        let nextXZ = evalXZ(min(1.0, f + 0.08))
        let delta = nextXZ - prevXZ
        let distSq = simd_length_squared(delta)
        if distSq > 0.10 * 0.10 {
            let dist = distSq.squareRoot()
            let v = delta / dist
            let dotFwd = simd_dot(v, pos.roadTan)
            let along = dotFwd * dist
            if along <= 0.0 {
                pos.fwd = pos.roadTan
            } else {
                let dotRgt = simd_dot(v, pos.roadRight)
                if along >= 0.5 {
                    // Exact zero-trig algebraic slip: `v` is already unit-length in orthonormal `(roadTan, roadRight)`.
                    if dotFwd >= 0.05 && abs(dotRgt) <= dotFwd * Self.tanMaxSlip {
                        pos.fwd = v
                    } else {
                        pos.fwd = pos.roadTan * Self.cosMaxSlip + pos.roadRight * copysign(Self.sinMaxSlip, dotRgt)
                    }
                } else {
                    let maxSlip = 0.28 * (along * 2.0)
                    if dotFwd >= 0.05 && abs(dotRgt) <= dotFwd * maxSlip {
                        pos.fwd = v
                    } else {
                        let rawSlip = atan2(dotRgt, max(0.05, dotFwd))
                        if dotFwd >= 0.05 && abs(rawSlip) <= maxSlip {
                            pos.fwd = v
                        } else {
                            let slip = min(maxSlip, max(-maxSlip, rawSlip))
                            pos.fwd = pos.roadTan * cos(slip) + pos.roadRight * sin(slip)
                        }
                    }
                }
            }
        } else {
            pos.fwd = pos.roadTan
        }
        pos.hasFwd = true
    }

    @inline(__always)
    private func evaluateCarPos(_ i: Int, at k: Int) -> CarEval {
        let n = count
        let cellIdx = k &* n &+ i
        let mRaw = flagsBuf[cellIdx] & 0x07
        switch mRaw {
        case CarMode.pitLane.rawValue:
            let p = frame.evaluatePit(at: pitArcBuf[cellIdx], lateral: pitLatBuf[cellIdx])
            return CarEval(xz: p.xz, y: p.y, fwd: p.tangent, roadTan: p.tangent, roadRight: p.right, curvature: 0.0, hasFwd: true)
        case CarMode.racing.rawValue, CarMode.stationary.rawValue, CarMode.retiredShoulder.rawValue:
            let p = frame.evaluate(s: sBuf[cellIdx], lateral: dBuf[cellIdx])
            return CarEval(
                xz: p.xz, y: p.y, fwd: p.tangent, roadTan: p.tangent, roadRight: p.right,
                curvature: p.curvature,
                hasFwd: mRaw != CarMode.racing.rawValue
            )
        default:
            let rad = rawHeadingBuf[cellIdx] * .pi / 180.0
            let f = SIMD2(sin(rad), -cos(rad))
            return CarEval(xz: rawXZBuf[cellIdx], y: 0, fwd: f, roadTan: f, roadRight: SIMD2(-f.y, f.x), curvature: 0.0, hasFwd: true)
        }
    }

    @inline(__always)
    private func ensureCarFwd(_ i: Int, at k: Int, eval: inout CarEval) {
        if eval.hasFwd { return }
        // Blend lateral velocity angle into car heading for exact angled OBB orientation (zero trig).
        let prevK = max(0, k - 1)
        let nextK = min(tickCount - 1, k + 1)
        if nextK > prevK {
            let n = count
            let prevIdx = prevK &* n &+ i
            let nextIdx = nextK &* n &+ i
            let racingRaw = CarMode.racing.rawValue
            if (flagsBuf[prevIdx] & 0x07) == racingRaw && (flagsBuf[nextIdx] & 0x07) == racingRaw {
                let spanT = Double(nextK - prevK) * dt
                let vLat = (dBuf[nextIdx] - dBuf[prevIdx]) / spanT
                if abs(vLat) >= 1e-12 {
                    let vLon = max(3.0, (sBuf[nextIdx] - sBuf[prevIdx]) / spanT)
                    if abs(vLat) <= vLon * Self.tanMaxSlip {
                        let inv = 1.0 / (vLon * vLon + vLat * vLat).squareRoot()
                        eval.fwd = eval.roadTan * (vLon * inv) + eval.roadRight * (vLat * inv)
                    } else {
                        eval.fwd = eval.roadTan * Self.cosMaxSlip + eval.roadRight * copysign(Self.sinMaxSlip, vLat)
                    }
                }
            }
        }
        eval.hasFwd = true
    }

    private func evaluateCar(_ i: Int, at k: Int) -> (
        xz: SIMD2<Double>, y: Double, fwd: SIMD2<Double>, roadTan: SIMD2<Double>, roadRight: SIMD2<Double>, curvature: Double
    ) {
        var e = evaluateCarPos(i, at: k)
        ensureCarFwd(i, at: k, eval: &e)
        return (e.xz, e.y, e.fwd, e.roadTan, e.roadRight, e.curvature)
    }

    // MARK: - Stage 6: Reconstruct Clean Geographic `DriverRecording`s

    private func appendReconstructedSamples(
        driver i: Int,
        origSamples: [PositionSample],
        range: ClosedRange<Int>,
        includeLeadingGap: Bool,
        delay: Double,
        options: RaceTrajectoryOptimizer.Options,
        outSamples: inout [PositionSample]
    ) {
        let n = count
        let nTicks = tickCount
        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let frameRef = frame
        let dtVal = dt
        let racingRaw = CarMode.racing.rawValue
        let pitRaw = CarMode.pitLane.rawValue
        let stationaryRaw = CarMode.stationary.rawValue
        let inactiveRaw = CarMode.inactive.rawValue

        for idx in range {
            let sample = origSamples[idx]

            // Insert smooth intermediate trajectory knots across BOTH short intervals (corners, passes,
            // ReplayMotion's 0.20 s spline grid) AND long red-flag/pit-queue gaps (`>= 4.0 s`) so parked
            // or slowly creeping cars never drift linearly through stationary rivals across sparse gaps!
            if options.insertGapSamples, idx > 0, (includeLeadingGap || idx > range.lowerBound), outSamples.count < 195_000 {
                let prev = origSamples[idx - 1]
                let gapDT = sample.time - prev.time
                if gapDT > 0.09 && prev.time >= delay {
                    let kMid = min(nTicks - 1, max(0, Int(((prev.time + gapDT * 0.5) / dtVal).rounded())))
                    let midCell = kMid &* n &+ i
                    let midFl = flagsPtr[midCell]
                    let mMid = midFl & 0x07
                    if gapDT < 4.0 && (mMid == racingRaw || mMid == pitRaw) {
                        let absCurv = mMid == racingRaw ? abs(frameRef.curvature(at: sPtr[midCell])) : 0.0
                        let isSharpCorner = absCurv > 0.020
                        let k0Span = min(nTicks - 1, max(0, Int((prev.time / dtVal).rounded())))
                        let k1Span = min(nTicks - 1, max(0, Int((sample.time / dtVal).rounded())))
                        let c0Span = k0Span &* n &+ i
                        let c1Span = k1Span &* n &+ i
                        let distSpan = mMid == racingRaw ? abs(sPtr[c1Span] - sPtr[c0Span]) : 0.0
                        let isPassing = ((midFl | flagsPtr[c0Span] | flagsPtr[c1Span]) & 0x08) != 0
                        let triggerGap: Double
                        let targetStep: Double
                        if isSharpCorner {
                            triggerGap = 0.09; targetStep = 0.08
                        } else if distSpan > 10.0 && absCurv > 0.005 {
                            triggerGap = 0.11; targetStep = 0.09
                        } else if isPassing || mMid == pitRaw || absCurv > 0.003 {
                            triggerGap = 0.22; targetStep = 0.19
                        } else {
                            // Solo dry/straightaway cruising on Layer 0 needs far fewer redundant knots.
                            triggerGap = 0.65; targetStep = 0.50
                        }
                        if gapDT > triggerGap {
                            let steps = Int(ceil(gapDT / targetStep))
                            if steps >= 2 {
                                for step in 1..<steps {
                                    let tMid = prev.time + gapDT * Double(step) / Double(steps)
                                    let frac = Double(step) / Double(steps)
                                    let geo = sampleGeoAndHeading(driver: i, at: tMid, fallback: prev, edgeMargin: options.edgeMargin)
                                    let interpSpeed: Double? = if let a = prev.speedKPH, let b = sample.speedKPH {
                                        a + (b - a) * frac
                                    } else {
                                        prev.speedKPH ?? sample.speedKPH
                                    }
                                    outSamples.append(PositionSample(
                                        time: tMid,
                                        latitude: geo.point.latitude,
                                        longitude: geo.point.longitude,
                                        heading: geo.heading,
                                        speedKPH: interpSpeed,
                                        racePosition: prev.racePosition,
                                        gapToLeader: (prev.gapToLeader != nil && sample.gapToLeader != nil)
                                            ? prev.gapToLeader! + (sample.gapToLeader! - prev.gapToLeader!) * frac
                                            : prev.gapToLeader,
                                        throttle: (prev.throttle != nil && sample.throttle != nil)
                                            ? prev.throttle! + (sample.throttle! - prev.throttle!) * frac
                                            : prev.throttle,
                                        brake: (prev.brake != nil && sample.brake != nil)
                                            ? prev.brake! + (sample.brake! - prev.brake!) * frac
                                            : prev.brake,
                                        drs: prev.drs,
                                        gear: prev.gear,
                                        rpm: prev.rpm
                                    ))
                                }
                            }
                        }
                    } else if gapDT >= 4.0 && (mMid == racingRaw || mMid == pitRaw || mMid == stationaryRaw) {
                        // Long red-flag / pit-queue / telemetry dropout gap: emit knots following
                        // the resolved timeline (every 0.5 s while moving, or 2.0 s while stationary)
                        // so linear interpolation never drags a car through a stopped rival!
                        let stepSec = mMid == racingRaw ? 0.25 : 1.0
                        let maxExtra = min(1200, max(0, 195_000 - outSamples.count))
                        let steps = min(maxExtra, Int(ceil(gapDT / stepSec)))
                        if steps >= 2 {
                            for step in 1..<steps {
                                let tMid = prev.time + gapDT * Double(step) / Double(steps)
                                let frac = Double(step) / Double(steps)
                                let kStep = min(nTicks - 1, max(0, Int((tMid / dtVal).rounded())))
                                if (flagsPtr[kStep &* n &+ i] & 0x07) == inactiveRaw { continue }
                                let geo = sampleGeoAndHeading(driver: i, at: tMid, fallback: prev, edgeMargin: options.edgeMargin)
                                let interpSpeed: Double? = if let a = prev.speedKPH, let b = sample.speedKPH {
                                    a + (b - a) * frac
                                } else {
                                    prev.speedKPH ?? sample.speedKPH
                                }
                                outSamples.append(PositionSample(
                                    time: tMid,
                                    latitude: geo.point.latitude,
                                    longitude: geo.point.longitude,
                                    heading: geo.heading,
                                    speedKPH: interpSpeed,
                                    racePosition: prev.racePosition,
                                    gapToLeader: (prev.gapToLeader != nil && sample.gapToLeader != nil)
                                        ? prev.gapToLeader! + (sample.gapToLeader! - prev.gapToLeader!) * frac
                                        : prev.gapToLeader,
                                    throttle: prev.throttle,
                                    brake: prev.brake,
                                    drs: prev.drs,
                                    gear: prev.gear,
                                    rpm: prev.rpm
                                ))
                            }
                        }
                    }
                }
            }

            let geo = sampleGeoAndHeading(driver: i, at: sample.time, fallback: sample, edgeMargin: options.edgeMargin)
            outSamples.append(PositionSample(
                time: sample.time,
                latitude: geo.point.latitude,
                longitude: geo.point.longitude,
                heading: geo.heading,
                speedKPH: sample.speedKPH,
                racePosition: sample.racePosition,
                gapToLeader: sample.gapToLeader,
                throttle: sample.throttle,
                brake: sample.brake,
                drs: sample.drs,
                gear: sample.gear,
                rpm: sample.rpm
            ))
        }
    }

    private static func findExactTimeIndex(_ samples: [PositionSample], limit: Int, time target: Double) -> Int? {
        var lo = 0
        var hi = limit - 1
        while lo <= hi {
            let mid = (lo + hi) >> 1
            let t = samples[mid].time
            if t == target { return mid }
            if t < target { lo = mid + 1 } else { hi = mid - 1 }
        }
        return nil
    }

    private func reconstructDriverWindowed(
        driver i: Int,
        rec: DriverRecording,
        existingSamples: [PositionSample],
        dirtyTickRanges: [ClosedRange<Int>],
        replayDuration: Double,
        options: RaceTrajectoryOptimizer.Options
    ) -> [PositionSample]? {
        let origSamples = rec.samples
        guard origSamples.count >= 2, !dirtyTickRanges.isEmpty, existingSamples.count < 180_000 else { return nil }
        guard let logicalLast = Self.findExactTimeIndex(existingSamples, limit: existingSamples.count, time: origSamples[origSamples.count - 1].time) else {
            return nil
        }
        let logicalCount = logicalLast + 1

        // Map each dirty tick window to an original-sample index window with >= 1 untouched margin sample on both sides.
        var origRanges: [ClosedRange<Int>] = []
        origRanges.reserveCapacity(dirtyTickRanges.count)
        for tr in dirtyTickRanges {
            let tLo = Double(tr.lowerBound) * dt
            let tHi = Double(tr.upperBound) * dt

            let origStart: Int
            if tr.lowerBound <= 0 || origSamples[0].time >= tLo {
                origStart = 0
            } else {
                var lo = 0
                var hi = origSamples.count - 1
                while lo < hi {
                    let mid = (lo + hi + 1) >> 1
                    if origSamples[mid].time < tLo { lo = mid } else { hi = mid - 1 }
                }
                origStart = max(0, lo - 1)
            }

            let origEnd: Int
            if origSamples[origSamples.count - 1].time <= tHi {
                origEnd = origSamples.count - 1
            } else {
                var lo = 0
                var hi = origSamples.count - 1
                while lo < hi {
                    let mid = (lo + hi) >> 1
                    if origSamples[mid].time > tHi { hi = mid } else { lo = mid + 1 }
                }
                origEnd = min(origSamples.count - 1, lo + 1)
            }

            if let last = origRanges.last, origStart <= last.upperBound + 1 {
                origRanges[origRanges.count - 1] = last.lowerBound...max(last.upperBound, origEnd)
            } else {
                origRanges.append(origStart...origEnd)
            }
        }

        let coveredOrig = origRanges.reduce(0) { $0 + ($1.upperBound - $1.lowerBound + 1) }
        if coveredOrig * 5 > origSamples.count * 3 {
            return nil
        }

        let delay = rec.movingStartDelay
        var newSamples: [PositionSample] = []
        newSamples.reserveCapacity(existingSamples.count + 64)
        var exCursor = 0
        var firstExStart = Int.max

        for origRange in origRanges {
            guard let exStart = Self.findExactTimeIndex(existingSamples, limit: logicalCount, time: origSamples[origRange.lowerBound].time),
                  let exEnd = Self.findExactTimeIndex(existingSamples, limit: logicalCount, time: origSamples[origRange.upperBound].time),
                  exStart >= exCursor, exEnd >= exStart else {
                return nil
            }
            if exStart < firstExStart { firstExStart = exStart }
            if exStart > exCursor {
                newSamples.append(contentsOf: existingSamples[exCursor..<exStart])
            }
            var patch: [PositionSample] = []
            patch.reserveCapacity((exEnd - exStart + 1) + 32)
            appendReconstructedSamples(
                driver: i,
                origSamples: origSamples,
                range: origRange,
                includeLeadingGap: false,
                delay: delay,
                options: options,
                outSamples: &patch
            )
            if origRange.lowerBound == 0 && delay > 0 && patch.count >= 2 {
                let s1 = patch[1]
                let s0 = patch[0]
                patch[0] = PositionSample(
                    time: s0.time, latitude: s1.latitude, longitude: s1.longitude,
                    heading: s1.heading, speedKPH: s0.speedKPH, racePosition: s0.racePosition,
                    gapToLeader: s0.gapToLeader, throttle: s0.throttle, brake: s0.brake,
                    drs: s0.drs, gear: s0.gear, rpm: s0.rpm
                )
            }
            let prevPt: GeoPoint? = exStart > 0 ? existingSamples[exStart - 1].point : nil
            let nextPt: GeoPoint? = exEnd + 1 < logicalCount ? existingSamples[exEnd + 1].point : nil
            recomputeHeadingsSlice(&patch, prevPoint: prevPt, nextPoint: nextPt)
            newSamples.append(contentsOf: patch)
            exCursor = exEnd + 1
        }
        if exCursor < logicalCount {
            newSamples.append(contentsOf: existingSamples[exCursor..<logicalCount])
        }

        let logicalNewCount = newSamples.count
        if origRanges[0].lowerBound == 0
            || (firstExStart < logicalCount
                && simd_distance_squared(frame.geoToXZ(existingSamples[firstExStart].point), frame.geoToXZ(existingSamples[0].point)) <= 0.25) {
            backfillOpeningHeading(&newSamples, count: logicalNewCount)
        }

        if let parkXZ = retiredParkPoint[i], let last = newSamples.last, last.time + 0.50 < replayDuration {
            let parkGeo = frame.xzToGeo(parkXZ)
            for dtPark in [0.10, 0.30] {
                newSamples.append(PositionSample(
                    time: last.time + dtPark,
                    latitude: parkGeo.latitude,
                    longitude: parkGeo.longitude,
                    heading: last.heading,
                    speedKPH: 0,
                    racePosition: last.racePosition,
                    gapToLeader: last.gapToLeader,
                    throttle: 0,
                    brake: 0,
                    drs: nil,
                    gear: 0,
                    rpm: 0
                ))
            }
        }
        return newSamples
    }

    func reconstructRecordings(
        from replay: RaceReplay,
        options: RaceTrajectoryOptimizer.Options,
        onlyDrivers: Set<Int>? = nil,
        existing: [DriverRecording]? = nil,
        dirtyTickRanges: [ClosedRange<Int>]? = nil
    ) -> [DriverRecording] {
        let n = count
        let frameRef = frame
        let parkPoints = retiredParkPoint
        let recs = replay.recordings
        let duration = replay.duration

        var driversToBuild: [Int] = []
        driversToBuild.reserveCapacity(n)
        for i in 0..<n {
            if let onlyDrivers, let existing, !onlyDrivers.contains(i), i < existing.count {
                continue
            }
            driversToBuild.append(i)
        }

        let built: [DriverRecording] = ParallelExec.parallelMap(driversToBuild.count) { buildIdx in
            let i = driversToBuild[buildIdx]
            let rec = recs[i]
            if let dirtyTickRanges, let existing, i < existing.count,
               let spliced = self.reconstructDriverWindowed(
                   driver: i,
                   rec: rec,
                   existingSamples: existing[i].samples,
                   dirtyTickRanges: dirtyTickRanges,
                   replayDuration: duration,
                   options: options
               ) {
                return DriverRecording(
                    driver: rec.driver,
                    samples: spliced,
                    gridPosition: rec.gridPosition,
                    stints: rec.stints,
                    pitStops: rec.pitStops
                )
            }

            let delay = rec.movingStartDelay
            let origSamples = rec.samples

            // Build target timestamp list: preserve every original sample timestamp and optionally
            // fill moving on-track gaps > 0.45 s so passing arcs and corners stay crisp.
            var outSamples: [PositionSample] = []
            outSamples.reserveCapacity(origSamples.count)

            if !origSamples.isEmpty {
                self.appendReconstructedSamples(
                    driver: i,
                    origSamples: origSamples,
                    range: 0...(origSamples.count - 1),
                    includeLeadingGap: true,
                    delay: delay,
                    options: options,
                    outSamples: &outSamples
                )
            }

            // Preserve `movingStartDelay` invariant (`samples[0].point == samples[1].point`).
            if delay > 0 && outSamples.count >= 2 {
                let s1 = outSamples[1]
                let s0 = outSamples[0]
                outSamples[0] = PositionSample(
                    time: s0.time,
                    latitude: s1.latitude,
                    longitude: s1.longitude,
                    heading: s1.heading,
                    speedKPH: s0.speedKPH,
                    racePosition: s0.racePosition,
                    gapToLeader: s0.gapToLeader,
                    throttle: s0.throttle,
                    brake: s0.brake,
                    drs: s0.drs,
                    gear: s0.gear,
                    rpm: s0.rpm
                )
            }

            // Recompute clean tangent headings along moving spans and stabilize stationary headings.
            self.recomputeHeadings(&outSamples)

            // If this driver retired early (`endTime < raceDuration - 45 s` while field raced on),
            // append two stationary off-circuit park samples separated by > 60 m (`isDiscontinuity == true`)
            // so `DriverRecording.position(at:)` / `ReplayMotion` cleanly takes the car off-circuit
            // instead of leaving a ghost obstacle clamped on the racing line for the rest of the race.
            if let parkXZ = parkPoints[i], let last = outSamples.last, last.time + 0.50 < duration {
                let parkGeo = frameRef.xzToGeo(parkXZ)
                for dtPark in [0.10, 0.30] {
                    outSamples.append(PositionSample(
                        time: last.time + dtPark,
                        latitude: parkGeo.latitude,
                        longitude: parkGeo.longitude,
                        heading: last.heading,
                        speedKPH: 0,
                        racePosition: last.racePosition,
                        gapToLeader: last.gapToLeader,
                        throttle: 0,
                        brake: 0,
                        drs: nil,
                        gear: 0,
                        rpm: 0
                    ))
                }
            }

            return DriverRecording(
                driver: rec.driver,
                samples: outSamples,
                gridPosition: rec.gridPosition,
                stints: rec.stints,
                pitStops: rec.pitStops
            )
        }

        if driversToBuild.count == n {
            return built
        }
        var result = existing ?? []
        if result.count < n {
            var assembled: [DriverRecording] = []
            assembled.reserveCapacity(n)
            var bIdx = 0
            for i in 0..<n {
                if let onlyDrivers, let existing, !onlyDrivers.contains(i), i < existing.count {
                    assembled.append(existing[i])
                } else {
                    assembled.append(built[bIdx])
                    bIdx += 1
                }
            }
            return assembled
        }
        for (bIdx, drvIdx) in driversToBuild.enumerated() {
            result[drvIdx] = built[bIdx]
        }
        return result
    }

    // MARK: - Stage 7: Closed-Loop `ReplayMotion` Spline Refinement

    /// Evaluates the reconstructed trajectories through `ReplayMotion` (`preparingMotion()` ->
    /// `MiamiRoad.locateFast`) at 5 Hz plus adaptive 60 Hz sub-stepping when cars are close,
    /// surgically repairing any residual spline-induced OBB overlaps or kerb/pit-taper
    /// excursions (`|line| > hw - 0.96`) and rebuilding only affected drivers & dirty sample windows.
    func refineAgainstPlaybackSplines(
        recordings: [DriverRecording],
        baseReplay: RaceReplay,
        road: MiamiRoad,
        currentMaxLonShift: Double,
        options: RaceTrajectoryOptimizer.Options
    ) throws -> (recordings: [DriverRecording], preparedRecordings: [DriverRecording], addedAdjustments: Int, maxLonShift: Double) {
        var currentRecs = recordings
        var addedAdj = 0
        var maxLon = currentMaxLonShift
        let L = frame.lapLength
        let n = count
        let nTicks = tickCount
        let duration = baseReplay.duration
        guard n >= 1, duration > 0 else { return (currentRecs, currentRecs, 0, maxLon) }
        precondition(n <= 64, "Stage 7 bitmask expects <= 64 drivers.")

        // Fit ReplayMotion ONCE up front in parallel on P-cores; subsequent rounds incrementally refit ONLY dirtyDrivers.
        let circuitPoints = baseReplay.circuit
        var preparedRecs = ParallelExec.parallelMap(n) { i in
            currentRecs[i].preparingMotion(circuit: circuitPoints, optimizedTrajectory: true)
        }

        let flagsPtr = flagsBuf
        let sPtr = sBuf
        let sBasePtr = sBaseBuf
        let dPtr = dBuf
        let speedPtr = speedMPSBuf
        let pitArcPtr = pitArcBuf
        let pitLatPtr = pitLatBuf
        let availArr = availableFrom
        let dtVal = dt
        let racingRaw = CarMode.racing.rawValue
        let stationaryRaw = CarMode.stationary.rawValue
        let pitRaw = CarMode.pitLane.rawValue
        let inactiveRaw = CarMode.inactive.rawValue

        // Check with a modest safety margin (+0.14 m length, +0.06 m width) over physical chassis
        // so 60 Hz CCD sub-ticks remain collision-free without crowding 3-wide packs into braking!
        let checkHL = (options.carLength + 0.14) * 0.5
        let checkHW = (options.carWidth + 0.06) * 0.5
        let broadRSq = pow(hypot(checkHL, checkHW) * 2.0 + 3.0, 2)
        let closeRadiusSq = 11.5 * 11.5
        let subBroadR = max(6.5, hypot(checkHL, checkHW) * 2.0 + 0.40)
        let subBroadRSq = subBroadR * subBroadR
        let minMovingSpeed = Float(6.0 / 3.6)
        let apronReach = road.pitHalfWidth + 4.5
        let apronReachSq = apronReach * apronReach
        let evalStep = dt // 0.20 s (5 Hz) + adaptive 60 Hz sub-steps on close intervals
        let evalTicks = max(1, Int(floor(duration / evalStep)) + 1)
        var scanTicks: [Int]? = nil // `nil` scans full race (round 0); subsequent rounds scan dirty windows only

        struct Stage7Chunk {
            let offTrackHits: [(car: Int, k: Int, line: Double, hw: Double)]
            let overlapHits: [(a: Int, b: Int, k: Int, lonPen: Double, latPen: Double)]
            let dirtyTicks: [Int]
        }

        let dummyKin = DriverRecording.Kinematics(point: GeoPoint(latitude: 0, longitude: 0), heading: 0, speedKPH: nil, yawRate: nil, hasMotionRange: false)

        for round in 0..<6 {
            try Task.checkCancellation()
            let recsSnap = preparedRecs
            let ticksToScan = scanTicks ?? Array(0..<evalTicks)
            let totalScan = ticksToScan.count
            let scanChunks = totalScan <= 2 ? 1 : min(totalScan, 96)

            // Scan 5 Hz `FastPose` + 60 Hz close-pair raw-XY broad-phase sub-steps in parallel across up to 96 chunks,
            // merging hits in exact ascending chunk order for 100% deterministic repair order.
            let chunkResults: [Stage7Chunk] = ParallelExec.parallelMap(scanChunks) { c in
                let startIdx = c * totalScan / scanChunks
                let endIdx = (c + 1) * totalScan / scanChunks
                var localOffTrack: [(car: Int, k: Int, line: Double, hw: Double)] = []
                var localOverlap: [(a: Int, b: Int, k: Int, lonPen: Double, latPen: Double)] = []
                var localDirty: [Int] = []

                var currPoses = [MiamiRoad.FastPose](repeating: .empty, count: n)
                var nextPoses = [MiamiRoad.FastPose](repeating: .empty, count: n)
                var currValid = [Bool](repeating: false, count: n)
                var nextValid = [Bool](repeating: false, count: n)
                var currCursors = [Int](repeating: 0, count: n)
                var nextCursors = [Int](repeating: 0, count: n)
                var subCursors = [Int](repeating: 0, count: n)
                var closeCars: [Int] = []
                closeCars.reserveCapacity(n)
                var closeMustLocate = [Bool](repeating: false, count: n)
                var subKin = [DriverRecording.Kinematics](repeating: dummyKin, count: n)
                var subRawXZ = [SIMD2<Double>](repeating: .zero, count: n)
                var subActive = [Bool](repeating: false, count: n)
                var subPoses = [MiamiRoad.FastPose](repeating: .empty, count: n)
                var subLocatedIndices: [Int] = []
                subLocatedIndices.reserveCapacity(n)

                @inline(__always)
                func locateAllAt(
                    _ t: Double,
                    cursors: inout [Int],
                    outPoses: inout [MiamiRoad.FastPose],
                    outValid: inout [Bool]
                ) {
                    let tNext = min(duration, t + evalStep)
                    var anyPit = false
                    for i in 0..<n {
                        if tNext < availArr[i] {
                            outValid[i] = false
                            continue
                        }
                        let kin = recsSnap[i].kinematics(at: t, hintSegment: &cursors[i])
                        let pose = road.locateFast(
                            point: kin.point,
                            heading: kin.heading,
                            speedKPH: kin.speedKPH,
                            yawRate: kin.yawRate,
                            fitted: kin.hasMotionRange
                        )
                        outPoses[i] = pose
                        outValid[i] = true
                        if pose.inPit { anyPit = true }
                    }
                    if anyPit {
                        road.applyPitAllowances(&outPoses, valid: outValid)
                    }
                }

                var hasPreloaded = false
                var preloadedTick = -1

                for scanPos in startIdx..<endIdx {
                    let tick = ticksToScan[scanPos]
                    let t = min(duration, Double(tick) * evalStep)
                    if hasPreloaded && preloadedTick == tick {
                        swap(&currPoses, &nextPoses)
                        swap(&currValid, &nextValid)
                        for i in 0..<n { currCursors[i] = nextCursors[i] }
                        hasPreloaded = false
                    } else {
                        locateAllAt(t, cursors: &currCursors, outPoses: &currPoses, outValid: &currValid)
                        hasPreloaded = false
                    }

                    let k = min(nTicks - 1, max(0, Int((t / dtVal).rounded())))
                    let canSubStep = tick + 1 < evalTicks
                    var closeMask: UInt64 = 0

                    // Combined 5 Hz off-track + OBB overlap + close-pair broad-phase scan (single O(N²) loop).
                    for i in 0..<n where currValid[i] && currPoses[i].onCircuit {
                        let p = currPoses[i]
                        let pPos = p.position
                        let activeI = t >= availArr[i]
                        if activeI && !p.inPit && p.speed > minMovingSpeed && abs(p.line) > p.width - 0.99 {
                            let onPitApron: Bool
                            if let pitFix = road.nearestPit(pPos) {
                                onPitApron = abs(pitFix.point.y - pPos.y) < 3.5 && pitFix.distance2 <= apronReachSq
                            } else {
                                onPitApron = false
                            }
                            if !onPitApron {
                                localOffTrack.append((i, k, Double(p.line), Double(p.width)))
                                localDirty.append(k)
                            }
                        }
                        let pX = Double(pPos.x), pZ = Double(pPos.z), pY = pPos.y
                        for j in (i + 1)..<n where currValid[j] && currPoses[j].onCircuit {
                            let q = currPoses[j]
                            let qPos = q.position
                            guard abs(pY - qPos.y) < 2.5 else { continue }
                            let dx = Double(qPos.x) - pX
                            let dz = Double(qPos.z) - pZ
                            let d2 = dx * dx + dz * dz
                            if canSubStep && d2 < closeRadiusSq {
                                closeMask |= (UInt64(1) << i) | (UInt64(1) << j)
                            }
                            guard activeI && t >= availArr[j] && d2 < broadRSq else { continue }
                            let ca = SIMD2<Double>(pX, pZ)
                            let cb = SIMD2<Double>(Double(qPos.x), Double(qPos.z))
                            let faRaw = SIMD2<Double>(Double(p.forward.x), Double(p.forward.z))
                            let fbRaw = SIMD2<Double>(Double(q.forward.x), Double(q.forward.z))
                            let faLen = simd_length(faRaw), fbLen = simd_length(fbRaw)
                            let fa = faLen > 1e-6 ? faRaw / faLen : SIMD2<Double>(0, -1)
                            let fb = fbLen > 1e-6 ? fbRaw / fbLen : SIMD2<Double>(0, -1)
                            let ra = SIMD2<Double>(-fa.y, fa.x)
                            if let pen = OBB2D.penetration(
                                centerA: ca, forwardA: fa,
                                centerB: cb, forwardB: fb,
                                roadForward: fa, roadRight: ra,
                                halfLength: checkHL, halfWidth: checkHW
                            ) {
                                localOverlap.append((i, j, k, pen.lon, pen.lat))
                                localDirty.append(k)
                            }
                        }
                    }

                    // Adaptive 60 Hz sub-stepping across `(t, t + 0.20)` ONLY for cars within 11.5 m of a rival,
                    // with raw-ReplayMotion broad-phase skipping `road.locateFast` when non-pit/non-kerb pairs are >= 6.5 m apart.
                    if canSubStep && closeMask != 0 {
                        let nextIsContiguous = (scanPos + 1 < endIdx && ticksToScan[scanPos + 1] == tick + 1)
                        if nextIsContiguous {
                            for i in 0..<n { nextCursors[i] = currCursors[i] }
                            let tNext = min(duration, Double(tick + 1) * evalStep)
                            locateAllAt(tNext, cursors: &nextCursors, outPoses: &nextPoses, outValid: &nextValid)
                            hasPreloaded = true
                            preloadedTick = tick + 1
                        }

                        closeCars.removeAll(keepingCapacity: true)
                        let kNext = min(nTicks - 1, k + 1)
                        var bits = closeMask
                        while bits != 0 {
                            let car = bits.trailingZeroBitCount
                            bits &= bits &- 1
                            let localIdx = closeCars.count
                            closeCars.append(car)
                            subCursors[car] = currCursors[car]
                            if nextIsContiguous {
                                let p0 = currPoses[car]
                                let p1Valid = nextValid[car]
                                let p1 = nextPoses[car]
                                closeMustLocate[localIdx] = p0.inPit || !p0.onCircuit || abs(p0.line) > p0.width - 1.5
                                    || !p1Valid || p1.inPit || !p1.onCircuit || abs(p1.line) > p1.width - 1.5
                                    || (flagsPtr[k &* n &+ car] & 0x07) == pitRaw
                                    || (flagsPtr[kNext &* n &+ car] & 0x07) == pitRaw
                            } else {
                                closeMustLocate[localIdx] = true
                            }
                        }
                        let closeCount = closeCars.count

                        for sub in 1...11 {
                            let tSub = min(duration, t + evalStep * Double(sub) / 12.0)
                            for idx in 0..<closeCount {
                                let car = closeCars[idx]
                                if tSub < availArr[car] {
                                    subActive[idx] = false
                                    continue
                                }
                                let kin = recsSnap[car].kinematics(at: tSub, hintSegment: &subCursors[car])
                                subKin[idx] = kin
                                subRawXZ[idx] = road.rawXZ(kin.point)
                                subActive[idx] = true
                            }

                            var needLocateMask: UInt64 = 0
                            for a in 0..<closeCount where subActive[a] {
                                let rawA = subRawXZ[a]
                                let mustA = closeMustLocate[a]
                                for b in (a + 1)..<closeCount where subActive[b] {
                                    if mustA || closeMustLocate[b] || simd_distance_squared(rawA, subRawXZ[b]) < subBroadRSq {
                                        needLocateMask |= (UInt64(1) << a) | (UInt64(1) << b)
                                    }
                                }
                            }
                            if needLocateMask == 0 { continue }

                            subLocatedIndices.removeAll(keepingCapacity: true)
                            var lBits = needLocateMask
                            while lBits != 0 {
                                let idx = lBits.trailingZeroBitCount
                                lBits &= lBits &- 1
                                let kin = subKin[idx]
                                let pose = road.locateFast(
                                    point: kin.point,
                                    heading: kin.heading,
                                    speedKPH: kin.speedKPH,
                                    yawRate: kin.yawRate,
                                    fitted: kin.hasMotionRange
                                )
                                if pose.onCircuit {
                                    subPoses[idx] = pose
                                    subLocatedIndices.append(idx)
                                }
                            }
                            let locCount = subLocatedIndices.count
                            guard locCount >= 2 else { continue }
                            let kSub = min(nTicks - 1, max(0, Int((tSub / dtVal).rounded())))
                            for la in 0..<locCount {
                                let a = subLocatedIndices[la]
                                let p = subPoses[a]
                                let pPos = p.position
                                let ca = SIMD2<Double>(Double(pPos.x), Double(pPos.z))
                                let iCar = closeCars[a]
                                for lb in (la + 1)..<locCount {
                                    let b = subLocatedIndices[lb]
                                    let q = subPoses[b]
                                    let qPos = q.position
                                    guard abs(pPos.y - qPos.y) < 2.5 else { continue }
                                    let cb = SIMD2<Double>(Double(qPos.x), Double(qPos.z))
                                    guard simd_distance_squared(ca, cb) < broadRSq else { continue }
                                    let faRaw = SIMD2<Double>(Double(p.forward.x), Double(p.forward.z))
                                    let fbRaw = SIMD2<Double>(Double(q.forward.x), Double(q.forward.z))
                                    let faLen = simd_length(faRaw), fbLen = simd_length(fbRaw)
                                    let fa = faLen > 1e-6 ? faRaw / faLen : SIMD2<Double>(0, -1)
                                    let fb = fbLen > 1e-6 ? fbRaw / fbLen : SIMD2<Double>(0, -1)
                                    let ra = SIMD2<Double>(-fa.y, fa.x)
                                    if let pen = OBB2D.penetration(
                                        centerA: ca, forwardA: fa,
                                        centerB: cb, forwardB: fb,
                                        roadForward: fa, roadRight: ra,
                                        halfLength: checkHL, halfWidth: checkHW
                                    ) {
                                        localOverlap.append((iCar, closeCars[b], kSub, pen.lon, pen.lat))
                                        localDirty.append(kSub)
                                    }
                                }
                            }
                        }
                    }
                }

                return Stage7Chunk(offTrackHits: localOffTrack, overlapHits: localOverlap, dirtyTicks: localDirty)
            }

            var dirtyDrivers = Set<Int>()
            var dirtyTickSet = Set<Int>()
            var offTrackHits: [(car: Int, k: Int, line: Double, hw: Double)] = []
            var overlapHits: [(a: Int, b: Int, k: Int, lonPen: Double, latPen: Double)] = []
            for ch in chunkResults {
                if !ch.offTrackHits.isEmpty { offTrackHits.append(contentsOf: ch.offTrackHits) }
                if !ch.overlapHits.isEmpty { overlapHits.append(contentsOf: ch.overlapHits) }
                for dk in ch.dirtyTicks { dirtyTickSet.insert(dk) }
            }

            if offTrackHits.isEmpty && overlapHits.isEmpty {
                break
            }

            // 1. Repair spline kerb/edge & pit-taper excursions smoothly inward across `±2` ticks.
            var mutatedTicks = Set<Int>()
            var seenOff = Set<Int>()
            for hit in offTrackHits {
                let key = hit.k * n + hit.car
                guard seenOff.insert(key).inserted else { continue }
                let i = hit.car
                let excess = abs(hit.line) - (hit.hw - 1.25)
                guard excess > 0 else { continue }
                let pull = min(2.2, excess + 0.35)
                let sign: Double = hit.line >= 0 ? -1.0 : 1.0
                let wStart = max(0, hit.k - 2)
                let wEnd = min(nTicks - 1, hit.k + 2)
                for m in wStart...wEnd {
                    let mCell = m &* n &+ i
                    let mRaw = flagsPtr[mCell] & 0x07
                    if mRaw == pitRaw {
                        let pPit = frame.evaluatePit(at: pitArcPtr[mCell], lateral: pitLatPtr[mCell])
                        let proj = frame.project(pPit.xz, headingDeg: Self.headingDeg(from: pPit.tangent), hintStation: nil)
                        let mainHW = frame.halfWidths[proj.station]
                        let spdKPH = speedPtr[mCell] * 3.6
                        let capturedAsMain = abs(pPit.y - proj.y) <= 4.0 && (
                            proj.distSq <= pow(mainHW + 0.60, 2)
                            || (spdKPH > 150.0 && proj.distSq <= pow(mainHW + 3.4, 2))
                        )
                        if m == hit.k || capturedAsMain {
                            let refS = (m > 0 && (flagsPtr[(m - 1) &* n &+ i] & 0x07) == racingRaw) ? sPtr[(m - 1) &* n &+ i]
                                : ((m + 1 < nTicks && (flagsPtr[(m + 1) &* n &+ i] & 0x07) == racingRaw) ? sPtr[(m + 1) &* n &+ i] : sPtr[mCell])
                            let unwrapped = refS + TrackFrame.wrappedDelta(proj.s - refS, length: L)
                            flagsPtr[mCell] = racingRaw | 0x08
                            sPtr[mCell] = unwrapped
                            dPtr[mCell] = frame.clampLateral(proj.lateral, at: unwrapped, edgeMargin: options.edgeMargin)
                            mutatedTicks.insert(m)
                        }
                    } else if mRaw == racingRaw {
                        let w = m == hit.k ? 1.0 : Self.smoothstep(1.0 - Double(abs(m - hit.k)) / 3.0)
                        dPtr[mCell] = frame.clampLateral(dPtr[mCell] + sign * pull * w, at: sPtr[mCell], edgeMargin: options.edgeMargin)
                        flagsPtr[mCell] |= 0x08
                        mutatedTicks.insert(m)
                    }
                }
                dirtyDrivers.insert(i)
                addedAdj += 1
            }

            // 2. Repair spline-level overlaps (deduplicated per `(pair, k)`).
            var seenOverlap = Set<Int>()
            for hit in overlapHits {
                let lo = min(hit.a, hit.b), hi = max(hit.a, hit.b)
                let dedup = (hit.k * n + lo) * n + hi
                guard seenOverlap.insert(dedup).inserted else { continue }
                let i = hit.a, j = hit.b, k = hit.k
                let row = k &* n
                let iCell = row &+ i
                let jCell = row &+ j
                let mI = flagsPtr[iCell] & 0x07
                let mJ = flagsPtr[jCell] & 0x07
                if mI == inactiveRaw || mJ == inactiveRaw { continue }

                if mI == pitRaw && mJ == pitRaw {
                    let front = pitArcPtr[iCell] >= pitArcPtr[jCell] ? i : j
                    let back = front == i ? j : i
                    let push = min(3.2, max(0.55, hit.lonPen + 0.45))
                    let wStart = max(0, k - 1), wEnd = min(nTicks - 1, k + 1)
                    for m in wStart...wEnd {
                        let bCell = m &* n &+ back
                        guard (flagsPtr[bCell] & 0x07) == pitRaw else { continue }
                        if pitArcPtr[bCell] >= push {
                            pitArcPtr[bCell] -= push
                        } else {
                            let deficit = push - pitArcPtr[bCell]
                            pitArcPtr[bCell] = 0
                            let fCell = m &* n &+ front
                            if (flagsPtr[fCell] & 0x07) == pitRaw {
                                pitArcPtr[fCell] = min(frame.pitLength, pitArcPtr[fCell] + deficit)
                                dirtyDrivers.insert(front)
                            }
                        }
                        mutatedTicks.insert(m)
                    }
                    for m in stride(from: wEnd, through: 1, by: -1) {
                        let curB = m &* n &+ back
                        let prevB = (m - 1) &* n &+ back
                        guard (flagsPtr[curB] & 0x07) == pitRaw && (flagsPtr[prevB] & 0x07) == pitRaw else { continue }
                        if pitArcPtr[prevB] > pitArcPtr[curB] {
                            pitArcPtr[prevB] = pitArcPtr[curB]
                            dirtyTickSet.insert(m - 1)
                            mutatedTicks.insert(m - 1)
                        } else if m < wStart {
                            break
                        }
                    }
                    dirtyDrivers.insert(back)
                    addedAdj += 1
                    continue
                }
                if mI == pitRaw || mJ == pitRaw {
                    let pitCar = mI == pitRaw ? i : j
                    let mainCar = pitCar == i ? j : i
                    let ePit = evaluateCar(pitCar, at: k)
                    let eMain = evaluateCar(mainCar, at: k)
                    let mainBehind = simd_dot(eMain.xz - ePit.xz, eMain.roadTan) <= 0
                    let push = min(3.2, max(0.65, hit.lonPen + 0.50))
                    let wStart = max(0, k - 2), wEnd = min(nTicks - 1, k + 2)
                    if mainBehind && (flagsPtr[row &+ mainCar] & 0x07) == racingRaw {
                        for m in wStart...wEnd {
                            let mCell = m &* n &+ mainCar
                            let mFl = flagsPtr[mCell]
                            guard (mFl & 0x07) == racingRaw else { continue }
                            let w = m == k ? 1.0 : 0.65
                            sPtr[mCell] -= push * w
                            if (mFl & 0x08) == 0 {
                                dPtr[mCell] = frame.clampedRacingLineOffset(at: sPtr[mCell], edgeMargin: options.edgeMargin)
                            } else {
                                dPtr[mCell] = frame.clampLateral(dPtr[mCell], at: sPtr[mCell], edgeMargin: options.edgeMargin)
                            }
                            mutatedTicks.insert(m)
                        }
                        dirtyDrivers.insert(mainCar)
                    } else {
                        for m in wStart...wEnd {
                            let pCell = m &* n &+ pitCar
                            let pm = flagsPtr[pCell] & 0x07
                            if pm == pitRaw {
                                pitArcPtr[pCell] = max(0, pitArcPtr[pCell] - push)
                                mutatedTicks.insert(m)
                            } else if pm == racingRaw {
                                sPtr[pCell] -= push
                                mutatedTicks.insert(m)
                            }
                        }
                        dirtyDrivers.insert(pitCar)
                    }
                    addedAdj += 1
                    continue
                }

                let gap = TrackFrame.wrappedDelta(sPtr[jCell] - sPtr[iCell], length: L)
                let back = gap >= 0 ? i : j
                let front = back == i ? j : i
                let backCell = row &+ back
                let frontCell = row &+ front
                let bBack = frame.safeBounds(at: sPtr[backCell], edgeMargin: options.edgeMargin)
                let bFront = frame.safeBounds(at: sPtr[frontCell], edgeMargin: options.edgeMargin)
                let canSpreadLat = round < 4
                    && abs(gap) < 3.8
                    && (flagsPtr[backCell] & 0x07) == racingRaw && (flagsPtr[frontCell] & 0x07) == racingRaw
                    && abs(dPtr[backCell] - dPtr[frontCell]) > 0.9
                    && (min(bBack.max, bFront.max) - max(bBack.min, bFront.min)) >= options.solverWidth + 0.35

                if canSpreadLat {
                    let dir: Double = dPtr[backCell] >= dPtr[frontCell] ? 1.0 : -1.0
                    let need = min(1.2, hit.latPen + 0.35)
                    let wStart = max(0, k - 2), wEnd = min(nTicks - 1, k + 2)
                    for m in wStart...wEnd {
                        let w = m == k ? 1.0 : Self.smoothstep(1.0 - Double(abs(m - k)) / 3.0)
                        var changedHere = false
                        let bCell = m &* n &+ back
                        if (flagsPtr[bCell] & 0x07) == racingRaw {
                            dPtr[bCell] = frame.clampLateral(dPtr[bCell] + dir * need * 0.6 * w, at: sPtr[bCell], edgeMargin: options.edgeMargin)
                            flagsPtr[bCell] |= 0x08
                            changedHere = true
                        }
                        let fCell = m &* n &+ front
                        if (flagsPtr[fCell] & 0x07) == racingRaw {
                            dPtr[fCell] = frame.clampLateral(dPtr[fCell] - dir * need * 0.4 * w, at: sPtr[fCell], edgeMargin: options.edgeMargin)
                            flagsPtr[fCell] |= 0x08
                            changedHere = true
                        }
                        if changedHere { mutatedTicks.insert(m) }
                    }
                    dirtyDrivers.insert(back)
                    dirtyDrivers.insert(front)
                    addedAdj += 1
                } else {
                    let curv = frame.curvature(at: sPtr[backCell])
                    let scale = max(0.38, 1.0 - curv * dPtr[backCell])
                    let push = min(3.2, max(0.65, (hit.lonPen + 0.45) / scale))
                    if (flagsPtr[backCell] & 0x07) == stationaryRaw {
                        let wStart = max(0, k - 2), wEnd = min(nTicks - 1, k + 2)
                        for m in wStart...wEnd {
                            let bCell = m &* n &+ back
                            guard (flagsPtr[bCell] & 0x07) == stationaryRaw else { continue }
                            sPtr[bCell] -= push
                            dPtr[bCell] = frame.clampLateral(dPtr[bCell], at: sPtr[bCell], edgeMargin: options.edgeMargin)
                            mutatedTicks.insert(m)
                        }
                    } else {
                        let wStart = max(0, k - 1), wEnd = min(nTicks - 1, k + 1)
                        for m in wStart...wEnd {
                            let bCell = m &* n &+ back
                            let bFl = flagsPtr[bCell]
                            guard (bFl & 0x07) == racingRaw else { continue }
                            let w = m == k ? 1.0 : 0.65
                            sPtr[bCell] -= push * w
                            if (bFl & 0x08) == 0 {
                                dPtr[bCell] = frame.clampedRacingLineOffset(at: sPtr[bCell], edgeMargin: options.edgeMargin)
                            } else {
                                dPtr[bCell] = frame.clampLateral(dPtr[bCell], at: sPtr[bCell], edgeMargin: options.edgeMargin)
                            }
                            maxLon = max(maxLon, abs(sPtr[bCell] - sBasePtr[bCell]))
                            mutatedTicks.insert(m)
                        }
                        for m in stride(from: wEnd, through: 1, by: -1) {
                            let curB = m &* n &+ back
                            let prevB = (m - 1) &* n &+ back
                            let prevFl = flagsPtr[prevB]
                            guard (flagsPtr[curB] & 0x07) == racingRaw && (prevFl & 0x07) == racingRaw else { continue }
                            let baseStep = max(0.0, sBasePtr[curB] - sBasePtr[prevB])
                            let minStep = min(0.25, max(0.03, baseStep * 0.25))
                            let cap = sPtr[curB] - minStep
                            if sPtr[prevB] > cap + 1e-4 {
                                sPtr[prevB] = cap
                                if (prevFl & 0x08) == 0 {
                                    dPtr[prevB] = frame.clampedRacingLineOffset(at: cap, edgeMargin: options.edgeMargin)
                                } else {
                                    dPtr[prevB] = frame.clampLateral(dPtr[prevB], at: cap, edgeMargin: options.edgeMargin)
                                }
                                maxLon = max(maxLon, abs(cap - sBasePtr[prevB]))
                                dirtyTickSet.insert(m - 1)
                                mutatedTicks.insert(m - 1)
                            } else if m < wStart {
                                break
                            }
                        }
                    }
                    dirtyDrivers.insert(back)
                    addedAdj += 1
                }
            }

            if dirtyDrivers.isEmpty { break }
            var enforceTicks = Set<Int>()
            enforceTicks.reserveCapacity(mutatedTicks.count * 5)
            for m in mutatedTicks {
                let lo = max(0, m - 2)
                let hi = min(nTicks - 1, m + 2)
                for u in lo...hi { enforceTicks.insert(u) }
            }
            enforceFinalZeroOverlapGuarantee(
                options: options,
                dirtyDrivers: &dirtyDrivers,
                dirtyTicks: &dirtyTickSet,
                maxPasses: 20,
                restrictToTicks: enforceTicks
            )

            // Build sorted disjoint dirty tick windows (`±8` ticks covers `±4` passingParked + PCHIP ±2 + margin)
            // so `reconstructRecordings` splices ONLY mutated sample windows instead of rebuilding all 41k samples.
            let sortedDirtyTicks = dirtyTickSet.sorted()
            var dirtyRanges: [ClosedRange<Int>] = []
            for k in sortedDirtyTicks {
                let lo = max(0, k - 8)
                let hi = min(nTicks - 1, k + 8)
                if let last = dirtyRanges.last, lo <= last.upperBound + 1 {
                    dirtyRanges[dirtyRanges.count - 1] = last.lowerBound...max(last.upperBound, hi)
                } else {
                    dirtyRanges.append(lo...hi)
                }
            }

            currentRecs = reconstructRecordings(
                from: baseReplay,
                options: options,
                onlyDrivers: dirtyDrivers,
                existing: currentRecs,
                dirtyTickRanges: dirtyRanges.isEmpty ? nil : dirtyRanges
            )

            // Incrementally refit `ReplayMotion` ONLY for `dirtyDrivers` (parallelized across P-cores).
            if round < 5 {
                let dirtyList = dirtyDrivers.sorted()
                let refitted = ParallelExec.parallelMap(dirtyList.count) { idx in
                    currentRecs[dirtyList[idx]].preparingMotion(circuit: circuitPoints, optimizedTrajectory: true)
                }
                for (idx, drv) in dirtyList.enumerated() {
                    preparedRecs[drv] = refitted[idx]
                }
            } else {
                for i in dirtyDrivers {
                    preparedRecs[i] = currentRecs[i]
                }
            }

            // Build narrow dirty scan window (`±18` ticks = `±3.6 s`) for fast subsequent convergence rounds.
            var expanded = Set<Int>()
            for k in dirtyTickSet {
                let lo = max(0, k - 18)
                let hi = min(evalTicks - 1, k + 18)
                for m in lo...hi { expanded.insert(m) }
            }
            scanTicks = expanded.sorted()
        }

        return (currentRecs, preparedRecs, addedAdj, maxLon)
    }

    private func sampleGeoAndHeading(
        driver i: Int,
        at time: Double,
        fallback: PositionSample,
        edgeMargin: Double
    ) -> (point: GeoPoint, heading: Double) {
        let n = count
        let u = min(Double(tickCount - 1), max(0.0, time / dt))
        let k0 = min(tickCount - 2, max(0, Int(floor(u))))
        let k1 = k0 + 1
        let f = min(1.0, max(0.0, u - Double(k0)))
        let c0 = k0 &* n &+ i
        let c1 = k1 &* n &+ i
        let m0 = getMode(i, k0)
        let m1 = getMode(i, k1)

        if m0 == .inactive && m1 == .inactive {
            return (fallback.point, fallback.heading)
        }
        // Handle start-of-recording (`movingStartDelay`) and end-of-recording (`t > endTimes[i]`)
        // boundaries cleanly without ever interpolating toward `.inactive`'s `.zero` coordinates!
        if m0 != .inactive && m1 == .inactive {
            switch m0 {
            case .pitLane:
                let prevArc = k0 > 0 && getMode(i, k0 - 1) == .pitLane ? pitArcBuf[(k0 - 1) &* n &+ i] : pitArcBuf[c0]
                let arc = min(frame.pitLength, pitArcBuf[c0] + max(0.0, pitArcBuf[c0] - prevArc) * f)
                let p = frame.evaluatePit(at: arc, lateral: pitLatBuf[c0])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .racing, .stationary, .retiredShoulder:
                let prevS = (k0 > 0 && getMode(i, k0 - 1) == .racing) ? sBuf[(k0 - 1) &* n &+ i] : sBuf[c0]
                let stepS = m0 == .racing ? max(0.0, sBuf[c0] - prevS) : 0.0
                let sVal = sBuf[c0] + stepS * f
                if m0 != .retiredShoulder {
                    let p = frame.clampAndEvaluate(s: sVal, d: dBuf[c0], edgeMargin: edgeMargin)
                    return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
                }
                let p = frame.evaluate(s: sVal, lateral: dBuf[c0])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .inactive:
                return (fallback.point, fallback.heading)
            }
        }
        if m0 == .inactive && m1 != .inactive {
            switch m1 {
            case .pitLane:
                let nextArc = (k1 + 1 < tickCount && getMode(i, k1 + 1) == .pitLane) ? pitArcBuf[(k1 + 1) &* n &+ i] : pitArcBuf[c1]
                let arc = max(0.0, pitArcBuf[c1] - max(0.0, nextArc - pitArcBuf[c1]) * (1.0 - f))
                let p = frame.evaluatePit(at: arc, lateral: pitLatBuf[c1])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .racing, .stationary, .retiredShoulder:
                let nextS = (k1 + 1 < tickCount && getMode(i, k1 + 1) == .racing) ? sBuf[(k1 + 1) &* n &+ i] : sBuf[c1]
                let stepS = m1 == .racing ? max(0.0, nextS - sBuf[c1]) : 0.0
                let sVal = sBuf[c1] - stepS * (1.0 - f)
                if m1 != .retiredShoulder {
                    let p = frame.clampAndEvaluate(s: sVal, d: dBuf[c1], edgeMargin: edgeMargin)
                    return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
                }
                let p = frame.evaluate(s: sVal, lateral: dBuf[c1])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .inactive:
                return (fallback.point, fallback.heading)
            }
        }
        if m0 == .pitLane && m1 == .pitLane {
            let arc = pitArcBuf[c0] + (pitArcBuf[c1] - pitArcBuf[c0]) * f
            let lat = pitLatBuf[c0] + (pitLatBuf[c1] - pitLatBuf[c0]) * f
            let p = frame.evaluatePit(at: arc, lateral: lat)
            let spdKPH = (speedMPSBuf[c0] + (speedMPSBuf[c1] - speedMPSBuf[c0]) * f) * 3.6
            // Mirror `MiamiRoad.locate`'s exact main-track capture rule: whenever a pit-entry or
            // pit-exit taper lies inside main asphalt (or within `hw + 3.25 m` above 152 kph, such as
            // Yas Marina's fast pit-exit merge), clamp cleanly inside safeBounds so 3D playback never
            // classifies a pit car as off-track main asphalt.
            let mainCheck = frame.project(p.xz, headingDeg: Self.headingDeg(from: p.tangent), hintStation: nil)
            let mainHW = frame.halfWidths[mainCheck.station]
            let capturedAsMain = abs(p.y - mainCheck.y) <= 4.0 && (
                mainCheck.distSq <= pow(mainHW + 0.50, 2)
                || (spdKPH > 152.0 && mainCheck.distSq <= pow(mainHW + 3.30, 2))
            )
            if capturedAsMain {
                let clamped = frame.clampAndEvaluate(s: mainCheck.s, d: mainCheck.lateral, edgeMargin: edgeMargin)
                return (frame.xzToGeo(clamped.xz), Self.headingDeg(from: clamped.tangent))
            }
            return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
        }
        if (m0 == .racing || m0 == .stationary || m0 == .retiredShoulder)
            && (m1 == .racing || m1 == .stationary || m1 == .retiredShoulder) {
            // Fritsch–Carlson monotone cubic Hermite (PCHIP) across 4 continuous ticks:
            // C¹ smooth with mathematically zero overshoot in corners, braking zones, and passes.
            let km1 = max(0, k0 - 1)
            let kp2 = min(tickCount - 1, k1 + 1)
            let canCubic = (getMode(i, km1) == m0) && (getMode(i, kp2) == m1) && (m0 == .racing) && (m1 == .racing)
            let sVal: Double
            var dVal: Double
            if canCubic {
                let cm1 = km1 &* n &+ i
                let cp2 = kp2 &* n &+ i
                sVal = Self.pchip(sBuf[cm1], sBuf[c0], sBuf[c1], sBuf[cp2], t: f)
                dVal = Self.pchip(dBuf[cm1], dBuf[c0], dBuf[c1], dBuf[cp2], t: f)
            } else {
                sVal = sBuf[c0] + (sBuf[c1] - sBuf[c0]) * f
                dVal = dBuf[c0] + (dBuf[c1] - dBuf[c0]) * f
            }
            let (st, frac) = frame.stationAndFraction(for: sVal)
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let b = frame.safeBounds(station: st, fraction: frac, edgeMargin: edgeMargin)
                dVal = min(b.max, max(b.min, dVal))
            }
            var p = frame.evaluate(station: st, fraction: frac, lateral: dVal)
            // Verify against direct track-segment projection so sharp-hairpin tangent differences
            // and ReplayMotion/MiamiMotion spline rounding can never place a moving car past `halfWidth - 0.96`.
            // Triangle-inequality skip: since `p.xz` is distance `|dVal|` from segment `st`, any projected
            // station `q` satisfies `|check.lateral| <= |dVal|` and lies in the 3x3 cell neighborhood of `st`
            // whenever `2 * (|dVal| + maxSegmentLength) < 32.0`, so `|dVal| <= neighborhoodMinHardLim[st]`
            // guarantees `abs(check.lateral) <= hardLim` identically without calling `frame.project`.
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let h = Self.headingDeg(from: p.tangent)
                let absD = abs(dVal)
                let provablySafe = !frame.crossoverMask[st]
                    && 2.0 * (absD + frame.maxSegmentLength) < 32.0
                    && absD <= frame.neighborhoodMinHardLim[st] - 1e-6
                if !provablySafe {
                    let check = frame.project(p.xz, headingDeg: frame.hasCrossovers ? h : nil, hintStation: nil)
                    let curvPad = min(0.45, abs(frame.curvatures[check.station]) * 6.0)
                    let hardLim = max(0.0, frame.halfWidths[check.station] - 1.24 - curvPad)
                    if abs(check.lateral) > hardLim {
                        let excess = abs(check.lateral) - hardLim
                        dVal -= copysign(excess + 0.04, dVal)
                        p = frame.evaluate(station: st, fraction: frac, lateral: dVal)
                    }
                }
                return (frame.xzToGeo(p.xz), h)
            }
            return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
        }

        // Smooth transition across a mode boundary (e.g., pit entry / pit exit / retirement boundary).
        // When transitioning between pit lane and main track around a corner (e.g. Monaco Sainte Dévote),
        // interpolate in curved track coordinates rather than straight XZ so the path never cuts a barrier.
        if (m0 == .pitLane && m1 == .racing) || (m0 == .racing && m1 == .pitLane) {
            let e0 = evaluateCar(i, at: k0)
            let e1 = evaluateCar(i, at: k1)
            let pitK = m0 == .pitLane ? k0 : k1
            let trackK = m0 == .racing ? k0 : k1
            let trackCell = trackK &* n &+ i
            let ePit = m0 == .pitLane ? e0 : e1
            let projPit = frame.project(ePit.xz, headingDeg: Self.headingDeg(from: ePit.fwd), hintStation: nil)
            let deltaS = TrackFrame.wrappedDelta(projPit.s - sBuf[trackCell], length: frame.lapLength)
            let sPitUnwrapped = sBuf[trackCell] + deltaS
            let sStart = m0 == .pitLane ? sPitUnwrapped : sBuf[c0]
            let sEnd = m1 == .pitLane ? sPitUnwrapped : sBuf[c1]
            let sMid = sStart + (sEnd - sStart) * f
            let dPitClamped = frame.clampLateral(projPit.lateral, at: sPitUnwrapped, edgeMargin: edgeMargin)
            let dStart = m0 == .pitLane ? dPitClamped : dBuf[c0]
            let dEnd = m1 == .pitLane ? dPitClamped : dBuf[c1]
            let p = frame.clampAndEvaluate(s: sMid, d: dStart + (dEnd - dStart) * f, edgeMargin: edgeMargin)
            // Keep exact pit point on the pit-dominant side if still cleanly inside Pit.bin.
            let pitSide = (m0 == .pitLane && f < 0.35) || (m1 == .pitLane && f > 0.65)
            if pitSide {
                let pitCell = pitK &* n &+ i
                let pPit = frame.evaluatePit(at: pitArcBuf[pitCell], lateral: pitLatBuf[pitCell])
                let pitOnMain = frame.project(pPit.xz, headingDeg: Self.headingDeg(from: pPit.tangent), hintStation: nil)
                let mainHW = frame.halfWidths[pitOnMain.station]
                let spdKPH = (speedMPSBuf[c0] + (speedMPSBuf[c1] - speedMPSBuf[c0]) * f) * 3.6
                let capturedAsMain = abs(pPit.y - pitOnMain.y) <= 4.0 && (
                    pitOnMain.distSq <= pow(mainHW + 0.50, 2)
                    || (spdKPH > 152.0 && pitOnMain.distSq <= pow(mainHW + 3.30, 2))
                )
                // Only emit the Pit.bin coordinate if `MiamiRoad.locate` will genuinely classify it as `inPit`.
                if !capturedAsMain {
                    return (frame.xzToGeo(pPit.xz), Self.headingDeg(from: pPit.tangent))
                }
            }
            return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
        }
        let e0 = evaluateCar(i, at: k0)
        let e1 = evaluateCar(i, at: k1)
        let xz = e0.xz + (e1.xz - e0.xz) * f
        let fwd = e0.fwd + (e1.fwd - e0.fwd) * f
        let len = simd_length(fwd)
        let heading = len > 1e-6 ? Self.headingDeg(from: fwd / len) : fallback.heading
        return (frame.xzToGeo(xz), heading)
    }

    private func recomputeHeadingsSlice(
        _ samples: inout [PositionSample],
        prevPoint: GeoPoint?,
        nextPoint: GeoPoint?
    ) {
        guard !samples.isEmpty else { return }
        let lastIdx = samples.count - 1
        let radToDeg = 180.0 / Double.pi
        let degToRad = Double.pi / 180.0
        for idx in 0...lastIdx {
            let cur = samples[idx]
            let prev = idx > 0 ? samples[idx - 1].point : (prevPoint ?? cur.point)
            let next = idx < lastIdx ? samples[idx + 1].point : (nextPoint ?? cur.point)
            let pPrev = frame.geoToXZ(prev)
            let pNext = frame.geoToXZ(next)
            let delta = pNext - pPrev
            let distSq = simd_length_squared(delta)
            let h: Double
            if distSq > 0.35 * 0.35 {
                let roadRad = cur.heading * degToRad
                let roadTan = SIMD2(sin(roadRad), -cos(roadRad))
                let along = simd_dot(delta, roadTan)
                if along > 0.15 {
                    let across = delta.y * roadTan.x - delta.x * roadTan.y
                    if abs(across) < 1e-12 {
                        h = cur.heading
                    } else {
                        let maxSlip = 0.28 * min(1.0, along * 0.4)
                        let slip: Double
                        if along >= 2.5 && abs(across) >= along * Self.tanMaxSlip {
                            slip = copysign(0.28, across)
                        } else {
                            let rawSlip = atan2(across, along)
                            slip = min(maxSlip, max(-maxSlip, rawSlip))
                        }
                        var norm = cur.heading + slip * radToDeg
                        if norm < 0.0 { norm += 360.0 }
                        else if norm >= 360.0 { norm -= 360.0 }
                        if norm < 0.0 || norm >= 360.0 {
                            norm = norm.addingProduct(-floor(norm * (1.0 / 360.0)), 360.0)
                            if norm < 0.0 { norm += 360.0 }
                            if norm >= 360.0 { norm = 0.0 }
                        }
                        h = norm
                    }
                } else {
                    h = cur.heading
                }
            } else {
                h = cur.heading
            }
            samples[idx] = PositionSample(
                time: cur.time,
                latitude: cur.latitude,
                longitude: cur.longitude,
                heading: h,
                speedKPH: cur.speedKPH,
                racePosition: cur.racePosition,
                gapToLeader: cur.gapToLeader,
                throttle: cur.throttle,
                brake: cur.brake,
                drs: cur.drs,
                gear: cur.gear,
                rpm: cur.rpm
            )
        }
    }

    private func backfillOpeningHeading(_ samples: inout [PositionSample], count logicalCount: Int) {
        guard logicalCount >= 2 else { return }
        let p0 = frame.geoToXZ(samples[0].point)
        for idx in 1..<logicalCount {
            if simd_distance_squared(frame.geoToXZ(samples[idx].point), p0) > 0.25 {
                let openH = samples[idx].heading
                for j in 0..<idx {
                    let cur = samples[j]
                    samples[j] = PositionSample(
                        time: cur.time, latitude: cur.latitude, longitude: cur.longitude,
                        heading: openH, speedKPH: cur.speedKPH, racePosition: cur.racePosition,
                        gapToLeader: cur.gapToLeader, throttle: cur.throttle, brake: cur.brake,
                        drs: cur.drs, gear: cur.gear, rpm: cur.rpm
                    )
                }
                return
            }
        }
    }

    private func recomputeHeadings(_ samples: inout [PositionSample]) {
        guard samples.count >= 2 else { return }
        recomputeHeadingsSlice(&samples, prevPoint: nil, nextPoint: nil)
        backfillOpeningHeading(&samples, count: samples.count)
    }

    @inline(__always)
    private static func headingDeg(from forwardXZ: SIMD2<Double>) -> Double {
        let deg = atan2(forwardXZ.x, -forwardXZ.y) * (180.0 / .pi)
        let norm = deg < 0.0 ? deg + 360.0 : deg
        return norm >= 360.0 ? 0.0 : norm
    }

    @inline(__always)
    private static func smoothstep(_ x: Double) -> Double {
        let u = min(1.0, max(0.0, x))
        return u * u * (3.0 - 2.0 * u)
    }

    /// Fritsch–Carlson monotone cubic Hermite (PCHIP) interpolation: C¹ smooth with zero overshoot.
    @inline(__always)
    private static func pchip(_ y0: Double, _ y1: Double, _ y2: Double, _ y3: Double, t: Double) -> Double {
        let d0 = y1 - y0
        let d1 = y2 - y1
        let d2 = y3 - y2
        let m1: Double = (d0 * d1 > 0) ? (2.0 * d0 * d1) / (d0 + d1) : 0.0
        let m2: Double = (d1 * d2 > 0) ? (2.0 * d1 * d2) / (d1 + d2) : 0.0
        let t2 = t * t
        let t3 = t2 * t
        return (2.0 * t3 - 3.0 * t2 + 1.0) * y1
            + (t3 - 2.0 * t2 + t) * m1
            + (-2.0 * t3 + 3.0 * t2) * y2
            + (t3 - t2) * m2
    }
}
