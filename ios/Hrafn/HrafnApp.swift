import SwiftUI

@main
struct HrafnApp: App {
    var body: some Scene { WindowGroup { DiscussionChart() } }
}

@MainActor
struct DiscussionChart: View {
    @State private var chart = Runtime()
    @State private var label = "读取讨论…"
    @State private var discussion: Object = [:]
    @State private var bar: Object = [:]
    var body: some View {
        VStack {
            Image("Personal").resizable().frame(width: 69, height: 69)
            Text(label)
            if !bar.isEmpty {
                ChartView(chart: chart, revision: 0, onResize: { size in
                    do {
                        try chart.apply(["type":"layout", "width":size.width, "height":size.height,
                                         "low":bar.text("low").replacingOccurrences(of: #"\.0+$"#, with: "", options: .regularExpression),
                                         "high":bar.text("high").replacingOccurrences(of: #"\.0+$"#, with: "", options: .regularExpression),
                                         "start_ms":bar.int("open_time_ms"), "end_ms":bar.int("close_time_ms")])
                        try chart.apply(["type":"marks", "instrument":discussion.text("instrument"),
                                         "items":discussion.rows("annotations").map { ["id":UUID().uuidString, "revision":1, "annotation":$0] as Object }])
                    } catch { Task { label = error.localizedDescription } }
                }, onEdit: { label = "未保存 · " + $0.object("annotation").text("price") }, onError: { label = $0.localizedDescription })
            }
        }.task {
            do {
                let core = try Core()
                let nav = try await core.request("/sessions?navigation=1")
                for session in nav.rows("sessions") {
                    let page = try await core.request("/sessions/\(session.text("session_ref"))/messages?limit=50")
                    guard let row = page.rows("messages").last(where: { !$0.object("discussion").isEmpty }) else { continue }
                    let d = row.object("discussion")
                    guard let line = d.rows("annotations").first else { continue }
                    let data = try await core.request("/market/candles?instrument=\(d.text("instrument"))&interval=\(d.text("interval"))&limit=48&as_of_ms=\(d.int("as_of_ms"))")
                    guard let candle = data.rows("candles").first(where: { $0.int("open_time_ms") == line.int("start_ms") }) else { throw CoreError.invalidResponse }
                    label = session.text("name") + " · " + line.text("price")
                    discussion = d
                    bar = candle
                    return
                }
                label = "暂无图表讨论"
            } catch { label = error.localizedDescription }
        }
    }
}
