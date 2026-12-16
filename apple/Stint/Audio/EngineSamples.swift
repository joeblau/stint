import AVFAudio
import Foundation

/// Engine recordings are normalized to 12,000 RPM by Scripts/bake-engine.py.
/// Decode once when constructing the source node, before the real-time callback.
struct EngineSamples {
    static let bundled = try? EngineSamples(bundle: .main)
    let montreal, monza: [SIMD2<Float>]
    let pursuit, grandstand: [SIMD2<Float>]?

    init(bundle: Bundle) throws {
        func read(_ name: String) throws -> [SIMD2<Float>] {
            guard let url = bundle.url(forResource: name, withExtension: "wav") else {
                throw CocoaError(.fileNoSuchFile)
            }
            let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
            let format = file.processingFormat
            guard format.channelCount == 2, format.sampleRate == 48_000,
                  (4_800...240_000).contains(file.length),
                  let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(file.length))
            else { throw CocoaError(.fileReadCorruptFile) }
            try file.read(into: pcm)
            guard pcm.frameLength == pcm.frameCapacity, let channels = pcm.floatChannelData else {
                throw CocoaError(.fileReadCorruptFile)
            }
            var frames = (0..<Int(pcm.frameLength)).map { SIMD2(channels[0][$0], channels[1][$0]) }
            frames.append(frames[0]) // interpolation guard sample
            return frames
        }
        montreal = try read("Montreal")
        monza = try read("Monza")
        // A partial install must retain the main engine voices.
        pursuit = try? read("Pursuit")
        grandstand = try? read("Grandstand")
    }

    static func sample(_ frames: [SIMD2<Float>], at position: Float) -> SIMD2<Float> {
        let period = frames.count - 1
        let clamped = position >= 0 ? position : 0
        let i = Int(clamped) % period
        let frac = clamped - floor(clamped)
        return frames[i] + (frames[i + 1] - frames[i]) * frac
    }

    static func play(_ frames: [SIMD2<Float>], at cursor: inout Float, rate: Float) -> SIMD2<Float> {
        let i = Int(cursor)
        let value = frames[i] + (frames[i+1] - frames[i]) * (cursor - Float(i))
        cursor += rate
        let period = Float(frames.count - 1)
        if cursor >= period { cursor -= period }
        return value
    }
}
