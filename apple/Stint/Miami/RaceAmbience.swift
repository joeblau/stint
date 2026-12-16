import Foundation
import simd

/// Listening perspective that shapes engine directness, reflections, wind, crowd,
/// and trackside Doppler propagation.
enum AudioPerspective: UInt8, Equatable, Sendable {
    case chase
    case onboard
    case rearQuarter
    case trackside
    case aerial
    case mapFollow
    case mapOverview
}

/// Spatial acoustic snapshot for one nearby rival car. Fixed-size value type so
/// display updates cross to the audio thread with zero heap allocations.
struct RivalAudioVoice: Equatable, Sendable {
    var driverHash: UInt32 = 0
    var gain: Float = 0
    var pan: Float = 0.5
    var dopplerPitch: Float = 600
    var airBrightness: Float = 1
    var load: Float = 0.7
    var passByEnergy: Float = 0
    var unitIndex: UInt8 = 0
}

/// Inline 6-slot rival voice bank (no Array heap allocations on the audio thread
/// and compatible with macOS 15 / iOS 18 deployment targets).
struct RivalVoiceBank: Equatable, Sendable {
    static let capacity = 6
    var count: Int = 0
    private var v0 = RivalAudioVoice()
    private var v1 = RivalAudioVoice()
    private var v2 = RivalAudioVoice()
    private var v3 = RivalAudioVoice()
    private var v4 = RivalAudioVoice()
    private var v5 = RivalAudioVoice()

    subscript(index: Int) -> RivalAudioVoice {
        get {
            switch index {
            case 0: v0
            case 1: v1
            case 2: v2
            case 3: v3
            case 4: v4
            default: v5
            }
        }
        set {
            switch index {
            case 0: v0 = newValue
            case 1: v1 = newValue
            case 2: v2 = newValue
            case 3: v3 = newValue
            case 4: v4 = newValue
            default: v5 = newValue
            }
        }
    }

    mutating func insertSorted(_ voice: RivalAudioVoice) {
        guard voice.gain > 0.001, voice.driverHash != 0 else { return }
        // Keep up to `capacity` loudest rivals ordered by descending gain.
        var insertAt = count
        for i in 0..<count {
            if voice.gain > self[i].gain {
                insertAt = i
                break
            }
        }
        guard insertAt < Self.capacity else { return }
        let newCount = min(Self.capacity, count + 1)
        if newCount > insertAt + 1 {
            for j in stride(from: newCount - 1, through: insertAt + 1, by: -1) {
                self[j] = self[j - 1]
            }
        }
        self[insertAt] = voice
        count = newCount
    }
}

/// Complete spatial audio state published once per display frame for the audio thread.
struct RaceAudioScene: Equatable, Sendable {
    static let silent = RaceAudioScene()

    var isActive: Bool = false
    var perspective: AudioPerspective = .chase
    var speed: Float = 0
    var brake: Float = 0
    var cornerScrub: Float = 0
    var crowd: Float = 0
    var kerb: Float = 0
    var kerbSide: Float = 0
    var tunnel: Float = 0
    var enclosure: Float = 0
    var scrape: Float = 0
    var rain: Float = 0
    var selectedPassBy: Float = 0
    var selectedPassPan: Float = 0.5
    var filmMicBits: UInt32 = 0
    var rivals = RivalVoiceBank()
}

/// Stereo track, chassis, and multi-car spatial effects. Supports both the compact
/// 64-bit legacy control word and the rich multi-car `RaceAudioScene` snapshot.
/// No queries or allocations happen on the audio thread.
struct RaceAmbience {
    static func driverHash(_ id: String) -> UInt32 {
        var h: UInt32 = 2_166_136_261
        for b in id.utf8 {
            h ^= UInt32(b)
            h &*= 16_777_619
        }
        return h == 0 ? 1 : h
    }

    static func controls(for frame: MiamiFrame) -> UInt64 {
        let car = frame.selected
        func pack(_ x: Float, _ shift: Int) -> UInt64 {
            UInt64(min(255, max(0, x * 255))) << shift
        }
        // Match the current venue bake, including the start/finish seam.
        let crowd = frame.acoustics.crowd
        let tunnel: Float = frame.circuit == .yasmarina && car.inPit ? 0.85 : frame.acoustics.tunnel
        // Include high-G lateral tyre scrub in the brake/tyre channel so fast corners sing authentically.
        let cornerScrub = min(1, abs(car.yawRate) * car.speed / 42.0) * 0.55
        let tyreDemand = min(1, max(car.brake, cornerScrub))
        var bits = pack(car.speed / 96, 0) | pack(tyreDemand, 8) | pack(crowd, 16)
        if car.kerb { bits |= 1 << 24 }
        bits |= UInt64((tunnel * 31).rounded()) << 25
        if frame.circuit.isStreetCircuit { bits |= 1 << 30 }
        if frame.camera == .onboard { bits |= 1 << 31 }
        var distance: Float = 64
        for rival in frame.cars where rival.id != car.id {
            let offset = rival.position - car.position
            let d = simd_length(offset)
            if d < 0.1 || d >= distance { continue }
            distance = d
            let direction = offset / d
            let closing = simd_dot(car.forward * car.speed - rival.forward * rival.speed, direction)
            let rpm = rival.rpm > 2000 ? rival.rpm : min(11800, 4100 + rival.speed * 118)
            let pitch = rpm * 0.05 * 343 / max(210, 343 - closing)
            let pan = 0.5 + 0.48 * simd_dot(direction, car.right)
            bits &= 0xffffffff
            bits |= pack((1 - d / 64) / (1 + d * 0.08), 32) | pack(pan, 40) | UInt64(min(1600, max(60, pitch))) << 48
        }
        // Rival pitch fits in 11 bits. Reserve the top five for skid contact.
        let contact = SkidContact(car)?.scrape ?? 0
        return bits | (UInt64(contact * 31) << 59)
    }

