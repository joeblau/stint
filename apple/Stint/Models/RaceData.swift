import Foundation
import CoreLocation
import Darwin
import Dispatch
import MapKit
import os

/// Deterministic P-core work-stealing execution helpers.
/// Pins concurrency to performance cores (`hw.perflevel0.physicalcpu`) so uneven chunks balance
/// dynamically without spilling onto efficiency-core stragglers, and writes outputs to pre-indexed
/// slots so reductions and merges remain 100% deterministic and bit-for-bit identical.
enum ParallelExec {
    static let pCoreCount: Int = {
        var count: Int32 = 0
        var size = MemoryLayout<Int32>.size
        if sysctlbyname("hw.perflevel0.physicalcpu", &count, &size, nil, 0) == 0, count > 0 {
            return Int(count)
        }
        return max(1, ProcessInfo.processInfo.activeProcessorCount)
    }()

    @inline(__always)
    static func parallelFor(
        _ count: Int,
        maxWorkers: Int? = nil,
        _ body: (Int) -> Void
    ) {
        guard count > 0 else { return }
        let workers = min(count, max(1, maxWorkers ?? pCoreCount))
        if workers <= 1 || count == 1 {
            for idx in 0..<count {
                body(idx)
            }
            return
        }
        let nextIndex = OSAllocatedUnfairLock<Int>(initialState: 0)
        DispatchQueue.concurrentPerform(iterations: workers) { _ in
            while true {
                let idx = nextIndex.withLock { state -> Int in
                    let current = state
                    state = current + 1
                    return current
                }
                if idx >= count { break }
                body(idx)
            }
        }
    }

    @inline(__always)
    static func parallelMap<T>(
        _ count: Int,
        maxWorkers: Int? = nil,
        _ body: (Int) -> T
    ) -> [T] {
        guard count > 0 else { return [] }
        let workers = min(count, max(1, maxWorkers ?? pCoreCount))
        if workers <= 1 || count == 1 {
            return Array(unsafeUninitializedCapacity: count) { buf, initializedCount in
                for i in 0..<count {
                    buf.initializeElement(at: i, to: body(i))
                }
                initializedCount = count
            }
        }
        return Array(unsafeUninitializedCapacity: count) { buf, initializedCount in
            guard let base = buf.baseAddress else { return }
            parallelFor(count, maxWorkers: workers) { i in
                base.advanced(by: i).initialize(to: body(i))
            }
            initializedCount = count
        }
    }
}

struct GeoPoint: Codable, Equatable {
    let latitude: Double
    let longitude: Double

    var coordinate: CLLocationCoordinate2D {
        CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }

    var isValid: Bool {
        latitude.isFinite && longitude.isFinite && abs(latitude) <= 85 && abs(longitude) <= 180
    }

    func interpolated(to other: GeoPoint, fraction: Double) -> GeoPoint {
        let delta = (other.longitude - longitude + 540).truncatingRemainder(dividingBy: 360) - 180
        let lon = (longitude + delta * fraction + 540).truncatingRemainder(dividingBy: 360) - 180
        return GeoPoint(latitude: latitude + (other.latitude - latitude) * fraction, longitude: lon)
    }

    func bearing(to other: GeoPoint) -> Double {
        let a = latitude * .pi / 180
        let b = other.latitude * .pi / 180
        let delta = (other.longitude - longitude) * .pi / 180
        return (atan2(sin(delta) * cos(b), cos(a) * sin(b) - sin(a) * cos(b) * cos(delta)) * 180 / .pi + 360)
            .truncatingRemainder(dividingBy: 360)
    }

    func offset(meters: Double, bearing: Double) -> GeoPoint {
        let angle = bearing * .pi / 180
        return GeoPoint(latitude: latitude + meters * cos(angle) / 111_320,
                        longitude: longitude + meters * sin(angle) / (111_320 * cos(latitude * .pi / 180)))
    }
}

struct Driver: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let number: Int
    let color: String
    var team: String? = nil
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

struct DriverRecording: Codable {
    let driver: Driver
    let samples: [PositionSample]
    var gridPosition: Int? = nil
    var stints: [TyreStint]? = nil
    var pitStops: [PitStop]? = nil
    private(set) var motion: ReplayMotion? = nil

    private enum CodingKeys: String, CodingKey {
        case driver, samples, gridPosition, stints, pitStops
    }

