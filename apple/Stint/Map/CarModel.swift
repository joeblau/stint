import SceneKit

/// Derived from Dave Love SketchFab's 2026 AMR26 (CC-BY-4.0, see Car-LICENSE.txt).
/// Scripts/bake-car.py builds both meshes offline. Meters, X right, Y up, -Z forward.
enum CarModel {
    static let frontAxle = SIMD3<Float>(0.807, 0.361, -1.691)
    static let rearAxle = SIMD3<Float>(0.773, 0.359, 1.714)
    static let flapHinge = SIMD3<Float>(0, 0.922, 2.181)

    private struct Parts {
        let body: SCNGeometry
        let flap: SCNGeometry
        let frontWheel: SCNGeometry
        let rearWheel: SCNGeometry

        init?(_ name: String) {
            guard let url = Bundle.main.url(forResource: name, withExtension: "meshbin"),
                  let data = try? Data(contentsOf: url, options: .mappedIfSafe),
                  data.starts(with: "CAR1".utf8) else { return nil }
            var cursor = 4

            // Each part is one indexed batch with interleaved position, normal,
            // atlas UV and precomputed ambient occlusion in the vertex color.
            func readPart() -> SCNGeometry? {
                guard data.count - cursor >= 8 else { return nil }
                func count(at offset: Int) -> Int {
                    data.withUnsafeBytes { Int(UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self))) }
                }
                let vertexCount = count(at: cursor)
                let indexCount = count(at: cursor + 4)
                cursor += 8
                let stride = 48
                let end = cursor + vertexCount * stride
                guard vertexCount > 0, vertexCount <= 65536, indexCount > 0, indexCount % 3 == 0,
                      end + indexCount * 2 <= data.count else { return nil }
                let vertices = data.subdata(in: cursor..<end)
                cursor = end + indexCount * 2
                func source(_ semantic: SCNGeometrySource.Semantic, _ size: Int, _ offset: Int) -> SCNGeometrySource {
                    SCNGeometrySource(data: vertices, semantic: semantic, vectorCount: vertexCount,
                                      usesFloatComponents: true, componentsPerVector: size, bytesPerComponent: 4,
                                      dataOffset: offset, dataStride: stride)
                }
                let faces = SCNGeometryElement(data: data.subdata(in: end..<cursor), primitiveType: .triangles,
                                               primitiveCount: indexCount / 3, bytesPerIndex: 2)
                return SCNGeometry(sources: [source(.vertex, 3, 0), source(.normal, 3, 12),
                                             source(.texcoord, 2, 24), source(.color, 4, 32)], elements: [faces])
            }
            guard let body = readPart(), let flap = readPart(), let front = readPart(),
                  let rear = readPart(), cursor == data.count else { return nil }
            self.body = body
            self.flap = flap
            frontWheel = front
            rearWheel = rear
            front.materials = [tyre]
            rear.materials = [tyre]
        }
    }

    private static let overview = Parts("car-overview")
    private static let detail = Parts("car-detail")
    private static let tyre = material(CarLivery.wheel, metallic: 0.1, roughness: 0.74)
    private static let shadow: SCNPlane = {
        let plane = SCNPlane(width: 2.7, height: 6)
        let shade = SCNMaterial()
        shade.lightingModel = .constant
        shade.diffuse.contents = CarLivery.shadow
        shade.writesToDepthBuffer = false
        shade.transparencyMode = .aOne
        plane.materials = [shade]
        return plane
    }()

    private static func material(_ image: CGImage, metallic: CGFloat, roughness: CGFloat) -> SCNMaterial {
        let material = SCNMaterial()
        material.lightingModel = .physicallyBased
        material.diffuse.contents = image
        material.diffuse.mipFilter = .linear
        material.metalness.contents = metallic
        material.roughness.contents = roughness
        return material
    }

    static func make(color: String, driver: Driver?) -> CarGeometry.Rig? {
        guard let overview, let detail else { return nil }
        let paint = material(CarLivery.paint(color: color, driver: driver), metallic: 0.2, roughness: 0.39)
        // The source panels are open on the inside. The closed, lathed wheels
        // can use back-face culling on both sides of the car.
        paint.isDoubleSided = true
        let root = SCNNode()
        var levels = [CarGeometry.Rig.Level]()
        func part(_ key: KeyPath<Parts, SCNGeometry>, painted: Bool = false) -> SCNNode {
            // Geometry copies share immutable vertex/index sources. Wheels can also
            // share their material and both complete geometries across the grid.
            func geometry(_ parts: Parts) -> SCNGeometry {
                let original = parts[keyPath: key]
                guard painted, let copy = original.copy() as? SCNGeometry else { return original }
                copy.materials = [paint]
                return copy
            }
            let low = geometry(overview)
            let node = SCNNode(geometry: low)
            levels.append(.init(node: node, overview: low, detail: geometry(detail)))
            return node
        }

        let contact = SCNNode(geometry: shadow)
        contact.name = "contact-shadow"
        contact.simdEulerAngles.x = -.pi / 2
        contact.simdPosition = SIMD3(0, 0.005, -0.24)
        root.addChildNode(contact)
        let body = part(\.body, painted: true)
        body.name = "chassis"
        root.addChildNode(body)

        let hinge = SCNNode()
        hinge.name = "drs-flap-hinge"
        hinge.simdPosition = flapHinge
        hinge.simdEulerAngles.x = CarGeometry.Rig.closedFlapAngle
        // The mesh was baked closed relative to the trailing-edge hinge.
        let flap = part(\.flap, painted: true)
        flap.simdEulerAngles.x = -CarGeometry.Rig.closedFlapAngle
        hinge.addChildNode(flap)
        root.addChildNode(hinge)

        func wheel(_ axle: SIMD3<Float>, side: Float, front: Bool) -> SCNNode {
            let pivot = SCNNode()
            pivot.name = "\(front ? "front" : "rear")-\(side < 0 ? "left" : "right")-wheel"
            pivot.simdPosition = SIMD3(side * axle.x, axle.y, axle.z)
            let wheel = part(front ? \.frontWheel : \.rearWheel)
            if side < 0 { wheel.simdEulerAngles.y = .pi }
            pivot.addChildNode(wheel)
            root.addChildNode(pivot)
            return pivot
        }
        let left = wheel(frontAxle, side: -1, front: true)
        let right = wheel(frontAxle, side: 1, front: true)
        _ = wheel(rearAxle, side: -1, front: false)
        _ = wheel(rearAxle, side: 1, front: false)
        return CarGeometry.Rig(root: root, frontLeft: left, frontRight: right, rearFlap: hinge, levels: levels)
    }
}
