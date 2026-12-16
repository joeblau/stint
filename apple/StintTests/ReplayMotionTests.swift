import XCTest
@testable import Stint

final class ReplayMotionTests: XCTestCase {
    private let driver = Driver(id: "TST", name: "Test", number: 1, color: "#FFFFFF")

    private func sample(_ time: Double, x: Double, y: Double = 0, speed: Double? = 180) -> PositionSample {
        PositionSample(time: time, latitude: y / 111_320, longitude: x / 111_320,
                       heading: 90, speedKPH: speed, racePosition: 2, gapToLeader: time,
                       throttle: min(1, time / 10), brake: 0, drs: time > 1, gear: 5, rpm: 11_000)
    }

    private func x(_ position: CarPosition) -> Double { position.point.longitude * 111_320 }

    func testStaleBurstAndSidewaysSpikeStayOnLine() {
        let samples = (0...40).map { i in
            sample(Double(i)/5, x: (11...12).contains(i) ? 100 : Double(i)*10, y: i == 25 ? 46 : 0)
        }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        for tick in 120...840 {
            let t = Double(tick)/120, car = recording.position(at: t)
            XCTAssertEqual(x(car), 50*t, accuracy: 0.02)
            XCTAssertEqual(car.point.latitude*111_320, 0, accuracy: 0.02)
        }
        XCTAssertEqual(recording.samples[25].latitude*111_320, 46, accuracy: 0.001)
    }

    func testShortDropoutUsesBendOnBothSides() {
        let samples = (0...30).filter { !(12...16).contains($0) }.map { i in
            sample(Double(i)*0.2, x: 40*cos(Double(i)*0.15), y: 40*sin(Double(i)*0.15), speed: 108)
        }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        for tick in 264...408 {
            let t = Double(tick)/120, car = recording.position(at: t)
            let dx = x(car)-40*cos(0.75*t)
            let dy = car.point.latitude*111_320-40*sin(0.75*t)
            XCTAssertLessThan(hypot(dx,dy), 1.1)
        }
    }

    func testQuantizedFeedRequiresOrderedCircuitFixesAndSpeed() throws {
        func fix(_ i: Int, stop: Bool = false) -> PositionSample {
            let a = Double(i)/20
            return sample(Double(i)/5, x: 100*cos(a), y: 100*sin(a), speed: stop ? 0 : 90)
        }
        let circuit = (0...125).map { fix($0).point }
        let input = (0...120).map { i in
            let p = fix((i/12)*12)
            return sample(Double(i)/5, x: p.longitude*111_320, y: p.latitude*111_320, speed: 90)
        }
        let raw = DriverRecording(driver: driver, samples: input)
        let fitted = raw.preparingMotion(circuit: circuit)
        let restored = try XCTUnwrap(raw.restoringMotion(XCTUnwrap(fitted.motion).archive))
        for i in 1..<120 {
            let t = Double(i)/5
            let car = fitted.position(at: t)
            XCTAssertLessThan(hypot(x(car)-100*cos(t/4), car.point.latitude*111_320-100*sin(t/4)), 0.4)
            XCTAssertEqual(restored.position(at: t).point, car.point)
        }
        XCTAssertEqual(fitted.samples[4].point, input[0].point)
        var stopped = input
        for i in stride(from: 10, through: 110, by: 20) { stopped[i] = fix(i, stop: true) }
        XCTAssertNil(ReplayMotion.recoverSparseFixes(stopped, circuit: circuit))
        XCTAssertNil(ReplayMotion.recoverSparseFixes(input, circuit: circuit.map { $0.offset(meters: 500, bearing: 90) }))
        var reversed = input
        for i in 24..<36 { reversed[i] = sample(Double(i)/5, x: 100, speed: 90) }
        XCTAssertNil(ReplayMotion.recoverSparseFixes(reversed, circuit: circuit))
    }

