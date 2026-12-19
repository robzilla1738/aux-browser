import XCTest

/// Typing at full hardware-keyboard speed lands every character where it was typed: in a chat's composer, on the
/// phone and on a Mac, and in the home screens' composer (TextComposer, here as More's search).
///
/// XCUITest's own `typeText` waits for the app between keys, so it never races the field. The app types instead
/// (`-AuxTypingCheck`, debug builds only): once the field has the keyboard it sends each character through UIKit's
/// `insertText` a few milliseconds apart, as a keyboard held to its repeat rate does.
///
/// The burst cases run 20 times each, with the chat opened again halfway through the typing, as when the Mac's copy of
/// a chat replaces the one this device kept: once into an empty composer, once after words left in it last time.
@MainActor
final class ComposerTypingUITests: XCTestCase {
    private let typed = "Send 40497865 20 then 1234567890 and the quick brown fox jumps 0987654321 over 13579 24680"

    override func setUp() {
        continueAfterFailure = false
    }

    func testAMacChatsComposerKeepsFastTyping() {
        check(["-AuxRemoteDemo", "sample", "-AuxScreen", "agent", "-AuxRemoteChat", "s5"])
    }

    func testAPhoneChatsComposerKeepsFastTyping() {
        check(["-AuxScreen", "agent"])
    }

    func testTheHomeComposerKeepsFastTyping() {
        check(["-AuxScreen", "more"])
    }

    func testTypingWhileTheMacsCopyArrivesKeepsEveryKey() {
        burst(runs: 20, drafts: "<dict/>", expected: typed)
    }

    func testTypingAfterALeftoverDraftWhileTheMacsCopyArrivesKeepsEveryKey() {
        let leftover = "Send 3083 "
        burst(runs: 20, drafts: "{ s5 = \"\(leftover)\"; }", expected: leftover + typed)
    }

    private func check(_ arguments: [String]) {
        XCTAssertEqual(type(arguments, drafts: "<dict/>", expected: typed), typed)
    }

    private func burst(runs: Int, drafts: String, expected: String) {
        let chat = ["-AuxRemoteDemo", "sample", "-AuxScreen", "agent", "-AuxRemoteChat", "s5", "-AuxTypingReopen", "YES"]
        let held = (1...runs).map { _ in type(chat, drafts: drafts, expected: expected) }
        let wrong = held.filter { $0 != expected }
        print("BURST \(name): \(wrong.count) of \(runs) wrong")
        XCTAssertEqual(wrong.count, 0, "Wrong in \(wrong.count) of \(runs) runs: \(wrong.map { "“\($0 ?? "nil")”" }.joined(separator: ", "))")
    }

    /// Launches with `arguments`, lets the app type `typed` into the composer and returns what the field then holds.
    private func type(_ arguments: [String], drafts: String, expected: String) -> String? {
        let app = XCUIApplication()
        app.launchArguments = ["-AuxSkipOnboarding", "YES", "-chat.drafts", drafts, "-AuxTypingCheck", typed] + arguments
        app.launch()
        defer { app.terminate() }
        let field = app.descendants(matching: .any)["composer.field"].firstMatch
        // The demo screens open after the content blocker is ready, which a busy Mac can take a while over.
        XCTAssertTrue(field.waitForExistence(timeout: 120))
        field.tap()
        let done = NSPredicate { element, _ in ((element as? XCUIElement)?.value as? String) == expected }
        _ = XCTWaiter.wait(for: [expectation(for: done, evaluatedWith: field)], timeout: 8)
        return field.value as? String
    }
}
