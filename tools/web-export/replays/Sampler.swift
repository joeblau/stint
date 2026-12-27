import Foundation
import simd

/// Render the two native paths at exactly the same time. Each independent chunk
/// gets its own smoothing window. Nothing is evaluated against a partial replay.
struct WebSampler {
    let replay: RaceReplay
    let road: MiamiRoad
    let timing: RaceTiming
    let formation: RaceFormation
    private let clocks: [RaceTiming.DriverTiming]
    private let starts: [Double]

    init(replay: RaceReplay, road: MiamiRoad) throws {
        self.replay = replay
        self.road = road
        let timing = RaceTiming(replay: replay)
        self.timing = timing
        self.formation = RaceFormation(replay: replay, timing: timing)
        clocks = replay.recordings.compactMap { timing.drivers[$0.driver.id] }
        starts = replay.recordings.map(\.movingStartDelay)
        guard clocks.count == replay.recordings.count, timing.length > 0 else {
            throw ReplayError.invalid("Unable to derive timing for all drivers.")
        }
    }

    func driverTiming(through end: Double) -> [String: Wire.Timing] {
        var result = [String: Wire.Timing]()
        for (i, rec) in replay.recordings.enumerated() {
            let clock = clocks[i]
            result[rec.driver.id] = Wire.Timing(
                crossings: clock.crossings.prefix { $0.time <= end }.map { [Double($0.index), $0.time] },
                gridPosition: clock.gridPosition, stints: clock.stints,
                pitStops: clock.pitStops.filter { $0.entryTime <= end }, movingStartDelay: rec.movingStartDelay)
        }
        return result
    }

    private func positions(_ time: Double) -> [CarPosition] {
        formation.place(replay.recordings.map { $0.position(at: time) }, at: time)
    }

    /// RaceTiming.rows also computes lap and sector tables. At 10 Hz we need
    /// just these two distance-to-time queries. Negative integers encode laps.
    private func gaps(_ cars: [CarPosition], _ time: Double, _ progress: [Double]) -> [SIMD2<Float>] {
        let order = cars.indices.sorted { a, b in
            let p = cars[a].racePosition ?? Int.max, q = cars[b].racePosition ?? Int.max
            return p == q ? a < b : p < q
        }
        func behind(_ driver: Int, _ reference: Int) -> Float {
            let delta = progress[reference] - progress[driver]
            if delta >= timing.length { return -Float(Int(delta / timing.length)) }
            guard let passed = clocks[reference].time(reaching: progress[driver]) else { return .nan }
            return Float(max(0, time - passed))
        }
        var result = Array(repeating: SIMD2<Float>(0, .nan), count: order.count)
        for rank in 1..<order.count {
            let i = order[rank], j = order[rank - 1]
            result[i].x = cars[i].gapToLeader.map { Float($0) } ?? behind(i, order[0])
            if let mine = cars[i].gapToLeader, let prior = cars[j].gapToLeader {
                result[i].y = Float(max(0, mine - prior))
            } else {
                result[i].y = behind(i, j)
            }
        }
        return result
    }

    /// Fields are in packages/replay-core/history/wire.ts order. Both north
    /// headings are radians clockwise. Venue Y includes bank lift exactly once.
    private func pose(_ car: CarPosition, _ venue: MiamiPose, _ time: Double, _ index: Int,
                      _ progress: Double, _ gaps: SIMD2<Float>) -> SIMD16<Float> {
        let m = SIMD2(car.point.longitude - road.origin.longitude, car.point.latitude - road.origin.latitude) * road.scale
        let p = venue.drawnPosition
        var flags = venue.onCircuit ? 1 : 0
        if venue.inPit { flags |= 2 }
        if time < starts[index] { flags |= 4 }
        if car.motionRange != nil { flags |= 8 }
        if venue.kerb { flags |= 16 }
        let pitch = atan2(venue.forward.y, hypot(venue.forward.x, venue.forward.z))
        let station = Float(venue.station) + venue.fraction
        return SIMD16(Float(m.x), Float(m.y), Float(car.heading * .pi / 180),
                      p.x, p.y, p.z, venue.yaw, pitch, venue.bank,
                      Float(car.odometer ?? progress), Float(venue.steering), station,
                      Float(progress), gaps.x, gaps.y, Float(flags))
    }