    func testContinuousCornerAtDifferentFrameRatesAndSeeks() throws {
        // A 40 m radius bend at 30 m/s. Rounded timestamps deliberately do
        // not line up with the display clock or the fitted control points.
        let samples = (0...24).map { i -> PositionSample in
            let t = Double(i)*0.25 + (i.isMultiple(of: 2) ? 0 : 0.028)
            let angle = 0.75*t - 1.5
            return PositionSample(time: t, latitude: 40*sin(angle)/111_320,
                                  longitude: -40*cos(angle)/111_320,
                                  heading: (360 + angle*180 / .pi).truncatingRemainder(dividingBy: 360),
                                  speedKPH: 108, gear: i < 8 ? 3 : 4)
        }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        func point(_ t: Double) -> SIMD2<Double> {
            let p = recording.position(at: t).point
            return SIMD2(p.longitude, p.latitude)*111_320
        }
        for fps in [30, 60, 120] {
            let dt = 1 / Double(fps)
            for tick in fps...5*fps {
                let t = Double(tick)*dt
                let p = point(t)
                let v = (point(t+dt)-point(t-dt))/(2*dt)
                let a = (point(t+dt)+point(t-dt)-2*p)/(dt*dt)
                XCTAssertEqual(hypot(p.x,p.y), 40, accuracy: 0.55)
                XCTAssertEqual(hypot(v.x,v.y), 30, accuracy: 0.6)
                XCTAssertLessThan(hypot(a.x,a.y), 30)
                XCTAssertEqual(try XCTUnwrap(recording.position(at: t).yawRate), 0.75, accuracy: 0.06)
            }
        }
        let first = recording.position(at: 2.015)
        _ = recording.position(at: 5.5)
        XCTAssertEqual(first.point, recording.position(at: 2.015).point)
        XCTAssertEqual(first.heading, recording.position(at: 2.015).heading)
        XCTAssertEqual(recording.position(at: 1.999).gear, 3)
        XCTAssertEqual(recording.position(at: 2).gear, 4)
    }

    func testAccelerationLimitBlendsAbruptChangesWithoutReversing() {
        let samples = (0...60).map { i -> PositionSample in
            let t = Double(i) / 10
            let x = 16*t + 28*max(0, t-2) - 28*max(0, t-4)
            return sample(t, x: x)
        }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        let dt = 1.0/120
        var lastVelocity = 16.0
        for tick in 1...720 {
            let t = Double(tick)*dt
            let velocity = (x(recording.position(at: t)) - x(recording.position(at: t-dt)))/dt
            XCTAssertGreaterThan(velocity, 0)
            let acceleration = (velocity-lastVelocity)/dt
            XCTAssertLessThan(acceleration, 19)
            XCTAssertGreaterThan(acceleration, -51)
            lastVelocity = velocity
        }
        XCTAssertEqual(x(recording.position(at: 6)), 152, accuracy: 0.0001)
    }

    func testIsolatedBackwardsFixIsRepairedOnlyForPlayback() throws {
        let samples = (0...30).map { i in
            sample(Double(i)/5, x: Double(i)*10 + (i == 12 ? 92 : 0))
        }
        let raw = DriverRecording(driver: driver, samples: samples)
        let fitted = raw.preparingMotion()
        XCTAssertEqual(x(raw.position(at: 2.4)), 212, accuracy: 0.001)
        XCTAssertEqual(fitted.samples[12].point, raw.samples[12].point)
        for frame in 0...360 {
            let time = Double(frame)/60
            let car = fitted.position(at: time)
            XCTAssertEqual(x(car), time*50, accuracy: 0.001)
            XCTAssertEqual(try XCTUnwrap(car.odometer), time*50, accuracy: 0.001)
            XCTAssertEqual(car.heading, 90, accuracy: 0.001)
        }
    }

