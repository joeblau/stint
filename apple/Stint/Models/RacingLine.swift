import Foundation
import simd

/// A geometric guide for replay presentation. Positive offsets go to the right of the
/// baked road. Lap progress, timing, the recording and its motion archive stay untouched.
struct RacingLine {
    static let protectedGap: Double = 10
    static let clearGap: Double = 22
    private let road: MiamiRoad
    private let simulated: Bool
    private let knots: [Float]
    private let stationsPerKnot: Float
    private let useDirectStations: Bool

    init(road: MiamiRoad, simulated: Bool) {
        self.road = road
        self.simulated = simulated
        let n = road.stations.count
        if road.canonicalLine.count == n, n >= 3 {
            // Consume the canonical offline minimum-time / QP racing line directly so
            // playback and the painted Unreal rubber groove share the exact same curve.
            useDirectStations = true
            stationsPerKnot = 1
            knots = (0..<n).map { i in
                let maxSafe = max(0, road.stations[i].halfWidth - 1.30)
                return max(-maxSafe, min(maxSafe, road.canonicalLine[i].offset))
            }
            return
        }
        useDirectStations = false
        // Fallback when no canonical <Stem>Line.bin is bundled: solve minimum-curvature box-QP
        // on a coarser periodic spline without artificial 4.5 m / 0.18/|k| caps.
        let count = max(3, n / 3)
        let stride = Double(n) / Double(count)
        stationsPerKnot = Float(stride)
        let spacing = Double(road.lapLengthMeters) / Double(count)
        var bends = [Double]()
        var limits = [Double]()
        let radius = Int(ceil(2 * stride)) + 1
        for i in 0..<count {
            let j = Int((Double(i) * stride).rounded()) % n
            var width = Float.infinity
            for k in -radius...radius {
                width = min(width, road.stations[((j + k) % n + n) % n].halfWidth)
            }
            bends.append(Double(road.bend[j]))
            limits.append(max(0, Double(width) - 1.30))
        }
        knots = Self.solve(curvature: bends, limits: limits, spacing: spacing).map(Float.init)
    }

    /// Exact cyclic active-set minimum-curvature box-QP over symmetric bounds `[-limits[i], +limits[i]]`.
    static func solve(curvature: [Double], limits: [Double], spacing h: Double) -> [Double] {
        let minLimits = limits.map { -$0 }
        return solve(curvature: curvature, minLimits: minLimits, maxLimits: limits, spacing: h)
    }

