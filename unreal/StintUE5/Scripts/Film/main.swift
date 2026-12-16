import Foundation
import simd

struct Pack: Decodable { let replay: RaceReplay }
struct Conditions: Decodable { let weather: [WeatherSample] }

let track = VenueCircuit.spafrancorchamps
let id = "NOR"

// Keep a consistent field through the entire take. Three recordings jump
// across the circuit and four more intersect rivals in this opening lap.
let excluded: Set<String> = ["LEC", "HAM", "BEA", "LIN", "ALB", "HUL", "SAI"]
let directory = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Stint/Replays/2026-spafrancorchamps.stintpack")
let decoder = JSONDecoder()
let raw = try decoder.decode(Pack.self, from: Data(contentsOf: directory.appendingPathComponent("replay.json"))).replay
let conditions = try decoder.decode(Conditions.self, from: Data(contentsOf: directory.appendingPathComponent("extras.json")))
let road = try MiamiRoad(circuit: track)
let replay = RaceReplay(version: 1, title: raw.title, circuit: raw.circuit, recordings: raw.recordings.map {
    DriverRecording(driver: $0.driver, samples: Array($0.samples.prefix(550)), gridPosition: $0.gridPosition)
}).preparingMotion()
let formation = RaceFormation(replay: replay, timing: RaceTiming(replay: replay),
                              guide: RacingLine(road: road, simulated: false))
func sample(_ time: Double) -> [CarPosition] {
    formation.place(replay.recordings.map { $0.position(at: time) }, at: time)
}

let rate = 120
let start = 9.0 // include pre-roll and handles for camera smoothing and propagation delay
let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
let packet = try MiamiBuffer(at: tmp, bytes: 4096)
defer { try? FileManager.default.removeItem(at: tmp) }
let bank = try EngineSamples(bundle: .main)
precondition(bank.pursuit != nil && bank.grandstand != nil)
var engine = EngineSynthesizer(samples: bank)
var mix = RaceAmbience()
var motion = MiamiMotion()
var packets = Data()
var sound = Data()
var log = "time,station,speed,gear,rpm,throttle,brake\n"
let block = EngineSynthesizer.sampleRate / rate
var left = [Float](repeating: 0, count: block)
var right = left
for n in 0..<(36 * rate) {
    let time = start + Double(n) / Double(rate)
    let poses = motion.poses(at: time, road: road, sample: sample).filter { !excluded.contains($0.id) }
    let rig: MiamiCamera = (18.5..<26.5).contains(time) ? .onboard : .chase
    guard let frame = MiamiFrame(road: road, poses: poses, selectedID: id, camera: rig,
                                 daylight: true, playing: true, reduceMotion: false),
          let car = sample(time).first(where: { $0.id == id }),
          let supplier = PowerUnit.supplier(for: car.driver) else { fatalError("Missing Spa telemetry") }
    let weather = conditions.weather.last(where: { $0.time <= time })
    let atmosphere = ReplayAtmosphere(time: time, weather: weather)
    precondition(frame.publish(to: packet, sequence: UInt32(n + 1), refresh: rate,
                               wetness: atmosphere.rain, atmosphere: atmosphere))
    packets.append(packet.address.assumingMemoryBound(to: UInt8.self), count: 4096)
    let telemetry = Telemetry(speedKPH: car.speedKPH, gear: car.gear, rpm: car.rpm,
                              throttle: car.throttle ?? 0, brake: car.brake ?? 0, drs: car.drs ?? false)
    let input = EngineInput(telemetry: telemetry, unit: supplier, source: 1)
    left.withUnsafeMutableBufferPointer { l in
        right.withUnsafeMutableBufferPointer { r in
            engine.render(l, right: r, input: input)
            mix.mix(RaceAmbience.controls(for: frame), left: l, right: r, rain: atmosphere.rain)
        }
    }
    let stereo = left.indices.map { SIMD2(left[$0], right[$0]) }
    stereo.withUnsafeBytes { sound.append(contentsOf: $0) }
    let station = Float(frame.selected.station) + frame.selected.fraction
    log += "\(time),\(station),\(car.speedKPH ?? 0),\(car.gear ?? 0),\(car.rpm ?? 0),\(car.throttle ?? 0),\(car.brake ?? 0)\n"
}
try packets.write(to: URL(fileURLWithPath: "field.bin"))
try sound.write(to: URL(fileURLWithPath: "field.f32"))
try log.write(toFile: "telemetry.csv", atomically: true, encoding: .utf8)