    func testSustainedReversalAndStoppedFixAreNotOutliers() {
        let samples = [0, 10, 20, 30, 20, 10, 0].enumerated().map { i, d in
            sample(Double(i)/5, x: Double(d))
        }
        let reversal = DriverRecording(driver: driver, samples: samples).preparingMotion()
        XCTAssertEqual(x(reversal.position(at: 0.6)), 30, accuracy: 0.001)
        let stopped = DriverRecording(driver: driver, samples: [
            sample(0, x: 0), sample(0.2, x: 10), sample(0.4, x: 32, speed: 0),
            sample(0.6, x: 28), sample(0.8, x: 40), sample(1, x: 50)
        ]).preparingMotion()
        XCTAssertEqual(x(stopped.position(at: 0.4)), 32, accuracy: 0.001)
    }

    func testImpossibleJumpDoesNotAnimateThroughTheInfield() {
        let recording = DriverRecording(driver: driver, samples: [
            sample(0, x: 0), sample(0.25, x: 10), sample(0.5, x: 20),
            sample(0.75, x: 30), sample(1, x: 530), sample(1.25, x: 540)
        ]).preparingMotion()
        XCTAssertEqual(x(recording.position(at: 0.8)), 30, accuracy: 0.001)
        XCTAssertEqual(x(recording.position(at: 0.999)), 30, accuracy: 0.001)
        XCTAssertEqual(x(recording.position(at: 1)), 530, accuracy: 0.001)
        XCTAssertNil(recording.position(at: 0.9).yawRate)
    }

    func testBriefDropoutRequiresSupportingSpeedAndArchivedMotionMatches() throws {
        let times = [0.0, 0.2, 0.4, 0.6, 1.8, 2, 2.2, 2.4]
        let recording = DriverRecording(driver: driver, samples: times.map { sample($0, x: $0*50) }).preparingMotion()
        let archive = try XCTUnwrap(recording.motion?.archive)
        let restored = try XCTUnwrap(recording.restoringMotion(archive))
        XCTAssertNotNil(restored.position(at: 1.2).motionRange)
        XCTAssertEqual(x(restored.position(at: 1.2)), 60, accuracy: 0.001)
        let missingSpeed = DriverRecording(driver: driver, samples: times.map { sample($0, x: $0*50, speed: nil) })
        XCTAssertNil(missingSpeed.preparingMotion().position(at: 1.2).motionRange)
        let invalid = ReplayMotion.Archive(distances: archive.distances,
                                          runs: [.init(first: -1, last: 1, controls: Data())])
        XCTAssertNil(recording.restoringMotion(invalid))
    }

    func testYawRateWrapsNorthAndDoesNotInterpolateAcrossFeedGaps() throws {
        let values = [(0.0,358.0), (0.2,0.0), (0.4,2.0), (3.0,110.0), (3.2,106.0)]
        let samples = values.map { time, heading in
            PositionSample(time: time, latitude: time*0.0003, longitude: 0,
                           heading: heading, speedKPH: 120)
        }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        let early = try XCTUnwrap(recording.position(at: 0.2).yawRate)
        XCTAssertEqual(early, .pi/18, accuracy: 0.0001)
        XCTAssertNil(recording.position(at: 1.5).yawRate)
        XCTAssertEqual(try XCTUnwrap(recording.position(at: 3.1).yawRate), -.pi/9, accuracy: 0.0001)
        XCTAssertEqual(recording.position(at: 0.2).yawRate, early)
    }

    func testWheelPhaseFollowsDistanceAtStopsAndAfterSeeks() {
        let quarter = Double.pi * 0.359 / 2
        let recording = DriverRecording(driver: driver, samples: [
            sample(0, x: 0), sample(0.25, x: quarter, speed: 0),
            sample(0.5, x: quarter, speed: 0), sample(0.75, x: quarter*3),
            sample(1, x: quarter*5)
        ]).preparingMotion()
        for time in [0.25, 0.4, 1, 0.5, 0.25] {
            XCTAssertEqual(recording.position(at: time).wheelRoll, .pi/2, accuracy: 0.00001)
        }
        XCTAssertEqual(recording.position(at: 0).wheelRoll, 0)
        XCTAssertEqual(recording.position(at: 0.75).wheelRoll, .pi*1.5, accuracy: 0.00001)
    }

