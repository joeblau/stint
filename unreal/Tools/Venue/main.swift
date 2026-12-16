import AppKit

// Authored texture sheets. Export car paint from the same code the MapKit overlay uses.
func write(_ image: CGImage, _ name: String) throws {
    let bitmap = NSBitmapImageRep(cgImage: image)
    try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: name + ".png"))
}
func surface(_ name: String, _ w: Int, _ h: Int, _ paint: (CGContext) -> Void) throws {
    let c = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                      space: CGColorSpace(name: CGColorSpace.sRGB)!,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    paint(c)
    try write(c.makeImage()!, name)
}
try surface("palm", 256, 1024) { c in
    c.setStrokeColor(PlatformColor(hex:"#869743").cgColor)
    c.setLineWidth(5)
    c.move(to: CGPoint(x:128,y:0))
    c.addLine(to: CGPoint(x:128,y:1024))
    c.strokePath()
    for i in 0..<85 {
        let y = Double(i)*11.2
        let reach = pow(sin((y+45)/1030 * .pi),0.55)*(105+14*sin(Double(i)*1.5))
        for s in [-1.0,1.0] {
            let x = 128+s*reach
            c.move(to: CGPoint(x:128,y:y))
            c.addQuadCurve(to: CGPoint(x:x,y:y+80), control: CGPoint(x:x,y:y+36))
            c.addQuadCurve(to: CGPoint(x:128,y:y+19), control: CGPoint(x:x-10*s,y:y+54))
            c.setFillColor(PlatformColor(hex:["#587536","#416035","#526928","#83963B"][i%4]).cgColor)
            c.fillPath()
        }
    }
}
try surface("net", 512, 512) { c in
    c.setStrokeColor(CGColor(gray: 0.25, alpha: 0.86))
    c.setLineWidth(2)
    for i in stride(from: -512, through: 512, by: 32) {
        c.move(to: CGPoint(x: i,y: 0)); c.addLine(to: CGPoint(x:i+512, y:512))
        c.move(to: CGPoint(x: i,y:512)); c.addLine(to: CGPoint(x:i+512, y:0))
    }
    c.strokePath()
}
try surface("sign", 2048, 256) { c in
    c.setFillColor(PlatformColor(hex:"#072C41").cgColor)
    c.fill(CGRect(x:0,y:0,width:2048,height:256))
    for x in stride(from: -140, through: 2048, by: 74) where x < 310 || x > 1470 {
        c.setFillColor(PlatformColor(hex:x % 3 == 0 ? "#F26487" : "#03BEC4").cgColor)
        c.addLines(between:[CGPoint(x:x,y:0),CGPoint(x:x+50,y:0),CGPoint(x:x+200,y:256),CGPoint(x:x+150,y:256)])
        c.closePath(); c.fillPath()
    }
    let label = NSAttributedString(string:"M I A M I   •   2 0 2 6", attributes:[.font:NSFont.systemFont(ofSize:110,weight:.black),.foregroundColor:NSColor.white])
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext:c,flipped:false)
    label.draw(at:CGPoint(x:1024-label.size().width/2,y:128-label.size().height/2))
    NSGraphicsContext.restoreGraphicsState()
}
try write(CarLivery.wheel, "slick")
for driver in Grid2026.drivers {
    try write(CarLivery.paint(color: driver.color, driver: driver), driver.id)
}
