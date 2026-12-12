import XCTest
@testable import Stint

final class RacePackTests: XCTestCase {
    private var sampleCircuit: [GeoPoint] {
        [
            GeoPoint(latitude: 25.958, longitude: -80.239),
            GeoPoint(latitude: 25.959, longitude: -80.235),
            GeoPoint(latitude: 25.956, longitude: -80.234),
            GeoPoint(latitude: 25.958, longitude: -80.239)
        ]
    }

    private func sampleSavedReplay(circuitID: String = "miami") -> SavedRaceReplay {
        let driver = Driver(id: "VER", name: "Max Verstappen", number: 1, color: "#3671C6", team: "Red Bull Racing")
        let samples = [
            PositionSample(time: 0, latitude: 25.958, longitude: -80.239, heading: 90, speedKPH: 180, racePosition: 1, gapToLeader: 0),
            PositionSample(time: 60, latitude: 25.959, longitude: -80.235, heading: 90, speedKPH: 260, racePosition: 1, gapToLeader: 0),
            PositionSample(time: 120, latitude: 25.956, longitude: -80.234, heading: 180, speedKPH: 220, racePosition: 1, gapToLeader: 0)
        ]
        let replay = RaceReplay(version: 1, title: "Miami 2026", circuit: sampleCircuit,
                                recordings: [DriverRecording(driver: driver, samples: samples, gridPosition: 1)],
                                totalLaps: 57, startDate: Date(timeIntervalSince1970: 1_777_838_400))
        return SavedRaceReplay(version: 1, circuitID: circuitID, year: 2026, sessionKey: 11260,
                               downloadedAt: Date(timeIntervalSince1970: 1_777_850_000), replay: replay)
    }

    private func sampleExtras() -> RacePackExtras {
        RacePackExtras(
            raceControl: [
                RaceControlEvent(id: "rc-1", time: 0, category: "Flag", flag: "GREEN", scope: "Track", sector: nil, driverNumber: nil, lapNumber: 1, message: "GREEN LIGHT - PIT EXIT OPEN"),
                RaceControlEvent(id: "rc-2", time: 30, category: "Flag", flag: "YELLOW", scope: "Sector", sector: 2, driverNumber: nil, lapNumber: 1, message: "YELLOW IN TRACK SECTOR 2"),
                RaceControlEvent(id: "rc-3", time: 50, category: "SafetyCar", flag: nil, scope: "Track", sector: nil, driverNumber: nil, lapNumber: 2, message: "VIRTUAL SAFETY CAR DEPLOYED"),
                RaceControlEvent(id: "rc-4", time: 70, category: "SafetyCar", flag: nil, scope: "Track", sector: nil, driverNumber: nil, lapNumber: 2, message: "SAFETY CAR DEPLOYED"),
                RaceControlEvent(id: "rc-5", time: 90, category: "Flag", flag: "RED", scope: "Track", sector: nil, driverNumber: nil, lapNumber: 3, message: "RED FLAG - RACE SUSPENDED"),
                RaceControlEvent(id: "rc-6", time: 110, category: "Flag", flag: "CLEAR", scope: "Sector", sector: 2, driverNumber: nil, lapNumber: 3, message: "CLEAR IN TRACK SECTOR 2"),
                RaceControlEvent(id: "rc-7", time: 115, category: "Flag", flag: "GREEN", scope: "Track", sector: nil, driverNumber: nil, lapNumber: 4, message: "TRACK CLEAR"),
                RaceControlEvent(id: "rc-8", time: 140, category: "Flag", flag: "CHEQUERED", scope: "Track", sector: nil, driverNumber: nil, lapNumber: 57, message: "CHEQUERED FLAG")
            ],
            weather: [
                WeatherSample(time: 0, airTemperature: 28, trackTemperature: 44, humidity: 60, pressure: 1012, windSpeed: 4, windDirection: 350, rainfall: 0),
                WeatherSample(time: 100, airTemperature: 24, trackTemperature: 34, humidity: 80, pressure: 1010, windSpeed: 10, windDirection: 10, rainfall: 0.8)
            ],
            teamRadio: [
                TeamRadioClip(id: "radio-1", time: 40, driverID: "VER", driverNumber: 1, driverName: "Max Verstappen", teamColor: "#3671C6",
                              remoteURL: "https://livetiming.formula1.com/radio/1.mp3", localAudioFilename: "radio-1.mp3", durationSeconds: 5, transcript: "Box this lap"),
                TeamRadioClip(id: "radio-2", time: 120, driverID: "LEC", driverNumber: 16, driverName: "Charles Leclerc", teamColor: "#E80020",
                              remoteURL: "https://livetiming.formula1.com/radio/2.mp3", localAudioFilename: nil, durationSeconds: 4, transcript: "Rain at Turn 1")
            ],
            overtakes: [
                OvertakeEvent(id: "ot-1", time: 45, overtakingDriverID: "VER", overtakenDriverID: "LEC", position: 1),
                OvertakeEvent(id: "ot-2", time: 125, overtakingDriverID: "LEC", overtakenDriverID: "VER", position: 1)
            ],
            lapTelemetry: [
                OfficialLapRecord(driverID: "VER", lapNumber: 1, time: 92, lapDuration: 92.1, sector1: 29.1, sector2: 33.4, sector3: 29.6,
                                  segmentsSector1: [2049, 2051], segmentsSector2: [2049], segmentsSector3: [2048],
                                  i1Speed: 295, i2Speed: 312, stSpeed: 334, isPitOutLap: false)
            ],
            classifications: [
                DriverClassification(driverID: "VER", gridPosition: 1, finishPosition: 1, points: 25, status: .finished, lapsCompleted: 57)
            ]
        )
    }

