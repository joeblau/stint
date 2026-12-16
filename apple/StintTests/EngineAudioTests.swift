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

    @Test func bundledRecordingsSurviveLoopWrapsAndReleaseBothChannels() throws {
        let bank = try #require(EngineSamples.bundled)
        for frames in [bank.montreal, bank.monza] {
            #expect(frames.count > EngineSynthesizer.sampleRate)
            #expect(frames.first == frames.last)
            #expect((frames.count-1).isMultiple(of: 480))
        }
        let pursuit = try #require(bank.pursuit)
        let grandstand = try #require(bank.grandstand)
        for frames in [pursuit, grandstand] {
            #expect(frames.first == frames.last)
            #expect(frames.count > 9600)
            #expect(frames.allSatisfy { abs($0.x) < 1 && abs($0.y) < 1 })
        }
        var voice = EngineSynthesizer(samples: bank)
        var fallback = EngineSynthesizer(samples: nil)
        let gas = input(.mercedes, rpm: 12_000)
        let count = 3 * EngineSynthesizer.sampleRate
        var left = [Float](repeating: .nan, count: count)
        var right = left
        func block(_ controls: EngineInput) {
            left.withUnsafeMutableBufferPointer { l in
                right.withUnsafeMutableBufferPointer { r in
                    voice.render(l, right: r, input: controls)
                }
            }
        }
        block(gas)
        let synthesized = render(&fallback, gas, count: count)
        #expect(power(synthesized) > 0.001)
        #expect(power(zip(left, synthesized).map(-)) > 0.005)
        #expect(power(zip(left, right).map(-)) > 0.0001)
        #expect((left+right).allSatisfy { $0.isFinite && abs($0) < 1 })
        block(.silent)
        #expect(left.dropFirst(384).allSatisfy { $0 == 0 })
        #expect(right.dropFirst(384).allSatisfy { $0 == 0 })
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

    @Test func lowOrderFollowsLoadAndRevChanges() {
        for rpm in [8_400, 10_800, 12_000] {
            func amplitude(_ gas: Double) -> Double {
                var synth = EngineSynthesizer()
                let signal = render(&synth,input(rpm: rpm, throttle: gas),count: 24_000)
                var sum = SIMD2<Double>.zero
                let step = 2 * Double.pi * Double(rpm) / (120*48_000)
                for i in 4_800..<signal.count {
                    let phase = Double(i) * step
                    sum += SIMD2(cos(phase),sin(phase))*Double(signal[i])
                }
                return hypot(sum.x,sum.y)*2/19_200
            }
            let open = amplitude(1)
            #expect(open > 0.04)
            #expect(open > amplitude(0)*1.8)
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

    /// Regression test against looping trackside pass-by "wassshhh" surges and Float32 cursor drift.
    @Test func bundledAudioLoopsAreStationaryWithoutPassByWhoosh() throws {
        let bank = try #require(EngineSamples.bundled)
        let pursuit = try #require(bank.pursuit)
        let grandstand = try #require(bank.grandstand)
        // Pursuit must be >1s and cycle-aligned so nearby cars never chug on a short sub-second loop.
        #expect(pursuit.count > EngineSynthesizer.sampleRate)
        #expect((pursuit.count - 1).isMultiple(of: 480))

        func sliceRatios(_ frames: [SIMD2<Float>]) -> (rmsRatio: Float, highFreqRatio: Float) {
            let n = frames.count - 1
            let slices = 10
            let len = n / slices
            var lp: Float = 0
            // 1-pole ~2.5 kHz high-pass to isolate broadband whoosh / upper brightness envelope.
            let alpha: Float = 0.28
            var minRms: Float = .greatestFiniteMagnitude, maxRms: Float = 0
            var minHf: Float = .greatestFiniteMagnitude, maxHf: Float = 0
            for s in 0..<slices {
                var sumSq: Float = 0
                var hfSq: Float = 0
                for i in (s * len)..<((s + 1) * len) {
                    let m = (frames[i].x + frames[i].y) * 0.5
                    lp += alpha * (m - lp)
                    let hp = m - lp
                    sumSq += m * m
                    hfSq += hp * hp
                }
                let rms = sqrt(sumSq / Float(len))
                let hf = sqrt(hfSq / Float(len))
                minRms = min(minRms, rms); maxRms = max(maxRms, rms)
                minHf = min(minHf, hf); maxHf = max(maxHf, hf)
            }
            return (maxRms / max(minRms, 1e-7), maxHf / max(minHf, 1e-7))
        }

        for frames in [bank.montreal, bank.monza, pursuit, grandstand] {
            let ratios = sliceRatios(frames)
            #expect(ratios.rmsRatio < 1.35)
            #expect(ratios.highFreqRatio < 1.85)
        }

        // Steady 4.5s cruise across >2 full wraps of both Montreal & Monza must have zero loop whoosh
        // or slow 6th-order phase beating across all 5 power units (especially Honda).
        for unit in PowerUnit.allCases {
            var synth = EngineSynthesizer(samples: bank)
            let total = Int(4.5 * Double(EngineSynthesizer.sampleRate))
            let rendered = render(&synth, input(unit, gear: 7, rpm: 11_400, throttle: 1), count: total)
            let steady = Array(rendered.dropFirst(16_000)) // skip ramp-in
            let win = 9_600 // 200 ms slices
            var lp: Float = 0
            var minRms: Float = .greatestFiniteMagnitude, maxRms: Float = 0
            var minHf: Float = .greatestFiniteMagnitude, maxHf: Float = 0
            var pos = 0
            while pos + win <= steady.count {
                var sumSq: Float = 0, hfSq: Float = 0
                for i in pos..<(pos + win) {
                    let x = steady[i]
                    lp += 0.28 * (x - lp)
                    let hp = x - lp
                    sumSq += x * x
                    hfSq += hp * hp
                }
                let rms = sqrt(sumSq / Float(win))
                let hf = sqrt(hfSq / Float(win))
                minRms = min(minRms, rms); maxRms = max(maxRms, rms)
                minHf = min(minHf, hf); maxHf = max(maxHf, hf)
                pos += win
            }
            // < 2.8 dB total swing and < 3.0 dB high-frequency swing across all loop wraps.
            #expect(maxRms / max(minRms, 1e-7) < 1.38)
            #expect(maxHf / max(minHf, 1e-7) < 1.42)
        }
    }

    @Test func powerUnitsHaveDistinctSignaturesAnd2026HybridDynamics() {
        func highFreqFraction(_ samples: [Float]) -> Float {
            var lp: Float = 0
            var tot: Float = 0, hi: Float = 0
            for x in samples.dropFirst(4_800) {
                lp += 0.18 * (x - lp)
                let hp = x - lp
                tot += x * x
                hi += hp * hp
            }
            return hi / max(tot, 1e-9)
        }
        var ferrari = EngineSynthesizer()
        var audi = EngineSynthesizer()
        let ferrariOut = render(&ferrari, input(.ferrari, gear: 6, rpm: 11_600, throttle: 1), count: 24_000)
        let audiOut = render(&audi, input(.audi, gear: 6, rpm: 11_600, throttle: 1), count: 24_000)
        // Ferrari's high-revving collector & upper orders must sound brighter than Audi's deep growl.
        #expect(highFreqFraction(ferrariOut) > highFreqFraction(audiOut) * 1.12)

        // Pit lane speed limiter modulates cylinder firing cleanly compared to steady cruise.
        var normalSynth = EngineSynthesizer()
        var pitSynth = EngineSynthesizer()
        let pitTel = Telemetry(speedKPH: 80, gear: 2, rpm: 6_800, throttle: 0.35, brake: 0, drs: false)
        let normalOut = render(&normalSynth, EngineInput(telemetry: pitTel, unit: .mercedes, source: 1, inPit: false), count: 24_000)
        let pitOut = render(&pitSynth, EngineInput(telemetry: pitTel, unit: .mercedes, source: 1, inPit: true), count: 24_000)
        #expect(normalOut != pitOut)
        #expect(pitOut.allSatisfy { $0.isFinite && abs($0) < 1 })

        // High-speed braking MGU-K regen + overrun produces distinct output vs stationary low-RPM idle.
        var brakeFast = EngineSynthesizer()
        var brakeSlow = EngineSynthesizer()
        let fastTel = Telemetry(speedKPH: 310, gear: 7, rpm: 10_600, throttle: 0, brake: 1, drs: false)
        let slowTel = Telemetry(speedKPH: 20, gear: 1, rpm: 5_000, throttle: 0, brake: 1, drs: false)
        let fastOut = render(&brakeFast, EngineInput(telemetry: fastTel, unit: .redBullFord, source: 1), count: 16_000)
        let slowOut = render(&brakeSlow, EngineInput(telemetry: slowTel, unit: .redBullFord, source: 1), count: 16_000)
        #expect(highFreqFraction(fastOut) > highFreqFraction(slowOut))
    }

    @Test func multiCarSpatialSceneTracksSixRivalsAndAllCameraPerspectives() throws {
        let road = try MiamiRoad(circuit: .monza)
        // Place 9 cars near each other on the main straight: selected + 8 rivals at varying distances.
        let positions = Grid2026.drivers.prefix(9).enumerated().map { i, driver -> CarPosition in
            let station = (120 + i * 7) % road.stations.count
            let p = road.stations[station].center
            let fix = road.shift(road.origin, by: p)
            return CarPosition(driver: driver, point: fix, heading: 0,
                               speedKPH: 280 - Double(i) * 8, throttle: 0.9, brake: 0, rpm: 11_200)
        }
        let units = Dictionary(uniqueKeysWithValues: Grid2026.drivers.map { ($0.id, PowerUnit.supplier(for: $0) ?? .mercedes) })

        // Chase view picks the top 6 loudest rivals sorted by descending gain with unique driver hashes.
        let chaseFrame = try #require(MiamiFrame(road: road, positions: positions,
                                                 selectedID: positions[4].id, camera: .chase, daylight: true))
        let chaseScene = RaceAmbience.scene(for: chaseFrame, rain: 0, unitsByDriver: units)
        #expect(chaseScene.isActive)
        #expect(chaseScene.perspective == .chase)
        #expect(chaseScene.rivals.count == RivalVoiceBank.capacity)
        var seenHashes = Set<UInt32>()
        for i in 0..<chaseScene.rivals.count {
            let v = chaseScene.rivals[i]
            #expect(v.driverHash != 0)
            #expect(seenHashes.insert(v.driverHash).inserted)
            #expect((0...1).contains(v.pan))
            #expect((60...1800).contains(v.dopplerPitch))
            #expect((0.1...1.0).contains(v.airBrightness))
            if i > 0 {
                #expect(chaseScene.rivals[i - 1].gain >= v.gain)
            }
        }

        // Trackside camera enables universal causal propagation Doppler on non-Spa circuits (Monza!).
        let tracksideFrame = try #require(MiamiFrame(road: road, positions: positions,
                                                     selectedID: positions[4].id, camera: .trackside, daylight: true))
        let tracksideScene = RaceAmbience.scene(for: tracksideFrame, rain: 0, unitsByDriver: units)
        #expect(tracksideScene.perspective == .trackside)
        #expect(tracksideScene.filmMicBits != 0)

        // Render every camera perspective + 2D map scene cleanly through RaceAmbience.
        let mapFollow = RaceAmbience.mapScene(selected: positions[4], allPositions: positions,
                                              followsDriver: true, cameraHeadingDegrees: 0, rain: 0.2)
        let mapOverview = RaceAmbience.mapScene(selected: positions[4], allPositions: positions,
                                                followsDriver: false, cameraHeadingDegrees: 45, rain: 0)
        #expect(mapFollow.rivals.count == RivalVoiceBank.capacity)
        #expect(mapOverview.rivals.count == RivalVoiceBank.capacity)

        let cameras: [MiamiCamera] = [.chase, .onboard, .rearQuarter, .trackside, .aerial]
        for cam in cameras {
            let frame = try #require(MiamiFrame(road: road, positions: positions,
                                                selectedID: positions[4].id, camera: cam, daylight: true))
            let scene = RaceAmbience.scene(for: frame, rain: 0.15, unitsByDriver: units)
            var ambience = RaceAmbience()
            var left = [Float](repeating: 0.15, count: 4_800)
            var right = [Float](repeating: 0.15, count: 4_800)
            left.withUnsafeMutableBufferPointer { l in
                right.withUnsafeMutableBufferPointer { r in
                    ambience.mix(scene, left: l, right: r)
                }
            }
            #expect((left + right).allSatisfy { $0.isFinite && abs($0) < 0.956 })
            #expect(left != right)
            ambience.reset()
            var zeroL = [Float](repeating: 0, count: 512)
            var zeroR = [Float](repeating: 0, count: 512)
            zeroL.withUnsafeMutableBufferPointer { l in
                zeroR.withUnsafeMutableBufferPointer { r in
                    ambience.mix(.silent, left: l, right: r)
                }
            }
            #expect((zeroL + zeroR).allSatisfy { $0 == 0 })
        }

        // Kerb side stereo panning: left kerb produces stronger left channel, right kerb stronger right.
        func kerbBalance(_ side: Float) -> (Float, Float) {
            var ambience = RaceAmbience()
            var scene = RaceAudioScene()
            scene.isActive = true
            scene.perspective = .onboard
            scene.speed = 0.75
            scene.kerb = 1
            scene.kerbSide = side
            var l = [Float](repeating: 0, count: 4_800)
            var r = [Float](repeating: 0, count: 4_800)
            l.withUnsafeMutableBufferPointer { lb in
                r.withUnsafeMutableBufferPointer { rb in
                    ambience.mix(scene, left: lb, right: rb)
                }
            }
            return (power(l), power(r))
        }
        let leftKerb = kerbBalance(-1)
        let rightKerb = kerbBalance(1)
        #expect(leftKerb.0 > leftKerb.1 * 1.4)
        #expect(rightKerb.1 > rightKerb.0 * 1.4)
    }

    @Test func spatialSceneBoxAndEngineControlsRenderMultiCarOffline() throws {
        let box = SpatialSceneBox()
        #expect(!box.consume().isActive)
        var s1 = RaceAudioScene(); s1.isActive = true; s1.speed = 0.5
        var s2 = RaceAudioScene(); s2.isActive = true; s2.speed = 0.9; s2.perspective = .trackside
        box.publish(s1)
        box.publish(s2)
        // Always delivers the latest published scene without stale overwrites.
        #expect(box.consume() == s2)
        #expect(box.consume() == s2)

        let engine = AVAudioEngine()
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1_024)
        let controls = EngineControls()
        controls.connect(to: engine)
        try engine.start()
        defer { engine.stop() }
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1_024))

        var packScene = RaceAudioScene()
        packScene.isActive = true
        packScene.perspective = .chase
        packScene.speed = 0.85
        packScene.rivals.insertSorted(RivalAudioVoice(driverHash: 101, gain: 0.8, pan: 0.15, dopplerPitch: 640, airBrightness: 0.9, load: 0.9, passByEnergy: 0, unitIndex: 1))
        packScene.rivals.insertSorted(RivalAudioVoice(driverHash: 202, gain: 0.6, pan: 0.85, dopplerPitch: 520, airBrightness: 0.7, load: 0.8, passByEnergy: 0, unitIndex: 4))
        controls.publish(input(.ferrari, gear: 6, rpm: 11_500))
        controls.publishScene(packScene)

        let status = try engine.renderOffline(1_024, to: buffer)
        try #require(status == .success)
        let data = try #require(buffer.floatChannelData)
        let left = Array(UnsafeBufferPointer(start: data[0], count: Int(buffer.frameLength)))
        let right = Array(UnsafeBufferPointer(start: data[1], count: Int(buffer.frameLength)))
        #expect(power(left) > 0.001)
        #expect(power(right) > 0.001)
        #expect(left != right)
        #expect((left + right).allSatisfy { $0.isFinite && abs($0) < 1 })
    }
}
