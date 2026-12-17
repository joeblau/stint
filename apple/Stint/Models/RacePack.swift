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

    static func write(
        savedReplay: SavedRaceReplay,
        rawReplay: SavedRaceReplay? = nil,
        raceName: String,
        extras: RacePackExtras = .empty,
        audioFiles: [String: Data] = [:],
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

        let compactEncoder = JSONEncoder()
        compactEncoder.outputFormatting = [.sortedKeys]

        let manifestEncoder = JSONEncoder()
        manifestEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]

        try Task.checkCancellation()
        var savedReplay = savedReplay
        savedReplay.replay = savedReplay.replay.preparingMotion()
        let replayData = try compactEncoder.encode(savedReplay)
        let replayHash = sha256Hex(replayData)
        let rawReplayData = try rawReplay.map { try compactEncoder.encode($0) }
        let rawReplayHash = rawReplayData.map(sha256Hex)
        let extrasData = try compactEncoder.encode(extras)
        try Task.checkCancellation()
        let motionData = try MotionFile.encode(savedReplay.replay, hash: replayHash)

        var audioChecksums: [String: String] = [:]
        audioChecksums.reserveCapacity(audioFiles.count)
        for (filename, data) in audioFiles {
            audioChecksums[filename] = sha256Hex(data)
        }

        var streams = extras.includedStreams + ["motion"]
        if rawReplayHash != nil { streams.append("raw_telemetry") }
        if savedReplay.replay.trajectoryVersion != nil { streams.append("optimized_trajectory") }

        let manifest = RacePackManifest(
            version: 1,
            circuitID: savedReplay.circuitID,
            year: savedReplay.year,
            sessionKey: savedReplay.sessionKey,
            raceName: raceName,
            downloadedAt: savedReplay.downloadedAt,
            locked: true,
            circuitSHA256: circuitHash(savedReplay.replay.circuit),
            replaySHA256: replayHash,
            extrasSHA256: sha256Hex(extrasData),
            audioChecksums: audioChecksums,
            includedStreams: streams,
            motionSHA256: sha256Hex(motionData),
            rawReplaySHA256: rawReplayHash,
            rectificationSummary: rectificationSummary,
            trajectoryVersion: savedReplay.replay.trajectoryVersion,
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
            savedReplay: savedReplay,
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
            savedReplay = try decoder.decode(SavedRaceReplay.self, from: replayData)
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
        return try JSONDecoder().decode(SavedRaceReplay.self, from: data)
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
