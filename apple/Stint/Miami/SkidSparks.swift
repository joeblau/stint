import simd

/// Endpoints of the particle's exposure in world space, in metres.
struct SkidSpark: Equatable {
    static let limit = 96
    let start, end: SIMD3<Float>
    let diameter, heat: Float
}

/// Replay telemetry has no ride height. Approximate brief skid-block contacts
/// under aerodynamic load on straights. Evaluate from distance, never wall time,
/// so a paused frame, a backwards seek and both renderers agree.
struct SkidContact {
    private var seed: UInt32
    private let distance, length, pressure: Float

    init?(_ car: MiamiPose) {
        guard car.onCircuit, !car.inPit, car.speed > 67, car.brake < 0.1,
              car.straight, let metres = car.metres, metres >= 0, metres.isFinite else { return nil }
        let driver = car.id.utf8.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        var random = driver &* 2654435761 &+ UInt32(clamping: Int(metres / 104)) &* 2246822519
        let offset = 5 + Self.draw(&random) * 35
        distance = Float(metres.truncatingRemainder(dividingBy: 104)) - offset
        length = 11 + 20 * Self.draw(&random)
        guard distance >= 0, distance < length + 30 else { return nil }
        pressure = min(1, (car.speed - 67) / 14) * (0.55 + 0.45 * Self.draw(&random))
        seed = random
    }

    var scrape: Float {
        pressure * max(0, min(1, distance / 2, (length - distance) / 3))
    }

    private static func draw(_ seed: inout UInt32) -> Float {
        seed = seed &* 1664525 &+ 1013904223
        return Float(seed >> 8) / 16777216
    }

    func emit(from car: MiamiPose, into sparks: inout [SkidSpark]) {
        var state = seed
        let up = simd_cross(car.right, car.forward)
        let origin = car.position - car.forward * 1.76
        for _ in 0..<Int(108 * pressure) {
            if sparks.count == SkidSpark.limit { break }
            // Draw the entire launch state even if this particle isn't visible yet.
            let age = (distance - length * Self.draw(&state)) / car.speed
            let lifetime = 0.065 + 0.18 * Self.draw(&state)
            let drift = (Self.draw(&state) - 0.5) * 16
            let lift = 0.4 + 4.4 * Self.draw(&state)
            let slip = car.speed * (0.18 + 0.46 * Self.draw(&state))
            let width = 0.004 + 0.008 * Self.draw(&state)
            let shutter = 0.002 + 0.005 * Self.draw(&state)
            guard age > 0, age < lifetime else { continue }
            func point(_ t: Float) -> SIMD3<Float> {
                let fall = lift * t - 4.905 * t * t
                let height = 0.024 + max(fall, -0.36 * fall)
                let back = slip * t + (car.speed - slip) * t * t * 1.5
                let across = drift * (t + 0.023)
                return origin + up * height + car.right * across - car.forward * back
            }
            let heat = 1 - age / lifetime
            sparks.append(SkidSpark(start: point(max(0, age - shutter)), end: point(age),
                                    diameter: width * (0.25 + 0.75 * heat), heat: heat))
        }
    }
}

extension MiamiFrame {
    var sparks: [SkidSpark] {
        var result = [SkidSpark]()
        if camera != .onboard {
            SkidContact(selected)?.emit(from: selected, into: &result)
        }
        for car in cars where car.id != selected.id {
            if result.count == SkidSpark.limit { break }
            guard simd_distance_squared(car.position, eye) < 120 * 120,
                  simd_dot(car.position - eye, target - eye) > 0 else { continue }
            SkidContact(car)?.emit(from: car, into: &result)
        }
        return result
    }
}
