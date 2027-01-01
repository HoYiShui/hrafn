import SwiftUI

struct ChartView: UIViewRepresentable {
    let chart: Runtime
    let revision: Int
    let onResize: (CGSize) -> Void
    let onEdit: (Object) -> Void
    let onError: (Error) -> Void

    let board: Board?
    let onAsk: () -> Void
    var onPreview: (String?) -> Void = { _ in }
    var showTimeBand = false

    init(chart: Runtime, revision: Int, onResize: @escaping (CGSize) -> Void,
         onEdit: @escaping (Object) -> Void, onError: @escaping (Error) -> Void) {
        self.chart = chart
        self.revision = revision
        self.onResize = onResize
        self.onEdit = onEdit
        self.onError = onError
        board = nil
        onAsk = {}
    }

    init(board: Board, split: Bool, onPreview: @escaping (String?) -> Void, onAsk: @escaping () -> Void) {
        self.onPreview = onPreview
        showTimeBand = split && board.history == nil && board.selection?.rows("annotations").first?.text("kind") == "rectangle"
        self.board = board
        self.onAsk = onAsk
        chart = board.runtime
        revision = board.frame &+ board.workspace.revision
        // ChartScreen supplies the measured plot size through onGeometryChange.
        onResize = { _ in }
        onEdit = board.receive
        onError = { board.notice = $0.localizedDescription }
    }

    func makeUIView(context: Context) -> Plot { Plot(self) }
    func updateUIView(_ view: Plot, context: Context) {
        let changed = view.config.revision != revision || view.config.chart !== chart || view.config.showTimeBand != showTimeBand
        view.config = self
        if changed { view.setNeedsDisplay() }
    }
    static func dismantleUIView(_ view: Plot, coordinator: ()) { view.cancelPreview() }
}

