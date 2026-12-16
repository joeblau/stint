import SceneKit
import ImageIO

/// Reads only the uncompressed, tightly packed glTF subset produced by bake-venue.py.
/// This path is available on iPad and on Macs without the packaged Unreal renderer.
enum MiamiVenue {
    private struct Document: Decodable {
        struct View: Decodable { let byteOffset, byteLength: Int }
        struct Accessor: Decodable { let bufferView, componentType, count: Int; let type: String }
        struct Mesh: Decodable {
            struct Primitive: Decodable { let attributes: [String: Int]; let indices, material: Int }
            let name: String
            let primitives: [Primitive]
        }
        struct Image: Decodable { let bufferView: Int }
        struct Texture: Decodable { let source: Int }
        struct TextureRef: Decodable { let index: Int }
        struct Material: Decodable {
            struct PBR: Decodable {
                let baseColorFactor: [CGFloat]
                let baseColorTexture: TextureRef?
                let metallicFactor, roughnessFactor: CGFloat
            }
            let pbrMetallicRoughness: PBR
            let normalTexture: TextureRef?
            let alphaMode: String?
        }
        let bufferViews: [View]
        let accessors: [Accessor]
        let meshes: [Mesh]
        let images: [Image]
        let textures: [Texture]
        let materials: [Material]
    }

    static func load(circuit: VenueCircuit = .miami, bundle: Bundle = .main) throws -> SCNScene {
        guard let props = bundle.url(forResource: circuit.instancesResource, withExtension: "json") else {
            throw CocoaError(.fileNoSuchFile)
        }
        let placements = try JSONDecoder().decode([String: [[Float]]].self, from: Data(contentsOf: props))
        let scene = SCNScene()
        try loadMesh(circuit.venueResource, in: scene, bundle: bundle, placements: placements, rubberResource: circuit.rubberResource)
        try loadMesh("MiamiCockpit", in: scene, bundle: bundle, placements: [:], rubberResource: nil)
        return scene
    }

