import Foundation
import simd

struct Venue3DAudit: Codable {
    let instantOverlaps: Int
    let replayMotionCCDOverlaps: Int
    let miamiMotionCCDOverlaps: Int
    let miamiMotionKerbExcursions: Int
    let miamiMotionOnLineFraction: Double
    let miamiMotionMeanLineErrorMeters: Double
}

struct CLIResult: Codable {
    let path: String
    let circuitID: String?
    let mode: String
    let skippedUpToDate: Bool
    let upgradedPackPath: String?
    let durationSeconds: Double
    let elapsedSeconds: Double
    let roadSHA256: String?
    let lineSHA256: String?
    let usedCanonicalLine: Bool?
    let before: RaceTrajectoryOptimizer.AuditMetrics?
    let after: RaceTrajectoryOptimizer.AuditMetrics?
    let motionPlaybackAudit: RaceTrajectoryOptimizer.AuditMetrics?
    let venue3DOverlaps: Int?
    let venue3DAudit: Venue3DAudit?
    let report: RaceTrajectoryOptimizer.Report?
    let error: String?
}

func printUsage() {
    print("""
    Usage: optimize-replay <file-or-dir> [options]

    Translates downloaded Stint race packs (.stintpack) or replay JSON files into an
    optimized racing-line + zero-collision dataset using RaceTrajectoryOptimizer.

    Options:
      --audit               Inspect overlaps & racing-line adherence without modifying files
      --dry-run             Run full optimization and report before/after metrics without writing
      --in-place            Overwrite .stintpack / .json files in place (idempotent unless --force)
      --upgrade-packs       Also package legacy SavedRaceReplay JSONs into locked .stintpack bundles
                            (archiving untouched downloads into raw_replay.json first)
      --force               Re-optimize even when trajectoryVersion + roadSHA256 + lineSHA256 match
      --out <path>          Write optimized single pack/file to <path>
      --content <dir>       UE5 Content dir with SpaSurvey/ & FilmRoads/ (default: unreal/StintUE5/Content)
      --assets <dir>        Fallback surveyed track assets dir (default: unreal/Assets)
      --circuit <id>        Explicit circuit ID for bare RaceReplay JSON files
      --motion-audit        Run 60 Hz CCD verification through BOTH ReplayMotion AND MiamiMotion
      --diagnostics         Print detailed breakdown of any remaining overlaps or off-track samples
      --step <seconds>      Audit sampling interval in seconds (default: 0.25)
      --report <json-path>  Save full JSON report
    """)
}

func inferCircuitID(from url: URL, fallback: String?) -> String? {
    if let fallback, !fallback.isEmpty { return fallback.lowercased() }
    var name = url.deletingPathExtension().lastPathComponent.lowercased()
    if name.hasPrefix("2026-") { name = String(name.dropFirst(5)) }
    if VenueCircuit(rawValue: name) != nil { return name }
    // Handle date-prefixed fixtures such as `2026-09-06-monza.json`.
    if let last = name.split(separator: "-").last, VenueCircuit(rawValue: String(last)) != nil {
        return String(last)
    }
    return nil
}

/// Loads each circuit's canonical rendered Road.bin (`Content/SpaSurvey` for Spa, `Content/FilmRoads`
/// for the other 22, falling back to `unreal/Assets/<cid>`).
func loadSurveyedRoad(circuitID: String?, contentDir: URL, assetsDir: URL) -> MiamiRoad? {
    guard let id = circuitID?.lowercased(), let venue = VenueCircuit(rawValue: id) else { return nil }
    if let surveyFolder = UnrealLook.preferred(for: venue).surveyFolder {
        let canonicalDir = contentDir.appendingPathComponent(surveyFolder, isDirectory: true)
        if let road = try? MiamiRoad(circuit: venue, directory: canonicalDir) {
            return road
        }
    }
    let circuitDir = assetsDir.appendingPathComponent(id, isDirectory: true)
    return try? MiamiRoad(circuit: venue, directory: circuitDir)
}

@inline(__always)
private func obbOverlaps(_ a: MiamiPose, _ b: MiamiPose, halfL: Double, halfW: Double, rSqMax: Double) -> Bool {
    let ca = SIMD2<Double>(Double(a.position.x), Double(a.position.z))
    let cb = SIMD2<Double>(Double(b.position.x), Double(b.position.z))
    let delta = cb - ca
    if simd_length_squared(delta) >= rSqMax { return false }
    let faRaw = SIMD2<Double>(Double(a.forward.x), Double(a.forward.z))
    let fbRaw = SIMD2<Double>(Double(b.forward.x), Double(b.forward.z))
    let faLen = simd_length(faRaw), fbLen = simd_length(fbRaw)
    let fa = faLen > 1e-6 ? faRaw / faLen : SIMD2<Double>(0, -1)
    let fb = fbLen > 1e-6 ? fbRaw / fbLen : SIMD2<Double>(0, -1)
    let ra = SIMD2<Double>(-fa.y, fa.x)
    let rb = SIMD2<Double>(-fb.y, fb.x)
    for u in [fa, ra, fb, rb] {
        let dist = abs(simd_dot(delta, u))
        let extA = halfL * abs(simd_dot(fa, u)) + halfW * abs(simd_dot(ra, u))
        let extB = halfL * abs(simd_dot(fb, u)) + halfW * abs(simd_dot(rb, u))
        if dist >= extA + extB { return false }
    }
    return true
}

