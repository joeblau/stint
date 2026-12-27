import Foundation

/// Replay placement includes an optional racing line in clear air and separate lanes in traffic.
/// Both use the same replay clock and the original along-track progress.
///
/// Public position feeds cannot resolve which side of the
/// track a car is on: two cars within a few meters of each other along the lap are recorded on the
/// same line, so a replay draws them on top of one another. This index keeps the recorded track
/// distance as the only longitudinal authority and infers a synthetic lateral offset, perpendicular
/// to the car's heading, that is nonzero only while cars are close enough to overlap.
///
/// Sides are decided once when a pair closes up and kept until the cars separate: a pair that met
/// within the last twenty seconds keeps its previous sides; otherwise the attacking car (the one
/// behind) takes the inside of the next corner. Lane changes ease over 0.9 seconds and the offset
/// scales with how much the cars overlap, so placement is continuous in time and deterministic when
/// seeking. Cars on different roads (pit lane beside the track) are never separated. Saved
/// coordinates, timestamps, telemetry, and timing are unchanged.
struct RaceFormation {
    /// Distance between neighboring lanes. A pair sits at ±1 m; three abreast at −2, 0, +2 m.
    static let laneWidth = 2.0
    /// Cars closer than this along the track must take distinct lanes; they release a little later.
    /// Nose-to-tail cars in a train are further apart than this and can share a lane.
    static let conflictDistance = 9.0
    static let releaseDistance = 12.0
    /// The offset is full when cars overlap by more than a car length and fades to zero by `separationDistance`.
    static let fullOverlapDistance = 6.0
    static let separationDistance = 14.0
    /// Recorded positions further apart than this across the track are on different roads (pit lane
    /// beside the track); the placement fades out by `differentRoadTolerance` rather than switching.
    static let sameRoadTolerance = 5.0
    static let differentRoadTolerance = 8.0
    /// A pair that met this recently keeps its previous sides.
    static let memoryDuration = 20.0
    static let laneTransition = 0.9
    /// Widest offset in lanes; wider groups are squeezed to fit.
    static let maxLane = 2.0
    private static let step = 0.25
    private static let cornerLookahead = 800.0
    private static let cornerWindow = 60.0
    private static let cornerThreshold = 20.0

    struct LaneChange: Equatable {
        let time: Double
        let from: Double
        let to: Double
    }

    private let drivers: [RaceTiming.DriverTiming?]
    private let availableFrom: [Double]
    private let indexByDriver: [String: Int]
    private let lanes: [[LaneChange]]
    private let length: Double

    private let guide: RacingLine?
    private let paths: [RacingLine.Path]
    private let isOptimizedTrajectory: Bool

