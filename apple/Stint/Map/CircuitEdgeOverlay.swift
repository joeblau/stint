import Foundation
import MapKit

/// Measured 2D road surfaces and edge overlays bundled as `<circuitID>.surface.geojson`.
/// MapKit owns realistic terrain elevation; source geometry stays 2D WGS-84.
enum CircuitSurfacePolicy {
    private struct CacheKey: Hashable {
        let bundleID: ObjectIdentifier
        let circuitID: String
    }

    private static let cacheLock = NSLock()
    private static var enabledCache: [CacheKey: Bool] = [:]

    static func isEnabled(circuitID: String?, bundle: Bundle = .main) -> Bool {
        guard let circuitID, !circuitID.isEmpty else { return false }
        let key = CacheKey(bundleID: ObjectIdentifier(bundle), circuitID: circuitID)
        cacheLock.lock()
        if let cached = enabledCache[key] {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()

        let available = bundle.url(forResource: "\(circuitID).surface", withExtension: "geojson") != nil
        cacheLock.lock()
        enabledCache[key] = available
        cacheLock.unlock()
        return available
    }

    static func elevation(circuitID: String?, bundle: Bundle = .main) -> MKMapConfiguration.ElevationStyle {
        isEnabled(circuitID: circuitID, bundle: bundle) ? .realistic : .flat
    }
}

typealias MiamiSurfacePolicy = CircuitSurfacePolicy

/// Native MapKit overlays accept only two-dimensional coordinates. Asphalt stays neutral;
/// sector colors belong exclusively to the edge lines.
struct CircuitEdgeDocument {
    struct Surface {
        let rings: [[GeoPoint]]
    }
    struct Line {
        let points: [GeoPoint]
        let sector: Int?
        let weak: Bool
        let pixels: CGFloat
        let kind: String
        var reviewID: String? = nil
    }
    let lines: [Line]
    let surfaces: [Surface]

    enum Invalid: Error { case document, feature, coordinate, styling }

    private struct CacheKey: Hashable {
        let bundleID: ObjectIdentifier
        let circuitID: String
    }
    private static let cacheLock = NSLock()
    private static var documentCache: [CacheKey: CircuitEdgeDocument] = [:]
    private static var cachedMainAnchors: [String: CLLocation]?

