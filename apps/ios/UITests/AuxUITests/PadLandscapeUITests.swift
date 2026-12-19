import XCTest

/// A wide iPad held in landscape keeps Code's columns side by side, and an open chat stays beside its inspector
/// rather than under it. Each test keeps a screenshot of what it checked.
@MainActor
final class PadLandscapeUITests: XCTestCase {
    override func setUp() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Landscape columns are an iPad layout.")
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    override func tearDown() async throws {
        XCUIDevice.shared.orientation = .portrait
    }

    func testCodeHomeShowsItsColumnsInLandscape() {
        let app = launch(["-AuxScreen", "code"])
        let chat = app.staticTexts["Fix the flaky sign-in test"].firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 120))
        XCTAssertTrue(app.staticTexts["No Chat Open"].exists)
        keep("ipad-landscape-code-home")
    }

    func testAChatStaysBesideItsChangesInLandscape() throws {
        let overlay = openCodeWorkspace()
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s1", "-AuxInspector", "changes"])
        let fields = app.descendants(matching: .any).matching(identifier: "composer.field")
        let commit = app.buttons["Commit"].firstMatch
        XCTAssertTrue(fields.firstMatch.waitForExistence(timeout: 120))
        let field = try XCTUnwrap(fields.allElementsBoundByIndex.max { $0.frame.minX < $1.frame.minX })
        XCTAssertTrue(field.waitForExistence(timeout: 120))
        XCTAssertTrue(commit.waitForExistence(timeout: 30))
        // The chat's approval, its last button included, stays clear of the inspector beside it.
        let decline = app.buttons["Decline"].firstMatch
        XCTAssertTrue(decline.waitForExistence(timeout: 30))
        if overlay {
            XCTAssertTrue(commit.isHittable)
            XCTAssertFalse(decline.isHittable)
            keep("ipad-landscape-changes-overlay")
            closeChangesOverlay(app)
            XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertTrue(decline.wait(for: \.isHittable, toEqual: true, timeout: 5))
            let changes = app.buttons["Changes"].firstMatch
            XCTAssertTrue(changes.isHittable)
            XCTAssertLessThanOrEqual(decline.frame.maxX, app.frame.maxX)
            changes.tap()
            XCTAssertTrue(commit.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertFalse(decline.isHittable)
            return
        }
        XCTAssertTrue(field.isHittable)
        XCTAssertTrue(decline.isHittable)
        XCTAssertLessThanOrEqual(decline.frame.maxX, commit.frame.minX)
        keep("ipad-landscape-chat-inspector")
    }

    func testPickingAnOptionPreservesTheQuestionAttachment() {
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s2", "-AuxQuestionEvidenceDemo", "YES"])
        let option = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Cloudflare D1")).firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 45))
        let attachment = app.staticTexts["sync-checkout.log"].firstMatch
        XCTAssertTrue(attachment.waitForExistence(timeout: 10))
        option.tap()
        XCTAssertTrue(option.isSelected)
        XCTAssertTrue(attachment.exists)
        XCTAssertTrue(app.buttons["Submit"].firstMatch.isEnabled)
        keep("ipad-landscape-question-with-evidence")
    }

    func testFilteredTestSelectionStaysWithItsOriginalPatch() {
        let app = launch(["-AuxScreen", "agent", "-AuxRemoteChat", "s1"])
        let changes = app.buttons["Changes"].firstMatch
        XCTAssertTrue(changes.wait(for: \.isHittable, toEqual: true, timeout: 15))
        changes.tap()
        let files = app.buttons["Go to a file"].firstMatch
        XCTAssertTrue(files.waitForExistence(timeout: 45))
        files.tap()
        let testFile = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "RemoteChangesTests.swift")).firstMatch
        XCTAssertTrue(testFile.waitForExistence(timeout: 5))
        testFile.tap()
        let line = app.descendants(matching: .any)["Added, line 1: import Testing"].firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let copy = app.buttons["Copy the chosen lines"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        func toggleTests() {
            app.buttons["More for these changes"].firstMatch.tap()
            app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Hide Tests")).firstMatch.tap()
        }
        toggleTests()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        toggleTests()
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        app.buttons["Comment"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "import Testing")).firstMatch.waitForExistence(timeout: 5))
        keep("ipad-landscape-restored-selection")
    }

    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxSpaceMode", "light"] + arguments
        app.launch()
        return app
    }

    private func keep(_ name: String) {
        // Let the columns finish settling before the picture.
        _ = XCTWaiter.wait(for: [XCTestExpectation(description: "settle")], timeout: 3)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

// The agent launch option opens a chat over the last active screen.
// Only Code has a chat column with a side-by-side Changes inspector.
@MainActor
func openCodeWorkspace() -> Bool {
    let app = XCUIApplication()
    app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxScreen", "code"]
    app.launch()
    let hide = app.buttons["Hide sidebar"].firstMatch
    let show = app.buttons["Show sidebar"].firstMatch
    XCTAssertTrue(app.staticTexts["No Chat Open"].firstMatch.waitForExistence(timeout: 15))
    if hide.exists { hide.tap() }
    XCTAssertTrue(show.waitForExistence(timeout: 5))
    // At 1,180 points the A16 presents an overlay. Wider devices must keep three columns.
    let overlay = app.frame.width == 1180
    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
    app.terminate()
    return overlay
}

@MainActor
func closeChangesOverlay(_ app: XCUIApplication) {
    let close = app.buttons["Close Changes"].firstMatch
    XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 5))
    close.tap()
    XCTAssertTrue(app.buttons["Commit"].firstMatch.waitForNonExistence(timeout: 5))
}
