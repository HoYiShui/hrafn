import SwiftUI

@MainActor @Observable
final class Board {
    let core: Core
    let id: String
    let live = Runtime()
    let workspace: Workspace
    var history: Runtime?
    var runtime: Runtime { history ?? live }
    var instrument = "BTC"
    var interval = "15m"
    var cutoff: Int?
    var lastCutoff: Int?
    var ratio: CGFloat = 1 / 3
    var selection: Object?
    var tool: String?
    var firstPoint: CGPoint?
    var notice: String?
    var quote = ""
    var quality = ""
    var frame = 0
    var loading = true
    var loaded = false
    var layout: Object = [:]
    private var size = CGSize.zero
    private var generation = 0
    private var epoch = 0
    private var page: Object = [:]
    private(set) var referenced: Object = [:]
    var playing = false
    var lastClose: Int { candles.last?.int("close_time_ms") ?? 0 }
    var asOf: Int { page.int("as_of_ms") }
    private var savedLayout: Object = [:]
    private var liveMarket: (String,String)?
    private var local: [String:Object] = [:]
    private var imported: [String:Object] = [:]
    private var historyMarket: (String,String)?
    private var firstFrame: UInt64?
    var showVolume = false
    var monochrome = false
    var candles: [Object] { page.rows("candles") }
    private var chosen: String?
    private var standalone: Bool { id.isEmpty || !workspace.opened }
    var selected: String? { chosen }
    var query: String { "\(id)/\(instrument)/\(interval)/\(epoch)" }
    init(core: Core, id: String) {
        self.core = core
        self.id = id
        workspace = Workspace(core,id,live)
        if let s = UserDefaults.standard.string(forKey: "symbol.\(id)"), ["BTC","ETH","SOL"].contains(s) { instrument = s }
    }
    func suspend() { playing = false; workspace.suspend(); cancelDrawing() }
    func cancelDrawing() {
        tool = nil
        firstPoint = nil
        _ = try? runtime.apply(["type":"cancel"])
        frame += 1
    }
    func clearSelection() { selection = nil; chosen = nil }
    func locate(_ symbol: String, _ period: String, _ time: Int?, _ discussion: Object = [:]) {
        playing = false
        cancelDrawing()
        clearSelection()
        if let time {
            if history == nil {
                liveMarket = (instrument,interval)
                if loaded { savedLayout = layout }
            }
            history = Runtime()
            referenced = discussion
            historyMarket = (symbol,period)
            lastCutoff = time
        } else {
            if liveMarket?.0 != symbol || liveMarket?.1 != period { savedLayout = [:] }
            history = nil
            liveMarket = nil
        }
        instrument = symbol
        interval = period
        cutoff = time
        loaded = false
        epoch += 1
    }
    func exitHistory() {
        if let liveMarket { locate(liveMarket.0,liveMarket.1,nil) }
    }
    func toggleHistory() {
        guard let historyMarket, let lastCutoff else { return }
        if history == nil {
            locate(historyMarket.0,historyMarket.1,lastCutoff,referenced)
        } else if referenced.isEmpty {
            // Watch's latest quote belongs to the event market, even across symbols.
            locate(historyMarket.0,historyMarket.1,nil)
        } else { exitHistory() }
    }
    func stepReplay(backward: Bool = false) async {
        guard history != nil, loaded, !loading, let cutoff, let bar = candles.last else { return }
        let open = bar.int("open_time_ms"), duration = lastClose - open
        guard duration > 0, lastClose == cutoff - cutoff % duration else {
            playing = false
            notice = "行情有缺口 · 已暂停"
            return
        }
        await load(replayTo: backward ? open : lastClose + duration)
    }
    func adopt(_ other: Board) {
        locate(other.instrument,other.interval,nil)
        instrument = other.instrument
        interval = other.interval
        savedLayout = other.loaded ? other.layout : [:]
        selection = other.selection
        chosen = other.chosen
        imported = other.local.filter { $0.value.text("instrument") == instrument }
    }
    func changeMarket(_ symbol: String, _ period: String) {
        guard symbol != instrument || period != interval else { return }
        cancelDrawing()
        if symbol != instrument {
            clearSelection()
            lastCutoff = nil
            referenced = [:]
            historyMarket = nil
        }
        instrument = symbol
        interval = period
        playing = false
        if history == nil { savedLayout = [:] }
        loaded = false
        epoch += 1
    }
    func resize(_ dimensions: CGSize) {
        guard dimensions.width > 0, dimensions.height > 0, dimensions != size else { return }
        size = dimensions
        firstPoint = nil
        guard loaded else { return }
        do { try resizeLayout(); frame += 1 } catch { notice = error.localizedDescription }
    }
    private var initialLayout: Object = [:]
    func resetViewport() {
        guard loaded, !initialLayout.isEmpty else { return }
        cancelDrawing()
        let previousLayout = layout
        layout = initialLayout
        do { try resizeLayout() }
        catch { layout = previousLayout; notice = error.localizedDescription }
    }
    private func resizeLayout() throws {
        guard !layout.isEmpty else { return }
        var event = layout
        event["type"] = "layout"
        event["width"] = size.width
        event["height"] = size.height
        layout = try runtime.apply(event).object("layout")
    }
    func load(replayTo target: Int? = nil) async {
        guard size.width > 0 && size.height > 0 else { return }
        generation += 1
        let request = generation, key = query, requestedCutoff = target ?? cutoff
        notice = nil
        loading = true
        if target == nil {
            if loaded && history == nil { savedLayout = layout }
            loaded = false
        }
        defer {
            if request == generation {
                loading = false
                if notice != nil || Task.isCancelled { playing = false }
            }
        }
        do {
            if !id.isEmpty && history == nil {
                do {
                    let snapshot = try await core.request("/sessions/\(id)/workspace")
                    guard key == query, request == generation else { return }
                    guard snapshot["items"] is [Object] else { throw CoreError.invalidResponse }
                    try workspace.open()
                    if workspace.view["suspended"] as? Bool == true { workspace.send("resume") }
                    workspace.send("authorized")
                    workspace.send("connect")
                    for _ in 0..<100 where !workspace.online && workspace.failure == nil { try await Task.sleep(for:.milliseconds(40)) }
                    guard key == query, request == generation else { return }
                    for row in snapshot.rows("items") {
                        if let link = row.object("value")["submitted"] as? Object { workspace.send(["read_watches":link]) }
                    }
                    if !imported.isEmpty {
                        guard workspace.online else { throw CoreError.invalidResponse }
                        for (ref, mark) in imported {
                            if workspace.view.object("visible")[ref] == nil {
                                let put: Object = ["op_id":UUID().uuidString.lowercased(),"annotation_ref":ref,"value":mark]
                                workspace.send(["put":put])
                            }
                            guard workspace.view.object("visible")[ref] != nil else { throw CoreError.invalidResponse }
                        }
                        imported = [:]
                    }
                } catch CoreError.http(404) {
                    guard key == query, request == generation else { return }
                    if workspace.opened { workspace.revoke(); throw CoreError.http(404) }
                    let messages = try await core.request("/sessions/\(id)/messages?limit=1")
                    guard key == query, request == generation else { return }
                    guard messages.text("session_ref") == id, messages["messages"] is [Object] else { throw CoreError.invalidResponse }
                    local.merge(imported) { existing, _ in existing }
                    imported = [:]
                }
            }
            var path = "/market/candles?instrument=\(instrument)&interval=\(interval)&limit=100"
            if let requestedCutoff { path += "&as_of_ms=\(requestedCutoff)" }
            let data = try await core.request(path)
            guard key == query, request == generation, !Task.isCancelled else { return }
            if target != nil && data.text("reason") == "future_cutoff" {
                notice = "已到最新收盘 · 已暂停"
                return
            }
            guard data.text("instrument") == instrument, data.text("interval") == interval,
                  requestedCutoff == nil || requestedCutoff == data.int("as_of_ms"), !data.rows("candles").isEmpty else {
                notice = "行情不可用 · \(data.text("reason"))"
                return
            }
            if let target, data.rows("candles").last?.int("close_time_ms") != target {
                notice = "行情有缺口 · 已暂停"
                return
            }
            // A new generation makes Rust validate and rebuild the entire EMA window at this cutoff.
            let output = try runtime.apply(["type":"candles","page":data,"generation":request,"scale":UIScreen.main.scale,"width":size.width,"height":size.height])
            page = data
            cutoff = requestedCutoff
            if output["missing"] as? Bool == true { playing = false }
            if history == nil { UserDefaults.standard.set(instrument,forKey:"symbol.\(id)") }
            initialLayout = output.object("layout")
            layout = initialLayout
            firstPoint = nil
            if history == nil && !savedLayout.isEmpty {
                layout = savedLayout
                savedLayout = [:]
                try resizeLayout()
            }
            quote = data.rows("candles").last?.text("close") ?? ""
            let localOnly = history == nil && !id.isEmpty && standalone
            quality = [output["stale"] as? Bool == true ? "过期" : "",
                       output["missing"] as? Bool == true ? "有缺口" : "",
                       localOnly ? "标注仅保留在本地" : ""].filter { !$0.isEmpty }.joined(separator:" · ")
            if history != nil {
                try loadMarks(referenced.rows("annotations").enumerated().map { ["id":"history-\($0.offset)","revision":1,"annotation":$0.element] })
            } else if standalone { try reloadLocal() }
            else { workspace.receive(output) }
            loaded = true
            frame += 1
        } catch CoreError.http(401), CoreError.http(403) {
            if key == query && request == generation { NotificationCenter.default.post(name:Notification.Name("HrafnAccessLost"),object:nil) }
        } catch { if key == query && request == generation && !Task.isCancelled { notice = error.localizedDescription } }
    }
    private func loadMarks(_ items: [Object]) throws {
        try runtime.apply(["type":"marks","instrument":instrument,"items":items])
    }
    private func reloadLocal() throws {
        try loadMarks(local.filter { $0.value.text("instrument") == instrument }.map { ["id":$0.key,"revision":0,"annotation":$0.value.object("annotation")] })
    }
    private var previous: [[String:Object]] = []
    func undo() {
        guard history == nil else { return }
        clearSelection()
        if standalone {
            guard let saved = previous.popLast() else { return }
            local = saved
            do { try reloadLocal(); frame += 1 } catch { notice = error.localizedDescription }
        } else { workspace.send(["undo":["op_id":UUID().uuidString.lowercased()]]) }
    }
    func removeSelected() {
        guard let chosen, history == nil else { return }
        if standalone {
            previous.append(local)
            local.removeValue(forKey:chosen)
            do { try reloadLocal(); frame += 1 } catch { notice = error.localizedDescription }
        } else { workspace.send(["delete":["op_id":UUID().uuidString.lowercased(), "annotation_ref":chosen]]) }
        clearSelection()
    }
    func updateViewport(_ output: Object) {
        firstPoint = nil
        if let viewport = output["layout"] as? Object { layout = viewport }
        if output["view"] is Object || output["effect"] is Object { workspace.receive(output) }
        frame += 1
    }
    func receive(_ output: Object) {
        updateViewport(output)
        if let error = output["error"] as? String {
            notice = RuntimeError(code:error).localizedDescription
            if !workspace.pending.contains(where: { $0.text("op_id") == output.object("edit").text("op_id") }) { return }
        }
        // Reprojecting workspace marks may change selected_id after a successful put.
        let edit = output.object("edit")
        guard let key = (edit.object("before")["id"] ?? output["selected_id"]) as? String,
              let annotation = (edit["annotation"] ?? output["selection"]) as? Object else { clearSelection(); return }
        chosen = key
        var value: Object
        if history != nil {
            value = referenced
            if let index = Int(key.dropFirst("history-".count)),
               let source = referenced.rows("adjustments").first(where: { $0.int("annotation_index") == index }) {
                value["source"] = source
            }
        } else { value = standalone ? (local[key] ?? [:]) : workspace.view.object("visible").object(key) }
        if value.isEmpty { value = ["instrument":instrument,"interval":interval,"as_of_ms":page.int("as_of_ms")] }
        value["annotation"] = annotation
        if standalone && history == nil && !edit.isEmpty {
            previous.append(local)
            local[key] = value
        }
        var d: Object = ["instrument":value.text("instrument"),"interval":value.text("interval"),"as_of_ms":value.int("as_of_ms"),
                         "venue":page.text("venue"),"network":page.text("network"),"instrument_type":page.text("instrument_type"),"annotations":[annotation]]
        if var source = value["source"] as? Object { source["annotation_index"] = 0; d["adjustments"] = [source] }
        selection = d
    }
    func select(_ p: CGPoint, frame shown: UInt64) throws -> Bool {
        guard loaded else { return false }
        notice = nil
        if let tool, history == nil {
            if firstPoint == nil && tool != "horizontal_line" {
                firstPoint = p
                firstFrame = shown
                return false
            }
            return try draw(from:firstPoint ?? p, to:p, frame:shown)
        }
        receive(try runtime.apply(["type":"select","frame":shown,"x":p.x,"y":p.y,"tolerance":12]))
        return false
    }
    func draw(from origin: CGPoint, to p: CGPoint, frame shown: UInt64) throws -> Bool {
        guard loaded, history == nil, let tool else { return false }
        defer { firstPoint = nil }
        guard firstPoint == nil || firstFrame == shown else { throw RuntimeError(code:"stale_frame") }
        let from = tool == "horizontal_line" ? p : origin
        let result = try runtime.apply(["type":"draw","frame":shown,"tool":tool,"x1":from.x,"y1":from.y,
                                        "x2":p.x,"y2":p.y,"snap":true,"id":UUID().uuidString.lowercased(),"op_id":UUID().uuidString.lowercased()])
        receive(result)
        guard result["error"] as? String == nil else { return false }
        self.tool = nil
        return tool == "rectangle" && selection != nil
    }
}
