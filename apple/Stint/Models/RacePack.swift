import Foundation
import CryptoKit

// MARK: - Track Status & Race Control

enum TrackFlagState: String, Codable, Equatable, Sendable {
    case green
    case yellow
    case doubleYellow
    case virtualSafetyCar
    case safetyCar
    case red
    case chequered

    var label: String {
        switch self {
        case .green: "Green"
        case .yellow: "Yellow"
        case .doubleYellow: "Double Yellow"
        case .virtualSafetyCar: "VSC"
        case .safetyCar: "Safety Car"
        case .red: "Red Flag"
        case .chequered: "Chequered"
        }
    }

    var isAlert: Bool {
        switch self {
        case .green, .chequered: false
        case .yellow, .doubleYellow, .virtualSafetyCar, .safetyCar, .red: true
        }
    }
}

struct RaceControlEvent: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let time: Double
    let category: String
    let flag: String?
    let scope: String?
    let sector: Int?
    let driverNumber: Int?
    let lapNumber: Int?
    let message: String

    init(
        id: String,
        time: Double,
        category: String,
        flag: String? = nil,
        scope: String? = nil,
        sector: Int? = nil,
        driverNumber: Int? = nil,
        lapNumber: Int? = nil,
        message: String
    ) {
        self.id = id
        self.time = time
        self.category = category
        self.flag = flag
        self.scope = scope
        self.sector = sector
        self.driverNumber = driverNumber
        self.lapNumber = lapNumber
        self.message = message
    }
}

// MARK: - Weather

struct WeatherSample: Codable, Equatable, Sendable {
    let time: Double
    let airTemperature: Double
    let trackTemperature: Double
    let humidity: Double
    let pressure: Double
    let windSpeed: Double
    /// Wind bearing in degrees (`0..<360`).
    let windDirection: Double
    /// Dry (`0`) through heavy rain (`1`).
    let rainfall: Double
}

enum WeatherOverride: String, CaseIterable, Identifiable, Equatable, Sendable {
    case auto = "Live Pack"
    case clear = "Clear"
    case overcast = "Overcast"
    case lightRain = "Rain"
    case heavyRain = "Heavy Rain"

    var id: String { rawValue }

    var symbol: String {
        switch self {
        case .auto: "cloud.sun.fill"
        case .clear: "sun.max.fill"
        case .overcast: "cloud.fill"
        case .lightRain: "cloud.rain.fill"
        case .heavyRain: "cloud.heavyrain.fill"
        }
    }

    func resolved(from base: WeatherSample?) -> WeatherSample? {
        switch self {
        case .auto:
            return base
        case .clear:
            let air = base?.airTemperature ?? 25.0
            return WeatherSample(
                time: base?.time ?? 0,
                airTemperature: air,
                trackTemperature: max(base?.trackTemperature ?? 40.0, air + 10.0),
                humidity: min(base?.humidity ?? 42.0, 50.0),
                pressure: base?.pressure ?? 1013.2,
                windSpeed: base?.windSpeed ?? 3.0,
                windDirection: RacePackExtras.normalizedDegrees(base?.windDirection ?? 180.0),
                rainfall: 0.0
            )
        case .overcast:
            let air = base?.airTemperature ?? 19.0
            return WeatherSample(
                time: base?.time ?? 0,
                airTemperature: air,
                trackTemperature: min(base?.trackTemperature ?? 25.0, air + 8.0),
                humidity: max(base?.humidity ?? 72.0, 68.0),
                pressure: base?.pressure ?? 1009.0,
                windSpeed: max(base?.windSpeed ?? 5.0, 4.0),
                windDirection: RacePackExtras.normalizedDegrees(base?.windDirection ?? 180.0),
                rainfall: 0.0
            )
        case .lightRain:
            let air = base?.airTemperature ?? 17.0
            return WeatherSample(
                time: base?.time ?? 0,
                airTemperature: air,
                trackTemperature: min(base?.trackTemperature ?? 20.0, air + 4.0),
                humidity: max(base?.humidity ?? 84.0, 82.0),
                pressure: base?.pressure ?? 1004.0,
                windSpeed: max(base?.windSpeed ?? 6.5, 5.5),
                windDirection: RacePackExtras.normalizedDegrees(base?.windDirection ?? 180.0),
                rainfall: 0.45
            )
        case .heavyRain:
            let air = base?.airTemperature ?? 15.0
            return WeatherSample(
                time: base?.time ?? 0,
                airTemperature: air,
                trackTemperature: min(base?.trackTemperature ?? 17.0, air + 2.0),
                humidity: max(base?.humidity ?? 95.0, 92.0),
                pressure: base?.pressure ?? 998.0,
                windSpeed: max(base?.windSpeed ?? 10.0, 9.0),
                windDirection: RacePackExtras.normalizedDegrees(base?.windDirection ?? 180.0),
                rainfall: 1.0
            )
        }
    }
}

// MARK: - Team Radio, Overtakes, Official Laps & Classification

struct TeamRadioClip: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let time: Double
    let driverID: String
    let driverNumber: Int
    let driverName: String
    let teamColor: String
    let remoteURL: String?
    let localAudioFilename: String?
    let durationSeconds: Double?
    let transcript: String?

    init(
        id: String,
        time: Double,
        driverID: String,
        driverNumber: Int,
        driverName: String,
        teamColor: String,
        remoteURL: String? = nil,
        localAudioFilename: String? = nil,
        durationSeconds: Double? = nil,
        transcript: String? = nil
    ) {
        self.id = id
        self.time = time
        self.driverID = driverID
        self.driverNumber = driverNumber
        self.driverName = driverName
        self.teamColor = teamColor
        self.remoteURL = remoteURL
        self.localAudioFilename = localAudioFilename
        self.durationSeconds = durationSeconds
        self.transcript = transcript
    }
}

struct OvertakeEvent: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let time: Double
    let overtakingDriverID: String
    let overtakenDriverID: String
    let position: Int
}

struct OfficialLapRecord: Codable, Equatable, Sendable {
    let driverID: String
    let lapNumber: Int
    let time: Double
    let lapDuration: Double?
    let sector1: Double?
    let sector2: Double?
    let sector3: Double?
    let segmentsSector1: [Int]?
    let segmentsSector2: [Int]?
    let segmentsSector3: [Int]?
    let i1Speed: Double?
    let i2Speed: Double?
    let stSpeed: Double?
    let isPitOutLap: Bool

    init(
        driverID: String,
        lapNumber: Int,
        time: Double,
        lapDuration: Double? = nil,
        sector1: Double? = nil,
        sector2: Double? = nil,
        sector3: Double? = nil,
        segmentsSector1: [Int]? = nil,
        segmentsSector2: [Int]? = nil,
        segmentsSector3: [Int]? = nil,
        i1Speed: Double? = nil,
        i2Speed: Double? = nil,
        stSpeed: Double? = nil,
        isPitOutLap: Bool = false
    ) {
        self.driverID = driverID
        self.lapNumber = lapNumber
        self.time = time
        self.lapDuration = lapDuration
        self.sector1 = sector1
        self.sector2 = sector2
        self.sector3 = sector3
        self.segmentsSector1 = segmentsSector1
        self.segmentsSector2 = segmentsSector2
        self.segmentsSector3 = segmentsSector3
        self.i1Speed = i1Speed
        self.i2Speed = i2Speed
        self.stSpeed = stSpeed
        self.isPitOutLap = isPitOutLap
    }
}

enum ClassificationStatus: String, Codable, Equatable, Sendable {
    case finished
    case dnf
    case dns
    case dsq
}

struct DriverClassification: Codable, Equatable, Sendable {
    let driverID: String
    let gridPosition: Int?
    let finishPosition: Int?
    let points: Double?
    let status: ClassificationStatus
    let lapsCompleted: Int?

    init(
        driverID: String,
        gridPosition: Int? = nil,
        finishPosition: Int? = nil,
        points: Double? = nil,
        status: ClassificationStatus = .finished,
        lapsCompleted: Int? = nil
    ) {
        self.driverID = driverID
        self.gridPosition = gridPosition
        self.finishPosition = finishPosition
        self.points = points
        self.status = status
        self.lapsCompleted = lapsCompleted
    }
}

// MARK: - Race Pack Extras & As-Of Timeline Queries

struct RacePackExtras: Codable, Equatable, Sendable {
    let raceControl: [RaceControlEvent]
    let weather: [WeatherSample]
    let teamRadio: [TeamRadioClip]
    let overtakes: [OvertakeEvent]
    let lapTelemetry: [OfficialLapRecord]
    let classifications: [DriverClassification]

    init(
        raceControl: [RaceControlEvent] = [],
        weather: [WeatherSample] = [],
        teamRadio: [TeamRadioClip] = [],
        overtakes: [OvertakeEvent] = [],
        lapTelemetry: [OfficialLapRecord] = [],
        classifications: [DriverClassification] = []
    ) {
        self.raceControl = raceControl
        self.weather = weather
        self.teamRadio = teamRadio
        self.overtakes = overtakes
        self.lapTelemetry = lapTelemetry
        self.classifications = classifications
    }

    static let empty = RacePackExtras()

    /// Only the final hold before a recorded release can be recovered from
    /// these feeds. Session starts, green pit signals and red flags also occur
    /// during the race and cannot establish a standing start.
    func startingReds(for replay: RaceReplay) -> Range<Double>? {
        guard let release = raceControl.lazy.filter({ event in
            guard event.time.isFinite, event.time >= 0, event.time <= 5,
                  (event.lapNumber ?? 1) <= 1, event.driverNumber == nil else { return false }
            let cue = event.message.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            return cue == "RACE START" || cue == "LIGHTS OUT"
        }).map(\.time).min(), release > 0 else { return nil }

        // OpenF1 may pad a missing opening sample with the first available
        // location and nil speed. Require actual stopped telemetry from the
        // majority of the field before permitting a red gantry.
        var stopped = 0
        for recording in replay.recordings {
            let opening = recording.samples.prefix { $0.time <= min(release, 1) }
            if let speed = opening.first(where: { $0.speedKPH != nil })?.speedKPH, speed <= 1 {
                stopped += 1
            }
        }
        return stopped > replay.recordings.count / 2 ? 0..<release : nil
    }

    var isEmpty: Bool {
        raceControl.isEmpty
            && weather.isEmpty
            && teamRadio.isEmpty
            && overtakes.isEmpty
            && lapTelemetry.isEmpty
            && classifications.isEmpty
    }

    var includedStreams: [String] {
        var streams: [String] = []
        if !raceControl.isEmpty { streams.append("race_control") }
        if !weather.isEmpty { streams.append("weather") }
        if !teamRadio.isEmpty { streams.append("team_radio") }
        if !overtakes.isEmpty { streams.append("overtakes") }
        if !lapTelemetry.isEmpty { streams.append("lap_telemetry") }
        if !classifications.isEmpty { streams.append("classifications") }
        return streams
    }

    func weather(at time: Double) -> WeatherSample? {
        guard !weather.isEmpty, !time.isNaN else { return nil }
        var earliest = weather[0]
        var latest = weather[0]
        var before: WeatherSample?
        var after: WeatherSample?

        for sample in weather {
            if sample.time < earliest.time { earliest = sample }
            if sample.time > latest.time { latest = sample }
            if sample.time <= time {
                if let current = before {
                    if sample.time >= current.time { before = sample }
                } else {
                    before = sample
                }
            }
            if sample.time >= time {
                if let current = after {
                    if sample.time < current.time { after = sample }
                } else {
                    after = sample
                }
            }
        }

        guard let a = before else {
            return WeatherSample(
                time: earliest.time,
                airTemperature: earliest.airTemperature,
                trackTemperature: earliest.trackTemperature,
                humidity: earliest.humidity,
                pressure: earliest.pressure,
                windSpeed: earliest.windSpeed,
                windDirection: Self.normalizedDegrees(earliest.windDirection),
                rainfall: min(1, max(0, earliest.rainfall))
            )
        }
        guard let b = after else {
            return WeatherSample(
                time: latest.time,
                airTemperature: latest.airTemperature,
                trackTemperature: latest.trackTemperature,
                humidity: latest.humidity,
                pressure: latest.pressure,
                windSpeed: latest.windSpeed,
                windDirection: Self.normalizedDegrees(latest.windDirection),
                rainfall: min(1, max(0, latest.rainfall))
            )
        }

        let span = b.time - a.time
        guard span > 0 else {
            return WeatherSample(
                time: a.time,
                airTemperature: a.airTemperature,
                trackTemperature: a.trackTemperature,
                humidity: a.humidity,
                pressure: a.pressure,
                windSpeed: a.windSpeed,
                windDirection: Self.normalizedDegrees(a.windDirection),
                rainfall: min(1, max(0, a.rainfall))
            )
        }

        let fraction = min(1, max(0, (time - a.time) / span))
        let fromBearing = Self.normalizedDegrees(a.windDirection)
        let toBearing = Self.normalizedDegrees(b.windDirection)
        let deltaBearing = Self.normalizedDegrees(toBearing - fromBearing + 180) - 180
        let interpolatedBearing = Self.normalizedDegrees(fromBearing + deltaBearing * fraction)
        let interpolatedRain = a.rainfall + (b.rainfall - a.rainfall) * fraction

        return WeatherSample(
            time: time,
            airTemperature: a.airTemperature + (b.airTemperature - a.airTemperature) * fraction,
            trackTemperature: a.trackTemperature + (b.trackTemperature - a.trackTemperature) * fraction,
            humidity: a.humidity + (b.humidity - a.humidity) * fraction,
            pressure: a.pressure + (b.pressure - a.pressure) * fraction,
            windSpeed: a.windSpeed + (b.windSpeed - a.windSpeed) * fraction,
            windDirection: interpolatedBearing,
            rainfall: min(1, max(0, interpolatedRain))
        )
    }

    func trackState(at time: Double) -> TrackFlagState {
        let evaluated = evaluateTrackFlags(upTo: time)
        switch evaluated.trackWide {
        case .red, .chequered, .safetyCar, .virtualSafetyCar:
            return evaluated.trackWide
        case .doubleYellow:
            return .doubleYellow
        case .yellow:
            return evaluated.sectorFlags.values.contains(.doubleYellow) ? .doubleYellow : .yellow
        case .green:
            if evaluated.sectorFlags.values.contains(.doubleYellow) { return .doubleYellow }
            if !evaluated.sectorFlags.isEmpty { return .yellow }
            return .green
        }
    }

    func activeSectorYellows(at time: Double) -> Set<Int> {
        Set(evaluateTrackFlags(upTo: time).sectorFlags.keys)
    }

    func raceControlEvents(upTo time: Double) -> [RaceControlEvent] {
        guard !time.isNaN else { return [] }
        let eligible = raceControl.filter { $0.time <= time }
        return Self.ensureChronological(eligible, by: \.time)
    }

