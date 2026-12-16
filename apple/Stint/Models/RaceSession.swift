import SwiftUI
import Observation
import MapKit

@MainActor @Observable
final class RaceSession {
    @ObservationIgnored var displayedCamera: MKMapCamera?
    @ObservationIgnored let engineAudio = EngineAudio()
    let radioPlayer = TeamRadioPlayer()
    let overlays = OverlayVisibility()
    var replay: RaceReplay?
    var racePack: RacePack?
    private(set) var startingReds: Range<Double>?
    private(set) var earliestPlaybackTime = 0.0
    private(set) var delayedStarters: [String: Double] = [:]
    var weatherOverride: WeatherOverride = .auto
    var revision = UUID()
    var sourceName = "SIMULATED"
    var demoCircuit: DemoCircuit? = .monaco
    /// UI snapshot clock. Native rendering advances independently at display cadence.
    var time: Double = 0 {
        didSet { renderTime = time }
    }
    @ObservationIgnored private(set) var renderTime: Double = 0
    @ObservationIgnored private var hudElapsed: Double = 0
    @ObservationIgnored private var positionsCache: (revision: UUID, time: Double, positions: [CarPosition])?
    @ObservationIgnored private var standingsCache: (revision: UUID, time: Double, positions: [CarPosition])?
    @ObservationIgnored private var rowsCache: (revision: UUID, time: Double, rows: [String: RaceTiming.Row])?
    var isPlaying = true
    var playbackRate: Double = 1
    var selectedDriverID: String?
    var followsDriver = false
    var satellite = false
    var lighting = RaceLighting.raceTime
    @ObservationIgnored private var lightingCache: (revision: UUID, circuit: String?, minute: Int, day: Bool)?
    private(set) var timing: RaceTiming?
    /// Side-by-side placement, derived with `timing` off the main actor.
    private(set) var formation: RaceFormation?
    private(set) var film: CircuitFilm?
    private(set) var modelAliases = [String: String]()
    @ObservationIgnored private(set) var unitsByDriver = [String: PowerUnit]()
    @ObservationIgnored private var timingTask: Task<Void, Never>?
    var followsHeading = true
    var tilted = true
    var showLabels = true
    var carScale: Double = 1
    var cameraRequest = UUID()
    var error: String?

    var lightingRace: SeasonRace? { Season2026.races.first { $0.circuitID == demoCircuit?.id } }
    var lightingPoint: GeoPoint { replay?.circuit.first ?? GeoPoint(latitude: 0, longitude: 0) }
    var lightingTimeZone: TimeZone {
        if let race = lightingRace { return race.calendar.timeZone }
        return TimeZone(secondsFromGMT: Int((lightingPoint.longitude / 15).rounded()) * 3600) ?? .gmt
    }
    var lightingDate: Date {
        let start = replay?.startDate ?? lightingRace?.lightingStartDate ?? {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = lightingTimeZone
            return calendar.date(from: DateComponents(year: 2026, month: 9, day: 7, hour: 15))!
        }()
        return start.addingTimeInterval(floor(time / 60) * 60)
    }
    var lightingIsDay: Bool {
        if lighting != .raceTime { return lighting == .day }
        let minute = Int(time / 60)
        if let cache = lightingCache, cache.revision == revision, cache.circuit == demoCircuit?.id, cache.minute == minute {
            return cache.day
        }
        let day = lighting.isDay(at: lightingDate, point: lightingPoint)
        lightingCache = (revision, demoCircuit?.id, minute, day)
        return day
    }
    var lightingTimeLabel: String {
        let formatter = DateFormatter()
        formatter.timeZone = lightingTimeZone
        formatter.dateFormat = "HH:mm"
        let prefix = replay?.startDate == nil && lightingRace?.raceStartHour == nil ? "Demo time" : "Race time"
        return "\(prefix) · \(formatter.string(from: lightingDate)) local"
    }