/// Runs Continuous Collision Detection (adaptive 60 Hz swept-OBB sub-stepping) plus kerb-clearance
/// and canonical racing-line adherence verification through BOTH `ReplayMotion` AND `MiamiMotion`.
func auditVenue3DCCD(
    replay: RaceReplay,
    road: MiamiRoad,
    step: Double,
    options: RaceTrajectoryOptimizer.Options
) -> Venue3DAudit {
    let prepared = replay.preparingMotion()
    let timing = RaceTiming(replay: prepared)
    let formation = RaceFormation(replay: prepared, timing: timing)
    let duration = prepared.duration
    let ticks = max(1, Int(floor(duration / step)) + 1)
    let delayed = Dictionary(uniqueKeysWithValues: prepared.recordings.compactMap { rec -> (String, Double)? in
        let d = rec.movingStartDelay
        return d > 0 ? (rec.driver.id, d) : nil
    })
    let halfL = options.carLength * 0.5
    let halfW = options.carWidth * 0.5
    let carDiag = hypot(halfL, halfW) * 2.0
    let rSqMax = pow(carDiag + 0.5, 2)
    let ccdSubSteps = max(4, Int(ceil(step * 60.0)))

    let sampleAt: (Double) -> [CarPosition] = { t in
        formation.place(prepared.recordings.map { $0.position(at: t) }, at: t)
    }

    var miamiMotion = MiamiMotion()
    var ccdMiamiMotion = MiamiMotion()
    var prevReplayPoses: [MiamiPose] = []
    var prevMiamiPoses: [MiamiPose] = []
    var prevTime = 0.0

    var instantOverlaps = 0
    var replayCCDOverlaps = 0
    var miamiCCDOverlaps = 0
    var kerbExcursions = 0
    var soloSamples = 0
    var soloOnLine = 0
    var lineErrorSum = 0.0

    let hasCanonical = road.canonicalLine.count == road.stations.count

    func filterActive(_ poses: [MiamiPose], at t: Double) -> [MiamiPose] {
        poses.filter { $0.onCircuit && t >= (delayed[$0.id] ?? 0) }
    }

    func sweptIntervalMayCollide(_ a0: MiamiPose, _ a1: MiamiPose, _ b0: MiamiPose, _ b1: MiamiPose) -> Bool {
        if abs(a0.position.y - b0.position.y) >= 2.5 && abs(a1.position.y - b1.position.y) >= 2.5 { return false }
        let pA0 = SIMD2<Double>(Double(a0.position.x), Double(a0.position.z))
        let pA1 = SIMD2<Double>(Double(a1.position.x), Double(a1.position.z))
        let pB0 = SIMD2<Double>(Double(b0.position.x), Double(b0.position.z))
        let pB1 = SIMD2<Double>(Double(b1.position.x), Double(b1.position.z))
        let dispA = simd_distance(pA0, pA1)
        let dispB = simd_distance(pB0, pB1)
        // Conservative swept bounding sphere check: minimum endpoint distance <= carDiag + 0.5*(dispA+dispB)+1.0
        let minEndpointDist = min(simd_distance(pA0, pB0), simd_distance(pA1, pB1))
        return minEndpointDist <= carDiag + 0.6 * (dispA + dispB) + 1.5
    }

    for k in 0..<ticks {
        let t = min(duration, Double(k) * step)
        let rawPlaced = sampleAt(t)
        let replayPoses = filterActive(road.place(rawPlaced), at: t)
        let miamiPoses = filterActive(miamiMotion.poses(at: t, road: road, sample: sampleAt), at: t)

        // 1. Instantaneous exact 2D SAT check on ReplayMotion + MiamiMotion + kerb/line metrics.
        var hasRival = [Bool](repeating: false, count: miamiPoses.count)
        for i in 0..<replayPoses.count {
            for j in (i + 1)..<replayPoses.count {
                if abs(replayPoses[i].position.y - replayPoses[j].position.y) >= 2.5 { continue }
                if obbOverlaps(replayPoses[i], replayPoses[j], halfL: halfL, halfW: halfW, rSqMax: rSqMax) {
                    instantOverlaps += 1
                    replayCCDOverlaps += 1
                }
            }
        }
        for i in 0..<miamiPoses.count {
            let p = miamiPoses[i]
            if !p.inPit && p.speed > Float(6.0 / 3.6) {
                let drawnLat = abs(simd_dot(p.position - p.center, p.roadRight))
                if abs(p.line) > p.width - 0.96 || drawnLat > p.width - 0.96 {
                    // Exclude paved pit-entry / pit-exit apron transitions where a smooth curve crosses
                    // between main asphalt and Pit.bin (Intermediate Value Theorem).
                    let onPitApron: Bool
                    if let pitFix = road.nearestPit(p.position) {
                        let apronReach = road.pitHalfWidth + 4.5
                        onPitApron = abs(pitFix.point.y - p.position.y) < 3.5 && pitFix.distance2 <= apronReach * apronReach
                    } else {
                        onPitApron = false
                    }
                    if !onPitApron {
                        kerbExcursions += 1
                    }
                }
            }
            for j in (i + 1)..<miamiPoses.count {
                let q = miamiPoses[j]
                if abs(p.position.y - q.position.y) >= 2.5 { continue }
                if !p.inPit && !q.inPit {
                    let dx = Double(q.position.x - p.position.x)
                    let dz = Double(q.position.z - p.position.z)
                    if dx * dx + dz * dz < 18.0 * 18.0 {
                        hasRival[i] = true
                        hasRival[j] = true
                    }
                }
                if obbOverlaps(p, q, halfL: halfL, halfW: halfW, rSqMax: rSqMax) {
                    miamiCCDOverlaps += 1
                }
            }
        }
        if hasCanonical {
            for i in 0..<miamiPoses.count where !hasRival[i] {
                let p = miamiPoses[i]
                guard !p.inPit && p.speed > Float(6.0 / 3.6) else { continue }
                let st = p.station
                let nextSt = (st + 1) % road.canonicalLine.count
                let target = Double(road.canonicalLine[st].offset)
                    + (Double(road.canonicalLine[nextSt].offset) - Double(road.canonicalLine[st].offset)) * Double(p.fraction)
                let err = abs(Double(p.line) - target)
                soloSamples += 1
                lineErrorSum += err
                if err <= options.onLineToleranceMeters { soloOnLine += 1 }
            }
        }

        // 2. Adaptive 60 Hz Continuous Collision Detection (swept-OBB sub-stepping across (prevTime, t)).
        if k > 0 && t > prevTime + 1e-6 {
            let prevRByID = Dictionary(uniqueKeysWithValues: prevReplayPoses.map { ($0.id, $0) })
            let prevMByID = Dictionary(uniqueKeysWithValues: prevMiamiPoses.map { ($0.id, $0) })

            var closeReplayInterval = false
            outerR: for i in 0..<replayPoses.count {
                guard let a0 = prevRByID[replayPoses[i].id] else { continue }
                for j in (i + 1)..<replayPoses.count {
                    guard let b0 = prevRByID[replayPoses[j].id] else { continue }
                    if sweptIntervalMayCollide(a0, replayPoses[i], b0, replayPoses[j]) {
                        closeReplayInterval = true
                        break outerR
                    }
                }
            }
            if closeReplayInterval {
                for sub in 1..<ccdSubSteps {
                    let ts = prevTime + (t - prevTime) * Double(sub) / Double(ccdSubSteps)
                    let subPoses = filterActive(road.place(sampleAt(ts)), at: ts)
                    var hit = false
                    for i in 0..<subPoses.count {
                        for j in (i + 1)..<subPoses.count {
                            if abs(subPoses[i].position.y - subPoses[j].position.y) >= 2.5 { continue }
                            if obbOverlaps(subPoses[i], subPoses[j], halfL: halfL, halfW: halfW, rSqMax: rSqMax) {
                                replayCCDOverlaps += 1
                                hit = true
                                break
                            }
                        }
                        if hit { break }
                    }
                    if hit { break }
                }
            }

            var closeMiamiInterval = false
            outerM: for i in 0..<miamiPoses.count {
                guard let a0 = prevMByID[miamiPoses[i].id] else { continue }
                for j in (i + 1)..<miamiPoses.count {
                    guard let b0 = prevMByID[miamiPoses[j].id] else { continue }
                    if sweptIntervalMayCollide(a0, miamiPoses[i], b0, miamiPoses[j]) {
                        closeMiamiInterval = true
                        break outerM
                    }
                }
            }
            if closeMiamiInterval {
                for sub in 1..<ccdSubSteps {
                    let ts = prevTime + (t - prevTime) * Double(sub) / Double(ccdSubSteps)
                    let subPoses = filterActive(ccdMiamiMotion.poses(at: ts, road: road, sample: sampleAt), at: ts)
                    var hit = false
                    for i in 0..<subPoses.count {
                        for j in (i + 1)..<subPoses.count {
                            if abs(subPoses[i].position.y - subPoses[j].position.y) >= 2.5 { continue }
                            if obbOverlaps(subPoses[i], subPoses[j], halfL: halfL, halfW: halfW, rSqMax: rSqMax) {
                                miamiCCDOverlaps += 1
                                hit = true
                                break
                            }
                        }
                        if hit { break }
                    }
                    if hit { break }
                }
            }
        }

        prevReplayPoses = replayPoses
        prevMiamiPoses = miamiPoses
        prevTime = t
    }

    return Venue3DAudit(
        instantOverlaps: instantOverlaps,
        replayMotionCCDOverlaps: replayCCDOverlaps,
        miamiMotionCCDOverlaps: miamiCCDOverlaps,
        miamiMotionKerbExcursions: kerbExcursions,
        miamiMotionOnLineFraction: soloSamples > 0 ? Double(soloOnLine) / Double(soloSamples) : 1.0,
        miamiMotionMeanLineErrorMeters: soloSamples > 0 ? lineErrorSum / Double(soloSamples) : 0.0
    )
}

