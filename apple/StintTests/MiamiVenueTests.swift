import XCTest
import SceneKit
@testable import Stint

final class MiamiVenueTests: XCTestCase {
    private func sample() throws -> (MiamiRoad, [CarPosition]) {
        let road = try MiamiRoad()
        let cars = Grid2026.drivers.enumerated().map { i, driver in
            CarPosition(driver: driver, point: road.origin.offset(meters: Double(i)*7, bearing: 120),
                        heading: 120, speedKPH: 204, odometer: 300000 + Double(i)*7,
                        lateralOffset: i.isMultiple(of: 2) ? 0.8 : -0.8, rpm: 10600)
        }
        return (road,cars)
    }

    func testGantryCameraClearanceUsesMeasuredRoadArcAndWrapsAtLapSeam() throws {
        // A 140 m rectangle with a different reported lap length. The gantry is
        // halfway along the rising second edge, beyond both the grid and lamps.
        func load(_ line: [String: Float]) throws -> MiamiRoad {
            let folder = FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString + ".bundle", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let manifest: [String: Any] = [
                "stationCount": 4, "lapLengthMeters": 160, "startLine": line,
                "origin": ["latitude": 0, "longitude": 0, "latMetersPerDeg": 111000, "lonMetersPerDeg": 111000]
            ]
            try JSONSerialization.data(withJSONObject: manifest)
                .write(to: folder.appendingPathComponent("miami-track-manifest.json"))
            let road: [Float] = [0,-5,0,5,0, 46,0,34,0,1, 48,30,32,30,2, 0,35,0,25,3]
            let pit: [Float] = [0,0,-15,0, 15,0,-15,0, 30,0,-15,0]
            try road.withUnsafeBytes { Data($0) }.write(to: folder.appendingPathComponent("MiamiRoad.bin"))
            try pit.withUnsafeBytes { Data($0) }.write(to: folder.appendingPathComponent("MiamiPit.bin"))
            return try MiamiRoad(bundle: XCTUnwrap(Bundle(url: folder)))
        }
        let road = try load(["gridS": 20, "lightsS": 54, "gantryS": 55])
        let box = try XCTUnwrap(road.structures.boxes.first)
        XCTAssertEqual(box.center, SIMD2(40, 15))
        XCTAssertEqual(box.halfLength, 13.5)
        XCTAssertEqual(box.bottom, 7.05, accuracy: 0.001)
        XCTAssertTrue(box.contains(SIMD3(50, 8, 15)))
        XCTAssertFalse(box.contains(SIMD3(0, 8, 0)))
        XCTAssertEqual(road.controlLine, 0)
        XCTAssertEqual(try load(["gantryS": -7.5]).structures.boxes.first?.center, SIMD2(0, 7.5))
        XCTAssertEqual(try load([:]).structures.boxes.first?.center, .zero)
    }

    func testSuzukaCrossoverFollowsTheApproachOnBothDecksAfterSeeking() throws {
        let road = try MiamiRoad(circuit: .suzuka)
        func locate(_ x: Float, _ z: Float, _ heading: Double) -> MiamiPose {
            let point = road.shift(road.origin, by: SIMD3(x, 0, z))
            return road.locate(CarPosition(driver: Grid2026.drivers[0], point: point,
                                          heading: heading, speedKPH: 130, motionRange: 0...5500))
        }
        // OCO at 5415.5 s is slightly nearer the upper centreline in plan view.
        let under = locate(-216.764, 43.418, 348.72)
        let over = locate(-216.764, 43.418, 109.5)
        XCTAssertTrue(under.onCircuit && over.onCircuit)
        XCTAssertGreaterThan(over.position.y - under.position.y, 5.5)
        let approach = locate(-215.599, 49.23, 349.18)
        let exit = locate(-218.056, 37.133, 348.44)
        XCTAssertEqual(under.position.y, approach.position.y, accuracy: 0.2)
        XCTAssertEqual(under.position.y, exit.position.y, accuracy: 0.2)
        // HAM's fast trace cuts inside the surveyed approach at 561 s.
        for (x, z) in [(-225.097, 28.204), (-207.258, 32.495), (-189.374, 36.599),
                       (-171.458, 40.558), (-155.315, 44.045)] {
            let high = locate(Float(x), Float(z), 104)
            XCTAssertTrue(high.onCircuit && !high.inPit)
            XCTAssertGreaterThan(high.position.y - under.position.y, 5)
            XCTAssertTrue(road.structures.decks.contains {
                $0.contains(high.station, margin: 30, count: road.stations.count)
            })
        }
        XCTAssertEqual(locate(-216.764, 43.418, 348.72).position, under.position)
    }

