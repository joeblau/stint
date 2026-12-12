import XCTest
@testable import Stint

final class ReplayRectifierTests: XCTestCase {
    /// Simple 2 km north-south circuit loop at Monza coordinates.
    private var circuit: [GeoPoint] {
        [
            GeoPoint(latitude: 45.615, longitude: 9.280),
            GeoPoint(latitude: 45.630, longitude: 9.280),
            GeoPoint(latitude: 45.630, longitude: 9.284),
            GeoPoint(latitude: 45.615, longitude: 9.284),
            GeoPoint(latitude: 45.615, longitude: 9.280)
        ]
    }

    private func movingSamples(count: Int, stepSeconds: Double = 1.0, metersPerSecond: Double = 50.0) -> [PositionSample] {
        let degPerMeter = 1.0 / 111_132.0
        return (0..<count).map { i in
            let t = Double(i) * stepSeconds
            let lat = 45.615 + Double(i) * stepSeconds * metersPerSecond * degPerMeter
            return PositionSample(time: t, latitude: min(45.630, lat), longitude: 9.280,
                                  heading: 0, speedKPH: metersPerSecond * 3.6,
                                  racePosition: 1, gapToLeader: 0, throttle: 0.9, brake: 0,
                                  drs: false, gear: 5, rpm: 11_000)
        }
    }

    func testFiltersOutStuckDNSDriverWhileKeepingActiveRacers() throws {
        let racer = Driver(id: "VER", name: "Max Verstappen", number: 1, color: "#3671C6")
        let stuck = Driver(id: "DNS", name: "Stuck Car", number: 99, color: "#FF0000")
        let racerSamples = movingSamples(count: 40, stepSeconds: 1.0, metersPerSecond: 40.0)
        let stuckSamples = (0..<40).map { i in
            PositionSample(time: Double(i), latitude: 45.615, longitude: 9.280, heading: 0, speedKPH: 0)
        }
        let raw = RaceReplay(version: 1, title: "Test GP", circuit: circuit,
                             recordings: [DriverRecording(driver: racer, samples: racerSamples),
                                          DriverRecording(driver: stuck, samples: stuckSamples)])
        let (rectified, report) = try ReplayRectifier.rectify(raw)
        XCTAssertEqual(rectified.recordings.map(\.driver.id), ["VER"])
        XCTAssertEqual(report.droppedDrivers, ["DNS"])
        XCTAssertTrue(report.issues.contains { $0.code == "driver-dropped-stuck" && $0.driverID == "DNS" })
    }

    func testRemovesTeleportSpikesAndOffTrackOutliers() throws {
        let driver = Driver(id: "LEC", name: "Charles Leclerc", number: 16, color: "#E80020")
        var samples = movingSamples(count: 30, stepSeconds: 1.0, metersPerSecond: 45.0)
        // Inject an isolated teleport spike (350 m sideways) at index 10.
        let s10 = samples[10]
        samples[10] = PositionSample(time: s10.time, latitude: s10.latitude, longitude: s10.longitude + 0.0045,
                                     heading: s10.heading, speedKPH: s10.speedKPH)
        // Inject an extreme off-track outlier (50 km away) at index 20.
        let s20 = samples[20]
        samples[20] = PositionSample(time: s20.time, latitude: 46.10, longitude: 9.80,
                                     heading: s20.heading, speedKPH: s20.speedKPH)
        // Inject a Null-Island (0, 0) dropout at index 5.
        let s5 = samples[5]
        samples[5] = PositionSample(time: s5.time, latitude: 0, longitude: 0, heading: 0, speedKPH: 200)

        let raw = RaceReplay(version: 1, title: "Spike GP", circuit: circuit,
                             recordings: [DriverRecording(driver: driver, samples: samples)])
        let (rectified, report) = try ReplayRectifier.rectify(raw)
        XCTAssertEqual(report.invalidSamplesRemoved, 1)
        XCTAssertEqual(report.offTrackOutliersRemoved, 1)
        XCTAssertEqual(report.teleportSpikesRemoved, 1)
        XCTAssertEqual(rectified.recordings[0].samples.count, 27)
        XCTAssertEqual(report.unresolvedTeleports, 0)
    }