    // A zero word bypasses the mix on other circuits. Pack a propagation
    // delay in samples plus stereo position for the fixed track microphones.
    static func filmControls(for frame: MiamiFrame) -> UInt32 {
        guard frame.shotCode != nil || frame.circuit == .spafrancorchamps else { return 0 }
        let enabled: UInt32 = 1 << 31
        guard frame.camera == .trackside, frame.selected.onCircuit else { return enabled }
        let offset = frame.selected.position - frame.eye
        let distance = max(1, simd_length(offset))
        let across = min(1, max(-1, simd_dot(offset, frame.selected.forward) / distance))
        let duration = distance * Float(EngineSynthesizer.sampleRate) / 343
        return enabled | (UInt32((across + 1) * 127.5) << 16) | UInt32(min(65533, duration))
    }

    /// Build a full multi-car, camera-aware 3D acoustic scene for the venue renderer.
    static func scene(for frame: MiamiFrame, rain: Float = 0,
                      unitsByDriver: [String: PowerUnit] = [:]) -> RaceAudioScene {
        let car = frame.selected
        var s = RaceAudioScene()
        s.isActive = true
        s.rain = min(1, max(0, rain))
        s.speed = min(1, max(0, car.speed / 96))
        s.brake = min(1, max(0, car.brake))
        s.cornerScrub = min(1, max(0, abs(car.yawRate) * car.speed / 40.0))
        s.crowd = min(1, max(0, frame.acoustics.crowd))
        s.kerb = car.kerb ? 1 : 0
        let kerbLateral = simd_dot(car.position - car.center, car.roadRight)
        s.kerbSide = car.kerb ? min(1, max(-1, kerbLateral / max(1, car.width))) : 0
        s.tunnel = frame.circuit == .yasmarina && car.inPit ? 0.85 : min(1, max(0, frame.acoustics.tunnel))
        s.enclosure = frame.circuit.isStreetCircuit ? 1 : 0
        s.scrape = SkidContact(car)?.scrape ?? 0

        switch frame.camera {
        case .chase:       s.perspective = .chase
        case .onboard:     s.perspective = .onboard
        case .rearQuarter: s.perspective = .rearQuarter
        case .trackside:   s.perspective = .trackside
        case .aerial:      s.perspective = .aerial
        }

        // Derive the horizontal screen-right basis for true stereo imaging.
        let viewDelta = frame.target - frame.eye
        let viewHoriz = SIMD3<Float>(viewDelta.x, 0, viewDelta.z)
        let camRight: SIMD3<Float>
        if simd_length_squared(viewHoriz) > 1e-4 {
            camRight = simd_normalize(simd_cross(simd_normalize(viewHoriz), SIMD3(0, 1, 0)))
        } else {
            camRight = car.right
        }

        // Listener frame: stationary camera for Trackside, overhead for Aerial, car-attached otherwise.
        let listenerPos: SIMD3<Float>
        let listenerVel: SIMD3<Float>
        let listenerRight: SIMD3<Float>
        switch frame.camera {
        case .trackside:
            listenerPos = frame.eye
            listenerVel = .zero
            listenerRight = camRight
        case .aerial:
            listenerPos = frame.eye
            listenerVel = car.forward * (car.speed * 0.85)
            listenerRight = camRight
        case .onboard:
            listenerPos = car.position
            listenerVel = car.forward * car.speed
            listenerRight = car.right
        case .chase, .rearQuarter:
            listenerPos = car.position
            listenerVel = car.forward * car.speed
            listenerRight = camRight
        }

        // Enable causal trackside propagation & Doppler on ALL 23 circuits when in Trackside camera,
        // while preserving exact film microphone behavior during Spa / CircuitFilm sequences.
        if frame.shotCode != nil || frame.circuit == .spafrancorchamps {
            s.filmMicBits = filmControls(for: frame)
        } else if frame.camera == .trackside && car.onCircuit {
            let offset = car.position - frame.eye
            let distance = max(2, simd_length(offset))
            let azimuth = min(1, max(-1, simd_dot(offset / distance, camRight)))
            let delaySamples = distance * Float(EngineSynthesizer.sampleRate) / 343
            s.filmMicBits = (1 << 31)
                | (UInt32((azimuth + 1) * 127.5) << 16)
                | UInt32(min(65533, delaySamples))
        }

        // Authentic proximity aerodynamic fly-by rush ONLY when the selected car physically
        // rockets past a stationary trackside lens at close range.
        if frame.camera == .trackside && car.onCircuit {
            let offset = car.position - frame.eye
            let d = simd_length(offset)
            if d < 24 && car.speed > 36 {
                let prox = exp(-(d * d) / (11.5 * 11.5))
                let velFactor = min(1, (car.speed - 34) / 52)
                s.selectedPassBy = prox * velFactor
                let az = d > 0.1 ? simd_dot(offset / d, camRight) : 0
                s.selectedPassPan = min(1, max(0, 0.5 + 0.45 * az))
            }
        }

        // Gather up to 6 closest spatial rival cars with true 3D Doppler, stereo pan,
        // distance air absorption, and supplier character.
        let maxRange: Float = frame.camera == .aerial ? 190 : 150
        for rival in frame.cars where rival.id != car.id {
            let offset = rival.position - listenerPos
            let d = simd_length(offset)
            if d < 0.25 || d >= maxRange { continue }
            let dir = offset / d
            let relVel = listenerVel - rival.forward * rival.speed
            let closing = simd_dot(relVel, dir)
            let rpm = rival.rpm > 2_000 ? rival.rpm : min(12_200, 4_200 + rival.speed * 116)
            let dopplerDenom = max(205, min(520, 343 - closing))
            let pitch = min(1_750, max(70, rpm * 0.05 * 343 / dopplerDenom))
            let pan = min(1, max(0, 0.5 + 0.48 * simd_dot(dir, listenerRight)))
            let distGain = (1 - d / maxRange) / (1 + d * 0.052)
            let airBright = min(1, max(0.16, 1 / (1 + d * 0.024)))
            let relSpeed = simd_length(relVel)
            var passBy: Float = 0
            if d < 20 && relSpeed > 32 {
                passBy = exp(-(d * d) / (10.5 * 10.5)) * min(1, (relSpeed - 30) / 52)
            }
            let unit = unitsByDriver[rival.id] ?? .mercedes
            let voice = RivalAudioVoice(
                driverHash: driverHash(rival.id),
                gain: distGain,
                pan: pan,
                dopplerPitch: pitch,
                airBrightness: airBright,
                load: min(1, max(0, rival.throttle)),
                passByEnergy: passBy,
                unitIndex: unit.rawValue
            )
            s.rivals.insertSorted(voice)
        }
        return s
    }