func printDiagnostics(
    replay: RaceReplay,
    road: MiamiRoad?,
    step: Double,
    options: RaceTrajectoryOptimizer.Options,
    useMotion: Bool
) {
    guard let road else { return }
    let evalReplay = useMotion ? replay.preparingMotion() : replay
    let timing = RaceTiming(replay: evalReplay)
    let formation = RaceFormation(replay: evalReplay, timing: timing)
    let duration = evalReplay.duration
    let ticks = max(1, Int(floor(duration / step)) + 1)
    let delayed = Dictionary(uniqueKeysWithValues: evalReplay.recordings.compactMap { rec -> (String, Double)? in
        let d = rec.movingStartDelay
        return d > 0 ? (rec.driver.id, d) : nil
    })
    let halfL = options.carLength * 0.5
    let halfW = options.carWidth * 0.5
    let rSqMax = pow(hypot(halfL, halfW) * 2.0 + 0.5, 2)
    var overlapPrints = 0
    var offTrackPrints = 0
    var miamiMotion = MiamiMotion()
    let sampleAt: (Double) -> [CarPosition] = { t in
        formation.place(evalReplay.recordings.map { $0.position(at: t) }, at: t)
    }

    for k in 0..<ticks {
        let t = min(duration, Double(k) * step)
        let poses = useMotion
            ? miamiMotion.poses(at: t, road: road, sample: sampleAt)
            : road.place(evalReplay.recordings.map { $0.position(at: t) })
        for i in 0..<poses.count {
            let p = poses[i]
            guard p.onCircuit, t >= (delayed[p.id] ?? 0) else { continue }
            if !p.inPit && p.speed > 6.0 / 3.6 && abs(p.line) > p.width - 0.96 && offTrackPrints < 12 {
                let onPitApron: Bool
                if let pitFix = road.nearestPit(p.position) {
                    let apronReach = road.pitHalfWidth + 4.5
                    onPitApron = abs(pitFix.point.y - p.position.y) < 3.5 && pitFix.distance2 <= apronReach * apronReach
                } else {
                    onPitApron = false
                }
                if !onPitApron {
                    offTrackPrints += 1
                    print("    [OFF-TRACK] t=\(String(format: "%.2f", t)) \(p.id) st=\(p.station) line=\(String(format: "%.2f", p.line)) hw=\(String(format: "%.2f", p.width)) spd=\(String(format: "%.0f", p.speed * 3.6))kph bend=\(String(format: "%.4f", road.bend[p.station]))")
                }
            }
            for j in (i + 1)..<poses.count {
                let q = poses[j]
                guard q.onCircuit, t >= (delayed[q.id] ?? 0) else { continue }
                guard abs(p.position.y - q.position.y) < 2.5 else { continue }
                if obbOverlaps(p, q, halfL: halfL, halfW: halfW, rSqMax: rSqMax) && overlapPrints < 20 {
                    overlapPrints += 1
                    let ca = SIMD2<Double>(Double(p.position.x), Double(p.position.z))
                    let cb = SIMD2<Double>(Double(q.position.x), Double(q.position.z))
                    let delta = cb - ca
                    let fa = simd_normalize(SIMD2<Double>(Double(p.forward.x), Double(p.forward.z)))
                    let fb = simd_normalize(SIMD2<Double>(Double(q.forward.x), Double(q.forward.z)))
                    let ra = SIMD2<Double>(-fa.y, fa.x)
                    let along = abs(simd_dot(delta, fa))
                    let across = abs(simd_dot(delta, ra))
                    let angDeg = acos(min(1.0, max(-1.0, simd_dot(fa, fb)))) * 180.0 / .pi
                    let pYaw = atan2(fa.x, -fa.y) * 180.0 / .pi
                    let qYaw = atan2(fb.x, -fb.y) * 180.0 / .pi
                    let rTan = SIMD2<Double>(Double(p.roadRight.z), Double(-p.roadRight.x))
                    let rYaw = atan2(rTan.x, -rTan.y) * 180.0 / .pi
                    print("    [OVERLAP] t=\(String(format: "%.2f", t)) \(p.id)(st=\(p.station),lat=\(String(format: "%.2f", p.line)),pit=\(p.inPit),spd=\(Int(p.speed*3.6)),yaw=\(String(format: "%.0f", pYaw))°) vs \(q.id)(st=\(q.station),lat=\(String(format: "%.2f", q.line)),pit=\(q.inPit),spd=\(Int(q.speed*3.6)),yaw=\(String(format: "%.0f", qYaw))°) road=\(String(format: "%.0f", rYaw))° along=\(String(format: "%.2f", along))m across=\(String(format: "%.2f", across))m dist=\(String(format: "%.2f", simd_length(delta)))m dAng=\(String(format: "%.1f", angDeg))°")
                }
            }
        }
    }
}

