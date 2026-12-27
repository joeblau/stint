import Foundation
import CryptoKit
import simd

/// A replay can contain rainfall without a cloud measurement. In that case
/// use rain as a lower bound for cloud and honour the viewer's override.
struct ReplayAtmosphere: Equatable {
    var seconds: Float = 0
    var rain: Float = 0
    var cloud: Float = 0
    var wind = SIMD2<Float>.zero
    var explicitDay = false

    init(time: Double = 0, weather: WeatherSample? = nil, override: WeatherOverride = .auto, daylight: Bool = false) {
        seconds = Float(time)
        explicitDay = daylight
        rain = min(1,max(0,Float(weather?.rainfall ?? 0)))
        switch override {
        case .overcast: cloud = 0.82
        case .lightRain: cloud = 0.88
        case .heavyRain: cloud = 1
        case .clear: cloud = 0
        case .auto: cloud = min(1,rain*1.6)
        }
        // Meteorological direction indicates the origin, in degrees clockwise from north.
        if let weather {
            let angle = Float(weather.windDirection)*(.pi/180)
            wind = SIMD2(-sin(angle),cos(angle))*min(40,max(0,Float(weather.windSpeed)))
        }
    }
}

enum MiamiCamera: String, CaseIterable {
    case chase = "Chase", onboard = "Onboard", trackside = "Trackside", aerial = "Aerial"
    case rearQuarter = "Rear quarter"

    var next: Self {
        switch self {
        case .chase: .onboard
        case .onboard: .trackside
        case .trackside: .aerial
        case .aerial: .rearQuarter
        case .rearQuarter: .chase
        }
    }
}

enum VenueCircuit: String, CaseIterable, Equatable {
    case melbourne
    case shanghai
    case suzuka
    case miami
    case montreal
    case monaco
    case barcelona
    case spielberg
    case silverstone
    case spafrancorchamps
    case budapest
    case zandvoort
    case monza
    case madrid
    case baku
    case sepang
    case singapore
    case austin
    case mexicocity
    case interlagos
    case lasvegas
    case lusail
    case yasmarina

    static func supporting(_ circuitID: String?, bundle: Bundle = .main) -> VenueCircuit? {
        guard let id = circuitID?.lowercased(), let circuit = VenueCircuit(rawValue: id) else { return nil }
        // Only activate 3D venue mode if this venue's road manifest & binary are bundled.
        guard bundle.url(forResource: circuit.manifestResource, withExtension: "json") != nil,
              bundle.url(forResource: circuit.roadResource, withExtension: "bin") != nil else { return nil }
        return circuit
    }

    var stem: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
    var displayName: String {
        switch self {
        case .spafrancorchamps: "Spa-Francorchamps"
        case .mexicocity: "Mexico City"
        case .lasvegas: "Las Vegas"
        case .yasmarina: "Yas Marina"
        case .montreal: "Montréal"
        default: stem
        }
    }
    var manifestResource: String { "\(rawValue)-track-manifest" }
    // The road and the cooked meshes must always come from the same build.
    // Standalone exporters, mobile builds and older helpers keep their own profile.
    // The folder comes from UnrealLook, the table UnrealRenderer.swift launches with.
    func filmSurvey(in bundle: Bundle) -> URL? {
        #if os(macOS)
        guard let folderName = UnrealLook.preferred(for: self).surveyFolder else { return nil }
        let folder = bundle.bundleURL.appendingPathComponent(
            "Contents/Helpers/StintUE5.app/Contents/UE/StintUE5/Content/" + folderName, isDirectory: true)
        let files = [manifestResource + ".json", roadResource + ".bin", pitResource + ".bin"]
        return files.allSatisfy { FileManager.default.fileExists(atPath: folder.appendingPathComponent($0).path) }
            ? folder : nil
        #else
        return nil
        #endif
    }

    var roadResource: String { "\(stem)Road" }
    var pitResource: String { "\(stem)Pit" }
    var bankResource: String { "\(stem)Bank" }
    var lineResource: String { "\(stem)Line" }
    var venueResource: String { "\(stem)Venue" }
    var instancesResource: String { "\(stem)Instances" }
    var rubberResource: String { "\(stem)Rubber" }
    var unrealMapPath: String { "/Game/Maps/L_\(stem)GP" }

    var isStreetCircuit: Bool {
        switch self {
        case .monaco, .miami, .baku, .singapore, .lasvegas, .madrid, .montreal, .melbourne: true
        default: false
        }
    }

    var isNightRace: Bool {
        switch self {
        case .singapore, .lasvegas, .lusail, .yasmarina: true
        default: false
        }
    }
}

/// The single table behind the Unreal launch flag and the road the replay places cars on.
/// UnrealRenderer.swift is the only caller that turns it into -StintCinema / -StintSpa (the
/// mapping is documented there). It lives in this file because the headless film checks
/// (Film/Season/check.sh) compile MiamiReplay.swift without the macOS renderer.
enum UnrealLook: String, CaseIterable, Equatable {
    /// Base venue from unreal/Assets, no flag. Used when the helper bundles no film road.
    case plain
    /// Season film sets: -StintCinema with Content/FilmRoads.
    case cinema
    /// The Spa-Francorchamps survey set: -StintSpa with Content/SpaSurvey.
    case spa

    static func preferred(for circuit: VenueCircuit) -> UnrealLook {
        circuit == .spafrancorchamps ? .spa : .cinema
    }

    /// What the app actually launches: the preferred look when its film road is bundled, else plain.
    static func resolve(for circuit: VenueCircuit, bundle: Bundle = .main) -> UnrealLook {
        circuit.filmSurvey(in: bundle) == nil ? .plain : preferred(for: circuit)
    }

    var surveyFolder: String? {
        switch self {
        case .plain: nil
        case .cinema: "FilmRoads"
        case .spa: "SpaSurvey"
        }
    }

    var launchArguments: [String] {
        switch self {
        case .plain: []
        case .cinema: ["-StintCinema"]
        case .spa: ["-StintSpa"]
        }
    }
}

/// Venue meshes are authored in meters, X east, Y up, Z south. Keep the track interpolation
/// here so both renderers see identical locations even at the start/finish seam.
struct MiamiRoad {
    struct Station {
        let center: SIMD3<Float>
        let halfWidth: Float
    }
    struct BroadcastCamera {
        let distanceStart, distanceEnd: Float
        let position: SIMD3<Float>
        let baseFOV: Float
    }
    /// One row of the optional <Stem>Bank.bin (stationCount * 12 bytes): asphalt edge heights and
    /// the transverse roll in radians, positive when the right edge is higher.
    struct Bank: Equatable {
        let left, right, angle: Float
    }
    /// One row of the canonical <Stem>Line.bin (stationCount * 20 bytes):
    /// minimum-time racing-line offset (m), asymmetric [minOffset, maxOffset] track limits (m),
    /// reference minimum-time speed (m/s), and racing-line curvature (1/m).
    struct CanonicalLine: Equatable, Sendable {
        let offset: Float
        let minOffset: Float
        let maxOffset: Float
        let speedMPS: Float
        let curvature: Float
    }
    /// Manifest structures a camera must stay out of, plus the venue's height ceiling.
    struct Structures {
        struct Span {
            let first, last: Int
            func contains(_ i: Int, margin: Int = 0, count: Int) -> Bool {
                let a = ((first - margin) % count + count) % count, b = (last + margin) % count
                return a <= b ? (a...b).contains(i) : i >= a || i <= b
            }
        }
        /// An oriented box in plan view (axis = local X) between two heights.
        struct Box {
            let center, axis: SIMD2<Float>
            let halfLength, halfWidth, bottom, top: Float
            func contains(_ p: SIMD3<Float>) -> Bool {
                p.y > bottom && p.y < top && covers(p)
            }
            /// The point's column crosses the footprint.
            func covers(_ p: SIMD3<Float>) -> Bool {
                let d = SIMD2(p.x, p.z) - center
                return abs(simd_dot(d, axis)) <= halfLength && abs(d.x * axis.y - d.y * axis.x) <= halfWidth
            }
        }
        var tunnels: [Span] = []
        var decks: [Span] = []
        /// Both approaches to a bridge where the race course passes over itself.
        var crossoverBranches: [Span] = []
        var boxes: [Box] = []
        /// Highest venue geometry plus a 12 m margin: venueBoundsMeters when the manifest has it, else
        /// boundsMeters (street venues at least 240 m over the asphalt, for their towers).
        var ceiling: Float = 420
    }
    /// The road cross-section under (or beside) a point.
    struct Section {
        let station: Int
        let fraction: Float
        let center: SIMD3<Float>
        let right: SIMD3<Float>
        let lateral: Float
        let halfWidth: Float
        let surface: Float
    }
    enum CameraIssue: String, CaseIterable {
        case underground, besideTrack, farField, tunnel, deck, overhead
    }
    /// A long-lens broadcast position over the asphalt edge, from a manifest camera's station and side.
    struct Tower {
        let eye: SIMD3<Float>
        let station: Int
        /// Metres from the control line.
        let distance: Float
    }

    let circuit: VenueCircuit
    let stations: [Station]
    private let tangents: [SIMD3<Float>]
    struct Acoustics: Decodable {
        let stations: Int
        let crowd: [UInt8]
        let covers: [[Int]]

        func levels(at car: MiamiPose) -> (crowd: Float, tunnel: Float) {
            guard car.onCircuit, stations > 0, crowd.count == (stations+4)/5 else { return (0,0) }
            let station = min(stations-1, max(0,car.station))
            let along = Float(station)+car.fraction
            let i = station/5
            let blend = (along-Float(i*5))/Float(min(5, stations-i*5))
            let gain = Float(crowd[i])*(1-blend)+Float(crowd[(i+1)%crowd.count])*blend
            var cover: Float = 0
            for span in covers where span.count == 2 {
                let inside = min(along-Float(span[0]),Float(span[1])-along)
                cover = max(cover, min(1,inside/12))
            }
            return (gain/255, cover)
        }
    }
    let acoustics: Acoustics?
    let bend: [Float]
    /// Pit lane centreline from <Stem>Pit.bin in driving direction, any sample spacing.
    let pit: [SIMD3<Float>]
    /// Cumulative plan-view length along `pit`.
    private let pitArc: [Float]
    /// Half the manifest pit lane width (pit.widthM, 10.4 m when absent).
    let pitHalfWidth: Float
    /// Optional <Stem>Bank.bin rows, empty when the file is missing or does not match the road.
    let banks: [Bank]
    /// Canonical <Stem>Line.bin rows from bake-racing-line.py, empty when absent or mismatched.
    let canonicalLine: [CanonicalLine]
    /// Lowercase hex SHA-256 of the loaded Road.bin bytes.
    let roadSHA256: String
    /// Lowercase hex SHA-256 of the loaded <Stem>Line.bin bytes, if present.
    let lineSHA256: String?
    /// Arc length of each station from station 0, scaled to lapLengthMeters.
    let stationDistance: [Float]
    /// Metres from station 0 to the control line (manifest startLine). Zero on rolled roads.
    let controlLine: Float
    let structures: Structures
    private(set) var towers: [Tower] = []
    let origin: GeoPoint
    let broadcastCameras: [BroadcastCamera]
    let lapLengthMeters: Float
    let scale: SIMD2<Double>
    private var cells: [SIMD2<Int>: [Int]] = [:]
    private var pitCells: [SIMD2<Int>: [Int]] = [:]
    /// Pre-deduplicated 3x3 cell neighborhood of pit segments (exact visitation order, zero Set<Int> per query).
    private var pitNeighborhood: [SIMD2<Int>: [Int]] = [:]
    /// Flat 2D grid of pre-merged 3x3 cell neighborhoods for O(1) dictionary-free station lookup.
    private var cellGridMinX: Int = 0
    private var cellGridMinZ: Int = 0
    private var cellGridW: Int = 0
    private var cellGridH: Int = 0
    private var flatCellOffsets: [Int32] = []
    private var flatCellStations: [Int32] = []

    /// Cars in the pit lane stay this close to the Pit.bin polyline.
    static let pitLateralLimit: Float = 0.45
    /// Extra pit-lane reach for continuous recorded runs (1 Hz GPS noise).
    private static let pitGPSAllowance: Float = 4.8
    static let pitCaptureSpeedKPH: Float = 160

