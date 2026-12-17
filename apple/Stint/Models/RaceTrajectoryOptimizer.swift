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

        // Stage 7: Closed-loop verification against `ReplayMotion` (`preparingMotion()` -> `MiamiRoad.place`).
        // Surgically repairs the tiny fraction (< 0.05%) of ticks where C⁴ quintic B-spline
        // interpolation or pit-taper boundary transitions introduce a residual overlap or kerb cut.
        var extraLonAdj = 0
        var finalMaxLonShift = maxLonShift
        if let resolvedRoad, options.verifyPlaybackSplines {
            let (refinedRecs, addedAdj, refinedMaxShift) = try sim.refineAgainstPlaybackSplines(
                recordings: optimizedRecordings,
                baseReplay: validated,
                road: resolvedRoad,
                currentMaxLonShift: finalMaxLonShift,
                options: options
            )
            extraLonAdj = addedAdj
            finalMaxLonShift = refinedMaxShift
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
        let (replay, report) = try optimize(
            saved.replay,
            circuitID: saved.circuitID,
            road: road,
            overtakes: overtakes,
            weather: weather,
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
        if let sourceRaw = preservedRaw {
            let (rectified, rectReport) = try ReplayRectifier.rectifySaved(sourceRaw)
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
            weather: existing.extras.weather,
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
            roadSHA256: report.roadSHA256,
            lineSHA256: report.lineSHA256,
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
                let spd: Double
                if let measured = car.speedKPH {
                    spd = measured
                } else {
                    let t0 = max(availableFrom[i], t - 0.5)
                    let t1 = min(endTimes[i], t + 0.5)
                    if t1 > t0 + 0.05 {
                        let p0 = frame.geoToXZ(recs[i].position(at: t0).point)
                        let p1 = frame.geoToXZ(recs[i].position(at: t1).point)
                        spd = min(370.0, simd_distance(p0, p1) / (t1 - t0) * 3.6)
                    } else {
                        spd = 0
                    }
                }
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
    let canonicalOffsets: [Double]?
    let minLimits: [Double]
    let maxLimits: [Double]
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

        roadSHA256 = loadedRoadSHA
        lineSHA256 = loadedLineSHA

        // Canonical minimum-time/QP racing line + asymmetric track boundaries when <Stem>Line.bin is bundled;
        // otherwise fall back to exact banded minimum-curvature box-QP via `RacingLine.solve`.
        if loadedCanonical.count == n {
            usedCanonicalLine = true
            canonicalOffsets = loadedCanonical.map { Double($0.offset) }
            minLimits = (0..<n).map { i in
                let cap = max(0.0, safeHW[i] - 1.24)
                return max(-cap, min(0.0, Double(loadedCanonical[i].minOffset)))
            }
            maxLimits = (0..<n).map { i in
                let cap = max(0.0, safeHW[i] - 1.24)
                return min(cap, max(0.0, Double(loadedCanonical[i].maxOffset)))
            }
            racingLineKnots = canonicalOffsets!
            stationsPerKnot = 1.0
        } else {
            usedCanonicalLine = false
            canonicalOffsets = nil
            minLimits = (0..<n).map { -max(0.0, safeHW[$0] - options.edgeMargin) }
            maxLimits = (0..<n).map { max(0.0, safeHW[$0] - options.edgeMargin) }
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
                bends.append(curvs[j])
                limits.append(max(0.0, minW - options.racingLineMargin))
            }
            racingLineKnots = RacingLine.solve(curvature: bends, limits: limits, spacing: spacing)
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
        if let direct = canonicalOffsets, !direct.isEmpty {
            let n = direct.count
            let i = ((station % n) + n) % n
            let j = (i + 1) % n
            let f = min(1.0, max(0.0, fraction))
            return direct[i] + (direct[j] - direct[i]) * f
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

    /// Asymmetric drivable bounds `[min, max]` in meters at `s` (negative = left, positive = right).
    /// Respects kerb-riding bounds from `<Stem>Line.bin` while keeping `dRace(s)` strictly feasible
    /// and staying comfortably inside `MiamiPose`'s `halfWidth - 0.96 m` clamp.
    @inline(__always)
    func safeBounds(at s: Double, edgeMargin: Double) -> (min: Double, max: Double) {
        let (i, f) = stationAndFraction(for: s)
        let n = centers.count
        let j = (i + 1) % n
        let k = abs(curvatures[i] + (curvatures[j] - curvatures[i]) * f)
        if usedCanonicalLine {
            let curvCushion = min(0.42, k * 4.8)
            let hwSafe = safeHalfWidths[i] + (safeHalfWidths[j] - safeHalfWidths[i]) * f
            let passMargin = max(edgeMargin, 1.36) + curvCushion * 0.65
            let hardPass = max(0.0, hwSafe - passMargin)
            let loRaw = minLimits[i] + (minLimits[j] - minLimits[i]) * f
            let hiRaw = maxLimits[i] + (maxLimits[j] - maxLimits[i]) * f
            let r = racingLineOffset(station: i, fraction: f)
            let hardRace = max(0.0, hwSafe - 1.30 - curvCushion * 0.35)
            let rClamped = min(hardRace, max(-hardRace, r))
            let lo = min(rClamped, max(-hardPass, min(0.0, loRaw)))
            let hi = max(rClamped, min(hardPass, max(0.0, hiRaw)))
            return (min(0.0, lo), max(0.0, hi))
        }
        let curvCushion = min(0.42, k * 4.8)
        let lim = max(0.0, safeHalfWidth(at: s) - edgeMargin - curvCushion)
        return (-lim, lim)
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
        let n = centers.count
        let key = Self.cellKey(point)
        var raw: [(station: Int, frac: Double, distSq: Double)] = []
        raw.reserveCapacity(32)
        var seen = Set<Int>()
        for dx in -1...1 {
            for dz in -1...1 {
                guard let bucket = grid[key &+ SIMD2(dx, dz)] else { continue }
                for i in bucket where seen.insert(i).inserted {
                    let j = (i + 1) % n
                    let a = centers[i], ab = centers[j] - a
                    let lenSq = simd_length_squared(ab)
                    let t = lenSq > 1e-9 ? min(1.0, max(0.0, simd_dot(point - a, ab) / lenSq)) : 0.0
                    let dSq = simd_distance_squared(point, a + ab * t)
                    raw.append((i, t, dSq))
                }
            }
        }
        if raw.isEmpty {
            var bestI = 0, bestF = 0.0, bestD2 = Double.infinity
            for i in 0..<n {
                let j = (i + 1) % n
                let a = centers[i], ab = centers[j] - a
                let lenSq = simd_length_squared(ab)
                let t = lenSq > 1e-9 ? min(1.0, max(0.0, simd_dot(point - a, ab) / lenSq)) : 0.0
                let dSq = simd_distance_squared(point, a + ab * t)
                if dSq < bestD2 { bestD2 = dSq; bestI = i; bestF = t }
            }
            raw.append((bestI, bestF, bestD2))
        }
        raw.sort { $0.distSq < $1.distSq }
        var branches: [(station: Int, s: Double, lateral: Double, y: Double, distSq: Double, tangent: SIMD2<Double>)] = []
        branches.reserveCapacity(maxCandidates)
        let minSep = min(35, max(6, n / 12))
        for item in raw {
            let distinct = branches.allSatisfy { b in
                let diff = abs(item.station - b.station)
                return min(diff, n - diff) >= minSep
            }
            guard distinct else { continue }
            let fin = finishProjection(point: point, station: item.station, frac: item.frac, distSq: item.distSq)
            branches.append((fin.station, fin.s, fin.lateral, fin.y, fin.distSq, tangents[item.station]))
            if branches.count >= maxCandidates { break }
        }
        return branches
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

private final class TimelineState {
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
    var rainfall: [Double]
    var raceMoveStartTick: Int = 0
    /// Off-circuit park coordinate appended when a retired driver's recording terminates > 45 s
    /// before the race finishes while the field keeps racing (prevents clamping on the racing line).
    var retiredParkPoint: [SIMD2<Double>?]

    private struct HMMCandidate {
        enum Branch: UInt8 { case main, pit, offTrack }
        let branch: Branch
        let station: Int
        let s: Double
        let lateral: Double
        let y: Double
        let distSq: Double
        let mainDistSq: Double
        let tangent: SIMD2<Double>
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
        retiredParkPoint = Array(repeating: nil, count: count)

        // Precompute per-tick rainfall (0..1) from race-pack weather stream for wet-line prior.
        var rainSeries = [Double](repeating: 0, count: tickCount)
        if !weather.isEmpty {
            let extras = RacePackExtras(weather: weather)
            for k in 0..<tickCount {
                rainSeries[k] = extras.weather(at: Double(k) * dt)?.rainfall ?? 0
            }
        }
        rainfall = rainSeries

        let L = frame.lapLength
        let pitReachSq = pow(frame.pitHalfWidth + 14.0, 2)
        let pitNearSq = pow(frame.pitHalfWidth + 4.8, 2)

        for i in 0..<count {
            // 2-Branch Hidden Markov Model (HMM) map matcher with Viterbi decoding:
            // Hidden states = topologically distinct main-track branches (including both decks of
            // figure-8 crossovers like Suzuka and both legs of hairpins) + Pit.bin + off-track parked.
            let baseRec = replay.recordings[i]
            let pitStops = baseRec.pitStops ?? []
            var rawProjS = [Double](repeating: 0, count: tickCount)

            var candsByTick = [[HMMCandidate]](repeating: [], count: tickCount)
            var inDeclaredPitTick = [Bool](repeating: false, count: tickCount)
            var activeTicks: [Int] = []
            activeTicks.reserveCapacity(tickCount)

            // Pass 1: Build HMM candidate observations and emission negative log-likelihoods.
            for k in 0..<tickCount {
                let t = Double(k) * dt
                guard t >= availableFrom[i], t <= endTimes[i] else {
                    mode[i][k] = .inactive
                    continue
                }
                activeTicks.append(k)
                let car = baseRec.position(at: t)
                let p = frame.geoToXZ(car.point)
                rawXZ[i][k] = p
                rawHeading[i][k] = car.heading
                let rawKPH: Double
                if let measured = car.speedKPH {
                    rawKPH = measured
                } else {
                    let t0 = max(availableFrom[i], t - 0.5)
                    let t1 = min(endTimes[i], t + 0.5)
                    if t1 > t0 + 0.05 {
                        let p0 = frame.geoToXZ(baseRec.position(at: t0).point)
                        let p1 = frame.geoToXZ(baseRec.position(at: t1).point)
                        let v = simd_distance(p0, p1) / (t1 - t0)
                        rawKPH = min(370.0, v * 3.6)
                    } else {
                        rawKPH = 0
                    }
                }
                let kph = rawKPH
                speedMPS[i][k] = kph / 3.6
                let rad = car.heading * .pi / 180.0
                let travel = SIMD2(sin(rad), -cos(rad))
                let inPitStop = pitStops.contains { t >= $0.entryTime - 2.0 && t <= $0.exitTime + 2.0 }
                inDeclaredPitTick[k] = inPitStop

                let branches = frame.projectBranches(p, maxCandidates: 4)
                let bestMain = branches[0]
                let bestHW = frame.halfWidths[bestMain.station]
                let pitProj = frame.projectPit(p)

                var tickCands: [HMMCandidate] = []
                tickCands.reserveCapacity(6)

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
                    tickCands.append(HMMCandidate(
                        branch: .main, station: b.station, s: b.s, lateral: b.lateral,
                        y: b.y, distSq: b.distSq, mainDistSq: b.distSq,
                        tangent: b.tangent, pitArc: 0, emissionCost: emit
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
                        tickCands.append(HMMCandidate(
                            branch: .pit, station: bestMain.station, s: bestMain.s, lateral: bestMain.lateral,
                            y: pitProj.y, distSq: pitProj.distSq, mainDistSq: bestMain.distSq,
                            tangent: pitProj.tangent, pitArc: pitProj.arc, emissionCost: emit
                        ))
                    }
                }

                // Off-track / garage-parked state when stationary far outside both road corridors.
                if kph < 12.0 && bestMain.distSq > pow(bestHW + 14.0, 2) && !pitClose {
                    tickCands.append(HMMCandidate(
                        branch: .offTrack, station: bestMain.station, s: bestMain.s, lateral: bestMain.lateral,
                        y: bestMain.y, distSq: bestMain.distSq, mainDistSq: bestMain.distSq,
                        tangent: bestMain.tangent, pitArc: 0, emissionCost: 0.1
                    ))
                }

                candsByTick[k] = tickCands
            }

            // Pass 2: Viterbi forward DP + backward trace across all active ticks.
            if !activeTicks.isEmpty {
                let mActive = activeTicks.count
                var dp = [[Double]](repeating: [], count: mActive)
                var backptr = [[Int]](repeating: [], count: mActive)
                let firstK = activeTicks[0]
                let firstCands = candsByTick[firstK]
                dp[0] = firstCands.map { cand in
                    var c = cand.emissionCost
                    // Avoid starting a grid car in `.pit` due to 1–2 ticks of opening GPS scatter near the pit wall;
                    // a genuine pit-lane starter (e.g. Miami HAD, stationary > 10 m off main track for many seconds)
                    // easily overcomes this initial prior across subsequent ticks.
                    if cand.branch == .pit && !inDeclaredPitTick[firstK] {
                        let startKPH = speedMPS[i][firstK] * 3.6
                        let farOffMain = cand.mainDistSq > pow(frame.halfWidths[cand.station] + 6.0, 2)
                        if startKPH > 15.0 || !farOffMain { c += 18.0 }
                    }
                    return c
                }
                backptr[0] = [Int](repeating: -1, count: firstCands.count)

                for aIdx in 1..<mActive {
                    let prevK = activeTicks[aIdx - 1]
                    let curK = activeTicks[aIdx]
                    let prevCands = candsByTick[prevK]
                    let curCands = candsByTick[curK]
                    let stepDT = Double(curK - prevK) * dt
                    let gpsDisp = simd_distance(rawXZ[i][curK], rawXZ[i][prevK])
                    let avgSpd = 0.5 * (speedMPS[i][prevK] + speedMPS[i][curK])
                    let expectedDisp = avgSpd * stepDT
                    let maxPlausibleStep = max(35.0, expectedDisp * 2.2 + 22.0)
                    let curKPH = speedMPS[i][curK] * 3.6
                    let inPitWin = inDeclaredPitTick[curK] || inDeclaredPitTick[prevK]

                    var curDP = [Double](repeating: Double.infinity, count: curCands.count)
                    var curBP = [Int](repeating: 0, count: curCands.count)

                    for cIdx in 0..<curCands.count {
                        let cur = curCands[cIdx]
                        var bestScore = Double.infinity
                        var bestPrev = 0
                        for pIdx in 0..<prevCands.count {
                            let prev = prevCands[pIdx]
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
                                let curOutsideMain = cur.mainDistSq > pow(frame.halfWidths[cur.station] + 2.5, 2)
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
                                let racingCleanlyOnMain = curKPH > 110.0 && cur.mainDistSq <= pow(frame.halfWidths[cur.station], 2)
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
                            let score = dp[aIdx - 1][pIdx] + trans + cur.emissionCost
                            if score < bestScore {
                                bestScore = score
                                bestPrev = pIdx
                            }
                        }
                        curDP[cIdx] = bestScore
                        curBP[cIdx] = bestPrev
                    }
                    dp[aIdx] = curDP
                    backptr[aIdx] = curBP
                }

                // Backtrack globally optimal Viterbi branch sequence.
                var chosen = [Int](repeating: 0, count: mActive)
                var bestEnd = 0
                var bestEndScore = Double.infinity
                for cIdx in 0..<dp[mActive - 1].count {
                    if dp[mActive - 1][cIdx] < bestEndScore {
                        bestEndScore = dp[mActive - 1][cIdx]
                        bestEnd = cIdx
                    }
                }
                chosen[mActive - 1] = bestEnd
                if mActive >= 2 {
                    for aIdx in stride(from: mActive - 1, through: 1, by: -1) {
                        chosen[aIdx - 1] = backptr[aIdx][chosen[aIdx]]
                    }
                }

                for aIdx in 0..<mActive {
                    let k = activeTicks[aIdx]
                    let state = candsByTick[k][chosen[aIdx]]
                    rawProjS[k] = state.s
                    dRaw[i][k] = state.lateral
                    switch state.branch {
                    case .main:
                        mode[i][k] = speedMPS[i][k] < 1.67 ? .stationary : .racing
                    case .pit:
                        mode[i][k] = .pitLane
                        pitArc[i][k] = state.pitArc
                        pitLat[i][k] = 0
                    case .offTrack:
                        mode[i][k] = .inactive
                    }
                }
            }

            // Pass 3: Unwrap longitudinal progress `sBase` using the Viterbi-confirmed branch sequence.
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

            // Pass 4: Repair hairpin cut-locus projection jumps (e.g., Spa La Source / Monaco Fairmont)
            // AND high-speed OpenF1 GPS teleport spikes (e.g., Spa Eau Rouge / Kemmel Straight 100–200 m
            // jumps in a single tick) using speed-weighted monotone interpolation across the jump bracket.
            var k = 1
            while k < tickCount - 1 {
                guard mode[i][k] == .racing && mode[i][k - 1] == .racing else { k += 1; continue }
                let ds = sBase[i][k] - sBase[i][k - 1]
                let refSpd = max(5.0, max(speedMPS[i][k - 1], speedMPS[i][k]))
                let curv = max(abs(frame.curvature(at: sBase[i][k - 1])), abs(frame.curvature(at: sBase[i][k])))
                let jumpLimit = curv > 0.020 ? max(8.0, refSpd * dt * 1.65 + 2.0) : max(18.0, refSpd * dt * 1.85 + 5.0)
                if ds > jumpLimit && ds < 360.0 {
                    // Find clean entry & exit bracket around the discontinuity (`±5` ticks), stepping back
                    // across any preceding frozen-GPS plateau (e.g. Hungaroring quantized 3–6 s jumps) directly
                    // along Road.bin's canonical arc-length `sBase`.
                    var left = max(0, k - 5)
                    while left > 1 && mode[i][left - 1] == .racing
                        && speedMPS[i][left - 1] > 8.0
                        && (sBase[i][left] - sBase[i][left - 1]) < 0.15
                        && (k - left) < 40 {
                        left -= 1
                    }
                    while left < k - 1 && mode[i][left] != .racing { left += 1 }
                    var right = min(tickCount - 1, k + 5)
                    while right > k && mode[i][right] != .racing { right -= 1 }
                    if right > left + 1 && sBase[i][right] > sBase[i][left] {
                        let spanS = sBase[i][right] - sBase[i][left]
                        var cumW = [Double](repeating: 0, count: right - left + 1)
                        for idx in 1..<(right - left + 1) {
                            let v = max(4.0, 0.5 * (speedMPS[i][left + idx - 1] + speedMPS[i][left + idx]))
                            cumW[idx] = cumW[idx - 1] + v
                        }
                        let totalW = max(1e-6, cumW.last!)
                        for idx in 1..<(right - left) {
                            let smoothS = sBase[i][left] + spanS * (cumW[idx] / totalW)
                            sBase[i][left + idx] = smoothS
                            s[i][left + idx] = smoothS
                        }
                        k = right + 1
                        continue
                    }
                }
                k += 1
            }

            // Ensure speed-based stationary vs racing and `speedMPS` agree with actual spatial movement
            // (protects samples with missing `speedKPH` or frozen OpenF1 `car_data` streams like
            // Suzuka/Budapest/Miami where a stopped/retired car continues transmitting 10–60 km/h).
            for tick in 0..<tickCount where mode[i][tick] == .stationary || mode[i][tick] == .racing {
                let a = max(0, tick - 2)
                let b = min(tickCount - 1, tick + 2)
                if b > a && mode[i][a] != .inactive && mode[i][b] != .inactive {
                    let moved = abs(s[i][b] - s[i][a])
                    let span = Double(b - a) * dt
                    let impliedSpeed = moved / max(dt, span)
                    let wa = max(0, tick - 12), wb = min(tickCount - 1, tick + 12)
                    let longMoved = (wb > wa && mode[i][wa] != .inactive && mode[i][wb] != .inactive)
                        ? abs(s[i][wb] - s[i][wa])
                        : moved
                    let longSpan = Double(max(1, wb - wa)) * dt
                    let longSpeed = longMoved / longSpan
                    if mode[i][tick] == .stationary && impliedSpeed > 1.35 {
                        mode[i][tick] = .racing
                        if speedMPS[i][tick] < 1.0 { speedMPS[i][tick] = impliedSpeed }
                    } else if mode[i][tick] == .racing && ((impliedSpeed < 0.5 && speedMPS[i][tick] < 1.0) || (longSpan >= 3.0 && longSpeed < 0.35 && impliedSpeed < 0.5)) {
                        mode[i][tick] = .stationary
                        speedMPS[i][tick] = 0
                    } else if mode[i][tick] == .racing && abs(speedMPS[i][tick] - impliedSpeed) > 12.0 && impliedSpeed < 110.0 {
                        speedMPS[i][tick] = impliedSpeed
                    }
                }
            }
        }
    }

    func classifyRetiredAndGridStates(options: RaceTrajectoryOptimizer.Options) {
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
        for i in 0..<count {
            var lastMoving = -1
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                let m = mode[i][k]
                guard m == .racing || m == .pitLane else { continue }
                let prevK = max(0, k - moveWindow)
                let movedTrack = (m == .racing && mode[i][prevK] == .racing) ? abs(s[i][k] - s[i][prevK]) : 0.0
                let movedPit = (m == .pitLane && mode[i][prevK] == .pitLane) ? abs(pitArc[i][k] - pitArc[i][prevK]) : 0.0
                let spatialSpd = max(movedTrack, movedPit) / max(dt, Double(k - prevK) * dt)
                if spatialSpd > 2.0 || (k < moveWindow && speedMPS[i][k] > 3.5) {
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
            let anchorS = s[i][stopK]
            let anchorPit = pitArc[i][stopK]
            for k in (effectiveLastMoving + 1)..<tickCount where fieldRacing[k] {
                let m = mode[i][k]
                if Double(k) * dt > endTimes[i] {
                    racingTicksAfter += 1
                } else if m == .stationary || (m == .racing && abs(s[i][k] - anchorS) < 12.0) {
                    racingTicksAfter += 1
                } else if m == .pitLane && (speedMPS[i][k] < 1.5 || abs(pitArc[i][k] - anchorPit) < 6.0) {
                    racingTicksAfter += 1
                    stoppedInPitCount += 1
                }
            }
            guard racingTicksAfter >= retiredThresholdTicks else { continue }
            let minParkDist = endedEarly ? 60.0 : 14.0
            let parkXZ: SIMD2<Double>
            if stoppedInPitCount >= retiredThresholdTicks / 2 && mode[i][stopK] == .pitLane {
                let stopPitArc = pitArc[i][stopK]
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
                let stopS = s[i][stopK]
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
            for k in (effectiveLastMoving + 1)..<tickCount where mode[i][k] != .inactive {
                mode[i][k] = .retiredShoulder
                s[i][k] = parkProj.s
                d[i][k] = parkProj.lateral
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
                var spans: [(start: Int, end: Int, crossing: Bool, explicitAttacker: Int?, confidence: Double)] = []
                var spanHadCrossing = false
                var spanExplicitAttacker: Int?
                var spanConfidence = 1.0
                var prevBothRacing = false
                var prevGap = 0.0
                var consecutiveClose = 0
                var consecutiveOverlap = 0

                for k in 0..<tickCount {
                    let bothRacing = mode[i][k] == .racing && mode[j][k] == .racing
                    if !bothRacing {
                        prevBothRacing = false
                        consecutiveClose = 0
                        consecutiveOverlap = 0
                        continue
                    }
                    let yDiff = abs(frame.evaluate(s: s[i][k], lateral: 0).y - frame.evaluate(s: s[j][k], lateral: 0).y)
                    if yDiff >= 2.5 {
                        prevBothRacing = false
                        consecutiveClose = 0
                        consecutiveOverlap = 0
                        continue
                    }
                    let gap = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                    let absGap = abs(gap)
                    let midS = s[i][k]
                    let curv = abs(frame.curvature(at: midS))
                    let avgSpeed = 0.5 * (speedMPS[i][k] + speedMPS[j][k])
                    let bounds = frame.safeBounds(at: midS, edgeMargin: options.edgeMargin)
                    let corridorWidth = bounds.max - bounds.min
                    let roomForTwo = corridorWidth >= options.solverWidth + 0.10
                    let isHairpin = curv > 0.022 || avgSpeed < 14.0

                    if absGap < 4.2 {
                        consecutiveClose += 1
                    } else {
                        consecutiveClose = 0
                    }
                    if absGap < options.solverLength - 0.55 {
                        consecutiveOverlap += 1
                    } else {
                        consecutiveOverlap = 0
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
                                trigConfidence = hasOfficial ? 3.5 : 3.0
                            }
                        }
                    } else if consecutiveClose >= 2 && !isHairpin && roomForTwo && abs(dRaw[i][k] - dRaw[j][k]) > 1.5 {
                        isTrigger = true
                        trigConfidence = 2.0
                    } else if k >= raceMoveStartTick && k <= launchPackEnd && absGap < 5.0 && !isHairpin && curv < 0.012 && roomForTwo {
                        isTrigger = true
                        trigConfidence = 1.5
                    } else if absGap < 12.0 && roomForTwo && !pairOvertakes.isEmpty {
                        if let match = pairOvertakes.first(where: { abs($0.tick - k) <= Int(6.0 / dt) }) {
                            isTrigger = true
                            crossed = true
                            att = match.attacker
                            trigConfidence = 3.5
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

                    // Decide persistent discrete homotopy side (`sideForHigh`: +1 if `j` runs to the right of `i`).
                    let sideForHigh: Int
                    if let mem = pairMemory[pairKey], coreStart - mem.endTick <= memoryTicks {
                        sideForHigh = mem.sideForHigh
                    } else {
                        let midK = (coreStart + coreEnd) / 2
                        let midS = s[defender][midK]
                        let r = frame.racingLineOffset(at: midS)
                        let b = frame.safeBounds(at: midS, edgeMargin: options.edgeMargin)
                        let roomRight = b.max - r
                        let roomLeft = r - b.min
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
                            // so the defender can stay right on Layer 0 (`d_race`).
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
                        sideForHigh: sideForHigh, confidence: span.confidence,
                        leadInStart: leadIn, coreStart: coreStart, coreEnd: coreEnd, leadOutEnd: leadOut
                    ))
                }
            }
        }
        return allEncounters
    }

    // MARK: - Stage 4: Multilayer Lattice Lateral Solver with Acyclic Homotopy Locking

    func solveLateralTrajectories(
        encounters: [Encounter],
        options: RaceTrajectoryOptimizer.Options
    ) {
        let L = frame.lapLength

        // Layer 0 anchor `dAnchor[i][k]` = canonical racing line `d_race(s)`, softly blended toward
        // `dRaw` ONLY when a sustained low-jitter lateral deviation is corroborated by wet weather
        // (`rainfall > 0.15`) or a closely trailing rival (`6..18 m` behind, defensive line).
        var dAnchor = Array(repeating: Array(repeating: 0.0, count: tickCount), count: count)
        var softPriorMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)

        // Identify per-tick close trailing rival (`6..18 m` behind on same elevation deck).
        var hasTrailingRival = Array(repeating: Array(repeating: false, count: tickCount), count: count)
        for k in 0..<tickCount {
            for i in 0..<count where mode[i][k] == .racing {
                let yi = frame.evaluate(s: s[i][k], lateral: 0).y
                for j in 0..<count where j != i && mode[j][k] == .racing {
                    let gapAhead = TrackFrame.wrappedDelta(s[i][k] - s[j][k], length: L)
                    guard gapAhead >= 6.0 && gapAhead <= 18.0 else { continue }
                    let yj = frame.evaluate(s: s[j][k], lateral: 0).y
                    if abs(yi - yj) < 2.5 {
                        hasTrailingRival[i][k] = true
                        break
                    }
                }
            }
        }

        // Initialize Layer 0 (`dAnchor`) and base `d` inside asymmetric track boundaries `[b.min, b.max]`.
        let minHoldTicks = max(6, Int((1.6 / dt).rounded()))
        let priorRampTicks = max(2, Int((0.8 / dt).rounded()))
        for i in 0..<count {
            var smoothRaw = [Double](repeating: 0, count: tickCount)
            var rawStd = [Double](repeating: Double.infinity, count: tickCount)
            var corroborated = [Bool](repeating: false, count: tickCount)

            for k in 0..<tickCount {
                switch mode[i][k] {
                case .racing:
                    let r = frame.clampLateral(frame.racingLineOffset(at: s[i][k]), at: s[i][k], edgeMargin: options.edgeMargin)
                    dAnchor[i][k] = r
                    d[i][k] = r
                    // 5-tick moving mean & standard deviation of `dRaw`.
                    var sum = 0.0
                    var sumSq = 0.0
                    var cnt = 0
                    for m in max(0, k - 2)...min(tickCount - 1, k + 2) where mode[i][m] == .racing {
                        let v = dRaw[i][m]
                        sum += v
                        sumSq += v * v
                        cnt += 1
                    }
                    if cnt >= 3 {
                        let mean = sum / Double(cnt)
                        let variance = max(0.0, sumSq / Double(cnt) - mean * mean)
                        smoothRaw[k] = mean
                        rawStd[k] = sqrt(variance)
                        let b = frame.safeBounds(at: s[i][k], edgeMargin: options.edgeMargin)
                        let isWet = k < rainfall.count && rainfall[k] > 0.15
                        let isDefensive = hasTrailingRival[i][k]
                        if (isWet || isDefensive)
                            && rawStd[k] < 0.65
                            && mean >= b.min + 0.30 && mean <= b.max - 0.30
                            && abs(mean - r) > 1.35 {
                            corroborated[k] = true
                        }
                    }
                case .stationary:
                    let clamped = frame.clampLateral(dRaw[i][k], at: s[i][k], edgeMargin: options.edgeMargin)
                    dAnchor[i][k] = clamped
                    d[i][k] = clamped
                case .pitLane, .inactive, .retiredShoulder:
                    break
                }
            }

            // Apply soft wet/defensive prior only over sustained spans (`>= minHoldTicks`).
            var k = 0
            while k < tickCount {
                guard corroborated[k] else { k += 1; continue }
                var end = k
                while end < tickCount && corroborated[end] { end += 1 }
                if end - k >= minHoldTicks {
                    let wStart = max(0, k - priorRampTicks)
                    let wEnd = min(tickCount - 1, end - 1 + priorRampTicks)
                    for m in wStart...wEnd where mode[i][m] == .racing {
                        let rampW: Double
                        if m < k {
                            rampW = Self.smoothstep(Double(m - wStart) / Double(max(1, k - wStart)))
                        } else if m >= end {
                            rampW = Self.smoothstep(Double(wEnd - m) / Double(max(1, wEnd - (end - 1))))
                        } else {
                            rampW = 1.0
                        }
                        let blend = 0.55 * rampW
                        let target = frame.clampLateral(smoothRaw[min(end - 1, max(k, m))], at: s[i][m], edgeMargin: options.edgeMargin)
                        let shifted = frame.clampLateral(dAnchor[i][m] + blend * (target - dAnchor[i][m]), at: s[i][m], edgeMargin: options.edgeMargin)
                        dAnchor[i][m] = shifted
                        d[i][m] = shifted
                        softPriorMask[i][m] = true
                    }
                }
                k = end
            }
        }

        // Bucket active encounters per tick for O(K) lookup.
        var activeAtTick = [[Int]](repeating: [], count: tickCount)
        for (idx, enc) in encounters.enumerated() {
            for k in enc.leadInStart...enc.leadOutEnd {
                activeAtTick[k].append(idx)
            }
        }

        // Track whether tick (i, k) is part of an active passing/battle window (only these or corroborated
        // wet/defensive windows may deviate from `d_race`).
        passingMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)
        var coreMask = Array(repeating: Array(repeating: false, count: tickCount), count: count)

        for k in 0..<tickCount {
            let encIndices = activeAtTick[k]
            guard !encIndices.isEmpty else { continue }

            // Collect adjacency & encounter weights for cars active at tick k.
            var adj: [Int: [(other: Int, sideForOther: Int, weight: Double, isCore: Bool, isAttacker: Bool, confidence: Double)]] = [:]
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

                    let rDef = dAnchor[def][k]
                    let rAtt = dAnchor[att][k]
                    let bDef = frame.safeBounds(at: s[def][k], edgeMargin: options.edgeMargin)
                    let bAtt = frame.safeBounds(at: s[att][k], edgeMargin: options.edgeMargin)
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
                    d[def][k] = frame.clampLateral(rDef + edge.weight * (dDefFull - rDef), at: s[def][k], edgeMargin: options.edgeMargin)
                    d[att][k] = frame.clampLateral(rAtt + edge.weight * (dAttFull - rAtt), at: s[att][k], edgeMargin: options.edgeMargin)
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
                            let pKey = loC * count + hiC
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
                        func readyOrder(_ a: Int, _ b: Int) -> Bool {
                            let pa = k > 0 ? d[a][k - 1] : dRaw[a][k]
                            let pb = k > 0 ? d[b][k - 1] : dRaw[b][k]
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
                            let score = e.conf * 100.0 + abs(dRaw[e.left][k] - dRaw[e.right][k])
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
                        let rCar = dAnchor[car][k]
                        let bCar = frame.safeBounds(at: s[car][k], edgeMargin: options.edgeMargin)
                        let corridorW = max(0.0, bCar.max - bCar.min)
                        let maxAbreast = max(1, Int(floor(corridorW / options.solverWidth)) + 1)

                        let partners = ordered.filter { other in
                            guard other != car, placedFull[other] != nil else { return false }
                            let gap = abs(TrackFrame.wrappedDelta(s[car][k] - s[other][k], length: L))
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
                            abs(TrackFrame.wrappedDelta(s[car][k] - s[$0][k], length: L)) <
                            abs(TrackFrame.wrappedDelta(s[car][k] - s[$1][k], length: L))
                        }!
                        let rankCar = homotopyRank[car] ?? car
                        let rankAnchor = homotopyRank[anchor] ?? anchor
                        let preferredSide = rankCar >= rankAnchor ? 1 : -1

                        var lo = bCar.min
                        var hi = bCar.max
                        for m in partners {
                            let bm = frame.safeBounds(at: s[m][k], edgeMargin: options.edgeMargin)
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
                                optimalLeftSum += dAnchor[member][k] - Double(rIdx) * step
                            }
                            let leftEdge = min(hi - span, max(lo, optimalLeftSum / Double(mCount)))
                            for (rIdx, member) in clique.enumerated() {
                                placedFull[member] = leftEdge + Double(rIdx) * step
                            }
                        }
                    }

                    for car in ordered {
                        let rCar = dAnchor[car][k]
                        let w = maxWeight[car] ?? 0
                        let full = placedFull[car] ?? rCar
                        d[car][k] = frame.clampLateral(rCar + w * (full - rCar), at: s[car][k], edgeMargin: options.edgeMargin)
                    }
                }
            }
        }

        // Smooth lateral transitions in passing windows & launch/pit transitions (bounded lateral speed & accel)
        // while keeping pure non-passing dry racing ticks strictly glued to Layer 0 (`d_race(s)`).
        let maxDelta = options.maxLateralSpeedMPS * dt
        let maxSecondDiff = options.maxLateralAccelMPS2 * dt * dt
        let transitionMarginTicks = Int((1.5 / dt).rounded())

        for i in 0..<count {
            // Compute deviation from Layer 0 anchor `deltaD[k] = d[i][k] - dAnchor[i][k]`.
            var deltaD = [Double](repeating: 0, count: tickCount)
            var isAdjustable = [Bool](repeating: false, count: tickCount)

            for k in 0..<tickCount {
                if mode[i][k] == .racing {
                    let r = dAnchor[i][k]
                    deltaD[k] = d[i][k] - r
                    if passingMask[i][k] || softPriorMask[i][k] {
                        for m in max(0, k - transitionMarginTicks)...min(tickCount - 1, k + transitionMarginTicks) {
                            if mode[i][m] == .racing { isAdjustable[m] = true }
                        }
                    }
                    // Smooth blend for 2.5 s right after leaving stationary grid / pit lane.
                    if k > 0 && (mode[i][k - 1] == .stationary || mode[i][k - 1] == .pitLane) {
                        let blendLen = Int((2.5 / dt).rounded())
                        let startDelta = mode[i][k - 1] == .stationary ? (d[i][k - 1] - r) : (dRaw[i][k] - r)
                        let b = frame.safeBounds(at: s[i][k], edgeMargin: options.edgeMargin)
                        let clampedStart = min(b.max - r, max(b.min - r, startDelta))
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
                        let b = frame.safeBounds(at: s[i][k], edgeMargin: options.edgeMargin)
                        let clampedEnd = min(b.max - r, max(b.min - r, endDelta))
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

            // Smooth `deltaD` across adjustable windows: never move pure non-passing ticks off 0,
            // never shrink core side-by-side holds passively, and ALWAYS enforce bounded lateral
            // velocity (`speedCapDelta`) so no car can ever snap 3 m sideways in a single tick!
            for _ in 0..<18 {
                var changed = false
                for k in 1..<(tickCount - 1) where mode[i][k] == .racing && isAdjustable[k] {
                    guard mode[i][k - 1] == .racing && mode[i][k + 1] == .racing else { continue }
                    if !coreMask[i][k] {
                        let avg = 0.25 * deltaD[k - 1] + 0.5 * deltaD[k] + 0.25 * deltaD[k + 1]
                        if abs(avg - deltaD[k]) > 1e-4 {
                            deltaD[k] = avg
                            changed = true
                        }
                    }
                    let speedCapDelta = min(maxDelta, max(1.2, speedMPS[i][k] * 0.18) * dt)
                    let stepPrev = deltaD[k] - deltaD[k - 1]
                    if abs(stepPrev) > speedCapDelta + 1e-4 {
                        if coreMask[i][k] {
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
                    if abs(bend) > maxSecondDiff + 1e-4 && !coreMask[i][k] {
                        deltaD[k] += 0.35 * (bend - copysign(maxSecondDiff, bend))
                        changed = true
                    }
                }
                if !changed { break }
            }

            for k in 0..<tickCount where mode[i][k] == .racing {
                let r = dAnchor[i][k]
                if isAdjustable[k] {
                    d[i][k] = frame.clampLateral(r + deltaD[k], at: s[i][k], edgeMargin: options.edgeMargin)
                } else {
                    d[i][k] = r
                }
            }
        }
    }

    // MARK: - Stage 5: Coupled Exact 2D SAT OBB Zero-Overlap Solver

    func resolveAllCollisions(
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
            if !passingMask[car][k] {
                d[car][k] = frame.clampLateral(frame.racingLineOffset(at: s[car][k]), at: s[car][k], edgeMargin: options.edgeMargin)
            } else {
                d[car][k] = frame.clampLateral(d[car][k], at: s[car][k], edgeMargin: options.edgeMargin)
            }
        }

        @inline(__always)
        func effectiveHalfExtents(at sVal: Double) -> (hl: Double, hw: Double) {
            let absK = abs(frame.curvature(at: sVal))
            // On tight hairpins / 90° street corners (`|k| > 0.018`), ReplayMotion & MiamiMotion's
            // cubic B-splines pull adjacent cars ~0.3–0.5 m closer across the chord; add curvature-
            // proportional padding so 60 Hz CCD stays 100% collision-free without widening straights.
            let pad = absK > 0.018 ? min(0.50, (absK - 0.018) * 10.0) : 0.0
            return (solverHL + pad, solverHW + pad * 0.65)
        }

        @inline(__always)
        func overlapsAny(_ car: Int, against others: ArraySlice<Int>, at k: Int) -> Bool {
            let eCar = evaluateCar(car, at: k)
            let ext = effectiveHalfExtents(at: s[car][k])
            for other in others {
                let eOther = evaluateCar(other, at: k)
                guard abs(eCar.y - eOther.y) < 2.5 else { continue }
                if OBB2D.overlaps(
                    centerA: eCar.xz, forwardA: eCar.fwd,
                    centerB: eOther.xz, forwardB: eOther.fwd,
                    halfLength: ext.hl, halfWidth: ext.hw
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
                                let broadR = options.solverLength + 3.2
                                guard simd_distance_squared(eAhead.xz, eCar.xz) < broadR * broadR else { continue }
                                let ext = effectiveHalfExtents(at: s[ahead][k])
                                guard let pen = OBB2D.penetration(
                                    centerA: eAhead.xz, forwardA: eAhead.fwd,
                                    centerB: eCar.xz, forwardB: eCar.fwd,
                                    roadForward: eAhead.roadTan, roadRight: eAhead.roadRight,
                                    halfLength: ext.hl, halfWidth: ext.hw
                                ) else { continue }

                                spatialConflicts += 1

                                // Case 1: Retired shoulder car -> push further off-circuit.
                                if mode[car][k] == .retiredShoulder {
                                    let dir: Double = d[car][k] >= d[ahead][k] ? 1.0 : -1.0
                                    d[car][k] += dir * (pen.lat + 0.45)
                                    continue
                                }

                                let bAhead = frame.safeBounds(at: s[ahead][k], edgeMargin: options.edgeMargin)
                                let bCar = frame.safeBounds(at: s[car][k], edgeMargin: options.edgeMargin)
                                let sharedLo = max(bAhead.min, bCar.min)
                                let sharedHi = min(bAhead.max, bCar.max)
                                let sharedWidth = sharedHi - sharedLo
                                let passSide = activePassSide(ahead, car, at: k)
                                let passingStopped = (mode[ahead][k] == .stationary && mode[car][k] == .racing)
                                    || (mode[ahead][k] == .racing && mode[car][k] == .stationary)
                                let isSharpHairpin = abs(frame.curvature(at: s[car][k])) > 0.025 && speedMPS[car][k] < 13.0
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
                                    } else if abs(d[car][k] - d[ahead][k]) > 0.12 {
                                        prefDir = d[car][k] >= d[ahead][k] ? 1 : -1
                                    } else {
                                        let rMid = frame.racingLineOffset(at: s[car][k])
                                        prefDir = (bCar.max - rMid) >= (rMid - bCar.min) ? 1 : -1
                                    }
                                    let origDCar = d[car][k]
                                    let origDAhead = d[ahead][k]
                                    let rCar = frame.racingLineOffset(at: s[car][k])
                                    let rAhead = frame.racingLineOffset(at: s[ahead][k])
                                    let needed = pen.lat + 0.16
                                    let aheadCanMove = mode[ahead][k] == .racing && mode[car][k] == .racing

                                    func lateralSmooth(_ idxCar: Int, candidateD: Double) -> Bool {
                                        guard k > 0 && mode[idxCar][k] == .racing && mode[idxCar][k - 1] == .racing else { return true }
                                        return abs(candidateD - d[idxCar][k - 1]) <= maxLatStep
                                    }

                                    struct CBSBranch {
                                        let dCar: Double
                                        let dAhead: Double
                                        let movedAhead: Bool
                                        let cost: Double
                                    }

                                    var bestBranch: CBSBranch?
                                    let branchDirs: [Int] = (passSide != nil && !passingStopped) ? [prefDir] : [prefDir, -prefDir]

                                    for dirInt in branchDirs {
                                        let dir = Double(dirInt)
                                        let lockBonus = (passSide == dirInt) ? -8.0 : 0.0

                                        // Sub-branch A: move only `car` (keeps `ahead` anchored on its line).
                                        let soloDCar = min(bCar.max, max(bCar.min, origDCar + dir * needed))
                                        if lateralSmooth(car, candidateD: soloDCar) {
                                            d[car][k] = soloDCar
                                            d[ahead][k] = origDAhead
                                            if !overlapsAny(car, against: placedAhead, at: k) {
                                                let c = (soloDCar - rCar) * (soloDCar - rCar) + lockBonus
                                                if bestBranch == nil || c < bestBranch!.cost {
                                                    bestBranch = CBSBranch(dCar: soloDCar, dAhead: origDAhead, movedAhead: false, cost: c)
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
                                                d[car][k] = newDCar
                                                d[ahead][k] = newDAhead
                                                let aheadClear = prevIdx == 0 || !overlapsAny(ahead, against: cluster[0..<prevIdx], at: k)
                                                if aheadClear && !overlapsAny(car, against: placedAhead, at: k) {
                                                    let c = (newDCar - rCar) * (newDCar - rCar)
                                                        + 1.35 * (newDAhead - rAhead) * (newDAhead - rAhead)
                                                        + 0.4 + lockBonus
                                                    if bestBranch == nil || c < bestBranch!.cost {
                                                        bestBranch = CBSBranch(dCar: newDCar, dAhead: newDAhead, movedAhead: true, cost: c)
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    if let chosen = bestBranch {
                                        d[car][k] = chosen.dCar
                                        d[ahead][k] = chosen.dAhead
                                        passingMask[car][k] = true
                                        if chosen.movedAhead { passingMask[ahead][k] = true }
                                        continue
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
                                        let bExt = effectiveHalfExtents(at: s[blocker][k])
                                        guard let bPen = OBB2D.penetration(
                                            centerA: bEval.xz, forwardA: bEval.fwd,
                                            centerB: curEval.xz, forwardB: curEval.fwd,
                                            roadForward: bEval.roadTan, roadRight: bEval.roadRight,
                                            halfLength: bExt.hl, halfWidth: bExt.hw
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
                            let subExt = effectiveHalfExtents(at: pI.s)
                            guard let pen = OBB2D.penetration(
                                centerA: pI.xz, forwardA: pI.fwd,
                                centerB: pJ.xz, forwardB: pJ.fwd,
                                roadForward: pI.roadTan, roadRight: pI.roadRight,
                                halfLength: subExt.hl, halfWidth: subExt.hw
                            ) else { continue }

                            midTickConflicts += 1
                            let sI = pI.s, dI = pI.d
                            let sJ = pJ.s, dJ = pJ.d
                            let bI = frame.safeBounds(at: sI, edgeMargin: options.edgeMargin)
                            let bJ = frame.safeBounds(at: sJ, edgeMargin: options.edgeMargin)
                            let sharedMidW = min(bI.max, bJ.max) - max(bI.min, bJ.min)
                            let passSide = activePassSide(i, j, at: k)
                            let subHairpin = abs(frame.curvature(at: sI)) > 0.025 && speedMPS[i][k] < 13.0
                            if !subHairpin && (passSide != nil || crossing) && (sharedMidW >= options.solverWidth + 0.10) {
                                // Smooth dynamic passing corridor (ramp over ±5 ticks so heading never spikes!).
                                let dirInt: Int
                                if let ps = passSide {
                                    dirInt = ps
                                } else if abs(dJ - dI) > 0.15 {
                                    dirInt = dJ >= dI ? 1 : -1
                                } else {
                                    let rMid = frame.racingLineOffset(at: sI)
                                    dirInt = (bI.max - rMid) >= (rMid - bI.min) ? 1 : -1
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
                                    let biT = frame.safeBounds(at: s[i][tick], edgeMargin: options.edgeMargin)
                                    let bjT = frame.safeBounds(at: s[j][tick], edgeMargin: options.edgeMargin)
                                    let deltaShift = need * w
                                    var di = d[i][tick] - dir * deltaShift * 0.5
                                    var dj = d[j][tick] + dir * deltaShift * 0.5
                                    if di < biT.min { dj = min(bjT.max, dj + (biT.min - di)); di = biT.min }
                                    else if di > biT.max { dj = max(bjT.min, dj - (di - biT.max)); di = biT.max }
                                    if dj < bjT.min { di = min(biT.max, di + (bjT.min - dj)); dj = bjT.min }
                                    else if dj > bjT.max { di = max(biT.min, di - (dj - bjT.max)); dj = bjT.max }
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
        var dummyDrivers = Set<Int>()
        var dummyTicks = Set<Int>()
        enforceFinalZeroOverlapGuarantee(options: options, dirtyDrivers: &dummyDrivers, dirtyTicks: &dummyTicks, maxPasses: 32)

        return (totalLonAdjustments, maxLonShift)
    }

    /// Forward smooth recovery pass: limits catch-up rate out of a negative longitudinal shift so
    /// trailing cars accelerate smoothly back toward `sBase` instead of snapping forward.
    private func applySmoothForwardRecovery(options: RaceTrajectoryOptimizer.Options) -> Int {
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
                        if !passingMask[i][k] {
                            d[i][k] = frame.clampLateral(frame.racingLineOffset(at: s[i][k]), at: s[i][k], edgeMargin: options.edgeMargin)
                        } else {
                            d[i][k] = frame.clampLateral(d[i][k], at: s[i][k], edgeMargin: options.edgeMargin)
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
    func resolveStationaryGridOverlaps(options: RaceTrajectoryOptimizer.Options) {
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

    private func resolveMidRaceStationaryOverlaps(options: RaceTrajectoryOptimizer.Options) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5

        for k in 0..<tickCount {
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
                    s[car][k] -= maxPush
                }
            }
        }
    }

    private func resolvePitLaneCollisions(options: RaceTrajectoryOptimizer.Options) {
        guard frame.pitLength > 1.0 else { return }
        let minLatGap = options.solverWidth
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let maxPitLat = max(0.0, min(2.8, frame.pitHalfWidth - 0.98))
        let canPassBox = 2.0 * maxPitLat >= minLatGap + 0.15
        let targetSep = min(2.0 * maxPitLat, minLatGap + 0.55)
        let boxOffset = min(maxPitLat, targetSep * 0.65)
        let laneOffset = -min(maxPitLat, max(0.0, targetSep - boxOffset))

        // 1. Place any car stopped in its pit box (< 2.2 m/s) cleanly in its pit-box bay whenever
        //    a faster pit car approaches within 42 m, and smoothly guide passing cars into the fast
        //    lane well ahead of the pit box so there are zero mid-tick side jumps!
        if canPassBox {
            for stopped in 0..<count {
                var k = 0
                while k < tickCount {
                    guard mode[stopped][k] == .pitLane && speedMPS[stopped][k] < 2.2 else { k += 1; continue }
                    var endK = k
                    while endK < tickCount && mode[stopped][endK] == .pitLane && speedMPS[stopped][endK] < 2.2 {
                        endK += 1
                    }
                    var anyPasser = false
                    for tick in k..<endK {
                        let boxArc = pitArc[stopped][tick]
                        for other in 0..<count where other != stopped && mode[other][tick] == .pitLane && speedMPS[other][tick] >= speedMPS[stopped][tick] + 2.0 {
                            let dist = abs(pitArc[other][tick] - boxArc)
                            if dist < 42.0 {
                                anyPasser = true
                                let w = dist <= 22.0 ? 1.0 : Self.smoothstep((42.0 - dist) / 20.0)
                                pitLat[other][tick] = min(pitLat[other][tick], laneOffset * w)
                            }
                        }
                    }
                    if anyPasser {
                        let ramp = max(3, Int((1.6 / dt).rounded()))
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
        for _ in 0..<20 {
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

    private func enforceFinalZeroOverlapGuarantee(
        options: RaceTrajectoryOptimizer.Options,
        dirtyDrivers: inout Set<Int>,
        dirtyTicks: inout Set<Int>,
        maxPasses: Int = 10,
        restrictToTicks: Set<Int>? = nil
    ) {
        let L = frame.lapLength
        let solverHL = options.solverLength * 0.5
        let solverHW = options.solverWidth * 0.5
        let broadRSq = pow(hypot(solverHL + 0.55, solverHW + 0.35) * 2.0 + 0.5, 2)

        // Reverse-time exact 2D SAT verification with curvature-aware padding so ReplayMotion &
        // MiamiMotion cubic B-splines stay collision-free through sharp hairpins as well.
        @inline(__always)
        func finalExtents(at sVal: Double) -> (hl: Double, hw: Double) {
            let absK = abs(frame.curvature(at: sVal))
            let pad = absK > 0.018 ? min(0.50, (absK - 0.018) * 10.0) : 0.0
            return (solverHL + pad, solverHW + pad * 0.65)
        }

        var activeTickFilter = restrictToTicks

        for _ in 0..<maxPasses {
            var passFixed = false
            for k in stride(from: tickCount - 1, through: 0, by: -1) {
                if let filter = activeTickFilter, !filter.contains(k) { continue }
                var activeIndices: [Int] = []
                activeIndices.reserveCapacity(count)
                for i in 0..<count where mode[i][k] != .inactive {
                    activeIndices.append(i)
                }
                guard activeIndices.count >= 2 else { continue }

                // Sort front-to-back along the lap so multi-car queues (e.g., 22-car Lap 1 chicanes)
                // resolve topologically in 1–2 iterations instead of cascading in arbitrary driver order.
                let refS = s[activeIndices[0]][k]
                activeIndices.sort { lhs, rhs in
                    let lPit = mode[lhs][k] == .pitLane
                    let rPit = mode[rhs][k] == .pitLane
                    if lPit != rPit { return !lPit }
                    if lPit { return pitArc[lhs][k] > pitArc[rhs][k] }
                    let dl = TrackFrame.wrappedDelta(s[lhs][k] - refS, length: L)
                    let dr = TrackFrame.wrappedDelta(s[rhs][k] - refS, length: L)
                    if abs(dl - dr) > 1e-4 { return dl > dr }
                    return lhs < rhs
                }

                var evalCache = activeIndices.map { evaluateCar($0, at: k) }

                @inline(__always)
                func resolveTickK() -> Bool {
                    var fixedHere = false
                    for _ in 0..<40 {
                        var anyOverlap = false
                        for aIdx in 0..<activeIndices.count {
                            let i = activeIndices[aIdx]
                            for bIdx in (aIdx + 1)..<activeIndices.count {
                                let j = activeIndices[bIdx]
                                let eI = evalCache[aIdx]
                                let eJ = evalCache[bIdx]
                                guard abs(eI.y - eJ.y) < 2.5 else { continue }
                                guard simd_distance_squared(eI.xz, eJ.xz) < broadRSq else { continue }
                                let fExt = (mode[i][k] == .pitLane || mode[j][k] == .pitLane)
                                    ? (hl: solverHL, hw: solverHW)
                                    : finalExtents(at: s[i][k])
                                guard let pen = OBB2D.penetration(
                                    centerA: eI.xz, forwardA: eI.fwd,
                                    centerB: eJ.xz, forwardB: eJ.fwd,
                                    roadForward: eI.roadTan, roadRight: eI.roadRight,
                                    halfLength: fExt.hl, halfWidth: fExt.hw
                                ) else { continue }

                                anyOverlap = true
                                fixedHere = true
                                dirtyTicks.insert(k)
                                let mI = mode[i][k], mJ = mode[j][k]
                                if mI == .retiredShoulder || mJ == .retiredShoulder {
                                    let ret = mI == .retiredShoulder ? i : j
                                    let other = ret == i ? j : i
                                    let dir: Double = d[ret][k] >= d[other][k] ? 1.0 : -1.0
                                    d[ret][k] += dir * (pen.lat + 0.5)
                                    dirtyDrivers.insert(ret)
                                    evalCache[ret == i ? aIdx : bIdx] = evaluateCar(ret, at: k)
                                } else if mI == .pitLane && mJ == .pitLane {
                                    let front = pitArc[i][k] >= pitArc[j][k] ? i : j
                                    let back = front == i ? j : i
                                    let push = pen.lon + 0.30
                                    if pitArc[back][k] >= push {
                                        pitArc[back][k] -= push
                                        dirtyDrivers.insert(back)
                                        evalCache[back == i ? aIdx : bIdx] = evaluateCar(back, at: k)
                                    } else {
                                        pitArc[front][k] = min(frame.pitLength, pitArc[front][k] + push)
                                        dirtyDrivers.insert(front)
                                        evalCache[front == i ? aIdx : bIdx] = evaluateCar(front, at: k)
                                    }
                                } else if mI == .pitLane || mJ == .pitLane {
                                    let pitCar = mI == .pitLane ? i : j
                                    let mainCar = pitCar == i ? j : i
                                    let delta = eI.xz - eJ.xz
                                    let signPitBehind = simd_dot(mI == .pitLane ? delta : -delta, eI.roadTan) <= 0
                                    if signPitBehind && pitArc[pitCar][k] > pen.lon + 0.35 {
                                        pitArc[pitCar][k] -= (pen.lon + 0.35)
                                        dirtyDrivers.insert(pitCar)
                                        evalCache[pitCar == i ? aIdx : bIdx] = evaluateCar(pitCar, at: k)
                                    } else {
                                        let pitPos = evaluateCar(pitCar, at: k).xz
                                        let mainEval = evaluateCar(mainCar, at: k)
                                        let awayDir: Double = simd_dot(mainEval.xz - pitPos, mainEval.roadRight) >= 0 ? 1.0 : -1.0
                                        d[mainCar][k] = frame.clampLateral(d[mainCar][k] + awayDir * (pen.lat + 0.30), at: s[mainCar][k], edgeMargin: options.edgeMargin)
                                        dirtyDrivers.insert(mainCar)
                                        let reI = evaluateCar(i, at: k)
                                        let reJ = evaluateCar(j, at: k)
                                        if OBB2D.overlaps(
                                            centerA: reI.xz, forwardA: reI.fwd,
                                            centerB: reJ.xz, forwardB: reJ.fwd,
                                            halfLength: solverHL, halfWidth: solverHW
                                        ) {
                                            if pitArc[pitCar][k] >= pen.lon + 0.35 {
                                                pitArc[pitCar][k] -= (pen.lon + 0.35)
                                                dirtyDrivers.insert(pitCar)
                                            } else {
                                                s[mainCar][k] -= (pen.lon + 0.35)
                                                dirtyDrivers.insert(mainCar)
                                            }
                                        }
                                        evalCache[aIdx] = evaluateCar(i, at: k)
                                        evalCache[bIdx] = evaluateCar(j, at: k)
                                    }
                                } else {
                                    // If a moving car encounters a parked `.stationary` car on a wide track
                                    // (e.g. post-finish parc fermé or red-flag queue), route the moving car
                                    // smoothly around the parked car laterally so it never chases the crossing.
                                    let passingParked = (mI == .racing && mJ == .stationary) || (mJ == .racing && mI == .stationary)
                                    if passingParked {
                                        let passer = mI == .racing ? i : j
                                        let parked = passer == i ? j : i
                                        let bPass = frame.safeBounds(at: s[passer][k], edgeMargin: options.edgeMargin)
                                        let dir: Double = (bPass.max - d[parked][k]) >= (d[parked][k] - bPass.min) ? 1.0 : -1.0
                                        let targetD = min(bPass.max, max(bPass.min, d[parked][k] + dir * (options.solverWidth + 0.35)))
                                        if abs(targetD - d[parked][k]) >= options.solverWidth + 0.05 && abs(d[passer][k] - targetD) > 0.05 {
                                            let savedD = d[passer][k]
                                            d[passer][k] = frame.clampLateral(targetD, at: s[passer][k], edgeMargin: options.edgeMargin)
                                            let ePassNew = evaluateCar(passer, at: k)
                                            let ePark = evalCache[parked == i ? aIdx : bIdx]
                                            if !OBB2D.overlaps(
                                                centerA: ePassNew.xz, forwardA: ePassNew.fwd,
                                                centerB: ePark.xz, forwardB: ePark.fwd,
                                                halfLength: fExt.hl, halfWidth: fExt.hw
                                            ) {
                                                let wLo = max(0, k - 4), wHi = min(tickCount - 1, k + 4)
                                                for m in wLo...wHi where m != k && mode[passer][m] == .racing {
                                                    let w = Self.smoothstep(1.0 - Double(abs(m - k)) / 4.0)
                                                    d[passer][m] = frame.clampLateral(d[passer][m] + (targetD - d[passer][m]) * w, at: s[passer][m], edgeMargin: options.edgeMargin)
                                                    passingMask[passer][m] = true
                                                    activeTickFilter?.insert(m)
                                                }
                                                passingMask[passer][k] = true
                                                dirtyDrivers.insert(passer)
                                                evalCache[passer == i ? aIdx : bIdx] = ePassNew
                                                continue
                                            }
                                            d[passer][k] = savedD
                                        }
                                    }
                                    // Main-track vs main-track fallback: push ONLY `back` backward (preserving leader & monotonicity).
                                    let gap = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                                    let back = gap >= 0 ? i : j
                                    let curv = frame.curvature(at: s[back][k])
                                    let scale = max(0.38, 1.0 - curv * d[back][k])
                                    let push = max(0.35, (pen.lon + 0.25) / scale)
                                    s[back][k] -= push
                                    if mode[back][k] == .racing && !passingMask[back][k] {
                                        d[back][k] = frame.clampLateral(frame.racingLineOffset(at: s[back][k]), at: s[back][k], edgeMargin: options.edgeMargin)
                                    } else {
                                        d[back][k] = frame.clampLateral(d[back][k], at: s[back][k], edgeMargin: options.edgeMargin)
                                    }
                                    dirtyDrivers.insert(back)
                                    evalCache[back == i ? aIdx : bIdx] = evaluateCar(back, at: k)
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
                    var anySubFix = false
                    for _ in 0..<10 {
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
                                if min(abs(g0), abs(g1)) > 22.0 && g0 * g1 > 0 { continue }
                                for frac in [0.20, 0.40, 0.60, 0.80] {
                                    let pI = evaluateCarSubTick(i, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                    let pJ = evaluateCarSubTick(j, k0: k - 1, frac: frac, edgeMargin: options.edgeMargin)
                                    guard abs(pI.y - pJ.y) < 2.5 else { continue }
                                    let subExt = finalExtents(at: pI.s)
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
                                    let passingParked = (mode[i][k] == .racing && mode[j][k] == .stationary)
                                        || (mode[j][k] == .racing && mode[i][k] == .stationary)
                                    let bI = frame.safeBounds(at: pI.s, edgeMargin: options.edgeMargin)
                                    let bJ = frame.safeBounds(at: pJ.s, edgeMargin: options.edgeMargin)
                                    let sharedW = min(bI.max, bJ.max) - max(bI.min, bJ.min)
                                    if crossing && passingParked && sharedW >= options.solverWidth + 0.15 {
                                        let passer = mode[i][k] == .racing ? i : j
                                        let parked = passer == i ? j : i
                                        let bPass = frame.safeBounds(at: s[passer][k], edgeMargin: options.edgeMargin)
                                        let dir: Double = (bPass.max - d[parked][k]) >= (d[parked][k] - bPass.min) ? 1.0 : -1.0
                                        let targetD = min(bPass.max, max(bPass.min, d[parked][k] + dir * (options.solverWidth + 0.35)))
                                        if abs(targetD - d[parked][k]) >= options.solverWidth + 0.05 {
                                            let wLo = max(0, k - 4), wHi = min(tickCount - 1, k + 4)
                                            for m in wLo...wHi where mode[passer][m] == .racing {
                                                let w = (m == k - 1 || m == k) ? 1.0 : Self.smoothstep(1.0 - Double(min(abs(m - (k - 1)), abs(m - k))) / 4.0)
                                                d[passer][m] = frame.clampLateral(d[passer][m] + (targetD - d[passer][m]) * w, at: s[passer][m], edgeMargin: options.edgeMargin)
                                                passingMask[passer][m] = true
                                                activeTickFilter?.insert(m)
                                            }
                                            dirtyDrivers.insert(passer)
                                            evalCache[passer == i ? aIdx : bIdx] = evaluateCar(passer, at: k)
                                            break
                                        }
                                    }
                                    let back = (abs(g0) > 1e-4 ? (g0 > 0 ? i : j) : (g1 >= 0 ? i : j))
                                    let front = back == i ? j : i
                                    let curv = frame.curvature(at: s[back][k])
                                    let scale = max(0.38, 1.0 - curv * d[back][k])
                                    if crossing {
                                        let targetGap = (options.solverLength + 0.45) / scale
                                        let curGap = TrackFrame.wrappedDelta(s[front][k] - s[back][k], length: L)
                                        if curGap < targetGap {
                                            s[back][k] -= (targetGap - curGap)
                                        } else {
                                            s[back][k] -= max(0.45, (pen.lon + 0.30) / scale)
                                        }
                                    } else {
                                        let push = max(0.45, (pen.lon + 0.30) / scale)
                                        s[back][k] -= push
                                    }
                                    if mode[back][k] == .racing && !passingMask[back][k] {
                                        d[back][k] = frame.clampLateral(frame.racingLineOffset(at: s[back][k]), at: s[back][k], edgeMargin: options.edgeMargin)
                                    } else {
                                        d[back][k] = frame.clampLateral(d[back][k], at: s[back][k], edgeMargin: options.edgeMargin)
                                    }
                                    dirtyDrivers.insert(back)
                                    evalCache[back == i ? aIdx : bIdx] = evaluateCar(back, at: k)
                                    break
                                }
                            }
                        }
                        if !subHit { break }
                    }
                    if anySubFix {
                        _ = resolveTickK()
                    }

                    // Preserve strict forward monotonicity onto `k - 1` across `.racing` and `.stationary`
                    // ticks without triggering runaway multi-hundred-tick braking cascades (Stage 5 already
                    // solved smooth braking lead-ins; this final pass is a pure monotone contraction).
                    for i in activeIndices {
                        let mCur = mode[i][k], mPrev = mode[i][k - 1]
                        if mCur == .racing && mPrev == .racing {
                            let baseStep = max(0.0, sBase[i][k] - sBase[i][k - 1])
                            let minStep = min(0.25, max(0.03, baseStep * 0.25))
                            let minFloor = (k >= 2 && mode[i][k - 2] == .stationary) ? s[i][k - 2] : -Double.infinity
                            let cap = max(minFloor, s[i][k] - minStep)
                            if s[i][k - 1] > cap + 1e-4 {
                                s[i][k - 1] = cap
                                if !passingMask[i][k - 1] {
                                    d[i][k - 1] = frame.clampLateral(frame.racingLineOffset(at: s[i][k - 1]), at: s[i][k - 1], edgeMargin: options.edgeMargin)
                                } else {
                                    d[i][k - 1] = frame.clampLateral(d[i][k - 1], at: s[i][k - 1], edgeMargin: options.edgeMargin)
                                }
                                dirtyDrivers.insert(i)
                                dirtyTicks.insert(k - 1)
                                activeTickFilter?.insert(k - 1)
                                passFixed = true
                            }
                        } else if (mCur == .stationary || mPrev == .stationary)
                                    && (mCur == .stationary || mCur == .racing)
                                    && (mPrev == .stationary || mPrev == .racing)
                                    && s[i][k - 1] > s[i][k] + 0.05 {
                            s[i][k - 1] = s[i][k]
                            d[i][k - 1] = frame.clampLateral(d[i][k - 1], at: s[i][k - 1], edgeMargin: options.edgeMargin)
                            dirtyDrivers.insert(i)
                            dirtyTicks.insert(k - 1)
                            activeTickFilter?.insert(k - 1)
                            passFixed = true
                        } else if mCur == .pitLane && mPrev == .pitLane && pitArc[i][k - 1] > pitArc[i][k] {
                            pitArc[i][k - 1] = pitArc[i][k]
                            dirtyDrivers.insert(i)
                            dirtyTicks.insert(k - 1)
                            activeTickFilter?.insert(k - 1)
                            passFixed = true
                        }
                    }
                }
            }
            if !passFixed { break }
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
                dV = frame.clampLateral(dV, at: sV, edgeMargin: edgeMargin)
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
        options: RaceTrajectoryOptimizer.Options,
        onlyDrivers: Set<Int>? = nil,
        existing: [DriverRecording]? = nil
    ) -> [DriverRecording] {
        var result: [DriverRecording] = []
        result.reserveCapacity(count)

        for i in 0..<count {
            if let onlyDrivers, let existing, !onlyDrivers.contains(i), i < existing.count {
                result.append(existing[i])
                continue
            }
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
                    if gapDT > 0.09 && prev.time >= delay {
                        let kMid = min(tickCount - 1, max(0, Int(((prev.time + gapDT * 0.5) / dt).rounded())))
                        let mMid = mode[i][kMid]
                        if gapDT < 4.0 && (mMid == .racing || mMid == .pitLane) {
                            let absCurv = mMid == .racing ? abs(frame.curvature(at: s[i][kMid])) : 0.0
                            let isSharpCorner = absCurv > 0.020
                            let k0Span = min(tickCount - 1, max(0, Int((prev.time / dt).rounded())))
                            let k1Span = min(tickCount - 1, max(0, Int((sample.time / dt).rounded())))
                            let distSpan = mMid == .racing ? abs(s[i][k1Span] - s[i][k0Span]) : 0.0
                            let isPassing = passingMask[i][kMid] || passingMask[i][k0Span] || passingMask[i][k1Span]
                            let triggerGap: Double
                            let targetStep: Double
                            if isSharpCorner {
                                triggerGap = 0.09; targetStep = 0.08
                            } else if distSpan > 10.0 && absCurv > 0.005 {
                                triggerGap = 0.11; targetStep = 0.09
                            } else if isPassing || mMid == .pitLane || absCurv > 0.003 {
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

            // If this driver retired early (`endTime < raceDuration - 45 s` while field raced on),
            // append two stationary off-circuit park samples separated by > 60 m (`isDiscontinuity == true`)
            // so `DriverRecording.position(at:)` / `ReplayMotion` cleanly takes the car off-circuit
            // instead of leaving a ghost obstacle clamped on the racing line for the rest of the race.
            if let parkXZ = retiredParkPoint[i], let last = outSamples.last, last.time + 0.50 < replay.duration {
                let parkGeo = frame.xzToGeo(parkXZ)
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

    // MARK: - Stage 7: Closed-Loop `ReplayMotion` Spline Refinement

    /// Evaluates the reconstructed trajectories through `ReplayMotion` (`preparingMotion()` ->
    /// `RaceFormation.place` -> `MiamiRoad.place`) at 5 Hz plus adaptive 20 Hz sub-stepping when cars
    /// are close, surgically repairing any residual spline-induced OBB overlaps or kerb/pit-taper
    /// excursions (`|line| > hw - 0.96`) and rebuilding only affected drivers.
    func refineAgainstPlaybackSplines(
        recordings: [DriverRecording],
        baseReplay: RaceReplay,
        road: MiamiRoad,
        currentMaxLonShift: Double,
        options: RaceTrajectoryOptimizer.Options
    ) throws -> (recordings: [DriverRecording], addedAdjustments: Int, maxLonShift: Double) {
        var currentRecs = recordings
        var addedAdj = 0
        var maxLon = currentMaxLonShift
        let L = frame.lapLength
        let duration = baseReplay.duration
        guard count >= 1, duration > 0 else { return (currentRecs, 0, maxLon) }

        let driverToIndex = Dictionary(uniqueKeysWithValues: driverIDs.enumerated().map { ($1, $0) })
        // Check with a modest safety margin (+0.14 m length, +0.06 m width) over physical chassis
        // so 60 Hz CCD sub-ticks remain collision-free without crowding 3-wide packs into braking!
        let checkHL = (options.carLength + 0.14) * 0.5
        let checkHW = (options.carWidth + 0.06) * 0.5
        let broadRSq = pow(hypot(checkHL, checkHW) * 2.0 + 3.0, 2)
        let evalStep = dt // 0.20 s (5 Hz) + adaptive 60 Hz sub-steps on close intervals
        let evalTicks = max(1, Int(floor(duration / evalStep)) + 1)
        var scanTicks: [Int]? = nil // `nil` scans full race (round 0); subsequent rounds scan dirty windows only

        for round in 0..<6 {
            try Task.checkCancellation()
            let candidateReplay = RaceReplay(
                version: baseReplay.version,
                title: baseReplay.title,
                circuit: baseReplay.circuit,
                recordings: currentRecs,
                totalLaps: baseReplay.totalLaps,
                startDate: baseReplay.startDate,
                trajectoryVersion: RaceTrajectoryOptimizer.currentVersion
            )
            let prepared = candidateReplay.preparingMotion()
            let timing = RaceTiming(replay: prepared)
            let formation = RaceFormation(replay: prepared, timing: timing)
            let sampleAt: (Double) -> [CarPosition] = { t in
                formation.place(prepared.recordings.map { $0.position(at: t) }, at: t)
            }

            var dirtyDrivers = Set<Int>()
            var dirtyTickSet = Set<Int>()
            var offTrackHits: [(car: Int, k: Int, line: Double, hw: Double)] = []
            var overlapHits: [(a: Int, b: Int, k: Int, lonPen: Double, latPen: Double)] = []

            func scanPoses(_ poses: [MiamiPose], at t: Double, recordOffTrack: Bool) {
                let k = min(tickCount - 1, max(0, Int((t / dt).rounded())))
                for idxA in 0..<poses.count {
                    let p = poses[idxA]
                    guard p.onCircuit, let i = driverToIndex[p.id], t >= availableFrom[i] else { continue }
                    if recordOffTrack && !p.inPit && p.speed > Float(6.0 / 3.6) && abs(p.line) > p.width - 0.99 {
                        let onPitApron: Bool
                        if let pitFix = road.nearestPit(p.position) {
                            let apronReach = road.pitHalfWidth + 4.5
                            onPitApron = abs(pitFix.point.y - p.position.y) < 3.5 && pitFix.distance2 <= apronReach * apronReach
                        } else {
                            onPitApron = false
                        }
                        if !onPitApron {
                            offTrackHits.append((i, k, Double(p.line), Double(p.width)))
                            dirtyTickSet.insert(k)
                        }
                    }
                    for idxB in (idxA + 1)..<poses.count {
                        let q = poses[idxB]
                        guard q.onCircuit, let j = driverToIndex[q.id], t >= availableFrom[j] else { continue }
                        guard abs(p.position.y - q.position.y) < 2.5 else { continue }
                        let ca = SIMD2<Double>(Double(p.position.x), Double(p.position.z))
                        let cb = SIMD2<Double>(Double(q.position.x), Double(q.position.z))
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
                            overlapHits.append((i, j, k, pen.lon, pen.lat))
                            dirtyTickSet.insert(k)
                        }
                    }
                }
            }

            let ticksToScan = scanTicks ?? Array(0..<evalTicks)
            for tick in ticksToScan {
                let t = min(duration, Double(tick) * evalStep)
                let replayPoses = road.place(sampleAt(t))
                scanPoses(replayPoses, at: t, recordOffTrack: true)

                // Adaptive 20 Hz sub-stepping across `(t, t + 0.20)` ONLY for cars within 11.5 m of a rival
                // (avoids locating unaffected solo cars, running 5x faster while checking exact close pairs!).
                if tick + 1 < evalTicks {
                    var closeCarIndices = Set<Int>()
                    for a in 0..<replayPoses.count where replayPoses[a].onCircuit {
                        for b in (a + 1)..<replayPoses.count where replayPoses[b].onCircuit {
                            if abs(replayPoses[a].position.y - replayPoses[b].position.y) >= 2.5 { continue }
                            let dx = Double(replayPoses[b].position.x - replayPoses[a].position.x)
                            let dz = Double(replayPoses[b].position.z - replayPoses[a].position.z)
                            if dx * dx + dz * dz < 11.5 * 11.5 {
                                if let ia = driverToIndex[replayPoses[a].id] { closeCarIndices.insert(ia) }
                                if let ib = driverToIndex[replayPoses[b].id] { closeCarIndices.insert(ib) }
                            }
                        }
                    }
                    if !closeCarIndices.isEmpty {
                        let sortedClose = closeCarIndices.sorted()
                        // 60 Hz sub-stepping (12 sub-steps across 0.20 s) on close pairs ONLY.
                        for sub in 1...11 {
                            let tSub = min(duration, t + evalStep * Double(sub) / 12.0)
                            let subCars = sortedClose.map { prepared.recordings[$0].position(at: tSub) }
                            let subPoses = subCars.map { road.locate($0) }
                            scanPoses(subPoses, at: tSub, recordOffTrack: false)
                        }
                    }
                }
            }

            if offTrackHits.isEmpty && overlapHits.isEmpty {
                break
            }

            // 1. Repair spline kerb/edge & pit-taper excursions smoothly inward across `±2` ticks.
            var seenOff = Set<Int>()
            for hit in offTrackHits {
                let key = hit.k * count + hit.car
                guard seenOff.insert(key).inserted else { continue }
                let i = hit.car
                let excess = abs(hit.line) - (hit.hw - 1.25)
                guard excess > 0 else { continue }
                let pull = min(2.2, excess + 0.35)
                let sign: Double = hit.line >= 0 ? -1.0 : 1.0
                let wStart = max(0, hit.k - 2)
                let wEnd = min(tickCount - 1, hit.k + 2)
                for m in wStart...wEnd {
                    if mode[i][m] == .pitLane {
                        let pPit = frame.evaluatePit(at: pitArc[i][m], lateral: pitLat[i][m])
                        let proj = frame.project(pPit.xz, headingDeg: Self.headingDeg(from: pPit.tangent), hintStation: nil)
                        let mainHW = frame.halfWidths[proj.station]
                        let spdKPH = speedMPS[i][m] * 3.6
                        let capturedAsMain = abs(pPit.y - proj.y) <= 4.0 && (
                            proj.distSq <= pow(mainHW + 0.60, 2)
                            || (spdKPH > 150.0 && proj.distSq <= pow(mainHW + 3.4, 2))
                        )
                        if m == hit.k || capturedAsMain {
                            let refS = (m > 0 && mode[i][m - 1] == .racing) ? s[i][m - 1]
                                : ((m + 1 < tickCount && mode[i][m + 1] == .racing) ? s[i][m + 1] : s[i][m])
                            let unwrapped = refS + TrackFrame.wrappedDelta(proj.s - refS, length: L)
                            mode[i][m] = .racing
                            s[i][m] = unwrapped
                            d[i][m] = frame.clampLateral(proj.lateral, at: unwrapped, edgeMargin: options.edgeMargin)
                            passingMask[i][m] = true
                        }
                    } else if mode[i][m] == .racing {
                        let w = m == hit.k ? 1.0 : Self.smoothstep(1.0 - Double(abs(m - hit.k)) / 3.0)
                        d[i][m] = frame.clampLateral(d[i][m] + sign * pull * w, at: s[i][m], edgeMargin: options.edgeMargin)
                        passingMask[i][m] = true
                    }
                }
                dirtyDrivers.insert(i)
                addedAdj += 1
            }

            // 2. Repair spline-level overlaps (deduplicated per `(pair, k)`).
            var seenOverlap = Set<Int>()
            for hit in overlapHits {
                let lo = min(hit.a, hit.b), hi = max(hit.a, hit.b)
                let dedup = (hit.k * count + lo) * count + hi
                guard seenOverlap.insert(dedup).inserted else { continue }
                let i = hit.a, j = hit.b, k = hit.k
                let mI = mode[i][k], mJ = mode[j][k]
                if mI == .inactive || mJ == .inactive { continue }

                if mI == .pitLane && mJ == .pitLane {
                    let front = pitArc[i][k] >= pitArc[j][k] ? i : j
                    let back = front == i ? j : i
                    let push = min(3.2, max(0.55, hit.lonPen + 0.45))
                    let wStart = max(0, k - 1), wEnd = min(tickCount - 1, k + 1)
                    for m in wStart...wEnd where mode[back][m] == .pitLane {
                        if pitArc[back][m] >= push {
                            pitArc[back][m] -= push
                        } else {
                            let deficit = push - pitArc[back][m]
                            pitArc[back][m] = 0
                            if mode[front][m] == .pitLane {
                                pitArc[front][m] = min(frame.pitLength, pitArc[front][m] + deficit)
                                dirtyDrivers.insert(front)
                            }
                        }
                    }
                    for m in stride(from: wEnd, through: 1, by: -1) {
                        guard mode[back][m] == .pitLane && mode[back][m - 1] == .pitLane else { continue }
                        if pitArc[back][m - 1] > pitArc[back][m] {
                            pitArc[back][m - 1] = pitArc[back][m]
                            dirtyTickSet.insert(m - 1)
                        } else if m < wStart {
                            break
                        }
                    }
                    dirtyDrivers.insert(back)
                    addedAdj += 1
                    continue
                }
                if mI == .pitLane || mJ == .pitLane {
                    let pitCar = mI == .pitLane ? i : j
                    let mainCar = pitCar == i ? j : i
                    let ePit = evaluateCar(pitCar, at: k)
                    let eMain = evaluateCar(mainCar, at: k)
                    let mainBehind = simd_dot(eMain.xz - ePit.xz, eMain.roadTan) <= 0
                    let push = min(3.2, max(0.65, hit.lonPen + 0.50))
                    let wStart = max(0, k - 2), wEnd = min(tickCount - 1, k + 2)
                    if mainBehind && mode[mainCar][k] == .racing {
                        for m in wStart...wEnd where mode[mainCar][m] == .racing {
                            let w = m == k ? 1.0 : 0.65
                            s[mainCar][m] -= push * w
                            if !passingMask[mainCar][m] {
                                d[mainCar][m] = frame.clampLateral(frame.racingLineOffset(at: s[mainCar][m]), at: s[mainCar][m], edgeMargin: options.edgeMargin)
                            } else {
                                d[mainCar][m] = frame.clampLateral(d[mainCar][m], at: s[mainCar][m], edgeMargin: options.edgeMargin)
                            }
                        }
                        dirtyDrivers.insert(mainCar)
                    } else {
                        for m in wStart...wEnd {
                            if mode[pitCar][m] == .pitLane {
                                pitArc[pitCar][m] = max(0, pitArc[pitCar][m] - push)
                            } else if mode[pitCar][m] == .racing {
                                s[pitCar][m] -= push
                            }
                        }
                        dirtyDrivers.insert(pitCar)
                    }
                    addedAdj += 1
                    continue
                }

                let gap = TrackFrame.wrappedDelta(s[j][k] - s[i][k], length: L)
                let back = gap >= 0 ? i : j
                let front = back == i ? j : i
                let bBack = frame.safeBounds(at: s[back][k], edgeMargin: options.edgeMargin)
                let bFront = frame.safeBounds(at: s[front][k], edgeMargin: options.edgeMargin)
                let canSpreadLat = round < 4
                    && abs(gap) < 3.8
                    && mode[back][k] == .racing && mode[front][k] == .racing
                    && abs(d[back][k] - d[front][k]) > 0.9
                    && (min(bBack.max, bFront.max) - max(bBack.min, bFront.min)) >= options.solverWidth + 0.35

                if canSpreadLat {
                    let dir: Double = d[back][k] >= d[front][k] ? 1.0 : -1.0
                    let need = min(1.2, hit.latPen + 0.35)
                    let wStart = max(0, k - 2), wEnd = min(tickCount - 1, k + 2)
                    for m in wStart...wEnd {
                        let w = m == k ? 1.0 : Self.smoothstep(1.0 - Double(abs(m - k)) / 3.0)
                        if mode[back][m] == .racing {
                            d[back][m] = frame.clampLateral(d[back][m] + dir * need * 0.6 * w, at: s[back][m], edgeMargin: options.edgeMargin)
                            passingMask[back][m] = true
                        }
                        if mode[front][m] == .racing {
                            d[front][m] = frame.clampLateral(d[front][m] - dir * need * 0.4 * w, at: s[front][m], edgeMargin: options.edgeMargin)
                            passingMask[front][m] = true
                        }
                    }
                    dirtyDrivers.insert(back)
                    dirtyDrivers.insert(front)
                    addedAdj += 1
                } else {
                    let curv = frame.curvature(at: s[back][k])
                    let scale = max(0.38, 1.0 - curv * d[back][k])
                    let push = min(3.2, max(0.65, (hit.lonPen + 0.45) / scale))
                    if mode[back][k] == .stationary {
                        let wStart = max(0, k - 2), wEnd = min(tickCount - 1, k + 2)
                        for m in wStart...wEnd where mode[back][m] == .stationary {
                            s[back][m] -= push
                            d[back][m] = frame.clampLateral(d[back][m], at: s[back][m], edgeMargin: options.edgeMargin)
                        }
                    } else {
                        let wStart = max(0, k - 1), wEnd = min(tickCount - 1, k + 1)
                        for m in wStart...wEnd where mode[back][m] == .racing {
                            let w = m == k ? 1.0 : 0.65
                            s[back][m] -= push * w
                            if !passingMask[back][m] {
                                d[back][m] = frame.clampLateral(frame.racingLineOffset(at: s[back][m]), at: s[back][m], edgeMargin: options.edgeMargin)
                            } else {
                                d[back][m] = frame.clampLateral(d[back][m], at: s[back][m], edgeMargin: options.edgeMargin)
                            }
                            maxLon = max(maxLon, abs(s[back][m] - sBase[back][m]))
                        }
                        for m in stride(from: wEnd, through: 1, by: -1) {
                            guard mode[back][m] == .racing && mode[back][m - 1] == .racing else { continue }
                            let baseStep = max(0.0, sBase[back][m] - sBase[back][m - 1])
                            let minStep = min(0.25, max(0.03, baseStep * 0.25))
                            let cap = s[back][m] - minStep
                            if s[back][m - 1] > cap + 1e-4 {
                                s[back][m - 1] = cap
                                if !passingMask[back][m - 1] {
                                    d[back][m - 1] = frame.clampLateral(frame.racingLineOffset(at: s[back][m - 1]), at: s[back][m - 1], edgeMargin: options.edgeMargin)
                                } else {
                                    d[back][m - 1] = frame.clampLateral(d[back][m - 1], at: s[back][m - 1], edgeMargin: options.edgeMargin)
                                }
                                maxLon = max(maxLon, abs(s[back][m - 1] - sBase[back][m - 1]))
                                dirtyTickSet.insert(m - 1)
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
            enforceFinalZeroOverlapGuarantee(
                options: options,
                dirtyDrivers: &dirtyDrivers,
                dirtyTicks: &dirtyTickSet,
                maxPasses: 20,
                restrictToTicks: nil
            )
            currentRecs = reconstructRecordings(
                from: baseReplay,
                options: options,
                onlyDrivers: dirtyDrivers,
                existing: currentRecs
            )
            // Build narrow dirty scan window (`±18` ticks = `±3.6 s`) for fast subsequent convergence rounds.
            var expanded = Set<Int>()
            for k in dirtyTickSet {
                let lo = max(0, k - 18)
                let hi = min(evalTicks - 1, k + 18)
                for m in lo...hi { expanded.insert(m) }
            }
            scanTicks = expanded.sorted()
        }

        return (currentRecs, addedAdj, maxLon)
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
                    dVal = frame.clampLateral(dVal, at: sVal, edgeMargin: edgeMargin)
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
                    dVal = frame.clampLateral(dVal, at: sVal, edgeMargin: edgeMargin)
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
            let spdKPH = (speedMPS[i][k0] + (speedMPS[i][k1] - speedMPS[i][k0]) * f) * 3.6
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
                let safeD = frame.clampLateral(mainCheck.lateral, at: mainCheck.s, edgeMargin: edgeMargin)
                let clamped = frame.evaluate(s: mainCheck.s, lateral: safeD)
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
                dVal = frame.clampLateral(dVal, at: sVal, edgeMargin: edgeMargin)
            }
            var p = frame.evaluate(s: sVal, lateral: dVal)
            // Verify against direct track-segment projection so sharp-hairpin tangent differences
            // and ReplayMotion/MiamiMotion spline rounding can never place a moving car past `halfWidth - 0.96`.
            if m0 != .retiredShoulder && m1 != .retiredShoulder {
                let check = frame.project(p.xz, headingDeg: Self.headingDeg(from: p.tangent), hintStation: nil)
                let curvPad = min(0.45, abs(frame.curvatures[check.station]) * 6.0)
                let hardLim = max(0.0, frame.halfWidths[check.station] - 1.24 - curvPad)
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
            let dPitClamped = frame.clampLateral(projPit.lateral, at: sPitUnwrapped, edgeMargin: edgeMargin)
            let dStart = m0 == .pitLane ? dPitClamped : d[i][k0]
            let dEnd = m1 == .pitLane ? dPitClamped : d[i][k1]
            let dMid = frame.clampLateral(dStart + (dEnd - dStart) * f, at: sMid, edgeMargin: edgeMargin)
            let p = frame.evaluate(s: sMid, lateral: dMid)
            // Keep exact pit point on the pit-dominant side if still cleanly inside Pit.bin.
            let pitSide = (m0 == .pitLane && f < 0.35) || (m1 == .pitLane && f > 0.65)
            if pitSide {
                let pPit = frame.evaluatePit(at: pitArc[i][pitK], lateral: pitLat[i][pitK])
                let pitOnMain = frame.project(pPit.xz, headingDeg: Self.headingDeg(from: pPit.tangent), hintStation: nil)
                let mainHW = frame.halfWidths[pitOnMain.station]
                let spdKPH = (speedMPS[i][k0] + (speedMPS[i][k1] - speedMPS[i][k0]) * f) * 3.6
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