    /// Exact cyclic active-set minimum-curvature box-QP over asymmetric bounds `[minLimits[i], maxLimits[i]]`.
    /// Minimizes 0.5 * ||M d + c||^2 + 0.5 * w1 * ||D1 d||^2 + 0.5 * w0 * ||d||^2 + l^T d
    /// where M d + c approximates displaced curvature (k + d'' + 0.5 k^2 d) * h^2.
    static func solve(
        curvature: [Double],
        minLimits: [Double],
        maxLimits: [Double],
        spacing h: Double
    ) -> [Double] {
        let n = curvature.count
        let zero = [Double](repeating: 0, count: n)
        guard n >= 3, minLimits.count == n, maxLimits.count == n, h > 0, h.isFinite,
            curvature.allSatisfy(\.isFinite),
            minLimits.allSatisfy(\.isFinite),
            maxLimits.allSatisfy(\.isFinite)
        else { return zero }
        let lo = (0..<n).map { min(minLimits[$0], maxLimits[$0]) }
        let hi = (0..<n).map { max(minLimits[$0], maxLimits[$0]) }
        let bend = curvature.map { max(-0.65, min(0.65, $0 * h)) }
        let diag = bend.map { 0.5 * $0 * $0 - 2.0 }
        let c = bend.map { h * $0 }
        let wSmooth = 0.08
        let wCenter = 0.0005
        let wLen = -0.025

        // Apply H * x = M^T (M x) + wSmooth * D1^T D1 x + wCenter * x
        var mx = [Double](repeating: 0, count: n)
        @inline(__always)
        func applyH(_ x: [Double], into out: inout [Double]) {
            for i in 0..<n {
                let a = i == 0 ? n - 1 : i - 1
                let b = i + 1 == n ? 0 : i + 1
                mx[i] = x[a] + diag[i] * x[i] + x[b]
            }
            for i in 0..<n {
                let a = i == 0 ? n - 1 : i - 1
                let b = i + 1 == n ? 0 : i + 1
                out[i] = mx[a] + diag[i] * mx[i] + mx[b]
                    + wSmooth * (2.0 * x[i] - x[a] - x[b])
                    + wCenter * x[i]
            }
        }

        // Linear RHS: H x = rhs, where rhs = -(M^T c + wLen * c)
        var rhs = [Double](repeating: 0, count: n)
        var diagH = [Double](repeating: 1, count: n)
        for i in 0..<n {
            let a = i == 0 ? n - 1 : i - 1
            let b = i + 1 == n ? 0 : i + 1
            rhs[i] = -(c[a] + diag[i] * c[i] + c[b] + wLen * c[i])
            diagH[i] = max(1e-6, 2.0 + diag[i] * diag[i] + 2.0 * wSmooth + wCenter)
        }
        if rhs.allSatisfy({ abs($0) < 1e-15 }) {
            return (0..<n).map { max(lo[$0], min(hi[$0], 0.0)) }
        }

        var x = [Double](repeating: 0, count: n)
        for i in 0..<n { x[i] = max(lo[i], min(hi[i], 0.0)) }
        var atLo = [Bool](repeating: false, count: n)
        var atHi = [Bool](repeating: false, count: n)
        var hx = [Double](repeating: 0, count: n)
        var r = [Double](repeating: 0, count: n)
        var z = [Double](repeating: 0, count: n)
        var p = [Double](repeating: 0, count: n)
        var hp = [Double](repeating: 0, count: n)

        // Primal active-set loop with exact symmetric diagonal-preconditioned CG on free variables.
        for _ in 0..<32 {
            if Task.isCancelled { return zero }
            for i in 0..<n {
                if atLo[i] { x[i] = lo[i] }
                else if atHi[i] { x[i] = hi[i] }
            }
            applyH(x, into: &hx)
            var rz = 0.0
            var maxFreeRes = 0.0
            for i in 0..<n {
                if atLo[i] || atHi[i] {
                    r[i] = 0; z[i] = 0; p[i] = 0
                } else {
                    let ri = rhs[i] - hx[i]
                    r[i] = ri
                    z[i] = ri / diagH[i]
                    p[i] = z[i]
                    rz += ri * z[i]
                    maxFreeRes = max(maxFreeRes, abs(ri))
                }
            }

            if maxFreeRes > 1e-11 {
                let maxCG = min(800, max(240, 5 * n))
                for _ in 0..<maxCG {
                    applyH(p, into: &hp)
                    var php = 0.0
                    for i in 0..<n where !atLo[i] && !atHi[i] {
                        php += p[i] * hp[i]
                    }
                    guard php > 1e-24 else { break }
                    let alpha = rz / php
                    var rzNew = 0.0
                    var rMax = 0.0
                    for i in 0..<n where !atLo[i] && !atHi[i] {
                        x[i] += alpha * p[i]
                        let ri = r[i] - alpha * hp[i]
                        r[i] = ri
                        let zi = ri / diagH[i]
                        z[i] = zi
                        rzNew += ri * zi
                        rMax = max(rMax, abs(ri))
                    }
                    if rMax < 1e-11 { break }
                    let beta = rzNew / max(rz, 1e-30)
                    for i in 0..<n where !atLo[i] && !atHi[i] {
                        p[i] = z[i] + beta * p[i]
                    }
                    rz = rzNew
                }
            }

            var newLo = atLo
            var newHi = atHi
            for i in 0..<n where !atLo[i] && !atHi[i] {
                if x[i] < lo[i] { newLo[i] = true; x[i] = lo[i] }
                else if x[i] > hi[i] { newHi[i] = true; x[i] = hi[i] }
            }
            applyH(x, into: &hx)
            for i in 0..<n {
                let grad = hx[i] - rhs[i]
                if atLo[i] && grad < -1e-9 { newLo[i] = false }
                if atHi[i] && grad > 1e-9 { newHi[i] = false }
            }
            if newLo == atLo && newHi == atHi { break }
            atLo = newLo
            atHi = newHi
        }
        for i in 0..<n { x[i] = max(lo[i], min(hi[i], x[i])) }
        return x
    }

