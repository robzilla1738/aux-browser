#if DEBUG
import UIKit

/// `-AuxTypingCheck "text"`: once a field takes the keyboard, types into it through UIKit's own key path
/// (`insertText`), a character every few milliseconds without waiting for the screen, as a hardware keyboard at full
/// speed does. XCUITest's own typing waits for the app between keys, so it never sees a race this does. What the field
/// holds afterwards goes to the console as `TYPING-CHECK`. Typing starts at the end of whatever the field already
/// holds, as a tap after its words does. `-AuxTypingReopen YES` opens the chat again halfway through, as the Mac's copy
/// arriving after this device's cached one, a notification or a tap on its row does.
@MainActor
enum TypingCheck {
    private static var started = false

    /// Starts once per launch, on a task of its own: a composer's view comes and goes as it lays out, and the check
    /// mustn't end with it.
    static func startIfRequested(reopen: @escaping () async -> Void = {}) {
        guard !started else { return }
        started = true
        if UserDefaults.standard.bool(forKey: "AuxBusyMain") { Task { await keepMainBusy() } }
        let midway = UserDefaults.standard.bool(forKey: "AuxTypingReopen") ? reopen : nil
        if let text = UserDefaults.standard.string(forKey: "AuxTypingCheck") { Task { await run(text, midway: midway) } }
    }

    /// `-AuxBusyMain YES`: holds the main thread 12 ms of every 16, as a loaded Mac or a busy chat does, so keys
    /// arrive while the app is still busy with the ones before.
    private static func keepMainBusy() async {
        while true {
            let until = Date().addingTimeInterval(0.012)
            while Date() < until {}
            try? await Task.sleep(for: .milliseconds(4))
        }
    }

    private static func run(_ text: String, midway: (() async -> Void)?) async {
        var waited = 0
        while focusedTextInput() == nil, waited < 600 {
            try? await Task.sleep(for: .milliseconds(100))
            waited += 1
        }
        guard let field = focusedTextInput() else { return report("no focused field") }
        if let input = field as? UITextInput {
            input.selectedTextRange = input.textRange(from: input.endOfDocument, to: input.endOfDocument)
        }
        let before = contents(of: field)
        var gaps = SystemRandomNumberGenerator()
        for (index, character) in text.enumerated() {
            if index == text.count / 2, let midway { Task { await midway() } }
            // Each key goes to whatever has the keyboard then, as a keyboard's does: a field rebuilt under the typing gets
            // the rest, and a key with no field to go to is lost.
            focusedTextInput()?.insertText(String(character))
            try? await Task.sleep(for: .milliseconds(Int.random(in: 0...8, using: &gaps)))
        }
        try? await Task.sleep(for: .milliseconds(500))
        let held = focusedTextInput().map(contents(of:)) ?? contents(of: field)
        report(held == before + text ? "ok" : "scrambled: \(held)")
    }

    private static func contents(of field: UIKeyInput) -> String {
        (field as? UITextView)?.text ?? (field as? UITextField)?.text ?? ""
    }

    private static func report(_ result: String) {
        print("TYPING-CHECK \(result)")
    }

    /// Whatever has the keyboard, asked of the responder chain, as the keyboard does. Searching every window's views
    /// for it instead took about 100 ms a key in a chat, so the keys came a tenth of a second apart, not a few ms.
    private static func focusedTextInput() -> UIKeyInput? {
        responder = nil
        UIApplication.shared.sendAction(#selector(UIResponder.typingCheckCapture), to: nil, from: nil, for: nil)
        defer { responder = nil }
        return responder as? UIKeyInput
    }

    fileprivate static var responder: UIResponder?
}

private extension UIResponder {
    /// Sent to the first responder: it notes itself.
    @objc func typingCheckCapture() {
        TypingCheck.responder = self
    }
}
#endif