    init(data: Data) throws {
        guard let doc = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              doc["type"] as? String == "FeatureCollection",
              let features = doc["features"] as? [[String: Any]] else { throw Invalid.document }
        var result: [Line] = []
        var surfaces: [Surface] = []
        result.reserveCapacity(features.count)

        let booleanTypeID = CFBooleanGetTypeID()
        func points(_ raw: Any?) throws -> [GeoPoint] {
            guard let array = raw as? NSArray, array.count >= 2 else { throw Invalid.coordinate }
            var decoded: [GeoPoint] = []
            decoded.reserveCapacity(array.count)
            for item in array {
                guard let pair = item as? NSArray, pair.count == 2,
                      let lonNum = pair[0] as? NSNumber, CFGetTypeID(lonNum) != booleanTypeID,
                      let latNum = pair[1] as? NSNumber, CFGetTypeID(latNum) != booleanTypeID else {
                    throw Invalid.coordinate
                }
                let point = GeoPoint(latitude: latNum.doubleValue, longitude: lonNum.doubleValue)
                guard point.isValid else { throw Invalid.coordinate }
                decoded.append(point)
            }
            return decoded
        }

        for feature in features {
            guard feature["type"] as? String == "Feature",
                  let properties = feature["properties"] as? [String: Any],
                  let kind = properties["kind"] as? String,
                  let geometry = feature["geometry"] as? [String: Any] else { throw Invalid.feature }
            if kind == "road_surface" {
                guard geometry["type"] as? String == "Polygon",
                      let rings = geometry["coordinates"] as? NSArray, rings.count > 0,
                      properties["color"] == nil, properties["sector"] == nil else { throw Invalid.feature }
                var decoded: [[GeoPoint]] = []
                decoded.reserveCapacity(rings.count)
                for ring in rings {
                    let ps = try points(ring)
                    guard ps.count >= 4, ps.first == ps.last else { throw Invalid.coordinate }
                    decoded.append(ps)
                }
                surfaces.append(Surface(rings: decoded))
                continue
            }
            guard ["sector_edge", "road_edge", "kerb"].contains(kind), geometry["type"] as? String == "LineString",
                  properties["strokeUnits"] as? String == "screen-pixels",
                  let pixels = properties["strokePixels"] as? Double, pixels.isFinite, pixels > 0, pixels <= 8,
                  let weak = properties["weak"] as? Bool,
                  let confidence = properties["confidence"] as? Double, confidence.isFinite, (0...1).contains(confidence),
                  ["inner", "outer"].contains(properties["edgeSide"] as? String ?? "") else { throw Invalid.styling }
            var sector: Int?
            if kind == "sector_edge" {
                guard let value = properties["sector"] as? Int, (1...3).contains(value),
                      properties["color"] as? String == ["#00FFFF", "#FF00FF", "#FFFF00"][value - 1],
                      let source = properties["timingSource"] as? String, source.hasPrefix("https://"),
                      properties["timingYear"] as? Int != nil else { throw Invalid.styling }
                sector = value
            } else if properties["sector"] != nil || properties["color"] != nil { throw Invalid.styling }
            if kind == "kerb" && (!weak || confidence > 0.3) { throw Invalid.styling }
            result.append(Line(points: try points(geometry["coordinates"]), sector: sector,
                               weak: weak || confidence < 0.4, pixels: pixels, kind: kind,
                               reviewID: properties["reviewID"] as? String))
        }
        if let metadata = doc["metadata"] as? [String: Any], let review = metadata["kerbReview"] as? [String: Any],
           let strips = review["curbs"] as? [[String: Any]] {
            let expected = strips.compactMap { $0["id"] as? String }
            let kerbs = result.filter { $0.kind == "kerb" }
            guard expected.count == strips.count,
                  kerbs.allSatisfy({ $0.reviewID != nil }),
                  Set(kerbs.compactMap(\.reviewID)) == Set(expected) else { throw Invalid.feature }
        }
        lines = result
        self.surfaces = surfaces
    }