final class Plot: UIView {
    var config: ChartView
    private var presented: UInt64 = 0
    private var size: CGSize = .zero
    private var dragging = false
    #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
    private var samples = [Object]()
    #endif
    private var moving = false
    private var drawing: String?
    private var originFrame: UInt64 = 0
    private let outline = CAShapeLayer()
    private var first: CGPoint?
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        first = touches.first?.location(in:self)
        super.touchesBegan(touches,with:event)
    }

    init(_ config: ChartView) {
        self.config = config
        super.init(frame: .zero)
        backgroundColor = UIColor(white: 0.98, alpha: 1)
        clipsToBounds = true
        isAccessibilityElement = true
        accessibilityIdentifier = "chart"
        accessibilityLabel = "行情图表"
        #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
        if config.board == nil {
            addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(jointPan)))
            return
        }
        #endif
        isMultipleTouchEnabled = true
        outline.strokeColor = UIColor.systemBlue.cgColor
        outline.fillColor = UIColor.systemBlue.withAlphaComponent(0.12).cgColor
        outline.lineDashPattern = [4, 3]
        layer.addSublayer(outline)
        let drag = UIPanGestureRecognizer(target: self, action: #selector(pan))
        drag.maximumNumberOfTouches = 1
        addGestureRecognizer(drag)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tap)))
        addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinch)))
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, bounds.height > 0, bounds.size != size else { return }
        cancelPreview()
        size = bounds.size
        config.onResize(size)
        setNeedsDisplay()
    }
    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        presented = config.chart.draw(in: context, monochrome: config.board?.monochrome == true,
                                      showTimeBand: config.showTimeBand && !dragging)
        guard let board = config.board else { return }
        if board.showVolume { drawVolume(board, in:context) }

    }

    private func drawVolume(_ board: Board, in context: CGContext) {
        let start = board.layout.int("start_ms")
        let duration = board.layout.int("end_ms") - start
        guard duration > 0 else { return }
        let scale = bounds.width / CGFloat(duration)
        let bars = board.candles.compactMap { candle -> (CGFloat, CGFloat, CGFloat)? in
            let time = candle.int("open_time_ms")
            let x = CGFloat(time - start) * scale
            guard x >= 0, x <= bounds.width, let volume = Double(candle.text("volume")), volume.isFinite else { return nil }
            let width = CGFloat(candle.int("close_time_ms") - time) * scale * 0.7
            return (x, width, CGFloat(volume))
        }
        guard let maximum = bars.map({ $0.2 }).max(), maximum > 0 else { return }
        context.saveGState()
        context.setFillColor(UIColor.systemGray.withAlphaComponent(0.35).cgColor)
        for (x,width,volume) in bars {
            let height = bounds.height * 0.14 * (volume / maximum)
            context.fill(CGRect(x:x-width/2,y:bounds.height-height,width:width,height:height))
        }
        context.restoreGState()
    }
    func cancelPreview() {
        moving = false
        drawing = nil
        outline.path = nil
        guard dragging else { return }
        config.onPreview(nil)
        dragging = false
        _ = try? config.chart.apply(["type":"cancel"])
        setNeedsDisplay()
    }

    private var ready: Bool {
        guard let board = config.board else { return true }
        return board.loaded && board.runtime === config.chart
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        guard ready else { return }
        let p = gesture.location(in: self)
        do {
            if let board = config.board {
                if try board.select(p, frame: presented) { config.onAsk() }
            } else {
                config.onEdit(try config.chart.apply(["type":"select", "frame":presented, "x":p.x, "y":p.y, "tolerance":12]))
            }
            setNeedsDisplay()
        } catch { config.onError(error) }
    }

    private func navigate(_ event: Object) throws {
        let result = try config.chart.apply(event)
        if let board = config.board { board.updateViewport(result) }
        else { config.onEdit(result) }
        setNeedsDisplay()
    }

    @objc private func pinch(_ gesture: UIPinchGestureRecognizer) {
        guard ready, gesture.state == .began || gesture.state == .changed else { return }
        if gesture.state == .began { cancelPreview() }
        let p = gesture.location(in: self)
        defer { gesture.scale = 1 }
        do { try navigate(["type":"pinch", "x":p.x, "y":p.y, "scale":gesture.scale]) }
        catch { config.onError(error) }
    }

    @objc private func pan(_ gesture: UIPanGestureRecognizer) {
        guard ready, [.began, .changed, .ended].contains(gesture.state) else { cancelPreview(); return }
        let point = gesture.location(in: self)
        let p = CGPoint(x:min(max(0,point.x),bounds.width), y:min(max(0,point.y),bounds.height))
        let delta = gesture.translation(in: self)
        do {
            if gesture.state == .began {
                cancelPreview()
                // UIKit may start reporting pan translation after the finger has moved.
                if first == nil { first = CGPoint(x:point.x - delta.x, y:point.y - delta.y) }
                originFrame = presented
                config.board?.notice = nil
                if config.board?.history != nil { moving = true }
                else if let tool = config.board?.tool {
                    drawing = tool
                    first = config.board?.firstPoint ?? first
                } else if let first {
                    do {
                        let result = try config.chart.apply(["type":"begin_drag", "frame":presented, "x":first.x, "y":first.y, "tolerance":13])
                        dragging = result["dragging"] as? Bool == true
                    } catch let error as RuntimeError where error.code == "miss" { moving = true }
                }
            }
            if moving {
                gesture.setTranslation(.zero, in: self)
                try navigate(["type":"pan", "dx":delta.x, "dy":delta.y])
            } else if dragging {
                let update = try config.chart.apply(["type":"drag", "x":p.x, "y":p.y])
                accessibilityValue = update.text("price")
                config.onPreview(gesture.state == .ended ? nil : update["price"] as? String)
                if gesture.state == .ended {
                    let result = try config.chart.apply(["type":"end_drag", "op_id":UUID().uuidString.lowercased()])
                    dragging = false
                    config.onEdit(result)
                }
                setNeedsDisplay()
            } else if let drawing, let first, let board = config.board, board.tool == drawing {
                if gesture.state == .ended {
                    cancelPreview()
                    if try board.draw(from:first, to:p, frame:originFrame) { config.onAsk() }
                } else {
                    let path = UIBezierPath()
                    switch drawing {
                    case "rectangle": path.append(UIBezierPath(rect:CGRect(x:first.x,y:first.y,width:p.x-first.x,height:p.y-first.y).standardized))
                    case "horizontal_line": path.move(to:p); path.addLine(to:CGPoint(x:bounds.width,y:p.y))
                    default: path.move(to:first); path.addLine(to:p)
                    }
                    outline.path = path.cgPath
                }
            }
            if gesture.state == .ended { cancelPreview() }
        } catch { cancelPreview(); config.onError(error) }
    }

    #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
    @objc private func jointPan(_ gesture: UIPanGestureRecognizer) {
        let p = gesture.location(in: self)
        do {
            switch gesture.state {
            case .began:
                guard let first else { return }
                let result = try config.chart.apply(["type":"begin_drag", "frame":presented, "x":first.x, "y":first.y, "tolerance":13])
                dragging = result["dragging"] as? Bool == true
                samples = [["type":"begin_drag", "y":first.y, "frame":result.int("frame"), "price":result.text("price")]]
            case .changed, .ended:
                guard dragging, let first else { return }
                if gesture.state == .changed && (samples.count >= 30 || p.y - first.y < CGFloat(samples.count) * 2.5) { return }
                let update = try config.chart.apply(["type":"drag", "x":p.x, "y":p.y])
                samples.append(["type":"drag","frame":update.int("frame"),"y":p.y,"price":update.text("price"),"edited":update["edited"] as? Bool ?? false])
                accessibilityValue = update.text("price")
                if gesture.state == .ended {
                    let op = ProcessInfo.processInfo.environment["HRAFN_EXIT_AFTER_COMMIT"]
                    let valid = samples.count == 31 && update.text("price") == "3450.5" && op != nil
                    if valid { samples.append(["type":"end_drag", "op_id":op!]) }
                    try JSONSerialization.data(withJSONObject:samples).write(to:URL.applicationSupportDirectory.appending(path:"samples.json"),options:.atomic)
                    guard valid, let op else { cancelPreview(); return }
                    let result = try config.chart.apply(["type":"end_drag", "op_id":op])
                    dragging = false
                    config.onEdit(result)
                }
            default: cancelPreview()
            }
            setNeedsDisplay()
        } catch { cancelPreview(); config.onError(error) }
    }
    #endif
}
