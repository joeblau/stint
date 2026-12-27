import Foundation

private let fm = FileManager.default
private let usage = """
Usage: bash tools/web-export/replays/export.sh [options]

Without arguments, export the checked-in Monza race to workers/public/data/replays.
  --library               Read locked packs from Stint/Replays and Stint/OpeningLaps.
  --stint-dir PATH        Use this directory in place of Application Support/Stint.
  --pack PATH             Export a single locked .stintpack, wherever it is stored.
  --radio                 Include locally verified team radio in library exports.
  --circuit ID[,ID...]   Export or check only these circuits.
  --seconds N             Limit the output to the opening N seconds (requires --out).
  --out PATH              Place the index and circuit directories under PATH.
  --reference             Write exact native samples to each reference.json.
  --fixture               Rebuild the checked-in 90-second Monza test fixture.
  --workers N             Number of concurrently sampled chunks (default 6).
  --check                 Verify files and geometry for an existing export read-only.
  --help                  Show this help.
"""

private func report(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

private struct Options {
    let root: URL
    var library = false
    var radio = false
    var check = false
    var reference = false
    var fixture = false
    var limitUs: Int?
    var workers = 6
    var selected = Set<String>()
    var singlePack: URL?
    var output: URL
    var libraryRoot: URL

    init() throws {
        var args = CommandLine.arguments.dropFirst().makeIterator()
        guard let repo = args.next() else { throw ReplayError.invalid(usage) }
        root = URL(fileURLWithPath: repo, isDirectory: true)
        output = root.appendingPathComponent("workers/public/data/replays", isDirectory: true)
        libraryRoot = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Stint", isDirectory: true)
        var customOutput = false
        while let flag = args.next() {
            func value() throws -> String {
                guard let text = args.next(), !text.isEmpty, !text.hasPrefix("--") else {
                    throw ReplayError.invalid("Missing value for \(flag).")
                }
                return text
            }
            switch flag {
            case "--help", "-h":
                print(usage)
                exit(0)
            case "--library": library = true
            case "--radio": radio = true
            case "--stint-dir":
                library = true
                libraryRoot = URL(fileURLWithPath: try value(), isDirectory: true).standardizedFileURL
            case "--pack":
                library = true
                singlePack = URL(fileURLWithPath: try value(), isDirectory: true).standardizedFileURL
            case "--check": check = true
            case "--reference": reference = true
            case "--fixture": fixture = true
            case "--circuit":
                for id in try value().lowercased().components(separatedBy: ",") {
                    guard let circuit = VenueCircuit(rawValue: id) else { throw ReplayError.invalid("Unknown circuit \(id).") }
                    selected.insert(circuit.rawValue)
                }
            case "--workers":
                guard let count = Int(try value()), (1...32).contains(count) else {
                    throw ReplayError.invalid("Expected --workers between 1 and 32.")
                }
                workers = count
            case "--seconds":
                guard let seconds = Double(try value()), (0.001...86_400).contains(seconds) else {
                    throw ReplayError.invalid("Expected --seconds between 0.001 and 86400.")
                }
                limitUs = Wire.microseconds(seconds)
            case "--out":
                output = URL(fileURLWithPath: try value(), isDirectory: true).standardizedFileURL
                customOutput = true
            default: throw ReplayError.invalid("Unknown option \(flag).\n\(usage)")
            }
        }
        if let singlePack {
            let manifest = try RacePackLock.readManifest(from: singlePack)
            guard singlePack.pathExtension == "stintpack", VenueCircuit(rawValue: manifest.circuitID) != nil,
                  selected.isEmpty, !check else {
                throw ReplayError.invalid("--pack must identify a single known Stint circuit.")
            }
            selected.insert(manifest.circuitID)
        }
        if fixture {
            guard !library, !radio, limitUs == nil, selected.isEmpty else {
                throw ReplayError.invalid("The tracked fixture is derived only from the checked-in Monza replay.")
            }
            if !customOutput { output = root.appendingPathComponent("tools/web-export/replays/fixtures", isDirectory: true) }
            limitUs = 90_000_000
            reference = true
            selected = ["monza"]
        }
        guard !radio || library else { throw ReplayError.invalid("--radio requires --library.") }
        guard limitUs == nil || customOutput || fixture else { throw ReplayError.invalid("--seconds requires --out.") }
        guard library || check || selected.isEmpty || selected == ["monza"] else {
            throw ReplayError.invalid("Only Monza is checked in. Use --library for other circuits.")
        }
        let dest = output.resolvingSymlinksInPath().path + "/"
        let sources = [libraryRoot, root.appendingPathComponent("apple"), root.appendingPathComponent("unreal"), singlePack]
        for source in sources.compactMap({ $0 }) {
            guard !dest.hasPrefix(source.resolvingSymlinksInPath().path + "/") else {
                throw ReplayError.invalid("Choose an output directory outside the original assets.")
            }
        }
    }

    /// Pick complete downloads first, even when a race also has an opening lap.
    func pack(_ circuit: VenueCircuit) -> (url: URL, source: String)? {
        if let singlePack {
            let preview = singlePack.deletingLastPathComponent().lastPathComponent == "OpeningLaps"
            return (singlePack, preview ? "preview" : "historical")
        }
        for (folder, source) in [("Replays", "historical"), ("OpeningLaps", "preview")] {
            let url = libraryRoot.appendingPathComponent("\(folder)/2026-\(circuit.rawValue).stintpack", isDirectory: true)
            if fm.fileExists(atPath: url.path) { return (url, source) }
        }
        return nil
    }

    func road(_ circuit: VenueCircuit) throws -> MiamiRoad {
        let survey = circuit == .spafrancorchamps ? "SpaSurvey" : "FilmRoads"
        let directory = root.appendingPathComponent("unreal/StintUE5/Content/\(survey)", isDirectory: true)
        let road = try MiamiRoad(circuit: circuit, directory: directory)
        guard road.lineSHA256 != nil, road.stations.count == road.canonicalLine.count else {
            throw ReplayError.invalid("Missing canonical racing line for \(circuit.rawValue).")
        }
        return road
    }
}

private struct Input {
    let pack: RacePack?
    let replay: RaceReplay
    let source, replaySHA256: String
    let road: MiamiRoad

    init(_ options: Options, circuit: VenueCircuit) throws {
        road = try options.road(circuit)
        if options.library {
            guard let location = options.pack(circuit) else {
                throw ReplayError.invalid("No locked pack found for \(circuit.rawValue).")
            }
            // No repairs or backfills on the user's copy. The read verifies the
            // replay, raw data, extras, geometry, motion and every audio file.
            let verified = try RacePackLock.read(from: location.url, verifyLock: true, refreshMotion: false)
            let m = verified.manifest
            guard m.locked, m.circuitID == circuit.rawValue, m.year == 2026, m.sessionKey > 0,
                  m.trajectoryVersion == 2, m.lineSHA256 == road.lineSHA256, m.roadSHA256 == road.roadSHA256 else {
                throw ReplayError.invalid("The version or survey in the pack does not match \(circuit.rawValue).")
            }
            source = location.source
            pack = verified
            replay = verified.replay
            replaySHA256 = m.replaySHA256
        } else {
            let fixture = options.root.appendingPathComponent("apple/races/2026-09-06-monza.json")
            let data = try Data(contentsOf: fixture, options: .mappedIfSafe)
            let raw = try JSONDecoder().decode(RaceReplay.self, from: data).validated()
            replay = raw.preparingMotion()
            source = options.limitUs == nil ? "historical" : "preview"
            pack = nil
            replaySHA256 = RacePackLock.sha256Hex(data)
        }
        guard replay.trajectoryVersion == 2, replay.recordings.allSatisfy({ $0.motion != nil }) else {
            throw ReplayError.invalid("Input requires prepared v2 motion.")
        }
    }

    /// Copy only explicitly requested and hash-verified local radio. Never ship
    /// an origin URL, absolute path or a reference to an unavailable sound.
    func copyRadio(_ include: Bool, through end: Double, in directory: URL) throws -> ([TeamRadioClip], [Wire.File]) {
        guard let pack else { return ([], []) }
        var audio: [String: Wire.File] = [:]
        var clips: [TeamRadioClip] = []
        for clip in pack.extras.teamRadio where clip.time <= end {
            var local: String?
            if include, let name = clip.localAudioFilename, let path = pack.audioURL(for: clip),
               name.range(of: #"^[A-Za-z0-9_-][A-Za-z0-9._-]*\.(mp3|m4a|wav)$"#, options: .regularExpression) != nil,
               let expected = pack.manifest.audioChecksums[name] {
                if audio[name] == nil {
                    let bytes = try Data(contentsOf: path)
                    guard RacePackLock.sha256Hex(bytes) == expected else {
                        throw ReplayError.invalid("Radio file changed during export.")
                    }
                    try fm.createDirectory(at: directory.appendingPathComponent("audio"), withIntermediateDirectories: true)
                    audio[name] = try Wire.write(bytes, in: directory, base: "audio/" + (name as NSString).deletingPathExtension,
                                                 ext: (name as NSString).pathExtension, hashed: false)
                }
                local = name
            }
            clips.append(TeamRadioClip(id: clip.id, time: clip.time, driverID: clip.driverID,
                                       driverNumber: clip.driverNumber, driverName: clip.driverName,
                                       teamColor: clip.teamColor, localAudioFilename: local,
                                       durationSeconds: clip.durationSeconds, transcript: clip.transcript))
        }
        return (clips, audio.values.sorted { $0.path < $1.path })
    }

    func export(_ options: Options, in directory: URL) throws -> Wire.Manifest {
        let sampler = try WebSampler(replay: replay, road: road)
        let durationUs = min(Wire.microseconds(replay.duration), options.limitUs ?? Int.max)
        let end = Wire.seconds(durationUs)
        let data = pack?.extras ?? .empty
        // Native event feeds can run beyond the final usable vehicle fix.
        // Keep the complete event history when exporting a full session.
        let cutoff = options.limitUs == nil ? Double.infinity : end
        let (radio, audio) = try copyRadio(options.radio, through: cutoff, in: directory)
        let extras = Wire.Extras(
            raceControl: data.raceControl.filter { $0.time <= cutoff }, weather: data.weather.filter { $0.time <= cutoff },
            teamRadio: radio, overtakes: data.overtakes.filter { $0.time <= cutoff },
            lapTelemetry: data.lapTelemetry.filter { $0.time <= cutoff },
            classifications: options.limitUs == nil ? data.classifications : [],
            timing: sampler.driverTiming(through: end), startingRedsUntil: data.startingReds(for: replay)?.upperBound)
        let metadata = try Wire.write(Wire.json(extras), in: directory, base: "extras", ext: "json")
        let film = CircuitFilm.plan(road: road, replay: replay, formation: sampler.formation)
            .flatMap { $0.interval.upperBound <= end ? Wire.Film($0) : nil }
        try fm.createDirectory(at: directory.appendingPathComponent("chunks"), withIntermediateDirectories: false)
        let chunks = try sampler.chunks(in: directory, durationUs: durationUs, workers: options.workers)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let drivers = replay.recordings.map { rec in
            var driver = rec.driver
            if driver.team == nil { driver.team = Grid2026.drivers.first { $0.id == driver.id }?.team ?? "" }
            return driver
        }
        var manifest = Wire.Manifest(
            version: 1, circuitId: road.circuit.rawValue, year: 2026, title: replay.title,
            source: durationUs < Wire.microseconds(replay.duration) ? "preview" : source,
            durationUs: durationUs, firstPlaybackUs: min(durationUs, Wire.microseconds(replay.firstPlaybackTime)),
            stepUs: Wire.stepUs, padding: Wire.padding, length: sampler.timing.length, totalLaps: replay.totalLaps,
            sessionKey: pack?.manifest.sessionKey, startDate: replay.startDate.map { iso.string(from: $0) },
            trajectoryVersion: 2, lineSHA256: road.lineSHA256!, roadSHA256: road.roadSHA256,
            replaySHA256: replaySHA256, drivers: drivers, chunks: chunks, extras: metadata, audio: audio, film: film)
        manifest.revision = try manifest.digest()
        if options.reference {
            try sampler.reference(durationUs: durationUs).write(to: directory.appendingPathComponent("reference.json"))
        }
        try Wire.json(manifest).write(to: directory.appendingPathComponent("manifest.json"))
        try Wire.Manifest.read(directory).verify(in: directory, circuit: road.circuit)
        return manifest
    }
}

@main
private enum Exporter {
    static func main() {
        do { try run(Options()) }
        catch {
            report(error.localizedDescription)
            exit(1)
        }
    }

    /// Stage a complete sibling directory on the same volume. Refuse to
    /// replace unrelated folders or alter an active replay if validation fails.
    private static func install(_ circuit: VenueCircuit, options: Options) throws -> Wire.Manifest {
        let destination = options.output.appendingPathComponent(circuit.rawValue, isDirectory: true)
        let existing = fm.fileExists(atPath: destination.path)
        if existing {
            let properties = try destination.resourceValues(forKeys: [.isSymbolicLinkKey])
            guard properties.isSymbolicLink != true, let current = try? Wire.Manifest.read(destination),
                  current.circuitId == circuit.rawValue, current.version == 1 else {
                throw ReplayError.invalid("Refusing to replace an unrelated folder at \(destination.path).")
            }
            try current.checkInventory(in: destination)
        }
        let staging = options.output.appendingPathComponent(".stint-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: staging) }
        let input = try Input(options, circuit: circuit)
        let manifest = try input.export(options, in: staging)
        if existing {
            _ = try fm.replaceItemAt(destination, withItemAt: staging)
        } else {
            try fm.moveItem(at: staging, to: destination)
        }
        return manifest
    }

    private static func run(_ options: Options) throws {
        if options.library && !options.check && !VenueCircuit.allCases.contains(where: { options.pack($0) != nil }) {
            throw ReplayError.invalid("No Stint race packs found in \(options.libraryRoot.path).")
        }
        if !options.check { try fm.createDirectory(at: options.output, withIntermediateDirectories: true) }
        let url = options.output.appendingPathComponent("index.json")
        if !options.check, fm.fileExists(atPath: url.path) {
            let props = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard props.isRegularFile == true, props.isSymbolicLink != true, let size = props.fileSize, size < 64_000,
                  let prior = try? JSONDecoder().decode([String: String].self, from: Data(contentsOf: url)),
                  prior.allSatisfy({ VenueCircuit(rawValue: $0.key) != nil && ["preview", "historical"].contains($0.value) }) else {
                throw ReplayError.invalid("Refusing to replace an unrelated file at \(url.path).")
            }
        }
        var index: [String: String] = [:]
        var failures = [String]()
        for circuit in VenueCircuit.allCases {
            let id = circuit.rawValue
            let destination = options.output.appendingPathComponent(id, isDirectory: true)
            let exists = fm.fileExists(atPath: destination.path)
            let selected = options.selected.isEmpty || options.selected.contains(id)
            let shouldExport = !options.check && selected &&
                (options.library ? options.pack(circuit) != nil || !options.selected.isEmpty : circuit == .monza)
            if !shouldExport && !exists && !(options.check && !options.selected.isEmpty && selected) { continue }
            if options.check && !selected { continue }
            do {
                let start = Date()
                let manifest: Wire.Manifest
                if shouldExport {
                    report("Sampling \(id)…")
                    manifest = try install(circuit, options: options)
                } else {
                    manifest = try Wire.Manifest.read(destination)
                    try manifest.verify(in: destination, circuit: circuit)
                    let road = try options.road(circuit)
                    guard road.roadSHA256 == manifest.roadSHA256, road.lineSHA256 == manifest.lineSHA256 else {
                        throw ReplayError.invalid("Export was built for a different survey.")
                    }
                }
                index[id] = manifest.source
                let size = Double(manifest.files.reduce(0) { $0 + $1.bytes }) / 1_048_576
                let elapsed = Date().timeIntervalSince(start)
                let stats = String(format: "%.2f MiB in %.2f s", size, elapsed)
                report("\(id) · \(manifest.drivers.count) drivers · \(manifest.chunks.count) chunks · \(stats) · \(manifest.revision.prefix(12))")
            } catch {
                report("Skipping \(id). \(error.localizedDescription)")
                failures.append(id)
            }
        }
        guard !index.isEmpty else { throw ReplayError.invalid("No verified replay exports found.") }
        if options.check {
            let published = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: url))
            guard (options.selected.isEmpty && published == index) ||
                    (!options.selected.isEmpty && published.filter({ options.selected.contains($0.key) }) == index) else {
                throw ReplayError.invalid("The replay index disagrees with the verified exports.")
            }
        } else {
            try Wire.json(index).write(to: url, options: .atomic)
        }
        guard failures.isEmpty else { throw ReplayError.invalid("Invalid replays: " + failures.joined(separator: ", ")) }
        report("Verified \(index.count) replays in \(options.output.path).")
    }

}
