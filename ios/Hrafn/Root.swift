import SwiftUI

@MainActor
struct Root: View {
    @Bindable var home: Home

    private var authorized: Bool {
        guard home.active, home.core != nil else { return false }
        let key = home.screen.key
        return key.isEmpty || home.sessions.contains { $0.text("session_ref") == key }
    }

    private var selected: Dialogue? {
        guard authorized, !home.id.isEmpty, let dialogue = home.dialogue,
              dialogue.id == home.id, dialogue.personal == (home.screen == .personal) else { return nil }
        return dialogue
    }

    var body: some View {
        let dialogue = selected
        VStack(spacing: 0) {
            if let notice = home.notice {
                Text(notice).font(.footnote).foregroundStyle(.secondary).padding(8)
            }
            if authorized {
                switch home.screen {
                case .personal:
                    personalHeader
                    if home.tab == 0 {
                        if let dialogue { ConversationBody(home: home, dialogue: dialogue, split: false) }
                        else { ContentUnavailableView("无法访问 Personal", systemImage: "lock") }
                    } else if let core = home.core {
                        WatchFeed(core: core, sessions: home.sessions, today: home.tab == 1, returningWatch: $home.returningWatch,
                                  onSession: { home.go(.session($0)) },
                                  onChart: { home.openChart($0, $1, $2, $3) })
                            .id(home.tab)
                    }
                case .list:
                    header("会话") {
                        circle("square.and.pencil", "新建讨论") { home.panel = .create }
                    }
                    sessionList
                case .session(let key):
                    header(home.name(key)) {
                        circle("chart.bar.xaxis", "本会话全图") { home.go(.full(key)) }
                        circle("folder", "资料") { home.panel = .files }
                    }
                    if let dialogue { ConversationBody(home: home, dialogue: dialogue, split: false) }
                case .full, .split:
                    if let board = home.board { ChartScreen(home: home, board: board) }
                }
            } else if home.notice == nil { ProgressView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: dialogue.map { ObjectIdentifier($0) }) {
            if let dialogue, !Task.isCancelled { await dialogue.follow() }
        }
        .sheet(item: $home.panel) { panel in
            if authorized {
                switch panel {
                case .options, .create, .files, .model:
                    menu(panel)
                default:
                    if let board = home.board { ChartPanel(home: home, board: board, panel: panel) }
                }
            }
        }
    }

    private func circle(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Group {
                if symbol == "chart.bar.xaxis" { CandleIcon() }
                else { Image(systemName: symbol).font(.system(size: 17)) }
            }.frame(width: 43, height: 43)
                .overlay(Circle().stroke(Color(.separator).opacity(0.45), lineWidth: 1))
                .contentShape(Circle())
        }.buttonStyle(.plain).accessibilityLabel(label)
    }

    private func avatar(_ size: CGFloat) -> some View {
        Image("Personal").resizable().scaledToFill().frame(width: size, height: size)
            .clipShape(Circle()).accessibilityLabel("Hrafn")
    }

    private func openWatches() {
        home.go(.personal)
        home.tab = 2
    }

