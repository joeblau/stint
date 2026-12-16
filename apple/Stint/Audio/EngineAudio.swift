import AVFAudio
import Synchronization

/// Wait-free single-producer / single-consumer triple buffer for handing fixed-size
/// `RaceAudioScene` snapshots to the real-time audio render callback with zero locks
/// and zero allocations.
final class SpatialSceneBox: @unchecked Sendable {
    private let slots: UnsafeMutablePointer<RaceAudioScene>
    // Bits 0..1 hold readyIndex (0, 1, or 2); bit 2 marks a newly published snapshot.
    private let state = Atomic<UInt32>(0)
    private var writeIndex = 1
    private var readIndex = 2

    init() {
        slots = .allocate(capacity: 3)
        slots.initialize(repeating: .silent, count: 3)
    }

    deinit {
        slots.deinitialize(count: 3)
        slots.deallocate()
    }

    /// Producer only (main thread).
    func publish(_ scene: RaceAudioScene) {
        slots[writeIndex] = scene
        let prev = state.exchange(UInt32(writeIndex) | 0x4, ordering: .acquiringAndReleasing)
        writeIndex = Int(prev & 0x3)
    }

    /// Consumer only (real-time audio thread).
    func consume() -> RaceAudioScene {
        if (state.load(ordering: .relaxed) & 0x4) != 0 {
            let prev = state.exchange(UInt32(readIndex), ordering: .acquiringAndReleasing)
            readIndex = Int(prev & 0x3)
        }
        return slots[readIndex]
    }
}

/// The display clock publishes only scalars and wait-free scene snapshots. The source
/// node owns its synthesizer and ambience DSP without blocking the audio thread.
final class EngineControls: Sendable {
    let environment = Atomic<UInt64>(0)
    let rainfall = Atomic<UInt32>(0)
    let filmMic = Atomic<UInt32>(0)
    private let word = Atomic<UInt64>(0)
    private let sceneBox = SpatialSceneBox()

    func publish(_ input: EngineInput) {
        word.store(input.bits, ordering: .relaxed)
    }

    func publishScene(_ scene: RaceAudioScene) {
        sceneBox.publish(scene)
    }

    func connect(to engine: AVAudioEngine) {
        let format = AVAudioFormat(standardFormatWithSampleRate: Double(EngineSynthesizer.sampleRate), channels: 2)!
        var ambience = RaceAmbience()
        var synth = EngineSynthesizer()
        var input = EngineInput.silent
        var remaining = 0
        let node = AVAudioSourceNode(format: format) { [self] _, _, count, buffers in
            // An occluded window can stop getting display ticks. Release a
            // stale note even if the scene has not reported inactivity yet.
            let next = word.exchange(.max, ordering: .relaxed)
            if next != .max {
                input = EngineInput(bits: next)
                remaining = EngineSynthesizer.sampleRate / 2
            }
            if remaining <= 0 { input = .silent }
            remaining = max(0, remaining - Int(count))
            let channels = UnsafeMutableAudioBufferListPointer(buffers)
            guard channels.count == 2, let a = channels[0].mData, let b = channels[1].mData else { return kAudio_ParamError }
            let left = UnsafeMutableBufferPointer(start: a.assumingMemoryBound(to: Float.self), count: Int(count))
            let right = UnsafeMutableBufferPointer(start: b.assumingMemoryBound(to: Float.self), count: Int(count))
            synth.render(left, right: right, input: input)
            if input.rpm == 0 {
                ambience.reset()
            } else {
                let scene = sceneBox.consume()
                if scene.isActive {
                    ambience.mix(scene, left: left, right: right)
                } else {
                    let effects = environment.load(ordering: .relaxed)
                    if effects == 0 {
                        ambience.reset()
                    } else {
                        ambience.mix(effects, left: left, right: right,
                                     rain: Float(bitPattern: rainfall.load(ordering: .relaxed)),
                                     microphone: filmMic.load(ordering: .relaxed))
                    }
                }
            }
            return noErr
        }
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
    }
}

@MainActor
final class EngineAudio {
    private let controls = EngineControls()
    private var engine: AVAudioEngine?
    private var pauseTask: Task<Void, Never>?
    private var driverID: String?
    private var unit = PowerUnit.mercedes
    private var source: UInt8 = 0
    private var selectedInPit = false
    private var lastMapSceneTime: Double = -.infinity
    private(set) var hasVenueEnvironment = false
    private(set) var isEnabled = false

    func start() throws {
        pauseTask?.cancel()
        if engine == nil {
            #if os(iOS)
            try AVAudioSession.sharedInstance().setCategory(.ambient)
            #endif
            let graph = AVAudioEngine()
            controls.connect(to: graph)
            engine = graph
        }
        if let engine, !engine.isRunning { try engine.start() }
        isEnabled = true
    }

    func updateEnvironment(_ frame: MiamiFrame?, rain: Float = 0,
                           unitsByDriver: [String: PowerUnit] = [:]) {
        let clampedRain = min(1, max(0, rain))
        controls.rainfall.store(clampedRain.bitPattern, ordering: .relaxed)
        guard isEnabled, let frame else {
            hasVenueEnvironment = false
            selectedInPit = false
            controls.filmMic.store(0, ordering: .relaxed)
            controls.environment.store(0, ordering: .relaxed)
            controls.publishScene(.silent)
            return
        }
        hasVenueEnvironment = true
        selectedInPit = frame.selected.inPit
        let bits = RaceAmbience.controls(for: frame)
        let mic = RaceAmbience.filmControls(for: frame)
        controls.filmMic.store(mic, ordering: .relaxed)
        controls.environment.store(bits, ordering: .relaxed)
        let scene = RaceAmbience.scene(for: frame, rain: clampedRain, unitsByDriver: unitsByDriver)
        controls.publishScene(scene)
    }

    func shouldUpdateMapEnvironment(at time: Double) -> Bool {
        isEnabled && !hasVenueEnvironment && abs(time - lastMapSceneTime) >= 0.032
    }

    func updateMapEnvironment(selected: CarPosition?, allPositions: [CarPosition],
                              followsDriver: Bool, cameraHeadingDegrees: Double,
                              rain: Float = 0, at time: Double) {
        guard shouldUpdateMapEnvironment(at: time) else { return }
        lastMapSceneTime = time
        guard let selected else {
            controls.publishScene(.silent)
            return
        }
        let scene = RaceAmbience.mapScene(selected: selected, allPositions: allPositions,
                                          followsDriver: followsDriver,
                                          cameraHeadingDegrees: cameraHeadingDegrees,
                                          rain: rain)
        controls.publishScene(scene)
    }

    func reset() {
        updateEnvironment(nil)
        lastMapSceneTime = -.infinity
        driverID = nil
        controls.publish(.silent)
    }

    func stop() {
        guard isEnabled else { return }
        isEnabled = false
        reset()
        pauseTask = Task { [weak self] in
            // Allow the short release envelope to reach zero before suspending I/O.
            do { try await Task.sleep(for: .milliseconds(60)) } catch { return }
            self?.engine?.pause()
        }
    }

    func update(recording: DriverRecording?, at time: Double) {
        guard let recording, time < (recording.samples.last?.time ?? 0) else {
            reset()
            return
        }
        if driverID != recording.driver.id {
            driverID = recording.driver.id
            source &+= 1
            unit = PowerUnit.supplier(for: recording.driver) ?? .mercedes
        }
        let telemetry = TelemetryEstimator.estimate(recording: recording, at: time)
        controls.publish(EngineInput(telemetry: telemetry, unit: unit, source: source, inPit: selectedInPit))
    }
}
