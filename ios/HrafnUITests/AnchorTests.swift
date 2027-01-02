import XCTest

@MainActor final class AnchorTests: XCTestCase {
    private let app = XCUIApplication()
    private var chart: XCUIElement { app.otherElements["chart"] }
    private var editor: XCUIElement { app.textViews["消息输入框"] }
    private let period = 900_000

    private func tap(_ label: String) {
        let button = app.buttons.matching(NSPredicate(format:"label CONTAINS %@", label)).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout:20), label)
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual:true, timeout:5), label)
        XCTAssertTrue(button.isEnabled, label)
        button.tap()
    }

    private struct Snapshot {
        let market: String
        let viewport: [String]
        let lastClose: Int
        let reference: [String]
        let asOf: Int
        let count: Int
    }

    private func snapshot(_ interval: String, _ source: String, at cutoff: Int = 0) throws -> Snapshot {
        let prefix = "chart.\(interval).\(source).\(cutoff)|"
        let quote = app.staticTexts.matching(NSPredicate(format:"identifier BEGINSWITH %@", prefix)).firstMatch
        XCTAssertTrue(quote.waitForExistence(timeout:30), prefix)
        let identifier = quote.identifier
        let evidence = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        evidence.name = identifier
        evidence.lifetime = .keepAlways
        add(evidence)
        let fields = identifier.components(separatedBy:"|")
        XCTAssertEqual(fields.count, 14)
        let result = Snapshot(market:fields[1], viewport:Array(fields[2...5]), lastClose:try XCTUnwrap(Int(fields[6])),
                              reference:Array(fields[7...11]), asOf:try XCTUnwrap(Int(fields[12])), count:try XCTUnwrap(Int(fields[13])))
        XCTAssertGreaterThan(result.lastClose, 0)
        XCTAssertLessThanOrEqual(result.lastClose, result.asOf)
        if cutoff > 0 {
            XCTAssertEqual(result.asOf, cutoff)
            XCTAssertEqual(result.lastClose, cutoff - cutoff % period)
            XCTAssertEqual(result.count, 10)
            XCTAssertTrue(app.buttons["播放回放"].exists)
        }
        return result
    }

    func testTenCandleReplay() throws {
        continueAfterFailure = false
        app.activate()
        tap("自由看盘")
        let free = try snapshot("15m", "selection")
        let left = try XCTUnwrap(Int(free.viewport[0]))
        let right = try XCTUnwrap(Int(free.viewport[1]))
        let end = free.lastClose - 6 * period
        let start = end - 10 * period
        XCTAssertGreaterThan(start, left)
        XCTAssertLessThan(end, right)
        func point(_ time: Int, _ y: CGFloat) -> XCUICoordinate {
            let x = CGFloat(time - left) / CGFloat(right - left)
            return chart.coordinate(withNormalizedOffset:CGVector(dx:x, dy:y))
        }
        tap("画笔")
        tap("框选提问")
        XCTAssertTrue(app.buttons["点选起点"].waitForExistence(timeout:5))
        point(start, 0.62).press(forDuration:0.2, thenDragTo:point(end, 0.35))
        tap("带图新建会话")
        let original = [free.market, "15m", String(free.asOf), String(start), String(end)]
        XCTAssertTrue(app.buttons["只看会话"].waitForExistence(timeout:30))
        let selection = try snapshot("15m", "selection")
        XCTAssertEqual(selection.reference, original)
        XCTAssertEqual(selection.count, 10)
        let summary = app.staticTexts["rangeSummary"]
        XCTAssertTrue(summary.waitForExistence(timeout: 8))
        for field in ["H ", "L ", "C "] { XCTAssertTrue(summary.label.contains(field)) }
        tap("继续看图")
        XCTAssertEqual(try snapshot("15m", "selection").reference, original)
        tap("返回来源")
        tap("引用 \(free.market) · 15m")
        XCTAssertEqual(try snapshot("15m", "draft").reference, original)
        app.buttons["15m"].firstMatch.tap()
        tap("1 小时")
        let hour = try snapshot("1h", "draft")
        XCTAssertEqual(hour.reference, original)
        // Move the live viewport so a reset to the engine default cannot pass.
        chart.coordinate(withNormalizedOffset:CGVector(dx:0.25, dy:0.45)).press(forDuration:0.2,
            thenDragTo:chart.coordinate(withNormalizedOffset:CGVector(dx:0.43, dy:0.45)))
        let live = try snapshot("1h", "draft")
        XCTAssertNotEqual(live.viewport, hour.viewport)
        XCTAssertEqual(live.reference, original)
        tap("只看会话")
        XCTAssertTrue(editor.waitForExistence(timeout:10))
        editor.tap()
        editor.typeText("Describe the selected ten candles only. No tools or orders.")
        let submit = app.buttons["sendMessage"]
        XCTAssertTrue(submit.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        submit.tap()
        XCTAssertTrue(app.buttons["撤销引用"].waitForNonExistence(timeout:30))
        let draft = "Keep this draft"
        editor.tap()
        editor.typeText(draft)
        tap("收起键盘")
        let message = "\(free.market) · 15m · 查看原图"
        let originalButton = app.buttons.matching(NSPredicate(format:"label CONTAINS %@", message)).firstMatch
        if !originalButton.waitForExistence(timeout:5) || !originalButton.isHittable {
            for _ in 0..<5 {
                if originalButton.exists && originalButton.isHittable { break }
                app.scrollViews.firstMatch.swipeDown()
            }
        }
        tap(message)
        let history = try snapshot("15m", "history", at:free.asOf)
        XCTAssertEqual(history.market, free.market)
        XCTAssertEqual(history.reference, original)
        // A new message may already be at the latest close. Replay four real closed bars.
        for offset in [1, 2, 3, 4, 3, 2, 1, 0].enumerated() {
            tap(offset.offset < 4 ? "后退一根" : "推进一根")
            let step = try snapshot("15m", "history", at:history.lastClose - offset.element * period)
            XCTAssertEqual(step.market, free.market)
            XCTAssertEqual(step.reference, original)
        }
        tap("返回来源")
        let restored = try snapshot("1h", "selection")
        XCTAssertEqual(restored.market, live.market)
        XCTAssertEqual(restored.viewport, live.viewport)
        XCTAssertEqual(editor.value as? String, draft)
        XCTAssertTrue(originalButton.exists)
    }
}