    init(circuit: VenueCircuit = .miami, bundle: Bundle = .main, directory: URL? = nil) throws {
        self.circuit = circuit
        struct Reference: Decodable {
            struct Origin: Decodable {
                let latitude, longitude, latMetersPerDeg, lonMetersPerDeg: Double
            }
            struct ManifestCam: Decodable {
                let id: String?
                let trackDistanceStart: Float?
                let trackDistanceEnd: Float?
                let gltfPositionMeters: [Float]?
                let fovDegrees: Float?
            }
            let origin: Origin
            let stationCount: Int
            let lapLengthMeters: Float?
            let cameras: [ManifestCam]?
            let broadcastCameras: [ManifestCam]?
        }
        // Additive wave-1 manifest keys. Decoded separately so an unexpected value never
        // prevents the road from loading.
        struct Extras: Decodable {
            struct StartLine: Decodable {
                let lon, lat, shiftM: Double?
                let gantryS, lightsS: Float?
            }
            struct Pit: Decodable { let widthM: Float? }
            struct Tunnel: Decodable { let stations: [Int?]?; let shell: Bool? }
            struct Deck: Decodable { let stations: [Int?]?; let lowerS: Float? }
            struct Overpass: Decodable {
                let clearanceM, deckDepthM, widthM, spanM, yawDeg: Float?
                let gltfMeters: [Float]?
                let confirmed: Bool?
            }
            struct Bounds: Decodable { let max: [Float]? }
            let startLine: StartLine?
            let pit: Pit?
            let tunnelSpans: [Tunnel]?
            let deckSpans: [Deck]?
            let overpasses: [Overpass]?
            let boundsMeters: Bounds?
            /// Optional: bounds of every venue mesh (buildings, landmarks), when the builder writes it.
            let venueBoundsMeters: Bounds?
        }
        let survey = directory ?? circuit.filmSurvey(in: bundle)
        func resource(_ name: String, _ ext: String) -> URL? {
            if let survey {
                let direct = survey.appendingPathComponent(name + "." + ext)
                if FileManager.default.fileExists(atPath: direct.path) { return direct }
            }
            return bundle.url(forResource: name, withExtension: ext)
        }
        guard let json = resource(circuit.manifestResource, "json"),
              let pitURL = resource(circuit.pitResource, "bin"),
              let binary = resource(circuit.roadResource, "bin") else { throw CocoaError(.fileNoSuchFile) }
        let manifest = try Data(contentsOf: json)
        let ref = try JSONDecoder().decode(Reference.self, from: manifest)
        let extras = try? JSONDecoder().decode(Extras.self, from: manifest)
        let data = try Data(contentsOf: binary)
        guard ref.stationCount > 2, data.count == ref.stationCount * 20 else { throw CocoaError(.fileReadCorruptFile) }
        roadSHA256 = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        if let url = bundle.url(forResource: "VenueAcoustics", withExtension: "json"),
           let bytes = try? Data(contentsOf: url),
           let site = try? JSONDecoder().decode([String: Acoustics].self, from: bytes)[circuit.rawValue],
           site.stations == ref.stationCount {
            acoustics = site
        } else {
            acoustics = nil
        }
        origin = GeoPoint(latitude: ref.origin.latitude, longitude: ref.origin.longitude)
        scale = SIMD2(ref.origin.lonMetersPerDeg, -ref.origin.latMetersPerDeg)
        lapLengthMeters = ref.lapLengthMeters ?? Float(ref.stationCount) * 2.0
        let rawCams = (ref.cameras ?? ref.broadcastCameras ?? []).filter { ($0.id ?? "") != "cam-heli" }
        broadcastCameras = rawCams.compactMap { cam in
            guard let pos = cam.gltfPositionMeters, pos.count == 3,
                  let d0 = cam.trackDistanceStart, let d1 = cam.trackDistanceEnd, d1 > d0 else { return nil }
            return BroadcastCamera(
                distanceStart: d0,
                distanceEnd: d1,
                position: SIMD3(pos[0], pos[1], pos[2]),
                baseFOV: cam.fovDegrees ?? 34
            )
        }
        stations = data.withUnsafeBytes { buffer in
            let v = buffer.bindMemory(to: Float.self)
            return stride(from: 0, to: v.count, by: 5).map { i in
                let a = SIMD2(v[i], v[i+1])
                let b = SIMD2(v[i+2], v[i+3])
                let center = (a+b) * 0.5
                return Station(center: SIMD3(center.x, v[i+4], center.y), halfWidth: simd_distance(a,b) * 0.5)
            }
        }
        // Bank.bin must come from the same folder (the same build) as Road.bin.
        if let url = resource(circuit.bankResource, "bin"), let bytes = try? Data(contentsOf: url),
           bytes.count == ref.stationCount * 12 {
            banks = bytes.withUnsafeBytes { buffer in
                let v = buffer.bindMemory(to: Float.self)
                return stride(from: 0, to: v.count, by: 3).map { Bank(left: v[$0], right: v[$0+1], angle: v[$0+2]) }
            }
        } else {
            banks = []
        }
        // Canonical <Stem>Line.bin from bake-racing-line.py (same survey folder as Road.bin).
        if let url = resource(circuit.lineResource, "bin"), let bytes = try? Data(contentsOf: url),
           bytes.count == ref.stationCount * 20 {
            lineSHA256 = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            canonicalLine = bytes.withUnsafeBytes { buffer in
                let v = buffer.bindMemory(to: Float.self)
                return stride(from: 0, to: v.count, by: 5).map {
                    CanonicalLine(offset: v[$0], minOffset: v[$0+1], maxOffset: v[$0+2],
                                  speedMPS: v[$0+3], curvature: v[$0+4])
                }
            }
        } else {
            lineSHA256 = nil
            canonicalLine = []
        }
        // Fallback for simulated laps and gaps in the recorded headings. Fit
        // a circle through three spaced points to suppress survey noise.
        let points = stations.map(\.center)
        let n = points.count, spacing = min(7, n/3)
        let radius = min(3, n/3)
        tangents = points.indices.map { i in
            let chord = points[(i+radius)%n] - points[(i+n-radius)%n]
            return chord / max(0.001, simd_length(chord))
        }
        bend = points.indices.map { i in
            let a = points[i] - points[(i+n-spacing)%n]
            let b = points[(i+spacing)%n] - points[i]
            let denominator = simd_length(a)*simd_length(b)*simd_length(a+b)
            return 2*(a.x*b.z - a.z*b.x) / max(0.001, denominator)
        }
        // Lap distance (trackshot.py's Lap): plan-view arc length scaled to the manifest lap.
        var arc = [Float](repeating: 0, count: n)
        var total: Float = 0
        for i in 0..<n {
            arc[i] = total
            let d = points[(i+1)%n] - points[i]
            total += simd_length(SIMD2(d.x, d.z))
        }
        let unit = lapLengthMeters / max(1, total)
        stationDistance = arc.map { $0 * unit }
        // A road that is not rolled to the control line (no startLine.shiftM): measure from
        // the projected startLine instead of station 0.
        var line: Float = 0
        if let start = extras?.startLine, start.shiftM == nil, let lon = start.lon, let lat = start.lat {
            let xy = SIMD2(lon - ref.origin.longitude, lat - ref.origin.latitude) * scale
            let q = SIMD2<Float>(Float(xy.x), Float(xy.y))
            var best = Float.infinity
            for i in 0..<n {
                let a = SIMD2(points[i].x, points[i].z), b = SIMD2(points[(i+1)%n].x, points[(i+1)%n].z)
                let ab = b - a
                let t = min(1, max(0, simd_dot(q - a, ab) / max(1e-6, simd_length_squared(ab))))
                let d = simd_distance_squared(a + t*ab, q)
                if d < best {
                    best = d
                    line = stationDistance[i] + t * ((i+1 < n ? stationDistance[i+1] : lapLengthMeters) - stationDistance[i])
                }
            }
            if min(line, lapLengthMeters - line) < 1 { line = 0 }
        }
        controlLine = line

        let lane = try Data(contentsOf: pitURL)
        guard lane.count > 32, lane.count.isMultiple(of: 16) else { throw CocoaError(.fileReadCorruptFile) }
        let samples = lane.withUnsafeBytes { Array($0.bindMemory(to: SIMD4<Float>.self)) }
        let lanePoints = samples.map { SIMD3($0.x,$0.y,$0.z) }
        var length: Float = 0
        var laneArc = [Float](repeating: 0, count: lanePoints.count)
        for k in 1..<lanePoints.count {
            length += simd_length(SIMD2(lanePoints[k].x - lanePoints[k-1].x, lanePoints[k].z - lanePoints[k-1].z))
            laneArc[k] = length
        }
        pit = lanePoints
        pitArc = laneArc
        pitHalfWidth = max(2, (extras?.pit?.widthM ?? 10.4) / 2)
        for (i, p) in stations.enumerated() {
            cells[Self.cell(p.center), default: []].append(i)
        }
        // Build flat 2D 3x3 station neighborhood grid when bounding box is compact (all real F1 circuits).
        if !cells.isEmpty {
            var minCX = Int.max, maxCX = Int.min, minCZ = Int.max, maxCZ = Int.min
            for key in cells.keys {
                if key.x < minCX { minCX = key.x }
                if key.x > maxCX { maxCX = key.x }
                if key.y < minCZ { minCZ = key.y }
                if key.y > maxCZ { maxCZ = key.y }
            }
            minCX -= 1; maxCX += 1; minCZ -= 1; maxCZ += 1
            let w = maxCX - minCX + 1
            let h = maxCZ - minCZ + 1
            if w > 0 && h > 0 && w * h <= 262_144 {
                cellGridMinX = minCX
                cellGridMinZ = minCZ
                cellGridW = w
                cellGridH = h
                var offsets = [Int32](repeating: 0, count: w * h + 1)
                var flat: [Int32] = []
                flat.reserveCapacity(stations.count * 9)
                for cz in minCZ...maxCZ {
                    for cx in minCX...maxCX {
                        let slot = (cz - minCZ) * w + (cx - minCX)
                        offsets[slot] = Int32(flat.count)
                        for dx in -1...1 {
                            for dz in -1...1 {
                                if let group = cells[SIMD2(cx + dx, cz + dz)] {
                                    for st in group { flat.append(Int32(st)) }
                                }
                            }
                        }
                    }
                }
                offsets[w * h] = Int32(flat.count)
                flatCellOffsets = offsets
                flatCellStations = flat
            }
        }
        for k in 0..<(lanePoints.count-1) {
            let a = lanePoints[k], b = lanePoints[k+1]
            for key in Set([Self.cell(a), Self.cell(b), Self.cell((a+b)*0.5)]) {
                pitCells[key, default: []].append(k)
            }
        }
        // Precompute deduplicated 3x3 pit neighborhoods so nearestPit never allocates a Set<Int>.
        if !pitCells.isEmpty {
            var candidateKeys = Set<SIMD2<Int>>()
            candidateKeys.reserveCapacity(pitCells.count * 9)
            for key in pitCells.keys {
                for x in -1...1 {
                    for z in -1...1 {
                        candidateKeys.insert(key &+ SIMD2(x, z))
                    }
                }
            }
            pitNeighborhood.reserveCapacity(candidateKeys.count)
            for key in candidateKeys {
                var seen = Set<Int>()
                var merged: [Int] = []
                for x in -1...1 {
                    for z in -1...1 {
                        if let list = pitCells[key &+ SIMD2(x, z)] {
                            for k in list where seen.insert(k).inserted {
                                merged.append(k)
                            }
                        }
                    }
                }
                pitNeighborhood[key] = merged
            }
        }

        var built = Structures()
        // boundsMeters covers the track and terrain, not the buildings: Las Vegas and Singapore
        // towers reach 200-222 m against 137/122 m bounds. Until the manifest lists the venue's own
        // bounds, street venues keep the helicopter 240 m over the highest asphalt.
        let roadTop = points.map(\.y).max() ?? 0
        var top = roadTop + 420
        if let venue = extras?.venueBoundsMeters?.max, venue.count == 3, venue[1].isFinite {
            top = max(venue[1], extras?.boundsMeters?.max?[1] ?? venue[1])
        } else if let bounds = extras?.boundsMeters?.max, bounds.count == 3, bounds[1].isFinite {
            top = max(bounds[1], circuit.isStreetCircuit ? roadTop + 240 : bounds[1])
        }
        built.ceiling = top + 12
        for tunnel in extras?.tunnelSpans ?? [] where tunnel.shell ?? true {
            if let s = tunnel.stations, s.count == 2, let a = s[0], let b = s[1], (0..<n).contains(a), (0..<n).contains(b) {
                built.tunnels.append(.init(first: a, last: b))
            }
        }
        for deck in extras?.deckSpans ?? [] {
            if let s = deck.stations, s.count == 2, let a = s[0], let b = s[1], (0..<n).contains(a), (0..<n).contains(b) {
                built.decks.append(.init(first: a, last: b))
                if let lower = deck.lowerS, (0..<total).contains(lower),
                   let under = arc.lastIndex(where: { $0 <= lower }) {
                    // Keep the approach through the exit bend. At 300 km/h a
                    // single telemetry interval can cover more than the deck.
                    let approach = Int(ceil(60 * Float(n) / total))
                    built.crossoverBranches.append(.init(first: a - approach, last: b + approach))
                    built.crossoverBranches.append(.init(first: under - approach, last: under + approach))
                }
            }
        }
        // Over-track structures. Unconfirmed candidates get environment.py's road defaults (5.5 m
        // clearance, 1.4 m deck, parapets): a camera kept out of a structure that was not built
        // costs nothing, one left inside a built one breaks the shot.
        for o in extras?.overpasses ?? [] {
            guard let c = o.gltfMeters, c.count == 3, c.allSatisfy(\.isFinite) else { continue }
            let yaw = o.yawDeg ?? 0
            let axis = SIMD2(cos(yaw * .pi / 180), sin(yaw * .pi / 180))
            let bottom = c[1] + (o.clearanceM ?? 5.5)
            built.boxes.append(.init(center: SIMD2(c[0], c[2]), axis: axis,
                                     halfLength: (o.spanM ?? 40) / 2 + 0.6, halfWidth: (o.widthM ?? 12) / 2 + 0.6,
                                     bottom: bottom - 0.45, top: bottom + (o.deckDepthM ?? 1.6) + 1.7))
        }
        // The gantry can be downstream of both painted lines. Its manifest station
        // measures the unscaled Road.bin arc. Older surveys put it at the origin.
        let distance = extras?.startLine?.gantryS ?? extras?.startLine?.lightsS ?? 0
        let remainder = distance.truncatingRemainder(dividingBy: max(total, 0.001))
        let gantry = remainder < 0 ? total + remainder : remainder
        let i = arc.lastIndex { $0 <= gantry } ?? 0
        let j = (i+1) % n
        let span = (j == 0 ? total : arc[j]) - arc[i]
        let t = (gantry - arc[i]) / max(span, 0.001)
        let a = stations[i], b = stations[j]
        let delta = b.center - a.center
        let center = a.center + t * delta
        let across = span > 0.001 ? simd_normalize(SIMD2(-delta.z, delta.x)) : SIMD2<Float>(1, 0)
        let halfWidth = a.halfWidth + t * (b.halfWidth - a.halfWidth)
        // Spa's four-row pods hang down to 4.625 m (Film/dressing.py).
        let gantryClearance: Float = circuit == .spafrancorchamps ? 4.3 : 5.55
        built.boxes.append(.init(center: SIMD2(center.x, center.z), axis: across,
                                 halfLength: halfWidth + 6.5, halfWidth: 1.5,
                                 bottom: center.y + gantryClearance, top: center.y + 8.9))
        structures = built
        towers = makeTowers()
    }