    /// Build a lightweight spatial multi-car scene for the 2D Map view so wheel-to-wheel
    /// battles and weather remain alive even outside the 3D venue.
    static func mapScene(selected: CarPosition, allPositions: [CarPosition],
                         followsDriver: Bool, cameraHeadingDegrees: Double,
                         rain: Float = 0) -> RaceAudioScene {
        var s = RaceAudioScene()
        s.isActive = true
        s.perspective = followsDriver ? .mapFollow : .mapOverview
        let selSpeed = Float((selected.speedKPH ?? 0) / 3.6)
        s.speed = min(1, max(0, selSpeed / 96))
        s.brake = Float(min(1, max(0, selected.brake ?? 0)))
        s.rain = min(1, max(0, rain))

        let cosLat = cos(selected.point.latitude * .pi / 180)
        let metersPerDegLat = 111_132.0
        let metersPerDegLon = max(1.0, 111_320.0 * cosLat)

        let selHeadRad = Float(selected.heading * .pi / 180)
        let selForward = SIMD2<Float>(sin(selHeadRad), cos(selHeadRad))
        let refHeadRad = Float((followsDriver ? selected.heading : cameraHeadingDegrees) * .pi / 180)
        // Clockwise from north: forward = (sin, cos), right = (cos, -sin).
        let listenerRight = SIMD2<Float>(cos(refHeadRad), -sin(refHeadRad))
        let listenerVel = selForward * selSpeed

        let maxRange: Float = followsDriver ? 125 : 160
        let levelScale: Float = followsDriver ? 0.78 : 0.56
        for rival in allPositions where rival.id != selected.id {
            let dx = Float((rival.point.longitude - selected.point.longitude) * metersPerDegLon)
            let dz = Float((rival.point.latitude - selected.point.latitude) * metersPerDegLat)
            let offset = SIMD2<Float>(dx, dz)
            let d = simd_length(offset)
            if d < 0.25 || d >= maxRange { continue }
            let dir = offset / d
            let rSpeed = Float((rival.speedKPH ?? 0) / 3.6)
            let rHeadRad = Float(rival.heading * .pi / 180)
            let rVel = SIMD2<Float>(sin(rHeadRad), cos(rHeadRad)) * rSpeed
            let relVel = listenerVel - rVel
            let closing = simd_dot(relVel, dir)
            let rpm: Float = if let recorded = rival.rpm, recorded > 2_000 {
                Float(recorded)
            } else {
                min(12_000, 4_200 + rSpeed * 116)
            }
            let dopplerDenom = max(210, min(520, 343 - closing))
            let pitch = min(1_650, max(70, rpm * 0.05 * 343 / dopplerDenom))
            let pan = min(1, max(0, 0.5 + 0.46 * simd_dot(dir, listenerRight)))
            let distGain = ((1 - d / maxRange) / (1 + d * 0.06)) * levelScale
            let airBright = min(1, max(0.18, 1 / (1 + d * 0.025)))
            let unit = PowerUnit.supplier(for: rival.driver) ?? .mercedes
            let voice = RivalAudioVoice(
                driverHash: driverHash(rival.id),
                gain: distGain,
                pan: pan,
                dopplerPitch: pitch,
                airBrightness: airBright,
                load: Float(min(1, max(0, rival.throttle ?? 0.75))),
                passByEnergy: 0,
                unitIndex: unit.rawValue
            )
            s.rivals.insertSorted(voice)
        }
        return s
    }

