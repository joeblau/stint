import AVFAudio
import Synchronization

/// The display clock publishes only scalars. The source node owns its synthesizer
/// and reads the most recent complete frame without blocking the audio thread.
final class EngineControls: Sendable {
    private let word = Atomic<UInt64>(0)

    func publish(_ input: EngineInput) {
        word.store(input.bits, ordering: .relaxed)
    }

    func connect(to engine: AVAudioEngine) {
        let format = AVAudioFormat(standardFormatWithSampleRate: Double(EngineSynthesizer.sampleRate), channels: 1)!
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
            let mono = UnsafeMutableAudioBufferListPointer(buffers)[0]
            guard let samples = mono.mData?.assumingMemoryBound(to: Float.self) else { return kAudio_ParamError }
            synth.render(UnsafeMutableBufferPointer(start: samples, count: Int(count)), input: input)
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

    func reset() {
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
        controls.publish(EngineInput(telemetry: telemetry, unit: unit, source: source))
    }
}
