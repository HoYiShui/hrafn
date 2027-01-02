import SwiftUI

// The time band and the axis use the plot's bounds, excluding its header and time scale.
struct ChartDecoration: View {
    let board: Board
    let preview: String?
    let full: Bool
    private var annotation: Object {
        (board.history == nil ? board.selection : board.referenced)?.rows("annotations").first ?? [:]
    }

    private var range: (Int, Int)? {
        let mark = annotation
        guard mark.text("kind") == "rectangle", mark.int("end_ms") > mark.int("start_ms") else { return nil }
        return (mark.int("start_ms"), mark.int("end_ms"))
    }

    private func summary(_ start: Int, _ end: Int) -> String {
        let bars = board.candles.filter { $0.int("open_time_ms") >= start && $0.int("close_time_ms") <= end }
        func clock(_ time: Int) -> String {
            Date(timeIntervalSince1970: Double(time)/1000).formatted(date: .omitted, time: .shortened)
        }
        let label = clock(start) + "–" + clock(end)
        let highs = bars.compactMap { Decimal(string: $0.text("high")) }
        let lows = bars.compactMap { Decimal(string: $0.text("low")) }
        guard let high = highs.max(), let low = lows.min(), let last = bars.last else { return label }
        return "\(label)    H \(high)    L \(low)    C \(last.text("close"))"
    }

    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            let width = size.width - 62
            let layout = board.layout
            let low = Decimal(string: layout.text("low")) ?? 0
            let high = Decimal(string: layout.text("high")) ?? 0
            let selected = preview ?? annotation.text("price")
            let span = max(1, layout.int("end_ms") - layout.int("start_ms"))
            let y: (Decimal) -> CGFloat = { price in
                guard high > low else { return -1 }
                return CGFloat(NSDecimalNumber(decimal: (high-price)/(high-low)).doubleValue) * size.height
            }
            let x: (Int) -> CGFloat = { ms in CGFloat(ms - layout.int("start_ms")) / CGFloat(span) * width }
            let lastY = Decimal(string: board.quote).map(y) ?? -100
            let selectedY = Decimal(string: selected).map(y) ?? -100
            let showLine = (0...size.height).contains(selectedY)
            let quoteY = quoteCenter(lastY, avoiding: showLine ? selectedY : nil, height: size.height)
            let blue = Color(red: 0.25, green: 0.43, blue: 0.66)
            Canvas { context, _ in
                func line(_ a: CGPoint, _ b: CGPoint, _ color: Color, _ weight: CGFloat, _ dash: [CGFloat] = []) {
                    var path = Path(); path.move(to: a); path.addLine(to: b)
                    context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: weight, dash: dash))
                }
                let grid = Color(white: 0.65).opacity(0.24)
                for i in 0..<4 {
                    let px = width * CGFloat(1 + i * 3) / 12
                    line(CGPoint(x: px, y: 0), CGPoint(x: px, y: size.height), grid, 0.6)
                }
                let count = full ? 6 : 3
                for i in 0..<count {
                    let price = low + (high - low) * Decimal(2*i+1) / Decimal(count*2)
                    let py = y(price)
                    guard abs(py-lastY) >= 16, abs(py-quoteY) >= 16, abs(py-selectedY) >= 16 else { continue }
                    line(CGPoint(x: 0, y: py), CGPoint(x: width, y: py), grid, 0.6)
                    var tick = price, rounded = Decimal()
                    NSDecimalRound(&rounded, &tick, price >= 100 ? 1 : 4, .plain)
                    context.draw(Text(verbatim: "\(rounded)").font(.system(size: 10)).foregroundColor(.secondary), at: CGPoint(x: size.width-6, y: py), anchor: .trailing)
                }
                if let (start, end) = range {
                    let left = max(0, x(start)), right = min(width, x(end))
                    if right > left {
                        context.fill(Path(CGRect(x: left, y: 0, width: right-left, height: size.height)), with: .color(blue.opacity(0.13)))
                        for edge in [left, right] { line(CGPoint(x: edge, y: 0), CGPoint(x: edge, y: size.height), blue, 0.9, [3,3]) }
                    }
                }
                if (0...size.height).contains(lastY) {
                    line(CGPoint(x: 0, y: lastY), CGPoint(x: width, y: lastY), .black.opacity(0.6), 0.85, [1.5,2.5])
                    if quoteY != lastY {
                        line(CGPoint(x: width, y: lastY), CGPoint(x: width+6, y: quoteY), Color(white: 0.16), 1)
                    }
                }
            }
            if (0...size.height).contains(lastY) {
                tag(board.quote, .white, Color(white: 0.16))
                    .accessibilityIdentifier("lastPrice").position(x: width+33, y: quoteY)
            }
            if showLine {
                tag(selected, blue, Color(red: 0.89, green: 0.93, blue: 0.99))
                    .accessibilityIdentifier("annotationPrice").position(x: width+33, y: selectedY)
            }
            if let (start, end) = range {
                Text(summary(start,end)).font(.system(size: 11)).monospacedDigit().foregroundStyle(blue)
                    .lineLimit(1).minimumScaleFactor(0.72).padding(.horizontal, 7).frame(height: 20)
                    .background(Color(white: 0.98).opacity(0.92)).accessibilityIdentifier("rangeSummary")
            }
        }.allowsHitTesting(false)
    }

    private func quoteCenter(_ priceY: CGFloat, avoiding lineY: CGFloat?, height: CGFloat) -> CGFloat {
        let center = min(max(priceY, 8), height - 8)
        guard let lineY, abs(center - lineY) < 18 else { return center }
        let above = lineY - 18, below = lineY + 18
        if above < 8 { return below }
        if below > height - 8 { return above }
        return priceY < lineY ? above : below
    }

    private func tag(_ label: String, _ ink: Color, _ background: Color) -> some View {
        Text(label).font(.system(size: 11)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
            .foregroundStyle(ink).frame(width: 54, height: 16).background(background)
    }
}

struct CandleIcon: View {
    var body: some View {
        Canvas { context, size in
            let w = size.width / 24, h = size.height / 24
            for (i, top, bottom) in [(5,8,16), (12,5,12), (19,12,18)] {
                let x = CGFloat(i)*w, y = CGFloat(top)*h, end = CGFloat(bottom)*h
                var path = Path()
                path.move(to: CGPoint(x:x,y:y-4*h)); path.addLine(to: CGPoint(x:x,y:y))
                path.addRect(CGRect(x:x-2*w, y:y, width:4*w, height:end-y))
                path.move(to: CGPoint(x:x,y:end)); path.addLine(to: CGPoint(x:x,y:end+4*h))
                context.stroke(path, with: .foreground, lineWidth: 1.5)
            }
        }.frame(width: 22, height: 22)
    }
}