    private func frame(time: Double, motion: inout MiamiMotion) -> (cars: [CarPosition], poses: [SIMD16<Float>]) {
        let cars = positions(time)
        let venue = motion.poses(at: time, road: road) { t in
            t == time ? cars : positions(t)
        }
        let progress = clocks.map { $0.distance(at: time) }
        let gaps = gaps(cars, time, progress)
        let poses = cars.indices.map { pose(cars[$0], venue[$0], time, $0, progress[$0], gaps[$0]) }
        return (cars, poses)
    }

    /// Sudden native proximity corrections, pit snaps or a bearing change
    /// can be much sharper than a cubic fit through the ordinary 10 Hz keys.
    /// Identify these intervals by checking both ends' second differences.
    private func needsDetail(_ a: SIMD16<Float>, _ b: SIMD16<Float>, _ c: SIMD16<Float>) -> Bool {
        let bend = (a - b) + (c - b)
        let venue = bend[3] * bend[3] + bend[5] * bend[5]
        let map = bend[0] * bend[0] + bend[1] * bend[1]
        if venue > 0.65 * 0.65 || map > 3.4 * 3.4 || abs(bend[4]) > 0.20 { return true }
        let limit = Float.pi / 36 // 5° around either axis of travel
        return abs(bend[2].remainder(dividingBy: 2 * .pi)) > limit
            || abs(bend[6].remainder(dividingBy: 2 * .pi)) > limit
    }

    /// Collision avoidance can start or stop abruptly even with little change
    /// in acceleration. Detect the transition from the uncorrected map path.
    private func changedCorrection(_ a: SIMD16<Float>, _ b: SIMD16<Float>) -> Bool {
        func squaredOffset(_ p: SIMD16<Float>) -> Float {
            let dx = p[3] - p[0], dz = p[5] - p[1]
            return dx * dx + dz * dz
        }
        let first = squaredOffset(a), last = squaredOffset(b)
        return min(first, last) < 0.001 * 0.001 && max(first, last) > 0.03 * 0.03
    }

    /// Compare a real native midpoint with the browser's Catmull-Rom cubic.
    /// This also catches a proximity response which comes and goes between keys.
    private func missedMidpoint(_ prev: SIMD16<Float>, _ a: SIMD16<Float>, _ b: SIMD16<Float>,
                                _ next: SIMD16<Float>, _ mid: SIMD16<Float>) -> Bool {
        let error = (a + b) * 0.5 + ((a - prev) + (b - next)) * 0.0625 - mid
        let map = error[0] * error[0] + error[1] * error[1]
        let venue = error[3] * error[3] + error[5] * error[5]
        return map > 0.065 * 0.065 || venue > 0.065 * 0.065
    }

