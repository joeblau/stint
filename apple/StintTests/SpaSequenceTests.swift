import XCTest
import simd
@testable import Stint

final class SpaSequenceTests: XCTestCase {
    private func sample() throws -> (MiamiRoad, [MiamiPose]) {
        let road = try MiamiRoad(circuit: .spafrancorchamps)
        let positions = Grid2026.drivers.prefix(4).enumerated().map { i, driver in
            CarPosition(driver: driver, point: road.shift(road.origin, by: road.stations[510+i*6].center),
                        heading: 90, speedKPH: 276, rpm: 11200)
        }
        let poses = road.place(positions)
        XCTAssertTrue(poses.allSatisfy { $0.onCircuit && !$0.inPit })
        return (road, poses)
    }

    func testAllCutsIncludingSeeksAndReturnToFullField() throws {
        let (road, poses) = try sample()
        func frame(_ time: Double?, _ id: String = "NOR", reduced: Bool = false, playing: Bool = true) throws -> MiamiFrame {
            try XCTUnwrap(MiamiFrame(road: road, poses: poses, selectedID: id, camera: .chase,
                                     daylight: true, playing: playing, reduceMotion: reduced, film: time == nil ? nil : .spa, time: time ?? 0))
        }
        let first = try frame(15.25)
        let shots: [(Double, UInt32)] = [(14,5), (16.5,2), (18.5,1), (26.5,8), (29,9), (32.4,2), (35.2,11), (38.9,12)]
        for (time, code) in shots {
            let shot = try frame(time)
            XCTAssertEqual(shot.shotCode, code)
            XCTAssertEqual(shot.cars.map(\.id), ["NOR", "PIA"])
            XCTAssertGreaterThan(simd_distance(shot.target, shot.eye), 1)
            XCTAssertTrue(shot.roll.isFinite)
            XCTAssertEqual(shot.selected.position, first.selected.position)
        }
        for ordinary in try [frame(nil), frame(13.999), frame(44), frame(23, "LEC")] {
            XCTAssertNil(ordinary.shotCode)
            XCTAssertEqual(ordinary.roll, -ordinary.selected.bank * 180 / .pi, accuracy: 0.001)
            XCTAssertEqual(ordinary.cars.map(\.id), poses.map(\.id))
        }
        let reduced = try frame(24, reduced: true)
        XCTAssertNil(reduced.shotCode)
        XCTAssertEqual(reduced.roll, 0)
        XCTAssertEqual(reduced.cars.map(\.id), poses.map(\.id))
        let paused = try frame(15.25, playing: false)
        XCTAssertEqual(paused.eye, first.eye)
        XCTAssertEqual(paused.target, first.target)
        XCTAssertEqual(paused.shutter, .zero)
    }

    func testCameraPacketRestoresTrackBankAfterReturningToManual() throws {
        let (road, poses) = try sample()
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: path) }
        let buffer = try MiamiBuffer(at: path, bytes: 4096)
        for time in [14.0, 44] {
            let view = try XCTUnwrap(MiamiFrame(road: road, poses: poses, selectedID: "NOR", camera: .chase,
                                                 daylight: true, playing: true, reduceMotion: false, film: .spa, time: time))
            XCTAssertTrue(view.publish(to: buffer, sequence: 1))
            XCTAssertTrue(buffer.access { words in
                XCTAssertEqual(words[11] >> 24, time == 14 ? 5 : 0)
                let roll = time == 14 ? -2.1 : -view.selected.bank * 180 / .pi
                XCTAssertEqual(Float(bitPattern: words[1023]), roll, accuracy: 0.001)
            })
        }
    }

    func testPropagationAndLimiterAndNoOldSoundAfterSeek() throws {
        let (road, poses) = try sample()
        let frame = try XCTUnwrap(MiamiFrame(road: road, poses: poses, selectedID: "NOR", camera: .chase,
                                            daylight: true, playing: true, reduceMotion: false, film: .spa, time: 33))
        let mic = RaceAmbience.filmControls(for: frame)
        XCTAssertGreaterThan(mic & 65535, 0)
        var mix = RaceAmbience()
        func render(_ value: Float) -> [Float] {
            var left = [Float](repeating: value, count: 70000)
            var right = left
            left.withUnsafeMutableBufferPointer { a in
                right.withUnsafeMutableBufferPointer { b in mix.mix(0, left: a, right: b, microphone: mic) }
            }
            return left + right
        }
        let sound = render(1.2)
        XCTAssertTrue(sound.allSatisfy { $0.isFinite && abs($0) < 1 })
        XCTAssertNotEqual(sound[69999], sound.last)
        mix.reset()
        XCTAssertTrue(render(0).allSatisfy { $0 == 0 })
    }
}