    func offset(station: Int, fraction: Float) -> Float {
        let n = knots.count
        guard n > 0 else { return 0 }
        if useDirectStations {
            let i = ((station % n) + n) % n
            let j = (i + 1) % n
            let f = max(0, min(1, fraction))
            return knots[i] + (knots[j] - knots[i]) * f
        }
        let x = (Float(station) + fraction) / stationsPerKnot
        let i = Int(x)
        let t = x - Float(i)
        let s = 1 - t
        let a = knots[(i + n - 1) % n]
        let b = knots[i % n]
        let c = knots[(i + 1) % n]
        let d = knots[(i + 2) % n]
        return b + (s * s * s * (a - b) + (4 - 6 * s * s + 3 * s * s * s) * (c - b) + t * t * t * (d - b)) / 6
    }

    /// Evaluate the desired displacement once per formation tick on the worker.
    /// A missing value protects this time from interpolation across an invalid fix.
    func displacement(_ car: CarPosition, at time: Double, gap: Double) -> Float? {
        guard gap > Self.protectedGap, let run = car.motionRange, time >= run.lowerBound + 0.25,
            time <= run.upperBound - 0.25,
            let kph = car.speedKPH, kph > 38, car.gear != 0
        else { return nil }
        let pose = road.locate(car)
        guard pose.onCircuit, !pose.inPit, abs(pose.line) < pose.width - 1.65 else { return nil }
        let alignment = simd_dot(pose.forward, pose.roadRight)
        let forward = SIMD3(pose.roadRight.z, 0, -pose.roadRight.x)
        guard simd_dot(pose.forward, forward) > 0.90 else { return nil }
        let goal = offset(station: pose.station, fraction: pose.fraction)
        let traffic = Self.fade(Float((gap - Self.protectedGap) / (Self.clearGap - Self.protectedGap)))
        let speed = Self.fade(Float(kph - 38) / 42)
        let direction = 1 - Self.fade((abs(alignment) - 0.14) / 0.25)
        let room = max(0, pose.width - 1.30)
        let target = max(-room, min(room, goal))
        let pull: Float
        if simulated {
            pull = target - pose.line
        } else {
            // A clear lateral choice (including a defensive line) outweighs
            // the optimizer. Give centre-biased telemetry a modest nudge.
            let confidence = 1 - Self.fade((abs(pose.line) - 0.32) / 1.65)
            pull = tanh((target - pose.line) * 0.46) * confidence
        }
        return pull * traffic * speed * direction
    }

    private static func fade(_ x: Float) -> Float {
        let u = max(0, min(1, x))
        return u * u * (3 - 2 * u)
    }

    /// Smooth in replay seconds. Zero adjacent controls at protected samples so
    /// even a seek through a pit stop cannot interpolate across the boundary.
    struct Path {
        private var values = [Float]()
        private var protectedThrough = -1

        mutating func append(_ desired: Float?) {
            let i = values.count
            if desired == nil {
                protectedThrough = i + 2
                if i >= 1 { values[i - 1] = 0 }
                if i >= 2 { values[i - 2] = 0 }
            }
            values.append(i <= protectedThrough ? 0 : (desired ?? 0))
        }

