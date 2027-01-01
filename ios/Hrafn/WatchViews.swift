import SwiftUI

private struct WatchChart {
    let instrument: String
    let interval: String

    init?(_ value: Object) {
        instrument = value.text("instrument")
        interval = value.text("kind") == "best_bid" ? "15m" : value.text("interval")
        guard !instrument.isEmpty, !interval.isEmpty else { return nil }
    }
}

private struct WatchEvent: Identifiable {
    let id: String
    let record: String
    let slot: Int
    let time: Int
    let title: String
    let text: String
    let chart: WatchChart?
    let triggered: Bool
}

private struct WatchEntry: Identifiable {
    let session: String
    let name: String
    let watch: Object
    let events: [WatchEvent]
    var id: String { session + "/" + watch.text("watch_ref") }
    var title: String {
        [watch.text("purpose"), watch.text("condition"), name].first { !$0.isEmpty } ?? "盯盘"
    }
    var line: Object {
        let origin = watch.object("origin").text("event_ref")
        guard !origin.isEmpty else { return [:] }
        let horizontal = watch.object("chart_line")
        let trend = watch.object("trend_line")
        if !horizontal.isEmpty && trend.isEmpty { return horizontal }
        let trigger = watch.object("trigger_details")
        let target = trigger.object("line")
        guard horizontal.isEmpty, trend.text("event_ref") == origin, target.text("event_ref") == origin,
              trigger.text("instrument") == trend.text("instrument"), let index = target["annotation_index"] as? Int,
              index == trend["annotation_index"] as? Int else { return [:] }
        return trend
    }
    var chart: WatchChart? {
        WatchChart(line) ?? WatchChart(watch.object("trigger_details")) ?? events.last(where: { $0.chart != nil })?.chart
    }
    var state: String {
        switch watch.text("stage") {
        case "touched": return "已触碰，待收盘"
        case "confirmed": return "收盘已确认，待回踩"
        case "retested": return "已回踩触发"
        case "expired": return "已到期"
        case "invalidated": return "条件已失效"
        case "paused": return "已暂停"
        case "interrupted": return "采样中断"
        default: break
        }
        if watch.text("control") == "resume" { return "已暂停" }
        switch watch.text("status") {
        case "active": return "等待中"
        case "pending": return "待生效"
        case "completed": return "已结束"
        case "cancelled": return "已取消"
        case "interrupted": return "已中断"
        default: return watch.text("status")
        }
    }
    var group: String {
        if watch.text("stage") == "retested" { return "已触发" }
        if ["等待中", "已结束"].contains(state), events.contains(where: \.triggered) { return "已触发" }
        return state
    }
}

private func listWatchEvents(_ replies: [Object]) -> [String: [WatchEvent]] {
    var result: [String: [WatchEvent]] = [:]
    for reply in replies where reply.text("delivery") == "sent" {
        let event = reply.object("event")
        let message = reply.text("message_ref")
        let text = reply.text("text")
        if event.text("kind") != "market_observation" {
            let ref = event.text("watch_ref")
            guard !ref.isEmpty, reply.int("queued_at_ms") > 0 else { continue }
            result[ref, default: []].append(WatchEvent(id: message, record: "", slot: 0,
                time: reply.int("queued_at_ms"), title: text, text: "", chart: nil, triggered: true))
            continue
        }
        for (index, check) in event.rows("checks").enumerated() {
            let ref = check.text("watch_ref")
            let sample = check.object("sample")
            let triggered = check.text("disposition") == "triggered"
            let stage = check.text("stage")
            guard !ref.isEmpty, triggered || ["touched", "confirmed", "retested", "invalidated"].contains(stage),
                  sample.text("status") == "current", sample.int("source_time_ms") > 0 else { continue }
            let cutoff = sample.int("source_time_ms")
            let legs = sample.rows("legs")
            for value in legs.isEmpty ? [sample] : legs {
                if !legs.isEmpty && (value.text("instrument") != sample.text("instrument") || value.int("close_time_ms") != cutoff) { continue }
                let chart = WatchChart(value)
                let price = value.text("close").isEmpty ? value.text("price") : value.text("close")
                let label: String
                switch stage {
                case "touched": label = "触及"
                case "confirmed": label = "收盘确认"
                case "retested": label = "回踩触发"
                case "invalidated": label = "条件失效"
                default: label = value.text("close").isEmpty ? "买一价" : "收在"
                }
                let period = legs.isEmpty ? "" : value.text("interval") + " · "
                result[ref, default: []].append(WatchEvent(id: "\(message)/\(index)/\(period)",
                    record: check.text("record_ref"), slot: event.int("slot_ms"), time: cutoff,
                    title: period + label + " " + price, text: text, chart: chart, triggered: triggered))
            }
        }
    }
    return result
}

