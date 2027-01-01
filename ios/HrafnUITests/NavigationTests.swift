import XCTest

@MainActor final class NavigationTests: XCTestCase {
    private let app = XCUIApplication()
    private let session = "BTC · 回踩确认"
    private var chart: XCUIElement { app.otherElements["chart"] }
    private var editor: XCUIElement { app.textViews["消息输入框"] }
    private var keyboard: XCUIElement { app.keyboards.firstMatch }
    private var divider: XCUIElement { app.descendants(matching: .any)["图表占比"] }

    private func button(containing text: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    private func capture(_ step: String) {
        let height = chart.exists ? chart.frame.height : 0
        let keys = keyboard.exists ? keyboard.frame.height : 0
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "\(step) · chart \(height) pt · keyboard \(keys) pt"
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func requireVisible(_ element: XCUIElement, _ description: String,
                                file: StaticString = #filePath, line: UInt = #line) {
        let visible = element.waitForExistence(timeout: 20) && element.wait(for: \.isHittable, toEqual: true, timeout: 5)
        if !visible { capture("未找到可操作的\(description)") }
        XCTAssertTrue(visible, description, file: file, line: line)
    }

    private func revealRow(_ row: XCUIElement, _ description: String) {
        let list = app.scrollViews.firstMatch
        requireVisible(list, description)
        if app.activityIndicators.firstMatch.exists {
            XCTAssertTrue(app.activityIndicators.firstMatch.waitForNonExistence(timeout: 30), description)
        }
        for _ in 0..<8 {
            if row.exists && row.isHittable { return }
            list.swipeUp()
        }
        requireVisible(row, description)
    }

    private func tap(_ label: String) {
        let button = app.buttons[label]
        requireVisible(button, label)
        XCTAssertTrue(button.isEnabled, label)
        button.tap()
    }

    private func startPersonal() {
        continueAfterFailure = false
        app.activate()
        requireVisible(app.buttons["对话"], "Personal 对话")
        requireVisible(editor, "Personal 消息输入框")
        capture("01 Personal 对话")
        XCTAssertTrue(app.buttons["对话"].isSelected)
        XCTAssertTrue(app.buttons["自由看盘"].isHittable)
        XCTAssertTrue(app.buttons["会话列表"].isHittable)
    }

    private func openSessionChart() {
        startPersonal()
        tap("会话列表")
        requireVisible(app.buttons["最近"], "最近会话")
        XCTAssertTrue(app.buttons["最近"].isSelected)
        revealRow(app.buttons[session], session)
        capture("02 会话列表 · \(session)")
        tap(session)
        requireVisible(app.buttons["本会话全图"], "会话全图入口")
        capture("03 \(session)")
        XCTAssertTrue(app.staticTexts[session].exists)
        XCTAssertTrue(editor.isHittable)
        tap("本会话全图")
        verifyFullChart("04 BTC 会话全图")
    }

    private func verifyChart(_ instrument: String) {
        requireVisible(chart, "\(instrument) 行情图表")
        let quote = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", ".*[0-9].* · Hyperliquid")).firstMatch
        requireVisible(quote, "行情收盘价")
        XCTAssertTrue(app.staticTexts[instrument + " 永续"].exists)
        XCTAssertGreaterThan(chart.frame.height, 0)
    }

    private func verifyFullChart(_ step: String) {
        requireVisible(app.buttons["画笔"], "全图画笔")
        verifyChart("BTC")
        capture(step)
        XCTAssertTrue(app.buttons["对图讨论"].isHittable)
        XCTAssertFalse(editor.exists)
        XCTAssertGreaterThan(chart.frame.height, app.frame.height / 2)
    }

    private func verifySplit(_ title: String, instrument: String = "BTC") {
        requireVisible(app.buttons["全屏看图"], "对图讨论")
        verifyChart(instrument)
        requireVisible(editor, "对图消息输入框")
        requireVisible(divider, "图表占比")
        XCTAssertTrue(button(containing: title).isHittable)
        XCTAssertFalse(app.buttons["画笔"].exists)
        XCTAssertLessThan(chart.frame.maxY, editor.frame.minY)
    }

    private func chooseDrawing(_ tool: String, prompt: String) {
        tap("画笔")
        let item = button(containing: tool)
        requireVisible(item, tool)
        capture("画笔菜单 · \(tool)")
        XCTAssertTrue(item.isEnabled)
        item.tap()
        requireVisible(app.buttons[prompt], prompt)
        requireVisible(chart, "绘制\(tool)")
        capture("\(tool) · \(prompt)")
        XCTAssertFalse(item.exists)
    }

    private func lockReference(range: Bool) -> String {
        let temporary = button(containing: "引用 BTC · 15m")
        requireVisible(temporary, "临时图表引用")
        capture("临时引用 · \(range ? "框选时间段" : "水平线")")
        let reference = temporary.label.components(separatedBy: "引用 ").last ?? ""
        XCTAssertTrue(reference.hasPrefix("BTC · 15m"))
        if range { XCTAssertTrue(reference.contains("–"), "框选引用应包含起止时间") }
        temporary.tap()
        verifyLocked(reference)
        capture("已锁定图表引用")
        return reference
    }

    private func verifyLocked(_ reference: String) {
        requireVisible(button(containing: reference), "原图表引用")
        XCTAssertFalse(button(containing: "引用 BTC ·").exists)
        XCTAssertTrue(app.buttons["撤销引用"].isHittable)
    }

    private func enterDraft(_ text: String, reference: String) {
        let height = chart.frame.height
        XCTAssertFalse(keyboard.exists)
        editor.tap()
        requireVisible(app.buttons["收起键盘"], "收起键盘")
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5), "需要软件键盘")
        capture("键盘展开 · 图表收缩")
        XCTAssertGreaterThan(keyboard.frame.height, 0)
        XCTAssertLessThan(chart.frame.height, height)
        XCTAssertLessThanOrEqual(editor.frame.maxY, keyboard.frame.minY)
        editor.typeText(text)
        capture("键盘输入 · 未发送草稿")
        XCTAssertEqual(editor.value as? String, text)
        XCTAssertTrue(app.buttons["发送"].isEnabled)
        verifyLocked(reference)
        tap("收起键盘")
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        requireVisible(app.buttons["打开键盘"], "打开键盘")
        capture("收起键盘 · 草稿与引用保留")
        XCTAssertEqual(chart.frame.height, height, accuracy: 1)
        XCTAssertEqual(editor.value as? String, text)
        verifyLocked(reference)
    }