        mutating func finish(step: Double) {
            guard values.count > 4 else { return }
            let last = values.count - 1
            values[0] = 0
            values[1] = 0
            values[last] = 0
            values[last - 1] = 0
            // Limit lateral drift to 3 m/s. The second difference bounds the
            // extra acceleration of the uniform cubic spline to 6 m/s².
            let velocity = Float(step) * 3
            let acceleration = Float(step * step) * 6
            // Only reduce contributing terms. This also handles requests on
            // opposite sides of zero, without moving protected samples.
            for _ in 0..<28 {
                var changed = false
                for i in 1...last {
                    let a = values[i - 1]
                    let b = values[i]
                    if abs(b - a) > velocity + 1e-5 {
                        changed = true
                        if a * b < 0 {
                            let scale = velocity / abs(b - a)
                            values[i - 1] *= scale
                            values[i] *= scale
                        } else if abs(a) > abs(b) {
                            values[i - 1] = copysign(abs(b) + velocity, a)
                        } else {
                            values[i] = copysign(abs(a) + velocity, b)
                        }
                    }
                    guard i >= 2 else { continue }
                    let x = values[i - 2]
                    let y = -2 * values[i - 1]
                    let z = values[i]
                    let bend = x + y + z
                    let excess = abs(bend) - acceleration
                    if excess <= 1e-5 { continue }
                    changed = true
                    let positive = (abs(x) + abs(y) + abs(z) + abs(bend)) * 0.5
                    let scale = 1 - excess / positive
                    if x * bend > 0 { values[i - 2] *= scale }
                    if y * bend > 0 { values[i - 1] *= scale }
                    if z * bend > 0 { values[i] *= scale }
                }
                if !changed { break }
            }
        }

        func sample(at time: Double, step: Double) -> (offset: Float, speed: Float, acceleration: Float) {
            let x = time / step
            guard x >= 1, x < Double(values.count - 2) else { return (0, 0, 0) }
            let i = Int(x)
            let a = values[i - 1]
            let b = values[i]
            let c = values[i + 1]
            let d = values[i + 2]
            let t = Float(x - Double(i))
            let s = 1 - t
            let hz = Float(1 / step)
            let offset = b + (s * s * s * (a - b) + (4 - 6 * s * s + 3 * s * s * s) * (c - b) + t * t * t * (d - b)) / 6
            let speed = ((b - a) * s * s + (c - b) * (1 + 2 * t * s) + (d - c) * t * t) * hz * 0.5
            let acceleration = ((a - 2 * b + c) * s + (b - 2 * c + d) * t) * hz * hz
            return (offset, speed, acceleration)
        }
    }

    func apply(_ path: Path, to car: inout CarPosition, at time: Double, step: Double) {
        guard car.lateralOffset == 0, car.motionRange?.contains(time) == true,
            let kph = car.speedKPH, kph > 38
        else { return }
        let delta = path.sample(at: time, step: step)
        guard delta.offset != 0 || delta.speed != 0 else { return }
        let pose = road.locate(car)
        guard pose.onCircuit, !pose.inPit, abs(pose.line) < pose.width - 1.05 else { return }
        let room = max(0, pose.width - 1.15)
        // Bound the correction itself. A measured car already on the kerb
        // must never jump inward just because a tiny correction became active.
        let displacement = min(max(0, room - pose.line), max(min(0, -room - pose.line), delta.offset))
        car.point = road.shift(car.point, by: pose.roadRight * displacement)
        // The recording supplies the base direction and yaw. Turn the chassis
        // into the additional lateral movement, even when the offset crosses zero.
        let speed = kph / 3.6
        let correction = atan2(Double(delta.speed), speed)
        car.heading = (car.heading + correction * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
        if let rate = car.yawRate {
            car.yawRate = rate + delta.acceleration / Float(speed)
        }
    }
}
