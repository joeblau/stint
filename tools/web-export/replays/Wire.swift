import Foundation

/// The browser counterpart is packages/replay-core/history/wire.ts.
/// Media times are integer microseconds. Extras preserve native seconds.
enum Wire {
    static let stepUs = 100_000
    static let padding = 11     // ±1 second for missing-telemetry estimation, plus a cubic neighbor.
    static let chunkUs = 30_000_000
    static let substeps = 10
    static let detailStride = 4 + (substeps - 1) * 64
    static let contactStride = 4 + (substeps - 1) * 8
    static let telemetryStride = 28
    static let maxBytes = 20 * 1_024 * 1_024

    /// A gear change or position update must never appear before its source
    /// sample. A direct ceil(t * 1e6) could round exact ticks a microsecond late.
    static func microseconds(_ t: Double) -> Int {
        let us = Int((t * 1_000_000).rounded())
        return seconds(us) < t ? us + 1 : us
    }
    static func seconds(_ us: Int) -> Double { Double(us) / 1_000_000 }

    static func json<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    struct File: Codable {
        let path: String
        let bytes: Int
        let sha256: String

        /// Keep staging and validation within a single output directory.
        func verify(in directory: URL) throws {
            let parts = path.split(separator: "/", omittingEmptySubsequences: false)
            guard path.count <= 256,
                  parts.allSatisfy({ $0.range(of: #"^[A-Za-z0-9_-][A-Za-z0-9._-]*$"#,
                                              options: .regularExpression) != nil }),
                  (1...maxBytes).contains(bytes) else {
                throw ReplayError.invalid("Invalid replay asset \(path).")
            }
            let url = directory.appendingPathComponent(path).resolvingSymlinksInPath()
            guard url.path.hasPrefix(directory.resolvingSymlinksInPath().path + "/"),
                  let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size == bytes,
                  try RacePackLock.sha256Hex(Data(contentsOf: url, options: .mappedIfSafe)) == sha256 else {
                throw ReplayError.invalid("Replay asset failed validation at \(path).")
            }
        }
    }

    struct Chunk: Codable {
        let startUs, endUs: Int
        let path: String
        let bytes: Int
        let sha256: String
        let detailRows, contactRows: Int?
        let telemetry: File
        var poses: File { File(path: path, bytes: bytes, sha256: sha256) }
    }

    struct Film: Codable {
        let circuit, title: String
        let start: Double
        let hero: String
        let omitted: [String]
        let firstEye, secondEye: [Float]
        let longLens: Float
        let broadcast: Bool
        let ceiling, orbit: Float

        init(_ film: CircuitFilm) {
            circuit = film.circuit.rawValue
            title = film.title
            start = film.start
            hero = film.hero
            omitted = film.omitted.sorted()
            firstEye = [film.firstEye.x, film.firstEye.y, film.firstEye.z]
            secondEye = [film.secondEye.x, film.secondEye.y, film.secondEye.z]
            longLens = film.longLens
            broadcast = film.broadcast
            ceiling = film.ceiling
            orbit = film.orbit
        }
    }

    struct Manifest: Codable {
        let version: Int
        let circuitId: String
        let year: Int
        let title, source: String
        var revision = ""
        let durationUs, firstPlaybackUs, stepUs, padding: Int
        let length: Double
        let totalLaps, sessionKey: Int?
        let startDate: String?
        let trajectoryVersion: Int
        let lineSHA256, roadSHA256, replaySHA256: String
        let drivers: [Driver]
        let chunks: [Chunk]
        let extras: File
        let audio: [File]
        let film: Film?

        /// Hash the canonical metadata, including every asset hash and source identity.
        func digest() throws -> String {
            var content = self
            content.revision = ""
            return try RacePackLock.sha256Hex(Wire.json(content))
        }

        var files: [File] { [extras] + audio + chunks.flatMap { [$0.poses, $0.telemetry] } }

        static func read(_ directory: URL) throws -> Self {
            let url = directory.appendingPathComponent("manifest.json")
            let props = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard props.isRegularFile == true, props.isSymbolicLink != true,
                  let size = props.fileSize, size <= 2 * 1_024 * 1_024 else {
                throw ReplayError.invalid("Invalid replay manifest at \(url.path).")
            }
            return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
        }

