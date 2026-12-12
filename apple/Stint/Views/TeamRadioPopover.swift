import SwiftUI

/// Chat-style pit-wall team radio popover displaying clips as-of `currentTime`,
/// preferring offline bundled `.stintpack/audio/` playback.
struct TeamRadioPopover: View {
    let clips: [TeamRadioClip]
    let totalClipCount: Int
    let selectedDriverID: String?
    let currentTime: Double
    let packLocked: Bool
    let player: TeamRadioPlayer
    let audioURL: (TeamRadioClip) -> URL?
    let onSeek: (Double) -> Void
    let onSelectDriver: (String) -> Void

    private enum Filter: Hashable {
        case all
        case selected
    }

    @State private var filter: Filter = .all
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var visibleClips: [TeamRadioClip] {
        guard filter == .selected, let selectedDriverID else { return clips }
        return clips.filter { $0.driverID == selectedDriverID }
    }

    private var offlineAccentColor: Color {
        colorScheme == .dark ? StintPalette.telemetryActive : Color(hex: "#16804A")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header

            if selectedDriverID != nil {
                Picker("Radio filter", selection: $filter) {
                    Text("All (\(clips.count))").tag(Filter.all)
                    Text("Selected").tag(Filter.selected)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .accessibilityIdentifier("team-radio-filter")
            }

            if let error = player.lastError {
                errorBanner(error)
            }

            if visibleClips.isEmpty {
                emptyState
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                chatList
            }
        }
        .padding(18)
        .frame(width: 340, height: 420)
        .onChange(of: selectedDriverID) {
            if selectedDriverID == nil && filter == .selected {
                filter = .all
            }
        }
        .accessibilityIdentifier("team-radio-popover")
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 8) {
            Text("Team Radio")
                .font(.headline)
                .lineLimit(1)

            liveWaveformBadge

            Spacer(minLength: 4)

            Button {
                player.autoPlayFollowed.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: player.autoPlayFollowed
                        ? "dot.radiowaves.left.and.right"
                        : "antenna.radiowaves.left.and.right")
                        .font(.system(size: 10, weight: .semibold))
                    Text("Auto-play")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(player.autoPlayFollowed ? StintPalette.white : Color.primary)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(
                    player.autoPlayFollowed ? StintPalette.red : Color.primary.opacity(0.08),
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        Color.primary.opacity(player.autoPlayFollowed ? 0 : 0.14),
                        lineWidth: 1
                    )
                )
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help(player.autoPlayFollowed
                ? "Stop auto-playing radio calls for the followed driver"
                : "Auto-play radio calls for the followed driver during replay")
            .accessibilityLabel("Auto-play team radio")
            .accessibilityValue(player.autoPlayFollowed ? "On" : "Off")
            .accessibilityAddTraits(player.autoPlayFollowed ? .isSelected : [])
            .accessibilityIdentifier("team-radio-autoplay")
        }
    }

    private var liveWaveformBadge: some View {
        let isLive = player.isPlaying || player.isLoading
        let labelText: String = {
            if player.isPlaying { return "LIVE" }
            if player.isLoading { return "SYNC" }
            if packLocked && totalClipCount > 0 { return "PACK" }
            if totalClipCount > 0 { return "\(totalClipCount)" }
            return "FIA"
        }()

        let foreground: Color = {
            if isLive { return StintPalette.white }
            if packLocked && totalClipCount > 0 { return offlineAccentColor }
            return .secondary
        }()

        let background: Color = {
            if isLive { return StintPalette.red }
            if packLocked && totalClipCount > 0 { return offlineAccentColor.opacity(0.16) }
            return Color.primary.opacity(0.08)
        }()

        return HStack(spacing: 4) {
            Image(systemName: "waveform")
                .font(.system(size: 9, weight: .bold))
                .symbolEffect(.variableColor.iterative, isActive: player.isPlaying && !reduceMotion)
            Text(labelText)
                .font(.system(size: 9, weight: .bold, design: .rounded))
                .tracking(0.6)
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(background, in: Capsule())
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(player.isPlaying ? "Radio playing live" : "Team radio status \(labelText)")
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(StintPalette.red)
            Text(message)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button {
                player.lastError = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 18, height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss audio error")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(StintPalette.red.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(StintPalette.red.opacity(0.3), lineWidth: 1)
        )
    }

    // MARK: - Chat List

    private var chatList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 10) {
                    ForEach(visibleClips) { clip in
                        radioBubble(for: clip)
                            .id(clip.id)
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollIndicators(.hidden)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onAppear {
                scrollToLatest(with: proxy, animated: false)
            }
            .onChange(of: visibleClips.last?.id) {
                scrollToLatest(with: proxy, animated: !reduceMotion)
            }
            .onChange(of: filter) {
                scrollToLatest(with: proxy, animated: false)
            }
        }
    }

    private func scrollToLatest(with proxy: ScrollViewProxy, animated: Bool) {
        guard let latestID = visibleClips.last?.id else { return }
        if animated {
            withAnimation(.easeOut(duration: 0.25)) {
                proxy.scrollTo(latestID, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(latestID, anchor: .bottom)
        }
    }

    // MARK: - Radio Bubble

    private func radioBubble(for clip: TeamRadioClip) -> some View {
        let localURL = audioURL(clip)
        let isOfflinePack = localURL != nil
        let isActive = player.playingClipID == clip.id
        let clipProgress = isActive ? min(1, max(0, player.progress)) : 0
        let hasAudio = isOfflinePack || Self.hasRemoteURL(clip.remoteURL)
        let teamHex = Self.normalizedHex(clip.teamColor)
        let teamColor = Color(hex: teamHex)
        let isSelectedDriver = clip.driverID == selectedDriverID

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Button {
                    onSelectDriver(clip.driverID)
                } label: {
                    HStack(spacing: 4) {
                        Text(clip.driverID)
                            .font(.system(size: 10, weight: .black, design: .rounded))
                        Text("#\(clip.driverNumber)")
                            .font(.system(size: 9, weight: .bold, design: .monospaced))
                            .opacity(0.85)
                    }
                    .foregroundStyle(Self.contrastInk(forHex: teamHex))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(teamColor, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .help("Select \(clip.driverName)")
                .accessibilityLabel("Select \(clip.driverName), car number \(clip.driverNumber)")
                .accessibilityIdentifier("radio-driver-\(clip.id)")

                Text(clip.driverName)
                    .font(.system(size: 12, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                Button {
                    onSeek(clip.time)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "clock")
                            .font(.system(size: 9, weight: .semibold))
                        Text(Self.timestamp(clip.time))
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.08), in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .help("Seek replay to \(Self.timestamp(clip.time))")
                .accessibilityLabel("Seek replay to \(Self.timestamp(clip.time))")
                .accessibilityIdentifier("radio-seek-\(clip.id)")
            }

            if let transcript = Self.cleanedTranscript(clip.transcript) {
                Text(transcript)
                    .font(.system(size: 12))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text("Pit wall transmission · \(durationCaption(for: clip, isActive: isActive))")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(spacing: 8) {
                Button {
                    player.toggle(clip: clip, localURL: localURL)
                } label: {
                    Image(systemName: isActive ? "stop.fill" : "play.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(isActive ? StintPalette.white : Color.primary)
                        .frame(width: 26, height: 26)
                        .background(
                            isActive ? StintPalette.red : Color.primary.opacity(0.12),
                            in: Circle()
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!hasAudio)
                .opacity(hasAudio ? 1 : 0.4)
                .help(isActive ? "Stop team radio" : "Play team radio")
                .accessibilityLabel(isActive ? "Stop \(clip.driverName) radio" : "Play \(clip.driverName) radio")
                .accessibilityIdentifier("radio-play-\(clip.id)")

                if isActive {
                    LiveEqualizerBars(isPlaying: player.isPlaying, reduceMotion: reduceMotion)
                        .frame(width: 22, height: 14)
                        .accessibilityHidden(true)
                }

                GeometryReader { proxy in
                    let fillWidth = proxy.size.width * clipProgress
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.12))
                        if clipProgress > 0 {
                            Capsule()
                                .fill(isActive ? StintPalette.red : teamColor)
                                .frame(width: max(4, fillWidth))
                        }
                    }
                }
                .frame(height: 4)

                sourceBadge(isOfflinePack: isOfflinePack)
            }
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 13)
                .fill(Color.primary.opacity(isActive ? 0.11 : 0.06))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 13)
                .strokeBorder(
                    isActive
                        ? StintPalette.red.opacity(0.55)
                        : (isSelectedDriver ? teamColor.opacity(0.45) : Color.primary.opacity(0.10)),
                    lineWidth: isActive ? 1.25 : 1
                )
        )
    }

    private func sourceBadge(isOfflinePack: Bool) -> some View {
        HStack(spacing: 3) {
            Image(systemName: isOfflinePack
                ? (packLocked ? "lock.fill" : "internaldrive.fill")
                : "antenna.radiowaves.left.and.right")
                .font(.system(size: 8, weight: .bold))
            Text(isOfflinePack ? "Pack Audio" : "Stream")
                .font(.system(size: 9, weight: .semibold))
        }
        .foregroundStyle(isOfflinePack ? offlineAccentColor : .secondary)
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(
            isOfflinePack ? offlineAccentColor.opacity(0.16) : Color.primary.opacity(0.08),
            in: Capsule()
        )
        .fixedSize()
    }

    // MARK: - Empty State

    private var emptyState: some View {
        VStack(spacing: 10) {
            Image(systemName: totalClipCount == 0 ? "antenna.radiowaves.left.and.right" : "waveform")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(totalClipCount == 0 ? .secondary : StintPalette.red)
                .frame(width: 48, height: 48)
                .background(Color.primary.opacity(0.07), in: Circle())

            if totalClipCount == 0 {
                Text("Team Radio")
                    .font(.system(size: 13, weight: .bold))
                Text("Download a Race Pack from the Calendar to unlock real FIA team radio")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 12)
            } else if clips.isEmpty {
                Text("Pit Wall Quiet")
                    .font(.system(size: 13, weight: .bold))
                Text("No radio calls yet at \(Self.timestamp(currentTime)) — scrub forward or play")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 12)
                Text("\(totalClipCount) \(totalClipCount == 1 ? "call" : "calls") in this Race Pack")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary.opacity(0.8))
            } else {
                Text("No Calls for \(selectedDriverID ?? "Driver")")
                    .font(.system(size: 13, weight: .bold))
                Text("No radio calls yet at \(Self.timestamp(currentTime)) — scrub forward or play")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 12)
                Button {
                    filter = .all
                } label: {
                    Text("Show All (\(clips.count))")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(StintPalette.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(StintPalette.red, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 2)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("team-radio-empty")
    }

    // MARK: - Formatting & Color Helpers

    private func durationCaption(for clip: TeamRadioClip, isActive: Bool) -> String {
        let seconds: Double?
        if isActive, player.duration > 0 {
            seconds = player.duration
        } else if let clipDuration = clip.durationSeconds, clipDuration.isFinite, clipDuration > 0 {
            seconds = clipDuration
        } else {
            seconds = nil
        }

        guard let seconds else { return "audio" }
        let rounded = max(1, Int(seconds.rounded()))
        if rounded >= 60 {
            return String(format: "%d:%02d", rounded / 60, rounded % 60)
        }
        return "\(rounded)s"
    }

    private static func timestamp(_ time: Double) -> String {
        let clamped = time.isFinite ? max(0, time) : 0
        let totalSeconds = Int(clamped)
        return String(format: "%02d:%02d", totalSeconds / 60, totalSeconds % 60)
    }

    private static func cleanedTranscript(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func hasRemoteURL(_ raw: String?) -> Bool {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased() else {
            return false
        }
        return scheme == "https" || scheme == "http"
    }

    private static func normalizedHex(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return StintPalette.pitGrayHex }
        return trimmed.hasPrefix("#") ? trimmed : "#\(trimmed)"
    }

    private static func contrastInk(forHex hex: String) -> Color {
        let clean = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        guard let rgb = UInt32(clean, radix: 16) else { return StintPalette.white }
        let red = Double((rgb >> 16) & 0xFF) / 255.0
        let green = Double((rgb >> 8) & 0xFF) / 255.0
        let blue = Double(rgb & 0xFF) / 255.0
        let luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
        return luminance > 0.6 ? StintPalette.trackBlack : StintPalette.white
    }
}

