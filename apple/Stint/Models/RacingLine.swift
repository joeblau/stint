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

    init(road: MiamiRoad, simulated: Bool) {
        self.road = road
        self.simulated = simulated
        // The road bake has roughly two metres between stations. Use a coarser
        // periodic spline so the guide cannot chase individual survey points.
        let n = road.stations.count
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
            // A cubic basis is nonnegative and spans two knots in either direction.
            // Reserve half the car plus a safety margin at every affected section.
            for k in -radius...radius {
                width = min(width, road.stations[((j + k) % n + n) % n].halfWidth)
            }
            let bend = Double(road.bend[j])
            bends.append(bend)
            limits.append(max(0, min(Double(width) - 1.30, 4.5, 0.18 / max(abs(bend), 0.001))))
        }
        knots = Self.solve(curvature: bends, limits: limits, spacing: spacing).map(Float.init)
    }

    /// Integrate squared curvature over the displaced path. Its first-order
    /// residual is (k + d'' + k²d) sqrt(1 - kd) ≈ k + d'' + 0.5 k²d.
    /// Also penalize distance travelled to keep tight turns from going wide.
    /// The last and first knots are neighbours, so the seam is an ordinary turn.
    static func solve(curvature: [Double], limits: [Double], spacing h: Double) -> [Double] {
        let n = curvature.count
        let zero = [Double](repeating: 0, count: n)
        guard n >= 3, limits.count == n, h > 0, h.isFinite,
            curvature.allSatisfy(\.isFinite), limits.allSatisfy({ $0.isFinite && $0 >= 0 })
        else { return zero }
        let bend = curvature.map { max(-0.65, min(0.65, $0 * h)) }
        let diagonal = bend.map { 0.5 * $0 * $0 - 2 }
        var result = zero
        var extrapolated = zero
        var residual = zero
        var next = zero
        // Accelerated projected gradient. The second-difference operator has norm
        // <= 4, so 1/17 is a conservative step including the two penalties.
        for pass in 0..<180 {
            if Task.isCancelled { return zero }
            for i in 0..<n {
                let a = i == 0 ? n - 1 : i - 1
                let b = i + 1 == n ? 0 : i + 1
                residual[i] = h * bend[i] + extrapolated[a] + diagonal[i] * extrapolated[i] + extrapolated[b]
            }
            var change = 0.0
            for i in 0..<n {
                let a = i == 0 ? n - 1 : i - 1
                let b = i + 1 == n ? 0 : i + 1
                let d = extrapolated[i]
                // Length varies as -k*d + 0.5*(d')². Combine its slope cost
                // with additional smoothing and a weak centring preference.
                let smooth = 0.12 * (2 * d - extrapolated[a] - extrapolated[b]) + 0.002 * d
                let length = -0.032 * h * bend[i]
                let gradient = residual[a] + diagonal[i] * residual[i] + residual[b] + smooth + length
                next[i] = max(-limits[i], min(limits[i], d - gradient / 17))
                change = max(change, abs(next[i] - result[i]))
            }
            let momentum = Double(pass) / Double(pass + 3)
            for i in 0..<n { extrapolated[i] = next[i] + momentum * (next[i] - result[i]) }
            swap(&result, &next)
            if change < 0.00005 { break }
        }
        return result
    }

    func offset(station: Int, fraction: Float) -> Float {
        let x = (Float(station) + fraction) / stationsPerKnot
        let i = Int(x)
        let n = knots.count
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
