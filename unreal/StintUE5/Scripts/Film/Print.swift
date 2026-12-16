import Foundation
import Metal

// Usage: print-film shader width height first-frame < raw.bgra > graded.bgra
@main
enum FilmPrint {
    static func main() throws {
        let args = CommandLine.arguments
        guard args.count == 5, let width = Int(args[2]), let height = Int(args[3]),
              var frame = UInt32(args[4]), let device = MTLCreateSystemDefaultDevice(),
              let queue = device.makeCommandQueue() else { fatalError("Invalid dimensions or no GPU") }
        let text = try String(contentsOfFile: args[1], encoding: .utf8)
        let library = try device.makeLibrary(source: text, options: nil)
        guard let expose = library.makeFunction(name: "expose") else { fatalError("No lens shader") }
        let pipeline = try device.makeComputePipelineState(function: expose)
        let description = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: width,
                                                                   height: height, mipmapped: false)
        description.storageMode = .shared
        description.usage = .shaderRead
        let bytes = width * height * 4
        guard let image = device.makeTexture(descriptor: description),
              let output = device.makeBuffer(length: bytes, options: .storageModeShared)
        else { fatalError("GPU allocation failed") }
        var pixels = [UInt8](repeating: 0, count: bytes)
        while true {
            let size = pixels.withUnsafeMutableBytes { fread($0.baseAddress, 1, bytes, stdin) }
            if size == 0 && feof(stdin) != 0 { break }
            precondition(size == bytes, "Incomplete frame")
            try autoreleasepool {
                pixels.withUnsafeBytes {
                    image.replace(region: MTLRegionMake2D(0,0,width,height), mipmapLevel: 0,
                                  withBytes: $0.baseAddress!, bytesPerRow: width * 4)
                }
                guard let command = queue.makeCommandBuffer(), let encoder = command.makeComputeCommandEncoder()
                else { fatalError("Unable to create encoder") }
                encoder.setComputePipelineState(pipeline)
                encoder.setTexture(image, index: 0)
                encoder.setBuffer(output, offset: 0, index: 0)
                encoder.setBytes(&frame, length: MemoryLayout<UInt32>.size, index: 1)
                encoder.dispatchThreads(MTLSize(width: width, height: height, depth: 1),
                                        threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
                encoder.endEncoding()
                command.commit()
                command.waitUntilCompleted()
                if let error = command.error { throw error }
                precondition(fwrite(output.contents(), 1, bytes, stdout) == bytes)
            }
            frame += 1
        }
    }
}
