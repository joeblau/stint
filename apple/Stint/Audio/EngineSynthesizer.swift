import Foundation

/// One atomic control word per display frame. RPM zero means silence. A new
/// source number (seek, driver or replay change) starts with no shift transient.
struct EngineInput: Equatable {
    let bits: UInt64
    static let silent = EngineInput(bits: 0)

    init(bits: UInt64) { self.bits = bits }

    init(telemetry: Telemetry, unit: PowerUnit, source: UInt8, inPit: Bool = false) {
        func byte(_ value: Double) -> UInt64 { UInt64((min(1, max(0, value)) * 255).rounded()) }
        var word = UInt64(clamping: telemetry.rpm ?? 0) & 0xffff
        word |= UInt64(min(8, max(0, telemetry.gear ?? 0))) << 16
        if inPit { word |= 1 << 20 }
        if telemetry.drs { word |= 1 << 21 }
        word |= UInt64(unit.rawValue) << 24
        word |= byte(telemetry.throttle) << 32
        word |= byte(telemetry.brake) << 40
        word |= byte((telemetry.speedKPH ?? 0) / 400) << 48
        word |= UInt64(source) << 56
        bits = word
    }

    var rpm: Float { Float(bits & 0xffff) }
    var gear: Int { Int((bits >> 16) & 0x0f) }
    var inPit: Bool { ((bits >> 20) & 1) != 0 }
    var drs: Bool { ((bits >> 21) & 1) != 0 }
    var unitIndex: Int { Int((bits >> 24) & 0xff) }
    var throttle: Float { Float((bits >> 32) & 0xff) / 255 }
    var brake: Float { Float((bits >> 40) & 0xff) / 255 }
    var roadSpeed: Float { Float((bits >> 48) & 0xff) / 255 }
    var source: UInt64 { bits >> 56 }
}

/// Lightweight Chamberlin state-variable filter with zero heap allocation.
/// Unconditionally stable for frequencies below 12 kHz at 48 kHz and Q >= 0.6.
struct ResonantFilter {
    private var low: Float = 0
    private var band: Float = 0

    mutating func reset() {
        low = 0
        band = 0
    }

    mutating func process(_ input: Float, freqHz: Float, q: Float, sampleRate: Float = 48_000) -> (low: Float, band: Float, high: Float) {
        let clamped = min(sampleRate * 0.21, max(35, freqHz))
        let f = 2 * sin(.pi * clamped / sampleRate)
        let damp = 1 / max(0.6, q)
        low += f * band
        let high = input - low - damp * band
        band += f * high
        return (low, band, high)
    }
}

/// One stereo 2026 F1 Power Unit voice, owned by the audio render thread. All tables
/// are built before starting the graph. There are no allocations, locks or telemetry queries here.
struct EngineSynthesizer {
    static let sampleRate = 48_000
    private static let cycleStep = 1 / Float(120 * sampleRate)
    private let waves = PowerUnit.allCases.map { Waveform(unit: $0) }
    private let samples: EngineSamples?
    private var crankCycles: Double = 0
    private var input = EngineInput.silent
    private var gain: Float = 0
    private var rpm: Float = 0
    private var load: Float = 0
    private var brakeSmoothed: Float = 0
    private var spool: Float = 0
    private var cycle: Float = 0
    private var chest: Float = 0
    private var intake: Float = 0
    private var seatPhase: Float = 0
    private var meshPhase: Float = 0
    private var turboPhase: Float = 0
    private var mgukPhase: Float = 0
    private var impactPhase: Float = 0
    private var flutterPhase: Float = 0
    private var pitPhase: Float = 0
    private var popEnv: Float = 0
    private var popFreq: Float = 360
    private var flutterEnv: Float = 0
    private var cut: Float = 0
    private var blip: Float = 0
    private var impact: Float = 0
    private var seed: UInt32 = 0x58ac42
    private var rumble: Float = 0
    private var rasp: Float = 0
    private var chassis: Float = 0
    private var collectorFilter = ResonantFilter()
    private var airboxFilter = ResonantFilter()
    private var turbulenceFilter = ResonantFilter()
    private var flutterFilter = ResonantFilter()
    private var popFilter = ResonantFilter()