    func testFreeChart() {
        startPersonal()
        tap("自由看盘")
        verifyFullChart("02 自由看盘")
        chooseDrawing("框选提问", prompt: "点选起点")
        let start = chart.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.62))
        let end = chart.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        start.press(forDuration: 0.2, thenDragTo: end)
        let create = button(containing: "带图新建会话")
        requireVisible(create, "框选后带图新建会话")
        capture("框选完成 · 带图新建会话")
        XCTAssertTrue(create.isEnabled)
        create.tap()
        verifySplit("BTC · 新讨论")
        capture("带图新建 · BTC 新讨论")
        let reference = lockReference(range: true)
        enterDraft("BTC range 917", reference: reference)
    }

    func testSession() {
        openSessionChart()
        let fullHeight = chart.frame.height
        tap("对图讨论")
        verifySplit(session)
        capture("05 BTC 回踩确认 · 对图讨论")
        XCTAssertLessThan(chart.frame.height, fullHeight)
    }

    func testDraft() {
        openSessionChart()
        chooseDrawing("水平线", prompt: "点选价位")
        chart.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).tap()
        XCTAssertTrue(app.buttons["点选价位"].waitForNonExistence(timeout: 5))
        capture("全图 · 水平线落点")
        tap("对图讨论")
        verifySplit(session)
        let reference = lockReference(range: false)
        let initial = chart.frame.height
        let third = (1.0 / 3).formatted(.percent.precision(.fractionLength(0)))
        XCTAssertEqual(divider.value as? String, third)
        let distance = app.frame.height * 0.12
        dragDivider(by: distance)
        capture("上调图表占比")
        XCTAssertGreaterThan(chart.frame.height, initial + distance / 2)
        dragDivider(by: -distance * 1.75)
        capture("下调图表占比")
        XCTAssertLessThan(chart.frame.height, initial - distance / 3)
        divider.doubleTap()
        capture("双击恢复三分之一")
        XCTAssertEqual(divider.value as? String, third)
        XCTAssertEqual(chart.frame.height, initial, accuracy: 1)
        verifyLocked(reference)
        let draft = "BTC retest 917"
        enterDraft(draft, reference: reference)
        tap("全屏看图")
        verifyFullChart("草稿暂存 · 全屏看图")
        tap("返回来源")
        verifySplit(session)
        capture("全屏返回 · 原草稿与锁定引用")
        XCTAssertEqual(editor.value as? String, draft)
        XCTAssertEqual(chart.frame.height, initial, accuracy: 1)
        XCTAssertFalse(keyboard.exists)
        verifyLocked(reference)
    }

    private func dragDivider(by distance: CGFloat) {
        let start = divider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.2, thenDragTo: start.withOffset(CGVector(dx: 0, dy: distance)))
    }

    func testWatch() {
        startPersonal()
        tap("盯盘")
        let title = NSPredicate(format: "label CONTAINS 'ETH' AND label CONTAINS '跌破'")
        let reminder = app.buttons.matching(title).firstMatch
        revealRow(reminder, "ETH 跌破提醒")
        capture("02 Personal 盯盘 · ETH 跌破提醒")
        XCTAssertTrue(app.buttons["盯盘"].isSelected)
        let rowLabel = reminder.label
        reminder.tap()
        requireVisible(app.staticTexts["盯盘详情"], "盯盘详情")
        let heading = app.staticTexts.matching(title).firstMatch
        requireVisible(heading, "ETH 跌破提醒标题")
        XCTAssertTrue(rowLabel.contains(heading.label))
        let event = button(containing: "看当时")
        revealRow(event, "有行情的历史提醒")
        capture("03 ETH 跌破提醒 · 事件记录")
        XCTAssertNotNil(event.label.range(of: "[0-9]{2}:[0-9]{2}", options: .regularExpression))
        event.tap()
        let historical = app.buttons.matching(NSPredicate(format: "label ENDSWITH ' 当时'")).firstMatch
        requireVisible(historical, "当时行情时间")
        verifyChart("ETH")
        capture("04 ETH · 看当时")
        XCTAssertTrue(editor.isHittable)
        let cutoff = historical.label
        historical.tap()
        requireVisible(button(containing: "最新"), "最新行情")
        verifyChart("ETH")
        capture("05 ETH · 最新行情")
        XCTAssertFalse(app.buttons[cutoff].exists)
        tap("返回来源")
        requireVisible(app.staticTexts["盯盘详情"], "返回盯盘详情")
        requireVisible(heading, "原提醒标题")
        XCTAssertTrue(rowLabel.contains(heading.label))
        capture("06 返回原提醒详情")
        XCTAssertFalse(chart.exists)
        revealRow(app.buttons["看最新行情"], "看最新行情")
        capture("07 原提醒 · 看最新行情入口")
        tap("看最新行情")
        requireVisible(app.buttons["全屏看图"], "最新行情对图讨论")
        verifyChart("ETH")
        capture("08 从详情直接查看 ETH 最新行情")
        XCTAssertFalse(historical.exists)
        tap("返回来源")
        requireVisible(app.staticTexts["盯盘详情"], "从最新行情返回原提醒")
        requireVisible(heading, "原提醒标题")
        XCTAssertTrue(rowLabel.contains(heading.label))
        capture("09 最新行情返回盯盘详情")
        tap("返回")
        revealRow(app.buttons[rowLabel], "返回盯盘列表")
        XCTAssertTrue(app.buttons["盯盘"].isSelected)
        XCTAssertFalse(chart.exists)
    }
}
