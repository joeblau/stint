import AVFoundation
import Foundation
import Observation

/// Calendar, welcome and loading music. An imported file overrides the built-in score.
@MainActor @Observable
final class Soundtrack {
    var isEnabled: Bool {
        didSet {
            guard isEnabled != oldValue else { return }
            defaults.set(isEnabled, forKey: Self.defaultsKey)
            sync()
        }
    }
    private(set) var isPlaying = false
    var error: String?

    private(set) var customTrack: URL?
    let scoreURL: URL?
    var hasTrack: Bool { customTrack != nil || scoreURL != nil }
    var trackName: String? {
        customTrack?.deletingPathExtension().lastPathComponent ?? (scoreURL == nil ? nil : "Stint score")
    }

    @ObservationIgnored private var wantsMusic = false
    @ObservationIgnored private var loaded = false
    @ObservationIgnored private let output: SoundtrackOutput
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let directory: URL

    static let defaultsKey = "soundtrack"
    nonisolated static var bundledScore: URL? { Bundle.main.url(forResource: "StintGrid", withExtension: "mid") }

    init(output: SoundtrackOutput? = nil, defaults: UserDefaults = .standard, directory: URL? = nil,
         scoreURL: URL? = Soundtrack.bundledScore) {
        self.output = output ?? LoopingFilePlayer()
        self.defaults = defaults
        self.scoreURL = scoreURL
        let directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Stint/Soundtrack", isDirectory: true)
        self.directory = directory
        let saved = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil,
                                                                  options: .skipsHiddenFiles).first
        customTrack = saved
        isEnabled = (saved != nil || scoreURL != nil) && (defaults.object(forKey: Self.defaultsKey) as? Bool ?? true)
    }

    func update(wantsMusic: Bool) {
        guard wantsMusic != self.wantsMusic else { return }
        self.wantsMusic = wantsMusic
        sync()
    }

    /// Start the fade during the final camera dissolve. Always pause synchronously
    /// at the race boundary even if a frame was dropped or motion was reduced.
    func prepareForRace() {
        if isPlaying { output.fadeOut() }
    }

    func importTrack(from source: URL) {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        let destination = directory.appendingPathComponent(source.lastPathComponent)
        let staging = directory.appendingPathComponent(".\(UUID().uuidString).\(source.pathExtension)")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: source, to: staging)
            defer { try? FileManager.default.removeItem(at: staging) }
            try output.load(staging)
            if FileManager.default.fileExists(atPath: destination.path) {
                _ = try FileManager.default.replaceItemAt(destination, withItemAt: staging)
            } else {
                try FileManager.default.moveItem(at: staging, to: destination)
            }
            if let customTrack, customTrack != destination { try? FileManager.default.removeItem(at: customTrack) }
            customTrack = destination
            loaded = true
            isPlaying = false
            isEnabled = true
            sync()
        } catch {
            output.unload()
            isPlaying = false
            loaded = false
            self.error = Self.unplayable(source)
            sync()
        }
    }

    func removeTrack() {
        guard let customTrack else { return }
        do {
            try FileManager.default.removeItem(at: customTrack)
        } catch {
            self.error = error.localizedDescription
            return
        }
        output.unload()
        loaded = false
        isPlaying = false
        self.customTrack = nil
        if scoreURL == nil { isEnabled = false }
        sync()
    }

    private func sync() {
        guard isEnabled && wantsMusic, let url = customTrack ?? scoreURL else {
            if isPlaying { output.pause() }
            isPlaying = false
            return
        }
        guard !isPlaying else { return }
        do {
            if !loaded { try output.load(url); loaded = true }
            try output.play()
            isPlaying = true
        } catch {
            self.error = customTrack == nil ? "The Stint score couldn’t start. \(error.localizedDescription)" : Self.unplayable(url)
            isEnabled = false
        }
    }

    private static func unplayable(_ url: URL) -> String {
        "Stint can't play “\(url.lastPathComponent)”. Choose an unprotected audio file such as M4A, MP3 or WAV."
    }
}

@MainActor protocol SoundtrackOutput: AnyObject {
    func load(_ url: URL) throws
    func play() throws
    func fadeOut()
    func pause()
    func unload()
}

@MainActor final class LoopingFilePlayer: SoundtrackOutput {
    private var player: AVAudioPlayer?
    private var score: MIDIScore?
    private var fadeTask: Task<Void, Never>?

    func load(_ url: URL) throws {
        if url.pathExtension.lowercased() == "mid" {
            let score = try MIDIScore(url: url)
            unload()
            self.score = score
        } else {
            let player = try AVAudioPlayer(contentsOf: url)
            player.numberOfLoops = -1
            player.volume = 0
            guard player.prepareToPlay() else { throw CocoaError(.fileReadCorruptFile) }
            unload()
            self.player = player
        }
    }

    func play() throws {
        #if os(iOS)
        try AVAudioSession.sharedInstance().setCategory(.ambient)
        try AVAudioSession.sharedInstance().setActive(true)
        #endif
        if let score {
            score.engine.mainMixerNode.outputVolume = 0
            try score.play()
            ramp(to: 0.65, duration: 0.55)
        } else if let player, player.play() {
            player.setVolume(1, fadeDuration: 0.55)
        } else {
            throw CocoaError(.fileReadCorruptFile)
        }
    }

    func fadeOut() {
        player?.setVolume(0, fadeDuration: 0.3)
        ramp(to: 0, duration: 0.3)
    }

    private func ramp(to target: Float, duration: Double) {
        guard let mixer = score?.engine.mainMixerNode else { return }
        fadeTask?.cancel()
        let start = mixer.outputVolume
        fadeTask = Task {
            let clock = ContinuousClock()
            let began = clock.now
            while !Task.isCancelled {
                let fraction = min(1, (clock.now - began) / .seconds(duration))
                mixer.outputVolume = start + (target - start) * Float(fraction)
                if fraction == 1 { return }
                try? await Task.sleep(for: .milliseconds(10))
            }
        }
    }

    func pause() {
        fadeTask?.cancel()
        fadeTask = nil
        player?.pause()
        player?.volume = 0
        score?.pause()
    }

    func unload() {
        pause()
        score?.stop()
        player = nil
        score = nil
    }
}