    /// Broadcast towers: every manifest camera's station and side (trackDistance is measured from the
    /// control line), plus one between neighbours more than 120 m apart. Each eye sits 4.6 m above
    /// the asphalt just inside its edge, below the overhead band, and passes the clearance guard.
    private func makeTowers() -> [Tower] {
        let n = stations.count
        func right(_ i: Int) -> SIMD3<Float> {
            let d = stations[(i+1)%n].center - stations[(i+n-1)%n].center
            return simd_normalize(SIMD3(-d.z, 0, d.x))
        }
        var anchors: [(station: Int, side: Float)] = broadcastCameras.map { cam in
            var best = Float.infinity, k = 0
            for (i, s) in stations.enumerated() {
                let d = simd_length_squared(SIMD2(s.center.x - cam.position.x, s.center.z - cam.position.z))
                if d < best { best = d; k = i }
            }
            return (k, simd_dot(cam.position - stations[k].center, right(k)) >= 0 ? 1 : -1)
        }
        if anchors.count < 3 {
            // No manifest cameras: every 150 m on the outside of the curve.
            anchors = stride(from: 0, to: n, by: max(1, Int(150 / max(0.5, lapLengthMeters / Float(n))))).map {
                ($0, bend[$0] >= 0 ? -1 : 1)
            }
        }
        anchors.sort { $0.station < $1.station }
        var all: [(station: Int, side: Float)] = []
        let spacing = lapLengthMeters / Float(n)
        for (k, a) in anchors.enumerated() {
            all.append(a)
            let b = anchors[(k+1) % anchors.count]
            let gap = (b.station - a.station + n) % n
            if Float(gap) * spacing > 120 { all.append(((a.station + gap/2) % n, b.side)) }
        }
        return all.map { station, side in
            let s = stations[station]
            let lateral = side * (s.halfWidth - 0.45)
            var eye = s.center + right(station) * lateral
            eye.y = surface(station: station, fraction: 0, lateral: lateral) + 4.6
            return Tower(eye: clearCamera(eye, hint: station).eye, station: station,
                         distance: trackDistance(station: station, fraction: 0))
        }
    }

    /// The tower for a long-lens shot of a car: the nearest one 28-230 m ahead (head-on), else
    /// one 22-170 m behind, whose sight line to the car stays clear. Nil when none is visible.
    func broadcastTower(for car: MiamiPose) -> Tower? {
        let s = trackDistance(station: car.station, fraction: car.fraction)
        var ahead: [(Float, Tower)] = [], behind: [(Float, Tower)] = []
        for tower in towers {
            var lead = tower.distance - s
            if lead < 0 { lead += lapLengthMeters }
            if lead >= 28 && lead <= 230 { ahead.append((lead, tower)) }
            let trail = lapLengthMeters - lead
            if trail >= 22 && trail <= 170 { behind.append((trail, tower)) }
        }
        ahead.sort { $0.0 < $1.0 }
        behind.sort { $0.0 < $1.0 }
        let aim = car.position + SIMD3(0, 0.6, 0)
        let corridor: Float = circuit.isStreetCircuit ? 2.2 : 9
        for (_, tower) in ahead.prefix(2) + behind.prefix(2)
            where sightLineClear(from: tower.eye, to: aim, corridor: corridor) {
            return tower
        }
        return nil
    }

    /// A low kerb camera about 34 m ahead, on the side away from the car (the inside of the bend
    /// when the car is central), 1.1 m above the asphalt just inside the kerb line.
    func kerbCamera(for car: MiamiPose, ahead: Int = 17) -> SIMD3<Float> {
        let n = stations.count
        let i = (car.station + ahead) % n
        let line = car.line + car.lane * 1.16
        let side: Float = abs(line) > 1 ? (line > 0 ? -1 : 1) : (bend[i] >= 0 ? 1 : -1)
        let s = stations[i]
        let d = stations[(i+1)%n].center - stations[(i+n-1)%n].center
        let right = simd_normalize(SIMD3(-d.z, 0, d.x))
        let lateral = side * (s.halfWidth - 0.35)
        var eye = s.center + right * lateral
        eye.y = surface(station: i, fraction: 0, lateral: lateral) + Self.kerbHeight
        return clearCamera(eye, hint: i).eye
    }

    private static func cell(_ p: SIMD3<Float>) -> SIMD2<Int> {
        SIMD2(Int(floor(p.x / 32)), Int(floor(p.z / 32)))
    }

    /// Convert a road-space displacement back to the geographic map frame.
    func shift(_ point: GeoPoint, by meters: SIMD3<Float>) -> GeoPoint {
        GeoPoint(latitude: point.latitude + Double(meters.z)/scale.y,
                 longitude: point.longitude + Double(meters.x)/scale.x)
    }

    /// Metres from the control line in race direction (manifest cameras use this measure).
    func trackDistance(station: Int, fraction: Float) -> Float {
        let n = stations.count
        let i = (station % n + n) % n
        let a = stationDistance[i]
        let b = i + 1 < n ? stationDistance[i+1] : lapLengthMeters
        let d = a + fraction * (b - a) - controlLine
        return d < 0 ? d + lapLengthMeters : d.truncatingRemainder(dividingBy: lapLengthMeters)
    }

    /// Bank.bin interpolated between two stations (zero roll and the centre height without it).
    func bank(station: Int, fraction: Float) -> Bank {
        let n = stations.count
        let i = (station % n + n) % n, j = (i + 1) % n
        let y = stations[i].center.y + fraction * (stations[j].center.y - stations[i].center.y)
        guard banks.count == n else { return Bank(left: y, right: y, angle: 0) }
        let a = banks[i], b = banks[j]
        return Bank(left: a.left + fraction * (b.left - a.left), right: a.right + fraction * (b.right - a.right),
                    angle: a.angle + fraction * (b.angle - a.angle))
    }

    /// Asphalt height at a lateral offset from the centre, following Bank.bin edge heights.
    func surface(station: Int, fraction: Float, lateral: Float) -> Float {
        let n = stations.count
        let i = (station % n + n) % n, j = (i + 1) % n
        let center = stations[i].center.y + fraction * (stations[j].center.y - stations[i].center.y)
        guard banks.count == n else { return center }
        let width = max(0.5, stations[i].halfWidth + fraction * (stations[j].halfWidth - stations[i].halfWidth))
        let edges = bank(station: i, fraction: fraction)
        let t = min(1, abs(lateral) / width)
        return center + ((lateral >= 0 ? edges.right : edges.left) - center) * t
    }

    // MARK: Pit lane

    fileprivate func pitPoint(at arc: Float) -> SIMD3<Float> {
        let m = pit.count
        guard m > 1 else { return pit.first ?? .zero }
        let s = min(pitArc[m-1], max(0, arc))
        var lo = 0, hi = m - 1
        while hi - lo > 1 {
            let mid = (lo + hi) / 2
            if pitArc[mid] <= s { lo = mid } else { hi = mid }
        }
        let t = (s - pitArc[lo]) / max(1e-4, pitArc[hi] - pitArc[lo])
        return pit[lo] + t * (pit[hi] - pit[lo])
    }

    /// Nearest point of the Pit.bin polyline in plan view: arc length, the point (with the
    /// polyline height) and the squared horizontal distance.
    func nearestPit(_ point: SIMD3<Float>) -> (arc: Float, point: SIMD3<Float>, distance2: Float)? {
        guard let candidates = pitNeighborhood[Self.cell(point)] else { return nil }
        var best: (arc: Float, point: SIMD3<Float>, distance2: Float)?
        for k in candidates {
            let a = pit[k], b = pit[k+1]
            let ab = SIMD2(b.x - a.x, b.z - a.z)
            let ap = SIMD2(point.x - a.x, point.z - a.z)
            let t = min(1, max(0, simd_dot(ap, ab) / max(1e-6, simd_length_squared(ab))))
            let d = simd_length_squared(ap - t * ab)
            if d < (best?.distance2 ?? .infinity) {
                best = (pitArc[k] + t * (pitArc[k+1] - pitArc[k]), a + t * (b - a), d)
            }
        }
        return best
    }

    /// Smoothed pit-lane direction (a 12 m chord, clamped at the lane ends).
    func pitDirection(at arc: Float) -> SIMD3<Float> {
        let chord = pitPoint(at: arc + 6) - pitPoint(at: arc - 6)
        return simd_length_squared(chord) > 1e-6 ? simd_normalize(chord) : SIMD3(0, 0, -1)
    }

    /// A pit-lane position moved onto the Pit.bin polyline: at most `limit` to either
    /// side and exactly at the polyline height (plus the tyre contact offset).
    func snapToPit(_ position: SIMD3<Float>, limit: Float = MiamiRoad.pitLateralLimit) -> SIMD3<Float> {
        guard let lane = nearestPit(position) else { return position }
        let forward = pitDirection(at: lane.arc)
        let right = simd_normalize(SIMD3(-forward.z, 0, forward.x))
        let offset = simd_dot(position - lane.point, right)
        var p = lane.point + right * min(limit, max(-limit, offset))
        p.y = lane.point.y + 0.012
        return p
    }

    func locate(_ car: CarPosition) -> MiamiPose {
        locate(car, mainTrackOnly: false)
    }