    init(samples: EngineSamples? = EngineSamples.bundled) {
        self.samples = samples
    }

    mutating func render(_ buffer: UnsafeMutableBufferPointer<Float>,
                         right: UnsafeMutableBufferPointer<Float>? = nil, input target: EngineInput) {
        let changing = target.source != input.source || target.unitIndex != input.unitIndex
        var start = 0
        if changing || target.rpm == 0 {
            // Ramp down before replacing a voice, including when a seek spans several gears.
            while start < buffer.count && gain > 0 {
                gain = max(0, gain - 1 / 384)
                let stereo = sample() * gain
                buffer[start] = stereo.x
                right?[start] = stereo.y
                start += 1
            }
            guard gain == 0 else { return }
            input = .silent
            if target.rpm == 0 {
                for i in start..<buffer.count {
                    buffer[i] = 0
                    right?[i] = 0
                }
                return
            }
        }

        if input.rpm == 0 {
            cycle = 0
            crankCycles = 0
            chest = 0
            intake = 0
            seatPhase = 0
            popEnv = 0
            flutterEnv = 0
            rpm = target.rpm
            load = target.throttle
            brakeSmoothed = target.brake
            spool = load * min(1, max(0, (target.rpm - 5_500) / 5_500))
            cut = 0
            blip = 0
            impact = 0
            chassis = 0
            collectorFilter.reset()
            airboxFilter.reset()
            turbulenceFilter.reset()
            flutterFilter.reset()
            popFilter.reset()
        } else if input.gear > 0 && target.gear > 0 && input.gear != target.gear {
            let up = target.gear > input.gear
            cut = up ? 1 : 0
            blip = up ? 0 : 1
            impact = up ? 0.85 : 1.0
            impactPhase = 0
            seatPhase = 0
            if !up {
                // Downshift triggers an immediate overrun exhaust crackle burst.
                popEnv = min(1, popEnv + 0.55)
                popFreq = 320 + Float(target.gear) * 32
            }
        }
        input = target
        for i in start..<buffer.count {
            gain = min(1, gain + 1 / 576)
            let stereo = sample() * gain
            buffer[i] = stereo.x
            right?[i] = stereo.y
        }
    }

