import Foundation
import Observation

struct SavedRaceReplay: Codable {
    let version: Int
    let circuitID: String
    let year: Int
    let sessionKey: Int
    let downloadedAt: Date
    var replay: RaceReplay
}

struct ReplayStorage {
    let directory: URL
    init(directory: URL? = nil) {
        self.directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Stint/Replays", isDirectory: true)
    }
    func url(for circuitID: String) -> URL { directory.appendingPathComponent("2026-\(circuitID).json") }
    func packURL(for circuitID: String) -> URL {
        directory.appendingPathComponent("2026-\(circuitID).stintpack", isDirectory: true)
    }
    func savedCircuitIDs() -> Set<String> {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        let names = Set(files.map(\.lastPathComponent))
        return Set(Season2026.races.filter {
            names.contains(packURL(for: $0.circuitID).lastPathComponent)
                || names.contains(url(for: $0.circuitID).lastPathComponent)
        }.map(\.circuitID))
    }
    func packManifest(for circuitID: String) -> RacePackManifest? {
        guard let manifest = try? RacePackLock.readManifest(from: packURL(for: circuitID)),
              manifest.circuitID == circuitID, manifest.year == 2026 else {
            return nil
        }
        return manifest
    }
    func savePack(
        savedReplay: SavedRaceReplay,
        rawReplay: SavedRaceReplay? = nil,
        raceName: String,
        extras: RacePackExtras = .empty,
        audioFiles: [String: Data] = [:],
        rectificationSummary: String? = nil,
        optimizationSummary: String? = nil,
        roadSHA256: String? = nil,
        lineSHA256: String? = nil
    ) throws -> RacePack {
        try RacePackLock.write(
            savedReplay: savedReplay,
            rawReplay: rawReplay,
            raceName: raceName,
            extras: extras,
            audioFiles: audioFiles,
            rectificationSummary: rectificationSummary,
            optimizationSummary: optimizationSummary,
            roadSHA256: roadSHA256,
            lineSHA256: lineSHA256,
            to: packURL(for: savedReplay.circuitID)
        )
    }

    /// Re-translates an already-downloaded race pack into an optimized racing-line +
    /// zero-collision dataset (reading from preserved `raw_replay.json` when available).
    func optimizePack(
        for circuitID: String,
        road: MiamiRoad? = nil,
        options: RaceTrajectoryOptimizer.Options = .default
    ) throws -> (pack: RacePack, report: RaceTrajectoryOptimizer.Report) {
        try RaceTrajectoryOptimizer.optimizePack(at: packURL(for: circuitID), road: road, options: options)
    }
    func loadPack(_ race: SeasonRace) throws -> RacePack {
        let bundleURL = packURL(for: race.circuitID)
        if FileManager.default.fileExists(atPath: bundleURL.path) {
            let pack = try RacePackLock.read(from: bundleURL, verifyLock: true, refreshMotion: true)
            guard pack.savedReplay.version == 1,
                  pack.savedReplay.year == 2026,
                  pack.savedReplay.circuitID == race.circuitID,
                  pack.savedReplay.sessionKey > 0,
                  pack.manifest.circuitID == race.circuitID,
                  pack.manifest.year == 2026 else {
                throw ReplayError.invalid("This saved race pack doesn’t match the selected race. Download it again.")
            }
            return pack
        }
        var (saved, rawData) = try loadLegacyJSON(race)
        saved.replay = saved.replay.preparingMotion()
        let manifest = RacePackManifest(
            version: 1,
            circuitID: saved.circuitID,
            year: saved.year,
            sessionKey: saved.sessionKey,
            raceName: race.name,
            downloadedAt: saved.downloadedAt,
            locked: false,
            circuitSHA256: RacePackLock.circuitHash(saved.replay.circuit),
            replaySHA256: RacePackLock.sha256Hex(rawData),
            extrasSHA256: RacePackLock.sha256Hex(Data()),
            audioChecksums: [:],
            includedStreams: [],
            rectificationSummary: nil
        )
        return RacePack(manifest: manifest, savedReplay: saved, extras: .empty, bundleURL: nil)
    }
    func load(_ race: SeasonRace) throws -> SavedRaceReplay {
        let bundleURL = packURL(for: race.circuitID)
        if FileManager.default.fileExists(atPath: bundleURL.path) {
            return try loadPack(race).savedReplay
        }
        return try loadLegacyJSON(race).saved
    }
    func save(_ replay: SavedRaceReplay) throws {
        _ = try replay.replay.validated()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(replay)
        try Task.checkCancellation()
        try data.write(to: url(for: replay.circuitID), options: .atomic)
    }
    func delete(circuitID: String) {
        let fileManager = FileManager.default
        let pack = packURL(for: circuitID)
        if fileManager.fileExists(atPath: pack.path) {
            try? fileManager.removeItem(at: pack)
        }
        let legacy = url(for: circuitID)
        if fileManager.fileExists(atPath: legacy.path) {
            try? fileManager.removeItem(at: legacy)
        }
    }

