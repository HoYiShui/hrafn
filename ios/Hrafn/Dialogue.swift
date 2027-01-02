import Foundation
import Observation

@MainActor @Observable
final class Dialogue {
    private let core: Core
    let id: String
    let personal: Bool
    private var scope: String { personal ? "personal:\(id)" : "session:\(id)" }
    private var session: String { "/sessions/\(id)" }
    private let file: URL
    var text = "" { didSet { if text != oldValue { saveEdit() } } }
    weak var workspace: Workspace?
    private var discussion: Object?
    private(set) var annotationRefs: [String] = []
    var attachment: Object? {
        get { discussion }
        set { attach(newValue, annotationRefs: []) }
    }
    func attach(_ discussion: Object?, annotationRefs: [String]) {
        self.discussion = discussion
        self.annotationRefs = annotationRefs
        saveEdit()
    }
    var error: String?
    private(set) var busy = false
    private(set) var messages: [Object] = []
    private(set) var pending: [Object] = []
    private(set) var activity: [String: Object] = [:]
    private(set) var hasEarlier = false
    private var pages = 1
    private var bindingEpoch: String?
    private var online = false
    private(set) var revision = UUID().uuidString
    private var recoveryKeys: [String: String] = [:]
    private var restoring = false
    private var revoked = false
    private var generation = 0
    private var refresh = true
    private var observation = 0
    private var runtime = Runtime()
    private var target: Object? {
        guard online, !personal, !revoked else { return nil }
        return messages.last { activity[$0.text("event_ref")]?["can_stop"] as? Bool == true }
    }
    func canStop(_ row: Object) -> Bool {
        target?.text("event_ref") == row.text("event_ref")
    }
    var canSteer: Bool { target != nil && attachment == nil && !busy }
    var positionKey: String { file.lastPathComponent + ".position" }

    init(core: Core, id: String, personal: Bool) {
        self.core = core
        self.id = id
        self.personal = personal
        file = URL.applicationSupportDirectory.appending(path: "dialogue-\(core.instance)-\(personal)-\(UUID(uuidString: id)?.uuidString ?? "invalid").json")
        guard UUID(uuidString: id) != nil else { revoked = true; error = "无法核对会话"; return }
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        do {
            guard let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? Object else { throw CoreError.invalidResponse }
            restoring = true
            text = saved.text("text")
            attach(saved["discussion"] as? Object, annotationRefs: saved["annotation_refs"] as? [String] ?? [])
            pending = saved.rows("pending")
            submitted = saved.rows("submitted")
            recoveryKeys = saved["recovery"] as? [String: String] ?? [:]
            revision = saved.text("revision")
            restoring = false
        } catch { self.error = "无法读取本机草稿" }
    }

    private func saveEdit() {
        guard !restoring else { return }
        revision = UUID().uuidString
        save()
    }