    // MARK: - Audio Thread DSP State (Zero Allocations)

    private struct RivalSlot {
        var driverHash: UInt32 = 0
        var targetGain: Float = 0
        var targetPan: Float = 0.5
        var targetPitch: Float = 600
        var targetAir: Float = 0.8
        var targetLoad: Float = 0.7
        var targetPassBy: Float = 0
        var unitIndex: UInt8 = 0

        var gain: Float = 0
        var pan: Float = 0.5
        var pitch: Float = 600
        var air: Float = 0.8
        var load: Float = 0.7
        var passBy: Float = 0
        var cursor: Float = 0
        var phase: Float = 0
        var airState: Float = 0
        var passFilter = ResonantFilter()

        mutating func reset() {
            driverHash = 0
            targetGain = 0
            gain = 0
            pan = 0.5
            pitch = 600
            air = 0.8
            load = 0.7
            targetPassBy = 0
            passBy = 0
            cursor = 0
            phase = 0
            airState = 0
            passFilter.reset()
        }
    }

    private struct RivalSlotBank {
        var s0 = RivalSlot()
        var s1 = RivalSlot()
        var s2 = RivalSlot()
        var s3 = RivalSlot()
        var s4 = RivalSlot()
        var s5 = RivalSlot()

        subscript(index: Int) -> RivalSlot {
            get {
                switch index {
                case 0: s0
                case 1: s1
                case 2: s2
                case 3: s3
                case 4: s4
                default: s5
                }
            }
            set {
                switch index {
                case 0: s0 = newValue
                case 1: s1 = newValue
                case 2: s2 = newValue
                case 3: s3 = newValue
                case 4: s4 = newValue
                default: s5 = newValue
                }
            }
        }

        mutating func reset() {
            s0.reset(); s1.reset(); s2.reset(); s3.reset(); s4.reset(); s5.reset()
        }

        mutating func assign(_ bank: RivalVoiceBank, pursuitLength: Int) {
            // Mark all existing slots to fade out unless matched by an incoming rival.
            for i in 0..<RivalVoiceBank.capacity {
                self[i].targetGain = 0
                self[i].targetPassBy = 0
            }
            for k in 0..<bank.count {
                let incoming = bank[k]
                var slotIndex = -1
                for i in 0..<RivalVoiceBank.capacity where self[i].driverHash == incoming.driverHash {
                    slotIndex = i
                    break
                }
                if slotIndex < 0 {
                    // Find an idle slot, or steal the quietest fading slot.
                    var quietest = 0
                    var lowestGain: Float = .greatestFiniteMagnitude
                    for i in 0..<RivalVoiceBank.capacity {
                        if self[i].gain < 0.0005 && self[i].targetGain == 0 {
                            slotIndex = i
                            break
                        }
                        if self[i].targetGain == 0 && self[i].gain < lowestGain {
                            lowestGain = self[i].gain
                            quietest = i
                        }
                    }
                    if slotIndex < 0 { slotIndex = quietest }
                    self[slotIndex].driverHash = incoming.driverHash
                    self[slotIndex].gain = 0
                    self[slotIndex].pan = incoming.pan
                    self[slotIndex].pitch = incoming.dopplerPitch
                    self[slotIndex].air = incoming.airBrightness
                    self[slotIndex].load = incoming.load
                    self[slotIndex].passBy = 0
                    self[slotIndex].airState = 0
                    self[slotIndex].passFilter.reset()
                    // Deterministic per-driver cursor offset avoids comb filtering when cars match RPM.
                    let period = max(1, pursuitLength - 1)
                    self[slotIndex].cursor = Float(Int(incoming.driverHash % UInt32(period)))
                    self[slotIndex].phase = Float(incoming.driverHash & 1023) / 1024
                }
                self[slotIndex].targetGain = incoming.gain
                self[slotIndex].targetPan = incoming.pan
                self[slotIndex].targetPitch = incoming.dopplerPitch
                self[slotIndex].targetAir = incoming.airBrightness
                self[slotIndex].targetLoad = incoming.load
                self[slotIndex].targetPassBy = incoming.passByEnergy
                self[slotIndex].unitIndex = incoming.unitIndex
            }
        }
    }

