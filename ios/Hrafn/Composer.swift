import SwiftUI
import UIKit

@MainActor
struct ConversationBody: View {
    let home: Home
    let dialogue: Dialogue
    let split: Bool

    private func selectedPeriod(_ discussion: Object) -> String {
        guard let range = discussion.rows("annotations").first, range.int("end_ms") > range.int("start_ms") else { return "" }
        let start = Date(timeIntervalSince1970: Double(range.int("start_ms"))/1000)
        let end = Date(timeIntervalSince1970: Double(range.int("end_ms"))/1000)
        let style: Date.FormatStyle.DateStyle = Calendar.current.isDate(start, inSameDayAs: end) ? .omitted : .numeric
        return "\n所选时段为 \(start.formatted(date: style, time: .shortened))–\(end.formatted(date: style, time: .shortened))。"
    }

    var body: some View {
        VStack(spacing: 0) {
            if split {
                HStack {
                    Button { home.go(.session(dialogue.id)) } label: {
                        HStack(spacing: 4) {
                            Text(home.name(dialogue.id)).fontWeight(.semibold).lineLimit(1)
                            Image(systemName: "chevron.right").font(.caption2)
                        }
                    }
                    Spacer()
                    Button { home.panel = .files } label: {
                        HStack(spacing: 5) { Text("资料"); Image(systemName: "folder") }
                    }
                }.font(.footnote).foregroundStyle(.secondary).buttonStyle(.plain)
                    .frame(height: 26).padding(.horizontal, 16)
            }
            if split, dialogue.messages.isEmpty, dialogue.pending.isEmpty, let board = home.board,
               let context = dialogue.attachment ?? board.selection, board.history == nil {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("新会话").font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
                        Text("已经带入 \(context.text("instrument")) 的 \(context.text("interval")) 图表。\(selectedPeriod(context))")
                            .lineSpacing(5).frame(maxWidth: .infinity, alignment: .leading)
                        Divider()
                        Button { home.go(.full(board.id)) } label: {
                            HStack { Text("继续看图"); Spacer(); Image(systemName: "chevron.right").foregroundStyle(.secondary) }
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain).font(.subheadline)
                    }.padding(16)
                }.frame(maxHeight: .infinity)
            } else {
                Transcript(dialogue: dialogue, onOpen: home.openMessage)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            if let error = dialogue.error {
                Text(error).font(.footnote).foregroundStyle(.secondary).padding(.horizontal)
            }
            Composer(home: home, dialogue: dialogue, split: split)
        }.id(ObjectIdentifier(dialogue))
    }
}

@MainActor
private struct Composer: View {
    let home: Home
    let dialogue: Dialogue
    let split: Bool
    @State private var focused = false
    @State private var composing = false
    @State private var editor = EditorFocus()

