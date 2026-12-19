import XCTest

@MainActor
final class WidgetsAndDetailsUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    func testWidgetDockOpensGalleryOutsideTheWebPage() {
        let app = launch(["-AuxScreen", "home", "-AuxPairedWidgetsDemo", "YES", "-AuxPins", "widgets"])
        let widgets = app.buttons["Widgets"].firstMatch
        XCTAssertTrue(widgets.waitForExistence(timeout: 45))
        XCTAssertFalse(app.descendants(matching: .any)["widget.london"].exists)
        widgets.tap()
        let clock = app.descendants(matching: .any)["widget.london"].firstMatch
        XCTAssertTrue(clock.waitForExistence(timeout: 15))
        keep("widgets-gallery")
        clock.tap()
        XCTAssertTrue(app.switches["Pin to New Tab on Mac"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.switches["Pause updates"].firstMatch.exists)
        keep("widget-controls")
    }

    func testLongPressShowsReplyDetailsWithoutMovingTheTranscript() {
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s4"])
        let reply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'grouped by what people'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 45))
        // Establish a bottom-aligned transcript before measuring the long press.
        let latest = app.buttons["Jump to latest"].firstMatch
        if latest.exists {
            let end = reply.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            end.withOffset(CGVector(dx: 0, dy: 140)).press(forDuration: 0.08, thenDragTo: end,
                                                               withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        XCTAssertTrue(app.buttons["Jump to latest"].firstMatch.waitForNonExistence(timeout: 5))
        let rate = app.staticTexts["Tokens per second"].firstMatch
        XCTAssertFalse(rate.exists)
        keep("message-quiet")
        let top = reply.frame.minY
        reply.press(forDuration: 0.7)
        let details = app.buttons["Reply Details"].firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Copy"].firstMatch.exists)
        XCTAssertTrue(app.buttons["Pin to Context"].firstMatch.exists)
        details.tap()
        XCTAssertTrue(rate.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["84.6 tok/s"].firstMatch.exists)
        keep("message-details")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(rate.waitForNonExistence(timeout: 10))
        XCTAssertEqual(reply.frame.minY, top, accuracy: 1)
    }

    func testInteractiveWidgetKeepsItsEditAfterReopening() {
        let app = launch(["-AuxScreen", "widgets", "-AuxPairedWidgetsDemo", "YES"])
        let note = app.descendants(matching: .any)["widget.note"].firstMatch
        XCTAssertTrue(note.waitForExistence(timeout: 45))
        // A lazily prepared WebKit thumbnail can exist below the visible
        // gallery before UIKit has an activation point for it.
        if !app.frame.contains(note.frame) { app.swipeUp() }
        XCTAssertTrue(note.wait(for: \.isHittable, toEqual: true, timeout: 5))
        note.tap()
        let field = app.webViews.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 12))
        field.tap()
        field.typeText("Review on Friday")
        let back = app.navigationBars.buttons.firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 8))
        back.tap()
        XCTAssertTrue(note.waitForExistence(timeout: 8))
        note.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 12))
        XCTAssertEqual(field.value as? String, "Review on Friday")
        keep("widget-interactive")
    }

    func testDetailPreferencesCanShowJustOneMetricAndReset() {
        let app = launch(["-AuxScreen", "settings"])
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 30))
        let row = app.descendants(matching: .any)["Message Details"].firstMatch
        reveal(row, in: app)
        row.tap()
        let speed = app.switches["Tokens per second"].firstMatch
        XCTAssertTrue(speed.waitForExistence(timeout: 10))
        reveal(speed, in: app)
        // A native switch's accessibility frame includes its entire row. Tap
        // the trailing track, then wait for its animation to complete.
        if speed.value as? String != "1" {
            speed.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        }
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == '1'"), object: speed)
        wait(for: [enabled], timeout: 5)
        keep("message-settings")
        let reset = app.buttons["Clear all"].firstMatch
        reveal(reset, in: app)
        reset.tap()
        if !speed.exists { app.swipeDown(velocity: .slow) }
        let disabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == '0'"), object: speed)
        wait(for: [disabled], timeout: 5)
    }

    func testMoreCanPinWidgetsToTheDock() {
        let app = launch(["-AuxScreen", "more", "-AuxPairedWidgetsDemo", "YES", "-AuxPins", "routines"])
        let card = app.buttons["Widgets"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 45))
        card.tap()
        let options = app.buttons["Widget options"].firstMatch
        XCTAssertTrue(options.waitForExistence(timeout: 15))
        options.tap()
        app.buttons["Pin to Dock"].firstMatch.tap()
        app.buttons["Done"].firstMatch.tap()
        app.buttons["Browse"].firstMatch.tap()
        let pin = app.buttons["Widgets"].firstMatch
        XCTAssertTrue(pin.waitForExistence(timeout: 10))
        XCTAssertTrue(pin.isHittable)
        keep("widgets-pinned")
    }

    func testWidgetsInLandscape() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch(["-AuxScreen", "widgets", "-AuxPairedWidgetsDemo", "YES", "-AuxSpaceMode", "light"])
        let clock = app.descendants(matching: .any)["widget.london"].firstMatch
        XCTAssertTrue(clock.waitForExistence(timeout: 45))
        XCTAssertTrue(clock.isHittable)
        keep("widgets-landscape")
    }

    private func reveal(_ row: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<8 {
            if row.exists, row.isHittable { return }
            app.swipeUp(velocity: .slow)
        }
        XCTAssertTrue(row.exists && row.isHittable)
    }

    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample"] + arguments
        app.launch()
        #if targetEnvironment(simulator)
        // A run of the app tests can leave the system notification request
        // covering the transcript. Decline just that alert on a fresh simulator.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.matching(NSPredicate(format: "label CONTAINS %@", "Aux” Would Like to Send You Notifications")).firstMatch
        if alert.exists {
            let decline = alert.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Don' AND label ENDSWITH 'Allow'")).firstMatch
            if decline.exists { decline.tap() }
        }
        #endif
        return app
    }

    private func keep(_ title: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = title
        shot.lifetime = .keepAlways
        add(shot)
    }
}