private func listWatches(_ core: Core, session: Object) async throws -> [WatchEntry] {
    let ref = session.text("session_ref")
    guard UUID(uuidString: ref) != nil else { throw CoreError.invalidResponse }
    let base = "/sessions/\(ref)?limit=100"
    var path = base
    var cursors = Set<String>()
    var watches: [String: Object] = [:]
    var replies: [String: Object] = [:]
    while true {
        let page = try await core.request(path)
        guard page.int("schema_version") == 1, page.text("kind") == "session_history_page",
              page.text("session_ref") == ref, let rows = page["watches"] as? [Object],
              let updates = page["follow_up"] as? [Object] else { throw CoreError.invalidResponse }
        for row in rows {
            let key = row.text("watch_ref")
            guard !key.isEmpty else { throw CoreError.invalidResponse }
            if (watches[key]?.int("revision") ?? 0) <= row.int("revision") { watches[key] = row }
        }
        for update in updates where !update.text("message_ref").isEmpty { replies[update.text("message_ref")] = update }
        if ["execution_notifications", "episodes", "orders", "fills"].contains(where: { !page.rows($0).isEmpty }) { break }
        guard let cursor = page["next_cursor"] as? String else { break }
        guard !cursor.isEmpty, cursors.insert(cursor).inserted,
              let encoded = cursor.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { throw CoreError.invalidResponse }
        path = base + "&cursor=" + encoded
    }
    let events = listWatchEvents(Array(replies.values))
    return watches.map { key, row in
        WatchEntry(session: ref, name: session.text("name"), watch: row,
                   events: (events[key] ?? []).sorted { ($0.time, $0.id) < ($1.time, $1.id) })
    }
}

private struct FeedRow: Identifiable {
    let id: String
    let title: String
    let hint: String
    var detail = ""
    let action: () -> Void
}

private struct FeedGroup: View {
    let title: String
    let rows: [FeedRow]

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(.footnote).foregroundStyle(.secondary).padding(.leading, 3)
            VStack(spacing: 0) {
                ForEach(rows) { row in
                    if row.id != rows.first?.id { Divider() }
                    Button(action: row.action) {
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(row.title).font(.subheadline)
                                if !row.detail.isEmpty { Text(row.detail).font(.footnote).foregroundStyle(.secondary) }
                            }
                            Spacer(minLength: 0)
                            Text(row.hint).font(.footnote).foregroundStyle(.secondary).fixedSize()
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                        }
                        .multilineTextAlignment(.leading).padding(.vertical, 9).frame(minHeight: 51).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.secondary.opacity(0.23), lineWidth: 1))
        }
    }
}

private func watchDate(_ ms: Int, _ format: String, zone: TimeZone = .current) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.timeZone = zone
    formatter.dateFormat = format
    return formatter.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
}

struct WatchFeed: View {
    let core: Core
    let sessions: [Object]
    let today: Bool
    @Binding var returningWatch: String?
    let onSession: (String) -> Void
    let onChart: (String, String, String, Int?) -> Void

    @State private var entries: [WatchEntry] = []
    @State private var brief: Object = [:]
    @State private var selected: WatchEntry?
    @State private var pending: (() -> Void)?
    @State private var loading = true
    @State private var errorText = ""
    @State private var generation = UUID()

    private var source: [String] { [core.instance, String(today)] + sessions.map { $0.text("session_ref") } }
    @State private var loadedSource: [String] = []

