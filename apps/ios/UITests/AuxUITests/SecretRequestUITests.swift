import XCTest

/// Only the sample Mac answers these requests. The tests use no system credentials.
final class SecretRequestUITests: XCTestCase {
    @MainActor
    private func launch() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxRemoteDemo", "sample",
                               "-AuxScreen", "agent", "-AuxRemoteChat", "s1", "-AuxSecretCardDemo", "YES"]
        app.launch()
        XCTAssertTrue(app.secureTextFields["secret.entry"].waitForExistence(timeout: 15))
        return app
    }

    @MainActor
    func testDeliveryDetailsAreOptionalAndSwitchingBackMasksTheValue() {
        let app = launch()
        defer { app.terminate() }
        let details = app.buttons["secret.details"]
        XCTAssertTrue(details.label.contains("up to 7 days"))
        let delivery = app.staticTexts["Environment variable"]
        XCTAssertFalse(delivery.exists)
        details.tap()
        XCTAssertTrue(delivery.waitForExistence(timeout: 3))
        details.tap()
        XCTAssertTrue(delivery.waitForNonExistence(timeout: 3))

        let send = app.buttons["secret.send"]
        XCTAssertFalse(send.isEnabled)
        app.buttons["secret.visibility"].tap()
        XCTAssertTrue(app.textFields["secret.entry"].waitForExistence(timeout: 3))
        let source = app.buttons["secret.source"]
        source.tap()
        XCTAssertFalse(app.buttons["secret.visibility"].exists)
        source.tap()
        XCTAssertTrue(app.secureTextFields["secret.entry"].waitForExistence(timeout: 3))
        app.buttons["secret.cancel"].tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testReferenceValidationAndPrivateSubmission() {
        let app = launch()
        defer { app.terminate() }
        app.buttons["secret.source"].tap()
        let field = app.textFields["secret.entry"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        field.typeText("op://Example")
        let hint = app.staticTexts["secret.reference-error"]
        XCTAssertTrue(hint.waitForExistence(timeout: 3))
        let send = app.buttons["secret.send"]
        XCTAssertFalse(send.isEnabled)
        field.typeText("/Preview/field")
        XCTAssertTrue(hint.waitForNonExistence(timeout: 3))
        XCTAssertTrue(send.isEnabled)
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "op://Example")).firstMatch.exists)
    }
}