func formatMetrics(_ label: String, _ m: RaceTrajectoryOptimizer.AuditMetrics) -> String {
    let pct = String(format: "%.1f%%", m.onRacingLineFraction * 100.0)
    let mean = String(format: "%.2f", m.meanRacingLineErrorMeters)
    let p90 = String(format: "%.2f", m.p90RacingLineErrorMeters)
    return "\(label): overlaps=\(m.totalBoxOverlaps) (moving=\(m.movingBoxOverlaps), stationary=\(m.stationaryBoxOverlaps)), "
        + "onLine=\(pct) (mean=\(mean)m, p90=\(p90)m), offTrack=\(m.offTrackMovingSamples)"
}

func processTarget(
    url: URL,
    mode: String,
    outURL: URL?,
    circuitOverride: String?,
    contentDir: URL,
    assetsDir: URL,
    motionAudit: Bool,
    diagnostics: Bool,
    upgradePacks: Bool,
    force: Bool,
    auditStep: Double
) -> CLIResult {
    let startTime = Date()
    let isPack = url.pathExtension.lowercased() == "stintpack"
    let circuitID = inferCircuitID(from: url, fallback: circuitOverride)
    var options = RaceTrajectoryOptimizer.Options.default
    options.computeAuditMetrics = true

    do {
        if isPack {
            let manifest = try RacePackLock.readManifest(from: url)
            let resolvedCID = manifest.circuitID
            let road = loadSurveyedRoad(circuitID: resolvedCID, contentDir: contentDir, assetsDir: assetsDir)
            let upToDate = manifest.trajectoryVersion == RaceTrajectoryOptimizer.currentVersion
                && manifest.roadSHA256 == road?.roadSHA256
                && manifest.lineSHA256 == road?.lineSHA256

            if mode == "audit" {
                let existing = try RacePackLock.read(from: url, verifyLock: true, refreshMotion: false)
                let metrics = try RaceTrajectoryOptimizer.audit(
                    existing.replay, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: motionAudit, options: options
                )
                let ccd = (motionAudit && road != nil)
                    ? auditVenue3DCCD(replay: existing.replay, road: road!, step: auditStep, options: options)
                    : nil
                if diagnostics {
                    printDiagnostics(replay: existing.replay, road: road, step: auditStep, options: options, useMotion: motionAudit)
                }
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    skippedUpToDate: false, upgradedPackPath: nil,
                    durationSeconds: existing.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    roadSHA256: road?.roadSHA256, lineSHA256: road?.lineSHA256,
                    usedCanonicalLine: road.map { !$0.canonicalLine.isEmpty },
                    before: metrics, after: nil, motionPlaybackAudit: nil,
                    venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                    report: nil, error: nil
                )
            }

            if mode == "in-place" || outURL != nil {
                if mode == "in-place" && outURL == nil && upToDate && !force {
                    let existing = try RacePackLock.read(from: url, verifyLock: true, refreshMotion: false)
                    let currentMetrics = try RaceTrajectoryOptimizer.audit(
                        existing.replay, circuitID: resolvedCID, road: road,
                        sampleStep: auditStep, useMotionInterpolation: false, options: options
                    )
                    let motionMetrics = motionAudit
                        ? try RaceTrajectoryOptimizer.audit(
                            existing.replay, circuitID: resolvedCID, road: road,
                            sampleStep: auditStep, useMotionInterpolation: true, options: options
                        )
                        : nil
                    let ccd = (motionAudit && road != nil)
                        ? auditVenue3DCCD(replay: existing.replay, road: road!, step: auditStep, options: options)
                        : nil
                    return CLIResult(
                        path: url.path, circuitID: resolvedCID, mode: mode,
                        skippedUpToDate: true, upgradedPackPath: nil,
                        durationSeconds: existing.replay.duration,
                        elapsedSeconds: Date().timeIntervalSince(startTime),
                        roadSHA256: existing.manifest.roadSHA256, lineSHA256: existing.manifest.lineSHA256,
                        usedCanonicalLine: road.map { !$0.canonicalLine.isEmpty },
                        before: nil, after: currentMetrics, motionPlaybackAudit: motionMetrics,
                        venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                        report: nil, error: nil
                    )
                }

                let targetPackURL = outURL ?? url
                let (pack, report) = try RaceTrajectoryOptimizer.optimizePack(
                    from: url, to: outURL, road: road, options: options
                )
                if diagnostics {
                    printDiagnostics(replay: pack.replay, road: road, step: auditStep, options: options, useMotion: motionAudit)
                }
                let motionMetrics = motionAudit
                    ? try RaceTrajectoryOptimizer.audit(
                        pack.replay, circuitID: resolvedCID, road: road,
                        sampleStep: auditStep, useMotionInterpolation: true, options: options
                    )
                    : nil
                let ccd = (motionAudit && road != nil)
                    ? auditVenue3DCCD(replay: pack.replay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: targetPackURL.path, circuitID: resolvedCID, mode: mode,
                    skippedUpToDate: false, upgradedPackPath: nil,
                    durationSeconds: pack.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    roadSHA256: report.roadSHA256, lineSHA256: report.lineSHA256,
                    usedCanonicalLine: report.usedCanonicalLine,
                    before: report.before, after: report.after,
                    motionPlaybackAudit: motionMetrics,
                    venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                    report: report, error: nil
                )
            } else {
                // dry-run: read raw if available, rectify, optimize in memory
                let input = try RacePackLock.readForOptimization(from: url, verifyLock: true)
                let sourceSaved: SavedRaceReplay
                if let rawSaved = input.rawReplay {
                    sourceSaved = try ReplayRectifier.rectifySaved(rawSaved).saved
                } else if let fallback = input.fallbackSavedReplay {
                    sourceSaved = try ReplayRectifier.rectifySaved(fallback).saved
                } else {
                    throw ReplayError.invalid("Race pack is missing replay telemetry.")
                }
                let (optimizedSaved, report) = try RaceTrajectoryOptimizer.optimizeSaved(
                    sourceSaved, road: road, overtakes: input.extras.overtakes,
                    weather: input.extras.weather, options: options
                )
                if diagnostics {
                    printDiagnostics(replay: optimizedSaved.replay, road: road, step: auditStep, options: options, useMotion: motionAudit)
                }
                let motionMetrics = motionAudit
                    ? try RaceTrajectoryOptimizer.audit(
                        optimizedSaved.replay, circuitID: resolvedCID, road: road,
                        sampleStep: auditStep, useMotionInterpolation: true, options: options
                    )
                    : nil
                let ccd = (motionAudit && road != nil)
                    ? auditVenue3DCCD(replay: optimizedSaved.replay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    skippedUpToDate: false, upgradedPackPath: nil,
                    durationSeconds: optimizedSaved.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    roadSHA256: report.roadSHA256, lineSHA256: report.lineSHA256,
                    usedCanonicalLine: report.usedCanonicalLine,
                    before: report.before, after: report.after,
                    motionPlaybackAudit: motionMetrics,
                    venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                    report: report, error: nil
                )
            }
        } else {
            // Standalone JSON file (SavedRaceReplay or RaceReplay).
            let data = try Data(contentsOf: url, options: .mappedIfSafe)
            let saved = try? FastReplayJSON.decodeSavedReplay(from: data)
            let rawReplay: RaceReplay
            let resolvedCID: String?
            if let saved {
                rawReplay = saved.replay
                resolvedCID = saved.circuitID
            } else {
                rawReplay = try JSONDecoder().decode(RaceReplay.self, from: data)
                resolvedCID = circuitID
            }
            let road = loadSurveyedRoad(circuitID: resolvedCID, contentDir: contentDir, assetsDir: assetsDir)
            if mode == "audit" {
                let metrics = try RaceTrajectoryOptimizer.audit(
                    rawReplay, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: motionAudit, options: options
                )
                let ccd = (motionAudit && road != nil)
                    ? auditVenue3DCCD(replay: rawReplay, road: road!, step: auditStep, options: options)
                    : nil
                if diagnostics {
                    printDiagnostics(replay: rawReplay, road: road, step: auditStep, options: options, useMotion: motionAudit)
                }
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    skippedUpToDate: false, upgradedPackPath: nil,
                    durationSeconds: rawReplay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    roadSHA256: road?.roadSHA256, lineSHA256: road?.lineSHA256,
                    usedCanonicalLine: road.map { !$0.canonicalLine.isEmpty },
                    before: metrics, after: nil, motionPlaybackAudit: nil,
                    venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                    report: nil, error: nil
                )
            }

            // Idempotency check for standalone JSONs.
            let siblingPackURL = url.deletingPathExtension().appendingPathExtension("stintpack")
            let siblingPackExists = FileManager.default.fileExists(atPath: siblingPackURL.path)
            if mode == "in-place" && outURL == nil && !force
                && rawReplay.trajectoryVersion == RaceTrajectoryOptimizer.currentVersion
                && (!upgradePacks || saved == nil || siblingPackExists) {
                let currentMetrics = try RaceTrajectoryOptimizer.audit(
                    rawReplay, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: false, options: options
                )
                let motionMetrics = motionAudit
                    ? try RaceTrajectoryOptimizer.audit(
                        rawReplay, circuitID: resolvedCID, road: road,
                        sampleStep: auditStep, useMotionInterpolation: true, options: options
                    )
                    : nil
                let ccd = (motionAudit && road != nil)
                    ? auditVenue3DCCD(replay: rawReplay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    skippedUpToDate: true, upgradedPackPath: nil,
                    durationSeconds: rawReplay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    roadSHA256: road?.roadSHA256, lineSHA256: road?.lineSHA256,
                    usedCanonicalLine: road.map { !$0.canonicalLine.isEmpty },
                    before: nil, after: currentMetrics, motionPlaybackAudit: motionMetrics,
                    venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                    report: nil, error: nil
                )
            }

            let (rectified, rectReport) = try ReplayRectifier.rectify(rawReplay)
            let (optimized, report) = try RaceTrajectoryOptimizer.optimize(
                rectified, circuitID: resolvedCID, road: road, options: options
            )
            var upgradedPackPath: String?
            if mode == "in-place" || outURL != nil {
                let destination = outURL ?? url
                if var updatedSaved = saved {
                    updatedSaved.replay = optimized
                    // When upgrading legacy SavedRaceReplay JSONs (e.g., Baku, Lusail, Madrid) into locked
                    // .stintpack bundles, preserve the untouched Bronze download in `raw_replay.json` FIRST.
                    if upgradePacks && outURL == nil && !siblingPackExists {
                        let raceName = Season2026.races.first(where: { $0.circuitID == updatedSaved.circuitID })?.name
                            ?? updatedSaved.replay.title
                        let preservedRaw = saved!.replay.trajectoryVersion == nil ? saved : nil
                        _ = try RacePackLock.write(
                            savedReplay: updatedSaved,
                            rawReplay: preservedRaw,
                            raceName: raceName,
                            extras: .empty,
                            audioFiles: [:],
                            rectificationSummary: rectReport.summary,
                            optimizationSummary: report.summary,
                            roadSHA256: report.roadSHA256,
                            lineSHA256: report.lineSHA256,
                            to: siblingPackURL
                        )
                        upgradedPackPath = siblingPackURL.path
                    }
                    try FastReplayJSON.encode(updatedSaved).write(to: destination, options: .atomic)
                } else {
                    let encoder = JSONEncoder()
                    encoder.outputFormatting = [.sortedKeys]
                    try encoder.encode(optimized).write(to: destination, options: .atomic)
                }
            }
            if diagnostics {
                printDiagnostics(replay: optimized, road: road, step: auditStep, options: options, useMotion: motionAudit)
            }
            let motionMetrics = motionAudit
                ? try RaceTrajectoryOptimizer.audit(
                    optimized, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: true, options: options
                )
                : nil
            let ccd = (motionAudit && road != nil)
                ? auditVenue3DCCD(replay: optimized, road: road!, step: auditStep, options: options)
                : nil
            return CLIResult(
                path: (outURL ?? url).path, circuitID: resolvedCID, mode: mode,
                skippedUpToDate: false, upgradedPackPath: upgradedPackPath,
                durationSeconds: optimized.duration,
                elapsedSeconds: Date().timeIntervalSince(startTime),
                roadSHA256: report.roadSHA256, lineSHA256: report.lineSHA256,
                usedCanonicalLine: report.usedCanonicalLine,
                before: report.before, after: report.after,
                motionPlaybackAudit: motionMetrics,
                venue3DOverlaps: ccd?.instantOverlaps, venue3DAudit: ccd,
                report: report, error: nil
            )
        }
    } catch {
        return CLIResult(
            path: url.path, circuitID: circuitID, mode: mode,
            skippedUpToDate: false, upgradedPackPath: nil,
            durationSeconds: 0, elapsedSeconds: Date().timeIntervalSince(startTime),
            roadSHA256: nil, lineSHA256: nil, usedCanonicalLine: nil,
            before: nil, after: nil, motionPlaybackAudit: nil,
            venue3DOverlaps: nil, venue3DAudit: nil,
            report: nil, error: error.localizedDescription
        )
    }
}

