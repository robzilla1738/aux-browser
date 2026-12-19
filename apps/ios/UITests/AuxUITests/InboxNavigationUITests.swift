import XCTest

final class InboxNavigationUITests: XCTestCase {
    @MainActor
    func testUnreadResultsComeBeforeReadHistory() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxScreen", "code",
                               "-AuxTheme", "Default", "-AuxSpaceMode", "dark", "-inbox.groupByDay", "YES"]
        app.launch()
        let unread = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "pull requests")).firstMatch
        let read = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "relay drop idle sockets")).firstMatch
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "sign-in test")).firstMatch.waitForExistence(timeout: 12))
        for _ in 0..<4 where !read.isHittable {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.52, dy: 0.72))
            start.press(forDuration: 0.08, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.52, dy: 0.43)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        XCTAssertTrue(unread.exists)
        XCTAssertTrue(read.exists)
        XCTAssertLessThan(unread.frame.midY, read.frame.midY)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Unread chats"
        shot.lifetime = .keepAlways
        add(shot)
    }

    // A wide window can launch with the sidebar open. Its chat shortcuts
    // share names with the cards and don't have the cards' swipe actions.
    @MainActor
    private func startWithSidebarClosed(_ app: XCUIApplication) {
        if UIDevice.current.userInterfaceIdiom == .pad && app.frame.width >= 760 {
            let hide = app.buttons["Hide sidebar"].firstMatch
            if hide.exists { hide.tap() }
            XCTAssertTrue(app.buttons["Show sidebar"].firstMatch.waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForNonExistence(timeout: 5))
        }
    }

    @MainActor
    func testSwipeBesideChatCardsOpensSidebar() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxScreen", "code", "-AuxTheme", "Default", "-AuxSpaceMode", "dark"]
        app.launch()
        startWithSidebarClosed(app)
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Fix the flaky sign-in test")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 12))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "database for sync")).firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let show = app.buttons["Show sidebar"].firstMatch
        if show.exists {
            show.tap()
            XCTAssertTrue(app.buttons["Hide sidebar"].firstMatch.waitForExistence(timeout: 5))
        } else {
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let edge = origin.withOffset(CGVector(dx: 26, dy: row.frame.midY))
            XCTAssertGreaterThan(row.frame.minX, 26)
            let target = origin.withOffset(CGVector(dx: app.frame.width * 0.8, dy: row.frame.midY))
            edge.press(forDuration: 0.12, thenDragTo: target)
        }
        let settings = app.buttons["Settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Sidebar"
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor
    func testSwipeOnCardStillRevealsRowActions() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxScreen", "code", "-AuxTheme", "Default", "-AuxSpaceMode", "dark"]
        app.launch()
        startWithSidebarClosed(app)
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "database for sync")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 12))
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5))
        start.press(forDuration: 0.08, thenDragTo: start.withOffset(CGVector(dx: -120, dy: 0)),
                    withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(app.buttons["Snooze"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Archive"].firstMatch.isHittable)
        XCTAssertFalse(app.buttons["Settings"].firstMatch.exists)
    }
}
