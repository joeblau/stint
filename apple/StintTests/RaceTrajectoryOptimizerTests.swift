import XCTest
import simd
@testable import Stint

final class RaceTrajectoryOptimizerTests: XCTestCase {
    private func makeDriver(_ id: String, number: Int, color: String = "#E80020") -> Driver {
        Driver(id: id, name: "Driver \(id)", number: number, color: color, team: "Team")
    }

    /// Builds a synthetic trace along a surveyed `MiamiRoad` at `stationAt(time)` with signed lateral offset `lateralAt(time)`.
    private func roadRecording(
        _ id: String,
        number: Int,
        road: MiamiRoad,
        duration: Double = 35.0,
        step: Double = 0.25,
        gridPosition: Int? = nil,
        pitStops: [PitStop]? = nil,
        distanceAt: (Double) -> Double,
        lateralAt: (Double) -> Double = { _ in 0 },
        speedKPHAt: ((Double) -> Double)? = nil
    ) -> DriverRecording {
        let n = road.stations.count
        let lap = Double(road.lapLengthMeters)
        let samples = stride(from: 0.0, through: duration, by: step).map { t -> PositionSample in
            let s = distanceAt(t)
            let wrapped = (s.truncatingRemainder(dividingBy: lap) + lap).truncatingRemainder(dividingBy: lap)
            let u = wrapped / lap * Double(n)
            let i = Int(floor(u)) % n
            let f = Float(u - floor(u))
            let j = (i + 1) % n
            let a = road.stations[i].center
            let b = road.stations[j].center
            let center = a + f * (b - a)
            let prev = road.stations[(i + n - 2) % n].center
            let next = road.stations[(i + 2) % n].center
            let fwd = simd_normalize(SIMD3<Float>(next.x - prev.x, 0, next.z - prev.z))
            let right = simd_normalize(SIMD3<Float>(-fwd.z, 0, fwd.x))
            let lat = Float(lateralAt(t))
            let pos = center + right * lat
            let point = road.shift(road.origin, by: pos)
            let heading = (Double(atan2(fwd.x, -fwd.z)) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
            let spd = speedKPHAt?(t) ?? ((distanceAt(t + 0.1) - distanceAt(max(0, t - 0.1))) / (t > 0 ? 0.2 : 0.1) * 3.6)
            return PositionSample(
                time: t,
                latitude: point.latitude,
                longitude: point.longitude,
                heading: heading,
                speedKPH: max(0, min(360, spd)),
                racePosition: number,
                gapToLeader: Double(number - 1) * 0.5,
                throttle: spd > 20 ? 0.85 : 0.0,
                brake: spd < 10 ? 1.0 : 0.0,
                drs: spd > 260,
                gear: spd < 5 ? 0 : 5,
                rpm: spd < 5 ? 4_000 : 11_200
            )
        }
        return DriverRecording(
            driver: makeDriver(id, number: number),
            samples: samples,
            gridPosition: gridPosition ?? number,
            stints: [TyreStint(startLap: 1, compound: "M")],
            pitStops: pitStops
        )
    }

    private func circuitOutline(from road: MiamiRoad) -> [GeoPoint] {
        let pts = road.stations.map { road.shift(road.origin, by: $0.center) }
        return pts + [pts[0]]
    }

    func testSoloCarSnapsToOptimalRacingLineWithZeroOffTrack() throws {
        let road = try MiamiRoad(circuit: .miami)
        // Car wanders wildly (±4.5 m sinusoidal GPS error, including over the edge) around Miami Turn 1–5.
        let rec = roadRecording("VER", number: 1, road: road, duration: 30) { t in
            260.0 + 42.0 * t
        } lateralAt: { t in
            sin(t * 1.4) * 5.2
        }
        let raw = try RaceReplay(version: 1, title: "Miami Solo", circuit: circuitOutline(from: road), recordings: [rec]).validated()

        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "miami", road: road)
        XCTAssertEqual(optimized.trajectoryVersion, RaceTrajectoryOptimizer.currentVersion)
        let before = try XCTUnwrap(report.before)
        let after = try XCTUnwrap(report.after)
        XCTAssertGreaterThan(before.meanRacingLineErrorMeters, 2.0)
        XCTAssertLessThan(after.meanRacingLineErrorMeters, 0.12)
        XCTAssertGreaterThan(after.onRacingLineFraction, 0.97)
        XCTAssertEqual(after.offTrackMovingSamples, 0)
        XCTAssertEqual(after.totalBoxOverlaps, 0)

        // Verify outside-apex-outside behavior at Miami Turn 1 apex (~station 200) through ReplayMotion too.
        let motionAudit = try RaceTrajectoryOptimizer.audit(
            optimized, circuitID: "miami", road: road, sampleStep: 0.10, useMotionInterpolation: true
        )
        XCTAssertEqual(motionAudit.offTrackMovingSamples, 0)
        XCTAssertLessThan(motionAudit.meanRacingLineErrorMeters, 0.15)
        XCTAssertGreaterThan(motionAudit.onRacingLineFraction, 0.95)
    }