    init(replay: RaceReplay, timing: RaceTiming, guide: RacingLine? = nil) {
        let optimized = replay.trajectoryVersion != nil
        self.isOptimizedTrajectory = optimized
        self.guide = optimized ? nil : guide
        let route = CircuitRoute(points: replay.circuit)
        let count = replay.recordings.count
        let drivers = replay.recordings.map { timing.drivers[$0.driver.id] }
        self.drivers = drivers
        availableFrom = replay.recordings.map(\.movingStartDelay)
        indexByDriver = Dictionary(uniqueKeysWithValues: replay.recordings.enumerated().map { ($1.driver.id, $0) })
        length = route.length
        if optimized {
            self.paths = []
            self.lanes = Array(repeating: [], count: count)
            return
        }
        let turns = TurnProfile(route: route)
        // Circuit outlines can run against the direction of travel; progress tells which way the race goes.
        let travelled = drivers.reduce(0.0) { total, driver in
            guard let first = driver?.progress.first, let last = driver?.progress.last else { return total }
            return total + last.distance - first.distance
        }
        let direction: Double = travelled >= 0 ? 1 : -1
        var simulation = Simulation(count: count, length: route.length, direction: direction, turns: turns, trackClearance: guide != nil)
        var paths = [RacingLine.Path](repeating: .init(), count: guide == nil ? 0 : count)
        var time = 0.0
        let duration = replay.duration
        var distances = [Double](repeating: .nan, count: count)
        var laterals = [Double](repeating: .nan, count: count)
        while time <= duration, route.length > 0 {
            if Task.isCancelled { break }
            for (index, driver) in drivers.enumerated() {
                // A duplicated opening fix must not displace a real car
                // while the trace that owns the fix is still missing.
                if time < availableFrom[index] { continue }
                let point = driver?.progress(at: time)
                distances[index] = point?.distance ?? .nan
                laterals[index] = point?.lateral ?? .nan
            }
            simulation.advance(to: time, distances: distances, laterals: laterals)
            if let guide {
                for i in 0..<count {
                    let gap = simulation.clearance[i]
                    let recording = replay.recordings[i]
                    guard time >= availableFrom[i], gap > RacingLine.protectedGap, let driver = drivers[i],
                          !driver.pitStops.contains(where: { time >= $0.entryTime-1 && time <= $0.exitTime+1 })
                    else {
                        paths[i].append(nil)
                        continue
                    }
                    let car = recording.position(at: time)
                    paths[i].append(guide.displacement(car, at: time, gap: gap))
                }
            }
            time += Self.step
        }
        for i in paths.indices {
            if Task.isCancelled { break }
            paths[i].finish(step: Self.step)
        }
        self.paths = paths
        lanes = simulation.lanes
    }

    /// Applies inferred lateral offsets and lap distances to raw positions at `time`.
    func place(_ positions: [CarPosition], at time: Double) -> [CarPosition] {
        guard length > 0 else { return positions }
        if isOptimizedTrajectory {
            // Coordinates already follow the optimized racing line with collision-free passing lanes.
            return positions.map { position in
                guard let i = indexByDriver[position.id], max(0, time) >= availableFrom[i], let driver = drivers[i] else {
                    return position
                }
                let point = driver.progress(at: time)
                guard point.distance.isFinite else { return position }
                var placed = position
                let lap = point.distance.truncatingRemainder(dividingBy: length)
                placed.trackDistance = lap < 0 ? lap + length : lap
                placed.lateralOffset = 0
                return placed
            }
        }
        guard positions.count > 1 || guide != nil else { return positions }
        let count = positions.count
        var index = [Int](repeating: -1, count: count)
        var distance = [Double](repeating: .nan, count: count)
        var lateral = [Double](repeating: .nan, count: count)
        for (k, position) in positions.enumerated() {
            guard let i = indexByDriver[position.id], max(0, time) >= availableFrom[i], let driver = drivers[i] else { continue }
            index[k] = i
            let point = driver.progress(at: time)
            distance[k] = point.distance
            lateral[k] = point.lateral
        }
        var weight = [Double](repeating: 0, count: count)
        for i in 0..<count where distance[i].isFinite {
            for j in (i + 1)..<count where distance[j].isFinite {
                let gap = abs(Self.wrapped(distance[i] - distance[j], length: length))
                guard gap < Self.separationDistance else { continue }
                let overlap = Self.overlap(gap: gap) * Self.sameRoad(across: abs(lateral[i] - lateral[j]))
                guard overlap > 0 else { continue }
                weight[i] = max(weight[i], overlap)
                weight[j] = max(weight[j], overlap)
            }
        }
        return positions.enumerated().map { k, position in
            guard index[k] >= 0, distance[k].isFinite else { return position }
            var placed = position
            let lap = distance[k].truncatingRemainder(dividingBy: length)
            placed.trackDistance = lap < 0 ? lap + length : lap
            placed.lateralOffset = Self.lane(lanes[index[k]], at: time) * Self.laneWidth * weight[k]
            if weight[k] == 0, let guide {
                guide.apply(paths[index[k]], to: &placed, at: time, step: Self.step)
            }
            return placed
        }
    }

