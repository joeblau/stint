import Foundation

/// Cleans and audits downloaded race replay files (`RaceReplay` or `SavedRaceReplay`).
/// Detects broken/corrupt files, missing or truncated driver feeds, stuck/DNS cars,
/// mid-motion GPS freezes, teleport spikes, off-track outliers, invalid telemetry channels,
/// and stationary heading snaps—while preserving legitimate field-wide stops (grid waits, red flags).
enum ReplayRectifier {
    struct Options: Equatable {
        /// Maximum physically plausible car speed in m/s (~432 km/h) used for spike/teleport checks.
        var maxPlausibleSpeedMPS: Double = 120
        /// Distance tolerance (m) beyond the circuit centerline before a sample is considered an off-track outlier.
        var maxOffTrackDistanceMeters: Double = 500
        /// Maximum duration (s) of a mid-motion GPS freeze that can be repaired by dropping frozen duplicates.
        var maxRepairableFreezeSeconds: Double = 12
        /// Minimum total distance (m) a driver must move to be kept when the rest of the field raced.
        var minActiveDistanceMeters: Double = 50
        /// Minimum fraction of field racing duration a driver must cover before being flagged as truncated.
        var minCoverageFraction: Double = 0.10
        /// Whether to drop drivers that never moved while the field raced (DNS / dead-feed cars).
        var dropNeverMovedDrivers: Bool = true
        /// Whether to remove isolated and short-burst teleport spikes.
        var removeTeleportSpikes: Bool = true
        /// Whether to remove samples far outside the circuit envelope (e.g., bad transponder coordinates).
        var removeOffTrackOutliers: Bool = true
        /// Whether to remove frozen coordinate duplicates during mid-motion GPS stalls.
        var repairFrozenMotionSegments: Bool = true
        /// Whether to collapse long redundant stationary runs (e.g., retired tail) to boundary anchors.
        var collapseRedundantStationaryRuns: Bool = true
        /// Whether to hold the last valid heading while stationary instead of snapping to 0° North.
        var stabilizeStationaryHeadings: Bool = true
        /// Optional dense circuit replacement (e.g., upgraded audited centerline).
        var replacementCircuit: [GeoPoint]? = nil

        static let `default` = Options()
    }

    enum Severity: String, Codable, Equatable {
        case info, warning, error
    }

    struct Issue: Codable, Equatable {
        let severity: Severity
        let code: String
        let driverID: String?
        let message: String
    }

    struct DriverReport: Codable, Equatable {
        let driverID: String
        let inputSamples: Int
        let outputSamples: Int
        let totalDistanceMeters: Double
        let invalidSamplesRemoved: Int
        let duplicateTimestampsRemoved: Int
        let offTrackOutliersRemoved: Int
        let teleportSpikesRemoved: Int
        let frozenSamplesRemoved: Int
        let stationarySamplesCollapsed: Int
        let channelsSanitized: Int
        let headingsStabilized: Int
        let unresolvedTeleports: Int
        let largeTimeGaps: Int
        let dropped: Bool
        let dropReason: String?
        let retiredAtTime: Double?
        let truncatedFeed: Bool
    }

    struct Report: Codable, Equatable {
        let title: String
        let inputDrivers: Int
        let outputDrivers: Int
        let droppedDrivers: [String]
        let inputSamples: Int
        let outputSamples: Int
        let invalidSamplesRemoved: Int
        let duplicateTimestampsRemoved: Int
        let offTrackOutliersRemoved: Int
        let teleportSpikesRemoved: Int
        let frozenSamplesRemoved: Int
        let stationarySamplesCollapsed: Int
        let channelsSanitized: Int
        let headingsStabilized: Int
        let unresolvedTeleports: Int
        let largeTimeGaps: Int
        let fieldStopWindows: Int
        let circuitPointsBefore: Int
        let circuitPointsAfter: Int
        let drivers: [DriverReport]
        let issues: [Issue]

        var totalModifications: Int {
            droppedDrivers.count + invalidSamplesRemoved + duplicateTimestampsRemoved
                + offTrackOutliersRemoved + teleportSpikesRemoved + frozenSamplesRemoved
                + stationarySamplesCollapsed + channelsSanitized + headingsStabilized
        }

        var isClean: Bool {
            totalModifications == 0 && issues.allSatisfy { $0.severity == .info }
        }

        var summary: String {
            var parts: [String] = []
            parts.append("\(outputDrivers)/\(inputDrivers) drivers")
            parts.append("\(outputSamples)/\(inputSamples) samples")
            if !droppedDrivers.isEmpty { parts.append("dropped stuck/broken: \(droppedDrivers.joined(separator: ", "))") }
            if teleportSpikesRemoved > 0 { parts.append("\(teleportSpikesRemoved) teleport spikes removed") }
            if frozenSamplesRemoved > 0 { parts.append("\(frozenSamplesRemoved) frozen-motion samples removed") }
            if offTrackOutliersRemoved > 0 { parts.append("\(offTrackOutliersRemoved) off-track outliers removed") }
            if invalidSamplesRemoved > 0 { parts.append("\(invalidSamplesRemoved) invalid samples removed") }
            if stationarySamplesCollapsed > 0 { parts.append("\(stationarySamplesCollapsed) redundant stationary samples collapsed") }
            if channelsSanitized > 0 { parts.append("\(channelsSanitized) bad telemetry values sanitized") }
            if unresolvedTeleports > 0 { parts.append("\(unresolvedTeleports) unresolved feed jumps flagged") }
            if largeTimeGaps > 0 { parts.append("\(largeTimeGaps) gaps >10 s") }
            return parts.joined(separator: " · ")
        }
    }