    func latestRaceControl(at time: Double, within window: Double = 25) -> RaceControlEvent? {
        guard !time.isNaN, window >= 0 else { return nil }
        let minTime = time - window
        var best: RaceControlEvent?
        for event in raceControl where event.time <= time && event.time >= minTime {
            if let current = best {
                if event.time >= current.time { best = event }
            } else {
                best = event
            }
        }
        return best
    }

    func radioClips(upTo time: Double, driverID: String? = nil) -> [TeamRadioClip] {
        guard !time.isNaN else { return [] }
        let eligible = teamRadio.filter { clip in
            clip.time <= time && (driverID == nil || clip.driverID == driverID)
        }
        return Self.ensureChronological(eligible, by: \.time)
    }

    func activeRadioClip(at time: Double, window: Double = 8) -> TeamRadioClip? {
        guard !time.isNaN, window >= 0 else { return nil }
        var active: TeamRadioClip?
        for clip in teamRadio where clip.time <= time {
            let duration: Double
            if let clipDuration = clip.durationSeconds, clipDuration.isFinite, clipDuration > 0 {
                duration = clipDuration
            } else {
                duration = window
            }
            guard time <= clip.time + duration else { continue }
            if let current = active {
                if clip.time >= current.time { active = clip }
            } else {
                active = clip
            }
        }
        return active
    }

    func overtakes(upTo time: Double) -> [OvertakeEvent] {
        guard !time.isNaN else { return [] }
        let eligible = overtakes.filter { $0.time <= time }
        return Self.ensureChronological(eligible, by: \.time)
    }

    func latestLapRecord(for driverID: String, upTo time: Double) -> OfficialLapRecord? {
        guard !time.isNaN else { return nil }
        var best: OfficialLapRecord?
        for record in lapTelemetry where record.driverID == driverID && record.time <= time {
            if let current = best {
                if record.time > current.time
                    || (record.time == current.time && record.lapNumber >= current.lapNumber)
                {
                    best = record
                }
            } else {
                best = record
            }
        }
        return best
    }

    func classification(for driverID: String) -> DriverClassification? {
        classifications.first { $0.driverID == driverID }
    }

    // MARK: - Helpers

    fileprivate static func normalizedDegrees(_ degrees: Double) -> Double {
        guard degrees.isFinite else { return 0 }
        let mod = degrees.truncatingRemainder(dividingBy: 360)
        let wrapped = mod < 0 ? mod + 360 : mod
        return (wrapped >= 360 || wrapped == 0) ? 0 : wrapped
    }

    private static func ensureChronological<T>(_ elements: [T], by time: (T) -> Double) -> [T] {
        guard elements.count > 1 else { return elements }
        for index in 1..<elements.count where time(elements[index]) < time(elements[index - 1]) {
            return elements.sorted { time($0) < time($1) }
        }
        return elements
    }

    private func evaluateTrackFlags(upTo time: Double) -> (trackWide: TrackFlagState, sectorFlags: [Int: TrackFlagState]) {
        var trackWide: TrackFlagState = .green
        var sectorFlags: [Int: TrackFlagState] = [:]

        for event in raceControlEvents(upTo: time) {
            let scope = event.scope?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
            if scope == "DRIVER" { continue }

            let category = event.category.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            let flag = event.flag?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
            let message = event.message.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()

            if category == "SAFETYCAR" || category == "SAFETY_CAR" || category == "SAFETY CAR" {
                if message.contains("VIRTUAL SAFETY CAR") || message.contains("VSC") {
                    if message.contains("ENDED") || message.contains("CLEAR") {
                        trackWide = .green
                        sectorFlags.removeAll()
                    } else if message.contains("DEPLOYED") || message.contains("ENDING") {
                        trackWide = .virtualSafetyCar
                    }
                } else if message.contains("SAFETY CAR") {
                    if message.contains("ENDED") || message.contains("CLEAR") {
                        trackWide = .green
                        sectorFlags.removeAll()
                    } else if message.contains("DEPLOYED")
                        || message.contains("IN THIS LAP")
                        || message.contains("PIT LANE")
                    {
                        trackWide = .safetyCar
                    }
                }
                continue
            }

            let isFlagEvent = !flag.isEmpty || category == "FLAG"
            if isFlagEvent {
                if flag == "BLUE" || flag == "BLACK" || flag == "BLACK AND WHITE" || flag == "BLACK AND ORANGE" {
                    continue
                }

                if scope == "SECTOR" || (scope.isEmpty && event.sector != nil) {
                    if let sector = event.sector {
                        if flag == "DOUBLE YELLOW" || (flag.isEmpty && message.contains("DOUBLE YELLOW")) {
                            sectorFlags[sector] = .doubleYellow
                        } else if flag == "YELLOW" || (flag.isEmpty && message.contains("YELLOW")) {
                            sectorFlags[sector] = .yellow
                        } else if flag == "CLEAR"
                            || flag == "GREEN"
                            || (flag.isEmpty && (message.contains("CLEAR") || message.contains("GREEN")))
                        {
                            sectorFlags.removeValue(forKey: sector)
                        }
                        continue
                    }
                }

                if flag == "CHEQUERED" || (flag.isEmpty && message.contains("CHEQUERED")) {
                    trackWide = .chequered
                    sectorFlags.removeAll()
                } else if flag == "RED" || (flag.isEmpty && message.contains("RED FLAG")) {
                    trackWide = .red
                    sectorFlags.removeAll()
                } else if flag == "DOUBLE YELLOW" || (flag.isEmpty && message.contains("DOUBLE YELLOW")) {
                    if trackWide == .green || trackWide == .yellow || trackWide == .doubleYellow {
                        trackWide = .doubleYellow
                    }
                } else if flag == "YELLOW" || (flag.isEmpty && message.contains("YELLOW")) {
                    if trackWide == .green || trackWide == .yellow || trackWide == .doubleYellow {
                        trackWide = .yellow
                    }
                } else if flag == "CLEAR"
                    || flag == "GREEN"
                    || (flag.isEmpty && (message.contains("TRACK CLEAR") || message.contains("GREEN")))
                {
                    trackWide = .green
                    sectorFlags.removeAll()
                }
                continue
            }

            // Fallback for unambiguous track status messages without Flag/SafetyCar category.
            let isStewardOrPenaltyNotice = message.contains("PENALTY")
                || message.contains("NOTED")
                || message.contains("INVESTIGATION")
                || message.contains("INCIDENT")
                || message.contains("INFRINGE")
                || message.contains("DELETED")
                || message.contains("REPRIMAND")
                || message.contains("STEWARDS")
            if isStewardOrPenaltyNotice { continue }

            if message == "RED FLAG" || message.hasPrefix("RED FLAG") {
                trackWide = .red
                sectorFlags.removeAll()
            } else if message == "CHEQUERED FLAG" || message.hasPrefix("CHEQUERED") {
                trackWide = .chequered
                sectorFlags.removeAll()
            } else if message == "TRACK CLEAR" {
                trackWide = .green
                sectorFlags.removeAll()
            } else if message.hasPrefix("VIRTUAL SAFETY CAR DEPLOYED")
                || message.hasPrefix("VIRTUAL SAFETY CAR ENDING")
            {
                trackWide = .virtualSafetyCar
            } else if message.hasPrefix("VIRTUAL SAFETY CAR ENDED") {
                trackWide = .green
                sectorFlags.removeAll()
            } else if message.hasPrefix("SAFETY CAR DEPLOYED")
                || message.hasPrefix("SAFETY CAR IN THIS LAP")
            {
                trackWide = .safetyCar
            } else if message.hasPrefix("SAFETY CAR ENDED") {
                trackWide = .green
                sectorFlags.removeAll()
            }
        }

        return (trackWide, sectorFlags)
    }
}

// MARK: - Race Pack Manifest & Bundle Model

struct RacePackManifest: Codable, Equatable, Sendable {
    let version: Int
    let circuitID: String
    let year: Int
    let sessionKey: Int
    let raceName: String
    let downloadedAt: Date
    let locked: Bool
    let circuitSHA256: String
    let replaySHA256: String
    let extrasSHA256: String
    let audioChecksums: [String: String]
    var includedStreams: [String]
    var motionSHA256: String?
    var rawReplaySHA256: String?
    let rectificationSummary: String?
    var trajectoryVersion: Int?
    var optimizationSummary: String?
    var roadSHA256: String?
    var lineSHA256: String?

    init(
        version: Int = 1,
        circuitID: String,
        year: Int,
        sessionKey: Int,
        raceName: String,
        downloadedAt: Date,
        locked: Bool = true,
        circuitSHA256: String,
        replaySHA256: String,
        extrasSHA256: String,
        audioChecksums: [String: String] = [:],
        includedStreams: [String] = [],
        motionSHA256: String? = nil,
        rawReplaySHA256: String? = nil,
        rectificationSummary: String? = nil,
        trajectoryVersion: Int? = nil,
        optimizationSummary: String? = nil,
        roadSHA256: String? = nil,
        lineSHA256: String? = nil
    ) {
        self.version = version
        self.circuitID = circuitID
        self.year = year
        self.sessionKey = sessionKey
        self.raceName = raceName
        self.downloadedAt = downloadedAt
        self.locked = locked
        self.circuitSHA256 = circuitSHA256
        self.replaySHA256 = replaySHA256
        self.extrasSHA256 = extrasSHA256
        self.audioChecksums = audioChecksums
        self.includedStreams = includedStreams
        self.motionSHA256 = motionSHA256
        self.rawReplaySHA256 = rawReplaySHA256
        self.rectificationSummary = rectificationSummary
        self.trajectoryVersion = trajectoryVersion
        self.optimizationSummary = optimizationSummary
        self.roadSHA256 = roadSHA256
        self.lineSHA256 = lineSHA256
    }
}

struct RacePack: Sendable {
    let manifest: RacePackManifest
    let savedReplay: SavedRaceReplay
    let extras: RacePackExtras
    let bundleURL: URL?

    init(
        manifest: RacePackManifest,
        savedReplay: SavedRaceReplay,
        extras: RacePackExtras,
        bundleURL: URL? = nil
    ) {
        self.manifest = manifest
        self.savedReplay = savedReplay
        self.extras = extras
        self.bundleURL = bundleURL
    }

    var replay: RaceReplay { savedReplay.replay }

    var isLockedAndVerified: Bool { manifest.locked }

    func audioURL(for clip: TeamRadioClip) -> URL? {
        guard let bundleURL,
              let filename = clip.localAudioFilename,
              RacePackLock.isSafeAudioFilename(filename) else {
            return nil
        }
        let url = bundleURL
            .appendingPathComponent("audio", isDirectory: true)
            .appendingPathComponent(filename, isDirectory: false)
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory),
              !isDirectory.boolValue else {
            return nil
        }
        return url
    }
}

// MARK: - Locked Bundle Storage & Integrity Verification

enum RacePackLock {
    private static let manifestFilename = "manifest.json"
    private static let replayFilename = "replay.json"
    private static let rawReplayFilename = "raw_replay.json"
    private static let extrasFilename = "extras.json"
    private static let audioDirectoryName = "audio"

    private static let motionFilename = "motion.bin"

    /// Independent of the race pack schema so a new fit can be generated
    /// from the verified replay without downloading any streams again.
    private struct MotionFile: Codable {
        static let currentVersion = 5
        let version: Int
        let replaySHA256: String
        let drivers: [ReplayMotion.Archive]

        static func encode(_ replay: RaceReplay, hash: String) throws -> Data {
            let drivers = replay.recordings.compactMap { $0.motion?.archive }
            guard drivers.count == replay.recordings.count else {
                throw ReplayError.invalid("Missing driver motion in race pack.")
            }
            let encoder = PropertyListEncoder()
            encoder.outputFormat = .binary
            return try encoder.encode(Self(version: currentVersion, replaySHA256: hash, drivers: drivers))
        }

        static func restore(_ replay: RaceReplay, data: Data, hash: String) -> RaceReplay? {
            guard let file = try? PropertyListDecoder().decode(Self.self, from: data),
                  file.version == currentVersion, file.replaySHA256 == hash else { return nil }
            return replay.restoringMotion(file.drivers)
        }
    }

    static func sha256Hex(_ data: Data) -> String {
        hexString(SHA256.hash(data: data))
    }

    static func circuitHash(_ circuit: [GeoPoint]) -> String {
        var hasher = SHA256()
        var count = UInt64(circuit.count).littleEndian
        withUnsafeBytes(of: &count) { hasher.update(bufferPointer: $0) }
        for point in circuit {
            let lat = point.latitude == 0 ? 0.0 : point.latitude
            let lon = point.longitude == 0 ? 0.0 : point.longitude
            var latBits = lat.bitPattern.littleEndian
            var lonBits = lon.bitPattern.littleEndian
            withUnsafeBytes(of: &latBits) { hasher.update(bufferPointer: $0) }
            withUnsafeBytes(of: &lonBits) { hasher.update(bufferPointer: $0) }
        }
        return hexString(hasher.finalize())
    }

    struct VerifiedBytes: Sendable {
        let data: Data
        let sha256: String
    }

    struct OptimizationInput: Sendable {
        let manifest: RacePackManifest
        let rawReplay: SavedRaceReplay?
        let fallbackSavedReplay: SavedRaceReplay?
        let extras: RacePackExtras
        let preEncodedRawReplay: VerifiedBytes?
        let preEncodedExtras: VerifiedBytes
        let audioFiles: [String: Data]
        let audioChecksums: [String: String]
    }

    static func write(
        savedReplay: SavedRaceReplay,
        rawReplay: SavedRaceReplay? = nil,
        preEncodedRawReplay: (data: Data, sha256: String)? = nil,
        raceName: String,
        extras: RacePackExtras = .empty,
        preEncodedExtras: (data: Data, sha256: String)? = nil,
        audioFiles: [String: Data] = [:],
        preComputedAudioChecksums: [String: String]? = nil,
        rectificationSummary: String? = nil,
        optimizationSummary: String? = nil,
        roadSHA256: String? = nil,
        lineSHA256: String? = nil,
        to bundleURL: URL
    ) throws -> RacePack {
        _ = try savedReplay.replay.validated()

        for filename in audioFiles.keys {
            guard isSafeAudioFilename(filename) else {
                throw ReplayError.invalid("Invalid audio filename in race pack: \(filename).")
            }
        }

        let manifestEncoder = JSONEncoder()
        manifestEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]

