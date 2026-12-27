import Foundation
import simd

/// A 30-second edit of live positions. Preflight runs once with the same
/// formation and road used in playback. No previous camera state or video file.
struct CircuitFilm: Equatable {
    let circuit: VenueCircuit
    let title: String
    let start: Double
    let hero: String
    let omitted: Set<String>
    let firstEye, secondEye: SIMD3<Float>
    let longLens: Float
    /// Broadcast camera language: a low kerb camera (cut 1), the T-cam at its real mount (cut 2),
    /// a head-on long lens at 8-25 degrees (cut 5) and a helicopter orbit (cut 6). The hand-placed,
    /// mesh-verified Spa edit keeps its original shots.
    var broadcast = false
    /// Helicopter floor: the venue's highest geometry (MiamiRoad.Structures.ceiling).
    var ceiling: Float = 0
    /// Helicopter orbit start angle, from the hero's heading when the orbit begins.
    var orbit: Float = 0
    var interval: Range<Double> { start..<(start + 30) }

    static let spa = CircuitFilm(circuit: .spafrancorchamps, title: "Eau Rouge", start: 14,
        hero: "NOR", omitted: ["LEC","HAM","BEA","LIN","ALB","HUL","SAI"],
        firstEye: [-116.656, 41.649, -1021.823], secondEye: [581.83, 94.86, 312.97], longLens: 9.6)
    private static let cuts: [Double] = [0, 2.5, 4.5, 12.5, 15, 18.4, 21.2, 24.9, 30]

    // Preferred opening-lap windows in replay seconds. Keep the camera script
    // relative to this window, and pick the subject from the actual field.
    static func edit(_ circuit: VenueCircuit) -> (title: String, start: Double) {
        switch circuit {
        case .melbourne: ("Albert Park", 20)
        case .shanghai: ("Shanghai", 50)
        case .suzuka: ("Suzuka Esses", 14)
        case .miami: ("Miami Gardens", 20)
        case .montreal: ("Île Notre-Dame", 43)
        case .monaco: ("Monte Carlo", 56)
        case .barcelona: ("Catalunya", 17)
        case .spielberg: ("Spielberg", 12)
        case .silverstone: ("Silverstone", 38)
        case .spafrancorchamps: (spa.title, spa.start)
        case .budapest: ("Hungaroring", 19)
        case .zandvoort: ("North Sea", 13)
        case .monza: ("Monza", 34)
        case .madrid: ("Madrid", 28)
        case .baku: ("Baku", 31)
        case .sepang: ("Sepang", 22)
        case .singapore: ("Marina Bay", 87)
        case .austin: ("Austin", 14)
        case .mexicocity: ("Mexico City", 52)
        case .interlagos: ("Interlagos", 12)
        case .lasvegas: ("Las Vegas", 64)
        case .lusail: ("Lusail", 28)
        case .yasmarina: ("Yas Marina", 38)
        }
    }

    static func plan(road: MiamiRoad, replay: RaceReplay, formation: RaceFormation) -> Self? {
        let spec = edit(road.circuit)
        guard replay.duration >= 30, !replay.recordings.isEmpty else { return nil }
        if road.circuit == .spafrancorchamps, replay.duration >= spa.interval.upperBound,
           replay.recordings.contains(where: { $0.driver.id == spa.hero }) {
            return spa
        }
        // A standing start, timing outage or interrupted lap can spoil the
        // preferred window. Search nearby footage before reducing the field.
        var best: Self?
        for shift: Double in [0, -10, 10, -20, 20, -30, 35, 55, 75, 100] {
            if Task.isCancelled { return nil }
            let start = spec.start + shift
            guard start >= 0, start + 30 <= replay.duration,
                  let candidate = evaluate(road: road, replay: replay, formation: formation,
                                           start: start, title: spec.title) else { continue }
            if candidate.omitted.count < (best?.omitted.count ?? .max) { best = candidate }
            if replay.recordings.count - candidate.omitted.count >= min(5, replay.recordings.count) { break }
        }
        return best
    }