    func testSingleFileTrainStaysOnRacingLineAndAvoidsNoseToTailOverlap() throws {
        let road = try MiamiRoad(circuit: .miami)
        // Three cars in a train: A ahead, B following 18 m behind (should stay on racing line!),
        // and C with a noisy GPS dip down to 3.8 m behind B without overtaking (resolved longitudinally, on racing line!).
        let a = roadRecording("VER", number: 1, road: road, duration: 28) { t in 300.0 + 45.0 * t } lateralAt: { _ in 2.5 }
        let b = roadRecording("NOR", number: 2, road: road, duration: 28) { t in 282.0 + 45.0 * t } lateralAt: { _ in -2.5 }
        let c = roadRecording("LEC", number: 3, road: road, duration: 28) { t in
            let wobble = (t > 10 && t < 14) ? 2.4 * sin((t - 10) * .pi / 4.0) : 0.0
            return 275.5 + 45.0 * t + wobble
        } lateralAt: { _ in 1.8 }

        let raw = try RaceReplay(version: 1, title: "Train", circuit: circuitOutline(from: road), recordings: [a, b, c]).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "miami", road: road)

        let after = try XCTUnwrap(report.after)
        XCTAssertEqual(after.totalBoxOverlaps, 0, "Zero nose-to-tail overlaps in train")
        XCTAssertEqual(after.offTrackMovingSamples, 0)
        XCTAssertGreaterThan(after.onRacingLineFraction, 0.95, "Cars in a single-file train must stay glued to the racing line")
        XCTAssertLessThan(after.meanRacingLineErrorMeters, 0.15)

