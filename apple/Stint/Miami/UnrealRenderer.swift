#if os(macOS)
import AppKit
import IOSurface
import Metal
import QuartzCore
import Darwin

/// Local, versioned exchange with the bundled Unreal game. Each side owns one
/// file. Locks never wait on the game thread or the display callback. New frames
/// replace older ones so a slow GPU cannot build up playback latency.
final class MiamiBuffer {
    let file: FileHandle
    let address: UnsafeMutableRawPointer
    let size: Int

    init(at url: URL, bytes: Int) throws {
        size = bytes
        let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        guard ftruncate(fd, off_t(bytes)) == 0,
              let ptr = mmap(nil, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), ptr != MAP_FAILED
        else { throw CocoaError(.fileWriteUnknown) }
        address = ptr
    }

    @discardableResult
    func access(_ body: (UnsafeMutablePointer<UInt32>) -> Void) -> Bool {
        guard flock(file.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else { return false }
        defer { flock(file.fileDescriptor, LOCK_UN) }
        body(address.assumingMemoryBound(to: UInt32.self))
        return true
    }

    deinit { munmap(address, size) }
}

extension MiamiFrame {
    // Wire format also used by StintMode.cpp. All coordinates are east, up, south metres.
    @discardableResult
    func publish(
        to buffer: MiamiBuffer,
        sequence: UInt32,
        refresh: Int = 60,
        surfaceIDs: (UInt32, UInt32, UInt32) = (0, 0, 0),
        wetness: Float = 0,
        atmosphere: ReplayAtmosphere = .init(),
        reduceMotion: Bool = false,
        startingReds: Bool = false
    ) -> Bool {
        let shutterBase = 229 + SkidSpark.limit * 8
        guard buffer.size >= 4096 else { return false }
        let particles = sparks
        let exposure = shutter
        return buffer.access { words in
            let count = min(24, cars.count)
            words[0] = 0x53544E32
            words[1] = sequence
            words[2] = UInt32(count)
            words[3] = daylight ? 1 : 0
            func vector(_ value: SIMD3<Float>, at index: Int) {
                words[index] = value.x.bitPattern
                words[index + 1] = value.y.bitPattern
                words[index + 2] = value.z.bitPattern
            }
            vector(eye, at: 4)
            vector(target, at: 7)
            words[10] = fieldOfView.bitPattern
            func driverCode(_ id: String) -> UInt32 {
                modelID(id).utf8.prefix(3).reduce(0) { ($0 << 8) | UInt32($1) }
            }
            // Preserve temporal history during a trackside zoom, reset it on a cut.
            let angle = shotCode ?? UInt32(MiamiCamera.allCases.firstIndex(of: camera) ?? 0)
            words[11] = (angle << 24) | driverCode(selected.id)
            // Extended 4 KiB tail, two packed signed axes per car. Keep the older
            // shutter and IOSurface offsets stable for previous renderers.
            for word in 1010...1021 { words[word] = 0 }
            func signedByte(_ value: Float) -> UInt32 {
                UInt32(UInt8(bitPattern: Int8((min(1,max(-1,value))*127).rounded())))
            }
            for i in 0..<count {
                let car = cars[i]
                let base = 12 + i * 9
                words[base] = driverCode(car.id)
                vector(car.position, at: base + 1)
                words[base + 4] = car.yaw.bitPattern
                words[base + 5] = asin(car.forward.y).bitPattern
                words[base + 6] = car.wheelRoll.bitPattern
                // Yaw is positive to the right in Unreal, left in SceneKit.
                words[base + 7] = Float(-car.steering).bitPattern
                words[base + 8] = car.speed.bitPattern
                let forces = reduceMotion ? SIMD2<Float>.zero : car.chassisLoad
                let pair = signedByte(forces.x) | (signedByte(forces.y) << 8)
                words[1010+i/2] |= pair << (16*(i%2))
            }
            words[228] = UInt32(particles.count)
            for (i, spark) in particles.enumerated() {
                let base = 229 + i * 8
                vector(spark.start, at: base)
                vector(spark.end, at: base + 3)
                words[base + 6] = spark.diameter.bitPattern
                words[base + 7] = spark.heat.bitPattern
            }
            for i in 0..<4 { words[shutterBase + i] = exposure[i].bitPattern }
            // Extended tail inside the 4 KiB packet (backwards-compatible: zeros on legacy builds).
            words[shutterBase + 4] = UInt32(refresh > 0 ? min(120, max(30, refresh)) : 60)
            words[shutterBase + 5] = surfaceIDs.0
            words[shutterBase + 6] = surfaceIDs.1
            words[shutterBase + 7] = surfaceIDs.2
            words[shutterBase + 8] = min(1, max(0, wetness)).bitPattern
            words[1006] = atmosphere.seconds.bitPattern
            words[1007] = atmosphere.cloud.bitPattern
            words[1008] = atmosphere.wind.x.bitPattern
            words[1009] = atmosphere.wind.y.bitPattern
            // FState.Presentation. Always write both flags so seeking past
            // the start or changing sessions clears a prior hold.
            words[1022] = (atmosphere.explicitDay ? 1 : 0) | (startingReds ? 2 : 0)
            // Camera roll in degrees (FState.FilmRoll): film rolls plus the Bank.bin roll of the
            // chase, rear-quarter and onboard cameras, -degrees(bank) in Unreal's clockwise sense.
            words[1023] = roll.bitPattern
        }
    }
}

@MainActor
final class UnrealRenderer {
    private static let opaqueKernelSource = """
    #include <metal_stdlib>
    using namespace metal;
    kernel void stintPresentOpaque(
        texture2d<half, access::read> src [[texture(0)]],
        texture2d<half, access::write> dst [[texture(1)]],
        uint2 gid [[thread_position_in_grid]])
    {
        if (gid.x >= dst.get_width() || gid.y >= dst.get_height()) return;
        half4 px = src.read(gid);
        dst.write(half4(px.rgb, half(1.0)), gid);
    }
    """

