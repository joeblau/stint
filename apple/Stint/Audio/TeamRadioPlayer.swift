import AVFoundation
import Foundation
import Observation

/// Plays offline bundled FIA team radio audio (`.stintpack/audio/`) with optional
/// remote streaming fallback only when no local file exists in the pack.
@MainActor @Observable
final class TeamRadioPlayer: NSObject, AVAudioPlayerDelegate {
    private(set) var playingClipID: String?
    private(set) var isPlaying = false
    private(set) var progress: Double = 0
    private(set) var duration: Double = 0
    var autoPlayFollowed = false
    var lastError: String?

    /// Indicates an in-flight remote download before playback starts.
    var isLoading: Bool { playingClipID != nil && !isPlaying }

    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var loadTask: Task<Void, Never>?
    @ObservationIgnored private var autoPlayedClipIDs: Set<String> = []
    @ObservationIgnored private var remoteAudioCache: [String: Data] = [:]
    @ObservationIgnored private var playbackToken: UInt64 = 0
    @ObservationIgnored private let urlSession: URLSession

    private static let pollInterval: Duration = .nanoseconds(66_666_667) // 15 Hz
    private static let maxCachedRemoteClips = 24

    override init() {
        self.urlSession = .shared
        super.init()
    }

    init(urlSession: URLSession) {
        self.urlSession = urlSession
        super.init()
    }

    deinit {
        pollTask?.cancel()
        loadTask?.cancel()
        player?.delegate = nil
        player?.stop()
    }

    /// Toggles playback for `clip`: stops if `clip.id` is already playing (or loading);
    /// otherwise plays the local bundled audio or falls back to `clip.remoteURL`
    /// only when `localURL == nil`.
    func toggle(clip: TeamRadioClip, localURL: URL?) {
        if playingClipID == clip.id {
            stop()
            return
        }
        play(clip: clip, localURL: localURL)
    }

