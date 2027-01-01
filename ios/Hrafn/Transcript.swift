import SwiftUI

@MainActor
struct Transcript: View {
    let dialogue: Dialogue
    let onOpen: (Object) -> Void
    @State private var position: String?

    var body: some View {
        ScrollView {
            if dialogue.hasEarlier { Button("加载更早消息") { dialogue.loadEarlier() } }
            LazyVStack(spacing: 20) {
                ForEach(dialogue.messages, id: \.messageID) { row in
                    message(row)
                }
                ForEach(dialogue.pending, id: \.submissionID) { item in
                    VStack(alignment: .trailing, spacing: 6) {
                        Text(item.object("body").text("text"))
                        if item["rejected"] as? Bool == true {
                            Button("未受理 · 恢复到空草稿") { dialogue.restoreDraft(item) }
                                .disabled(dialogue.busy || !dialogue.text.isEmpty || dialogue.attachment != nil)
                        } else if dialogue.busy { ProgressView() }
                        else {
                            Button("待核对 · 查回并重试") { Task { await dialogue.retry(item) } }
                                .font(.footnote)
                        }
                    }.frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
            .scrollTargetLayout()
            .padding(.horizontal, 16).padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .defaultScrollAnchor(.bottom)
        .scrollPosition(id: $position, anchor: .bottom)
        .onChange(of: dialogue.messages.last?.messageID, initial: true) { previous, latest in
            guard let latest else { return }
            if previous == nil, let saved = UserDefaults.standard.string(forKey: dialogue.positionKey),
               dialogue.messages.contains(where: { $0.messageID == saved }) { position = saved }
            else if position == previous || position == nil { position = latest }
        }
        .onChange(of: position) { _, value in
            if let value { UserDefaults.standard.set(value, forKey: dialogue.positionKey) }
        }
    }

    private func message(_ row: Object) -> some View {
        let result = row.object("result")
        let discussion = row.object("discussion")
        let progress = dialogue.activity[row.messageID] ?? [:]
        let date = Date(timeIntervalSince1970: Double(row.int("received_at_ms")) / 1000)
        return VStack(alignment: .leading, spacing: 12) {
            Text(date.formatted(date: .abbreviated, time: .shortened))
                .font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
            HStack {
                Spacer(minLength: 30)
                VStack(alignment: .leading, spacing: 6) {
                    if row.text("origin") == "telegram" { Text("Telegram").font(.caption).foregroundStyle(.secondary) }
                    if !discussion.isEmpty {
                        Button { onOpen(row) } label: {
                            Label("\(discussion.text("instrument")) · \(discussion.text("interval")) · 查看原图", systemImage: "chart.xyaxis.line")
                        }.font(.subheadline)
                    }
                    Text(row.text("text")).textSelection(.enabled)
                }
                .padding(.vertical, 11).padding(.horizontal, 15)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20))
            }
            if !progress.rows("tools").isEmpty || !progress.rows("events").isEmpty {
                ActivityLog(progress: progress, messages: dialogue.messages)
            }
            reply(row, result: result, progress: progress)
            if discussion.isEmpty && !row.object("chart_context").isEmpty {
                Button { onOpen(row) } label: { Label("查看历史图表", systemImage: "chart.xyaxis.line") }
            }
            if !dialogue.personal && result.text("state") == "reply" {
                ForEach(result.rows("chart_drawings"), id: \.drawingVersion) { drawing in
                    if drawing["removed"] as? Bool == false {
                        Button {
                            var target = row
                            target["agent_drawing"] = drawing
                            onOpen(target)
                        } label: {
                            Label("渡鸦原稿 · \(drawing.text("instrument")) \(drawing.text("interval")) · \(drawing.text("label")) · v\(drawing.int("revision"))", systemImage: "chart.xyaxis.line")
                        }.accessibilityIdentifier("agentOriginal.\(drawing.drawingVersion)")
                    } else {
                        Text("原稿已移除").foregroundStyle(.secondary)
                    }
                }
            }
        }.font(.callout).lineSpacing(4).frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func reply(_ row: Object, result: Object, progress: Object) -> some View {
        let state = result.text("state")
        if state == "reply" {
            Text(result.text("text")).textSelection(.enabled).accessibilityIdentifier("agentReply")
        } else if state == "pending" || state == "received" {
            let preview = progress.object("preview").text("text")
            if !preview.isEmpty { Text(preview).textSelection(.enabled) }
            HStack {
                ProgressView().controlSize(.small)
                Text(state == "received" ? "已收件" : "生成中")
                    .font(.footnote).foregroundStyle(.secondary)
                Spacer()
                if dialogue.canStop(row) {
                    Button("停止生成") { Task { await dialogue.stop(row) } }.disabled(dialogue.busy)
                }
            }
        } else {
            let labels = ["failed": "生成失败", "stopped": "已停止", "no_reply": "无正文回复", "withdrawn": "已撤回"]
            Text(labels[progress.text("state") == "withdrawn" ? "withdrawn" : state] ?? "结果暂不可用")
                .foregroundStyle(.secondary)
        }
        if progress["events_pending"] as? Bool == true { Text("正在核对后续事件…").font(.footnote) }
        if !result.text("notice").isEmpty { Text(result.text("notice")).font(.footnote).foregroundStyle(.secondary) }
        if let action = dialogue.recovery(row) {
            Button(action.text("kind") == "withdraw_text" ? "撤回前序文本" : "保留已有结果并结束") {
                Task { await dialogue.resolve(row) }
            }.disabled(dialogue.busy)
        } else if !result.object("text_recovery").isEmpty { Text("当前无法处置这条输入").font(.footnote) }
    }
}

private extension Dictionary where Key == String, Value == Any {
    var messageID: String { text("event_ref") }
    var submissionID: String { text("key") }
    var toolID: String { text("tool_call_ref") }
    var sequence: Int { int("seq") }
}

private struct ActivityLog: View {
    let progress: Object
    let messages: [Object]
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(progress.rows("tools"), id: \.toolID) { tool in
                Label(tool.text("label") + " · " + status(tool), systemImage: "wrench.and.screwdriver")
            }
            ForEach(progress.rows("events"), id: \.sequence) { event in
                let date = Date(timeIntervalSince1970: Double(event.int("at_ms")) / 1000)
                if let title = title(event) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(date, format: .dateTime.hour().minute().second()).monospacedDigit()
                        Text(title)
                    }
                }
            }
        }.font(.footnote).foregroundStyle(.secondary)
    }

    private func status(_ tool: Object) -> String {
        let status = tool.text("status")
        if tool.text("result_code") == "source_unavailable" || status == "source_unavailable" { return "数据源不可用" }
        return ["running": "执行中", "succeeded": "已完成", "failed": "执行失败", "response_lost": "回执丢失"][status] ?? "结束未核实"
    }

    private func title(_ event: Object) -> String? {
        let tool = progress.rows("tools").first { $0.toolID == event.toolID }
        let label = tool?.text("label") ?? event.text("label")
        switch event.text("kind") {
        case "tool_started": return "开始 · " + label
        case "tool_finished": return "结束 · " + label
        case "tool_skipped": return label.isEmpty ? "已跳过未启动的工具" : "跳过 · " + label
        case "auto_continue": return "自动接续"
        case "retry": return "重试"
        case "steered":
            if let next = messages.first(where: { $0.messageID == event.text("next_reply_ref") }) {
                return "已接续插话 · " + String(next.text("text").prefix(32))
            }
            return "已接续插话"
        default: return nil
        }
    }
}