    fileprivate func locate(_ car: CarPosition, mainTrackOnly: Bool) -> MiamiPose {
        let xy = SIMD2(car.point.longitude - origin.longitude, car.point.latitude - origin.latitude) * scale
        let point = SIMD3<Float>(Float(xy.x), 0, Float(xy.y))
        let key = Self.cell(point)
        var best = Float.infinity
        var nearest = 0
        var fraction: Float = 0
        let recorded = Float(car.heading) * .pi / 180
        let checkCrossing = !structures.crossoverBranches.isEmpty && (car.speedKPH ?? 0) > 10
        var directed: (station: Int, fraction: Float, distance: Float)?
        let stationCount = stations.count
        @inline(__always)
        func checkStation(_ i: Int) {
            let j = (i + 1) % stationCount
            let a = point - stations[i].center
            let from = a.x * tangents[i].x + a.z * tangents[i].z
            guard from >= 0 else { return }
            let b = point - stations[j].center
            let to = b.x * tangents[j].x + b.z * tangents[j].z
            guard to <= 0 else { return }
            let t = from / max(0.0001, from - to)
            let v = a + t * (b - a)
            let distance = v.x * v.x + v.z * v.z
            if distance < best { best = distance; nearest = i; fraction = t }
            if checkCrossing, distance < (directed?.distance ?? .infinity),
               structures.crossoverBranches.contains(where: { $0.contains(i, count: stationCount) }) {
                let width = stations[i].halfWidth
                let reach = width + 5 + (car.motionRange == nil ? 0 : 2 * width)
                let alignment = tangents[i].x * sin(recorded) - tangents[i].z * cos(recorded)
                if distance <= reach * reach && alignment > 0.85 {
                    directed = (i, t, distance)
                }
            }
        }
        if !flatCellOffsets.isEmpty {
            let gx = key.x - cellGridMinX
            let gz = key.y - cellGridMinZ
            if gx >= 0 && gx < cellGridW && gz >= 0 && gz < cellGridH {
                let slot = gz * cellGridW + gx
                let sIdx = Int(flatCellOffsets[slot])
                let eIdx = Int(flatCellOffsets[slot + 1])
                for idx in sIdx..<eIdx {
                    checkStation(Int(flatCellStations[idx]))
                }
            }
        } else {
            for x in -1...1 {
                for z in -1...1 {
                    guard let group = cells[key &+ SIMD2(x, z)] else { continue }
                    for i in group { checkStation(i) }
                }
            }
        }
        if let directed {
            (nearest, fraction, best) = directed
        }
        let n = stations.count
        let a = stations[nearest]
        let b = stations[(nearest+1) % n]
        var mid = a.center + fraction * (b.center - a.center)
        var width = a.halfWidth + (b.halfWidth-a.halfWidth)*fraction
        // Interpolate tangent as well as position. A snapped tangent would yaw the
        // onboard camera every time the car passes a two-meter station.
        let d0 = tangents[nearest]
        let d1 = tangents[(nearest+1)%n]
        var forward = simd_normalize(d0 + fraction*(d1-d0))
        var inPit = false
        // Pit lane: project onto the Pit.bin polyline itself (any sample spacing) and use its
        // heights. The reach is the manifest lane width, plus a GPS allowance on continuous
        // runs: the pit exit can curl back beside the first turn, so a recorded arc may pass
        // inside both strips of asphalt. Stationary or disconnected fixes keep the stricter test.
        // A car at racing speed just off the asphalt is GPS scatter beside the track, not in the
        // pit lane where it splits off or rejoins (limit 60-80 km/h; entry lanes are left well
        // below 160 km/h). Fixes further out keep the geometric test.
        let racing = Float(car.speedKPH ?? 0) > Self.pitCaptureSpeedKPH && best < pow(width + 3, 2)
        let outside = best > width*width && !racing
        let tunnel = circuit == .yasmarina && car.motionRange != nil && (car.speedKPH ?? 0) > 10
        if !mainTrackOnly && pit.count > 1 && (outside || tunnel), let lane = nearestPit(point) {
            let reach = pitHalfWidth + (car.motionRange == nil ? 0 : Self.pitGPSAllowance)
            var usePit = outside && lane.distance2 < min(reach*reach, best)
            // Yas Marina's exit passes directly under the racing surface. Both
            // lanes can contain the same fix. Resolve the crossing by direction,
            // including cars on the main deck that stray over its painted edge.
            if tunnel && abs(lane.point.y - mid.y) > 4 && lane.distance2 < reach*reach {
                let exit = pitDirection(at: lane.arc)
                let travel = SIMD3(sin(recorded), Float.zero, -cos(recorded))
                let difference = simd_dot(travel, exit) - simd_dot(travel, forward)
                if simd_dot(exit, forward) < 0.82 || abs(difference) > 0.15 {
                    usePit = difference > 0
                }
            }
            if usePit {
                mid = lane.point
                best = lane.distance2
                width = pitHalfWidth
                forward = pitDirection(at: lane.arc)
                inPit = true
            }
        }
        let right = simd_normalize(SIMD3(-forward.z, 0, forward.x))
        // Keep stopped cars in the paddock out of the racing line. An off-track
        // fix outside the index must never snap back to the start gantry.
        let allowance: Float = mainTrackOnly ? 12 : 5
        let onCircuit = inPit || directed != nil || best <= (width+allowance)*(width+allowance)
        let curvature = bend[nearest] + fraction * (bend[(nearest+1)%n] - bend[nearest])
        // The local steering angle includes small survey irregularities. Compare
        // longer chords on either side to identify sustained straight running.
        let span = min(12, n / 3)
        let inbound = a.center - stations[(nearest+n-span)%n].center
        let outbound = stations[(nearest+span)%n].center - a.center
        let straight = simd_dot(simd_normalize(inbound),simd_normalize(outbound)) > 0.9975
        // Keep lateral placement perpendicular to the road. The chassis follows
        // the recording's heading, including turn-in, apex and changes of lane.
        let speed = Float(car.speedKPH ?? 0) / 3.6
        let blend = min(1, max(0, (speed - 2) / 8))
        let difference = recorded - atan2(forward.x, -forward.z)
        var rawAngle = difference
        if rawAngle > .pi || rawAngle <= -.pi {
            let twoPi: Float = .pi * 2
            rawAngle = rawAngle.addingProduct(-floor((rawAngle + .pi) * (1 / twoPi)), twoPi)
            if rawAngle > .pi { rawAngle -= twoPi }
            else if rawAngle <= -.pi { rawAngle += twoPi }
        }
        let angle = inPit ? min(0.28, max(-0.28, rawAngle)) : rawAngle
        // Fade implausible GPS or spline headings out rather than snapping at a cutoff.
        let fitted = car.motionRange != nil
        let plausible = min(1, max(0, (1.05 - abs(angle)) / 0.48))
        let confidence = fitted
            ? (inPit ? blend * 0.45 : blend * plausible)
            : (inPit ? 0 : blend * plausible)
        let roadRate = inPit ? 0 : min(1.9, max(-1.9, speed * curvature))
        let rate = roadRate + confidence * ((car.yawRate ?? roadRate) - roadRate)
        // Estimate a small tyre slip angle from signed lateral acceleration.
        let slip = 0.05 * tanh(speed * rate / 38) * blend
        let bodyAngle = angle * confidence * (fitted ? 1 : 0.94) + slip
        let axis = forward * cos(bodyAngle) + right * sin(bodyAngle)
        let bodyRight = simd_normalize(SIMD3(-axis.z, 0, axis.x))
        let line = onCircuit ? simd_dot(point-mid,right) : 0
        // Apply only the lateral correction to the actual fix. Removing and
        // then restoring its along-track component with a second projection
        // can shift a fast car several tenths of a metre in one frame.
        if onCircuit && !inPit { mid = SIMD3(point.x, mid.y, point.z) - right*line }
        let section = bank(station: nearest, fraction: fraction)
        var pose = MiamiPose(id: car.id, center: onCircuit ? mid : point, width: width,
                             line: line, lane: inPit ? 0 : Float(car.lateralOffset),
                             onCircuit: onCircuit, inPit: inPit, forward: axis, right: bodyRight,
                             roadRight: right, yawRate: rate, speed: speed, rpm: Float(car.rpm ?? 0),
                             throttle: Float(car.throttle ?? 0),
                             brake: Float(car.brake ?? 0), station: nearest, fraction: fraction,
                             steering: -atan(Double(rate / max(3, speed))*3.405), wheelRoll: car.wheelRoll,
                             metres: car.odometer ?? car.trackDistance, straight: straight, drs: car.drs ?? false)
        if onCircuit && !inPit && banks.count == n {
            pose.edges = SIMD2(section.left, section.right)
            pose.bank = section.angle
        }
        return pose
    }

    // MARK: Camera clearance

    /// Road cross-sections around a point, at most one per branch of the lap (crossovers and
    /// hairpins pass the same place twice). Sorted by distance from the asphalt.
    func sections(around point: SIMD3<Float>) -> [Section] {
        let key = Self.cell(point)
        let n = stations.count
        var found: [Section] = []
        for x in -1...1 {
            for z in -1...1 {
                for i in cells[key &+ SIMD2(x, z)] ?? [] {
                    let j = (i + 1) % n
                    let a = point - stations[i].center
                    let from = a.x*tangents[i].x + a.z*tangents[i].z
                    guard from >= 0 else { continue }
                    let b = point - stations[j].center
                    let to = b.x*tangents[j].x + b.z*tangents[j].z
                    guard to <= 0 else { continue }
                    let t = from / max(0.0001, from - to)
                    let center = stations[i].center + t * (stations[j].center - stations[i].center)
                    let forward = simd_normalize(tangents[i] + t * (tangents[j] - tangents[i]))
                    let right = simd_normalize(SIMD3(-forward.z, 0, forward.x))
                    let lateral = simd_dot(point - center, right)
                    let width = stations[i].halfWidth + t * (stations[j].halfWidth - stations[i].halfWidth)
                    found.append(Section(station: i, fraction: t, center: center, right: right, lateral: lateral,
                                         halfWidth: width, surface: surface(station: i, fraction: t, lateral: lateral)))
                }
            }
        }
        found.sort { abs($0.lateral) - $0.halfWidth < abs($1.lateral) - $1.halfWidth }
        var branches: [Section] = []
        for s in found where !branches.contains(where: { other in
            let d = abs(other.station - s.station)
            return min(d, n - d) < 40
        }) {
            branches.append(s)
        }
        return branches
    }

    /// Heights over the asphalt where over-track structures the manifest may not list live:
    /// clearances start at 5.2 m (OVERPASS_DEFAULTS footbridge; gantry 5.55, legacy footbridges 7.0)
    /// and road decks with parapets end by 10.4 m. Broadcast towers (4.6 m) stay below it.
    static let overheadBand: Range<Float> = 4.9..<10.6
    /// Lowest eye height over the outer `edgeBand` of asphalt (venue aprons stand up to 0.6 m
    /// proud of Road.bin there at Baku).
    static let edgeFloor: Float = 0.8
    static let edgeBand: Float = 1.5
    /// Low kerb camera height: clear of the aprons that rise up to 0.95 m over Road.bin's edge
    /// in Baku's old town, still below the cockpit line.
    static let kerbHeight: Float = 1.1
    /// Rules fire this far past their threshold, so a corrected eye (set exactly on it) is clear.
    private static let slack: Float = 0.01

    /// The camera-safe half width over the asphalt. Barriers, pit walls and shoulders may start
    /// right at the asphalt edge (qa_geometry keeps only obstructions out to half width + 1 m), so
    /// every eye stays 0.2 m inside it, beyond the 0.1 m near plane; higher ones a little more,
    /// clear of fences, lamp arms and tree crowns leaning over the edge.
    static func cameraHalfWidth(_ halfWidth: Float, height: Float) -> Float {
        let t = min(1, max(0, (height - 4) / 2))
        return max(0.5, halfWidth - 0.2 - 0.15 * t * t * (3 - 2 * t))
    }

