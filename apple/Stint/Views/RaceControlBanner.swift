import SwiftUI

/// Broadcast-style Race Control pill displayed beneath the top mode tabs.
/// Renders `EmptyView()` under green flag conditions when there is no recent FIA message.
struct RaceControlBanner: View {
    let trackState: TrackFlagState
    let sectorYellows: Set<Int>
    let latestMessage: RaceControlEvent?
    let onTap: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @ViewBuilder
    var body: some View {
        if trackState != .green || latestMessage != nil {
            Button(action: onTap) {
                bannerPill
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help("Open Race Pack Inspector")
            .accessibilityLabel(accessibilityLabel)
            .accessibilityHint("Opens the Race Pack Inspector.")
            .accessibilityIdentifier("race-control-banner")
            .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: trackState)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: sectorYellows)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: latestMessage?.id)
        } else {
            EmptyView()
        }
    }

    @ViewBuilder
    private var bannerPill: some View {
        if trackState != .green {
            alertFlagPill
        } else if let message = latestMessage {
            stewardMessagePill(for: message)
        }
    }

    private var alertFlagPill: some View {
        let style = RaceControlStyle.bannerPresentation(for: trackState, sectorYellows: sectorYellows)
        let detail = RaceControlStyle.supplementaryDetail(for: latestMessage, trackState: trackState)

        return HStack(spacing: 7) {
            if trackState == .chequered {
                ChequeredMotif()
            } else {
                Image(systemName: style.symbol)
                    .font(.system(size: 11, weight: .bold))
            }

            if let shortCode = style.shortCode {
                Text(shortCode)
                    .font(.system(size: 9, weight: .black, design: .rounded))
                    .tracking(0.8)
                    .foregroundStyle(style.background)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(style.foreground, in: Capsule())
            }

            Text(style.title)
                .font(.system(size: 11, weight: .heavy, design: .rounded))
                .tracking(0.9)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)

            if let detail {
                Capsule()
                    .fill(style.foreground.opacity(0.32))
                    .frame(width: 1, height: 11)
                Text(detail)
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .opacity(0.9)
            }

            Image(systemName: "chevron.right")
                .font(.system(size: 9, weight: .bold))
                .opacity(0.65)
        }
        .foregroundStyle(style.foreground)
        .padding(.horizontal, 13)
        .padding(.vertical, 7)
        .frame(maxWidth: 460)
        .background(style.background, in: Capsule())
        .overlay(Capsule().strokeBorder(style.border, lineWidth: style.borderWidth))
        .shadow(color: Color.black.opacity(0.24), radius: 10, y: 4)
    }

    private func stewardMessagePill(for event: RaceControlEvent) -> some View {
        let appearance = RaceControlStyle.appearance(for: event)
        let cleaned = RaceControlStyle.displayText(for: event)

        return HStack(spacing: 7) {
            RaceControlFlagDot(appearance: appearance, size: 7)

            Text(appearance.badge)
                .font(.system(size: 9, weight: .bold, design: .rounded))
                .tracking(0.8)
                .foregroundStyle(appearance.chipForeground)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(appearance.chipBackground, in: Capsule())
                .fixedSize(horizontal: true, vertical: false)

            if let lap = event.lapNumber {
                Text("L\(lap)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: true, vertical: false)
            }

            Text(cleaned)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.tail)

            Image(systemName: "chevron.right")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .frame(maxWidth: 460)
        .glassPanel(in: Capsule())
    }

    private var accessibilityLabel: String {
        if trackState != .green {
            let style = RaceControlStyle.bannerPresentation(for: trackState, sectorYellows: sectorYellows)
            if let detail = RaceControlStyle.supplementaryDetail(for: latestMessage, trackState: trackState) {
                return "Race Control: \(style.title). \(detail)"
            }
            return "Race Control: \(style.title)"
        }
        if let event = latestMessage {
            let lapText = event.lapNumber.map { "Lap \($0). " } ?? ""
            return "Race Control: \(lapText)\(RaceControlStyle.displayText(for: event))"
        }
        return "Race Control"
    }
}