    func testWriteReadAndVerifyLockedRacePackBundle() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-pack-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let bundleURL = dir.appendingPathComponent("2026-miami.stintpack", isDirectory: true)
        let audioBytes = Data("ID3-DUMMY-MP3-PAYLOAD".utf8)
        let pack = try RacePackLock.write(
            savedReplay: sampleSavedReplay(),
            raceName: "Miami",
            extras: sampleExtras(),
            audioFiles: ["radio-1.mp3": audioBytes],
            rectificationSummary: "1/1 drivers · clean",
            to: bundleURL
        )

        XCTAssertTrue(pack.isLockedAndVerified)
        XCTAssertTrue(RacePackLock.verify(bundleURL: bundleURL))
        let reloaded = try RacePackLock.read(from: bundleURL, verifyLock: true)
        XCTAssertEqual(reloaded.manifest.circuitID, "miami")
        XCTAssertEqual(reloaded.extras.teamRadio.count, 2)
        XCTAssertEqual(reloaded.extras.weather.count, 2)
        XCTAssertEqual(reloaded.extras.overtakes.count, 2)
        let radioURL = try XCTUnwrap(reloaded.audioURL(for: reloaded.extras.teamRadio[0]))
        XCTAssertEqual(try Data(contentsOf: radioURL), audioBytes)
    }

    func testTamperedRacePackFailsLockVerification() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-tamper-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let bundleURL = dir.appendingPathComponent("2026-miami.stintpack", isDirectory: true)
        _ = try RacePackLock.write(
            savedReplay: sampleSavedReplay(),
            raceName: "Miami",
            extras: sampleExtras(),
            audioFiles: ["radio-1.mp3": Data("MP3-ORIGINAL".utf8)],
            rectificationSummary: nil,
            to: bundleURL
        )
        XCTAssertTrue(RacePackLock.verify(bundleURL: bundleURL))

        // Tamper with the bundled MP3 audio file.
        let audioFile = bundleURL.appendingPathComponent("audio/radio-1.mp3")
        try Data("MP3-TAMPERED".utf8).write(to: audioFile)
        XCTAssertFalse(RacePackLock.verify(bundleURL: bundleURL))
        XCTAssertThrowsError(try RacePackLock.read(from: bundleURL, verifyLock: true))
    }

    func testAsOfTimelineQueriesNeverLeakFutureEventsAndInterpolateWeather() throws {
        let extras = sampleExtras()

        // Weather interpolation halfway between t=0 (wind 350°) and t=100 (wind 10°) wraps cleanly across 0° North.
        let w50 = try XCTUnwrap(extras.weather(at: 50))
        XCTAssertEqual(w50.airTemperature, 26, accuracy: 0.01)
        XCTAssertEqual(w50.trackTemperature, 39, accuracy: 0.01)
        XCTAssertEqual(w50.rainfall, 0.4, accuracy: 0.01)
        let northDiff = min(w50.windDirection, 360 - w50.windDirection)
        XCTAssertLessThan(northDiff, 1.0, "Wind direction must interpolate shortest arc across North")

        // Track flag transitions strictly as-of time (no future leaks).
        XCTAssertEqual(extras.trackState(at: 10), .green)
        XCTAssertEqual(extras.trackState(at: 35), .yellow)
        XCTAssertEqual(extras.activeSectorYellows(at: 35), Set([2]))
        XCTAssertEqual(extras.trackState(at: 55), .virtualSafetyCar)
        XCTAssertEqual(extras.trackState(at: 75), .safetyCar)
        XCTAssertEqual(extras.trackState(at: 95), .red)
        XCTAssertEqual(extras.activeSectorYellows(at: 112), Set())
        XCTAssertEqual(extras.trackState(at: 120), .green)
        XCTAssertEqual(extras.trackState(at: 150), .chequered)

        // Radio clips and overtakes never leak future entries.
        XCTAssertEqual(extras.radioClips(upTo: 39).count, 0)
        XCTAssertEqual(extras.radioClips(upTo: 40).map(\.id), ["radio-1"])
        XCTAssertEqual(extras.radioClips(upTo: 200, driverID: "LEC").map(\.id), ["radio-2"])
        XCTAssertEqual(extras.overtakes(upTo: 44).count, 0)
        XCTAssertEqual(extras.overtakes(upTo: 45).map(\.id), ["ot-1"])
    }

    func testWeatherOverrideResolvesPreviewAndPackModes() throws {
        let base = WeatherSample(time: 10, airTemperature: 30, trackTemperature: 46, humidity: 55, pressure: 1013, windSpeed: 5, windDirection: 120, rainfall: 0)
        XCTAssertEqual(WeatherOverride.auto.resolved(from: base), base)
        XCTAssertNil(WeatherOverride.auto.resolved(from: nil))

        let clear = try XCTUnwrap(WeatherOverride.clear.resolved(from: base))
        XCTAssertEqual(clear.rainfall, 0)

        let storm = try XCTUnwrap(WeatherOverride.heavyRain.resolved(from: base))
        XCTAssertGreaterThan(storm.rainfall, 0.7)
        XCTAssertGreaterThan(storm.windSpeed, 6)
    }

    func testReplayStorageSupportsBothLockedPacksAndLegacyJSON() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-storage-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let storage = ReplayStorage(directory: dir)
        let miami = try XCTUnwrap(Season2026.races.first { $0.circuitID == "miami" })
        let monza = try XCTUnwrap(Season2026.races.first { $0.circuitID == "monza" })

        _ = try storage.savePack(savedReplay: sampleSavedReplay(circuitID: "miami"),
                                 raceName: "Miami", extras: sampleExtras(),
                                 audioFiles: ["radio-1.mp3": Data("MP3".utf8)],
                                 rectificationSummary: "clean")
        try storage.save(sampleSavedReplay(circuitID: "monza"))

        XCTAssertEqual(storage.savedCircuitIDs(), Set(["miami", "monza"]))
        let loadedPack = try storage.loadPack(miami)
        XCTAssertTrue(loadedPack.isLockedAndVerified)
        XCTAssertEqual(loadedPack.extras.teamRadio.count, 2)

        let legacyPack = try storage.loadPack(monza)
        XCTAssertFalse(legacyPack.isLockedAndVerified)
        XCTAssertTrue(legacyPack.extras.isEmpty)

        storage.delete(circuitID: "miami")
        XCTAssertEqual(storage.savedCircuitIDs(), Set(["monza"]))
    }

    func testOpenF1DownloaderBuildsFullLockedPackWithAllEndpoints() async throws {
        let fixture = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "openf1-monaco-lap", withExtension: "json"))
        let mp3Payload = Data("ID3-PACK-AUDIO-TEST".utf8)
        PackOpenF1Stub.configure(bodies: [
            "sessions": Data("""
            [{"session_key":11299,"session_name":"Race","date_start":"2026-06-07T13:00:00Z","date_end":"2026-06-07T15:00:00Z","circuit_short_name":"Monte Carlo","year":2026,"is_cancelled":false}]
            """.utf8),
            "drivers": Data("""
            [{"driver_number":16,"full_name":"Charles Leclerc","name_acronym":"LEC","team_colour":"E80020","team_name":"Ferrari"}]
            """.utf8),
            "laps": Data("""
            [{"driver_number":16,"lap_number":1,"date_start":"2026-06-07T13:04:37.816Z","lap_duration":78.553,"duration_sector_1":20.1,"duration_sector_2":34.2,"duration_sector_3":24.2,"i1_speed":240,"i2_speed":265,"st_speed":290,"is_pit_out_lap":false},
             {"driver_number":16,"lap_number":2,"date_start":"2026-06-07T13:04:37.816Z","lap_duration":78.553,"is_pit_out_lap":false}]
            """.utf8),
            "position": Data("""
            [{"driver_number":16,"date":"2026-06-07T13:00:00Z","position":1}]
            """.utf8),
            "intervals": Data("[]".utf8),
            "stints": Data("""
            [{"driver_number":16,"lap_start":1,"compound":"SOFT","tyre_age_at_start":0,"stint_number":1}]
            """.utf8),
            "pit": Data("""
            [{"date":"2026-06-07T13:05:10.000Z","driver_number":16,"lap_number":1,"pit_duration":22.4,"stop_duration":2.6}]
            """.utf8),
            "race_control": Data("""
            [{"date":"2026-06-07T13:04:50.000Z","category":"Flag","flag":"YELLOW","scope":"Sector","sector":1,"lap_number":1,"message":"YELLOW IN TRACK SECTOR 1"}]
            """.utf8),
            "weather": Data("""
            [{"date":"2026-06-07T13:04:40.000Z","air_temperature":23.5,"track_temperature":38.2,"humidity":62,"pressure":1015,"wind_speed":3.2,"wind_direction":180,"rainfall":1}]
            """.utf8),
            "team_radio": Data("""
            [{"date":"2026-06-07T13:05:00.000Z","driver_number":16,"recording_url":"https://livetiming.formula1.com/static/radio/lec-01.mp3"}]
            """.utf8),
            "overtakes": Data("""
            [{"date":"2026-06-07T13:05:05.000Z","overtaking_driver_number":16,"overtaken_driver_number":1,"position":1}]
            """.utf8),
            "starting_grid": Data("""
            [{"driver_number":16,"position":1,"lap_duration":71.2}]
            """.utf8),
            "session_result": Data("""
            [{"driver_number":16,"position":1,"number_of_laps":78,"points":25,"dnf":false,"dns":false,"dsq":false}]
            """.utf8),
            "location": try Data(contentsOf: fixture),
            "car_data": Data("""
            [{"date":"2026-06-07T13:04:37.900Z","speed":200,"throttle":100,"brake":0,"drs":8,"n_gear":6,"rpm":11500}]
            """.utf8),
            "lec-01.mp3": mp3Payload
        ])

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PackOpenF1Stub.self]
        let client = OpenF1Client(session: URLSession(configuration: config), requestSpacing: 0, retryDelay: 0, cacheDirectory: nil)
        let downloader = RaceReplayDownloader(client: client)
        let monaco = try XCTUnwrap(Season2026.races.first { $0.circuitID == "monaco" })

        let downloaded = try await downloader.downloadPack(monaco) { _, _ in }
        XCTAssertEqual(downloaded.extras.raceControl.count, 1)
        XCTAssertEqual(downloaded.extras.weather.count, 1)
        XCTAssertEqual(downloaded.extras.weather[0].rainfall, 1.0, accuracy: 0.01)
        XCTAssertEqual(downloaded.extras.teamRadio.count, 1)
        XCTAssertEqual(downloaded.extras.overtakes.count, 1)
        XCTAssertEqual(downloaded.extras.lapTelemetry.count, 2)
        XCTAssertEqual(downloaded.extras.classifications.count, 1)
        XCTAssertEqual(downloaded.audioFiles.count, 1)
        XCTAssertEqual(downloaded.saved.replay.recordings.first?.pitStops?.count, 1)

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-dl-pack-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let storage = ReplayStorage(directory: dir)
        let pack = try storage.savePack(
            savedReplay: downloaded.saved,
            raceName: monaco.name,
            extras: downloaded.extras,
            audioFiles: downloaded.audioFiles,
            rectificationSummary: downloaded.rectificationSummary
        )
        XCTAssertTrue(pack.isLockedAndVerified)
        let audioFileURL = try XCTUnwrap(pack.audioURL(for: pack.extras.teamRadio[0]))
        XCTAssertEqual(try Data(contentsOf: audioFileURL), mp3Payload)
    }
}

private final class PackOpenF1Stub: URLProtocol {
    private static let lock = NSLock()
    private static var bodies: [String: Data] = [:]

    static func configure(bodies: [String: Data]) {
        lock.lock()
        self.bodies = bodies
        lock.unlock()
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else { return }
        let key = url.lastPathComponent
        Self.lock.lock()
        let body = Self.bodies[key]
        Self.lock.unlock()
        if let body {
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } else {
            let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"detail":"No results found."}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}