    // Match Film/print.metal. Keep each pixel on the ray used for the depth-aware shutter.
    private static let cinemaKernelSource = """
    kernel void stintCinemaPrint(
        texture2d<float, access::sample> image [[texture(0)]],
        texture2d<half, access::write> dst [[texture(1)]],
        uint2 p [[thread_position_in_grid]])
    {
        constexpr sampler tap(coord::normalized, address::clamp_to_edge, filter::linear);
        const float3 luma(0.2126, 0.7152, 0.0722);
        float2 size = float2(image.get_width(), image.get_height());
        float2 center = (float2(p)+.5f)/size;
        float2 q = 2.f*center - 1.f;
        float rr = dot(q,q)*.5f;
        float3 color = image.read(p).rgb;
        float3 light = 0;
        for (int j=0; j<4; ++j) {
            float2 off = float2((j&1) ? 1.f : -1.f, (j&2) ? 1.f : -1.f)/size;
            float3 t = image.sample(tap, center+off*6.f).rgb;
            light += t*smoothstep(.64f,.99f,dot(t,luma));
        }
        color += light*float3(.027f,.017f,.009f)*(1.f-color);
        color*=1.f-.128f*rr*rr;
        float y=dot(color,luma);
        float toe=1.f-smoothstep(.035f,.47f,y);
        float shoulder=smoothstep(.59f,1.f,y);
        float3 tint=float3(-.014f,.005f,.011f)*toe + float3(.012f,.004f,-.009f)*shoulder;
        float3 c=mix(float3(y),color,1.065f-.16f*shoulder-.13f*toe);
        c=(c-.40f)*1.082f+.392f;
        c+=float3(.054f,.052f,.052f)*exp(-7.f*max(0.f,y))+tint;
        c-=float3(.052f,.051f,.05f)*shoulder;
        dst.write(half4(half3(saturate(c)), 1.h), p);
    }
    """

    private let directory: URL
    private let state: MiamiBuffer
    private let video: MiamiBuffer
    private let width: Int
    private let height: Int
    private let frameBytes: Int
    private let process = Process()
    private let queue: MTLCommandQueue
    private let staging: MTLBuffer
    // Zero-copy triple-buffered IOSurface Metal textures + 0.04 ms opaque compute pipeline
    private let surfaces: [IOSurfaceRef]
    private let surfaceTextures: [MTLTexture]
    private let surfaceIDs: (UInt32, UInt32, UInt32)
    private let opaquePipeline: MTLComputePipelineState?
    private var presentationLog: FileHandle?
    private var replaySeconds: Float = 0
    private var sequence: UInt32 = 0
    private var displayed: UInt32 = 0
    private let ready = DispatchSemaphore(value: 1)
    private var lastFrame = CACurrentMediaTime()
    // Live delivered frame telemetry (measured on actual presented frames, not interpolation ticks)
    private(set) var deliveredFPS: Double = 0
    private(set) var usingZeroCopyIOSurface: Bool = false
    private var lastDeliveredTime: CFTimeInterval = 0
    private var emaFrameDuration: Double = 1.0 / 60.0

    let layer = CAMetalLayer()
    var hasFrame: Bool { displayed != 0 }
    var failed: Bool { !process.isRunning || CACurrentMediaTime() - lastFrame > (hasFrame ? 8 : 100) }

    static var executable: URL? {
        let url = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/StintUE5.app")
        return Bundle(url: url)?.executableURL
    }

