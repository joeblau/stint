import AppKit
import ImageIO

// From apple/, run swift Scripts/generate-icon.swift to rebuild the Icon Composer
// document, the iPad and Mac fallbacks, and the website icon from the same artwork.
let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let iconBundle = apple.appendingPathComponent("Stint/Resources/AppIcon.icon")
let iconAssets = iconBundle.appendingPathComponent("Assets")
let appIconSet = apple.appendingPathComponent("Stint/Resources/Assets.xcassets/AppIcon.appiconset")
let webIcon = apple.deletingLastPathComponent().appendingPathComponent("workers/public/icon.png")
for directory in [iconAssets, appIconSet, webIcon.deletingLastPathComponent()] {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
}

// MARK: - Geometry

struct Vertex {
    let x: CGFloat
    let radius: CGFloat
    let entry: CGFloat
    let exit: CGFloat

    init(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, entry: CGFloat = 0, exit: CGFloat = 0) {
        self.x = x
        self.radius = radius
        self.entry = y + entry
        self.exit = y + exit
    }
}

struct RoundedPolygon {
    let vertices: [Vertex]

    /// Tangent points for the rounded corner at vertex `index`.
    private func tangents(at index: Int) -> (start: CGPoint, end: CGPoint, clockwise: Bool) {
        let count = vertices.count
        let previous = vertices[(index + count - 1) % count]
        let current = vertices[index]
        let next = vertices[(index + 1) % count]
        let radius = current.radius
        let inbound = CGVector(dx: current.x - previous.x, dy: current.entry - previous.exit)
        let outbound = CGVector(dx: next.x - current.x, dy: next.entry - current.exit)
        let inboundLength = hypot(inbound.dx, inbound.dy)
        let outboundLength = hypot(outbound.dx, outbound.dy)
        let u1 = CGVector(dx: inbound.dx / inboundLength, dy: inbound.dy / inboundLength)
        let u2 = CGVector(dx: outbound.dx / outboundLength, dy: outbound.dy / outboundLength)
        let cosTheta = max(-1, min(1, -(u1.dx * u2.dx + u1.dy * u2.dy)))
        let theta = acos(cosTheta) // interior angle
        let distance = radius / tan(theta / 2)
        let start = CGPoint(x: current.x - u1.dx * distance, y: current.entry - u1.dy * distance)
        let end = CGPoint(x: current.x + u2.dx * distance, y: current.exit + u2.dy * distance)
        let cross = u1.dx * u2.dy - u1.dy * u2.dx
        return (start, end, cross > 0) // y-down space: positive cross is a clockwise turn on screen
    }

    var svgPathData: String {
        func f(_ value: CGFloat) -> String { String(format: "%.2f", value) }
        var data = ""
        for index in vertices.indices {
            let (start, end, clockwise) = tangents(at: index)
            let vertex = vertices[index]
            let radius = vertex.radius
            let arc = "A\(f(radius)) \(f(radius)) 0 0 \(clockwise ? 1 : 0)"
            data += index == 0 ? "M" : "L"
            data += "\(f(start.x)) \(f(start.y)) "
            // At the extreme tips, split the arc at its vertical tangent and join
            // the front and back there. This keeps the silhouette smooth at any size.
            let rise = vertex.exit - vertex.entry
            if rise != 0 {
                let offset = rise > 0 ? radius : -radius
                data += "\(arc) \(f(start.x + offset)) \(f(start.y + offset)) v\(f(rise)) "
            }
            data += "\(arc) \(f(end.x)) \(f(end.y)) "
        }
        return data + "Z"
    }
}

// 1024-point design space, y down. The bar and five share the same italic
// edges. Leave room for the underside in both gaps between the three strokes.
let slant: CGFloat = 0.58
func left(_ y: CGFloat) -> CGFloat { 249 + slant * (510 - y) }
func right(_ y: CGFloat) -> CGFloat { left(y) + 526 }
func counter(_ y: CGFloat) -> CGFloat { left(y) + 385 }

func top(depth: CGFloat) -> RoundedPolygon {
    RoundedPolygon(vertices: [
        Vertex(left(290), 290, 62),
        Vertex(right(290), 290, 11, exit: depth),
        Vertex(right(401), 401 + depth, 11),
        Vertex(left(401), 401, 11, entry: depth),
    ])
}

func five(depth: CGFloat) -> RoundedPolygon {
    RoundedPolygon(vertices: [
        Vertex(left(449), 449, 27),
        Vertex(right(449), 449, 43, exit: depth),
        Vertex(right(730), 730 + depth, 62),
        Vertex(left(730), 730, 11, entry: depth),
        Vertex(left(620), 620, 11),
        Vertex(counter(620), 620, 13),
        Vertex(counter(559 + depth), 559 + depth, 13),
        Vertex(left(559), 559, 11, entry: depth),
    ])
}

// MARK: - Vector materials

