import Foundation

/// A single repeating speed profile for the whole demo field. Offsetting drivers
/// in time keeps the existing gaps and lap times through corners and on straights.
struct DemoLap {
    private let speeds: [Double]
    private let times: [Double]
    private let step: Double

    init(route: CircuitRoute, duration: Double) {
        let count = max(3, Int(route.length / 5))
        let step = route.length / Double(count)
        self.step = step

        // Limit corner speed by curvature measured over 16 meters on
        // each side of the bend. Propagate acceleration and braking across the seam.
        var speed = (0..<count).map { i -> Double in
            let distance = Double(i) * step
            let point = route.point(at: distance)
            let entry = route.point(at: distance - 16).bearing(to: point)
            let exit = point.bearing(to: route.point(at: distance + 16))
            let turn = abs((exit - entry + 540).truncatingRemainder(dividingBy: 360) - 180)
            let curvature = max(0.001, turn * .pi / 180 / 16)
            return min(87, max(14, sqrt(35 / curvature)))
        }
        for _ in 0..<2 {
            for i in speed.indices {
                let previous = speed[(i + count - 1) % count]
                let acceleration = max(3, 15 - previous * 0.14)
                speed[i] = min(speed[i], sqrt(previous * previous + 2 * acceleration * step))
            }
            for i in speed.indices.reversed() {
                let next = speed[(i + 1) % count]
                speed[i] = min(speed[i], sqrt(next * next + 2 * 32 * step))
            }
        }
        speed.append(speed[0])
        var elapsed = [0.0]
        for i in 0..<count {
            elapsed.append(elapsed[i] + 2 * step / (speed[i] + speed[i + 1]))
        }
        let scale = elapsed[count] / duration
        speeds = speed.map { $0 * scale }
        times = elapsed.map { $0 / scale }
    }

    func sample(at time: Double) -> (distance: Double, speedKPH: Double, throttle: Double, brake: Double) {
        let t = time.truncatingRemainder(dividingBy: times[times.count - 1])
        var low = 0, high = times.count - 1
        while low + 1 < high {
            let mid = (low + high) / 2
            if times[mid] <= t { low = mid } else { high = mid }
        }
        let dt = t - times[low]
        let acceleration = (speeds[high] - speeds[low]) / (times[high] - times[low])
        let speed = speeds[low] + acceleration * dt
        // Hold the throttle open against drag even at the end of a long straight.
        let effort = acceleration + 0.0013 * speed * speed
        return (Double(low) * step + dt * (speed + speeds[low]) / 2, speed * 3.6,
                min(1, max(0, effort / 10)), min(1, max(0, -effort / 28)))
    }
}