    /// Scale-dependent cartographic displacement for overview map rendering.
    /// Optimized trajectories bake physical (~3 m) side-by-side separation into WGS-84 coordinates,
    /// which looks true-to-scale in 3D venues (`factor == 1`) but visually overlaps when `RaceMapView`
    /// exaggerates car models at circuit-overview zoom (`factor > 1`). This helper preserves each pair's
    /// true GPS left/right homotopy side and expands lateral screen separation only when `factor > 1.05`,
    /// fading smoothly to zero at 1:1 metric scale and leaving solo cars untouched on the racing line.
    struct MapMarker: Sendable {
        let id: String
        let x: Double
        let y: Double
        let rightX: Double
        let rightY: Double
        let forwardX: Double
        let forwardY: Double
        let metersToPixels: Double
        let factor: Double
        let hasExplicitLateral: Bool
    }

    static func cartographicDisplacements(for markers: [MapMarker]) -> [String: (dx: Double, dy: Double)] {
        let n = markers.count
        guard n >= 2 else { return [:] }
        var offsets = [Double](repeating: 0, count: n)
        // Iterative pairwise reciprocal push (3 passes handles 2-, 3-, and 4-wide packs cleanly).
        for _ in 0..<4 {
            var moved = false
            for i in 0..<n {
                let a = markers[i]
                guard !a.hasExplicitLateral, a.factor > 1.05, a.metersToPixels > 0 else { continue }
                let aRightLen = hypot(a.rightX, a.rightY)
                let aFwdLen = hypot(a.forwardX, a.forwardY)
                guard aRightLen > 1e-6, aFwdLen > 1e-6 else { continue }
                let rx = a.rightX / aRightLen, ry = a.rightY / aRightLen
                let fx = a.forwardX / aFwdLen, fy = a.forwardY / aFwdLen
                let scaleBlend = smoothstep((a.factor - 1.05) / 0.45)
                let unitPx = a.metersToPixels * a.factor
                let minAlong = 5.8 * unitPx
                let minAcross = 2.45 * unitPx

                for j in (i + 1)..<n {
                    let b = markers[j]
                    guard !b.hasExplicitLateral, b.factor > 1.05 else { continue }
                    let bRightLen = hypot(b.rightX, b.rightY)
                    guard bRightLen > 1e-6 else { continue }
                    let brx = b.rightX / bRightLen, bry = b.rightY / bRightLen
                    // Require roughly co-directional cars (same road leg, not opposite sides of a hairpin).
                    let bFwdLen = hypot(b.forwardX, b.forwardY)
                    if bFwdLen > 1e-6 {
                        let dotFwd = fx * (b.forwardX / bFwdLen) + fy * (b.forwardY / bFwdLen)
                        if dotFwd < 0.35 { continue }
                    }
                    let ax = a.x + rx * offsets[i]
                    let ay = a.y + ry * offsets[i]
                    let bx = b.x + brx * offsets[j]
                    let by = b.y + bry * offsets[j]
                    let dx = bx - ax
                    let dy = by - ay
                    let along = abs(dx * fx + dy * fy)
                    guard along < minAlong else { continue }
                    let across = dx * rx + dy * ry
                    let absAcross = abs(across)
                    guard absAcross < minAcross else { continue }
                    let overlapWeight = smoothstep((minAlong - along) / max(1e-3, minAlong * 0.45))
                    let needed = (minAcross - absAcross) * overlapWeight * scaleBlend
                    guard needed > 0.05 else { continue }
                    // Preserve true GPS left/right side whenever nonzero; deterministic tie-breaker otherwise.
                    let rawAcross = (b.x - a.x) * rx + (b.y - a.y) * ry
                    let sign: Double
                    if abs(rawAcross) > 0.05 {
                        sign = rawAcross >= 0 ? 1.0 : -1.0
                    } else if abs(across) > 0.05 {
                        sign = across >= 0 ? 1.0 : -1.0
                    } else {
                        sign = a.id < b.id ? 1.0 : -1.0
                    }
                    let halfPush = needed * 0.5
                    offsets[i] -= sign * halfPush
                    offsets[j] += sign * halfPush
                    moved = true
                }
            }
            if !moved { break }
        }
        var result: [String: (dx: Double, dy: Double)] = [:]
        result.reserveCapacity(n)
        for i in 0..<n where abs(offsets[i]) > 0.01 {
            let m = markers[i]
            let rLen = hypot(m.rightX, m.rightY)
            guard rLen > 1e-6 else { continue }
            let cap = 4.2 * m.metersToPixels * m.factor
            let clamped = max(-cap, min(cap, offsets[i]))
            result[m.id] = (dx: (m.rightX / rLen) * clamped, dy: (m.rightY / rLen) * clamped)
        }
        return result
    }