        try Task.checkCancellation()
        // Encode replay.json + SHA-256 concurrently with ReplayMotion fitting since
        // DriverRecording.CodingKeys excludes `motion` — 100% independent work.
        let savedForEncode = savedReplay
        var preparedSavedReplay = savedReplay
        let encodedReplayBox = UnsafeSendableBox<Result<(Data, String), Error>?>(nil)
        let prepGroup = DispatchGroup()
        prepGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { prepGroup.leave() }
            do {
                let data = try FastReplayJSON.encode(savedForEncode)
                let hash = sha256Hex(data)
                encodedReplayBox.value = .success((data, hash))
            } catch {
                encodedReplayBox.value = .failure(error)
            }
        }
        preparedSavedReplay.replay = preparedSavedReplay.replay.preparingMotion()
        prepGroup.wait()

        let (replayData, replayHash) = try encodedReplayBox.value!.get()

        let rawReplayData: Data?
        let rawReplayHash: String?
        if let pre = preEncodedRawReplay {
            rawReplayData = pre.data
            rawReplayHash = pre.sha256
        } else if let rawReplay {
            let data = try FastReplayJSON.encode(rawReplay)
            rawReplayData = data
            rawReplayHash = sha256Hex(data)
        } else {
            rawReplayData = nil
            rawReplayHash = nil
        }

        let extrasData: Data
        let extrasHash: String
        if let pre = preEncodedExtras {
            extrasData = pre.data
            extrasHash = pre.sha256
        } else {
            let compactEncoder = JSONEncoder()
            compactEncoder.outputFormatting = [.sortedKeys]
            let data = try compactEncoder.encode(extras)
            extrasData = data
            extrasHash = sha256Hex(data)
        }

        try Task.checkCancellation()
        let motionData = try MotionFile.encode(preparedSavedReplay.replay, hash: replayHash)

        let audioChecksums: [String: String]
        if let pre = preComputedAudioChecksums, pre.count == audioFiles.count {
            audioChecksums = pre
        } else {
            var computed: [String: String] = [:]
            computed.reserveCapacity(audioFiles.count)
            for (filename, data) in audioFiles {
                computed[filename] = sha256Hex(data)
            }
            audioChecksums = computed
        }

        var streams = extras.includedStreams + ["motion"]
        if rawReplayHash != nil { streams.append("raw_telemetry") }
        if preparedSavedReplay.replay.trajectoryVersion != nil { streams.append("optimized_trajectory") }

        let manifest = RacePackManifest(
            version: 1,
            circuitID: preparedSavedReplay.circuitID,
            year: preparedSavedReplay.year,
            sessionKey: preparedSavedReplay.sessionKey,
            raceName: raceName,
            downloadedAt: preparedSavedReplay.downloadedAt,
            locked: true,
            circuitSHA256: circuitHash(preparedSavedReplay.replay.circuit),
            replaySHA256: replayHash,
            extrasSHA256: extrasHash,
            audioChecksums: audioChecksums,
            includedStreams: streams,
            motionSHA256: sha256Hex(motionData),
            rawReplaySHA256: rawReplayHash,
            rectificationSummary: rectificationSummary,
            trajectoryVersion: preparedSavedReplay.replay.trajectoryVersion,
            optimizationSummary: optimizationSummary,
            roadSHA256: roadSHA256,
            lineSHA256: lineSHA256
        )
        let manifestData = try manifestEncoder.encode(manifest)

        let fileManager = FileManager.default
        let parentURL = bundleURL.deletingLastPathComponent()
        try fileManager.createDirectory(at: parentURL, withIntermediateDirectories: true)

        let stagingURL = parentURL.appendingPathComponent(
            ".\(bundleURL.lastPathComponent).tmp-\(UUID().uuidString)",
            isDirectory: true
        )
        try fileManager.createDirectory(at: stagingURL, withIntermediateDirectories: true)
        var cleanupStaging = true
        defer {
            if cleanupStaging {
                try? fileManager.removeItem(at: stagingURL)
            }
        }

        try replayData.write(to: stagingURL.appendingPathComponent(replayFilename, isDirectory: false))
        if let rawReplayData {
            try rawReplayData.write(to: stagingURL.appendingPathComponent(rawReplayFilename, isDirectory: false))
        }
        try motionData.write(to: stagingURL.appendingPathComponent(motionFilename, isDirectory: false))
        try extrasData.write(to: stagingURL.appendingPathComponent(extrasFilename, isDirectory: false))

        if !audioFiles.isEmpty {
            let audioDirectoryURL = stagingURL.appendingPathComponent(audioDirectoryName, isDirectory: true)
            try fileManager.createDirectory(at: audioDirectoryURL, withIntermediateDirectories: true)
            for filename in audioFiles.keys.sorted() {
                if let data = audioFiles[filename] {
                    try data.write(to: audioDirectoryURL.appendingPathComponent(filename, isDirectory: false))
                }
            }
        }

        try manifestData.write(to: stagingURL.appendingPathComponent(manifestFilename, isDirectory: false))
        try Task.checkCancellation()

        if fileManager.fileExists(atPath: bundleURL.path) {
            _ = try fileManager.replaceItemAt(
                bundleURL,
                withItemAt: stagingURL,
                backupItemName: nil,
                options: .usingNewMetadataOnly
            )
        } else {
            do {
                try fileManager.moveItem(at: stagingURL, to: bundleURL)
            } catch let error as CocoaError where error.code == .fileWriteFileExists {
                _ = try fileManager.replaceItemAt(
                    bundleURL,
                    withItemAt: stagingURL,
                    backupItemName: nil,
                    options: .usingNewMetadataOnly
                )
            }
        }
        cleanupStaging = false

        return RacePack(
            manifest: manifest,
            savedReplay: preparedSavedReplay,
            extras: extras,
            bundleURL: bundleURL
        )
    }

    static func readManifest(from bundleURL: URL) throws -> RacePackManifest {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: bundleURL.path, isDirectory: &isDirectory),
              isDirectory.boolValue else {
            throw ReplayError.invalid("Race pack bundle not found at \(bundleURL.lastPathComponent).")
        }

        let manifestURL = bundleURL.appendingPathComponent(manifestFilename, isDirectory: false)
        let manifestData: Data
        do {
            manifestData = try Data(contentsOf: manifestURL, options: .mappedIfSafe)
        } catch {
            throw ReplayError.invalid("Race pack is missing \(manifestFilename).")
        }

        let manifest: RacePackManifest
        do {
            manifest = try JSONDecoder().decode(RacePackManifest.self, from: manifestData)
        } catch {
            throw ReplayError.invalid("Race pack \(manifestFilename) is corrupt or unreadable.")
        }

        guard manifest.version == 1 else {
            throw ReplayError.invalid("Unsupported race pack version \(manifest.version).")
        }
        return manifest
    }

    static func read(from bundleURL: URL, verifyLock: Bool = true, refreshMotion: Bool = false) throws -> RacePack {
        var manifest = try readManifest(from: bundleURL)
        if verifyLock && !manifest.locked {
            throw ReplayError.invalid("Race pack is unlocked and failed lock verification.")
        }

        let replayURL = bundleURL.appendingPathComponent(replayFilename, isDirectory: false)
        let replayData: Data
        do {
            replayData = try Data(contentsOf: replayURL, options: .mappedIfSafe)
        } catch {
            throw ReplayError.invalid("Race pack is missing \(replayFilename).")
        }

        let extrasURL = bundleURL.appendingPathComponent(extrasFilename, isDirectory: false)
        let extrasData: Data
        do {
            extrasData = try Data(contentsOf: extrasURL, options: .mappedIfSafe)
        } catch {
            throw ReplayError.invalid("Race pack is missing \(extrasFilename).")
        }

        if verifyLock {
            guard sha256Hex(replayData) == manifest.replaySHA256 else {
                throw ReplayError.invalid("Race pack integrity check failed: \(replayFilename) checksum mismatch.")
            }
            guard sha256Hex(extrasData) == manifest.extrasSHA256 else {
                throw ReplayError.invalid("Race pack integrity check failed: \(extrasFilename) checksum mismatch.")
            }
            if let expectedRawHash = manifest.rawReplaySHA256 {
                let rawURL = bundleURL.appendingPathComponent(rawReplayFilename, isDirectory: false)
                guard let rawData = try? Data(contentsOf: rawURL, options: .mappedIfSafe),
                      sha256Hex(rawData) == expectedRawHash else {
                    throw ReplayError.invalid("Race pack integrity check failed: \(rawReplayFilename) checksum mismatch.")
                }
            }
        }

        let decoder = JSONDecoder()
        var savedReplay: SavedRaceReplay
        do {
            savedReplay = try FastReplayJSON.decodeSavedReplay(from: replayData)
        } catch {
            throw ReplayError.invalid("Race pack \(replayFilename) is corrupt or unreadable.")
        }

        let extras: RacePackExtras
        do {
            extras = try decoder.decode(RacePackExtras.self, from: extrasData)
        } catch {
            throw ReplayError.invalid("Race pack \(extrasFilename) is corrupt or unreadable.")
        }

        _ = try savedReplay.replay.validated()

        if verifyLock {
            guard circuitHash(savedReplay.replay.circuit) == manifest.circuitSHA256 else {
                throw ReplayError.invalid("Race pack integrity check failed: circuit geometry checksum mismatch.")
            }
            guard savedReplay.circuitID == manifest.circuitID,
                  savedReplay.year == manifest.year,
                  savedReplay.sessionKey == manifest.sessionKey else {
                throw ReplayError.invalid("Race pack integrity check failed: manifest metadata does not match \(replayFilename).")
            }

            let fileManager = FileManager.default
            let audioDirectoryURL = bundleURL.appendingPathComponent(audioDirectoryName, isDirectory: true)
            for (filename, expectedHash) in manifest.audioChecksums {
                guard isSafeAudioFilename(filename) else {
                    throw ReplayError.invalid("Race pack integrity check failed: invalid audio filename \(filename).")
                }
                let audioFileURL = audioDirectoryURL.appendingPathComponent(filename, isDirectory: false)
                var isDirectory: ObjCBool = false
                guard fileManager.fileExists(atPath: audioFileURL.path, isDirectory: &isDirectory),
                      !isDirectory.boolValue else {
                    throw ReplayError.invalid("Race pack integrity check failed: missing audio file \(filename).")
                }
                let audioData: Data
                do {
                    audioData = try Data(contentsOf: audioFileURL, options: .mappedIfSafe)
                } catch {
                    throw ReplayError.invalid("Race pack integrity check failed: unreadable audio file \(filename).")
                }
                guard sha256Hex(audioData) == expectedHash else {
                    throw ReplayError.invalid("Race pack integrity check failed: audio file \(filename) checksum mismatch.")
                }
            }
        }

        // Only repair a derived file after verifying every original stream.
        // Explicit lock checks stay read-only and report damaged motion files.
        let motionURL = bundleURL.appendingPathComponent(motionFilename)
        var restored: RaceReplay?
        if verifyLock, let digest = manifest.motionSHA256 {
            if let data = try? Data(contentsOf: motionURL, options: .mappedIfSafe), sha256Hex(data) == digest {
                restored = MotionFile.restore(savedReplay.replay, data: data, hash: manifest.replaySHA256)
            } else if !refreshMotion {
                throw ReplayError.invalid("Race pack integrity check failed: motion.bin checksum mismatch.")
            }
        }
        savedReplay.replay = restored ?? savedReplay.replay.preparingMotion()
        if restored == nil, verifyLock, refreshMotion {
            try Task.checkCancellation()
            // Older bundles and read-only volumes can still play from memory.
            // Replace only the derived file and its manifest entry.
            do {
                let data = try MotionFile.encode(savedReplay.replay, hash: manifest.replaySHA256)
                var updated = manifest
                updated.motionSHA256 = sha256Hex(data)
                if !updated.includedStreams.contains("motion") { updated.includedStreams.append("motion") }
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
                let metadata = try encoder.encode(updated)
                if try readManifest(from: bundleURL) == manifest {
                    try data.write(to: motionURL, options: .atomic)
                    try metadata.write(to: bundleURL.appendingPathComponent(manifestFilename), options: .atomic)
                    manifest = updated
                }
            } catch {
                // A failed cache write never invalidates verified radio or timing.
            }
        }

        return RacePack(
            manifest: manifest,
            savedReplay: savedReplay,
            extras: extras,
            bundleURL: bundleURL
        )
    }

    static func verify(bundleURL: URL) -> Bool {
        do {
            _ = try read(from: bundleURL, verifyLock: true)
            return true
        } catch {
            return false
        }
    }

    /// Reads preserved raw unrectified telemetry from a race pack if present,
    /// enabling offline reprocessing whenever circuit geometry or motion algorithms improve.
    static func readRawReplay(from bundleURL: URL) throws -> SavedRaceReplay? {
        let rawURL = bundleURL.appendingPathComponent(rawReplayFilename, isDirectory: false)
        guard FileManager.default.fileExists(atPath: rawURL.path) else { return nil }
        let data = try Data(contentsOf: rawURL, options: .mappedIfSafe)
        return try FastReplayJSON.decodeSavedReplay(from: data)
    }

    /// Reads and verifies all pack checksums for optimization while avoiding wasted work:
    /// when `raw_replay.json` is present, decodes ONLY `raw_replay.json` and `extras.json`,
    /// completely skipping JSON decoding of the discarded `replay.json` and restoration of
    /// `motion.bin`, while returning the already-verified raw/extras/audio bytes and hashes
    /// so `write` never re-encodes or re-hashes them.
    static func readForOptimization(from bundleURL: URL, verifyLock: Bool = true) throws -> OptimizationInput {
        let manifest = try readManifest(from: bundleURL)
        if verifyLock && !manifest.locked {
            throw ReplayError.invalid("Race pack is unlocked and failed lock verification.")
        }

        let replayURL = bundleURL.appendingPathComponent(replayFilename, isDirectory: false)
        let replayData: Data
        do {
            replayData = try Data(contentsOf: replayURL, options: .mappedIfSafe)
        } catch {
            throw ReplayError.invalid("Race pack is missing \(replayFilename).")
        }

        let extrasURL = bundleURL.appendingPathComponent(extrasFilename, isDirectory: false)
        let extrasData: Data
        do {
            extrasData = try Data(contentsOf: extrasURL, options: .mappedIfSafe)
        } catch {
            throw ReplayError.invalid("Race pack is missing \(extrasFilename).")
        }

        let fileManager = FileManager.default
        let rawURL = bundleURL.appendingPathComponent(rawReplayFilename, isDirectory: false)
        let rawData: Data?
        if manifest.rawReplaySHA256 != nil {
            guard let data = try? Data(contentsOf: rawURL, options: .mappedIfSafe) else {
                throw ReplayError.invalid("Race pack integrity check failed: \(rawReplayFilename) checksum mismatch.")
            }
            rawData = data
        } else if fileManager.fileExists(atPath: rawURL.path) {
            rawData = try? Data(contentsOf: rawURL, options: .mappedIfSafe)
        } else {
            rawData = nil
        }

        let motionData: Data?
        if verifyLock, manifest.motionSHA256 != nil {
            let motionURL = bundleURL.appendingPathComponent(motionFilename, isDirectory: false)
            guard let data = try? Data(contentsOf: motionURL, options: .mappedIfSafe) else {
                throw ReplayError.invalid("Race pack integrity check failed: motion.bin checksum mismatch.")
            }
            motionData = data
        } else {
            motionData = nil
        }

        // Load and validate audio files (keeping bytes + expected hashes for zero re-read/re-hash on write).
        var audioFiles: [String: Data] = [:]
        var audioChecksums: [String: String] = [:]
        if !manifest.audioChecksums.isEmpty {
            audioFiles.reserveCapacity(manifest.audioChecksums.count)
            audioChecksums.reserveCapacity(manifest.audioChecksums.count)
            let audioDirectoryURL = bundleURL.appendingPathComponent(audioDirectoryName, isDirectory: true)
            for (filename, expectedHash) in manifest.audioChecksums {
                guard isSafeAudioFilename(filename) else {
                    throw ReplayError.invalid("Race pack integrity check failed: invalid audio filename \(filename).")
                }
                let audioFileURL = audioDirectoryURL.appendingPathComponent(filename, isDirectory: false)
                var isDir: ObjCBool = false
                guard fileManager.fileExists(atPath: audioFileURL.path, isDirectory: &isDir),
                      !isDir.boolValue else {
                    throw ReplayError.invalid("Race pack integrity check failed: missing audio file \(filename).")
                }
                let audioData: Data
                do {
                    audioData = try Data(contentsOf: audioFileURL, options: .mappedIfSafe)
                } catch {
                    throw ReplayError.invalid("Race pack integrity check failed: unreadable audio file \(filename).")
                }
                if verifyLock {
                    guard sha256Hex(audioData) == expectedHash else {
                        throw ReplayError.invalid("Race pack integrity check failed: audio file \(filename) checksum mismatch.")
                    }
                    audioChecksums[filename] = expectedHash
                } else {
                    audioChecksums[filename] = sha256Hex(audioData)
                }
                audioFiles[filename] = audioData
            }
        }

        // Verify SHA-256 checksums and decode JSON concurrently across independent streams.
        let group = DispatchGroup()
        let queue = DispatchQueue.global(qos: .userInitiated)

        let replayVerifyError = UnsafeSendableBox<Error?>(nil)
        if verifyLock {
            group.enter()
            queue.async {
                defer { group.leave() }
                if sha256Hex(replayData) != manifest.replaySHA256 {
                    replayVerifyError.value = ReplayError.invalid("Race pack integrity check failed: \(replayFilename) checksum mismatch.")
                }
            }
        }

        let motionVerifyError = UnsafeSendableBox<Error?>(nil)
        if verifyLock, let expectedMotionHash = manifest.motionSHA256, let motionData {
            group.enter()
            queue.async {
                defer { group.leave() }
                if sha256Hex(motionData) != expectedMotionHash {
                    motionVerifyError.value = ReplayError.invalid("Race pack integrity check failed: motion.bin checksum mismatch.")
                }
            }
        }

        let rawHashBox = UnsafeSendableBox<Result<String?, Error>>(.success(nil))
        if let rawData {
            group.enter()
            queue.async {
                defer { group.leave() }
                let hash = sha256Hex(rawData)
                if verifyLock, let expected = manifest.rawReplaySHA256, hash != expected {
                    rawHashBox.value = .failure(ReplayError.invalid("Race pack integrity check failed: \(rawReplayFilename) checksum mismatch."))
                } else {
                    rawHashBox.value = .success(hash)
                }
            }
        }

        let extrasResultBox = UnsafeSendableBox<Result<(RacePackExtras, String), Error>?>(nil)
        group.enter()
        queue.async {
            defer { group.leave() }
            let hash = sha256Hex(extrasData)
            if verifyLock && hash != manifest.extrasSHA256 {
                extrasResultBox.value = .failure(ReplayError.invalid("Race pack integrity check failed: \(extrasFilename) checksum mismatch."))
                return
            }
            do {
                let decoded = try JSONDecoder().decode(RacePackExtras.self, from: extrasData)
                extrasResultBox.value = .success((decoded, hash))
            } catch {
                extrasResultBox.value = .failure(ReplayError.invalid("Race pack \(extrasFilename) is corrupt or unreadable."))
            }
        }

        // Decode ONLY raw_replay.json when present; fall back to replay.json only for legacy packs.
        var decodedRaw: SavedRaceReplay?
        var decodedFallback: SavedRaceReplay?
        var decodeError: Error?
        if let rawData {
            do {
                decodedRaw = try FastReplayJSON.decodeSavedReplay(from: rawData)
            } catch {
                decodeError = ReplayError.invalid("Race pack \(rawReplayFilename) is corrupt or unreadable.")
            }
        } else {
            do {
                decodedFallback = try FastReplayJSON.decodeSavedReplay(from: replayData)
            } catch {
                decodeError = ReplayError.invalid("Race pack \(replayFilename) is corrupt or unreadable.")
            }
        }

        group.wait()

        // Propagate verification errors in the exact priority order of `read(...)`.
        if let err = replayVerifyError.value { throw err }
        let (extras, extrasHash) = try extrasResultBox.value!.get()
        let rawHash = try rawHashBox.value.get()
        if let err = decodeError { throw err }

        if let fallback = decodedFallback {
            _ = try fallback.replay.validated()
            if verifyLock {
                guard circuitHash(fallback.replay.circuit) == manifest.circuitSHA256 else {
                    throw ReplayError.invalid("Race pack integrity check failed: circuit geometry checksum mismatch.")
                }
                guard fallback.circuitID == manifest.circuitID,
                      fallback.year == manifest.year,
                      fallback.sessionKey == manifest.sessionKey else {
                    throw ReplayError.invalid("Race pack integrity check failed: manifest metadata does not match \(replayFilename).")
                }
            }
        } else if let raw = decodedRaw, verifyLock {
            guard raw.circuitID == manifest.circuitID,
                  raw.year == manifest.year,
                  raw.sessionKey == manifest.sessionKey else {
                throw ReplayError.invalid("Race pack integrity check failed: manifest metadata does not match \(rawReplayFilename).")
            }
        }

        if let err = motionVerifyError.value { throw err }

        let preRaw: VerifiedBytes? = if let rawData, let rawHash {
            VerifiedBytes(data: rawData, sha256: rawHash)
        } else {
            nil
        }

        return OptimizationInput(
            manifest: manifest,
            rawReplay: decodedRaw,
            fallbackSavedReplay: decodedFallback,
            extras: extras,
            preEncodedRawReplay: preRaw,
            preEncodedExtras: VerifiedBytes(data: extrasData, sha256: extrasHash),
            audioFiles: audioFiles,
            audioChecksums: audioChecksums
        )
    }

    // MARK: - Helpers

    fileprivate static func isSafeAudioFilename(_ filename: String) -> Bool {
        guard !filename.isEmpty,
              filename != ".",
              filename != "..",
              !filename.contains("/"),
              !filename.contains("\\"),
              !filename.contains("\0") else {
            return false
        }
        return true
    }

    private static func hexString(_ digest: SHA256.Digest) -> String {
        let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)
        var bytes: [UInt8] = []
        bytes.reserveCapacity(64)
        for byte in digest {
            bytes.append(hexDigits[Int(byte >> 4)])
            bytes.append(hexDigits[Int(byte & 0x0F)])
        }
        return String(decoding: bytes, as: UTF8.self)
    }
}