    init(driver: Driver, samples: [PositionSample], gridPosition: Int? = nil,
         stints: [TyreStint]? = nil, pitStops: [PitStop]? = nil) {
        self.driver = driver
        self.samples = samples
        self.gridPosition = gridPosition
        self.stints = stints
        self.pitStops = pitStops
    }

    func preparingMotion(regularSamples: Bool = false, circuit: [GeoPoint] = [], optimizedTrajectory: Bool = false) -> Self {
        guard motion == nil else { return self }
        var recording = self
        recording.motion = ReplayMotion(
            samples: samples,
            regularSamples: regularSamples,
            circuit: circuit,
            optimizedTrajectory: optimizedTrajectory
        )
        return recording
    }

    func restoringMotion(_ archive: ReplayMotion.Archive) -> Self? {
        guard let motion = ReplayMotion(archive: archive, samples: samples) else { return nil }
        var recording = self
        recording.motion = motion
        return recording
    }

    /// The OpenF1 importer duplicates the first location at time zero to
    /// satisfy the file format. A delayed first fix already at speed is not
    /// evidence of a car sitting at that point on the grid.
    var movingStartDelay: Double {
        guard samples.count >= 2, samples[0].time == 0, samples[0].speedKPH == nil,
              samples[0].racePosition == nil, samples[0].point == samples[1].point,
              samples[1].time > 1, let speed = samples[1].speedKPH, speed > 5 else { return 0 }
        return samples[1].time
    }

    struct Kinematics {
        let point: GeoPoint
        let heading: Double
        let speedKPH: Double?
        let yawRate: Float?
        let hasMotionRange: Bool
    }

    @inline(__always)
    private func segmentIndex(at time: Double, hintSegment: inout Int) -> Int {
        let lastSeg = samples.count - 2
        var low = hintSegment
        if low < 0 || low > lastSeg { low = 0 }
        if samples[low].time <= time {
            if low < lastSeg && samples[low + 1].time <= time {
                var steps = 0
                while low < lastSeg && samples[low + 1].time <= time && steps < 8 {
                    low += 1
                    steps += 1
                }
                if low < lastSeg && samples[low + 1].time <= time {
                    var high = samples.count - 1
                    while low + 1 < high {
                        let mid = (low + high) >> 1
                        if samples[mid].time <= time { low = mid } else { high = mid }
                    }
                }
            }
        } else if low > 0 {
            var lo = 0
            var hi = low
            while lo + 1 < hi {
                let mid = (lo + hi) >> 1
                if samples[mid].time <= time { lo = mid } else { hi = mid }
            }
            low = lo
        }
        hintSegment = low
        return low
    }

    @inline(__always)
    func kinematics(at time: Double, hintSegment: inout Int) -> Kinematics {
        let low = segmentIndex(at: time, hintSegment: &hintSegment)
        let high = low + 1
        let a = samples[low]
        let b = samples[high]
        let fraction = min(1, max(0, (time - a.time) / (b.time - a.time)))
        let pose = motion?.pose(at: time, segment: low, fraction: fraction, samples: samples)
        let heading: Double
        if let h = pose?.heading {
            heading = h
        } else {
            let turn = (b.heading - a.heading + 540).truncatingRemainder(dividingBy: 360) - 180
            heading = (a.heading + turn * fraction + 360).truncatingRemainder(dividingBy: 360)
        }
        let speed: Double?
        if let first = a.speedKPH, let second = b.speedKPH {
            speed = first + (second - first) * fraction
        } else {
            speed = nil
        }
        return Kinematics(
            point: pose?.point ?? a.point.interpolated(to: b.point, fraction: fraction),
            heading: heading,
            speedKPH: speed,
            yawRate: pose?.yawRate,
            hasMotionRange: pose?.continuousRange != nil
        )
    }

