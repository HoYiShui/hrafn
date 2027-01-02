import SwiftUI

@main struct HrafnApp: App {
    var body: some Scene {
        WindowGroup {
            #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
            Probe()
            #else
            ClientWindow()
            #endif
        }
    }
}

#if !HRAFN_JOINT || !DEBUG || !targetEnvironment(simulator)
struct ClientWindow: View {
    @Environment(\.scenePhase) private var phase
    @State private var home = Home()
    @State private var attempt = 0

    var body: some View {
        content
            .preferredColorScheme(.light)
            .task(id: attempt) { if !home.active { await home.connect() } }
            .onChange(of: phase) { _, next in
                if next == .background { home.suspend() }
                if next == .active, home.core != nil, !home.active { attempt += 1 }
            }
            .onReceive(NotificationCenter.default.publisher(for: Notification.Name("HrafnAccessLost"))) { _ in home.revoke() }
            .overlay(alignment: .bottom) {
                if !home.active, home.notice != nil { Button("重新连接") { attempt += 1 }.padding() }
            }
    }

    @ViewBuilder private var content: some View {
        #if DEBUG && targetEnvironment(simulator)
        if let width = Int(ProcessInfo.processInfo.environment["HRAFN_TEST_WIDTH"] ?? ""), [375,430].contains(width) {
            let w = CGFloat(width), h: CGFloat = width == 375 ? 812 : 932
            GeometryReader { proxy in
                let screen = UIScreen.main.bounds.height
                let scale = min(1, proxy.size.width / w, screen / h)
                let top = (screen - h * scale) / 2 + 50 * scale
                let available = max(1, (proxy.size.height - top) / scale)
                let height = min(h - 82, available)
                Root(home: home).frame(width: w, height: height)
                    .scaleEffect(scale).position(x: proxy.size.width / 2, y: top + height * scale / 2)
            }.ignoresSafeArea(.container)
        } else { Root(home: home) }
        #else
        Root(home: home)
        #endif
    }
}

#else
@MainActor struct Probe: View {
    @State var ws: Workspace?
    @State var alert = "核验中"
    @State var mark = ""
    @State var link: Object = [:]
    @State var draft: Dialogue?
    @State var discussion: Object = [:]
    @State var denied = false
    @State var responseState = ""
    private func clearAccess() {
        denied = true
        draft?.revoke()
        link = [:]
        mark = ""
        discussion = [:]
        ws = nil
        alert = "授权已失效，请重新连接"
    }
    var body: some View {
        VStack(spacing: 12) {
            if !responseState.isEmpty { Text(responseState) }
            if let ws {
                if let edit = ws.pending.first, edit.text("status") == "conflict" {
                    let remote = ws.view.object("remote").object(mark).object("value").object("annotation")
                    Text("远端 \(remote.text("price")) · 本地 \(edit.object("value").object("annotation").text("price")) · 基版 v\(edit.int("expected_revision"))")
                }
                let visible = ws.view.object("visible").object(mark)
                Text("ETH · 1h   " + visible.object("annotation").text("price"))
                Text("远端 v\(ws.view.object("remote").object(mark).int("revision")) · \(ws.syncLabel) · \(ws.view.text("connection"))")
                ChartView(chart:ws.runtime, revision:ws.revision, onResize:{ _ in }, onEdit:{ ws.receive($0) }, onError:{ alert=$0.localizedDescription }).frame(width:360,height:400)
                Text(ws.reminders.joined(separator:"\n")).font(.footnote)
                Text("待处理 \(ws.pending.count) · 游标 \(ws.view.int("cursor"))")
                HStack {
                    Button("离线"){ws.send("disconnect")}
                    Button("连接"){ws.send("connect")}
                    Button("刷新"){ws.send("refresh")}
                    Button("关联"){ws.send(["read_watches":link])}
                }.buttonStyle(.bordered)
            }
            Text(alert).font(.caption)
            if let draft {
                @Bindable var editor = draft
                if !denied && !discussion.isEmpty {
                    HStack {
                        Button(draft.attachment == nil ? "引用原讨论" : "已引用原讨论") { draft.attachment = discussion }
                        Button("读取原消息") {
                            responseState = "消息请求中"
                            Task { responseState = await draft.readOriginalForTests() }
                        }
                    }
                }
                TextField("本地草稿", text: $editor.text).textFieldStyle(.roundedBorder)
                    .frame(width: 320).accessibilityIdentifier("localDraft").submitLabel(.done)
            }
        }.onReceive(NotificationCenter.default.publisher(for: Notification.Name("HrafnAccessLost"))) { _ in clearAccess() }
        .task {
            do {
                let core = try Core()
                let key = core.instance.lowercased()
                let workspace = Workspace(core,key,Runtime())
                try workspace.open()
                if ProcessInfo.processInfo.environment["HRAFN_OFFLINE"] != nil {
                    alert = "本机工作区已打开 · 离线，等待重新授权"
                    return
                }
                let base = try await core.request("/sessions/\(key)/workspace")
                guard let item = base.rows("items").first(where:{!$0.object("value").object("submitted").isEmpty}) else { throw CoreError.invalidResponse }
                let value = item.object("value")
                mark = item.text("annotation_ref")
                link = value.object("submitted")
                let history = try await core.request("/sessions/\(key)/messages?limit=50")
                guard let original = history.rows("messages").first(where: { $0.text("event_ref") == link.text("event_ref") }),
                      original.object("discussion").rows("annotations").indices.contains(link.int("annotation_index")) else { throw CoreError.invalidResponse }
                discussion = original.object("discussion")
                draft = Dialogue(core:core,id:key,personal:false)
                workspace.send("authorized")
                ws = workspace
                if workspace.pending.isEmpty {
                    workspace.send("connect")
                    for _ in 0..<100 where !workspace.online { try await Task.sleep(for:.milliseconds(50)) }
                    if workspace.online { workspace.send(["read_watches":link]) }
                }
                let ms = value.int("as_of_ms")
                let page = try await core.request("/market/candles?instrument=ETH&interval=1h&limit=100&as_of_ms=\(ms)")
                guard !denied else { return }
                let loaded = try workspace.runtime.apply(["type":"candles", "page":page,"generation":1,"scale":3,"width":360,"height":400])
                workspace.receive(loaded)
                let viewport = loaded.object("layout")
                try workspace.runtime.apply(["type":"layout", "width":360, "height":400, "low":"3400", "high":"3500", "start_ms":viewport.int("start_ms"), "end_ms":viewport.int("end_ms")])
                alert = "已授权 · \(page.rows("candles").count) 根 K 线"
            } catch { if !denied { alert = error.localizedDescription } }
        }
    }
}
#endif
