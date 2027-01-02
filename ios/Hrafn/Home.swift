import SwiftUI

enum Screen: Equatable {
    case personal, list, session(String), full(String), split(String)
    var key: String {
        switch self {
        case .full(let id), .split(let id), .session(let id): return id
        default: return ""
        }
    }
    var isFull: Bool { if case .full = self { return true }; return false }
    var isChart: Bool { if case .split = self { return true }; return isFull }
}

enum Panel: String, Identifiable {
    case options = "更多", create = "新建讨论", files = "资料", tools = "图表工具", draw = "画笔"
    case bind = "对图讨论", pair = "选择品种", interval = "周期", model = "模型与推理", conflict = "版本冲突"
    var id: String { rawValue }
}

@MainActor @Observable
final class Home {
    var core: Core?
    var personal = ""
    var sessions: [Object] = []
    var dialogues: [String: Dialogue] = [:]
    var boards: [String: Board] = [:]
    var stack = [Screen.personal]
    var tab = 0
    var returningWatch: String?
    var filter = "最近"
    var panel: Panel?
    var notice: String?
    var active = false
    var creating = false
    private var generation = 0
    var screen: Screen { stack.last ?? .personal }
    var id: String { screen == .personal ? personal : screen.key }
    var dialogue: Dialogue? { dialogues[id] }
    var board: Board? { boards[screen.key] }
    func name(_ key: String) -> String { sessions.first { $0.text("session_ref") == key }?.text("name") ?? "会话" }

    func connect() async {
        generation += 1
        let epoch = generation
        do {
            let client = try core ?? Core()
            let nav = try await client.request("/sessions?navigation=1")
            guard generation == epoch else { return }
            core = client
            sessions = nav.rows("sessions")
            personal = nav.object("personal").text("session_ref")
            let allowed = Set(sessions.map { $0.text("session_ref") } + [personal])
            for key in Array(dialogues.keys) where !allowed.contains(key) {
                dialogues.removeValue(forKey: key)?.revoke()
                boards.removeValue(forKey: key)?.workspace.revoke()
            }
            stack.removeAll { !$0.key.isEmpty && !allowed.contains($0.key) }
            if !personal.isEmpty { prepare(personal) }
            active = true
            notice = nil
        } catch CoreError.http(401), CoreError.http(403) { if generation == epoch { revoke() } }
        catch { if generation == epoch && !Task.isCancelled { notice = error.localizedDescription } }
    }
    func suspend() {
        generation += 1
        active = false
        for b in boards.values { b.suspend() }
    }
    func revoke() {
        suspend()
        for dialogue in dialogues.values { dialogue.revoke() }
        for board in boards.values { board.workspace.revoke() }
        panel = nil
        stack = [.personal]
        returningWatch = nil
        personal = ""
        core = nil
        sessions = []
        dialogues = [:]
        boards = [:]
        notice = "授权已失效，请重新连接"
    }
    private func prepare(_ key: String) {
        guard let core else { return }
        if !key.isEmpty && dialogues[key] == nil {
            dialogues[key] = Dialogue(core: core, id: key, personal: key == personal)
        }
        if boards[key] == nil && key != personal { boards[key] = Board(core: core, id: key) }
        dialogues[key]?.workspace = boards[key]?.workspace
    }
    func go(_ to: Screen) {
        panel = nil
        if to == .personal { stack = [.personal]; tab = 0; return }
        prepare(to.key)
        guard screen != to else { return }
        if let i = stack.firstIndex(of: to) {
            if to.isFull && screen == .split(to.key) { stack.remove(at: i) }
            else { stack.removeSubrange((i + 1)...); return }
        }
        stack.append(to)
    }
    func back() {
        panel = nil
        if stack.count > 1 { stack.removeLast() } else { tab = 0 }
    }
    func openChart(_ key: String, _ instrument: String, _ interval: String, _ cutoff: Int?, discussion: Object = [:]) {
        prepare(key)
        boards[key]?.locate(instrument, interval, cutoff, discussion)
        go(.split(key))
    }
    func openMessage(_ row: Object) {
        guard row["session_ref"] == nil || row.text("session_ref") == id,
              let snapshot = AgentDrawing.history(row) else { return }
        openChart(id, snapshot.text("instrument"), snapshot.text("interval"), snapshot.int("as_of_ms"), discussion: snapshot)
    }
    func bind(_ key: String) {
        guard !key.isEmpty, key != personal, sessions.contains(where: { $0.text("session_ref") == key }),
              let free = boards[""], free.prepareLocalBinding() else {
            notice = "未能带入标注，请检查本地保存状态和目标会话后重试"
            return
        }
        notice = nil
        prepare(key)
        boards[key]?.adopt(free)
        go(.split(key))
    }
    func create(_ instrument: String, withChart: Bool) async {
        guard let core, !creating else { return }
        if withChart && (boards[""]?.instrument != instrument || boards[""]?.prepareLocalBinding() != true) {
            notice = "标注尚未保存，请重试"
            return
        }
        creating = true
        defer { creating = false }
        let epoch = generation
        let store = UserDefaults.standard
        let slot = "create.\(core.instance).\(instrument)"
        let request = store.string(forKey: slot) ?? UUID().uuidString.lowercased()
        store.set(request, forKey: slot)
        let name = "\(instrument) · 新讨论"
        do {
            let result = try await core.request("/sessions", body: ["name":name], key: request)
            guard generation == epoch else { return }
            let key = result.text("session_ref")
            guard result.text("state") == "created", UUID(uuidString: key) != nil else { throw CoreError.invalidResponse }
            store.removeObject(forKey: slot)
            if !sessions.contains(where: { $0.text("session_ref") == key }) { sessions.insert(["session_ref":key, "name":name], at: 0) }
            prepare(key)
            boards[key]?.instrument = instrument
            if withChart {
                guard screen == .full(""), boards[""]?.instrument == instrument else { return }
                bind(key)
            } else { go(.session(key)) }
        } catch CoreError.http(401), CoreError.http(403) { if generation == epoch { revoke() } }
        catch { if generation == epoch { notice = "新建会话未确认，重试可核对原请求" } }
    }
}