    func position(at time: Double, hintSegment: inout Int) -> CarPosition {
        let low = segmentIndex(at: time, hintSegment: &hintSegment)
        let high = low + 1
        let a = samples[low]
        let b = samples[high]
        let fraction = min(1, max(0, (time - a.time) / (b.time - a.time)))
        let pose = motion?.pose(at: time, segment: low, fraction: fraction, samples: samples)
        let turn = (b.heading - a.heading + 540).truncatingRemainder(dividingBy: 360) - 180
        let heading = pose?.heading ?? (a.heading + turn*fraction + 360).truncatingRemainder(dividingBy: 360)
        let speed: Double?
        if let first = a.speedKPH, let second = b.speedKPH {
            speed = first + (second - first) * fraction
        } else { speed = nil }
        let gap: Double?
        if let first = a.gapToLeader, let second = b.gapToLeader {
            gap = first + (second - first) * fraction
        } else { gap = nil }
        func pedal(_ first: Double?, _ second: Double?) -> Double? {
            if fraction == 0 { return first }
            if fraction == 1 { return second }
            guard let first, let second else { return nil }
            return first + (second - first) * fraction
        }
        let rpm: Int?
        if a.gear == b.gear, b.time - a.time <= 1,
           let first = a.rpm, let second = b.rpm, first > 0, second > 0 {
            rpm = first + Int((Double(second - first) * fraction).rounded())
        } else {
            rpm = fraction < 1 ? a.rpm : b.rpm
        }
        return CarPosition(driver: driver, point: pose?.point ?? a.point.interpolated(to: b.point, fraction: fraction),
                           heading: heading, speedKPH: speed,
                           odometer: pose?.distance, yawRate: pose?.yawRate, motionRange: pose?.continuousRange,
                           racePosition: fraction < 1 ? a.racePosition : b.racePosition, gapToLeader: gap,
                           throttle: pedal(a.throttle, b.throttle), brake: pedal(a.brake, b.brake),
                           drs: fraction < 1 ? a.drs : b.drs,
                           gear: fraction < 1 ? a.gear : b.gear, rpm: rpm)
    }

    func position(at time: Double) -> CarPosition {
        // Validated recordings always contain at least two strictly ordered samples.
        var low = 0
        var high = samples.count - 1
        while low + 1 < high {
            let mid = (low + high) / 2
            if samples[mid].time <= time { low = mid } else { high = mid }
        }
        let a = samples[low]
        let b = samples[high]
        let fraction = min(1, max(0, (time - a.time) / (b.time - a.time)))
        let pose = motion?.pose(at: time, segment: low, fraction: fraction, samples: samples)
        let turn = (b.heading - a.heading + 540).truncatingRemainder(dividingBy: 360) - 180
        let heading = pose?.heading ?? (a.heading + turn*fraction + 360).truncatingRemainder(dividingBy: 360)
        let speed: Double?
        if let first = a.speedKPH, let second = b.speedKPH {
            speed = first + (second - first) * fraction
        } else { speed = nil }
        let gap: Double?
        if let first = a.gapToLeader, let second = b.gapToLeader {
            gap = first + (second - first) * fraction
        } else { gap = nil }
        func pedal(_ first: Double?, _ second: Double?) -> Double? {
            if fraction == 0 { return first }
            if fraction == 1 { return second }
            guard let first, let second else { return nil }
            return first + (second - first) * fraction
        }
        // Smooth the on-board pitch and readout between nearby samples. Preserve
        // the exact step at a shift, engine stop or gap in the recording.
        let rpm: Int?
        if a.gear == b.gear, b.time - a.time <= 1,
           let first = a.rpm, let second = b.rpm, first > 0, second > 0 {
            rpm = first + Int((Double(second - first) * fraction).rounded())
        } else {
            rpm = fraction < 1 ? a.rpm : b.rpm
        }
        return CarPosition(driver: driver, point: pose?.point ?? a.point.interpolated(to: b.point, fraction: fraction),
                           heading: heading, speedKPH: speed,
                           odometer: pose?.distance, yawRate: pose?.yawRate, motionRange: pose?.continuousRange,
                           racePosition: fraction < 1 ? a.racePosition : b.racePosition, gapToLeader: gap,
                           throttle: pedal(a.throttle, b.throttle), brake: pedal(a.brake, b.brake),
                           drs: fraction < 1 ? a.drs : b.drs,
                           gear: fraction < 1 ? a.gear : b.gear, rpm: rpm)
    }
}

/// A presentation sample. RaceFormation can adjust position, heading and yaw toward the
/// racing line. Track distance always comes from the recording. The independent lateral
/// offset separates cars in traffic and scales with the rendered model on the map.
struct CarPosition: Identifiable {
    let driver: Driver
    var point: GeoPoint
    var heading: Double
    let speedKPH: Double?
    var odometer: Double? = nil
    var yawRate: Float? = nil
    var motionRange: ClosedRange<Double>? = nil
    /// Reduce the angle before converting to Float to keep sub-millimetre
    /// precision in late race laps. Tyre radius matches the baked slicks.
    var wheelRoll: Float {
        Float(((odometer ?? trackDistance ?? 0) / 0.359).truncatingRemainder(dividingBy: 2 * .pi))
    }
    var trackDistance: Double? = nil
    var lateralOffset: Double = 0
    var racePosition: Int? = nil
    var gapToLeader: Double? = nil
    var throttle: Double? = nil
    var brake: Double? = nil
    var drs: Bool? = nil
    var gear: Int? = nil
    var rpm: Int? = nil
    var id: String { driver.id }
}