    private func loadLegacyJSON(_ race: SeasonRace) throws -> (saved: SavedRaceReplay, data: Data) {
        let data = try Data(contentsOf: url(for: race.circuitID), options: .mappedIfSafe)
        let saved = try JSONDecoder().decode(SavedRaceReplay.self, from: data)
        guard saved.version == 1, saved.year == 2026, saved.circuitID == race.circuitID, saved.sessionKey > 0 else {
            throw ReplayError.invalid("This saved replay doesn’t match the selected race. Download it again.")
        }
        _ = try saved.replay.validated()
        return (saved, data)
    }

    func auditAll(options: ReplayRectifier.Options = .default, writeChanges: Bool = false) -> [ReplayRectifier.FileAudit] {
        ReplayRectifier.auditDirectory(at: directory, options: options, writeChanges: writeChanges)
    }

    func removeBrokenFiles() -> [String] {
        let audits = auditAll(writeChanges: false)
        var removed: [String] = []
        for audit in audits where audit.status == .broken {
            let url = URL(fileURLWithPath: audit.path)
            if (try? FileManager.default.removeItem(at: url)) != nil {
                removed.append(url.lastPathComponent)
            }
        }
        return removed
    }
}

actor RaceReplayDownloader {
    let client: OpenF1Client
    private static let maxRadioAudioDownloads = 40
    init(client: OpenF1Client = OpenF1Client()) { self.client = client }

    func download(_ race: SeasonRace, now: Date = Date(),
                  progress: @Sendable (Double, String) async -> Void) async throws -> SavedRaceReplay {
        try await fetchReplay(race, now: now, includePackExtras: false, progress: progress).saved
    }

    func downloadPack(_ race: SeasonRace, now: Date = Date(),
                      progress: @Sendable (Double, String) async -> Void) async throws
        -> (saved: SavedRaceReplay, raw: SavedRaceReplay, extras: RacePackExtras, audioFiles: [String: Data], rectificationSummary: String, optimizationSummary: String?, roadSHA256: String?, lineSHA256: String?)
    {
        try await fetchReplay(race, now: now, includePackExtras: true, progress: progress)
    }

    private func fetchReplay(_ race: SeasonRace, now: Date, includePackExtras: Bool,
                             progress: @Sendable (Double, String) async -> Void) async throws
        -> (saved: SavedRaceReplay, raw: SavedRaceReplay, extras: RacePackExtras, audioFiles: [String: Data], rectificationSummary: String, optimizationSummary: String?, roadSHA256: String?, lineSHA256: String?)
    {
        await progress(0, "Finding race…")
        let sessions: [OpenF1.Session] = try await client.get("sessions", query: ["year": "2026", "session_name": "Race"])
        let matches = sessions.filter { $0.matches(race) }
        guard matches.count == 1, let session = matches.first else {
            throw ReplayError.invalid("OpenF1 has no race replay for \(race.name) on \(race.dateLabel) 2026 yet.")
        }
        guard now >= session.dateEnd.addingTimeInterval(30 * 60) else {
            throw ReplayError.invalid("This replay will be available after the race. Try again at least 30 minutes after the session ends.")
        }
        let query = ["session_key": String(session.sessionKey)]
        await progress(0.02, "Downloading race timing…")
        let drivers: [OpenF1.DriverInfo] = try await client.get("drivers", query: query)
        let laps: [OpenF1.Lap] = try await client.get("laps", query: query)
        let positions: [OpenF1.Position] = try await client.get("position", query: query)
        let intervals: [OpenF1.Interval] = try await client.get("intervals", query: query)
        let stints: [OpenF1.Stint] = try await client.get("stints", query: query)

        var pits: [OpenF1.Pit] = []
        var startingGrid: [OpenF1.StartingGrid] = []
        if includePackExtras {
            try Task.checkCancellation()
            await progress(0.06, "Downloading pit stops & starting grid…")
            pits = await client.getOptional("pit", query: query)
            try Task.checkCancellation()
            startingGrid = await client.getOptional("starting_grid", query: query)
            try Task.checkCancellation()
        }

        // Drivers with no laps never started; do not fabricate recordings for them.
        let starters = Set(laps.map(\.driverNumber))
        let field = Dictionary(grouping: drivers.filter { starters.contains($0.driverNumber) }, by: \.driverNumber)
            .compactMap { $0.value.first }.sorted { $0.driverNumber < $1.driverNumber }
        guard !field.isEmpty, field.count <= 24, let start = laps.filter({ $0.lapNumber == 1 }).compactMap(\.dateStart).min(),
              start < session.dateEnd else { throw ReplayError.invalid("OpenF1 has no complete race timing for this weekend yet.") }
        // Session metadata contains the scheduled finish; red flags can extend the race.
        let recordedFinish = laps.compactMap { lap -> Date? in
            guard let start = lap.dateStart, let duration = lap.lapDuration,
                  duration.isFinite, duration > 0 else { return nil }
            return start.addingTimeInterval(duration)
        }.max()
        let end = max(session.dateEnd, recordedFinish ?? session.dateEnd)
        let circuit = try race.circuit.loadCircuit()
        let pitsByDriver = Dictionary(grouping: pits, by: \.driverNumber)
        var gridByDriver: [Int: Int] = [:]
        for entry in startingGrid {
            if let position = entry.position, (1...24).contains(position) {
                gridByDriver[entry.driverNumber] = position
            }
        }
        var transform: OpenF1MapTransform?
        var recordings: [DriverRecording] = []
        var skipped: [String] = []
        // Try a driver with a full lap first; retirees may not have completed one.
        let orderedField = field.sorted { a, b in
            laps.filter { $0.driverNumber == a.driverNumber }.count > laps.filter { $0.driverNumber == b.driverNumber }.count
        }
        let telemetrySpan = includePackExtras ? 0.68 : 0.85
        for (index, info) in orderedField.enumerated() {
            try Task.checkCancellation()
            let fraction = 0.1 + telemetrySpan * Double(index) / Double(field.count)
            await progress(fraction, "Downloading \(info.driver.name) · \(index + 1)/\(field.count)")
            var driverQuery = query
            driverQuery["driver_number"] = String(info.driverNumber)
            let locations: [OpenF1.Location] = try await client.get("location", query: driverQuery)
            let driverLaps = laps.filter { $0.driverNumber == info.driverNumber }
            // A driver whose location feed is missing or incomplete is left out of the replay
            // rather than failing the whole download. Network errors still abort.
            do {
                try OpenF1ReplayBuilder.validateCoverage(locations: locations, laps: driverLaps, driver: info.driver.name)
            } catch is OpenF1DownloadError {
                await client.invalidate("location", query: driverQuery)
                skipped.append(info.driver.name)
                continue
            }
            if transform == nil {
                do {
                    transform = try OpenF1ReplayBuilder.transform(locations: locations.sorted { $0.date < $1.date },
                                                                  laps: driverLaps, circuit: circuit)
                } catch {
                    // This driver has no lap that aligns with the map; a later one may.
                    skipped.append(info.driver.name)
                    await client.invalidate("location", query: driverQuery)
                    continue
                }
            }
            let telemetry: [OpenF1.CarData] = try await client.get("car_data", query: driverQuery)
            do {
                let recording = try OpenF1ReplayBuilder.recording(
                    driver: info.driver,
                    locations: locations,
                    telemetry: telemetry,
                    positions: positions.filter { $0.driverNumber == info.driverNumber },
                    intervals: intervals.filter { $0.driverNumber == info.driverNumber },
                    stints: stints.filter { $0.driverNumber == info.driverNumber },
                    transform: transform!,
                    start: start,
                    end: end,
                    pitStops: pitsByDriver[info.driverNumber] ?? [],
                    startingGridPosition: gridByDriver[info.driverNumber]
                )
                recordings.append(recording)
            } catch is ReplayError {
                skipped.append(info.driver.name)
            }
        }
        guard !recordings.isEmpty else {
            throw OpenF1DownloadError.noUsableLocations
        }

        var extras = RacePackExtras.empty
        var audioFiles: [String: Data] = [:]
        if includePackExtras {
            try Task.checkCancellation()
            await progress(0.79, "Downloading race control & weather…")
            let raceControl: [OpenF1.RaceControl] = await client.getOptional("race_control", query: query)
            try Task.checkCancellation()
            let weather: [OpenF1.Weather] = await client.getOptional("weather", query: query)
            try Task.checkCancellation()
            await progress(0.82, "Downloading overtakes & results…")
            let overtakes: [OpenF1.Overtake] = await client.getOptional("overtakes", query: query)
            try Task.checkCancellation()
            let sessionResults: [OpenF1.SessionResult] = await client.getOptional("session_result", query: query)
            try Task.checkCancellation()
            await progress(0.84, "Downloading team radio…")
            let teamRadio: [OpenF1.TeamRadio] = await client.getOptional("team_radio", query: query)
            try Task.checkCancellation()

            let (downloadedAudio, audioFilenames) = try await downloadTeamRadioAudio(
                teamRadio: teamRadio,
                drivers: drivers,
                start: start,
                end: end,
                progress: progress
            )
            audioFiles = downloadedAudio
            extras = OpenF1ReplayBuilder.buildExtras(
                drivers: drivers,
                laps: laps,
                raceControl: raceControl,
                weather: weather,
                teamRadio: teamRadio,
                overtakes: overtakes,
                startingGrid: startingGrid,
                sessionResults: sessionResults,
                audioFilenames: audioFilenames,
                start: start,
                end: end
            )
        }

        await progress(0.94, "Rectifying replay data…")
        let rawReplay = RaceReplay(version: 1, title: "\(race.name) 2026", circuit: circuit,
                                   recordings: recordings.sorted { ($0.gridPosition ?? 99) < ($1.gridPosition ?? 99) },
                                   totalLaps: laps.map(\.lapNumber).max(), startDate: start)
        let (rectified, rectification) = try ReplayRectifier.rectify(rawReplay)
        let rectificationSummary = skipped.isEmpty
            ? rectification.summary
            : "\(rectification.summary) · \(skipped.count) skipped during download"
        if !skipped.isEmpty || !rectification.droppedDrivers.isEmpty {
            let totalRemoved = skipped.count + rectification.droppedDrivers.count
            await progress(0.95, "Cleaned replay (\(totalRemoved) driver\(totalRemoved == 1 ? "" : "s") skipped/filtered)")
        }
        try Task.checkCancellation()
        await progress(0.96, "Optimizing racing line & collision-free trajectories…")
        let surveyedRoad = VenueCircuit(rawValue: race.circuitID).flatMap { try? MiamiRoad(circuit: $0) }
        var optOptions = RaceTrajectoryOptimizer.Options.default
        optOptions.computeAuditMetrics = false
        let (replay, optimization) = try RaceTrajectoryOptimizer.optimize(
            rectified,
            circuitID: race.circuitID,
            road: surveyedRoad,
            overtakes: extras.overtakes,
            weather: extras.weather,
            options: optOptions
        )
        await progress(0.97, "Saving replay…")
        let saved = SavedRaceReplay(version: 1, circuitID: race.circuitID, year: 2026, sessionKey: session.sessionKey,
                                    downloadedAt: now, replay: replay)
        let rawSaved = SavedRaceReplay(version: 1, circuitID: race.circuitID, year: 2026, sessionKey: session.sessionKey,
                                       downloadedAt: now, replay: rawReplay)
        return (saved: saved, raw: rawSaved, extras: extras, audioFiles: audioFiles,
                rectificationSummary: rectificationSummary, optimizationSummary: optimization.summary,
                roadSHA256: optimization.roadSHA256, lineSHA256: optimization.lineSHA256)
    }

    private func downloadTeamRadioAudio(
        teamRadio: [OpenF1.TeamRadio],
        drivers: [OpenF1.DriverInfo],
        start: Date,
        end: Date,
        progress: @Sendable (Double, String) async -> Void
    ) async throws -> (files: [String: Data], filenamesByRemoteURL: [String: String]) {
        guard !teamRadio.isEmpty else { return ([:], [:]) }
        let raceDuration = min(86_400.0, max(0, end.timeIntervalSince(start)))
        var driverIDByNumber: [Int: String] = [:]
        for info in drivers where driverIDByNumber[info.driverNumber] == nil {
            driverIDByNumber[info.driverNumber] = info.driver.id
        }

        struct Candidate {
            let rawURL: String
            let url: URL
            let driverID: String
        }

        var seenURLs: Set<String> = []
        var candidates: [Candidate] = []
        for radio in teamRadio.sorted(by: { $0.date < $1.date }) {
            let rawTime = radio.date.timeIntervalSince(start)
            guard rawTime.isFinite, rawTime >= -120, rawTime <= raceDuration + 300 else { continue }
            guard let rawURL = radio.recordingUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawURL.isEmpty,
                  seenURLs.insert(rawURL).inserted,
                  let url = URL(string: rawURL),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "https" || scheme == "http" else { continue }
            let driverID = driverIDByNumber[radio.driverNumber] ?? String(radio.driverNumber)
            candidates.append(Candidate(rawURL: rawURL, url: url, driverID: driverID))
        }
        guard !candidates.isEmpty else { return ([:], [:]) }

        let selected: [Candidate]
        if candidates.count <= Self.maxRadioAudioDownloads {
            selected = candidates
        } else {
            let limit = Self.maxRadioAudioDownloads
            selected = (0..<limit).map { slot in
                let index = (slot * (candidates.count - 1)) / max(1, limit - 1)
                return candidates[index]
            }
        }

        var files: [String: Data] = [:]
        var filenamesByRemoteURL: [String: String] = [:]
        for (index, item) in selected.enumerated() {
            try Task.checkCancellation()
            let fraction = 0.85 + 0.08 * Double(index) / Double(selected.count)
            await progress(fraction, "Downloading team radio · \(index + 1)/\(selected.count)")
            do {
                let data = try await client.downloadBinary(from: item.url)
                guard !data.isEmpty else { continue }
                let filename = Self.safeAudioFilename(index: index + 1, driverID: item.driverID, url: item.url)
                files[filename] = data
                filenamesByRemoteURL[item.rawURL] = filename
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as URLError where error.code == .cancelled {
                throw error
            } catch {
                continue
            }
        }
        return (files, filenamesByRemoteURL)
    }

    private static func safeAudioFilename(index: Int, driverID: String, url: URL) -> String {
        let token = driverID.filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        let safeDriver = token.isEmpty ? "DRV" : String(token.prefix(8))
        let rawExt = url.pathExtension.lowercased()
        let allowedExtensions: Set<String> = ["mp3", "m4a", "aac", "wav", "ogg"]
        let ext = allowedExtensions.contains(rawExt) ? rawExt : "mp3"
        return String(format: "radio-%02d-%@.%@", index, safeDriver, ext)
    }
}

@MainActor @Observable
final class ReplayLibrary {
    private(set) var savedCircuitIDs: Set<String> = []
    private(set) var packManifests: [String: RacePackManifest] = [:]
    private(set) var downloadingCircuitID: String?
    private(set) var progress = 0.0
    private(set) var progressLabel = ""
    var error: String?
    @ObservationIgnored private let storage: ReplayStorage
    @ObservationIgnored private let downloader: RaceReplayDownloader
    @ObservationIgnored private var downloadTask: Task<Void, Never>?

    init(storage: ReplayStorage = ReplayStorage(), downloader: RaceReplayDownloader = RaceReplayDownloader()) {
        self.storage = storage
        self.downloader = downloader
        let saved = storage.savedCircuitIDs()
        savedCircuitIDs = saved
        var manifests: [String: RacePackManifest] = [:]
        for circuitID in saved {
            if let manifest = storage.packManifest(for: circuitID) {
                manifests[circuitID] = manifest
            }
        }
        packManifests = manifests
    }
    deinit { downloadTask?.cancel() }

    /// A short recording is never a saved race. Keep the calendar download
    /// action available and prefer a complete, validated pack whenever present.
    func openingLaps(_ race: SeasonRace) async -> RacePack? {
        guard !isSaved(race) else { return nil }
        let folder = storage.directory.deletingLastPathComponent().appendingPathComponent("OpeningLaps")
        return await Task.detached(priority: .userInitiated) {
            try? ReplayStorage(directory: folder).loadPack(race)
        }.value
    }

    func isSaved(_ race: SeasonRace) -> Bool { savedCircuitIDs.contains(race.circuitID) }
    func cancelDownload() { downloadTask?.cancel() }

    func download(_ race: SeasonRace) {
        guard downloadingCircuitID == nil, !isSaved(race) else { return }
        error = nil
        downloadingCircuitID = race.circuitID
        progress = 0
        progressLabel = "Finding race…"
        let storage = storage
        let downloader = downloader
        downloadTask = Task { [weak self] in
            defer { self?.downloadingCircuitID = nil; self?.downloadTask = nil }
            do {
                let result = try await downloader.downloadPack(race) { [weak self] fraction, label in
                    await self?.updateProgress(fraction, label: label)
                }
                self?.updateProgress(0.98, label: "Fitting car motion and saving race pack…")
                let writer = Task.detached(priority: .utility) {
                    try storage.savePack(
                        savedReplay: result.saved,
                        rawReplay: result.raw,
                        raceName: race.name,
                        extras: result.extras,
                        audioFiles: result.audioFiles,
                        rectificationSummary: result.rectificationSummary,
                        optimizationSummary: result.optimizationSummary,
                        roadSHA256: result.roadSHA256,
                        lineSHA256: result.lineSHA256
                    )
                }
                let pack = try await withTaskCancellationHandler { try await writer.value } onCancel: { writer.cancel() }
                self?.savedCircuitIDs.insert(race.circuitID)
                self?.packManifests[race.circuitID] = pack.manifest
            } catch is CancellationError {
                // Cancellation never marks a partial download as saved.
            } catch let failure as URLError where failure.code == .cancelled {
            } catch { self?.error = "Couldn’t download \(race.name). \(error.localizedDescription)" }
        }
    }

    func loadPack(_ race: SeasonRace) async throws -> RacePack {
        let storage = storage
        do {
            let pack = try await Task.detached(priority: .userInitiated) { try storage.loadPack(race) }.value
            if pack.isLockedAndVerified {
                packManifests[race.circuitID] = pack.manifest
            }
            return pack
        } catch {
            savedCircuitIDs.remove(race.circuitID)
            packManifests.removeValue(forKey: race.circuitID)
            throw ReplayError.invalid("Couldn’t open the saved replay. Download \(race.name) again. \(error.localizedDescription)")
        }
    }

    func load(_ race: SeasonRace) async throws -> RaceReplay {
        let storage = storage
        do {
            return try await Task.detached(priority: .userInitiated) { try storage.load(race).replay }.value
        } catch {
            savedCircuitIDs.remove(race.circuitID)
            packManifests.removeValue(forKey: race.circuitID)
            throw ReplayError.invalid("Couldn’t open the saved replay. Download \(race.name) again. \(error.localizedDescription)")
        }
    }

    func deletePack(_ race: SeasonRace) {
        if downloadingCircuitID == race.circuitID {
            cancelDownload()
        }
        storage.delete(circuitID: race.circuitID)
        savedCircuitIDs.remove(race.circuitID)
        packManifests.removeValue(forKey: race.circuitID)
    }

    private func updateProgress(_ fraction: Double, label: String) {
        progress = fraction
        progressLabel = label
    }
}