private final class UnsafeSendableBox<T>: @unchecked Sendable {
    var value: T
    init(_ value: T) { self.value = value }
}

// MARK: - Zero-Allocation Byte-Identical UTF-8 JSON Codec for SavedRaceReplay

enum FastReplayJSON {
    private struct FallbackToFoundation: Error {}

    private struct Pow5Pair {
        let lo: UInt64
        let hi: UInt64
    }

    private struct Pow5ParseEntry {
        let lo: UInt64
        let hi: UInt64
        let s: Int32
    }

    private struct StaticTables: @unchecked Sendable {
        static let minParseQ = -342
        static let maxParseQ = 308

        let pow5Split: UnsafeBufferPointer<Pow5Pair>       // 326 entries (Ryu e2 < 0)
        let pow5InvSplit: UnsafeBufferPointer<Pow5Pair>    // 292 entries (Ryu e2 >= 0)
        let pow5Parse: UnsafeBufferPointer<Pow5ParseEntry> // 651 entries (Eisel-Lemire -342...308)
        let digitTable: UnsafeBufferPointer<UInt8>         // 200 bytes ("00"..."99")
        let exactPow10: UnsafeBufferPointer<Double>        // 23 entries (1e0...1e22)

        static let shared = StaticTables()

        private init() {
            let splitPtr = UnsafeMutablePointer<Pow5Pair>.allocate(capacity: 326)
            let invPtr = UnsafeMutablePointer<Pow5Pair>.allocate(capacity: 292)
            let parseCount = Self.maxParseQ - Self.minParseQ + 1
            let parsePtr = UnsafeMutablePointer<Pow5ParseEntry>.allocate(capacity: parseCount)

            // 1. Positive powers 5^0 ... 5^325: builds both Ryu pow5Split[0..<326] and Eisel-Lemire pow5Parse[0...308]
            var pow5: [UInt64] = [1]
            pow5.reserveCapacity(14)
            for i in 0..<326 {
                if i > 0 {
                    var carry: UInt64 = 0
                    for k in 0..<pow5.count {
                        let prod = pow5[k].multipliedFullWidth(by: 5)
                        let (lo, c1) = prod.low.addingReportingOverflow(carry)
                        pow5[k] = lo
                        carry = prod.high &+ (c1 ? 1 : 0)
                    }
                    if carry != 0 { pow5.append(carry) }
                }
                let top = pow5[pow5.count - 1]
                let bitLen = (pow5.count - 1) * 64 + (64 - top.leadingZeroBitCount)

                // Top 125 bits for Ryu pow5Split
                let shift125 = bitLen - 125
                let (sLo, sHi) = Self.extract128(pow5, shift: shift125)
                splitPtr[i] = Pow5Pair(lo: sLo, hi: sHi)

                // Top 128 bits for Eisel-Lemire pow5Parse (q >= 0)
                if i <= Self.maxParseQ {
                    let shift128 = bitLen - 128
                    let (pLo, pHi) = Self.extract128(pow5, shift: shift128)
                    parsePtr[i - Self.minParseQ] = Pow5ParseEntry(lo: pLo, hi: pHi, s: Int32(shift128))
                }
            }

            // 2. Inverse powers 5^(-p) for p in 1...342: builds both Eisel-Lemire pow5Parse[-342...-1] and Ryu pow5InvSplit[0..<292]
            invPtr[0] = Pow5Pair(lo: 1, hi: UInt64(1) << 61) // 2^125 + 1
            pow5 = [1]
            for p in 1...(-Self.minParseQ) {
                var carry: UInt64 = 0
                for k in 0..<pow5.count {
                    let prod = pow5[k].multipliedFullWidth(by: 5)
                    let (lo, c1) = prod.low.addingReportingOverflow(carry)
                    pow5[k] = lo
                    carry = prod.high &+ (c1 ? 1 : 0)
                }
                if carry != 0 { pow5.append(carry) }

                let top = pow5[pow5.count - 1]
                let p5bits = (pow5.count - 1) * 64 + (64 - top.leadingZeroBitCount)
                let words = pow5.count + 1
                var rem = [UInt64](repeating: 0, count: words)
                let startBit = p5bits - 1
                rem[startBit / 64] = UInt64(1) << (startBit % 64)
                var qHi: UInt64 = 0
                var qLo: UInt64 = 0
                for _ in 0..<128 {
                    var c: UInt64 = 0
                    for idx in 0..<words {
                        let nc = rem[idx] >> 63
                        rem[idx] = (rem[idx] << 1) | c
                        c = nc
                    }
                    var ge = true
                    for idx in stride(from: words - 1, through: 0, by: -1) {
                        let bv = idx < pow5.count ? pow5[idx] : 0
                        if rem[idx] != bv { ge = rem[idx] > bv; break }
                    }
                    let bit: UInt64
                    if ge {
                        var borrow: UInt64 = 0
                        for idx in 0..<words {
                            let bv = idx < pow5.count ? pow5[idx] : 0
                            let (d1, b1) = rem[idx].subtractingReportingOverflow(bv)
                            let (d2, b2) = d1.subtractingReportingOverflow(borrow)
                            rem[idx] = d2
                            borrow = (b1 ? 1 : 0) + (b2 ? 1 : 0)
                        }
                        bit = 1
                    } else {
                        bit = 0
                    }
                    qHi = (qHi << 1) | (qLo >> 63)
                    qLo = (qLo << 1) | bit
                }
                parsePtr[-p - Self.minParseQ] = Pow5ParseEntry(lo: qLo, hi: qHi, s: Int32(-(p5bits + 127)))

                if p < 292 {
                    // floor(2^(p5bits + 124) / 5^p) + 1 == (q128 >> 3) + 1
                    let rLo = (qLo >> 3) | (qHi << 61)
                    let rHi = qHi >> 3
                    let (lo1, c1) = rLo.addingReportingOverflow(1)
                    invPtr[p] = Pow5Pair(lo: lo1, hi: rHi &+ (c1 ? 1 : 0))
                }
            }

            let dtPtr = UnsafeMutablePointer<UInt8>.allocate(capacity: 200)
            for i in 0..<100 {
                dtPtr[2 * i] = UInt8(48 + i / 10)
                dtPtr[2 * i + 1] = UInt8(48 + i % 10)
            }

            let p10Ptr = UnsafeMutablePointer<Double>.allocate(capacity: 23)
            var v = 1.0
            for i in 0..<23 {
                p10Ptr[i] = v
                v *= 10.0
            }

            self.pow5Split = UnsafeBufferPointer(start: splitPtr, count: 326)
            self.pow5InvSplit = UnsafeBufferPointer(start: invPtr, count: 292)
            self.pow5Parse = UnsafeBufferPointer(start: parsePtr, count: parseCount)
            self.digitTable = UnsafeBufferPointer(start: dtPtr, count: 200)
            self.exactPow10 = UnsafeBufferPointer(start: p10Ptr, count: 23)
        }

        private static func extract128(_ big: [UInt64], shift: Int) -> (UInt64, UInt64) {
            if shift <= 0 {
                let ls = -shift
                let w0 = big[0]
                let w1 = big.count > 1 ? big[1] : 0
                if ls == 0 { return (w0, w1) }
                if ls < 64 { return (w0 << ls, (w1 << ls) | (w0 >> (64 - ls))) }
                if ls == 64 { return (0, w0) }
                return (0, w0 << (ls - 64))
            } else {
                let ws = shift / 64
                let bs = shift % 64
                let w0 = ws < big.count ? big[ws] : 0
                let w1 = ws + 1 < big.count ? big[ws + 1] : 0
                let w2 = ws + 2 < big.count ? big[ws + 2] : 0
                if bs == 0 { return (w0, w1) }
                return (
                    (w0 >> bs) | (w1 << (64 - bs)),
                    (w1 >> bs) | (w2 << (64 - bs))
                )
            }
        }
    }

    // MARK: - Byte-Identical Zero-Allocation Encoder

    private struct RawByteWriter {
        var ptr: UnsafeMutablePointer<UInt8>
        var count: Int
        var capacity: Int

        init(capacity: Int) {
            let cap = max(64, capacity)
            self.ptr = UnsafeMutablePointer<UInt8>.allocate(capacity: cap)
            self.count = 0
            self.capacity = cap
        }

