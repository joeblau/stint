import Foundation

/// One atomic control word per display frame. RPM zero means silence. A new
/// source number (seek, driver or replay change) starts with no shift transient.
struct EngineInput: Equatable {
    let bits: UInt64
    static let silent = EngineInput(bits: 0)

    init(bits: UInt64) { self.bits = bits }

    init(telemetry: Telemetry, unit: PowerUnit, source: UInt8) {
        func byte(_ value: Double) -> UInt64 { UInt64((min(1, max(0, value)) * 255).rounded()) }
        var word = UInt64(clamping: telemetry.rpm ?? 0) & 0xffff
        word |= UInt64(min(8, max(0, telemetry.gear ?? 0))) << 16
        word |= UInt64(unit.rawValue) << 24
        word |= byte(telemetry.throttle) << 32
        word |= byte(telemetry.brake) << 40
        word |= byte((telemetry.speedKPH ?? 0) / 400) << 48
        word |= UInt64(source) << 56
        bits = word
    }

    var rpm: Float { Float(bits & 0xffff) }
    var gear: Int { Int((bits >> 16) & 0xff) }
    var unitIndex: Int { Int((bits >> 24) & 0xff) }
    var throttle: Float { Float((bits >> 32) & 0xff) / 255 }
    var brake: Float { Float((bits >> 40) & 0xff) / 255 }
    var roadSpeed: Float { Float((bits >> 48) & 0xff) / 255 }
    var source: UInt64 { bits >> 56 }
}

/// One mono voice, owned by the audio render thread. All tables are built before
/// starting the graph. There are no allocations, locks or telemetry queries here.
struct EngineSynthesizer {
    static let sampleRate = 48_000
    private static let cycleStep = 1 / Float(120 * sampleRate)
    private let waves = PowerUnit.allCases.map { Waveform(unit: $0) }
    private var input = EngineInput.silent
    private var gain: Float = 0
    private var rpm: Float = 0
    private var load: Float = 0
    private var spool: Float = 0
    private var cycle: Float = 0
    private var meshPhase: Float = 0
    private var turboPhase: Float = 0
    private var impactPhase: Float = 0
    private var cut: Float = 0
    private var blip: Float = 0
    private var impact: Float = 0
    private var seed: UInt32 = 0x58ac42
    private var rumble: Float = 0
    private var rasp: Float = 0

    mutating func render(_ buffer: UnsafeMutableBufferPointer<Float>, input target: EngineInput) {
        let changing = target.source != input.source || target.unitIndex != input.unitIndex
        var start = 0
        if changing || target.rpm == 0 {
            // Ramp down before replacing a voice, including when a seek spans several gears.
            while start < buffer.count && gain > 0 {
                gain = max(0, gain - 1 / 384)
                buffer[start] = sample() * gain
                start += 1
            }
            guard gain == 0 else { return }
            input = .silent
            if target.rpm == 0 {
                for i in start..<buffer.count { buffer[i] = 0 }
                return
            }
        }

        if input.rpm == 0 {
            rpm = target.rpm
            load = target.throttle
            spool = load
            cut = 0
            blip = 0
            impact = 0
        } else if input.gear > 0 && target.gear > 0 && input.gear != target.gear {
            let up = target.gear > input.gear
            cut = up ? 1 : 0
            blip = up ? 0 : 1
            impact = up ? 0.8 : 1
            impactPhase = 0
        }
        input = target
        for i in start..<buffer.count {
            gain = min(1, gain + 1 / 576)
            buffer[i] = sample() * gain
        }
    }

    private mutating func sample() -> Float {
        // A short torque cut on an upshift, a rev-matching flare under braking,
        // and a decaying mechanical impact in either direction.
        cut *= 0.99905
        blip *= 0.99951
        impact *= 0.99865
        let targetRPM = input.rpm * (1 - cut * 0.045 + blip * 0.115)
        rpm += (targetRPM - rpm) * (0.00062 + 0.0024 * (cut + blip))
        load += (input.throttle - load) * 0.001
        spool += (load - spool) * 0.00013

        seed = seed &* 1_664_525 &+ 1_013_904_223
        let noise = Float(Int32(bitPattern: seed)) / 2_147_483_648
        rumble += 0.018 * (noise - rumble)
        rasp += 0.34 * (noise - rasp)

        // Six firings per two revolutions. Small cycle-speed variations and
        // turbulent exhaust keep a sustained note from sounding like a buzzer.
        let step = rpm * Self.cycleStep * (1 + 0.095 * rumble)
        cycle += step
        if cycle >= 1 { cycle -= 1 }
        let brightness = min(1, max(0, (rpm - 8_400) / 3_200 + (load - 0.5) * 0.25))
        let wave = waves[input.unitIndex]
        let combustion = wave.value(at: cycle, brightness: brightness)
        let effort = (0.51 + 0.49 * load - 0.12 * input.brake + 0.33 * blip) * (1 - 0.9 * cut)
        let exhaust = (combustion * (1 + rumble) + (rasp - rumble) * wave.air) * effort

        // The input shaft follows engine speed. The engaged gear changes the
        // mesh tone, while the turbo winds down more slowly after a throttle lift.
        meshPhase += step * (17 + Float(input.gear) * 2.1)
        turboPhase += (1_050 + 2_300 * spool) / Float(Self.sampleRate)
        if meshPhase >= 1 { meshPhase -= 1 }
        if turboPhase >= 1 { turboPhase -= 1 }
        let whine = input.gear == 0 ? 0 : sin(2 * .pi * meshPhase) * (0.044 + input.roadSpeed * 0.065)
        let turbo = sin(2 * .pi * turboPhase) * spool * 0.043
        let road = input.roadSpeed * (rumble * wave.roadNoise + rasp * 0.24)
        impactPhase += (85 + 155 * impact) / Float(Self.sampleRate)
        if impactPhase >= 1 { impactPhase -= 1 }
        let shift = impact * (sin(2 * .pi * impactPhase) * 1.45 + rasp * 1.4 + noise * impact * 0.7)
        return 0.8 * tanh(0.16 * (exhaust + whine + turbo + road + shift))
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