    /// The native guard tests pairs of oriented boxes. Even a 10 ms interval
    /// can straddle an abrupt release. Refine just the affected X/Z values to
    /// 1 ms. Evaluate each time once for the whole field, then sort by row.
    private func appendContacts(_ data: inout Data, motion: inout MiamiMotion,
                                keys: [SIMD16<Float>], row: Int, samples: [[SIMD16<Float>]],
                                marked: [Int], firstDetail: Int, startUs: Int, endUs: Int) throws {
        let n = replay.recordings.count
        let dt = Wire.stepUs / Wire.substeps, fine = dt / Wire.substeps
        var requests: [(driver: Int, index: Int, sub: Int)] = []
        var needed = 0
        for (offset, j) in marked.enumerated() {
            var bits = 0
            var a = keys[row + j]
            var b = samples[0][j]
            for sub in 1..<Wire.substeps {
                let c = sub + 1 == Wire.substeps ? keys[row + n + j] : samples[sub][j]
                let dx = (a[3] - b[3]) + (c[3] - b[3])
                let dz = (a[5] - b[5]) + (c[5] - b[5])
                if dx * dx + dz * dz > 0.12 * 0.12 { bits |= 3 << (sub - 1) }
                a = b
                b = c
            }
            for sub in 0..<Wire.substeps where bits & (1 << sub) != 0 && startUs + sub * dt + fine < endUs {
                requests.append((j, (firstDetail + offset) * Wire.substeps + sub, sub))
                needed |= 1 << sub
            }
        }
        guard needed != 0 else { return }
        var positionsXZ = [[SIMD2<Float>]](repeating: [], count: Wire.substeps)
        for sub in 0..<Wire.substeps where needed & (1 << sub) != 0 {
            for key in 1..<Wire.substeps {
                let t = Wire.seconds(min(endUs, startUs + sub * dt + key * fine))
                let cars = motion.poses(at: t, road: road) { positions($0) }
                for car in cars {
                    let p = car.drawnPosition
                    guard p.x.isFinite, p.z.isFinite else { throw ReplayError.invalid("Invalid contact position.") }
                    positionsXZ[sub].append(SIMD2(p.x, p.z))
                }
            }
        }
        for request in requests {
            withUnsafeBytes(of: UInt32(request.index).littleEndian) { data.append(contentsOf: $0) }
            for key in 0..<(Wire.substeps - 1) {
                let value = positionsXZ[request.sub][key * n + request.driver]
                withUnsafeBytes(of: value) { data.append(contentsOf: $0) }
            }
        }
    }

    /// Time-major 16-float, little-endian rows. The ±1.1 second halo lets the
    /// browser interpolate and estimate missing speed after a cold seek.
    private func poseData(startUs: Int, endUs: Int, durationUs: Int) throws -> (data: Data, details: Int, contacts: Int) {
        let count = (endUs - startUs + Wire.stepUs - 1) / Wire.stepUs
        let n = replay.recordings.count
        var keys = [SIMD16<Float>]()
        keys.reserveCapacity((count + 2 * Wire.padding + 1) * n)
        var motion = MiamiMotion()
        for tick in (-Wire.padding)...(count + Wire.padding) {
            let us = min(durationUs, max(0, startUs + tick * Wire.stepUs))
            let rows = frame(time: Wire.seconds(us), motion: &motion).poses
            for row in rows {
                guard (0...12).allSatisfy({ row[$0].isFinite }) else {
                    throw ReplayError.invalid("Non-finite pose at \(us) µs.")
                }
            }
            keys.append(contentsOf: rows)
        }
        // The trailer contains only marked rows. Keep all cars on the same
        // native solver clock even if a single driver needs the high-rate keys.
        var data = keys.withUnsafeBytes { Data($0) }
        var midpointMotion = MiamiMotion(), detailMotion = MiamiMotion(), contactMotion = MiamiMotion()
        var contacts = Data()
        var details = 0
        let dt = Wire.stepUs / Wire.substeps
        for tick in 0..<count {
            let row = (tick + Wire.padding) * n
            let start = startUs + tick * Wire.stepUs
            let midpoint = Wire.seconds(min(durationUs, start + Wire.stepUs / 2))
            let mid = frame(time: midpoint, motion: &midpointMotion).poses
            let marked = (0..<n).filter { j in
                let i = row + j
                return ((Int(keys[i][15]) ^ Int(keys[i+n][15])) & 15) != 0
                    || changedCorrection(keys[i], keys[i+n])
                    || needsDetail(keys[i-n], keys[i], keys[i+n])
                    || needsDetail(keys[i], keys[i+n], keys[i+2*n])
                    || missedMidpoint(keys[i-n], keys[i], keys[i+n], keys[i+2*n], mid[j])
            }
            guard !marked.isEmpty else { continue }
            let samples = (1..<Wire.substeps).map { sub in
                if sub * 2 == Wire.substeps { return mid }
                let us = min(durationUs, start + sub * dt)
                return frame(time: Wire.seconds(us), motion: &detailMotion).poses
            }
            try appendContacts(&contacts, motion: &contactMotion, keys: keys, row: row, samples: samples,
                               marked: marked, firstDetail: details, startUs: start, endUs: endUs)
            for j in marked {
                withUnsafeBytes(of: UInt32(row + j).littleEndian) { data.append(contentsOf: $0) }
                for sample in samples {
                    guard (0...12).allSatisfy({ sample[j][$0].isFinite }) else {
                        throw ReplayError.invalid("Invalid native detail for driver \(j).")
                    }
                    withUnsafeBytes(of: sample[j]) { data.append(contentsOf: $0) }
                }
                details += 1
            }
        }
        data.append(contacts)
        return (data, details, contacts.count / Wire.contactStride)
    }

