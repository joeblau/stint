import SwiftUI
import SceneKit

struct MiamiRaceView: PlatformRepresentable {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let session: RaceSession
    let circuit: VenueCircuit
    let camera: MiamiCamera
    let filmActive: Bool
    let active: Bool
    @Binding var renderer: String

    @MainActor private func update(_ view: MiamiSurface) {
        view.camera = camera
        view.filmActive = filmActive
        view.reduceMotion = reduceMotion
        view.setActive(active)
        let binding = _renderer
        view.report = { name in binding.wrappedValue = name }
    }
    #if os(macOS)
    func makeNSView(context: Context) -> MiamiSurface { MiamiSurface(session: session, circuit: circuit) }
    func updateNSView(_ view: MiamiSurface, context: Context) { update(view) }
    static func dismantleNSView(_ view: MiamiSurface, coordinator: ()) { view.shutdown() }
    #else
    func makeUIView(context: Context) -> MiamiSurface { MiamiSurface(session: session, circuit: circuit) }
    func updateUIView(_ view: MiamiSurface, context: Context) { update(view) }
    static func dismantleUIView(_ view: MiamiSurface, coordinator: ()) { view.shutdown() }
    #endif
}

final class MiamiSurface: PlatformView {
    private let clock = DisplayClock()
    private let session: RaceSession
    private let circuit: VenueCircuit
    private let native = SCNView(frame: .zero, options: [SCNView.Option.preferredRenderingAPI.rawValue: SCNRenderingAPI.metal.rawValue])
    private var world: MiamiScene?
    private var road: MiamiRoad?
    private var motion = MiamiMotion()
    private var loading: Task<Void, Never>?
    private var lastTick: TimeInterval?
    private var active = false
    private var stopped = false
    private struct ViewState: Equatable {
        let revision: UUID
        let time: Double
        let driver: String?
        let camera: MiamiCamera
        let daylight: Bool
        let weather: WeatherOverride
        let explicitDay: Bool
        let playing, reduceMotion, filmActive: Bool
    }
    private var lastView: ViewState?
    var camera: MiamiCamera = .chase
    var filmActive = false
    var reduceMotion = false
    var report: (String) -> Void = { _ in }
    #if os(macOS)
    private var unreal: UnrealRenderer?
    private var retriedLaunch = false

    private func startUnreal() -> Bool {
        guard let path = UnrealRenderer.executable,
              let engine = try? UnrealRenderer(executable: path, mapPath: circuit.unrealMapPath) else { return false }
        unreal = engine
        native.isHidden = true
        layer?.addSublayer(engine.layer)
        needsLayout = true
        return true
    }
    #endif

    init(session: RaceSession, circuit: VenueCircuit = .miami) {
        self.session = session
        self.circuit = circuit
        super.init(frame: .zero)
        #if os(macOS)
        wantsLayer = true
        native.wantsLayer = true
        #else
        native.isUserInteractionEnabled = false
        #endif
        addSubview(native)
        native.antialiasingMode = .multisampling2X
        native.preferredFramesPerSecond = 120
        native.isPlaying = false
        native.rendersContinuously = false
        native.backgroundColor = PlatformColor(hex: "#142335")
        do { road = try MiamiRoad(circuit: circuit) }
        catch { Task { session.error = "\(circuit.displayName) road data could not be loaded." }; return }
        #if os(macOS)
        if startUnreal() { return }
        #endif
        loadScene()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    private func loadScene() {
        let venueCircuit = circuit
        let job = Task.detached(priority: .userInitiated) { try MiamiVenue.load(circuit: venueCircuit) }
        loading = Task { [weak self] in
            do {
                let scene = try await job.value
                guard let self, !self.stopped else { return }
                let renderer = MiamiScene(scene: scene, drivers: self.session.replay?.recordings.map(\.driver) ?? [])
                self.world = renderer
                self.native.scene = scene
                self.native.pointOfView = renderer.camera
                self.lastTick = nil
                self.lastView = nil
                self.report("Stint 3D")
            } catch {
                guard let self, !self.stopped else { return }
                self.session.error = "The \(venueCircuit.displayName) venue couldn’t load. Return to the map and reopen the race."
            }
        }
    }

    func setActive(_ enabled: Bool) {
        #if os(macOS)
        if enabled && !active { unreal?.resume() }
        #endif
        active = enabled
        if enabled && !stopped {
            // Only the venue asks for high refresh. The globe and MapKit retain
            // their existing budgets. Sample the predicted presentation time.
            clock.start(in: self, maximumFPS: 120) { [weak self] in self?.drawFrame($0) }
        } else {
            clock.stop()
            lastTick = nil
        }
    }

    func shutdown() {
        stopped = true
        setActive(false)
        loading?.cancel()
        session.engineAudio.updateEnvironment(nil)
        #if os(macOS)
        unreal?.close()
        unreal = nil
        #endif
    }

    #if os(macOS)
    override func layout() {
        super.layout()
        native.frame = bounds
        // Fill the view without stretching Unreal's fixed-aspect render target.
        if let layer = unreal?.layer {
            let width = max(bounds.width, bounds.height*16/9)
            layer.frame = CGRect(x: bounds.midX-width/2, y: bounds.midY-width*9/32, width: width, height: width*9/16)
        }
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { clock.stop(); lastTick = nil } else { unreal?.resume(); setActive(active) }
    }
    #else
    override func layoutSubviews() { super.layoutSubviews(); native.frame = bounds }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { clock.stop(); lastTick = nil } else { setActive(active) }
    }
    #endif