    var duration: Double { replay?.duration ?? 1 }
    var packExtras: RacePackExtras { racePack?.extras ?? .empty }
    var currentWeather: WeatherSample? { packExtras.weather(at: time) }
    var effectiveWeather: WeatherSample? { weatherOverride.resolved(from: currentWeather) }
    var currentTrackState: TrackFlagState { packExtras.trackState(at: time) }
    var activeSectorYellows: Set<Int> { packExtras.activeSectorYellows(at: time) }
    var latestRaceControl: RaceControlEvent? { packExtras.latestRaceControl(at: time) }
    var visibleRadioClips: [TeamRadioClip] { packExtras.radioClips(upTo: time) }
    var activeRadioClip: TeamRadioClip? { packExtras.activeRadioClip(at: time) }
    var visibleOvertakes: [OvertakeEvent] { packExtras.overtakes(upTo: time) }
    var timingRows: [String: RaceTiming.Row] {
        let timing = timing // Observe completion even when a row snapshot is cached.
        if let cache = rowsCache, cache.revision == revision, cache.time == time { return cache.rows }
        let rows = timing?.rows(at: time, order: standings) ?? [:]
        rowsCache = (revision, time, rows)
        return rows
    }
    var positions: [CarPosition] {
        _ = formation // Observe placement becoming available even when a snapshot is cached.
        if let cache = positionsCache, cache.revision == revision, cache.time == time { return cache.positions }
        let positions = self.positions(at: time)
        positionsCache = (revision, time, positions)
        return positions
    }

    /// Every car at `time`, with inferred side-by-side placement once the formation index is ready.
    func positions(at time: Double) -> [CarPosition] {
        let raw = replay?.recordings.map { $0.position(at: time) } ?? []
        return formation?.place(raw, at: time) ?? raw
    }
    var selectedPosition: CarPosition? { positions.first { $0.id == selectedDriverID } }
    var selectedRecording: DriverRecording? { replay?.recordings.first { $0.driver.id == selectedDriverID } }
    var standings: [CarPosition] {
        if let cache = standingsCache, cache.revision == revision, cache.time == time { return cache.positions }
        let result = positions.enumerated().sorted {
            let a = $0.element.racePosition ?? Int.max
            let b = $1.element.racePosition ?? Int.max
            return a == b ? $0.offset < $1.offset : a < b
        }.map(\.element)
        standingsCache = (revision, time, result)
        return result
    }

    init() { loadDemo(Self.initialCircuit()) }
    deinit { timingTask?.cancel() }

    static func initialCircuit(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        arguments: [String] = ProcessInfo.processInfo.arguments
    ) -> DemoCircuit {
        var requested: String?
        if let flagIndex = arguments.firstIndex(of: "-circuit"), flagIndex + 1 < arguments.count {
            requested = arguments[flagIndex + 1]
        } else if let env = environment["STINT_CIRCUIT"], !env.isEmpty {
            requested = env
        }
        if let requested = requested?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let matched = DemoCircuit.allCases.first(where: { $0.id == requested }) {
            return matched
        }
        return .monaco
    }

    func loadDemo(_ circuit: DemoCircuit) {
        do {
            install(try circuit.load(), source: "SIMULATED", circuit: circuit)
        } catch { self.error = error.localizedDescription }
    }

    func install(_ replay: RaceReplay, source: String, circuit: DemoCircuit? = nil, pack: RacePack? = nil) {
        // Build once when opening downloaded data, including previously saved replays.
        // Telemetry and timing still use the original samples and timestamps.
        let prepared = source != "SIMULATED" ? replay.preparingMotion() : replay
        modelAliases = Grid2026.modelAliases(for: prepared.recordings.map(\.driver))
        unitsByDriver = Dictionary(uniqueKeysWithValues: prepared.recordings.map { recording in
            (recording.driver.id, PowerUnit.supplier(for: recording.driver) ?? .mercedes)
        })
        self.replay = prepared
        self.racePack = pack
        startingReds = pack?.extras.startingReds(for: prepared)
        earliestPlaybackTime = prepared.firstPlaybackTime
        delayedStarters = Dictionary(uniqueKeysWithValues: prepared.recordings.compactMap { recording in
            let delay = recording.movingStartDelay
            return delay > earliestPlaybackTime ? (recording.driver.id, delay) : nil
        })
        radioPlayer.resetSession()
        lighting = .raceTime
        sourceName = source
        demoCircuit = circuit
        seek(to: 0)
        if !replay.recordings.contains(where: { $0.driver.id == selectedDriverID }) {
            selectedDriverID = replay.recordings.first?.driver.id
        }
        isPlaying = true
        revision = UUID()
        cameraRequest = UUID()
        hudElapsed = 0
        prepareTiming(replay: prepared)
    }

