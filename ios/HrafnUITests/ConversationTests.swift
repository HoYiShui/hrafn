import XCTest

@MainActor final class ConversationTests: XCTestCase {
    private let app = XCUIApplication()
    // Use the bridge's own session for its independent model/receipt observer.
    private var session: String {
        if name.contains("RealReply") { return "Bridge Preview" }
        if name.contains("Steer") { return "BTC · 插话复验" }
        if name.contains("Reconnect") { return "BTC · 断线复验" }
        return "BTC · 停止复验"
    }
    private var slow: String { name.contains("Steer") ? "steer" : "slow" }
    private let followup = "List watches only"
    private let prompt = "real Write four paragraphs in Chinese about a town after rain, about 100 characters each. Cover the stone bridge, streets, bookstore and sunset. Output prose only. No tools."
    private let reply = "已查询 Watch。当前 Session 没有观察安排。本次仅查询，未提交订单。"
    private var editor: XCUIElement { app.textViews["消息输入框"] }
    private var transcript: XCUIElement { app.scrollViews.firstMatch }
    private var generating: XCUIElement { transcript.staticTexts["生成中"].firstMatch }

    private func tap(_ label: String) {
        let button = app.buttons[label]
        XCTAssertTrue(button.waitForExistence(timeout: 20), label)
        XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 5), label)
        button.tap()
    }

    private func openSession() {
        continueAfterFailure = false
        app.activate()
        XCTAssertTrue(app.buttons["对话"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["对话"].isSelected)
        tap("会话列表")
        XCTAssertTrue(app.buttons["最近"].waitForExistence(timeout: 20))
        let row = app.buttons[session]
        for _ in 0..<8 {
            if row.exists && row.isHittable { break }
            transcript.swipeUp()
        }
        tap(session)
        XCTAssertTrue(app.staticTexts[session].waitForExistence(timeout: 20))
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
    }

    private func requireText(_ text: String, timeout: TimeInterval = 20) {
        XCTAssertTrue(transcript.staticTexts[text].firstMatch.waitForExistence(timeout: timeout), text)
    }

    private func send(_ text: String, using button: String = "发送") {
        editor.tap()
        editor.typeText(text)
        XCTAssertEqual(editor.value as? String, text)
        tap(button)
        let cleared = NSPredicate(format: "value == nil OR value == ''")
        XCTAssertTrue(app.textViews.matching(cleared)["消息输入框"].waitForExistence(timeout: 10))
        requireText(text)
    }

    private func startSlowReply() {
        openSession()
        send(slow)
        requireText("生成中")
        XCTAssertTrue(app.buttons["停止生成"].waitForExistence(timeout: 10))
    }

    private func requireSlowPreview() {
        let partial = NSPredicate(format: "label BEGINSWITH %@ AND label != %@", "已查询 Watch。", reply)
        XCTAssertTrue(transcript.staticTexts.matching(partial).firstMatch.waitForExistence(timeout: 15))
        requireText("开始 · 列出观察")
        requireText("结束 · 列出观察")
        XCTAssertTrue(generating.exists)
    }

    private func requireCompletion() {
        XCTAssertTrue(generating.waitForNonExistence(timeout: 120))
        XCTAssertTrue(app.buttons["停止生成"].waitForNonExistence(timeout: 5))
    }

    func testStopSlowReply() {
        startSlowReply()
        requireSlowPreview()
        tap("停止生成")
        requireText("已停止")
        requireCompletion()
        XCTAssertFalse(transcript.staticTexts[reply].firstMatch.exists)
    }

    func testSteerSlowReply() {
        startSlowReply()
        send(followup, using: "插话")
        requireSteeredReply()
    }

    private func requireSteeredReply() {
        requireText("已接续插话 · " + followup)
        requireText("无正文回复")
        requireText(reply, timeout: 60)
        requireCompletion()
    }

    // The runner interrupts and restores connectivity to the same Core during slow.
    func testReconnectDuringSlowReply() {
        startSlowReply()
        requireSlowPreview()
        let reconnecting = app.staticTexts["正在重新连接…"]
        XCTAssertTrue(reconnecting.waitForExistence(timeout: 20))
        XCTAssertTrue(reconnecting.waitForNonExistence(timeout: 60))
        requireText(reply, timeout: 60)
        requireCompletion()
        XCTAssertEqual(transcript.staticTexts.matching(NSPredicate(format: "label == %@", slow)).count, 1)
    }

    // Read one accessibility snapshot so a completed reply cannot count as a preview.
    private func labels(in element: XCUIElementSnapshot) -> [String] {
        if element.elementType == .staticText { return [element.label] }
        return element.children.flatMap { labels(in: $0) }
    }

    func testRealReply() throws {
        openSession()
        send(prompt)
        requireText("生成中", timeout: 60)
        var previews: [String] = []
        let deadline = Date().addingTimeInterval(120)
        while Date() < deadline {
            let texts = labels(in: try transcript.snapshot())
            guard let end = texts.lastIndex(of: "生成中") else { break }
            guard let start = texts.lastIndex(of: prompt), start + 1 < end else { continue }
            let text = texts[end - 1]
            if !text.isEmpty && text != previews.last { previews.append(text) }
        }
        requireCompletion()
        let texts = labels(in: try transcript.snapshot())
        let start = try XCTUnwrap(texts.lastIndex(of: prompt))
        let results = texts.dropFirst(start + 1)
        let evidence = XCTAttachment(string: (previews + Array(results)).joined(separator: "\n---\n"))
        evidence.name = "real · 预览与终答"
        evidence.lifetime = .keepAlways
        add(evidence)
        let last = try XCTUnwrap(previews.last, "未观察到流式正文")
        let answer = try XCTUnwrap(results.first { $0.hasPrefix(last) }, "终答未保留最后一次可见预览")
        XCTAssertGreaterThanOrEqual(Set(previews.filter { answer.hasPrefix($0) }).count, 2)
    }

    // Run separately after the runner cold-starts Personal against the same store.
    func testStoppedHistory() {
        openSession()
        requireText(slow)
        requireText("已停止")
        requireCompletion()
    }

    func testSteeredHistory() {
        openSession()
        requireText(slow)
        requireText(followup)
        requireSteeredReply()
    }
}