    /// The first clearance rule an eye breaks and a corrected eye, or nil when it is clear.
    /// Rules use only what the app knows: road edges and Bank.bin heights (the terrain next to
    /// the asphalt is conformed to them), the pit polyline, declared tunnel shells, track decks,
    /// manifest over-track structures, the start gantry, the band over the asphalt where undeclared
    /// footbridges and gantries live (overheadBand) and the venue's height ceiling. Off the
    /// road nothing below the ceiling is known to be free, so such an eye is moved over the asphalt.
    func cameraIssue(_ eye: SIMD3<Float>, hint: Int? = nil) -> (issue: CameraIssue, eye: SIMD3<Float>)? {
        guard eye.y.isFinite, eye.x.isFinite, eye.z.isFinite else {
            return (.farField, SIMD3(0, structures.ceiling + 6, 0))
        }
        if eye.y >= structures.ceiling { return nil }
        if structures.boxes.contains(where: { $0.contains(eye) }) {
            // Stacked structures (a monorail beam over a footbridge) are one solid: leave the stack.
            var low = eye.y, high = eye.y, grew = true
            while grew {
                grew = false
                for box in structures.boxes where box.covers(eye) && box.bottom <= high + 0.1 && box.top >= low - 0.1 {
                    if box.bottom < low { low = box.bottom; grew = true }
                    if box.top > high { high = box.top; grew = true }
                }
            }
            return (.overhead, SIMD3(eye.x, eye.y - low < high - eye.y ? low - 0.05 : high + 0.05, eye.z))
        }
        let n = stations.count
        let near = sections(around: eye)
        var over = false
        // Height bands apply to the asphalt directly below the eye: above a crossover deck the
        // lower road's band is covered by the deck itself.
        let below = near.filter { abs($0.lateral) <= Self.cameraHalfWidth($0.halfWidth, height: eye.y - $0.surface) }
            .map { eye.y - $0.surface }.filter { $0 >= 0.3 - Self.slack }.min()
        for s in near {
            let height = eye.y - s.surface
            guard abs(s.lateral) <= Self.cameraHalfWidth(s.halfWidth, height: height) else { continue }
            if structures.decks.contains(where: { $0.contains(s.station, count: n) }) && height < 0.3 - Self.slack {
                // Under a track deck: clear below its 1.2 m slab (plus margin), inside it is not.
                if height < -1.65 { over = true; continue }
                return (.deck, SIMD3(eye.x, height > -0.8 ? s.surface + 0.3 : s.surface - 1.7, eye.z))
            }
            // Near the edge kerbs, aprons and lips can stand proud of the asphalt.
            let floor: Float = abs(s.lateral) > s.halfWidth - Self.edgeBand ? Self.edgeFloor : 0.3
            if height < floor - Self.slack {
                return (.underground, SIMD3(eye.x, s.surface + floor, eye.z))
            }
            let closest = height == below
            if closest && height > 5.3 && structures.tunnels.contains(where: { $0.contains(s.station, margin: 4, count: n) }) {
                return (.tunnel, SIMD3(eye.x, s.surface + 5.0, eye.z))
            }
            if closest && height > Self.overheadBand.lowerBound && height < Self.overheadBand.upperBound {
                // Footbridges, sign bridges and gantries span the road in this band and not all of
                // them are in the manifest: stay below their clearance.
                return (.overhead, SIMD3(eye.x, s.surface + Self.overheadBand.lowerBound - 0.2, eye.z))
            }
            over = true
        }
        if over { return nil }
        if let lane = nearestPit(eye), lane.distance2 <= pow(pitHalfWidth - 0.3, 2) {
            if eye.y < lane.point.y + 0.3 - Self.slack { return (.underground, SIMD3(eye.x, lane.point.y + 0.3, eye.z)) }
            return nil
        }
        // Beside the road: slide the eye across onto the asphalt of the branch the subject is on.
        let branch = near.first { s in
            guard let hint else { return false }
            let d = abs(s.station - hint)
            return min(d, n - d) < 60
        } ?? near.first
        guard let s = branch else {
            return (.farField, SIMD3(eye.x, structures.ceiling + 6, eye.z))
        }
        let height = eye.y - s.surface
        let limit = max(0, Self.cameraHalfWidth(s.halfWidth, height: height) - 0.02)
        let lateral = min(limit, max(-limit, s.lateral))
        var moved = eye + s.right * (lateral - s.lateral)
        moved.y = max(eye.y, surface(station: s.station, fraction: s.fraction, lateral: lateral) + 0.3)
        return (.besideTrack, moved)
    }

    /// Resolve every clearance issue of an eye (the in-app half of the "camera inside geometry"
    /// check). `inside` is true only if the eye still breaks a rule after the corrections.
    func clearCamera(_ eye: SIMD3<Float>, hint: Int? = nil) -> (eye: SIMD3<Float>, issue: CameraIssue?, inside: Bool) {
        var p = eye
        var first: CameraIssue?
        for _ in 0..<6 {
            guard let fix = cameraIssue(p, hint: hint) else { return (p, first, false) }
            first = first ?? fix.issue
            p = fix.eye
        }
        return (p, first, cameraIssue(p, hint: hint) != nil)
    }

    /// Whether the straight sight line from an eye to a target stays within the road corridor
    /// and above the asphalt (cuts away from buildings and crests the app cannot see).
    func sightLineClear(from eye: SIMD3<Float>, to target: SIMD3<Float>, corridor: Float = 2.2) -> Bool {
        let length = simd_distance(eye, target)
        let steps = max(2, Int(length / 4))
        for k in 1..<steps {
            let p = eye + (target - eye) * (Float(k) / Float(steps))
            if p.y >= structures.ceiling { continue }
            guard let s = sections(around: p).first, abs(s.lateral) <= s.halfWidth + corridor else { return false }
            if abs(s.lateral) <= s.halfWidth && p.y < s.surface + 0.25 { return false }
        }
        return true
    }

    /// Lightweight value-type pose matching `MiamiRoad.locate` + `MiamiPose.position` bit-for-bit
    /// for `trajectoryVersion >= 2` (lane == 0) collision/kerb verification, skipping rendering-only fields.
    struct FastPose {
        let center: SIMD3<Float>
        let roadRight: SIMD3<Float>
        let forward: SIMD3<Float>
        var position: SIMD3<Float>
        let width: Float
        let line: Float
        let speed: Float
        var pitLateralAllowance: Float
        let onCircuit: Bool
        let inPit: Bool

        static let empty = FastPose(
            center: .zero, roadRight: SIMD3(1, 0, 0), forward: SIMD3(0, 0, -1),
            position: .zero, width: 0, line: 0, speed: 0,
            pitLateralAllowance: MiamiRoad.pitLateralLimit, onCircuit: false, inPit: false
        )

        @inline(__always)
        static func computePosition(
            center: SIMD3<Float>, roadRight: SIMD3<Float>, width: Float,
            line: Float, inPit: Bool, pitLateralAllowance: Float
        ) -> SIMD3<Float> {
            let limit = inPit ? min(pitLateralAllowance, max(0, width - 0.96)) : max(0, width - 0.96)
            let lateral = min(limit, max(-limit, line))
            var p = center + roadRight * lateral
            p.y += inPit ? 0.012 : 0.012 - abs(lateral) / max(1, width) * 0.058
            return p
        }
    }

    @inline(__always)
    func rawXZ(_ point: GeoPoint) -> SIMD2<Double> {
        SIMD2(point.longitude - origin.longitude, point.latitude - origin.latitude) * scale
    }

    func locateFast(
        point geoPoint: GeoPoint,
        heading: Double,
        speedKPH: Double?,
        yawRate: Float?,
        fitted: Bool
    ) -> FastPose {
        let xy = SIMD2(geoPoint.longitude - origin.longitude, geoPoint.latitude - origin.latitude) * scale
        let point = SIMD3<Float>(Float(xy.x), 0, Float(xy.y))
        let key = Self.cell(point)
        var best = Float.infinity
        var nearest = 0
        var fraction: Float = 0
        let recorded = Float(heading) * .pi / 180
        let checkCrossing = !structures.crossoverBranches.isEmpty && (speedKPH ?? 0) > 10
        var directed: (station: Int, fraction: Float, distance: Float)?
        let n = stations.count

        if !flatCellOffsets.isEmpty {
            let gx = key.x - cellGridMinX
            let gz = key.y - cellGridMinZ
            if gx >= 0 && gx < cellGridW && gz >= 0 && gz < cellGridH {
                let slot = gz * cellGridW + gx
                let sIdx = Int(flatCellOffsets[slot])
                let eIdx = Int(flatCellOffsets[slot + 1])
                if sIdx < eIdx {
                    let found = stations.withUnsafeBufferPointer { stBuf -> (Float, Int, Float, (station: Int, fraction: Float, distance: Float)?) in
                        tangents.withUnsafeBufferPointer { tanBuf in
                            flatCellStations.withUnsafeBufferPointer { cellBuf in
                                let px = point.x, pz = point.z
                                var lBest = Float.infinity
                                var lNearest = 0
                                var lFraction: Float = 0
                                var lDirected: (station: Int, fraction: Float, distance: Float)? = nil
                                for idx in sIdx..<eIdx {
                                    let i = Int(cellBuf[idx])
                                    let si = stBuf[i].center
                                    let ti = tanBuf[i]
                                    let ax = px - si.x
                                    let az = pz - si.z
                                    let from = ax * ti.x + az * ti.z
                                    if from < 0 { continue }
                                    let j = i + 1 < n ? i + 1 : 0
                                    let sj = stBuf[j].center
                                    let tj = tanBuf[j]
                                    let bx = px - sj.x
                                    let bz = pz - sj.z
                                    let to = bx * tj.x + bz * tj.z
                                    if to > 0 { continue }
                                    let t = from / max(0.0001, from - to)
                                    let vx = ax + t * (bx - ax)
                                    let vz = az + t * (bz - az)
                                    let distance = vx * vx + vz * vz
                                    if distance < lBest { lBest = distance; lNearest = i; lFraction = t }
                                    if checkCrossing, distance < (lDirected?.distance ?? .infinity),
                                       structures.crossoverBranches.contains(where: { $0.contains(i, count: n) }) {
                                        let width = stBuf[i].halfWidth
                                        let reach = width + 5 + (fitted ? 2 * width : 0)
                                        let alignment = ti.x * sin(recorded) - ti.z * cos(recorded)
                                        if distance <= reach * reach && alignment > 0.85 {
                                            lDirected = (i, t, distance)
                                        }
                                    }
                                }
                                return (lBest, lNearest, lFraction, lDirected)
                            }
                        }
                    }
                    (best, nearest, fraction, directed) = found
                }
            }
        } else {
            for x in -1...1 {
                for z in -1...1 {
                    guard let group = cells[key &+ SIMD2(x, z)] else { continue }
                    for i in group {
                        let j = i + 1 < n ? i + 1 : 0
                        let a = point - stations[i].center
                        let ti = tangents[i]
                        let from = a.x * ti.x + a.z * ti.z
                        guard from >= 0 else { continue }
                        let b = point - stations[j].center
                        let tj = tangents[j]
                        let to = b.x * tj.x + b.z * tj.z
                        guard to <= 0 else { continue }
                        let t = from / max(0.0001, from - to)
                        let v = a + t * (b - a)
                        let distance = v.x * v.x + v.z * v.z
                        if distance < best { best = distance; nearest = i; fraction = t }
                        if checkCrossing, distance < (directed?.distance ?? .infinity),
                           structures.crossoverBranches.contains(where: { $0.contains(i, count: n) }) {
                            let width = stations[i].halfWidth
                            let reach = width + 5 + (fitted ? 2 * width : 0)
                            let alignment = ti.x * sin(recorded) - ti.z * cos(recorded)
                            if distance <= reach * reach && alignment > 0.85 {
                                directed = (i, t, distance)
                            }
                        }
                    }
                }
            }
        }
        if let directed {
            (nearest, fraction, best) = directed
        }
        let nextSt = nearest + 1 < n ? nearest + 1 : 0
        let a = stations[nearest]
        let b = stations[nextSt]
        var mid = a.center + fraction * (b.center - a.center)
        var width = a.halfWidth + (b.halfWidth - a.halfWidth) * fraction
        let d0 = tangents[nearest]
        let d1 = tangents[nextSt]
        var forward = simd_normalize(d0 + fraction * (d1 - d0))
        var inPit = false
        let widthPlus3 = width + 3
        let racing = Float(speedKPH ?? 0) > Self.pitCaptureSpeedKPH && best < widthPlus3 * widthPlus3
        let outside = best > width * width && !racing
        let tunnel = circuit == .yasmarina && fitted && (speedKPH ?? 0) > 10
        if pit.count > 1 && (outside || tunnel), let lane = nearestPit(point) {
            let reach = pitHalfWidth + (fitted ? Self.pitGPSAllowance : 0)
            var usePit = outside && lane.distance2 < min(reach * reach, best)
            if tunnel && abs(lane.point.y - mid.y) > 4 && lane.distance2 < reach * reach {
                let exit = pitDirection(at: lane.arc)
                let travel = SIMD3(sin(recorded), Float.zero, -cos(recorded))
                let difference = simd_dot(travel, exit) - simd_dot(travel, forward)
                if simd_dot(exit, forward) < 0.82 || abs(difference) > 0.15 {
                    usePit = difference > 0
                }
            }
            if usePit {
                mid = lane.point
                best = lane.distance2
                width = pitHalfWidth
                forward = pitDirection(at: lane.arc)
                inPit = true
            }
        }
        let right = simd_normalize(SIMD3(-forward.z, 0, forward.x))
        let widthPlus5 = width + 5
        let onCircuit = inPit || directed != nil || best <= widthPlus5 * widthPlus5
        let curvature = bend[nearest] + fraction * (bend[nextSt] - bend[nearest])
        let speed = Float(speedKPH ?? 0) / 3.6
        let blend = min(1, max(0, (speed - 2) / 8))
        let difference = recorded - atan2(forward.x, -forward.z)
        var rawAngle = difference
        if rawAngle > .pi || rawAngle <= -.pi {
            let twoPi: Float = .pi * 2
            rawAngle = rawAngle.addingProduct(-floor((rawAngle + .pi) * (1 / twoPi)), twoPi)
            if rawAngle > .pi { rawAngle -= twoPi }
            else if rawAngle <= -.pi { rawAngle += twoPi }
        }
        let angle = inPit ? min(0.28, max(-0.28, rawAngle)) : rawAngle
        let plausible = min(1, max(0, (1.05 - abs(angle)) / 0.48))
        let confidence = fitted
            ? (inPit ? blend * 0.45 : blend * plausible)
            : (inPit ? 0 : blend * plausible)
        let roadRate = inPit ? 0 : min(1.9, max(-1.9, speed * curvature))
        let rate = roadRate + confidence * ((yawRate ?? roadRate) - roadRate)
        let slip = 0.05 * tanh(speed * rate / 38) * blend
        let bodyAngle = angle * confidence * (fitted ? 1 : 0.94) + slip
        let axis = forward * cos(bodyAngle) + right * sin(bodyAngle)
        let line = onCircuit ? simd_dot(point - mid, right) : 0
        if onCircuit && !inPit { mid = SIMD3(point.x, mid.y, point.z) - right * line }
        let center = onCircuit ? mid : point
        let pos = FastPose.computePosition(
            center: center, roadRight: right, width: width,
            line: line, inPit: inPit, pitLateralAllowance: Self.pitLateralLimit
        )
        return FastPose(
            center: center, roadRight: right, forward: axis, position: pos,
            width: width, line: line, speed: speed,
            pitLateralAllowance: Self.pitLateralLimit, onCircuit: onCircuit, inPit: inPit
        )
    }