    private static func loadMesh(_ name: String, in scene: SCNScene, bundle: Bundle,
                                 placements: [String: [[Float]]], rubberResource: String?) throws {
        guard let url = bundle.url(forResource: name, withExtension: "glb") else {
            throw CocoaError(.fileNoSuchFile)
        }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        guard data.count > 28, data.starts(with: "glTF".utf8) else { throw CocoaError(.fileReadCorruptFile) }
        let length = data.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: 12, as: UInt32.self)) }
        guard length+28 <= data.count else { throw CocoaError(.fileReadCorruptFile) }
        let doc = try JSONDecoder().decode(Document.self, from: data.subdata(in: 20..<(20+length)))
        let base = 28 + length
        func bytes(_ index: Int) throws -> Data {
            guard doc.bufferViews.indices.contains(index) else { throw CocoaError(.fileReadCorruptFile) }
            let view = doc.bufferViews[index]
            guard view.byteOffset >= 0, view.byteLength > 0, view.byteOffset <= data.count-base,
                  view.byteLength <= data.count-base-view.byteOffset else { throw CocoaError(.fileReadCorruptFile) }
            let offset = base+view.byteOffset
            return data.subdata(in: offset..<(offset+view.byteLength))
        }
        var cache = [Int: CGImage]()
        func image(_ ref: Document.TextureRef) throws -> CGImage {
            if let image = cache[ref.index] { return image }
            let index = doc.textures[ref.index].source
            let buffer = try bytes(doc.images[index].bufferView)
            guard let src = CGImageSourceCreateWithData(buffer as CFData, nil),
                  let image = CGImageSourceCreateImageAtIndex(src, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            else { throw CocoaError(.fileReadCorruptFile) }
            cache[ref.index] = image
            return image
        }
        func configure(_ prop: SCNMaterialProperty, _ ref: Document.TextureRef) throws {
            prop.contents = try image(ref)
            prop.wrapS = .repeat
            prop.wrapT = .repeat
            prop.mipFilter = .linear
            prop.maxAnisotropy = 4
        }
        let materials = try doc.materials.map { spec -> SCNMaterial in
            let m = SCNMaterial()
            let p = spec.pbrMetallicRoughness
            let c = p.baseColorFactor
            m.lightingModel = .physicallyBased
            if let ref = p.baseColorTexture { try configure(m.diffuse, ref) }
            else { m.diffuse.contents = PlatformColor(red: sqrt(c[0]), green: sqrt(c[1]), blue: sqrt(c[2]), alpha: 1) }
            if let normal = spec.normalTexture {
                try configure(m.normal, normal)
                m.normal.intensity = 0.53
            }
            m.isDoubleSided = true
            m.roughness.contents = p.roughnessFactor
            m.metalness.contents = p.metallicFactor
            if spec.alphaMode == "MASK" {
                m.transparencyMode = .aOne
                m.writesToDepthBuffer = false
            }
            return m
        }
        for mesh in doc.meshes where !mesh.name.hasPrefix("Basis") {
            let group = SCNNode()
            group.name = mesh.name
            group.isHidden = mesh.name == "MiamiCockpit"
            for primitive in mesh.primitives {
                var sources: [SCNGeometrySource] = []
                for (key, semantic, size) in [("POSITION", SCNGeometrySource.Semantic.vertex, 3),
                                              ("TANGENT", .tangent, 4),
                                              ("NORMAL", .normal, 3), ("TEXCOORD_0", .texcoord, 2), ("COLOR_0", .color, 4)] {
                    guard let idx = primitive.attributes[key] else { continue }
                    let a = doc.accessors[idx]
                    let values = try bytes(a.bufferView)
                    guard a.componentType == 5126, values.count == a.count*size*4 else { throw CocoaError(.fileReadCorruptFile) }
                    sources.append(SCNGeometrySource(data: values, semantic: semantic, vectorCount: a.count,
                                      usesFloatComponents: true, componentsPerVector: size, bytesPerComponent: 4,
                                      dataOffset: 0, dataStride: size*4))
                }
                let a = doc.accessors[primitive.indices]
                let indices = try bytes(a.bufferView)
                guard a.componentType == 5125, indices.count == 4*a.count else { throw CocoaError(.fileReadCorruptFile) }
                let faces = SCNGeometryElement(data: indices, primitiveType: .triangles, primitiveCount: a.count/3, bytesPerIndex: 4)
                let geometry = SCNGeometry(sources: sources, elements: [faces])
                geometry.materials = [materials[primitive.material]]
                // A single wrap covers the entire lap. The pit lane shares
                // asphalt textures but has its own UVs and no racing line.
                if (mesh.name == "Track_Asphalt" || mesh.name == "Permanent_Track_Asphalt"), let uv = primitive.attributes["TEXCOORD_0"],
                   let rubberName = rubberResource,
                   let wear = bundle.url(forResource: rubberName, withExtension: "jpg"),
                   let pavement = materials[primitive.material].copy() as? SCNMaterial {
                    let coords = try bytes(doc.accessors[uv].bufferView)
                    let end = coords.withUnsafeBytes {
                        $0.loadUnaligned(fromByteOffset: $0.count - 8, as: SIMD2<Float>.self)
                    }
                    guard end.x > 0, end.y > 0 else { throw CocoaError(.fileReadCorruptFile) }
                    pavement.multiply.contents = wear
                    pavement.multiply.contentsTransform = SCNMatrix4MakeScale(
                        .init(1 / end.x), .init(1 / end.y), 1)
                    pavement.multiply.mipFilter = .linear
                    pavement.multiply.maxAnisotropy = 4
                    pavement.roughness.contents = 0.61
                    geometry.materials = [pavement]
                }
                let node = SCNNode(geometry: geometry)
                node.castsShadow = !mesh.name.contains("Track_") && !mesh.name.contains("Terrain_Ground")
                group.addChildNode(node)
            }
            if let instances = placements[mesh.name] {
                for t in instances where t.count == 5 {
                    let instance = group.clone()
                    instance.simdPosition = SIMD3(t[0],t[1],t[2])
                    instance.simdEulerAngles.y = -t[3]
                    instance.simdScale = SIMD3(repeating: t[4])
                    scene.rootNode.addChildNode(instance)
                }
            } else { scene.rootNode.addChildNode(group) }
        }
    }
}