    /// How much two cars overlap: 1 within a car length, fading to 0 as they separate.
    static func overlap(gap: Double) -> Double {
        smoothstep((separationDistance - gap) / (separationDistance - fullOverlapDistance))
    }

    /// Whether two recorded positions `across` meters apart share a road: 1 within
    /// `sameRoadTolerance`, fading to 0 at `differentRoadTolerance`.
    static func sameRoad(across: Double) -> Double {
        smoothstep((differentRoadTolerance - across) / (differentRoadTolerance - sameRoadTolerance))
    }

    /// The eased lane at `time` from a car's recorded lane changes.
    static func lane(_ changes: [LaneChange], at time: Double) -> Double {
        var low = -1, high = changes.count
        while low + 1 < high {
            let mid = (low + high) / 2
            if changes[mid].time <= time { low = mid } else { high = mid }
        }
        guard low >= 0 else { return 0 }
        let change = changes[low]
        return change.from + (change.to - change.from) * smoothstep((time - change.time) / laneTransition)
    }

    static func wrapped(_ delta: Double, length: Double) -> Double {
        guard delta.isFinite, length > 0 else { return .nan }
        var wrapped = delta.truncatingRemainder(dividingBy: length)
        if wrapped > length / 2 { wrapped -= length } else if wrapped <= -length / 2 { wrapped += length }
        return wrapped
    }

    private static func smoothstep(_ value: Double) -> Double {
        let x = min(1, max(0, value))
        return x * x * (3 - 2 * x)
    }

    /// Signed heading change accumulated along the circuit, for finding the next corner.
    private struct TurnProfile {
        let distances: [Double]
        let cumulative: [Double]
        let length: Double

        init(route: CircuitRoute) {
            distances = route.distances
            length = route.length
            let points = route.points
            let segments = points.count - 1
            var headings: [Double] = []
            for k in 0..<max(0, segments) {
                if route.distances[k + 1] > route.distances[k] {
                    headings.append(points[k].bearing(to: points[k + 1]))
                } else {
                    headings.append(headings.last ?? 0)
                }
            }
            var cumulative = [0.0]
            for k in 0..<max(0, segments) {
                let next = headings[(k + 1) % segments]
                let turn = (next - headings[k] + 540).truncatingRemainder(dividingBy: 360) - 180
                cumulative.append(cumulative[k] + turn)
            }
            self.cumulative = cumulative
        }

        /// Cumulative turn at route distance `distance`, continuing across laps.
        func turn(at distance: Double) -> Double {
            guard length > 0, cumulative.count > 1 else { return 0 }
            let laps = floor(distance / length)
            let wrapped = distance - laps * length
            var low = 0, high = distances.count - 1
            while low + 1 < high {
                let mid = (low + high) / 2
                if distances[mid] <= wrapped { low = mid } else { high = mid }
            }
            let span = distances[high] - distances[low]
            let fraction = span > 0 ? (wrapped - distances[low]) / span : 0
            return laps * cumulative[cumulative.count - 1] + cumulative[low] + (cumulative[high] - cumulative[low]) * fraction
        }

        /// +1 when the next corner turns right, −1 when left, 0 when no corner is within the lookahead.
        func upcomingCorner(from distance: Double, direction: Double) -> Int {
            var ahead = 0.0
            while ahead < RaceFormation.cornerLookahead {
                let start = turn(at: distance + direction * ahead)
                let end = turn(at: distance + direction * (ahead + RaceFormation.cornerWindow))
                let delta = end - start
                if abs(delta) >= RaceFormation.cornerThreshold { return delta > 0 ? 1 : -1 }
                ahead += 10
            }
            return 0
        }
    }

