import XCTest

// The isolated host supplies the same preview.pipe pairing on both launches,
// a fixed BTC market and an empty local and target workspace for this test.
@MainActor final class StandaloneTests: XCTestCase {
    private let app = XCUIApplication()

    private func button(_ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format:"label CONTAINS %@", label)).firstMatch
    }

    private func tap(_ label: String) {
        let item = button(label)
        XCTAssertTrue(item.waitForExistence(timeout:20), label)
        XCTAssertTrue(item.wait(for: \.isEnabled, toEqual:true, timeout:15), label)
        item.tap()
    }

    private func tapLine() {
        XCTAssertTrue(button("画笔").wait(for: \.isEnabled, toEqual:true, timeout:20))
        let chart = app.otherElements["chart"]
        XCTAssertTrue(chart.waitForExistence(timeout:20))
        chart.coordinate(withNormalizedOffset:CGVector(dx:0.45, dy:0.37)).tap()
    }

    private func bind() {
        XCTAssertTrue(button("画笔").wait(for: \.isEnabled, toEqual:true, timeout:20))
        tap("对图讨论")
        tap("BTC · 独立绑定")
        // The isolated host can fail the first target workspace GET once.
        let retry = button("请求未完成（503）")
        if retry.waitForExistence(timeout:3) {
            XCTAssertFalse(button("引用 BTC · 15m").exists)
            retry.tap()
        }
        XCTAssertTrue(button("引用 BTC · 15m").waitForExistence(timeout:30))
        tap("全屏看图")
        XCTAssertTrue(app.images["已同步"].waitForExistence(timeout:30))
    }

    func testSaveBeforeColdStart() {
        continueAfterFailure = false
        app.activate()
        tap("自由看盘")
        tap("画笔")
        tap("水平线")
        XCTAssertTrue(button("点选价位").waitForExistence(timeout:5))
        tapLine()
        tap("画笔")
        XCTAssertTrue(button("删除标注").waitForExistence(timeout:5))
    }

    func testReopenAndBindTwice() {
        continueAfterFailure = false
        app.activate()
        tap("自由看盘")
        tapLine()
        tap("画笔")
        XCTAssertTrue(button("删除标注").waitForExistence(timeout:5))
        tap("关闭")
        bind()
        tap("返回来源")
        tap("返回来源")
        bind()
        // Hit-test the target itself. A second coincident copy would survive one deletion.
        tapLine()
        tap("画笔")
        tap("删除标注")
        XCTAssertTrue(app.images["已同步"].waitForExistence(timeout:30))
        tapLine()
        tap("画笔")
        XCTAssertTrue(button("水平线").waitForExistence(timeout:5))
        XCTAssertFalse(button("删除标注").exists)
    }
}