struct RaceReplay: Codable {
    let version: Int
    let title: String
    let circuit: [GeoPoint]
    let recordings: [DriverRecording]
    var totalLaps: Int? = nil
    var startDate: Date? = nil
    /// Non-nil once coordinates have been translated by `RaceTrajectoryOptimizer` onto
    /// the optimal racing line with collision-free passing trajectories.
    var trajectoryVersion: Int? = nil

    var duration: Double { recordings.compactMap { $0.samples.last?.time }.max() ?? 0 }

    var firstPlaybackTime: Double { recordings.map(\.movingStartDelay).min() ?? 0 }

    func preparingMotion() -> Self {
        let recs = recordings
        if recs.allSatisfy({ $0.motion != nil }) { return self }
        let optimized = trajectoryVersion != nil
        let circuitPoints = circuit
        let prepared = ParallelExec.parallelMap(recs.count) { idx in
            recs[idx].preparingMotion(circuit: circuitPoints, optimizedTrajectory: optimized)
        }
        return withRecordings(prepared)
    }

    func restoringMotion(_ archives: [ReplayMotion.Archive]) -> Self? {
        guard archives.count == recordings.count else { return nil }
        let restored = zip(recordings, archives).compactMap { $0.restoringMotion($1) }
        guard restored.count == recordings.count else { return nil }
        return withRecordings(restored)
    }

    private func withRecordings(_ recordings: [DriverRecording]) -> Self {
        RaceReplay(version: version, title: title, circuit: circuit,
                   recordings: recordings, totalLaps: totalLaps, startDate: startDate,
                   trajectoryVersion: trajectoryVersion)
    }