final class MiamiScene {
    let scene: SCNScene
    let camera = SCNNode()
    private let sun = SCNNode()
    private let fill = SCNNode()
    private let cockpit: SCNNode?
    private let sky = Bundle.main.url(forResource: "MiamiSky", withExtension: "hdr")
    private var daylight: Bool?
    private var lastStartSignal: Bool?
    private let startLamp = SCNMaterial()
    private var rigs: [String: CarGeometry.Rig] = [:]
    private var streaks = [SCNNode]()
    private var visibleStreaks = 0
    private let glow: [SCNGeometry] = ["#FF6914", "#FFAD36", "#FFF5BA"].map { hex in
        let material = SCNMaterial()
        material.lightingModel = .constant
        material.diffuse.contents = PlatformColor(hex: hex)
        material.blendMode = .add
        material.writesToDepthBuffer = false
        let shape = SCNSphere(radius: 0.5)
        shape.segmentCount = 8
        shape.materials = [material]
        return shape
    }

    init(scene: SCNScene, drivers: [Driver]) {
        self.scene = scene
        cockpit = scene.rootNode.childNode(withName: "MiamiCockpit", recursively: false)
        startLamp.diffuse.contents = PlatformColor(hex: "#180B0A")
        startLamp.emission.contents = PlatformColor(hex: "#FF1608")
        startLamp.emission.intensity = 0
        startLamp.isDoubleSided = true
        for name in ["Temporary_Track_StartLights", "Track_StartLights"] {
            let group = scene.rootNode.childNode(withName: name, recursively: false)
            for lamp in group?.childNodes ?? [] { lamp.geometry?.firstMaterial = startLamp }
        }
        let lens = SCNCamera()
        lens.projectionDirection = .horizontal
        lens.zNear = 0.09
        lens.zFar = 3000
        lens.wantsHDR = true
        lens.wantsExposureAdaptation = false
        lens.bloomIterationCount = 2
        lens.bloomBlurRadius = 5
        lens.vignettingPower = 1.75
        lens.vignettingIntensity = 0.24
        lens.saturation = 0.96
        camera.camera = lens
        scene.rootNode.addChildNode(camera)
        let light = SCNLight()
        light.type = .directional
        light.castsShadow = true
        light.shadowMode = .forward
        light.shadowMapSize = CGSize(width: 2048, height: 2048)
        light.shadowSampleCount = 4
        light.shadowRadius = 2
        light.shadowBias = 0.05
        light.orthographicScale = 55
        light.zNear = 1
        light.zFar = 250
        sun.light = light
        scene.rootNode.addChildNode(sun)
        fill.light = SCNLight()
        fill.light?.type = .ambient
        scene.rootNode.addChildNode(fill)
        scene.fogStartDistance = 26
        for _ in 0..<SkidSpark.limit {
            let node = SCNNode()
            node.isHidden = true
            node.renderingOrder = 10
            streaks.append(node)
            scene.rootNode.addChildNode(node)
        }
        for driver in drivers {
            let rig = CarGeometry.make(color: driver.color, driver: driver)
            let paint = rig.root.childNode(withName: "chassis", recursively: false)?.geometry?.firstMaterial
            paint?.clearCoat.contents = 0.48
            paint?.clearCoatRoughness.contents = 0.19
            rig.root.isHidden = true
            rigs[driver.id] = rig
            scene.rootNode.addChildNode(rig.root)
        }
    }