        mutating func deallocate() {
            ptr.deallocate()
        }

        @inline(__always)
        mutating func ensure(_ needed: Int) {
            if count &+ needed > capacity {
                grow(needed)
            }
        }

        @inline(never)
        private mutating func grow(_ needed: Int) {
            var newCap = capacity &* 2
            while newCap < count &+ needed { newCap &*= 2 }
            let newPtr = UnsafeMutablePointer<UInt8>.allocate(capacity: newCap)
            newPtr.initialize(from: ptr, count: count)
            ptr.deallocate()
            ptr = newPtr
            capacity = newCap
        }

        @inline(__always)
        mutating func writeByteUnchecked(_ b: UInt8) {
            ptr[count] = b
            count &+= 1
        }

        @inline(__always)
        mutating func writeByte(_ b: UInt8) {
            ensure(1)
            ptr[count] = b
            count &+= 1
        }

        @inline(__always)
        mutating func writeStaticUnchecked(_ s: StaticString) {
            let n = s.utf8CodeUnitCount
            (ptr + count).initialize(from: s.utf8Start, count: n)
            count &+= n
        }

        @inline(__always)
        mutating func writeStatic(_ s: StaticString) {
            let n = s.utf8CodeUnitCount
            ensure(n)
            (ptr + count).initialize(from: s.utf8Start, count: n)
            count &+= n
        }

        @inline(__always)
        mutating func writeBoolUnchecked(_ v: Bool) {
            if v {
                writeStaticUnchecked("true")
            } else {
                writeStaticUnchecked("false")
            }
        }

        @inline(__always)
        mutating func writeIntUnchecked(_ value: Int, dt: UnsafeBufferPointer<UInt8>) {
            var p = ptr + count
            var v: UInt64
            if value < 0 {
                p.pointee = 45 // '-'
                p += 1
                v = UInt64(value.magnitude)
            } else {
                v = UInt64(value)
            }
            if v < 10 {
                p.pointee = UInt8(48 &+ v)
                count = (p - ptr) &+ 1
                return
            }
            if v < 100 {
                let r = Int(v) &* 2
                p[0] = dt[r]
                p[1] = dt[r &+ 1]
                count = (p - ptr) &+ 2
                return
            }
            if v < 10_000 {
                if v < 1_000 {
                    let q = v / 100
                    let r = Int(v &- 100 &* q) &* 2
                    p[0] = UInt8(48 &+ q)
                    p[1] = dt[r]
                    p[2] = dt[r &+ 1]
                    count = (p - ptr) &+ 3
                } else {
                    let q = v / 100
                    let r = Int(v &- 100 &* q) &* 2
                    let q2 = Int(q) &* 2
                    p[0] = dt[q2]
                    p[1] = dt[q2 &+ 1]
                    p[2] = dt[r]
                    p[3] = dt[r &+ 1]
                    count = (p - ptr) &+ 4
                }
                return
            }
            var tmp = (UInt8(0), UInt8(0), UInt8(0), UInt8(0), UInt8(0),
                       UInt8(0), UInt8(0), UInt8(0), UInt8(0), UInt8(0),
                       UInt8(0), UInt8(0), UInt8(0), UInt8(0), UInt8(0),
                       UInt8(0), UInt8(0), UInt8(0), UInt8(0), UInt8(0))
            let len = withUnsafeMutableBytes(of: &tmp) { raw -> Int in
                let buf = raw.baseAddress!.assumingMemoryBound(to: UInt8.self)
                var pos = 20
                while v >= 100 {
                    let q = v / 100
                    let r = Int(v &- 100 &* q) &* 2
                    v = q
                    pos &-= 2
                    buf[pos] = dt[r]
                    buf[pos &+ 1] = dt[r &+ 1]
                }
                if v >= 10 {
                    let r = Int(v) &* 2
                    pos &-= 2
                    buf[pos] = dt[r]
                    buf[pos &+ 1] = dt[r &+ 1]
                } else {
                    pos &-= 1
                    buf[pos] = UInt8(48 &+ v)
                }
                let n = 20 &- pos
                p.initialize(from: buf + pos, count: n)
                return n
            }
            count = (p - ptr) &+ len
        }

        @inline(__always)
        mutating func writeInt(_ value: Int, dt: UnsafeBufferPointer<UInt8>) {
            ensure(24)
            writeIntUnchecked(value, dt: dt)
        }

        mutating func writeJSONString(_ s: String) {
            var copy = s
            copy.withUTF8 { utf8 in
                ensure(utf8.count &* 6 &+ 2)
                var p = ptr + count
                p.pointee = 34 // '"'
                p += 1
                for i in 0..<utf8.count {
                    let b = utf8[i]
                    if b >= 0x20 && b != 0x22 && b != 0x2F && b != 0x5C {
                        p.pointee = b
                        p += 1
                    } else {
                        p.pointee = 92 // '\'
                        p += 1
                        switch b {
                        case 0x22: p.pointee = 34; p += 1  // \"
                        case 0x2F: p.pointee = 47; p += 1  // \/
                        case 0x5C: p.pointee = 92; p += 1  // \\
                        case 0x08: p.pointee = 98; p += 1  // \b
                        case 0x09: p.pointee = 116; p += 1 // \t
                        case 0x0A: p.pointee = 110; p += 1 // \n
                        case 0x0C: p.pointee = 102; p += 1 // \f
                        case 0x0D: p.pointee = 114; p += 1 // \r
                        default:
                            p[0] = 117 // 'u'
                            p[1] = 48  // '0'
                            p[2] = 48  // '0'
                            let hi = Int(b >> 4)
                            let lo = Int(b & 0x0F)
                            p[3] = hi < 10 ? UInt8(48 + hi) : UInt8(87 + hi)
                            p[4] = lo < 10 ? UInt8(48 + lo) : UInt8(87 + lo)
                            p += 5
                        }
                    }
                }
                p.pointee = 34 // '"'
                p += 1
                count = p - ptr
            }
        }

        @inline(__always)
        mutating func writeDoubleUnchecked(_ value: Double, tables: StaticTables) throws {
            let n = try FastReplayJSON.writeDouble(value, to: ptr + count, tables: tables)
            count &+= n
        }

        @inline(__always)
        mutating func writeDouble(_ value: Double, tables: StaticTables) throws {
            ensure(32)
            let n = try FastReplayJSON.writeDouble(value, to: ptr + count, tables: tables)
            count &+= n
        }
    }

    // MARK: - Ryu Double-to-ASCII (100% Byte-Identical to Foundation.JSONEncoder)

    @inline(__always)
    private static func pow5bits(_ e: Int32) -> Int32 {
        Int32((UInt64(UInt32(e)) &* 1217359) >> 19) &+ 1
    }

    @inline(__always)
    private static func log10Pow2(_ e: Int32) -> UInt32 {
        UInt32((UInt64(UInt32(e)) &* 78913) >> 18)
    }

    @inline(__always)
    private static func log10Pow5(_ e: Int32) -> UInt32 {
        UInt32((UInt64(UInt32(e)) &* 732923) >> 20)
    }

    @inline(__always)
    private static func mulShift64(_ m: UInt64, _ mulLo: UInt64, _ mulHi: UInt64, _ j: Int32) -> UInt64 {
        let b0 = m.multipliedFullWidth(by: mulLo)
        let b2 = m.multipliedFullWidth(by: mulHi)
        let (sum1, carry1) = b0.high.addingReportingOverflow(b2.low)
        let sum2 = b2.high &+ (carry1 ? 1 : 0)
        let shift = UInt64(j &- 64)
        return (sum1 >> shift) | (sum2 << (64 &- shift))
    }

    @inline(__always)
    private static func mulShiftAll64(
        _ m: UInt64,
        _ mulLo: UInt64,
        _ mulHi: UInt64,
        _ j: Int32,
        _ vp: inout UInt64,
        _ vm: inout UInt64,
        _ mmShift: UInt32
    ) -> UInt64 {
        vp = mulShift64(4 &* m &+ 2, mulLo, mulHi, j)
        vm = mulShift64(4 &* m &- 1 &- UInt64(mmShift), mulLo, mulHi, j)
        return mulShift64(4 &* m, mulLo, mulHi, j)
    }

    @inline(__always)
    private static func pow5Factor(_ value: UInt64) -> UInt32 {
        var v = value
        var count: UInt32 = 0
        while true {
            let q = v / 5
            if v &- 5 &* q != 0 { break }
            v = q
            count &+= 1
        }
        return count
    }

    @inline(__always)
    private static func decimalLength17(_ v: UInt64) -> Int {
        if v >= 10000000000000000 { return 17 }
        if v >= 1000000000000000 { return 16 }
        if v >= 100000000000000 { return 15 }
        if v >= 10000000000000 { return 14 }
        if v >= 1000000000000 { return 13 }
        if v >= 100000000000 { return 12 }
        if v >= 10000000000 { return 11 }
        if v >= 1000000000 { return 10 }
        if v >= 100000000 { return 9 }
        if v >= 10000000 { return 8 }
        if v >= 1000000 { return 7 }
        if v >= 100000 { return 6 }
        if v >= 10000 { return 5 }
        if v >= 1000 { return 4 }
        if v >= 100 { return 3 }
        if v >= 10 { return 2 }
        return 1
    }

    @inline(__always)
    private static func writeUInt64Decimal(_ val: UInt64, to ptr: UnsafeMutablePointer<UInt8>, dt: UnsafeBufferPointer<UInt8>) -> Int {
        var v = val
        let len = decimalLength17(v)
        var pos = len
        while v >= 100 {
            let q = v / 100
            let r = Int(v &- 100 &* q) &* 2
            v = q
            pos &-= 2
            ptr[pos] = dt[r]
            ptr[pos &+ 1] = dt[r &+ 1]
        }
        if v >= 10 {
            let r = Int(v) &* 2
            ptr[0] = dt[r]
            ptr[1] = dt[r &+ 1]
        } else {
            ptr[0] = UInt8(48 &+ v)
        }
        return len
    }

    @inline(__always)
    private static func ryuD2D(_ ieeeMantissa: UInt64, _ ieeeExponent: UInt32, tables: StaticTables) -> (UInt64, Int32) {
        let e2: Int32
        let m2: UInt64
        if ieeeExponent == 0 {
            e2 = 1 - 1023 - 52 - 2
            m2 = ieeeMantissa
        } else {
            e2 = Int32(ieeeExponent) - 1023 - 52 - 2
            m2 = (1 &<< 52) | ieeeMantissa
        }
        let even = (m2 & 1) == 0
        let acceptBounds = even

        let mv = 4 &* m2
        let mmShift: UInt32 = (ieeeMantissa != 0 || ieeeExponent <= 1) ? 1 : 0

        var vr: UInt64
        var vp: UInt64 = 0
        var vm: UInt64 = 0
        let e10: Int32
        var vmIsTrailingZeros = false
        var vrIsTrailingZeros = false

        if e2 >= 0 {
            let q = log10Pow2(e2) &- (e2 > 3 ? 1 : 0)
            e10 = Int32(q)
            let k: Int32 = 125 &+ pow5bits(Int32(q)) &- 1
            let i: Int32 = -e2 &+ Int32(q) &+ k
            let entry = tables.pow5InvSplit[Int(q)]
            vr = mulShiftAll64(m2, entry.lo, entry.hi, i, &vp, &vm, mmShift)
            if q <= 21 {
                let mvMod5 = mv &- 5 &* (mv / 5)
                if mvMod5 == 0 {
                    vrIsTrailingZeros = pow5Factor(mv) >= q
                } else if acceptBounds {
                    vmIsTrailingZeros = pow5Factor(mv &- 1 &- UInt64(mmShift)) >= q
                } else {
                    vp &-= (pow5Factor(mv &+ 2) >= q) ? 1 : 0
                }
            }
        } else {
            let q = log10Pow5(-e2) &- (-e2 > 1 ? 1 : 0)
            e10 = Int32(q) &+ e2
            let i: Int32 = -e2 &- Int32(q)
            let k: Int32 = pow5bits(i) &- 125
            let j: Int32 = Int32(q) &- k
            let entry = tables.pow5Split[Int(i)]
            vr = mulShiftAll64(m2, entry.lo, entry.hi, j, &vp, &vm, mmShift)
            if q <= 1 {
                vrIsTrailingZeros = true
                if acceptBounds {
                    vmIsTrailingZeros = mmShift == 1
                } else {
                    vp &-= 1
                }
            } else if q < 63 {
                vrIsTrailingZeros = (mv & ((1 &<< UInt64(q &- 1)) &- 1)) == 0
            }
        }

        var removed: Int32 = 0
        var lastRemovedDigit: UInt8 = 0
        var output: UInt64

        if vmIsTrailingZeros || vrIsTrailingZeros {
            while true {
                let vpDiv10 = vp / 10
                let vmDiv10 = vm / 10
                if vpDiv10 <= vmDiv10 { break }
                let vmMod10 = vm &- 10 &* vmDiv10
                let vrDiv10 = vr / 10
                let vrMod10 = vr &- 10 &* vrDiv10
                vmIsTrailingZeros = vmIsTrailingZeros && (vmMod10 == 0)
                vrIsTrailingZeros = vrIsTrailingZeros && (lastRemovedDigit == 0)
                lastRemovedDigit = UInt8(vrMod10)
                vr = vrDiv10
                vp = vpDiv10
                vm = vmDiv10
                removed &+= 1
            }
            if vmIsTrailingZeros {
                while true {
                    let vmDiv10 = vm / 10
                    let vmMod10 = vm &- 10 &* vmDiv10
                    if vmMod10 != 0 { break }
                    let vpDiv10 = vp / 10
                    let vrDiv10 = vr / 10
                    let vrMod10 = vr &- 10 &* vrDiv10
                    vrIsTrailingZeros = vrIsTrailingZeros && (lastRemovedDigit == 0)
                    lastRemovedDigit = UInt8(vrMod10)
                    vr = vrDiv10
                    vp = vpDiv10
                    vm = vmDiv10
                    removed &+= 1
                }
            }
            if vrIsTrailingZeros && lastRemovedDigit == 5 && (vr & 1) == 0 {
                lastRemovedDigit = 4
            }
            output = vr &+ ((vr == vm && (!acceptBounds || !vmIsTrailingZeros)) || lastRemovedDigit >= 5 ? 1 : 0)
        } else {
            var roundUp = false
            let vpDiv100 = vp / 100
            let vmDiv100 = vm / 100
            if vpDiv100 > vmDiv100 {
                let vrDiv100 = vr / 100
                let vrMod100 = vr &- 100 &* vrDiv100
                roundUp = vrMod100 >= 50
                vr = vrDiv100
                vp = vpDiv100
                vm = vmDiv100
                removed &+= 2
            }
            while true {
                let vpDiv10 = vp / 10
                let vmDiv10 = vm / 10
                if vpDiv10 <= vmDiv10 { break }
                let vrDiv10 = vr / 10
                let vrMod10 = vr &- 10 &* vrDiv10
                roundUp = vrMod10 >= 5
                vr = vrDiv10
                vp = vpDiv10
                vm = vmDiv10
                removed &+= 1
            }
            output = vr &+ ((vr == vm || roundUp) ? 1 : 0)
        }

        var exp = e10 &+ removed
        while output >= 10 {
            let q = output / 10
            if output &- 10 &* q != 0 { break }
            output = q
            exp &+= 1
        }
        return (output, exp)
    }

