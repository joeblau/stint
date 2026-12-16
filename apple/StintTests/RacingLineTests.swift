import XCTest
import simd

@testable import Stint

final class RacingLineTests: XCTestCase {
    func testOutsideApexOutsideAndReversedCornerAtSeam() {
        let n = 96
        let k = (0..<n).map { i in min(i, n - i) <= 3 ? 0.025 : 0.0 }
        let widths = [Double](repeating: 3.5, count: n)
        let right = RacingLine.solve(curvature: k, limits: widths, spacing: 6)
        let left = RacingLine.solve(curvature: k.map { -$0 }, limits: widths, spacing: 6)
        XCTAssertGreaterThan(right[0], 0.5)
        XCTAssertLessThan(right[8], -0.1)
        XCTAssertLessThan(right[n - 8], -0.1)
        for i in 0..<n {
            XCTAssertEqual(right[i], -left[i], accuracy: 1e-6)
            XCTAssertEqual(right[i], right[(n - i) % n], accuracy: 1e-6)
            XCTAssertLessThanOrEqual(abs(right[i]), widths[i])
        }
        XCTAssertEqual(RacingLine.solve(curvature: [0, 0, 0], limits: [3, 3, 3], spacing: 6), [0, 0, 0])
    }

    func testMiamiFirstCornerReachesTheInsideBeforeTheLeftHander() throws {
        let road = try MiamiRoad(circuit: .miami)
        let guide = RacingLine(road: road, simulated: true)
        // Locate Turn 1's right-hand apex after the start/finish straight (independent of start-line roll).
        let searchLimit = min(road.bend.count, 350)
        let apex = try XCTUnwrap((0..<searchLimit).max { road.bend[$0] < road.bend[$1] })
        let entry = max(0, apex - 20)
        let exit = min(road.stations.count - 1, apex + 40)
        XCTAssertLessThan(guide.offset(station: entry, fraction: 0), -0.5)
        XCTAssertGreaterThan(guide.offset(station: apex, fraction: 0), 0.5)
        XCTAssertLessThan(guide.offset(station: exit, fraction: 0), -0.5)
    }

    func testAllBundledLinesStayInsideAndReduceTurning() throws {
        for circuit in VenueCircuit.allCases {
            let road = try MiamiRoad(circuit: circuit)
            let guide = RacingLine(road: road, simulated: true)
            let p = road.stations.map(\.center)
            let n = p.count
            var optimized = p
            var worst: Float = 0
            for i in p.indices {
                let v = p[(i + 3) % n] - p[(i + n - 3) % n]
                let d = guide.offset(station: i, fraction: 0)
                optimized[i] += simd_normalize(SIMD3(-v.z, 0, v.x)) * d
                for f: Float in [0, 0.5, 1] {
                    let w = road.stations[i].halfWidth * (1 - f) + road.stations[(i + 1) % n].halfWidth * f
                    let offset = guide.offset(station: i, fraction: f)
                    worst = max(worst, abs(offset) - max(0, w - 1.3))
                }
            }
            XCTAssertLessThan(worst, 0.001, circuit.rawValue)
            XCTAssertEqual(
                guide.offset(station: n - 1, fraction: 1), guide.offset(station: 0, fraction: 0), accuracy: 0.001)
            func turning(_ points: [SIMD3<Float>]) -> Float {
                var sum: Float = 0
                for i in p.indices {
                    let a = simd_normalize(points[i] - points[(i + n - 4) % n])
                    let b = simd_normalize(points[(i + 4) % n] - points[i])
                    sum += simd_length_squared(b - a)
                }
                return sum
            }
            XCTAssertLessThan(turning(optimized), turning(p), circuit.rawValue)
        }
    }

    func testTemporalLimitsAcrossReversalsAndGaps() {
        var path = RacingLine.Path()
        for i in 0...120 {
            let d: Float = i % 17 < 10 ? 4 : -3
            path.append((59...61).contains(i) ? nil : d)
        }
        path.finish(step: 0.25)
        var speed: Float = 0
        var acceleration: Float = 0
        for frame in 0..<3600 {
            let d = path.sample(at: Double(frame) / 120, step: 0.25)
            speed = max(speed, abs(d.speed))
            acceleration = max(acceleration, abs(d.acceleration))
            if (1760...1840).contains(frame) { XCTAssertEqual(d.offset, 0) }
        }
        XCTAssertGreaterThan(speed, 0.5)
        XCTAssertLessThanOrEqual(speed, 3.01)
        XCTAssertLessThanOrEqual(acceleration, 6.01)
    }

    private func fixture() throws -> (MiamiRoad, RaceReplay) {
        let road = try MiamiRoad(circuit: .miami)
        let points = road.stations.map { road.shift(road.origin, by: $0.center) }
        let samples = (0...720).map { i in
            let a = points[i + 1]
            return PositionSample(
                time: Double(i) * 0.1, latitude: a.latitude, longitude: a.longitude,
                heading: points[i].bearing(to: points[i + 2]), speedKPH: 72, gear: 2, rpm: 9200)
        }
        let rec = DriverRecording(driver: Grid2026.drivers[0], samples: samples).preparingMotion(regularSamples: true)
        return (road, RaceReplay(version: 1, title: "Line", circuit: points + [points[0]], recordings: [rec]))
    }