    func testRepairsMidMotionGPSFreezeWhilePreservingRedFlagFieldStop() throws {
        let a = Driver(id: "NOR", name: "Lando Norris", number: 4, color: "#FF8000")
        let b = Driver(id: "PIA", name: "Oscar Piastri", number: 81, color: "#FF8000")
        var samplesA = movingSamples(count: 40, stepSeconds: 1.0, metersPerSecond: 40.0)
        let samplesB = movingSamples(count: 40, stepSeconds: 1.0, metersPerSecond: 40.0)
        // Freeze driver A's coordinates at index 12..15 while speed stays 144 km/h (GPS freeze then catch-up).
        let anchor = samplesA[12]
        for k in 13...15 {
            samplesA[k] = PositionSample(time: samplesA[k].time, latitude: anchor.latitude, longitude: anchor.longitude,
                                         heading: anchor.heading, speedKPH: 144)
        }
        let raw = RaceReplay(version: 1, title: "Freeze GP", circuit: circuit,
                             recordings: [DriverRecording(driver: a, samples: samplesA),
                                          DriverRecording(driver: b, samples: samplesB)])
        let (rectified, report) = try ReplayRectifier.rectify(raw)
        XCTAssertEqual(report.frozenSamplesRemoved, 3, "Interior frozen GPS duplicates during high-speed travel should be removed")
        XCTAssertEqual(report.unresolvedTeleports, 0, "Catch-up jump disappears once frozen duplicates are removed")
        XCTAssertEqual(rectified.recordings[0].samples.count, 37)
    }

    func testSanitizesInvalidChannelsDuplicatesAndStationaryHeadingSnaps() throws {
        let driver = Driver(id: "HAM", name: "Lewis Hamilton", number: 44, color: "bad-color")
        let samples: [PositionSample] = [
            PositionSample(time: 2, latitude: 45.616, longitude: 9.280, heading: 400, speedKPH: 600,
                           racePosition: 1, gapToLeader: 9.5, throttle: 85, brake: 0, drs: false, gear: 128, rpm: 35_000),
            PositionSample(time: 1, latitude: 45.615, longitude: 9.280, heading: 90, speedKPH: 100,
                           racePosition: 1, gapToLeader: 0, throttle: 0.5, brake: 0, drs: false, gear: 4, rpm: 10_000),
            // Duplicate timestamp at t=2 with richer valid telemetry should win deduplication.
            PositionSample(time: 2, latitude: 45.616, longitude: 9.280, heading: 0, speedKPH: 150,
                           racePosition: 1, gapToLeader: 0, throttle: 0.8, brake: 0, drs: true, gear: 5, rpm: 11_000),
            // Stationary stop where heading erroneously snapped to 180° instead of holding ~0° north.
            PositionSample(time: 3, latitude: 45.616, longitude: 9.280, heading: 180, speedKPH: 0,
                           racePosition: 1, gapToLeader: 0, throttle: 0, brake: 1, drs: false, gear: 0, rpm: 4_000),
        ]
        let raw = RaceReplay(version: 1, title: "   ", circuit: circuit,
                             recordings: [DriverRecording(driver: driver, samples: samples,
                                                          stints: [TyreStint(startLap: 1, compound: "INVALID"),
                                                                   TyreStint(startLap: 1, compound: "M")])])
        let (rectified, report) = try ReplayRectifier.rectify(raw)
        XCTAssertEqual(rectified.title, "Race Replay")
        XCTAssertEqual(rectified.recordings[0].driver.color, "#A7A7A7")
        XCTAssertEqual(rectified.recordings[0].stints, [TyreStint(startLap: 1, compound: "M")])
        XCTAssertEqual(rectified.recordings[0].samples.first?.time, 0, "Anchored at time 0")
        XCTAssertEqual(report.duplicateTimestampsRemoved, 1)
        XCTAssertGreaterThan(report.channelsSanitized, 0)
        XCTAssertGreaterThan(report.headingsStabilized, 0)
        // Stationary sample at t=3 should hold heading near 0° rather than snapping to 180°.
        let stopped = try XCTUnwrap(rectified.recordings[0].samples.last)
        let headingDiff = abs(((stopped.heading - 0 + 540).truncatingRemainder(dividingBy: 360)) - 180)
        XCTAssertLessThan(headingDiff, 5)
    }