    func testConstantSpeedStaysLinearThroughSampleBoundariesAndEndpoints() {
        let samples = [0.0, 0.1, 0.35, 0.6, 1.0, 1.2, 1.7, 2.0].map { sample($0, x: $0 * 50) }
        let recording = DriverRecording(driver: driver, samples: samples).preparingMotion()
        for frame in 0...120 {
            let time = Double(frame) / 60
            XCTAssertEqual(x(recording.position(at: time)), time * 50, accuracy: 0.0001)
        }
        XCTAssertEqual(x(recording.position(at: -1)), 0, accuracy: 0.0001)
        XCTAssertEqual(x(recording.position(at: 3)), 100, accuracy: 0.0001)
    }

    func testUnevenLocationTimestampsDoNotCauseRepeatedSurges() {
        let samples = (0...40).map { index in
            sample(Double(index) * 0.25 + (index.isMultiple(of: 2) ? 0 : 0.08), x: Double(index) * 12.5)
        }
        let raw = DriverRecording(driver: driver, samples: samples)
        let smooth = raw.preparingMotion()
        func velocities(_ recording: DriverRecording) -> [Double] {
            (60..<540).map { frame in
                let time = Double(frame) / 60
                return (x(recording.position(at: time + 1 / 60.0)) - x(recording.position(at: time))) * 60
            }
        }
        func jitter(_ values: [Double]) -> Double {
            zip(values, values.dropFirst()).reduce(0) { $0 + abs($1.1 - $1.0) }
        }
        let filtered = velocities(smooth)
        XCTAssertLessThan(jitter(filtered), jitter(velocities(raw)) * 0.15)
        XCTAssertGreaterThan(filtered.min()!, 40)
        XCTAssertLessThan(filtered.max()!, 60)
        for time in stride(from: 0.0, through: 10, by: 0.05) {
            let a = raw.position(at: time), b = smooth.position(at: time)
            XCTAssertEqual(a.speedKPH, b.speedKPH)
            XCTAssertEqual(a.throttle, b.throttle)
            XCTAssertEqual(a.drs, b.drs)
            XCTAssertEqual(a.gear, b.gear)
            XCTAssertEqual(a.rpm, b.rpm)
            XCTAssertEqual(a.racePosition, b.racePosition)
            XCTAssertEqual(a.gapToLeader, b.gapToLeader)
        }
    }

    func testSmoothingFollowsRecordedCornersWithoutCuttingAcrossThem() {
        let recording = DriverRecording(driver: driver, samples: [
            sample(0, x: 0), sample(0.2, x: 10), sample(0.55, x: 20),
            sample(0.7, x: 20, y: 10), sample(1, x: 20, y: 20)
        ]).preparingMotion()
        for time in stride(from: 0.0, through: 1, by: 0.01) {
            let point = recording.position(at: time).point
            let x = point.longitude * 111_320, y = point.latitude * 111_320
            XCTAssertTrue(abs(y) < 0.0001 || abs(x - 20) < 0.0001)
            XCTAssertTrue((-0.0001...20.0001).contains(x))
            XCTAssertTrue((-0.0001...20.0001).contains(y))
        }
    }

    func testStopsAndFeedGapsRemainBoundaries() {
        let raw = DriverRecording(driver: driver, samples: [
            sample(0, x: 0), sample(0.2, x: 10), sample(0.5, x: 20),
            sample(0.8, x: 20), sample(1, x: 20),
            sample(1.2, x: 30), sample(1.5, x: 40),
            sample(5, x: 100), sample(5.2, x: 110), sample(5.5, x: 120)
        ])
        let smooth = raw.preparingMotion()
        for time in stride(from: 0.5, through: 1, by: 0.01) {
            XCTAssertEqual(x(smooth.position(at: time)), 20, accuracy: 0.0001)
        }
        for time in [0.0, 0.5, 1, 1.5, 2, 3, 4, 5, 5.5] {
            XCTAssertEqual(x(smooth.position(at: time)), x(raw.position(at: time)), accuracy: 0.0001)
        }
        // Approaching either side of a stop must not cause a position jump.
        XCTAssertEqual(x(smooth.position(at: 0.5 - 0.000001)), 20, accuracy: 0.001)
        XCTAssertEqual(x(smooth.position(at: 1 + 0.000001)), 20, accuracy: 0.001)
    }

