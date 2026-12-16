import Foundation
import simd

struct CLIResult: Codable {
    let path: String
    let circuitID: String?
    let mode: String
    let durationSeconds: Double
    let elapsedSeconds: Double
    let before: RaceTrajectoryOptimizer.AuditMetrics?
    let after: RaceTrajectoryOptimizer.AuditMetrics?
    let motionPlaybackAudit: RaceTrajectoryOptimizer.AuditMetrics?
    let venue3DOverlaps: Int?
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
      --in-place            Overwrite .stintpack / .json files in place with optimized dataset
      --out <path>          Write optimized single pack/file to <path>
      --assets <dir>        Surveyed track assets directory (default: unreal/Assets)
      --circuit <id>        Explicit circuit ID for bare RaceReplay JSON files
      --motion-audit        Verify 0 overlaps through fitted ReplayMotion + RaceFormation + MiamiRoad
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
    return nil
}

func loadSurveyedRoad(circuitID: String?, assetsDir: URL) -> MiamiRoad? {
    guard let id = circuitID?.lowercased(), let venue = VenueCircuit(rawValue: id) else { return nil }
    let circuitDir = assetsDir.appendingPathComponent(id, isDirectory: true)
    return try? MiamiRoad(circuit: venue, directory: circuitDir)
}