    func validated() throws -> RaceReplay {
        guard version == 1 else { throw ReplayError.invalid("This replay version isn’t supported. Use version 1.") }
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.count <= 120 else {
            throw ReplayError.invalid("Give the replay a title of 1–120 characters.")
        }
        guard (3...20_000).contains(circuit.count), circuit.allSatisfy(\.isValid) else {
            throw ReplayError.invalid("The circuit needs 3–20,000 valid latitude/longitude points (latitude ±85°).")
        }
        guard (1...24).contains(recordings.count), Set(recordings.map { $0.driver.id }).count == recordings.count else {
            throw ReplayError.invalid("Include 1–24 drivers with unique IDs.")
        }
        guard totalLaps.map({ (1...200).contains($0) }) ?? true else {
            throw ReplayError.invalid("totalLaps must be between 1 and 200.")
        }
        let recs = recordings
        var errors = [Error?](repeating: nil, count: recs.count)
        errors.withUnsafeMutableBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            ParallelExec.parallelFor(recs.count) { idx in
                do {
                    try Self.validateRecording(recs[idx])
                } catch {
                    base[idx] = error
                }
            }
        }
        for err in errors {
            if let err { throw err }
        }
        return self
    }

    private static func validateRecording(_ recording: DriverRecording) throws {
        let driver = recording.driver
        guard !driver.id.isEmpty, driver.id.count <= 8, !driver.name.isEmpty, driver.name.count <= 80,
              (0...999).contains(driver.number), driver.color.range(of: "^#[0-9A-Fa-f]{6}$", options: .regularExpression) != nil else {
            throw ReplayError.invalid("Each driver needs a short ID, a name, a car number, and a #RRGGBB color.")
        }
        guard (2...200_000).contains(recording.samples.count), recording.samples.first?.time == 0 else {
            throw ReplayError.invalid("Each driver needs 2–200,000 samples, starting at time 0.")
        }
        guard recording.gridPosition.map({ (1...24).contains($0) }) ?? true else {
            throw ReplayError.invalid("Grid positions must be 1–24.")
        }
        let stints = recording.stints ?? []
        guard stints.allSatisfy({ $0.startLap >= 1 && ["S", "M", "H", "I", "W"].contains($0.compound) }),
              zip(stints, stints.dropFirst()).allSatisfy({ $0.startLap < $1.startLap }) else {
            throw ReplayError.invalid("Tyre stints need increasing start laps and compounds S, M, H, I, or W.")
        }
        let stops = recording.pitStops ?? []
        guard stops.allSatisfy({ stop in
                  stop.lap >= 1 && stop.entryTime >= 0 && stop.exitTime > stop.entryTime && stop.exitTime <= 86_400
                      && (stop.stationary.map { $0 > 0 && $0 <= stop.exitTime - stop.entryTime } ?? true) }),
              zip(stops, stops.dropFirst()).allSatisfy({ $0.exitTime <= $1.entryTime }) else {
            throw ReplayError.invalid("Pit stops need a lap, ordered entry/exit times, and a stationary time within the lane time.")
        }
        var previous = -Double.infinity
        for sample in recording.samples {
            guard sample.time.isFinite, sample.time > previous, sample.time <= 86_400, sample.point.isValid,
                  sample.heading.isFinite, (0..<360).contains(sample.heading),
                  sample.speedKPH.map({ $0.isFinite && (0...500).contains($0) }) ?? true else {
                throw ReplayError.invalid("Samples need increasing times (up to 24 hours), valid coordinates, headings 0–359.999°, and speeds 0–500 km/h.")
            }
            guard sample.throttle.map({ $0.isFinite && (0...1).contains($0) }) ?? true,
                  sample.brake.map({ $0.isFinite && (0...1).contains($0) }) ?? true else {
                throw ReplayError.invalid("Throttle and brake must be fractions between 0 and 1.")
            }
            guard sample.gear.map({ (0...8).contains($0) }) ?? true,
                  sample.rpm.map({ (0...25_000).contains($0) }) ?? true else {
                throw ReplayError.invalid("Telemetry needs gears 0–8 and RPM 0–25,000.")
            }
            previous = sample.time
            guard sample.racePosition.map({ (1...24).contains($0) }) ?? true,
                  sample.gapToLeader.map({ $0.isFinite && (0...86_400).contains($0) }) ?? true else {
                throw ReplayError.invalid("Standings need positions 1–24 and nonnegative gaps in seconds.")
            }
        }
    }
}

enum ReplayError: LocalizedError {
    case invalid(String)
    var errorDescription: String? {
        switch self { case .invalid(let message): return message }
    }
}

extension DemoCircuit {
    private static let circuitCacheLock = NSLock()
    private static var circuitCache: [String: [GeoPoint]] = [:]

    func loadCircuit() throws -> [GeoPoint] {
        Self.circuitCacheLock.lock()
        if let cached = Self.circuitCache[rawValue] {
            Self.circuitCacheLock.unlock()
            return cached
        }
        Self.circuitCacheLock.unlock()

        guard let url = Bundle.main.url(forResource: rawValue, withExtension: "geojson") else {
            throw ReplayError.invalid("The bundled circuit is missing. Regenerate the Xcode project.")
        }
        let collection = try JSONDecoder().decode(CircuitCollection.self, from: Data(contentsOf: url, options: .mappedIfSafe))
        guard let line = collection.features.first?.geometry.coordinates, line.count >= 3,
              line.allSatisfy({ $0.count >= 2 }) else { throw ReplayError.invalid("Invalid circuit geometry.") }
        var points: [GeoPoint] = []
        points.reserveCapacity(line.count + 1)
        for coord in line {
            points.append(GeoPoint(latitude: coord[1], longitude: coord[0]))
        }
        if points.first != points.last { points.append(points[0]) }
        let smoothed = CircuitRoute.smoothed(points: points).points
        Self.circuitCacheLock.lock()
        Self.circuitCache[rawValue] = smoothed
        Self.circuitCacheLock.unlock()
        return smoothed
    }