    private static func evaluate(road: MiamiRoad, replay: RaceReplay, formation: RaceFormation,
                                 start: Double, title: String) -> Self? {
        let drivers = replay.recordings
        let ids = drivers.map { $0.driver.id }
        var valid = Set(ids)
        var conflicts = [String: Set<String>]()
        var traffic = [String: Int]()
        var previous = [String: MiamiPose]()
        var samples = [[String: MiamiPose]]()
        let rate = 8
        for tick in 0...30*rate {
            if Task.isCancelled { return nil }
            let time = start + Double(tick) / Double(rate)
            let positions = formation.place(drivers.map { $0.position(at: time) }, at: time)
            let poses = road.place(positions)
            var row = [String: MiamiPose]()
            for car in poses {
                row[car.id] = car
                guard car.onCircuit && !car.inPit && car.speed > 2 else {
                    valid.remove(car.id)
                    continue
                }
                if let last = previous[car.id] {
                    let step = car.position - last.position
                    let distance = simd_length(step)
                    let expected = (car.speed + last.speed) / (2 * Float(rate))
                    if !distance.isFinite || distance > max(15, expected * 2 + 3)
                        || simd_dot(step, last.forward) < -2 || simd_dot(car.forward,last.forward) < 0.75 {
                        valid.remove(car.id)
                    }
                }
                for other in poses where other.id != car.id && other.onCircuit {
                    let diff = other.position - car.position
                    guard simd_length_squared(diff) < 80*80 else { continue }
                    let ahead = simd_dot(diff, car.forward)
                    let lateral = abs(simd_dot(diff, car.right))
                    if abs(ahead) < 4.9 && lateral < 1.85 && abs(diff.y) < 1.8 {
                        conflicts[car.id, default: []].insert(other.id)
                        conflicts[other.id, default: []].insert(car.id)
                    }
                    if ahead > 6 && ahead < 50 && lateral < 9 { traffic[car.id,default:0] += 1 }
                }
            }
            samples.append(row)
            previous = row
        }
        // Keep one stable field for every shot. Pick a moving car with some
        // traffic ahead, then reject intersecting traces in a deterministic order.
        let order = ids.filter { valid.contains($0) }.sorted { lhs,rhs in
            let l = (traffic[lhs] ?? 0) - 100 * (conflicts[lhs]?.count ?? 0)
            let r = (traffic[rhs] ?? 0) - 100 * (conflicts[rhs]?.count ?? 0)
            return l == r ? lhs < rhs : l > r
        }
        // Keep the featured car's painted number and rear wing accurate.
        let aliases = Grid2026.modelAliases(for: drivers.map(\.driver))
        guard let hero = order.first(where: { id in aliases[id] == nil && Grid2026.drivers.contains { $0.id == id } }) else { return nil }
        var field: Set<String> = [hero]
        for id in order where field.isDisjoint(with: conflicts[id] ?? []) { field.insert(id) }
        // Occlusion-tested long-lens positions in the 2026 opening laps.
        // Time chooses the mast's station relative to the filmed car. Side is
        // measured in usable half-widths, height in metres above that station.
        let mast: (time: Double, side: Float, height: Float)
        switch road.circuit {
        case .monaco: mast = (21.5, 1, 6)
        case .montreal, .austin: mast = (21.5, 1, 13)
        case .shanghai: mast = (22, -1, 9)
        case .suzuka: mast = (22, -1, 6)
        case .baku: mast = (21.75, -1, 13)
        case .barcelona: mast = (21.75, -1, 17)
        case .monza, .madrid: mast = (21.375, -1.6, 20)
        case .zandvoort: mast = (22, 1, 6)
        case .sepang: mast = (21.5, -1, 6)
        case .singapore: mast = (21.5, -1, 9)
        default: mast = (22, -1, road.circuit.isStreetCircuit ? 5.6 : 7.8)
        }
        guard let a = samples[4*rate][hero], let b = samples[Int(mast.time * Double(rate))][hero],
              let approach = samples[19*rate][hero] else { return nil }
        func tower(_ car: MiamiPose, side: Float, height: Float) -> SIMD3<Float> {
            let station = road.stations[car.station]
            let width = max(2, station.halfWidth - 0.9)
            return station.center + car.roadRight * (side * width) + SIMD3(0,height,0)
        }
        // Every fixed eye passes the clearance guard (road, terrain, declared structures).
        let eye = road.clearCamera(tower(b, side: mast.side, height: mast.height), hint: b.station).eye
        let range = simd_distance(eye, approach.position)
        let lens = min(25, max(8, 1900 / max(1, range)))
        // Kerb camera where the hero will be just after the cut, on the side away from it, with a
        // clear low sight line back to the car through the shot. Else the legacy mast.
        var kerb: SIMD3<Float>?
        search: for t in [4.875, 5.125, 4.75, 5.5] {
            guard let at = samples[Int(t * Double(rate))][hero] else { continue }
            for ahead in [0, 4, -3] {
                let candidate = road.kerbCamera(for: at, ahead: ahead)
                let visible = [3.0, 3.75, 4.25].allSatisfy { time in
                    guard let car = samples[Int(time * Double(rate))][hero] else { return false }
                    return road.sightLineClear(from: candidate, to: car.position + SIMD3(0, 0.4, 0), corridor: 1.2)
                }
                if visible { kerb = candidate; break search }
            }
        }
        let first = kerb ?? road.clearCamera(tower(a, side: 1, height: road.circuit.isStreetCircuit ? 5.6 : 7.8),
                                             hint: a.station).eye
        let heading = samples[Int(21.25 * Double(rate))][hero]?.forward ?? approach.forward
        return Self(circuit: road.circuit, title: title, start: start, hero: hero,
                    omitted: Set(ids).subtracting(field), firstEye: first,
                    secondEye: eye, longLens: lens, broadcast: true, ceiling: road.structures.ceiling,
                    orbit: atan2(-heading.z, -heading.x) + 0.9)
    }