func gradient(_ id: String, from: (Int, Int), to: (Int, Int), _ stops: [(Int, String, Double)]) -> String {
    let colors = stops.map { percent, hex, opacity in
        let alpha = opacity == 1 ? "" : " stop-opacity=\"\(opacity)\""
        return "      <stop offset=\"\(percent)%\" stop-color=\"#\(hex)\"\(alpha)/>"
    }.joined(separator: "\n")
    return """
        <linearGradient id="\(id)" gradientUnits="userSpaceOnUse" x1="\(from.0)" y1="\(from.1)" x2="\(to.0)" y2="\(to.1)">
    \(colors)
        </linearGradient>
    """
}

// Keep the pigment and its reflections on one surface. Icon Composer adds
// moving highlights around the silhouette, independent of the painted finish.
func stroke(_ outline: (CGFloat) -> RoundedPolygon, gradients: [String], gloss: String = "") -> String {
    """
    <svg width="1024" height="1024" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <defs>
    \(gradients.joined(separator: "\n"))
        <path id="face" d="\(outline(0).svgPathData)"/>
      </defs>
      <path d="\(outline(10).svgPathData)" fill="url(#edge)"/>
      <use xlink:href="#face" fill="url(#color)"/>
      <use xlink:href="#face" fill="url(#reflection)" stroke="url(#rim)" stroke-width="3"/>\(gloss)
    </svg>

    """
}

let silver = stroke(top, gradients: [
    gradient("edge", from: (320, 305), to: (895, 305), [
        (0, "707888", 1), (8, "333A48", 1), (27, "9BA1B2", 1), (49, "484A59", 1),
        (73, "202330", 1), (91, "929EAE", 1), (100, "383A44", 1),
    ]),
    gradient("color", from: (339, 342), to: (778, 578), [
        (0, "778291", 1), (19, "CFD6E0", 1), (32, "F8FAFE", 1), (51, "B9C1CE", 1),
        (74, "7F8999", 1), (95, "B9C2CF", 1), (100, "E8EDF2", 1),
    ]),
    gradient("reflection", from: (360, 290), to: (360, 401), [
        (0, "FFFFFF", 0.42), (40, "FFFFFF", 0.02), (83, "27354C", 0.25), (100, "212D41", 0.05),
    ]),
    gradient("rim", from: (512, 290), to: (529, 401), [
        (0, "FFFFFF", 0.95), (40, "FFFFFF", 0.37), (87, "62697F", 0.38), (100, "E1E9FD", 0.83),
    ]),
])

let red = stroke(five, gradients: [
    gradient("edge", from: (130, 490), to: (779, 490), [
        (0, "FF4537", 1), (7, "92000A", 1), (31, "5A000F", 1), (59, "BF001F", 1),
        (77, "8E0013", 1), (86, "F70815", 1), (97, "780006", 1), (100, "F52F21", 1),
    ]),
    gradient("color", from: (476, 449), to: (493, 730), [
        (0, "FF9781", 1), (6, "FF5144", 1), (21, "FF1611", 1), (37, "E10600", 1),
        (48, "AD001C", 1), (61, "F51B1A", 1), (77, "FF0016", 1), (93, "E60019", 1), (100, "FF3928", 1),
    ]),
    gradient("reflection", from: (227, 590), to: (712, 865), [
        (0, "FF502B", 0.16), (33, "FFF9E8", 0.15), (52, "FF0010", 0),
        (75, "750010", 0.4), (92, "FE0007", 0.15), (100, "FF7775", 0.22),
    ]),
    gradient("rim", from: (530, 449), to: (544, 730), [
        (0, "FFF7DF", 0.88), (8, "FFAA89", 0.74), (33, "FF9143", 0.59), (46, "FA1852", 0.15),
        (61, "FFAD7F", 0.86), (91, "FF4C31", 0.22), (100, "FF7744", 0.78),
    ]),
    gradient("gloss", from: (251, 431), to: (683, 566), [
        (0, "FFCFB8", 0), (38, "FFF3DA", 0.21), (100, "FFF0DD", 0),
    ]),
], gloss: """

  <clipPath id="surface"><use xlink:href="#face"/></clipPath>
  <path clip-path="url(#surface)" d="M135 424H888V432 Q596 489 185 527Z" fill="url(#gloss)"/>
""")

let reflection = """
<svg width="1024" height="1024" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="light" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(462 661) scale(449 245)">
      <stop offset="0" stop-color="#FF001B" stop-opacity="0.28"/>
      <stop offset="54%" stop-color="#FF0012" stop-opacity="0.12"/>
      <stop offset="100%" stop-color="#E10600" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#light)"/>
</svg>

"""

// MARK: - Icon Composer

let graphite: [(CGFloat, CGFloat, CGFloat)] = [(0.155, 0.175, 0.215), (0.020, 0.020, 0.038)]
let layers = [
    (name: "Reflected light", file: "reflection.svg", svg: reflection, glass: false),
    (name: "Silver bar", file: "s-top.svg", svg: silver, glass: true),
    (name: "Stint red five", file: "s-body.svg", svg: red, glass: true),
]
for layer in layers {
    try layer.svg.write(to: iconAssets.appendingPathComponent(layer.file), atomically: true, encoding: .utf8)
}