    enum FileStatus: String, Codable, Equatable {
        case clean
        case rectified
        case broken
    }

    struct FileAudit: Codable, Equatable {
        let path: String
        let status: FileStatus
        let envelope: String?
        let error: String?
        let report: Report?
    }

    // MARK: - Public API

    static func rectify(_ replay: RaceReplay, options: Options = .default) throws -> (replay: RaceReplay, report: Report) {
        guard replay.version == 1 else {
            throw ReplayError.invalid("Unsupported replay version \(replay.version).")
        }
        var issues: [Issue] = []

        // 1. Clean or upgrade circuit geometry.
        let rawCircuit = options.replacementCircuit ?? replay.circuit
        var cleanedCircuit: [GeoPoint] = []
        cleanedCircuit.reserveCapacity(rawCircuit.count)
        for point in rawCircuit where point.isValid {
            if cleanedCircuit.last != point { cleanedCircuit.append(point) }
        }
        if cleanedCircuit.count > 20_000 {
            let stride = max(1, Int(ceil(Double(cleanedCircuit.count) / 19_999.0)))
            var sampled: [GeoPoint] = []
            var idx = 0
            while idx < cleanedCircuit.count {
                sampled.append(cleanedCircuit[idx])
                idx += stride
            }
            if sampled.last != cleanedCircuit.last, let last = cleanedCircuit.last { sampled.append(last) }
            cleanedCircuit = sampled
        }
        guard cleanedCircuit.count >= 3 else {
            throw ReplayError.invalid("Circuit has fewer than 3 valid coordinate points.")
        }
        if cleanedCircuit.count != replay.circuit.count {
            issues.append(Issue(severity: .info, code: "circuit-cleaned", driverID: nil,
                                message: "Circuit geometry updated from \(replay.circuit.count) to \(cleanedCircuit.count) points."))
        }

        // 2. Deduplicate drivers by ID (keeping the one with more samples).
        var uniqueByID: [String: DriverRecording] = [:]
        var driverOrder: [String] = []
        for rec in replay.recordings {
            let id = cleanDriverID(rec.driver.id, number: rec.driver.number)
            if let existing = uniqueByID[id] {
                if rec.samples.count > existing.samples.count { uniqueByID[id] = rec }
                issues.append(Issue(severity: .warning, code: "duplicate-driver", driverID: id,
                                    message: "Duplicate driver ID \(id); kept the more complete recording."))
            } else {
                driverOrder.append(id)
                uniqueByID[id] = rec
            }
        }
        let orderedRecordings = driverOrder.prefix(24).compactMap { uniqueByID[$0] }
        guard !orderedRecordings.isEmpty else {
            throw ReplayError.invalid("Replay contains no driver recordings.")
        }

        // Precompute fast WGS-84 tangent-plane circuit points for O(1)/early-exit off-track checks.
        let refLat = cleanedCircuit[0].latitude
        let refLon = cleanedCircuit[0].longitude
        let refLatRad = refLat * .pi / 180.0
        let refSin = sin(refLatRad)
        let refDenom = 1.0 - 0.0066943799901413165 * refSin * refSin
        let refSqrt = refDenom.squareRoot()
        let latMetersPerDeg = (6_378_137.0 * (1.0 - 0.0066943799901413165) / (refDenom * refSqrt)) * .pi / 180.0
        let lonMetersPerDeg = (6_378_137.0 / refSqrt) * cos(refLatRad) * .pi / 180.0
        let circuitStride = max(1, cleanedCircuit.count / 160)
        var circuitXY: [(Double, Double)] = []
        circuitXY.reserveCapacity(cleanedCircuit.count / circuitStride + 2)
        var cMinX = Double.infinity, cMinY = Double.infinity
        var cMaxX = -Double.infinity, cMaxY = -Double.infinity
        var cIdx = 0
        while cIdx < cleanedCircuit.count {
            let p = cleanedCircuit[cIdx]
            let x = (p.longitude - refLon) * lonMetersPerDeg
            let y = (p.latitude - refLat) * latMetersPerDeg
            circuitXY.append((x, y))
            if x < cMinX { cMinX = x }; if x > cMaxX { cMaxX = x }
            if y < cMinY { cMinY = y }; if y > cMaxY { cMaxY = y }
            cIdx += circuitStride
        }
        let circuitPts = circuitXY
        let minX = cMinX, maxX = cMaxX, minY = cMinY, maxY = cMaxY
        let maxOffTrackSq = options.maxOffTrackDistanceMeters * options.maxOffTrackDistanceMeters
        let pad = options.maxOffTrackDistanceMeters
        func isOffTrack(_ point: GeoPoint) -> Bool {
            let x = (point.longitude - refLon) * lonMetersPerDeg
            let y = (point.latitude - refLat) * latMetersPerDeg
            if x < minX - pad || x > maxX + pad || y < minY - pad || y > maxY + pad { return true }
            let count = circuitPts.count
            guard count >= 2 else { return false }
            for idx in 0..<count {
                let (ax, ay) = circuitPts[idx]
                let (bx, by) = circuitPts[(idx + 1) % count]
                let abx = bx - ax, aby = by - ay
                let lenSq = abx * abx + aby * aby
                let t = lenSq > 1e-9 ? min(1.0, max(0.0, ((x - ax) * abx + (y - ay) * aby) / lenSq)) : 0.0
                let ex = x - (ax + abx * t)
                let ey = y - (ay + aby * t)
                if ex * ex + ey * ey <= maxOffTrackSq { return false }
            }
            return true
        }

        // 3. First pass: sanitize timestamps, coordinates, off-track outliers, and telemetry channels per driver.
        struct Stage1 {
            let driver: Driver
            let recording: DriverRecording
            var samples: [PositionSample]
            let inputCount: Int
            var invalidRemoved: Int
            var duplicateTimestampsRemoved: Int
            var offTrackRemoved: Int
            var channelsSanitized: Int
            var totalDistance: Double
            var maxTime: Double
        }

        let stages: [Stage1] = ParallelExec.parallelMap(orderedRecordings.count) { recIdx in
            let rec = orderedRecordings[recIdx]
            let cleanedDriver = cleanDriver(rec.driver)
            var invalidRemoved = 0
            var offTrackRemoved = 0
            var channelsSanitized = 0
            var valid: [PositionSample] = []
            valid.reserveCapacity(rec.samples.count)

            for sample in rec.samples {
                guard sample.time.isFinite, sample.time >= 0, sample.time <= 86_400,
                      sample.point.isValid, !(sample.latitude == 0 && sample.longitude == 0) else {
                    invalidRemoved += 1
                    continue
                }
                if options.removeOffTrackOutliers, isOffTrack(sample.point) {
                    offTrackRemoved += 1
                    continue
                }
                let (sanitized, changed) = sanitizeChannels(sample)
                channelsSanitized += changed
                valid.append(sanitized)
            }

            // Sort by time and deduplicate identical timestamps (preferring richer telemetry).
            valid.sort { $0.time < $1.time }
            var deduped: [PositionSample] = []
            deduped.reserveCapacity(valid.count)
            var duplicateTimestampsRemoved = 0
            for sample in valid {
                if let last = deduped.last, sample.time <= last.time {
                    duplicateTimestampsRemoved += 1
                    if telemetryRichness(sample) > telemetryRichness(last) {
                        deduped[deduped.count - 1] = sample
                    }
                } else {
                    deduped.append(sample)
                }
            }

            let dist = totalDistanceMeters(deduped)
            let maxT = deduped.last?.time ?? 0
            return Stage1(driver: cleanedDriver, recording: rec, samples: deduped,
                          inputCount: rec.samples.count, invalidRemoved: invalidRemoved,
                          duplicateTimestampsRemoved: duplicateTimestampsRemoved,
                          offTrackRemoved: offTrackRemoved, channelsSanitized: channelsSanitized,
                          totalDistance: dist, maxTime: maxT)
        }

        // 4. Compute field-level consensus: reference race duration, active distance, and whole-field stop windows (grid/red flag).
        let maxFieldDistance = stages.map(\.totalDistance).max() ?? 0
        let fieldRaced = maxFieldDistance > 1_000
        let sortedMaxTimes = stages.map(\.maxTime).sorted()
        let referenceDuration = sortedMaxTimes.isEmpty ? 0 : sortedMaxTimes[sortedMaxTimes.count / 2]
        let fieldStopBins = computeFieldStopBins(stages: stages.map(\.samples), duration: referenceDuration)

        // 5. Second pass: remove teleport spikes, repair mid-motion GPS freezes, collapse redundant stationary runs,
        //    stabilize stationary headings, and detect stuck/DNS/truncated drivers.
        struct Stage2Result {
            let recording: DriverRecording?
            let report: DriverReport
            let droppedDriver: String?
            let issues: [Issue]
        }
        let immutableCircuit = cleanedCircuit

        let stage2Results: [Stage2Result] = ParallelExec.parallelMap(stages.count) { stageIdx in
            var stage = stages[stageIdx]
            let drvID = stage.driver.id
            var localIssues: [Issue] = []

            guard stage.samples.count >= 2 else {
                localIssues.append(Issue(severity: .warning, code: "driver-dropped-empty", driverID: drvID,
                                         message: "Dropped \(drvID): fewer than 2 valid samples remaining."))
                let rep = DriverReport(
                    driverID: drvID, inputSamples: stage.inputCount, outputSamples: 0,
                    totalDistanceMeters: stage.totalDistance, invalidSamplesRemoved: stage.invalidRemoved,
                    duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
                    offTrackOutliersRemoved: stage.offTrackRemoved, teleportSpikesRemoved: 0,
                    frozenSamplesRemoved: 0, stationarySamplesCollapsed: 0,
                    channelsSanitized: stage.channelsSanitized, headingsStabilized: 0,
                    unresolvedTeleports: 0, largeTimeGaps: 0, dropped: true,
                    dropReason: "fewer-than-2-valid-samples", retiredAtTime: nil, truncatedFeed: true)
                return Stage2Result(recording: nil, report: rep, droppedDriver: drvID, issues: localIssues)
            }

            var frozenSamplesRemoved = 0
            if options.repairFrozenMotionSegments {
                // Retain the speed channel until after reconstructing long sequences
                // of repeated positions. The short-freeze pass discards those ticks.
                if let recovered = ReplayMotion.recoverSparseFixes(stage.samples, circuit: immutableCircuit) {
                    stage.samples = recovered
                    localIssues.append(Issue(severity: .info, code: "course-reconstruction", driverID: drvID,
                                             message: "Estimated positions for \(drvID) using speed and successive circuit fixes."))
                }
                let (cleaned, removed) = repairFrozenMotion(stage.samples,
                                                            maxFreezeSeconds: options.maxRepairableFreezeSeconds,
                                                            maxSpeedMPS: options.maxPlausibleSpeedMPS,
                                                            fieldStopBins: fieldStopBins)
                stage.samples = cleaned
                frozenSamplesRemoved = removed
            }

            var teleportSpikesRemoved = 0
            if options.removeTeleportSpikes {
                let (cleaned, removed) = removeTeleportBursts(stage.samples, maxSpeedMPS: options.maxPlausibleSpeedMPS)
                stage.samples = cleaned
                teleportSpikesRemoved = removed
            }

            // Recompute total distance after spike/freeze cleanup to identify truly stuck/DNS cars.
            let cleanedDistance = totalDistanceMeters(stage.samples)
            if options.dropNeverMovedDrivers && fieldRaced && cleanedDistance < options.minActiveDistanceMeters {
                localIssues.append(Issue(severity: .warning, code: "driver-dropped-stuck", driverID: drvID,
                                         message: "Dropped \(drvID): car never moved (\(Int(cleanedDistance.rounded())) m total while field raced)."))
                let rep = DriverReport(
                    driverID: drvID, inputSamples: stage.inputCount, outputSamples: 0,
                    totalDistanceMeters: cleanedDistance, invalidSamplesRemoved: stage.invalidRemoved,
                    duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
                    offTrackOutliersRemoved: stage.offTrackRemoved,
                    teleportSpikesRemoved: teleportSpikesRemoved,
                    frozenSamplesRemoved: frozenSamplesRemoved, stationarySamplesCollapsed: 0,
                    channelsSanitized: stage.channelsSanitized, headingsStabilized: 0,
                    unresolvedTeleports: 0, largeTimeGaps: 0, dropped: true,
                    dropReason: "never-moved-stuck-car", retiredAtTime: 0, truncatedFeed: false)
                return Stage2Result(recording: nil, report: rep, droppedDriver: drvID, issues: localIssues)
            }

            // Detect trailing retirement / permanently stuck car (outside field-wide red-flag/post-finish stops).
            let retiredAt = detectRetirementTime(stage.samples, fieldStopBins: fieldStopBins, referenceDuration: referenceDuration)

            // Collapse redundant middle samples inside long stationary runs (> 30 s stationary) to keep file clean & light.
            var stationaryCollapsed = 0
            if options.collapseRedundantStationaryRuns {
                let (cleaned, collapsed) = collapseStationaryRuns(stage.samples)
                stage.samples = cleaned
                stationaryCollapsed = collapsed
            }

            // Ensure sample[0].time == 0 as required by RaceReplay.validated().
            if let first = stage.samples.first, first.time > 0 {
                stage.samples.insert(PositionSample(time: 0, latitude: first.latitude, longitude: first.longitude,
                                                    heading: first.heading, speedKPH: nil), at: 0)
            }

            // Stabilize headings (fix invalid headings and prevent 0°-North snaps while stationary).
            var headingsStabilized = 0
            if options.stabilizeStationaryHeadings {
                let (cleaned, stabilized) = stabilizeHeadings(stage.samples)
                stage.samples = cleaned
                headingsStabilized = stabilized
            }

            // Cap sample count to RaceReplay.validated() maximum (200,000).
            if stage.samples.count > 200_000 {
                let step = max(1, Int(ceil(Double(stage.samples.count) / 199_999.0)))
                var decimated: [PositionSample] = []
                decimated.reserveCapacity(200_000)
                var i = 0
                while i < stage.samples.count {
                    decimated.append(stage.samples[i])
                    i += step
                }
                if decimated.last?.time != stage.samples.last?.time, let last = stage.samples.last {
                    decimated.append(last)
                }
                stage.samples = decimated
            }

            // Count remaining unresolved feed jumps & large gaps for transparent reporting.
            var unresolvedTeleports = 0
            var largeTimeGaps = 0
            for i in 1..<stage.samples.count {
                let dt = stage.samples[i].time - stage.samples[i - 1].time
                if dt > 10 { largeTimeGaps += 1 }
                let dm = metersBetween(stage.samples[i - 1].point, stage.samples[i].point)
                if dt > 0, dm > 25, (dm / dt) > options.maxPlausibleSpeedMPS {
                    unresolvedTeleports += 1
                }
            }

            let finalSpan = (stage.samples.last?.time ?? 0) - (stage.samples.first?.time ?? 0)
            let truncated = referenceDuration > 600 && finalSpan < referenceDuration * options.minCoverageFraction
            if truncated {
                localIssues.append(Issue(severity: .warning, code: "truncated-feed", driverID: drvID,
                                         message: "\(drvID) only covers \(Int(finalSpan)) s of \(Int(referenceDuration)) s session."))
            }
            if let retiredAt {
                localIssues.append(Issue(severity: .info, code: "driver-retired-or-stuck", driverID: drvID,
                                         message: "\(drvID) stopped permanently at t=\(Int(retiredAt)) s."))
            }

            let cleanedStints = cleanStints(stage.recording.stints)
            let cleanedStops = cleanPitStops(stage.recording.pitStops)
            let gridPos = stage.recording.gridPosition.flatMap { (1...24).contains($0) ? $0 : nil }

            let rec = DriverRecording(driver: stage.driver, samples: stage.samples,
                                      gridPosition: gridPos, stints: cleanedStints,
                                      pitStops: cleanedStops)
            let rep = DriverReport(
                driverID: drvID, inputSamples: stage.inputCount, outputSamples: stage.samples.count,
                totalDistanceMeters: cleanedDistance, invalidSamplesRemoved: stage.invalidRemoved,
                duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
                offTrackOutliersRemoved: stage.offTrackRemoved,
                teleportSpikesRemoved: teleportSpikesRemoved,
                frozenSamplesRemoved: frozenSamplesRemoved,
                stationarySamplesCollapsed: stationaryCollapsed,
                channelsSanitized: stage.channelsSanitized, headingsStabilized: headingsStabilized,
                unresolvedTeleports: unresolvedTeleports, largeTimeGaps: largeTimeGaps,
                dropped: false, dropReason: nil, retiredAtTime: retiredAt, truncatedFeed: truncated)
            return Stage2Result(recording: rec, report: rep, droppedDriver: nil, issues: localIssues)
        }

        var finalRecordings: [DriverRecording] = []
        finalRecordings.reserveCapacity(stage2Results.count)
        var driverReports: [DriverReport] = []
        driverReports.reserveCapacity(stage2Results.count)
        var droppedDrivers: [String] = []
        for res in stage2Results {
            if let rec = res.recording { finalRecordings.append(rec) }
            if let dropped = res.droppedDriver { droppedDrivers.append(dropped) }
            driverReports.append(res.report)
            issues.append(contentsOf: res.issues)
        }

        guard !finalRecordings.isEmpty else {
            throw ReplayError.invalid("No usable driver recordings remained after rectification.")
        }

        let cleanedTitle = cleanTitle(replay.title)
        let cleanedTotalLaps = replay.totalLaps.flatMap { (1...200).contains($0) ? $0 : nil }
        let rectified = try RaceReplay(version: 1, title: cleanedTitle, circuit: cleanedCircuit,
                                       recordings: finalRecordings, totalLaps: cleanedTotalLaps,
                                       startDate: replay.startDate).validated()

        let report = Report(
            title: rectified.title,
            inputDrivers: replay.recordings.count,
            outputDrivers: finalRecordings.count,
            droppedDrivers: droppedDrivers,
            inputSamples: driverReports.reduce(0) { $0 + $1.inputSamples },
            outputSamples: driverReports.reduce(0) { $0 + $1.outputSamples },
            invalidSamplesRemoved: driverReports.reduce(0) { $0 + $1.invalidSamplesRemoved },
            duplicateTimestampsRemoved: driverReports.reduce(0) { $0 + $1.duplicateTimestampsRemoved },
            offTrackOutliersRemoved: driverReports.reduce(0) { $0 + $1.offTrackOutliersRemoved },
            teleportSpikesRemoved: driverReports.reduce(0) { $0 + $1.teleportSpikesRemoved },
            frozenSamplesRemoved: driverReports.reduce(0) { $0 + $1.frozenSamplesRemoved },
            stationarySamplesCollapsed: driverReports.reduce(0) { $0 + $1.stationarySamplesCollapsed },
            channelsSanitized: driverReports.reduce(0) { $0 + $1.channelsSanitized },
            headingsStabilized: driverReports.reduce(0) { $0 + $1.headingsStabilized },
            unresolvedTeleports: driverReports.reduce(0) { $0 + $1.unresolvedTeleports },
            largeTimeGaps: driverReports.reduce(0) { $0 + $1.largeTimeGaps },
            fieldStopWindows: countContiguousWindows(fieldStopBins),
            circuitPointsBefore: replay.circuit.count,
            circuitPointsAfter: cleanedCircuit.count,
            drivers: driverReports,
            issues: issues
        )
        return (rectified, report)
    }

