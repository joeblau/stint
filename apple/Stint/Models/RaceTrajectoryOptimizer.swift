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
    static let currentVersion = 1

    struct Options: Equatable, Sendable {
        /// Physical F1 chassis length in meters (2026 concept ~5.4–5.5 m).
        var carLength: Double = 5.6
        /// Physical F1 chassis width in meters (wheel-to-wheel ~1.9–2.0 m).
        var carWidth: Double = 2.0
        /// Extra longitudinal buffer enforced by the solver so spline interpolation at 60/120 Hz
        /// never encroaches on the physical chassis length.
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
        options: Options = .default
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
                usedSurveyedRoad: resolvedRoad != nil, passingEncounters: 0,
                longitudinalAdjustments: 0, maxLongitudinalShiftMeters: 0,
                before: beforeAudit, after: beforeAudit
            )
            return (out, report)
        }

        let dt = max(0.05, options.gridStepSeconds)
        let tickCount = max(2, Int(ceil(duration / dt)) + 1)

        // Stage 1: Prepare clean base motion per driver and project onto the unified 5 Hz timeline.
        var sim = TimelineState(
            replay: validated,
            frame: frame,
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

        // Stage 3: Detect passing / overtaking / wheel-to-wheel encounters and choose persistent sides.
        let encounters = sim.detectPassingEncounters(overtakes: overtakes, options: options)
        try Task.checkCancellation()

        // Stage 4: Build smooth racing-line-anchored lateral trajectories (glued to `d_race` except when passing).
        sim.solveLateralTrajectories(encounters: encounters, options: options)
        try Task.checkCancellation()

        // Stage 5: Coupled exact 2D SAT OBB collision resolution (lateral for passes, longitudinal for trains/hairpins/pits/grid).
        let (lonAdjustments, maxLonShift) = sim.resolveAllCollisions(encounters: encounters, options: options)
        try Task.checkCancellation()

        // Stage 6: Reconstruct geographic `PositionSample`s preserving telemetry, timestamps, and start delays.
        let optimizedRecordings = sim.reconstructRecordings(from: validated, options: options)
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

        let afterAudit = options.computeAuditMetrics
            ? audit(optimized, frame: frame, options: options)
            : nil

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
            passingEncounters: encounters.count,
            longitudinalAdjustments: lonAdjustments,
            maxLongitudinalShiftMeters: maxLonShift,
            before: beforeAudit,
            after: afterAudit
        )
        return (optimized, report)
    }

    static func optimizeSaved(
        _ saved: SavedRaceReplay,
        road: MiamiRoad? = nil,
        overtakes: [OvertakeEvent] = [],
        options: Options = .default
    ) throws -> (saved: SavedRaceReplay, report: Report) {
        let (replay, report) = try optimize(
            saved.replay,
            circuitID: saved.circuitID,
            road: road,
            overtakes: overtakes,
            options: options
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
        let existing = try RacePackLock.read(from: bundleURL, verifyLock: true, refreshMotion: false)
        let rawSaved = try RacePackLock.readRawReplay(from: bundleURL)
        // Preserve untouched pre-optimization coordinates even when upgrading legacy packs
        // created before `raw_replay.json` was archived.
        let preservedRaw = rawSaved ?? (existing.savedReplay.replay.trajectoryVersion == nil ? existing.savedReplay : nil)
        let sourceSaved: SavedRaceReplay
        let rectificationSummary: String?
        if let rawSaved {
            let (rectified, rectReport) = try ReplayRectifier.rectifySaved(rawSaved)
            sourceSaved = rectified
            rectificationSummary = rectReport.summary
        } else {
            sourceSaved = existing.savedReplay
            rectificationSummary = existing.manifest.rectificationSummary
        }

        let (optimizedSaved, report) = try optimizeSaved(
            sourceSaved,
            road: road,
            overtakes: existing.extras.overtakes,
            options: options
        )

        // Preserve any bundled team radio audio files.
        var audioFiles: [String: Data] = [:]
        let audioDir = bundleURL.appendingPathComponent("audio", isDirectory: true)
        for filename in existing.manifest.audioChecksums.keys {
            let fileURL = audioDir.appendingPathComponent(filename, isDirectory: false)
            if let bytes = try? Data(contentsOf: fileURL) {
                audioFiles[filename] = bytes
            }
        }

        let updatedPack = try RacePackLock.write(
            savedReplay: optimizedSaved,
            rawReplay: preservedRaw,
            raceName: existing.manifest.raceName,
            extras: existing.extras,
            audioFiles: audioFiles,
            rectificationSummary: rectificationSummary,
            optimizationSummary: report.summary,
            to: bundleURL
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

        var movingOverlaps = 0
        var stationaryOverlaps = 0
        var minDist = Double.infinity
        var racingSamples = 0
        var nonPassingSamples = 0
        var onLineSamples = 0
        var offTrackMoving = 0
        var lineErrors: [Double] = []
        lineErrors.reserveCapacity(ticks * n / 2)

        var hints = [Int?](repeating: nil, count: n)
        var xz = [SIMD2<Double>](repeating: .zero, count: n)
        var yVals = [Double](repeating: 0, count: n)
        var fwd = [SIMD2<Double>](repeating: SIMD2(0, -1), count: n)
        var active = [Bool](repeating: false, count: n)
        var moving = [Bool](repeating: false, count: n)
        var inPit = [Bool](repeating: false, count: n)
        var onTrack = [Bool](repeating: false, count: n)
        var sMod = [Double](repeating: 0, count: n)
        var lat = [Double](repeating: 0, count: n)
        var halfWidth = [Double](repeating: options.fallbackHalfWidthMeters, count: n)
        var raceOffset = [Double](repeating: 0, count: n)

        for k in 0..<ticks {
            let t = min(duration, Double(k) * dt)
            for i in 0..<n {
                guard t >= availableFrom[i], t <= endTimes[i] else {
                    active[i] = false
                    continue
                }
                let car = recs[i].position(at: t)
                let p = frame.geoToXZ(car.point)
                let proj = frame.project(p, headingDeg: car.heading, hintStation: hints[i])
                let spd = car.speedKPH ?? 0
                let isMoving = spd > 6.0
                let pitProj = frame.projectPit(p)
                let pitStopActive = recs[i].pitStops?.contains { t >= $0.entryTime - 2 && t <= $0.exitTime + 2 } ?? false
                let carInPit: Bool
                if let pitProj {
                    let pitReach = frame.pitHalfWidth + 4.5
                    let mainClear = proj.distSq <= pow(frame.halfWidths[proj.station] + 1.5, 2) && spd > 140
                    if !mainClear && pitProj.distSq < pitReach * pitReach && (pitStopActive || pitProj.distSq < proj.distSq) {
                        carInPit = true
                    } else {
                        carInPit = false
                    }
                } else {
                    carInPit = false
                }
                let hw = frame.halfWidths[proj.station]
                let carOnTrack = !carInPit && proj.distSq <= pow(hw + (isMoving ? 12.0 : 5.0), 2)
                if !carInPit && !carOnTrack && !isMoving {
                    // Retired off-track car parked outside the circuit envelope (matches `MiamiRoad.locate`).
                    active[i] = false
                    continue
                }
                hints[i] = carOnTrack ? proj.station : nil
                active[i] = true
                moving[i] = isMoving
                inPit[i] = carInPit
                onTrack[i] = carOnTrack
                xz[i] = p
                yVals[i] = carInPit ? (pitProj?.y ?? proj.y) : proj.y
                let rad = car.heading * .pi / 180.0
                fwd[i] = SIMD2(sin(rad), -cos(rad))
                sMod[i] = proj.s
                lat[i] = proj.lateral
                halfWidth[i] = hw
                raceOffset[i] = frame.racingLineOffset(at: proj.s)
            }

            // Determine which racing cars are in an active close battle at this tick.
            var hasNearbyRival = [Bool](repeating: false, count: n)
            for i in 0..<n where active[i] {
                for j in (i + 1)..<n where active[j] {
                    guard abs(yVals[i] - yVals[j]) < 2.5 else { continue }
                    if onTrack[i] && onTrack[j] {
                        let gap = abs(TrackFrame.wrappedDelta(sMod[j] - sMod[i], length: frame.lapLength))
                        if gap < 18.0 {
                            hasNearbyRival[i] = true
                            hasNearbyRival[j] = true
                        }
                    }
                    let delta = xz[j] - xz[i]
                    let d2 = simd_length_squared(delta)
                    guard d2 < checkRadiusSq else { continue }
                    if OBB2D.overlaps(
                        centerA: xz[i], forwardA: fwd[i],
                        centerB: xz[j], forwardB: fwd[j],
                        halfLength: halfL, halfWidth: halfW
                    ) {
                        let d = sqrt(d2)
                        if d < minDist { minDist = d }
                        if moving[i] && moving[j] {
                            movingOverlaps += 1
                        } else {
                            stationaryOverlaps += 1
                        }
                    }
                }
            }

            for i in 0..<n where active[i] && onTrack[i] && moving[i] {
                racingSamples += 1
                if abs(lat[i]) > halfWidth[i] - 0.96 {
                    offTrackMoving += 1
                }
                if !hasNearbyRival[i] {
                    nonPassingSamples += 1
                    let err = abs(lat[i] - raceOffset[i])
                    lineErrors.append(err)
                    if err <= options.onLineToleranceMeters {
                        onLineSamples += 1
                    }
                }
            }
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
    let origin: GeoPoint
    /// Positive meters per degree of longitude (East = +X).
    let lonScale: Double
    /// Positive meters per degree of latitude (South = +Z, matching `MiamiRoad`).
    let latScale: Double
    let centers: [SIMD2<Double>]
    let elevations: [Double]
    let halfWidths: [Double]
    let safeHalfWidths: [Double]
    let tangents: [SIMD2<Double>]
    let rights: [SIMD2<Double>]
    let curvatures: [Double]
    let cumDist: [Double]
    let lapLength: Double
    let crossoverMask: [Bool]
    let grid: [SIMD2<Int>: [Int]]

    let pitPoints: [SIMD2<Double>]
    let pitElevations: [Double]
    let pitArc: [Double]
    let pitLength: Double
    let pitHalfWidth: Double
    let pitGrid: [SIMD2<Int>: [Int]]

    let racingLineKnots: [Double]
    let stationsPerKnot: Double
    let usedSurveyedRoad: Bool
    let cumulativeTurnDeg: [Double]

    init(replay: RaceReplay, road: MiamiRoad?, options: RaceTrajectoryOptimizer.Options) throws {
        var rawCenters: [SIMD2<Double>] = []
        var rawElevations: [Double] = []
        var rawHalfWidths: [Double] = []
        var rawCrossovers: [Bool] = []

        if let road, road.stations.count >= 3 {
            usedSurveyedRoad = true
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
            var pPts: [SIMD2<Double>] = []
            var pY: [Double] = []
            var pArc: [Double] = []
            pPts.reserveCapacity(road.pit.count)
            pY.reserveCapacity(road.pit.count)
            pArc.reserveCapacity(road.pit.count)
            var totalPit = 0.0
            for (k, pt) in road.pit.enumerated() {
                let xz = SIMD2(Double(pt.x), Double(pt.z))
                if k > 0 { totalPit += simd_distance(pPts[k - 1], xz) }
                pPts.append(xz)
                pY.append(Double(pt.y))
                pArc.append(totalPit)
            }
            pitPoints = pPts
            pitElevations = pY
            pitArc = pArc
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
                let dLon = (p.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
                rawCenters.append(SIMD2(dLon * lonScale, -(p.latitude - origin.latitude) * latScale))
            }
            // Ensure station order follows the race driving direction.
            if Self.shouldReverseDirection(centers: rawCenters, replay: replay, origin: origin, lonScale: lonScale, latScale: latScale) {
                rawCenters.reverse()
            }
            rawElevations = [Double](repeating: 0, count: rawCenters.count)
            rawHalfWidths = [Double](repeating: options.fallbackHalfWidthMeters, count: rawCenters.count)
            rawCrossovers = [Bool](repeating: false, count: rawCenters.count)
            pitPoints = []
            pitElevations = []
            pitArc = []
            pitLength = 0
            pitHalfWidth = 5.0
        }

        let n = rawCenters.count
        centers = rawCenters
        elevations = rawElevations
        halfWidths = rawHalfWidths
        var safeHW = [Double](repeating: options.fallbackHalfWidthMeters, count: n)
        for i in 0..<n {
            var m = rawHalfWidths[i]
            for off in -3...3 {
                let idx = ((i + off) % n + n) % n
                if rawHalfWidths[idx] < m { m = rawHalfWidths[idx] }
            }
            safeHW[i] = m
        }
        safeHalfWidths = safeHW
        crossoverMask = rawCrossovers

        var dists = [Double](repeating: 0, count: n + 1)
        for i in 0..<n {
            dists[i + 1] = dists[i] + simd_distance(rawCenters[i], rawCenters[(i + 1) % n])
        }
        cumDist = dists
        lapLength = max(1.0, dists[n])

        let tanRadius = min(3, max(1, n / 3))
        var tans: [SIMD2<Double>] = []
        var rgts: [SIMD2<Double>] = []
        tans.reserveCapacity(n)
        rgts.reserveCapacity(n)
        for i in 0..<n {
            let chord = rawCenters[(i + tanRadius) % n] - rawCenters[(i + n - tanRadius) % n]
            let len = simd_length(chord)
            let t = len > 1e-6 ? chord / len : SIMD2(0, -1)
            tans.append(t)
            rgts.append(SIMD2(-t.y, t.x))
        }
        tangents = tans
        rights = rgts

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

        // Spatial grid for fast station lookup.
        var cellMap: [SIMD2<Int>: [Int]] = [:]
        for i in 0..<n {
            cellMap[Self.cellKey(rawCenters[i]), default: []].append(i)
        }
        grid = cellMap

        var pitMap: [SIMD2<Int>: [Int]] = [:]
        if pitPoints.count >= 2 {
            for k in 0..<(pitPoints.count - 1) {
                let a = pitPoints[k], b = pitPoints[k + 1]
                for key in Set([Self.cellKey(a), Self.cellKey(b), Self.cellKey((a + b) * 0.5)]) {
                    pitMap[key, default: []].append(k)
                }
            }
        }
        pitGrid = pitMap

        // Optimal minimum-curvature racing line (periodic cubic B-spline using `RacingLine.solve`).
        let knotCount = max(3, n / 3)
        let strideVal = Double(n) / Double(knotCount)
        stationsPerKnot = strideVal
        let spacing = lapLength / Double(knotCount)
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
            let k = curvs[j]
            bends.append(k)
            limits.append(max(0.0, min(minW - options.racingLineMargin, 4.5, 0.18 / max(abs(k), 0.001))))
        }
        racingLineKnots = RacingLine.solve(curvature: bends, limits: limits, spacing: spacing)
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
                let dLon = (sample.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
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
    private static func cellKey(_ p: SIMD2<Double>) -> SIMD2<Int> {
        SIMD2(Int(floor(p.x / 32.0)), Int(floor(p.y / 32.0)))
    }

    @inline(__always)
    static func wrapS(_ s: Double, length: Double) -> Double {
        let m = s.truncatingRemainder(dividingBy: length)
        return m < 0 ? m + length : m
    }

    @inline(__always)
    static func wrappedDelta(_ delta: Double, length: Double) -> Double {
        var w = delta.truncatingRemainder(dividingBy: length)
        if w > length * 0.5 { w -= length }
        else if w <= -length * 0.5 { w += length }
        return w
    }

    @inline(__always)
    func geoToXZ(_ p: GeoPoint) -> SIMD2<Double> {
        let dLon = (p.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
        return SIMD2(dLon * lonScale, -(p.latitude - origin.latitude) * latScale)
    }

    @inline(__always)
    func xzToGeo(_ xz: SIMD2<Double>) -> GeoPoint {
        let lon = (origin.longitude + xz.x / lonScale + 540).truncatingRemainder(dividingBy: 360) - 180
        return GeoPoint(latitude: origin.latitude - xz.y / latScale, longitude: lon)
    }

    func stationAndFraction(for s: Double) -> (station: Int, fraction: Double) {
        let wrapped = Self.wrapS(s, length: lapLength)
        let n = centers.count
        var lo = 0
        var hi = n
        while lo + 1 < hi {
            let mid = (lo + hi) >> 1
            if cumDist[mid] <= wrapped { lo = mid } else { hi = mid }
        }
        let span = cumDist[lo + 1] - cumDist[lo]
        let frac = span > 1e-6 ? min(1.0, max(0.0, (wrapped - cumDist[lo]) / span)) : 0.0
        return (lo % n, frac)
    }

    func racingLineOffset(at s: Double) -> Double {
        let (st, frac) = stationAndFraction(for: s)
        return racingLineOffset(station: st, fraction: frac)
    }

    func racingLineOffset(station: Int, fraction: Double) -> Double {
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

    func evaluate(s: Double, lateral: Double) -> (
        xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, halfWidth: Double, curvature: Double
    ) {
        let (i, f) = stationAndFraction(for: s)
        let n = centers.count
        let j = (i + 1) % n
        let c = centers[i] + (centers[j] - centers[i]) * f
        let y = elevations[i] + (elevations[j] - elevations[i]) * f
        let hw = halfWidths[i] + (halfWidths[j] - halfWidths[i]) * f
        let curv = curvatures[i] + (curvatures[j] - curvatures[i]) * f
        let rawT = tangents[i] + (tangents[j] - tangents[i]) * f
        let tLen = simd_length(rawT)
        let t = tLen > 1e-6 ? rawT / tLen : tangents[i]
        let r = SIMD2(-t.y, t.x)
        return (c + r * lateral, y, t, r, hw, curv)
    }

    func halfWidth(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let j = (i + 1) % centers.count
        return halfWidths[i] + (halfWidths[j] - halfWidths[i]) * f
    }

    func safeHalfWidth(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let j = (i + 1) % centers.count
        return safeHalfWidths[i] + (safeHalfWidths[j] - safeHalfWidths[i]) * f
    }

    @inline(__always)
    func safeLimit(at s: Double, edgeMargin: Double) -> Double {
        let curvCushion = min(0.42, abs(curvature(at: s)) * 6.5)
        return max(0.0, safeHalfWidth(at: s) - edgeMargin - curvCushion)
    }

    func curvature(at s: Double) -> Double {
        let (i, f) = stationAndFraction(for: s)
        let j = (i + 1) % centers.count
        return curvatures[i] + (curvatures[j] - curvatures[i]) * f
    }

    /// +1 when the next major corner within `lookahead` meters turns right, -1 when left, 0 when straight.
    func upcomingCorner(from s: Double, lookahead: Double = 360.0, window: Double = 60.0) -> Int {
        func turnAt(_ dist: Double) -> Double {
            let laps = floor(dist / lapLength)
            let wrapped = dist - laps * lapLength
            let (i, f) = stationAndFraction(for: wrapped)
            let totalTurn = cumulativeTurnDeg[centers.count]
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
        let n = centers.count
        var bestDistSq = Double.infinity
        var bestStation = hintStation
        var bestFrac = 0.0
        for offset in -localWindow...localWindow {
            let i = ((hintStation + offset) % n + n) % n
            let j = (i + 1) % n
            let a = centers[i]
            let ab = centers[j] - a
            let lenSq = simd_length_squared(ab)
            let t = lenSq > 1e-9 ? min(1.0, max(0.0, simd_dot(point - a, ab) / lenSq)) : 0.0
            let dSq = simd_distance_squared(point, a + ab * t)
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
        let n = centers.count
        var bestDistSq = Double.infinity
        var bestStation = 0
        var bestFrac = 0.0
        let headingVec: SIMD2<Double>? = headingDeg.map {
            let r = $0 * .pi / 180.0
            return SIMD2(sin(r), -cos(r))
        }

        @inline(__always)
        func consider(_ i: Int, directedOnly: Bool) {
            let j = (i + 1) % n
            if directedOnly, let hv = headingVec, crossoverMask[i] {
                if simd_dot(tangents[i], hv) < 0.55 { return }
            }
            let a = centers[i]
            let ab = centers[j] - a
            let lenSq = simd_length_squared(ab)
            let t = lenSq > 1e-9 ? min(1.0, max(0.0, simd_dot(point - a, ab) / lenSq)) : 0.0
            let proj = a + ab * t
            let dSq = simd_distance_squared(point, proj)
            if dSq < bestDistSq {
                bestDistSq = dSq
                bestStation = i
                bestFrac = t
            }
        }

        if let hint = hintStation {
            for offset in -localWindow...localWindow {
                consider(((hint + offset) % n + n) % n, directedOnly: true)
            }
            if bestDistSq < 35.0 * 35.0 {
                return finishProjection(point: point, station: bestStation, frac: bestFrac, distSq: bestDistSq)
            }
        }

        // Spatial grid search around the point.
        bestDistSq = Double.infinity
        let key = Self.cellKey(point)
        var foundInGrid = false
        for dx in -1...1 {
            for dz in -1...1 {
                if let bucket = grid[key &+ SIMD2(dx, dz)] {
                    foundInGrid = true
                    for i in bucket {
                        consider(i, directedOnly: true)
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

    private func finishProjection(
        point: SIMD2<Double>,
        station i: Int,
        frac f: Double,
        distSq: Double
    ) -> (station: Int, s: Double, lateral: Double, y: Double, distSq: Double) {
        let n = centers.count
        let j = (i + 1) % n
        let c = centers[i] + (centers[j] - centers[i]) * f
        let y = elevations[i] + (elevations[j] - elevations[i]) * f
        let rawT = tangents[i] + (tangents[j] - tangents[i]) * f
        let len = simd_length(rawT)
        let t = len > 1e-6 ? rawT / len : tangents[i]
        let r = SIMD2(-t.y, t.x)
        let lat = simd_dot(point - c, r)
        let s = cumDist[i] + f * (cumDist[i + 1] - cumDist[i])
        return (i, s, lat, y, distSq)
    }

    func projectPit(_ point: SIMD2<Double>) -> (
        arc: Double, lateral: Double, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>, distSq: Double
    )? {
        guard pitPoints.count >= 2 else { return nil }
        let key = Self.cellKey(point)
        var bestDistSq = Double.infinity
        var bestSeg = -1
        var bestFrac = 0.0
        var seen = Set<Int>()
        for dx in -1...1 {
            for dz in -1...1 {
                guard let bucket = pitGrid[key &+ SIMD2(dx, dz)] else { continue }
                for k in bucket where seen.insert(k).inserted {
                    let a = pitPoints[k], b = pitPoints[k + 1]
                    let ab = b - a
                    let lenSq = simd_length_squared(ab)
                    let t = lenSq > 1e-9 ? min(1.0, max(0.0, simd_dot(point - a, ab) / lenSq)) : 0.0
                    let d2 = simd_distance_squared(point, a + ab * t)
                    if d2 < bestDistSq {
                        bestDistSq = d2
                        bestSeg = k
                        bestFrac = t
                    }
                }
            }
        }
        guard bestSeg >= 0 else { return nil }
        let a = pitPoints[bestSeg], b = pitPoints[bestSeg + 1]
        let p = a + (b - a) * bestFrac
        let y = pitElevations[bestSeg] + (pitElevations[bestSeg + 1] - pitElevations[bestSeg]) * bestFrac
        let arc = pitArc[bestSeg] + bestFrac * (pitArc[bestSeg + 1] - pitArc[bestSeg])
        let tan = pitTangent(at: arc)
        let rgt = SIMD2(-tan.y, tan.x)
        return (arc, simd_dot(point - p, rgt), y, tan, rgt, bestDistSq)
    }

    func evaluatePit(at arc: Double, lateral: Double) -> (
        xz: SIMD2<Double>, y: Double, tangent: SIMD2<Double>, right: SIMD2<Double>
    ) {
        let m = pitPoints.count
        guard m >= 2 else { return (.zero, 0, SIMD2(0, -1), SIMD2(1, 0)) }
        let clamped = min(pitLength, max(0.0, arc))
        var lo = 0, hi = m - 1
        while lo + 1 < hi {
            let mid = (lo + hi) >> 1
            if pitArc[mid] <= clamped { lo = mid } else { hi = mid }
        }
        let span = pitArc[hi] - pitArc[lo]
        let f = span > 1e-6 ? min(1.0, max(0.0, (clamped - pitArc[lo]) / span)) : 0.0
        let c = pitPoints[lo] + (pitPoints[hi] - pitPoints[lo]) * f
        let y = pitElevations[lo] + (pitElevations[hi] - pitElevations[lo]) * f
        let t = pitTangent(at: clamped)
        let r = SIMD2(-t.y, t.x)
        return (c + r * lateral, y, t, r)
    }

    private func pitTangent(at arc: Double) -> SIMD2<Double> {
        let a = pitPointOnly(at: arc - 6.0)
        let b = pitPointOnly(at: arc + 6.0)
        let d = b - a
        let l = simd_length(d)
        return l > 1e-6 ? d / l : SIMD2(0, -1)
    }

    private func pitPointOnly(at arc: Double) -> SIMD2<Double> {
        let m = pitPoints.count
        guard m >= 2 else { return pitPoints.first ?? .zero }
        let clamped = min(pitLength, max(0.0, arc))
        var lo = 0, hi = m - 1
        while lo + 1 < hi {
            let mid = (lo + hi) >> 1
            if pitArc[mid] <= clamped { lo = mid } else { hi = mid }
        }
        let span = pitArc[hi] - pitArc[lo]
        let f = span > 1e-6 ? min(1.0, max(0.0, (clamped - pitArc[lo]) / span)) : 0.0
        return pitPoints[lo] + (pitPoints[hi] - pitPoints[lo]) * f
    }
}

// MARK: - Unified Timeline Solver

private struct TimelineState {
    enum CarMode: UInt8 {
        case inactive        // Before delayed first fix, past recording end, or parked far off-track
        case racing          // Moving on main circuit
        case stationary      // Stopped on track (starting grid / red flag / brief stop)
        case pitLane         // Driving or stopped in pit lane
        case retiredShoulder // Permanently retired on track -> parked safely on shoulder off racing line
    }

    struct Encounter {
        let low: Int
        let high: Int
        let attacker: Int
        let defender: Int
        /// Sign of `d[high] - d[low]`: `+1` means `high` runs to the right of `low`.
        let sideForHigh: Int
        let leadInStart: Int
        let coreStart: Int
        let coreEnd: Int
        let leadOutEnd: Int
    }

    let frame: TrackFrame
    let dt: Double
    let count: Int
    let tickCount: Int
    let driverIDs: [String]
    let gridPositions: [Int?]
    let availableFrom: [Double]
    let endTimes: [Double]

    /// Per-driver arrays indexed `[driver][tick]`.
    var mode: [[CarMode]]
    var sBase: [[Double]]
    var s: [[Double]]
    var dRaw: [[Double]]
    var d: [[Double]]
    var speedMPS: [[Double]]
    var pitArc: [[Double]]
    var pitLat: [[Double]]
    var rawXZ: [[SIMD2<Double>]]
    var rawHeading: [[Double]]
    var passingMask: [[Bool]]
    var raceMoveStartTick: Int = 0

    init(
        replay: RaceReplay,
        frame: TrackFrame,
        dt: Double,
        tickCount: Int,
        options: RaceTrajectoryOptimizer.Options
    ) {
        self.frame = frame
        self.dt = dt
        self.count = replay.recordings.count
        self.tickCount = tickCount
        driverIDs = replay.recordings.map(\.driver.id)
        gridPositions = replay.recordings.map(\.gridPosition)
        availableFrom = replay.recordings.map(\.movingStartDelay)
        endTimes = replay.recordings.map { $0.samples.last?.time ?? 0 }

        mode = Array(repeating: Array(repeating: .inactive, count: tickCount), count: count)
        sBase = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        s = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        dRaw = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        d = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        speedMPS = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        pitArc = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        pitLat = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        rawXZ = Array(repeating: Array(repeating: .zero, count: tickCount), count: count)
        rawHeading = Array(repeating: Array(repeating: 0, count: tickCount), count: count)
        passingMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)

        let L = frame.lapLength

        for i in 0..<count {
            // Sample rectified recordings directly rather than running `ReplayMotion.rtsSmoothArcLength`,
            // which fuses wheel `speedKPH` and can warp cars by >100 m when OpenF1's `car_data` stream
            // freezes (e.g. Suzuka 2026 frozen `speedKPH` while GPS keeps moving cleanly).
            let baseRec = replay.recordings[i]
            let pitStops = baseRec.pitStops ?? []
            var hint: Int?
            var rawProjS = [Double](repeating: 0, count: tickCount)
            var rawProjStation = [Int](repeating: 0, count: tickCount)
            var rawProjDistSq = [Double](repeating: 0, count: tickCount)

            // Pass 1: Project each tick and perform initial mode classification (pit vs main track vs inactive).
            for k in 0..<tickCount {
                let t = Double(k) * dt
                guard t >= availableFrom[i], t <= endTimes[i] else {
                    mode[i][k] = .inactive
                    continue
                }
                let car = baseRec.position(at: t)
                let p = frame.geoToXZ(car.point)
                rawXZ[i][k] = p
                rawHeading[i][k] = car.heading
                let kph = car.speedKPH ?? 0
                speedMPS[i][k] = kph / 3.6

                var proj = frame.project(p, headingDeg: car.heading, hintStation: hint)
                var hw = frame.halfWidths[proj.station]
                let pitProj = frame.projectPit(p)
                let inPitStopWindow = pitStops.contains { t >= $0.entryTime - 2.0 && t <= $0.exitTime + 2.0 }

                // Prevent figure-eight crossover deck snaps (Suzuka) on consecutive on-track ticks.
                if k > 0 && mode[i][k - 1] == .racing, let prevHint = hint {
                    let prevS = rawProjS[k - 1]
                    let rawDelta = TrackFrame.wrappedDelta(proj.s - prevS, length: L)
                    if rawDelta < -4.0 || rawDelta > 45.0 {
                        let local = frame.projectLocalOnly(p, hintStation: prevHint, localWindow: 40)
                        let localDelta = TrackFrame.wrappedDelta(local.s - prevS, length: L)
                        if localDelta >= -4.0 && localDelta <= 45.0 && local.distSq < pow(frame.halfWidths[local.station] + 24.0, 2) {
                            proj = local
                            hw = frame.halfWidths[proj.station]
                        }
                    }
                }

                // Pit lane classification: require pit-lane speed (< 115 km/h) or a declared pit stop
                // (plus Yas Marina underpass tunnel) so grid launches / wide corners never snap over the pit wall.
                // At pit-exit merge tapers where `Pit.bin` already runs inside the main track's `halfWidth`,
                // hand off cleanly to `.racing` so `MiamiRoad.locate` and `audit` agree 100%.
                var isPit = false
                if let pitProj {
                    let nearPitEnd = (pitProj.arc >= frame.pitLength - 2.5 && proj.distSq < pow(hw + 2.5, 2))
                        || (pitProj.arc >= frame.pitLength - 42.0 && proj.distSq < hw * hw)
                    let racingOnMain = kph > 115.0 && proj.distSq < pow(hw + 3.5, 2)
                    let outsideMain = proj.distSq > hw * hw && !racingOnMain && !nearPitEnd
                    let pitReach = frame.pitHalfWidth + 4.8
                    if outsideMain && pitProj.distSq < min(pitReach * pitReach, proj.distSq) {
                        isPit = true
                    } else if inPitStopWindow && pitProj.distSq < pitReach * pitReach && kph < 115.0 && !nearPitEnd {
                        isPit = true
                    } else if abs(pitProj.y - proj.y) > 4.0 && pitProj.distSq < pitReach * pitReach && kph > 10.0 {
                        // Underpass/tunnel crossing (e.g., Yas Marina pit exit under main track).
                        let rad = car.heading * .pi / 180.0
                        let travel = SIMD2(sin(rad), -cos(rad))
                        let mainTan = frame.tangents[proj.station]
                        let diff = simd_dot(travel, pitProj.tangent) - simd_dot(travel, mainTan)
                        if simd_dot(pitProj.tangent, mainTan) < 0.82 || abs(diff) > 0.15 {
                            isPit = diff > 0
                        }
                    }
                }

                rawProjS[k] = proj.s
                rawProjStation[k] = proj.station
                rawProjDistSq[k] = proj.distSq
                dRaw[i][k] = proj.lateral

                if isPit, let pitProj {
                    mode[i][k] = .pitLane
                    pitArc[i][k] = pitProj.arc
                    pitLat[i][k] = 0
                    hint = nil
                } else if proj.distSq > pow(hw + 14.0, 2) && kph < 12.0 {
                    // Parked far off-circuit (e.g., garage/escape road).
                    mode[i][k] = .inactive
                    hint = nil
                } else {
                    hint = proj.station
                    mode[i][k] = kph < 6.0 ? .stationary : .racing
                }
            }

            // Pass 2: Run-level pit hysteresis BEFORE unwrapping `sBase` so rejected pit captures
            // (e.g. grid launches beside the pit wall) NEVER freeze `sBase` or corrupt `lapIndex`!
            var k = 0
            while k < tickCount {
                guard mode[i][k] == .pitLane else { k += 1; continue }
                var endK = k
                while endK < tickCount && mode[i][endK] == .pitLane { endK += 1 }
                let runTicks = endK - k
                let tStart = Double(k) * dt
                let tEnd = Double(endK - 1) * dt
                let inDeclaredPit = pitStops.contains { tEnd >= $0.entryTime - 3.0 && tStart <= $0.exitTime + 3.0 }
                let startsFromGridOrGarage = (k == 0 || mode[i][k - 1] == .inactive)
                let speeds = (k..<endK).map { speedMPS[i][$0] }.sorted()
                let medianSpeed = speeds.isEmpty ? 0.0 : speeds[speeds.count / 2]
                let entersNearStart = pitArc[i][k] < 110.0
                let exitsNearEnd = frame.pitLength > 1.0 && pitArc[i][endK - 1] > frame.pitLength - 110.0
                let isGenuinePit = inDeclaredPit
                    || (startsFromGridOrGarage && medianSpeed < 26.5)
                    || (Double(runTicks) * dt >= 3.5 && medianSpeed < 26.5 && (entersNearStart || exitsNearEnd))
                if !isGenuinePit {
                    for m in k..<endK {
                        mode[i][m] = speedMPS[i][m] < 1.67 ? .stationary : .racing
                    }
                }
                k = endK
            }

            // Pass 3: Unwrap longitudinal progress `sBase` using the FINAL confirmed modes.
            var lapIndex = 0
            var prevTrackS: Double?
            var prevUnwrappedS = 0.0
            for tick in 0..<tickCount {
                let m = mode[i][tick]
                guard m != .inactive else { continue }
                let projS = rawProjS[tick]
                let wasRacing = tick > 0 && mode[i][tick - 1] == .racing
                let wasPit = tick > 0 && mode[i][tick - 1] == .pitLane
                let cleanS: Double
                if m == .pitLane {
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
                sBase[i][tick] = cleanS
                s[i][tick] = cleanS
            }

            // Ensure speed-based stationary vs racing and `speedMPS` agree with actual spatial movement
            // (protects samples with missing `speedKPH` or frozen OpenF1 `car_data` streams like Suzuka 2026).
            for tick in 0..<tickCount where mode[i][tick] == .stationary || mode[i][tick] == .racing {
                let a = max(0, tick - 2)
                let b = min(tickCount - 1, tick + 2)
                if b > a && mode[i][a] != .inactive && mode[i][b] != .inactive {
                    let moved = abs(s[i][b] - s[i][a])
                    let span = Double(b - a) * dt
                    let impliedSpeed = moved / max(dt, span)
                    if mode[i][tick] == .stationary && impliedSpeed > 3.0 {
                        mode[i][tick] = .racing
                        if speedMPS[i][tick] < 1.0 { speedMPS[i][tick] = impliedSpeed }
                    } else if mode[i][tick] == .racing && impliedSpeed < 0.5 && speedMPS[i][tick] < 1.0 {
                        mode[i][tick] = .stationary
                    } else if mode[i][tick] == .racing && abs(speedMPS[i][tick] - impliedSpeed) > 12.0 && impliedSpeed < 110.0 {
                        speedMPS[i][tick] = impliedSpeed
                    }
                }
            }
        }
    }

    mutating func classifyRetiredAndGridStates(options: RaceTrajectoryOptimizer.Options) {
        // 1. Identify when the field begins racing (first tick where >= 30% of active cars are moving).
        var moveStart = 0
        for k in 0..<tickCount {
            var activeCount = 0
            var movingCount = 0
            for i in 0..<count where mode[i][k] != .inactive {
                activeCount += 1
                if mode[i][k] == .racing && speedMPS[i][k] > 5.0 { movingCount += 1 }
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
            var activeCount = 0
            var movingCount = 0
            for i in 0..<count where mode[i][k] != .inactive {
                activeCount += 1
                if mode[i][k] == .racing && speedMPS[i][k] > 8.0 { movingCount += 1 }
            }
            fieldRacing[k] = activeCount >= 2 && Double(movingCount) / Double(activeCount) >= 0.45
        }

        // 3. Detect cars that permanently stop on the main track while the field continues racing
        //    for > 45 s (OpenF1 ghost transponder after an on-track retirement) and pull them onto the shoulder.
        let retiredThresholdTicks = Int(45.0 / dt)
        for i in 0..<count {
            var lastMoving = -1
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                if mode[i][k] == .racing && speedMPS[i][k] > 4.0 {
                    lastMoving = k
                    break
                }
            }
            guard lastMoving >= 0, lastMoving + retiredThresholdTicks < tickCount else { continue }
            // Verify the field continued racing after this car stopped.
            var racingTicksAfter = 0
            for k in (lastMoving + 1)..<tickCount where fieldRacing[k] && mode[i][k] == .stationary {
                racingTicksAfter += 1
            }
            guard racingTicksAfter >= retiredThresholdTicks else { continue }
            let stopK = min(tickCount - 1, lastMoving + 1)
            let stopS = s[i][stopK]
            let hw = frame.halfWidth(at: stopS)
            let raceD = frame.racingLineOffset(at: stopS)
            // Park safely outside `MiamiRoad.locate`'s `hw + 5.0` on-circuit corridor
            // (so 3D playback never clamps a retired car back onto the racing asphalt),
            // choosing the side away from the racing line and away from `Pit.bin`.
            var pullSide: Double = raceD >= 0 ? -1.0 : 1.0
            let candA = frame.evaluate(s: stopS, lateral: pullSide * (hw + 6.5)).xz
            let candB = frame.evaluate(s: stopS, lateral: -pullSide * (hw + 6.5)).xz
            if let pitA = frame.projectPit(candA), let pitB = frame.projectPit(candB), pitA.distSq < pitB.distSq, pitA.distSq < pow(frame.pitHalfWidth + 6.0, 2) {
                pullSide = -pullSide
            }
            let shoulderD = pullSide * (hw + 6.5)
            for k in (lastMoving + 1)..<tickCount where mode[i][k] == .stationary {
                mode[i][k] = .retiredShoulder
                d[i][k] = shoulderD
                s[i][k] = stopS
            }
        }
    }

    // MARK: - Stage 3: Passing & Battle Detection

    func detectPassingEncounters(
        overtakes: [OvertakeEvent],
        options: RaceTrajectoryOptimizer.Options
    ) -> [Encounter] {
        let L = frame.lapLength
        let leadInTicks = max(2, Int((options.passLeadInSeconds / dt).rounded()))
        let leadOutTicks = max(2, Int((options.passLeadOutSeconds / dt).rounded()))
        let mergeGapTicks = max(3, Int((3.5 / dt).rounded()))
        let memoryTicks = max(10, Int((options.sideMemorySeconds / dt).rounded()))
        let launchPackEnd = min(tickCount - 1, raceMoveStartTick + Int((22.0 / dt).rounded()))

        // Index official OpenF1 overtake events by canonical driver pair.
        var driverIndex: [String: Int] = [:]
        for (idx, id) in driverIDs.enumerated() { driverIndex[id] = idx }
        var officialOvertakes: [Int: [(tick: Int, attacker: Int)]] = [:]
        for ev in overtakes {
            guard let att = driverIndex[ev.overtakingDriverID],
                  let def = driverIndex[ev.overtakenDriverID], att != def else { continue }
            let pairKey = min(att, def) * count + max(att, def)
            let tick = max(0, min(tickCount - 1, Int((ev.time / dt).rounded())))
            officialOvertakes[pairKey, default: []].append((tick, att))
        }

        var allEncounters: [Encounter] = []
        var pairMemory: [Int: (endTick: Int, sideForHigh: Int)] = [:]

        for i in 0..<count {
            for j in (i + 1)..<count {
                let pairKey = i * count + j
                let pairOvertakes = officialOvertakes[pairKey] ?? []

                // Collect raw battle trigger ticks for pair (i, j).
                var triggerStart: Int?
                var triggerLast = -1
                var spans: [(start: Int, end: Int, crossing: Bool, explicitAttacker: Int?)] = []
                var spanHadCrossing = false
                var spanExplicitAttacker: Int?
                var prevBothRacing = false
                var prevGap = 0.0
                var consecutiveClose = 0

                for k in 0..<tickCount {
                    let bothRacing = mode[i][k] == .racing && mode[j][k] == .racing
                    if !bothRacing {
                        prevBothRacing = false
                        consecutiveClose = 0
                        continue
                    }
                    let yDiff = abs(frame.evaluate(s: s[i][k], lateral: 0).y - frame.evaluate(s: s[j][k], lateral: 0).y)
                    if yDiff >= 2.5 {
                        prevBothRacing = false
                        consecutiveClose = 0
                        continue
                    }
                    let gap = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                    let absGap = abs(gap)
                    let midS = s[i][k]
                    let curv = abs(frame.curvature(at: midS))
                    let avgSpeed = 0.5 * (speedMPS[i][k] + speedMPS[j][k])
                    let roomForTwo = 2.0 * frame.safeLimit(at: midS, edgeMargin: options.edgeMargin) >= options.solverWidth + 0.12
                    let isHairpin = curv > 0.022 || avgSpeed < 14.0

                    if absGap < 3.6 {
                        consecutiveClose += 1
                    } else {
                        consecutiveClose = 0
                    }

                    var isTrigger = false
                    var crossed = false
                    var att: Int?

                    if prevBothRacing && prevGap * gap <= 0 && abs(gap - prevGap) < 45.0 {
                        // Confirm this is a genuine pass (not 1-tick GPS jitter in a slow train):
                        // overtaker pulls >= 2.5 m ahead OR stays ahead >= 1.2 s within next 3.0 s,
                        // OR matches an official OpenF1 overtake event.
                        let candAtt = prevGap > 0 ? i : (prevGap < 0 ? j : nil)
                        let hasOfficial = pairOvertakes.contains { abs($0.tick - k) <= Int(8.0 / dt) }
                        var sustainedAhead = 0
                        var maxPast = 0.0
                        let lookTicks = min(tickCount - 1, k + Int((3.0 / dt).rounded()))
                        if let candAtt {
                            let candDef = candAtt == i ? j : i
                            if lookTicks >= k {
                                for m in k...lookTicks where mode[i][m] == .racing && mode[j][m] == .racing {
                                    let ahead = TrackFrame.wrappedDelta(s[candAtt][m] - s[candDef][m], length: L)
                                    if ahead > 0.2 {
                                        sustainedAhead += 1
                                        if ahead > maxPast { maxPast = ahead }
                                    }
                                }
                            }
                        }
                        if hasOfficial || maxPast >= 2.5 || sustainedAhead >= max(3, Int((1.2 / dt).rounded())) {
                            // Any genuine confirmed pass gets a smooth passing lane whenever the road fits 2-wide,
                            // even in corners (so faster cars are never trapped behind slower/pitting cars!).
                            if roomForTwo {
                                isTrigger = true
                                crossed = true
                                att = candAtt
                            }
                        }
                    } else if consecutiveClose >= 2 && !isHairpin && roomForTwo && abs(dRaw[i][k] - dRaw[j][k]) > 1.5 {
                        isTrigger = true
                    } else if k >= raceMoveStartTick && k <= launchPackEnd && absGap < 5.0 && !isHairpin && curv < 0.012 && roomForTwo {
                        isTrigger = true
                    } else if absGap < 12.0 && roomForTwo && !pairOvertakes.isEmpty {
                        if let match = pairOvertakes.first(where: { abs($0.tick - k) <= Int(6.0 / dt) }) {
                            isTrigger = true
                            crossed = true
                            att = match.attacker
                        }
                    }

                    prevBothRacing = true
                    prevGap = gap

                    if isTrigger {
                        if let start = triggerStart {
                            if k - triggerLast <= mergeGapTicks {
                                triggerLast = k
                                if crossed { spanHadCrossing = true }
                                if spanExplicitAttacker == nil { spanExplicitAttacker = att }
                            } else {
                                spans.append((start, triggerLast, spanHadCrossing, spanExplicitAttacker))
                                triggerStart = k
                                triggerLast = k
                                spanHadCrossing = crossed
                                spanExplicitAttacker = att
                            }
                        } else {
                            triggerStart = k
                            triggerLast = k
                            spanHadCrossing = crossed
                            spanExplicitAttacker = att
                        }
                    }
                }
                if let start = triggerStart {
                    spans.append((start, triggerLast, spanHadCrossing, spanExplicitAttacker))
                }

                for span in spans {
                    // Expand core overlap window outward while cars remain within `7.8 m` longitudinally.
                    var coreStart = span.start
                    while coreStart > 0 && mode[i][coreStart - 1] == .racing && mode[j][coreStart - 1] == .racing {
                        let g = abs(TrackFrame.wrappedDelta(s[j][coreStart - 1] - s[i][coreStart - 1], length: L))
                        if g > 7.8 { break }
                        if !span.crossing && abs(frame.curvature(at: s[i][coreStart - 1])) > 0.025 { break }
                        coreStart -= 1
                    }
                    var coreEnd = span.end
                    while coreEnd + 1 < tickCount && mode[i][coreEnd + 1] == .racing && mode[j][coreEnd + 1] == .racing {
                        let g = abs(TrackFrame.wrappedDelta(s[j][coreEnd + 1] - s[i][coreEnd + 1], length: L))
                        if g > 7.8 { break }
                        if !span.crossing && abs(frame.curvature(at: s[i][coreEnd + 1])) > 0.025 { break }
                        coreEnd += 1
                    }

                    // Determine attacker & defender at approach.
                    let probeK = max(0, coreStart - 3)
                    let probeGap = TrackFrame.wrappedDelta(s[j][probeK] - s[i][probeK], length: L)
                    let attacker = span.explicitAttacker ?? (probeGap >= 0 ? i : j)
                    let defender = attacker == i ? j : i

                    // Decide persistent side (`sideForHigh`: +1 if `j` runs to the right of `i`).
                    let sideForHigh: Int
                    if let mem = pairMemory[pairKey], coreStart - mem.endTick <= memoryTicks {
                        sideForHigh = mem.sideForHigh
                    } else {
                        let midK = (coreStart + coreEnd) / 2
                        let midS = s[defender][midK]
                        let r = frame.racingLineOffset(at: midS)
                        let lim = frame.safeLimit(at: midS, edgeMargin: options.edgeMargin)
                        let roomRight = lim - r
                        let roomLeft = r + lim
                        let corner = frame.upcomingCorner(from: midS)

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
                            // so the defender can stay right on the racing line.
                            attackerSide = roomRight >= roomLeft ? 1 : -1
                        } else {
                            let rawLatDelta = dRaw[attacker][midK] - dRaw[defender][midK]
                            if abs(rawLatDelta) > 1.2 {
                                attackerSide = rawLatDelta > 0 ? 1 : -1
                            } else {
                                attackerSide = ((i + j) & 1) == 0 ? 1 : -1
                            }
                        }
                        sideForHigh = (attacker == j) ? attackerSide : -attackerSide
                    }
                    pairMemory[pairKey] = (coreEnd, sideForHigh)

                    // Lead-in and lead-out ramps while both cars are racing on main track.
                    var leadIn = coreStart
                    let minLeadIn = max(0, coreStart - leadInTicks)
                    while leadIn > minLeadIn && mode[i][leadIn - 1] == .racing && mode[j][leadIn - 1] == .racing {
                        let g = abs(TrackFrame.wrappedDelta(s[j][leadIn - 1] - s[i][leadIn - 1], length: L))
                        if g > 55.0 { break }
                        leadIn -= 1
                    }
                    var leadOut = coreEnd
                    let maxLeadOut = min(tickCount - 1, coreEnd + leadOutTicks)
                    while leadOut < maxLeadOut && mode[i][leadOut + 1] == .racing && mode[j][leadOut + 1] == .racing {
                        leadOut += 1
                    }

                    allEncounters.append(Encounter(
                        low: i, high: j, attacker: attacker, defender: defender,
                        sideForHigh: sideForHigh, leadInStart: leadIn,
                        coreStart: coreStart, coreEnd: coreEnd, leadOutEnd: leadOut
                    ))
                }
            }
        }
        return allEncounters
    }

    // MARK: - Stage 4: Racing-Line-Anchored Smooth Lateral Solver

    mutating func solveLateralTrajectories(
        encounters: [Encounter],
        options: RaceTrajectoryOptimizer.Options
    ) {
        let L = frame.lapLength

        // Initialize every `.racing` tick strictly on the optimal racing line `d_race(s)`.
        // Stationary cars start near their clamped recorded lateral (resolved cleanly in Stage 5).
        for i in 0..<count {
            for k in 0..<tickCount {
                switch mode[i][k] {
                case .racing:
                    let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                    d[i][k] = min(lim, max(-lim, frame.racingLineOffset(at: s[i][k])))
                case .stationary:
                    let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                    d[i][k] = min(lim, max(-lim, dRaw[i][k]))
                case .pitLane, .inactive, .retiredShoulder:
                    break
                }
            }
        }

        // Bucket active encounters per tick for O(K) lookup.
        var activeAtTick = [[Int]](repeating: [], count: tickCount)
        for (idx, enc) in encounters.enumerated() {
            for k in enc.leadInStart...enc.leadOutEnd {
                activeAtTick[k].append(idx)
            }
        }

        // Track whether tick (i, k) is part of an active passing/battle window (only these may deviate from `d_race`).
        passingMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)
        var coreMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)

        for k in 0..<tickCount {
            let encIndices = activeAtTick[k]
            guard !encIndices.isEmpty else { continue }

            // Collect adjacency & encounter weights for cars active at tick k.
            var adj: [Int: [(other: Int, sideForOther: Int, weight: Double, isCore: Bool, isAttacker: Bool)]] = [:]
            var participants: Set<Int> = []

            for eIdx in encIndices {
                let enc = encounters[eIdx]
                guard mode[enc.low][k] == .racing && mode[enc.high][k] == .racing else { continue }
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
                passingMask[enc.low][k] = true
                passingMask[enc.high][k] = true
                if isCore {
                    coreMask[enc.low][k] = true
                    coreMask[enc.high][k] = true
                }
                adj[enc.low, default: []].append((enc.high, enc.sideForHigh, w, isCore, enc.attacker == enc.low))
                adj[enc.high, default: []].append((enc.low, -enc.sideForHigh, w, isCore, enc.attacker == enc.high))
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

                    let rDef = frame.racingLineOffset(at: s[def][k])
                    let rAtt = frame.racingLineOffset(at: s[att][k])
                    let lim = min(
                        frame.safeLimit(at: s[def][k], edgeMargin: options.edgeMargin),
                        frame.safeLimit(at: s[att][k], edgeMargin: options.edgeMargin)
                    )
                    let maxSpan = 2.0 * lim
                    let sep = min(options.preferredPassSpacing, max(min(options.solverWidth, maxSpan), maxSpan * 0.48))

                    // Keep the defender anchored on `d_race` whenever track width lets the attacker pass cleanly!
                    let dAttFull: Double
                    let dDefFull: Double
                    if attSide > 0 {
                        dAttFull = min(lim, rDef + sep)
                        dDefFull = max(-lim, dAttFull - sep)
                    } else {
                        dAttFull = max(-lim, rDef - sep)
                        dDefFull = min(lim, dAttFull + sep)
                    }
                    d[def][k] = rDef + edge.weight * (dDefFull - rDef)
                    d[att][k] = rAtt + edge.weight * (dAttFull - rAtt)
                } else {
                    // Multi-car pack (3+ cars): pack longitudinally conflicting cars side-by-side up to
                    // track capacity `maxAbreast`, preserving left-to-right side consistency and anchoring
                    // leaders closest to `d_race`. Excess trailing cars stay on `d_race` and are spaced
                    // longitudinally in Stage 5.
                    let ordered = component.sorted { lhs, rhs in
                        let ds = TrackFrame.wrappedDelta(s[lhs][k] - s[rhs][k], length: L)
                        if abs(ds) > 0.25 { return ds > 0 }
                        return lhs < rhs
                    }

                    var placedFull: [Int: Double] = [:]
                    var maxWeight: [Int: Double] = [:]
                    for c in ordered {
                        maxWeight[c] = (adj[c] ?? []).map(\.weight).max() ?? 0
                    }

                    for car in ordered {
                        let rCar = frame.racingLineOffset(at: s[car][k])
                        let lim = frame.safeLimit(at: s[car][k], edgeMargin: options.edgeMargin)
                        let maxAbreast = max(1, Int(floor((2.0 * lim) / options.solverWidth)) + 1)

                        // Only conflict with already-placed cars that are longitudinally close.
                        let partners = ordered.filter { other in
                            guard other != car, placedFull[other] != nil else { return false }
                            let gap = abs(TrackFrame.wrappedDelta(s[car][k] - s[other][k], length: L))
                            if gap < 8.5 { return true }
                            return (adj[car] ?? []).contains { $0.other == other && $0.isCore }
                        }
                        if partners.isEmpty {
                            placedFull[car] = min(lim, max(-lim, rCar))
                            continue
                        }
                        if partners.count >= maxAbreast {
                            // Road is too narrow for another car abreast -> stay on racing line;
                            // Stage 5 will space this trailing car cleanly longitudinally!
                            placedFull[car] = min(lim, max(-lim, rCar))
                            continue
                        }

                        // Find nearest longitudinally conflicting partner as anchor.
                        let anchor = partners.min {
                            abs(TrackFrame.wrappedDelta(s[car][k] - s[$0][k], length: L)) <
                            abs(TrackFrame.wrappedDelta(s[car][k] - s[$1][k], length: L))
                        }!
                        let preferredSide: Int
                        if let edge = adj[anchor]?.first(where: { $0.other == car }) {
                            preferredSide = edge.sideForOther
                        } else if k > 0 && abs(d[car][k - 1] - d[anchor][k - 1]) > 0.5 {
                            preferredSide = d[car][k - 1] >= d[anchor][k - 1] ? 1 : -1
                        } else {
                            preferredSide = rCar <= 0 ? 1 : -1
                        }

                        let cliqueCount = partners.count + 1
                        let sep = min(options.preferredPassSpacing, max(options.solverWidth, (2.0 * lim) / Double(max(1, cliqueCount - 1)) * 0.92))
                        let anchorD = placedFull[anchor]!

                        // Try preferred side, then opposite side, then repack the local clique cleanly within [-lim, +lim].
                        let candA = anchorD + Double(preferredSide) * sep
                        let candB = anchorD - Double(preferredSide) * sep
                        func fits(_ x: Double) -> Bool {
                            x >= -lim && x <= lim && partners.allSatisfy { abs(x - placedFull[$0]!) >= options.solverWidth - 0.05 }
                        }
                        if fits(candA) {
                            placedFull[car] = candA
                        } else if fits(candB) {
                            placedFull[car] = candB
                        } else {
                            // Repack this conflicting clique evenly inside [-lim, +lim] preserving relative order.
                            var clique = partners + [car]
                            clique.sort { u, v in
                                let du = u == car ? candA : placedFull[u]!
                                let dv = v == car ? candA : placedFull[v]!
                                if abs(du - dv) > 1e-4 { return du < dv }
                                return u < v
                            }
                            let span = min(2.0 * lim, Double(clique.count - 1) * sep)
                            let targetCenter = min(lim - span * 0.5, max(-lim + span * 0.5, rCar))
                            let leftEdge = targetCenter - span * 0.5
                            let step = clique.count > 1 ? span / Double(clique.count - 1) : 0
                            for (slotIdx, member) in clique.enumerated() {
                                placedFull[member] = leftEdge + Double(slotIdx) * step
                            }
                        }
                    }

                    for car in ordered {
                        let rCar = frame.racingLineOffset(at: s[car][k])
                        let w = maxWeight[car] ?? 0
                        let full = placedFull[car] ?? rCar
                        let lim = frame.safeLimit(at: s[car][k], edgeMargin: options.edgeMargin)
                        d[car][k] = min(lim, max(-lim, rCar + w * (full - rCar)))
                    }
                }
            }
        }

        // Smooth lateral transitions in passing windows & launch transition (bounded lateral speed & accel)
        // while keeping pure non-passing racing ticks strictly glued to `d_race(s)`.
        let maxDelta = options.maxLateralSpeedMPS * dt
        let maxSecondDiff = options.maxLateralAccelMPS2 * dt * dt
        let transitionMarginTicks = Int((1.5 / dt).rounded())

        for i in 0..<count {
            // Compute deviation from racing line `deltaD[k] = d[i][k] - d_race(s[i][k])`.
            var deltaD = [Double](repeating: 0, count: tickCount)
            var isAdjustable = [Bool](repeating: false, count: tickCount)

            for k in 0..<tickCount {
                if mode[i][k] == .racing {
                    let r = frame.racingLineOffset(at: s[i][k])
                    deltaD[k] = d[i][k] - r
                    if passingMask[i][k] {
                        for m in max(0, k - transitionMarginTicks)...min(tickCount - 1, k + transitionMarginTicks) {
                            if mode[i][m] == .racing { isAdjustable[m] = true }
                        }
                    }
                    // Smooth blend for 2.5 s right after leaving stationary grid / pit lane.
                    if k > 0 && (mode[i][k - 1] == .stationary || mode[i][k - 1] == .pitLane) {
                        let blendLen = Int((2.5 / dt).rounded())
                        let startDelta = mode[i][k - 1] == .stationary ? (d[i][k - 1] - r) : (dRaw[i][k] - r)
                        let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                        let clampedStart = min(lim - r, max(-lim - r, startDelta))
                        for offset in 0..<blendLen where k + offset < tickCount && mode[i][k + offset] == .racing {
                            let u = Double(offset) / Double(blendLen)
                            let w = 1.0 - Self.smoothstep(u)
                            if !passingMask[i][k + offset] {
                                deltaD[k + offset] = clampedStart * w
                            }
                            isAdjustable[k + offset] = true
                        }
                    }
                    // Symmetric smooth blend for 2.5 s approaching pit lane entry.
                    if k + 1 < tickCount && mode[i][k + 1] == .pitLane {
                        let blendLen = Int((2.5 / dt).rounded())
                        let endDelta = dRaw[i][k] - r
                        let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                        let clampedEnd = min(lim - r, max(-lim - r, endDelta))
                        for offset in 0..<blendLen where k - offset >= 0 && mode[i][k - offset] == .racing {
                            let u = Double(offset) / Double(blendLen)
                            let w = 1.0 - Self.smoothstep(u)
                            if !passingMask[i][k - offset] {
                                deltaD[k - offset] = clampedEnd * w
                            }
                            isAdjustable[k - offset] = true
                        }
                    }
                }
            }

            // Smooth `deltaD` across adjustable windows (never moving pure non-passing ticks off 0,
            // and never shrinking core side-by-side passing deltas below their target!).
            for _ in 0..<18 {
                var changed = false
                for k in 1..<(tickCount - 1) where mode[i][k] == .racing && isAdjustable[k] {
                    guard mode[i][k - 1] == .racing && mode[i][k + 1] == .racing else { continue }
                    // Velocity limit on transitions (skip shrinking core pass hold).
                    if !coreMask[i][k] {
                        let avg = 0.25 * deltaD[k - 1] + 0.5 * deltaD[k] + 0.25 * deltaD[k + 1]
                        if abs(avg - deltaD[k]) > 1e-4 {
                            deltaD[k] = avg
                            changed = true
                        }
                    }
                    let speedCapDelta = min(maxDelta, max(1.2, speedMPS[i][k] * 0.18) * dt)
                    let stepPrev = deltaD[k] - deltaD[k - 1]
                    if abs(stepPrev) > speedCapDelta + 1e-4 && !coreMask[i][k] {
                        deltaD[k] = deltaD[k - 1] + copysign(speedCapDelta, stepPrev)
                        changed = true
                    }
                    let bend = deltaD[k - 1] - 2.0 * deltaD[k] + deltaD[k + 1]
                    if abs(bend) > maxSecondDiff + 1e-4 && !coreMask[i][k] {
                        deltaD[k] += 0.35 * (bend - copysign(maxSecondDiff, bend))
                        changed = true
                    }
                }
                if !changed { break }
            }

            for k in 0..<tickCount where mode[i][k] == .racing {
                let r = frame.racingLineOffset(at: s[i][k])
                let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                if isAdjustable[k] {
                    d[i][k] = min(lim, max(-lim, r + deltaD[k]))
                } else {
                    d[i][k] = min(lim, max(-lim, r))
                }
            }
        }
    }

    // MARK: - Stage 5: Coupled Exact 2D SAT OBB Zero-Overlap Solver

    mutating func resolveAllCollisions(
        encounters: [Encounter],
        options: RaceTrajectoryOptimizer.Options
    ) -> (adjustments: Int, maxShiftMeters: Double) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5

        // Index active encounters by (pairKey, tick) for fast lateral-vs-longitudinal decision.
        var passingPairTicks: [Int: [(start: Int, end: Int, sideForHigh: Int)]] = [:]
        for enc in encounters {
            let key = enc.low * count + enc.high
            passingPairTicks[key, default: []].append((enc.leadInStart, enc.leadOutEnd, enc.sideForHigh))
        }
        func activePassSide(_ a: Int, _ b: Int, at k: Int) -> Int? {
            let lo = min(a, b), hi = max(a, b)
            guard let list = passingPairTicks[lo * count + hi] else { return nil }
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
            guard mode[car][k] == .racing else { return }
            let lim = frame.safeLimit(at: s[car][k], edgeMargin: options.edgeMargin)
            if !passingMask[car][k] {
                d[car][k] = min(lim, max(-lim, frame.racingLineOffset(at: s[car][k])))
            } else {
                d[car][k] = min(lim, max(-lim, d[car][k]))
            }
        }

        @inline(__always)
        func overlapsAny(_ car: Int, against others: ArraySlice<Int>, at k: Int) -> Bool {
            let eCar = evaluateCar(car, at: k)
            for other in others {
                let eOther = evaluateCar(other, at: k)
                guard abs(eCar.y - eOther.y) < 2.5 else { continue }
                if OBB2D.overlaps(
                    centerA: eCar.xz, forwardA: eCar.fwd,
                    centerB: eOther.xz, forwardB: eOther.fwd,
                    halfLength: solverHL, halfWidth: solverHW
                ) {
                    return true
                }
            }
            return false
        }

        let maxOuterPasses = 24
        let maxLatStep = options.maxLateralSpeedMPS * dt * 1.45
        let maxBrakeShiftStep = 5.5 * dt

        @inline(__always)
        func propagateBackwardToPrevTick(_ car: Int, from k: Int) -> Bool {
            guard k > 0, mode[car][k] == .racing, mode[car][k - 1] == .racing else { return false }
            let baseStep = max(0.0, sBase[car][k] - sBase[car][k - 1])
            let minForwardStep = min(0.08, baseStep * 0.25)
            let monoCap = s[car][k] - minForwardStep
            let shiftCur = s[car][k] - sBase[car][k]
            let smoothCap = sBase[car][k - 1] + shiftCur + maxBrakeShiftStep
            var cap = min(monoCap, smoothCap)
            // Never pull a launching car backward behind its own stationary grid slot.
            if k >= 2 && mode[car][k - 2] == .stationary {
                cap = max(s[car][k - 2], cap)
            }
            if s[car][k - 1] > cap + 1e-4 {
                s[car][k - 1] = cap
                refreshLateral(car, at: k - 1)
                return true
            }
            return false
        }

        for pass in 0..<maxOuterPasses {
            var spatialConflicts = 0
            var waveChanges = 0

            // Step 1: Topological Reverse-Time Front-to-Back Space-Time Sweep (`k = tickCount - 1` down to `0`).
            // Resolving future-to-past AND front-to-back follows the exact causal DAG of braking queues,
            // so even a 21-car pileup resolves monotonically with ZERO backward jumps in 1–2 passes!
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                var activeMain: [Int] = []
                activeMain.reserveCapacity(count)
                for i in 0..<count {
                    let m = mode[i][k]
                    if m == .racing || m == .stationary || m == .retiredShoulder {
                        activeMain.append(i)
                    }
                }
                if activeMain.count >= 2 {
                    // Partition active cars into local track clusters (connected within 45 m & same elevation deck)
                    // so wrap-around across the start/finish seam is always ordered cleanly without discontinuity.
                    var visited = [Bool](repeating: false, count: activeMain.count)
                    var evalCache = activeMain.map { evaluateCar($0, at: k) }

                    for seedIdx in 0..<activeMain.count where !visited[seedIdx] {
                        visited[seedIdx] = true
                        var clusterLocal = [seedIdx]
                        var qHead = 0
                        while qHead < clusterLocal.count {
                            let uIdx = clusterLocal[qHead]
                            qHead += 1
                            let uCar = activeMain[uIdx]
                            let uY = evalCache[uIdx].y
                            for vIdx in 0..<activeMain.count where !visited[vIdx] {
                                let vCar = activeMain[vIdx]
                                if abs(uY - evalCache[vIdx].y) >= 2.5 { continue }
                                let gap = abs(TrackFrame.wrappedDelta(s[vCar][k] - s[uCar][k], length: L))
                                if gap < 45.0 {
                                    visited[vIdx] = true
                                    clusterLocal.append(vIdx)
                                }
                            }
                        }
                        guard clusterLocal.count >= 2 else { continue }

                        var cluster = clusterLocal.map { activeMain[$0] }
                        let refS = s[cluster[0]][k]
                        let refBaseS = sBase[cluster[0]][k]

                        // Sort strictly front-to-back within this local cluster.
                        cluster.sort { lhs, rhs in
                            let lRet = mode[lhs][k] == .retiredShoulder
                            let rRet = mode[rhs][k] == .retiredShoulder
                            if lRet != rRet { return !lRet }
                            let ds = TrackFrame.wrappedDelta(s[lhs][k] - refS, length: L)
                                - TrackFrame.wrappedDelta(s[rhs][k] - refS, length: L)
                            if abs(ds) > 1e-4 { return ds > 0 }
                            let dsBase = TrackFrame.wrappedDelta(sBase[lhs][k] - refBaseS, length: L)
                                - TrackFrame.wrappedDelta(sBase[rhs][k] - refBaseS, length: L)
                            if abs(dsBase) > 1e-4 { return dsBase > 0 }
                            let gl = gridPositions[lhs] ?? Int.max
                            let gr = gridPositions[rhs] ?? Int.max
                            if gl != gr { return gl < gr }
                            return lhs < rhs
                        }

                        // Resolve each car strictly against all already-placed cars ahead of it (`cluster[0..<idx]`).
                        for idx in 1..<cluster.count {
                            let car = cluster[idx]
                            let placedAhead = cluster[0..<idx]

                            for prevIdx in 0..<idx {
                                let ahead = cluster[prevIdx]
                                let eAhead = evaluateCar(ahead, at: k)
                                let eCar = evaluateCar(car, at: k)
                                guard abs(eAhead.y - eCar.y) < 2.5 else { continue }
                                let broadR = options.solverLength + 2.5
                                guard simd_distance_squared(eAhead.xz, eCar.xz) < broadR * broadR else { continue }
                                guard let pen = OBB2D.penetration(
                                    centerA: eAhead.xz, forwardA: eAhead.fwd,
                                    centerB: eCar.xz, forwardB: eCar.fwd,
                                    roadForward: eAhead.roadTan, roadRight: eAhead.roadRight,
                                    halfLength: solverHL, halfWidth: solverHW
                                ) else { continue }

                                spatialConflicts += 1

                                // Case 1: Retired shoulder car -> push further off-circuit.
                                if mode[car][k] == .retiredShoulder {
                                    let dir: Double = d[car][k] >= d[ahead][k] ? 1.0 : -1.0
                                    d[car][k] += dir * (pen.lat + 0.45)
                                    continue
                                }

                                let limAhead = frame.safeLimit(at: s[ahead][k], edgeMargin: options.edgeMargin)
                                let limCar = frame.safeLimit(at: s[car][k], edgeMargin: options.edgeMargin)
                                let sharedLim = min(limAhead, limCar)
                                let passSide = activePassSide(ahead, car, at: k)
                                let passingStopped = (mode[ahead][k] == .stationary && mode[car][k] == .racing)
                                    || (mode[ahead][k] == .racing && mode[car][k] == .stationary)
                                let canTryLateral = (passSide != nil || passingStopped)
                                    && (2.0 * sharedLim >= options.solverWidth + 0.08)

                                // Case 2: Try clean lateral separation within `[-safeLim, +safeLim]` ONLY for
                                // active passes or passing stopped obstacles, AND never exceeding bounded lateral
                                // velocity (eliminates sideways yaw spikes and tick-to-tick lateral zigzags!).
                                if canTryLateral {
                                    let dir: Double
                                    if let ps = passSide {
                                        dir = Double(ps)
                                    } else if abs(d[car][k] - d[ahead][k]) > 0.1 {
                                        dir = d[car][k] >= d[ahead][k] ? 1.0 : -1.0
                                    } else {
                                        dir = d[ahead][k] <= 0 ? 1.0 : -1.0
                                    }
                                    let origDCar = d[car][k]
                                    let origDAhead = d[ahead][k]
                                    let needed = pen.lat + 0.14

                                    func lateralSmooth(_ idxCar: Int, candidateD: Double) -> Bool {
                                        guard k > 0 && mode[idxCar][k] == .racing && mode[idxCar][k - 1] == .racing else { return true }
                                        return abs(candidateD - d[idxCar][k - 1]) <= maxLatStep
                                    }

                                    // First try moving only `car` (keeping `ahead` untouched on its line).
                                    let soloDCar = min(limCar, max(-limCar, origDCar + dir * needed))
                                    if lateralSmooth(car, candidateD: soloDCar) {
                                        d[car][k] = soloDCar
                                        if !overlapsAny(car, against: placedAhead, at: k) {
                                            passingMask[car][k] = true
                                            continue
                                        }
                                    }

                                    // Next try sharing the shift with `ahead` (only if `ahead` stays smooth & clear of `0..<prevIdx`).
                                    var newDCar = origDCar + dir * needed * 0.65
                                    var newDAhead = origDAhead - dir * needed * 0.35
                                    if newDCar < -limCar {
                                        newDAhead = min(limAhead, newDAhead + (-limCar - newDCar))
                                        newDCar = -limCar
                                    } else if newDCar > limCar {
                                        newDAhead = max(-limAhead, newDAhead - (newDCar - limCar))
                                        newDCar = limCar
                                    }
                                    if newDAhead < -limAhead {
                                        newDCar = min(limCar, newDCar + (-limAhead - newDAhead))
                                        newDAhead = -limAhead
                                    } else if newDAhead > limAhead {
                                        newDCar = max(-limCar, newDCar - (newDAhead - limAhead))
                                        newDAhead = limAhead
                                    }
                                    if lateralSmooth(car, candidateD: newDCar) && lateralSmooth(ahead, candidateD: newDAhead) {
                                        d[car][k] = newDCar
                                        d[ahead][k] = newDAhead
                                        let aheadClear = prevIdx == 0 || !overlapsAny(ahead, against: cluster[0..<prevIdx], at: k)
                                        if aheadClear && !overlapsAny(car, against: placedAhead, at: k) {
                                            passingMask[car][k] = true
                                            passingMask[ahead][k] = true
                                            continue
                                        }
                                    }

                                    // Try opposite side for `car` if passing a stopped obstacle.
                                    if passingStopped {
                                        d[ahead][k] = origDAhead
                                        let oppD = min(limCar, max(-limCar, origDCar - dir * needed))
                                        if lateralSmooth(car, candidateD: oppD) {
                                            d[car][k] = oppD
                                            if !overlapsAny(car, against: placedAhead, at: k) {
                                                passingMask[car][k] = true
                                                continue
                                            }
                                        }
                                    }
                                    // Lateral space exhausted -> revert and resolve strictly longitudinally.
                                    d[car][k] = origDCar
                                    d[ahead][k] = origDAhead
                                }

                                // Case 3: Strictly monotone backward longitudinal push along track `s` until clear
                                // of ALL already-placed cars ahead in the cluster.
                                var innerIter = 0
                                while innerIter < 20 {
                                    innerIter += 1
                                    var maxStep = 0.0
                                    let curEval = evaluateCar(car, at: k)
                                    for checkIdx in 0..<idx {
                                        let blocker = cluster[checkIdx]
                                        let bEval = evaluateCar(blocker, at: k)
                                        guard abs(curEval.y - bEval.y) < 2.5 else { continue }
                                        guard let bPen = OBB2D.penetration(
                                            centerA: bEval.xz, forwardA: bEval.fwd,
                                            centerB: curEval.xz, forwardB: curEval.fwd,
                                            roadForward: bEval.roadTan, roadRight: bEval.roadRight,
                                            halfLength: solverHL, halfWidth: solverHW
                                        ) else { continue }
                                        let curv = frame.curvature(at: s[car][k])
                                        let radiusScale = max(0.38, 1.0 - curv * d[car][k])
                                        let stepBack = max(0.35, (bPen.lon + 0.22) / radiusScale)
                                        if stepBack > maxStep { maxStep = stepBack }
                                    }
                                    guard maxStep > 0 else { break }
                                    s[car][k] -= maxStep
                                    refreshLateral(car, at: k)
                                    totalLonAdjustments += 1
                                    maxLonShift = max(maxLonShift, abs(s[car][k] - sBase[car][k]))
                                }
                                break
                            }
                        }
                        // Refresh cache entries for any cars updated in this cluster.
                        for localIdx in clusterLocal {
                            evalCache[localIdx] = evaluateCar(activeMain[localIdx], at: k)
                        }
                    }
                }

                // Immediately propagate backward monotonicity & smooth braking lead-in to tick `k - 1`
                // BEFORE tick `k - 1` is resolved (exact topological order!).
                if k > 0 {
                    for i in activeMain {
                        if propagateBackwardToPrevTick(i, from: k) {
                            waveChanges += 1
                        }
                    }
                }
            }

            // Step 2: Swept sub-tick (`0.25, 0.50, 0.75` + exact crossing fraction) 2D SAT check in reverse time.
            var midTickConflicts = 0
            for k in stride(from: tickCount - 1, through: 1, by: -1) {
                var activeBoth: [Int] = []
                activeBoth.reserveCapacity(count)
                for i in 0..<count {
                    let m0 = mode[i][k - 1], m1 = mode[i][k]
                    if (m0 == .racing || m0 == .stationary) && (m1 == .racing || m1 == .stationary) {
                        activeBoth.append(i)
                    }
                }
                guard activeBoth.count >= 2 else { continue }

                for aIdx in 0..<activeBoth.count {
                    let i = activeBoth[aIdx]
                    for bIdx in (aIdx + 1)..<activeBoth.count {
                        let j = activeBoth[bIdx]
                        let g0 = TrackFrame.wrappedDelta(s[j][k - 1] - s[i][k - 1], length: L)
                        let g1 = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                        let crossing = g0 * g1 <= 0 && abs(g1 - g0) < 45.0 && abs(g1 - g0) > 1e-4
                        if min(abs(g0), abs(g1)) > 25.0 && !crossing { continue }

                        var probeFractions: [Double] = [0.25, 0.50, 0.75]
                        if crossing {
                            let crossF = min(0.95, max(0.05, abs(g0) / (abs(g0) + abs(g1))))
                            probeFractions.append(crossF)
                        }

                        for frac in probeFractions {
                            let pI = evaluateCarSubTick(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                            let pJ = evaluateCarSubTick(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                            guard abs(pI.y - pJ.y) < 2.5 else { continue }
                            guard let pen = OBB2D.penetration(
                                centerA: pI.xz, forwardA: pI.fwd,
                                centerB: pJ.xz, forwardB: pJ.fwd,
                                roadForward: pI.roadTan, roadRight: pI.roadRight,
                                halfLength: solverHL, halfWidth: solverHW
                            ) else { continue }

                            midTickConflicts += 1
                            let sI = pI.s, dI = pI.d
                            let sJ = pJ.s, dJ = pJ.d
                            let limMid = min(
                                frame.safeLimit(at: sI, edgeMargin: options.edgeMargin),
                                frame.safeLimit(at: sJ, edgeMargin: options.edgeMargin)
                            )
                            let passSide = activePassSide(i, j, at: k)
                            if (passSide != nil || crossing) && (2.0 * limMid >= options.solverWidth + 0.10) {
                                // Smooth dynamic passing corridor (ramp over ±5 ticks so heading never spikes!).
                                let dirInt: Int
                                if let ps = passSide {
                                    dirInt = ps
                                } else if abs(dJ - dI) > 0.15 {
                                    dirInt = dJ >= dI ? 1 : -1
                                } else {
                                    let rMid = frame.racingLineOffset(at: sI)
                                    dirInt = rMid <= 0 ? 1 : -1
                                }
                                let dir = Double(dirInt)
                                let need = pen.lat + 0.22
                                let ramp = 5
                                let wStart = max(0, k - 1 - ramp)
                                let wEnd = min(tickCount - 1, k + ramp)
                                if passSide == nil {
                                    let lo = min(i, j), hi = max(i, j)
                                    let sHigh = i < j ? dirInt : -dirInt
                                    passingPairTicks[lo * count + hi, default: []].append((wStart, wEnd, sHigh))
                                }
                                for tick in wStart...wEnd where mode[i][tick] == .racing && mode[j][tick] == .racing {
                                    let w: Double
                                    if tick == k - 1 || tick == k {
                                        w = 1.0
                                    } else if tick < k - 1 {
                                        w = Self.smoothstep(Double(tick - wStart) / Double(max(1, (k - 1) - wStart)))
                                    } else {
                                        w = Self.smoothstep(Double(wEnd - tick) / Double(max(1, wEnd - k)))
                                    }
                                    let limI = frame.safeLimit(at: s[i][tick], edgeMargin: options.edgeMargin)
                                    let limJ = frame.safeLimit(at: s[j][tick], edgeMargin: options.edgeMargin)
                                    let deltaShift = need * w
                                    var di = d[i][tick] - dir * deltaShift * 0.5
                                    var dj = d[j][tick] + dir * deltaShift * 0.5
                                    if di < -limI { dj = min(limJ, dj + (-limI - di)); di = -limI }
                                    else if di > limI { dj = max(-limJ, dj - (di - limI)); di = limI }
                                    if dj < -limJ { di = min(limI, di + (-limJ - dj)); dj = -limJ }
                                    else if dj > limJ { di = max(-limI, di - (dj - limJ)); dj = limJ }
                                    d[i][tick] = di
                                    d[j][tick] = dj
                                    passingMask[i][tick] = true
                                    passingMask[j][tick] = true
                                }
                            } else if crossing {
                                // Road truly cannot fit 2 cars side-by-side: keep whoever was behind at k-1 behind at k.
                                let front = g0 >= 0 ? j : i
                                let back = front == i ? j : i
                                let curv = frame.curvature(at: s[front][k])
                                let radiusScale = max(0.38, 1.0 - curv * d[front][k])
                                let targetGap = (options.solverLength + 0.35) / radiusScale
                                let curGap = TrackFrame.wrappedDelta(s[front][k] - s[back][k], length: L)
                                if curGap < targetGap {
                                    s[back][k] -= (targetGap - curGap)
                                    refreshLateral(back, at: k)
                                    _ = propagateBackwardToPrevTick(back, from: k)
                                    totalLonAdjustments += 1
                                    maxLonShift = max(maxLonShift, abs(s[back][k] - sBase[back][k]))
                                }
                            } else {
                                // Non-crossing swept overlap (e.g. tight hairpin chord compression or PCHIP bulge):
                                // pull trailing car cleanly backward until sub-tick clears.
                                let back = (abs(g0) > 1e-4 ? (g0 > 0 ? i : j) : (g1 >= 0 ? i : j))
                                let curv = frame.curvature(at: s[back][k])
                                let radiusScale = max(0.38, 1.0 - curv * d[back][k])
                                let push = max(0.50, (pen.lon + 0.28) / radiusScale)
                                s[back][k] -= push
                                refreshLateral(back, at: k)
                                _ = propagateBackwardToPrevTick(back, from: k)
                                totalLonAdjustments += 1
                                maxLonShift = max(maxLonShift, abs(s[back][k] - sBase[back][k]))
                            }
                            break
                        }
                    }
                }
            }

            // Step 3: Smooth forward acceleration recovery (ONLY pulls too-fast catchup down, NEVER reverses!).
            if pass < maxOuterPasses - 2 && (spatialConflicts > 0 || midTickConflicts > 0 || waveChanges > 0) {
                waveChanges += applySmoothForwardRecovery(options: options)
            }

            if spatialConflicts == 0 && midTickConflicts == 0 && waveChanges == 0 {
                break
            }
        }

        // 5D. Final reverse-time mixed-road 2D SAT verification (pit-lane merges with main track + final guarantee).
        enforceFinalZeroOverlapGuarantee(options: options)

        return (totalLonAdjustments, maxLonShift)
    }

    /// Forward smooth recovery pass: limits catch-up rate out of a negative longitudinal shift so
    /// trailing cars accelerate smoothly back toward `sBase` instead of snapping forward.
    private mutating func applySmoothForwardRecovery(options: RaceTrajectoryOptimizer.Options) -> Int {
        let maxRecoveryShiftStep = 4.2 * dt
        var changes = 0
        for i in 0..<count {
            for k in 1..<tickCount {
                guard mode[i][k] == .racing && mode[i][k - 1] == .racing else { continue }
                let shiftPrev = s[i][k - 1] - sBase[i][k - 1]
                guard shiftPrev < -0.02 else { continue }
                let recoveryCap = sBase[i][k] + shiftPrev + maxRecoveryShiftStep
                if s[i][k] > recoveryCap + 1e-4 {
                    let clamped = max(s[i][k - 1] + 0.02, recoveryCap)
                    if clamped < s[i][k] - 1e-4 {
                        s[i][k] = clamped
                        let lim = frame.safeLimit(at: s[i][k], edgeMargin: options.edgeMargin)
                        if !passingMask[i][k] {
                            d[i][k] = min(lim, max(-lim, frame.racingLineOffset(at: s[i][k])))
                        } else {
                            d[i][k] = min(lim, max(-lim, d[i][k]))
                        }
                        changes += 1
                    }
                }
            }
        }
        return changes
    }

    /// Cleanly spaces overlapping standing-start grid cars in realistic 2-wide staggered slots
    /// and blends any initial longitudinal shift gently after lights out so trailing grid cars
    /// never catapult into cars ahead.
    mutating func resolveStationaryGridOverlaps(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5

        // Include every car whose first active tick is `.stationary` within the opening 6 s
        // (covers delayed-first-fix starting grid cars like Suzuka/Monza/Monaco `t = 0.50 s`!).
        let openLimit = min(tickCount - 1, Int((6.0 / dt).rounded()))
        var gridCars: [(car: Int, startTick: Int)] = []
        for i in 0..<count {
            for k in 0...openLimit where mode[i][k] != .inactive {
                if mode[i][k] == .stationary {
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
            let ds = TrackFrame.wrappedDelta(s[lhs.car][lhs.startTick] - s[rhs.car][rhs.startTick], length: L)
            return abs(ds) > 0.1 ? ds > 0 : lhs.car < rhs.car
        }
        let sorted = sortedEntries.map(\.car)
        let startTicks = Dictionary(uniqueKeysWithValues: sortedEntries.map { ($0.car, $0.startTick) })

        // Align every grid car's unwrapped `lapIndex` within `±L/2` of the pole sitter so a car
        // parked right on either side of the start/finish seam (`s ≈ 0` vs `s ≈ L`) never triggers
        // a spurious full-lap `±L` shift in `ds0`!
        let refPoleS = s[sorted[0]][startTicks[sorted[0]]!]
        for car in sorted {
            let stK = startTicks[car]!
            let delta = TrackFrame.wrappedDelta(s[car][stK] - refPoleS, length: L)
            let lapOffset = (refPoleS + delta) - s[car][stK]
            if abs(lapOffset) > L * 0.5 {
                for tick in 0..<tickCount {
                    sBase[car][tick] += lapOffset
                    s[car][tick] += lapOffset
                }
            }
        }

        let poleS = sortedEntries.map { s[$0.car][$0.startTick] }.max() ?? s[sorted[0]][startTicks[sorted[0]]!]
        let poleLim = frame.safeLimit(at: poleS, edgeMargin: options.edgeMargin)
        let canTwoWide = 2.0 * poleLim >= options.solverWidth + 0.10
        let staggerLat = canTwoWide ? min(2.0, max(options.solverWidth * 0.55, poleLim * 0.55)) : 0.0
        let poleSide: Double = dRaw[sorted[0]][startTicks[sorted[0]]!] <= 0 ? -1.0 : 1.0

        var placedS: [Double] = []
        var placedCol: [Int] = []
        placedS.reserveCapacity(sorted.count)
        placedCol.reserveCapacity(sorted.count)

        for (slotIdx, car) in sorted.enumerated() {
            let stK = startTicks[car]!
            let col = canTwoWide ? (slotIdx & 1) : 0
            var targetS = s[car][stK]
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
            s[car][stK] = targetS
            d[car][stK] = targetD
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
                s[car][stK] = targetS
            }

            placedS.append(targetS)
            placedCol.append(col)

            // Hold rock-steady on the grid slot while stationary.
            var k = stK
            while k < tickCount && mode[car][k] == .stationary {
                s[car][k] = targetS
                sBase[car][k] = targetS
                d[car][k] = targetD
                k += 1
            }

            // Gently blend any grid shift after launch at <= 2.5 m/s so cars never catapult into traffic ahead.
            if k < tickCount && mode[car][k] == .racing {
                let ds0 = targetS - sBase[car][k]
                if abs(ds0) > 1e-4 {
                    let blendSeconds = max(6.0, abs(ds0) / 2.5)
                    let blendTicks = max(1, Int((blendSeconds / dt).rounded()))
                    for offset in 0..<blendTicks where k + offset < tickCount && mode[car][k + offset] == .racing {
                        let u = Double(offset) / Double(blendTicks)
                        let w = 1.0 - Self.smoothstep(u)
                        sBase[car][k + offset] += ds0 * w
                        s[car][k + offset] = sBase[car][k + offset]
                    }
                }
            }
        }
    }

    private mutating func resolveMidRaceStationaryOverlaps(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5

        for k in 1..<tickCount {
            var stopped: [Int] = []
            for i in 0..<count where mode[i][k] == .stationary {
                stopped.append(i)
            }
            guard stopped.count >= 2 else { continue }

            stopped.sort { lhs, rhs in
                let ds = TrackFrame.wrappedDelta(s[lhs][k] - s[rhs][k], length: L)
                if abs(ds) > 1e-4 { return ds > 0 }
                return lhs < rhs
            }
            for idx in 1..<stopped.count {
                let car = stopped[idx]
                for _ in 0..<12 {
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
                    s[car][k] -= maxPush
                }
            }
        }
    }

    private mutating func resolvePitLaneCollisions(options: RaceTrajectoryOptimizer.Options) {
        guard frame.pitLength > 1.0 else { return }
        let minLatGap = options.solverWidth
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let maxPitLat = max(0.0, min(2.8, frame.pitHalfWidth - 1.05))
        let canPassBox = 2.0 * maxPitLat >= minLatGap
        let boxOffset = min(maxPitLat, (minLatGap + 0.30) * 0.68)
        let laneOffset = -min(maxPitLat, max(0.0, (minLatGap + 0.30) - boxOffset))

        // 1. Place any car stopped or crawling into/out of a pit box (< 5.0 m/s) cleanly in its
        //    pit-box bay whenever a faster pit car approaches within 28 m, and smoothly guide passing
        //    cars into the fast lane well ahead of the pit box so there are zero mid-tick side jumps!
        if canPassBox {
            for stopped in 0..<count {
                var k = 0
                while k < tickCount {
                    guard mode[stopped][k] == .pitLane && speedMPS[stopped][k] < 5.0 else { k += 1; continue }
                    var endK = k
                    while endK < tickCount && mode[stopped][endK] == .pitLane && speedMPS[stopped][endK] < 5.0 {
                        endK += 1
                    }
                    var anyPasser = false
                    for tick in k..<endK {
                        let boxArc = pitArc[stopped][tick]
                        for other in 0..<count where other != stopped && mode[other][tick] == .pitLane && speedMPS[other][tick] >= speedMPS[stopped][tick] + 3.5 {
                            let dist = abs(pitArc[other][tick] - boxArc)
                            if dist < 28.0 {
                                anyPasser = true
                                let w = dist <= 12.0 ? 1.0 : Self.smoothstep((28.0 - dist) / 16.0)
                                pitLat[other][tick] = min(pitLat[other][tick], laneOffset * w)
                            }
                        }
                    }
                    if anyPasser {
                        let ramp = max(2, Int((1.2 / dt).rounded()))
                        for tick in k..<endK {
                            pitLat[stopped][tick] = boxOffset
                        }
                        for offset in 1...ramp {
                            let w = Self.smoothstep(Double(ramp - offset) / Double(ramp))
                            if k - offset >= 0 && mode[stopped][k - offset] == .pitLane {
                                pitLat[stopped][k - offset] = max(pitLat[stopped][k - offset], boxOffset * w)
                            }
                            if endK - 1 + offset < tickCount && mode[stopped][endK - 1 + offset] == .pitLane {
                                pitLat[stopped][endK - 1 + offset] = max(pitLat[stopped][endK - 1 + offset], boxOffset * w)
                            }
                        }
                    }
                    k = endK
                }
            }
        }

        // 2. Reverse-time exact 2D SAT front-to-back pit queue solver + backward monotonicity + sub-tick check.
        for _ in 0..<10 {
            var anyPitFix = false
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                var pitCars: [Int] = []
                for i in 0..<count where mode[i][k] == .pitLane {
                    pitCars.append(i)
                }
                if pitCars.count >= 2 {
                    pitCars.sort { lhs, rhs in
                        if abs(pitArc[lhs][k] - pitArc[rhs][k]) > 1e-4 {
                            return pitArc[lhs][k] > pitArc[rhs][k]
                        }
                        return lhs < rhs
                    }

                    for idx in 1..<pitCars.count {
                        let back = pitCars[idx]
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
                            if pitArc[back][k] >= maxPush {
                                pitArc[back][k] -= maxPush
                            } else {
                                let deficit = maxPush - pitArc[back][k]
                                pitArc[back][k] = 0
                                for prevIdx in 0..<idx {
                                    pitArc[pitCars[prevIdx]][k] = min(frame.pitLength, pitArc[pitCars[prevIdx]][k] + deficit)
                                }
                            }
                        }
                    }
                }
                // Propagate backward monotonicity along Pit.bin so pit cars never reverse between ticks!
                if k > 0 {
                    for i in pitCars where mode[i][k - 1] == .pitLane {
                        if pitArc[i][k - 1] > pitArc[i][k] {
                            pitArc[i][k - 1] = pitArc[i][k]
                            anyPitFix = true
                        }
                    }
                }
            }
            // Sub-tick pit check between k-1 and k.
            for k in stride(from: tickCount - 1, through: 1, by: -1) {
                var pitBoth: [Int] = []
                for i in 0..<count where mode[i][k - 1] == .pitLane && mode[i][k] == .pitLane {
                    pitBoth.append(i)
                }
                guard pitBoth.count >= 2 else { continue }
                for a in 0..<pitBoth.count {
                    let i = pitBoth[a]
                    for b in (a + 1)..<pitBoth.count {
                        let j = pitBoth[b]
                        for frac in [0.25, 0.50, 0.75] {
                            let arcI = pitArc[i][k - 1] + (pitArc[i][k] - pitArc[i][k - 1]) * frac
                            let latI = pitLat[i][k - 1] + (pitLat[i][k] - pitLat[i][k - 1]) * frac
                            let arcJ = pitArc[j][k - 1] + (pitArc[j][k] - pitArc[j][k - 1]) * frac
                            let latJ = pitLat[j][k - 1] + (pitLat[j][k] - pitLat[j][k - 1]) * frac
                            let pI = frame.evaluatePit(at: arcI, lateral: latI)
                            let pJ = frame.evaluatePit(at: arcJ, lateral: latJ)
                            guard abs(pI.y - pJ.y) < 2.5 else { continue }
                            if let pen = OBB2D.penetration(
                                centerA: pI.xz, forwardA: pI.tangent,
                                centerB: pJ.xz, forwardB: pJ.tangent,
                                roadForward: pI.tangent, roadRight: pI.right,
                                halfLength: solverHL, halfWidth: solverHW
                            ) {
                                let back = pitArc[i][k] <= pitArc[j][k] ? i : j
                                pitArc[back][k] = max(0, pitArc[back][k] - (pen.lon + 0.30))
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

    private mutating func enforceFinalZeroOverlapGuarantee(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5

        for k in stride(from: tickCount - 1, through: 0, by: -1) {
            var activeIndices: [Int] = []
            activeIndices.reserveCapacity(count)
            for i in 0..<count where mode[i][k] != .inactive {
                activeIndices.append(i)
            }
            guard activeIndices.count >= 2 else { continue }

            for _ in 0..<16 {
                var anyOverlap = false
                for aIdx in 0..<activeIndices.count {
                    let i = activeIndices[aIdx]
                    for bIdx in (aIdx + 1)..<activeIndices.count {
                        let j = activeIndices[bIdx]
                        let eI = evaluateCar(i, at: k)
                        let eJ = evaluateCar(j, at: k)
                        guard abs(eI.y - eJ.y) < 2.5 else { continue }
                        guard let pen = OBB2D.penetration(
                            centerA: eI.xz, forwardA: eI.fwd,
                            centerB: eJ.xz, forwardB: eJ.fwd,
                            roadForward: eI.roadTan, roadRight: eI.roadRight,
                            halfLength: solverHL, halfWidth: solverHW
                        ) else { continue }

                        anyOverlap = true
                        let mI = mode[i][k], mJ = mode[j][k]
                        if mI == .retiredShoulder || mJ == .retiredShoulder {
                            let ret = mI == .retiredShoulder ? i : j
                            let other = ret == i ? j : i
                            let dir: Double = d[ret][k] >= d[other][k] ? 1.0 : -1.0
                            d[ret][k] += dir * (pen.lat + 0.5)
                        } else if mI == .pitLane && mJ == .pitLane {
                            let front = pitArc[i][k] >= pitArc[j][k] ? i : j
                            let back = front == i ? j : i
                            let push = pen.lon + 0.30
                            if pitArc[back][k] >= push {
                                pitArc[back][k] -= push
                            } else {
                                pitArc[front][k] = min(frame.pitLength, pitArc[front][k] + push)
                            }
                        } else if mI == .pitLane || mJ == .pitLane {
                            let pitCar = mI == .pitLane ? i : j
                            let mainCar = pitCar == i ? j : i
                            let delta = eI.xz - eJ.xz
                            let signPitBehind = simd_dot(mI == .pitLane ? delta : -delta, eI.roadTan) <= 0
                            if signPitBehind && pitArc[pitCar][k] > pen.lon + 0.35 {
                                pitArc[pitCar][k] -= (pen.lon + 0.35)
                            } else {
                                let lim = frame.safeLimit(at: s[mainCar][k], edgeMargin: options.edgeMargin)
                                let pitPos = evaluateCar(pitCar, at: k).xz
                                let mainEval = evaluateCar(mainCar, at: k)
                                let awayDir: Double = simd_dot(mainEval.xz - pitPos, mainEval.roadRight) >= 0 ? 1.0 : -1.0
                                d[mainCar][k] = min(lim, max(-lim, d[mainCar][k] + awayDir * (pen.lat + 0.30)))
                                let reI = evaluateCar(i, at: k)
                                let reJ = evaluateCar(j, at: k)
                                if OBB2D.overlaps(
                                    centerA: reI.xz, forwardA: reI.fwd,
                                    centerB: reJ.xz, forwardB: reJ.fwd,
                                    halfLength: solverHL, halfWidth: solverHW
                                ) {
                                    if pitArc[pitCar][k] >= pen.lon + 0.35 {
                                        pitArc[pitCar][k] -= (pen.lon + 0.35)
                                    } else {
                                        s[mainCar][k] -= (pen.lon + 0.35)
                                    }
                                }
                            }
                        } else {
                            // Main-track vs main-track fallback: push ONLY `back` backward (preserving leader & monotonicity).
                            let gap = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                            let back = gap >= 0 ? i : j
                            let curv = frame.curvature(at: s[back][k])
                            let scale = max(0.38, 1.0 - curv * d[back][k])
                            let push = max(0.35, (pen.lon + 0.25) / scale)
                            s[back][k] -= push
                            let limBack = frame.safeLimit(at: s[back][k], edgeMargin: options.edgeMargin)
                            if mode[back][k] == .racing && !passingMask[back][k] {
                                d[back][k] = min(limBack, max(-limBack, frame.racingLineOffset(at: s[back][k])))
                            } else {
                                d[back][k] = min(limBack, max(-limBack, d[back][k]))
                            }
                        }
                    }
                }
                if !anyOverlap { break }
            }

            // Also verify exact PCHIP sub-ticks (`0.25, 0.50, 0.75`) between `k - 1` and `k` so
            // any 4 Hz / 60 Hz audit sample between 5 Hz ticks has ZERO physical overlap!
            if k > 0 {
                for _ in 0..<8 {
                    var subHit = false
                    for aIdx in 0..<activeIndices.count {
                        let i = activeIndices[aIdx]
                        guard (mode[i][k - 1] == .racing || mode[i][k - 1] == .stationary)
                            && (mode[i][k] == .racing || mode[i][k] == .stationary) else { continue }
                        for bIdx in (aIdx + 1)..<activeIndices.count {
                            let j = activeIndices[bIdx]
                            guard (mode[j][k - 1] == .racing || mode[j][k - 1] == .stationary)
                                && (mode[j][k] == .racing || mode[j][k] == .stationary) else { continue }
                            let g0 = TrackFrame.wrappedDelta(s[j][k - 1] - s[i][k - 1], length: L)
                            let g1 = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                            if min(abs(g0), abs(g1)) > 20.0 && g0 * g1 > 0 { continue }
                            for frac in [0.25, 0.50, 0.75] {
                                let pI = evaluateCarSubTick(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                let pJ = evaluateCarSubTick(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                guard abs(pI.y - pJ.y) < 2.5 else { continue }
                                guard let pen = OBB2D.penetration(
                                    centerA: pI.xz, forwardA: pI.fwd,
                                    centerB: pJ.xz, forwardB: pJ.fwd,
                                    roadForward: pI.roadTan, roadRight: pI.roadRight,
                                    halfLength: solverHL, halfWidth: solverHW
                                ) else { continue }
                                subHit = true
                                let back = (abs(g0) > 1e-4 ? (g0 > 0 ? i : j) : (g1 >= 0 ? i : j))
                                let curv = frame.curvature(at: s[back][k])
                                let scale = max(0.38, 1.0 - curv * d[back][k])
                                let push = max(0.45, (pen.lon + 0.30) / scale)
                                s[back][k] -= push
                                let limBack = frame.safeLimit(at: s[back][k], edgeMargin: options.edgeMargin)
                                if mode[back][k] == .racing && !passingMask[back][k] {
                                    d[back][k] = min(limBack, max(-limBack, frame.racingLineOffset(at: s[back][k])))
                                } else {
                                    d[back][k] = min(limBack, max(-limBack, d[back][k]))
                                }
                                break
                            }
                        }
                    }
                    if !subHit { break }
                }

                // Preserve forward monotonicity onto `k - 1` if any car was nudged backward at tick `k`.
                for i in activeIndices {
                    if mode[i][k] == .racing && mode[i][k - 1] == .racing && s[i][k - 1] > s[i][k] - 0.02 {
                        let minFloor = (k >= 2 && mode[i][k - 2] == .stationary) ? s[i][k - 2] : -Double.infinity
                        s[i][k - 1] = max(minFloor, s[i][k] - 0.02)
                        let lim = frame.safeLimit(at: s[i][k - 1], edgeMargin: options.edgeMargin)
                        if !passingMask[i][k - 1] {
                            d[i][k - 1] = min(lim, max(-lim, frame.racingLineOffset(at: s[i][k - 1])))
                        } else {
                            d[i][k - 1] = min(lim, max(-lim, d[i][k - 1]))
                        }
                    } else if mode[i][k] == .pitLane && mode[i][k - 1] == .pitLane && pitArc[i][k - 1] > pitArc[i][k] {
                        pitArc[i][k - 1] = pitArc[i][k]
                    }
                }
            }
        }
    }

    /// Evaluates the exact PCHIP sub-tick position and yawed velocity orientation between `k0` and `k0 + 1`,
    /// matching `sampleGeoAndHeading` + `recomputeHeadings` identically.
    private func evaluateCarSubTick(
        _ i: Int,
        k0: Int,
        frac f: Double,
        edgeMargin: Double
    ) -> (xz: SIMD2<Double>, y: Double, fwd: SIMD2<Double>, roadTan: SIMD2<Double>, roadRight: SIMD2<Double>, s: Double, d: Double) {
        let k1 = min(tickCount - 1, k0 + 1)
        let m0 = mode[i][k0], m1 = mode[i][k1]
        let km1 = max(0, k0 - 1)
        let kp2 = min(tickCount - 1, k1 + 1)
        let canCubic = (mode[i][km1] == m0) && (mode[i][kp2] == m1) && (m0 == .racing) && (m1 == .racing)

        @inline(__always)
        func evalAt(_ u: Double) -> (s: Double, d: Double, xz: SIMD2<Double>, y: Double, tan: SIMD2<Double>, rgt: SIMD2<Double>) {
            let sV = canCubic ? Self.pchip(s[i][km1], s[i][k0], s[i][k1], s[i][kp2], t: u) : s[i][k0] + (s[i][k1] - s[i][k0]) * u
            var dV = canCubic ? Self.pchip(d[i][km1], d[i][k0], d[i][k1], d[i][kp2], t: u) : d[i][k0] + (d[i][k1] - d[i][k0]) * u
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let lim = frame.safeLimit(at: sV, edgeMargin: edgeMargin)
                dV = min(lim, max(-lim, dV))
            }
            let p = frame.evaluate(s: sV, lateral: dV)
            return (sV, dV, p.xz, p.y, p.tangent, p.right)
        }

        let cur = evalAt(f)
        let prev = evalAt(max(0.0, f - 0.08))
        let next = evalAt(min(1.0, f + 0.08))
        let delta = next.xz - prev.xz
        let dist = simd_length(delta)
        let fwd: SIMD2<Double>
        if dist > 0.10 {
            let v = delta / dist
            let dotFwd = simd_dot(v, cur.tan)
            let dotRgt = simd_dot(v, cur.rgt)
            let rawSlip = atan2(dotRgt, max(0.05, dotFwd))
            let maxSlip = 0.28 * min(1.0, max(0.0, dotFwd * dist / 0.5))
            let slip = min(maxSlip, max(-maxSlip, rawSlip))
            fwd = cur.tan * cos(slip) + cur.rgt * sin(slip)
        } else {
            fwd = cur.tan
        }
        return (cur.xz, cur.y, fwd, cur.tan, cur.rgt, cur.s, cur.d)
    }

    private func evaluateCar(_ i: Int, at k: Int) -> (
        xz: SIMD2<Double>, y: Double, fwd: SIMD2<Double>, roadTan: SIMD2<Double>, roadRight: SIMD2<Double>
    ) {
        switch mode[i][k] {
        case .pitLane:
            let p = frame.evaluatePit(at: pitArc[i][k], lateral: pitLat[i][k])
            return (p.xz, p.y, p.tangent, p.tangent, p.right)
        case .racing, .stationary, .retiredShoulder:
            let p = frame.evaluate(s: s[i][k], lateral: d[i][k])
            var fwd = p.tangent
            if mode[i][k] == .racing {
                // Blend lateral velocity angle into car heading for exact angled OBB orientation!
                let prevK = max(0, k - 1)
                let nextK = min(tickCount - 1, k + 1)
                if nextK > prevK && mode[i][prevK] == .racing && mode[i][nextK] == .racing {
                    let spanT = Double(nextK - prevK) * dt
                    let vLat = (d[i][nextK] - d[i][prevK]) / spanT
                    let vLon = max(3.0, (s[i][nextK] - s[i][prevK]) / spanT)
                    let slip = min(0.28, max(-0.28, atan2(vLat, vLon)))
                    let c = cos(slip), sn = sin(slip)
                    fwd = p.tangent * c + p.right * sn
                }
            }
            return (p.xz, p.y, fwd, p.tangent, p.right)
        case .inactive:
            let rad = rawHeading[i][k] * .pi / 180.0
            let f = SIMD2(sin(rad), -cos(rad))
            return (rawXZ[i][k], 0, f, f, SIMD2(-f.y, f.x))
        }
    }

    // MARK: - Stage 6: Reconstruct Clean Geographic `DriverRecording`s

    func reconstructRecordings(
        from replay: RaceReplay,
        options: RaceTrajectoryOptimizer.Options
    ) -> [DriverRecording] {
        var result: [DriverRecording] = []
        result.reserveCapacity(count)

        for i in 0..<count {
            let rec = replay.recordings[i]
            let delay = rec.movingStartDelay
            let origSamples = rec.samples

            // Build target timestamp list: preserve every original sample timestamp and optionally
            // fill moving on-track gaps > 0.45 s so passing arcs and corners stay crisp.
            var outSamples: [PositionSample] = []
            outSamples.reserveCapacity(origSamples.count)

            for idx in origSamples.indices {
                let sample = origSamples[idx]

                // Insert smooth intermediate trajectory knots across BOTH short intervals (corners, passes,
                // ReplayMotion's 0.20 s spline grid) AND long red-flag/pit-queue gaps (`>= 4.0 s`) so parked
                // or slowly creeping cars never drift linearly through stationary rivals across sparse gaps!
                if options.insertGapSamples, idx > 0, outSamples.count < 195_000 {
                    let prev = origSamples[idx - 1]
                    let gapDT = sample.time - prev.time
                    if gapDT > 0.16 && prev.time >= delay {
                        let kMid = min(tickCount - 1, max(0, Int(((prev.time + gapDT * 0.5) / dt).rounded())))
                        let mMid = mode[i][kMid]
                        if gapDT < 4.0 && (mMid == .racing || mMid == .pitLane) {
                            let absCurv = mMid == .racing ? abs(frame.curvature(at: s[i][kMid])) : 0.0
                            let isSharpCorner = absCurv > 0.020
                            let triggerGap = isSharpCorner ? 0.16 : 0.22
                            let targetStep = isSharpCorner ? 0.14 : 0.19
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
                        } else if gapDT >= 4.0 && (mMid == .racing || mMid == .pitLane || mMid == .stationary) {
                            // Long red-flag / pit-queue / telemetry dropout gap: emit knots following
                            // the resolved timeline (every 0.5 s while moving, or 2.0 s while stationary)
                            // so linear interpolation never drags a car through a stopped rival!
                            let stepSec = mMid == .racing ? 0.25 : 1.0
                            let maxExtra = min(1200, max(0, 195_000 - outSamples.count))
                            let steps = min(maxExtra, Int(ceil(gapDT / stepSec)))
                            if steps >= 2 {
                                for step in 1..<steps {
                                    let tMid = prev.time + gapDT * Double(step) / Double(steps)
                                    let frac = Double(step) / Double(steps)
                                    let kStep = min(tickCount - 1, max(0, Int((tMid / dt).rounded())))
                                    if mode[i][kStep] == .inactive { continue }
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
            recomputeHeadings(&outSamples)

            result.append(DriverRecording(
                driver: rec.driver,
                samples: outSamples,
                gridPosition: rec.gridPosition,
                stints: rec.stints,
                pitStops: rec.pitStops
            ))
        }
        return result
    }

    private func sampleGeoAndHeading(
        driver i: Int,
        at time: Double,
        fallback: PositionSample,
        edgeMargin: Double
    ) -> (point: GeoPoint, heading: Double) {
        let u = min(Double(tickCount - 1), max(0.0, time / dt))
        let k0 = min(tickCount - 2, max(0, Int(floor(u))))
        let k1 = k0 + 1
        let f = min(1.0, max(0.0, u - Double(k0)))
        let m0 = mode[i][k0]
        let m1 = mode[i][k1]

        if m0 == .inactive && m1 == .inactive {
            return (fallback.point, fallback.heading)
        }
        // Handle start-of-recording (`movingStartDelay`) and end-of-recording (`t > endTimes[i]`)
        // boundaries cleanly without ever interpolating toward `.inactive`'s `.zero` coordinates!
        if m0 != .inactive && m1 == .inactive {
            switch m0 {
            case .pitLane:
                let prevArc = k0 > 0 && mode[i][k0 - 1] == .pitLane ? pitArc[i][k0 - 1] : pitArc[i][k0]
                let arc = min(frame.pitLength, pitArc[i][k0] + max(0.0, pitArc[i][k0] - prevArc) * f)
                let p = frame.evaluatePit(at: arc, lateral: pitLat[i][k0])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .racing, .stationary, .retiredShoulder:
                let prevS = (k0 > 0 && mode[i][k0 - 1] == .racing) ? s[i][k0 - 1] : s[i][k0]
                let stepS = m0 == .racing ? max(0.0, s[i][k0] - prevS) : 0.0
                let sVal = s[i][k0] + stepS * f
                var dVal = d[i][k0]
                if m0 != .retiredShoulder {
                    let lim = frame.safeLimit(at: sVal, edgeMargin: edgeMargin)
                    dVal = min(lim, max(-lim, dVal))
                }
                let p = frame.evaluate(s: sVal, lateral: dVal)
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .inactive:
                return (fallback.point, fallback.heading)
            }
        }
        if m0 == .inactive && m1 != .inactive {
            switch m1 {
            case .pitLane:
                let nextArc = (k1 + 1 < tickCount && mode[i][k1 + 1] == .pitLane) ? pitArc[i][k1 + 1] : pitArc[i][k1]
                let arc = max(0.0, pitArc[i][k1] - max(0.0, nextArc - pitArc[i][k1]) * (1.0 - f))
                let p = frame.evaluatePit(at: arc, lateral: pitLat[i][k1])
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .racing, .stationary, .retiredShoulder:
                let nextS = (k1 + 1 < tickCount && mode[i][k1 + 1] == .racing) ? s[i][k1 + 1] : s[i][k1]
                let stepS = m1 == .racing ? max(0.0, nextS - s[i][k1]) : 0.0
                let sVal = s[i][k1] - stepS * (1.0 - f)
                var dVal = d[i][k1]
                if m1 != .retiredShoulder {
                    let lim = frame.safeLimit(at: sVal, edgeMargin: edgeMargin)
                    dVal = min(lim, max(-lim, dVal))
                }
                let p = frame.evaluate(s: sVal, lateral: dVal)
                return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
            case .inactive:
                return (fallback.point, fallback.heading)
            }
        }
        if m0 == .pitLane && m1 == .pitLane {
            let arc = pitArc[i][k0] + (pitArc[i][k1] - pitArc[i][k0]) * f
            let lat = pitLat[i][k0] + (pitLat[i][k1] - pitLat[i][k0]) * f
            let p = frame.evaluatePit(at: arc, lateral: lat)
            return (frame.xzToGeo(p.xz), Self.headingDeg(from: p.tangent))
        }
        if (m0 == .racing || m0 == .stationary || m0 == .retiredShoulder)
            && (m1 == .racing || m1 == .stationary || m1 == .retiredShoulder) {
            // Fritsch–Carlson monotone cubic Hermite (PCHIP) across 4 continuous ticks:
            // C¹ smooth with mathematically zero overshoot in corners, braking zones, and passes.
            let km1 = max(0, k0 - 1)
            let kp2 = min(tickCount - 1, k1 + 1)
            let canCubic = (mode[i][km1] == m0) && (mode[i][kp2] == m1) && (m0 == .racing) && (m1 == .racing)
            let sVal: Double
            var dVal: Double
            if canCubic {
                sVal = Self.pchip(s[i][km1], s[i][k0], s[i][k1], s[i][kp2], t: f)
                dVal = Self.pchip(d[i][km1], d[i][k0], d[i][k1], d[i][kp2], t: f)
            } else {
                sVal = s[i][k0] + (s[i][k1] - s[i][k0]) * f
                dVal = d[i][k0] + (d[i][k1] - d[i][k0]) * f
            }
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let lim = frame.safeLimit(at: sVal, edgeMargin: edgeMargin)
                dVal = min(lim, max(-lim, dVal))
            }
            var p = frame.evaluate(s: sVal, lateral: dVal)
            // Verify against direct track-segment projection so sharp-hairpin tangent differences
            // can never place a moving car past `halfWidth - 1.10`.
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let check = frame.project(p.xz, headingDeg: Self.headingDeg(from: p.tangent), hintStation: nil)
                let hardLim = max(0.0, frame.halfWidths[check.station] - 1.12)
                if abs(check.lateral) > hardLim {
                    let excess = abs(check.lateral) - hardLim
                    dVal -= copysign(excess + 0.04, dVal)
                    p = frame.evaluate(s: sVal, lateral: dVal)
                }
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
            let ePit = m0 == .pitLane ? e0 : e1
            let projPit = frame.project(ePit.xz, headingDeg: Self.headingDeg(from: ePit.fwd), hintStation: nil)
            let deltaS = TrackFrame.wrappedDelta(projPit.s - s[i][trackK], length: frame.lapLength)
            let sPitUnwrapped = s[i][trackK] + deltaS
            let sStart = m0 == .pitLane ? sPitUnwrapped : s[i][k0]
            let sEnd = m1 == .pitLane ? sPitUnwrapped : s[i][k1]
            let sMid = sStart + (sEnd - sStart) * f
            let dPitLim = frame.safeLimit(at: sPitUnwrapped, edgeMargin: edgeMargin)
            let dPitClamped = min(dPitLim, max(-dPitLim, projPit.lateral))
            let dStart = m0 == .pitLane ? dPitClamped : d[i][k0]
            let dEnd = m1 == .pitLane ? dPitClamped : d[i][k1]
            let limMid = frame.safeLimit(at: sMid, edgeMargin: edgeMargin)
            let dMid = min(limMid, max(-limMid, dStart + (dEnd - dStart) * f))
            let p = frame.evaluate(s: sMid, lateral: dMid)
            // Keep exact pit point on the pit-dominant side if still cleanly inside Pit.bin.
            let pitSide = (m0 == .pitLane && f < 0.35) || (m1 == .pitLane && f > 0.65)
            if pitSide {
                let pPit = frame.evaluatePit(at: pitArc[i][pitK], lateral: pitLat[i][pitK])
                return (frame.xzToGeo(pPit.xz), Self.headingDeg(from: pPit.tangent))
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

    private func recomputeHeadings(_ samples: inout [PositionSample]) {
        guard samples.count >= 2 else { return }
        for idx in samples.indices {
            let cur = samples[idx]
            let prev = samples[max(0, idx - 1)].point
            let next = samples[min(samples.count - 1, idx + 1)].point
            let pPrev = frame.geoToXZ(prev)
            let pNext = frame.geoToXZ(next)
            let delta = pNext - pPrev
            let dist = simd_length(delta)
            let roadRad = cur.heading * .pi / 180.0
            let roadTan = SIMD2(sin(roadRad), -cos(roadRad))
            let roadRgt = SIMD2(-roadTan.y, roadTan.x)
            let h: Double
            if dist > 0.35 {
                let along = simd_dot(delta, roadTan)
                let across = simd_dot(delta, roadRgt)
                if along > 0.15 {
                    let rawSlip = atan2(across, along)
                    let maxSlip = 0.28 * min(1.0, along / 2.5)
                    let slip = min(maxSlip, max(-maxSlip, rawSlip))
                    let dir = roadTan * cos(slip) + roadRgt * sin(slip)
                    h = Self.headingDeg(from: dir)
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
        // Backfill opening stationary heading from first moving heading.
        if let firstMoving = samples.indices.first(where: { idx in
            idx > 0 && simd_distance(frame.geoToXZ(samples[idx].point), frame.geoToXZ(samples[0].point)) > 0.5
        }) {
            let openH = samples[firstMoving].heading
            for idx in 0..<firstMoving {
                let cur = samples[idx]
                samples[idx] = PositionSample(
                    time: cur.time, latitude: cur.latitude, longitude: cur.longitude,
                    heading: openH, speedKPH: cur.speedKPH, racePosition: cur.racePosition,
                    gapToLeader: cur.gapToLeader, throttle: cur.throttle, brake: cur.brake,
                    drs: cur.drs, gear: cur.gear, rpm: cur.rpm
                )
            }
        }
    }

    @inline(__always)
    private static func headingDeg(from forwardXZ: SIMD2<Double>) -> Double {
        let deg = atan2(forwardXZ.x, -forwardXZ.y) * 180.0 / .pi
        let norm = (deg.truncatingRemainder(dividingBy: 360.0) + 360.0).truncatingRemainder(dividingBy: 360.0)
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