    /// Mirrors `MiamiRoad.place`'s pit-lane passing allowance expansion on `FastPose` arrays.
    func applyPitAllowances(_ poses: inout [FastPose], valid: [Bool]) {
        let count = poses.count
        for i in 0..<count where valid[i] && poses[i].inPit {
            let car = poses[i]
            let expanded = min(Float(2.8), max(Self.pitLateralLimit, car.width - 0.96))
            guard expanded > Self.pitLateralLimit else { continue }
            for j in 0..<count where i != j && valid[j] && poses[j].inPit {
                let delta = poses[j].center - car.center
                guard simd_length_squared(delta) < 5625 else { continue }
                if abs(car.line - poses[j].line) > 0.85 {
                    poses[i].pitLateralAllowance = expanded
                    poses[i].position = FastPose.computePosition(
                        center: car.center, roadRight: car.roadRight, width: car.width,
                        line: car.line, inPit: true, pitLateralAllowance: expanded
                    )
                    break
                }
            }
        }
    }

    func place(_ positions: [CarPosition]) -> [MiamiPose] {
        var poses = positions.map(locate)
        // In dense groups the recorded line can run all the way to the kerb.
        // Ease it toward the middle so inferred lanes still fit across the road.
        // Keep this independent of the camera and the direction of a seek.
        if poses.contains(where: { $0.lane != 0 }) {
            for i in poses.indices where poses[i].onCircuit && !poses[i].inPit {
                let car = poses[i]
                var weight: Float = 0
                for j in poses.indices where i != j && poses[j].onCircuit && !poses[j].inPit {
                    let delta = poses[j].center-car.center
                    let d2 = simd_length_squared(delta)
                    guard d2 < 144 else { continue }
                    let t = min(1,(12-sqrt(d2))/6)
                    weight = max(weight,t*t*(3-2*t)*min(1,abs(car.lane-poses[j].lane)))
                }
                poses[i].line *= 1 - 0.94*weight
            }
        }
        // When a pit-lane car passes a car stopped in its pit box, allow their
        // pre-separated pit-box offset within the surveyed pit-lane asphalt width
        // across MiamiMotion's full ±3 s smoothing horizon (`75 m` at 80 km/h).
        for i in poses.indices where poses[i].inPit {
            let car = poses[i]
            let expanded = min(Float(2.8), max(Self.pitLateralLimit, car.width - 0.96))
            guard expanded > Self.pitLateralLimit else { continue }
            for j in poses.indices where i != j && poses[j].inPit {
                let delta = poses[j].center - car.center
                guard simd_length_squared(delta) < 5625 else { continue }
                if abs(car.line - poses[j].line) > 0.85 {
                    poses[i].pitLateralAllowance = expanded
                    break
                }
            }
        }
        return poses
    }
}

struct MiamiPose {
    let id: String
    let center: SIMD3<Float>
    let width: Float
    var line: Float
    let lane: Float
    let onCircuit, inPit: Bool
    let forward, right, roadRight: SIMD3<Float>
    let yawRate: Float
    let speed, rpm, throttle, brake: Float
    let station: Int
    let fraction: Float
    let steering: Double
    let wheelRoll: Float
    let metres: Double?
    let straight: Bool
    let drs: Bool
    var fittedPosition: SIMD3<Float>?
    var cameraMotion: SIMD4<Float>?
    // Replay-time forces, independent of the displayed frame rate or seek history.
    var fittedAcceleration: Float?
    /// Bank.bin asphalt edge heights (left, right) at this car's station, when the build has one.
    var edges: SIMD2<Float>?
    /// Bank.bin transverse roll in radians, positive when the right edge is higher.
    var bank: Float = 0
    /// Allowed lateral excursion in the pit lane (defaults to `MiamiRoad.pitLateralLimit`,
    /// expanding only when two pit-lane cars pass each other cleanly).
    var pitLateralAllowance: Float = MiamiRoad.pitLateralLimit
    /// How far the renderer lifts the chassis onto the banked asphalt above `position`, which stays
    /// at the centre-line height: StintMode.cpp SampleBank (Lerp(left, right, U) - centre), so the
    /// chase, trackside and film cameras frame the car where Unreal draws it.
    var bankLift: Float {
        guard let edges, !inPit else { return 0 }
        let u = min(1, max(0, (lateral + width) / (2 * max(0.5, width))))
        return edges.x + (edges.y - edges.x) * u - center.y
    }
    /// The chassis pivot as drawn: `position` plus the bank lift.
    var drawnPosition: SIMD3<Float> { position + SIMD3(0, bankLift, 0) }
    var chassisLoad: SIMD2<Float> {
        guard speed > 1, onCircuit else { return .zero }
        let longitudinal = fittedAcceleration ?? (throttle*12 - brake*38)
        let lateral = (cameraMotion?.w ?? yawRate)*speed
        let strength = min(1,max(0,(speed-1)/9))
        return SIMD2(-tanh(longitudinal/32), tanh(lateral/37))*strength
    }

    private var lateral: Float {
        // In the pit lane the car follows the Pit.bin polyline (the lane centre),
        // unless cleanly passing a car stopped in its pit box.
        let limit = inPit ? min(pitLateralAllowance, max(0, width-0.96)) : max(0,width-0.96)
        return min(limit, max(-limit, line+lane*1.16))
    }
    var position: SIMD3<Float> {
        if let fittedPosition { return fittedPosition }
        // Centre-line height: Unreal rolls the chassis and lifts it onto the banked surface itself
        // (StintMode.cpp, Bank.bin). See bankLift.
        var p = center + roadRight*lateral
        p.y += inPit ? 0.012 : 0.012 - abs(lateral)/max(1,width)*0.058
        return p
    }
    var kerb: Bool { !inPit && abs(lateral) > width-1.12 }
    var yaw: Float { atan2(forward.x, -forward.z) }
}

/// Formation and kerb constraints are applied after GPS interpolation. Smooth
/// their resulting positions too. A small window on a fixed replay-time grid
/// produces identical frames on a seek, driver change or a slower display.
struct MiamiMotion {
    private static let frequency = 6.0
    private static let passes = 16
    private struct Key {
        let position: SIMD3<Float>
        let orientation: SIMD4<Float>
        let speed: Float
        let range: ClosedRange<Double>?
    }
    private var grid: [Int: [Key]] = [:]
    private var segment: Int?
    private var controls: [[SIMD3<Float>]] = []

    // At Spa the recorded line through the chicane sometimes stays on the
    // upper deck until the pit lane is already over six metres below it.
    // Recover only entries bracketed by a crossing of the surveyed fork and a
    // confirmed pit fix. Both endpoints use the recording's own clock.
    private enum Approach {
        case track
        case pit(start: Double, end: Double, length: Float, initial: Float, final: Float)
    }
    private var approaches: [Int: [String: Approach]] = [:]

    private func approach(driver: Int, id: String, second: Int, road: MiamiRoad,
                          sample: (Double) -> [CarPosition]) -> Approach {
        func pose(_ t: Int) -> MiamiPose? {
            let cars = sample(Double(t))
            guard cars.indices.contains(driver), cars[driver].id == id else { return nil }
            let car = road.locate(cars[driver])
            return car.onCircuit ? car : nil
        }
        // Sample an absolute time grid so seeking to the middle of the ramp
        // reconstructs the same path as continuous playback.
        let origin = road.pit[0], direction = road.pitDirection(at: 0)
        for end in second...(second+10) {
            guard let exit = pose(end), exit.inPit, let fix = road.nearestPit(exit.center),
                  fix.arc >= 110 else { continue }
            guard end > second, fix.arc < 165 else { break }
            var next = exit
            for k in stride(from: end-1, through: end-10, by: -1) {
                guard let prior = pose(k) else { break }
                let a = simd_dot(prior.position - origin, direction)
                let b = simd_dot(next.position - origin, direction)
                if a <= 0, b > 0 {
                    let fraction = -a/(b-a)
                    let crossing = prior.position + fraction*(next.position-prior.position)
                    let start = Double(k) + Double(fraction)
                    let average = fix.arc / Float(Double(end)-start)
                    guard simd_distance(crossing, origin) <= prior.width,
                          (7...43).contains(average), prior.speed > 4, exit.speed > 4 else { break }
                    return .pit(start: start, end: Double(end), length: fix.arc,
                                initial: prior.speed, final: exit.speed)
                }
                next = prior
            }
            break
        }
        return .track
    }

    private mutating func placed(_ cars: [CarPosition], at time: Double, road: MiamiRoad,
                                 sample: (Double) -> [CarPosition]) -> [MiamiPose] {
        var poses = road.place(cars)
        // A wide fix on the racing line can briefly project onto a parallel
        // pit exit, then back to the main road. Require continuous forward
        // progress on the same main-track branch before overriding that fix.
        if road.circuit == .zandvoort || road.circuit == .budapest {
            for j in poses.indices where poses[j].inPit && poses[j].speed > 15 {
                guard let range = cars[j].motionRange else { continue }
                let main = road.locate(cars[j], mainTrackOnly: true)
                guard main.onCircuit else { continue }
                let clock = time*Self.frequency
                func bracket(_ direction: Int) -> (tick: Int, distance: Float)? {
                    let start = Int(direction < 0 ? ceil(clock) : floor(clock))
                    for step in 1...6 {
                        let tick = start + direction*step
                        let neighbours = sample(Double(tick)/Self.frequency)
                        guard neighbours.indices.contains(j), neighbours[j].id == main.id,
                              neighbours[j].motionRange == range else { break }
                        let p = road.locate(neighbours[j])
                        guard p.onCircuit else { break }
                        if p.inPit { continue }
                        let lap = road.lapLengthMeters
                        // At display rates above the key grid, an otherwise
                        // valid neighbour may be in the very same road section.
                        let distance = road.trackDistance(station: p.station, fraction: p.fraction)
                            - road.trackDistance(station: main.station, fraction: main.fraction)
                        return (tick, (distance - lap*(distance/lap).rounded()) * Float(direction))
                    }
                    return nil
                }
                // Bound the entire excursion, never just the middle of a longer
                // pit visit. Genuine entries and exits have no such brackets.
                if let before = bracket(-1), let after = bracket(1),
                   after.tick - before.tick <= 7, before.distance >= 0, after.distance >= 0 {
                    let expected = main.speed * Float(after.tick-before.tick) / Float(Self.frequency)
                    let progress = before.distance + after.distance
                    if progress > 0.4*expected && progress < 1.65*expected { poses[j] = main }
                }
            }
            return poses
        }
        guard road.circuit == .spafrancorchamps, let fork = road.pit.first else { return poses }
        let second = Int(floor(time))
        if approaches.count > 60 { approaches = approaches.filter { abs($0.key-second) < 15 } }
        for j in poses.indices {
            let p = poses[j]
            guard p.onCircuit, simd_distance_squared(fork,p.position) < 150*150 else { continue }
            if approaches[second]?[p.id] == nil {
                let route = approach(driver: j, id: p.id, second: second, road: road, sample: sample)
                approaches[second, default: [:]][p.id] = route
            }
            guard case let .pit(start, end, length, initial, final) = approaches[second]?[p.id],
                  time >= start, time < end else { continue }
            // A monotone cubic in lane distance preserves arrival time and
            // the speed into and out of the missing portion of the recording.
            let duration = Float(end-start), t = Float((time-start)/(end-start)), s = 1-t
            let a = min(initial*duration, 1.5*length), b = min(final*duration, 1.5*length)
            let arc = t*t*(3-2*t)*length + t*s*(s*a-t*b)
            let direction = road.pitDirection(at: arc)
            let right = simd_normalize(SIMD3(-direction.z, 0, direction.x))
            let bend = road.pitDirection(at: arc+2) - road.pitDirection(at: arc-2)
            let curvature = simd_dot(bend,right) / 4
            poses[j] = MiamiPose(id: p.id, center: road.pitPoint(at: arc), width: road.pitHalfWidth,
                                 line: 0, lane: 0, onCircuit: true, inPit: true,
                                 forward: direction, right: right, roadRight: right,
                                 yawRate: curvature*p.speed, speed: p.speed, rpm: p.rpm,
                                 throttle: p.throttle, brake: p.brake, station: p.station,
                                 fraction: p.fraction, steering: -atan(Double(curvature)*3.405),
                                 wheelRoll: p.wheelRoll, metres: p.metres, straight: false, drs: false)
        }
        return poses
    }