    static func load(circuitID: String, bundle: Bundle = .main) throws -> CircuitEdgeDocument? {
        guard CircuitSurfacePolicy.isEnabled(circuitID: circuitID, bundle: bundle) else { return nil }
        let key = CacheKey(bundleID: ObjectIdentifier(bundle), circuitID: circuitID)
        cacheLock.lock()
        if let cached = documentCache[key] {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()

        guard let url = bundle.url(forResource: "\(circuitID).surface", withExtension: "geojson") else { return nil }
        let document = try CircuitEdgeDocument(data: Data(contentsOf: url, options: .mappedIfSafe))
        cacheLock.lock()
        documentCache[key] = document
        cacheLock.unlock()
        return document
    }

    /// Warms the decoded surface document cache off the caller's thread.
    static func preload(circuitID: String, bundle: Bundle = .main) {
        guard CircuitSurfacePolicy.isEnabled(circuitID: circuitID, bundle: bundle) else { return }
        let key = CacheKey(bundleID: ObjectIdentifier(bundle), circuitID: circuitID)
        cacheLock.lock()
        let alreadyCached = documentCache[key] != nil
        cacheLock.unlock()
        guard !alreadyCached else { return }
        Task.detached(priority: .utility) {
            _ = try? CircuitEdgeDocument.load(circuitID: circuitID, bundle: bundle)
        }
    }

    /// Resolves a circuit ID for surface loading, falling back to geographic proximity
    /// when opening an imported or external replay without an explicit `DemoCircuit`.
    static func resolveCircuitID(preferred: String?, circuit: [GeoPoint], bundle: Bundle = .main) -> String? {
        if let preferred, CircuitSurfacePolicy.isEnabled(circuitID: preferred, bundle: bundle) {
            return preferred
        }
        guard !circuit.isEmpty else { return nil }
        let step = max(1, circuit.count / 64)
        var latSum = 0.0, lonSum = 0.0, samples = 0
        var index = 0
        while index < circuit.count {
            latSum += circuit[index].latitude
            lonSum += circuit[index].longitude
            samples += 1
            index += step
        }
        let target = CLLocation(latitude: latSum / Double(samples), longitude: lonSum / Double(samples))
        var best: (id: String, distance: Double)?
        for (id, anchor) in circuitAnchors(in: bundle) {
            guard CircuitSurfacePolicy.isEnabled(circuitID: id, bundle: bundle) else { continue }
            let distance = target.distance(from: anchor)
            if distance < 5_000, best == nil || distance < best!.distance {
                best = (id, distance)
            }
        }
        return best?.id
    }

    private static func circuitAnchors(in bundle: Bundle) -> [String: CLLocation] {
        if bundle == .main {
            cacheLock.lock()
            let cached = cachedMainAnchors
            cacheLock.unlock()
            if let cached { return cached }
        }
        var anchors: [String: CLLocation] = [:]
        for race in Season2026.races {
            anchors[race.circuitID] = CLLocation(latitude: race.point.latitude, longitude: race.point.longitude)
        }
        for circuit in DemoCircuit.allCases where anchors[circuit.id] == nil {
            if let url = bundle.url(forResource: circuit.rawValue, withExtension: "geojson"),
               let data = try? Data(contentsOf: url, options: .mappedIfSafe),
               let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let features = doc["features"] as? [[String: Any]],
               let geom = features.first?["geometry"] as? [String: Any],
               let coords = geom["coordinates"] as? NSArray,
               let first = coords.firstObject as? NSArray, first.count >= 2,
               let lon = (first[0] as? NSNumber)?.doubleValue,
               let lat = (first[1] as? NSNumber)?.doubleValue {
                anchors[circuit.id] = CLLocation(latitude: lat, longitude: lon)
            }
        }
        if bundle == .main {
            cacheLock.lock()
            cachedMainAnchors = anchors
            cacheLock.unlock()
        }
        return anchors
    }
}

/// Shared ordering for the race map and calendar: neutral asphalt below kerbs, kerbs below edges.
enum CircuitTrackOverlays {
    private struct StyleKey: Hashable {
        let kind: String
        let sector: Int?
        let pixels: CGFloat
    }

    static func make(document: CircuitEdgeDocument?, circuit: [GeoPoint]) -> [MKOverlay] {
        if let document {
            var overlays: [MKOverlay] = document.surfaces.map { CircuitAsphaltOverlay(surface: $0) }
            // Batch identical kerb and edge styles so MapKit manages 3–5 overlay layers
            // instead of 35–47 separate tile caches while preserving exact draw order.
            overlays.append(contentsOf: batchedOverlays(document.lines.filter { $0.kind == "kerb" }))
            overlays.append(contentsOf: batchedOverlays(document.lines.filter { $0.kind != "kerb" }))
            return overlays
        }
        // Keep the existing approximate 12 m visualization until measured geometry is available.
        return TrackSurfaceOverlay(points: circuit).map { [$0] } ?? []
    }

    private static func batchedOverlays(_ lines: [CircuitEdgeDocument.Line]) -> [CircuitEdgeOverlay] {
        guard !lines.isEmpty else { return [] }
        var order: [StyleKey] = []
        var grouped: [StyleKey: [CircuitEdgeDocument.Line]] = [:]
        for line in lines {
            let key = StyleKey(kind: line.kind, sector: line.sector, pixels: line.pixels)
            if grouped[key] == nil { order.append(key) }
            grouped[key, default: []].append(line)
        }
        return order.compactMap { key in
            guard let group = grouped[key], !group.isEmpty else { return nil }
            return CircuitEdgeOverlay(lines: group)
        }
    }
}

// MARK: - Geometry simplification & bounding utilities

private enum OverlayGeometry {
    static func boundingRect(of pointGroups: [[MKMapPoint]], padding: Double = 0) -> (rect: MKMapRect, center: CLLocationCoordinate2D) {
        var minX = Double.infinity, minY = Double.infinity
        var maxX = -Double.infinity, maxY = -Double.infinity
        for group in pointGroups {
            for point in group {
                if point.x < minX { minX = point.x }
                if point.y < minY { minY = point.y }
                if point.x > maxX { maxX = point.x }
                if point.y > maxY { maxY = point.y }
            }
        }
        guard minX.isFinite, minY.isFinite else {
            return (.null, CLLocationCoordinate2D(latitude: 0, longitude: 0))
        }
        let raw = MKMapRect(x: minX, y: minY, width: max(1, maxX - minX), height: max(1, maxY - minY))
        let padded = padding > 0 ? raw.insetBy(dx: -padding, dy: -padding) : raw
        let center = MKMapPoint(x: raw.midX, y: raw.midY).coordinate
        return (padded, center)
    }

