import SwiftUI

extension Dictionary where Key == String, Value == Any {
    var drawingVersion: String { "\(text("drawing_ref")).\(int("revision"))" }
}

enum AgentDrawing {
    static func history(_ row: Object) -> Object? {
        var snapshot = row.object("discussion")
        let context = row.object("chart_context")
        let result = row.object("result")
        let firstDrawing = snapshot.isEmpty && context.isEmpty && result.text("state") == "reply"
            ? result.rows("chart_drawings").first { $0["removed"] as? Bool == false } : nil
        if let drawing = row["agent_drawing"] as? Object ?? firstDrawing {
            guard drawing["removed"] as? Bool == false, drawing.int("revision") > 0,
                  UUID(uuidString: drawing.text("drawing_ref")) != nil,
                  let annotation = drawing["annotation"] as? Object else { return nil }
            snapshot = ["instrument":drawing.text("instrument"), "interval":drawing.text("interval"),
                        "as_of_ms":drawing.int("as_of_ms"), "annotations":[annotation], "agent_drawing":drawing,
                        "event_ref":row.text("event_ref")]
        } else if snapshot.isEmpty { snapshot = context }
        guard !snapshot.text("instrument").isEmpty, !snapshot.text("interval").isEmpty,
              snapshot.int("as_of_ms") > 0 else { return nil }
        if context.text("instrument") == snapshot.text("instrument"), context.text("interval") == snapshot.text("interval"),
           context.int("as_of_ms") == snapshot.int("as_of_ms") { snapshot["chart_context"] = context }
        return snapshot
    }

    // History pages are oldest first. A removed revision supersedes earlier drawings too.
    static func latest(_ ref: String, in messages: [Object]) -> Object? {
        for row in messages.reversed() where row.object("result").text("state") == "reply" {
            if let drawing = row.object("result").rows("chart_drawings").last(where: { $0.text("drawing_ref") == ref }) {
                return drawing
            }
        }
        return nil
    }

    @MainActor static func sourceStatus(_ key: String, source: Object, workspace: Workspace, messages: [Object]) -> String {
        let stored = workspace.view.object("visible").object(key).object("source")
        guard !stored.isEmpty else { return "unverified" }
        guard stored.drawingVersion == source.drawingVersion else { return "changed" }
        var read: Any = "unverified"
        if let current = latest(source.text("drawing_ref"), in: messages) {
            if current["removed"] as? Bool == true { read = "unavailable" }
            else if current["removed"] as? Bool == false {
                read = ["current":["drawing_ref":current.text("drawing_ref"), "revision":current.int("revision")] as Object]
            }
        }
        do {
            let output = try workspace.runtime.apply(["type":"workspace_source_status", "annotation_ref":key, "read":read])
            workspace.receive(output)
            return output.text("source_status")
        } catch { return "unverified" }
    }
}

@MainActor
struct AgentDrawingControls: View {
    let board: Board
    let home: Home
    @State private var copyQuery: String?
    @State private var status = "unverified"

    private var original: Object { board.referenced.object("agent_drawing") }
    private var messages: [Object] { home.dialogues[board.id]?.messages ?? [] }
    private var current: Object? { AgentDrawing.latest(original.text("drawing_ref"), in: messages) }
    private var originalUnavailable: Bool {
        guard !original.isEmpty, let row = messages.first(where: { $0.text("event_ref") == board.referenced.text("event_ref") }) else { return false }
        let result = row.object("result")
        return result.text("state") != "reply" || !result.rows("chart_drawings").contains {
            NSDictionary(dictionary: $0).isEqual(to: original)
        }
    }
    private var canCopy: Bool {
        guard let current, home.active, home.board === board, !originalUnavailable else { return false }
        return current["removed"] as? Bool == false && NSDictionary(dictionary: current).isEqual(to: original)
    }

    var body: some View {
        VStack(spacing: 0) {
            if board.history != nil && !original.isEmpty {
                HStack {
                    Text("渡鸦原稿 v\(original.int("revision")) · 只读 · \(original.text("label"))").lineLimit(1)
                        .accessibilityIdentifier("agentHistory.\(original.drawingVersion)")
                        .accessibilityValue(original.object("annotation").text("price"))
                    Spacer()
                    if canCopy {
                        Button("调整副本") {
                            board.locate(original.text("instrument"), original.text("interval"), nil)
                            copyQuery = board.query
                        }.disabled(!board.loaded || board.loading).foregroundStyle(.blue)
                    } else { Text(current == nil ? "来源未核实" : current?["removed"] as? Bool == true ? "来源不可访问" : "来源已变更") }
                }.padding(.horizontal, 12).frame(minHeight: 32)
            } else if board.history == nil, let key = board.selected,
                      let source = board.selection?.rows("adjustments").first,
                      let dialogue = home.dialogues[board.id] {
                let latest = AgentDrawing.latest(source.text("drawing_ref"), in: messages)
                HStack {
                    Text("调整副本 · v\(source.int("revision")) · \(statusLabel)")
                        .accessibilityIdentifier("agentCopy.\(key).\(source.drawingVersion)")
                        .accessibilityValue(board.selection?.rows("annotations").first?.text("price") ?? "")
                    Spacer()
                    if dialogue.attachment == nil {
                        Button("引用副本追问") {
                            status = AgentDrawing.sourceStatus(key, source: source, workspace: board.workspace, messages: messages)
                            guard status == "exact", let selection = board.selection, board.selected == key,
                                  dialogue.attachment == nil else { return }
                            dialogue.attach(selection, annotationRefs: [key])
                            home.go(.split(board.id))
                        }.disabled(status != "exact" || dialogue.busy || !home.active).foregroundStyle(.blue)
                    }
                }.padding(.horizontal, 12).frame(minHeight: 32)
                .onChange(of: [key, source.drawingVersion, latest?.drawingVersion ?? "", String(latest?["removed"] as? Bool == true),
                               board.workspace.view.object("visible").object(key).object("source").drawingVersion], initial: true) {
                    status = AgentDrawing.sourceStatus(key, source: source, workspace: board.workspace, messages: messages)
                }
            }
        }.font(.footnote)
        .onChange(of: originalUnavailable, initial: true) {
            if originalUnavailable {
                copyQuery = nil
                board.discardAgentOriginal()
            }
        }
        .onChange(of: board.loaded) {
            guard board.loaded, let query = copyQuery else { return }
            copyQuery = nil
            guard board.query == query, board.history == nil else { return }
            copyOriginal()
        }
        .onDisappear { copyQuery = nil }
    }

    private var statusLabel: String {
        switch status {
        case "exact": return "来源已核对"
        case "changed": return "来源已变更"
        case "inaccessible": return "来源不可访问"
        default: return "来源未核实"
        }
    }

    private func copyOriginal() {
        guard canCopy, board.workspace.opened else { board.notice = "无法核对原稿或工作区，未创建副本"; return }
        let key = UUID().uuidString.lowercased()
        do {
            let output = try board.live.apply(["type":"workspace_copy_agent", "op_id":UUID().uuidString.lowercased(),
                                               "annotation_ref":key, "drawing":original])
            board.workspace.receive(output)
            guard let value = board.workspace.view.object("visible")[key] as? Object,
                  value.object("source").drawingVersion == original.drawingVersion else {
                board.notice = board.workspace.failure ?? "未创建副本"
                return
            }
            board.selectAnnotation(key, annotation: value.object("annotation"))
            board.frame += 1
        } catch { board.notice = error.localizedDescription }
    }
}
