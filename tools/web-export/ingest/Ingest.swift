import Darwin
import Foundation

private let files = FileManager.default
private let usage = """
Usage: bash tools/web-export/ingest/ingest.sh --circuit ID (--archive PATH | --download | --check)
                                           [--stint-dir PATH] [--export PATH]

  --archive PATH    Read saved OpenF1 JSON responses offline (see README).
  --download        Request an authorized historical 2026 race from OpenF1.
  --check           Verify the staged pack offline without changing it.
  --stint-dir PATH  Private library under build/ (default build/web-library).
  --export PATH     Also export verified browser files to a new directory.

Existing packs are checked and reused. Team radio is omitted.
"""

private func log(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

private struct Options {
    enum Mode { case archive(URL), download, check }
    let root: URL
    let race: SeasonRace
    let venue: VenueCircuit
    let library: URL
    let mode: Mode
    let output: URL?

    // Foundation only resolves symlinks on existing paths. Resolve the nearest
    // existing parent before comparing new destinations, including /var aliases.
    private static func canonicalDirectory(_ value: String) -> URL {
        var parent = URL(fileURLWithPath: value, isDirectory: true).standardizedFileURL
        var missing: [String] = []
        while parent.path != "/", !files.fileExists(atPath: parent.path) {
            missing.append(parent.lastPathComponent)
            parent.deleteLastPathComponent()
        }
        return missing.reversed().reduce(parent.resolvingSymlinksInPath()) {
            $0.appendingPathComponent($1, isDirectory: true)
        }
    }

    init() throws {
        var args = CommandLine.arguments.dropFirst().makeIterator()
        guard let repo = args.next() else { throw ReplayError.invalid(usage) }
        root = Self.canonicalDirectory(repo)
        var selected: String?
        var action: Mode?
        var customLibrary: URL?
        var export: URL?
        while let flag = args.next() {
            func value() throws -> String {
                guard let text = args.next(), !text.isEmpty, !text.hasPrefix("-") else {
                    throw ReplayError.invalid("Missing value for \(flag).")
                }
                return text
            }
            func path() throws -> URL {
                Self.canonicalDirectory(try value())
            }
            switch flag {
            case "--help", "-h": print(usage); exit(0)
            case "--circuit" where selected == nil: selected = try value().lowercased()
            case "--archive" where action == nil: action = .archive(try path())
            case "--download" where action == nil: action = .download
            case "--check" where action == nil: action = .check
            case "--stint-dir" where customLibrary == nil: customLibrary = try path()
            case "--export" where export == nil: export = try path()
            default: throw ReplayError.invalid("Unknown or conflicting option \(flag).\n\(usage)")
            }
        }
        guard let action, let selected else { throw ReplayError.invalid(usage) }
        guard let race = Season2026.races.first(where: { $0.circuitID == selected }),
              let venue = VenueCircuit(rawValue: selected) else {
            throw ReplayError.invalid("Choose a single 2026 circuit: " + Season2026.races.map(\.circuitID).joined(separator: ", "))
        }
        self.race = race
        self.venue = venue
        mode = action
        let build = root.appendingPathComponent("build").resolvingSymlinksInPath()
        library = customLibrary ?? build.appendingPathComponent("web-library").resolvingSymlinksInPath()
        guard library.path.hasPrefix(build.path + "/") else {
            throw ReplayError.invalid("Use a private staging library under the repository's build/ directory.")
        }
        if let export {
            let destination = export.path + "/"
            let protected = [library, root.appendingPathComponent("apple").resolvingSymlinksInPath(),
                             root.appendingPathComponent("unreal").resolvingSymlinksInPath()]
            guard !files.fileExists(atPath: export.path),
                  protected.allSatisfy({ !destination.hasPrefix($0.path + "/") && !($0.path + "/").hasPrefix(destination) }) else {
                throw ReplayError.invalid("Use a new export folder outside the staging library and native sources.")
            }
        }
        output = export
    }
}

private struct Survey: Decodable {
    let circuit, roadSHA256, bankSHA256, lineSHA256: String

    static func load(_ venue: VenueCircuit) throws -> Survey {
        func bytes(_ name: String, _ ext: String) throws -> Data {
            guard let url = Bundle.main.url(forResource: name, withExtension: ext) else {
                throw ReplayError.invalid("Missing \(name).\(ext) in the native tool's resources.")
            }
            return try Data(contentsOf: url)
        }
        let expected = try JSONDecoder().decode(Self.self, from: bytes(venue.lineResource, "json"))
        let road = try MiamiRoad(circuit: venue)
        guard expected.circuit == venue.rawValue, road.roadSHA256 == expected.roadSHA256,
              road.lineSHA256 == expected.lineSHA256,
              try RacePackLock.sha256Hex(bytes(venue.bankResource, "bin")) == expected.bankSHA256 else {
            throw ReplayError.invalid("The bundled survey and canonical racing line disagree.")
        }
        return expected
    }

    func verify(_ url: URL) throws {
        let pack = try RacePackLock.read(from: url, verifyLock: true, refreshMotion: false)
        let m = pack.manifest
        guard m.circuitID == circuit, m.year == 2026, m.sessionKey > 0, pack.savedReplay.version == 1,
              m.trajectoryVersion == RaceTrajectoryOptimizer.currentVersion, m.trajectoryVersion == pack.replay.trajectoryVersion,
              m.rawReplaySHA256 != nil, m.motionSHA256 != nil, m.roadSHA256 == roadSHA256, m.lineSHA256 == lineSHA256,
              pack.replay.duration > 0, pack.replay.recordings.allSatisfy({ $0.motion != nil }) else {
            throw ReplayError.invalid("The pack does not match this race, survey or trajectory version.")
        }
        print("Verified \(circuit) · session \(m.sessionKey) · \(pack.replay.recordings.count) drivers · \(Int(pack.replay.duration)) s")
        if let summary = m.rectificationSummary { print(summary) }
    }
}

private func ingest(_ options: Options) async throws {
    let race = options.race
    let survey = try Survey.load(options.venue)
    _ = try race.circuit.loadCircuit()
    let storage = ReplayStorage(directory: options.library.appendingPathComponent("Replays"))
    let packURL = storage.packURL(for: race.circuitID)
    if case .check = options.mode { return try survey.verify(packURL) }

    // One client at a time across staging libraries. The kernel releases the
    // advisory lock on exit, including after an interrupted download.
    let lockPath = options.root.appendingPathComponent("build/web-tools/ingest/client.lock").path
    let lock = open(lockPath, O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK, 0o600)
    guard lock >= 0 else { throw ReplayError.invalid("Cannot lock the downloader: \(String(cString: strerror(errno))).") }
    defer { close(lock) }
    if files.fileExists(atPath: packURL.path) {
        log("Using existing pack \(packURL.path)")
        return try survey.verify(packURL)
    }
    let archive: URL?
    switch options.mode {
    case .archive(let folder): archive = folder
    case .download: archive = nil
    case .check: return
    }
    let cache = options.library.appendingPathComponent("OpenF1/\(race.circuitID)")
    let downloader = makeDownloader(archive: archive, cache: cache)
    let item = try await downloader.downloadPack(race) { fraction, message in
        if message == "Downloading team radio…" { return }
        let status = archive == nil ? message : message.replacingOccurrences(of: "Downloading", with: "Reading")
        log("\(Int(fraction * 100))%  \(status)")
    }
    // RacePackLock can replace an existing pack. Give it a fresh private name,
    // then verify every stream before exposing the pack to the replay exporter.
    let staging = storage.directory.appendingPathComponent(".ingest-\(UUID().uuidString)")
    defer { try? files.removeItem(at: staging) }
    _ = try RacePackLock.write(
        savedReplay: item.saved, rawReplay: item.raw, raceName: race.name, extras: item.extras,
        rectificationSummary: item.rectificationSummary, optimizationSummary: item.optimizationSummary,
        roadSHA256: item.roadSHA256, lineSHA256: item.lineSHA256, to: staging
    )
    try survey.verify(staging)
    try files.moveItem(at: staging, to: packURL)
    print("Staged \(packURL.path)")
}

@main private struct Ingest {
    static func main() async {
        do {
            let options = try Options()
            try await ingest(options)
            if let output = options.output {
                // A download can take minutes. Refuse to reuse a directory that
                // appeared after preflight, even if a concurrent export has finished.
                try files.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: true)
                guard mkdir(output.path, 0o700) == 0 else {
                    throw ReplayError.invalid("Cannot create a fresh export folder at \(output.path).")
                }
                let exporter = Process()
                exporter.executableURL = URL(fileURLWithPath: "/bin/bash")
                exporter.arguments = [options.root.appendingPathComponent("tools/web-export/replays/export.sh").path,
                                      "--stint-dir", options.library.path, "--circuit", options.race.circuitID,
                                      "--out", output.path]
                try exporter.run()
                exporter.waitUntilExit()
                guard exporter.terminationStatus == 0 else { throw ReplayError.invalid("Web export failed. The verified pack remains available.") }
            }
        } catch {
            log("Ingest failed: \(error.localizedDescription)")
            exit(1)
        }
    }
}