    mutating func poses(at time: Double, road: MiamiRoad,
                        sample: (Double) -> [CarPosition]) -> [MiamiPose] {
        let cars = sample(time)
        var poses = placed(cars, at: time, road: road, sample: sample)
        guard cars.contains(where: { $0.motionRange != nil }) else { return poses }
        let u = time * Self.frequency
        let i = Int(floor(u))
        let start = i-1-Self.passes, end = i+2+Self.passes
        if segment != i || controls.first?.count != cars.count {
            if controls.first?.count != cars.count { grid.removeAll(keepingCapacity: true) }
            segment = i
            grid = grid.filter { (start...end).contains($0.key) }
            for k in start...end where grid[k] == nil {
                let points = sample(Double(k)/Self.frequency)
                let positioned = placed(points, at: Double(k)/Self.frequency, road: road, sample: sample)
                grid[k] = zip(points, positioned).map { car, pose in
                    Key(position: pose.position, orientation: SIMD4(pose.forward, pose.yawRate), speed: pose.speed,
                        range: pose.onCircuit ? car.motionRange : nil)
                }
            }
            // Each pass sees only immediate neighbours. Padding by one key
            // per pass gives adjoining windows identical controls at the join.
            let keys = (start...end).compactMap { grid[$0] }
            guard keys.count == end-start+1, keys.allSatisfy({ $0.count == cars.count }) else {
                self = MiamiMotion()
                return poses
            }
            controls = keys.map { $0.map(\.position) }
            // Bound second differences after lane placement. Leave some of the
            // 55 m/s² budget for residual error from the finite iteration count.
            let maximum = Float(46 / (Self.frequency*Self.frequency))
            for j in cars.indices {
                let continuous = (1..<(keys.count-1)).map { k in
                    guard let range = keys[k][j].range else { return false }
                    return keys[k-1][j].range == range && keys[k+1][j].range == range
                }
                for pass in 1...Self.passes {
                    var left = controls[pass-1][j]
                    for k in pass..<(controls.count-pass) {
                        let mid = controls[k][j]
                        if continuous[k-1] {
                            let bend = left + controls[k+1][j] - 2*mid
                            let magnitude = simd_length(bend)
                            if magnitude > maximum {
                                controls[k][j] += bend * (0.44 * (1 - maximum/magnitude))
                            }
                        }
                        left = mid
                    }
                }
            }
        }
        let t = Float(u - Double(i)), s = 1-t
        let k = Self.passes
        for j in poses.indices {
            guard let range = cars[j].motionRange, poses[j].onCircuit else { continue }
            // Stay inside a continuous run. Pit entry and exit share the same
            // time grid so the switch between strips cannot teleport a car.
            let margin = min(time-range.lowerBound, range.upperBound-time)*Self.frequency
            guard margin > 2 else { continue }
            // The recording can be continuous while a GPS fix falls outside the
            // surveyed road. Its unprojected point has no valid road height.
            // Never mix that key into the chassis, camera or acceleration.
            guard let prev = grid[i-1]?[j], let here = grid[i]?[j],
                  let next = grid[i+1]?[j], let after = grid[i+2]?[j],
                  prev.range == range, here.range == range,
                  next.range == range, after.range == range else { continue }
            let a = controls[k][j], b = controls[k+1][j], c = controls[k+2][j], d = controls[k+3][j]
            let offset = ((s*s*s)*(a-b) + (4 - 6*s*s + 3*s*s*s)*(c-b) + (t*t*t)*(d-b))/6
            let delta = b + offset - poses[j].position
            // Fade the correction over one valid interval on either side of a gap.
            var blend = min(1, (Float(margin)-2)/2)
            if grid[i-2]?[j].range != range { blend = min(blend, t) }
            if grid[i+3]?[j].range != range { blend = min(blend, s) }
            let weight = blend*blend*(3-2*blend)
            var fitted = poses[j].position + delta * weight
            // The spline may cut a pit-lane bend or carry the track height across the pit
            // entry. Keep pit-lane cars on the Pit.bin polyline and its heights.
            if poses[j].inPit {
                fitted = road.snapToPit(fitted, limit: poses[j].pitLateralAllowance)
            } else {
                // Keep MiamiMotion's 46 m/s² curvature smoothing from pulling a fast car across
                // the asphalt edge into barriers/kerbs (stateless, seek-invariant).
                let latShift = simd_dot(fitted - poses[j].center, poses[j].roadRight)
                let maxLat = max(0, poses[j].width - 0.98)
                if abs(latShift) > maxLat {
                    let excess = abs(latShift) - maxLat
                    fitted -= poses[j].roadRight * copysign(excess, latShift)
                }
            }
            poses[j].fittedPosition = fitted
            // Smooth the camera boom in replay time, not with a per-frame
            // spring. Interpolate vectors to avoid a wrap through north.
            // First derivative of the same cubic basis used for placement.
            let entry = (here.speed-prev.speed)*s*s
            let middle = (next.speed-here.speed)*(1+2*t*s)
            let exit = (after.speed-next.speed)*t*t
            let accel = (entry+middle+exit)*Float(Self.frequency)*0.5
            let pedals = poses[j].throttle*12 - poses[j].brake*38
            poses[j].fittedAcceleration = pedals+(min(19,max(-54,accel))-pedals)*weight
            let left = prev.orientation*(s*s*s) + here.orientation*(4 - 6*t*t + 3*t*t*t)
            let right = next.orientation*(4 - 6*s*s + 3*s*s*s) + after.orientation*(t*t*t)
            let current = SIMD4(poses[j].forward, poses[j].yawRate)
            poses[j].cameraMotion = current + ((left + right)/6 - current) * weight
        }
        // Stateless, seek-invariant proximity guard: when independent per-car curvature smoothing
        // (`46 m/s²`) pulls two cars closer than their already collision-free ReplayMotion poses,
        // smoothly fade each encroaching pair's spline displacement toward zero so 3D playback never
        // re-introduces overlaps on sharp corners (zero effect on solo cars or lane-change tests).
        if poses.count >= 2 {
            var rawPositions = [SIMD3<Float>](repeating: .zero, count: poses.count)
            for j in poses.indices {
                let saved = poses[j].fittedPosition
                poses[j].fittedPosition = nil
                rawPositions[j] = poses[j].position
                poses[j].fittedPosition = saved
            }
            @inline(__always)
            func obbClearance(
                _ posA: SIMD3<Float>, _ fwdA: SIMD3<Float>,
                _ posB: SIMD3<Float>, _ fwdB: SIMD3<Float>,
                halfL: Float, halfW: Float
            ) -> Float {
                let d = SIMD2<Float>(posB.x - posA.x, posB.z - posA.z)
                let faRaw = SIMD2<Float>(fwdA.x, fwdA.z)
                let fbRaw = SIMD2<Float>(fwdB.x, fwdB.z)
                let faLen = simd_length(faRaw), fbLen = simd_length(fbRaw)
                let fa = faLen > 1e-5 ? faRaw / faLen : SIMD2<Float>(0, -1)
                let fb = fbLen > 1e-5 ? fbRaw / fbLen : SIMD2<Float>(0, -1)
                let ra = SIMD2<Float>(-fa.y, fa.x)
                let rb = SIMD2<Float>(-fb.y, fb.x)
                var maxGap: Float = -.greatestFiniteMagnitude
                for u in [fa, ra, fb, rb] {
                    let dist = abs(simd_dot(d, u))
                    let extA = halfL * abs(simd_dot(fa, u)) + halfW * abs(simd_dot(ra, u))
                    let extB = halfL * abs(simd_dot(fb, u)) + halfW * abs(simd_dot(rb, u))
                    maxGap = max(maxGap, dist - (extA + extB))
                }
                return maxGap
            }
            let origFitted = poses.map(\.fittedPosition)
            // Fixed-point proximity guard (up to 4 passes): fading car A back toward its
            // collision-free ReplayMotion pose can expose an overlap against a neighboring car B
            // whose spline displacement hasn't faded yet; iterating ensures zero residual overlaps!
            var fade = [Float](repeating: 1, count: poses.count)
            for _ in 0..<4 {
                var anyDrop = false
                for i in poses.indices where poses[i].onCircuit {
                    for j in (i + 1)..<poses.count where poses[j].onCircuit {
                        guard abs(rawPositions[i].y - rawPositions[j].y) < 2.5 else { continue }
                        let rawDelta = SIMD2<Float>(rawPositions[j].x - rawPositions[i].x, rawPositions[j].z - rawPositions[i].z)
                        let rawDist = simd_length(rawDelta)
                        let curI = poses[i].position, curJ = poses[j].position
                        let fitDelta = SIMD2<Float>(curJ.x - curI.x, curJ.z - curI.z)
                        let fitDist = simd_length(fitDelta)
                        guard min(rawDist, fitDist) < 15.0 else { continue }
                        // Check exact 2D SAT clearance with safety padding (halfL=3.02m, halfW=1.14m).
                        let fitGap = obbClearance(curI, poses[i].forward, curJ, poses[j].forward, halfL: 3.02, halfW: 1.14)
                        var keep: Float = 1.0
                        if fitGap < 1.05 {
                            let uBox = min(1, max(0, fitGap / 1.05))
                            keep = min(keep, uBox * uBox * (3 - 2 * uBox))
                        }
                        if fitDist < min(8.5, rawDist - 0.02) {
                            let uDist = min(1, max(0, (fitDist - 6.2) / 2.3))
                            keep = min(keep, uDist * uDist * (3 - 2 * uDist))
                        }
                        if keep < fade[i] - 1e-4 {
                            fade[i] = keep
                            anyDrop = true
                        }
                        if keep < fade[j] - 1e-4 {
                            fade[j] = keep
                            anyDrop = true
                        }
                    }
                }
                if !anyDrop { break }
                for j in poses.indices where fade[j] < 0.9999 {
                    if let fit = origFitted[j] {
                        poses[j].fittedPosition = rawPositions[j] + (fit - rawPositions[j]) * fade[j]
                    }
                }
            }
        }
        return poses
    }
}

struct MiamiFrame {
    let circuit: VenueCircuit
    let cars: [MiamiPose]
    private let modelAliases: [String: String]
    func modelID(_ driver: String) -> String { modelAliases[driver] ?? driver }
    let acoustics: (crowd: Float, tunnel: Float)
    let selected: MiamiPose
    let camera: MiamiCamera
    let eye, target: SIMD3<Float>
    let fieldOfView: Float
    let daylight: Bool
    let shutterOpen: Bool
    private(set) var shotCode: UInt32?
    private(set) var roll: Float = 0

    // Project the camera's travel onto the sensor over a short exposure. This
    // produces different streak lengths for asphalt, fencing and the horizon.
    var shutter: SIMD4<Float> {
        guard shutterOpen, selected.onCircuit, camera != .aerial else { return .zero }
        let speed = selected.speed
        let exposure = min(1, max(0, (speed-9)/42)) / (shotCode == nil ? 112 : 120)
        guard exposure > 0 else { return .zero }
        let view = simd_normalize(target-eye)
        let side = simd_normalize(SIMD3(-view.z, 0, view.x))
        let up = simd_cross(side, view)
        let f = 0.5 / tan(fieldOfView * .pi / 360)
        let travel = selected.forward * (speed * exposure * 100)
        if camera == .trackside {
            let pan = -simd_dot(travel, side) * f / (100 * simd_distance(eye,target))
            return SIMD4(0,0,0,pan)
        }
        return SIMD4(-f * simd_dot(side,travel), f * 16/9 * simd_dot(up,travel),
                     simd_dot(view,travel), -selected.yawRate * f * exposure)
    }