    /// Iterative Douglas–Peucker simplification in renderer-local coordinates.
    /// Guarantees maximum perpendicular deviation strictly <= `tolerance`.
    static func simplify(_ points: [CGPoint], tolerance: CGFloat, closed: Bool) -> [CGPoint] {
        let count = points.count
        guard count > (closed ? 5 : 3), tolerance > 0 else { return points }
        let lastIndex = closed ? count - 2 : count - 1
        guard lastIndex >= 2 else { return points }
        let toleranceSq = tolerance * tolerance

        var keep = [Bool](repeating: false, count: lastIndex + 1)
        keep[0] = true
        keep[lastIndex] = true
        var stack: [(Int, Int)] = []
        stack.reserveCapacity(32)

        if closed {
            // Split closed ring at the vertex farthest from start so rings never collapse.
            var farIndex = 1
            var farSq: CGFloat = -1
            let start = points[0]
            for index in 1...lastIndex {
                let dx = points[index].x - start.x
                let dy = points[index].y - start.y
                let distSq = dx * dx + dy * dy
                if distSq > farSq {
                    farSq = distSq
                    farIndex = index
                }
            }
            keep[farIndex] = true
            stack.append((0, farIndex))
            stack.append((farIndex, lastIndex))
        } else {
            stack.append((0, lastIndex))
        }

        while let (a, b) = stack.popLast() {
            guard b - a > 1 else { continue }
            let ax = points[a].x, ay = points[a].y
            let abx = points[b].x - ax, aby = points[b].y - ay
            let lenSq = abx * abx + aby * aby
            var bestIndex = -1
            var bestSq = toleranceSq
            for index in (a + 1)..<b {
                let px = points[index].x - ax
                let py = points[index].y - ay
                let distSq: CGFloat
                if lenSq > 1e-12 {
                    let t = max(0, min(1, (px * abx + py * aby) / lenSq))
                    let ex = px - abx * t
                    let ey = py - aby * t
                    distSq = ex * ex + ey * ey
                } else {
                    distSq = px * px + py * py
                }
                if distSq > bestSq {
                    bestSq = distSq
                    bestIndex = index
                }
            }
            if bestIndex >= 0 {
                keep[bestIndex] = true
                stack.append((a, bestIndex))
                stack.append((bestIndex, b))
            }
        }

        var output: [CGPoint] = []
        output.reserveCapacity(count / 4)
        for index in 0...lastIndex where keep[index] {
            output.append(points[index])
        }
        if closed {
            guard output.count >= 3 else { return points }
            output.append(output[0])
        }
        return output
    }
}

// MARK: - Asphalt polygon overlay & tile-culled LOD renderer

final class CircuitAsphaltOverlay: NSObject, MKOverlay {
    let rings: [[MKMapPoint]]
    let coordinate: CLLocationCoordinate2D
    let boundingMapRect: MKMapRect
    let mapPointsPerMeter: Double

