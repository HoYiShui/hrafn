import XCTest

// Separate app launches share one isolated Core identity. For the interrupted
// case the host withholds the accepted response and recovery until relaunch.
final class SubmissionTests: XCTestCase {
    private let app = XCUIApplication()
    private var editor: XCUIElement { app.textViews["消息输入框"] }
    private let question = "Discuss this support. No actions."
    private let next = " Keep my edit"

    private func tap(_ name: String) {
        let button = app.buttons[name].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 12), name)
        button.tap()
    }

    private func open(_ name: String) {
        continueAfterFailure = false
        app.activate()
        tap("会话列表")
        tap(name)
        XCTAssertTrue(editor.waitForExistence(timeout: 12))
    }

    private func lockLine() {
        XCTAssertTrue((editor.value as? String ?? "").isEmpty)
        tap("本会话全图")
        let chart = app.otherElements["chart"]
        XCTAssertTrue(app.buttons["画笔"].wait(for: \.isEnabled, toEqual: true, timeout: 20))
        tap("画笔")
        tap("水平线")
        XCTAssertTrue(app.buttons["点选价位"].waitForExistence(timeout: 8))
        chart.coordinate(withNormalizedOffset: .init(dx: 0.43, dy: 0.33)).tap()
        tap("对图讨论")
        let temporary = app.buttons.matching(NSPredicate(format: "label CONTAINS '引用 BTC · 15m'")).firstMatch
        XCTAssertTrue(temporary.waitForExistence(timeout: 10))
        temporary.tap()
        XCTAssertTrue(temporary.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["撤销引用"].exists)
    }

    private func submit() {
        editor.tap()
        editor.typeText(question)
        tap("sendMessage")
    }

    func testInterruptedSubmission() {
        open("BTC · 附件恢复")
        lockLine()
        submit()
        let issue = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '核对' OR label CONTAINS '503'")).firstMatch
        XCTAssertTrue(issue.waitForExistence(timeout: 15))
        editor.tap()
        editor.typeText(next)
        XCTAssertEqual(editor.value as? String, question + next)
    }

    func testResumeSubmission() {
        open("BTC · 附件恢复")
        XCTAssertTrue(app.buttons["BTC · 15m · 查看原图"].waitForExistence(timeout: 20))
        XCTAssertEqual(editor.value as? String, question + next)
        XCTAssertTrue(app.buttons["撤销引用"].exists)
        tap("本会话全图")
        XCTAssertTrue(app.images["已同步"].waitForExistence(timeout: 20))
    }

    func testPriceChangedAfterLock() {
        open("BTC · 附件变更")
        lockLine()
        let chart = app.otherElements["chart"]
        let price = app.staticTexts["annotationPrice"]
        XCTAssertTrue(price.waitForExistence(timeout: 8))
        let before = price.label
        let y = (price.frame.midY - chart.frame.minY) / chart.frame.height
        chart.coordinate(withNormalizedOffset: .init(dx: 0.42, dy: y)).press(forDuration: 0.25,
            thenDragTo: chart.coordinate(withNormalizedOffset: .init(dx: 0.42, dy: y + 0.18)))
        XCTAssertNotEqual(price.label, before)
        submit()
        let warning = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '标注已变化，未关联原消息'")).firstMatch
        XCTAssertTrue(warning.waitForExistence(timeout: 20))
        // A changed selection remains available as a new, unlocked reference.
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS '引用 BTC · 15m'")).firstMatch.exists)
        XCTAssertTrue((editor.value as? String ?? "").isEmpty)
        let snapshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        snapshot.name = "原附件已受理，现价未关联"
        snapshot.lifetime = .keepAlways
        add(snapshot)
    }
}
