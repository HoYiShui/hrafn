import SwiftUI

struct ChartPanel: View {
    let home: Home
    let board: Board
    let panel: Panel

    private var conflicts: [Object] { board.workspace.pending.filter { $0.text("status") == "conflict" } }
    private var dark: Bool { home.screen.isFull }
    private var title: String { panel == .bind ? "选择讨论" : panel.rawValue }
    private var summary: String {
        let mark = board.selection?.rows("annotations").first
        let range = [mark?["start_ms"] as? Int, mark?["end_ms"] as? Int].compactMap { $0 }.map {
            Date(timeIntervalSince1970:Double($0)/1000).formatted(date:.abbreviated,time:.shortened)
        }.joined(separator:"–")
        return "\(board.instrument) 永续　\(board.interval)　\(range)"
    }

    var body: some View {
        VStack(spacing:0) {
            Text(title).font(.headline).frame(maxWidth:.infinity).frame(height:48)
                .overlay(alignment:.trailing) {
                    Button { home.panel = nil } label: {
                        Image(systemName:"xmark").frame(width:34,height:34).background(.primary.opacity(0.08),in:Circle())
                    }.accessibilityLabel("关闭")
                }
            ScrollView {
                VStack(alignment:.leading,spacing:0) {
                    switch panel {
                    case .pair:
                        ForEach(["BTC","ETH","SOL"],id:\.self) { symbol in
                            row(symbol + " 永续",symbol == board.instrument ? "当前" : "") {
                                if symbol != board.instrument {
                                    home.go(.full(""))
                                    home.boards[""]?.changeMarket(symbol,board.interval)
                                }
                                home.panel = nil
                            }
                        }
                        if !board.id.isEmpty { hint("切换其他品种时进入自由看盘，原会话保持不变。") }
                    case .interval:
                        period("15m","15 分钟")
                        period("1h","1 小时")
                        period("4h","4 小时")
                        period("1d","1 天")
                    case .draw:
                        grid {
                            tool("框选提问","rectangle.dashed","rectangle")
                            tool("趋势线","line.diagonal","trend_line")
                            tool("水平线","minus","horizontal_line")
                            card("撤销画线","arrow.uturn.backward") { board.cancelDrawing(); board.undo() }
                            if board.selected != nil {
                                card("删除标注","trash") { board.cancelDrawing(); board.removeSelected() }
                            }
                        }.disabled(!board.loaded || board.history != nil)
                    case .tools:
                        grid {
                            card(board.showVolume ? "隐藏成交量" : "显示成交量","chart.bar") { board.showVolume.toggle(); board.frame += 1 }
                            card(board.monochrome ? "红绿 K 线" : "灰阶 K 线","chart.xyaxis.line") { board.monochrome.toggle(); board.frame += 1 }
                            card("重置视图","arrow.counterclockwise") { board.resetViewport() }
                            card("对图讨论","bubble.left") {
                                if board.id.isEmpty { home.panel = .bind } else { home.go(.split(board.id)) }
                            }
                        }
                        if !conflicts.isEmpty { row("版本冲突") { home.panel = .conflict } }
                        if !board.workspace.opened { hint("标注仅保留在本地") }
                    case .bind:
                        hint(summary)
                        row(home.creating ? "正在新建会话" : "带图新建会话") {
                            Task { await home.create(board.instrument,withChart:true) }
                        }.disabled(home.creating)
                        ForEach(home.sessions.indices,id:\.self) { index in
                            let session = home.sessions[index]
                            row("带入已有讨论",session.text("name")) { home.bind(session.text("session_ref")) }
                                .disabled(home.creating)
                        }
                        if let notice = home.notice { hint(notice) }
                    case .conflict:
                        ForEach(conflicts.indices,id:\.self) { index in
                            let edit = conflicts[index]
                            let ref = edit.text("annotation_ref")
                            let remote = board.workspace.view.object("remote").object(ref)
                            hint("标注 \(ref.prefix(8)) · 本地基于版本 \(edit.int("expected_revision")) · 远端版本 \(remote.int("revision"))")
                            row("采用远端版本", conflictSummary(remote)) { resolve(ref, keep:false) }
                            row("保留本地修改", conflictSummary(edit)) { resolve(ref, keep:true) }
                        }
                        if conflicts.isEmpty { hint(board.workspace.syncLabel) }
                    default: EmptyView()
                    }
                }.padding(.top,8)
            }
        }
        .padding(.horizontal,18).padding(.top,15).buttonStyle(.plain)
        .presentationDragIndicator(.visible)
        .presentationDetents([.height(panel == .bind ? 245 : 316),.large])
        .presentationBackground(dark ? Color(white:0.13) : .white)
        .environment(\.colorScheme,dark ? .dark : .light)
    }

    private func conflictSummary(_ item: Object) -> String {
        guard !item.isEmpty else { return "版本不可用" }
        let mark = item.object("value").object("annotation")
        guard !mark.isEmpty else { return "删除标注" }
        if let price = mark["price"] as? String { return price }
        let range = [mark["start_ms"], mark["end_ms"]].compactMap { $0 as? Int }.map {
            Date(timeIntervalSince1970: Double($0) / 1000).formatted(date: .abbreviated, time: .shortened)
        }
        return range.joined(separator: "–")
    }

    private func resolve(_ ref: String, keep: Bool) {
        var args = ["annotation_ref":ref]
        if keep { args["op_id"] = UUID().uuidString.lowercased() }
        board.workspace.send([keep ? "keep_local" : "accept_remote":args])
        if board.selected == ref { board.clearSelection() }
        if conflicts.isEmpty { home.panel = nil }
    }
    private func hint(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(.secondary).padding(.vertical,6)
    }
    private func period(_ key: String, _ label: String) -> some View {
        row(label,board.interval == key ? "当前" : "") {
            board.changeMarket(board.instrument,key)
            home.panel = nil
        }
    }
    private func row(_ label: String, _ detail: String = "", action: @escaping () -> Void) -> some View {
        VStack(spacing:0) {
            Divider()
            Button(action:action) {
                HStack {
                    Text(label).font(.system(size:15)).layoutPriority(1)
                    Spacer()
                    Text(detail).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                    Image(systemName:"chevron.right").font(.caption2).foregroundStyle(.secondary)
                }.frame(minHeight:51).contentShape(Rectangle())
            }
        }
    }
    private func grid<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        LazyVGrid(columns:[GridItem(.flexible()),GridItem(.flexible())],spacing:10,content:content)
    }
    private func tool(_ label: String, _ image: String, _ key: String) -> some View {
        card(label,image) {
            board.cancelDrawing()
            board.notice = nil
            board.tool = key
        }
    }
    private func card(_ label: String, _ image: String, action: @escaping () -> Void) -> some View {
        Button { home.panel = nil; action() } label: {
            VStack(spacing:9) {
                Image(systemName:image).font(.title2)
                Text(label).font(.subheadline)
            }.frame(maxWidth:.infinity,minHeight:84).background(.primary.opacity(0.07),in:RoundedRectangle(cornerRadius:16))
        }
    }
}