    private func prepareTiming(replay: RaceReplay) {
        timingTask?.cancel()
        timing = nil
        formation = nil
        film = nil
        rowsCache = nil
        positionsCache = nil
        standingsCache = nil
        let expectedRevision = revision
        let venue = demoCircuit.flatMap { VenueCircuit(rawValue: $0.id) }
        let simulated = sourceName == "SIMULATED"
        timingTask = Task { [weak self] in
            let worker = Task.detached(priority: .utility) { () -> (RaceTiming, RaceFormation, CircuitFilm?) in
                let timing = RaceTiming(replay: replay)
                let road = venue.flatMap { try? MiamiRoad(circuit: $0) }
                let guide = replay.trajectoryVersion == nil ? road.map { RacingLine(road: $0, simulated: simulated) } : nil
                let formation = RaceFormation(replay: replay, timing: timing, guide: guide)
                let film = road.flatMap { road -> CircuitFilm? in
                    guard !simulated, road.circuit.filmSurvey(in: .main) != nil else { return nil }
                    return CircuitFilm.plan(road: road, replay: replay, formation: formation)
                }
                return (timing, formation, film)
            }
            let result = await withTaskCancellationHandler {
                await worker.value
            } onCancel: { worker.cancel() }
            guard !Task.isCancelled, let self, self.revision == expectedRevision else { return }
            self.rowsCache = nil
            self.positionsCache = nil
            self.standingsCache = nil
            self.timing = result.0
            self.formation = result.1
            self.film = result.2
        }
    }

    func seek(to position: Double) {
        engineAudio.reset()
        radioPlayer.stop()
        // Keep the original race clock even if the first seconds are absent.
        time = max(earliestPlaybackTime, position)
    }

    func advance(by elapsed: Double) {
        guard isPlaying, replay != nil else { return }
        // Ignore suspension/background gaps instead of jumping forward several laps.
        time = min(duration, time + min(elapsed, 0.25) * playbackRate)
        if time >= duration { isPlaying = false }
    }

    /// Publish telemetry at 10 Hz, while retaining full precision for cars and camera.
    /// Explicit seeks still update both clocks immediately through `time`.
    func advanceFrame(by elapsed: Double) {
        guard isPlaying, replay != nil else { return }
        let delta = min(max(0, elapsed), 0.25)
        renderTime = min(duration, renderTime + delta * playbackRate)
        if engineAudio.isEnabled {
            engineAudio.update(recording: selectedRecording, at: renderTime)
            if engineAudio.shouldUpdateMapEnvironment(at: renderTime) {
                let all = positions(at: renderTime)
                let selected = all.first { $0.id == selectedDriverID }
                let rain = Float(effectiveWeather?.rainfall ?? 0)
                engineAudio.updateMapEnvironment(selected: selected, allPositions: all,
                                                 followsDriver: followsDriver,
                                                 cameraHeadingDegrees: displayedCamera?.heading ?? 0,
                                                 rain: rain, at: renderTime)
            }
        }
        hudElapsed += delta
        if hudElapsed >= 0.1 || renderTime >= duration {
            hudElapsed = hudElapsed.truncatingRemainder(dividingBy: 0.1)
            time = renderTime
        }
        if renderTime >= duration { isPlaying = false }
    }

    func togglePlayback() {
        if time >= duration { seek(to: 0) }
        if isPlaying { time = renderTime }
        isPlaying.toggle()
    }

    func overview() {
        followsDriver = false
        cameraRequest = UUID()
    }

    func toggleFollow() {
        followsDriver.toggle()
        if followsDriver {
            tilted = true
            followsHeading = true
        }
    }
}
