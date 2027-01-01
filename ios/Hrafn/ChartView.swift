import SwiftUI

struct ChartView: UIViewRepresentable {
    let chart: Runtime
    let revision: Int
    let onResize: (CGSize) -> Void
    let onEdit: (Object) -> Void
    let onError: (Error) -> Void

    func makeUIView(context: Context) -> Plot { Plot(self) }
    func updateUIView(_ view: Plot, context: Context) {
        let changed = view.config.revision != revision || view.config.chart !== chart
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

    init(_ config: ChartView) {
        self.config = config
        super.init(frame: .zero)
        backgroundColor = UIColor(white: 0.98, alpha: 1)
        clipsToBounds = true
        isAccessibilityElement = true
        accessibilityIdentifier = "chart"
        accessibilityLabel = "行情图表"
        addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(pan)))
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
        presented = config.chart.draw(in: context)
    }
    func cancelPreview() {
        guard dragging else { return }
        dragging = false
        _ = try? config.chart.apply(["type":"cancel"])
        setNeedsDisplay()
    }
    @objc private func pan(_ gesture: UIPanGestureRecognizer) {
        let p = gesture.location(in: self)
        do {
            switch gesture.state {
            case .began:
                let t = gesture.translation(in: self)
                let result = try config.chart.apply(["type":"begin_drag", "frame":presented, "x":p.x-t.x, "y":p.y-t.y, "tolerance":13])
                dragging = result["dragging"] as? Bool == true
            case .changed, .ended:
                guard dragging else { return }
                let update = try config.chart.apply(["type":"drag", "x":p.x, "y":p.y])
                accessibilityValue = update.text("price")
                if gesture.state == .ended {
                    let result = try config.chart.apply(["type":"end_drag", "op_id":UUID().uuidString.lowercased()])
                    dragging = false
                    if let edit = result["edit"] as? Object { config.onEdit(edit) }
                }
            default: cancelPreview()
            }
            setNeedsDisplay()
        } catch { cancelPreview(); config.onError(error) }
    }
}
