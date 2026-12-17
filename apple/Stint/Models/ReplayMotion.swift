import Foundation
import simd

/// A seekable, deterministic, physically constrained playback trajectory index.
///
/// Pipeline stages (run offline when finalizing a race bundle or loading legacy replays):
/// 1. Sparse/quantized feed recovery via speed-integrated arc-length along the circuit
///    with smooth lateral racing-line offset preservation (never snapping cars to centerline).
/// 2. Detection & curvature-aware repair of frozen coordinates while moving, lateral spikes,
///    backwards jumps, and speed-corroborated brief telemetry dropouts.
/// 3. 1D constant-acceleration Kalman filter + zero-phase Rauch–Tung–Striebel (RTS)
///    smoother fusing spatial arc-length with consistency-gated wheel speed (`speedKPH`).
/// 4. Global O(M) banded minimum-jerk/minimum-snap quintic B-spline optimization
///    with curvature-adaptive corner fidelity weights and exact point-reflected endpoint pinning.
/// 5. F1 grip-ellipse physics projection (speed, braking, propulsion, lateral G, yaw rate).
/// 6. C⁴-continuous quintic B-spline evaluation at any frame rate (30/60/120 Hz) and seek time.
///
/// Original recorded samples and telemetry channels are never modified.
struct ReplayMotion {
    private let distances: [Double]
    private let spanForSegment: [Int]
    private let spans: [ClosedRange<Int>]
    private var trajectories: [Trajectory?] = []
    private static let controlInterval = 0.2
    private static let maximumDropout = 2.0

    /// Local tangent-plane meters per degree matching `GeoPoint.offset`.
    private static func metersPerDegree(at latitude: Double) -> (lat: Double, lon: Double) {
        (111_320.0, 111_320.0 * cos(latitude * .pi / 180.0))
    }

    /// A circular arc's tangent makes half the swept angle with its chord.
    /// Estimate each tangent from the adjacent chord, weighting by its length
    /// so a long missing interval can still follow a short, measured turn-in.
    private static func arc(_ a: SIMD2<Double>, _ b: SIMD2<Double>,
                            incoming: SIMD2<Double>, outgoing: SIMD2<Double>,
                            fraction f: Double) -> SIMD2<Double> {
        let chord = b - a
        let length = simd_length(chord)
        let linear = a + chord * f
        guard length > 0.01, f > 0, f < 1 else { return linear }
        let normal = SIMD2(-chord.y, chord.x)
        func angle(_ neighbour: SIMD2<Double>) -> Double {
            let along = simd_dot(chord, neighbour)
            guard along > 0 else { return 0 }
            let turn = atan2(simd_dot(normal, neighbour), along)
            return max(-0.95, min(0.95, turn * length / (length + simd_length(neighbour))))
        }
        let left = angle(incoming), right = angle(outgoing)
        // Do not invent a slalom or exaggerate a single noisy bearing.
        guard left * right < 0 else { return linear }
        let bend = min(abs(left), abs(right))
        let correction = (left < 0 ? -1.0 : 1.0) * bend * f * (1 - f)
        return linear + normal * correction
    }

    // Isolated feed errors can place a car on a completely different part
    // of the circuit. Do not animate a straight flight through the infield.
    private static func isDiscontinuity(distance: Double, elapsed: Double) -> Bool {
        distance > max(55, 150 * elapsed + 25)
    }

