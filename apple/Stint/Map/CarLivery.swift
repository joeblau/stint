import CoreGraphics
import CoreText
import Foundation

/// Original team-inspired liveries. The atlas coordinates match Scripts/bake-car.py.
/// Rasterize once per driver, never from the projection or rendering callbacks.
enum CarLivery {
    private static let cache: NSCache<NSString, CGImage> = {
        let cache = NSCache<NSString, CGImage>()
        cache.countLimit = 24
        return cache
    }()

    private static func image(width: Int = 512, height: Int = 512, draw: (CGContext) -> Void) -> CGImage {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: 1, y: -1)
        draw(context)
        return context.makeImage()!
    }

    private static func rgb(_ hex: String) -> CGColor {
        PlatformColor(hex: hex).cgColor
    }

    private static func colors(_ team: String, fallback: String) -> (String, String, String) {
        switch team.lowercased() {
        case let name where name.contains("mclaren"):      return ("#FF8200", "#191D25", "#64DBFF")
        case let name where name.contains("ferrari"):      return ("#EC1526", "#FBF8F0", "#FFD043")
        case let name where name.contains("red bull"):     return ("#1C3570", "#E62642", "#FFCE21")
        case let name where name.contains("mercedes"):     return ("#BBC5CA", "#151F26", "#00F5CF")
        case let name where name.contains("aston martin"): return ("#008269", "#00382F", "#D0FC32")
        case let name where name.contains("alpine"):       return ("#175AE3", "#FF91C7", "#FFFFFF")
        case let name where name.contains("williams"):     return ("#194CCB", "#062054", "#46F3FF")
        case let name where name.contains("haas"):         return ("#F0F1ED", "#20232B", "#F92C34")
        case let name where name.contains("racing bulls"): return ("#F3F6FA", "#284EEE", "#FC234A")
        case let name where name.contains("audi"):         return ("#BEC3C9", "#18191E", "#FF3819")
        case let name where name.contains("cadillac"):     return ("#24262C", "#E3E1DC", "#CDA766")
        default: return (fallback, "#1E2432", "#F6F7FA")
        }
    }

    static func paint(color: String, driver: Driver?) -> CGImage {
        let team = driver?.team ?? ""
        let code = driver?.id ?? ""
        let number = driver.map { String($0.number) } ?? ""
        let key = "\(team)/\(color)/\(code)/\(number)" as NSString
        if let cached = cache.object(forKey: key) { return cached }
        let (base, secondary, accent) = colors(team, fallback: color)
        let carbon = "#242631"
        let dark = "#10121A"
        let white = "#FFFDF6"
        let teammate = Grid2026.teams.contains { $0.drivers.last?.id == code }
        let atlas = image { c in
            func rect(_ color: String, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) {
                c.setFillColor(rgb(color))
                c.fill(CGRect(x: x, y: y, width: w, height: h))
            }
            func panel(_ color: String, _ corners: [(CGFloat, CGFloat)]) {
                c.setFillColor(rgb(color))
                c.addLines(between: corners.map { CGPoint(x: $0.0, y: $0.1) })
                c.closePath()
                c.fillPath()
            }
            func lettering(_ label: String, x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, nose: Bool) {
                guard !label.isEmpty else { return }
                let font = CTFontCreateWithName("HelveticaNeue-CondensedBlack" as CFString, 72, nil)
                let text = NSAttributedString(string: label, attributes: [
                    NSAttributedString.Key(kCTFontAttributeName as String): font,
                    NSAttributedString.Key(kCTForegroundColorAttributeName as String): rgb(white)
                ])
                let line = CTLineCreateWithAttributedString(text)
                let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
                guard bounds.width > 0, bounds.height > 0 else { return }
                c.saveGState()
                c.translateBy(x: x, y: y)
                if nose { c.rotate(by: .pi) }
                c.scaleBy(x: min(1, width / bounds.width), y: -height / bounds.height)
                c.textMatrix = .identity
                c.textPosition = CGPoint(x: -bounds.midX, y: -bounds.midY)
                CTLineDraw(line, c)
                c.restoreGState()
            }

            // Mirrored sidepods, intake surround and engine cover.
            rect(base, 0, 0, 512, 512)
            panel(secondary, [(0, 48), (53, 72), (40, 159), (0, 199)])
            panel(secondary, [(0, 206), (32, 251), (125, 432), (0, 432)])
            panel(accent, [(13, 211), (46, 260), (125, 414), (46, 273)])
            panel(secondary, [(256, 80), (185, 153), (115, 276), (77, 403), (256, 403)])
            panel(accent, [(191, 114), (173, 156), (102, 286), (86, 352), (120, 267), (205, 121)])
            panel(carbon, [(256, 139), (163, 232), (106, 391), (256, 391)])
            for i in 0..<6 {
                let x = 60 + CGFloat(i) * 3
                let y = 181 + CGFloat(i) * 9
                panel(carbon, [(x, y), (x + 33, y - 11), (x + 29, y - 7), (x, y + 3)])
            }

            // Tapered nose, with the number facing the front of the car.
            rect(secondary, 256, 0, 128, 254)
            panel(accent, [(309, 0), (331, 0), (372, 254), (268, 254)])
            panel(base, [(312, 0), (328, 0), (367, 254), (273, 254)])
            rect(base, 256, 212, 128, 42)
            panel(dark, [(301, 79), (339, 79), (345, 150), (295, 150)])
            lettering(number, x: 320, y: 115, width: 37, height: 47, nose: true)

            // Helmet shell, center stripe, visor band and chin guard.
            rect(teammate ? "#28D0FF" : "#FFE728", 384, 0, 128, 254)
            rect(dark, 430, 0, 36, 85)
            rect(base, 437, 0, 22, 85)
            panel(white, [(384, 51), (448, 66), (512, 51), (512, 68), (448, 81), (384, 68)])
            rect("#193352", 384, 83, 128, 43)
            rect(dark, 384, 128, 128, 8)
            rect(base, 384, 157, 128, 97)
            rect(white, 384, 167, 128, 8)

            // Rear flap and layered front wing.
            rect(dark, 256, 254, 256, 192)
            rect(accent, 256, 311, 256, 5)
            lettering(code, x: 384, y: 288, width: 131, height: 34, nose: false)
            rect(base, 256, 340, 256, 10)
            rect(accent, 256, 371, 256, 4)
            rect(secondary, 256, 388, 256, 13)
            for x: CGFloat in [256, 470] {
                rect(base, x, 254, 42, 57)
                rect(base, x, 328, 42, 118)
                rect(accent, x, 348, 42, 9)
            }

            // Flat colors let small mechanical details stay in the same draw.
            let swatches = [base, secondary, accent, carbon, dark, "#898D98", white, "#FF2016",
                            teammate ? "#21C9FF" : "#FFF225", "#09264D", teammate ? "#DCFF00" : dark]
            for (i, swatch) in swatches.enumerated() {
                rect(swatch, CGFloat(i) * 32, 448, 32, 64)
            }
        }
        cache.setObject(atlas, forKey: key)
        return atlas
    }

    static let wheel = image { c in
        c.translateBy(x: 256, y: 256)
        func disc(_ radius: CGFloat, _ color: String) {
            c.setFillColor(rgb(color))
            c.fillEllipse(in: CGRect(x: -radius, y: -radius, width: 2 * radius, height: 2 * radius))
        }
        disc(370, "#222328")
        disc(226, "#14151A")
        disc(212, "#FFDA29")
        disc(205, "#191A20")
        disc(164, "#FFDA29")
        disc(160, "#101118")
        disc(152, "#888993")
        disc(148, "#171922")
        disc(137, "#3C404A")
        for i in 0..<36 {
            c.rotate(by: .pi / 18)
            c.setFillColor(rgb("#10131A"))
            c.fill(CGRect(x: -6, y: 57, width: 12, height: 76))
            if i % 9 < 5 {
                c.setFillColor(rgb("#FFDB30"))
                c.fill(CGRect(x: -12, y: 175, width: 23, height: 20))
            }
        }
        disc(74, "#22242B")
        disc(59, "#646974")
        disc(51, "#181A22")
        disc(37, "#DD4122")
        disc(25, "#121319")
    }

    /// Shared alpha footprint under the floor, wings and four contact patches.
    static let shadow = image(width: 128, height: 256) { c in
        let gradient = CGGradient(colorSpace: CGColorSpaceCreateDeviceGray(),
                                  colorComponents: [0, 0.72, 0, 0.45, 0, 0],
                                  locations: [0, 0.58, 1], count: 3)!
        func patch(_ x: CGFloat, _ y: CGFloat, _ rx: CGFloat, _ ry: CGFloat, _ opacity: CGFloat) {
            c.saveGState()
            c.setAlpha(opacity)
            c.translateBy(x: x, y: y)
            c.scaleBy(x: rx, y: ry)
            c.drawRadialGradient(gradient, startCenter: .zero, startRadius: 0,
                                 endCenter: .zero, endRadius: 1, options: [])
            c.restoreGState()
        }
        patch(64, 145, 56, 105, 0.95)
        patch(64, 74, 24, 73, 0.76)
        patch(64, 30, 59, 19, 0.7)
        patch(64, 211, 44, 23, 0.62)
        for x in [27, 101] {
            for y in [66, 211] {
                patch(CGFloat(x), CGFloat(y), 17, 18, 1)
            }
        }
    }
}