    func testPlacedMotionSmoothsLaneChangesAcrossStartLineAndSeeks() throws {
        let road = try MiamiRoad()
        let driver = Grid2026.drivers[0]
        func cars(at time: Double) -> [CarPosition] {
            let point = road.origin.offset(meters: (time-4)*30, bearing: 120)
            return [CarPosition(driver: driver, point: point, heading: 120, speedKPH: 108,
                                motionRange: 0...8, lateralOffset: time < 4 ? -1 : 1)]
        }
        var motion = MiamiMotion()
        func pose(_ t: Double) -> MiamiPose {
            motion.poses(at: t, road: road, sample: cars(at:))[0]
        }
        let reference = pose(4).position
        let view = try XCTUnwrap(pose(4).cameraMotion)
        _ = pose(7.4)
        let frames = (180...300).map { pose(Double($0)/60) }
        XCTAssertTrue(frames.allSatisfy { $0.fittedPosition != nil && $0.onCircuit })
        XCTAssertEqual(frames[60].position, reference)
        for i in 1..<(frames.count-1) {
            let step = frames[i].position - frames[i-1].position
            let next = frames[i+1].position - frames[i].position
            XCTAssertLessThan(simd_length(next-step)*3600, 56)
            XCTAssertEqual(simd_length(step)*60, 30, accuracy: 3)
        }
        XCTAssertEqual(pose(4).position, reference)
        XCTAssertEqual(pose(4).cameraMotion, view)
        XCTAssertNil(pose(0.01).fittedPosition)
        let stationary = CarPosition(driver: driver, point: road.origin, heading: 120, speedKPH: 0)
        let stopped = motion.poses(at: 4, road: road) { _ in [stationary] }
        XCTAssertEqual(stopped[0].position, road.locate(stationary).position)
        XCTAssertNil(stopped[0].fittedPosition)
    }

    func testSplineRejectsAnOffCircuitNeighbourAndRecoversAfterSeek() throws {
        let road = try MiamiRoad()
        let driver = Grid2026.drivers[0]
        let offRoad = road.origin.offset(meters: 20_000, bearing: 0)
        // At this time the four 6 Hz control points are ticks 23 through 26.
        // The recording is continuous, but one fix has no projected road height.
        let t = 24.5 / 6.0
        for missing in 23...26 {
            var motion = MiamiMotion()
            func sample(_ time: Double) -> [CarPosition] {
                let point = abs(time*6 - Double(missing)) < 0.00001
                    ? offRoad : road.origin.offset(meters: (time-4)*30, bearing: 120)
                return [CarPosition(driver: driver, point: point, heading: 120,
                                    speedKPH: 108, motionRange: 0...8)]
            }
            func pose(_ time: Double) -> MiamiPose {
                motion.poses(at: time, road: road, sample: sample)[0]
            }
            XCTAssertFalse(road.locate(sample(Double(missing)/6)[0]).onCircuit)
            let expected = road.locate(sample(t)[0])
            XCTAssertTrue(expected.onCircuit)
            let car = pose(t)
            XCTAssertEqual(car.position, expected.position)
            XCTAssertNil(car.fittedPosition)
            XCTAssertNil(car.fittedAcceleration)
            XCTAssertNil(car.cameraMotion)
            XCTAssertNotNil(pose(5).fittedPosition)
            XCTAssertEqual(pose(t).position, car.position)
        }
    }

    func testYasTunnelAndBridgeSelectDifferentHeightsAtTheSameFix() throws {
        let road = try MiamiRoad(circuit: .yasmarina)
        let crossing = road.pit[233]
        let point = road.shift(road.origin, by: crossing)
        func pose(along tangent: SIMD3<Float>) -> MiamiPose {
            let bearing = Double(atan2(tangent.x, -tangent.z)) * 180 / .pi
            return road.locate(CarPosition(driver: Grid2026.drivers[0], point: point, heading: bearing,
                                           speedKPH: 72, motionRange: 0...10))
        }
        let exit = pose(along: road.pit[234] - road.pit[232])
        let main = pose(along: road.stations[211].center - road.stations[209].center)
        XCTAssertTrue(exit.inPit)
        XCTAssertFalse(main.inPit)
        XCTAssertEqual(exit.position.y, crossing.y + 0.012, accuracy: 0.02)
        XCTAssertGreaterThan(main.position.y - exit.position.y, 6)
    }