    init(surface: CircuitEdgeDocument.Surface) {
        let converted = surface.rings.map { $0.map { MKMapPoint($0.coordinate) } }
        rings = converted
        let bounds = OverlayGeometry.boundingRect(of: converted)
        coordinate = bounds.center
        boundingMapRect = bounds.rect
        mapPointsPerMeter = MKMapPointsPerMeterAtLatitude(bounds.center.latitude)
        super.init()
    }
}

final class CircuitAsphaltRenderer: MKOverlayRenderer {
    private static let asphaltColor = CGColor(gray: 0.19, alpha: 1)
    private static let gridDimension = 128

    private struct Storage {
        let fullPath: CGPath
        let finePath: CGPath
        let mediumPath: CGPath
        let coarsePath: CGPath
        let contentBounds: CGRect
        let occupancySAT: [Int32]
    }

    private let mapPointsPerMeter: Double
    private var storage: Storage?
    /// MKOverlayRenderer.contentScaleFactor is get-only on macOS, so keep our own.
    var displayScale: CGFloat = 2

    init(asphalt: CircuitAsphaltOverlay) {
        mapPointsPerMeter = asphalt.mapPointsPerMeter
        super.init(overlay: asphalt)

        let localRings = asphalt.rings.map { ring in ring.map { point(for: $0) } }
        let totalVertices = localRings.reduce(0) { $0 + $1.count }

        func makePath(_ rings: [[CGPoint]]) -> CGPath {
            let path = CGMutablePath()
            for ring in rings where ring.count >= 4 {
                for (index, p) in ring.enumerated() {
                    if index == 0 { path.move(to: p) } else { path.addLine(to: p) }
                }
                path.closeSubpath()
            }
            return path
        }

        let builtFull = makePath(localRings)
        let builtBounds = rect(for: asphalt.boundingMapRect)
        if totalVertices > 256 {
            let mpPerM = CGFloat(asphalt.mapPointsPerMeter)
            let fineRings = localRings.map { OverlayGeometry.simplify($0, tolerance: 0.03 * mpPerM, closed: true) }
            let medRings = localRings.map { OverlayGeometry.simplify($0, tolerance: 0.15 * mpPerM, closed: true) }
            let coarseRings = localRings.map { OverlayGeometry.simplify($0, tolerance: 0.75 * mpPerM, closed: true) }
            let builtFine = makePath(fineRings)
            let builtMedium = makePath(medRings)
            let builtCoarse = makePath(coarseRings)
            let builtSAT = Self.buildOccupancySAT(bounds: builtBounds, fillPath: builtCoarse, boundaryRings: medRings)
            storage = Storage(fullPath: builtFull, finePath: builtFine, mediumPath: builtMedium,
                              coarsePath: builtCoarse, contentBounds: builtBounds, occupancySAT: builtSAT)
        } else {
            storage = Storage(fullPath: builtFull, finePath: builtFull, mediumPath: builtFull,
                              coarsePath: builtFull, contentBounds: builtBounds, occupancySAT: [])
        }
    }