    private var personalHeader: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                circle("bubble.left.and.bubble.right", "会话列表") { home.go(.list) }
                circle("chart.bar.xaxis", "自由看盘") { home.go(.full("")) }
                Spacer()
                circle("clock.arrow.circlepath", "任务", action: openWatches)
                circle("ellipsis", "更多") { home.panel = .options }
            }.padding(.horizontal, 16).frame(height: 78).overlay { avatar(69) }
            HStack(spacing: 0) {
                ForEach(["对话", "今日", "盯盘"].indices, id: \.self) { index in
                    Button { home.tab = index } label: {
                        Text(["对话", "今日", "盯盘"][index])
                            .font(.system(size: 14, weight: home.tab == index ? .semibold : .regular))
                            .frame(width: 68, height: 31)
                            .background(home.tab == index ? Color(.systemBackground) : .clear, in: Capsule())
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(home.tab == index ? .isSelected : [])
                }
            }.padding(3).background(Color(.systemGray6), in: Capsule())
        }
    }

    private func header<Actions: View>(_ title: String, @ViewBuilder actions: () -> Actions) -> some View {
        HStack(spacing: 8) {
            circle("chevron.left", "返回") { home.back() }
            Spacer(minLength: 0)
            Text(title).font(.system(size: 15, weight: .semibold)).lineLimit(1)
                .padding(.horizontal, 15).frame(height: 42).background(Color(.secondarySystemBackground), in: Capsule())
            Spacer(minLength: 0)
            actions()
        }.padding(.horizontal, 16).frame(height: 56)
    }

    private var sessionList: some View {
        let sessions = home.sessions.filter { row in
            home.filter == "最近" || row.text("name").uppercased().hasPrefix(home.filter)
        }
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !home.personal.isEmpty {
                    Button { home.go(.personal) } label: {
                        HStack(spacing: 13) {
                            avatar(46)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Hrafn").font(.headline)
                                Text("Personal").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }.padding(.top, 22).padding(.bottom, 28)
                }
                HStack(spacing: 24) {
                    ForEach(["最近", "BTC", "ETH"], id: \.self) { filter in
                        Button(filter) { home.filter = filter }
                            .font(.system(size: 15, weight: home.filter == filter ? .semibold : .regular))
                            .foregroundStyle(home.filter == filter ? Color.primary : Color.secondary)
                            .accessibilityAddTraits(home.filter == filter ? .isSelected : [])
                    }
                }.padding(.vertical, 4)
                Text("会话").font(.footnote).foregroundStyle(.secondary).padding(.top, 22).padding(.bottom, 10)
                if sessions.isEmpty { Text("暂无会话").foregroundStyle(.secondary).padding(.vertical) }
                ForEach(sessions, id: \.navigationKey) { row in
                    let key = row.navigationKey
                    Button { home.go(.session(key)) } label: {
                        HStack {
                            Text(row.text("name")).lineLimit(2)
                            Spacer()
                            if let dialogue = home.dialogues[key], !dialogue.text.isEmpty || dialogue.attachment != nil {
                                Text("草稿").font(.footnote).foregroundStyle(.secondary)
                            }
                        }.frame(minHeight: 53).contentShape(Rectangle())
                    }
                }
                Text("快捷入口").font(.footnote).foregroundStyle(.secondary).padding(.top, 22).padding(.bottom, 10)
                let free = home.boards[""]
                link("自由看盘", free.map { "\($0.instrument) 永续 · \($0.interval)" } ?? "") { home.go(.full("")) }
                link("最近的盯盘提醒", action: openWatches)
            }.padding(.horizontal, 16).buttonStyle(.plain)
        }
    }

    private func link(_ title: String, _ hint: String = "", action: @escaping () -> Void) -> some View {
        VStack(spacing: 0) {
            Divider()
            Button(action: action) {
                HStack {
                    Text(title).font(.system(size: 15)).lineLimit(2)
                    Spacer()
                    Text(hint).font(.footnote).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }.frame(minHeight: 51).contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
    }

    private func menu(_ panel: Panel) -> some View {
        VStack(spacing: 12) {
            Text(panel.rawValue).font(.headline).frame(maxWidth: .infinity).frame(height: 44)
                .overlay(alignment: .trailing) { circle("xmark", "关闭") { home.panel = nil } }
            ScrollView {
                VStack(spacing: 0) {
                    switch panel {
                    case .options:
                        link("自由看盘") { home.go(.full("")) }
                        link("所有会话") { home.go(.list) }
                        link("盯盘与任务", action: openWatches)
                        link("新建交易会话") { home.panel = .create }
                    case .create:
                        if home.creating { ProgressView().padding() }
                        if let notice = home.notice { Text(notice).font(.footnote).padding(8) }
                        ForEach(["BTC", "ETH"], id: \.self) { instrument in
                            link(instrument + " 永续", instrument == "BTC" ? "Bitcoin" : "Ether") {
                                Task { await home.create(instrument, withChart: false) }
                            }.disabled(home.creating)
                        }
                    case .files:
                        if let dialogue = selected, !dialogue.personal {
                            link("本会话图表") { home.go(.split(dialogue.id)) }
                            link("盯盘条件和结果", action: openWatches)
                            ForEach(dialogue.messages.reversed().filter { !$0.object("discussion").isEmpty }, id: \.discussionKey) { row in
                                let discussion = row.object("discussion")
                                link(row.text("text"), discussion.text("instrument") + " · " + discussion.text("interval")) {
                                    home.openMessage(row)
                                }
                            }
                        }
                    case .model:
                        Text("当前无法查看或更改模型与推理设置").foregroundStyle(.secondary).padding()
                    default: EmptyView()
                    }
                }
            }
        }.padding(.horizontal, 16).padding(.top, 20)
            .presentationDetents([.height(320), .large]).presentationDragIndicator(.visible)
    }
}

private extension Dictionary where Key == String, Value == Any {
    var navigationKey: String { text("session_ref") }
    var discussionKey: String { text("event_ref") }
}