    private var filmMix = FilmMicrophone()
    private let samples = EngineSamples.bundled
    private var grandstand: Float = 0
    private var tunnel: Float = 0, enclosure: Float = 0, cockpit: Float = 0, aerialBlend: Float = 0
    private var reflections = Reflections()
    private var speed: Float = 0, brake: Float = 0, cornerScrub: Float = 0
    private var crowd: Float = 0, kerb: Float = 0, kerbSide: Float = 0
    private var bump: Float = 0, brakeSquealPhase: Float = 0, brakeOvertonePhase: Float = 0
    private var windFilter = ResonantFilter()
    private var scrubFilter = ResonantFilter()
    private var brakePadFilter = ResonantFilter()
    private var sparkFilter = ResonantFilter()
    private var selectedPassFilter = ResonantFilter()
    private var aerialFilterL: Float = 0, aerialFilterR: Float = 0
    private var fans: Float = 0, seed: UInt32 = 3405
    private var scrape: Float = 0, sparkImpulse: Float = 0
    private var selectedPassBy: Float = 0, selectedPassPan: Float = 0.5
    private var wetRoad: Float = 0
    private var sprayLow = SIMD2<Float>.zero
    private var sprayHi = SIMD2<Float>.zero
    private var spraySeed: UInt32 = 0x253ea89a
    private var rivalSlots = RivalSlotBank()

    mutating func reset() {
        speed = 0
        brake = 0
        cornerScrub = 0
        crowd = 0
        kerb = 0
        kerbSide = 0
        wetRoad = 0
        sprayLow = .zero
        sprayHi = .zero
        scrape = 0
        sparkImpulse = 0
        selectedPassBy = 0
        selectedPassPan = 0.5
        tunnel = 0
        enclosure = 0
        cockpit = 0
        aerialBlend = 0
        aerialFilterL = 0
        aerialFilterR = 0
        fans = 0
        windFilter.reset()
        scrubFilter.reset()
        brakePadFilter.reset()
        sparkFilter.reset()
        selectedPassFilter.reset()
        rivalSlots.reset()
        reflections.reset()
        filmMix.reset()
    }

    /// Legacy 64-bit control word entry point (retained for full compatibility with existing tests).
    mutating func mix(_ bits: UInt64, left: UnsafeMutableBufferPointer<Float>, right: UnsafeMutableBufferPointer<Float>,
                      rain: Float = 0, microphone: UInt32 = 0) {
        func byte(_ n: Int) -> Float { Float((bits >> n) & 255) / 255 }
        var scene = RaceAudioScene()
        scene.isActive = true
        scene.speed = byte(0)
        scene.brake = byte(8)
        scene.cornerScrub = byte(8) * 0.45
        scene.crowd = byte(16)
        scene.kerb = Float((bits >> 24) & 1)
        scene.tunnel = Float((bits >> 25) & 31) / 31
        scene.enclosure = Float((bits >> 30) & 1)
        scene.perspective = ((bits >> 31) & 1) != 0 ? .onboard : .chase
        scene.scrape = Float(bits >> 59) / 31
        scene.rain = rain
        scene.filmMicBits = microphone
        let level = byte(32)
        if level > 0.001 {
            let balance = byte(40)
            let frequency = Float((bits >> 48) & 2047)
            scene.rivals.insertSorted(RivalAudioVoice(
                driverHash: 0x52495631,
                gain: level,
                pan: balance,
                dopplerPitch: max(60, frequency),
                airBrightness: min(1, 0.35 + level * 0.65),
                load: 0.78,
                passByEnergy: 0,
                unitIndex: 0
            ))
        }
        mix(scene, left: left, right: right)
    }

