import Foundation
import simd

// Compile and run against the exact production ReplayMotion.swift:
//   swiftc -O -D BENCHMARK_MOTION \
//     apple/Stint/Models/ReplayMotion.swift \
//     apple/Scripts/benchmark-motion.swift \
//     -o build/benchmark-motion && ./build/benchmark-motion

struct GeoPoint: Codable, Equatable {
    let latitude: Double
    let longitude: Double

    func interpolated(to other: GeoPoint, fraction: Double) -> GeoPoint {
        let delta = (other.longitude - longitude + 540).truncatingRemainder(dividingBy: 360) - 180
        let lon = (longitude + delta * fraction + 540).truncatingRemainder(dividingBy: 360) - 180
        return GeoPoint(latitude: latitude + (other.latitude - latitude) * fraction, longitude: lon)
    }
}

struct PositionSample: Codable {
    let time: Double
    let latitude: Double
    let longitude: Double
    let heading: Double
    let speedKPH: Double?
    var racePosition: Int? = nil
    var gapToLeader: Double? = nil
    var throttle: Double? = nil
    var brake: Double? = nil
    var drs: Bool? = nil
    var gear: Int? = nil
    var rpm: Int? = nil

    var point: GeoPoint { GeoPoint(latitude: latitude, longitude: longitude) }
}

private struct OpenF1Loc: Decodable {
    let date: String
    let x: Double
    let y: Double
    let z: Double
}

private struct OpenF1Speed: Decodable {
    let date: String
    let speed: Double
}

private struct GeoJSONFeatureCollection: Decodable {
    struct Feature: Decodable {
        struct Geometry: Decodable {
            let coordinates: [[Double]]
        }
        let geometry: Geometry
    }
    let features: [Feature]
}

private func parseISO(_ s: String) -> Double {
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = fmt.date(from: s) { return d.timeIntervalSince1970 }
    fmt.formatOptions = [.withInternetDateTime]
    return fmt.date(from: s)?.timeIntervalSince1970 ?? 0
}

private func percentile(_ sorted: [Double], _ p: Double) -> Double {
    guard !sorted.isEmpty else { return 0 }
    let idx = min(sorted.count - 1, max(0, Int(Double(sorted.count - 1) * p)))
    return sorted[idx]
}

/// Fits a 2D similarity transform (scale, rotation, translation) aligning a closed GeoJSON route
/// in local meters to the OpenF1 decimetre-converted XY lap fixes (used for sparse-fix recovery
/// on degraded feeds such as budapest-16-58).
private func alignRouteToOpenF1(routePoints: [GeoPoint], fixes: [(Double, Double)]) -> [GeoPoint] {
    guard routePoints.count > 10, fixes.count >= 6 else { return [] }
    // Project routePoints to local meters
    let lat0 = routePoints[0].latitude
    let lon0 = routePoints[0].longitude
    let lonScale = 111_320.0 * cos(lat0 * .pi / 180.0)
    let rXY: [SIMD2<Double>] = routePoints.map {
        SIMD2(($0.longitude - lon0) * lonScale, ($0.latitude - lat0) * 111_320.0)
    }
    // Distinct fixes
    var uniq: [SIMD2<Double>] = []
    for (x, y) in fixes {
        let p = SIMD2(x, y)
        if uniq.last.map({ simd_distance($0, p) > 1.0 }) ?? true { uniq.append(p) }
    }
    guard uniq.count >= 6 else { return [] }

    // Resample closed route uniformly every ~10m for accurate rigid Chamfer + ICP alignment.
    var denseRoute: [SIMD2<Double>] = []
    let closed = rXY + [rXY[0]]
    for i in 1..<closed.count {
        let a = closed[i - 1], b = closed[i]
        let len = simd_distance(a, b)
        let segs = max(1, Int((len / 10.0).rounded()))
        for s in 0..<segs {
            denseRoute.append(a + (b - a) * (Double(s) / Double(segs)))
        }
    }
    func centroid(_ pts: [SIMD2<Double>]) -> SIMD2<Double> {
        pts.reduce(.zero, +) / Double(pts.count)
    }
    let rc = centroid(denseRoute)
    let rCentered = denseRoute.map { $0 - rc }
    let uc = centroid(uniq)

    func evalRigid(angle: Double, flip: Double, shift: SIMD2<Double>) -> (Double, SIMD2<Double>) {
        let ca = cos(angle), sa = sin(angle)
        let transformed = rCentered.map { p -> SIMD2<Double> in
            let px = p.x * flip, py = p.y
            return SIMD2(ca * px - sa * py, sa * px + ca * py) + shift
        }
        var err = 0.0
        var meanDelta = SIMD2<Double>.zero
        for q in uniq {
            var dMin = Double.infinity
            var bestT = SIMD2<Double>.zero
            for t in transformed {
                let d = simd_distance_squared(q, t)
                if d < dMin { dMin = d; bestT = t }
            }
            err += dMin
            meanDelta += (q - bestT)
        }
        return (err, shift + meanDelta / Double(uniq.count))
    }

    // Coarse-to-fine rigid search (scale = 1.0, OpenF1 coordinates are already in metres)
    // with 3 ICP translation steps per angle candidate so non-uniform sparse anchors align cleanly.
    var bestErr = Double.infinity
    var bestAngle = 0.0
    var bestFlip = 1.0
    var bestShift = uc
    for flip in [1.0, -1.0] {
        for deg in stride(from: 0.0, to: 360.0, by: 3.0) {
            let rad = deg * .pi / 180.0
            var shift = uc
            var err = Double.infinity
            for _ in 0..<4 {
                (err, shift) = evalRigid(angle: rad, flip: flip, shift: shift)
            }
            if err < bestErr {
                bestErr = err; bestAngle = rad; bestFlip = flip; bestShift = shift
            }
        }
    }
    // Fine refine around bestAngle (±4 deg in 0.25 deg steps) + ICP translation polish.
    let coarseAngle = bestAngle
    let coarseShift = bestShift
    for off in stride(from: -4.0, through: 4.0, by: 0.25) {
        let rad = coarseAngle + off * .pi / 180.0
        var shift = coarseShift
        var err = Double.infinity
        for _ in 0..<6 {
            (err, shift) = evalRigid(angle: rad, flip: bestFlip, shift: shift)
        }
        if err < bestErr {
            bestErr = err; bestAngle = rad; bestShift = shift
        }
    }
    let ca = cos(bestAngle), sa = sin(bestAngle)
    return rXY.map { p in
        let c = p - rc
        let px = c.x * bestFlip, py = c.y
        let m = SIMD2(ca * px - sa * py, sa * px + ca * py) + bestShift
        return GeoPoint(latitude: m.y / 111_320.0, longitude: m.x / 111_320.0)
    }
}