    /// Plays `clip`, preferring the 100% offline `localURL` from `.stintpack/audio/`
    /// and downloading from `clip.remoteURL` only if `localURL == nil`.
    func play(clip: TeamRadioClip, localURL: URL?) {
        clearPlaybackState(clearError: true)
        playbackToken &+= 1
        let token = playbackToken

        if let localURL {
            startLocalPlayback(clip: clip, fileURL: localURL)
            return
        }

        guard let remoteURL = validatedRemoteURL(from: clip.remoteURL) else {
            lastError = PlaybackError.missingAudioSource.localizedDescription
            return
        }

        let cacheKey = remoteURL.absoluteString
        if let cached = remoteAudioCache[cacheKey] {
            startDataPlayback(clip: clip, data: cached)
            return
        }

        playingClipID = clip.id
        duration = positiveDuration(clip.durationSeconds)
        progress = 0

        loadTask = Task { [weak self] in
            guard let self else { return }
            do {
                let (data, response) = try await self.urlSession.data(from: remoteURL)
                try Task.checkCancellation()
                guard self.playbackToken == token else { return }

                if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    throw PlaybackError.httpStatus(http.statusCode)
                }
                guard !data.isEmpty else {
                    throw PlaybackError.emptyAudio
                }

                self.cacheRemoteAudio(data, forKey: cacheKey)
                self.loadTask = nil
                self.startDataPlayback(clip: clip, data: data)
            } catch is CancellationError {
                return
            } catch {
                guard self.playbackToken == token else { return }
                self.clearPlaybackState(clearError: false)
                self.lastError = error.localizedDescription
            }
        }
    }

    /// Stops playback, cancels any in-flight stream request, and stops progress polling.
    func stop() {
        playbackToken &+= 1
        clearPlaybackState(clearError: true)
    }

    /// Automatically plays `clip` once per clip ID when `autoPlayFollowed` is enabled,
    /// without repeating the same clip ID while scrubbing stays near it.
    func maybeAutoPlay(clip: TeamRadioClip?, localURL: URL?) {
        guard autoPlayFollowed, let clip else { return }
        guard !autoPlayedClipIDs.contains(clip.id) else { return }
        guard playingClipID == nil else { return }

        guard localURL != nil || validatedRemoteURL(from: clip.remoteURL) != nil else {
            autoPlayedClipIDs.insert(clip.id)
            return
        }

        autoPlayedClipIDs.insert(clip.id)
        play(clip: clip, localURL: localURL)
    }

    /// Stops playback and clears played-clip history and remote audio cache when switching races.
    func resetSession() {
        stop()
        autoPlayedClipIDs.removeAll()
        remoteAudioCache.removeAll()
    }

    // MARK: - AVAudioPlayerDelegate

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let finishedPlayerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            guard let self,
                  let activePlayer = self.player,
                  ObjectIdentifier(activePlayer) == finishedPlayerID else {
                return
            }
            self.clearPlaybackState(clearError: flag)
            if !flag {
                self.lastError = PlaybackError.playbackInterrupted.localizedDescription
            }
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let failedPlayerID = ObjectIdentifier(player)
        let message = error?.localizedDescription ?? PlaybackError.decodeFailed.localizedDescription
        Task { @MainActor [weak self] in
            guard let self,
                  let activePlayer = self.player,
                  ObjectIdentifier(activePlayer) == failedPlayerID else {
                return
            }
            self.clearPlaybackState(clearError: false)
            self.lastError = message
        }
    }

    // MARK: - Playback Helpers

    private func startLocalPlayback(clip: TeamRadioClip, fileURL: URL) {
        do {
            try configureAudioSessionIfNeeded()
            let audioPlayer = try AVAudioPlayer(contentsOf: fileURL)
            try beginPlayback(audioPlayer, for: clip)
        } catch {
            clearPlaybackState(clearError: false)
            lastError = error.localizedDescription
        }
    }

    private func startDataPlayback(clip: TeamRadioClip, data: Data) {
        do {
            try configureAudioSessionIfNeeded()
            let audioPlayer: AVAudioPlayer
            do {
                audioPlayer = try AVAudioPlayer(data: data)
            } catch {
                // OpenF1 team radio streams are MP3; retry with an explicit type hint if sniffing fails.
                audioPlayer = try AVAudioPlayer(data: data, fileTypeHint: AVFileType.mp3.rawValue)
            }
            try beginPlayback(audioPlayer, for: clip)
        } catch {
            clearPlaybackState(clearError: false)
            lastError = error.localizedDescription
        }
    }

    private func beginPlayback(_ audioPlayer: AVAudioPlayer, for clip: TeamRadioClip) throws {
        audioPlayer.delegate = self
        audioPlayer.prepareToPlay()
        guard audioPlayer.play() else {
            throw PlaybackError.failedToStart
        }

        player = audioPlayer
        playingClipID = clip.id
        duration = audioPlayer.duration > 0 ? audioPlayer.duration : positiveDuration(clip.durationSeconds)
        progress = 0
        isPlaying = true
        lastError = nil
        startPolling()
    }

    private func configureAudioSessionIfNeeded() throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, options: [.mixWithOthers])
        try session.setActive(true)
        #endif
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: Self.pollInterval)
                } catch {
                    return
                }
                guard let self, self.isPlaying, let activePlayer = self.player else { return }
                let total = activePlayer.duration
                if total > 0 {
                    self.duration = total
                    self.progress = min(1, max(0, activePlayer.currentTime / total))
                }
                if !activePlayer.isPlaying {
                    self.clearPlaybackState(clearError: true)
                    return
                }
            }
        }
    }

    private func clearPlaybackState(clearError: Bool) {
        loadTask?.cancel()
        loadTask = nil
        pollTask?.cancel()
        pollTask = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        isPlaying = false
        playingClipID = nil
        progress = 0
        duration = 0
        if clearError {
            lastError = nil
        }
    }

    private func validatedRemoteURL(from raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            return nil
        }
        return url
    }

    private func positiveDuration(_ value: Double?) -> Double {
        guard let value, value.isFinite, value > 0 else { return 0 }
        return value
    }

    private func cacheRemoteAudio(_ data: Data, forKey key: String) {
        if remoteAudioCache.count >= Self.maxCachedRemoteClips {
            remoteAudioCache.removeAll(keepingCapacity: true)
        }
        remoteAudioCache[key] = data
    }

    private enum PlaybackError: LocalizedError {
        case missingAudioSource
        case httpStatus(Int)
        case emptyAudio
        case failedToStart
        case playbackInterrupted
        case decodeFailed

        var errorDescription: String? {
            switch self {
            case .missingAudioSource:
                return "No audio source is available for this team radio clip."
            case .httpStatus(let code):
                return "Unable to stream team radio audio (HTTP \(code))."
            case .emptyAudio:
                return "Team radio stream returned empty audio data."
            case .failedToStart:
                return "Unable to start team radio audio playback."
            case .playbackInterrupted:
                return "Team radio playback did not complete."
            case .decodeFailed:
                return "Unable to decode team radio audio."
            }
        }
    }
}
