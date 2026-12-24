import XCTest

/// iPhone Duo keeps its clock and camera in one corner of the screen, and Aux puts its own bars in the row beside them.
/// Every button there has to stay clear of that corner and of its neighbors, and still answer a tap.
///
/// XCTest can neither fold this phone nor turn it: setting `XCUIDevice.orientation` does nothing. So these check the
/// position the simulator is already in. Run them unfolded and folded, upright and on its side. A folded phone on its
/// side has the camera at the top left.
@MainActor
final class DuoLayoutUITests: XCTestCase {
    override func setUp() async throws {
        continueAfterFailure = false
        let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"]
        try XCTSkipUnless(model == "iPhone19,4", "The row beside the clock is an iPhone Duo layout.")
    }

    func testCodeHomeStaysClearOfTheClockAndCamera() {
        let app = launch(["-AuxScreen", "code"])
        let sidebar = app.buttons["Open sidebar"].firstMatch
        XCTAssertTrue(sidebar.waitForExistence(timeout: 120))
        check([
            "sidebar": sidebar,
            "title": app.buttons["Chats: Sample Mac"].firstMatch,
            "filter": app.buttons["Filter chats"].firstMatch,
            "search": app.buttons["Search chats"].firstMatch,
            "speak": app.buttons["Speak"].firstMatch,
            "Code": app.buttons["Code"].firstMatch,
            "Browse": app.buttons["Browse"].firstMatch,
            "More": app.buttons["More"].firstMatch,
        ], in: app)
        sidebar.tap()
        XCTAssertTrue(app.buttons["Close sidebar"].firstMatch.waitForExistence(timeout: 5), "The sidebar button should answer")
    }

    func testChatToolbarAnswersBesideTheClock() {
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s1"])
        let changes = app.buttons["Changes"].firstMatch
        XCTAssertTrue(changes.waitForExistence(timeout: 120))
        check([
            "back": app.buttons["Back"].firstMatch,
            "changes": changes,
            "chat actions": app.buttons["Chat actions"].firstMatch,
            "speak": app.buttons["Speak"].firstMatch,
            "Browse": app.buttons["Browse"].firstMatch,
        ], in: app)
        changes.tap()
        XCTAssertTrue(app.buttons["Go to a file"].firstMatch.waitForExistence(timeout: 45), "Changes should answer")
    }

