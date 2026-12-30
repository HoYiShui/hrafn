import AppKit
import ImageIO
import UniformTypeIdentifiers

let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../assets/Hrafn-AppIcon.svg")
let artwork = try Data(contentsOf: source)

func render_icon(size: Int, to url: URL) {
    // The artwork already includes its tile and transparent macOS margins.
    guard let image = NSImage(data: artwork) else { fatalError("Cannot open \(source.path)") }
    let context = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    let frame = CGRect(x: 0, y: 0, width: size, height: size)
    context.clear(frame)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    image.draw(in: frame, from: .zero, operation: .copy, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()

    let png = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(png, context.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(png), "Cannot write \(url.path)")
}

let iconset = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for size in [16, 32, 128, 256, 512] {
    let name = "icon_\(size)x\(size)"
    render_icon(size: size, to: iconset.appendingPathComponent("\(name).png"))
    render_icon(size: size * 2, to: iconset.appendingPathComponent("\(name)@2x.png"))
}
