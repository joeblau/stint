import Foundation

// For a truncated location feed create a separate opening-lap preview. Never
// mark that short excerpt as a saved race or mask a future complete download.
@main struct Opening {
    static func main() throws {
        let work = URL(fileURLWithPath: CommandLine.arguments[1])
        let id = CommandLine.arguments[2]
        let race = Season2026.races.first { $0.circuitID == id }!
        let session = Int(CommandLine.arguments[3])!
        let root = URL(fileURLWithPath:CommandLine.arguments[4])
        let folder = work.appendingPathComponent("responses/\(id)")
        let circuit = try race.circuit.loadCircuit()
        let decoder = OpenF1Client.decoder()
        let laps = try decoder.decode([OpenF1.Lap].self, from: Data(contentsOf: root.appendingPathComponent("local-reference/\(id)/laps.json")))
        let start = laps.filter { $0.lapNumber == 1 }.compactMap(\.dateStart).min()!
        var recordings = [DriverRecording]()
        let end = start.addingTimeInterval(300)
        var transform: OpenF1MapTransform?
        for driver in Grid2026.drivers {
            let number = Int(driver.number)
            let path = folder.appendingPathComponent("opening-\(number)")
            guard let bytes = try? Data(contentsOf:path.appendingPathExtension("location")) else {continue}
            let positions = try decoder.decode([OpenF1.Location].self,from:bytes)
            guard let carData = try? Data(contentsOf:path.appendingPathExtension("car")) else { continue }
            let telemetry = try decoder.decode([OpenF1.CarData].self,from:carData)
            let complete = laps.filter { lap in
                guard let a=lap.dateStart, let d=lap.lapDuration else {return false}
                return lap.driverNumber == number && a.addingTimeInterval(d)<=end
            }
            guard complete.count >= 2, (try? OpenF1ReplayBuilder.validateCoverage(locations: positions,laps:complete,driver:driver.name)) != nil else {continue}
            if transform == nil { transform = try? OpenF1ReplayBuilder.transform(locations:positions,laps:complete,circuit:circuit) }
            guard let fit = transform else {continue}
            if let recording = try? OpenF1ReplayBuilder.recording(driver:driver,locations:positions,telemetry:telemetry,positions:[],intervals:[],stints:[],transform:fit,start:start,end:end,pitStops:[],startingGridPosition:nil) {
                recordings.append(recording)
            }
        }
        print(id,recordings.count)
        guard recordings.count > 2 else {throw ReplayError.invalid("Insufficient opening lap coverage")}
        let raw = RaceReplay(version:1,title:"\(race.name) 2026 · Opening laps",circuit:circuit,recordings:recordings,startDate:start)
        let (replay,_) = try ReplayRectifier.rectify(raw)
        let dir = ReplayStorage().directory.deletingLastPathComponent().appendingPathComponent("OpeningLaps")
        let store = ReplayStorage(directory:dir)
        guard !store.savedCircuitIDs().contains(id) else { return }
        let saved = SavedRaceReplay(version:1,circuitID:id,year:2026,sessionKey:session,downloadedAt:Date(),replay:replay)
        _ = try store.savePack(savedReplay:saved,raceName:raw.title)
        print("preview",replay.duration,replay.recordings.count)
    }
}