    func testChatClosesFromTheRowBesideTheClock() {
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s1"])
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 120))
        back.tap()
        // The chat closes over whichever home was last open.
        XCTAssertTrue(back.waitForNonExistence(timeout: 10), "Back should answer")
        XCTAssertTrue(app.buttons["Open sidebar"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10))
    }

    func testBrowserBarStaysClearOfTheClockAndCamera() async throws {
        let server = try FixtureServer { path, _ in
            path == "/duo" ? .html("<!doctype html><title>Duo</title><meta name=viewport content='width=device-width'><h1>Duo fixture</h1>") : nil
        }
        try await server.start()
        defer { server.stop() }
        let page = try XCTUnwrap(server.base.appending(path: "duo").absoluteString
            .addingPercentEncoding(withAllowedCharacters: .alphanumerics))
        let app = launch(["-AuxPairLink", "aux://open?url=\(page)"])
        XCTAssertTrue(app.webViews.staticTexts["Duo fixture"].waitForExistence(timeout: 120))
        let orb = app.buttons["Ask Aux about this page"].firstMatch
        let tabs = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Tabs, ")).firstMatch
        check(["tabs": tabs, "page options": app.buttons["Page options"].firstMatch, "Aux": orb], in: app)
        orb.tap()
        XCTAssertTrue(app.descendants(matching: .any)["composer.field"].firstMatch.waitForExistence(timeout: 10))
    }

    /// With a sheet over half of the folded, upright phone, iOS stands the clock at the screen's side, in the header below
    /// its row.
    func testAHeaderBehindASheetStaysClearOfTheClock() {
        let app = launch(["-AuxScreen", "site"])
        let filter = app.buttons["Filter chats"].firstMatch
        XCTAssertTrue(filter.waitForExistence(timeout: 120))
        checkBehindSheet(["filter": filter, "search": app.buttons["Search chats"].firstMatch], in: app)
    }

    /// Right to left, the first sheet's close button is at the clock's end of its bar.
    func testASheetBehindASheetStaysClearOfTheClock() {
        let app = launch(["-AuxScreen", "playbooks", "-AppleTextDirection", "YES", "-NSForceRightToLeftWritingDirection", "YES"])
        let run = app.buttons["Run Deploy staging preview"].firstMatch
        XCTAssertTrue(run.wait(for: \.isHittable, toEqual: true, timeout: 120))
        let close = app.navigationBars["Fast Actions"].buttons.firstMatch
        let before = close.frame
        run.tap()
        let front = app.navigationBars["Deploy staging preview"].buttons.firstMatch
        XCTAssertTrue(front.wait(for: \.isHittable, toEqual: true, timeout: 10))
        checkBehindSheet(["close": close], in: app)
        front.tap()
        XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 10))
        settle()
        XCTAssertEqual(close.frame.midX, before.midX, accuracy: 1, "The first sheet should go back to its full width")
    }

    // MARK: Helpers

    /// Buttons under a sheet's dimming can't be tapped, only covered.
    private func checkBehindSheet(_ buttons: [String: XCUIElement], in app: XCUIApplication, line: UInt = #line) {
        settle()
        let screen = screen(of: app)
        let isFoldedUpright = max(screen.width, screen.height) < 900 && screen.height > screen.width
        let clock = isFoldedUpright ? CGRect(x: screen.maxX - 72, y: 82, width: 72, height: 78) : systemCorner(screen)
        print("Checking iPhone Duo behind a sheet at \(Int(screen.width)) by \(Int(screen.height))")
        for (name, button) in buttons.sorted(by: { $0.key < $1.key }) {
            XCTAssertTrue(button.exists, "\(name) is missing on \(screen.size)", line: line)
            XCTAssertFalse(clock.intersects(button.frame), "\(name) at \(button.frame) is under the clock on \(screen.size)", line: line)
        }
    }

    /// The bars glide to their places.
    private func settle() { _ = XCTWaiter.wait(for: [XCTestExpectation(description: "settle")], timeout: 2) }

    /// Where iOS draws the clock, the status ring and the camera, on the screen in use.
    private func systemCorner(_ screen: CGRect) -> CGRect {
        let height: CGFloat = 82
        if max(screen.width, screen.height) > 900 {
            return CGRect(x: screen.maxX - 144, y: 0, width: 144, height: height)
        }
        // Folded and on its side there is no clock, only the camera.
        return screen.width > screen.height
            ? CGRect(x: 0, y: 0, width: 84, height: height)
            : CGRect(x: screen.maxX - 200, y: 0, width: 200, height: height)
    }

    private func check(_ buttons: [String: XCUIElement], in app: XCUIApplication, line: UInt = #line) {
        settle()
        let screen = screen(of: app)
        let corner = systemCorner(screen)
        print("Checking iPhone Duo at \(Int(screen.width)) by \(Int(screen.height))")
        let named = buttons.sorted { $0.key < $1.key }
        for (name, button) in named {
            XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(name) can't be tapped on \(screen.size)", line: line)
            XCTAssertTrue(screen.contains(button.frame), "\(name) at \(button.frame) leaves \(screen.size)", line: line)
            XCTAssertFalse(corner.intersects(button.frame), "\(name) at \(button.frame) is under the clock or camera on \(screen.size)", line: line)
        }
        for (index, first) in named.enumerated() {
            for second in named.dropFirst(index + 1) {
                // Half a point allows for rounding between neighbors that touch.
                XCTAssertFalse(first.value.frame.insetBy(dx: 0.5, dy: 0.5).intersects(second.value.frame),
                               "\(first.key) at \(first.value.frame) overlaps \(second.key) at \(second.value.frame)", line: line)
            }
        }
    }

    /// The window's frame turns with the phone. The app's own frame keeps the panel's native shape.
    private func screen(of app: XCUIApplication) -> CGRect { app.windows.firstMatch.frame }

    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxSpaceMode", "light"] + arguments
        app.launch()
        return app
    }
}