    private func drawFrame(_ now: TimeInterval) {
        guard active, let road else { return }
        #if os(macOS)
        if let engine = unreal, engine.failed {
            engine.close()
            unreal = nil
            lastTick = nil
            lastView = nil
            // Give a cold Metal launch one retry without advancing the replay.
            if circuit.filmSurvey(in: .main) != nil && !engine.hasFrame && !retriedLaunch {
                retriedLaunch = true
                if startUnreal() { return }
            }
            native.isHidden = false
            report("Loading Stint 3D")
            loadScene()
            return
        }
        if let engine = unreal {
            let starting = !engine.hasFrame
            engine.present()
            if starting && engine.hasFrame { report("Unreal Engine") }
        }
        let waiting = unreal.map { !$0.hasFrame } ?? (world == nil)
        #else
        let waiting = world == nil
        #endif
        // Build the opening frame with the same formation used after a seek.
        // Loading a long replay must not consume the first seconds of playback.
        guard session.formation != nil else { lastTick = nil; return }
        if !waiting, let previous = lastTick, session.isPlaying {
            session.advanceFrame(by: now-previous)
        }
        // The first delivered frame establishes the clock, even after a slow
        // shader warmup or a suspended display link.
        lastTick = waiting ? nil : now
        let key = ViewState(revision: session.revision, time: session.renderTime, driver: session.selectedDriverID,
                            camera: camera, daylight: session.lightingIsDay, weather: session.weatherOverride,
                            explicitDay: session.lighting == .day,
                            playing: session.isPlaying, reduceMotion: reduceMotion, filmActive: filmActive)
        if key == lastView { return }
        if key.revision != lastView?.revision { motion = MiamiMotion() }
        lastView = key
        var poses = motion.poses(at: key.time, road: road, sample: session.positions(at:))
        // Retain stable driver indices in the motion filter. Withhold each
        // padded moving trace only at presentation, until its first fix.
        let delayed = session.delayedStarters
        if !delayed.isEmpty {
            poses.removeAll { key.time < (delayed[$0.id] ?? 0) }
        }
        guard let frame = MiamiFrame(road: road, poses: poses,
                                     selectedID: session.selectedDriverID, camera: camera,
                                     daylight: key.daylight, playing: key.playing, reduceMotion: key.reduceMotion,
                                     film: key.filmActive ? session.film : nil, time: key.time, modelAliases: session.modelAliases) else { return }
        var air = ReplayAtmosphere(time: key.time, weather: session.effectiveWeather,
                                   override: key.weather, daylight: key.explicitDay)
        if let film = session.film, frame.shotCode != nil && key.weather == .auto && air.rain == 0 {
            let weight = Float(min(1, max(0, film.interval.upperBound - key.time)))
            air.cloud += (0.22 - air.cloud) * weight
        }
        session.engineAudio.updateEnvironment(frame, rain: air.rain, unitsByDriver: session.unitsByDriver)
        let reds = session.startingReds?.contains(key.time) == true
        #if os(macOS)
        if let engine = unreal {
            let refresh = window?.screen?.maximumFramesPerSecond ?? 60
            if !engine.submit(frame, refresh: refresh, atmosphere: air, reduceMotion: reduceMotion,
                              startingReds: reds) { lastView = nil }
            return
        }
        #endif
        world?.display(frame, startingReds: reds)
    }
}