/// Independently verifies exact 2D OBB overlaps on the 3D venue output (`ReplayMotion` -> `RaceFormation` -> `MiamiRoad.place`).
func auditVenue3DOverlaps(
    replay: RaceReplay,
    road: MiamiRoad,
    step: Double,
    options: RaceTrajectoryOptimizer.Options
) -> Int {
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
    let rSqMax = pow(hypot(halfL, halfW) * 2.0 + 0.5, 2)

    func obbOverlaps(_ a: MiamiPose, _ b: MiamiPose) -> Bool {
        let ca = SIMD2<Double>(Double(a.position.x), Double(a.position.z))
        let cb = SIMD2<Double>(Double(b.position.x), Double(b.position.z))
        let delta = cb - ca
        if simd_length_squared(delta) >= rSqMax { return false }
        let fa = simd_normalize(SIMD2<Double>(Double(a.forward.x), Double(a.forward.z)))
        let fb = simd_normalize(SIMD2<Double>(Double(b.forward.x), Double(b.forward.z)))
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

    var overlaps = 0
    for k in 0..<ticks {
        let t = min(duration, Double(k) * step)
        let raw = prepared.recordings.map { $0.position(at: t) }
        let placed = formation.place(raw, at: t)
        let poses = road.place(placed).filter { pose in
            pose.onCircuit && t >= (delayed[pose.id] ?? 0)
        }
        for i in 0..<poses.count {
            for j in (i + 1)..<poses.count {
                if abs(poses[i].position.y - poses[j].position.y) >= 2.5 { continue }
                if obbOverlaps(poses[i], poses[j]) {
                    overlaps += 1
                }
            }
        }
    }
    return overlaps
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
    for k in 0..<ticks {
        let t = min(duration, Double(k) * step)
        let cars = evalReplay.recordings.map { $0.position(at: t) }
        let poses = road.place(cars)
        for i in 0..<poses.count {
            let p = poses[i]
            guard p.onCircuit, t >= (delayed[p.id] ?? 0) else { continue }
            if !p.inPit && p.speed > 6.0 / 3.6 && abs(p.line) > p.width - 0.96 && offTrackPrints < 12 {
                offTrackPrints += 1
                print("    [OFF-TRACK] t=\(String(format: "%.2f", t)) \(p.id) st=\(p.station) line=\(String(format: "%.2f", p.line)) hw=\(String(format: "%.2f", p.width)) spd=\(String(format: "%.0f", p.speed * 3.6))kph bend=\(String(format: "%.4f", road.bend[p.station]))")
            }
            for j in (i + 1)..<poses.count {
                let q = poses[j]
                guard q.onCircuit, t >= (delayed[q.id] ?? 0) else { continue }
                guard abs(p.position.y - q.position.y) < 2.5 else { continue }
                let ca = SIMD2<Double>(Double(p.position.x), Double(p.position.z))
                let cb = SIMD2<Double>(Double(q.position.x), Double(q.position.z))
                let delta = cb - ca
                guard simd_length_squared(delta) < rSqMax else { continue }
                let fa = simd_normalize(SIMD2<Double>(Double(p.forward.x), Double(p.forward.z)))
                let fb = simd_normalize(SIMD2<Double>(Double(q.forward.x), Double(q.forward.z)))
                let ra = SIMD2<Double>(-fa.y, fa.x)
                let rb = SIMD2<Double>(-fb.y, fb.x)
                var sep = false
                for u in [fa, ra, fb, rb] {
                    let dist = abs(simd_dot(delta, u))
                    let extA = halfL * abs(simd_dot(fa, u)) + halfW * abs(simd_dot(ra, u))
                    let extB = halfL * abs(simd_dot(fb, u)) + halfW * abs(simd_dot(rb, u))
                    if dist >= extA + extB { sep = true; break }
                }
                if !sep && overlapPrints < 20 {
                    overlapPrints += 1
                    let along = abs(simd_dot(delta, fa))
                    let across = abs(simd_dot(delta, ra))
                    print("    [OVERLAP] t=\(String(format: "%.2f", t)) \(p.id)(st=\(p.station),lat=\(String(format: "%.2f", p.line)),pit=\(p.inPit),spd=\(Int(p.speed*3.6))) vs \(q.id)(st=\(q.station),lat=\(String(format: "%.2f", q.line)),pit=\(q.inPit),spd=\(Int(q.speed*3.6))) along=\(String(format: "%.2f", along))m across=\(String(format: "%.2f", across))m dist=\(String(format: "%.2f", simd_length(delta)))m")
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
    assetsDir: URL,
    motionAudit: Bool,
    diagnostics: Bool,
    auditStep: Double
) -> CLIResult {
    let startTime = Date()
    let isPack = url.pathExtension.lowercased() == "stintpack"
    let circuitID = inferCircuitID(from: url, fallback: circuitOverride)
    var options = RaceTrajectoryOptimizer.Options.default
    options.computeAuditMetrics = true

    do {
        if isPack {
            let existing = try RacePackLock.read(from: url, verifyLock: true, refreshMotion: false)
            let resolvedCID = existing.manifest.circuitID
            let road = loadSurveyedRoad(circuitID: resolvedCID, assetsDir: assetsDir)
            if mode == "audit" {
                let metrics = try RaceTrajectoryOptimizer.audit(
                    existing.replay, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: motionAudit, options: options
                )
                let venue3D = (motionAudit && road != nil)
                    ? auditVenue3DOverlaps(replay: existing.replay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    durationSeconds: existing.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    before: metrics, after: nil, motionPlaybackAudit: nil,
                    venue3DOverlaps: venue3D, report: nil, error: nil
                )
            }

            if mode == "in-place" || outURL != nil {
                let targetPackURL = outURL ?? url
                if let outURL, outURL != url {
                    let fm = FileManager.default
                    if fm.fileExists(atPath: outURL.path) { try fm.removeItem(at: outURL) }
                    try fm.copyItem(at: url, to: outURL)
                }
                let (pack, report) = try RaceTrajectoryOptimizer.optimizePack(
                    at: targetPackURL, road: road, options: options
                )
                let motionMetrics = motionAudit
                    ? try RaceTrajectoryOptimizer.audit(
                        pack.replay, circuitID: resolvedCID, road: road,
                        sampleStep: auditStep, useMotionInterpolation: true, options: options
                    )
                    : nil
                let venue3D = (motionAudit && road != nil)
                    ? auditVenue3DOverlaps(replay: pack.replay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: targetPackURL.path, circuitID: resolvedCID, mode: mode,
                    durationSeconds: pack.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    before: report.before, after: report.after,
                    motionPlaybackAudit: motionMetrics, venue3DOverlaps: venue3D,
                    report: report, error: nil
                )
            } else {
                // dry-run: read raw if available, rectify, optimize in memory
                let rawSaved = try RacePackLock.readRawReplay(from: url)
                let sourceSaved: SavedRaceReplay
                if let rawSaved {
                    sourceSaved = try ReplayRectifier.rectifySaved(rawSaved).saved
                } else {
                    sourceSaved = existing.savedReplay
                }
                let (optimizedSaved, report) = try RaceTrajectoryOptimizer.optimizeSaved(
                    sourceSaved, road: road, overtakes: existing.extras.overtakes, options: options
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
                let venue3D = (motionAudit && road != nil)
                    ? auditVenue3DOverlaps(replay: optimizedSaved.replay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    durationSeconds: optimizedSaved.replay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    before: report.before, after: report.after,
                    motionPlaybackAudit: motionMetrics, venue3DOverlaps: venue3D,
                    report: report, error: nil
                )
            }
        } else {
            // Standalone JSON file (SavedRaceReplay or RaceReplay).
            let data = try Data(contentsOf: url, options: .mappedIfSafe)
            let decoder = JSONDecoder()
            let saved = try? decoder.decode(SavedRaceReplay.self, from: data)
            let rawReplay: RaceReplay
            let resolvedCID: String?
            if let saved {
                rawReplay = saved.replay
                resolvedCID = saved.circuitID
            } else {
                rawReplay = try decoder.decode(RaceReplay.self, from: data)
                resolvedCID = circuitID
            }
            let road = loadSurveyedRoad(circuitID: resolvedCID, assetsDir: assetsDir)
            if mode == "audit" {
                let metrics = try RaceTrajectoryOptimizer.audit(
                    rawReplay, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: motionAudit, options: options
                )
                let venue3D = (motionAudit && road != nil)
                    ? auditVenue3DOverlaps(replay: rawReplay, road: road!, step: auditStep, options: options)
                    : nil
                return CLIResult(
                    path: url.path, circuitID: resolvedCID, mode: mode,
                    durationSeconds: rawReplay.duration,
                    elapsedSeconds: Date().timeIntervalSince(startTime),
                    before: metrics, after: nil, motionPlaybackAudit: nil,
                    venue3DOverlaps: venue3D, report: nil, error: nil
                )
            }
            let (rectified, _) = try ReplayRectifier.rectify(rawReplay)
            let (optimized, report) = try RaceTrajectoryOptimizer.optimize(
                rectified, circuitID: resolvedCID, road: road, options: options
            )
            if mode == "in-place" || outURL != nil {
                let destination = outURL ?? url
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.sortedKeys]
                if var updatedSaved = saved {
                    updatedSaved.replay = optimized
                    try encoder.encode(updatedSaved).write(to: destination, options: .atomic)
                } else {
                    try encoder.encode(optimized).write(to: destination, options: .atomic)
                }
            }
            let motionMetrics = motionAudit
                ? try RaceTrajectoryOptimizer.audit(
                    optimized, circuitID: resolvedCID, road: road,
                    sampleStep: auditStep, useMotionInterpolation: true, options: options
                )
                : nil
            let venue3D = (motionAudit && road != nil)
                ? auditVenue3DOverlaps(replay: optimized, road: road!, step: auditStep, options: options)
                : nil
            return CLIResult(
                path: (outURL ?? url).path, circuitID: resolvedCID, mode: mode,
                durationSeconds: optimized.duration,
                elapsedSeconds: Date().timeIntervalSince(startTime),
                before: report.before, after: report.after,
                motionPlaybackAudit: motionMetrics, venue3DOverlaps: venue3D,
                report: report, error: nil
            )
        }
    } catch {
        return CLIResult(
            path: url.path, circuitID: circuitID, mode: mode,
            durationSeconds: 0, elapsedSeconds: Date().timeIntervalSince(startTime),
            before: nil, after: nil, motionPlaybackAudit: nil,
            venue3DOverlaps: nil, report: nil, error: error.localizedDescription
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
        var assetsPath = "unreal/Assets"
        var circuitOverride: String?
        var reportPath: String?
        var motionAudit = false
        var diagnostics = false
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
            case "--out":
                i += 1; if i < args.count { outPath = args[i] }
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
            targets = entries
                .filter {
                    let ext = $0.pathExtension.lowercased()
                    return ext == "stintpack" || ext == "json"
                }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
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
                assetsDir: assetsURL,
                motionAudit: motionAudit,
                diagnostics: diagnostics,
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
            print("[\(effectiveMode.uppercased())] \(name) (\(res.circuitID ?? "?"), dur=\(Int(res.durationSeconds))s, \(secs))")
            if let b = res.before {
                print("  " + formatMetrics("BEFORE", b))
            }
            if let a = res.after {
                print("  " + formatMetrics("AFTER ", a))
            }
            if let m = res.motionPlaybackAudit {
                print("  " + formatMetrics("MOTION", m))
            }
            if let v3 = res.venue3DOverlaps {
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
            try data.write(to: dest, options: .atomic)
            print("Wrote report to \(dest.path)")
        }
        if failures > 0 { exit(1) }
    }
}