// MARK: - Live 5-Bar Equalizer

private struct LiveEqualizerBars: View {
    let isPlaying: Bool
    let reduceMotion: Bool

    private static let frequencies: [Double] = [7.4, 10.2, 13.0, 9.1, 11.7]
    private static let phases: [Double] = [0.0, 1.3, 2.6, 0.7, 3.8]
    private static let staticLevels: [CGFloat] = [0.38, 0.74, 1.0, 0.64, 0.42]

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 24.0, paused: !isPlaying || reduceMotion)) { timeline in
            let elapsed = timeline.date.timeIntervalSinceReferenceDate
            HStack(alignment: .center, spacing: 2) {
                ForEach(0..<5, id: \.self) { index in
                    let level = barLevel(at: index, elapsed: elapsed)
                    Capsule()
                        .fill(StintPalette.red)
                        .frame(width: 2.5, height: max(3, 14 * level))
                }
            }
        }
    }

    private func barLevel(at index: Int, elapsed: Double) -> CGFloat {
        guard isPlaying, !reduceMotion else {
            return Self.staticLevels[index]
        }
        let primary = sin(elapsed * Self.frequencies[index] + Self.phases[index])
        let harmonic = sin(elapsed * Self.frequencies[index] * 0.55 + Self.phases[index] * 1.7)
        let normalized = 0.22 + 0.78 * (0.5 + 0.35 * primary + 0.15 * harmonic)
        return CGFloat(min(1, max(0.2, normalized)))
    }
}