    private mutating func sample() -> SIMD2<Float> {
        let sr = Float(Self.sampleRate)
        // A short torque cut on an upshift, a rev-matching flare under braking,
        // and a decaying mechanical impact in either direction.
        cut *= 0.99905
        blip *= 0.99951
        impact *= 0.99865
        let targetRPM = input.rpm * (1 - cut * 0.045 + blip * 0.125)
        rpm += (targetRPM - rpm) * (0.00068 + 0.0025 * (cut + blip))
        load += (input.throttle - load) * 0.0012
        brakeSmoothed += (input.brake - brakeSmoothed) * 0.0014

        // 2026 F1 turbocharger (no MGU-H): spools briskly under high RPM load,
        // winds down with rotor inertia on lift and produces wastegate flutter.
        let boostTarget = load * min(1, max(0, (rpm - 5_200) / 5_800))
        spool += (boostTarget - spool) * (boostTarget > spool ? 0.00028 : 0.00010)

        seed = seed &* 1_664_525 &+ 1_013_904_223
        let noise = Float(Int32(bitPattern: seed)) / 2_147_483_648
        rumble += 0.016 * (noise - rumble)
        rasp += 0.28 * (noise - rasp)
        chassis += 0.011 * (noise - chassis)

        let unitIdx = min(PowerUnit.allCases.count - 1, max(0, input.unitIndex))
        let powerUnit = PowerUnit.allCases[unitIdx]
        let hybrid = powerUnit.hybridCharacter
        let exChar = powerUnit.exhaustCharacter
        let wave = waves[unitIdx]

        // Six firings per two revolutions. Keep the crankshaft clock tight so recorded
        // harmonics stay razor-sharp; apply only subtle realistic combustion torsion jitter.
        let baseStep = rpm * Self.cycleStep
        let synthStep = baseStep * (1 + 0.016 * rumble)
        crankCycles += Double(synthStep)
        cycle = Float(crankCycles - floor(crankCycles))

        let rpmNorm = min(1.25, max(0, rpm / 12_000))
        let brightness = min(1, max(0, (rpm - 8_200) / 3_400 + (load - 0.5) * 0.26))
        let rawCombustion = wave.value(at: cycle, brightness: brightness)

        // Asymmetric exhaust pressure shaping (zero-mean squared term avoids DC offset):
        // open throttle thickens the brassy rip; closed throttle turns hollow and metallic.
        let driveScale = 1.05 + 0.72 * load
        let asym = rawCombustion * rawCombustion - 1
        let driven = tanh(rawCombustion * driveScale + 0.12 * load * asym) / (1 + 0.26 * load)

        // Exhaust collector resonance & carbon airbox plenum induction roar (opens strictly with throttle).
        let collectorHz = exChar.collectorHz * (0.82 + 0.36 * rpmNorm)
        let collector = collectorFilter.process(driven, freqHz: collectorHz, q: exChar.collectorQ, sampleRate: sr).band
        let airboxHz = exChar.airboxHz * (0.78 + 0.42 * rpmNorm)
        let airboxDrive = load * sqrt(max(0, load)) + 0.45 * blip
        let plenum = airboxFilter.process(rawCombustion, freqHz: airboxHz, q: 1.65, sampleRate: sr).band * airboxDrive

        // Cylinder-firing-modulated exhaust turbulence (breathes with the 6 firing pulses
        // rather than producing continuous broadband static hiss).
        let firingPulse = 0.40 + 0.60 * abs(sin(6 * Float.pi * cycle))
        let turbHz = 1_150 + 1_650 * brightness
        let turbulence = turbulenceFilter.process(noise, freqHz: turbHz, q: 1.4, sampleRate: sr).band
            * firingPulse * wave.air * (0.14 + 0.16 * load)

        // Pit lane speed limiter stutter (~21 Hz soft cylinder cut while cruising in pit lane).
        let pitCut: Float
        if input.inPit && input.roadSpeed > 0.06 {
            pitPhase += (19 + 4 * input.roadSpeed) / sr
            if pitPhase >= 1 { pitPhase -= 1 }
            pitCut = pitPhase < 0.30 ? 0.55 : 1.0
        } else {
            pitCut = 1.0
        }

        let effort = (0.44 + 0.56 * load - 0.14 * brakeSmoothed + 0.35 * blip) * (1 - 0.88 * cut) * pitCut
        let exhaust = (driven * (0.82 + 0.22 * rumble) + collector * 0.48 + plenum * 0.52 + turbulence) * effort

        // Straight-cut 8-speed seamless gearbox whine: multi-harmonic tooth mesh,
        // audible on drive face under throttle and coast face under engine braking.
        meshPhase += baseStep * (16.5 + Float(input.gear) * 2.15)
        if meshPhase >= 1 { meshPhase -= 1 }
        let meshW = 2 * Float.pi * meshPhase
        let meshTone = sin(meshW) + 0.30 * sin(2 * meshW + 0.35) + 0.10 * sin(3 * meshW + 0.8)
        let meshDrive = 0.52 + 0.48 * max(load, brakeSmoothed * 0.85)
        let whine = input.gear == 0 ? 0 : meshTone * (0.026 + input.roadSpeed * 0.044) * meshDrive

        // High-speed F1 turbocharger whistle (3.1 - 8.2 kHz) + wastegate flutter on boost lift.
        turboPhase += (3_100 + 5_100 * spool) / sr
        if turboPhase >= 1 { turboPhase -= 1 }
        let turbo = (sin(2 * .pi * turboPhase) + 0.24 * sin(4 * .pi * turboPhase))
            * spool * spool * hybrid.turboWhistle * 0.72

        let boostLift = max(0, spool - load - 0.26)
        flutterEnv = max(flutterEnv * 0.99974, min(1, boostLift * 1.9))
        flutterPhase += (17.5 + 4.5 * spool) / sr
        if flutterPhase >= 1 { flutterPhase -= 1 }
        let flutterGate = max(0, sin(2 * .pi * flutterPhase))
        let flutterBand = flutterFilter.process(noise, freqHz: 1_550 + 1_050 * spool, q: 3.4, sampleRate: sr).band
        let flutter = flutterBand * flutterGate * flutterEnv * (1 - min(1, load * 4.5)) * exChar.wastegateFlutter * 0.16

        // 2026 350 kW MGU-K electric whine: distinct dual-mode deploy (throttle) and harvest (braking).
        let mgukHz = 780 + 2_750 * input.roadSpeed + 380 * load + 520 * brakeSmoothed
        mgukPhase += mgukHz / sr
        if mgukPhase >= 1 { mgukPhase -= 1 }
        let mw = 2 * Float.pi * mgukPhase
        let deployWeight = load * min(1, input.roadSpeed * 2.2)
        let regenWeight = brakeSmoothed * min(1, input.roadSpeed * 2.6)
        let mgukLoad = max(deployWeight * 0.85, regenWeight * 1.05)
        let mgukWave = sin(mw) * (0.72 + 0.28 * deployWeight)
            + sin(2 * mw + 0.4) * (0.28 + 0.34 * regenWeight)
            + sin(3 * mw) * (0.08 + 0.14 * regenWeight)
        let mguk = mgukWave * mgukLoad * hybrid.mgukWhine

        // Off-throttle engine-braking overrun exhaust bangs & crackle through a tuned pipe resonator.
        let overrun = max(0, 1 - load * 4.2) * min(1, max(0, (rpm - 6_200) / 4_000)) * (0.50 + 0.50 * brakeSmoothed)
        if overrun > 0.10 && noise > 0.9958 {
            popEnv = min(1, popEnv + 0.65)
            popFreq = 260 + abs(rumble) * 900 + Float(input.gear) * 28
        }
        popEnv *= 0.9962
        let popTone = popFilter.process(noise * popEnv, freqHz: popFreq, q: 2.2, sampleRate: sr).band
        let crackle = (popTone * 1.45 + popEnv * rumble * 0.45) * max(overrun, blip * 0.55) * hybrid.overrunCrackle

        // Clean low-frequency tyre/floor chassis thrum (<160 Hz), avoiding unfiltered hiss.
        let road = input.roadSpeed * chassis * min(3.4, wave.roadNoise * 0.42)

        // Crisp seamless-shift dog-ring mechanical thud + exhaust ignition-cut crack.
        impactPhase += (92 + 175 * impact) / sr
        if impactPhase >= 1 { impactPhase -= 1 }
        let shiftCrack = (rasp - rumble) * impact * impact * 0.85
        let shift = impact * (sin(2 * .pi * impactPhase) * 1.35 + shiftCrack)

        // Reuse the two-revolution crank phase for the low exhaust order.
        // This puts the fundamental at 100 Hz at 12,000 rpm. The first
        // overtone remains audible on smaller speakers after a shift.
        let angle = cycle * (2 * Float.pi)
        let pulse = sin(angle) + 0.32 * sin(2 * angle + 0.44)
        let drive = effort * (0.26 + 0.74 * load)
        chest += (pulse * drive - chest) * 0.032
        intake += (exhaust - intake) * 0.17
        seatPhase += (58 + 46 * impact) / sr
        seatPhase -= floor(seatPhase)
        let thump = sin(2 * .pi * seatPhase) * impact * 0.17
        let chestScale: Float = 0.152 * (1 - exChar.tonalBias * 0.75)
        let foundation = chest * chestScale + thump

        // Subtle stereo separation of onboard/chassis mechanical components.
        let mechLeft = whine * 0.88 + mguk * 1.12 + (turbo + flutter) * 0.92 + crackle * 1.06 + road + shift
        let mechRight = whine * 1.12 + mguk * 0.88 + (turbo + flutter) * 1.08 + crackle * 0.94 + road + shift

        guard let samples else {
            let l = 0.82 * tanh(0.165 * (exhaust + mechLeft) + foundation)
            let r = 0.82 * tanh(0.165 * (exhaust + mechRight) + foundation)
            return SIMD2(l, r)
        }

        // Derive both loop cursors directly from the 64-bit crank cycle accumulator so the
        // harmonic table and recorded sixth order stay phase-locked with zero Float32 drift.
        // Open up the brighter Monza pass under high RPM, high load, and active aero (DRS).
        let sampleClock = crankCycles * (Double(Self.sampleRate) / 100.0)
        let montrealPos = Float(sampleClock.truncatingRemainder(dividingBy: Double(samples.montreal.count - 1)))
        let monzaPos = Float(sampleClock.truncatingRemainder(dividingBy: Double(samples.monza.count - 1)))
        let low = EngineSamples.sample(samples.montreal, at: montrealPos)
        let high = EngineSamples.sample(samples.monza, at: monzaPos)
        let blend = min(1, max(0, 0.10 + brightness * 0.40 + load * 0.36 + exChar.tonalBias + (input.drs ? 0.06 : 0)))
        let recorded = low + (high - low) * blend
        let presence = (exhaust - intake) * (0.024 + 0.020 * load + max(0, exChar.tonalBias) * 0.08)
        let directL = foundation + presence + 0.165 * (0.50 * exhaust + mechLeft)
        let directR = foundation + presence + 0.165 * (0.50 * exhaust + mechRight)
        let sampleGain = (1.32 + 0.16 * load) * effort
        let voice = recorded * sampleGain + SIMD2(directL, directR)
        return SIMD2(tanh(voice.x), tanh(voice.y)) * 0.82
    }

