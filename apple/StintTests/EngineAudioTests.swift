import AVFAudio
import Testing
@testable import Stint

struct EngineAudioTests {
    private func input(_ unit: PowerUnit = .mercedes, gear: Int = 4, rpm: Int = 11_400,
                       throttle: Double = 1, source: UInt8 = 1) -> EngineInput {
        let telemetry = Telemetry(speedKPH: 200, gear: gear, rpm: rpm, throttle: throttle,
                                  brake: 1 - throttle, drs: false)
        return EngineInput(telemetry: telemetry, unit: unit, source: source)
    }

    private func render(_ synth: inout EngineSynthesizer, _ input: EngineInput, count: Int = 4_800) -> [Float] {
        var samples = Array(repeating: Float.nan, count: count)
        samples.withUnsafeMutableBufferPointer { synth.render($0, input: input) }
        return samples
    }

    private func power(_ samples: [Float]) -> Float {
        samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count)
    }

    @Test func suppliersCoverTheGridAndDownloadedNames() {
        let expected: [PowerUnit] = [.mercedes, .ferrari, .redBullFord, .mercedes, .honda,
                                     .mercedes, .mercedes, .ferrari, .redBullFord, .audi, .ferrari]
        #expect(Grid2026.drivers.map(PowerUnit.supplier) == expected.flatMap { [$0, $0] })
        var driver = Grid2026.drivers[0]
        driver.team = "Haas F1 Team"
        #expect(PowerUnit.supplier(for: driver) == .ferrari)
        driver.team = "Visa Cash App Racing Bulls"
        #expect(PowerUnit.supplier(for: driver) == .redBullFord)
        driver.team = nil
        #expect(PowerUnit.supplier(for: driver) == .mercedes)
    }

    @Test(arguments: PowerUnit.allCases)
    func eachGearProducesDistinctBoundedAudio(unit: PowerUnit) {
        let initial = EngineSynthesizer()
        var previous = [Float]()
        for gear in 1...8 {
            var synth = initial
            let samples = render(&synth, input(unit, gear: gear))
            #expect(samples.allSatisfy { $0.isFinite && abs($0) < 1 })
            #expect(power(samples) > 0.001)
            #expect(samples != previous)
            previous = samples
        }
    }

    @Test func firingFrequencyTracksRPMAndPedalsChangeLoad() {
        // The Honda voice has a prominent sixth harmonic, three firings per revolution.
        for rpm in [8_000, 12_000] {
            var synth = EngineSynthesizer()
            let samples = render(&synth, input(.honda, rpm: rpm))
            func magnitude(at hz: Double) -> Double {
                var real = 0.0, imaginary = 0.0
                for (i, sample) in samples.enumerated() {
                    let angle = Double(i) * 2 * .pi * hz / Double(EngineSynthesizer.sampleRate)
                    real += Double(sample) * cos(angle)
                    imaginary += Double(sample) * sin(angle)
                }
                return hypot(real, imaginary)
            }
            let frequency = Double(rpm) / 20
            #expect(magnitude(at: frequency) > 4 * magnitude(at: frequency + 50))
            let braking = render(&synth, input(.honda, rpm: rpm, throttle: 0))
            #expect(power(braking) < power(samples) * 0.6)
        }
    }

    @Test func shiftsAreDirectionalAndNewSourcesDoNotShift() {
        var steady = EngineSynthesizer()
        _ = render(&steady, input())
        var up = steady, down = steady, switched = steady
        let cut = render(&up, input(gear: 5), count: 1_000)
        let blip = render(&down, input(gear: 3), count: 1_000)
        let cruise = render(&steady, input(), count: 1_000)
        #expect(power(cut) < power(cruise))
        #expect(power(blip) > power(cruise))
        let cross = render(&switched, input(gear: 1, source: 2), count: 1_000)
        #expect(abs(cross[384]) < 0.005)
        #expect(power(Array(cross.suffix(200))) > 0.001)
        let silent = render(&switched, .silent)
        #expect(silent.suffix(4_000).allSatisfy { $0 == 0 })
        #expect(render(&switched, input(gear: 0, rpm: 0)).allSatisfy { $0 == 0 })
    }

    @Test func sourceNodeRendersAndReleasesThroughTheMixer() throws {
        let engine = AVAudioEngine()
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1_024)
        let controls = EngineControls()
        controls.connect(to: engine)
        try engine.start()
        defer { engine.stop() }
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1_024))
        func block() throws -> [Float] {
            let status = try engine.renderOffline(1_024, to: buffer)
            try #require(status == .success)
            let data = try #require(buffer.floatChannelData)
            return Array(UnsafeBufferPointer(start: data[0], count: Int(buffer.frameLength)))
        }
        #expect(try power(block()) == 0)
        controls.publish(input())
        #expect(try power(block()) > 0.001)
        for _ in 0..<25 { _ = try block() }
        #expect(try power(block()) == 0)
        controls.publish(input())
        #expect(try power(block()) > 0.001)
        controls.publish(.silent)
        _ = try block()
        #expect(try power(block()) == 0)
    }

    @Test func recordedRPMIsSmoothWithinAGearAndStepsAtShifts() {
        let samples = [(0.0, 3, 9_000), (0.4, 3, 11_000), (0.8, 4, 9_500), (1.2, 4, 0)].map {
            PositionSample(time: $0.0, latitude: 0, longitude: 0, heading: 0,
                           speedKPH: 150, gear: $0.1, rpm: $0.2)
        }
        let recording = DriverRecording(driver: Grid2026.drivers[0], samples: samples)
        #expect(recording.position(at: 0.2).rpm == 10_000)
        #expect(recording.position(at: 0.79).rpm == 11_000)
        #expect(recording.position(at: 0.8).rpm == 9_500)
        #expect(recording.position(at: 1).rpm == 9_500)
        #expect(recording.position(at: 1.2).rpm == 0)
    }

    @Test func demoHasBrakingAndShiftsAndRepeatsOnSchedule() throws {
        let circuit = DemoCircuit.monza
        let replay = try circuit.load()
        let leader = try #require(replay.recordings.first)
        let lap = leader.samples.prefix { $0.time < circuit.lapTime }
        #expect(Set(lap.compactMap(\.gear)) == Set(1...8))
        #expect(lap.contains { ($0.brake ?? 0) > 0.5 })
        #expect(lap.contains { ($0.throttle ?? 0) > 0.9 })
        let first = leader.position(at: 0)
        let next = leader.position(at: circuit.lapTime)
        #expect(abs(first.point.latitude - next.point.latitude) < 1e-7)
        #expect(abs(first.point.longitude - next.point.longitude) < 1e-7)
        #expect(first.rpm == next.rpm)
    }
}
