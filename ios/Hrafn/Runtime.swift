import UIKit

@MainActor
final class Runtime {
    private let handle = hrafn_create()
    deinit { hrafn_destroy(handle) }

    @discardableResult
    func apply(_ event: Object) throws -> Object {
        let bytes = try JSONSerialization.data(withJSONObject: event)
        guard let result = String(decoding: bytes, as: UTF8.self).withCString({ hrafn_event(handle, $0) }) else {
            throw CoreError.invalidResponse
        }
        defer { hrafn_free_string(result) }
        let response = Data(String(cString: result).utf8)
        guard let output = try JSONSerialization.jsonObject(with: response) as? Object else { throw CoreError.invalidResponse }
        // A failed persistence attempt still carries the unsaved edit for the host.
        if let code = output["error"] as? String, !(output["view"] is Object) { throw RuntimeError(code: code) }
        return output
    }

    // Consume borrowed memory synchronously. No command or pointer escapes the call.
    func draw(in context: CGContext, monochrome: Bool = false, showTimeBand: Bool = false) -> UInt64 {
        let frame = hrafn_frame(handle)
        context.saveGState()
        defer { context.restoreGState() }
        for c in UnsafeBufferPointer(start: frame.commands, count: frame.count) {
            // Split discussion renders the selected range as a time band. Keep all other marks
            // and the live drag preview. Full chart retains the original price grips.
            if showTimeBand && c.layer >= 2 && c.rgba >> 8 == 0x397bea { continue }
            let color = UIColor(red: CGFloat(c.rgba >> 24) / 255,
                                green: CGFloat(c.rgba >> 16 & 255) / 255,
                                blue: CGFloat(c.rgba >> 8 & 255) / 255,
                                alpha: CGFloat(c.rgba & 255) / 255).cgColor
            let from = CGPoint(x: CGFloat(c.x1), y: CGFloat(c.y1))
            let to = CGPoint(x: CGFloat(c.x2), y: CGFloat(c.y2))
            switch c.kind {
            case 1:
                context.setStrokeColor(monochrome && c.layer == 1 ? UIColor(white: 0.48, alpha: 1).cgColor : color)
                context.setLineWidth(monochrome && c.layer == 1 ? 0.9 : CGFloat(c.width))
                context.move(to: from)
                context.addLine(to: to)
                context.strokePath()
            case 2:
                let rect = CGRect(x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y)
                if monochrome && c.layer == 0 && (c.rgba == 0x159a80ff || c.rgba == 0xd85353ff) {
                    let ink = UIColor(white: 0.35, alpha: 1).cgColor
                    context.setFillColor(ink)
                    context.fill(rect)
                    if c.rgba == 0x159a80ff && rect.width > 1.8 && rect.height > 1.8 {
                        context.setFillColor(UIColor(white: 0.98, alpha: 1).cgColor)
                        context.fill(rect.insetBy(dx: 0.8, dy: 0.8))
                    }
                } else {
                    context.setFillColor(color)
                    context.fill(rect)
                }
            default: assertionFailure("Unknown DisplayList primitive")
            }
        }
        return frame.version
    }
}

struct RuntimeError: LocalizedError {
    let code: String
    var errorDescription: String? { "图表操作未完成（\(code)）" }
}