    private static func buildOccupancySAT(bounds: CGRect, fillPath: CGPath, boundaryRings: [[CGPoint]]) -> [Int32] {
        guard bounds.width > 0, bounds.height > 0 else { return [] }
        let n = gridDimension
        var pixels = [UInt8](repeating: 0, count: n * n)
        let sx = Double(n) / bounds.width
        let sy = Double(n) / bounds.height

        // Rasterize exact .eoFill into a tiny 128×128 bitmap (flipped so row 0 = bounds.minY).
        pixels.withUnsafeMutableBytes { buf in
            guard let base = buf.baseAddress,
                  let ctx = CGContext(data: base, width: n, height: n, bitsPerComponent: 8,
                                      bytesPerRow: n, space: CGColorSpaceCreateDeviceGray(),
                                      bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return }
            ctx.translateBy(x: 0, y: CGFloat(n))
            ctx.scaleBy(x: sx, y: -sy)
            ctx.translateBy(x: -bounds.minX, y: -bounds.minY)
            ctx.setFillColor(gray: 1, alpha: 1)
            ctx.addPath(fillPath)
            ctx.drawPath(using: .eoFill)
        }

        // Also stamp every boundary segment so thin roads narrower than 1 grid cell are never missed.
        for ring in boundaryRings {
            guard ring.count >= 2 else { continue }
            for i in 1..<ring.count {
                let x0 = (ring[i - 1].x - bounds.minX) * sx
                let y0 = (ring[i - 1].y - bounds.minY) * sy
                let x1 = (ring[i].x - bounds.minX) * sx
                let y1 = (ring[i].y - bounds.minY) * sy
                let steps = max(1, Int(ceil(max(abs(x1 - x0), abs(y1 - y0)))))
                for k in 0...steps {
                    let t = Double(k) / Double(steps)
                    let gx = max(0, min(n - 1, Int(x0 + (x1 - x0) * t)))
                    let gy = max(0, min(n - 1, Int(y0 + (y1 - y0) * t)))
                    pixels[gy * n + gx] = 255
                }
            }
        }

        // 1-cell conservative dilation + 2D summed-area table for O(1) tile queries with zero false negatives.
        let stride = n + 1
        var sat = [Int32](repeating: 0, count: stride * stride)
        for y in 0..<n {
            var rowSum: Int32 = 0
            let y0 = max(0, y - 1), y1 = min(n - 1, y + 1)
            for x in 0..<n {
                var hit: Int32 = 0
                let x0 = max(0, x - 1), x1 = min(n - 1, x + 1)
                outer: for yy in y0...y1 {
                    let base = yy * n
                    for xx in x0...x1 {
                        if pixels[base + xx] != 0 { hit = 1; break outer }
                    }
                }
                rowSum += hit
                sat[(y + 1) * stride + (x + 1)] = sat[y * stride + (x + 1)] + rowSum
            }
        }
        return sat
    }

    private func intersectsAsphalt(_ clipRect: CGRect) -> Bool {
        guard let storage else { return true }
        let clipped = clipRect.intersection(storage.contentBounds)
        guard !clipped.isNull, !clipped.isEmpty else { return false }
        guard !storage.occupancySAT.isEmpty else { return true }
        let n = Self.gridDimension
        let stride = n + 1
        let bounds = storage.contentBounds
        let x0 = max(0, min(n - 1, Int(floor((clipped.minX - bounds.minX) / bounds.width * Double(n)))))
        let x1 = max(0, min(n - 1, Int(floor((clipped.maxX - bounds.minX) / bounds.width * Double(n)))))
        let y0 = max(0, min(n - 1, Int(floor((clipped.minY - bounds.minY) / bounds.height * Double(n)))))
        let y1 = max(0, min(n - 1, Int(floor((clipped.maxY - bounds.minY) / bounds.height * Double(n)))))
        let sat = storage.occupancySAT
        let sum = sat[(y1 + 1) * stride + (x1 + 1)]
            - sat[y0 * stride + (x1 + 1)]
            - sat[(y1 + 1) * stride + x0]
            + sat[y0 * stride + x0]
        return sum > 0
    }

    private func path(for zoomScale: MKZoomScale) -> CGPath? {
        guard let storage else { return nil }
        // Keep simplification error strictly under ~0.43 screen pixels at every zoom level.
        let metersPerPixel = 1.0 / max(Double(zoomScale) * Double(max(displayScale, 1)) * mapPointsPerMeter, 1e-9)
        if metersPerPixel <= 0.08 { return storage.fullPath }
        if metersPerPixel <= 0.35 { return storage.finePath }
        if metersPerPixel <= 1.80 { return storage.mediumPath }
        return storage.coarsePath
    }

    override func canDraw(_ mapRect: MKMapRect, zoomScale: MKZoomScale) -> Bool {
        intersectsAsphalt(rect(for: mapRect))
    }