    /// The offline pass: tracks which pairs are close, assigns lanes within each group of
    /// touching cars, and records every lane change so playback can look them up at any time.
    private struct Simulation {
        let count: Int
        let length: Double
        let direction: Double
        let turns: TurnProfile
        var slots: [Int?]
        var current: [Double]
        var lanes: [[LaneChange]]
        var conflicts = Set<Int>()
        /// Side of the lower-index car relative to the higher-index car when they last separated.
        var lastSides: [Int: (end: Double, side: Int)] = [:]
        var time = 0.0
        var distances: [Double] = []
        var clearance: [Double] = []

        init(count: Int, length: Double, direction: Double, turns: TurnProfile, trackClearance: Bool) {
            if trackClearance { clearance = Array(repeating: .infinity, count: count) }
            self.count = count
            self.length = length
            self.direction = direction
            self.turns = turns
            slots = Array(repeating: nil, count: count)
            current = Array(repeating: 0, count: count)
            lanes = Array(repeating: [], count: count)
        }

        func key(_ a: Int, _ b: Int) -> Int { min(a, b) * count + max(a, b) }

        mutating func advance(to time: Double, distances: [Double], laterals: [Double]) {
            self.time = time
            let previous = self.distances
            self.distances = distances
            for i in clearance.indices { clearance[i] = .infinity }
            var affected = Set<Int>()
            // Only active pairs can leave a lane. Checking them separately
            // avoids a Set lookup for every distant pair on every sample.
            for pair in conflicts {
                let i = pair / count, j = pair % count
                let gap = RaceFormation.wrapped(distances[i] - distances[j], length: length)
                if abs(gap) <= RaceFormation.releaseDistance,
                   abs(laterals[i] - laterals[j]) <= RaceFormation.differentRoadTolerance { continue }
                conflicts.remove(pair)
                if let a = slots[i], let b = slots[j], a != b { lastSides[pair] = (time, a > b ? 1 : -1) }
                affected.insert(i)
                affected.insert(j)
            }
            for i in 0..<count {
                for j in (i + 1)..<count {
                    let gap = RaceFormation.wrapped(distances[i] - distances[j], length: length)
                    // Reuse this pairwise pass for the line optimizer. Keep it
                    // inactive around other cars before inferred lanes engage.
                    if !clearance.isEmpty {
                        // A bad fix can sweep through a rival between two ticks.
                        // Unwrap around the current gap to avoid false crossings
                        // when cars are on opposite sides of the lap.
                        var closest = abs(gap)
                        if !previous.isEmpty {
                            let closing = (distances[i]-previous[i]) - (distances[j]-previous[j])
                            if (gap-closing)*gap <= 0 { closest = 0 }
                        }
                        if closest < RacingLine.clearGap {
                            clearance[i] = min(clearance[i],closest)
                            clearance[j] = min(clearance[j],closest)
                        }
                    }
                    guard abs(gap) < RaceFormation.conflictDistance,
                          abs(laterals[i] - laterals[j]) < RaceFormation.sameRoadTolerance,
                          conflicts.insert(key(i, j)).inserted else { continue }
                    affected.insert(i)
                    affected.insert(j)
                }
            }
            guard !affected.isEmpty else { return }
            var visited = Set<Int>()
            for start in affected.sorted() where !visited.contains(start) {
                var component = [start]
                var queue = [start]
                visited.insert(start)
                while let car = queue.popLast() {
                    for other in 0..<count where !visited.contains(other) && conflicts.contains(key(car, other)) {
                        visited.insert(other)
                        component.append(other)
                        queue.append(other)
                    }
                }
                if component.count == 1 {
                    slots[start] = nil
                    setLane(start, 0)
                } else {
                    assign(component)
                }
            }
        }