    /// Rich multi-car, camera-aware spatial mix. Zero allocations on the audio thread.
    mutating func mix(_ scene: RaceAudioScene, left: UnsafeMutableBufferPointer<Float>,
                      right: UnsafeMutableBufferPointer<Float>) {
        guard scene.isActive else {
            reset()
            return
        }
        let sr = Float(EngineSynthesizer.sampleRate)
        let step = 1 / sr
        let isMap = scene.perspective == .mapFollow || scene.perspective == .mapOverview
        let targetOnboard: Float = scene.perspective == .onboard ? 1 : 0
        let targetAerial: Float = scene.perspective == .aerial ? 1 : (scene.perspective == .mapOverview ? 0.35 : 0)
        let windExposure: Float = switch scene.perspective {
        case .onboard:     1.0
        case .chase:       0.42
        case .rearQuarter: 0.38
        case .trackside:   0.08
        case .aerial:      0.10
        case .mapFollow, .mapOverview: 0
        }
        let chassisExposure: Float = switch scene.perspective {
        case .onboard:     1.0
        case .chase:       0.85
        case .rearQuarter: 0.92
        case .trackside:   0.32
        case .aerial:      0.22
        case .mapFollow, .mapOverview: 0
        }
        let crowdExposure: Float = switch scene.perspective {
        case .onboard:     0.38
        case .chase:       0.92
        case .rearQuarter: 0.88
        case .trackside:   1.12
        case .aerial:      1.05
        case .mapFollow, .mapOverview: 0
        }

        if scene.filmMicBits != 0 {
            filmMix.setPosition(scene.filmMicBits)
        } else {
            filmMix.reset()
        }
        let pursuitCount = samples?.pursuit?.count ?? 48_000
        rivalSlots.assign(scene.rivals, pursuitLength: pursuitCount)

        for i in left.indices {
            speed += (scene.speed - speed) * 0.002
            brake += (scene.brake - brake) * 0.0022
            cornerScrub += (scene.cornerScrub - cornerScrub) * 0.0024
            crowd += (scene.crowd - crowd) * 0.00020
            kerb += (scene.kerb - kerb) * 0.0045
            kerbSide += (scene.kerbSide - kerbSide) * 0.003
            tunnel += (scene.tunnel - tunnel) * 0.001
            enclosure += (scene.enclosure - enclosure) * 0.00045
            cockpit += (targetOnboard - cockpit) * 0.0006
            aerialBlend += (targetAerial - aerialBlend) * 0.0006
            scrape += (scene.scrape - scrape) * 0.0035
            selectedPassBy += (scene.selectedPassBy - selectedPassBy) * 0.0035
            selectedPassPan += (scene.selectedPassPan - selectedPassPan) * 0.003

            seed = seed &* 1_664_525 &+ 1_013_904_223
            let noise = Float(Int32(bitPattern: seed)) / 2_147_483_648
            fans += 0.21 * (noise - fans)

            // 1. Sculpted aerodynamic wind (smooth low-mid helmet turbulence; ZERO harsh white-noise wash).
            let windBand = windFilter.process(noise, freqHz: 230 + speed * 420, q: 1.15, sampleRate: sr).band
            let air = speed * speed * windBand * 0.052 * windExposure * (1 - 0.72 * tunnel)

            // 2. Carbon-carbon brake squeal & pad bite (distinct from lateral tyre scrub).
            let brakeIntensity = max(0, brake - 0.08) * min(1, speed * 2.2)
            brakeSquealPhase += step * (2_780 + brake * 420 + speed * 310)
            brakeOvertonePhase += step * (4_120 + brake * 610 + speed * 440)
            if brakeSquealPhase >= 1 { brakeSquealPhase -= 1 }
            if brakeOvertonePhase >= 1 { brakeOvertonePhase -= 1 }
            let carbonRing = (sin(2 * .pi * brakeSquealPhase) * 0.65 + sin(2 * .pi * brakeOvertonePhase) * 0.35)
                * (0.70 + 0.30 * fans)
            let padFriction = brakePadFilter.process(noise, freqHz: 1_750 + speed * 650, q: 2.6, sampleRate: sr).band
            let carbonBrake = (carbonRing * 0.014 + padFriction * 0.018) * brakeIntensity * chassisExposure

            // 3. High-G slick tyre lateral rubber scrub/groan (warm rubber shear, NO white static).
            let scrubIntensity = max(0, cornerScrub - 0.12) * min(1, speed * 1.8)
            let rubberGroan = scrubFilter.process(noise, freqHz: 520 + cornerScrub * 540, q: 2.3, sampleRate: sr).band
            let tyreScrub = rubberGroan * 0.036 * scrubIntensity * chassisExposure

            // 4. Stereo-panned multi-harmonic F1 kerb rumble strips (no broadband hiss mixed in).
            bump += step * (24 + speed * 88)
            if bump >= 1 { bump -= 1 }
            let bw = 2 * Float.pi * bump
            let kerbWave = (sin(bw) + 0.42 * sin(2 * bw + 0.3) + 0.18 * sin(3 * bw + 0.6)) * kerb * speed * 0.092 * chassisExposure
            let kerbStereo = SIMD2<Float>(1 - 0.35 * kerbSide, 1 + 0.35 * kerbSide) * kerbWave

            // 5. Metallic titanium skid-block sparks (sparse sharp titanium ticks, NOT looping white-noise hiss).
            let sparkHit: Float = (scrape > 0.05 && noise > 0.986) ? noise : 0
            sparkImpulse = max(sparkImpulse * 0.965, sparkHit)
            let titaniumRing = sparkFilter.process(sparkImpulse * noise, freqHz: 3_950 + speed * 900, q: 4.2, sampleRate: sr).band
            let skid = titaniumRing * scrape * 0.085 * chassisExposure

            // 6. Genuine close-range Trackside fly-by aerodynamic rush (ONLY when passing the lens!).
            var passByStereo = SIMD2<Float>.zero
            if selectedPassBy > 0.002 {
                let flyBand = selectedPassFilter.process(noise, freqHz: 360 + selectedPassBy * 1_150, q: 1.45, sampleRate: sr).band
                let flyAmp = flyBand * selectedPassBy * 0.115
                passByStereo = SIMD2(cos(selectedPassPan * .pi * 0.5), sin(selectedPassPan * .pi * 0.5)) * flyAmp
            }

            // 7. Wet asphalt spray (band-limited stereo water dispersion; zero at speed 0 or inside tunnels).
            wetRoad += (scene.rain - wetRoad) * 0.00024
            spraySeed = spraySeed &* 22_695_477 &+ 1
            let stereoNoise = SIMD2(noise, Float(Int32(bitPattern: spraySeed)) / 2_147_483_648)
            sprayLow += (stereoNoise - sprayLow) * 0.14
            sprayHi += (stereoNoise - sprayHi) * 0.52
            let water = (sprayHi - sprayLow) * (0.058 * wetRoad * speed * (1 - tunnel)) * (isMap ? 0.45 : 1.0)

            // 8. Stationary grandstand crowd atmosphere (swells near packed stands, quiet in open sections).
            var roar = SIMD2<Float>.zero
            if crowdExposure > 0 && crowd > 0.005 {
                let audience: SIMD2<Float>
                if let crowdLoop = samples?.grandstand {
                    audience = EngineSamples.play(crowdLoop, at: &grandstand, rate: 1)
                } else {
                    audience = SIMD2(repeating: fans * 0.35)
                }
                let shapedCrowd = crowd * sqrt(max(0, crowd))
                roar = audience * (shapedCrowd * 0.115 * crowdExposure * (1 - 0.94 * tunnel))
            }

            // 9. Multi-car spatial rival pack (up to 6 simultaneous Doppler-shifted, air-absorbed F1 cars!).
            var pack = SIMD2<Float>.zero
            for slotIdx in 0..<RivalVoiceBank.capacity {
                let targetG = rivalSlots[slotIdx].targetGain
                if rivalSlots[slotIdx].gain < 0.00015 && targetG == 0 { continue }
                let rivalSig = renderRival(slotIndex: slotIdx, step: step, sr: sr, noise: noise)
                pack += rivalSig
            }

            // 10. Combine dry selected engine + perspective EQ + chassis FX + rival pack + environment.
            var engineDry = SIMD2(left[i], right[i])
            if aerialBlend > 0.001 {
                // Distant overhead air absorption softens high-frequency harshness naturally.
                aerialFilterL += (engineDry.x - aerialFilterL) * 0.24
                aerialFilterR += (engineDry.y - aerialFilterR) * 0.24
                let soft = SIMD2(aerialFilterL, aerialFilterR)
                engineDry = engineDry + (soft - engineDry) * (aerialBlend * 0.55)
            }

            let monoChassis = air + carbonBrake + tyreScrub + skid
            let dry = engineDry + SIMD2(repeating: monoChassis) + kerbStereo + passByStereo

            var wet: SIMD2<Float>
            if isMap {
                wet = dry + pack + roar + water
            } else if scene.filmMicBits != 0 {
                // On fixed trackside cameras, apply propagation delay & Doppler only to the
                // selected car so nearby rivals keep their own independent 3D Doppler and pan.
                let selectedReflected = reflections.process(dry + water, city: enclosure, tunnel: tunnel, cockpit: cockpit)
                wet = filmMix.process(selectedReflected, cockpit: cockpit) + pack + roar
            } else {
                let field = dry + pack + roar + water
                wet = reflections.process(field, city: enclosure, tunnel: tunnel, cockpit: cockpit)
            }

            // Stereo-linked soft knee preserves the stereo image at shift, pack, and tunnel peaks
            // while leaving uncompressed headroom below 0.77.
            let peak = max(abs(wet.x), abs(wet.y))
            let above = max(0, peak - 0.77)
            let gain: Float = peak > 0.77 ? (0.77 + above / (1 + above / 0.185)) / peak : 1
            left[i] = wet.x * gain
            right[i] = wet.y * gain
        }
    }