    func testSingleCarKeepsProgressAndTelemetryAcrossSeeks() throws {
        let (road, replay) = try fixture()
        let timing = RaceTiming(replay: replay)
        let guide = RacingLine(road: road, simulated: true)
        let formation = RaceFormation(replay: replay, timing: timing, guide: guide)
        let rec = replay.recordings[0]
        var peak: Float = 0
        var yawChanged = false
        for t in stride(from: 2.0, through: 70, by: 0.25) {
            let raw = rec.position(at: t)
            let new = formation.place([raw], at: t)[0]
            let old = road.locate(raw)
            let revised = road.locate(new)
            peak = max(peak, abs(revised.line - old.line))
            if raw.heading != new.heading { yawChanged = true }
            XCTAssertEqual(raw.odometer, new.odometer)
            XCTAssertEqual(raw.rpm, new.rpm)
            XCTAssertEqual(raw.gear, new.gear)
            XCTAssertEqual(raw.speedKPH, new.speedKPH)
            XCTAssertEqual(new.lateralOffset, 0)
            XCTAssertEqual(
                new.trackDistance ?? -1, try XCTUnwrap(timing.drivers[rec.driver.id]).distance(at: t), accuracy: 0.001)
            XCTAssertLessThan(abs(revised.line), revised.width - 1)
            XCTAssertEqual(revised.center.x, old.center.x, accuracy: 0.03)
            XCTAssertEqual(revised.center.z, old.center.z, accuracy: 0.03)
        }
        XCTAssertGreaterThan(peak, 0.5)
        XCTAssertTrue(yawChanged)
        let a = formation.place([rec.position(at: 12)], at: 12)[0]
        _ = formation.place([rec.position(at: 43)], at: 43)
        let b = formation.place([rec.position(at: 12)], at: 12)[0]
        XCTAssertEqual(a.point, b.point)
        XCTAssertEqual(a.heading, b.heading)
    }

    func testRecordedLapIsMoreConservativeThanSimulatedLap() throws {
        let (road, replay) = try fixture()
        let rec = replay.recordings[0]
        let live = RacingLine(road: road, simulated: false)
        let sim = RacingLine(road: road, simulated: true)
        var assisted = 0
        for t in stride(from: 2.0, through: 70.0, by: 0.25) {
            let raw = rec.position(at: t)
            guard let target = sim.displacement(raw, at: t, gap: 100),
                let movement = live.displacement(raw, at: t, gap: 100)
            else { continue }
            XCTAssertLessThanOrEqual(abs(movement), min(1, abs(target)))
            XCTAssertGreaterThanOrEqual(movement * target, 0)
            if abs(movement) > 0.15 { assisted += 1 }
        }
        XCTAssertGreaterThan(assisted, 10)
    }

    func testRivalCrossingBetweenTicksProtectsApproachAndExit() throws {
        let (road, replay) = try fixture()
        let rec = replay.recordings[0]
        let guide = RacingLine(road: road, simulated: true)
        let solo = RaceFormation(replay: replay, timing: RaceTiming(replay: replay), guide: guide)
        // Choose a stretch where the guide would normally move the car.
        let time = try XCTUnwrap(
            stride(from: 10.0, through: 60.0, by: 0.25).first { t in
                let raw = rec.position(at: t)
                let adjusted = solo.place([raw], at: t)[0]
                return abs(road.locate(raw).line - road.locate(adjusted).line) > 0.2
            })
        let previous = rec.position(at: time - 2.5)
        let next = rec.position(at: time + 2.75)
        let samples = [(0.0, previous), (time, previous), (time + 0.25, next), (72.0, next)].map { t, car in
            PositionSample(
                time: t, latitude: car.point.latitude, longitude: car.point.longitude, heading: car.heading,
                speedKPH: 90)
        }
        let b = DriverRecording(driver: Grid2026.drivers[1], samples: samples)
        let both = RaceReplay(version: 1, title: "Jump", circuit: replay.circuit, recordings: [rec, b])
        let formation = RaceFormation(replay: both, timing: RaceTiming(replay: both), guide: guide)
        for t in stride(from: time, through: time + 0.25, by: 1.0 / 120) {
            let raw = both.recordings.map { $0.position(at: t) }
            let result = formation.place(raw, at: t)
            XCTAssertEqual(result[0].point, raw[0].point)
        }
    }

    func testTrafficPitStopsAndUntrustedPositionsKeepTheirLine() throws {
        let (road, replay) = try fixture()
        let guide = RacingLine(road: road, simulated: false)
        let rec = replay.recordings[0]
        let b = DriverRecording(driver: Grid2026.drivers[1], samples: rec.samples).preparingMotion(regularSamples: true)
        let both = RaceReplay(version: 1, title: "Battle", circuit: replay.circuit, recordings: [rec, b])
        let timing = RaceTiming(replay: both)
        let formation = RaceFormation(replay: both, timing: timing, guide: guide)
        let raw = both.recordings.map { $0.position(at: 12) }
        let placed = formation.place(raw, at: 12)
        XCTAssertEqual(placed.map(\.point), raw.map(\.point))
        XCTAssertNotEqual(placed[0].lateralOffset, placed[1].lateralOffset)
        var stopped = rec
        stopped.pitStops = [PitStop(lap: 1, entryTime: 5, exitTime: 40)]
        let pit = RaceReplay(version: 1, title: "Pit", circuit: replay.circuit, recordings: [stopped])
        let inPit = RaceFormation(replay: pit, timing: RaceTiming(replay: pit), guide: guide)
        for t in 5...40 {
            let car = stopped.position(at: Double(t))
            XCTAssertEqual(inPit.place([car], at: Double(t))[0].point, car.point)
        }
        var car = raw[0]
        XCTAssertNil(guide.displacement(car, at: 12, gap: 8))
        car.point = road.shift(road.origin, by: road.pit[road.pit.count / 2])
        XCTAssertNil(guide.displacement(car, at: 12, gap: 100))
        car.point = road.shift(road.origin, by: SIMD3(8000, 0, 0))
        XCTAssertNil(guide.displacement(car, at: 12, gap: 100))
        car = raw[0]
        car.motionRange = nil
        XCTAssertNil(guide.displacement(car, at: 12, gap: 100))
    }
}
