import XCTest

/// Exercise WebKit in the actual zoom cover. A short page must still bounce, reload in place and leave
/// the browser bar in charge of opening the deck.
final class BrowserGestureUITests: XCTestCase {
    @MainActor
    func testPageRefreshChatAndTabDeck() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone browser gestures")
        continueAfterFailure = false
        let title = "Gesture fixture \(UUID().uuidString.prefix(8))"
        let server = try FixtureServer { path, _ in
            guard path == "/gestures" else { return nil }
            return .html("""
                <!doctype html><title>\(title)</title>
                <meta name="viewport" content="width=device-width,initial-scale=1">
                <button id="marker"></button>
                <script>
                sessionStorage.loads = Number(sessionStorage.loads || 0) + 1;
                document.getElementById('marker').textContent = 'Page load ' + sessionStorage.loads;
                </script>
                """)
        }
        try await server.start()
        defer { server.stop() }
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxScreen", "home", "-AuxTabLayout", "deck"]
        app.launch()
        defer { app.terminate() }
        let orb = app.buttons["Ask Aux about this page"].firstMatch
        let composer = app.descendants(matching: .any)["composer.field"].firstMatch
        XCTAssertTrue(app.buttons["Search or enter address"].firstMatch.waitForExistence(timeout: 120))
        try openPage(server.base.appending(path: "gestures"))
        XCTAssertTrue(app.webViews.buttons["Page load 1"].waitForExistence(timeout: 30))
        XCTAssertTrue(orb.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertFalse(composer.exists)

        orb.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        // Pull the sheet past its dismissal threshold, even on a tall phone.
        let header = app.navigationBars.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        header.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.8)))
        XCTAssertTrue(composer.waitForNonExistence(timeout: 5))
        XCTAssertTrue(orb.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertNotEqual(orb.value as? String, "Quick actions open")

        // Releasing a hold without selecting a row cancels. No synthetic tap may follow.
        orb.press(forDuration: 0.6)
        XCTAssertNotEqual(orb.value as? String, "Quick actions open")
        XCTAssertFalse(composer.exists)
        let page = app.webViews.firstMatch
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            .press(forDuration: 0.1, thenDragTo: page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.78)))
        XCTAssertTrue(app.webViews.buttons["Page load 2"].waitForExistence(timeout: 10))
        XCTAssertTrue(orb.isHittable)

        let bar = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: app.frame.midX, dy: orb.frame.midY))
        bar.press(forDuration: 0.1, thenDragTo: bar.withOffset(CGVector(dx: 0, dy: -180)))
        let card = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(orb.waitForNonExistence(timeout: 5))
        card.tap()
        XCTAssertTrue(orb.waitForExistence(timeout: 10))

        // The counter still takes an ordinary tap independently of swipes.
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Tabs, ")).firstMatch.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(orb.waitForNonExistence(timeout: 5))
        card.tap()
        XCTAssertTrue(orb.waitForExistence(timeout: 10))

        // Drag to New Tab, the first shortcut above the orb.
        let center = orb.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        center.press(forDuration: 0.6, thenDragTo: center.withOffset(CGVector(dx: -65, dy: -62)))
        XCTAssertTrue(app.buttons["Ask Aux"].waitForExistence(timeout: 10))
        XCTAssertFalse(composer.exists)
    }

    @MainActor
    func testRefreshOnlyOnDeliberatePullAtTopAndCanRepeat() async throws {
        continueAfterFailure = false
        let title = "Article \(UUID().uuidString.prefix(8))"
        let server = try FixtureServer { path, _ in
            guard path == "/article" else { return nil }
            return .html("""
                <!doctype html><title>\(title)</title>
                <meta name="viewport" content="width=device-width,initial-scale=1">
                <style>
                body { height: 600vh; font: 18px system-ui; background: linear-gradient(white, skyblue) }
                header { position: fixed; inset: 15% 0 auto; text-align: center }
                button { padding: 12px; font: inherit }
                </style>
                <header><button id="page"></button>
                <button id="position">Top</button></header>
                <script>
                sessionStorage.loads = Number(sessionStorage.loads || 0) + 1;
                document.getElementById('page').textContent = 'Visit ' + sessionStorage.loads;
                onscroll = () => document.getElementById('position').textContent = scrollY > 0 ? 'In article' : 'Top';
                </script>
                """)
        }
        try await server.start()
        defer { server.stop() }
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxScreen", "home"]
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["Search or enter address"].firstMatch.waitForExistence(timeout: 30))
        try openPage(server.base.appending(path: "article"))
        let page = app.webViews.firstMatch
        let first = page.buttons["Visit 1"]
        XCTAssertTrue(first.waitForExistence(timeout: 20))

        func drag(_ distance: CGFloat, velocity: XCUIGestureVelocity = .slow) {
            let start = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: distance < 0 ? 0.81 : 0.30))
            start.press(forDuration: 0.08, thenDragTo: start.withOffset(CGVector(dx: 0, dy: distance)),
                        withVelocity: velocity, thenHoldForDuration: 0.2)
        }
        let height = page.frame.height
        let controls = app.buttons["Ask Aux about this page"].firstMatch
        XCTAssertTrue(controls.waitForExistence(timeout: 5))
        drag(-height * 0.61)
        let middle = page.buttons["In article"]
        XCTAssertTrue(middle.waitForExistence(timeout: 5))
        XCTAssertTrue(controls.waitForNonExistence(timeout: 5))
        // Give WebKit time to recognize the short reversal without changing its distance.
        drag(24, velocity: XCUIGestureVelocity(75))
        XCTAssertTrue(controls.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let distance = height * 0.46
        drag(distance)
        XCTAssertTrue(first.isHittable)
        XCTAssertTrue(middle.isHittable)
        drag(height * 0.19)
        XCTAssertTrue(page.buttons["Top"].waitForExistence(timeout: 5))
        drag(36)
        XCTAssertTrue(first.isHittable)
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        for visit in 2...3 {
            if isPad {
                // BrowserScreen leaves interactive dismissal enabled on iPad.
                // A swipe returns to the deck. Only an explicit reload should revisit the page.
                page.swipeDown(velocity: .fast)
                let card = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
                XCTAssertTrue(card.wait(for: \.isHittable, toEqual: true, timeout: 10))
                card.tap()
                XCTAssertTrue(page.buttons["Visit \(visit - 1)"].waitForExistence(timeout: 10))
                let options = app.buttons["Page options"].firstMatch
                XCTAssertTrue(options.wait(for: \.isHittable, toEqual: true, timeout: 5))
                options.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
                let reload = app.descendants(matching: .any)["Reload"].firstMatch
                XCTAssertTrue(reload.wait(for: \.isHittable, toEqual: true, timeout: 5))
                reload.tap()
            } else {
                drag(distance)
            }
            XCTAssertTrue(page.buttons["Visit \(visit)"].waitForExistence(timeout: 10))
            XCTAssertTrue(page.buttons["Top"].isHittable)
        }
    }

    @MainActor
    func testPageMenuReturnsToChat() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone browser gestures")
        continueAfterFailure = false
        let server = try FixtureServer { _, _ in
            .html("<!doctype html><title>Chat link</title><meta name='viewport' content='width=device-width'><h1>Opened from chat</h1>")
        }
        try await server.start()
        defer { server.stop() }
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxScreen", "agent"]
        app.launch()
        defer { app.terminate() }
        let composer = app.descendants(matching: .any)["composer.field"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 120))
        try openPage(server.base)
        let options = app.buttons["Page options"].firstMatch
        XCTAssertTrue(options.wait(for: \.isHittable, toEqual: true, timeout: 10))
        options.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        let back = app.descendants(matching: .any)["Back to Chat"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "browser-return-to-chat"
        shot.lifetime = .keepAlways
        add(shot)
        back.tap()
        XCTAssertTrue(options.waitForNonExistence(timeout: 5))
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
    }

    // XCUIApplication.open relaunches the app and discards the existing screen.
    @MainActor
    private func openPage(_ url: URL) throws {
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "aux://open?url=\(url.absoluteString)")))
    }
}
