import XCTest

final class LivePreviewUITests: XCTestCase {
    @MainActor
    private func launch(_ options: [String] = []) -> (XCUIApplication, XCUIElement, XCUIElement, XCUIElement) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample", "-AuxScreen", "agent",
                               "-AuxRemoteChat", "s3", "-AuxPreviewFollowup", "YES", "-liveWindow.top", "YES",
                               "-liveWindow.trailing", "NO", "-AuxPairedPreviewDemo", "YES"] + options
        app.launch()
        let preview = app.buttons.matching(NSPredicate(format: "label CONTAINS 'live' AND label BEGINSWITH 'Your Mac'")).firstMatch
        let tab = app.buttons.matching(NSPredicate(format: "label CONTAINS 'tucked away'")).firstMatch
        if tab.waitForExistence(timeout: 2) { tab.tap() }
        XCTAssertTrue(preview.waitForExistence(timeout: 15))
        let reply = app.staticTexts["Checking the last screen now."]
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        return (app, preview, tab, reply)
    }

    @MainActor
    private func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor
    func testStopStaysBesideDictationWhileSteeringAndKeepsTheDraft() throws {
        let (app, _, _, _) = launch(["-chat.drafts", "<dict/>"])
        let stop = app.buttons["Stop"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        let mic = try XCTUnwrap(app.buttons.matching(NSPredicate(format: "label == 'Speak'"))
            .allElementsBoundByIndex.first { $0.isHittable && abs($0.frame.midY - stop.frame.midY) < 2 })
        XCTAssertTrue(stop.isHittable)
        XCTAssertLessThanOrEqual(mic.frame.maxX, stop.frame.minX + 1)
        XCTAssertLessThan(stop.frame.minX - mic.frame.maxX, 12)
        let fields = app.descendants(matching: .any).matching(identifier: "composer.field")
        let field = try XCTUnwrap(fields.allElementsBoundByIndex.filter(\.isHittable).max { $0.frame.minX < $1.frame.minX })
        field.tap()
        app.typeText("Keep this draft")
        let steer = app.buttons["Steer"].firstMatch
        XCTAssertTrue(steer.waitForExistence(timeout: 5))
        XCTAssertTrue(stop.isHittable)
        XCTAssertEqual(steer.frame.midY, stop.frame.midY, accuracy: 2)
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Send"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Keep this draft")
    }

    @MainActor
    func testTuckingLivePreviewKeepsTheLastReplyOnScreen() throws {
        let (app, preview, tab, reply) = launch()
        XCTAssertFalse(app.buttons["Dev server, localhost:5173"].exists)
        capture("expanded")
        // The card is one VoiceOver element. Its two physical controls are on the top right.
        preview.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0)).withOffset(CGVector(dx: -66, dy: 25)).tap()
        XCTAssertTrue(tab.waitForExistence(timeout: 5))
        capture("tucked")
        XCTAssertTrue(reply.isHittable)
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCUIDevice.shared.orientation = .landscapeLeft
            defer { XCUIDevice.shared.orientation = .portrait }
            XCTAssertTrue(tab.waitForExistence(timeout: 5))
            XCTAssertGreaterThan(app.windows.firstMatch.frame.width, app.windows.firstMatch.frame.height)
            capture("tucked landscape")
            XCTAssertTrue(reply.isHittable)
            XCTAssertLessThanOrEqual(reply.frame.maxY, app.buttons["Stop"].firstMatch.frame.minY)
        }
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.68))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.22))
        start.press(forDuration: 0.1, thenDragTo: end)
        capture("end")
        XCTAssertTrue(reply.isHittable)
        XCTAssertGreaterThan(reply.frame.minY, tab.frame.minY)
        XCTAssertLessThan(reply.frame.maxY, app.frame.height * 0.85)
        app.buttons["Chat actions"].firstMatch.tap()
        let server = app.buttons.matching(NSPredicate(format: "label CONTAINS 'localhost:5173'")).firstMatch
        XCTAssertTrue(server.waitForExistence(timeout: 5))
        capture("development servers")
        server.tap()
        XCTAssertTrue(app.buttons["Open localhost:5173"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Stop"].firstMatch.exists)
        capture("server actions")
    }

    @MainActor
    func testTuckingWhileTypingInSplitChatKeepsReplyAndDraft() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Chat and Changes share an iPad window.")
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let overlay = openCodeWorkspace()
        // Restore any tucked preview before opening an inspector that covers the chat.
        let inspector = overlay ? [] : ["-AuxInspector", "changes"]
        let (app, preview, tab, reply) = launch(inspector + [
            "-AuxSpaceMode", "dark", "-chat.drafts", "<dict/>"
        ])
        if overlay {
            let changes = app.buttons["Changes"].firstMatch
            XCTAssertTrue(changes.wait(for: \.isHittable, toEqual: true, timeout: 5))
            changes.tap()
        }
        let commit = app.buttons["Commit"].firstMatch
        XCTAssertTrue(commit.waitForExistence(timeout: 10))
        // Code also has a composer. Target the field inside the chat, between the list and Changes.
        let fields = app.descendants(matching: .any).matching(identifier: "composer.field")
        let chat = try XCTUnwrap(fields.allElementsBoundByIndex.max { $0.frame.minX < $1.frame.minX })
        XCTAssertLessThan(chat.frame.maxX, commit.frame.minX)
        if overlay {
            XCTAssertTrue(commit.isHittable)
            capture("split inspector overlay")
            closeChangesOverlay(app)
            XCTAssertTrue(chat.wait(for: \.isHittable, toEqual: true, timeout: 5))
        }
        chat.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 8))
        app.typeText("Draft in split view")
        capture("split keyboard")
        XCTAssertLessThanOrEqual(reply.frame.maxY, app.buttons["Stop"].firstMatch.frame.minY)
        preview.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0)).withOffset(CGVector(dx: -66, dy: 25)).tap()
        XCTAssertTrue(tab.waitForExistence(timeout: 5))
        capture("split tucked")
        XCTAssertLessThanOrEqual(reply.frame.maxY, app.buttons["Stop"].firstMatch.frame.minY)
        XCTAssertTrue(reply.isHittable)
        XCTAssertTrue(keyboard.exists)
        app.typeText(" retained")
        let draft = try XCTUnwrap(fields.allElementsBoundByIndex.max { $0.frame.minX < $1.frame.minX })
        XCTAssertEqual(draft.value as? String, "Draft in split view retained")
        XCTAssertLessThanOrEqual(reply.frame.maxY, draft.frame.minY)
        XCTAssertLessThanOrEqual(draft.frame.maxY, keyboard.frame.minY)
        if overlay {
            tab.swipeRight()
        } else {
            tab.tap()
        }
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        capture("split restored")
        XCTAssertLessThanOrEqual(reply.frame.maxY, app.buttons["Stop"].firstMatch.frame.minY)
        XCTAssertEqual(draft.value as? String, "Draft in split view retained")
        if overlay {
            app.buttons["Changes"].firstMatch.tap()
            XCTAssertTrue(commit.wait(for: \.isHittable, toEqual: true, timeout: 5))
            closeChangesOverlay(app)
            XCTAssertEqual(draft.value as? String, "Draft in split view retained")
        }
    }
}