    private mutating func renderRival(slotIndex: Int, step: Float, sr: Float, noise: Float) -> SIMD2<Float> {
        var slot = rivalSlots[slotIndex]
        slot.gain += (slot.targetGain - slot.gain) * (slot.targetGain > slot.gain ? 0.0022 : 0.0012)
        slot.pan += (slot.targetPan - slot.pan) * 0.0025
        slot.pitch += (slot.targetPitch - slot.pitch) * 0.0018
        slot.air += (slot.targetAir - slot.air) * 0.0015
        slot.load += (slot.targetLoad - slot.load) * 0.0018
        slot.passBy += (slot.targetPassBy - slot.passBy) * 0.0035

        // Advance at half the firing frequency (3rd engine order) so 0.5x, 1x, 2x, and 3x
        // firing harmonics are all continuous, zero-mean, cusp-free sinusoids across wraps.
        slot.phase += step * (slot.pitch * 0.5)
        slot.phase -= floor(slot.phase)

        // Supplier-aware subtle harmonic brightness (Ferrari brighter, Audi deeper, Honda crisp 6th).
        let harmonicBright: Float = switch slot.unitIndex {
        case 1: 1.22 // Ferrari
        case 2: 1.12 // Red Bull Ford
        case 3: 1.05 // Honda
        case 4: 0.84 // Audi
        default: 1.0 // Mercedes
        }

        let halfW = 2 * Float.pi * slot.phase
        let synthBody = sin(2 * halfW) * 0.56
            + sin(4 * halfW + 0.35) * (0.28 * harmonicBright)
            + sin(halfW) * (slot.unitIndex == 4 ? 0.34 : 0.18)
            + sin(6 * halfW + 0.7) * (0.12 * harmonicBright * slot.load)

        let rawVoice: Float
        if let frames = samples?.pursuit {
            let rate = max(0.24, min(2.4, slot.pitch / 600))
            let sampled = EngineSamples.play(frames, at: &slot.cursor, rate: rate)
            let monoSample = (sampled.x + sampled.y) * 0.5
            // Blend de-whooshed real F1 recording with supplier-tuned harmonic body.
            rawVoice = monoSample * 0.78 + synthBody * 0.075
        } else {
            rawVoice = synthBody * 0.115
        }

        // Atmospheric distance air-absorption filter: distant rivals sound warm & deep,
        // close rivals open up crisply.
        let airAlpha = min(0.92, max(0.08, slot.air * slot.air * 0.85 + 0.07))
        slot.airState += (rawVoice - slot.airState) * airAlpha
        let effort = 0.58 + 0.42 * slot.load
        var signal = slot.airState * effort * slot.gain * 0.62

        // Authentic high-speed close-pass aerodynamic rush (ONLY when passing <20m at high rel-speed).
        if slot.passBy > 0.002 {
            let rush = slot.passFilter.process(noise, freqHz: 320 + slot.passBy * 1_050, q: 1.5, sampleRate: sr).band
            signal += rush * slot.passBy * 0.095
        }

        rivalSlots[slotIndex] = slot
        // Constant-power stereo pan keeps rival energy smooth as cars sweep left to right.
        let angle = slot.pan * (Float.pi * 0.5)
        return SIMD2(cos(angle), sin(angle)) * signal
    }

