import CoreImage
import XCTest

final class SpaceLaunchUITests: XCTestCase {
    @MainActor
    func testRelaunchCentersTheMostRecentCard() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone tab deck")
        continueAfterFailure = false
        let run = UUID().uuidString.prefix(8)
        let server = try FixtureServer { path, _ in
            let title = "\(path.dropFirst()) \(run)"
            return .html("<!doctype html><title>\(title)</title><button>\(title)</button>")
        }
        try await server.start()
        defer { server.stop() }
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxPairLink", "aux://space?id=local-work", "-AuxTabLayout", "deck"]
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["Space: Work"].firstMatch.waitForExistence(timeout: 20))
        app.launchArguments = []
        for path in ["Earlier", "Latest"] {
            let page = server.base.appending(path: path)
            app.open(try XCTUnwrap(URL(string: "aux://open?url=\(page.absoluteString)")))
            XCTAssertTrue(app.webViews.buttons["\(path) \(run)"].firstMatch.waitForExistence(timeout: 30))
        }
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Tabs, '")).firstMatch.tap()
        let latest = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Latest \(run)")).firstMatch
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        XCTAssertEqual(latest.frame.midX, app.frame.midX, accuracy: app.frame.width * 0.1)
        app.terminate()

        app.launch()
        XCTAssertTrue(app.buttons["Space: Work"].firstMatch.waitForExistence(timeout: 20))
        try checkTide(app.screenshot(), name: "Restored Work tab deck")
        XCTAssertTrue(latest.exists)
        XCTAssertEqual(latest.frame.midX, app.frame.midX, accuracy: app.frame.width * 0.1)
    }

    @MainActor
    func testBrowseRelaunchesInTheLastSpace() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-AuxPairLink", "aux://space?id=local-personal"]
        app.launch()
        defer { app.terminate() }
        let personal = app.buttons["Space: Personal"].firstMatch
        XCTAssertTrue(personal.waitForExistence(timeout: 20))
        personal.tap()
        let work = app.buttons["Work"].firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.tap()
        XCTAssertTrue(app.buttons["Space: Work"].firstMatch.waitForExistence(timeout: 5))
        try checkTide(app.screenshot(), name: "Selected Work")
        app.terminate()

        app.launchArguments = []
        app.launch()
        // Ask for *any* Space first. Waiting specifically for Work would miss an intervening Personal screen.
        let first = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Space: '")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 20))
        XCTAssertEqual(first.label, "Space: Work")
        try checkTide(app.screenshot(), name: "First Browse screen on relaunch")
        XCTAssertFalse(personal.exists)
    }

    @MainActor
    private func checkTide(_ shot: XCUIScreenshot, name: String) throws {
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)

        // The status bar sits over the Space's backdrop. Cards can extend to both side edges.
        let image = CIImage(cgImage: try XCTUnwrap(shot.image.cgImage))
        let size = image.extent.size
        let header = CGRect(x: 0, y: size.height * 0.94, width: size.width, height: size.height * 0.05)
        let mean = image.applyingFilter("CIAreaAverage", parameters: [kCIInputExtentKey: CIVector(cgRect: header)])
        var rgba = [UInt8](repeating: 0, count: 4)
        CIContext().render(mean, toBitmap: &rgba, rowBytes: 4, bounds: mean.extent,
                           format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        XCTAssertGreaterThan(rgba[2], max(rgba[0], rgba[1]), "Work's backdrop should be blue in both appearances")
    }
}
