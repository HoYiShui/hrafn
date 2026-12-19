import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func draw_raven(_ context: CGContext) {
    let tile = CGRect(x: 108, y: 108, width: 808, height: 808)
    let tilePath = CGPath(roundedRect: tile, cornerWidth: 184, cornerHeight: 184, transform: nil)
    context.setFillColor(gray: 1, alpha: 1)
    context.addPath(tilePath)
    context.fillPath()
    context.setStrokeColor(gray: 0, alpha: 1)
    context.setLineWidth(14)
    context.addPath(tilePath)
    context.strokePath()

    // Side profile with a heavy bill, throat, and folded wing.
    let raven = CGMutablePath()
    raven.move(to: CGPoint(x: 225, y: 760))
    raven.addQuadCurve(to: CGPoint(x: 390, y: 562), control: CGPoint(x: 316, y: 670))
    raven.addCurve(to: CGPoint(x: 583, y: 302), control1: CGPoint(x: 460, y: 468), control2: CGPoint(x: 442, y: 302))
    raven.addQuadCurve(to: CGPoint(x: 708, y: 374), control: CGPoint(x: 666, y: 302))
    raven.addQuadCurve(to: CGPoint(x: 817, y: 467), control: CGPoint(x: 786, y: 385))
    raven.addLine(to: CGPoint(x: 700, y: 453))
    raven.addQuadCurve(to: CGPoint(x: 720, y: 488), control: CGPoint(x: 710, y: 473))
    raven.addLine(to: CGPoint(x: 675, y: 481))
    raven.addCurve(to: CGPoint(x: 533, y: 685), control1: CGPoint(x: 674, y: 576), control2: CGPoint(x: 627, y: 646))
    raven.addQuadCurve(to: CGPoint(x: 225, y: 760), control: CGPoint(x: 431, y: 729))
    raven.closeSubpath()
    context.setFillColor(gray: 0, alpha: 1)
    context.addPath(raven)
    context.fillPath()

    context.setFillColor(gray: 1, alpha: 1)
    context.fillEllipse(in: CGRect(x: 611, y: 372, width: 38, height: 38))
    context.setStrokeColor(gray: 1, alpha: 1)
    context.setLineWidth(20)
    context.setLineCap(.round)
    context.move(to: CGPoint(x: 409, y: 666))
    context.addQuadCurve(to: CGPoint(x: 551, y: 551), control: CGPoint(x: 502, y: 630))
    context.strokePath()
}

func render_icon(size: Int, to url: URL) {
    let context = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    context.clear(CGRect(x: 0, y: 0, width: size, height: size))
    let scale = CGFloat(size) / 1024
    context.translateBy(x: 0, y: CGFloat(size))
    context.scaleBy(x: scale, y: -scale)
    draw_raven(context)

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