    /// Asymmetric early reflections and a damped cross-channel return.
    /// The ring is allocated once before connecting the source node. Reset
    /// invalidates prior samples without allocating or clearing the buffer.
    private struct Reflections {
        private var ring = [SIMD2<Float>](repeating: .zero, count: 4096)
        private var written = 0
        private var damped = SIMD2<Float>.zero
        private var interior = SIMD2<Float>.zero

        mutating func reset() {
            written = 0
            damped = .zero
            interior = .zero
        }

        private func tap(_ delay: Int) -> SIMD2<Float> {
            written >= delay ? ring[(written - delay) & 4095] : .zero
        }

        mutating func process(_ input: SIMD2<Float>, city: Float, tunnel: Float,
                              cockpit: Float) -> SIMD2<Float> {
            // 48 kHz. Nearby walls, overhead return, then the far facade.
            let wall = SIMD2(tap(911).y, tap(1283).x)
            let roof = SIMD2(tap(627).x, tap(733).y)
            let late = SIMD2(tap(3049).y, tap(3593).x)
            damped += (late - damped) * (0.32 + 0.27 * tunnel)
            ring[written & 4095] = input + damped * (0.13 + 0.41 * tunnel)
            written += 1
            let early = wall * (0.045 + 0.13 * city + 0.12 * tunnel) + roof * (0.26 * tunnel)
            let field = input * (1 - 0.14 * tunnel) + early + damped * (0.052 + 0.103 * city + 0.15 * tunnel)
            interior += (field - interior) * 0.43
            return field + (interior - field) * (cockpit * 0.71)
        }
    }
}

/// A causal propagation delay line for fixed trackside cameras and Circuit Film cuts.
/// Keeps writing the engine bed during moving shots so the trackside mic has audio
/// already in flight at each cut.
private struct FilmMicrophone {
    private var ring = [Float](repeating: 0, count: 65536)
    private var written = 0
    private var bass: Float = 0, sub: Float = 0, mix: Float = 0
    private var delay: Float = 0, target: Float = 0
    private var treble = SIMD2<Float>.zero
    private var gains = SIMD2<Float>.zero
    private var targetGains = SIMD2<Float>.zero

    mutating func reset() {
        written = 0
        bass = 0
        sub = 0
        mix = 0
        delay = 0
        target = 0
        treble = .zero
        gains = .zero
        targetGains = .zero
    }

    mutating func setPosition(_ value: UInt32) {
        let next = Float(value & 65535)
        if next > 0 {
            if target == 0 || abs(next - delay) > 7200 { delay = next }
            let pan = 0.79 * (Float((value >> 16) & 255) / 127.5 - 1)
            let meters = next * 343 / Float(EngineSynthesizer.sampleRate)
            let gain = pow(12 / max(7, meters), 0.86)
            targetGains = SIMD2(sqrt(1 - pan), sqrt(1 + pan)) * gain
        }
        target = next
    }

    mutating func process(_ input: SIMD2<Float>, cockpit: Float) -> SIMD2<Float> {
        let mid = (input.x + input.y) * 0.5
        // Band-limit the added body to roughly 34-125 Hz at 48 kHz.
        bass += (mid - bass) * 0.01623
        sub += (bass - sub) * 0.00444
        treble += (input - treble) * 0.274
        let side = (input - SIMD2(repeating: mid)) * (0.28 - 0.66 * cockpit)
        let body = (bass - sub) * (0.47 + 0.17 * cockpit)
        let bed = input + side + (input - treble) * (0.17 - 0.08 * cockpit) + SIMD2(repeating: body)
        ring[written & 65535] = mid
        written &+= 1
        guard target > 0 || mix > 0.0001 else { return bed }

        // Smooth distance at audio rate. A moving read head produces natural Doppler
        // without re-triggering the sampled engine or changing the replay RPM.
        if target > 0 { delay += min(0.34, max(-0.34, (target - delay) * 0.001)) }
        gains += (targetGains - gains) * 0.001
        let n = Int(delay)
        let valid = written > n + 1
        let blend: Float = target > 0 && valid ? 1 : 0
        mix += (blend - mix) * 0.0012
        guard valid else { return bed }
        let index = written - 1 - n
        let a = ring[index & 65535]
        let delayed = a + (ring[(index - 1) & 65535] - a) * (delay - Float(n))
        return bed * (1 - 0.8 * mix) + gains * (delayed * mix * 1.23)
    }
}