        /// Replacing a generated directory must never remove user files.
        /// Refuse unexpected names even in a directory with a valid manifest.
        func checkInventory(in directory: URL) throws {
            let expected = Set(files.map(\.path)).union(["reference.json", "manifest.json"])
            func check(_ path: URL, prefix: String) throws {
                let keys: Set<URLResourceKey> = [.isSymbolicLinkKey, .isRegularFileKey, .isDirectoryKey]
                for url in try FileManager.default.contentsOfDirectory(at: path, includingPropertiesForKeys: Array(keys)) {
                    let name = prefix + url.lastPathComponent
                    let props = try url.resourceValues(forKeys: keys)
                    if props.isSymbolicLink != true {
                        if props.isRegularFile == true, expected.contains(name) { continue }
                        if props.isDirectory == true, ["chunks", "audio"].contains(name) {
                            try check(url, prefix: name + "/")
                            continue
                        }
                    }
                    throw ReplayError.invalid("Unexpected file in generated replay at \(url.path).")
                }
            }
            try check(directory, prefix: "")
        }

        func verify(in directory: URL, circuit: VenueCircuit) throws {
            guard version == 1, circuitId == circuit.rawValue, year == 2026,
                  source == "historical" || source == "preview",
                  (1...24).contains(drivers.count), (1...86_400_000_000).contains(durationUs),
                  (0...durationUs).contains(firstPlaybackUs), stepUs == Wire.stepUs, padding == Wire.padding,
                  trajectoryVersion == 2, !chunks.isEmpty, try digest() == revision else {
                throw ReplayError.invalid("Invalid replay manifest for \(circuit.rawValue).")
            }
            var end = 0
            for chunk in chunks {
                guard end < durationUs, chunk.startUs == end, chunk.endUs == min(end + Wire.chunkUs, durationUs),
                      (1...maxBytes).contains(chunk.telemetry.bytes) else {
                    throw ReplayError.invalid("Invalid replay interval for \(chunk.path).")
                }
                let count = (chunk.endUs - chunk.startUs + stepUs - 1) / stepUs + 2 * padding + 1
                let payload = chunk.telemetry.bytes - (drivers.count + 1) * 4
                let details = chunk.detailRows ?? 0
                let contacts = chunk.contactRows ?? 0
                guard (0...((count - 2 * padding - 1) * drivers.count)).contains(details),
                      (0...(details * substeps)).contains(contacts),
                      chunk.bytes == count * drivers.count * 64 + details * detailStride + contacts * contactStride,
                      payload >= 2 * drivers.count * Wire.telemetryStride, payload % Wire.telemetryStride == 0 else {
                    throw ReplayError.invalid("Malformed replay chunk \(chunk.path).")
                }
                end = chunk.endUs
            }
            guard end == durationUs else { throw ReplayError.invalid("Incomplete replay for \(circuitId).") }
            try checkInventory(in: directory)
            for file in files { try file.verify(in: directory) }
        }
    }

    struct Timing: Encodable {
        let crossings: [[Double]]
        let gridPosition: Int?
        let stints: [TyreStint]
        let pitStops: [PitStop]
        let movingStartDelay: Double
    }

    struct Extras: Encodable {
        let raceControl: [RaceControlEvent]
        let weather: [WeatherSample]
        let teamRadio: [TeamRadioClip]
        let overtakes: [OvertakeEvent]
        let lapTelemetry: [OfficialLapRecord]
        let classifications: [DriverClassification]
        let timing: [String: Timing]
        let startingRedsUntil: Double?
    }

    /// Asset paths are relative to the race manifest. Binary assets carry a content key
    /// so a cache hit from an older race revision cannot cross a survey or time change.
    static func write(_ data: Data, in directory: URL, base: String, ext: String, hashed: Bool = true) throws -> File {
        guard (1...maxBytes).contains(data.count) else {
            throw ReplayError.invalid("Invalid web asset size for \(base).")
        }
        let sha = RacePackLock.sha256Hex(data)
        let path = base + (hashed ? "-\(sha.prefix(16))" : "") + "." + ext
        try data.write(to: directory.appendingPathComponent(path), options: .withoutOverwriting)
        return File(path: path, bytes: data.count, sha256: sha)
    }
}