    func testZandvoortRejectsAnIsolatedPitFixAndKeepsAnActualExit() throws {
        let road = try MiamiRoad(circuit: .zandvoort)
        func cars(_ t: Double, inLane: Bool) -> [CarPosition] {
            let main = min(245, max(165, 208 + Int((t-5)*15)))
            let lane = min(230, max(180, 210 + Int((t-5)*10)))
            let point = inLane || abs(t-5) < 0.1 ? road.pit[lane] : road.stations[main].center
            return [CarPosition(driver: Grid2026.drivers[0], point: road.shift(road.origin, by: point),
                                heading: 170, speedKPH: 108, motionRange: 0...10)]
        }
        let isolated = road.locate(cars(5, inLane: false)[0])
        XCTAssertTrue(isolated.inPit)
        var passing = MiamiMotion()
        func pose(_ t: Double) -> MiamiPose {
            passing.poses(at: t, road: road) { cars($0, inLane: false) }[0]
        }
        let main = pose(5)
        XCTAssertFalse(main.inPit)
        XCTAssertTrue(main.onCircuit)
        for tick in 295...305 {
            XCTAssertFalse(pose(Double(tick)/60).inPit)
        }
        _ = pose(7)
        XCTAssertEqual(pose(5).position, main.position)
        var exiting = MiamiMotion()
        XCTAssertTrue(exiting.poses(at: 5, road: road) { cars($0, inLane: true) }[0].inPit)
    }

    func testSpaLatePitFixFollowsTheEntryRampAfterSeek() throws {
        let road = try MiamiRoad(circuit: .spafrancorchamps)
        // A main-track trace until the first confirmed fix far down the ramp.
        func car(_ time: Double, enters: Bool) -> [CarPosition] {
            let track = min(3400, max(3250, 3313 + Int((time-5)*7)))
            let pit = min(70, max(38, 38 + Int((time-10)*6)))
            let inLane = time >= 10 && enters
            let point = inLane ? road.pit[pit] : road.stations[track].center
            let next = inLane ? road.pit[pit+1] : road.stations[track+1].center
            let bearing = Double(atan2(next.x-point.x, point.z-next.z)) * 180 / .pi
            return [CarPosition(driver: Grid2026.drivers[0], point: road.shift(road.origin, by: point),
                                heading: bearing, speedKPH: 72, motionRange: 0...20)]
        }
        var motion = MiamiMotion()
        func sample(_ t: Double) -> MiamiPose {
            motion.poses(at: t, road: road) { car($0, enters: true) }[0]
        }
        let middle = sample(8)
        XCTAssertTrue(middle.inPit)
        let projected = try XCTUnwrap(road.nearestPit(middle.position))
        XCTAssertLessThan(projected.distance2, 0.25)
        XCTAssertEqual(middle.position.y, projected.point.y + 0.012, accuracy: 0.02)
        _ = sample(15)
        XCTAssertEqual(sample(8).position, middle.position)
        var through = MiamiMotion()
        XCTAssertFalse(through.poses(at: 8, road: road) { car($0, enters: false) }[0].inPit)
    }

    func testVenueIncludesTrackAndInstancedScenery() throws {
        let scene = try MiamiVenue.load()
        for name in [
            "Permanent_Track_Asphalt", "Permanent_Track_Kerbs_A", "Permanent_Track_PitLane",
            "Permanent_Terrain_Ground", "Temporary_Spectators",
            "Permanent_Miami_HardRockStadium_Roof", "Permanent_Miami_HardRockStadium_Spires",
            "Permanent_Miami_ElevatedHighways", "Temporary_Miami_MarinaWater",
            "Palm", "Island", "Lamp"
        ] {
            XCTAssertNotNil(scene.rootNode.childNode(withName: name, recursively: false), name)
        }
        let palms = scene.rootNode.childNodes.filter { $0.name == "Palm" }
        XCTAssertGreaterThan(palms.count, 5)
        XCTAssertTrue(palms.first?.childNodes.first?.geometry === palms.last?.childNodes.first?.geometry)
        let track = scene.rootNode.childNode(withName: "Permanent_Track_Asphalt", recursively: false)
        let surface = try XCTUnwrap(track?.childNodes.first?.geometry?.firstMaterial)
        XCTAssertNotNil(surface.multiply.contents)
        let pit = scene.rootNode.childNode(withName: "Permanent_Track_PitLane", recursively: false)
        XCTAssertFalse(pit?.childNodes.first?.geometry?.firstMaterial === surface)
        let cockpit = try XCTUnwrap(scene.rootNode.childNode(withName: "MiamiCockpit", recursively: false))
        XCTAssertTrue(cockpit.isHidden)
        XCTAssertEqual(cockpit.childNodes.count, 6)
        XCTAssertNotNil(cockpit.childNodes.first?.geometry?.firstMaterial?.normal.contents)
    }

