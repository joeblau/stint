import XCTest
import SceneKit
@testable import Stint

final class CarSceneRendererTests: XCTestCase {
    func testAllWheelsRollForwardWithoutChangingSteeringOrHubLocations() throws {
        let rig = try XCTUnwrap(CarModel.make(color: "#E10600", driver: nil))
        rig.apply(.init(frontLeft: 0.12, frontRight: 0.10, drsOpen: false), animated: false)
        let pivots = rig.root.childNodes.filter { $0.name?.hasSuffix("-wheel") == true }
        XCTAssertEqual(pivots.count, 4)
        let locations = pivots.map(\.simdPosition)
        let yaw = pivots.map { $0.simdEulerAngles.y }
        let wheels = try pivots.map { try XCTUnwrap($0.childNodes.first) }
        let up = SIMD3<Float>(0,1,0)
        rig.rollWheels(.pi/2)
        for wheel in wheels { XCTAssertEqual(wheel.simdOrientation.act(up).y, 1, accuracy: 0.0001) }
        rig.setDisplayScale(24)
        rig.rollWheels(.pi/2)
        for wheel in wheels { XCTAssertEqual(wheel.simdOrientation.act(up).z, -1, accuracy: 0.0001) }
        XCTAssertEqual(pivots.map(\.simdPosition), locations)
        XCTAssertEqual(pivots.map { $0.simdEulerAngles.y }, yaw)
    }

    func testNewestFrameWinsAndHiddenCarsDoNotRetainStaleVisibility() {
        let consumer = CarSceneRenderer()
        let renderer = SCNRenderer(device: nil, options: nil)
        let camera = SCNNode()
        camera.camera = SCNCamera()
        let rig = CarGeometry.make(color: "#E10600")
        let ring = CarGeometry.selectionRing()
        let label = SCNNode()
        let revision = UUID()
        var pose = CarSceneRenderer.Pose(id: "TST", rig: rig, ring: ring, label: label)
        pose.transform = matrix_identity_float4x4
        pose.showLabel = true
        pose.selected = true
        consumer.submit(.init(revision: revision, camera: camera, size: CGSize(width: 800, height: 600), controlsVisible: true, poses: [pose]))
        pose.transform?.columns.3.x = 42
        pose.articulation = .init(frontLeft: 0.1, frontRight: 0.12, drsOpen: true)
        consumer.submit(.init(revision: revision, camera: camera, size: CGSize(width: 800, height: 600), controlsVisible: true, poses: [pose]))
        consumer.renderer(renderer, updateAtTime: 1)
        XCTAssertEqual(rig.root.simdPosition.x, 42)
        XCTAssertFalse(label.isHidden)
        XCTAssertFalse(ring.isHidden)
        XCTAssertEqual(rig.frontLeft.simdEulerAngles.y, 0.18, accuracy: 0.0001)
        XCTAssertEqual(rig.rearFlap.simdEulerAngles.x, 0)
        XCTAssertEqual(camera.camera?.orthographicScale, 300)
        consumer.renderer(renderer, updateAtTime: 2)
        XCTAssertEqual(rig.root.simdPosition.x, 42, "An idle render callback must not replay an older snapshot.")
        pose.transform = nil
        consumer.submit(.init(revision: UUID(), camera: camera, size: CGSize(width: 800, height: 600), controlsVisible: false, poses: [pose]))
        consumer.renderer(renderer, updateAtTime: 3)
        XCTAssertTrue(rig.root.isHidden)
        XCTAssertTrue(label.isHidden)
        XCTAssertEqual(label.opacity, 0)
        XCTAssertEqual(ring.opacity, 0)
    }

    func testProjectedScaleChangesDetailWithoutResettingArticulation() throws {
        let consumer = CarSceneRenderer()
        let renderer = SCNRenderer(device: nil, options: nil)
        let driver = Grid2026.drivers[0]
        let rig = try XCTUnwrap(CarModel.make(color: driver.color, driver: driver))
        let body = try XCTUnwrap(rig.root.childNode(withName: "chassis", recursively: false))
        let overview = try XCTUnwrap(body.geometry)
        let revision = UUID()
        let camera = SCNNode()
        var pose = CarSceneRenderer.Pose(id: driver.id, rig: rig, ring: SCNNode(), label: SCNNode())
        rig.apply(.init(frontLeft: 0.1, frontRight: 0.11, drsOpen: true), animated: false)
        func render(at scale: Float) {
            var transform = matrix_identity_float4x4
            transform.columns.1 = SIMD4(0, 0, scale, 0)
            pose.transform = transform
            consumer.submit(.init(revision: revision, camera: camera, size: CGSize(width: 800, height: 600),
                                  controlsVisible: true, poses: [pose]))
            consumer.renderer(renderer, updateAtTime: 1)
        }

        render(at: 16)
        XCTAssertTrue(body.geometry === overview)
        render(at: 18)
        let detail = try XCTUnwrap(body.geometry)
        XCTAssertFalse(detail === overview)
        XCTAssertTrue(detail.firstMaterial === overview.firstMaterial)
        render(at: 15)
        XCTAssertTrue(body.geometry === detail)
        render(at: 12)
        XCTAssertTrue(body.geometry === overview)
        XCTAssertEqual(rig.frontLeft.simdEulerAngles.y, 0.18, accuracy: 0.0001)
        XCTAssertEqual(rig.rearFlap.simdEulerAngles.x, 0)
    }

    func testCarGeometryBudgetsAndSharing() throws {
        let rigs = try Grid2026.drivers.prefix(2).map { driver in
            try XCTUnwrap(CarModel.make(color: driver.color, driver: driver))
        }
        for (scale, budget) in [(Float(6), 5_000), (Float(40), 25_000)] {
            for rig in rigs {
                rig.setDisplayScale(scale)
                var triangles = 0
                var batches = 0
                rig.root.enumerateChildNodes { node, _ in
                    for element in node.geometry?.elements ?? [] {
                        batches += 1
                        triangles += element.primitiveCount
                    }
                }
                XCTAssertEqual(batches, 7) // Body, flap, four wheels and the contact shadow.
                XCTAssertLessThanOrEqual(triangles, budget)
                XCTAssertGreaterThan(triangles, scale > 17 ? 5_000 : 0)
            }
            let wheel = try XCTUnwrap(rigs[0].frontLeft.childNodes.first?.geometry)
            XCTAssertTrue(wheel === rigs[1].frontLeft.childNodes.first?.geometry)
            let bodies = try rigs.map { rig in
                try XCTUnwrap(rig.root.childNode(withName: "chassis", recursively: false)?.geometry)
            }
            XCTAssertTrue(bodies[0].sources(for: .vertex).first === bodies[1].sources(for: .vertex).first)
            XCTAssertFalse(bodies[0].firstMaterial === bodies[1].firstMaterial)
        }
    }
}