@main
struct OptimizeReplayCLI {
    static func main() throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.isEmpty || args.contains("-h") || args.contains("--help") {
            printUsage()
            exit(0)
        }

        var targetPath: String?
        var mode = "dry-run"
        var outPath: String?
        var contentPath = "unreal/StintUE5/Content"
        var assetsPath = "unreal/Assets"
        var circuitOverride: String?
        var reportPath: String?
        var motionAudit = false
        var diagnostics = false
        var upgradePacks = false
        var force = false
        var auditStep = 0.25

        var i = 0
        while i < args.count {
            let a = args[i]
            switch a {
            case "--audit": mode = "audit"
            case "--dry-run": mode = "dry-run"
            case "--in-place": mode = "in-place"
            case "--motion-audit": motionAudit = true
            case "--diagnostics": diagnostics = true
            case "--upgrade-packs": upgradePacks = true
            case "--force": force = true
            case "--out":
                i += 1; if i < args.count { outPath = args[i] }
            case "--content":
                i += 1; if i < args.count { contentPath = args[i] }
            case "--assets":
                i += 1; if i < args.count { assetsPath = args[i] }
            case "--circuit":
                i += 1; if i < args.count { circuitOverride = args[i] }
            case "--step":
                i += 1; if i < args.count, let v = Double(args[i]), v > 0 { auditStep = v }
            case "--report":
                i += 1; if i < args.count { reportPath = args[i] }
            default:
                if a.hasPrefix("-") {
                    fputs("Unknown option: \(a)\n", stderr)
                    exit(2)
                }
                targetPath = a
            }
            i += 1
        }

