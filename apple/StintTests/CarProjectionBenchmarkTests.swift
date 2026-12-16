import XCTest
import MapKit
@testable import Stint

/// Run in Release with ENABLE_TESTABILITY=YES. MapKit loading and GPU work are
/// asynchronous, so this measures synchronous display-link work on the main actor.
final class CarProjectionBenchmarkTests: XCTestCase {
    @MainActor func testMovingMapWithFullField() async throws {
        let session = RaceSession()
        let surface = RaceMapSurface(session: session)
        defer { surface.setActive(false) }
        surface.frame = CGRect(x: 0, y: 0, width: 1280, height: 820)
        surface.layout()
        surface.reduceMotion = true
        surface.displayFrame(at: 100)
        let original = surface.map.camera.copy() as! MKMapCamera
        let center = try XCTUnwrap(session.selectedPosition).point
        var clock = 100.0
        for mode in ["overview", "panZoomRotate", "follow"] {
            var milliseconds = [Double]()
            let startTime = session.renderTime
            session.followsDriver = mode == "follow"
            var projected = 0
            for i in 0..<300 {
                let t = Double(i) / 60
                let start = CACurrentMediaTime()
                if mode == "panZoomRotate" {
                    let camera = original.copy() as! MKMapCamera
                    camera.centerCoordinate = center.offset(meters: 200, bearing: t * 40).coordinate
                    camera.centerCoordinateDistance = 1500 + 1300 * cos(t * 2)
                    camera.heading = t * 40
                    camera.pitch = 35 + 20 * sin(t)
                    surface.map.setCamera(camera, animated: false)
                    surface.mapViewDidChangeVisibleRegion(surface.map)
                }
                clock += 1.0 / 60
                surface.displayFrame(at: clock)
                let elapsed = CACurrentMediaTime() - start
                if i >= 60 { milliseconds.append(elapsed * 1000) }
                projected += surface.projectedPositions.count
                if i.isMultiple(of: 15) { await Task.yield() }
            }
            milliseconds.sort()
            print("CAR_BENCH", mode, "median", milliseconds[milliseconds.count / 2],
                  "p95", milliseconds[milliseconds.count * 95 / 100], "projected", projected / 300)
            XCTAssertEqual(session.renderTime - startTime, 5, accuracy: 0.0001)
            XCTAssertGreaterThan(projected, 0)
        }
    }
}