    private struct Waveform {
        private static let size = 512
        private let table: [SIMD2<Float>]
        let air: Float
        let roadNoise: Float

        init(unit: PowerUnit) {
            let (low, high) = unit.harmonics
            let texture = unit.texture
            air = texture.air
            roadNoise = texture.rumble
            var values = Array(repeating: SIMD2<Float>.zero, count: Self.size)
            for i in 0..<48 {
                let order = Double(i + 1)
                let phase = order * order * 0.71
                let amplitude: SIMD2<Float>
                if i < low.count {
                    amplitude = SIMD2(Float(low[i]), Float(high[i]))
                } else {
                    // Roll off the upper orders, emphasizing multiples of the firing rate.
                    let level = texture.treble * Float(49 - order) / 16
                    amplitude = SIMD2(0.75, 1) * level * ((i + 1).isMultiple(of: 6) ? 1.6 : 1)
                }
                for j in values.indices {
                    let angle = 2 * Double.pi * order * Double(j) / Double(Self.size)
                    values[j] += amplitude * Float(sin(angle + phase))
                }
            }
            let power = values.reduce(.zero) { $0 + $1 * $1 } / Float(Self.size)
            let rms = SIMD2(sqrt(power.x), sqrt(power.y))
            for j in values.indices { values[j] /= rms }
            values.append(values[0])
            table = values
        }

        func value(at phase: Float, brightness: Float) -> Float {
            let position = phase * Float(Self.size)
            let index = Int(position)
            let pair = table[index] + (table[index + 1] - table[index]) * (position - Float(index))
            return pair.x + (pair.y - pair.x) * brightness
        }
    }
}
