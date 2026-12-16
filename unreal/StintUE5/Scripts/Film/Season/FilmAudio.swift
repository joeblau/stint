import Foundation
import simd

/// Reproduce the app's sound mix against replay time at 120 control updates/s.
/// No system audio, unrelated windows, radio clips or microphone are recorded.
enum FilmAudio {
    static func write(to folder: URL, film: CircuitFilm, road: MiamiRoad, replay: RaceReplay,
                      formation: RaceFormation, extras: RacePackExtras) throws {
        guard let subject = replay.recordings.first(where: { $0.driver.id == film.hero }) else {
            throw ReplayError.invalid("No recording for the featured car")
        }
        let unit = PowerUnit.supplier(for: subject.driver) ?? .mercedes
        let bank = try EngineSamples(bundle: .main)
        var engine = EngineSynthesizer(samples: bank)
        var mix = RaceAmbience()
        var motion = MiamiMotion()
        let hz = 120
        let samples = EngineSynthesizer.sampleRate / hz
        var left = [Float](repeating: 0, count: samples)
        var right = left
        var stereo = [SIMD2<Float>](repeating:.zero, count:samples)
        var output = Data()
        func sample(_ t: Double) -> [CarPosition] {
            formation.place(replay.recordings.map { $0.position(at:t) }, at:t)
        }
        // Establish engine speed and the propagation delay before the first cut.
        let lead = Int(min(1, film.start) * Double(hz))
        for tick in -lead..<(30 * hz) {
            let t = film.start + Double(tick) / Double(hz)
            let cars = motion.poses(at:t,road:road,sample:sample)
            guard let frame = MiamiFrame(road:road,poses:cars,selectedID:film.hero,camera:.chase,
                                         daylight:true,playing:true,reduceMotion:false,film:film,time:t),
                  tick < 0 || frame.shotCode != nil else {
                throw ReplayError.invalid("Film lost its subject at \(t)")
            }
            let input = EngineInput(telemetry: TelemetryEstimator.estimate(recording:subject,at:t),unit:unit,source:1)
            let air = ReplayAtmosphere(time:t, weather:extras.weather(at:t))
            let controls = RaceAmbience.controls(for:frame)
            let mic = RaceAmbience.filmControls(for:frame)
            left.withUnsafeMutableBufferPointer { l in
                right.withUnsafeMutableBufferPointer { r in
                    engine.render(l,right:r,input:input)
                    if controls == 0 { mix.reset() }
                    else { mix.mix(controls,left:l,right:r,rain:air.rain,microphone:mic) }
                }
            }
            if tick < 0 { continue }
            for i in left.indices { stereo[i] = SIMD2(left[i],right[i]) }
            stereo.withUnsafeBytes { output.append(contentsOf:$0) }
        }
        try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true)
        let stem = "\(road.circuit.rawValue)-\(film.hero)-\(Int(film.start))"
        try output.write(to:folder.appendingPathComponent(stem+".f32"),options:.atomic)
    }
}