    /// Keep gear, position and DRS changes on their actual source timestamps.
    /// A UInt32 record-offset table precedes the 28-byte driver-major records.
    private func telemetryData(startUs: Int, endUs: Int) throws -> Data {
        func index(after us: Int, in samples: [PositionSample]) -> Int {
            var low = 0, high = samples.count
            while low < high {
                let mid = (low + high) >> 1
                if Wire.microseconds(samples[mid].time) <= us { low = mid + 1 }
                else { high = mid }
            }
            return low
        }
        var offsets: [UInt32] = [0]
        var slices: [ArraySlice<PositionSample>] = []
        for driver in replay.recordings {
            let samples = driver.samples
            let lower = max(0, min(samples.count - 2, index(after: startUs - 1_000_000, in: samples) - 1))
            let upper = max(lower + 2, min(samples.count, index(after: endUs + 1_000_000, in: samples) + 1))
            slices.append(samples[lower..<upper])
            offsets.append(offsets.last! + UInt32(upper - lower))
        }
        let table = offsets.count * 4
        var output = Data(count: table + Int(offsets.last!) * Wire.telemetryStride)
        try output.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            offsets.withUnsafeBytes { bytes.copyMemory(from: $0) }
            var offset = table
            for samples in slices {
                var previous = -1
                for s in samples {
                    let us = Wire.microseconds(s.time)
                    guard us > previous else { throw ReplayError.invalid("Coincident telemetry samples at \(us) µs.") }
                    previous = us
                    bytes.storeBytes(of: Double(us), toByteOffset: offset, as: Double.self)
                    bytes.storeBytes(of: Float(s.speedKPH ?? .nan), toByteOffset: offset+8, as: Float.self)
                    bytes.storeBytes(of: Float(s.throttle ?? .nan), toByteOffset: offset+12, as: Float.self)
                    bytes.storeBytes(of: Float(s.brake ?? .nan), toByteOffset: offset+16, as: Float.self)
                    bytes.storeBytes(of: Int32(s.rpm ?? -1), toByteOffset: offset+20, as: Int32.self)
                    bytes.storeBytes(of: Int8(s.gear ?? -1), toByteOffset: offset+24, as: Int8.self)
                    bytes.storeBytes(of: Int8(s.drs.map { $0 ? 1 : 0 } ?? -1), toByteOffset: offset+25, as: Int8.self)
                    bytes.storeBytes(of: Int8(s.racePosition ?? -1), toByteOffset: offset+26, as: Int8.self)
                    offset += Wire.telemetryStride
                }
            }
        }
        return output
    }

    func chunks(in directory: URL, durationUs: Int, workers: Int) throws -> [Wire.Chunk] {
        let count = (durationUs + Wire.chunkUs - 1) / Wire.chunkUs
        let results = ParallelExec.parallelMap(count, maxWorkers: workers) { index -> Result<Wire.Chunk, Error> in
            Result {
                let start = index * Wire.chunkUs, end = min(durationUs, start + Wire.chunkUs)
                let name = String(format: "%04d", index)
                let sampled = try poseData(startUs: start, endUs: end, durationUs: durationUs)
                let poses = try Wire.write(sampled.data, in: directory, base: "chunks/p\(name)", ext: "bin")
                let telemetry = try Wire.write(telemetryData(startUs: start, endUs: end),
                                               in: directory, base: "chunks/t\(name)", ext: "bin")
                return Wire.Chunk(startUs: start, endUs: end, path: poses.path, bytes: poses.bytes,
                                  sha256: poses.sha256, detailRows: sampled.details > 0 ? sampled.details : nil,
                                  contactRows: sampled.contacts > 0 ? sampled.contacts : nil,
                                  telemetry: telemetry)
            }
        }
        return try results.map { try $0.get() }
    }

    struct Reference: Encodable {
        struct Car: Encodable {
            let id: String
            let mapX, mapZ, mapYaw: Float
            let venueX, venueY, venueZ, venueYaw, pitch, bank: Float
            let odometer, steering, stationFractional, progress: Float
            let gap, interval: Float?
            let flags: Int
            let speedKPH, throttle, brake: Double?
            let rpm, gear: Int?
            let drs: Bool?
            let racePosition: Int?
        }
        struct Frame: Encodable {
            let timeUs: Int
            let cars: [Car]
        }
        let frames: [Frame]
    }

    /// Fresh native lookups include non-grid timestamps on either side of
    /// boundaries, so browser tests catch time shifts and interpolation drift.
    func reference(durationUs: Int) throws -> Data {
        let checkpoints = [0, 125_000, 5_256_000, 15_000_000, 29_910_000, 29_990_000,
                           30_000_000, 30_005_000, 38_363_000, 59_999_999, 60_000_000,
                           60_010_000, 77_711_000, durationUs / 2, durationUs]
        let frames = try Set(checkpoints.filter { $0 <= durationUs }).sorted().map { us in
            var motion = MiamiMotion()
            let time = Wire.seconds(us)
            let (cars, poses) = frame(time: time, motion: &motion)
            let sorted = cars.sorted { ($0.racePosition ?? Int.max) < ($1.racePosition ?? Int.max) }
            let rows = timing.rows(at: time, order: sorted)
            func nativeGap(_ g: RaceTiming.Gap?) -> Float? {
                switch g {
                case .leader: 0
                case .time(let seconds): Float(seconds)
                case .laps(let n): -Float(n)
                case nil: nil
                }
            }
            let values = try zip(cars, poses).map { car, p in
                let gap = nativeGap(rows[car.id]?.gap), interval = nativeGap(rows[car.id]?.interval)
                guard gap == (p[13].isNaN ? nil : p[13]), interval == (p[14].isNaN ? nil : p[14]) else {
                    throw ReplayError.invalid("Timing mismatch for \(car.id) at \(us) µs.")
                }
                return Reference.Car(id: car.id, mapX: p[0], mapZ: p[1], mapYaw: p[2], venueX: p[3], venueY: p[4],
                                     venueZ: p[5], venueYaw: p[6], pitch: p[7], bank: p[8], odometer: p[9],
                                     steering: p[10], stationFractional: p[11], progress: p[12], gap: gap,
                                     interval: interval, flags: Int(p[15]), speedKPH: car.speedKPH,
                                     throttle: car.throttle, brake: car.brake, rpm: car.rpm,
                                     gear: car.gear, drs: car.drs, racePosition: car.racePosition)
            }
            return Reference.Frame(timeUs: us, cars: values)
        }
        return try Wire.json(Reference(frames: frames))
    }
}