    func testPlaybackIndexDoesNotChangeSavedData() throws {
        let raw = DriverRecording(driver: driver, samples: [sample(0, x: 0), sample(0.2, x: 10), sample(0.5, x: 20)])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        XCTAssertEqual(try encoder.encode(raw), try encoder.encode(raw.preparingMotion()))
    }

    @MainActor func testOpeningExistingDownloadPreparesMotionAndSeekingIsDeterministic() throws {
        let recording = DriverRecording(driver: driver, samples: (0...12).map { index in
            sample(Double(index) * 0.25 + (index.isMultiple(of: 2) ? 0 : 0.08), x: Double(index) * 12.5)
        })
        let replay = RaceReplay(version: 1, title: "Downloaded", circuit: [
            GeoPoint(latitude: 0, longitude: 0), GeoPoint(latitude: 0, longitude: 0.01),
            GeoPoint(latitude: 0.01, longitude: 0)
        ], recordings: [recording])
        let reopened = try JSONDecoder().decode(RaceReplay.self, from: JSONEncoder().encode(replay))
        let session = RaceSession()
        session.install(reopened, source: "OPENF1")
        session.time = 1.25
        let displayed = try XCTUnwrap(session.selectedPosition)
        XCTAssertGreaterThan(abs(x(displayed) - x(recording.position(at: 1.25))), 1)
        session.time = 0.5
        session.time = 1.25
        XCTAssertEqual(session.selectedPosition?.point, displayed.point)
        XCTAssertEqual(session.selectedPosition?.gapToLeader, recording.position(at: 1.25).gapToLeader)
        session.install(reopened, source: "SIMULATED")
        session.time = 1.25
        XCTAssertEqual(session.selectedPosition?.point, recording.position(at: 1.25).point)
    }

    func testSparseRecoveryPreservesObservedLateralRacingLineOffset() {
        // Straight 1200 m closed oval circuit; car drives 3.5 m right of centerline with frozen GPS.
        var circuit: [GeoPoint] = []
        for i in 0..<60 {
            circuit.append(GeoPoint(latitude: 0, longitude: Double(i) * 20.0 / 111_320.0))
        }
        for i in 0..<60 {
            circuit.append(GeoPoint(latitude: 200.0 / 111_320.0, longitude: Double(59 - i) * 20.0 / 111_320.0))
        }
        let speedMPS = 50.0
        let speedKPH = speedMPS * 3.6
        let lateralMeters = 3.5 // south of eastbound centerline (right side)
        var samples: [PositionSample] = []
        var heldX = 20.0
        for i in 0...72 { // 18 seconds at 4 Hz -> 900 m along straight
            let t = Double(i) * 0.25
            if i % 8 == 0 { heldX = 20.0 + t * speedMPS }
            samples.append(PositionSample(
                time: t,
                latitude: -lateralMeters / 111_320.0,
                longitude: heldX / 111_320.0,
                heading: 90,
                speedKPH: speedKPH
            ))
        }
        let recovered = ReplayMotion.recoverSparseFixes(samples, circuit: circuit)
        XCTAssertNotNil(recovered)
        if let recovered {
            // Mid-interval sample (was frozen) should advance smoothly along x AND stay ~3.5 m off centerline.
            let mid = recovered[20]
            XCTAssertEqual(mid.longitude * 111_320.0, 20.0 + 5.0 * speedMPS, accuracy: 2.0)
            XCTAssertEqual(mid.latitude * 111_320.0, -lateralMeters, accuracy: 0.25)
        }
    }
}