    init?(road: MiamiRoad, positions: [CarPosition], selectedID: String?, camera: MiamiCamera, daylight: Bool,
          playing: Bool = true, reduceMotion: Bool = false) {
        self.init(road: road, poses: road.place(positions), selectedID: selectedID, camera: camera,
                  daylight: daylight, playing: playing, reduceMotion: reduceMotion)
    }

    init?(road: MiamiRoad, poses: [MiamiPose], selectedID: String?, camera: MiamiCamera, daylight: Bool,
          playing: Bool, reduceMotion: Bool, film: CircuitFilm? = nil, time: Double = 0,
          modelAliases: [String: String] = [:]) {
        self.modelAliases = modelAliases
        guard !poses.isEmpty else { return nil }
        circuit = road.circuit
        let car = poses.first { $0.id == selectedID } ?? poses[0]
        let shot = circuit == film?.circuit && !reduceMotion ? film?.shot(at: time, car: car, road: road) : nil
        cars = poses.filter { $0.onCircuit && (shot == nil || film?.omitted.contains($0.id) != true) }
        selected = car
        acoustics = road.acoustics?.levels(at: car) ?? (0.16,0)
        self.camera = shot?.camera ?? camera
        self.daylight = daylight
        shutterOpen = playing && !reduceMotion
        if let shot {
            shotCode = shot.code
            roll = shot.roll
            eye = shot.eye
            target = shot.target
            fieldOfView = shot.fov
            CameraLog.shared.record(circuit, view: "film\(shot.code)", station: car.station,
                                    issue: shot.issue, inside: shot.inside, exempt: shot.exempt, eye: shot.eye)
            return
        }
        let view = Self.manual(road: road, car: car, camera: camera, playing: playing,
                               reduceMotion: reduceMotion, time: time)
        target = view.target
        fieldOfView = view.fov
        roll = view.roll
        if camera == .onboard && car.onCircuit {
            // Unreal bolts this lens to the banked chassis: check it where it renders, never move it
            // off the car.
            let rendered = Self.mountedEye(view.eye, car: car)
            let issue = road.cameraIssue(rendered, hint: car.station)
            CameraLog.shared.record(circuit, view: camera.rawValue, station: car.station,
                                    issue: issue?.issue, inside: issue != nil, exempt: false, eye: rendered)
            eye = view.eye
            return
        }
        // No camera may render from inside the road, terrain or a declared structure.
        let cleared = road.clearCamera(view.eye, hint: car.onCircuit ? car.station : nil)
        CameraLog.shared.record(circuit, view: camera.rawValue, station: car.station,
                                issue: cleared.issue, inside: cleared.inside, exempt: false, eye: cleared.eye)
        eye = cleared.eye
    }

    /// Where Unreal renders a camera-mode-1 (onboard) eye given relative to the host pivot: on the
    /// chassis lifted onto the banked asphalt and rolled with it (StintMode.cpp Mount).
    static func mountedEye(_ eye: SIMD3<Float>, car: MiamiPose) -> SIMD3<Float> {
        let up = SIMD3<Float>(0, 1, 0)
        let level = simd_normalize(simd_cross(car.forward, up))
        let flat = simd_cross(level, car.forward)
        let v = eye - car.position
        let a = simd_dot(v, level), b = simd_dot(v, flat), c = simd_dot(v, car.forward)
        let side = level * cos(car.bank) + flat * sin(car.bank)
        let lifted = flat * cos(car.bank) - level * sin(car.bank)
        return car.drawnPosition + a * side + b * lifted + c * car.forward
    }

    /// UE camera roll in degrees for a Bank.bin angle (positive raises the right edge). Unreal's
    /// FRotator roll is positive clockwise, i.e. right side down, so a left-leaning car is negative.
    static func cameraRoll(bank: Float) -> Float { -bank * 180 / .pi }

    /// How much of the banking car-mounted eyes follow: none for ordinary crossfall and camber
    /// (below 2 degrees), all of it from 4 degrees. The roll always follows in full.
    static func mountWeight(bank: Float) -> Float {
        let t = min(1, max(0, (abs(bank) - 0.035) / 0.035))
        return t * t * (3 - 2 * t)
    }

    /// The lean of car-mounted eyes along the banked surface normal (radians).
    static func mountLean(bank: Float) -> Float { bank * mountWeight(bank: bank) }

    /// The pivot car-mounted eyes hang from: the host position plus the lift Unreal gives the
    /// chassis on banked asphalt (MiamiPose.bankLift), weighted like the lean.
    static func mountPivot(_ car: MiamiPose) -> SIMD3<Float> {
        car.position + SIMD3(0, car.bankLift * mountWeight(bank: car.bank), 0)
    }

    /// The broadcast language of the viewer's cameras: rigid chase and rear-quarter mounts that roll
    /// with the banked road, a T-cam at its real mounting point, long-lens trackside towers and a
    /// helicopter orbit above everything the venue builds.
    private static func manual(road: MiamiRoad, car: MiamiPose, camera: MiamiCamera, playing: Bool,
                               reduceMotion: Bool, time: Double)
        -> (eye: SIMD3<Float>, target: SIMD3<Float>, fov: Float, roll: Float) {
        let up = SIMD3<Float>(0,1,0)
        if !car.onCircuit {
            let p = car.position
            return (p + SIMD3(17,86,36), p, 61, 0)
        }
        // Onboard: the host pivot. Unreal re-mounts the lens on the sprung, banked chassis (camera
        // mode 1, StintMode.cpp Mount), adding the lift and the roll itself. Fixed cameras aim at
        // the car where it is drawn.
        let p: SIMD3<Float>
        switch camera {
        case _ where reduceMotion, .onboard: p = car.position
        case .trackside, .aerial: p = car.drawnPosition
        case .chase, .rearQuarter: p = mountPivot(car)
        }
        let count = road.stations.count
        let cameraAxis = !reduceMotion && (camera == .chase || camera == .rearQuarter) ? car.cameraMotion : nil
        let direction = cameraAxis.map { SIMD3($0.x, $0.y, $0.z) } ?? car.forward
        let forward = simd_dot(direction, car.forward) > 0.85 ? simd_normalize(direction) : car.forward
        let level = simd_normalize(simd_cross(forward, up))
        let flat = simd_cross(level, forward)
        // Car-mounted cameras lean with the banked asphalt and roll with it (Bank.bin). The onboard
        // lens gets both from Unreal's chassis mount instead.
        let bank: Float = reduceMotion || camera == .onboard ? 0 : car.bank
        let lean = mountLean(bank: bank)
        let chassisUp = flat * cos(lean) - level * sin(lean)
        let side = level * cos(lean) + flat * sin(lean)
        let roll = cameraRoll(bank: bank)
        let rush = reduceMotion ? 0 : min(1, car.speed / 90)
        // Use the local rate as a short, bounded trailing angle. Unlike a
        // stateful camera spring this also works on the first frame after a seek.
        let lag: Float = reduceMotion ? 0 : 0.225 * tanh((cameraAxis?.w ?? car.yawRate) * 0.96)
        // Corner anticipation: smoothly peek slightly into the upcoming corner apex (20 m ahead).
        let lookIdx = (car.station + 10) % count
        let anticipation: Float = reduceMotion ? 0 : min(0.95, max(-0.95, road.bend[lookIdx] * 26.0)) * min(1, car.speed / 45)
        // Subtle longitudinal acceleration/braking framing response (deterministic, zero state).
        let dive = reduceMotion ? 0 : car.chassisLoad.x
        let surge: Float = -0.36*dive
        switch camera {
        case .chase:
            let boom = forward * cos(lag) - side * sin(lag)
            return (p - boom * (7.75 + surge) + chassisUp * (2.55 - dive*0.075),
                    p + boom * 5.65 + side * (lag * 2.4 + anticipation) - chassisUp * 0.34,
                    60.5 + 6.5 * rush * rush, roll)
        case .rearQuarter:
            return (p - forward * (4.05 + surge * 0.5) + side * (1.62 + lag * 1.7) + chassisUp * 0.99,
                    p - forward * 1.25 + side * (0.19 + anticipation * 0.25) + chassisUp * 0.40,
                    75 + 5 * rush * rush, roll)
        case .onboard:
            // T-cam: the lens sits ahead of the pod on the airbox, 1.13 m up and 0.27 m ahead of
            // the axle midpoint, at least 0.18 m from the body and cockpit (MiamiFleet/MiamiCockpit),
            // so the near plane never cuts into the pod (ZAN-15). Deterministic suspension,
            // pavement buzz and kerb-impact vibration are keyed to wheel phase.
            let vibActive = !reduceMotion && playing && car.speed > 8
            let aeroBuzz: Float = vibActive ? sin(car.wheelRoll * 3.7) * 0.0038 * rush * rush : 0
            let kerbJolt: Float = (vibActive && car.kerb) ? sin(car.wheelRoll * 9.5) * 0.0135 * min(1, car.speed / 35) : 0
            let vVib = aeroBuzz + kerbJolt
            return (p + car.forward * 0.27 + chassisUp * (1.13 + vVib),
                    p + car.forward * 12.0 - chassisUp * (0.07 - vVib * 3.2),
                    82 + 4 * rush * rush, roll)
        case .trackside:
            let lead = car.forward * min(3.2, car.speed * 0.035)
            let aim = p + lead + up * 0.62
            if let tower = road.broadcastTower(for: car) {
                // Long lens: hold the car at a broadcast size, 8-25 degrees on straights.
                let dist = max(6, simd_distance(tower.eye, p))
                let along = abs(simd_dot(simd_normalize(p - tower.eye), car.forward))
                let half = 3.4 + 2.2 * (1 - along)
                let fov = min(car.straight ? 25 : 36, max(8, 2 * atan(half / dist) * 180 / .pi))
                return (tower.eye, aim, fov, 0)
            }
            // No tower in sight: a low kerb camera ahead, never below the car on a descent.
            var kerb = road.kerbCamera(for: car)
            kerb.y = max(kerb.y, p.y + 0.35)
            let dist = max(2, simd_distance(kerb, p))
            return (kerb, p + up * 0.45, min(60, max(24, 2 * atan(3.0 / dist) * 180 / .pi)), 0)
        case .aerial:
            // Helicopter orbit: above the venue's highest geometry, a slow turn around the car.
            let height = max(90, road.structures.ceiling + 18 - p.y)
            let radius = height * 0.95
            let angle = 0.7 + (reduceMotion ? 0 : Float(time.truncatingRemainder(dividingBy: 3600)) * 0.06)
            let eye = p + SIMD3(cos(angle) * radius, height, sin(angle) * radius)
            let dist = simd_distance(eye, p)
            return (eye, p + car.forward * 4, min(40, max(4.5, 2 * atan(26 / dist) * 180 / .pi)), 0)
        }
    }
}

/// Debug count behind "no camera renders inside geometry": every eye MiamiFrame publishes is
/// checked by MiamiRoad.clearCamera. `corrected` eyes were moved out of the road, terrain or a
/// declared structure; `inside` eyes still break a rule afterwards (expected to stay 0).
/// `exempt` counts hand-placed, mesh-verified film eyes (the Spa edit). STINT_CAMERA_LOG=1 prints
/// every correction and a summary every 600 eyes.
final class CameraLog: @unchecked Sendable {
    struct Counts: Equatable {
        var checked = 0, corrected = 0, inside = 0, exempt = 0
        var issues: [String: Int] = [:]
    }
    static let shared = CameraLog()
    let verbose = ProcessInfo.processInfo.environment["STINT_CAMERA_LOG"] == "1"
    private let lock = NSLock()
    private var counts = Counts()

    var current: Counts {
        lock.lock()
        defer { lock.unlock() }
        return counts
    }

    func reset() {
        lock.lock()
        counts = Counts()
        lock.unlock()
    }

    func record(_ circuit: VenueCircuit, view: String, station: Int, issue: MiamiRoad.CameraIssue?,
                inside: Bool, exempt: Bool, eye: SIMD3<Float>) {
        lock.lock()
        counts.checked += 1
        if exempt { counts.exempt += 1 }
        if let issue {
            counts.corrected += 1
            counts.issues[issue.rawValue, default: 0] += 1
        }
        if inside { counts.inside += 1 }
        let snapshot = counts
        lock.unlock()
        guard verbose else { return }
        if issue != nil || inside {
            print("[camera] \(circuit.rawValue) \(view) station \(station) \(inside ? "INSIDE" : "corrected")"
                  + " \(issue?.rawValue ?? "-") eye \(eye.x) \(eye.y) \(eye.z)")
        }
        if snapshot.checked % 600 == 0 {
            print("[camera] \(circuit.rawValue) checked \(snapshot.checked) corrected \(snapshot.corrected)"
                  + " inside \(snapshot.inside) exempt \(snapshot.exempt) \(snapshot.issues)")
        }
    }
}
