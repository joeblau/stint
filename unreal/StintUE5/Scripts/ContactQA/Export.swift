import Foundation
import simd

/// Replay the production session path for all drivers through the last recorded
/// second. Export the input to the vehicle solver, not just the film hero.
@main struct ContactExport {
    static func main() throws {
        let args = CommandLine.arguments.dropFirst()
        let env = ProcessInfo.processInfo.environment
        let out = URL(fileURLWithPath: env["CONTACT_OUT"]!, isDirectory: true)
        let hz = Int(env["CONTACT_HZ"] ?? "6")!
        precondition(hz > 0)
        let library = ReplayStorage()
        let preview = ReplayStorage(directory: library.directory.deletingLastPathComponent().appendingPathComponent("OpeningLaps"))
        for race in Season2026.races where args.isEmpty || args.contains(race.circuitID) {
            let id = race.circuitID
            let isLibrary = library.savedCircuitIDs().contains(id)
            let store = isLibrary ? library : preview
            guard store.savedCircuitIDs().contains(id) else { throw ReplayError.invalid("Missing recording for \(id)") }
            let road = try MiamiRoad(circuit: VenueCircuit(rawValue: id)!)
            let pack = try store.loadPack(race)
            let replay = pack.replay.preparingMotion()
            let timing = RaceTiming(replay: replay)
            let formation = RaceFormation(replay: replay, timing: timing, guide: RacingLine(road: road, simulated: false))
            func sample(_ t: Double) -> [CarPosition] {
                formation.place(replay.recordings.map { $0.position(at:t) }, at:t)
            }
            let drivers = replay.recordings.map { $0.driver.id }
            let codes = drivers.map { $0.utf8.prefix(3).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } }
            var motion = MiamiMotion()
            let frames = 1 + Int(replay.duration * Double(hz))
            var words = [UInt32]()
            words.reserveCapacity(13 * drivers.count * frames)
            var seeks = 0
            var repeats = 0
            var worstSeek: Float = 0
            for tick in 0..<frames {
                let t = Double(tick) / Double(hz)
                let poses = motion.poses(at: t, road: road, sample: sample)
                // Seek to the same timestamp after visiting another part of the track.
                if tick % (hz * 45) == 0 {
                    var randomAccess = MiamiMotion()
                    _ = randomAccess.poses(at: t < 30 ? t+60 : t-30, road: road, sample: sample)
                    let same = randomAccess.poses(at:t, road:road, sample:sample)
                    for (a,b) in zip(poses, same) where a.onCircuit || b.onCircuit {
                        precondition(a.id == b.id && a.onCircuit == b.onCircuit)
                        let difference = simd_distance(a.position,b.position)
                        worstSeek = max(difference, worstSeek)
                        if difference > 0.001 { repeats += 1 }
                        seeks += 1
                    }
                }
                for (i, car) in poses.enumerated() where car.onCircuit {
                    // DriverRecording.position clamps past retirement, which is not telemetry.
                    let samples = replay.recordings[i].samples
                    guard t >= samples.first!.time, t <= samples.last!.time else { continue }
                    let p = car.position
                    let force = car.chassisLoad
                    precondition(car.id == drivers[i])
                    words.append(UInt32(tick))
                    words.append(codes[i])
                    words.append(car.inPit ? 1 : 0)
                    words.append(UInt32(car.station))
                    words.append(p.x.bitPattern)
                    words.append(p.y.bitPattern)
                    words.append(p.z.bitPattern)
                    words.append(car.yaw.bitPattern)
                    words.append(asin(car.forward.y).bitPattern)
                    words.append(Float(-car.steering).bitPattern)
                    words.append(car.speed.bitPattern)
                    for value in [force.x,force.y] {
                        words.append(((min(1,max(-1,value))*127).rounded() / 127).bitPattern)
                    }
                }
            }
            let meta: [String: Any] = ["track": id, "source": isLibrary ? "Replays" : "OpeningLaps",
                 "samples": replay.recordings.reduce(0) { $0 + $1.samples.count }, "drivers": drivers,
                 "seconds": replay.duration, "hz": hz, "frames": frames, "onTrack": words.count / 13,
                 "seekPairs": seeks, "seekOver1mm": repeats, "maxSeekMM": worstSeek * 1000,
                 "pitStopsRecorded": replay.recordings.reduce(0) { $0 + ($1.pitStops?.count ?? 0) }]
            try words.withUnsafeBytes { try Data($0).write(to:out.appendingPathComponent(id+".poses"), options:.atomic) }
            try JSONSerialization.data(withJSONObject:meta,options:[.prettyPrinted,.sortedKeys]).write(to:out.appendingPathComponent(id+".json"),options:.atomic)
            print(id, frames, words.count / 13, "seek MM", worstSeek*1000)
            fflush(stdout)
        }
    }
}