    /// Look and launch flag for a map: the single source of truth for -StintCinema / -StintSpa.
    ///
    ///   look    flag            road the replay places cars on (MiamiRoad)       when
    ///   spa     -StintSpa       Helpers/StintUE5.app/.../Content/SpaSurvey       spafrancorchamps, survey bundled
    ///   cinema  -StintCinema    Helpers/StintUE5.app/.../Content/FilmRoads       every other venue, film road bundled
    ///   plain   (none)          the app bundle's unreal/Assets road              film road missing (or unknown map)
    ///
    /// A film road counts as bundled when its manifest, Road.bin and Pit.bin are all present
    /// (VenueCircuit.filmSurvey); the optional Bank.bin is read from the same folder. The table
    /// itself is UnrealLook (MiamiReplay.swift). unreal/StintUE5/Scripts/benchmark_renderer.py
    /// mirrors it for trackshot.py and benchmark_renderer.py: default_look() = UnrealLook.preferred,
    /// survey_dir() = filmSurvey, look_args() = launchArguments, and resolve_look() falls back to
    /// plain without a film road exactly like resolve(for:bundle:). Keep the two in step.
    static func look(forMap mapPath: String, bundle: Bundle = .main) -> UnrealLook {
        guard let venue = VenueCircuit.allCases.first(where: { $0.unrealMapPath == mapPath }) else { return .plain }
        return UnrealLook.resolve(for: venue, bundle: bundle)
    }

    init(executable: URL, mapPath: String = VenueCircuit.miami.unrealMapPath) throws {
        let look = Self.look(forMap: mapPath)
        let cinema = look != .plain
        let photoreal = UserDefaults.standard.bool(forKey: "photorealReplay")
        let width = photoreal ? 2560 : 1600
        let height = photoreal ? 1440 : 900
        let frameBytes = width * height * 4
        self.width = width
        self.height = height
        self.frameBytes = frameBytes
        guard let gpu = MTLCreateSystemDefaultDevice(), let queue = gpu.makeCommandQueue(),
              let staging = gpu.makeBuffer(length: frameBytes, options: .storageModeShared) else {
            throw CocoaError(.featureUnsupported)
        }
        self.queue = queue
        self.staging = staging

        // Create 3-slot global BGRA8 IOSurface ring for zero-copy Metal sharing with StintUE5
        var ringSurfaces: [IOSurfaceRef] = []
        var ringTextures: [MTLTexture] = []
        var ringIDs: [UInt32] = []
        let surfProps: [CFString: Any] = [
            kIOSurfaceWidth: width,
            kIOSurfaceHeight: height,
            kIOSurfaceBytesPerElement: 4,
            kIOSurfacePixelFormat: 0x42475241, // 'BGRA'
            "IOSurfaceIsGlobal" as CFString: true
        ]
        let texDesc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: width,
            height: height,
            mipmapped: false
        )
        texDesc.usage = [.shaderRead]
        for _ in 0..<3 {
            if let surf = IOSurfaceCreate(surfProps as CFDictionary),
               let tex = gpu.makeTexture(descriptor: texDesc, iosurface: surf, plane: 0) {
                ringSurfaces.append(surf)
                ringTextures.append(tex)
                ringIDs.append(IOSurfaceGetID(surf))
            }
        }
        if ringSurfaces.count == 3,
           let lib = try? gpu.makeLibrary(source: Self.opaqueKernelSource + (cinema ? "\n" + Self.cinemaKernelSource : ""), options: nil),
           let fn = lib.makeFunction(name: cinema ? "stintCinemaPrint" : "stintPresentOpaque"),
           let pipe = try? gpu.makeComputePipelineState(function: fn) {
            self.surfaces = ringSurfaces
            self.surfaceTextures = ringTextures
            self.surfaceIDs = (ringIDs[0], ringIDs[1], ringIDs[2])
            self.opaquePipeline = pipe
        } else {
            self.surfaces = []
            self.surfaceTextures = []
            self.surfaceIDs = (0, 0, 0)
            self.opaquePipeline = nil
        }

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        directory = folder
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        do {
            if ProcessInfo.processInfo.environment["STINT_RENDER_STATS"] == "1" {
                let file = folder.appendingPathComponent("cadence.csv")
                if FileManager.default.createFile(atPath: file.path, contents: nil) {
                    presentationLog = try? FileHandle(forWritingTo: file)
                }
            }
            let controls = folder.appendingPathComponent("state")
            let pixels = folder.appendingPathComponent("video")
            state = try MiamiBuffer(at: controls, bytes: 4096)
            video = try MiamiBuffer(at: pixels, bytes: 16 + frameBytes)
            process.executableURL = executable
            process.standardInput = try FileHandle(forUpdating: controls)
            process.standardOutput = try FileHandle(forUpdating: pixels)
            process.arguments = ["-RenderOffscreen", "-Windowed", "-ForceRes", "-NoSplash", "-NoSound", "-NoTextureStreaming",
                                 "-Unattended", "-ResX=\(width)", "-ResY=\(height)",
                                 "-StintBridge", "-StintMap=\(mapPath)", photoreal ? "-StintPhotoreal" : "-noraytracing"] + look.launchArguments
            var env = ProcessInfo.processInfo.environment
            env["STINT_UE5_MAP"] = mapPath
            process.environment = env
            try process.run()
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        layer.device = gpu
        layer.isOpaque = true
        layer.pixelFormat = .bgra8Unorm
        layer.framebufferOnly = false
        layer.drawableSize = CGSize(width: width, height: height)
        layer.allowsNextDrawableTimeout = true
        layer.isHidden = true
    }