    static func rectifySaved(_ saved: SavedRaceReplay, options: Options = .default) throws -> (saved: SavedRaceReplay, report: Report) {
        let (rectified, report) = try rectify(saved.replay, options: options)
        let updated = SavedRaceReplay(version: saved.version, circuitID: saved.circuitID, year: saved.year,
                                      sessionKey: saved.sessionKey, downloadedAt: saved.downloadedAt, replay: rectified)
        return (updated, report)
    }

    /// Inspects and optionally rectifies a replay JSON file (`SavedRaceReplay` or `RaceReplay`).
    /// Never throws: corrupt, truncated, or unreadable files are reported with `.broken` status.
    static func inspectFile(at url: URL, options: Options = .default, writeIfChanged: Bool = false) -> FileAudit {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), !data.isEmpty else {
            return FileAudit(path: url.path, status: .broken, envelope: nil,
                             error: "File is unreadable or empty.", report: nil)
        }
        let decoder = JSONDecoder()
        if let saved = try? decoder.decode(SavedRaceReplay.self, from: data) {
            do {
                let (rectified, report) = try rectifySaved(saved, options: options)
                if writeIfChanged && !report.isClean {
                    let encoded = try JSONEncoder().encode(rectified)
                    try encoded.write(to: url, options: .atomic)
                }
                return FileAudit(path: url.path, status: report.isClean ? .clean : .rectified,
                                 envelope: "SavedRaceReplay", error: nil, report: report)
            } catch {
                return FileAudit(path: url.path, status: .broken, envelope: "SavedRaceReplay",
                                 error: error.localizedDescription, report: nil)
            }
        }
        if let raw = try? decoder.decode(RaceReplay.self, from: data) {
            do {
                let (rectified, report) = try rectify(raw, options: options)
                if writeIfChanged && !report.isClean {
                    let encoded = try JSONEncoder().encode(rectified)
                    try encoded.write(to: url, options: .atomic)
                }
                return FileAudit(path: url.path, status: report.isClean ? .clean : .rectified,
                                 envelope: "RaceReplay", error: nil, report: report)
            } catch {
                return FileAudit(path: url.path, status: .broken, envelope: "RaceReplay",
                                 error: error.localizedDescription, report: nil)
            }
        }
        return FileAudit(path: url.path, status: .broken, envelope: nil,
                         error: "Corrupt or unrecognized replay JSON.", report: nil)
    }

    static func auditDirectory(at directory: URL, options: Options = .default, writeChanges: Bool = false) -> [FileAudit] {
        guard let urls = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else {
            return []
        }
        return urls
            .filter { $0.pathExtension.lowercased() == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
            .map { inspectFile(at: $0, options: options, writeIfChanged: writeChanges) }
    }

    // MARK: - Algorithms

    private static func cleanTitle(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "Race Replay" }
        return String(trimmed.prefix(120))
    }

    private static func cleanDriverID(_ id: String, number: Int) -> String {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return String(trimmed.prefix(8)) }
        return String(max(0, min(999, number)))
    }

    private static func cleanDriver(_ driver: Driver) -> Driver {
        let number = max(0, min(999, driver.number))
        let id = cleanDriverID(driver.id, number: number)
        let nameTrimmed = driver.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = nameTrimmed.isEmpty ? "Driver \(number)" : String(nameTrimmed.prefix(80))
        let color = driver.color.range(of: "^#[0-9A-Fa-f]{6}$", options: .regularExpression) != nil ? driver.color : "#A7A7A7"
        return Driver(id: id, name: name, number: number, color: color, team: driver.team)
    }

    private static func cleanStints(_ stints: [TyreStint]?) -> [TyreStint]? {
        guard let stints, !stints.isEmpty else { return nil }
        let validCompounds: Set<String> = ["S", "M", "H", "I", "W"]
        var byLap: [Int: String] = [:]
        for stint in stints {
            let compound = stint.compound.uppercased()
            guard stint.startLap >= 1, validCompounds.contains(compound) else { continue }
            byLap[stint.startLap] = compound
        }
        let sorted = byLap.sorted { $0.key < $1.key }.map { TyreStint(startLap: $0.key, compound: $0.value) }
        return sorted.isEmpty ? nil : sorted
    }

    private static func cleanPitStops(_ stops: [PitStop]?) -> [PitStop]? {
        guard let stops, !stops.isEmpty else { return nil }
        let sorted = stops
            .filter { $0.lap >= 1 && $0.entryTime.isFinite && $0.exitTime.isFinite && $0.entryTime >= 0 && $0.exitTime > $0.entryTime && $0.exitTime <= 86_400 }
            .sorted { $0.entryTime < $1.entryTime }
        var result: [PitStop] = []
        for stop in sorted {
            if let last = result.last, stop.entryTime < last.exitTime { continue }
            let laneDuration = stop.exitTime - stop.entryTime
            let stationary = stop.stationary.flatMap { ($0.isFinite && $0 > 0 && $0 <= laneDuration) ? $0 : nil }
            result.append(PitStop(lap: stop.lap, entryTime: stop.entryTime, exitTime: stop.exitTime, stationary: stationary))
        }
        return result.isEmpty ? nil : result
    }

    private static func sanitizeChannels(_ sample: PositionSample) -> (PositionSample, Int) {
        var changes = 0
        var heading = sample.heading
        if !heading.isFinite {
            heading = 0; changes += 1
        } else if heading < 0 || heading >= 360 {
            heading = (heading.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
            if heading >= 360 { heading = 0 }
            changes += 1
        }

        var speed = sample.speedKPH
        if let s = speed, !s.isFinite || s < 0 || s > 500 {
            speed = nil; changes += 1
        }

        func cleanPedal(_ raw: Double?) -> Double? {
            guard let v = raw else { return nil }
            if !v.isFinite || v < 0 { changes += 1; return nil }
            if v <= 1 { return v }
            if v <= 100 { changes += 1; return v / 100.0 }
            changes += 1
            return nil
        }
        let throttle = cleanPedal(sample.throttle)
        let brake = cleanPedal(sample.brake)

        var gear = sample.gear
        if let g = gear, !(0...8).contains(g) { gear = nil; changes += 1 }

        var rpm = sample.rpm
        if let r = rpm, !(0...25_000).contains(r) { rpm = nil; changes += 1 }

        var position = sample.racePosition
        if let p = position, !(1...24).contains(p) { position = nil; changes += 1 }

        var gap = sample.gapToLeader
        if position == 1, gap != 0, gap != nil {
            gap = 0; changes += 1
        } else if let g = gap, !g.isFinite || g < 0 || g > 86_400 {
            gap = nil; changes += 1
        }

        let cleaned = PositionSample(time: sample.time, latitude: sample.latitude, longitude: sample.longitude,
                                     heading: heading, speedKPH: speed, racePosition: position,
                                     gapToLeader: gap, throttle: throttle, brake: brake,
                                     drs: sample.drs, gear: gear, rpm: rpm)
        return (cleaned, changes)
    }

    private static func telemetryRichness(_ s: PositionSample) -> Int {
        var score = 0
        if s.speedKPH != nil { score += 1 }
        if s.racePosition != nil { score += 1 }
        if s.throttle != nil { score += 1 }
        if s.brake != nil { score += 1 }
        if s.gear != nil { score += 1 }
        if s.rpm != nil { score += 1 }
        return score
    }

    /// Removes isolated single-sample spikes and short 1–4 sample teleport bursts that jump away
    /// at physically impossible speed (> `maxSpeedMPS`) and return to the real track trajectory.
    private static func removeTeleportBursts(_ samples: [PositionSample], maxSpeedMPS: Double) -> ([PositionSample], Int) {
        guard samples.count >= 3 else { return (samples, 0) }
        var kept: [PositionSample] = []
        kept.reserveCapacity(samples.count)
        kept.append(samples[0])
        var removed = 0
        var i = 1
        let maxBurst = 4

        while i < samples.count {
            let anchor = kept[kept.count - 1]
            let dt = samples[i].time - anchor.time
            let dm = metersBetween(anchor.point, samples[i].point)
            let isJump = dt > 0 && dm > 25 && dm > maxSpeedMPS * dt + 20

            if isJump {
                // Look ahead up to `maxBurst` samples to see if the car returns to a plausible trajectory from `anchor`.
                var rejoinIndex: Int?
                let limit = min(samples.count - 1, i + maxBurst)
                if i < limit {
                    for j in (i + 1)...limit {
                        let spanDT = samples[j].time - anchor.time
                        let spanDM = metersBetween(anchor.point, samples[j].point)
                        if spanDT > 0 && spanDM <= maxSpeedMPS * spanDT + 25 {
                            rejoinIndex = j
                            break
                        }
                    }
                }
                if let rejoin = rejoinIndex {
                    removed += (rejoin - i)
                    i = rejoin
                    continue
                }
            }
            kept.append(samples[i])
            i += 1
        }
        return (kept, removed)
    }

    /// Detects brief mid-motion GPS freezes (car reports stationary coordinates while speed > 15 km/h
    /// or immediately snaps forward at > maxSpeedMPS once unfrozen) outside field-wide stops, and removes
    /// the interior frozen duplicates so playback interpolates cleanly without freezing and teleporting.
    private static func repairFrozenMotion(_ samples: [PositionSample], maxFreezeSeconds: Double,
                                           maxSpeedMPS: Double, fieldStopBins: [Bool]) -> ([PositionSample], Int) {
        guard samples.count >= 4 else { return (samples, 0) }
        var keep = [Bool](repeating: true, count: samples.count)
        var removed = 0
        var i = 0

        while i < samples.count - 2 {
            var j = i + 1
            while j < samples.count && metersBetween(samples[i].point, samples[j].point) < 0.15 {
                j += 1
            }
            // Frozen run covers indices i...(j - 1); next moved sample is j (if j < samples.count).
            let runEnd = j - 1
            let freezeCount = runEnd - i
            if freezeCount >= 2 && j < samples.count {
                let freezeDuration = samples[runEnd].time - samples[i].time
                if freezeDuration > 0.4 && freezeDuration <= maxFreezeSeconds && !isFieldStopped(at: samples[i].time, bins: fieldStopBins) {
                    let catchupDT = samples[j].time - samples[runEnd].time
                    let catchupDM = metersBetween(samples[runEnd].point, samples[j].point)
                    let totalDT = samples[j].time - samples[i].time
                    let totalDM = metersBetween(samples[i].point, samples[j].point)
                    let reportingFastSpeed = (i...runEnd).contains { (samples[$0].speedKPH ?? 0) > 15 }
                    let snappedForward = catchupDT > 0 && catchupDM > 20 && (catchupDM / catchupDT) > maxSpeedMPS * 0.85
                    let plausibleAcrossWholeSpan = totalDT > 0 && (totalDM / totalDT) <= maxSpeedMPS + 5

                    if (reportingFastSpeed || snappedForward) && plausibleAcrossWholeSpan {
                        for k in (i + 1)...runEnd {
                            keep[k] = false
                            removed += 1
                        }
                    }
                }
            }
            i = max(i + 1, j)
        }

        guard removed > 0 else { return (samples, 0) }
        var result: [PositionSample] = []
        result.reserveCapacity(samples.count - removed)
        for idx in samples.indices where keep[idx] { result.append(samples[idx]) }
        return (result, removed)
    }

    /// Identifies 10-second bins where >= 50% of active drivers are stationary (starting grid, red flag, post-finish).
    private static func computeFieldStopBins(stages: [[PositionSample]], duration: Double) -> [Bool] {
        guard stages.count >= 2, duration > 10 else { return [] }
        let binSize = 10.0
        let binCount = max(1, Int(ceil(duration / binSize)))
        var stoppedVotes = [Int](repeating: 0, count: binCount)
        var totalVotes = [Int](repeating: 0, count: binCount)

        for samples in stages where samples.count >= 2 {
            var binIdx = 0
            var sampleIdx = 0
            while binIdx < binCount {
                let t0 = Double(binIdx) * binSize
                let t1 = t0 + binSize
                while sampleIdx + 1 < samples.count && samples[sampleIdx].time < t0 { sampleIdx += 1 }
                if samples[sampleIdx].time >= t1 { binIdx += 1; continue }
                let startSample = samples[sampleIdx]
                var endIdx = sampleIdx
                while endIdx + 1 < samples.count && samples[endIdx + 1].time <= t1 { endIdx += 1 }
                if endIdx > sampleIdx {
                    totalVotes[binIdx] += 1
                    let moved = metersBetween(startSample.point, samples[endIdx].point)
                    if moved < 5 { stoppedVotes[binIdx] += 1 }
                }
                binIdx += 1
            }
        }
        return (0..<binCount).map { totalVotes[$0] >= 2 && Double(stoppedVotes[$0]) / Double(totalVotes[$0]) >= 0.5 }
    }

    private static func isFieldStopped(at time: Double, bins: [Bool]) -> Bool {
        guard !bins.isEmpty else { return false }
        let idx = max(0, min(bins.count - 1, Int(time / 10.0)))
        return bins[idx]
    }

    private static func countContiguousWindows(_ bins: [Bool]) -> Int {
        var windows = 0
        var active = false
        for flag in bins {
            if flag && !active { windows += 1; active = true }
            else if !flag { active = false }
        }
        return windows
    }

    /// Detects if a driver permanently stopped moving while the rest of the field continued racing.
    private static func detectRetirementTime(_ samples: [PositionSample], fieldStopBins: [Bool], referenceDuration: Double) -> Double? {
        guard samples.count >= 2, referenceDuration > 300 else { return nil }
        let last = samples[samples.count - 1]
        var idx = samples.count - 1
        while idx > 0 && metersBetween(samples[idx - 1].point, last.point) < 3.0 {
            idx -= 1
        }
        let stopStart = samples[idx].time
        let stopDuration = last.time - stopStart
        guard stopDuration >= 180 else { return nil }
        // Count how many 10-second bins during this car's terminal stop had the field actually racing.
        let startBin = max(0, Int(stopStart / 10.0))
        let endBin = min(max(0, fieldStopBins.count - 1), Int(last.time / 10.0))
        guard endBin >= startBin, !fieldStopBins.isEmpty else { return nil }
        var racingBins = 0
        for b in startBin...endBin where !fieldStopBins[b] { racingBins += 1 }
        return racingBins >= 12 ? stopStart : nil // >= 2 minutes stopped while the field raced
    }

    /// Collapses redundant identical interior samples inside long stationary spans (> 30 s)
    /// while preserving exact arrival, departure, and any telemetry/position changes.
    private static func collapseStationaryRuns(_ samples: [PositionSample]) -> ([PositionSample], Int) {
        guard samples.count >= 4 else { return (samples, 0) }
        var output: [PositionSample] = [samples[0]]
        output.reserveCapacity(samples.count)
        var collapsed = 0
        var i = 1

        while i < samples.count - 1 {
            let prev = output[output.count - 1]
            let cur = samples[i]
            let next = samples[i + 1]
            let sameSpot = metersBetween(prev.point, cur.point) < 0.05 && metersBetween(cur.point, next.point) < 0.05
            let sameMeta = cur.racePosition == prev.racePosition && cur.speedKPH == prev.speedKPH
                && cur.gear == prev.gear && cur.drs == prev.drs
                && cur.rpm == prev.rpm && cur.throttle == prev.throttle && cur.brake == prev.brake
            let keepPeriodicAnchor = (cur.time - prev.time) >= 30
            if sameSpot && sameMeta && !keepPeriodicAnchor {
                collapsed += 1
            } else {
                output.append(cur)
            }
            i += 1
        }
        output.append(samples[samples.count - 1])
        return (output, collapsed)
    }

    /// Recomputes headings along movement vectors and holds the last valid heading while stationary
    /// so stopped cars never snap to 0° North.
    private static func stabilizeHeadings(_ samples: [PositionSample]) -> ([PositionSample], Int) {
        guard samples.count >= 2 else { return (samples, 0) }
        var out = samples
        var changed = 0
        var lastValidHeading: Double?

        // Seed initial heading from the first real movement vector if sample 0 was stationary with 0°.
        for i in 0..<(samples.count - 1) {
            if metersBetween(samples[i].point, samples[i + 1].point) >= 0.5 {
                lastValidHeading = samples[i].point.bearing(to: samples[i + 1].point)
                break
            }
        }

        for i in 0..<samples.count {
            let cur = samples[i]
            let prev = samples[max(0, i - 1)]
            let next = samples[min(samples.count - 1, i + 1)]
            let moveDist = metersBetween(prev.point, next.point)
            let targetHeading: Double
            if moveDist >= 0.5 {
                targetHeading = prev.point.bearing(to: next.point)
                lastValidHeading = targetHeading
            } else if let held = lastValidHeading {
                targetHeading = held
            } else {
                targetHeading = cur.heading
            }
            let diff = abs(((targetHeading - cur.heading + 540).truncatingRemainder(dividingBy: 360)) - 180)
            if moveDist < 0.5 && diff > 10 {
                out[i] = PositionSample(time: cur.time, latitude: cur.latitude, longitude: cur.longitude,
                                        heading: targetHeading, speedKPH: cur.speedKPH,
                                        racePosition: cur.racePosition, gapToLeader: cur.gapToLeader,
                                        throttle: cur.throttle, brake: cur.brake, drs: cur.drs,
                                        gear: cur.gear, rpm: cur.rpm)
                changed += 1
            }
        }
        return (out, changed)
    }

    // MARK: - WGS-84 Fast Geodesic Helpers

    private static func metersBetween(_ a: GeoPoint, _ b: GeoPoint) -> Double {
        let degToRad = Double.pi / 180.0
        let lat1 = a.latitude * degToRad
        let lat2 = b.latitude * degToRad
        let dLat = lat2 - lat1
        var dLonDeg = b.longitude - a.longitude
        if dLonDeg > 180 { dLonDeg -= 360 } else if dLonDeg < -180 { dLonDeg += 360 }
        let dLon = dLonDeg * degToRad
        let midLat = 0.5 * (lat1 + lat2)
        let sinLat = sin(midLat)
        let denom = 1.0 - 0.0066943799901413165 * sinLat * sinLat
        let sqrtDenom = denom.squareRoot()
        let rn = 6_378_137.0 / sqrtDenom
        let rm = 6_378_137.0 * (1.0 - 0.0066943799901413165) / (denom * sqrtDenom)
        let dy = dLat * rm
        let dx = dLon * rn * cos(midLat)
        return (dx * dx + dy * dy).squareRoot()
    }

    private static func totalDistanceMeters(_ samples: [PositionSample]) -> Double {
        guard samples.count >= 2 else { return 0 }
        var total = 0.0
        for i in 1..<samples.count {
            total += metersBetween(samples[i - 1].point, samples[i].point)
        }
        return total
    }
}
