import XCTest

@MainActor final class BridgeTests: XCTestCase {
    func testDrag() throws {
        let app = XCUIApplication()
        app.activate()
        let chart = app.otherElements["chart"]
        guard chart.waitForExistence(timeout:10), app.staticTexts["ETH · 1h   3470.5"].exists else { XCTFail(app.debugDescription); return }
        app.buttons["离线"].tap()
        let before = XCTAttachment(screenshot: app.screenshot()); before.lifetime = .keepAlways; add(before)
        let start = chart.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 118.0/400))
        start.press(forDuration: 0.3, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 80)), withVelocity: XCUIGestureVelocity(rawValue: 48), thenHoldForDuration: 0.25)
    }
    func testConnect() {
        let app = XCUIApplication()
        app.activate()
        XCTAssertTrue(app.buttons["连接"].waitForExistence(timeout:5))
        app.buttons["连接"].tap()
    }
    private let text = "Keep my draft 917"
    func testPrepareDraft() throws {
        let app = XCUIApplication()
        app.activate()
        XCTAssertTrue(app.otherElements["chart"].waitForExistence(timeout:5))
        app.buttons["引用原讨论"].tap()
        let field = app.textFields["localDraft"]
        field.tap()
        field.typeText(text + "\n")
        XCTAssertEqual(field.value as? String, text)
        XCTAssertTrue(app.buttons["已引用原讨论"].exists)
    }
    func testStartHistory() {
        let app = XCUIApplication()
        app.activate()
        app.buttons["读取原消息"].tap()
        XCTAssertTrue(app.staticTexts["消息请求中"].waitForExistence(timeout:3))
    }
    func testLateResponse() {
        let app = XCUIApplication()
        app.activate()
        XCTAssertTrue(app.staticTexts["旧响应已隔离"].waitForExistence(timeout:15))
        XCTAssertTrue(app.staticTexts["授权已失效，请重新连接"].exists)
        XCTAssertFalse(app.otherElements["chart"].exists)
        XCTAssertFalse(app.buttons["已引用原讨论"].exists)
        XCTAssertEqual(app.textFields["localDraft"].value as? String, text)
    }
    func testInvalidateAccess() {
        let app = XCUIApplication()
        app.activate()
        XCTAssertTrue(app.buttons["已引用原讨论"].exists)
        XCTAssertEqual(app.textFields["localDraft"].value as? String, text)
        app.buttons["刷新"].tap()
        XCTAssertTrue(app.staticTexts["授权已失效，请重新连接"].waitForExistence(timeout:5))
        XCTAssertFalse(app.buttons["已引用原讨论"].exists)
        XCTAssertFalse(app.buttons["引用原讨论"].exists)
        XCTAssertFalse(app.buttons["关联"].exists)
        XCTAssertFalse(app.otherElements["chart"].exists)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format:"label CONTAINS '3470.5' OR label CONTAINS '已授权' OR label CONTAINS '跌破提醒'")).firstMatch.exists)
        XCTAssertEqual(app.textFields["localDraft"].value as? String, text)
    }
    func testReauthorize() {
        let app = XCUIApplication()
        app.activate()
        XCTAssertTrue(app.otherElements["chart"].waitForExistence(timeout:5))
        XCTAssertTrue(app.buttons["引用原讨论"].exists)
        XCTAssertFalse(app.buttons["已引用原讨论"].exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format:"label CONTAINS '按 3470.5 生效'")).firstMatch.waitForExistence(timeout:5))
        XCTAssertEqual(app.textFields["localDraft"].value as? String, text)
    }
    func testRefresh() {
        let app = XCUIApplication()
        app.activate()
        app.buttons["刷新"].tap()
        app.buttons["关联"].tap()
    }
}
