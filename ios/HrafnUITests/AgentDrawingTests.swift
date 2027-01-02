import XCTest

@MainActor final class AgentDrawingTests: XCTestCase {
    private let app = XCUIApplication()

    // Start in an isolated ordinary Session with an empty draft and one visible
    // reply containing a current horizontal line inside the live price range.
    func testAdjustOriginalAndAttachCopy() throws {
        continueAfterFailure = false
        app.activate()
        let sessions = app.buttons["会话列表"]
        XCTAssertTrue(sessions.waitForExistence(timeout: 15))
        sessions.tap()
        let row = app.buttons["BTC · 原稿复验"]
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        row.tap()
        let entry = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'agentOriginal.'")).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 15))
        let source = String(entry.identifier.dropFirst("agentOriginal.".count))
        let history = app.staticTexts["agentHistory.\(source)"]
        entry.tap()
        XCTAssertTrue(history.waitForExistence(timeout: 10))
        let price = try XCTUnwrap(history.value as? String)
        let adjust = app.buttons["调整副本"]
        XCTAssertTrue(adjust.waitForExistence(timeout: 15))
        XCTAssertTrue(adjust.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertFalse(app.buttons["撤销引用"].exists)
        adjust.tap()

        let copy = app.staticTexts.matching(NSPredicate(format: "identifier BEGINSWITH 'agentCopy.'")).firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 20))
        let identity = copy.identifier.components(separatedBy: ".")
        XCTAssertEqual(identity.count, 4)
        XCTAssertNotNil(UUID(uuidString: identity[1]))
        XCTAssertNotEqual(identity[1], identity[2])
        XCTAssertEqual(identity.suffix(2).joined(separator: "."), source)
        XCTAssertEqual(copy.value as? String, price)
        let quote = app.staticTexts.matching(NSPredicate(format: "identifier BEGINSWITH 'chart.' AND identifier CONTAINS '.selection.'")).firstMatch
        XCTAssertTrue(quote.waitForExistence(timeout: 10))
        let fields = quote.identifier.components(separatedBy: "|")
        XCTAssertGreaterThan(fields.count, 5)
        let low = try XCTUnwrap(Double(fields[4])), high = try XCTUnwrap(Double(fields[5]))
        let y = (high - (try XCTUnwrap(Double(price)))) / (high - low)
        XCTAssertTrue((0...1).contains(y))
        let chart = app.otherElements["chart"]
        let start = chart.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: y))
        start.press(forDuration: 0.25, thenDragTo: start.withOffset(CGVector(dx: 0, dy: y > 0.5 ? -30 : 30)))
        let adjusted = try XCTUnwrap(copy.value as? String)
        XCTAssertNotEqual(adjusted, price)
        XCTAssertEqual(copy.identifier, identity.joined(separator: "."))
        let attach = app.buttons["引用副本追问"]
        XCTAssertTrue(attach.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        attach.tap()
        XCTAssertTrue(attach.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["撤销引用"].exists)
        let latest = app.buttons.matching(NSPredicate(format: "label CONTAINS '最新'")).firstMatch
        latest.tap()
        XCTAssertTrue(history.waitForExistence(timeout: 10))
        XCTAssertEqual(history.value as? String, price)
        XCTAssertTrue(app.buttons["撤销引用"].exists)
        let original = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        original.name = "调整后返回原稿"
        original.lifetime = .keepAlways
        add(original)
        let editor = app.textViews["消息输入框"]
        editor.tap()
        editor.typeText("real Compare original support \(price) and adjusted support \(adjusted) in the attached BTC 15m chart. Which level is higher? Explain the difference in one sentence. No trades.")
        app.buttons["sendMessage"].tap()
        XCTAssertTrue(app.buttons["撤销引用"].waitForNonExistence(timeout: 30))
        let sent = app.buttons.matching(NSPredicate(format: "label CONTAINS '查看原图'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts.matching(identifier: "agentReply").element(boundBy: 1).waitForExistence(timeout: 120))
        let answer = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        answer.name = "调整副本追问和回复"
        answer.lifetime = .keepAlways
        add(answer)
    }
}