    func resume() {
        lastFrame = CACurrentMediaTime()
    }

    func submit(_ frame: MiamiFrame, refresh: Int, atmosphere: ReplayAtmosphere, reduceMotion: Bool,
                startingReds: Bool = false) -> Bool {
        replaySeconds = atmosphere.seconds
        sequence &+= 1
        return frame.publish(to: state, sequence: sequence, refresh: refresh, surfaceIDs: surfaceIDs, wetness: atmosphere.rain,
                             atmosphere: atmosphere, reduceMotion: reduceMotion, startingReds: startingReds)
    }

    func present() {
        guard ready.wait(timeout: .now()) == .success else { return }
        var number: UInt32 = 0
        var zeroCopySlot: Int? = nil

        video.access { words in
            let magic = words[0]
            if magic == 0x53545632, words[1] != displayed {
                let slot = Int(words[2])
                if slot >= 0, slot < surfaceTextures.count {
                    number = words[1]
                    zeroCopySlot = slot
                }
            } else if magic == 0x53545631, words[1] != displayed,
                      words[2] == width, words[3] == height {
                number = words[1]
                // Legacy mmap fallback: vectorized 64-bit alpha-fill (2 pixels/op)
                let source = UnsafeRawPointer(words.advanced(by: 4)).assumingMemoryBound(to: UInt64.self)
                let output = staging.contents().assumingMemoryBound(to: UInt64.self)
                let pairs = (width * height) / 2
                for index in 0..<pairs {
                    output[index] = source[index] | 0xff000000_ff000000
                }
            }
        }

        guard number != 0, let command = queue.makeCommandBuffer(),
              let target = layer.nextDrawable() else {
            ready.signal()
            return
        }

        if let slot = zeroCopySlot, let pipe = opaquePipeline,
           let enc = command.makeComputeCommandEncoder() {
            // Zero-copy GPU-only path: reads directly from shared IOSurface -> CAMetalLayer drawable!
            enc.setComputePipelineState(pipe)
            enc.setTexture(surfaceTextures[slot], index: 0)
            enc.setTexture(target.texture, index: 1)
            let w = pipe.threadExecutionWidth
            let h = max(1, pipe.maxTotalThreadsPerThreadgroup / w)
            enc.dispatchThreads(
                MTLSize(width: width, height: height, depth: 1),
                threadsPerThreadgroup: MTLSize(width: w, height: h, depth: 1)
            )
            enc.endEncoding()
            usingZeroCopyIOSurface = true
        } else if let blit = command.makeBlitCommandEncoder() {
            blit.copy(from: staging, sourceOffset: 0, sourceBytesPerRow: width * 4, sourceBytesPerImage: frameBytes,
                      sourceSize: MTLSize(width: width, height: height, depth: 1),
                      to: target.texture, destinationSlice: 0, destinationLevel: 0, destinationOrigin: MTLOrigin())
            blit.endEncoding()
            usingZeroCopyIOSurface = false
        } else {
            ready.signal()
            return
        }

        if let log = presentationLog {
            // The display timestamp (when available) separates
            // real cadence from submissions and the helper's independent clock.
            let row = "\(replaySeconds),\(sequence),\(number),"
            target.addPresentedHandler { drawable in
                try? log.write(contentsOf: Data("\(row)\(drawable.presentedTime)\n".utf8))
            }
        }
        command.present(target)
        command.addCompletedHandler { [ready] _ in ready.signal() }
        command.commit()

        let now = CACurrentMediaTime()
        if lastDeliveredTime > 0 {
            let dt = now - lastDeliveredTime
            if dt > 0.001 && dt < 1.0 {
                emaFrameDuration = emaFrameDuration * 0.9 + dt * 0.1
                deliveredFPS = 1.0 / emaFrameDuration
            }
        }
        lastDeliveredTime = now
        if !hasFrame { layer.isHidden = false }
        displayed = number
        lastFrame = now
    }

    func close() {
        layer.removeFromSuperlayer()
        if process.isRunning { process.terminate() }
        try? FileManager.default.removeItem(at: directory)
    }
}
#endif