    override func draw(_ mapRect: MKMapRect, zoomScale: MKZoomScale, in context: CGContext) {
        let clipRect = rect(for: mapRect)
        guard intersectsAsphalt(clipRect), let fillPath = path(for: zoomScale) else { return }
        context.saveGState()
        defer { context.restoreGState() }
        context.clip(to: clipRect)
        context.setFillColor(Self.asphaltColor)
        context.addPath(fillPath)
        // Preserve the circuit's infield and any other holes, regardless of ring winding.
        context.drawPath(using: .eoFill)
    }
}

// MARK: - Edge & kerb overlay (batched by style, chunk-culled with LOD)

final class CircuitEdgeOverlay: NSObject, MKOverlay {
    let lines: [CircuitEdgeDocument.Line]
    let mapPointGroups: [[MKMapPoint]]
    var line: CircuitEdgeDocument.Line { lines[0] }
    let coordinate: CLLocationCoordinate2D
    let boundingMapRect: MKMapRect
    let mapPointsPerMeter: Double

    convenience init(line: CircuitEdgeDocument.Line) {
        self.init(lines: [line])
    }

    init(lines: [CircuitEdgeDocument.Line]) {
        self.lines = lines
        let pointGroups = lines.map { $0.points.map { MKMapPoint($0.coordinate) } }
        mapPointGroups = pointGroups
        let bounds = OverlayGeometry.boundingRect(of: pointGroups, padding: 128)
        coordinate = bounds.center
        boundingMapRect = bounds.rect
        mapPointsPerMeter = MKMapPointsPerMeterAtLatitude(bounds.center.latitude)
        super.init()
    }
}

final class CircuitEdgeRenderer: MKOverlayRenderer {
    private static let sector1Color = CGColor(red: 0, green: 1, blue: 1, alpha: 1)
    private static let sector2Color = CGColor(red: 1, green: 0, blue: 1, alpha: 1)
    private static let sector3Color = CGColor(red: 1, green: 1, blue: 0, alpha: 1)
    private static let roadEdgeColor = CGColor(gray: 0.95, alpha: 1)
    private static let kerbWhite = CGColor(gray: 1, alpha: 1)
    private static let kerbRed = CGColor(red: 0.9, green: 0.13, blue: 0.13, alpha: 1)
    private static let chunkSegmentCount = 48

    private struct Chunk {
        let bounds: CGRect
        let fullPath: CGPath
        let finePath: CGPath
        let mediumPath: CGPath
        let coarsePath: CGPath

        func path(metersPerPixel: Double) -> CGPath {
            if metersPerPixel <= 0.08 { return fullPath }
            if metersPerPixel <= 0.35 { return finePath }
            if metersPerPixel <= 1.80 { return mediumPath }
            return coarsePath
        }
    }

    private let style: CircuitEdgeDocument.Line
    private let strokeColor: CGColor
    private let mapPointsPerMeter: Double
    private var chunks: [Chunk] = []
    /// MKOverlayRenderer.contentScaleFactor is get-only on macOS, so keep our own.
    var displayScale: CGFloat = 2

    static func mapWidth(pixels: CGFloat, zoomScale: MKZoomScale, displayScale: CGFloat) -> CGFloat {
        pixels / (max(zoomScale, 0.000000001) * max(displayScale, 1))
    }