    private var timeZone: TimeZone {
        guard let offset = brief.object("settings")["utc_offset"] as? Int, (-720...840).contains(offset) else { return .current }
        return TimeZone(secondsFromGMT: offset * 60) ?? .current
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                if loading { ProgressView().frame(maxWidth: .infinity) }
                if !errorText.isEmpty { Text(errorText).font(.footnote).foregroundStyle(.secondary) }
                if today {
                    todayContent
                } else {
                    let grouped = Dictionary(grouping: entries, by: \.group)
                    let order = ["等待中", "已触发"]
                    ForEach(order + grouped.keys.filter { !order.contains($0) }.sorted(), id: \.self) { key in
                        if let watches = grouped[key] {
                            FeedGroup(title: key, rows: watches.map { entry in
                                let hint = entry.events.last.map { watchDate($0.time, "HH:mm") } ?? entry.chart?.interval ?? ""
                                return FeedRow(id: entry.id, title: entry.title, hint: hint) { selected = entry }
                            })
                        }
                    }
                    if entries.isEmpty && !loading && errorText.isEmpty { Text("暂无盯盘").foregroundStyle(.secondary) }
                }
            }.padding(.horizontal, 16).padding(.vertical, 24)
        }
        .task(id: source) {
            if loadedSource != source {
                pending = nil
                selected = nil
                await refresh()
            }
        }
        .refreshable { await refresh() }
        .fullScreenCover(item: $selected, onDismiss: {
            let action = pending
            pending = nil
            action?()
        }) { entry in
            NavigationStack {
                WatchDetail(entry: entry, zone: timeZone, close: { selected = nil }, openSession: {
                    pending = { returningWatch = entry.id; onSession(entry.session) }
                    selected = nil
                }, openChart: { chart, cutoff in
                    pending = { returningWatch = entry.id; onChart(entry.session, chart.instrument, chart.interval, cutoff) }
                    selected = nil
                })
            }
        }
    }

    @MainActor private func refresh() async {
        let token = UUID()
        generation = token
        loadedSource = []
        loading = true
        errorText = ""
        entries = []
        brief = [:]
        defer { if generation == token { loading = false } }
        var loaded: [WatchEntry] = []
        var errors: [String] = []
        var snapshot: Object = [:]
        do {
            if today {
                do {
                    snapshot = try await core.request("/personal/today")
                    guard snapshot["items"] is [Object], snapshot["notices"] is [Object], snapshot.int("now_ms") > 0 else {
                        snapshot = [:]
                        throw CoreError.invalidResponse
                    }
                } catch CoreError.http(401) { throw CoreError.http(401) }
                catch CoreError.http(403) { throw CoreError.http(403) }
                catch { errors.append("今日简报读取失败 · " + error.localizedDescription) }
            }
            for session in sessions {
                guard !Task.isCancelled, generation == token else { return }
                do { loaded += try await listWatches(core, session: session) }
                catch CoreError.http(401) { throw CoreError.http(401) }
                catch CoreError.http(403) { throw CoreError.http(403) }
                catch { errors.append(session.text("name") + " · " + error.localizedDescription) }
            }
            guard !Task.isCancelled, generation == token else { return }
            entries = loaded.sorted { ($0.events.last?.time ?? 0, $0.id) > ($1.events.last?.time ?? 0, $1.id) }
            brief = snapshot
            if let id = returningWatch {
                selected = entries.first { $0.id == id }
                returningWatch = nil
            }
            loadedSource = source
            errorText = errors.joined(separator: "\n")
        } catch {
            guard !Task.isCancelled, generation == token else { return }
            pending = nil
            selected = nil
            errorText = error.localizedDescription
            NotificationCenter.default.post(name: Notification.Name("HrafnAccessLost"), object: nil)
        }
    }

    @ViewBuilder private var todayContent: some View {
        let zone = timeZone
        let now = brief["now_ms"] as? Int ?? Int(Date().timeIntervalSince1970 * 1000)
        let day = watchDate(now, "yyyyMMdd", zone: zone)
        let rows = todayRows(day: day, zone: zone)
        if !loading {
            Text(watchDate(now, "M 月 d 日  EEEE", zone: zone)).font(.system(size: 24, weight: .semibold))
            ForEach(["晚上", "下午", "上午", "凌晨", "当前进展", "历史观察"], id: \.self) { key in
                if let group = rows[key] { FeedGroup(title: key, rows: group) }
            }
            if rows.isEmpty && errorText.isEmpty { Text("今日暂无进展").foregroundStyle(.secondary) }
            if brief["more"] as? Bool == true { Text("仅显示本次返回的简报来源").font(.footnote).foregroundStyle(.secondary) }
        }
    }

    private func todayRows(day: String, zone: TimeZone) -> [String: [FeedRow]] {
        var rows: [(Int, String, FeedRow)] = []
        func add(_ time: Int, _ row: FeedRow, history: Bool = false) {
            let hour = Int(watchDate(time, "H", zone: zone)) ?? 0
            let period = hour >= 18 ? "晚上" : hour >= 12 ? "下午" : hour >= 6 ? "上午" : "凌晨"
            rows.append((time, history ? "历史观察" : time == 0 ? "当前进展" : period, row))
        }
        func isToday(_ ms: Int) -> Bool { watchDate(ms, "yyyyMMdd", zone: zone) == day }
        func clock(_ ms: Int) -> String { ms == 0 ? "" : watchDate(ms, "HH:mm", zone: zone) }
        let items = brief.rows("items")
        var notices: [Int: Int] = [:]
        for notice in brief.rows("notices") where isToday(notice.int("created_at_ms")) {
            var indices = notice["source_indices"] as? [Int] ?? []
            if indices.isEmpty, let index = notice["source_index"] as? Int { indices = [index] }
            for index in indices where items.indices.contains(index) {
                notices[index] = max(notices[index] ?? 0, notice.int("created_at_ms"))
            }
        }
        var covered = Set<String>()
        for (index, item) in items.enumerated() {
            let ref = item.text("session_ref")
            guard UUID(uuidString: ref) != nil else { continue }
            let entry = entries.first { $0.session == ref && $0.watch.text("watch_ref") == item.text("watch_ref") }
            let slot = item.object("watch_sample").int("as_of_ms")
            let historical = slot > 0 && item["watch_revision"] == nil
            let match = entry?.events.first { event in
                guard event.triggered, slot > 0 else { return false }
                if !event.record.isEmpty && !item.text("record_ref").isEmpty { return event.record == item.text("record_ref") }
                return event.slot == slot
            }
            let time = match?.time ?? (slot > 0 ? slot : notices[index] ?? item.int("observed_at_ms"))
            if historical && notices[index] == nil { continue }
            if time > 0 && !isToday(time) && !historical && notices[index] == nil { continue }
            if let match { covered.insert(match.id) }
            let hint = time > 0 && !isToday(time) ? watchDate(time, "M/d HH:mm", zone: zone) : clock(time)
            add(time, FeedRow(id: "item/\(index)", title: item.text("title"), hint: hint, detail: item.text("detail")) {
                if let match, let chart = match.chart { onChart(ref, chart.instrument, chart.interval, match.time) }
                else if let entry, !historical { selected = entry }
                else { onSession(ref) }
            }, history: historical || (time > 0 && !isToday(time)))
        }
        for entry in entries {
            for event in entry.events where isToday(event.time) && !covered.contains(event.id) {
                let prefix = event.chart.map { $0.instrument + " · " } ?? ""
                add(event.time, FeedRow(id: entry.id + event.id, title: prefix + event.title, hint: clock(event.time)) {
                    if let chart = event.chart { onChart(entry.session, chart.instrument, chart.interval, event.time) }
                    else { selected = entry }
                })
            }
        }
        rows.sort { $0.0 > $1.0 }
        return Dictionary(grouping: rows, by: { $0.1 }).mapValues { $0.map { $0.2 } }
    }
}