@main
struct MotionBenchmark {
    static func main() throws {
        let fm = FileManager.default
        let root = URL(fileURLWithPath: fm.currentDirectoryPath)
        let localRef = root.appendingPathComponent("telemetry/reports/season-2026/local-reference")
        let dataRoot = root.appendingPathComponent("telemetry/reports/season-2026/data")
        let outCSV = root.appendingPathComponent("telemetry/reports/season-2026/motion/after-v2.csv")

        let tracksCSV = try String(contentsOf: root.appendingPathComponent("telemetry/reports/season-2026/tracks.csv"), encoding: .utf8)
        let circuitOrder: [String] = tracksCSV
            .components(separatedBy: .newlines)
            .dropFirst()
            .compactMap { line in
                let cols = line.split(separator: ",")
                return cols.count > 1 ? String(cols[1]).trimmingCharacters(in: .whitespacesAndNewlines) : nil
            }

        var rows = ["id,samples,frames,above110,max_mps,p99_acceleration,p95_jerk,max_yaw,p95_yaw_acceleration,lat_rms_m,spd_rms_mps,fit_ms"]
        var ordinaryJerks: [Double] = []
        var ordinaryYawAccs: [Double] = []
        var ordinaryLatRMS: [Double] = []
        var ordinarySpdRMS: [Double] = []
        var totalAbove110 = 0
        var totalFrames = 0

        let decoder = JSONDecoder()

        for circuit in circuitOrder {
            let dir = localRef.appendingPathComponent(circuit)
            guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { continue }
            let locFiles = items.filter { $0.lastPathComponent.hasPrefix("location-") && $0.pathExtension == "json" }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }

            // Load route.geojson for sparse recovery
            let routeURL = dataRoot.appendingPathComponent("\(circuit)/route.geojson")
            var routeGeo: [GeoPoint] = []
            if let rdata = try? Data(contentsOf: routeURL),
               let fc = try? decoder.decode(GeoJSONFeatureCollection.self, from: rdata),
               let coords = fc.features.first?.geometry.coordinates {
                routeGeo = coords.map { GeoPoint(latitude: $0[1], longitude: $0[0]) }
            }

            for locURL in locFiles {
                let stem = locURL.deletingPathExtension().lastPathComponent.replacingOccurrences(of: "location-", with: "")
                let spdURL = dir.appendingPathComponent("speed-\(stem).json")
                let lid = "\(circuit)-\(stem)"

                let locs = try decoder.decode([OpenF1Loc].self, from: Data(contentsOf: locURL))
                let spds = (try? decoder.decode([OpenF1Speed].self, from: Data(contentsOf: spdURL))) ?? []
                let spdPairs: [(Double, Double)] = spds.map { (parseISO($0.date), $0.speed) }.sorted { $0.0 < $1.0 }

                func interpSpeed(_ t: Double) -> Double? {
                    guard !spdPairs.isEmpty else { return nil }
                    if t <= spdPairs[0].0 { return spdPairs[0].1 }
                    if t >= spdPairs.last!.0 { return spdPairs.last!.1 }
                    var lo = 0, hi = spdPairs.count - 1
                    while lo + 1 < hi {
                        let mid = (lo + hi) / 2
                        if spdPairs[mid].0 <= t { lo = mid } else { hi = mid }
                    }
                    let span = max(1e-6, spdPairs[hi].0 - spdPairs[lo].0)
                    let f = (t - spdPairs[lo].0) / span
                    return spdPairs[lo].1 + (spdPairs[hi].1 - spdPairs[lo].1) * f
                }

                // Convert OpenF1 decimetres -> local metres around Equator (0,0) matching original harness
                let t0 = parseISO(locs[0].date)
                var rawSamples: [PositionSample] = []
                rawSamples.reserveCapacity(locs.count)
                for (i, r) in locs.enumerated() {
                    let t = parseISO(r.date) - t0
                    if let last = rawSamples.last, t <= last.time { continue }
                    let x = r.x * 0.1
                    let y = r.y * 0.1
                    let hdg: Double
                    if i + 1 < locs.count {
                        let dx = (locs[i + 1].x - r.x) * 0.1
                        let dy = (locs[i + 1].y - r.y) * 0.1
                        hdg = (atan2(dx, dy) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
                    } else {
                        hdg = rawSamples.last?.heading ?? 0
                    }
                    rawSamples.append(PositionSample(
                        time: t,
                        latitude: y / 111_320.0,
                        longitude: x / 111_320.0,
                        heading: hdg,
                        speedKPH: interpSpeed(t0 + t)
                    ))
                }

                // Align open circuit for sparse-fix recovery if needed
                let distinctFixes = Set(rawSamples.map { "\(Int(($0.longitude * 111_320).rounded())),\(Int(($0.latitude * 111_320).rounded()))" }).count
                let alignedCircuit: [GeoPoint] = distinctFixes < rawSamples.count / 2
                    ? alignRouteToOpenF1(routePoints: routeGeo, fixes: rawSamples.map { ($0.longitude * 111_320.0, $0.latitude * 111_320.0) })
                    : []

                let fitStart = CFAbsoluteTimeGetCurrent()
                let motion = ReplayMotion(samples: rawSamples, regularSamples: false, circuit: alignedCircuit)
                let fitMs = (CFAbsoluteTimeGetCurrent() - fitStart) * 1000.0

                // Evaluate at 120 Hz
                let duration = rawSamples.last!.time
                let dt = 1.0 / 120.0
                let frames = Int(duration * 120.0)
                totalFrames += frames
                var pos120 = [SIMD2<Double>]()
                var yaw120 = [Double]()
                pos120.reserveCapacity(frames + 1)
                yaw120.reserveCapacity(frames + 1)

                var seg = 0
                for f in 0...frames {
                    let t = Double(f) * dt
                    while seg + 1 < rawSamples.count - 1 && rawSamples[seg + 1].time <= t { seg += 1 }
                    let a = rawSamples[seg], b = rawSamples[seg + 1]
                    let frac = min(1, max(0, (t - a.time) / max(1e-9, b.time - a.time)))
                    let p = motion.pose(at: t, segment: seg, fraction: frac, samples: rawSamples)
                    pos120.append(SIMD2(p.point.longitude * 111_320.0, p.point.latitude * 111_320.0))
                    yaw120.append(Double(p.yawRate ?? 0))
                }

                var above110 = 0
                var maxMPS = 0.0
                var vels = [SIMD2<Double>]()
                vels.reserveCapacity(frames)
                var spdSqErr = 0.0
                var spdCount = 0
                for i in 0..<frames {
                    let v = (pos120[i + 1] - pos120[i]) / dt
                    let spd = simd_length(v)
                    if spd > 110.0 { above110 += 1 }
                    if spd > maxMPS { maxMPS = spd }
                    vels.append(v)
                    if let vm = interpSpeed(t0 + Double(i) * dt) {
                        let e = spd - vm / 3.6
                        spdSqErr += e * e
                        spdCount += 1
                    }
                }
                totalAbove110 += above110

                var accMags = [Double]()
                var accs = [SIMD2<Double>]()
                accMags.reserveCapacity(max(0, frames - 1))
                accs.reserveCapacity(max(0, frames - 1))
                for i in 0..<(frames - 1) {
                    let a = (vels[i + 1] - vels[i]) / dt
                    accs.append(a)
                    accMags.append(simd_length(a))
                }

                var jerkMags = [Double]()
                jerkMags.reserveCapacity(max(0, frames - 2))
                for i in 0..<(frames - 2) {
                    let j = (accs[i + 1] - accs[i]) / dt
                    jerkMags.append(simd_length(j))
                }

                var maxYaw = 0.0
                var yawAccs = [Double]()
                yawAccs.reserveCapacity(frames)
                for i in 0..<frames {
                    maxYaw = max(maxYaw, abs(yaw120[i]))
                    yawAccs.append(abs(yaw120[i + 1] - yaw120[i]) / dt)
                }

                // Cross-track lateral error against raw fixes
                var latSqSum = 0.0
                var latN = 0
                seg = 0
                for k in 1..<(rawSamples.count - 1) {
                    let t = rawSamples[k].time
                    while seg + 1 < rawSamples.count - 1 && rawSamples[seg + 1].time <= t { seg += 1 }
                    let a = rawSamples[seg], b = rawSamples[seg + 1]
                    let frac = min(1, max(0, (t - a.time) / max(1e-9, b.time - a.time)))
                    let p = motion.pose(at: t, segment: seg, fraction: frac, samples: rawSamples)
                    let fitP = SIMD2(p.point.longitude * 111_320.0, p.point.latitude * 111_320.0)
                    let rawP = SIMD2(rawSamples[k].longitude * 111_320.0, rawSamples[k].latitude * 111_320.0)
                    let rad = p.heading * .pi / 180.0
                    let norm = SIMD2(cos(rad), -sin(rad))
                    let lat = abs(simd_dot(fitP - rawP, norm))
                    latSqSum += lat * lat
                    latN += 1
                }
                let latRMS = latN > 0 ? sqrt(latSqSum / Double(latN)) : 0
                let spdRMS = spdCount > 0 ? sqrt(spdSqErr / Double(spdCount)) : 0

                let p99Acc = percentile(accMags.sorted(), 0.99)
                let p95Jerk = percentile(jerkMags.sorted(), 0.95)
                let p95YawAcc = percentile(yawAccs.sorted(), 0.95)

                if lid != "budapest-16-58" {
                    ordinaryJerks.append(p95Jerk)
                    ordinaryYawAccs.append(p95YawAcc)
                    ordinaryLatRMS.append(latRMS)
                    ordinarySpdRMS.append(spdRMS)
                }

                rows.append(String(
                    format: "%@,%d,%d,%d,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.2f",
                    lid, rawSamples.count, frames, above110, maxMPS, p99Acc, p95Jerk, maxYaw, p95YawAcc, latRMS, spdRMS, fitMs
                ))
            }
        }

        try (rows.joined(separator: "\n") + "\n").write(to: outCSV, atomically: true, encoding: .utf8)
        let medJerk = percentile(ordinaryJerks.sorted(), 0.5)
        let medYawAcc = percentile(ordinaryYawAccs.sorted(), 0.5)
        let medLat = percentile(ordinaryLatRMS.sorted(), 0.5)
        let medSpd = percentile(ordinarySpdRMS.sorted(), 0.5)
        print("Wrote \(outCSV.path) (\(rows.count - 1) laps, \(totalFrames) 120 Hz frames)")
        print(String(format: "32 ordinary laps median p95_jerk: %.2f m/s^3 (before=198.27, handoff=123.35, vs_before=%.1f%%, vs_handoff=%.1f%%)",
                     medJerk, (1.0 - medJerk / 198.27) * 100.0, (1.0 - medJerk / 123.35) * 100.0))
        print(String(format: "32 ordinary laps median p95_yaw_acc: %.3f rad/s^2 (before=1.19, handoff=1.16)", medYawAcc))
        print(String(format: "32 ordinary laps median lateral RMS: %.3f m | speed RMS: %.2f m/s", medLat, medSpd))
        print("All 33 laps intervals > 110 m/s: \(totalAbove110) (before=166)")
    }
}