    init(edge: CircuitEdgeOverlay) {
        let primary = edge.line
        style = primary
        mapPointsPerMeter = edge.mapPointsPerMeter
        switch primary.sector {
        case 1: strokeColor = Self.sector1Color
        case 2: strokeColor = Self.sector2Color
        case 3: strokeColor = Self.sector3Color
        default: strokeColor = Self.roadEdgeColor
        }
        super.init(overlay: edge)

        let mpPerM = CGFloat(edge.mapPointsPerMeter)
        let isKerb = primary.kind == "kerb"
        var builtChunks: [Chunk] = []

        func makeLinePath(_ pts: [CGPoint]) -> CGPath {
            let path = CGMutablePath()
            for (index, pt) in pts.enumerated() {
                if index == 0 { path.move(to: pt) } else { path.addLine(to: pt) }
            }
            return path
        }

        for mapPoints in edge.mapPointGroups where mapPoints.count >= 2 {
            let localPoints = mapPoints.map { point(for: $0) }
            // Keep each kerb strip intact as a single chunk so dash phase starts cleanly
            // at the beginning of each kerb; split long solid edges into ~48-segment chunks.
            let step = isKerb ? max(1, localPoints.count - 1) : Self.chunkSegmentCount
            var start = 0
            while start < localPoints.count - 1 {
                let end = min(localPoints.count - 1, start + step)
                let slice = Array(localPoints[start...end])
                var minX = CGFloat.infinity, minY = CGFloat.infinity
                var maxX = -CGFloat.infinity, maxY = -CGFloat.infinity
                for pt in slice {
                    if pt.x < minX { minX = pt.x }
                    if pt.y < minY { minY = pt.y }
                    if pt.x > maxX { maxX = pt.x }
                    if pt.y > maxY { maxY = pt.y }
                }
                let bounds = CGRect(x: minX, y: minY, width: max(0.01, maxX - minX), height: max(0.01, maxY - minY))
                let full = makeLinePath(slice)
                let fine: CGPath
                let medium: CGPath
                let coarse: CGPath
                if slice.count > 8 {
                    fine = makeLinePath(OverlayGeometry.simplify(slice, tolerance: 0.03 * mpPerM, closed: false))
                    medium = makeLinePath(OverlayGeometry.simplify(slice, tolerance: 0.15 * mpPerM, closed: false))
                    coarse = makeLinePath(OverlayGeometry.simplify(slice, tolerance: 0.75 * mpPerM, closed: false))
                } else {
                    fine = full
                    medium = full
                    coarse = full
                }
                builtChunks.append(Chunk(bounds: bounds, fullPath: full, finePath: fine, mediumPath: medium, coarsePath: coarse))
                start = end
            }
        }
        chunks = builtChunks
    }

    private func expandedClipRect(for mapRect: MKMapRect, zoomScale: MKZoomScale) -> (clip: CGRect, expanded: CGRect, width: CGFloat) {
        let clip = rect(for: mapRect)
        let width = Self.mapWidth(pixels: style.pixels, zoomScale: zoomScale, displayScale: displayScale)
        let margin = max(width, 1)
        return (clip, clip.insetBy(dx: -margin, dy: -margin), width)
    }

    override func canDraw(_ mapRect: MKMapRect, zoomScale: MKZoomScale) -> Bool {
        let (_, expanded, _) = expandedClipRect(for: mapRect, zoomScale: zoomScale)
        for chunk in chunks where chunk.bounds.intersects(expanded) {
            return true
        }
        return false
    }

    override func draw(_ mapRect: MKMapRect, zoomScale: MKZoomScale, in context: CGContext) {
        let (clip, expanded, width) = expandedClipRect(for: mapRect, zoomScale: zoomScale)
        let metersPerPixel = 1.0 / max(Double(zoomScale) * Double(max(displayScale, 1)) * mapPointsPerMeter, 1e-9)

        var firstVisible = -1
        for index in chunks.indices where chunks[index].bounds.intersects(expanded) {
            firstVisible = index
            break
        }
        guard firstVisible >= 0 else { return }

        context.saveGState()
        defer { context.restoreGState() }
        context.clip(to: clip)
        context.setLineWidth(width)
        context.setLineJoin(.round)

        if style.kind == "kerb" {
            // A solid white underlay keeps every stripe opaque, including the dash gaps.
            // Stroke visible kerbs independently so dash phase resets cleanly per strip.
            context.setLineCap(.butt)
            let dash = [width * 2, width * 2]
            for index in firstVisible..<chunks.count where chunks[index].bounds.intersects(expanded) {
                let path = chunks[index].path(metersPerPixel: metersPerPixel)
                context.setLineDash(phase: 0, lengths: [])
                context.setStrokeColor(Self.kerbWhite)
                context.addPath(path)
                context.strokePath()
                context.setStrokeColor(Self.kerbRed)
                context.setLineDash(phase: 0, lengths: dash)
                context.addPath(path)
                context.strokePath()
            }
        } else {
            context.setLineCap(.round)
            context.setStrokeColor(strokeColor)
            for index in firstVisible..<chunks.count where chunks[index].bounds.intersects(expanded) {
                context.addPath(chunks[index].path(metersPerPixel: metersPerPixel))
            }
            context.strokePath()
        }
    }
}