    struct Shot {
        let camera: MiamiCamera
        let code: UInt32
        var eye: SIMD3<Float>
        let target: SIMD3<Float>
        let fov, roll: Float
        /// Clearance guard result (MiamiRoad.clearCamera) when the shot was given a road.
        var issue: MiamiRoad.CameraIssue? = nil
        var inside = false
        /// A hand-placed shot verified against the set's meshes (the Spa edit): not moved by the guard.
        var exempt = false
    }

    /// The shot for a replay time. With a road, every eye also passes MiamiRoad.clearCamera so
    /// no camera renders from inside the road, terrain or a declared structure.
    func shot(at time: Double, car: MiamiPose, road: MiamiRoad? = nil) -> Shot? {
        let elapsed = time - start
        let cuts = Self.cuts
        guard interval.contains(time), car.id == hero, car.onCircuit, !car.inPit,
              let index = cuts.lastIndex(where: { $0 <= elapsed }), index + 1 < cuts.count else { return nil }
        let phase = Float((elapsed - cuts[index]) / (cuts[index+1] - cuts[index]))
        let drift = phase * phase * (3 - 2 * phase)
        // Broadcast shots ride with the banked asphalt (Bank.bin): pivot lift, lean and roll. The
        // onboard cut (camera mode 1) gets all three from Unreal's chassis mount instead, and the
        // hand-placed Spa edit stays exactly as it was graded.
        let banked = broadcast && index != 2
        let origin = banked ? MiamiFrame.mountPivot(car) : car.position
        var axis = car.forward
        if index == 6, let camera = car.cameraMotion {
            axis = simd_normalize(SIMD3(camera.x, camera.y, camera.z))
        }
        let level = simd_normalize(simd_cross(axis, SIMD3(0, 1, 0)))
        let flat = simd_cross(level, axis)
        let lean = banked ? MiamiFrame.mountLean(bank: car.bank) : 0
        let side = level * cos(lean) + flat * sin(lean)
        let up = flat * cos(lean) - level * sin(lean)
        let bank = banked ? MiamiFrame.cameraRoll(bank: car.bank) : 0
        func mount(_ x: Float, _ y: Float, _ z: Float) -> SIMD3<Float> {
            origin + x * side + y * up + z * axis
        }
        func ride(_ eye: SIMD3<Float>, _ aim: SIMD3<Float>, _ fov: Float, _ roll: Float) -> Shot {
            Shot(camera: .chase, code: UInt32(5 + index), eye: eye, target: aim, fov: fov, roll: roll + bank)
        }
        var shot: Shot
        switch index {
        case 0:
            shot = ride(mount(-1.43 + 0.84*drift, 0.61 + 0.51*drift, -3.86 - 1.52*drift),
                        mount(0.25 + 0.30*drift, 0.52, 0.05 + 1.8*drift), 66 - 6*drift, -2.1 + 2.2*drift)
        case 1 where broadcast, 5 where broadcast:
            let eye: SIMD3<Float> = index == 1 ? firstEye : secondEye
            let dist = max(2, simd_distance(eye, origin))
            if index == 1 {
                // Low kerb camera: a wide lens near the asphalt as the car rushes in.
                shot = Shot(camera: .trackside, code: 2, eye: eye, target: mount(0, 0.4, 0.9),
                            fov: min(58, max(26, 2 * atan(3.2 / dist) * 180 / .pi)), roll: 0)
            } else {
                // Head-on long lens, 8-25 degrees on straights.
                shot = Shot(camera: .trackside, code: 2, eye: eye, target: mount(0, 0.58, 0.9),
                            fov: min(car.straight ? 25 : 32, max(8, 2 * atan(3.4 / dist) * 180 / .pi)), roll: 0)
            }
        case 1, 5:
            let eye: SIMD3<Float> = index == 1 ? firstEye : secondEye
            shot = Shot(camera: .trackside, code: 2, eye: eye, target: mount(0, 0.58, 0.9),
                        fov: index == 1 ? 30 + 19*drift : longLens + 2*drift, roll: 0)
        case 2:
            let t = Float(elapsed)
            let buzz = (0.0025*sin(90*t) + 0.0018*sin(42*t)) * car.speed / 86
            if broadcast {
                // T-cam at its real mount, clear of the pod (see MiamiFrame's onboard camera).
                shot = Shot(camera: .onboard, code: 1, eye: mount(0, 1.13 + buzz, 0.27),
                            target: mount(0.06*sin(1.65*t), 0.26 + 3*buzz, 12),
                            fov: 82 + min(2, max(0, (car.speed - 70)/10)), roll: -0.38*car.yawRate)
            } else {
                shot = Shot(camera: .onboard, code: 1, eye: mount(0, 1.2 + buzz, 0.105),
                            target: mount(0.06*sin(1.65*t), 0.3 + 3*buzz, 12),
                            fov: 92 + min(2, max(0, (car.speed - 70)/10)), roll: -0.38*car.yawRate)
            }
        case 3:
            shot = ride(mount(-1.26 + 0.75*drift, 0.42 + 0.28*drift, 4.46 + 0.78*drift),
                        mount(-0.31, 0.52 - 0.11*drift, 0.95), 60 - 3*drift, 1.1 - 0.96*drift)
        case 4:
            shot = ride(mount(1.68 - 1.30*drift, 0.59 + 0.41*drift, -4.38 - 0.83*drift),
                        mount(-0.1, 0.63, 1.6), 66 - 5*drift, 1.04 - 0.82*drift)
        case 6 where broadcast:
            // Helicopter orbit above the venue's highest geometry, long lens on the car.
            let height = max(80, ceiling + 18 - origin.y)
            let radius = height * 0.95
            let angle = orbit + 0.11 * Float(elapsed - cuts[6])
            let eye = origin + SIMD3(cos(angle) * radius, height, sin(angle) * radius)
            let dist = simd_distance(eye, origin)
            shot = Shot(camera: .chase, code: 11, eye: eye, target: mount(0, 0.4, 3),
                        fov: min(30, max(4, 2 * atan((22 - 6*drift) / dist) * 180 / .pi)), roll: 0)
        case 6:
            shot = ride(mount(0.52 - 1.45*drift, 1.50 + 1.24*drift, -5.65 - 1.54*drift),
                        mount(0.12, 0.45, 2.1), 64 - 9*drift, min(1.6, max(-1.6, -1.7*car.yawRate)))
        default:
            shot = ride(mount(-1.11, 0.92, -1.23), mount(-1.58, 0.65, 7.85),
                        90 - 2*drift, min(0.62, max(-0.62, -0.57*car.yawRate)))
        }
        // The Spa edit was placed and verified by hand against the Ardennes set: it is counted,
        // not moved.
        shot.exempt = !broadcast
        if let road, !shot.exempt {
            if shot.code == 1 {
                // The T-cam rides the banked chassis in Unreal: check it there, keep it on the car.
                let issue = road.cameraIssue(MiamiFrame.mountedEye(shot.eye, car: car), hint: car.station)
                shot.issue = issue?.issue
                shot.inside = issue != nil
            } else {
                let cleared = road.clearCamera(shot.eye, hint: car.station)
                shot.eye = cleared.eye
                shot.issue = cleared.issue
                shot.inside = cleared.inside
            }
        }
        return shot
    }
}
