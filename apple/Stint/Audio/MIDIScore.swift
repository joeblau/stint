import AVFAudio
import Foundation

/// Each track plays a different preset in the adjacent SoundFont. One transport
/// and loop range keep the instruments together even when a part ends early.
@MainActor
final class MIDIScore {
    let engine = AVAudioEngine()
    let sequencer: AVAudioSequencer
    let length: AVMusicTimeStamp

    init(url: URL) throws {
        let bank = url.deletingPathExtension().appendingPathExtension("sf2")
        let sequence = AVAudioSequencer(audioEngine: engine)
        try sequence.load(from: url, options: [])
        let tracks = sequence.tracks
        guard let end = tracks.map(\.lengthInBeats).max(), end.isFinite, end > 0 else {
            throw CocoaError(.fileReadCorruptFile)
        }
        length = end
        sequencer = sequence

        let room = AVAudioUnitReverb()
        room.loadFactoryPreset(.mediumHall)
        room.wetDryMix = 13
        let bus = AVAudioMixerNode()
        engine.attach(bus)
        engine.attach(room)
        try connect(bus, to: room)
        try connect(room, to: engine.mainMixerNode)

        for (index, track) in tracks.enumerated() {
            guard let preset = UInt8(exactly: index) else { throw CocoaError(.fileReadCorruptFile) }
            let instrument = AVAudioUnitSampler()
            engine.attach(instrument)
            try connect(instrument, to: bus)
            try instrument.loadSoundBankInstrument(at: bank, program: preset,
                                                   bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB),
                                                   bankLSB: UInt8(kAUSampler_DefaultBankLSB))
            track.destinationAudioUnit = instrument
            track.loopRange = AVBeatRange(start: 0, length: end)
            track.numberOfLoops = AVMusicTrackLoopCount.forever.rawValue
            track.isLoopingEnabled = true
        }
    }

    private func connect(_ node: AVAudioNode, to destination: AVAudioNode) throws {
        if #available(macOS 27, iOS 27, *) {
            try engine.connectNode(node, to: destination, format: nil)
        } else {
            engine.connect(node, to: destination, format: nil)
        }
    }

    func play() throws {
        if !engine.isRunning { try engine.start() }
        guard !sequencer.isPlaying else { return }
        do {
            try sequencer.start()
        } catch {
            engine.pause()
            throw error
        }
    }

    func pause() {
        // The sequencer follows the engine's sample clock. Stopping it sends
        // note-offs and drops held voices on resume until their next attack.
        engine.pause()
    }

    func stop() {
        sequencer.stop()
        engine.stop()
    }
}