    /// Some feeds repeat the same on-track coordinates for seconds at a
    /// time, then advance by hundreds of metres (e.g. Hungaroring lap 58).
    /// Reconstructs sustained sequences of forward, on-course fixes using
    /// per-interval speed-integrated arc-length along the circuit while
    /// smoothly preserving each anchor's observed lateral racing-line offset.
    static func recoverSparseFixes(_ samples: [PositionSample], circuit: [GeoPoint]) -> [PositionSample]? {
        guard samples.count >= 30, circuit.count > 3, let origin = circuit.first else { return nil }
        let (latScale, lonScale) = metersPerDegree(at: origin.latitude)
        func xy(_ p: GeoPoint) -> SIMD2<Double> {
            let lon = (p.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
            return SIMD2(lon * lonScale, (p.latitude - origin.latitude) * latScale)
        }
        var route = [SIMD2<Double>](), station = [0.0]

        // Project a point onto the closed circuit, returning (station, signedLateralOffset).
        func project(_ point: SIMD2<Double>) -> (s: Double, lateral: Double)? {
            var error = 22.0 * 22.0
            var best: (Double, Double)?
            for i in 1..<route.count {
                let a = route[i - 1], v = route[i] - a
                let lenSq = simd_length_squared(v)
                guard lenSq > 1e-9 else { continue }
                let f = min(1, max(0, simd_dot(point - a, v) / lenSq))
                let proj = a + f * v
                let diff = point - proj
                let e = simd_length_squared(diff)
                if e < error {
                    error = e
                    let len = sqrt(lenSq)
                    let right = SIMD2(v.y / len, -v.x / len)
                    best = (station[i - 1] + f * (station[i] - station[i - 1]), simd_dot(diff, right))
                }
            }
            return best
        }

        var output: [PositionSample]?
        func recover(_ anchors: [Int]) {
            guard anchors.count >= 6, let first = anchors.first, let last = anchors.last,
                  last - first >= 3 * (anchors.count - 1),
                  samples[last].time - samples[first].time >= 12 else { return }
            if route.isEmpty {
                route.append(.zero)
                for point in circuit.dropFirst() + [origin] {
                    let p = xy(point)
                    let step = simd_distance(route.last!, p)
                    if step < 0.01 { continue }
                    guard step <= 500 else { route.removeAll(); station = [0]; return }
                    route.append(p)
                    station.append(station.last! + step)
                }
            }
            let length = station.last!
            guard length > 500, let startProj = project(xy(samples[first].point)) else { return }

            // Validate monotonic forward travel and record per-anchor station & lateral offset.
            var anchorS = [0.0]
            var anchorLat = [startProj.lateral]
            var previousS = startProj.s
            var direction = 0.0
            for i in anchors.dropFirst() {
                guard let fix = project(xy(samples[i].point)) else { return }
                var delta = fix.s - previousS
                delta -= (delta / length).rounded() * length
                if direction == 0 { direction = delta < 0 ? -1 : 1 }
                guard (1...500).contains(direction * delta) else { return }
                anchorS.append(anchorS.last! + abs(delta))
                anchorLat.append(fix.lateral)
                previousS = fix.s
            }
            let totalDistance = anchorS.last!

            // Integrate speed across the entire sparse sequence for global consistency check.
            var integrated = [0.0]
            integrated.reserveCapacity(last - first + 1)
            for i in first..<last {
                let a = samples[i], b = samples[i + 1]
                let ds = ((a.speedKPH ?? 0) + (b.speedKPH ?? 0)) * (b.time - a.time) / 7.2
                integrated.append(integrated.last! + max(0, ds))
            }
            guard let totalInt = integrated.last, totalInt > 10 else { return }
            let globalCorrection = totalDistance / totalInt
            guard (0.86...1.14).contains(globalCorrection) else { return }

            func circuitFrame(_ d: Double) -> (point: SIMD2<Double>, right: SIMD2<Double>, tangent: SIMD2<Double>) {
                let s = ((startProj.s + direction * d).truncatingRemainder(dividingBy: length) + length)
                    .truncatingRemainder(dividingBy: length)
                var lo = 0, hi = route.count - 1
                while lo + 1 < hi {
                    let mid = (lo + hi) / 2
                    if station[mid] <= s { lo = mid } else { hi = mid }
                }
                let spanLen = max(1e-6, station[hi] - station[lo])
                let f = (s - station[lo]) / spanLen
                let p = route[lo] + (route[hi] - route[lo]) * f
                let seg = route[hi] - route[lo]
                let segLen = max(1e-6, simd_length(seg))
                let t = (seg / segLen) * direction
                let r = SIMD2(seg.y / segLen, -seg.x / segLen)
                return (p, r, t)
            }

            if output == nil { output = samples }

            // Reconstruct the entire sparse sequence along the global speed-integrated
            // arc-length (immune to buffered/quantized intermediate timestamps), while
            // smoothly interpolating observed lateral racing-line offsets as a function
            // of circuit station so cars never teleport at buffered anchors or snap to centerline.
            var segIdx = 0
            for i in (first + 1)..<last {
                let d = min(totalDistance, max(0, integrated[i - first] * globalCorrection))
                while segIdx + 1 < anchorS.count - 1 && anchorS[segIdx + 1] < d { segIdx += 1 }
                let s0 = anchorS[segIdx]
                let s1 = anchorS[segIdx + 1]
                let frac = s1 > s0 + 1e-3 ? min(1, max(0, (d - s0) / (s1 - s0))) : 0
                let smoothFrac = frac * frac * (3 - 2 * frac)
                let lat = anchorLat[segIdx] + (anchorLat[segIdx + 1] - anchorLat[segIdx]) * smoothFrac
                let frame = circuitFrame(d)
                let p = frame.point + frame.right * lat
                let ahead = circuitFrame(d + 3).point
                let behind = circuitFrame(d - 3).point
                let tangent = ahead - behind
                let a = samples[i]
                let longitude = (origin.longitude + p.x / lonScale + 540).truncatingRemainder(dividingBy: 360) - 180
                output![i] = PositionSample(
                    time: a.time,
                    latitude: origin.latitude + p.y / latScale,
                    longitude: longitude,
                    heading: (atan2(tangent.x, tangent.y) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360),
                    speedKPH: a.speedKPH,
                    racePosition: a.racePosition,
                    gapToLeader: a.gapToLeader,
                    throttle: a.throttle,
                    brake: a.brake,
                    drs: a.drs,
                    gear: a.gear,
                    rpm: a.rpm
                )
            }
        }

        var anchors = [Int]()
        for i in 1..<samples.count {
            let a = samples[i - 1], b = samples[i]
            guard (0.001...maximumDropout).contains(b.time - a.time),
                  (36...360).contains(a.speedKPH ?? 0),
                  (36...360).contains(b.speedKPH ?? 0) else {
                recover(anchors)
                anchors.removeAll(keepingCapacity: true)
                continue
            }
            if a.point == b.point {
                if anchors.isEmpty { anchors.append(i - 1) }
            } else if let prev = anchors.last {
                if b.time - samples[prev].time > 10 {
                    recover(anchors)
                    anchors.removeAll(keepingCapacity: true)
                    continue
                }
                anchors.append(i)
                let n = anchors.count
                if b.time - samples[anchors[0]].time > 100 ||
                    (n >= 5 && anchors[n - 1] - anchors[n - 5] == 4) {
                    recover(anchors)
                    anchors.removeAll(keepingCapacity: true)
                }
            }
        }
        recover(anchors)
        return output
    }

    init(samples: [PositionSample], regularSamples: Bool = false, circuit: [GeoPoint] = [], optimizedTrajectory: Bool = false) {
        let recovered = optimizedTrajectory ? nil : Self.recoverSparseFixes(samples, circuit: circuit)
        let workingSamples = recovered ?? samples
        let (points, latScale, lonScale) = optimizedTrajectory
            ? Self.rawPoints(workingSamples)
            : Self.playbackPoints(workingSamples)
        var distances = [0.0]
        distances.reserveCapacity(samples.count)
        var spanForSegment = Array(repeating: -1, count: samples.count)
        var spans: [ClosedRange<Int>] = []
        var start: Int?
        var previous = SIMD2<Double>.zero

        for index in 0..<max(0, samples.count - 1) {
            let a = workingSamples[index], b = workingSamples[index + 1]
            let delta = points[index + 1] - points[index]
            let distance = simd_length(delta)
            let elapsed = b.time - a.time
            distances.append(distances[index] + distance)

            // Keep genuine stops and unrecoverable outages as boundaries.
            // Bridge short/medium dropouts (up to 2.0 s) when speed corroborates displacement.
            let expected = ((a.speedKPH ?? 0) + (b.speedKPH ?? 0)) * elapsed / 7.2
            let supported = elapsed <= Self.maximumDropout && expected > 0 && (0.5...1.6).contains(distance / expected)
            let moving = elapsed > 0 && (elapsed <= 1 || supported) && distance > 0.001
                && !Self.isDiscontinuity(distance: distance, elapsed: elapsed)
                && a.speedKPH.map { $0 > 1 } != false && b.speedKPH.map { $0 > 1 } != false
            if moving {
                // Hard right-angle or reversal with no measured arc: split cleanly.
                if let first = start, simd_dot(previous, delta) < 0.45 * simd_length(previous) * distance {
                    spans.append(first...index)
                    start = nil
                }
                previous = delta
                if start == nil { start = index }
                spanForSegment[index] = spans.count
            } else if let first = start {
                spans.append(first...index)
                start = nil
            }
        }
        if let start { spans.append(start...(samples.count - 1)) }
        self.distances = distances
        self.spanForSegment = spanForSegment
        self.spans = spans
        guard !regularSamples else { return }

        trajectories.reserveCapacity(spans.count)
        for span in spans {
            trajectories.append(trajectory(
                in: span,
                samples: workingSamples,
                points: points,
                latScale: latScale,
                lonScale: lonScale,
                optimizedTrajectory: optimizedTrajectory
            ))
        }
    }

    /// Direct tangent-plane projection without mutating already-optimized collision-free samples.
    private static func rawPoints(_ samples: [PositionSample]) -> ([SIMD2<Double>], Double, Double) {
        guard let origin = samples.first else { return ([], 111_320, 111_320) }
        let (latScale, lonScale) = metersPerDegree(at: origin.latitude)
        let points = samples.map { sample in
            let lon = (sample.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
            return SIMD2(lon * lonScale, (sample.latitude - origin.latitude) * latScale)
        }
        return (points, latScale, lonScale)
    }

    /// Detects and repairs isolated backwards jumps, lateral spikes, and brief stale
    /// coordinate bursts while moving, preserving genuine reversals and stops.
    private static func playbackPoints(_ samples: [PositionSample]) -> ([SIMD2<Double>], Double, Double) {
        guard let origin = samples.first else { return ([], 111_320, 111_320) }
        let (latScale, lonScale) = metersPerDegree(at: origin.latitude)
        var points = samples.map { sample in
            let lon = (sample.longitude - origin.longitude + 540).truncatingRemainder(dividingBy: 360) - 180
            return SIMD2(lon * lonScale, (sample.latitude - origin.latitude) * latScale)
        }
        func moving(_ i: Int) -> Bool {
            let a = samples[i], b = samples[i + 1]
            return b.time - a.time <= 1 && min(a.speedKPH ?? 0, b.speedKPH ?? 0) > 10
                && simd_distance_squared(points[i], points[i + 1]) > 0.000001
        }
        guard points.count >= 4 else { return (points, latScale, lonScale) }

        // Pass 1: Repair short bursts of frozen coordinates or lateral/speed spikes
        // using curvature-aware circular arc interpolation between consistent brackets.
        if points.count >= 5 {
            var i = 1
            while i + 3 < points.count {
                defer { i += 1 }
                guard moving(i - 1), let kph = samples[i].speedKPH, kph > 36 else { continue }
                let speed = kph / 3.6
                let firstStep = simd_distance(points[i + 1], points[i])
                let dt = samples[i + 1].time - samples[i].time
                let incoming = points[i] - points[i - 1]
                let incLen = simd_length(incoming)
                // Also detect sharp sideways spikes where displacement deviates > 55 deg from incoming.
                let lateralSpike = dt > 0 && incLen > 0.5 && firstStep > 1.5
                    && simd_dot(incoming, points[i + 1] - points[i]) < 0.55 * incLen * firstStep
                guard dt > 0, firstStep < 0.12 * speed * dt || firstStep > 1.65 * speed * dt + 1 || lateralSpike else { continue }
                for end in (i + 2)..<min(i + 10, points.count - 1) {
                    let elapsed = samples[end].time - samples[i].time
                    guard elapsed <= maximumDropout, (samples[end - 1].speedKPH ?? 0) > 10 else { break }
                    guard elapsed > 0, moving(end), let exit = samples[end].speedKPH else { continue }
                    let chord = points[end] - points[i]
                    let outgoing = points[end + 1] - points[end]
                    let expected = 0.5 * (speed + exit / 3.6) * elapsed
                    let length = simd_length(chord)
                    guard (0.76...1.24).contains(length / expected), length <= 110 * elapsed,
                          simd_dot(incoming, chord) > 0.72 * incLen * length,
                          simd_dot(outgoing, chord) > 0.72 * simd_length(outgoing) * length else { continue }
                    for j in (i + 1)..<end {
                        let f = (samples[j].time - samples[i].time) / elapsed
                        points[j] = arc(points[i], points[end], incoming: incoming, outgoing: outgoing, fraction: f)
                    }
                    i = end - 1
                    break
                }
            }
        }

        // Pass 2: Repair single stale fixes and isolated backwards jumps bracketed by forward motion.
        for i in 1..<(points.count - 2) {
            let step = points[i + 1] - points[i]
            let before = points[i] - points[i - 1]
            let speed = (samples[i].speedKPH ?? 0) / 3.6
            let dt = samples[i + 1].time - samples[i].time
            let distance = simd_length(step)
            guard moving(i - 1), dt <= 1, speed > 3, (samples[i + 1].speedKPH ?? 0) > 10 else { continue }
            let direction = simd_normalize(before)
            if distance < min(1, 0.15 * speed * dt), moving(i + 1),
               simd_dot(points[i + 2] - points[i + 1], direction) > 0 {
                let f = (samples[i + 1].time - samples[i].time) / (samples[i + 2].time - samples[i].time)
                points[i + 1] = points[i] + f * (points[i + 2] - points[i])
                continue
            }
            guard simd_dot(step, direction) < -0.5 * distance else { continue }
            var best: (start: Int, end: Int)?
            var duration = 6.0
            var start = i - 1
            while i - start <= 32, samples[i + 2].time - samples[start].time <= duration {
                for end in (i + 2)..<min(i + 33, samples.count) {
                    let elapsed = samples[end].time - samples[start].time
                    guard elapsed <= duration, moving(end - 1) else { break }
                    let exit = points[end] - points[end - 1]
                    guard simd_dot(exit, direction) > 0.5 * simd_length(exit) else { continue }
                    let chord = points[end] - points[start]
                    let forward = simd_dot(chord, direction)
                    guard forward >= 0.3 * speed * elapsed, forward > 0.75 * simd_length(chord),
                          simd_length(chord) <= 110 * elapsed else { continue }
                    if end + 1 < points.count, moving(end),
                       simd_distance(points[end + 1], points[end]) > 180 * (samples[end + 1].time - samples[end].time) {
                        continue
                    }
                    duration = elapsed
                    best = (start, end)
                    break
                }
                guard start > 0, moving(start - 1),
                      simd_dot(points[start] - points[start - 1], direction) > 0 else { break }
                start -= 1
            }
            if let (first, last) = best {
                let chord = points[last] - points[first]
                for j in (first + 1)..<last {
                    points[j] = points[first] + chord * ((samples[j].time - samples[first].time) / duration)
                }
            }
        }
        return (points, latScale, lonScale)
    }

    struct Pose {
        let point: GeoPoint
        let heading: Double
        let distance: Double
        let yawRate: Float?
        var continuousRange: ClosedRange<Double>?
    }

    func pose(at time: Double, segment: Int, fraction: Double, samples: [PositionSample]) -> Pose {
        let index = spanForSegment[segment]
        if index >= 0, !trajectories.isEmpty, let curve = trajectories[index] {
            return curve.pose(at: time)
        }
        let a = samples[segment], b = samples[segment + 1]
        if index < 0, fraction < 1,
           Self.isDiscontinuity(distance: distances[segment + 1] - distances[segment], elapsed: b.time - a.time) {
            return Pose(point: a.point, heading: a.heading, distance: distances[segment], yawRate: nil)
        }
        let range = index >= 0 && trajectories.isEmpty ? spans[index] : nil
        let turn = (b.heading - a.heading + 540).truncatingRemainder(dividingBy: 360) - 180
        return Pose(
            point: a.point.interpolated(to: b.point, fraction: fraction),
            heading: (a.heading + turn * fraction + 360).truncatingRemainder(dividingBy: 360),
            distance: distance(segment: segment, fraction: fraction),
            yawRate: yawRate(segment: segment, fraction: fraction, samples: samples),
            continuousRange: range.map { samples[$0.lowerBound].time...samples[$0.upperBound].time }
        )
    }

    private func distance(segment: Int, fraction: Double) -> Double {
        distances[segment] + fraction * (distances[segment + 1] - distances[segment])
    }

    private func yawRate(segment: Int, fraction: Double, samples: [PositionSample]) -> Float? {
        guard spanForSegment[segment] >= 0 else { return nil }
        let span = spans[spanForSegment[segment]]
        func rate(_ i: Int) -> Double {
            let a = samples[max(i - 1, span.lowerBound)]
            let b = samples[min(i + 1, span.upperBound)]
            var angle = b.heading - a.heading
            if angle > 180 { angle -= 360 }
            if angle < -180 { angle += 360 }
            return min(1.9, max(-1.9, angle * .pi / 180 / (b.time - a.time)))
        }
        let a = rate(segment), b = rate(segment + 1)
        return Float(a + (b - a) * fraction)
    }

    // MARK: - 1D Constant-Acceleration Kalman + RTS Smoother for Arc-Length & Speed Fusion

    /// Fuses noisy longitudinal arc-length `sObs` with wheel speed `vObs` (when corroborated)
    /// using a zero-phase Rauch–Tung–Striebel smoother on state `[s, v, a]`.
    private static func rtsSmoothArcLength(
        times: [Double],
        sObs: [Double],
        vObs: [Double?]
    ) -> [Double] {
        let n = times.count
        guard n >= 3 else { return sObs }
        let totalS = sObs[n - 1] - sObs[0]
        guard totalS > 0.1 else { return sObs }

        // Gate speed fusion: only fuse wheel speed when it is globally consistent with
        // observed spatial displacement (protects synthetic/uncalibrated feeds).
        var validSpeedCount = 0
        var speedIntegral = 0.0
        for k in 0..<(n - 1) {
            if let v0 = vObs[k], let v1 = vObs[k + 1], v0.isFinite, v1.isFinite {
                validSpeedCount += 1
                speedIntegral += 0.5 * (v0 + v1) * (times[k + 1] - times[k])
            }
        }
        let useSpeed = validSpeedCount >= (n - 1) * 3 / 4
            && speedIntegral > 1.0
            && (0.82...1.18).contains(totalS / speedIntegral)

        let vInit: Double
        if useSpeed, let v0 = vObs[0] {
            vInit = v0
        } else {
            vInit = (sObs[1] - sObs[0]) / max(1e-3, times[1] - times[0])
        }

        // State x = (s, v, a) stored as SIMD3<Double>, covariance P as 3x3 simd_double3x3.
        var xPred = [SIMD3<Double>](repeating: .zero, count: n)
        var pPred = [simd_double3x3](repeating: simd_double3x3(0), count: n)
        var xFilt = [SIMD3<Double>](repeating: .zero, count: n)
        var pFilt = [simd_double3x3](repeating: simd_double3x3(0), count: n)
        var fMats = [simd_double3x3](repeating: simd_double3x3(0), count: n - 1)

        // Jerk spectral density q_j = 35^2 allows full 5g braking transitions without lag.
        // When wheel speed is unavailable, preserve measured arc-length timing directly
        // and let Stage 3 (minimum-jerk quintic B-spline) + Stage 4 (physics limits)
        // smooth position without distorting exact endpoint velocities.
        guard useSpeed else { return sObs }

        let qJ = 35.0 * 35.0
        var x = SIMD3<Double>(sObs[0], vInit, 0.0)
        var p = simd_double3x3(diagonal: SIMD3<Double>(0.25, 1.0, 25.0))
        xFilt[0] = x
        pFilt[0] = p

        for k in 1..<n {
            let dt = max(1e-3, times[k] - times[k - 1])
            let dt2 = dt * dt
            let dt3 = dt2 * dt
            let dt4 = dt3 * dt
            let dt5 = dt4 * dt
            // Note: simd_double3x3 initializes by COLUMNS.
            let f = simd_double3x3(
                SIMD3<Double>(1, 0, 0),
                SIMD3<Double>(dt, 1, 0),
                SIMD3<Double>(0.5 * dt2, dt, 1)
            )
            let q = simd_double3x3(
                SIMD3<Double>(qJ * dt5 / 20.0, qJ * dt4 / 8.0, qJ * dt3 / 6.0),
                SIMD3<Double>(qJ * dt4 / 8.0,  qJ * dt3 / 3.0, qJ * dt2 / 2.0),
                SIMD3<Double>(qJ * dt3 / 6.0,  qJ * dt2 / 2.0, qJ * dt)
            )
            fMats[k - 1] = f
            let xp = f * x
            let pp = f * p * f.transpose + q
            xPred[k] = xp
            pPred[k] = pp

            // Robust Huber position variance scaling on sudden timestamp/transponder jitter.
            let resS = sObs[k] - xp.x
            let sigS = (useSpeed ? 3.0 : 1.6) * max(1.0, abs(resS) / 5.0)
            let varS = sigS * sigS

            // Sequential scalar measurement update 1: s = x.x
            let sInnov = pp[0][0] + varS
            let kS = SIMD3<Double>(pp[0][0], pp[0][1], pp[0][2]) / sInnov
            var xUpd = xp + kS * resS
            let iMinusKHs = simd_double3x3(
                SIMD3<Double>(1 - kS.x, -kS.y, -kS.z),
                SIMD3<Double>(0, 1, 0),
                SIMD3<Double>(0, 0, 1)
            )
            var pUpd = iMinusKHs * pp

            // Sequential scalar measurement update 2: v = x.y (when corroborated)
            if useSpeed, let vm = vObs[k], vm.isFinite {
                let resV = vm - xUpd.y
                let sigV = 0.7 * max(1.0, abs(resV) / 4.0)
                let vInnov = pUpd[1][1] + sigV * sigV
                let kV = SIMD3<Double>(pUpd[1][0], pUpd[1][1], pUpd[1][2]) / vInnov
                xUpd += kV * resV
                let iMinusKHv = simd_double3x3(
                    SIMD3<Double>(1, 0, 0),
                    SIMD3<Double>(-kV.x, 1 - kV.y, -kV.z),
                    SIMD3<Double>(0, 0, 1)
                )
                pUpd = iMinusKHv * pUpd
            }

            // Symmetrize covariance for numerical stability.
            p = 0.5 * (pUpd + pUpd.transpose)
            x = xUpd
            xFilt[k] = x
            pFilt[k] = p
        }

        // RTS backward pass (zero-phase smoothing).
        var xSmooth = xFilt
        for k in stride(from: n - 2, through: 0, by: -1) {
            let pp = pPred[k + 1]
            let det = pp.determinant
            guard det.isFinite && abs(det) > 1e-18 else { continue }
            let g = pFilt[k] * fMats[k].transpose * pp.inverse
            xSmooth[k] = xFilt[k] + g * (xSmooth[k + 1] - xPred[k + 1])
        }

        // Enforce monotonicity and exact pinned span endpoints.
        var out = [Double](repeating: 0, count: n)
        out[0] = sObs[0]
        out[n - 1] = sObs[n - 1]
        for k in 1..<(n - 1) {
            out[k] = min(sObs[n - 1], max(out[k - 1], xSmooth[k].x))
        }
        return out
    }

    // MARK: - Banded Symmetric Positive-Definite Linear Solver (O(M * bw^2))

    /// Solves `A * X = B` for a symmetric positive-definite banded matrix with upper
    /// half-bandwidth `bw` stored in row-major upper form `upper[i * (bw + 1) + d] = A[i, i + d]`.
    private static func solveBandedSPD(
        n: Int,
        bw: Int,
        upper: inout [Double],
        rhsX: inout [Double],
        rhsY: inout [Double]
    ) -> Bool {
        let bandStride = bw + 1
        return upper.withUnsafeMutableBufferPointer { uBuf in
            rhsX.withUnsafeMutableBufferPointer { rxBuf in
                rhsY.withUnsafeMutableBufferPointer { ryBuf in
                    // In-place Cholesky factorization: A = U^T * U (stored in `upper`).
                    for i in 0..<n {
                        let rowBase = i * bandStride
                        let diag = uBuf[rowBase]
                        guard diag.isFinite && diag > 1e-15 else { return false }
                        let lii = sqrt(diag)
                        uBuf[rowBase] = lii
                        let maxD = min(bw, n - 1 - i)
                        if maxD > 0 {
                            let inv = 1.0 / lii
                            for d in 1...maxD {
                                uBuf[rowBase + d] *= inv
                            }
                            for d1 in 1...maxD {
                                let dstBase = (i + d1) * bandStride
                                let v1 = uBuf[rowBase + d1]
                                for d2 in d1...maxD {
                                    uBuf[dstBase + (d2 - d1)] -= v1 * uBuf[rowBase + d2]
                                }
                            }
                        }
                    }
                    // Forward substitution: U^T * Y = B
                    for i in 0..<n {
                        let rowBase = i * bandStride
                        let inv = 1.0 / uBuf[rowBase]
                        rxBuf[i] *= inv
                        ryBuf[i] *= inv
                        let xi = rxBuf[i], yi = ryBuf[i]
                        let maxD = min(bw, n - 1 - i)
                        if maxD > 0 {
                            for d in 1...maxD {
                                let u = uBuf[rowBase + d]
                                rxBuf[i + d] -= u * xi
                                ryBuf[i + d] -= u * yi
                            }
                        }
                    }
                    // Backward substitution: U * X = Y
                    for i in stride(from: n - 1, through: 0, by: -1) {
                        let rowBase = i * bandStride
                        var sx = rxBuf[i]
                        var sy = ryBuf[i]
                        let maxD = min(bw, n - 1 - i)
                        if maxD > 0 {
                            for d in 1...maxD {
                                let u = uBuf[rowBase + d]
                                sx -= u * rxBuf[i + d]
                                sy -= u * ryBuf[i + d]
                            }
                        }
                        let inv = 1.0 / uBuf[rowBase]
                        rxBuf[i] = sx * inv
                        ryBuf[i] = sy * inv
                    }
                    return true
                }
            }
        }
    }

    /// Evaluates the uniform quintic B-spline basis (degree 5, C⁴) for local `t` in `[0, 1]`.
    @inline(__always)
    private static func quinticBasis(_ t: Double) -> (Double, Double, Double, Double, Double, Double) {
        let s = 1.0 - t
        let t2 = t * t, t3 = t2 * t, t4 = t3 * t, t5 = t4 * t
        let s2 = s * s, s3 = s2 * s, s4 = s3 * s, s5 = s4 * s
        let b0 = s5 / 120.0
        let b1 = (-5 * s5 + 5 * s4 + 10 * s3 + 10 * s2 + 5 * s + 1) / 120.0
        let b2 = (10 * s5 - 20 * s4 - 20 * s3 + 20 * s2 + 50 * s + 26) / 120.0
        let b3 = (10 * t5 - 20 * t4 - 20 * t3 + 20 * t2 + 50 * t + 26) / 120.0
        let b4 = (-5 * t5 + 5 * t4 + 10 * t3 + 10 * t2 + 5 * t + 1) / 120.0
        let b5 = t5 / 120.0
        return (b0, b1, b2, b3, b4, b5)
    }

    /// Evaluates the first derivative of the uniform quintic B-spline basis wrt `t`.
    @inline(__always)
    private static func quinticDerivBasis(_ t: Double) -> (Double, Double, Double, Double, Double, Double) {
        let s = 1.0 - t
        let t2 = t * t, t3 = t2 * t, t4 = t3 * t
        let s2 = s * s, s3 = s2 * s, s4 = s3 * s
        let d0 = -s4 / 24.0
        let d1 = (5 * s4 - 4 * s3 - 6 * s2 - 4 * s - 1) / 24.0
        let d2 = (-10 * s4 + 16 * s3 + 12 * s2 - 8 * s - 10) / 24.0
        let d3 = (10 * t4 - 16 * t3 - 12 * t2 + 8 * t + 10) / 24.0
        let d4 = (-5 * t4 + 4 * t3 + 6 * t2 + 4 * t + 1) / 24.0
        let d5 = t4 / 24.0
        return (d0, d1, d2, d3, d4, d5)
    }

    private func trajectory(
        in span: ClosedRange<Int>,
        samples: [PositionSample],
        points: [SIMD2<Double>],
        latScale: Double,
        lonScale: Double,
        optimizedTrajectory: Bool = false
    ) -> Trajectory? {
        let firstIdx = span.lowerBound, lastIdx = span.upperBound
        let first = samples[firstIdx], last = samples[lastIdx]
        let duration = last.time - first.time
        guard span.count >= 4, duration >= 0.6 else { return nil }

        let count = span.count
        var times = [Double]()
        var relXY = [SIMD2<Double>]()
        times.reserveCapacity(count)
        relXY.reserveCapacity(count)

        let p0 = points[firstIdx]
        let d0 = distances[firstIdx]

        // Stage 1 & 2: Skip RTS arc-length resampling on already-optimized collision-free
        // trajectories so per-driver speed drift can never re-introduce car-to-car overlaps.
        let obsXY: [SIMD2<Double>]
        if optimizedTrajectory {
            for k in firstIdx...lastIdx {
                times.append(samples[k].time - first.time)
                relXY.append(points[k] - p0)
            }
            obsXY = relXY
        } else {
            var sRaw = [Double]()
            var vObs = [Double?]()
            sRaw.reserveCapacity(count)
            vObs.reserveCapacity(count)
            for k in firstIdx...lastIdx {
                times.append(samples[k].time - first.time)
                sRaw.append(distances[k] - d0)
                vObs.append(samples[k].speedKPH.map { $0 / 3.6 })
                relXY.append(points[k] - p0)
            }
            let sSmooth = Self.rtsSmoothArcLength(times: times, sObs: sRaw, vObs: vObs)
            var resampled = [SIMD2<Double>]()
            resampled.reserveCapacity(count)
            var seg = 0
            for k in 0..<count {
                let sk = sSmooth[k]
                while seg + 1 < count - 1 && sRaw[seg + 1] < sk { seg += 1 }
                while seg > 0 && sRaw[seg] > sk { seg -= 1 }
                let segLen = sRaw[seg + 1] - sRaw[seg]
                let f = segLen > 1e-6 ? min(1, max(0, (sk - sRaw[seg]) / segLen)) : 0
                let incoming = relXY[seg] - relXY[max(0, seg - 1)]
                let outgoing = relXY[min(count - 1, seg + 2)] - relXY[seg + 1]
                let pt = Self.arc(relXY[seg], relXY[seg + 1], incoming: incoming, outgoing: outgoing, fraction: f)
                resampled.append(pt)
            }
            obsXY = resampled
        }
        var obsCurv = [Double]()
        obsCurv.reserveCapacity(count)
        // Estimate local curvature at each observation for adaptive corner apex fidelity.
        for k in 0..<count {
            let a = obsXY[max(0, k - 1)], b = obsXY[k], c = obsXY[min(count - 1, k + 1)]
            let v1 = b - a, v2 = c - b
            let l1 = simd_length(v1), l2 = simd_length(v2)
            if l1 > 0.2 && l2 > 0.2 {
                let dAng = abs(atan2(v1.x * v2.y - v1.y * v2.x, simd_dot(v1, v2)))
                obsCurv.append(dAng / max(0.5, 0.5 * (l1 + l2)))
            } else {
                obsCurv.append(0)
            }
        }

        // Stage 3: Global O(M) banded minimum-jerk/minimum-snap quintic B-spline optimization.
        let steps = max(4, Int(ceil(duration / Self.controlInterval)))
        let m = steps + 1
        let h = duration / Double(steps)
        let bw = 5
        let rowStride = bw + 1
        var upper = [Double](repeating: 0, count: m * rowStride)
        var rhsX = [Double](repeating: 0, count: m)
        var rhsY = [Double](repeating: 0, count: m)

        let maxU = Double(steps) - 1e-9

        upper.withUnsafeMutableBufferPointer { uBuf in
            rhsX.withUnsafeMutableBufferPointer { rxBuf in
                rhsY.withUnsafeMutableBufferPointer { ryBuf in
                    @inline(__always)
                    func addEntry(_ r: Int, _ c: Int, _ val: Double) {
                        let lo = min(r, c), hi = max(r, c)
                        let d = hi - lo
                        if d <= bw {
                            uBuf[lo * rowStride + d] += val
                        }
                    }

                    // Accumulate observation fidelity terms with curvature-adaptive weights.
                    for k in 0..<count {
                        let u = min(maxU, max(0.0, times[k] / h))
                        let idx = min(steps - 1, Int(u))
                        let t = u - Double(idx)
                        let (b0, b1, b2, b3, b4, b5) = Self.quinticBasis(t)

                        // Pin start & end strongly; boost corner fidelity with curvature so apexes stay < 0.3 m.
                        // Already-optimized trajectories need tight fidelity so the spline follows the exact
                        // zero-collision path without corner-cutting into kerbs or neighboring cars.
                        let wk: Double
                        if k == 0 || k == count - 1 {
                            wk = 1e4
                        } else if optimizedTrajectory {
                            wk = 60.0 + min(220.0, obsCurv[k] * 1000.0)
                        } else {
                            wk = 1.0 + min(4.0, obsCurv[k] * 55.0)
                        }
                        let ox = obsXY[k].x, oy = obsXY[k].y

                        // Zero-allocation fast path for interior knots (~99.9% of samples):
                        // all 6 basis controls [idx-2 ... idx+3] are distinct and strictly in bounds.
                        if idx >= 2 && idx + 3 < m {
                            let i0 = idx - 2
                            let wb0 = wk * b0, wb1 = wk * b1, wb2 = wk * b2
                            let wb3 = wk * b3, wb4 = wk * b4, wb5 = wk * b5

                            rxBuf[i0] += wb0 * ox;     ryBuf[i0] += wb0 * oy
                            rxBuf[i0 + 1] += wb1 * ox; ryBuf[i0 + 1] += wb1 * oy
                            rxBuf[i0 + 2] += wb2 * ox; ryBuf[i0 + 2] += wb2 * oy
                            rxBuf[i0 + 3] += wb3 * ox; ryBuf[i0 + 3] += wb3 * oy
                            rxBuf[i0 + 4] += wb4 * ox; ryBuf[i0 + 4] += wb4 * oy
                            rxBuf[i0 + 5] += wb5 * ox; ryBuf[i0 + 5] += wb5 * oy

                            let r0 = i0 * 6
                            uBuf[r0] += wb0 * b0;     uBuf[r0 + 1] += wb0 * b1; uBuf[r0 + 2] += wb0 * b2
                            uBuf[r0 + 3] += wb0 * b3; uBuf[r0 + 4] += wb0 * b4; uBuf[r0 + 5] += wb0 * b5

                            let r1 = r0 + 6
                            uBuf[r1] += wb1 * b1;     uBuf[r1 + 1] += wb1 * b2; uBuf[r1 + 2] += wb1 * b3
                            uBuf[r1 + 3] += wb1 * b4; uBuf[r1 + 4] += wb1 * b5

                            let r2 = r0 + 12
                            uBuf[r2] += wb2 * b2;     uBuf[r2 + 1] += wb2 * b3; uBuf[r2 + 2] += wb2 * b4
                            uBuf[r2 + 3] += wb2 * b5

                            let r3 = r0 + 18
                            uBuf[r3] += wb3 * b3;     uBuf[r3 + 1] += wb3 * b4; uBuf[r3 + 2] += wb3 * b5

                            let r4 = r0 + 24
                            uBuf[r4] += wb4 * b4;     uBuf[r4 + 1] += wb4 * b5

                            uBuf[r0 + 30] += wb5 * b5
                        } else {
                            let weights = [b0, b1, b2, b3, b4, b5]
                            // Map point-reflected boundary controls: P[-r] = 2*C[0] - C[r], P[n+r] = 2*C[n] - C[n-r].
                            var cIdx = [Int]()
                            var cVal = [Double]()
                            cIdx.reserveCapacity(6)
                            cVal.reserveCapacity(6)
                            func accum(_ j: Int, _ v: Double) {
                                if let pos = cIdx.firstIndex(of: j) {
                                    cVal[pos] += v
                                } else {
                                    cIdx.append(j)
                                    cVal.append(v)
                                }
                            }
                            for off in 0..<6 {
                                let rawJ = idx + off - 2
                                let w = weights[off]
                                if w == 0 { continue }
                                if rawJ < 0 {
                                    let mirror = min(m - 1, -rawJ)
                                    accum(0, 2.0 * w)
                                    accum(mirror, -w)
                                } else if rawJ >= m {
                                    let mirror = max(0, 2 * (m - 1) - rawJ)
                                    accum(m - 1, 2.0 * w)
                                    accum(mirror, -w)
                                } else {
                                    accum(rawJ, w)
                                }
                            }
                            for a in 0..<cIdx.count {
                                let ia = cIdx[a], va = cVal[a]
                                rxBuf[ia] += wk * va * ox
                                ryBuf[ia] += wk * va * oy
                                for b in a..<cIdx.count {
                                    addEntry(ia, cIdx[b], wk * va * cVal[b])
                                }
                            }
                        }
                    }

                    // Boundary velocity fidelity: with point-reflected endpoints,
                    // B'(0) = (-11*C[0] + 10*C[1] + C[2]) / (12*h), and symmetrically at T.
                    // Anchoring departure & arrival slopes eliminates Gibbs ringing at span boundaries
                    // while preserving exact constant-velocity motion on entry and exit.
                    if m >= 3 {
                        let dtStart = times[1] - times[0]
                        if dtStart > 1e-4 {
                            let vStart = (obsXY[1] - obsXY[0]) / dtStart
                            if simd_length(vStart) <= 110.0 {
                                let wv = 200.0 * h * h
                                let coeff: [(Int, Double)] = [(0, -11.0 / (12.0 * h)), (1, 10.0 / (12.0 * h)), (2, 1.0 / (12.0 * h))]
                                for a in 0..<3 {
                                    let (ia, va) = coeff[a]
                                    rxBuf[ia] += wv * va * vStart.x
                                    ryBuf[ia] += wv * va * vStart.y
                                    for b in a..<3 {
                                        let (ib, vb) = coeff[b]
                                        addEntry(ia, ib, wv * va * vb)
                                    }
                                }
                            }
                        }
                        let dtEnd = times[count - 1] - times[count - 2]
                        if dtEnd > 1e-4 {
                            let vEnd = (obsXY[count - 1] - obsXY[count - 2]) / dtEnd
                            if simd_length(vEnd) <= 110.0 {
                                let wv = 200.0 * h * h
                                let coeff: [(Int, Double)] = [(m - 3, -1.0 / (12.0 * h)), (m - 2, -10.0 / (12.0 * h)), (m - 1, 11.0 / (12.0 * h))]
                                for a in 0..<3 {
                                    let (ia, va) = coeff[a]
                                    rxBuf[ia] += wv * va * vEnd.x
                                    ryBuf[ia] += wv * va * vEnd.y
                                    for b in a..<3 {
                                        let (ib, vb) = coeff[b]
                                        addEntry(ia, ib, wv * va * vb)
                                    }
                                }
                            }
                        }
                    }

                    // Minimum-jerk (3rd difference) regularization: preserves quadratic/constant-accel exactly!
                    let lamJerk = optimizedTrajectory ? 0.000008 : 0.0025
                    let scale3 = lamJerk / pow(h, 5)
                    if m >= 4 {
                        let c00 = scale3 * (-1.0) * (-1.0)
                        let c01 = scale3 * (-1.0) * 3.0
                        let c02 = scale3 * (-1.0) * (-3.0)
                        let c03 = scale3 * (-1.0) * 1.0
                        let c11 = scale3 * 3.0 * 3.0
                        let c12 = scale3 * 3.0 * (-3.0)
                        let c13 = scale3 * 3.0 * 1.0
                        let c22 = scale3 * (-3.0) * (-3.0)
                        let c23 = scale3 * (-3.0) * 1.0
                        let c33 = scale3 * 1.0 * 1.0
                        for i in 0...(m - 4) {
                            let r0 = i * 6
                            uBuf[r0] += c00;     uBuf[r0 + 1] += c01; uBuf[r0 + 2] += c02; uBuf[r0 + 3] += c03
                            uBuf[r0 + 6] += c11; uBuf[r0 + 7] += c12; uBuf[r0 + 8] += c13
                            uBuf[r0 + 12] += c22; uBuf[r0 + 13] += c23
                            uBuf[r0 + 18] += c33
                        }
                    }

                    // Light minimum-snap (4th difference) damping suppresses knot-frequency oscillation.
                    let lamSnap = optimizedTrajectory ? 0.00000025 : 0.00006
                    let scale4 = lamSnap / pow(h, 7)
                    if m >= 5 {
                        let s00 = scale4 * 1.0 * 1.0
                        let s01 = scale4 * 1.0 * (-4.0)
                        let s02 = scale4 * 1.0 * 6.0
                        let s03 = scale4 * 1.0 * (-4.0)
                        let s04 = scale4 * 1.0 * 1.0
                        let s11 = scale4 * (-4.0) * (-4.0)
                        let s12 = scale4 * (-4.0) * 6.0
                        let s13 = scale4 * (-4.0) * (-4.0)
                        let s14 = scale4 * (-4.0) * 1.0
                        let s22 = scale4 * 6.0 * 6.0
                        let s23 = scale4 * 6.0 * (-4.0)
                        let s24 = scale4 * 6.0 * 1.0
                        let s33 = scale4 * (-4.0) * (-4.0)
                        let s34 = scale4 * (-4.0) * 1.0
                        let s44 = scale4 * 1.0 * 1.0
                        for i in 0...(m - 5) {
                            let r0 = i * 6
                            uBuf[r0] += s00;      uBuf[r0 + 1] += s01; uBuf[r0 + 2] += s02; uBuf[r0 + 3] += s03; uBuf[r0 + 4] += s04
                            uBuf[r0 + 6] += s11;  uBuf[r0 + 7] += s12; uBuf[r0 + 8] += s13; uBuf[r0 + 9] += s14
                            uBuf[r0 + 12] += s22; uBuf[r0 + 13] += s23; uBuf[r0 + 14] += s24
                            uBuf[r0 + 18] += s33; uBuf[r0 + 19] += s34
                            uBuf[r0 + 24] += s44
                        }
                    }

                    // Tiny Tikhonov floor for guaranteed positive-definiteness on degenerate spans.
                    for i in 0..<m {
                        uBuf[i * 6] += 1e-8
                    }
                }
            }
        }

        let solved = Self.solveBandedSPD(n: m, bw: bw, upper: &upper, rhsX: &rhsX, rhsY: &rhsY)
        var controls = [SIMD4<Double>](repeating: .zero, count: m)
        if solved {
            // Pin endpoints identically so arrival/departure matches the recording to machine precision.
            rhsX[0] = obsXY[0].x
            rhsY[0] = obsXY[0].y
            rhsX[m - 1] = obsXY[count - 1].x
            rhsY[m - 1] = obsXY[count - 1].y
            for i in 0..<m {
                controls[i] = SIMD4(rhsX[i], rhsY[i], 0, 0)
            }
        } else {
            // Fallback: direct arc-length sampling.
            var j = 0
            for i in 0..<m {
                let ti = i == steps ? duration : Double(i) * h
                while j + 1 < count - 1 && times[j + 1] < ti { j += 1 }
                let spanDT = max(1e-6, times[j + 1] - times[j])
                let f = min(1, max(0, (ti - times[j]) / spanDT))
                let p = obsXY[j] + (obsXY[j + 1] - obsXY[j]) * f
                controls[i] = SIMD4(p.x, p.y, 0, 0)
            }
        }

        // Stage 4: Enforce F1 grip-ellipse physics limits, integrate odometer, and fit smooth yaw.
        // Already-optimized collision-free trajectories preserve their spatial path so per-car
        // corner flattening cannot re-introduce overlaps or push cars over kerbs.
        Trajectory.constrain(&controls, dt: h, startOdometer: d0, endOdometer: distances[lastIdx], preservePath: optimizedTrajectory)
        return Trajectory(
            origin: first.point,
            start: first.time,
            dt: h,
            latScale: latScale,
            lonScale: lonScale,
            controls: controls
        )
    }

    /// Uniform quintic B-spline (degree 5, C⁴ continuous) with point-reflected endpoints.
    /// Position, velocity, acceleration, and jerk are all smooth across every knot boundary,
    /// while arrival and departure positions match the underlying recording identically.
    private struct Trajectory {
        let origin: GeoPoint
        let start, dt, latScale, lonScale: Double
        // East (m), north (m), unwrapped odometer (m), and unwrapped heading (radians).
        let controls: [SIMD4<Double>]

        static func constrain(_ p: inout [SIMD4<Double>], dt: Double, startOdometer: Double, endOdometer: Double, preservePath: Bool = false) {
            let n = p.count - 1
            guard n >= 2 else { return }

            // Conservative visual/physical limits in SI units.
            // Braking (50 m/s²) and propulsion (18 m/s²) share a combined grip ellipse with lateral G (55 m/s²).
            if !preservePath {
                let maxStep = 110.0 * dt
                let step2 = dt * dt
                for pass in 0..<256 {
                    var changed = false
                    for k in 1..<n {
                        let i = pass.isMultiple(of: 2) ? k : n - k
                        let previous = p[i - 1].lowHalf, next = p[i + 1].lowHalf
                        let chord = next - previous
                        let length = simd_length(chord)
                        let tangent = chord / max(1e-6, length)
                        let acceleration = (previous + next - 2 * p[i].lowHalf) / step2
                        let longitudinal = simd_dot(tangent, acceleration)
                        let lateral = acceleration - longitudinal * tangent
                        let drive = longitudinal < 0 ? 50.0 : 18.0
                        let usage = longitudinal * longitudinal / (drive * drive)
                            + simd_length_squared(lateral) / (55.0 * 55.0)
                        if usage > 1.0001 {
                            p[i].lowHalf += (0.5 * step2 * (1 - 1 / sqrt(usage))) * acceleration
                            changed = true
                        }
                        let anchor = pass.isMultiple(of: 2) ? previous : next
                        let step = p[i].lowHalf - anchor
                        if simd_length_squared(step) > maxStep * maxStep {
                            p[i].lowHalf = anchor + step * (maxStep / simd_length(step))
                            changed = true
                        }
                    }
                    if !changed { break }
                }
            }

            // Integrate cumulative odometer along the constrained smooth curve, normalized
            // gently to stay strictly bounded by [startOdometer, endOdometer] for archive invariants.
            var cum = [Double](repeating: 0, count: n + 1)
            for i in 1...n {
                cum[i] = cum[i - 1] + simd_distance(p[i - 1].lowHalf, p[i].lowHalf)
            }
            let maxDelta = max(0.0, endOdometer - startOdometer)
            let odoScale = cum[n] > maxDelta && cum[n] > 1e-6 ? maxDelta / cum[n] : 1.0
            for i in 0...n {
                p[i].z = startOdometer + cum[i] * odoScale
            }

            // Compute unwrapped tangent heading from the exact quintic B-spline velocity at each knot:
            // h * B'(t_i) = (-C[i-2] - 10*C[i-1] + 10*C[i+1] + C[i+2]) / 24 (immune to control-polygon ringing).
            // Forward-scan past leading stationary knots so grid launches never start facing due North (`0 rad`).
            @inline(__always)
            func reflectedXY(_ j: Int) -> SIMD2<Double> {
                if j < 0 {
                    let mirror = min(n, -j)
                    return 2 * p[0].lowHalf - p[mirror].lowHalf
                }
                if j > n {
                    let mirror = max(0, 2 * n - j)
                    return 2 * p[n].lowHalf - p[mirror].lowHalf
                }
                return p[j].lowHalf
            }
            @inline(__always)
            func splineVelocity(_ i: Int) -> SIMD2<Double> {
                (-reflectedXY(i - 2) - 10 * reflectedXY(i - 1) + 10 * reflectedXY(i + 1) + reflectedXY(i + 2)) / 24.0
            }

            var firstAngle = 0.0
            var firstMoving = 0
            for i in 0...n {
                let vel = splineVelocity(i)
                if simd_length_squared(vel) > 1e-6 {
                    firstAngle = atan2(vel.x, vel.y)
                    firstMoving = i
                    break
                }
            }
            var rawAngles = [Double](repeating: firstAngle, count: n + 1)
            for i in 0...n {
                if i < firstMoving {
                    p[i].w = firstAngle
                    rawAngles[i] = firstAngle
                    continue
                }
                let vel = splineVelocity(i)
                let angle = simd_length_squared(vel) > 1e-6 ? atan2(vel.x, vel.y) : (i > 0 ? rawAngles[i - 1] : firstAngle)
                if i == firstMoving {
                    p[i].w = angle
                    rawAngles[i] = angle
                    continue
                }
                let old = rawAngles[i - 1]
                var delta = angle - old
                if delta > .pi || delta <= -.pi {
                    let twoPi = 2.0 * Double.pi
                    delta = delta.addingProduct(-floor((delta + .pi) * (1.0 / twoPi)), twoPi)
                    if delta > .pi { delta -= twoPi }
                    else if delta <= -.pi { delta += twoPi }
                }
                let unwrapped = old + delta
                rawAngles[i] = unwrapped
                p[i].w = unwrapped
            }

            // Zero-phase symmetric smoothing of unwrapped heading suppresses residual yaw jitter.
            let smoothPasses = preservePath ? 1 : 2
            for _ in 0..<smoothPasses {
                var left = p[0].w
                for i in 1..<n {
                    let current = p[i].w
                    p[i].w = (left + 2 * current + p[i + 1].w) * 0.25
                    left = current
                }
            }

            // Clamp yaw rate to physically plausible F1 steering/grip limits, while anchoring heading
            // within a tight slip envelope around the actual velocity tangent so high-speed corners
            // and tight hairpins can never accumulate persistent heading lag onto the next straight.
            if !preservePath {
                for i in 1...n {
                    let old = p[i - 1].w
                    let delta = p[i].w - old
                    let speed = simd_distance(p[i - 1].lowHalf, p[i].lowHalf) / dt
                    let limit = min(2.4, 62.0 / max(1.0, speed)) * dt
                    var clamped = old + min(limit, max(-limit, delta))
                    let slip = clamped - rawAngles[i]
                    if abs(slip) > 0.24 {
                        clamped = rawAngles[i] + copysign(0.24, slip)
                    }
                    p[i].w = clamped
                }
            } else {
                for i in 0...n {
                    let slip = p[i].w - rawAngles[i]
                    if abs(slip) > 0.12 {
                        p[i].w = rawAngles[i] + copysign(0.12, slip)
                    }
                }
            }
        }

        private func control(_ j: Int) -> SIMD4<Double> {
            let n = controls.count - 1
            if j < 0 {
                let mirror = min(n, -j)
                return 2 * controls[0] - controls[mirror]
            }
            if j > n {
                let mirror = max(0, 2 * n - j)
                return 2 * controls[n] - controls[mirror]
            }
            return controls[j]
        }

        func pose(at time: Double) -> Pose {
            let n = controls.count - 1
            let u = min(Double(n), max(0, (time - start) / dt))
            let i = min(Int(u), n - 1)
            let t = u - Double(i)

            let c0, c1, c2, c3, c4, c5: SIMD4<Double>
            if i >= 2 && i + 3 <= n {
                c0 = controls[i - 2]
                c1 = controls[i - 1]
                c2 = controls[i]
                c3 = controls[i + 1]
                c4 = controls[i + 2]
                c5 = controls[i + 3]
            } else {
                c0 = control(i - 2)
                c1 = control(i - 1)
                c2 = control(i)
                c3 = control(i + 1)
                c4 = control(i + 2)
                c5 = control(i + 3)
            }

            let (b0, b1, b2, b3, b4, b5) = ReplayMotion.quinticBasis(t)
            let v = b0 * c0 + b1 * c1 + b2 * c2 + b3 * c3 + b4 * c4 + b5 * c5

            let (d0, d1, d2, d3, d4, d5) = ReplayMotion.quinticDerivBasis(t)
            let yaw = (d0 * c0.w + d1 * c1.w + d2 * c2.w + d3 * c3.w + d4 * c4.w + d5 * c5.w) / dt

            let rawLon = origin.longitude + v.x / lonScale
            var lon = rawLon
            if lon < -180.0 || lon >= 180.0 {
                lon = lon.addingProduct(-floor((lon + 180.0) * (1.0 / 360.0)), 360.0)
                if lon >= 180.0 { lon -= 360.0 }
                else if lon < -180.0 { lon += 360.0 }
            }
            let point = GeoPoint(latitude: origin.latitude + v.y / latScale, longitude: lon)
            let rawDeg = v.w * (180.0 / .pi)
            var heading = rawDeg.addingProduct(-floor(rawDeg * (1.0 / 360.0)), 360.0)
            if heading < 0.0 { heading += 360.0 }
            if heading >= 360.0 { heading -= 360.0 }
            return Pose(
                point: point,
                heading: heading,
                distance: max(0, v.z),
                yawRate: Float(yaw),
                continuousRange: start...(start + Double(n) * dt)
            )
        }
    }
}

extension ReplayMotion {
    /// Binary property-list payload for one driver. Apple targets use
    /// little-endian IEEE doubles. Store the four scalars per control, never
    /// Swift object layouts, source telemetry or display-rate frames.
    struct Archive: Codable {
        struct Run: Codable {
            let first, last: Int
            let controls: Data
        }
        let distances: Data
        let runs: [Run]
    }

    var archive: Archive {
        let runs = zip(spans, trajectories).map { span, curve in
            Archive.Run(first: span.lowerBound, last: span.upperBound,
                        controls: curve?.controls.withUnsafeBytes { Data($0) } ?? Data())
        }
        return Archive(distances: distances.withUnsafeBytes { Data($0) }, runs: runs)
    }

    /// Reconstruct the lookup table from verified samples. Never use an
    /// index, length or time base supplied by the bundle without checking it.
    init?(archive: Archive, samples: [PositionSample]) {
        guard samples.count >= 2, archive.distances.count == samples.count * 8,
              archive.runs.count < samples.count else { return nil }
        var distances = [Double](repeating: 0, count: samples.count)
        _ = distances.withUnsafeMutableBytes { archive.distances.copyBytes(to: $0) }
        guard distances[0] == 0 else { return nil }
        for i in 1..<distances.count {
            guard distances[i].isFinite, distances[i] >= distances[i - 1] else { return nil }
        }
        var spans: [ClosedRange<Int>] = []
        var indices = [Int](repeating: -1, count: samples.count)
        var curves: [Trajectory?] = []
        let (latScale, lonScale) = Self.metersPerDegree(at: samples[0].latitude)
        for run in archive.runs {
            guard run.first >= (spans.last?.upperBound ?? 0),
                  run.last > run.first, run.last < samples.count else { return nil }
            let span = run.first...run.last
            for i in run.first..<run.last { indices[i] = spans.count }
            spans.append(span)
            let first = samples[run.first]
            let duration = samples[run.last].time - first.time
            if span.count < 4 || duration < 0.6 {
                guard run.controls.isEmpty else { return nil }
                curves.append(nil)
                continue
            }
            guard duration <= Double(span.count - 1) * Self.maximumDropout else { return nil }
            let steps = max(4, Int(ceil(duration / Self.controlInterval)))
            guard run.controls.count == (steps + 1) * 32 else { return nil }
            var controls = [SIMD4<Double>](repeating: .zero, count: steps + 1)
            _ = controls.withUnsafeMutableBytes { run.controls.copyBytes(to: $0) }
            for p in controls {
                guard abs(p.x) < 40_100_000, abs(p.y) < 20_100_000,
                      p.z >= 0, p.z <= distances[run.last] + 0.001, abs(p.w) < 10_000_000 else { return nil }
            }
            curves.append(Trajectory(
                origin: first.point,
                start: first.time,
                dt: duration / Double(steps),
                latScale: latScale,
                lonScale: lonScale,
                controls: controls
            ))
        }
        self.distances = distances
        self.spans = spans
        self.spanForSegment = indices
        self.trajectories = curves
    }
}