        // Verify 0 overlaps through fitted ReplayMotion at 20 Hz.
        let motionAudit = try RaceTrajectoryOptimizer.audit(
            optimized, circuitID: "miami", road: road, sampleStep: 0.05, useMotionInterpolation: true
        )
        XCTAssertEqual(motionAudit.totalBoxOverlaps, 0)
    }

    func testCleanOvertakePullsOffRacingLineAndMergesBackWithZeroOverlapsAt60Hz() throws {
        let road = try MiamiRoad(circuit: .austin)
        // Find Austin's longest straight (COTA back straight) so a 180–194 km/h pass runs on a
        // realistic overtaking zone rather than 19 G through a slow hairpin.
        let n = road.stations.count
        var bestStart = 0, bestLen = 0, curStart = 0, curLen = 0
        for i in 0..<n {
            if abs(road.bend[i]) < 0.006 {
                if curLen == 0 { curStart = i }
                curLen += 1
                if curLen > bestLen { bestLen = curLen; bestStart = curStart }
            } else {
                curLen = 0
            }
        }
        let straightStart = Double(road.stationDistance[bestStart]) + 40.0
        // Car B closes from 30 m behind A at 4 m/s, overtakes cleanly around t = 7.5 s, and pulls clear.
        let a = roadRecording("NOR", number: 1, road: road, duration: 18) { t in straightStart + 45.0 * t }
        let b = roadRecording("VER", number: 2, road: road, duration: 18) { t in straightStart - 30.0 + 49.0 * t }
        let raw = try RaceReplay(version: 1, title: "Austin Pass", circuit: circuitOutline(from: road), recordings: [a, b]).validated()
        let overtake = OvertakeEvent(id: "ot-1", time: 7.5, overtakingDriverID: "VER", overtakenDriverID: "NOR", position: 1)

        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "austin", road: road, overtakes: [overtake])
        XCTAssertGreaterThanOrEqual(report.passingEncounters, 1)
        XCTAssertGreaterThan(try XCTUnwrap(report.before).movingBoxOverlaps, 0, "Raw recordings overlap right on top of each other")
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0)

        // Verify through full ReplayMotion + RaceFormation + MiamiRoad playback at 60 Hz!
        let prepared = optimized.preparingMotion()
        let timing = RaceTiming(replay: prepared)
        let formation = RaceFormation(replay: prepared, timing: timing)
        let guide = RacingLine(road: road, simulated: true)

        var maxSideBySideSeparation: Float = 0
        var prevPositions: [String: SIMD3<Float>] = [:]
        for tick in 0...(18 * 60) {
            let t = Double(tick) / 60.0
            let rawPos = prepared.recordings.map { $0.position(at: t) }
            let placed = formation.place(rawPos, at: t)
            XCTAssertTrue(placed.allSatisfy { $0.lateralOffset == 0 }, "Optimized trajectories should not inject conflicting runtime lateral offsets")
            let poses = road.place(placed)
            let pA = poses[0], pB = poses[1]
            XCTAssertTrue(pA.onCircuit && pB.onCircuit)
            XCTAssertLessThan(abs(pA.line), pA.width - 0.96, "Car A stays inside asphalt at t=\(t)")
            XCTAssertLessThan(abs(pB.line), pB.width - 0.96, "Car B stays inside asphalt at t=\(t)")

            // Check exact 2D OBB non-overlap at 60 Hz!
            let delta = SIMD2<Float>(pB.position.x - pA.position.x, pB.position.z - pA.position.z)
            let fwd = simd_normalize(SIMD2<Float>(pA.forward.x, pA.forward.z))
            let rgt = SIMD2<Float>(-fwd.y, fwd.x)
            let along = abs(simd_dot(delta, fwd))
            let across = abs(simd_dot(delta, rgt))
            XCTAssertFalse(along < 5.5 && across < 1.95, "Physical overlap at t=\(t): along=\(along)m across=\(across)m")
            if along < 5.0 {
                maxSideBySideSeparation = max(maxSideBySideSeparation, across)
            }

            // Well before (t=1.0) and well after (t=16.5) the pass, BOTH cars must be back on the racing line!
            if abs(t - 1.0) < 0.01 || abs(t - 16.5) < 0.01 {
                let goalA = guide.offset(station: pA.station, fraction: pA.fraction)
                let goalB = guide.offset(station: pB.station, fraction: pB.fraction)
                XCTAssertLessThan(abs(pA.line - goalA), 0.35, "Car A back on racing line at t=\(t)")
                XCTAssertLessThan(abs(pB.line - goalB), 0.35, "Car B back on racing line at t=\(t)")
            }

            // No frame-to-frame teleport jumps at 60 Hz!
            for pose in poses {
                if let last = prevPositions[pose.id] {
                    XCTAssertLessThan(simd_distance(pose.position, last), 1.6, "Smooth 60 Hz motion for \(pose.id) at t=\(t)")
                }
                prevPositions[pose.id] = pose.position
            }
        }
        XCTAssertGreaterThan(maxSideBySideSeparation, 2.3, "Passing cars must hold clear lateral separation alongside")
    }

    func testTightHairpinTrainStaysOnRacingLineWithZeroInsideCurveOverlaps() throws {
        // Monaco's sharpest bend (Fairmont Hairpin): 4 cars nose-to-tail at realistic 54 km/h (15 m/s)
        // bunched only 3.2 m apart in raw GPS must resolve strictly single-file on the racing line with 0 overlaps.
        let road = try MiamiRoad(circuit: .monaco)
        let hairpinStation = try XCTUnwrap(road.bend.indices.max { abs(road.bend[$0]) < abs(road.bend[$1]) })
        let hairpinDist = Double(road.stationDistance[hairpinStation])
        let recs = (0..<4).map { idx in
            roadRecording("M\(idx + 1)", number: idx + 1, road: road, duration: 16) { t in
                (hairpinDist - 120.0 - Double(idx) * 3.2) + 15.0 * t
            }
        }
        let raw = try RaceReplay(version: 1, title: "Monaco Hairpin", circuit: circuitOutline(from: road), recordings: recs).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "monaco", road: road)

        let after = try XCTUnwrap(report.after)
        XCTAssertEqual(after.totalBoxOverlaps, 0, "Zero overlaps through Monaco's tightest hairpin")
        XCTAssertEqual(after.offTrackMovingSamples, 0, "Zero off-track chord cuts through Monaco's tightest hairpin")
        XCTAssertGreaterThan(after.onRacingLineFraction, 0.95)

        let motionAudit = try RaceTrajectoryOptimizer.audit(
            optimized, circuitID: "monaco", road: road, sampleStep: 0.10, useMotionInterpolation: true
        )
        XCTAssertEqual(motionAudit.totalBoxOverlaps, 0)
        XCTAssertEqual(motionAudit.offTrackMovingSamples, 0)
    }

    func testNarrowTrackMultiCarSqueezeStaysInsideAsphaltWithZeroOverlaps() throws {
        // Baku has the narrowest surveyed section on the 2026 calendar (hw = 3.80 m).
        let road = try MiamiRoad(circuit: .baku)
        let narrowStation = try XCTUnwrap(road.stations.indices.min { road.stations[$0].halfWidth < road.stations[$1].halfWidth })
        let narrowDist = Double(road.stationDistance[narrowStation])
        // Send 4 cars arriving at the EXACT same narrow castle section simultaneously!
        let recs = (0..<4).map { idx in
            roadRecording("C\(idx + 1)", number: idx + 1, road: road, duration: 16) { t in
                let start = narrowDist - 240.0 - Double(idx) * 0.8
                return start + (30.0 + Double(idx) * 0.1) * t
            }
        }
        let raw = try RaceReplay(version: 1, title: "Baku Squeeze", circuit: circuitOutline(from: road), recordings: recs).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "baku", road: road)

        let after = try XCTUnwrap(report.after)
        XCTAssertEqual(after.totalBoxOverlaps, 0, "4 cars entering narrow Baku castle must have 0 overlaps")
        XCTAssertEqual(after.offTrackMovingSamples, 0, "All 4 cars must stay strictly inside Baku walls")

        let motionAudit = try RaceTrajectoryOptimizer.audit(
            optimized, circuitID: "baku", road: road, sampleStep: 0.10, useMotionInterpolation: true
        )
        XCTAssertEqual(motionAudit.totalBoxOverlaps, 0)
        XCTAssertEqual(motionAudit.offTrackMovingSamples, 0)
    }

    func testStandingStartGridOverlapsAreResolvedCleanly() throws {
        let road = try MiamiRoad(circuit: .sepang)
        // Mimic Sepang 2026 where stationary grid cars sit 0.2 m apart at t = 0..4 s, then launch.
        let recs = (0..<6).map { idx in
            roadRecording("G\(idx + 1)", number: idx + 1, road: road, duration: 18, gridPosition: idx + 1) { t in
                let launch = max(0.0, t - 4.0)
                let dist = 0.5 * 8.0 * min(launch, 6.0) * min(launch, 6.0) + max(0.0, launch - 6.0) * 48.0
                return 200.0 + dist + Double(idx) * 0.15
            } speedKPHAt: { t in
                let launch = max(0.0, t - 4.0)
                return min(180.0, launch * 28.8)
            }
        }
        let raw = try RaceReplay(version: 1, title: "Sepang Grid", circuit: circuitOutline(from: road), recordings: recs).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "sepang", road: road)

        XCTAssertGreaterThan(try XCTUnwrap(report.before).stationaryBoxOverlaps, 0)
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0, "Grid & launch overlaps must both resolve to 0")

        let motionAudit = try RaceTrajectoryOptimizer.audit(
            optimized, circuitID: "sepang", road: road, sampleStep: 0.10, useMotionInterpolation: true
        )
        XCTAssertEqual(motionAudit.totalBoxOverlaps, 0)
    }

    func testSuzukaCrossoverDecksDoNotFalselyDisplaceEachOther() throws {
        let road = try MiamiRoad(circuit: .suzuka)
        // Find upper deck and lower crossover stations from `MiamiRoad.structures.decks`.
        let deck = try XCTUnwrap(road.structures.decks.first)
        let upperCenter = road.stations[(deck.first + deck.last) / 2].center
        // Find the lower station directly underneath `upperCenter` in XZ with > 4 m height separation.
        let lowerStation = try XCTUnwrap(road.stations.indices.min { a, b in
            let da = abs(road.stations[a].center.y - upperCenter.y) > 4.0
                ? simd_distance_squared(SIMD2(road.stations[a].center.x, road.stations[a].center.z), SIMD2(upperCenter.x, upperCenter.z))
                : Float.infinity
            let db = abs(road.stations[b].center.y - upperCenter.y) > 4.0
                ? simd_distance_squared(SIMD2(road.stations[b].center.x, road.stations[b].center.z), SIMD2(upperCenter.x, upperCenter.z))
                : Float.infinity
            return da < db
        })
        let upperS = Double(road.stationDistance[(deck.first + deck.last) / 2])
        let lowerS = Double(road.stationDistance[lowerStation])

        // Both cars pass the exact same (x, z) crossing point at t = 5.0 s on different decks!
        let upperCar = roadRecording("UP", number: 1, road: road, duration: 10) { t in upperS + (t - 5.0) * 50.0 }
        let lowerCar = roadRecording("LO", number: 2, road: road, duration: 10) { t in lowerS + (t - 5.0) * 50.0 }
        let raw = try RaceReplay(version: 1, title: "Suzuka Crossover", circuit: circuitOutline(from: road), recordings: [upperCar, lowerCar]).validated()

        let (_, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "suzuka", road: road)
        XCTAssertEqual(report.passingEncounters, 0, "Cars on different bridge decks must not trigger a passing maneuver")
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0)
        XCTAssertGreaterThan(try XCTUnwrap(report.after).onRacingLineFraction, 0.96)
    }

    func testPitLaneQueueAndPitBoxPassHaveZeroOverlaps() throws {
        let road = try MiamiRoad(circuit: .miami)
        let pitCount = road.pit.count
        XCTAssertGreaterThan(pitCount, 40)

        func pitRecording(_ id: String, number: Int, arcAt: (Double) -> Float, speedAt: (Double) -> Double) -> DriverRecording {
            var pitArc = [Float](repeating: 0, count: pitCount)
            for k in 1..<pitCount {
                pitArc[k] = pitArc[k - 1] + simd_distance(SIMD2(road.pit[k].x, road.pit[k].z), SIMD2(road.pit[k - 1].x, road.pit[k - 1].z))
            }
            let maxArc = pitArc[pitCount - 1]
            let samples = stride(from: 0.0, through: 16.0, by: 0.25).map { t -> PositionSample in
                let target = min(maxArc, max(0, arcAt(t)))
                var lo = 0, hi = pitCount - 1
                while lo + 1 < hi {
                    let mid = (lo + hi) / 2
                    if pitArc[mid] <= target { lo = mid } else { hi = mid }
                }
                let span = max(1e-4, pitArc[hi] - pitArc[lo])
                let f = (target - pitArc[lo]) / span
                let pos = road.pit[lo] + f * (road.pit[hi] - road.pit[lo])
                let dir = road.pitDirection(at: target)
                let pt = road.shift(road.origin, by: pos)
                let hdg = (Double(atan2(dir.x, -dir.z)) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
                return PositionSample(time: t, latitude: pt.latitude, longitude: pt.longitude, heading: hdg, speedKPH: speedAt(t))
            }
            return DriverRecording(
                driver: makeDriver(id, number: number),
                samples: samples,
                pitStops: [PitStop(lap: 1, entryTime: 0, exitTime: 16, stationary: nil)]
            )
        }

        // Car A is stopped in its pit box at arc = 120 m; Car B drives past at 18 m/s; Car C follows 2 m behind B (queue!).
        let boxCar = pitRecording("BOX", number: 1, arcAt: { _ in 120 }, speedAt: { _ in 0 })
        let passCar = pitRecording("PAS", number: 2, arcAt: { t in Float(20.0 + 18.0 * t) }, speedAt: { _ in 65 })
        let tailCar = pitRecording("QUE", number: 3, arcAt: { t in Float(18.0 + 18.0 * t) }, speedAt: { _ in 65 })

        let raw = try RaceReplay(version: 1, title: "Pit Lane", circuit: circuitOutline(from: road), recordings: [boxCar, passCar, tailCar]).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "miami", road: road)
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0, "Pit box pass and pit queue must have 0 overlaps")

        // Verify in 3D MiamiRoad.place as well (pitLateralAllowance expands cleanly for passing a stopped pit car!).
        let prepared = optimized.preparingMotion()
        for tick in 0...(16 * 10) {
            let t = Double(tick) / 10.0
            let poses = road.place(prepared.recordings.map { $0.position(at: t) })
            for i in 0..<poses.count {
                for j in (i + 1)..<poses.count {
                    let delta = SIMD2<Float>(poses[j].position.x - poses[i].position.x, poses[j].position.z - poses[i].position.z)
                    let fwd = simd_normalize(SIMD2<Float>(poses[i].forward.x, poses[i].forward.z))
                    let rgt = SIMD2<Float>(-fwd.y, fwd.x)
                    XCTAssertFalse(abs(simd_dot(delta, fwd)) < 5.4 && abs(simd_dot(delta, rgt)) < 1.9,
                                   "3D pit overlap between \(poses[i].id) and \(poses[j].id) at t=\(t)")
                }
            }
        }
    }

    func testTelemetryChannelsAndMovingStartDelayArePreserved() throws {
        let road = try MiamiRoad(circuit: .monaco)
        let full = roadRecording("LEC", number: 16, road: road, duration: 20) { t in 100.0 + 35.0 * t }
        // Delay driver's first real fix until t = 5.0 s (OpenF1 duplicated-opening-fix convention).
        let delayedSamples = full.samples.filter { $0.time >= 5.0 }
        let first = delayedSamples[0]
        let padded = PositionSample(time: 0, latitude: first.latitude, longitude: first.longitude, heading: first.heading, speedKPH: nil)
        let delayedRec = DriverRecording(
            driver: full.driver,
            samples: [padded] + delayedSamples,
            gridPosition: 3,
            stints: [TyreStint(startLap: 1, compound: "S"), TyreStint(startLap: 2, compound: "H")],
            pitStops: [PitStop(lap: 2, entryTime: 18, exitTime: 19.5, stationary: 1.0)]
        )
        XCTAssertEqual(delayedRec.movingStartDelay, 5.0)

        let raw = try RaceReplay(version: 1, title: "Monaco Delay", circuit: circuitOutline(from: road), recordings: [delayedRec], totalLaps: 78).validated()
        let (optimized, _) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "monaco", road: road)
        let out = try XCTUnwrap(optimized.recordings.first)

        XCTAssertEqual(out.movingStartDelay, 5.0, "movingStartDelay must be preserved identically")
        XCTAssertEqual(out.gridPosition, 3)
        XCTAssertEqual(out.stints, delayedRec.stints)
        XCTAssertEqual(out.pitStops, delayedRec.pitStops)
        XCTAssertEqual(optimized.totalLaps, 78)
        let origAt10 = try XCTUnwrap(delayedRec.samples.first { abs($0.time - 10.0) < 0.01 })
        let optAt10 = try XCTUnwrap(out.samples.first { abs($0.time - 10.0) < 0.01 })
        XCTAssertEqual(optAt10.speedKPH, origAt10.speedKPH)
        XCTAssertEqual(optAt10.gear, origAt10.gear)
        XCTAssertEqual(optAt10.rpm, origAt10.rpm)
        XCTAssertEqual(optAt10.throttle, origAt10.throttle)
        XCTAssertEqual(optAt10.drs, origAt10.drs)
        XCTAssertEqual(optAt10.racePosition, origAt10.racePosition)
    }

    func testOptimizePackReprocessesFromRawAndRelocksBundleCleanly() throws {
        let road = try MiamiRoad(circuit: .miami)
        let a = roadRecording("NOR", number: 1, road: road, duration: 15) { t in 300.0 + 48.0 * t }
        let b = roadRecording("PIA", number: 2, road: road, duration: 15) { t in 280.0 + 52.0 * t }
        let rawReplay = try RaceReplay(version: 1, title: "Miami 2026", circuit: circuitOutline(from: road), recordings: [a, b], totalLaps: 57).validated()
        let rawSaved = SavedRaceReplay(version: 1, circuitID: "miami", year: 2026, sessionKey: 11260, downloadedAt: Date(), replay: rawReplay)

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-opt-pack-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let bundleURL = dir.appendingPathComponent("2026-miami.stintpack", isDirectory: true)
        let audio = Data("ID3-TEST-RADIO".utf8)
        _ = try RacePackLock.write(
            savedReplay: rawSaved,
            rawReplay: rawSaved,
            raceName: "Miami",
            extras: RacePackExtras(overtakes: [OvertakeEvent(id: "ot-1", time: 5.0, overtakingDriverID: "PIA", overtakenDriverID: "NOR", position: 1)]),
            audioFiles: ["radio-01-NOR.mp3": audio],
            rectificationSummary: "clean",
            to: bundleURL
        )
        XCTAssertTrue(RacePackLock.verify(bundleURL: bundleURL))

        // Run the post-download pack optimization helper!
        let (optimizedPack, report) = try RaceTrajectoryOptimizer.optimizePack(at: bundleURL, road: road)
        XCTAssertTrue(RacePackLock.verify(bundleURL: bundleURL))
        XCTAssertEqual(optimizedPack.manifest.trajectoryVersion, RaceTrajectoryOptimizer.currentVersion)
        XCTAssertTrue(optimizedPack.manifest.includedStreams.contains("optimized_trajectory"))
        XCTAssertTrue(optimizedPack.manifest.includedStreams.contains("raw_telemetry"))
        XCTAssertNotNil(optimizedPack.manifest.optimizationSummary)
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0)

        // Verify audio and raw_replay.json were both preserved untouched.
        let reloaded = try RacePackLock.read(from: bundleURL, verifyLock: true)
        XCTAssertEqual(reloaded.replay.trajectoryVersion, RaceTrajectoryOptimizer.currentVersion)
        let reloadedRaw = try XCTUnwrap(RacePackLock.readRawReplay(from: bundleURL))
        XCTAssertNil(reloadedRaw.replay.trajectoryVersion, "raw_replay.json must remain untouched raw telemetry")
        XCTAssertEqual(try Data(contentsOf: bundleURL.appendingPathComponent("audio/radio-01-NOR.mp3")), audio)
    }

    func testFallbackCircuitWithoutSurveyedRoadStillOptimizesAndEliminatesOverlaps() throws {
        // Synthetic 1.2 km rounded oval circuit without a bundled MiamiRoad.
        var circuit: [GeoPoint] = []
        let count = 120
        for i in 0..<count {
            let angle = Double(i) / Double(count) * 2.0 * .pi
            let x = 220.0 * cos(angle)
            let y = 120.0 * sin(angle)
            circuit.append(GeoPoint(latitude: y / 111_320.0, longitude: x / 111_320.0))
        }
        circuit.append(circuit[0])
        let route = CircuitRoute(points: circuit)

        func ovalRec(_ id: String, num: Int, startS: Double, speed: Double) -> DriverRecording {
            let samples = stride(from: 0.0, through: 16.0, by: 0.25).map { t -> PositionSample in
                let s = startS + speed * t
                let pt = route.point(at: s)
                let hdg = route.point(at: s - 1).bearing(to: route.point(at: s + 1))
                return PositionSample(time: t, latitude: pt.latitude, longitude: pt.longitude, heading: hdg, speedKPH: speed * 3.6)
            }
            return DriverRecording(driver: makeDriver(id, number: num), samples: samples)
        }

        let raw = try RaceReplay(
            version: 1, title: "Fallback Oval", circuit: circuit,
            recordings: [ovalRec("A", num: 1, startS: 100, speed: 40), ovalRec("B", num: 2, startS: 80, speed: 44)]
        ).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw)
        XCTAssertFalse(report.usedSurveyedRoad)
        XCTAssertEqual(optimized.trajectoryVersion, RaceTrajectoryOptimizer.currentVersion)
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0)
        XCTAssertGreaterThan(try XCTUnwrap(report.after).onRacingLineFraction, 0.90)
    }

    func testCanonicalLineAndRoadSHA256StampingAcrossAll23Circuits() throws {
        for circuit in VenueCircuit.allCases {
            let road = try MiamiRoad(circuit: circuit)
            XCTAssertEqual(road.canonicalLine.count, road.stations.count, "\(circuit.rawValue) must load canonical Line.bin")
            XCTAssertEqual(road.roadSHA256.count, 64, "\(circuit.rawValue) roadSHA256 must be 64-hex SHA-256")
            XCTAssertEqual(road.lineSHA256?.count, 64, "\(circuit.rawValue) lineSHA256 must be 64-hex SHA-256")
            let guide = RacingLine(road: road, simulated: true)
            for i in stride(from: 0, to: road.stations.count, by: max(1, road.stations.count / 25)) {
                XCTAssertEqual(guide.offset(station: i, fraction: 0), road.canonicalLine[i].offset, accuracy: 0.001,
                               "\(circuit.rawValue) station \(i) must follow canonical Line.bin directly")
            }
        }

        // Verify optimizePack stamps both roadSHA256 and lineSHA256 into RacePackManifest.
        let road = try MiamiRoad(circuit: .monza)
        let rec = roadRecording("LEC", number: 16, road: road, duration: 12) { t in 200.0 + 55.0 * t }
        let rawReplay = try RaceReplay(version: 1, title: "Monza Hash Test", circuit: circuitOutline(from: road), recordings: [rec]).validated()
        let rawSaved = SavedRaceReplay(version: 1, circuitID: "monza", year: 2026, sessionKey: 99999, downloadedAt: Date(), replay: rawReplay)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stint-hash-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let bundleURL = dir.appendingPathComponent("2026-monza.stintpack", isDirectory: true)
        _ = try RacePackLock.write(savedReplay: rawSaved, rawReplay: nil, raceName: "Monza", to: bundleURL)

        let (pack, report) = try RaceTrajectoryOptimizer.optimizePack(at: bundleURL, road: road)
        XCTAssertTrue(report.usedCanonicalLine)
        XCTAssertEqual(pack.manifest.trajectoryVersion, RaceTrajectoryOptimizer.currentVersion)
        XCTAssertEqual(pack.manifest.roadSHA256, road.roadSHA256)
        XCTAssertEqual(pack.manifest.lineSHA256, road.lineSHA256)
        // Untouched raw replay was automatically archived into raw_replay.json!
        let archivedRaw = try XCTUnwrap(RacePackLock.readRawReplay(from: bundleURL))
        XCTAssertNil(archivedRaw.replay.trajectoryVersion)
    }

    func testHMMViterbiMapMatcherRejectsHighSpeedPitWallSnap() throws {
        // High-speed car passing adjacent to Monza's pit lane at 290 km/h with a brief lateral GPS glitch
        // near the pit wall must remain on the main racing line (never snap onto Pit.bin).
        let road = try MiamiRoad(circuit: .monza)
        let pitMid = road.pit[road.pit.count / 2]
        // Find nearest main station to pitMid.
        let nearSt = try XCTUnwrap(road.stations.indices.min { a, b in
            simd_distance_squared(road.stations[a].center, pitMid) < simd_distance_squared(road.stations[b].center, pitMid)
        })
        let pitSideS = Double(road.stationDistance[nearSt])
        let rec = roadRecording("VER", number: 1, road: road, duration: 16) { t in
            pitSideS - 320.0 + 80.0 * t
        } lateralAt: { t in
            // 1.5 s GPS spike right across the pit wall around t = 4 s.
            abs(t - 4.0) < 0.75 ? -9.5 : 0.0
        } speedKPHAt: { _ in 290.0 }

        let raw = try RaceReplay(version: 1, title: "Monza Pit Wall", circuit: circuitOutline(from: road), recordings: [rec]).validated()
        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "monza", road: road)
        let after = try XCTUnwrap(report.after)
        XCTAssertEqual(after.offTrackMovingSamples, 0)
        XCTAssertGreaterThan(after.onRacingLineFraction, 0.97)
        // Confirm through MiamiRoad that the car never jumps into the pit lane.
        let prepared = optimized.preparingMotion()
        for k in 0...64 {
            let pose = road.locate(prepared.recordings[0].position(at: Double(k) * 0.25))
            XCTAssertFalse(pose.inPit, "High-speed main-straight car must never snap into pit lane at t=\(Double(k) * 0.25)")
        }
    }

    func testThreeCarPackHomotopyAndLocalCBSMinimizesLongitudinalShift() throws {
        // Three cars packed closely together on Austin's wide straight: local CBS + multilayer lattice
        // must fan them out side-by-side cleanly with 0 overlaps (in BOTH ReplayMotion & MiamiMotion)
        // and tightly bounded longitudinal shift!
        let road = try MiamiRoad(circuit: .austin)
        let n = road.stations.count
        var bestStart = 0, bestLen = 0, curStart = 0, curLen = 0
        for i in 0..<n {
            if abs(road.bend[i]) < 0.006 && road.stations[i].halfWidth >= 6.5 {
                if curLen == 0 { curStart = i }
                curLen += 1
                if curLen > bestLen { bestLen = curLen; bestStart = curStart }
            } else {
                curLen = 0
            }
        }
        let s0 = Double(road.stationDistance[bestStart]) + 20.0
        let a = roadRecording("HAM", number: 1, road: road, duration: 11, gridPosition: 1) { t in s0 + 50.0 * t } lateralAt: { _ in -2.2 }
        let b = roadRecording("VER", number: 2, road: road, duration: 11, gridPosition: 2) { t in s0 - 1.5 + 50.2 * t } lateralAt: { _ in 0.0 }
        let c = roadRecording("NOR", number: 3, road: road, duration: 11, gridPosition: 3) { t in s0 - 3.0 + 50.4 * t } lateralAt: { _ in 2.2 }
        let raw = try RaceReplay(version: 1, title: "Austin 3-Wide", circuit: circuitOutline(from: road), recordings: [a, b, c]).validated()

        let (optimized, report) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "austin", road: road)
        XCTAssertEqual(try XCTUnwrap(report.after).totalBoxOverlaps, 0)
        XCTAssertEqual(try XCTUnwrap(report.after).offTrackMovingSamples, 0)
        XCTAssertLessThan(report.maxLongitudinalShiftMeters, 5.0, "Wide 3-car pack should fan out laterally without large longitudinal shift")

        // Verify 0 overlaps through MiamiMotion too!
        let prepared = optimized.preparingMotion()
        let timing = RaceTiming(replay: prepared)
        let formation = RaceFormation(replay: prepared, timing: timing)
        var miamiMotion = MiamiMotion()
        let sampleAt: (Double) -> [CarPosition] = { t in
            formation.place(prepared.recordings.map { $0.position(at: t) }, at: t)
        }
        var maxSpread: Float = 0
        for tick in 0...(11 * 20) {
            let t = Double(tick) / 20.0
            let poses = miamiMotion.poses(at: t, road: road, sample: sampleAt)
            let lines = poses.map(\.line)
            if let lo = lines.min(), let hi = lines.max() { maxSpread = max(maxSpread, hi - lo) }
            for i in 0..<poses.count {
                for j in (i + 1)..<poses.count {
                    let delta = SIMD2<Float>(poses[j].position.x - poses[i].position.x, poses[j].position.z - poses[i].position.z)
                    let fwd = simd_normalize(SIMD2<Float>(poses[i].forward.x, poses[i].forward.z))
                    let rgt = SIMD2<Float>(-fwd.y, fwd.x)
                    XCTAssertFalse(abs(simd_dot(delta, fwd)) < 5.5 && abs(simd_dot(delta, rgt)) < 1.95,
                                   "MiamiMotion overlap at t=\(t)")
                }
            }
        }
        XCTAssertGreaterThan(maxSpread, 4.5, "3-wide pack must fan out cleanly across track width")
    }

    func testWetLineSoftPriorRespectsCorroboratedWetTelemetry() throws {
        // Sustained smooth off-line wet trajectory (~3 m off dry rubber) is softly respected when rainfall > 0.15,
        // while the exact same recording snaps strictly to the dry canonical racing line when rainfall == 0.
        let road = try MiamiRoad(circuit: .silverstone)
        let guide = RacingLine(road: road, simulated: true)
        let rec = roadRecording("HAM", number: 1, road: road, duration: 20, gridPosition: 1) { t in
            400.0 + 45.0 * t
        } lateralAt: { t in
            let s = 400.0 + 45.0 * t
            let st = Int((s / Double(road.lapLengthMeters) * Double(road.stations.count)).rounded()) % road.stations.count
            let r = Double(guide.offset(station: st, fraction: 0))
            // Clean smooth wet line shifted 2.8 m off the dry racing line toward centerline/opposite side.
            return r >= 0 ? r - 2.8 : r + 2.8
        }
        let raw = try RaceReplay(version: 1, title: "Silverstone Wet", circuit: circuitOutline(from: road), recordings: [rec]).validated()
        let (_, dryReport) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "silverstone", road: road, weather: [])
        let wetWeather = [WeatherSample(time: 0, airTemperature: 15, trackTemperature: 20, humidity: 90, pressure: 1008, windSpeed: 4, windDirection: 180, rainfall: 0.9)]
        let (_, wetReport) = try RaceTrajectoryOptimizer.optimize(raw, circuitID: "silverstone", road: road, weather: wetWeather)

        let dryErr = try XCTUnwrap(dryReport.after).meanRacingLineErrorMeters
        let wetErr = try XCTUnwrap(wetReport.after).meanRacingLineErrorMeters
        XCTAssertLessThan(dryErr, 0.12, "Dry solo car must hug canonical dry racing line")
        XCTAssertGreaterThan(wetErr, 0.65, "Corroborated wet-line telemetry must softly pull Layer 0 off the dry rubber")
        XCTAssertEqual(try XCTUnwrap(wetReport.after).offTrackMovingSamples, 0)
    }
}