    func testHeadingAndTurnResponseAreIndependentOfLateralPlacement() throws {
        let (road, cars) = try sample()
        let basis = cars[0]
        func frame(_ heading: Double, rate: Float, camera: MiamiCamera = .chase,
                   speed: Double = 125, playing: Bool = true, reduce: Bool = false) throws -> MiamiFrame {
            let car = CarPosition(driver: basis.driver, point: basis.point, heading: heading,
                                  speedKPH: speed, yawRate: rate, lateralOffset: 1)
            return try XCTUnwrap(MiamiFrame(road: road, positions: [car], selectedID: car.id,
                                            camera: camera, daylight: true, playing: playing, reduceMotion: reduce))
        }
        let left = try frame(109, rate: -0.8)
        let right = try frame(132, rate: 0.8)
        XCTAssertGreaterThan(right.selected.yaw - left.selected.yaw, 0.35)
        XCTAssertEqual(left.selected.position, right.selected.position)
        XCTAssertLessThan(simd_dot(left.eye-left.selected.position, left.selected.right), -0.8)
        XCTAssertGreaterThan(simd_dot(right.eye-right.selected.position, right.selected.right), 0.8)
        XCTAssertLessThan(right.selected.steering, 0)
        XCTAssertGreaterThan(left.selected.steering, 0)
        XCTAssertEqual(try frame(109, rate: -0.8).eye, left.eye)
        let on = try frame(132, rate: 0.8, camera: .onboard)
        XCTAssertEqual(simd_dot(on.eye-on.selected.position, on.selected.right), 0, accuracy: 0.0001)
        let reduced = try frame(132, rate: 0.8, reduce: true)
        XCTAssertEqual(simd_dot(reduced.eye-reduced.selected.position, reduced.selected.right), 0, accuracy: 0.0001)
        XCTAssertEqual(reduced.shutter, .zero)
        XCTAssertEqual(try frame(132, rate: 0.8, playing: false).shutter, .zero)
        XCTAssertEqual(try frame(132, rate: 0, speed: 0).shutter, .zero)
        XCTAssertGreaterThan(try frame(132, rate: 0.8, speed: 320).shutter.z, right.shutter.z)
    }

    func testPitLaneAndOffCircuitFixesDoNotSnapOntoRacingLine() throws {
        let road = try MiamiRoad()
        let pit = road.pit[road.pit.count/2]
        let vehicle = Grid2026.drivers[0]
        let point = GeoPoint(latitude: road.origin.latitude-Double(pit.z)/110787.366,
                             longitude: road.origin.longitude+Double(pit.x)/100152.365)
        let car = CarPosition(driver: vehicle, point: point, heading: 120, speedKPH: 80)
        let pose = road.locate(car)
        XCTAssertTrue(pose.inPit)
        XCTAssertLessThan(simd_distance(pose.position,pit),0.5)
        let away = CarPosition(driver: vehicle, point: point.offset(meters: 3000, bearing: 0),
                               heading: 0, speedKPH: 0)
        let frame = try XCTUnwrap(MiamiFrame(road: road,positions: [away],selectedID: vehicle.id,
                                            camera: .chase, daylight: true))
        XCTAssertTrue(frame.cars.isEmpty)
        XCTAssertGreaterThan(simd_distance(frame.eye,road.stations[0].center),1000)
    }

