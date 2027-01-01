import SwiftUI

struct ChartScreen: View {
    let home: Home
    let board: Board
    @State private var keyboard = false
    @State private var dragOrigin: CGFloat?
    @State private var dragPrice: String?
    @State private var plotSize = CGSize.zero
    private var full: Bool { home.screen.isFull }
    private var dark: Color { Color(white: 0.112) }
    private var isHistorical: Bool { board.cutoff != nil }
    private var status: String {
        if let notice = board.notice { return notice }
        if let tool = board.tool { return tool == "horizontal_line" ? "点选价位" : (board.firstPoint == nil ? "点选起点" : "点选终点") }
        if !isHistorical, !board.workspace.pending.isEmpty {
            return ([board.workspace.syncLabel] + board.workspace.reminders.prefix(1)).joined(separator: " · ")
        }
        if !board.quality.isEmpty { return board.quality }
        if !isHistorical, let first = board.workspace.reminders.first { return first }
        return ""
    }
    var body: some View {
        GeometryReader { geo in
            VStack(spacing:0) {
                VStack(spacing:0) {
                    header.frame(height:48)
                    plot
                }
                .frame(height:full ? max(90,geo.size.height - 57) : keyboard ? min(145,geo.size.height * 0.42) : (geo.size.height * board.ratio).rounded())
                .background(Color(white:0.98))
                .clipShape(UnevenRoundedRectangle(bottomLeadingRadius: full ? 25 : 0,bottomTrailingRadius: full ? 25 : 0))
                if full { pills }
                else if let dialogue = home.dialogue {
                    separator(geo.size.height).zIndex(2)
                    AgentDrawingControls(board: board, home: home)
                    ConversationBody(home:home, dialogue:dialogue,split:true)
                }
            }
            .foregroundStyle(.black)
            .buttonStyle(.plain)
        }
        .background((full ? dark : Color.white).ignoresSafeArea())
        .onReceive(NotificationCenter.default.publisher(for:UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for:UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .task(id:"\(board.query)-\(home.active)-\(plotSize != .zero)") {
            guard home.active, plotSize != .zero else { return }
            board.resize(plotSize)
            await board.load()
        }
        .task(id:board.playing) {
            while board.playing && !Task.isCancelled {
                await board.stepReplay()
                try? await Task.sleep(for:.seconds(1))
            }
        }
        .onDisappear { board.playing = false }
    }
    private var header: some View {
        HStack(spacing:3) {
            Button {
                if board.tool != nil { board.cancelDrawing() }
                else if isHistorical && !full {
                    board.exitHistory()
                    if board.referenced.isEmpty || home.stack.dropLast().last == .session(board.id) { home.back() }
                }
                else { home.back() }
            } label: { Image(systemName:full ? "chevron.down" : "chevron.left").frame(width:35,height:42) }
            .accessibilityLabel("返回来源")
            VStack(alignment:.leading,spacing:2) {
                HStack(spacing:6) {
                    Text(board.instrument).font(.system(size:15,weight:.semibold)).accessibilityLabel(board.instrument + " 永续")
                    Button { home.panel = .interval } label: { HStack(spacing:3) { Text(board.interval); Image(systemName:"chevron.down").font(.system(size:10)) } }.font(.system(size:14))
                        .accessibilityLabel(board.interval)
                }
                Text((board.loaded ? board.quote + " · " : "") + "Hyperliquid").font(.system(size:12)).foregroundStyle(.secondary)
                    .accessibilityIdentifier(chartIdentifier)
            }.lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength:0)
            if !status.isEmpty {
                Button {
                    if board.notice != nil { Task { await board.load() } }
                    else if board.tool != nil { board.cancelDrawing() }
                    else if board.workspace.syncLabel == "版本冲突" { home.panel = .conflict }
                    else if !board.workspace.pending.isEmpty { board.workspace.send("retry_save"); board.workspace.send("connect") }
                    else { home.panel = .tools }
                } label: {
                    Image(systemName: statusIcon).frame(width:32,height:40)
                        .foregroundStyle(board.tool == nil ? Color.secondary : Color.blue)
                }.accessibilityLabel(status).accessibilityHint(board.tool != nil ? "轻点取消绘制" : "")
            }
            if board.lastCutoff != nil {
                Button {
                    board.toggleHistory()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isHistorical ? "clock.arrow.circlepath" : "waveform.path.ecg")
                        if let cutoff = board.cutoff { Text(clock(cutoff)).monospacedDigit() }
                    }.font(.system(size: 12)).padding(.horizontal, 9).frame(height: 29)
                        .background((isHistorical ? Color.blue : Color.gray).opacity(0.12),in:Capsule())
                }.accessibilityLabel(board.cutoff.map { clock($0) + " 当时" } ?? "最新")
            }
            if !full {
                Button { home.go(.session(board.id)) } label: { Image(systemName:"bubble.left").frame(width:35,height:40) }.accessibilityLabel("只看会话")
                Button { home.go(.full(board.id)) } label: { Image(systemName:"arrow.up.left.and.arrow.down.right").frame(width:35,height:40) }.accessibilityLabel("全屏看图")
            }
        }.padding(.leading,5).padding(.trailing,9)
    }
    private var chartIdentifier: String {
        guard board.loaded, !board.loading else { return "chart.loading" }
        let locked = home.dialogue?.attachment
        let source = isHistorical ? "history" : locked != nil ? "draft" : "selection"
        let reference = isHistorical ? board.referenced : locked ?? board.selection ?? [:]
        let mark = reference.rows("annotations").first ?? [:]
        let view = board.layout
        let count = board.candles.filter { $0.int("open_time_ms") >= mark.int("start_ms") && $0.int("close_time_ms") <= mark.int("end_ms") }.count
        return "chart.\(board.interval).\(source).\(board.cutoff ?? 0)"
            + "|\(board.instrument)|\(view.int("start_ms"))|\(view.int("end_ms"))|\(view.text("low"))|\(view.text("high"))|\(board.lastClose)"
            + "|\(reference.text("instrument"))|\(reference.text("interval"))|\(reference.int("as_of_ms"))|\(mark.int("start_ms"))|\(mark.int("end_ms"))|\(board.asOf)|\(count)"
    }
    private var replayControls: some View {
        HStack(spacing:12) {
            Button { Task { await board.stepReplay(backward:true) } } label: { Image(systemName:"backward.end.fill") }
                .accessibilityLabel("后退一根").disabled(board.playing || board.loading)
            Button { board.playing.toggle() } label: { Image(systemName:board.playing ? "pause.fill" : "play.fill") }
                .accessibilityLabel(board.playing ? "暂停回放" : "播放回放").disabled(board.loading && !board.playing)
            Button { Task { await board.stepReplay() } } label: { Image(systemName:"forward.end.fill") }
                .accessibilityLabel("推进一根").disabled(board.playing || board.loading)
        }.font(.system(size:14)).foregroundStyle(.blue)
    }
    private func clock(_ ms: Int) -> String {
        Date(timeIntervalSince1970:Double(ms)/1000).formatted(date:.omitted,time:.shortened)
    }
    private var plot: some View {
        VStack(spacing:0) {
            HStack(spacing:0) {
                ChartView(board:board, split: !full, onPreview: { dragPrice = $0 }) {
                    if board.id.isEmpty { home.panel = .bind } else { home.go(.split(board.id)) }
                }
                .id(ObjectIdentifier(board.runtime))
                .onGeometryChange(for:CGSize.self) { $0.size } action: { size in plotSize = size; board.resize(size) }
                .allowsHitTesting(board.loaded)
                .opacity(board.loaded ? 1 : 0)
                Color.clear.frame(width:62)
            }.overlay {
                if board.loaded { ChartDecoration(board: board, preview: dragPrice, full: full) }
            }
            HStack {
                Text(clock(board.layout.int("start_ms"))); Spacer()
                if isHistorical { replayControls; Spacer() }
                Text(clock(board.layout.int("end_ms")))
            }.font(.system(size:10)).foregroundStyle(.secondary).padding(.horizontal,12).frame(height:isHistorical ? 36 : 20).opacity(board.loaded ? 1 : 0)
            if full {
                Divider()
                HStack {
                    Text("EMA 20")
                    Spacer()
                    if !isHistorical && board.workspace.opened {
                        let sync = board.workspace.syncLabel
                        let icon = board.id.isEmpty && board.workspace.failure == nil ? "internaldrive" :
                            sync == "已同步" ? "checkmark.icloud" : board.workspace.failure != nil || sync == "版本冲突" ? "exclamationmark.icloud" : "arrow.triangle.2.circlepath.icloud"
                        Image(systemName: icon).accessibilityLabel(icon == "internaldrive" ? "保存在本机" : sync)
                    }
                    Text(TimeZone.current.abbreviation() ?? "")
                }
                    .font(.system(size:11)).foregroundStyle(.secondary).padding(.horizontal,10).frame(height:26)
            }
        }.overlay { if board.loading { ProgressView() } }
    }
    private var statusIcon: String {
        if board.notice != nil { return "arrow.clockwise.circle" }
        if let tool = board.tool {
            if tool == "horizontal_line" { return "minus.circle" }
            return board.firstPoint == nil ? "1.circle" : "2.circle"
        }
        return board.workspace.pending.isEmpty ? "info.circle" : "exclamationmark.icloud"
    }
    private func resizeChart(_ height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 2, coordinateSpace: .global).onChanged { value in
            guard !keyboard, height > 0 else { return }
            let initial = dragOrigin ?? board.ratio
            dragOrigin = initial
            board.ratio = min(0.62, max(0.21, initial + value.translation.height / height))
        }.onEnded { _ in dragOrigin = nil }
    }
    private func separator(_ height: CGFloat) -> some View {
        let percentage = Double(board.ratio).formatted(.percent.precision(.fractionLength(0)))
        return Color.clear.frame(height: 16).overlay(alignment: .top) { Divider() }
            .overlay {
                Capsule().fill(dragOrigin == nil ? Color(white: 0.78) : Color.blue).frame(width: 39, height: 4)
                    .frame(width: 154, height: isHistorical ? 16 : 34).contentShape(Rectangle())
                    .overlay(alignment: .top) {
                        if dragOrigin != nil {
                            Text(percentage).font(.caption).padding(6).foregroundStyle(.white)
                                .background(.black, in: Capsule()).offset(y: -34)
                        }
                    }
                    .gesture(resizeChart(height))
                    .onTapGesture(count: 2) { board.ratio = 1 / 3 }
                    .accessibilityElement().accessibilityLabel("图表占比").accessibilityValue(percentage)
                    .accessibilityAdjustableAction { direction in
                        let step: CGFloat = direction == .increment ? 0.01 : -0.01
                        board.ratio = min(0.62, max(0.21, board.ratio + step))
                    }
            }
    }
    private var pills: some View {
        HStack(spacing:10) {
            HStack(spacing:0) {
                Button(board.instrument) { home.panel = .pair }.accessibilityLabel(board.instrument + " 永续").frame(maxWidth:.infinity)
                Divider().background(Color.gray).frame(height:27)
                Button(board.interval) { home.panel = .interval }.frame(width:55)
            }.font(.system(size:16,weight:.semibold)).padding(.horizontal,5).frame(maxWidth:.infinity).frame(height:48).background(.black,in:Capsule())
            HStack(spacing:0) {
                Button { home.panel = .draw } label: { Image(systemName:"pencil").frame(maxWidth:.infinity,minHeight:44) }.accessibilityLabel("画笔").disabled(isHistorical || !board.loaded)
                Button { if board.id.isEmpty { home.panel = .bind } else { home.go(.split(board.id)) } } label: {
                    Image("Personal").resizable().frame(width:32,height:32).frame(maxWidth:.infinity,minHeight:44)
                }.accessibilityLabel("对图讨论")
                Button { home.panel = .tools } label: { Image(systemName:"ellipsis").frame(maxWidth:.infinity,minHeight:44) }.accessibilityLabel("图表工具")
            }.font(.system(size:20)).padding(.horizontal,5).frame(maxWidth:.infinity).frame(height:48).background(.black,in:Capsule())
        }.foregroundStyle(.white).padding(.horizontal,17).padding(.top,9)
    }
}