final class CircuitFilmTests: XCTestCase {
    func testReserveDriversUseVacantTeamModelsWithoutChangingTelemetryIDs() throws {
        func entrant(_ id: String, _ team: String) -> Driver {
            Driver(id: id, name: id, number: 0, color: "#123456", team: team)
        }
        let replacements = [entrant("LAW", "Red Bull Racing"), entrant("TSU", "Racing Bulls"),
                            entrant("CAM", "Haas F1 Team")]
        let full = Grid2026.drivers.filter { !["LAW","HAD","OCO"].contains($0.id) } + replacements
        let aliases = Grid2026.modelAliases(for: full)
        XCTAssertEqual(aliases, ["LAW":"HAD", "TSU":"LAW", "CAM":"OCO"])
        XCTAssertEqual(aliases, Grid2026.modelAliases(for: full.reversed()))
        XCTAssertTrue(Grid2026.modelAliases(for: Grid2026.drivers).isEmpty)
        XCTAssertEqual(Set(full.map { aliases[$0.id] ?? $0.id }), Set(Grid2026.drivers.map(\.id)))

        let road = try MiamiRoad(circuit: .monza)
        let poses = road.place(replacements.enumerated().map { i, driver in
            CarPosition(driver: driver, point: road.shift(road.origin, by: road.stations[50+i*8].center),
                        heading: 90, speedKPH: 210)
        })
        let frame = try XCTUnwrap(MiamiFrame(road: road, poses: poses, selectedID: "TSU", camera: .chase,
                                             daylight: true, playing: true, reduceMotion: false, modelAliases: aliases))
        XCTAssertEqual(frame.selected.id, "TSU")
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: path) }
        let buffer = try MiamiBuffer(at: path, bytes: 4096)
        XCTAssertTrue(frame.publish(to: buffer, sequence: 1))
        XCTAssertTrue(buffer.access { words in
            XCTAssertEqual(words[11] & 0xFFFFFF, 0x4C4157) // LAW
            XCTAssertEqual(words[12], 0x484144) // HAD
            XCTAssertEqual(words[21], 0x4C4157)
            XCTAssertEqual(words[30], 0x4F434F) // OCO
        })
    }

    func testEveryRaceHasAnEdit() {
        let circuits = Set(Season2026.races.map(\.circuitID))
        XCTAssertEqual(circuits, Set(VenueCircuit.allCases.map(\.rawValue)))
        for circuit in VenueCircuit.allCases {
            let edit = CircuitFilm.edit(circuit)
            XCTAssertFalse(edit.title.isEmpty)
            XCTAssertGreaterThanOrEqual(edit.start, 0)
            XCTAssertLessThan(edit.start, 120)
        }
    }

    func testStandingStartFindsMovingWindowAndManualViewsKeepAllCars() throws {
        let road = try MiamiRoad(circuit: .miami)
        let points = road.stations.map { road.shift(road.origin, by: $0.center) }
        func recording(_ driver: Driver, moving: Bool) -> DriverRecording {
            let samples = (0...620).map { tick -> PositionSample in
                let i = moving ? max(1, tick - 250) : 900
                let point = points[i]
                return PositionSample(time: Double(tick) / 10, latitude: point.latitude, longitude: point.longitude,
                                      heading: points[i-1].bearing(to: points[i+1]),
                                      speedKPH: moving && tick > 250 ? 72 : 0)
            }
            return DriverRecording(driver: driver, samples: samples)
        }
        let records = [recording(Grid2026.drivers[0], moving: true), recording(Grid2026.drivers[1], moving: false)]
        let replay = RaceReplay(version: 1, title: "Miami", circuit: points + [points[0]], recordings: records)
        let formation = RaceFormation(replay: replay, timing: RaceTiming(replay: replay))
        let film = try XCTUnwrap(CircuitFilm.plan(road: road, replay: replay, formation: formation))
        XCTAssertEqual(film.start, 30)
        XCTAssertEqual(film.hero, records[0].driver.id)
        XCTAssertEqual(film.omitted, [records[1].driver.id])
        let poses = road.place(records.map { $0.position(at: 33) })
        func frame(_ time: Double, _ edit: CircuitFilm) throws -> MiamiFrame {
            try XCTUnwrap(MiamiFrame(road: road, poses: poses, selectedID: film.hero, camera: .chase,
                                     daylight: true, playing: true, reduceMotion: false, film: edit, time: time))
        }
        let cuts: [(Double,UInt32)] = [(0,5), (2.6,2), (5,1), (13,8), (16,9), (19,2), (23,11), (27,12)]
        for (t, code) in cuts.reversed() {
            let shot = try frame(film.start+t, film)
            XCTAssertEqual(shot.shotCode, code)
            XCTAssertEqual(shot.cars.map(\.id), [film.hero])
            XCTAssertTrue(shot.fieldOfView.isFinite)
            XCTAssertGreaterThan(simd_distance(shot.eye, shot.target), 1)
        }
        for normal in try [frame(33, .spa), frame(60, film), frame(29, film)] {
            XCTAssertNil(normal.shotCode)
            XCTAssertEqual(normal.cars.count, 2)
        }
        let stopped = RaceReplay(version: 1, title: "Parked", circuit: replay.circuit, recordings: [records[1]])
        let staticField = RaceFormation(replay: stopped, timing: RaceTiming(replay: stopped))
        XCTAssertNil(CircuitFilm.plan(road: road, replay: stopped, formation: staticField))
    }
}