    func testAllCamerasAndDriverChangesUseSamePositions() throws {
        let (road,cars) = try sample()
        let expected = road.place(cars)
        XCTAssertGreaterThan(road.stations.count, 2600)
        for mode in MiamiCamera.allCases {
            for driver in cars {
                let frame = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: driver.id, camera: mode, daylight: true))
                XCTAssertEqual(frame.selected.id, driver.id)
                XCTAssertEqual(frame.cars.map(\.position), expected.map(\.position))
                XCTAssertTrue(simd_length(frame.eye-frame.target).isFinite)
                XCTAssertGreaterThan(simd_length(frame.eye-frame.target),1)
                XCTAssertGreaterThan(frame.eye.y,frame.selected.position.y)
            }
        }
        XCTAssertNil(MiamiFrame(road: road, positions: [], selectedID: nil, camera: .chase, daylight: true))
    }

    func testRearCamerasKeepTheSameFramingAcrossLaneChanges() throws {
        let (road, cars) = try sample()
        for camera in [MiamiCamera.chase, .rearQuarter] {
            let first = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: "NOR", camera: camera, daylight: true))
            var shifted = cars
            shifted[0].lateralOffset += 1
            let second = try XCTUnwrap(MiamiFrame(road: road, positions: shifted, selectedID: "NOR", camera: camera, daylight: true))
            XCTAssertGreaterThan(simd_distance(first.selected.position,second.selected.position), 0.5)
            XCTAssertLessThan(simd_distance(first.eye-first.selected.position, second.eye-second.selected.position), 0.001)
            XCTAssertLessThan(simd_distance(first.target-first.eye, second.target-second.eye), 0.001)
        }
    }

    func testUnrealBridgePublishesCurrentCameraAndAllCars() throws {
        let (road,cars) = try sample()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let packet = try MiamiBuffer(at: url, bytes: 4096)
        let frame = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: "LEC", camera: .onboard, daylight: true))
        let weather = WeatherSample(time: 18, airTemperature: 24, trackTemperature: 32,
                                    humidity: 86, pressure: 1009, windSpeed: 7, windDirection: 90, rainfall: 0.6)
        let air = ReplayAtmosphere(time: 18, weather: weather, override: .overcast, daylight: true)
        frame.publish(to: packet, sequence: 192, refresh: 144, wetness: air.rain, atmosphere: air)
        let read = try FileHandle(forReadingFrom: url)
        try read.read(upToCount: 4096)?.withUnsafeBytes { bytes in
            let words = bytes.bindMemory(to: UInt32.self)
            XCTAssertEqual(Float(bitPattern: words[999]), frame.shutter.z)
            XCTAssertGreaterThan(frame.shutter.z, 0)
            XCTAssertEqual(words[0],0x53544e32)
            XCTAssertEqual(words[1],192)
            XCTAssertEqual(words[1001],120)
            XCTAssertEqual(Float(bitPattern: words[1005]),0.6)
            XCTAssertEqual(Float(bitPattern: words[1006]),18)
            XCTAssertEqual(Float(bitPattern: words[1007]),0.82)
            XCTAssertEqual(Float(bitPattern: words[1008]),-7,accuracy: 0.001)
            XCTAssertEqual(Float(bitPattern: words[1009]),0,accuracy: 0.001)
            XCTAssertEqual(words[1022],1)
            XCTAssertEqual(words[2],22)
            XCTAssertEqual(Float(bitPattern: words[4]), frame.eye.x)
            XCTAssertEqual(Float(bitPattern: words[10]),frame.fieldOfView)
            XCTAssertEqual(words[11],0x014C4543) // Onboard, LEC
            XCTAssertEqual(words[12],0x4E4F52)
            for (i, car) in frame.cars.enumerated() {
                let forces = words[1010+i/2] >> (16*(i%2))
                let dive = Float(Int8(truncatingIfNeeded: forces))/127
                let roll = Float(Int8(truncatingIfNeeded: forces >> 8))/127
                XCTAssertEqual(dive,car.chassisLoad.x,accuracy: 0.004)
                XCTAssertEqual(roll,car.chassisLoad.y,accuracy: 0.004)
                let base = 12 + i*9
                XCTAssertEqual(Float(bitPattern: words[base+4]), car.yaw)
                XCTAssertEqual(Float(bitPattern: words[base+6]), cars[i].wheelRoll)
                XCTAssertEqual(Float(bitPattern: words[base+7]), Float(-car.steering))
                XCTAssertEqual(Float(bitPattern: words[base+8]), 204.0/3.6, accuracy: 0.001)
            }
        }
    }

    func testStartSignalUsesItsOwnPresentationBitAcrossSeeks() throws {
        let (road, cars) = try sample()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let packet = try MiamiBuffer(at: url, bytes: 4096)
        let frame = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: "LEC",
                                              camera: .onboard, daylight: true))
        for (index, flags) in [UInt32(3), 1, 0, 2, 0].enumerated() {
            let air = ReplayAtmosphere(time: 0.1, daylight: (flags & 1) != 0)
            XCTAssertTrue(frame.publish(to: packet, sequence: UInt32(index + 1), wetness: index < 3 ? 1 : 0,
                                        atmosphere: air, startingReds: (flags & 2) != 0))
            XCTAssertTrue(packet.access { XCTAssertEqual($0[1022], flags) })
        }
    }

    func testStereoFieldIsBoundedAndRespondsToPassingRival() throws {
        let (road,cars) = try sample()
        let frame = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: "NOR", camera: .chase, daylight: true))
        var ambience = RaceAmbience()
        var left = [Float](repeating: 0, count: 4096)
        var right = left
        left.withUnsafeMutableBufferPointer { a in
            right.withUnsafeMutableBufferPointer { b in
                ambience.mix(RaceAmbience.controls(for: frame), left: a, right: b)
            }
        }
        XCTAssertTrue((left+right).allSatisfy { $0.isFinite && abs($0) <= 1 })
        XCTAssertNotEqual(left,right)
        XCTAssertGreaterThan(left.map(abs).max() ?? 0, 0.01)
    }

    func testWetRoadMixRespondsToSpeedAndPreservesStereoHeadroom() {
        func mix(_ speed: UInt64, _ rain: Float, _ input: Float = 0) -> [Float] {
            var track = RaceAmbience()
            var left = [Float](repeating: input, count: 4800)
            var right = left
            left.withUnsafeMutableBufferPointer { a in
                right.withUnsafeMutableBufferPointer { b in
                    track.mix(speed, left: a, right: b, rain: rain)
                }
            }
            return left+right
        }
        XCTAssertEqual(mix(0,0),mix(0,1))
        XCTAssertNotEqual(mix(255,0),mix(255,1))
        let loud = mix(255,1,2)
        XCTAssertTrue(loud.allSatisfy { $0.isFinite && abs($0) < 0.956 })
        XCTAssertGreaterThan(loud.max() ?? 0, 0.8)
    }

    func testStreetReflectionsFollowPortalsAndResetWithoutReplayingATail() throws {
        let road = try MiamiRoad(circuit: .monaco)
        func controls(_ station: Int, _ camera: MiamiCamera = .chase) throws -> UInt64 {
            let p = road.stations[station].center
            let point = GeoPoint(latitude: road.origin.latitude-Double(p.z)/111107.067,
                                 longitude: road.origin.longitude+Double(p.x)/80562.48)
            let car = CarPosition(driver: Grid2026.drivers[0], point: point, heading: 0, speedKPH: 204)
            let frame = try XCTUnwrap(MiamiFrame(road: road, positions: [car], selectedID: car.driver.id,
                                                  camera: camera, daylight: true))
            return RaceAmbience.controls(for: frame)
        }
        let tunnel = try XCTUnwrap(road.acoustics?.covers.first)
        XCTAssertEqual(tunnel.count, 2)
        let mid = (tunnel[0] + tunnel[1]) / 2
        let approach = try controls(tunnel[0] - 10)
        let entry = try controls(tunnel[0] + 6)
        let covered = try controls(mid)
        let exit = try controls(tunnel[1] + 10)
        XCTAssertEqual((approach >> 25) & 31, 0)
        XCTAssertTrue((1...30).contains((entry >> 25) & 31))
        XCTAssertEqual((covered >> 25) & 31, 31)
        XCTAssertEqual((exit >> 25) & 31, 0)
        XCTAssertEqual(try controls(mid, .onboard) ^ covered, 1 << 31)

        var mix = RaceAmbience()
        func render(_ impulse: Float) -> [Float] {
            var left = [Float](repeating: 0, count: 9000)
            var right = left
            left[0] = impulse
            left.withUnsafeMutableBufferPointer { l in
                right.withUnsafeMutableBufferPointer { r in
                    // Exclude wind, audience, brakes and passing cars.
                    mix.mix(covered & (0x7f << 25), left: l, right: r)
                }
            }
            return right
        }
        let response = render(0.7)
        XCTAssertGreaterThan(response[1283], 0.03)
        XCTAssertGreaterThan(response[3593], 0.01)
        mix.reset()
        XCTAssertTrue(render(0).allSatisfy { $0 == 0 })
    }

    func testSkidContactFollowsDistanceAndClearsOnTheNextPacket() throws {
        let road = try MiamiRoad()
        func vehicle(_ point: SIMD3<Float>, speed: Double = 326) -> CarPosition {
            let fix = GeoPoint(latitude: road.origin.latitude-Double(point.z)/110787.366,
                               longitude: road.origin.longitude+Double(point.x)/100152.365)
            return CarPosition(driver: Grid2026.drivers[0], point: fix, heading: 0, speedKPH: speed)
        }
        func frame(_ car: CarPosition, _ camera: MiamiCamera = .chase) throws -> MiamiFrame {
            try XCTUnwrap(MiamiFrame(road: road, positions: [car], selectedID: car.id, camera: camera, daylight: true))
        }
        let straight = road.stations[1405].center
        var car = vehicle(straight)
        XCTAssertTrue(try frame(car).sparks.isEmpty)
        let distance = try XCTUnwrap((300000...300104).first { d in
            car.odometer = Double(d)
            let pose = road.locate(car)
            return (SkidContact(pose)?.scrape ?? 0) > 0.4
        })
        let burst = try frame(car)
        let particles = burst.sparks
        XCTAssertFalse(particles.isEmpty)
        XCTAssertLessThanOrEqual(particles.count, SkidSpark.limit)
        for spark in particles {
            XCTAssertLessThan(simd_dot(spark.end - burst.selected.position, burst.selected.forward), -1.7)
            XCTAssertGreaterThan(spark.diameter, 0)
            XCTAssertTrue((0...1).contains(spark.heat))
        }
        XCTAssertTrue(try frame(car, .onboard).sparks.isEmpty)
        XCTAssertGreaterThan(RaceAmbience.controls(for: burst) >> 59, 0)
        car.odometer = Double(distance + 2)
        XCTAssertNotEqual(try frame(car).sparks, particles)
        car.odometer = Double(distance)
        XCTAssertEqual(try frame(car, .rearQuarter).sparks, particles)
        car.brake = 1
        let braking = try frame(car)
        XCTAssertTrue(braking.sparks.isEmpty)
        // Locate an actual corner even when the road has been resampled or rolled.
        let corner = try XCTUnwrap((12..<(road.stations.count-12)).first { i in
            let center = road.stations[i].center
            let incoming = simd_normalize(center - road.stations[i-12].center)
            let outgoing = simd_normalize(road.stations[i+12].center - center)
            return simd_dot(incoming, outgoing) < 0.9
        })
        for var other in [vehicle(straight, speed: 185), vehicle(road.pit[road.pit.count/2]),
                          vehicle(road.stations[corner].center)] {
            other.odometer = Double(distance)
            XCTAssertTrue(try frame(other).sparks.isEmpty)
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let buffer = try MiamiBuffer(at: url, bytes: 4096)
        XCTAssertTrue(burst.publish(to: buffer, sequence: 1))
        buffer.access { words in
            XCTAssertEqual(Int(words[228]), particles.count)
            XCTAssertEqual(Float(bitPattern: words[229]), particles.first?.start.x)
        }
        XCTAssertTrue(braking.publish(to: buffer, sequence: 2))
        buffer.access { XCTAssertEqual($0[228], 0) }
    }

    func testMonacoVenueRoadPitCamerasAndSceneKitLoad() throws {
        let road = try MiamiRoad(circuit: .monaco)
        XCTAssertEqual(road.circuit, .monaco)
        XCTAssertGreaterThan(road.stations.count, 1600)
        let elevations = road.stations.map(\.center.y)
        let span = (elevations.max() ?? 0) - (elevations.min() ?? 0)
        XCTAssertGreaterThan(span, 35.0)
        // Check the mapped pit length and continuity independently of sampling rate.
        let gaps = zip(road.pit, road.pit.dropFirst()).map { simd_distance($0, $1) }
        XCTAssertEqual(gaps.reduce(0, +), 356.9, accuracy: 2)
        XCTAssertLessThan(try XCTUnwrap(gaps.max()), 3.2)

        let cars = Grid2026.drivers.enumerated().map { i, driver in
            let st = road.stations[(i * 4) % road.stations.count].center
            let point = GeoPoint(
                latitude: road.origin.latitude - Double(st.z) / 111110.0,
                longitude: road.origin.longitude + Double(st.x) / (111320.0 * cos(road.origin.latitude * .pi / 180))
            )
            return CarPosition(driver: driver, point: point, heading: 0, speedKPH: 190, odometer: 200000 + Double(i) * 8, rpm: 10400)
        }
        for mode in MiamiCamera.allCases {
            let frame = try XCTUnwrap(MiamiFrame(road: road, positions: cars, selectedID: "LEC", camera: mode, daylight: true))
            XCTAssertEqual(frame.circuit, .monaco)
            XCTAssertEqual(frame.selected.id, "LEC")
            XCTAssertTrue(simd_length(frame.eye - frame.target).isFinite)
            XCTAssertGreaterThan(frame.eye.y, frame.selected.position.y)
        }

        let scene = try MiamiVenue.load(circuit: .monaco)
        for name in [
            "Permanent_Track_Asphalt", "Permanent_Track_Kerbs_A", "Permanent_Track_PitLane",
            "Permanent_Terrain_Ground", "Permanent_Monaco_Tunnel", "Permanent_Monaco_TunnelLights",
            "Permanent_Buildings_BelleEpoque", "Permanent_Roofs", "Temporary_Spectators",
            "Temporary_Monaco_Superyachts_Hull", "Permanent_Water", "Permanent_Monaco_SwimmingPool", "Lamp"
        ] {
            XCTAssertNotNil(scene.rootNode.childNode(withName: name, recursively: false), name)
        }
        let track = scene.rootNode.childNode(withName: "Permanent_Track_Asphalt", recursively: false)
        let surface = try XCTUnwrap(track?.childNodes.first?.geometry?.firstMaterial)
        XCTAssertNotNil(surface.multiply.contents)
    }

    func testAll23Season2026VenuesLoadRoadPitAndBroadcastCameras() throws {
        XCTAssertEqual(VenueCircuit.allCases.count, 23)
        for circuit in VenueCircuit.allCases {
            XCTAssertEqual(VenueCircuit.supporting(circuit.rawValue), circuit, "Missing bundled manifest/road for \(circuit.rawValue)")
            let road = try MiamiRoad(circuit: circuit)
            XCTAssertEqual(road.circuit, circuit)
            let profile = try XCTUnwrap(road.acoustics)
            XCTAssertEqual(profile.stations, road.stations.count)
            XCTAssertEqual(profile.crowd.count, (profile.stations+4)/5)
            XCTAssertNotEqual(profile.crowd.min(), profile.crowd.max())
            XCTAssertGreaterThan(road.stations.count, 1600, "\(circuit.rawValue) station count too low")
            XCTAssertGreaterThan(road.lapLengthMeters, 3200, "\(circuit.rawValue) lap length too short")
            XCTAssertLessThan(road.lapLengthMeters, 7200, "\(circuit.rawValue) lap length too long")
            XCTAssertGreaterThan(road.pit.count, 50, "\(circuit.rawValue) pit lane missing")
            XCTAssertGreaterThanOrEqual(road.broadcastCameras.count, 6, "\(circuit.rawValue) broadcast cameras missing")

            let st = road.stations[0].center
            let point = GeoPoint(
                latitude: road.origin.latitude - Double(st.z) / 111110.0,
                longitude: road.origin.longitude + Double(st.x) / (111320.0 * cos(road.origin.latitude * .pi / 180))
            )
            let car = CarPosition(driver: Grid2026.drivers[0], point: point, heading: 0, speedKPH: 240, odometer: 50000, rpm: 11200)
            for mode in MiamiCamera.allCases {
                let frame = try XCTUnwrap(
                    MiamiFrame(road: road, positions: [car], selectedID: car.driver.id, camera: mode, daylight: !circuit.isNightRace),
                    "\(circuit.rawValue) failed in camera \(mode)"
                )
                XCTAssertEqual(frame.circuit, circuit)
                XCTAssertTrue(simd_length(frame.eye - frame.target).isFinite)
            }
        }
    }
}