    @inline(__always)
    private static func writeDouble(_ value: Double, to out: UnsafeMutablePointer<UInt8>, tables: StaticTables) throws -> Int {
        let bits = value.bitPattern
        let ieeeExponent = UInt32((bits >> 52) & 0x7FF)
        if ieeeExponent == 0x7FF {
            throw EncodingError.invalidValue(
                value,
                EncodingError.Context(codingPath: [], debugDescription: "Unable to encode non-finite Double directly in JSON.")
            )
        }
        let sign = (bits >> 63) != 0
        let ieeeMantissa = bits & ((1 &<< 52) &- 1)
        let dt = tables.digitTable

        var p = out
        if sign {
            p.pointee = 45 // '-'
            p += 1
        }
        if ieeeExponent == 0 && ieeeMantissa == 0 {
            p.pointee = 48 // '0'
            return (p - out) &+ 1
        }

        let absVal = Double(bitPattern: bits & 0x7FFF_FFFF_FFFF_FFFF)
        if absVal <= 9_007_199_254_740_992.0 && absVal == absVal.rounded(.towardZero) {
            let n = writeUInt64Decimal(UInt64(absVal), to: p, dt: dt)
            return (p - out) &+ n
        }

        let (digits, exp10) = ryuD2D(ieeeMantissa, ieeeExponent, tables: tables)
        let olength = decimalLength17(digits)

        if absVal >= 0.0001 && absVal <= 9_007_199_254_740_992.0 {
            let pointPos = Int(exp10) &+ olength
            if pointPos <= 0 {
                p[0] = 48 // '0'
                p[1] = 46 // '.'
                p += 2
                var z = -pointPos
                while z > 0 {
                    p.pointee = 48
                    p += 1
                    z &-= 1
                }
                let n = writeUInt64Decimal(digits, to: p, dt: dt)
                return (p - out) &+ n
            } else if pointPos < olength {
                _ = writeUInt64Decimal(digits, to: p, dt: dt)
                var k = olength
                while k > pointPos {
                    p[k] = p[k &- 1]
                    k &-= 1
                }
                p[pointPos] = 46 // '.'
                return (p - out) &+ olength &+ 1
            } else {
                let n = writeUInt64Decimal(digits, to: p, dt: dt)
                p += n
                var z = pointPos &- olength
                while z > 0 {
                    p.pointee = 48
                    p += 1
                    z &-= 1
                }
                return p - out
            }
        } else {
            let sciExp = Int(exp10) &+ olength &- 1
            if olength == 1 {
                p.pointee = UInt8(48 &+ digits)
                p += 1
            } else {
                _ = writeUInt64Decimal(digits, to: p + 1, dt: dt)
                p[0] = p[1]
                p[1] = 46 // '.'
                p += olength &+ 1
            }
            p.pointee = 101 // 'e'
            p += 1
            let absExp: Int
            if sciExp < 0 {
                p.pointee = 45 // '-'
                absExp = -sciExp
            } else {
                p.pointee = 43 // '+'
                absExp = sciExp
            }
            p += 1
            if absExp >= 100 {
                let c = absExp / 100
                let rem = (absExp &- c &* 100) &* 2
                p[0] = UInt8(48 &+ c)
                p[1] = dt[rem]
                p[2] = dt[rem &+ 1]
                p += 3
            } else {
                let rem = absExp &* 2
                p[0] = dt[rem]
                p[1] = dt[rem &+ 1]
                p += 2
            }
            return p - out
        }
    }

    // MARK: - Struct Encoders (Static Sorted Keys Matching JSONEncoder([.sortedKeys]))

    private static func writeDriverRecording(_ rec: DriverRecording, into w: inout RawByteWriter, tables: StaticTables) throws {
        let dt = tables.digitTable
        // Sorted keys: driver, gridPosition?, pitStops?, samples, stints?
        w.writeStatic("{\"driver\":{\"color\":")
        w.writeJSONString(rec.driver.color)
        w.writeStatic(",\"id\":")
        w.writeJSONString(rec.driver.id)
        w.writeStatic(",\"name\":")
        w.writeJSONString(rec.driver.name)
        w.writeStatic(",\"number\":")
        w.writeInt(rec.driver.number, dt: dt)
        if let team = rec.driver.team {
            w.writeStatic(",\"team\":")
            w.writeJSONString(team)
        }
        w.writeByte(125) // '}'

        if let grid = rec.gridPosition {
            w.writeStatic(",\"gridPosition\":")
            w.writeInt(grid, dt: dt)
        }
        if let pitStops = rec.pitStops {
            w.writeStatic(",\"pitStops\":[")
            for idx in 0..<pitStops.count {
                if idx > 0 { w.writeByte(44) }
                let stop = pitStops[idx]
                // Sorted keys: entryTime, exitTime, lap, stationary?
                w.ensure(128)
                w.writeStaticUnchecked("{\"entryTime\":")
                try w.writeDoubleUnchecked(stop.entryTime, tables: tables)
                w.writeStaticUnchecked(",\"exitTime\":")
                try w.writeDoubleUnchecked(stop.exitTime, tables: tables)
                w.writeStaticUnchecked(",\"lap\":")
                w.writeIntUnchecked(stop.lap, dt: dt)
                if let stat = stop.stationary {
                    w.writeStaticUnchecked(",\"stationary\":")
                    try w.writeDoubleUnchecked(stat, tables: tables)
                }
                w.writeByteUnchecked(125)
            }
            w.writeByte(93) // ']'
        }

        w.writeStatic(",\"samples\":[")
        let samples = rec.samples
        for idx in 0..<samples.count {
            w.ensure(448)
            if idx > 0 { w.writeByteUnchecked(44) }
            let s = samples[idx]
            w.writeByteUnchecked(123) // '{'
            var needComma = false
            // Sorted keys: brake?, drs?, gapToLeader?, gear?, heading, latitude, longitude, racePosition?, rpm?, speedKPH?, throttle?, time
            if let brake = s.brake {
                w.writeStaticUnchecked("\"brake\":")
                try w.writeDoubleUnchecked(brake, tables: tables)
                needComma = true
            }
            if let drs = s.drs {
                if needComma { w.writeByteUnchecked(44) }
                w.writeStaticUnchecked("\"drs\":")
                w.writeBoolUnchecked(drs)
                needComma = true
            }
            if let gap = s.gapToLeader {
                if needComma { w.writeByteUnchecked(44) }
                w.writeStaticUnchecked("\"gapToLeader\":")
                try w.writeDoubleUnchecked(gap, tables: tables)
                needComma = true
            }
            if let gear = s.gear {
                if needComma { w.writeByteUnchecked(44) }
                w.writeStaticUnchecked("\"gear\":")
                w.writeIntUnchecked(gear, dt: dt)
                needComma = true
            }
            if needComma {
                w.writeStaticUnchecked(",\"heading\":")
            } else {
                w.writeStaticUnchecked("\"heading\":")
            }
            try w.writeDoubleUnchecked(s.heading, tables: tables)
            w.writeStaticUnchecked(",\"latitude\":")
            try w.writeDoubleUnchecked(s.latitude, tables: tables)
            w.writeStaticUnchecked(",\"longitude\":")
            try w.writeDoubleUnchecked(s.longitude, tables: tables)
            if let pos = s.racePosition {
                w.writeStaticUnchecked(",\"racePosition\":")
                w.writeIntUnchecked(pos, dt: dt)
            }
            if let rpm = s.rpm {
                w.writeStaticUnchecked(",\"rpm\":")
                w.writeIntUnchecked(rpm, dt: dt)
            }
            if let spd = s.speedKPH {
                w.writeStaticUnchecked(",\"speedKPH\":")
                try w.writeDoubleUnchecked(spd, tables: tables)
            }
            if let thr = s.throttle {
                w.writeStaticUnchecked(",\"throttle\":")
                try w.writeDoubleUnchecked(thr, tables: tables)
            }
            w.writeStaticUnchecked(",\"time\":")
            try w.writeDoubleUnchecked(s.time, tables: tables)
            w.writeByteUnchecked(125) // '}'
        }
        w.writeByte(93) // ']'

        if let stints = rec.stints {
            w.writeStatic(",\"stints\":[")
            for idx in 0..<stints.count {
                if idx > 0 { w.writeByte(44) }
                let stint = stints[idx]
                // Sorted keys: compound, startLap
                w.writeStatic("{\"compound\":")
                w.writeJSONString(stint.compound)
                w.writeStatic(",\"startLap\":")
                w.writeInt(stint.startLap, dt: dt)
                w.writeByte(125)
            }
            w.writeByte(93)
        }
        w.writeByte(125) // '}'
    }

    private static func writeCircuit(_ circuit: [GeoPoint], into w: inout RawByteWriter, tables: StaticTables) throws {
        w.writeByte(91) // '['
        for idx in 0..<circuit.count {
            w.ensure(96)
            if idx > 0 { w.writeByteUnchecked(44) }
            let pt = circuit[idx]
            w.writeStaticUnchecked("{\"latitude\":")
            try w.writeDoubleUnchecked(pt.latitude, tables: tables)
            w.writeStaticUnchecked(",\"longitude\":")
            try w.writeDoubleUnchecked(pt.longitude, tables: tables)
            w.writeByteUnchecked(125)
        }
        w.writeByte(93) // ']'
    }

    private static func writeReplaySuffix(_ replay: RaceReplay, into w: inout RawByteWriter, tables: StaticTables) throws {
        let dt = tables.digitTable
        w.writeByte(93) // ']' closing recordings
        if let startDate = replay.startDate {
            w.writeStatic(",\"startDate\":")
            try w.writeDouble(startDate.timeIntervalSinceReferenceDate, tables: tables)
        }
        w.writeStatic(",\"title\":")
        w.writeJSONString(replay.title)
        if let totalLaps = replay.totalLaps {
            w.writeStatic(",\"totalLaps\":")
            w.writeInt(totalLaps, dt: dt)
        }
        if let trajVer = replay.trajectoryVersion {
            w.writeStatic(",\"trajectoryVersion\":")
            w.writeInt(trajVer, dt: dt)
        }
        w.writeStatic(",\"version\":")
        w.writeInt(replay.version, dt: dt)
        w.writeByte(125) // '}' closing replay
    }

    /// Encodes `SavedRaceReplay` to UTF-8 JSON byte-for-byte identical to
    /// `Foundation.JSONEncoder(outputFormatting: [.sortedKeys])`.
    static func encode(_ saved: SavedRaceReplay) throws -> Data {
        let tables = StaticTables.shared
        let dt = tables.digitTable
        let recordings = saved.replay.recordings
        var totalSamples = 0
        for rec in recordings { totalSamples += rec.samples.count }

        if recordings.count >= 2 && totalSamples >= 20_000 {
            // Parallel per-driver encoding into independent slabs + parallel zero-fill-free assembly.
            var prefix = RawByteWriter(capacity: saved.replay.circuit.count * 64 + 256)
            defer { prefix.deallocate() }
            prefix.writeStatic("{\"circuitID\":")
            prefix.writeJSONString(saved.circuitID)
            prefix.writeStatic(",\"downloadedAt\":")
            try prefix.writeDouble(saved.downloadedAt.timeIntervalSinceReferenceDate, tables: tables)
            prefix.writeStatic(",\"replay\":{\"circuit\":")
            try writeCircuit(saved.replay.circuit, into: &prefix, tables: tables)
            prefix.writeStatic(",\"recordings\":[")

            var suffix = RawByteWriter(capacity: 256)
            defer { suffix.deallocate() }
            try writeReplaySuffix(saved.replay, into: &suffix, tables: tables)
            suffix.writeStatic(",\"sessionKey\":")
            suffix.writeInt(saved.sessionKey, dt: dt)
            suffix.writeStatic(",\"version\":")
            suffix.writeInt(saved.version, dt: dt)
            suffix.writeStatic(",\"year\":")
            suffix.writeInt(saved.year, dt: dt)
            suffix.writeByte(125)

            struct Chunk: @unchecked Sendable {
                var ptr: UnsafeMutablePointer<UInt8>?
                var count: Int = 0
                var error: Error?
            }

            let count = recordings.count
            let chunksPtr = UnsafeMutablePointer<Chunk>.allocate(capacity: count)
            chunksPtr.initialize(repeating: Chunk(), count: count)
            let chunksBox = UnsafeSendableBox(chunksPtr)
            defer {
                for i in 0..<count {
                    chunksPtr[i].ptr?.deallocate()
                }
                chunksPtr.deinitialize(count: count)
                chunksPtr.deallocate()
            }

            DispatchQueue.concurrentPerform(iterations: count) { i in
                let rec = recordings[i]
                var w = RawByteWriter(capacity: rec.samples.count * 240 + 4096)
                do {
                    try writeDriverRecording(rec, into: &w, tables: tables)
                    chunksBox.value[i] = Chunk(ptr: w.ptr, count: w.count, error: nil)
                } catch {
                    w.deallocate()
                    chunksBox.value[i] = Chunk(ptr: nil, count: 0, error: error)
                }
            }

            for i in 0..<count {
                if let err = chunksPtr[i].error { throw err }
            }

            var offsets = [Int](repeating: 0, count: count)
            var cursor = prefix.count
            for i in 0..<count {
                if i > 0 { cursor += 1 } // ','
                offsets[i] = cursor
                cursor += chunksPtr[i].count
            }
            let suffixOffset = cursor
            let totalSize = suffixOffset + suffix.count

            let outRaw = UnsafeMutableRawPointer.allocate(byteCount: totalSize, alignment: 16)
            let outBytes = outRaw.assumingMemoryBound(to: UInt8.self)
            outBytes.initialize(from: prefix.ptr, count: prefix.count)
            (outBytes + suffixOffset).initialize(from: suffix.ptr, count: suffix.count)

            let outBox = UnsafeSendableBox(outBytes)
            let offsetsCopy = offsets
            DispatchQueue.concurrentPerform(iterations: count) { i in
                let dst = outBox.value + offsetsCopy[i]
                if i > 0 {
                    (dst - 1).pointee = 44 // ','
                }
                let chunk = chunksBox.value[i]
                if let src = chunk.ptr {
                    dst.initialize(from: src, count: chunk.count)
                }
            }

            return Data(bytesNoCopy: outRaw, count: totalSize, deallocator: .custom { p, _ in p.deallocate() })
        }

        // Sequential path for small replays.
        var w = RawByteWriter(capacity: totalSamples * 240 + saved.replay.circuit.count * 64 + 4096)
        defer { w.deallocate() }
        w.writeStatic("{\"circuitID\":")
        w.writeJSONString(saved.circuitID)
        w.writeStatic(",\"downloadedAt\":")
        try w.writeDouble(saved.downloadedAt.timeIntervalSinceReferenceDate, tables: tables)
        w.writeStatic(",\"replay\":{\"circuit\":")
        try writeCircuit(saved.replay.circuit, into: &w, tables: tables)
        w.writeStatic(",\"recordings\":[")
        for idx in 0..<recordings.count {
            if idx > 0 { w.writeByte(44) }
            try writeDriverRecording(recordings[idx], into: &w, tables: tables)
        }
        try writeReplaySuffix(saved.replay, into: &w, tables: tables)
        w.writeStatic(",\"sessionKey\":")
        w.writeInt(saved.sessionKey, dt: dt)
        w.writeStatic(",\"version\":")
        w.writeInt(saved.version, dt: dt)
        w.writeStatic(",\"year\":")
        w.writeInt(saved.year, dt: dt)
        w.writeByte(125)
        return Data(bytes: w.ptr, count: w.count)
    }