        private func ahead(_ car: Int, of other: Int) -> Double {
            RaceFormation.wrapped(distances[car] - distances[other], length: length) * direction
        }

        private mutating func assign(_ component: [Int]) {
            // Cars already in formation keep their lane when they can; leaders settle first.
            let order = component.sorted { a, b in
                let placedA = slots[a] != nil, placedB = slots[b] != nil
                if placedA != placedB { return placedA }
                let aheadA = distances[a] * direction, aheadB = distances[b] * direction
                if aheadA != aheadB { return aheadA > aheadB }
                return a < b
            }
            var placed: [Int: Int] = [:]
            for car in order {
                let partners = component.filter { $0 != car && placed[$0] != nil && conflicts.contains(key(car, $0)) }
                let taken = Set(partners.map { placed[$0]! })
                if partners.isEmpty { placed[car] = slots[car] ?? 0; continue }
                if let existing = slots[car], !taken.contains(existing) { placed[car] = existing; continue }
                let anchor = partners.min { abs(ahead(car, of: $0)) < abs(ahead(car, of: $1)) }!
                let anchorSlot = placed[anchor]!
                let preferred = preferredSide(of: car, relativeTo: anchor)
                let range = placed.values.min()!...placed.values.max()!
                func preservesSides(_ candidate: Int) -> Bool {
                    guard let mine = slots[car] else { return true }
                    return partners.allSatisfy { partner in
                        guard let theirs = slots[partner] else { return true }
                        return (candidate - placed[partner]!).signum() == (mine - theirs).signum()
                    }
                }
                var chosen: Int?
                var fallback: Int?
                var step = 1
                while chosen == nil, step <= count + 1 {
                    let near = anchorSlot + preferred * step, far = anchorSlot - preferred * step
                    let candidates: [Int]
                    if !taken.contains(near), !taken.contains(far) {
                        // Prefer the side the rules ask for, unless only it would widen the group.
                        let widensNear = !range.contains(near), widensFar = !range.contains(far)
                        candidates = widensNear && !widensFar ? [far, near] : [near, far]
                    } else {
                        candidates = [near, far].filter { !taken.contains($0) }
                    }
                    for candidate in candidates {
                        if fallback == nil { fallback = candidate }
                        if preservesSides(candidate) { chosen = candidate; break }
                    }
                    step += 1
                }
                placed[car] = chosen ?? fallback ?? anchorSlot + preferred
            }
            // Center the group on the track; a group wider than the track squeezes rather than
            // clamps, so no two touching cars share an edge lane.
            let ranks = Set(placed.values).sorted()
            let center = Double(ranks.count - 1) / 2
            let scale = center > RaceFormation.maxLane ? RaceFormation.maxLane / center : 1
            for (car, slot) in placed {
                let rank = ranks.firstIndex(of: slot)!
                slots[car] = rank
                setLane(car, (Double(rank) - center) * scale)
            }
        }

        /// +1 when `car` should run to the right of `anchor`.
        private func preferredSide(of car: Int, relativeTo anchor: Int) -> Int {
            let pair = key(car, anchor)
            if let last = lastSides[pair], time - last.end < RaceFormation.memoryDuration {
                return car < anchor ? last.side : -last.side
            }
            let gap = ahead(car, of: anchor)
            let leader = gap > 0 ? car : anchor
            let lap = distances[leader].truncatingRemainder(dividingBy: length)
            let inside = turns.upcomingCorner(from: lap < 0 ? lap + length : lap, direction: direction)
            if inside != 0 { return gap > 0 ? -inside : inside }
            return car < anchor ? 1 : -1
        }

        private mutating func setLane(_ car: Int, _ lane: Double) {
            guard current[car] != lane else { return }
            // At the first recorded frame the field is already in formation.
            // Starting every car on the centreline and easing out from there
            // makes adjacent cars occupy the same space for the opening ticks.
            let from = time == 0 ? lane : RaceFormation.lane(lanes[car], at: time)
            lanes[car].append(LaneChange(time: time, from: from, to: lane))
            current[car] = lane
        }
    }
}