    func load() throws -> RaceReplay {
        let route = CircuitRoute(points: try loadCircuit())
        let lap = DemoLap(route: route, duration: lapTime)
        let drivers = Grid2026.drivers
        let recordings = drivers.enumerated().map { index, driver in
            let gap = Double(index) * 0.026 * lapTime
            let ratios = (PowerUnit.supplier(for: driver) ?? .mercedes).demoRatios
            var gear = 1
            let samplesPerSecond = 30.0
            let samples = (0...Int(lapTime * 3 * samplesPerSecond)).map { tick -> PositionSample in
                let time = Double(tick) / samplesPerSecond
                let state = lap.sample(at: time + lapTime - gap)
                // Separate thresholds keep the gearbox from hunting at a corner exit.
                while gear < ratios.count && state.speedKPH * ratios[gear - 1] >= 11_800 { gear += 1 }
                while gear > 1 && state.speedKPH * ratios[gear - 2] < 10_600 { gear -= 1 }
                let rpm = Int((state.speedKPH * ratios[gear - 1]).rounded())
                let point = route.point(at: state.distance)
                let next = route.point(at: state.distance + 1)
                let previous = route.point(at: state.distance - 1)
                return PositionSample(time: time, latitude: point.latitude, longitude: point.longitude,
                                      heading: previous.bearing(to: next), speedKPH: state.speedKPH,
                                      racePosition: index + 1, gapToLeader: gap,
                                      throttle: state.throttle, brake: state.brake, gear: gear, rpm: rpm)
            }
            // Simulated tyre choices so the standings can show a compound and its age.
            let compound = ["M", "S", "H"][index % 3]
            return DriverRecording(driver: driver, samples: samples, gridPosition: index + 1,
                                   stints: [TyreStint(startLap: 1, compound: compound)]).preparingMotion(regularSamples: true)
        }
        return try RaceReplay(version: 1, title: title, circuit: route.points, recordings: recordings, totalLaps: 3).validated()
    }
}

private struct CircuitCollection: Decodable {
    struct Feature: Decodable {
        struct Geometry: Decodable { let coordinates: [[Double]] }
        let geometry: Geometry
    }
    let features: [Feature]
}

struct CircuitRoute {
    let points: [GeoPoint]
    let distances: [Double]
    let length: Double

    init(points: [GeoPoint]) {
        self.points = points
        var cumulative: [Double] = []
        cumulative.reserveCapacity(max(1, points.count))
        cumulative.append(0.0)
        // WGS-84 ellipsoidal chord distance avoids allocating 2×N CLLocation objects
        // while matching CoreLocation to sub-millimeter precision over track segments.
        let degToRad = Double.pi / 180.0
        let a = 6_378_137.0
        let e2 = 0.0066943799901413165
        for index in 1..<points.count {
            let p0 = points[index - 1]
            let p1 = points[index]
            let lat1 = p0.latitude * degToRad
            let lat2 = p1.latitude * degToRad
            let dLat = lat2 - lat1
            var dLonDeg = p1.longitude - p0.longitude
            if dLonDeg > 180 { dLonDeg -= 360 } else if dLonDeg < -180 { dLonDeg += 360 }
            let dLon = dLonDeg * degToRad
            let midLat = 0.5 * (lat1 + lat2)
            let sinLat = sin(midLat)
            let denom = 1.0 - e2 * sinLat * sinLat
            let sqrtDenom = denom.squareRoot()
            let rn = a / sqrtDenom
            let rm = a * (1.0 - e2) / (denom * sqrtDenom)
            let dy = dLat * rm
            let dx = dLon * rn * cos(midLat)
            cumulative.append(cumulative[index - 1] + (dx * dx + dy * dy).squareRoot())
        }
        distances = cumulative
        length = cumulative.last ?? 0
    }

    func point(at distance: Double) -> GeoPoint {
        guard length > 0 else { return points[0] }
        let wrapped = (distance.truncatingRemainder(dividingBy: length) + length).truncatingRemainder(dividingBy: length)
        var low = 0
        var high = distances.count - 1
        while low + 1 < high {
            let mid = (low + high) / 2
            if distances[mid] <= wrapped { low = mid } else { high = mid }
        }
        let fraction = (wrapped - distances[low]) / max(0.0001, distances[high] - distances[low])
        return points[low].interpolated(to: points[high], fraction: fraction)
    }

    /// Splits the route into equal-length segments starting at the first circuit point,
    /// with interpolated boundary points — the same thirds RaceTiming uses for sectors.
    func sectors(_ count: Int = 3) -> [[GeoPoint]] {
        guard count > 1, length > 0 else { return [points] }
        return (0..<count).map { index in
            let start = length * Double(index) / Double(count)
            let end = length * Double(index + 1) / Double(count)
            var segment = [point(at: start)]
            for (i, point) in points.enumerated() where distances[i] > start && distances[i] < end {
                segment.append(point)
            }
            segment.append(point(at: end))
            return segment
        }
    }
}
