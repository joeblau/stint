import Foundation
import simd
@main struct CheckPlans {
    static func main() throws {
        let library = ReplayStorage()
        let previews = ReplayStorage(directory:library.directory.deletingLastPathComponent().appendingPathComponent("OpeningLaps"))
        let ids = CommandLine.arguments.dropFirst()
        var verified = Set<String>()
        for race in Season2026.races where ids.isEmpty || ids.contains(race.circuitID) {
            let id = race.circuitID
            let store = library.savedCircuitIDs().contains(id) ? library : previews
            guard store.savedCircuitIDs().contains(id) else {continue}
            let venue = VenueCircuit(rawValue:id)!
            let road = try MiamiRoad(circuit:venue)
            let pack = try store.loadPack(race)
            let raw = pack.replay
            let entrants = raw.recordings.map(\.driver)
            let models = Grid2026.modelAliases(for: entrants)
            let idsInUse = Set(entrants.map { models[$0.id] ?? $0.id })
            guard idsInUse.count == entrants.count, idsInUse.isSubset(of: Set(Grid2026.drivers.map(\.id))) else {
                print("NO CAR", id)
                continue
            }
            let short = RaceReplay(version:1,title:raw.title,circuit:raw.circuit,recordings:raw.recordings.map {
                DriverRecording(driver:$0.driver,samples:Array($0.samples.prefix(780)),gridPosition:$0.gridPosition)
            }).preparingMotion()
            let formation = RaceFormation(replay:short,timing:RaceTiming(replay:short),guide:RacingLine(road:road,simulated:false))
            let begin = Date()
            guard let film = CircuitFilm.plan(road:road,replay:short,formation:formation) else {
                print("NONE",id,short.recordings.count)
                fflush(stdout)
                continue
            }
            let duration = Date().timeIntervalSince(begin)
            // Export actual camera rays for the mesh visibility check.
            if let path = ProcessInfo.processInfo.environment["STINT_RAYS"] {
                let folder = URL(fileURLWithPath:path, isDirectory:true)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories:true)
                var rows = [[Float]]()
                for i in 0..<240 {
                    let time = film.start + Double(i)/8
                    let poses = road.place(formation.place(short.recordings.map { $0.position(at: time) }, at: time))
                    guard let car = poses.first(where:{ $0.id == film.hero }),
                          let shot = film.shot(at: time, car: car) else { throw CocoaError(.fileReadCorruptFile) }
                    let p = car.position
                    let s = road.stations[car.station]
                    let r = car.roadRight
                    let e = shot.eye
                    rows.append([Float(shot.code), e.x,e.y,e.z, p.x,p.y+0.58,p.z,
                                 s.center.x,s.center.y,s.center.z, r.x,r.y,r.z, s.halfWidth])
                }
                try JSONEncoder().encode(rows).write(to:folder.appendingPathComponent(id+".json"),options:.atomic)
            }
            if let path = ProcessInfo.processInfo.environment["STINT_AUDIO"] {
                try FilmAudio.write(to: URL(fileURLWithPath:path,isDirectory:true),film:film,road:road,
                                    replay:short,formation:formation,extras:pack.extras)
            }
            verified.insert(id)
            print("PLAN",id,film.start,film.hero,short.recordings.count-film.omitted.count,Int(duration*1000))
            fflush(stdout)
        }
        let expected = ids.isEmpty ? Set(Season2026.races.map(\.circuitID)) : Set(ids)
        let missing = expected.subtracting(verified)
        if !missing.isEmpty { throw ReplayError.invalid("No verified film for \(missing.sorted())") }
    }
}