private struct WatchDetail: View {
    let entry: WatchEntry
    let zone: TimeZone
    let close: () -> Void
    let openSession: () -> Void
    let openChart: (WatchChart, Int?) -> Void
    @State private var showCondition = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                icon("chevron.left", "返回", close)
                Spacer()
                Text("盯盘详情").font(.subheadline.bold()).padding(.horizontal, 15).frame(height: 43).background(.quaternary, in: Capsule())
                Spacer()
                icon("bell", "条件详情") { showCondition = true }
            }.padding(.horizontal, 16).padding(.vertical, 10)
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 13) {
                        if let chart = entry.chart {
                            Text("\(chart.instrument)　/　\(chart.interval)").font(.footnote).foregroundStyle(.secondary)
                        }
                        Text(entry.title).font(.system(size: 24, weight: .semibold))
                        if !entry.watch.text("condition").isEmpty && entry.watch.text("condition") != entry.title {
                            Text(entry.watch.text("condition")).lineSpacing(5)
                        }
                        Text([entry.state, entry.watch.text("detail")].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    let days = Dictionary(grouping: entry.events) { watchDate($0.time, "yyyy 年 M 月 d 日", zone: zone) }
                    ForEach(days.keys.sorted { (days[$0]?.first?.time ?? 0) < (days[$1]?.first?.time ?? 0) }, id: \.self) { day in
                        FeedGroup(title: day, rows: (days[day] ?? []).map { event in
                            FeedRow(id: event.id, title: watchDate(event.time, "HH:mm", zone: zone) + "　" + event.title,
                                    hint: event.chart == nil ? "原讨论" : "看当时") {
                                if let chart = event.chart { openChart(chart, event.time) } else { openSession() }
                            }
                        })
                    }
                    if let chart = entry.chart {
                        Button("看最新行情") { openChart(chart, nil) }.font(.subheadline)
                    }
                    FeedGroup(title: "来源", rows: [FeedRow(id: entry.id, title: entry.name, hint: "原讨论", action: openSession)])
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 24)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .sheet(isPresented: $showCondition) {
            NavigationStack {
                List {
                    Text(entry.title)
                    if !entry.watch.text("condition").isEmpty { Text(entry.watch.text("condition")) }
                    if !entry.line.text("price").isEmpty { LabeledContent("原观察线", value: entry.line.text("price")) }
                    LabeledContent("状态", value: entry.state)
                    ForEach(entry.events) { event in
                        if !event.text.isEmpty { Text(event.text) }
                    }
                }.navigationTitle("条件详情").navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("完成") { showCondition = false } }
            }.presentationDetents([.medium, .large])
        }
    }

    private func icon(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.body).frame(width: 43, height: 43)
                .overlay(Circle().stroke(Color.secondary.opacity(0.23)))
        }.buttonStyle(.plain).accessibilityLabel(label)
    }
}