        guard let targetPath else {
            printUsage()
            exit(2)
        }

        let targetURL = URL(fileURLWithPath: (targetPath as NSString).expandingTildeInPath)
        let contentURL = URL(fileURLWithPath: (contentPath as NSString).expandingTildeInPath)
        let assetsURL = URL(fileURLWithPath: (assetsPath as NSString).expandingTildeInPath)
        let outURL = outPath.map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) }

        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: targetURL.path, isDirectory: &isDir) else {
            fputs("Not found: \(targetURL.path)\n", stderr)
            exit(1)
        }

        let targets: [URL]
        if isDir.boolValue && targetURL.pathExtension.lowercased() != "stintpack" {
            let entries = try FileManager.default.contentsOfDirectory(
                at: targetURL, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
            )
            // Process .stintpack bundles BEFORE sibling .json files so existing packs lock raw_replay.json first.
            targets = entries
                .filter {
                    let ext = $0.pathExtension.lowercased()
                    return ext == "stintpack" || ext == "json"
                }
                .sorted { lhs, rhs in
                    let lPack = lhs.pathExtension.lowercased() == "stintpack"
                    let rPack = rhs.pathExtension.lowercased() == "stintpack"
                    if lPack != rPack { return lPack }
                    return lhs.lastPathComponent < rhs.lastPathComponent
                }
        } else {
            targets = [targetURL]
        }

        var results: [CLIResult] = []
        var failures = 0

        let effectiveMode = (outURL != nil && mode == "dry-run") ? "write" : mode
        for url in targets {
            let res = processTarget(
                url: url,
                mode: effectiveMode,
                outURL: targets.count == 1 ? outURL : nil,
                circuitOverride: circuitOverride,
                contentDir: contentURL,
                assetsDir: assetsURL,
                motionAudit: motionAudit,
                diagnostics: diagnostics,
                upgradePacks: upgradePacks,
                force: force,
                auditStep: auditStep
            )
            results.append(res)
            let name = url.lastPathComponent
            if let err = res.error {
                failures += 1
                print("[ERROR] \(name): \(err)")
                continue
            }
            let secs = String(format: "%.2fs", res.elapsedSeconds)
            let tag = res.skippedUpToDate ? "SKIP-UP-TO-DATE" : effectiveMode.uppercased()
            let lineTag = res.usedCanonicalLine == true ? "canonical" : "fallback"
            print("[\(tag)] \(name) (\(res.circuitID ?? "?"), \(lineTag), dur=\(Int(res.durationSeconds))s, \(secs))")
            if let packPath = res.upgradedPackPath {
                print("  PACK-UPGRADED: \(packPath)")
            }
            if let b = res.before {
                print("  " + formatMetrics("BEFORE", b))
            }
            if let a = res.after {
                print("  " + formatMetrics("AFTER ", a))
            }
            if let m = res.motionPlaybackAudit {
                print("  " + formatMetrics("MOTION", m))
            }
            if let ccd = res.venue3DAudit {
                let pct = String(format: "%.1f%%", ccd.miamiMotionOnLineFraction * 100.0)
                let mean = String(format: "%.2f", ccd.miamiMotionMeanLineErrorMeters)
                print("  CCD-3D: instant=\(ccd.instantOverlaps) replayCCD=\(ccd.replayMotionCCDOverlaps) miamiCCD=\(ccd.miamiMotionCCDOverlaps) kerbExc=\(ccd.miamiMotionKerbExcursions) miamiOnLine=\(pct) (mean=\(mean)m)")
            } else if let v3 = res.venue3DOverlaps {
                print("  VENUE-3D: overlaps=\(v3)")
            }
            if let r = res.report {
                print("  PASSES=\(r.passingEncounters) lonAdj=\(r.longitudinalAdjustments) maxLonShift=\(String(format: "%.2f", r.maxLongitudinalShiftMeters))m samples=\(r.inputSamples)->\(r.outputSamples)")
            }
        }

        if let reportPath {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(results)
            let dest = URL(fileURLWithPath: (reportPath as NSString).expandingTildeInPath)
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: dest, options: .atomic)
            print("Wrote report to \(dest.path)")
        }
        if failures > 0 { exit(1) }
    }
}