    private var compact: Bool { focused || dialogue.personal }
    private var canSend: Bool {
        home.active && home.dialogue === dialogue && !dialogue.busy && !composing &&
            !dialogue.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(spacing: 4) {
            if let discussion = dialogue.attachment ?? (split ? home.board?.selection : nil) {
                reference(discussion, locked: dialogue.attachment != nil)
            }
            HStack(spacing: 5) {
                if dialogue.personal { tool("plus", "更多") { home.panel = .options } }
                DraftEditor(dialogue: dialogue, editor: editor, focused: $focused, composing: $composing,
                            submit: { send(steer: false) })
                    .frame(minHeight: 35)
                    .overlay(alignment: .leading) {
                        if dialogue.text.isEmpty && !composing {
                            Text(dialogue.personal ? "发消息…" : "继续讨论…")
                                .font(.system(size: 16)).foregroundStyle(.tertiary).allowsHitTesting(false)
                        }
                    }
                if focused && dialogue.canSteer { steerButton }
                tool(focused ? "chevron.down" : "mic", focused ? "收起键盘" : "打开键盘") {
                    if focused { editor.view?.resignFirstResponder() }
                    else { editor.view?.becomeFirstResponder() }
                }.foregroundStyle(.secondary)
                if compact { sendButton }
            }
            if !compact {
                HStack(spacing: 8) {
                    tool("plus", "资料") { home.panel = .files }
                    tool("ellipsis", "更多") { home.panel = .options }
                    Button("推理") { home.panel = .model }
                    Spacer(minLength: 0)
                    if dialogue.canSteer { steerButton }
                    Button { home.panel = .model } label: {
                        HStack(spacing: 6) { Text("模型"); Image(systemName: "chevron.down").font(.caption2) }
                    }
                    sendButton
                }.font(.system(size: 14))
            }
        }
        .buttonStyle(.plain)
        .padding(.leading, dialogue.personal ? 9 : 14).padding(.trailing, 9).padding(.vertical, 7)
        .overlay(RoundedRectangle(cornerRadius: 24).stroke(Color(.separator).opacity(0.45), lineWidth: 1))
        .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, focused ? 12 : 2)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func tool(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: symbol == "plus" ? 19 : 16))
                .frame(width: 28, height: 35).contentShape(Rectangle())
        }.accessibilityLabel(label)
    }

    private var steerButton: some View {
        Button("插话") { send(steer: true) }.font(.footnote).fixedSize().disabled(!canSend)
    }

    private var sendButton: some View {
        Button { send(steer: false) } label: {
            Image(systemName: "arrow.up").font(.system(size: 18, weight: .medium))
                .foregroundStyle(Color(.systemBackground)).frame(width: 35, height: 35)
                .background(canSend ? Color.primary : Color(.systemGray5), in: Circle())
        }.disabled(!canSend).accessibilityLabel("发送").accessibilityIdentifier("sendMessage")
    }

    private func send(steer: Bool) {
        guard canSend, editor.view?.markedTextRange == nil else { return }
        let board = home.board
        let attachment = dialogue.attachment
        let refs = dialogue.annotationRefs
        let revision = dialogue.revision
        Task { @MainActor in
            guard canSend, editor.view?.markedTextRange == nil, dialogue.revision == revision else { return }
            await dialogue.send(steer: steer)
            if let attachment, dialogue.attachment == nil, let selection = board?.selection,
               board?.selected == refs.first,
               NSDictionary(dictionary: attachment).isEqual(to: selection) {
                board?.clearSelection()
            }
            if dialogue.text.isEmpty && !composing { editor.view?.resignFirstResponder() }
        }
    }

    private func referenceTime(_ discussion: Object) -> String {
        func date(_ ms: Int) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }
        let annotations = discussion.rows("annotations")
        if annotations.count == 1, let annotation = annotations.first,
           let start = annotation["start_ms"] as? Int, let end = annotation["end_ms"] as? Int, start < end {
            let style: Date.FormatStyle.DateStyle = Calendar.current.isDate(date(start), inSameDayAs: date(end)) ? .omitted : .numeric
            return date(start).formatted(date: style, time: .shortened) + "–" + date(end).formatted(date: style, time: .shortened)
        }
        return date(discussion.int("as_of_ms")).formatted(.dateTime.month().day().hour().minute())
    }

    private func reference(_ discussion: Object, locked: Bool) -> some View {
        let selected = home.board?.selected
        let title = (locked ? "" : "引用 ") + discussion.text("instrument") + " · " + discussion.text("interval")
        return HStack(spacing: 5) {
            Button {
                if locked { home.openMessage(["discussion": discussion]) }
                else if let board = home.board, board.id == dialogue.id, board.selected == selected,
                        let selection = board.selection, NSDictionary(dictionary: discussion).isEqual(to: selection) {
                    dialogue.attach(discussion, annotationRefs: selected.map { [$0] } ?? [])
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "pin")
                    Text(title).lineLimit(1)
                    Text(referenceTime(discussion)).lineLimit(1).minimumScaleFactor(0.8)
                }.foregroundStyle(.blue)
            }
            Spacer(minLength: 0)
            Button {
                if locked { dialogue.attachment = nil }
                home.board?.clearSelection()
            } label: {
                Image(systemName: "xmark").frame(width: 30, height: 26).contentShape(Rectangle())
            }.foregroundStyle(.secondary).accessibilityLabel("撤销引用")
        }.font(.footnote)
    }
}

@MainActor
private final class EditorFocus {
    weak var view: UITextView?
}

private struct DraftEditor: UIViewRepresentable {
    let dialogue: Dialogue
    let editor: EditorFocus
    @Binding var focused: Bool
    @Binding var composing: Bool
    let submit: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.font = .systemFont(ofSize: 16)
        view.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.returnKeyType = .send
        view.accessibilityLabel = "消息输入框"
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.text = dialogue.text
        view.delegate = context.coordinator
        editor.view = view
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        // The input method owns the marked range until the candidate is committed.
        guard view.markedTextRange == nil, !composing, view.text != dialogue.text else { return }
        view.text = dialogue.text
        view.invalidateIntrinsicContentSize()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let height = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        return CGSize(width: width, height: min(112, max(35, ceil(height))))
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: DraftEditor
        init(_ parent: DraftEditor) { self.parent = parent }

        func textViewDidBeginEditing(_ textView: UITextView) { parent.focused = true }
        func textViewDidEndEditing(_ textView: UITextView) {
            textViewDidChange(textView)
            parent.focused = false
        }

        func textViewDidChange(_ textView: UITextView) {
            textView.invalidateIntrinsicContentSize()
            let marked = textView.markedTextRange != nil
            if parent.composing != marked { parent.composing = marked }
            if !marked && parent.dialogue.text != textView.text { parent.dialogue.text = textView.text }
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            if parent.composing && textView.markedTextRange == nil { textViewDidChange(textView) }
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "\n", textView.markedTextRange == nil, !parent.composing else { return true }
            parent.submit()
            return false
        }
    }
}