    // Only user input and request identities persist. Never cache authorized results.
    @discardableResult private func save() -> Bool {
        var saved: Object = ["text": text, "pending": pending, "revision": revision, "recovery": recoveryKeys]
        saved["discussion"] = attachment
        saved["annotation_refs"] = annotationRefs
        saved["submitted"] = submitted
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONSerialization.data(withJSONObject: saved).write(to: file, options: [.atomic, .completeFileProtection])
            return true
        } catch { self.error = "草稿未保存，请检查本机存储"; return false }
    }

    // Keep the frozen input until the session workspace can take it, even on a chat-only launch.
    private var submitted: [Object] = []

    private func linkSubmitted() {
        guard !submitted.isEmpty, !revoked, let workspace, workspace.id == id, workspace.online else { return }
        for submission in submitted {
            if let issue = workspace.link(submission) { error = "消息已受理，\(issue)" }
        }
        submitted.removeAll()
    }

    private func accept(_ item: Object, event: String) {
        guard pending.contains(where: { $0.text("key") == item.text("key") }) else { return }
        pending.removeAll { $0.text("key") == item.text("key") }
        if error == "发送待核对" { error = nil }
        if !personal, let refs = item["annotation_refs"] as? [String], refs.contains(where: { UUID(uuidString: $0) != nil }) {
            let annotations = item.object("body").object("discussion").rows("annotations")
            submitted.append(["event_ref": event, "annotation_refs": refs, "annotations": annotations])
            linkSubmitted()
        }
        if revision == item.text("revision") {
            restoring = true
            text = ""
            attachment = nil
            revision = UUID().uuidString
            restoring = false
        }
        save()
    }

    func revoke() {
        guard !revoked else { return }
        revoked = true
        generation += 1
        online = false
        messages = []
        activity = [:]
        runtime = Runtime()
        submitted.removeAll()
        if attachment != nil { attachment = nil } else { save() }
        error = "授权已失效"
    }

    private func request(_ path: String, body: Object? = nil, key: String? = nil) async throws -> Object {
        guard !revoked else { throw CancellationError() }
        do {
            let output = try await core.request(path, body: body, key: key)
            guard !revoked else { throw CancellationError() }
            return output
        } catch CoreError.http(let status) where status == 401 || status == 403 {
            revoke()
            NotificationCenter.default.post(name: Notification.Name("HrafnAccessLost"), object: nil)
            throw CancellationError()
        }
    }

    func send(steer: Bool) async {
        guard !busy, !revoked, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        if let item = pending.first(where: { $0.text("revision") == revision }) {
            guard steer == (item.object("body")["steer_event_ref"] != nil) else { error = "请先核对原发送"; return }
            await retry(item)
            return
        }
        var body: Object = ["text": text]
        if steer {
            guard canSteer, let target else { error = "当前无法插话，草稿已保留"; return }
            body["steer_event_ref"] = target.text("event_ref")
        }
        body["discussion"] = attachment
        let item: Object = ["key": UUID().uuidString.lowercased(), "revision": revision, "body": body,
                            "annotation_refs": annotationRefs]
        pending.append(item)
        guard save() else { pending.removeLast(); return }
        await submit(item, retrying: false)
    }

    func retry(_ item: Object) async {
        guard !busy, pending.contains(where: { $0.text("key") == item.text("key") }) else { return }
        await submit(item, retrying: true)
    }

    private func acceptedEvent(_ receipt: Object) throws -> String {
        guard receipt.text("kind") == "accepted", !receipt.text("event_ref").isEmpty else { throw CoreError.invalidResponse }
        return receipt.text("event_ref")
    }

    private func readReceipt(_ item: Object) async throws -> String? {
        do {
            let receipt = try await request("/receipts/\(item.text("key"))?scope=\(scope)")
            return try acceptedEvent(receipt)
        } catch CoreError.http(404) { return nil }
    }

    private func verifySources(_ item: Object) async throws -> Bool {
        let adjustments = item.object("body").object("discussion").rows("adjustments")
        guard !adjustments.isEmpty else { return true }
        guard let workspace, workspace.id == id, let refs = item["annotation_refs"] as? [String] else { return false }
        try await readHistory(generation)
        guard !revoked, workspace.online else { return false }
        return adjustments.allSatisfy { source in
            let index = source.int("annotation_index")
            return refs.indices.contains(index) && AgentDrawing.sourceStatus(refs[index], source: source,
                workspace: workspace, messages: messages) == "exact"
        }
    }

    private func submit(_ item: Object, retrying: Bool) async {
        busy = true
        error = nil
        defer { busy = false; refresh = true }
        do {
            if retrying, let event = try await readReceipt(item) { accept(item, event: event); return }
            guard try await verifySources(item) else {
                pending.removeAll { $0.text("key") == item.text("key") }
                error = "原稿已变更或暂时无法核实，请重新查看原稿。草稿已保留"
                save()
                return
            }
            guard pending.contains(where: { $0.text("key") == item.text("key") }) else { return }
            let receipt = try await request("/messages?scope=\(scope)", body: item.object("body"), key: item.text("key"))
            accept(item, event: try acceptedEvent(receipt))
        } catch CoreError.http(let status) where [400, 404, 409, 413].contains(status) {
            guard pending.contains(where: { $0.text("key") == item.text("key") }) else { return }
            if revision == item.text("revision") {
                pending.removeAll { $0.text("key") == item.text("key") }
            } else if let index = pending.firstIndex(where: { $0.text("key") == item.text("key") }) {
                pending[index]["rejected"] = true
            }
            error = CoreError.http(status).localizedDescription + "，发送未受理"
            save()
        } catch {
            if !revoked, pending.contains(where: { $0.text("key") == item.text("key") }) { self.error = "发送待核对" }
        }
    }

    func restoreDraft(_ item: Object) {
        guard !busy, text.isEmpty, attachment == nil, item["rejected"] as? Bool == true else { return }
        pending.removeAll { $0.text("key") == item.text("key") }
        restoring = true
        text = item.object("body").text("text")
        attach(item.object("body")["discussion"] as? Object, annotationRefs: item["annotation_refs"] as? [String] ?? [])
        restoring = false
        saveEdit()
    }

    #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
    func readOriginalForTests() async -> String {
        do {
            try await readHistory(generation)
            return "已读取消息"
        } catch is CancellationError {
            return revoked && messages.isEmpty && attachment == nil ? "旧响应已隔离" : "读取已取消"
        } catch { return error.localizedDescription }
    }
    #endif

    func loadEarlier() { pages += 1; refresh = true }

    private func readHistory(_ current: Int) async throws {
        let path = personal ? "/personal/messages?conversation=\(id)&limit=50" : "\(session)/messages?limit=50"
        var rows: [Object] = []
        var before: Int?
        var epoch: String?
        for index in 0..<pages {
            let page = try await request(path + (before.map { "&before=\($0)" } ?? ""))
            guard current == generation else { throw CancellationError() }
            guard page.text("session_ref") == id, let batch = page["messages"] as? [Object],
                  batch.allSatisfy({ $0.text("session_ref") == id && !$0.text("event_ref").isEmpty }),
                  index == 0 || epoch == page["binding_epoch"] as? String else {
                messages = []; activity = [:]; throw CoreError.invalidResponse
            }
            epoch = page["binding_epoch"] as? String
            rows.insert(contentsOf: batch, at: 0)
            before = page["next_before"] as? Int
            if before == nil { break }
        }
        if epoch != bindingEpoch {
            bindingEpoch = epoch
            activity = [:]
            runtime = Runtime()
        }
        // A history page can observe completion before the next progress read.
        // Fetch that final event log even if history now says no_reply.
        let unfinished = Set(messages.filter { ["received", "pending"].contains($0.object("result").text("state")) }.map { $0.text("event_ref") })
        var seen = Set<String>()
        messages = rows.filter { seen.insert($0.text("event_ref")).inserted }
        for row in messages {
            let event = row.text("event_ref")
            let state = row.object("result").text("state")
            if state == "unavailable" || (unfinished.contains(event) && !["received", "pending"].contains(state)) {
                activity[event] = nil
            }
        }
        hasEarlier = before != nil
        for item in pending {
            if let row = messages.first(where: { $0.text("origin") != "telegram" && $0.text("request_id") == item.text("key") }) {
                accept(item, event: row.text("event_ref"))
            }
        }
        activity = activity.filter { seen.contains($0.key) }
    }

    private func readResult(_ row: Object, current: Int) async throws {
        let event = row.text("event_ref")
        observation += 1
        do {
            let result = try await request("/results/\(row.text("request_id"))?scope=\(scope)&progress=1")
            guard current == generation, !refresh else { return }
            guard result.text("event_ref") == event else { throw CoreError.invalidResponse }
            var input = result
            input["type"] = "progress"
            input["session_ref"] = id
            input["request_id"] = row.text("request_id")
            input["observation"] = observation
            var projection = try runtime.apply(input)
            guard projection["applied"] as? Bool == true else { return }
            projection.removeValue(forKey: "observation")
            if !NSDictionary(dictionary: projection).isEqual(to: activity[event] ?? [:]) {
                activity[event] = projection
            }
            var answer = result
            answer.removeValue(forKey: "progress")
            answer.removeValue(forKey: "kind")
            answer.removeValue(forKey: "event_ref")
            answer.removeValue(forKey: "schema_version")
            answer["state"] = projection["state"]
            answer["text"] = projection["text"] as? String
            if !NSDictionary(dictionary: answer).isEqual(to: row.object("result")),
               let index = messages.firstIndex(where: { $0.text("event_ref") == event }) {
                messages[index]["result"] = answer
            }
        } catch CoreError.http(404) {
            guard current == generation, !refresh else { return }
            activity[event] = nil
            if let index = messages.firstIndex(where: { $0.text("event_ref") == event }) {
                messages[index]["result"] = ["state": "unavailable"]
            }
        }
    }

    func follow() async {
        generation += 1
        let current = generation
        online = false
        defer { if generation == current { online = false } }
        refresh = true
        activity = [:]
        messages = []
        runtime = Runtime()
        var nextRead = Date.distantPast
        var disconnected = false
        while !Task.isCancelled && !revoked && current == generation {
            do {
                if refresh || Date() >= nextRead {
                    refresh = false
                    for item in pending where !busy && item["rejected"] == nil {
                        if let event = try await readReceipt(item), current == generation { accept(item, event: event); refresh = true }
                    }
                    try await readHistory(current)
                    if !submitted.isEmpty, current == generation, !Task.isCancelled,
                       let workspace, workspace.id == id, !workspace.online, workspace.view.text("access") != "denied" {
                        do {
                            try workspace.open()
                            if workspace.view["suspended"] as? Bool == true { workspace.send("resume") }
                            workspace.send("authorized")
                            workspace.send("connect")
                        } catch { self.error = "消息已受理，工作区暂时无法打开" }
                    }
                    nextRead = Date().addingTimeInterval(4)
                }
                if !submitted.isEmpty, workspace?.online == true, current == generation {
                    linkSubmitted()
                    save()
                }
                var following = false
                var historical: Object?
                for row in messages.reversed() where row.text("origin") != "telegram" {
                    guard current == generation else { return }
                    if refresh { break }
                    let progress = activity[row.text("event_ref")]
                    let state = row.object("result").text("state")
                    let active = progress?["should_follow"] as? Bool ?? (progress?["events_pending"] as? Bool == true)
                    if active || ["received", "pending"].contains(state) {
                        try await readResult(row, current: current)
                        following = true
                    } else if progress == nil && state != "unavailable" && historical == nil {
                        historical = row
                    }
                }
                if !refresh, let historical { try await readResult(historical, current: current) }
                guard current == generation else { return }
                online = true
                if disconnected { error = nil; disconnected = false }
                try await Task.sleep(for: .milliseconds(following ? 90 : 250))
            } catch {
                guard !Task.isCancelled, !revoked, current == generation else { return }
                disconnected = true
                online = false
                self.error = (error as? CoreError)?.localizedDescription ?? "正在重新连接…"
                if case CoreError.http(404) = error { messages = []; activity = [:] }
                refresh = true
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    func stop(_ row: Object) async {
        let event = row.text("event_ref")
        guard !busy, target?.text("event_ref") == event else { return }
        busy = true
        defer { busy = false; refresh = true; activity[event] = nil }
        do {
            let receipt = try await request("\(session)/messages/stop", body: ["request_id": row.text("request_id"), "event_ref": event])
            guard receipt.text("kind") == "stop_generation", receipt.text("session_ref") == id,
                  receipt.text("request_id") == row.text("request_id"), receipt.text("event_ref") == event,
                  ["inactive", "stopped"].contains(receipt.text("state")) else { throw CoreError.invalidResponse }
        } catch { if !revoked { self.error = "停止结果待核对" } }
    }

    func recovery(_ row: Object) -> Object? {
        let action = row.object("result").object("text_recovery")
        guard !personal, !revoked, row.text("origin") != "telegram", action.count == 2,
              action.text("input_ref") == row.text("event_ref"), ["withdraw_text", "finish_text"].contains(action.text("kind")) else { return nil }
        return action
    }

    func resolve(_ row: Object) async {
        let event = row.text("event_ref")
        guard !busy, let action = recovery(row), let latest = messages.first(where: { $0.text("event_ref") == event }),
              recovery(latest)?.text("kind") == action.text("kind") else { return }
        let identity = event + action.text("kind")
        let key = recoveryKeys[identity] ?? UUID().uuidString.lowercased()
        recoveryKeys[identity] = key
        guard save() else { return }
        busy = true
        defer { busy = false; refresh = true; activity[event] = nil }
        do {
            let receipt = try await request(session, body: action, key: key)
            let withdraw = action.text("kind") == "withdraw_text"
            if receipt.text("state") == "refused" { error = "处置被拒绝，请重新核对" }
            else if receipt.text("state") != (withdraw ? "withdrawn" : "finished") || receipt.text(withdraw ? "withdrawn_input_ref" : "finished_input_ref") != event {
                throw CoreError.invalidResponse
            }
            recoveryKeys[identity] = nil
            save()
        } catch { if !revoked { self.error = "处置结果待核对" } }
    }
}
