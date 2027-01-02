import Foundation

/// Executes one HTTP effect at a time. Rust owns the queue, receipts and local transaction.
@MainActor @Observable
final class Workspace {
    let core: Core
    let id: String
    let runtime: Runtime
    private(set) var view: Object = [:]
    private(set) var revision = 0
    private(set) var opened = false
    private var request: Task<Void, Never>?
    private var epoch = 0
    var failure: String?
    var pending: [Object] { view.rows("pending") }
    var online: Bool { view.text("connection") == "online" }
    var syncLabel: String {
        if let failure { return failure }
        if view.text("access") == "denied" { return "不可访问" }
        if let edit = pending.first {
            switch edit.text("status") {
            case "conflict": return "版本冲突"
            case "unsaved": return "未保存"
            case "rejected": return "提交被拒绝"
            case "checking": return "核对中"
            default: return "本地已保存，待同步"
            }
        }
        if online && view["caught_up"] as? Bool == true { return "已同步" }
        return opened ? "等待同步" : ""
    }
    var reminders: [String] {
        view.object("watches").flatMap { key, rows in
            guard let list = rows as? [Object] else { return [String]() }
            let price = view.object("visible").object(key).object("annotation").text("price")
            return list.map { watch in
                let name = watch.text("name"), level = watch.text("price")
                let condition = watch.text("status") == "active" ? "按 \(level) 生效" : "\(level) · \(watch.text("status"))"
                return !price.isEmpty && price != level ? "线已移至 \(price)，\(name) 仍\(condition)" : "\(name) · \(condition)"
            }
        }
    }
    init(_ core: Core, _ id: String, _ runtime: Runtime) {
        self.core = core
        self.id = id
        self.runtime = runtime
    }
    func open() throws {
        guard !opened else { return }
        guard id.isEmpty || UUID(uuidString: id) != nil else { throw CoreError.invalidResponse }
        let root = URL.applicationSupportDirectory.appending(path: core.instance, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appending(path: "workspace.sqlite")
        #if targetEnvironment(simulator) && DEBUG
        let device = "ios-17"
        #else
        let device = "ios"
        #endif
        let subject = "operator"
        let result: Object
        if id.isEmpty {
            result = try runtime.apply(["type":"workspace_open_local", "path":file.path, "device":device, "subject":subject])
        } else {
            let scope = ["device":device, "subject":subject, "session_ref":id.lowercased()]
            result = try runtime.apply(["type":"workspace_open", "path":file.path, "scope":scope])
        }
        receive(result)
        if let error = result["error"] as? String { throw RuntimeError(code:error) }
        opened = true
    }
    func link(_ submission: Object) -> String? {
        let event = submission.text("event_ref")
        let annotations = submission.rows("annotations")
        guard let refs = submission["annotation_refs"] as? [String], UUID(uuidString: event) != nil else {
            return CoreError.invalidResponse.localizedDescription
        }
        var issue: String?
        for (index, ref) in refs.enumerated() {
            guard UUID(uuidString: ref) != nil, annotations.indices.contains(index) else { continue }
            let source: Object = ["event_ref":event, "annotation_index":index]
            do {
                let output = try runtime.apply(["type":"workspace_link", "op_id":UUID().uuidString.lowercased(),
                                                "annotation_ref":ref, "event_ref":event, "annotation_index":index,
                                                "annotation":annotations[index]])
                receive(output)
                if !(output["error"] is String) { send(["read_watches":source]) }
            } catch let error as RuntimeError where error.code == "stale_annotation" {
                failure = "标注已变化，未关联原消息"
            } catch { failure = error.localizedDescription }
            issue = issue ?? failure
        }
        return issue
    }
    func send(_ event: Any) {
        guard opened else { return }
        do { receive(try runtime.apply(["type":"workspace", "event":event])) }
        catch { failure = error.localizedDescription }
    }
    func suspend() {
        epoch += 1
        request?.cancel()
        send("suspend")
    }
    func revoke() {
        epoch += 1
        request?.cancel()
        send("revoked")
        view = [:]
        failure = "不可访问"
    }
    func receive(_ output: Object) {
        if let projection = output["view"] as? Object {
            view = projection
            revision += 1
            switch output["error"] as? String {
            case "save_failed", "concurrent_write": failure = "未保存"
            case "unavailable": failure = "不可访问"
            case .some: failure = "修改未完成"
            case nil: failure = nil
            }
            if projection.text("access") == "denied" {
                request?.cancel()
                epoch += 1
                return
            }
        }
        guard let effect = output["effect"] as? Object else { return }
        let generation = epoch
        request = Task { [weak self] in
            guard let self, generation == epoch, !Task.isCancelled else { return }
            let key = effect["idempotency_key"] as? String
            let payload = (effect["body"] as? String).map { Data($0.utf8) }
            let path = effect.text("path")
            let response = try? await core.transfer(path, payload: payload, key: key)
            guard !Task.isCancelled, generation == epoch else { return }
            let status = response?.0 ?? 0
            let body = String(decoding: response?.1 ?? Data(), as: UTF8.self)
            let event: Object = ["type":"workspace_response", "sequence":effect.int("sequence"),
                                 "request_id":effect.text("request_id"), "status":status, "body":body]
            do { receive(try runtime.apply(event)) }
            catch { failure = error.localizedDescription }
            if status == 401 || status == 403 {
                revoke()
                NotificationCenter.default.post(name: Notification.Name("HrafnAccessLost"), object:nil)
            }
        }
    }
}