    func testInspectFileAndDirectoryIdentifiesBrokenAndRectifiableFiles() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-rectify-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. Corrupt/truncated JSON file
        let corruptURL = dir.appendingPathComponent("broken-corrupt.json")
        try Data("{truncated json".utf8).write(to: corruptURL)

        // 2. Empty file
        let emptyURL = dir.appendingPathComponent("broken-empty.json")
        try Data().write(to: emptyURL)

        // 3. Rectifiable SavedRaceReplay containing a stuck DNS car
        let validURL = dir.appendingPathComponent("2026-monza.json")
        let active = DriverRecording(driver: Driver(id: "VER", name: "Verstappen", number: 1, color: "#3671C6"),
                                     samples: movingSamples(count: 35, stepSeconds: 1, metersPerSecond: 40))
        let stuck = DriverRecording(driver: Driver(id: "OUT", name: "Stuck", number: 88, color: "#999999"),
                                    samples: (0..<35).map { PositionSample(time: Double($0), latitude: 45.615, longitude: 9.280, heading: 0, speedKPH: 0) })
        let saved = SavedRaceReplay(version: 1, circuitID: "monza", year: 2026, sessionKey: 11361, downloadedAt: Date(),
                                    replay: RaceReplay(version: 1, title: "Monza 2026", circuit: circuit, recordings: [active, stuck]))
        try JSONEncoder().encode(saved).write(to: validURL)

        let storage = ReplayStorage(directory: dir)
        let audits = storage.auditAll(writeChanges: true)
        XCTAssertEqual(audits.count, 3)
        XCTAssertEqual(audits.first { $0.path.hasSuffix("broken-corrupt.json") }?.status, .broken)
        XCTAssertEqual(audits.first { $0.path.hasSuffix("broken-empty.json") }?.status, .broken)
        let monzaAudit = try XCTUnwrap(audits.first { $0.path.hasSuffix("2026-monza.json") })
        XCTAssertEqual(monzaAudit.status, .rectified)
        XCTAssertEqual(monzaAudit.report?.droppedDrivers, ["OUT"])

        // Re-auditing after writeChanges should report clean for 2026-monza.json.
        let secondPass = ReplayRectifier.inspectFile(at: validURL)
        XCTAssertEqual(secondPass.status, .clean)

        // removeBrokenFiles deletes the 2 corrupt files and leaves the rectified replay intact.
        let removed = storage.removeBrokenFiles()
        XCTAssertEqual(Set(removed), Set(["broken-corrupt.json", "broken-empty.json"]))
        XCTAssertTrue(FileManager.default.fileExists(atPath: validURL.path))
    }

    func testRectifiesRealSavedMonzaReplayCleanlyWhenPresent() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("races/2026-09-06-monza.json")
        guard let data = try? Data(contentsOf: url) else { throw XCTSkip("No saved Monza replay.") }
        let raw = try JSONDecoder().decode(RaceReplay.self, from: data)
        let (rectified, report) = try ReplayRectifier.rectify(raw)
        XCTAssertEqual(rectified.recordings.count, 22, "All 22 Monza starters raced and must be preserved")
        XCTAssertGreaterThan(report.fieldStopWindows, 0, "Must detect Monza's red-flag/grid field stops")
        XCTAssertGreaterThan(report.stationarySamplesCollapsed, 10_000, "Redundant stationary red-flag samples should collapse cleanly")
        XCTAssertLessThan(rectified.recordings.reduce(0) { $0 + $1.samples.count },
                          raw.recordings.reduce(0) { $0 + $1.samples.count })
    }
}