    // MARK: - Direct Zero-Allocation UTF-8 JSON Decoder (with Foundation Fallback)

    /// Decodes `SavedRaceReplay` directly from UTF-8 bytes without intermediate dictionaries,
    /// falling back cleanly to `Foundation.JSONDecoder` on any unexpected syntax/edge case.
    static func decodeSavedReplay(from data: Data) throws -> SavedRaceReplay {
        let tables = StaticTables.shared
        do {
            return try data.withUnsafeBytes { rawBuf -> SavedRaceReplay in
                guard let base = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self), rawBuf.count > 0 else {
                    throw FallbackToFoundation()
                }
                var parser = Parser(base: base, pos: 0, end: rawBuf.count, tables: tables)
                let result = try parser.parseSavedRaceReplay(allowParallel: rawBuf.count >= 1_000_000)
                parser.skipWS()
                guard parser.pos == parser.end else { throw FallbackToFoundation() }
                return result
            }
        } catch is FallbackToFoundation {
            return try JSONDecoder().decode(SavedRaceReplay.self, from: data)
        }
    }

    private struct Parser {
        let base: UnsafePointer<UInt8>
        var pos: Int
        let end: Int
        let tables: StaticTables

        @inline(__always)
        mutating func skipWS() {
            while pos < end {
                let b = base[pos]
                if b == 32 || b == 10 || b == 13 || b == 9 {
                    pos &+= 1
                } else {
                    return
                }
            }
        }

        @inline(__always)
        mutating func expect(_ byte: UInt8) throws {
            if pos < end && base[pos] == byte {
                pos &+= 1
                return
            }
            skipWS()
            guard pos < end && base[pos] == byte else { throw FallbackToFoundation() }
            pos &+= 1
        }

        @inline(__always)
        mutating func consumeNullIfPresent() throws -> Bool {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end && base[pos] == 110 else { return false } // 'n'
            guard pos + 4 <= end,
                  base[pos + 1] == 117, // 'u'
                  base[pos + 2] == 108, // 'l'
                  base[pos + 3] == 108  // 'l'
            else { throw FallbackToFoundation() }
            pos &+= 4
            return true
        }

        @inline(__always)
        mutating func scanRawKey() throws -> (start: Int, len: Int) {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end && base[pos] == 34 else { throw FallbackToFoundation() }
            pos &+= 1
            let start = pos
            while pos < end {
                let b = base[pos]
                if b == 34 {
                    let len = pos &- start
                    pos &+= 1
                    return (start, len)
                }
                if b == 92 || b < 0x20 { throw FallbackToFoundation() }
                pos &+= 1
            }
            throw FallbackToFoundation()
        }

        @inline(__always)
        func eqStatic(_ start: Int, _ len: Int, _ expected: StaticString) -> Bool {
            guard len == expected.utf8CodeUnitCount else { return false }
            let p1 = base + start
            let p2 = expected.utf8Start
            var i = 0
            while i < len {
                if p1[i] != p2[i] { return false }
                i &+= 1
            }
            return true
        }

        mutating func parseString() throws -> String {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end && base[pos] == 34 else { throw FallbackToFoundation() }
            pos &+= 1
            let start = pos
            while pos < end {
                let b = base[pos]
                if b == 34 {
                    let count = pos &- start
                    pos &+= 1
                    return String(decoding: UnsafeBufferPointer(start: base + start, count: count), as: UTF8.self)
                }
                if b == 92 {
                    // Slow path with escape sequences
                    var bytes: [UInt8] = []
                    bytes.reserveCapacity(max(32, (pos - start) + 16))
                    if pos > start {
                        bytes.append(contentsOf: UnsafeBufferPointer(start: base + start, count: pos - start))
                    }
                    while pos < end {
                        let ch = base[pos]
                        if ch == 34 {
                            pos &+= 1
                            return String(decoding: bytes, as: UTF8.self)
                        }
                        if ch < 0x20 { throw FallbackToFoundation() }
                        if ch == 92 {
                            pos &+= 1
                            guard pos < end else { throw FallbackToFoundation() }
                            switch base[pos] {
                            case 34: bytes.append(34)   // \"
                            case 92: bytes.append(92)   // \\
                            case 47: bytes.append(47)   // \/
                            case 98: bytes.append(8)    // \b
                            case 102: bytes.append(12)  // \f
                            case 110: bytes.append(10)  // \n
                            case 114: bytes.append(13)  // \r
                            case 116: bytes.append(9)   // \t
                            default: throw FallbackToFoundation() // e.g. \uXXXX
                            }
                            pos &+= 1
                        } else {
                            bytes.append(ch)
                            pos &+= 1
                        }
                    }
                    throw FallbackToFoundation()
                }
                if b < 0x20 { throw FallbackToFoundation() }
                pos &+= 1
            }
            throw FallbackToFoundation()
        }

        @inline(__always)
        mutating func parseBool() throws -> Bool {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end else { throw FallbackToFoundation() }
            if base[pos] == 116 { // 't'
                guard pos + 4 <= end,
                      base[pos + 1] == 114,
                      base[pos + 2] == 117,
                      base[pos + 3] == 101
                else { throw FallbackToFoundation() }
                pos &+= 4
                return true
            } else if base[pos] == 102 { // 'f'
                guard pos + 5 <= end,
                      base[pos + 1] == 97,
                      base[pos + 2] == 108,
                      base[pos + 3] == 115,
                      base[pos + 4] == 101
                else { throw FallbackToFoundation() }
                pos &+= 5
                return false
            }
            throw FallbackToFoundation()
        }

        @inline(__always)
        mutating func parseInt() throws -> Int {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end else { throw FallbackToFoundation() }
            var neg = false
            if base[pos] == 45 {
                neg = true
                pos &+= 1
                guard pos < end else { throw FallbackToFoundation() }
            }
            let first = base[pos] &- 48
            guard first <= 9 else { throw FallbackToFoundation() }
            if first == 0 && pos + 1 < end && (base[pos + 1] &- 48) <= 9 {
                throw FallbackToFoundation() // JSON forbids leading zeros
            }
            var val: UInt64 = UInt64(first)
            pos &+= 1
            var digits = 1
            while pos < end {
                let d = base[pos] &- 48
                if d > 9 { break }
                if digits >= 18 { throw FallbackToFoundation() }
                val = val &* 10 &+ UInt64(d)
                digits &+= 1
                pos &+= 1
            }
            // If fractional or exponent follows an Int field, let Foundation handle exactness rules
            if pos < end {
                let next = base[pos]
                if next == 46 || next == 101 || next == 69 {
                    throw FallbackToFoundation()
                }
            }
            return neg ? -Int(val) : Int(val)
        }

        @inline(__always)
        mutating func parseDouble() throws -> Double {
            if pos < end && base[pos] <= 32 { skipWS() }
            guard pos < end else { throw FallbackToFoundation() }
            let tokenStart = pos
            var neg = false
            if base[pos] == 45 {
                neg = true
                pos &+= 1
                guard pos < end else { throw FallbackToFoundation() }
            }
            let first = base[pos] &- 48
            guard first <= 9 else { throw FallbackToFoundation() }
            if first == 0 && pos + 1 < end && (base[pos + 1] &- 48) <= 9 {
                throw FallbackToFoundation()
            }
            var sig: UInt64 = UInt64(first)
            var digits = (first != 0) ? 1 : 0
            var exp10 = 0
            var truncated = false
            pos &+= 1
            while pos < end {
                let d = base[pos] &- 48
                if d > 9 { break }
                if digits < 19 {
                    if sig != 0 || d != 0 {
                        sig = sig &* 10 &+ UInt64(d)
                        digits &+= 1
                    }
                } else {
                    exp10 &+= 1
                    if d != 0 { truncated = true }
                }
                pos &+= 1
            }
            if pos < end && base[pos] == 46 {
                pos &+= 1
                let fracStart = pos
                while pos < end {
                    let d = base[pos] &- 48
                    if d > 9 { break }
                    if digits < 19 {
                        if sig != 0 || d != 0 {
                            sig = sig &* 10 &+ UInt64(d)
                            digits &+= 1
                        }
                        exp10 &-= 1
                    } else {
                        if d != 0 { truncated = true }
                    }
                    pos &+= 1
                }
                if pos == fracStart { throw FallbackToFoundation() } // trailing '.' without digits
            }
            if pos < end && (base[pos] == 101 || base[pos] == 69) {
                pos &+= 1
                var expNeg = false
                if pos < end && (base[pos] == 45 || base[pos] == 43) {
                    expNeg = (base[pos] == 45)
                    pos &+= 1
                }
                let expStart = pos
                var eVal = 0
                while pos < end {
                    let d = base[pos] &- 48
                    if d > 9 { break }
                    if eVal < 10_000 { eVal = eVal &* 10 &+ Int(d) }
                    pos &+= 1
                }
                if pos == expStart { throw FallbackToFoundation() }
                exp10 &+= expNeg ? -eVal : eVal
            }

            if !truncated {
                if sig == 0 { return neg ? -0.0 : 0.0 }
                if sig <= 9_007_199_254_740_991 && exp10 >= -22 && exp10 <= 22 {
                    var d = Double(sig)
                    if exp10 > 0 { d *= tables.exactPow10[exp10] }
                    else if exp10 < 0 { d /= tables.exactPow10[-exp10] }
                    return neg ? -d : d
                }
                if exp10 >= StaticTables.minParseQ && exp10 <= StaticTables.maxParseQ {
                    let lz = sig.leadingZeroBitCount
                    let w = sig &<< lz
                    let entry = tables.pow5Parse[exp10 &- StaticTables.minParseQ]
                    let p1 = w.multipliedFullWidth(by: entry.hi)
                    let p0 = w.multipliedFullWidth(by: entry.lo)
                    let (_, c1) = p1.low.addingReportingOverflow(p0.high)
                    let top = p1.high &+ (c1 ? 1 : 0)

                    let upperBit = Int(top >> 63)
                    let shift = upperBit &+ 9
                    let mask: UInt64 = (1 &<< shift) &- 1
                    let lowBits = top & mask
                    if lowBits != 0 && lowBits != mask {
                        let m = top >> shift
                        var mantissa = (m &+ 1) >> 1
                        var biasedExp = upperBit &+ 1213 &+ Int(entry.s) &+ exp10 &- lz
                        if mantissa >= (1 &<< 53) {
                            mantissa >>= 1
                            biasedExp &+= 1
                        }
                        if biasedExp > 0 && biasedExp < 0x7FF {
                            let bits = (neg ? (UInt64(1) << 63) : 0)
                                | (UInt64(biasedExp) << 52)
                                | (mantissa & ((1 &<< 52) &- 1))
                            return Double(bitPattern: bits)
                        }
                    }
                }
            }

            // Rare exact-tie / subnormal / >19-digit fallback: Swift Double(_: String) is exact & locale-independent.
            let slice = UnsafeBufferPointer(start: base + tokenStart, count: pos - tokenStart)
            guard let parsed = Double(String(decoding: slice, as: UTF8.self)), parsed.isFinite else {
                throw FallbackToFoundation()
            }
            return parsed
        }

        mutating func skipValue() throws {
            skipWS()
            guard pos < end else { throw FallbackToFoundation() }
            switch base[pos] {
            case 34: // '"'
                _ = try parseString()
            case 123: // '{'
                pos &+= 1
                skipWS()
                if pos < end && base[pos] == 125 { pos &+= 1; return }
                while true {
                    _ = try parseString()
                    try expect(58)
                    try skipValue()
                    skipWS()
                    guard pos < end else { throw FallbackToFoundation() }
                    if base[pos] == 44 { pos &+= 1; continue }
                    if base[pos] == 125 { pos &+= 1; return }
                    throw FallbackToFoundation()
                }
            case 91: // '['
                pos &+= 1
                skipWS()
                if pos < end && base[pos] == 93 { pos &+= 1; return }
                while true {
                    try skipValue()
                    skipWS()
                    guard pos < end else { throw FallbackToFoundation() }
                    if base[pos] == 44 { pos &+= 1; continue }
                    if base[pos] == 93 { pos &+= 1; return }
                    throw FallbackToFoundation()
                }
            case 116, 102:
                _ = try parseBool()
            case 110:
                guard try consumeNullIfPresent() else { throw FallbackToFoundation() }
            default:
                _ = try parseDouble()
            }
        }

        mutating func parseGeoPoint() throws -> GeoPoint {
            try expect(123) // '{'
            var lat = 0.0
            var lon = 0.0
            var mask: UInt8 = 0
            if pos < end && base[pos] <= 32 { skipWS() }
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                if kl == 8 && eqStatic(ks, kl, "latitude") {
                    lat = try parseDouble()
                    mask |= 1
                } else if kl == 9 && eqStatic(ks, kl, "longitude") {
                    lon = try parseDouble()
                    mask |= 2
                } else {
                    try skipValue()
                }
                if pos < end && base[pos] == 44 { pos &+= 1; continue }
                if pos < end && base[pos] == 125 { pos &+= 1; break }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard mask == 3 else { throw FallbackToFoundation() }
            return GeoPoint(latitude: lat, longitude: lon)
        }

        mutating func parseDriver() throws -> Driver {
            try expect(123)
            var id: String?
            var name: String?
            var number: Int?
            var color: String?
            var team: String?
            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                switch (Int(base[ks]) << 8) | kl {
                case (99 << 8) | 5 where eqStatic(ks, kl, "color"):
                    color = try parseString()
                case (105 << 8) | 2 where eqStatic(ks, kl, "id"):
                    id = try parseString()
                case (110 << 8) | 4 where eqStatic(ks, kl, "name"):
                    name = try parseString()
                case (110 << 8) | 6 where eqStatic(ks, kl, "number"):
                    number = try parseInt()
                case (116 << 8) | 4 where eqStatic(ks, kl, "team"):
                    if !(try consumeNullIfPresent()) { team = try parseString() }
                default:
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let id, let name, let number, let color else { throw FallbackToFoundation() }
            return Driver(id: id, name: name, number: number, color: color, team: team)
        }

        mutating func parseTyreStint() throws -> TyreStint {
            try expect(123)
            var startLap: Int?
            var compound: String?
            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                if kl == 8 && eqStatic(ks, kl, "compound") {
                    compound = try parseString()
                } else if kl == 8 && eqStatic(ks, kl, "startLap") {
                    startLap = try parseInt()
                } else {
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let startLap, let compound else { throw FallbackToFoundation() }
            return TyreStint(startLap: startLap, compound: compound)
        }

        mutating func parsePitStop() throws -> PitStop {
            try expect(123)
            var lap: Int?
            var entryTime: Double?
            var exitTime: Double?
            var stationary: Double?
            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                switch (Int(base[ks]) << 8) | kl {
                case (101 << 8) | 9 where eqStatic(ks, kl, "entryTime"):
                    entryTime = try parseDouble()
                case (101 << 8) | 8 where eqStatic(ks, kl, "exitTime"):
                    exitTime = try parseDouble()
                case (108 << 8) | 3 where eqStatic(ks, kl, "lap"):
                    lap = try parseInt()
                case (115 << 8) | 10 where eqStatic(ks, kl, "stationary"):
                    if !(try consumeNullIfPresent()) { stationary = try parseDouble() }
                default:
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let lap, let entryTime, let exitTime else { throw FallbackToFoundation() }
            return PitStop(lap: lap, entryTime: entryTime, exitTime: exitTime, stationary: stationary)
        }

        @inline(__always)
        mutating func parsePositionSample() throws -> PositionSample {
            try expect(123) // '{'
            var time = 0.0
            var latitude = 0.0
            var longitude = 0.0
            var heading = 0.0
            var speedKPH: Double? = nil
            var racePosition: Int? = nil
            var gapToLeader: Double? = nil
            var throttle: Double? = nil
            var brake: Double? = nil
            var drs: Bool? = nil
            var gear: Int? = nil
            var rpm: Int? = nil
            var reqMask: UInt8 = 0

            if pos < end && base[pos] <= 32 { skipWS() }
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                // All 12 PositionSample keys have unique (firstByte, keyLen)!
                switch (Int(base[ks]) << 8) | kl {
                case (98 << 8) | 5 where eqStatic(ks, kl, "brake"):
                    if !(try consumeNullIfPresent()) { brake = try parseDouble() }
                case (100 << 8) | 3 where eqStatic(ks, kl, "drs"):
                    if !(try consumeNullIfPresent()) { drs = try parseBool() }
                case (103 << 8) | 11 where eqStatic(ks, kl, "gapToLeader"):
                    if !(try consumeNullIfPresent()) { gapToLeader = try parseDouble() }
                case (103 << 8) | 4 where eqStatic(ks, kl, "gear"):
                    if !(try consumeNullIfPresent()) { gear = try parseInt() }
                case (104 << 8) | 7 where eqStatic(ks, kl, "heading"):
                    heading = try parseDouble()
                    reqMask |= 1
                case (108 << 8) | 8 where eqStatic(ks, kl, "latitude"):
                    latitude = try parseDouble()
                    reqMask |= 2
                case (108 << 8) | 9 where eqStatic(ks, kl, "longitude"):
                    longitude = try parseDouble()
                    reqMask |= 4
                case (114 << 8) | 12 where eqStatic(ks, kl, "racePosition"):
                    if !(try consumeNullIfPresent()) { racePosition = try parseInt() }
                case (114 << 8) | 3 where eqStatic(ks, kl, "rpm"):
                    if !(try consumeNullIfPresent()) { rpm = try parseInt() }
                case (115 << 8) | 8 where eqStatic(ks, kl, "speedKPH"):
                    if !(try consumeNullIfPresent()) { speedKPH = try parseDouble() }
                case (116 << 8) | 8 where eqStatic(ks, kl, "throttle"):
                    if !(try consumeNullIfPresent()) { throttle = try parseDouble() }
                case (116 << 8) | 4 where eqStatic(ks, kl, "time"):
                    time = try parseDouble()
                    reqMask |= 8
                default:
                    try skipValue()
                }
                if pos < end && base[pos] == 44 { pos &+= 1; continue }
                if pos < end && base[pos] == 125 { pos &+= 1; break }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard reqMask == 15 else { throw FallbackToFoundation() }
            return PositionSample(
                time: time,
                latitude: latitude,
                longitude: longitude,
                heading: heading,
                speedKPH: speedKPH,
                racePosition: racePosition,
                gapToLeader: gapToLeader,
                throttle: throttle,
                brake: brake,
                drs: drs,
                gear: gear,
                rpm: rpm
            )
        }

        mutating func parseDriverRecording() throws -> DriverRecording {
            try expect(123)
            var driver: Driver?
            var samples: [PositionSample]?
            var gridPosition: Int?
            var stints: [TyreStint]?
            var pitStops: [PitStop]?

            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                switch (Int(base[ks]) << 8) | kl {
                case (100 << 8) | 6 where eqStatic(ks, kl, "driver"):
                    driver = try parseDriver()
                case (103 << 8) | 12 where eqStatic(ks, kl, "gridPosition"):
                    if !(try consumeNullIfPresent()) { gridPosition = try parseInt() }
                case (112 << 8) | 8 where eqStatic(ks, kl, "pitStops"):
                    if !(try consumeNullIfPresent()) {
                        try expect(91)
                        var arr: [PitStop] = []
                        skipWS()
                        if pos < end && base[pos] == 93 {
                            pos &+= 1
                        } else {
                            while true {
                                arr.append(try parsePitStop())
                                skipWS()
                                guard pos < end else { throw FallbackToFoundation() }
                                if base[pos] == 44 { pos &+= 1; continue }
                                if base[pos] == 93 { pos &+= 1; break }
                                throw FallbackToFoundation()
                            }
                        }
                        pitStops = arr
                    }
                case (115 << 8) | 7 where eqStatic(ks, kl, "samples"):
                    try expect(91)
                    var arr: [PositionSample] = []
                    arr.reserveCapacity(max(16, (end - pos) / 185))
                    skipWS()
                    if pos < end && base[pos] == 93 {
                        pos &+= 1
                    } else {
                        while true {
                            arr.append(try parsePositionSample())
                            if pos < end && base[pos] == 44 { pos &+= 1; continue }
                            if pos < end && base[pos] == 93 { pos &+= 1; break }
                            skipWS()
                            guard pos < end else { throw FallbackToFoundation() }
                            if base[pos] == 44 { pos &+= 1; continue }
                            if base[pos] == 93 { pos &+= 1; break }
                            throw FallbackToFoundation()
                        }
                    }
                    samples = arr
                case (115 << 8) | 6 where eqStatic(ks, kl, "stints"):
                    if !(try consumeNullIfPresent()) {
                        try expect(91)
                        var arr: [TyreStint] = []
                        skipWS()
                        if pos < end && base[pos] == 93 {
                            pos &+= 1
                        } else {
                            while true {
                                arr.append(try parseTyreStint())
                                skipWS()
                                guard pos < end else { throw FallbackToFoundation() }
                                if base[pos] == 44 { pos &+= 1; continue }
                                if base[pos] == 93 { pos &+= 1; break }
                                throw FallbackToFoundation()
                            }
                        }
                        stints = arr
                    }
                default:
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let driver, let samples else { throw FallbackToFoundation() }
            return DriverRecording(driver: driver, samples: samples, gridPosition: gridPosition, stints: stints, pitStops: pitStops)
        }

        /// Scans `[ {rec0}, {rec1}, ... ]` returning byte ranges for parallel parsing.
        mutating func scanRecordingRanges() throws -> [(start: Int, end: Int)] {
            try expect(91) // '['
            skipWS()
            if pos < end && base[pos] == 93 {
                pos &+= 1
                return []
            }
            var ranges: [(start: Int, end: Int)] = []
            ranges.reserveCapacity(24)
            while true {
                skipWS()
                guard pos < end && base[pos] == 123 else { throw FallbackToFoundation() }
                let elemStart = pos
                var depth = 1
                pos &+= 1
                while pos < end && depth > 0 {
                    let b = base[pos]
                    if b == 34 { // '"'
                        pos &+= 1
                        while pos < end {
                            let c = base[pos]
                            if c == 92 {
                                pos &+= 2
                                continue
                            }
                            if c == 34 {
                                pos &+= 1
                                break
                            }
                            pos &+= 1
                        }
                    } else if b == 123 { // '{'
                        depth &+= 1
                        pos &+= 1
                    } else if b == 125 { // '}'
                        depth &-= 1
                        pos &+= 1
                    } else {
                        pos &+= 1
                    }
                }
                guard depth == 0 else { throw FallbackToFoundation() }
                ranges.append((elemStart, pos))
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 93 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            return ranges
        }

        mutating func parseRaceReplay(allowParallel: Bool) throws -> RaceReplay {
            try expect(123)
            var version: Int?
            var title: String?
            var circuit: [GeoPoint]?
            var recordings: [DriverRecording]?
            var totalLaps: Int?
            var startDate: Date?
            var trajectoryVersion: Int?

            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                switch (Int(base[ks]) << 8) | kl {
                case (99 << 8) | 7 where eqStatic(ks, kl, "circuit"):
                    try expect(91)
                    var pts: [GeoPoint] = []
                    pts.reserveCapacity(512)
                    skipWS()
                    if pos < end && base[pos] == 93 {
                        pos &+= 1
                    } else {
                        while true {
                            pts.append(try parseGeoPoint())
                            if pos < end && base[pos] == 44 { pos &+= 1; continue }
                            if pos < end && base[pos] == 93 { pos &+= 1; break }
                            skipWS()
                            guard pos < end else { throw FallbackToFoundation() }
                            if base[pos] == 44 { pos &+= 1; continue }
                            if base[pos] == 93 { pos &+= 1; break }
                            throw FallbackToFoundation()
                        }
                    }
                    circuit = pts
                case (114 << 8) | 10 where eqStatic(ks, kl, "recordings"):
                    if allowParallel {
                        let ranges = try scanRecordingRanges()
                        if ranges.count >= 2 {
                            let baseBox = UnsafeSendableBox(base)
                            let tbl = tables
                            let outPtr = UnsafeMutablePointer<Result<DriverRecording, Error>?>.allocate(capacity: ranges.count)
                            outPtr.initialize(repeating: nil, count: ranges.count)
                            let outBox = UnsafeSendableBox(outPtr)
                            defer {
                                outPtr.deinitialize(count: ranges.count)
                                outPtr.deallocate()
                            }
                            DispatchQueue.concurrentPerform(iterations: ranges.count) { i in
                                let r = ranges[i]
                                var sub = Parser(base: baseBox.value, pos: r.start, end: r.end, tables: tbl)
                                do {
                                    let rec = try sub.parseDriverRecording()
                                    outBox.value[i] = .success(rec)
                                } catch {
                                    outBox.value[i] = .failure(error)
                                }
                            }
                            var recs: [DriverRecording] = []
                            recs.reserveCapacity(ranges.count)
                            for i in 0..<ranges.count {
                                guard let res = outPtr[i] else { throw FallbackToFoundation() }
                                recs.append(try res.get())
                            }
                            recordings = recs
                        } else {
                            var recs: [DriverRecording] = []
                            for r in ranges {
                                var sub = Parser(base: base, pos: r.start, end: r.end, tables: tables)
                                recs.append(try sub.parseDriverRecording())
                            }
                            recordings = recs
                        }
                    } else {
                        try expect(91)
                        var recs: [DriverRecording] = []
                        skipWS()
                        if pos < end && base[pos] == 93 {
                            pos &+= 1
                        } else {
                            while true {
                                recs.append(try parseDriverRecording())
                                skipWS()
                                guard pos < end else { throw FallbackToFoundation() }
                                if base[pos] == 44 { pos &+= 1; continue }
                                if base[pos] == 93 { pos &+= 1; break }
                                throw FallbackToFoundation()
                            }
                        }
                        recordings = recs
                    }
                case (115 << 8) | 9 where eqStatic(ks, kl, "startDate"):
                    if !(try consumeNullIfPresent()) {
                        startDate = Date(timeIntervalSinceReferenceDate: try parseDouble())
                    }
                case (116 << 8) | 5 where eqStatic(ks, kl, "title"):
                    title = try parseString()
                case (116 << 8) | 9 where eqStatic(ks, kl, "totalLaps"):
                    if !(try consumeNullIfPresent()) { totalLaps = try parseInt() }
                case (116 << 8) | 17 where eqStatic(ks, kl, "trajectoryVersion"):
                    if !(try consumeNullIfPresent()) { trajectoryVersion = try parseInt() }
                case (118 << 8) | 7 where eqStatic(ks, kl, "version"):
                    version = try parseInt()
                default:
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let version, let title, let circuit, let recordings else { throw FallbackToFoundation() }
            return RaceReplay(
                version: version,
                title: title,
                circuit: circuit,
                recordings: recordings,
                totalLaps: totalLaps,
                startDate: startDate,
                trajectoryVersion: trajectoryVersion
            )
        }

        mutating func parseSavedRaceReplay(allowParallel: Bool) throws -> SavedRaceReplay {
            try expect(123)
            var version: Int?
            var circuitID: String?
            var year: Int?
            var sessionKey: Int?
            var downloadedAt: Date?
            var replay: RaceReplay?

            skipWS()
            if pos < end && base[pos] == 125 { throw FallbackToFoundation() }
            while true {
                let (ks, kl) = try scanRawKey()
                try expect(58)
                switch (Int(base[ks]) << 8) | kl {
                case (99 << 8) | 9 where eqStatic(ks, kl, "circuitID"):
                    circuitID = try parseString()
                case (100 << 8) | 12 where eqStatic(ks, kl, "downloadedAt"):
                    downloadedAt = Date(timeIntervalSinceReferenceDate: try parseDouble())
                case (114 << 8) | 6 where eqStatic(ks, kl, "replay"):
                    replay = try parseRaceReplay(allowParallel: allowParallel)
                case (115 << 8) | 10 where eqStatic(ks, kl, "sessionKey"):
                    sessionKey = try parseInt()
                case (118 << 8) | 7 where eqStatic(ks, kl, "version"):
                    version = try parseInt()
                case (121 << 8) | 4 where eqStatic(ks, kl, "year"):
                    year = try parseInt()
                default:
                    try skipValue()
                }
                skipWS()
                guard pos < end else { throw FallbackToFoundation() }
                if base[pos] == 44 { pos &+= 1; continue }
                if base[pos] == 125 { pos &+= 1; break }
                throw FallbackToFoundation()
            }
            guard let version, let circuitID, let year, let sessionKey, let downloadedAt, let replay else {
                throw FallbackToFoundation()
            }
            return SavedRaceReplay(
                version: version,
                circuitID: circuitID,
                year: year,
                sessionKey: sessionKey,
                downloadedAt: downloadedAt,
                replay: replay
            )
        }
    }
}
