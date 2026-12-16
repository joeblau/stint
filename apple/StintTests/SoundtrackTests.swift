import AVFoundation
import XCTest
@testable import Stint

@MainActor
final class SoundtrackTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suiteName: String!
    private var root: URL!
    private var storage: URL { root.appendingPathComponent("Soundtrack", isDirectory: true) }

    override func setUp() async throws {
        suiteName = "SoundtrackTests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        root = FileManager.default.temporaryDirectory.appendingPathComponent(suiteName, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: root)
    }

    private func makeSoundtrack(_ output: FakeOutput? = nil, score: URL? = nil) -> Soundtrack {
        Soundtrack(output: output ?? FakeOutput(), defaults: defaults, directory: storage, scoreURL: score)
    }

    private func chosenFile(_ name: String = "Theme.m4a") throws -> URL {
        let url = root.appendingPathComponent(name)
        try Data("audio".utf8).write(to: url)
        return url
    }

    func testStaysSilentWithoutAFile() {
        let output = FakeOutput()
        let soundtrack = makeSoundtrack(output)
        soundtrack.isEnabled = true
        soundtrack.update(wantsMusic: true)
        XCTAssertFalse(soundtrack.isPlaying)
        XCTAssertEqual(output.calls, [])
    }

    func testScorePlaysOnlyOutsideRaceAndResumesWithoutReloading() throws {
        let output = FakeOutput()
        let score = try chosenFile("StintGrid.mid")
        let soundtrack = makeSoundtrack(output, score: score)
        XCTAssertTrue(soundtrack.isEnabled)
        XCTAssertFalse(soundtrack.isPlaying)
        XCTAssertTrue(output.calls.isEmpty)
        soundtrack.update(wantsMusic: true)
        soundtrack.update(wantsMusic: true)
        soundtrack.prepareForRace()
        soundtrack.update(wantsMusic: false)
        XCTAssertFalse(soundtrack.isPlaying)
        soundtrack.update(wantsMusic: false)
        soundtrack.update(wantsMusic: true)
        XCTAssertEqual(output.calls, [.load("StintGrid.mid"), .play, .fade, .pause, .play])
        soundtrack.isEnabled = false
        let nextLaunch = makeSoundtrack(score: score)
        nextLaunch.update(wantsMusic: true)
        XCTAssertFalse(nextLaunch.isPlaying)
    }

    func testCustomMusicOverridesTheScoreAndRemovalRestoresIt() throws {
        let output = FakeOutput()
        let score = try chosenFile("StintGrid.mid")
        let soundtrack = makeSoundtrack(output, score: score)
        soundtrack.update(wantsMusic: true)
        try soundtrack.importTrack(from: chosenFile())
        XCTAssertEqual(makeSoundtrack(score: score).trackName, "Theme")
        soundtrack.removeTrack()
        XCTAssertTrue(soundtrack.isPlaying)
        XCTAssertNil(soundtrack.customTrack)
        XCTAssertTrue(FileManager.default.fileExists(atPath: score.path))
        XCTAssertEqual(Array(output.calls.suffix(3)), [.unload, .load("StintGrid.mid"), .play])
    }

    func testChoosingAFileCopiesItAndPlaysAwayFromTheRace() throws {
        let output = FakeOutput()
        let soundtrack = makeSoundtrack(output)
        soundtrack.update(wantsMusic: true)
        soundtrack.importTrack(from: try chosenFile())
        XCTAssertEqual(soundtrack.trackName, "Theme")
        XCTAssertTrue(soundtrack.isEnabled)
        XCTAssertTrue(soundtrack.isPlaying)
        XCTAssertTrue(FileManager.default.fileExists(atPath: storage.appendingPathComponent("Theme.m4a").path))

        soundtrack.update(wantsMusic: false)
        XCTAssertFalse(soundtrack.isPlaying)
        soundtrack.update(wantsMusic: true)
        XCTAssertTrue(soundtrack.isPlaying)
        XCTAssertEqual(output.calls, [.load("m4a"), .play, .pause, .play])
    }

    func testRemembersTheFileAndSettingAcrossLaunches() throws {
        makeSoundtrack().importTrack(from: try chosenFile())
        let output = FakeOutput()
        let relaunched = makeSoundtrack(output)
        XCTAssertEqual(relaunched.trackName, "Theme")
        XCTAssertTrue(relaunched.isEnabled)
        relaunched.update(wantsMusic: true)
        XCTAssertEqual(output.calls, [.load("Theme.m4a"), .play])

        relaunched.isEnabled = false
        XCTAssertFalse(makeSoundtrack().isEnabled)
    }

    func testChoosingAnotherFileReplacesTheFirst() throws {
        let soundtrack = makeSoundtrack()
        soundtrack.importTrack(from: try chosenFile("Theme.m4a"))
        soundtrack.importTrack(from: try chosenFile("Grid.mp3"))
        XCTAssertEqual(soundtrack.trackName, "Grid")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: storage.path), ["Grid.mp3"])
    }

    func testRemovingTheFileStopsAndDeletesIt() throws {
        let output = FakeOutput()
        let soundtrack = makeSoundtrack(output)
        soundtrack.update(wantsMusic: true)
        soundtrack.importTrack(from: try chosenFile())
        soundtrack.removeTrack()
        XCTAssertFalse(soundtrack.isPlaying)
        XCTAssertFalse(soundtrack.isEnabled)
        XCTAssertNil(soundtrack.trackName)
        XCTAssertEqual(output.calls.last, .unload)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: storage.path).isEmpty)
    }

    func testUnplayableFileIsRejectedWithAnExplanation() throws {
        let soundtrack = makeSoundtrack(FakeOutput(rejects: true))
        soundtrack.update(wantsMusic: true)
        soundtrack.importTrack(from: try chosenFile("Protected.m4p"))
        XCTAssertNil(soundtrack.trackName)
        XCTAssertFalse(soundtrack.isEnabled)
        XCTAssertFalse(soundtrack.isPlaying)
        XCTAssertTrue(soundtrack.error?.contains("Protected.m4p") == true)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: storage.path).isEmpty)
    }

    func testFilePlayerLoadsRealAudioAndRejectsOtherFiles() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_410))
        buffer.frameLength = 4_410
        let wav = root.appendingPathComponent("Tone.wav")
        try AVAudioFile(forWriting: wav, settings: format.settings).write(from: buffer)
        let player = LoopingFilePlayer()
        XCTAssertNoThrow(try player.load(wav))
        player.unload()
        XCTAssertThrowsError(try player.load(try chosenFile("NotAudio.m4a")))
    }

    func testScoreRendersNotesAndAllTracksLoopTogether() throws {
        let url = try XCTUnwrap(Soundtrack.bundledScore, "The app must bundle the MIDI score.")
        let score = try MIDIScore(url: url)
        XCTAssertFalse(score.sequencer.tracks.isEmpty)
        for track in score.sequencer.tracks {
            XCTAssertTrue(track.isLoopingEnabled)
            XCTAssertEqual(track.loopRange.length, score.length)
            XCTAssertTrue(track.destinationAudioUnit is AVAudioUnitSampler)
        }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024))
        try score.engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: buffer.frameCapacity)
        try score.play()
        var peak: Float = 0
        for _ in 0..<350 {
            let result = try score.engine.renderOffline(buffer.frameCapacity, to: buffer)
            guard result == .success else { continue }
            let samples = try XCTUnwrap(buffer.floatChannelData?[0])
            for frame in 0..<Int(buffer.frameLength) { peak = max(peak, abs(samples[frame])) }
        }
        score.pause()
        XCTAssertGreaterThan(peak, 0.001)
        XCTAssertLessThan(peak, 1)
        XCTAssertFalse(score.engine.isRunning)
        let pausedAt = score.sequencer.currentPositionInSeconds
        XCTAssertGreaterThan(pausedAt, 1)
        try score.play()
        for _ in 0..<12 {
            _ = try score.engine.renderOffline(buffer.frameCapacity, to: buffer)
        }
        XCTAssertGreaterThan(score.sequencer.currentPositionInSeconds, pausedAt)
        score.stop()
        XCTAssertFalse(score.sequencer.isPlaying)
    }

    func testResumingMidNotePreservesTheSustainedVoice() throws {
        let score = try MIDIScore(url: XCTUnwrap(Soundtrack.bundledScore))
        defer { score.stop() }
        // The third preset in StintGrid is the lead instrument.
        let lead = try XCTUnwrap(score.sequencer.tracks.dropFirst(2).first)
        for track in score.sequencer.tracks {
            track.isMuted = track !== lead
        }
        lead.clearEvents(in: AVBeatRange(start: 0, length: 12))
        lead.addEvent(AVMIDINoteEvent(channel: 2, key: 62, velocity: 96, duration: 9), at: 0.1)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024))
        try score.engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: buffer.frameCapacity)
        try score.play()
        for _ in 0..<50 {
            _ = try score.engine.renderOffline(buffer.frameCapacity, to: buffer)
        }
        score.pause()
        XCTAssertFalse(score.engine.isRunning)
        try score.play()
        // Let any reverb from before the pause decay. Only the original note
        // should be audible here, with no new note-on to hide an early cutoff.
        for _ in 0..<95 {
            _ = try score.engine.renderOffline(buffer.frameCapacity, to: buffer)
        }
        let samples = try XCTUnwrap(buffer.floatChannelData?[0])
        let peak = UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)).map(abs).max() ?? 0
        XCTAssertGreaterThan(peak, 0.005)
    }
}

@MainActor
private final class FakeOutput: SoundtrackOutput {
    enum Call: Equatable { case load(String), play, fade, pause, unload }
    private(set) var calls: [Call] = []
    private let rejects: Bool

    init(rejects: Bool = false) { self.rejects = rejects }

    func load(_ url: URL) throws {
        if rejects { throw CocoaError(.fileReadCorruptFile) }
        calls.append(.load(url.lastPathComponent.hasPrefix(".") ? url.pathExtension : url.lastPathComponent))
    }
    func play() { calls.append(.play) }
    func fadeOut() { calls.append(.fade) }
    func pause() { calls.append(.pause) }
    func unload() { calls.append(.unload) }
}