let groups: [[String: Any]] = layers.map { layer in
    var image: [String: Any] = ["glass": layer.glass, "image-name": layer.file, "name": layer.name]
    if layer.glass {
        // Tinting the red artwork directly loses the lower stroke on dark backgrounds.
        let tint = ["linear-gradient": ["extended-gray:1,1", "extended-gray:0.89,1"]]
        image["fill-specializations"] = [
            ["value": "none"],
            ["appearance": "tinted", "value": tint],
        ] as [[String: Any]]
    } else {
        image["fill"] = "none"
        image["opacity-specializations"] = [["appearance": "tinted", "value": 0]] as [[String: Any]]
    }
    return [
        "name": layer.name,
        "layers": [image],
        "specular": layer.glass,
        "shadow": ["kind": "neutral", "opacity": layer.glass ? 0.22 : 0],
        "translucency": ["enabled": layer.glass, "value": 0.125],
    ]
}
let iconDescription: [String: Any] = [
    "fill": ["linear-gradient": graphite.map { "extended-srgb:\($0.0),\($0.1),\($0.2),1" }],
    "groups": groups,
    "supported-platforms": ["circles": ["watchOS"], "squares": "shared"],
]
try JSONSerialization.data(withJSONObject: iconDescription, options: [.prettyPrinted, .sortedKeys])
    .write(to: iconBundle.appendingPathComponent("icon.json"))

// MARK: - PNGs for iPadOS 18, macOS 15 and the web

let space = CGColorSpace(name: CGColorSpace.sRGB)!
func bitmap(_ pixels: Int, alpha: Bool) -> CGContext {
    let info: CGImageAlphaInfo = alpha ? .premultipliedLast : .noneSkipLast
    return CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                     bytesPerRow: 0, space: space, bitmapInfo: info.rawValue)!
}

// Rasterize the same SVGs once, full bleed and opaque. The OS and the website
// each apply their own outer mask. Draw in AppKit's native y-up coordinates.
func renderArtwork() throws -> CGImage {
    let context = bitmap(1024, alpha: false)
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    let colors = graphite.map { CGColor(srgbRed: $0.0, green: $0.1, blue: $0.2, alpha: 1) }
    let gradient = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: [0, 1])!
    context.drawLinearGradient(gradient, start: CGPoint(x: 512, y: 1024), end: CGPoint(x: 512, y: 0), options: [])
    for layer in layers {
        guard let image = NSImage(data: Data(layer.svg.utf8)) else {
            throw CocoaError(.fileReadCorruptFile, userInfo: [NSFilePathErrorKey: layer.file])
        }
        context.saveGState()
        if layer.glass {
            context.setShadow(offset: CGSize(width: 0, height: -14), blur: 26, color: CGColor(gray: 0, alpha: 0.65))
        }
        image.draw(in: CGRect(x: 0, y: 0, width: 1024, height: 1024))
        context.restoreGState()
    }
    return context.makeImage()!
}

func macIcon(_ artwork: CGImage, pixels: Int) -> CGImage {
    let context = bitmap(pixels, alpha: true)
    let scale = CGFloat(pixels) / 1024
    context.scaleBy(x: scale, y: scale)
    let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
    let mask = CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil)
    context.addPath(mask)
    context.clip()
    context.interpolationQuality = pixels <= 32 ? .low : .high
    // Align the gaps with whole pixels at Finder sizes. At 16 px, each stroke
    // gets two rows with a clear row between strokes. At 32 px, shift half a pixel.
    let bounds: CGRect
    switch pixels {
    case 16: bounds = tile.insetBy(dx: 0, dy: -155)
    case 32: bounds = tile.offsetBy(dx: 0, dy: 16)
    default: bounds = tile
    }
    context.draw(artwork, in: bounds)
    context.addPath(mask)
    context.setStrokeColor(gray: 1, alpha: 0.17)
    context.setLineWidth(5)
    context.strokePath()
    return context.makeImage()!
}

func writePNG(_ image: CGImage, filename: String) throws {
    let url = appIconSet.appendingPathComponent(filename)
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
        throw CocoaError(.fileWriteUnknown, userInfo: [NSURLErrorKey: url])
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
        throw CocoaError(.fileWriteUnknown, userInfo: [NSURLErrorKey: url])
    }
}

let artwork = try renderArtwork()
var entries: [[String: String]] = []
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let file = "mac-\(size)@\(scale)x.png"
        try writePNG(macIcon(artwork, pixels: size * scale), filename: file)
        entries.append(["idiom": "mac", "size": "\(size)x\(size)", "scale": "\(scale)x", "filename": file])
    }
}
try writePNG(artwork, filename: "ipad-1024.png")
try Data(contentsOf: appIconSet.appendingPathComponent("ipad-1024.png")).write(to: webIcon, options: .atomic)
entries.append(["idiom": "universal", "platform": "ios", "size": "1024x1024", "filename": "ipad-1024.png"])
let contents: [String: Any] = ["images": entries, "info": ["author": "xcode", "version": 1]]
try JSONSerialization.data(withJSONObject: contents, options: [.prettyPrinted, .sortedKeys])
    .write(to: appIconSet.appendingPathComponent("Contents.json"))
print("Wrote \(iconBundle.path), \(appIconSet.path) and \(webIcon.path)")