    func display(_ frame: MiamiFrame, startingReds: Bool = false) {
        SCNTransaction.begin()
        SCNTransaction.animationDuration = 0
        defer { SCNTransaction.commit() }
        if lastStartSignal != startingReds {
            lastStartSignal = startingReds
            startLamp.emission.intensity = startingReds ? 4 : 0
        }
        if daylight != frame.daylight {
            daylight = frame.daylight
            let day = frame.daylight
            let haze = PlatformColor(hex: day ? "#D2E4F3" : "#172238")
            scene.fogColor = haze
            scene.fogEndDistance = day ? 880 : 540
            camera.camera?.bloomIntensity = day ? 0.16 : 0.31
            camera.camera?.bloomThreshold = day ? 1.25 : 0.88
            // Every lamp clone shares the same glass material.
            let lamp = scene.rootNode.childNode(withName: "Lamp", recursively: false)
            if let lamp, lamp.childNodes.count >= 2 {
                let glass = lamp.childNodes[1].geometry?.firstMaterial
                glass?.emission.contents = PlatformColor(hex: day ? "#000000" : "#FFB870")
                glass?.emission.intensity = day ? 0 : 2.8
            }
            if let tunnelLights = scene.rootNode.childNode(withName: "Monaco_TunnelLights", recursively: false),
               let mat = tunnelLights.childNodes.first?.geometry?.firstMaterial {
                mat.emission.contents = PlatformColor(hex: "#FFE6B8")
                mat.emission.intensity = day ? 2.4 : 1.8
            }
            scene.background.contents = haze
            if day, let sky { scene.background.contents = sky }
            scene.lightingEnvironment.contents = sky
            scene.lightingEnvironment.intensity = day ? 0.58 : 0.15
            sun.light?.intensity = day ? 1650 : 480
            sun.light?.color = PlatformColor(hex: day ? "#FFEAD0" : "#AFC8FF")
            fill.light?.color = PlatformColor(hex: day ? "#DFEEFF" : "#ACCCF5")
            fill.light?.intensity = day ? 480 : 280
        }
        camera.simdPosition = frame.eye
        camera.simdLook(at: frame.target, up: SIMD3(0,1,0), localFront: SIMD3(0,0,-1))
        camera.camera?.fieldOfView = CGFloat(frame.fieldOfView)
        // SceneKit blurs the entire frame, including the tracked car and cockpit.
        camera.camera?.motionBlurIntensity = 0
        if frame.camera == .onboard, frame.selected.onCircuit, let root = rigs[frame.modelID(frame.selected.id)]?.root, let cockpit {
            if cockpit.parent !== root { root.addChildNode(cockpit) }
            cockpit.isHidden = false
        } else {
            cockpit?.isHidden = true
        }
        sun.simdPosition = frame.selected.position + SIMD3(-45,95,58)
        sun.simdLook(at: frame.selected.position, up: SIMD3(0,1,0), localFront: SIMD3(0,0,-1))
        let particles = frame.sparks
        for (i, particle) in particles.enumerated() {
            let delta = particle.end - particle.start
            let length = simd_length(delta)
            let node = streaks[i]
            let shape = glow[particle.heat < 0.32 ? 0 : particle.heat < 0.70 ? 1 : 2]
            if node.geometry !== shape { node.geometry = shape }
            node.simdPosition = (particle.start + particle.end) * 0.5
            node.simdScale = SIMD3(length, particle.diameter, particle.diameter)
            if length > 0 { node.simdOrientation = simd_quatf(from: SIMD3(1,0,0), to: delta/length) }
            node.isHidden = false
        }
        if particles.count < visibleStreaks {
            for i in particles.count..<visibleStreaks { streaks[i].isHidden = true }
        }
        visibleStreaks = particles.count
        for (id, rig) in rigs where !rig.root.isHidden && !frame.cars.contains(where: { frame.modelID($0.id) == id }) {
            rig.root.isHidden = true
        }
        for car in frame.cars {
            guard let rig = rigs[frame.modelID(car.id)] else { continue }
            let distance = simd_distance(frame.eye, car.position)
            rig.root.isHidden = distance > 500
            if distance > 500 { continue }
            rig.setDisplayScale(distance < 55 ? 25 : 6)
            rig.rollWheels(car.wheelRoll)
            rig.apply(CarArticulation(frontLeft: car.steering, frontRight: car.steering, drsOpen: car.drs), animated: false)
            rig.root.simdPosition = car.position
            rig.root.simdOrientation = simd_quatf(simd_float3x3(columns: (car.right, simd_cross(car.right, car.forward), -car.forward)))
        }
    }
}