/// Liquid Glass inspector popover for FIA race control messages, overtakes, pack lock verification,
/// bundled stream inventory, and the live as-of speed-trap leaderboard.
struct RacePackPopover: View {
    let manifest: RacePackManifest?
    let extras: RacePackExtras
    let currentTime: Double
    let trackState: TrackFlagState
    let onSeek: (Double) -> Void

    private enum InspectorTab: String, CaseIterable, Identifiable {
        case flags = "Flags & FIA"
        case overtakes = "Overtakes"
        case packLock = "Pack Lock"

        var id: String { rawValue }
    }

    private struct StreamPillItem: Identifiable {
        let id: String
        let label: String
        let included: Bool
    }

    private struct SpeedTrapEntry: Identifiable, Equatable {
        let driverID: String
        let lapNumber: Int
        let time: Double
        let speedKPH: Double

        var id: String { driverID }
    }

    @State private var selectedTab: InspectorTab = .flags

    private static let streamGridColumns = Array(
        repeating: GridItem(.flexible(), spacing: 6),
        count: 4
    )

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            Picker("Race Pack Inspector", selection: $selectedTab) {
                ForEach(InspectorTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .accessibilityIdentifier("race-pack-tabs")

            Group {
                switch selectedTab {
                case .flags:
                    flagsTab
                case .overtakes:
                    overtakesTab
                case .packLock:
                    packLockTab
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .padding(18)
        .frame(width: 360, height: 420)
        .accessibilityIdentifier("race-pack-popover")
    }

    // MARK: - Header

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(manifest?.raceName ?? "Race Control")
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .lineLimit(1)
                Text(headerSubtitle)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            trackStateBadge
        }
    }

    private var headerSubtitle: String {
        let asOf = RaceControlFormatting.timestamp(currentTime)
        if let manifest {
            return "\(manifest.year) Pack · As of \(asOf)"
        }
        return "Simulated · As of \(asOf)"
    }

    private var trackStateBadge: some View {
        let badge = RaceControlStyle.stateChip(for: trackState)
        return HStack(spacing: 5) {
            if trackState == .chequered {
                ChequeredMotif(cellSize: 3)
            } else {
                Circle()
                    .fill(badge.dotColor)
                    .frame(width: 6, height: 6)
            }
            Text(trackState.label.uppercased())
                .font(.system(size: 9, weight: .bold, design: .rounded))
                .tracking(0.7)
                .lineLimit(1)
        }
        .foregroundStyle(badge.foreground)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(badge.background, in: Capsule())
        .fixedSize()
        .accessibilityLabel("Track status: \(trackState.label)")
    }

    // MARK: - Flags & FIA Tab

    private var flagsTab: some View {
        let events = Array(extras.raceControlEvents(upTo: currentTime).reversed())
        return Group {
            if events.isEmpty {
                emptyState(
                    symbol: "flag.slash",
                    title: "No FIA Messages Yet",
                    detail: "Flag changes, steward investigations, and penalties up to \(RaceControlFormatting.timestamp(currentTime)) will appear here."
                )
            } else {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(events) { event in
                            flagRow(event)
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        }
    }

    private func flagRow(_ event: RaceControlEvent) -> some View {
        let appearance = RaceControlStyle.appearance(for: event)
        let messageText = RaceControlStyle.displayText(for: event)
        let timestamp = RaceControlFormatting.timestamp(event.time)

        return Button {
            onSeek(event.time)
        } label: {
            HStack(alignment: .top, spacing: 9) {
                RaceControlFlagDot(appearance: appearance, size: 8)
                    .padding(.top, 4)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(appearance.badge)
                            .font(.system(size: 8.5, weight: .bold, design: .rounded))
                            .tracking(0.6)
                            .foregroundStyle(appearance.chipForeground)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(appearance.chipBackground, in: RoundedRectangle(cornerRadius: 4))

                        if let sector = event.sector {
                            Text("S\(sector)")
                                .font(.system(size: 9, weight: .bold, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }

                        Spacer(minLength: 4)

                        if let lap = event.lapNumber {
                            Text("L\(lap) · \(timestamp)")
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(.secondary)
                        } else {
                            Text(timestamp)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                    }

                    Text(messageText)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.primary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .help("Seek to \(timestamp)")
        .accessibilityLabel(flagAccessibilityLabel(event: event, message: messageText, timestamp: timestamp))
        .accessibilityHint("Jumps replay to this race control event.")
    }

    private func flagAccessibilityLabel(event: RaceControlEvent, message: String, timestamp: String) -> String {
        let lapPrefix = event.lapNumber.map { "Lap \($0), " } ?? ""
        return "\(lapPrefix)\(timestamp). \(message)"
    }

    // MARK: - Overtakes Tab

    private var overtakesTab: some View {
        let overtakes = Array(extras.overtakes(upTo: currentTime).reversed())
        return Group {
            if overtakes.isEmpty {
                emptyState(
                    symbol: "arrow.left.arrow.right.circle",
                    title: "No Overtakes Yet",
                    detail: "On-track passes recorded up to \(RaceControlFormatting.timestamp(currentTime)) will appear here."
                )
            } else {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(overtakes) { overtake in
                            overtakeRow(overtake)
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        }
    }

    private func overtakeRow(_ event: OvertakeEvent) -> some View {
        let timestamp = RaceControlFormatting.timestamp(event.time)
        let isLeadChange = event.position == 1

        return Button {
            onSeek(event.time)
        } label: {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Text(event.overtakingDriverID)
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(.primary)

                    Text("→")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(RaceControlStyle.fiaGreen)

                    Text(event.overtakenDriverID)
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .foregroundStyle(.secondary)

                    Text("·")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.tertiary)

                    Text("P\(event.position)")
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(isLeadChange ? StintPalette.white : Color.primary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            isLeadChange ? StintPalette.red : Color.primary.opacity(0.12),
                            in: RoundedRectangle(cornerRadius: 5)
                        )
                }
                .lineLimit(1)
                .minimumScaleFactor(0.85)

                Spacer(minLength: 4)

                Text(timestamp)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(.secondary)

                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .help("Jump to battle at \(timestamp)")
        .accessibilityLabel("\(event.overtakingDriverID) overtakes \(event.overtakenDriverID) for position \(event.position) at \(timestamp)")
        .accessibilityHint("Jumps replay to this overtake.")
    }

    // MARK: - Pack Lock Tab

    private var packLockTab: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                packLockCard
                bundledStreamsSection
                speedTrapSection
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollIndicators(.hidden)
    }

    private var packLockCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                if let manifest {
                    Image(systemName: manifest.locked ? "lock.shield.fill" : "exclamationmark.shield.fill")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(manifest.locked ? RaceControlStyle.fiaGreen : RaceControlStyle.fiaAmber)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(manifest.locked ? "Verified Race Pack" : "Unlocked Race Pack")
                            .font(.system(size: 12.5, weight: .bold, design: .rounded))
                        Text(manifest.locked ? "SHA-256 bundle integrity verified" : "Bundle lock is disabled")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 4)

                    Text(manifest.locked ? "LOCKED" : "UNLOCKED")
                        .font(.system(size: 8.5, weight: .bold, design: .rounded))
                        .tracking(0.8)
                        .foregroundStyle(manifest.locked ? StintPalette.white : StintPalette.trackBlack)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(
                            manifest.locked ? RaceControlStyle.fiaGreen : RaceControlStyle.fiaAmber,
                            in: Capsule()
                        )
                } else {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(.secondary)

                    VStack(alignment: .leading, spacing: 1) {
                        Text("Simulated Session")
                            .font(.system(size: 12.5, weight: .bold, design: .rounded))
                        Text("No locked Race Pack loaded for this circuit")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 4)

                    Text("DEMO")
                        .font(.system(size: 8.5, weight: .bold, design: .rounded))
                        .tracking(0.8)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Color.primary.opacity(0.1), in: Capsule())
                }
            }

            if let manifest {
                Divider().opacity(0.4)

                VStack(alignment: .leading, spacing: 5) {
                    metadataRow("Session Key", value: String(manifest.sessionKey), monospaced: true)
                    metadataRow("Circuit ID", value: manifest.circuitID, monospaced: true)
                    metadataRow(
                        "Downloaded",
                        value: manifest.downloadedAt.formatted(date: .abbreviated, time: .shortened),
                        monospaced: false
                    )
                    metadataRow(
                        "Lock SHA-256",
                        value: String(manifest.circuitSHA256.prefix(12)),
                        monospaced: true
                    )
                    metadataRow(
                        "Rectification",
                        value: formattedRectificationSummary(manifest.rectificationSummary),
                        monospaced: false
                    )
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
        )
    }

    private func metadataRow(_ label: String, value: String, monospaced: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: 82, alignment: .leading)

            Text(value)
                .font(monospaced
                    ? .system(size: 10.5, weight: .semibold, design: .monospaced)
                    : .system(size: 10.5, weight: .medium))
                .foregroundStyle(.primary)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

            Spacer(minLength: 0)
        }
    }

    private func formattedRectificationSummary(_ summary: String?) -> String {
        guard let trimmed = summary?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return "Clean geometry"
        }
        return trimmed
    }

    private var bundledStreamsSection: some View {
        let streams = bundledStreams
        let activeCount = streams.filter(\.included).count

        return VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text("BUNDLED STREAMS")
                    .font(.system(size: 9.5, weight: .bold))
                    .tracking(1.1)
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(activeCount)/\(streams.count)")
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
            }

            LazyVGrid(columns: Self.streamGridColumns, spacing: 6) {
                ForEach(streams) { stream in
                    HStack(spacing: 4) {
                        Circle()
                            .fill(stream.included ? RaceControlStyle.fiaGreen : Color.primary.opacity(0.24))
                            .frame(width: 5, height: 5)
                        Text(stream.label)
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(stream.included ? Color.primary : .secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 5)
                    .background(
                        stream.included
                            ? RaceControlStyle.fiaGreen.opacity(0.14)
                            : Color.primary.opacity(0.05),
                        in: RoundedRectangle(cornerRadius: 7)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7)
                            .strokeBorder(
                                stream.included
                                    ? RaceControlStyle.fiaGreen.opacity(0.32)
                                    : Color.primary.opacity(0.07),
                                lineWidth: 1
                            )
                    )
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(stream.label): \(stream.included ? "Included" : "Not bundled")")
                }
            }
        }
    }

    private var bundledStreams: [StreamPillItem] {
        let tokens = Set(
            (manifest?.includedStreams ?? []).map {
                $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            }
        )
        let hasAudioFiles = !(manifest?.audioChecksums.isEmpty ?? true)
        let hasSectorData = extras.lapTelemetry.contains {
            $0.sector1 != nil || $0.sector2 != nil || $0.sector3 != nil
        }
        let hasPitData = extras.lapTelemetry.contains(where: \.isPitOutLap)

        return [
            StreamPillItem(
                id: "telemetry",
                label: "Telemetry",
                included: manifest != nil
                    || tokens.contains("telemetry")
                    || tokens.contains("car_data")
                    || tokens.contains("location")
                    || tokens.contains("position")
                    || !extras.lapTelemetry.isEmpty
            ),
            StreamPillItem(
                id: "motion",
                label: "Motion",
                included: manifest?.motionSHA256 != nil && tokens.contains("motion")
            ),
            StreamPillItem(
                id: "flags",
                label: "Flags",
                included: tokens.contains("race_control")
                    || tokens.contains("flags")
                    || !extras.raceControl.isEmpty
            ),
            StreamPillItem(
                id: "weather",
                label: "Weather",
                included: tokens.contains("weather") || !extras.weather.isEmpty
            ),
            StreamPillItem(
                id: "radio",
                label: "Radio",
                included: tokens.contains("team_radio")
                    || tokens.contains("radio")
                    || !extras.teamRadio.isEmpty
                    || hasAudioFiles
            ),
            StreamPillItem(
                id: "pits",
                label: "Pits",
                included: tokens.contains("pits")
                    || tokens.contains("pit")
                    || tokens.contains("pit_stops")
                    || tokens.contains("stints")
                    || hasPitData
            ),
            StreamPillItem(
                id: "overtakes",
                label: "Overtakes",
                included: tokens.contains("overtakes") || !extras.overtakes.isEmpty
            ),
            StreamPillItem(
                id: "sectors",
                label: "Sectors",
                included: tokens.contains("sectors")
                    || tokens.contains("lap_telemetry")
                    || tokens.contains("laps")
                    || hasSectorData
            ),
            StreamPillItem(
                id: "results",
                label: "Results",
                included: tokens.contains("classifications")
                    || tokens.contains("results")
                    || tokens.contains("session_result")
                    || !extras.classifications.isEmpty
            )
        ]
    }

    private var speedTrapSection: some View {
        let entries = speedTrapTopFive

        return VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text("SPEED TRAP · TOP 5")
                    .font(.system(size: 9.5, weight: .bold))
                    .tracking(1.1)
                    .foregroundStyle(.secondary)
                Spacer()
                Text("AS OF \(RaceControlFormatting.timestamp(currentTime))")
                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                    .foregroundStyle(.tertiary)
            }

            VStack(spacing: 6) {
                if entries.isEmpty {
                    Text("No speed-trap readings recorded up to \(RaceControlFormatting.timestamp(currentTime)).")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    let maxSpeed = entries.first?.speedKPH ?? 1
                    let minSpeed = entries.last?.speedKPH ?? maxSpeed
                    let floorSpeed = max(0, minSpeed - 12)
                    let span = max(1, maxSpeed - floorSpeed)

                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        let fraction = min(1, max(0.22, (entry.speedKPH - floorSpeed) / span))
                        Button {
                            onSeek(entry.time)
                        } label: {
                            HStack(spacing: 7) {
                                Text("\(index + 1)")
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .foregroundStyle(index == 0 ? RaceControlStyle.sessionBestPurple : .secondary)
                                    .frame(width: 14, alignment: .leading)

                                Text(entry.driverID)
                                    .font(.system(size: 11.5, weight: .bold, design: .rounded))
                                    .foregroundStyle(.primary)
                                    .frame(width: 34, alignment: .leading)

                                Text("L\(entry.lapNumber)")
                                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .frame(width: 26, alignment: .leading)

                                ZStack(alignment: .leading) {
                                    Capsule()
                                        .fill(Color.primary.opacity(0.1))
                                    Capsule()
                                        .fill(index == 0 ? RaceControlStyle.sessionBestPurple : RaceControlStyle.fiaGreen)
                                        .scaleEffect(x: fraction, y: 1, anchor: .leading)
                                }
                                .frame(height: 5)
                                .clipShape(Capsule())

                                Text("\(Int(entry.speedKPH.rounded())) km/h")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(.primary)
                                    .frame(minWidth: 58, alignment: .trailing)
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("Jump to Lap \(entry.lapNumber) (\(RaceControlFormatting.timestamp(entry.time)))")
                        .accessibilityLabel(
                            "Rank \(index + 1), \(entry.driverID), \(Int(entry.speedKPH.rounded())) kilometers per hour on lap \(entry.lapNumber)"
                        )
                    }
                }
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
            )
        }
    }

    private var speedTrapTopFive: [SpeedTrapEntry] {
        guard !currentTime.isNaN else { return [] }
        var bestByDriver: [String: SpeedTrapEntry] = [:]

        for record in extras.lapTelemetry where record.time <= currentTime {
            guard let speed = record.stSpeed, speed.isFinite, speed > 0 else { continue }
            let candidate = SpeedTrapEntry(
                driverID: record.driverID,
                lapNumber: record.lapNumber,
                time: record.time,
                speedKPH: speed
            )
            if let existing = bestByDriver[record.driverID] {
                if candidate.speedKPH > existing.speedKPH
                    || (candidate.speedKPH == existing.speedKPH && candidate.time < existing.time)
                {
                    bestByDriver[record.driverID] = candidate
                }
            } else {
                bestByDriver[record.driverID] = candidate
            }
        }

        return Array(
            bestByDriver.values
                .sorted { lhs, rhs in
                    if lhs.speedKPH != rhs.speedKPH { return lhs.speedKPH > rhs.speedKPH }
                    if lhs.time != rhs.time { return lhs.time < rhs.time }
                    return lhs.driverID < rhs.driverID
                }
                .prefix(5)
        )
    }

    // MARK: - Shared Empty State

    private func emptyState(symbol: String, title: String, detail: String) -> some View {
        VStack(spacing: 8) {
            Spacer(minLength: 0)
            Image(systemName: symbol)
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(.secondary)
            Text(title)
                .font(.system(size: 13, weight: .semibold, design: .rounded))
            Text(detail)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 250)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Broadcast Styling & Shared Subviews

private enum RaceControlStyle {
    static let fiaYellow = Color(hex: "#F2C230")
    static let fiaAmber = Color(hex: "#F59E0B")
    static let fiaGreen = Color(hex: "#1E9E5A")
    static let fiaBlue = Color(hex: "#3A8DFF")
    static let sessionBestPurple = Color(hex: "#8E3BFF")

    struct BannerPresentation {
        let symbol: String
        let shortCode: String?
        let title: String
        let background: Color
        let foreground: Color
        let border: Color
        let borderWidth: CGFloat
    }

    struct StateChip {
        let dotColor: Color
        let background: Color
        let foreground: Color
    }

    struct EventAppearance {
        let badge: String
        let dotColor: Color
        let chipBackground: Color
        let chipForeground: Color
        let isChequered: Bool
        let isDoubleYellow: Bool
    }

    static func bannerPresentation(for state: TrackFlagState, sectorYellows: Set<Int>) -> BannerPresentation {
        let sectors = formattedSectors(sectorYellows)
        switch state {
        case .green:
            return BannerPresentation(
                symbol: "flag.fill",
                shortCode: nil,
                title: "GREEN FLAG",
                background: fiaGreen,
                foreground: StintPalette.white,
                border: Color.white.opacity(0.2),
                borderWidth: 1
            )
        case .yellow:
            return BannerPresentation(
                symbol: "flag.fill",
                shortCode: nil,
                title: sectors.isEmpty ? "YELLOW FLAG" : "YELLOW · \(sectors)",
                background: fiaYellow,
                foreground: StintPalette.trackBlack,
                border: Color.black.opacity(0.18),
                borderWidth: 1
            )
        case .doubleYellow:
            return BannerPresentation(
                symbol: "exclamationmark.triangle.fill",
                shortCode: nil,
                title: sectors.isEmpty ? "DOUBLE YELLOW" : "DOUBLE YELLOW · \(sectors)",
                background: fiaYellow,
                foreground: StintPalette.trackBlack,
                border: StintPalette.trackBlack.opacity(0.45),
                borderWidth: 1.5
            )
        case .virtualSafetyCar:
            return BannerPresentation(
                symbol: "speedometer",
                shortCode: "VSC",
                title: "VIRTUAL SAFETY CAR",
                background: fiaAmber,
                foreground: StintPalette.trackBlack,
                border: Color.black.opacity(0.2),
                borderWidth: 1
            )
        case .safetyCar:
            return BannerPresentation(
                symbol: "car.fill",
                shortCode: "SC",
                title: "SAFETY CAR",
                background: fiaAmber,
                foreground: StintPalette.trackBlack,
                border: Color.black.opacity(0.2),
                borderWidth: 1
            )
        case .red:
            return BannerPresentation(
                symbol: "flag.fill",
                shortCode: nil,
                title: "RED FLAG — SUSPENDED",
                background: StintPalette.red,
                foreground: StintPalette.white,
                border: Color.white.opacity(0.26),
                borderWidth: 1
            )
        case .chequered:
            return BannerPresentation(
                symbol: "flag.checkered",
                shortCode: nil,
                title: "CHEQUERED FLAG",
                background: StintPalette.trackBlack,
                foreground: StintPalette.white,
                border: Color.white.opacity(0.28),
                borderWidth: 1
            )
        }
    }

    static func stateChip(for state: TrackFlagState) -> StateChip {
        switch state {
        case .green:
            StateChip(dotColor: fiaGreen, background: fiaGreen.opacity(0.16), foreground: .primary)
        case .yellow, .doubleYellow:
            StateChip(dotColor: StintPalette.trackBlack, background: fiaYellow, foreground: StintPalette.trackBlack)
        case .virtualSafetyCar, .safetyCar:
            StateChip(dotColor: StintPalette.trackBlack, background: fiaAmber, foreground: StintPalette.trackBlack)
        case .red:
            StateChip(dotColor: StintPalette.white, background: StintPalette.red, foreground: StintPalette.white)
        case .chequered:
            StateChip(dotColor: StintPalette.white, background: StintPalette.trackBlack, foreground: StintPalette.white)
        }
    }

    static func appearance(for event: RaceControlEvent) -> EventAppearance {
        let category = event.category.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let flag = event.flag?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        let message = event.message.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()

        if flag == "CHEQUERED" || message.contains("CHEQUERED") {
            return EventAppearance(
                badge: "CHEQUERED",
                dotColor: StintPalette.trackBlack,
                chipBackground: StintPalette.trackBlack,
                chipForeground: StintPalette.white,
                isChequered: true,
                isDoubleYellow: false
            )
        }

        if flag == "RED" || message.contains("RED FLAG") {
            return EventAppearance(
                badge: "RED FLAG",
                dotColor: StintPalette.red,
                chipBackground: StintPalette.red,
                chipForeground: StintPalette.white,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if message.contains("VIRTUAL SAFETY CAR") || message.contains("VSC") {
            let ended = message.contains("ENDED") || message.contains("CLEAR")
            return EventAppearance(
                badge: ended ? "VSC ENDED" : "VSC",
                dotColor: ended ? fiaGreen : fiaAmber,
                chipBackground: ended ? fiaGreen : fiaAmber,
                chipForeground: ended ? StintPalette.white : StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if category == "SAFETYCAR" || category == "SAFETY_CAR" || category == "SAFETY CAR" || message.contains("SAFETY CAR") {
            let ended = message.contains("ENDED") || message.contains("CLEAR")
            return EventAppearance(
                badge: ended ? "SC ENDED" : "SAFETY CAR",
                dotColor: ended ? fiaGreen : fiaAmber,
                chipBackground: ended ? fiaGreen : fiaAmber,
                chipForeground: ended ? StintPalette.white : StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if flag == "BLACK"
            || flag == "BLACK AND ORANGE"
            || message.contains("PENALTY")
            || message.contains("DISQUALIF")
            || message.contains("STOP AND GO")
            || message.contains("DRIVE THROUGH")
        {
            return EventAppearance(
                badge: "PENALTY",
                dotColor: StintPalette.red,
                chipBackground: StintPalette.red,
                chipForeground: StintPalette.white,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if message.contains("TRACK LIMITS") || message.contains("DELETED") {
            return EventAppearance(
                badge: "TRACK LIMITS",
                dotColor: fiaAmber,
                chipBackground: fiaAmber,
                chipForeground: StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if flag == "BLACK AND WHITE"
            || message.contains("INVESTIGATION")
            || message.contains("NOTED")
            || message.contains("INCIDENT")
            || message.contains("STEWARDS")
            || message.contains("REPRIMAND")
            || message.contains("INFRINGE")
        {
            return EventAppearance(
                badge: "STEWARDS",
                dotColor: fiaAmber,
                chipBackground: fiaAmber,
                chipForeground: StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if flag == "DOUBLE YELLOW" || message.contains("DOUBLE YELLOW") {
            return EventAppearance(
                badge: "DOUBLE YELLOW",
                dotColor: fiaYellow,
                chipBackground: fiaYellow,
                chipForeground: StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: true
            )
        }

        if flag == "YELLOW" || message.contains("YELLOW") {
            return EventAppearance(
                badge: "YELLOW",
                dotColor: fiaYellow,
                chipBackground: fiaYellow,
                chipForeground: StintPalette.trackBlack,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if flag == "BLUE" || message.contains("BLUE FLAG") {
            return EventAppearance(
                badge: "BLUE FLAG",
                dotColor: fiaBlue,
                chipBackground: fiaBlue,
                chipForeground: StintPalette.white,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if flag == "GREEN" || flag == "CLEAR" || message.contains("GREEN LIGHT") || message.contains("TRACK CLEAR") {
            return EventAppearance(
                badge: "GREEN",
                dotColor: fiaGreen,
                chipBackground: fiaGreen,
                chipForeground: StintPalette.white,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        if category == "DRS" || message.contains("DRS") {
            let disabled = message.contains("DISABLED")
            return EventAppearance(
                badge: "DRS",
                dotColor: disabled ? fiaAmber : fiaGreen,
                chipBackground: disabled ? fiaAmber : fiaGreen,
                chipForeground: disabled ? StintPalette.trackBlack : StintPalette.white,
                isChequered: false,
                isDoubleYellow: false
            )
        }

        return EventAppearance(
            badge: "FIA",
            dotColor: StintPalette.pitGray,
            chipBackground: Color.primary.opacity(0.14),
            chipForeground: .primary,
            isChequered: false,
            isDoubleYellow: false
        )
    }

    static func displayText(for event: RaceControlEvent) -> String {
        let trimmed = event.message.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let flag = event.flag?.trimmingCharacters(in: .whitespacesAndNewlines), !flag.isEmpty {
            return flag
        }
        return event.category
    }

    /// Returns a concise trailing detail when `latestMessage` adds meaningful context beyond the
    /// active flag pill itself (for example "SAFETY CAR IN THIS LAP" or a steward penalty).
    static func supplementaryDetail(for event: RaceControlEvent?, trackState: TrackFlagState) -> String? {
        guard let event else { return nil }
        let cleaned = displayText(for: event)
        let upper = cleaned.uppercased()
        let flag = event.flag?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""

        switch trackState {
        case .green:
            return cleaned
        case .red:
            if upper == "RED FLAG" || upper == "RED" { return nil }
            return cleaned
        case .chequered:
            if upper == "CHEQUERED FLAG" || upper == "CHEQUERED" { return nil }
            return cleaned
        case .yellow, .doubleYellow:
            if flag == "YELLOW" || flag == "DOUBLE YELLOW" { return nil }
            if upper.hasPrefix("YELLOW IN TRACK SECTOR") || upper.hasPrefix("DOUBLE YELLOW IN TRACK SECTOR") {
                return nil
            }
            return cleaned
        case .virtualSafetyCar:
            if upper == "VIRTUAL SAFETY CAR DEPLOYED" { return nil }
            return cleaned
        case .safetyCar:
            if upper == "SAFETY CAR DEPLOYED" { return nil }
            return cleaned
        }
    }

    private static func formattedSectors(_ sectors: Set<Int>) -> String {
        let sorted = sectors.sorted()
        guard !sorted.isEmpty else { return "" }
        let list = sorted.map(String.init).joined(separator: ", ")
        return sorted.count == 1 ? "SECTOR \(list)" : "SECTORS \(list)"
    }
}

private enum RaceControlFormatting {
    static func timestamp(_ seconds: Double) -> String {
        guard seconds.isFinite else { return "00:00" }
        let total = max(0, Int(seconds.rounded(.down)))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let secs = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        }
        return String(format: "%02d:%02d", minutes, secs)
    }
}

private struct RaceControlFlagDot: View {
    let appearance: RaceControlStyle.EventAppearance
    let size: CGFloat

    var body: some View {
        if appearance.isChequered {
            ChequeredMotif(cellSize: max(3, size / 2.2))
        } else {
            Circle()
                .fill(appearance.dotColor)
                .frame(width: size, height: size)
                .overlay(
                    Circle()
                        .strokeBorder(
                            appearance.isDoubleYellow
                                ? StintPalette.trackBlack.opacity(0.65)
                                : Color.primary.opacity(0.18),
                            lineWidth: appearance.isDoubleYellow ? 1.25 : 0.6
                        )
                )
        }
    }
}

private struct ChequeredMotif: View {
    var cellSize: CGFloat = 3.5

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Rectangle().fill(StintPalette.white).frame(width: cellSize, height: cellSize)
                Rectangle().fill(StintPalette.trackBlack).frame(width: cellSize, height: cellSize)
                Rectangle().fill(StintPalette.white).frame(width: cellSize, height: cellSize)
            }
            HStack(spacing: 0) {
                Rectangle().fill(StintPalette.trackBlack).frame(width: cellSize, height: cellSize)
                Rectangle().fill(StintPalette.white).frame(width: cellSize, height: cellSize)
                Rectangle().fill(StintPalette.trackBlack).frame(width: cellSize, height: cellSize)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 1.5))
        .overlay(
            RoundedRectangle(cornerRadius: 1.5)
                .strokeBorder(Color.white.opacity(0.35), lineWidth: 0.5)
        )
    }
}
