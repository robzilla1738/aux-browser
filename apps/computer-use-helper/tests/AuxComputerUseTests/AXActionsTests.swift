import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

@Test func theWindowIsPickedByItsBoundsToWithinAPoint() {
    let frames = [CGRect(x: 0, y: 0, width: 400, height: 300), CGRect(x: 160.4, y: 79.6, width: 720, height: 488)]
    #expect(AXActions.pick(frames, bounds: CGRect(x: 160, y: 80, width: 720, height: 488)) == 1)
    #expect(AXActions.pick(frames, bounds: CGRect(x: 170, y: 80, width: 720, height: 488)) == nil)
    #expect(AXActions.pick([frames[1], frames[1]], bounds: frames[1]) == nil, "identical overlapping windows must never resolve to the first window")
}

@Test func onlyAuxAndTheHelperAreNeverActedOn() {
    for bundle in ["dev.aux.browser", "dev.aux.browser.canary", "dev.aux.browser.daemon.computer-use", "dev.aux.browser.computer-use"] {
        #expect(AXActions.refusedBundles.contains(bundle))
    }
    // The login window, security agent and permission alerts are windows Aux answers under protocol 6.
    for bundle in ["com.apple.SecurityAgent", "com.apple.loginwindow", "com.apple.coreservices.uiagent"] {
        #expect(!AXActions.refusedBundles.contains(bundle), "\(bundle)")
    }
    #expect(!AXActions.refusedBundles.contains("com.apple.systempreferences"), "System Settings is the owner's to change through Aux")
    // Password managers and Keychain Access are apps like any other.
    #expect(!AXActions.refusedBundles.contains("com.apple.keychainaccess") && !AXActions.refusedBundles.contains("com.1password.1password"))
}

@Test func onlyKeysThatTypeNoCharacterGoIntoASecureFieldUngiven() {
    for name in ["return", "enter", "tab", "shift+tab", "escape", "up", "down", "left", "right", "delete", "cmd+delete", "home", "pagedown", "f5"] {
        #expect(PointerInput.typesNoCharacter.contains(PointerInput.chord(name)!.key), "\(name)")
    }
    for name in ["a", "1", "space", "cmd+v", "shift+=", "."] {
        #expect(!PointerInput.typesNoCharacter.contains(PointerInput.chord(name)!.key), "\(name)")
    }
}

@Test func clearedValuesAreReadableEvenWhenThereIsNothingToDisplay() {
    #expect(AXActions.valueText("" as CFString) == "")
    #expect(AXActions.valueText(nil) == nil)
    #expect(AXActions.valueText(NSNumber(value: 0)) == "0")
    #expect(AXActions.text("" as CFString) == nil)
}

@Test func onlyKnownActionsAreOfferedAndTextReplacementOnlyForTextControls() {
    #expect(AXActions.offered(axActions: ["AXPress", "AXRaise", "AXScrollToVisible"], role: "AXButton", valueSettable: false) == ["press", "scrollToVisible"])
    #expect(AXActions.offered(axActions: ["AXScrollToVisible"], role: "AXStaticText", valueSettable: false).isEmpty, "a label that can only be scrolled to is not a control")
    #expect(AXActions.offered(axActions: [], role: "AXTextField", valueSettable: true) == ["setValue", "replaceText"])
    #expect(AXActions.offered(axActions: [], role: "AXSlider", valueSettable: true) == ["setValue"])
    #expect(AXActions.offered(axActions: [], role: "AXStaticText", valueSettable: false).isEmpty)
}

@Test func aFingerprintIgnoresTheValueButNotTheLabel() {
    let field = AXActions.Fingerprint(role: "AXTextField", identifier: "name", title: "Name")
    #expect(field == AXActions.Fingerprint(role: "AXTextField", identifier: "name", title: "Name"))
    #expect(field != AXActions.Fingerprint(role: "AXTextField", identifier: "name", title: "Email"))
    #expect(field != AXActions.Fingerprint(role: "AXButton", identifier: "name", title: "Name"))
}

@Test func actuationIdsAreBoundedAndPrefixed() {
    #expect(Actuator.id("act-1") == "act-1")
    #expect(Actuator.id("inv-1") == nil)
    #expect(Actuator.id(String(repeating: "x", count: 130)) == nil)
    #expect(Actuator.id(7) == nil)
}

@Test func stateAndScrollActionsAreOfferedOnlyWhereTheControlHasThem() {
    #expect(AXActions.offered(axActions: [], role: "AXTextField", valueSettable: true, settable: [kAXFocusedAttribute]) == ["setValue", "replaceText", "focus"])
    #expect(AXActions.offered(axActions: [], role: "AXButton", valueSettable: false, settable: [kAXFocusedAttribute, kAXSelectedAttribute]).isEmpty)
    #expect(AXActions.offered(axActions: [], role: "AXRow", valueSettable: false, settable: [kAXSelectedAttribute, kAXDisclosingAttribute]) == ["select", "expand", "collapse"])
    #expect(AXActions.offered(axActions: [], role: "AXScrollArea", valueSettable: false, scrolls: ["vertical"]) == ["scrollUp", "scrollDown"])
    #expect(AXActions.offered(axActions: ["AXScrollLeftByPage", "AXScrollRightByPage"], role: "AXScrollArea", valueSettable: false) == ["scrollLeft", "scrollRight"])
    #expect(AXActions.allActions.count == 19)
}

@Test func aPageIsTheVisibleShareOfWhatCanScroll() {
    #expect(AXActions.pageFraction(visible: 500, content: 500) == 1)
    #expect(abs(AXActions.pageFraction(visible: 500, content: 1500) - 0.45) < 0.0001)
    #expect(AXActions.pageFraction(visible: 500, content: 600) == 1)
}

@Test func aValueIsSetAsANumberOnlyWhereTheControlHoldsOne() {
    #expect((AXActions.typed("0.5", like: NSNumber(value: 0.1)) as? NSNumber)?.doubleValue == 0.5)
    #expect(AXActions.typed("half", like: NSNumber(value: 0.1)) == nil)
    #expect(AXActions.typed("12", like: "3" as CFString) as? String == "12")
    #expect(AXActions.typed("12", like: nil) as? String == "12")
}

@Test func aStrokeIsContinuousAndChordsAreParsed() {
    let stroke = Array(PointerInput.stroke([CGPoint(x: 0, y: 0), CGPoint(x: 20, y: 0), CGPoint(x: 20, y: 3)]))
    #expect(stroke.first == .zero && stroke.last == CGPoint(x: 20, y: 3))
    #expect(zip(stroke, stroke.dropFirst()).allSatisfy { hypot($1.x - $0.x, $1.y - $0.y) <= PointerInput.stepPoints + 0.001 })
    #expect(PointerInput.chord("cmd+shift+s")?.flags == [.maskCommand, .maskShift])
    #expect(PointerInput.chord("Return")?.flags == [])
    #expect(PointerInput.chord("cmd++")?.flags == [.maskCommand, .maskShift], "plus is shift and equals")
    #expect(PointerInput.chord("cmd+nosuchkey") == nil)
    #expect(PointerInput.chord("hyper+s") == nil)
}

@Test(arguments: ["cancelled", "stale-frame"])
func interruptingADragReleasesTheButtonAtTheLastPostedPoint(code: String) {
    let start = CGPoint.zero
    let reached = CGPoint(x: 5, y: 5)
    let destination = CGPoint(x: 10, y: 10)
    var events: [(CGEventType, CGPoint)] = []
    var cursor: CGPoint?
    do {
        try PointerInput.drag([start, reached, destination], check: {
            if events.count == 2 { throw HelperError(code: code, message: "Stopped posting input.") }
        }, send: {
            events.append(($0, $1))
            return true
        }, release: { events.append((.leftMouseUp, $0)) }, trace: { cursor = $0 })
        Issue.record("The drag should report the interruption")
    } catch {
        #expect((error as? HelperError)?.code == (code == "stale-frame" ? "pointer-interrupted" : code))
    }
    #expect(events.map(\.0) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
    #expect(events.map(\.1) == [start, reached, reached])
    #expect(cursor == reached)
}

@Test func typedTextNeedsTheSameObservableFocusForEveryChunk() throws {
    let observed = AXUIElementCreateApplication(12001)
    let other = AXUIElementCreateApplication(12002)
    try Actuator.checkTextTarget(observed: observed, current: AXUIElementCreateApplication(12001))
    for (before, after): (AXUIElement?, AXUIElement?) in [(observed, other), (nil, other), (observed, nil), (nil, nil)] {
        #expect(throws: HelperError.self) { try Actuator.checkTextTarget(observed: before, current: after) }
    }
}


@Test func theCapturedCropUsesTopLeftWindowPointsAtRetinaScale() throws {
    let canvas = try #require(CGContext(data: nil, width: 20, height: 20, bitsPerComponent: 8, bytesPerRow: 0,
                                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    canvas.setFillColor(CGColor(gray: 1, alpha: 1))
    canvas.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
    canvas.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
    canvas.fill(CGRect(x: 8, y: 14, width: 2, height: 4))
    canvas.setFillColor(CGColor(red: 0, green: 0, blue: 1, alpha: 1))
    canvas.fill(CGRect(x: 10, y: 14, width: 2, height: 4))
    let image = try #require(canvas.makeImage())
    let crop = try WindowCapture.crop(image, window: CGSize(width: 10, height: 10), region: CGRect(x: 4, y: 1, width: 2, height: 2), width: 4, height: 4)
    let pixels = NSBitmapImageRep(cgImage: crop)
    let red = try #require(pixels.colorAt(x: 0, y: 1)?.usingColorSpace(.deviceRGB))
    let blue = try #require(pixels.colorAt(x: 3, y: 1)?.usingColorSpace(.deviceRGB))
    #expect(red.redComponent > 0.9 && red.blueComponent < 0.1)
    #expect(blue.blueComponent > 0.9 && blue.redComponent < 0.1)
}

@Test func textPagesKeepSurrogatePairsAndReadPastThePreview() {
    let text = (String(repeating: "a", count: 1_000_001) + "🧰end") as NSString
    let page = AXActions.textPage(text, base: 0, total: text.length, offset: 1_000_001, length: 1)
    #expect(page["text"] as? String == "🧰")
    #expect(page["end"] as? Int == 1_000_003)
    let tail = AXActions.textPage("🧰end" as NSString, base: 1_000_001, total: text.length, offset: 1_000_002, length: 2)
    #expect(tail["text"] as? String == "🧰e")
    #expect(tail["offset"] as? Int == 1_000_001)
    #expect(tail["total"] as? Int == text.length)
}

@Test func veryLongStrokesYieldTheFirstSamplesWithoutExpandingThePath() {
    let path = (0..<PointerInput.maxPoints).map { CGPoint(x: $0.isMultiple(of: 2) ? 0 : 100_000, y: 0) }
    #expect(Array(PointerInput.stroke(path).prefix(3)) == [CGPoint.zero, CGPoint(x: 5, y: 0), CGPoint(x: 10, y: 0)])
}

@Test func intendedTargetAllowsSameUnreadableOrRelatedFocusAndRejectsDifferentControl() throws {
    let fieldA = AXUIElementCreateApplication(13001)
    let fieldB = AXUIElementCreateApplication(13002)
    let fieldEditor = AXUIElementCreateApplication(13003)
    let webArea = AXUIElementCreateApplication(13004)
    let window = AXUIElementCreateApplication(13005)
    let parents: [pid_t: AXUIElement] = [13003: fieldA, 13001: webArea, 13002: webArea, 13004: window]
    let roles: [pid_t: String] = [13001: "AXTextField", 13002: "AXTextField", 13003: "AXTextArea", 13004: "AXWebArea", 13005: "AXWindow"]
    let related: (AXUIElement, AXUIElement) -> Bool = { left, right in
        AX.relatedElements(left, right, parent: { parents[AX.pid($0)] }, role: { roles[AX.pid($0)] })
    }
    // Same element passes.
    try Actuator.checkIntendedTarget(intended: fieldA, current: AXUIElementCreateApplication(13001), isRelated: related)
    // Unreadable focus (Electron/webview/custom app) passes.
    try Actuator.checkIntendedTarget(intended: fieldA, current: nil, isRelated: related)
    // AppKit field-editor child of intended field passes.
    try Actuator.checkIntendedTarget(intended: fieldA, current: fieldEditor, isRelated: related)
    // Ancestor web area hosting intended field passes.
    try Actuator.checkIntendedTarget(intended: fieldA, current: webArea, isRelated: related)
    // Positively different sibling control fails closed with field-focus-changed.
    do {
        try Actuator.checkIntendedTarget(intended: fieldA, current: fieldB, isRelated: related)
        Issue.record("Expected field-focus-changed for unrelated sibling control")
    } catch let error as HelperError {
        #expect(error.code == "field-focus-changed")
    }
}

@Test func textEditVerifiesSelectionAvoidsDoubleInsertHandlesSurrogatesUnknownLengthAndSecureFields() {
    // 1. Preexisting selection + rejected/ignored setSelectedRange must NOT write AXSelectedText; falls back to whole value.
    var value = "hello world"
    let range = CFRange(location: 6, length: 5) // "world" selected
    var selectedTextWrites = 0
    let rejectedSelection = TextEdit.IO(
        numberOfCharacters: { (value as NSString).length },
        value: { value },
        selectedRange: { range },
        setSelectedRange: { _, _ in .success }, // lies about success, leaves range at (6, 5)
        setSelectedText: { _ in selectedTextWrites += 1; return .success },
        setValue: { value = $0; return .success },
        waitForValueChange: { $0 != value }
    )
    let appended = TextEdit.run(op: "append", text: "!", location: nil, length: 0, secure: false, io: rejectedSelection)
    #expect(appended.status == .success)
    #expect(appended.usedFallback == true)
    #expect(selectedTextWrites == 0, "must never write AXSelectedText when selection did not move to target range")
    #expect(value == "hello world!", "preexisting selection 'world' must not be clobbered")

    // 2. Delayed AX update after setSelectedText must wait and NOT double-insert via setValue fallback.
    var delayedValue = "abc"
    var delayedRange = CFRange(location: 0, length: 0)
    var setValueCalls = 0
    let delayedIO = TextEdit.IO(
        numberOfCharacters: { (delayedValue as NSString).length },
        value: { delayedValue },
        selectedRange: { delayedRange },
        setSelectedRange: { loc, len in delayedRange = CFRange(location: loc, length: len); return .success },
        setSelectedText: { _ in .success }, // app applies asynchronously
        setValue: { setValueCalls += 1; delayedValue = $0; return .success },
        waitForValueChange: { _ in delayedValue = "abcX"; return true }
    )
    let delayed = TextEdit.run(op: "append", text: "X", location: nil, length: 0, secure: false, io: delayedIO)
    #expect(delayed.status == .success)
    #expect(delayed.usedFallback == false)
    #expect(setValueCalls == 0, "must not double-insert when AXValue updates within the readBack window")
    #expect(delayedValue == "abcX")

    // 3. Emoji / UTF-16 surrogate pair boundary snapping prevents splitting surrogate pairs.
    var emojiValue = "a😀b" // UTF-16: a(0), 😀(1..2), b(3)
    var emojiRange = CFRange(location: 0, length: 0)
    let emojiIO = TextEdit.IO(
        numberOfCharacters: { (emojiValue as NSString).length },
        value: { emojiValue },
        selectedRange: { emojiRange },
        setSelectedRange: { loc, len in emojiRange = CFRange(location: loc, length: len); return .success },
        setSelectedText: { replacement in
            let ns = emojiValue as NSString
            emojiValue = ns.replacingCharacters(in: NSRange(location: emojiRange.location, length: emojiRange.length), with: replacement)
            emojiRange = CFRange(location: emojiRange.location + (replacement as NSString).length, length: 0)
            return .success
        },
        setValue: { emojiValue = $0; return .success },
        waitForValueChange: { $0 != emojiValue }
    )
    // Asking to replace location 2 length 1 (starts on low surrogate of 😀) snaps to include full emoji (1, 2).
    let replaced = TextEdit.run(op: "replace", text: "Z", location: 2, length: 1, secure: false, io: emojiIO)
    #expect(replaced.status == .success)
    #expect(emojiValue == "aZb")

    // 4. Unknown length (both AXNumberOfCharacters and AXValue nil) must NOT coerce to 0 or overwrite the field.
    var unknownSetValueCalls = 0
    var unknownSetSelectedTextCalls = 0
    let unknownIO = TextEdit.IO(
        numberOfCharacters: { nil },
        value: { nil },
        selectedRange: { nil },
        setSelectedRange: { _, _ in .success },
        setSelectedText: { _ in unknownSetSelectedTextCalls += 1; return .success },
        setValue: { _ in unknownSetValueCalls += 1; return .success },
        waitForValueChange: { _ in false }
    )
    let unknownAppend = TextEdit.run(op: "append", text: "tail", location: nil, length: 0, secure: false, io: unknownIO)
    #expect(unknownAppend.status != .success)
    #expect(unknownSetValueCalls == 0 && unknownSetSelectedTextCalls == 0)

    // 5. Secure field: never reads value, never falls back to setValue, fails closed when selection is rejected.
    var secureValueReads = 0, secureSetValueCalls = 0, secureSelectedTextCalls = 0
    let secureIO = TextEdit.IO(
        numberOfCharacters: { 6 },
        value: { secureValueReads += 1; return "secret" },
        selectedRange: { CFRange(location: 0, length: 6) },
        setSelectedRange: { _, _ in .attributeUnsupported },
        setSelectedText: { _ in secureSelectedTextCalls += 1; return .success },
        setValue: { _ in secureSetValueCalls += 1; return .success },
        waitForValueChange: { _ in false }
    )
    let secureRes = TextEdit.run(op: "append", text: "!", location: nil, length: 0, secure: true, io: secureIO)
    #expect(secureRes.status != .success)
    #expect(secureValueReads == 0 && secureSetValueCalls == 0 && secureSelectedTextCalls == 0)
}

@Test func rangeEditsKeepOriginalCaretAndRespectConcurrentChanges() {
    var value = "abcd"
    var range = CFRange(location: 1, length: 2)
    var selectionStatus = AXError.attributeUnsupported
    var delayedValue: String?
    var replacements = 0
    var selectionReadable = true
    let io = TextEdit.IO(
        numberOfCharacters: { value.utf16.count },
        value: { value },
        selectedRange: { selectionReadable ? range : nil },
        setSelectedRange: { loc, len in range = CFRange(location: loc, length: len); return .success },
        setSelectedText: { _ in range = CFRange(location: 4, length: 0); return selectionStatus },
        setValue: { value = $0; replacements += 1; return .success },
        waitForValueChange: { old in
            if let delayedValue { value = delayedValue }
            return old != value
        }
    )
    let insert = { TextEdit.run(op: "insert", text: "😀", location: nil, length: 0, secure: false, io: io) }
    let first = insert()
    #expect(first.valueMatches == true)
    #expect(first.usedFallback)
    #expect(value == "a😀d")
    #expect(range.location == 3 && range.length == 0)
    #expect(replacements == 1)

    selectionStatus = .cannotComplete
    delayedValue = "a😀😀d"
    let delayed = insert()
    #expect(delayed.status == .success)
    #expect(delayed.valueMatches == true)
    #expect(!delayed.usedFallback)
    #expect(replacements == 1)

    selectionStatus = .success
    delayedValue = "another edit"
    let concurrent = insert()
    #expect(concurrent.valueMatches == false)
    #expect(value == "another edit")
    #expect(replacements == 1)

    selectionReadable = false
    selectionStatus = .attributeUnsupported
    let unreadable = insert()
    #expect(unreadable.valueMatches == nil)
    #expect(!unreadable.usedFallback)
    #expect(replacements == 1)
}

@Test func selectingTheWrongRangeCannotConfirmSuccess() {
    let io = TextEdit.IO(
        numberOfCharacters: { 4 },
        value: { "abcd" },
        selectedRange: { CFRange(location: 0, length: 2) },
        setSelectedRange: { _, _ in .success },
        setSelectedText: { _ in .failure },
        setValue: { _ in .failure },
        waitForValueChange: { _ in false }
    )
    let result = TextEdit.run(op: "select", text: nil, location: 2, length: 2, secure: false, io: io)
    #expect(result.selectionMatches == false)
}

@Test func batchedAXReadsMinimizeRoundTripsAndNeverReadSecureValues() {
    var calls: [[String]] = []
    let secretBySubrole = AXUIElementCreateApplication(14001)
    let secretByRole = AXUIElementCreateApplication(14002)
    let plainField = AXUIElementCreateApplication(14003)
    let webArea = AXUIElementCreateApplication(14004)
    let skipped = AXUIElementCreateApplication(14005)
    let window = AXUIElementCreateApplication(14006)

    var origin = CGPoint(x: 12, y: 34), size = CGSize(width: 240, height: 28)
    let attrsByPid: [pid_t: [String: Any]] = [
        14001: [kAXRoleAttribute: "AXTextField", kAXSubroleAttribute: "AXSecureTextField",
                kAXTitleAttribute: "Password", kAXIdentifierAttribute: "pw", kAXValueAttribute: "hunter2"],
        14002: [kAXRoleAttribute: "AXSecureTextField", kAXTitleAttribute: "PIN", kAXValueAttribute: "9999"],
        14003: [kAXRoleAttribute: "AXTextField", kAXTitleAttribute: "Email", kAXDescriptionAttribute: "Work",
                kAXPlaceholderValueAttribute: "you@example.com", kAXIdentifierAttribute: "email",
                kAXValueAttribute: "ada@example.com", kAXEnabledAttribute: true, kAXFocusedAttribute: true,
                kAXPositionAttribute: AXValueCreate(.cgPoint, &origin)!, kAXSizeAttribute: AXValueCreate(.cgSize, &size)!],
        14004: [kAXRoleAttribute: "AXWebArea", kAXTitleAttribute: "Docs", kAXURLAttribute: URL(string: "https://example.com")!,
                kAXChildrenAttribute: [secretBySubrole, secretByRole, plainField, skipped]],
        14005: [kAXRoleAttribute: "AXScrollBar", kAXValueAttribute: NSNumber(value: 0.5)],
        14006: [kAXRoleAttribute: "AXWindow", kAXTitleAttribute: "Main", kAXChildrenAttribute: [webArea]],
    ]
    var byPidCalls: [pid_t: [[String]]] = [:]
    let read: (AXUIElement, [String]) -> [String: Any] = { element, names in
        let pid = AX.pid(element)
        calls.append(names)
        byPidCalls[pid, default: []].append(names)
        let source = attrsByPid[pid] ?? [:]
        var out: [String: Any] = [:]
        for name in names { if let value = source[name] { out[name] = value } }
        return out
    }

    // 1. Fingerprint batches all 5 attributes into 1 IPC and never asks for AXValue.
    calls.removeAll()
    let fp = AXActions.Fingerprint(secretBySubrole, read: read)
    #expect(calls.count == 1)
    #expect(!calls[0].contains(kAXValueAttribute))
    #expect(fp == AXActions.Fingerprint(role: "AXTextField", subrole: "AXSecureTextField", identifier: "pw", title: "Password"))
    #expect(fp.isSecure)
    #expect(!AXActions.Fingerprint(plainField, read: read).isSecure)

    // 2. Frame batches position + size into 1 IPC.
    calls.removeAll()
    #expect(AXActions.frame(of: plainField, read: read) == CGRect(x: 12, y: 34, width: 240, height: 28))
    #expect(calls.count == 1)

    // 3. AX.target checks secure before reading AXValue: 1 IPC & zero AXValue reads for secure fields, 2 IPCs for plain fields.
    calls.removeAll()
    let secureTarget1 = AX.target(secretBySubrole, read: read)
    #expect(calls.count == 1)
    #expect(!calls.flatMap { $0 }.contains(kAXValueAttribute))
    #expect(secureTarget1["title"] as? String == "Password" && secureTarget1["value"] == nil)

    calls.removeAll()
    let secureTarget2 = AX.target(secretByRole, read: read)
    #expect(calls.count == 1)
    #expect(!calls.flatMap { $0 }.contains(kAXValueAttribute))
    #expect(secureTarget2["role"] as? String == "AXSecureTextField" && secureTarget2["value"] == nil)

    calls.removeAll()
    let plainTarget = AX.target(plainField, read: read)
    #expect(calls.count == 2)
    #expect(plainTarget["value"] as? String == "ada@example.com")
    #expect(plainTarget["placeholder"] as? String == "you@example.com")

    // 4. AX.tree batches per node, stops after 1 IPC on skipped/secure nodes, and never requests AXValue on secure fields.
    calls.removeAll(); byPidCalls.removeAll()
    let tree = AX.tree(of: window, deadline: Date().addingTimeInterval(5), read: read)
    #expect(tree.url == "https://example.com")
    #expect(tree.hasText)
    #expect(!tree.text.contains("hunter2") && !tree.text.contains("9999"))
    #expect(tree.text.contains("ada@example.com"))
    #expect(byPidCalls[14001]?.count == 1 && !(byPidCalls[14001]?.flatMap { $0 }.contains(kAXValueAttribute) ?? false))
    #expect(byPidCalls[14002]?.count == 1 && !(byPidCalls[14002]?.flatMap { $0 }.contains(kAXValueAttribute) ?? false))
    #expect(byPidCalls[14005]?.count == 1, "skipped scrollbar stops after 1 safe batch")
    #expect(byPidCalls[14004]?.count == 2, "AXWebArea batches value + url into its single follow-up read")
    #expect(byPidCalls[14003]?.count == 2, "plain field uses 2 batched IPCs instead of 10")

    // 5. AXActions.readBackState & Actuator.readBack batch into 1 IPC and never read AXValue on secure controls.
    calls.removeAll()
    let secureState = AXActions.readBackState(of: secretBySubrole, action: "focus", secure: true, read: read)
    #expect(calls.count == 1)
    #expect(!calls[0].contains(kAXValueAttribute))
    #expect(secureState.observed == nil && secureState.readBack["value"] == nil && secureState.readBack["title"] as? String == "Password")

    calls.removeAll()
    let plainState = AXActions.readBackState(of: plainField, action: "focus", secure: false, read: read)
    #expect(calls.count == 1)
    #expect(plainState.observed == "ada@example.com" && plainState.readBack["enabled"] as? Bool == true && plainState.stateActual == true)

    calls.removeAll()
    let p6Secure = Actuator.readBack(secretBySubrole, secure: true, read: read)
    #expect(calls.count == 1)
    #expect(!calls[0].contains(kAXValueAttribute))
    #expect(p6Secure["redacted"] as? Bool == true && p6Secure["value"] == nil)
}

private func rgbaBytes(of image: CGImage) throws -> [UInt8] {
    let width = image.width, height = image.height
    var bytes = [UInt8](repeating: 0, count: width * height * 4)
    try bytes.withUnsafeMutableBytes { raw in
        let context = try #require(CGContext(
            data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    }
    return bytes
}

private func referenceCrop(_ image: CGImage, window: CGSize, region: CGRect, width: Int, height: Int) throws -> CGImage {
    let context = try #require(CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    let sx = CGFloat(width) / region.width, sy = CGFloat(height) / region.height
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: -region.minX * sx, y: (region.maxY - window.height) * sy,
                                   width: window.width * sx, height: window.height * sy))
    return try #require(context.makeImage())
}

@Test func tiledCornerMeasurementMatchesFullQuadrantAcrossRadiiAndOrientation() throws {
    func makeImage(width: Int, height: Int, alpha: (Int, Int) -> UInt8) throws -> CGImage {
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        for y in 0..<height {
            for x in 0..<width {
                let a = alpha(x, y)
                let i = (y * width + x) * 4
                bytes[i] = a; bytes[i + 1] = a; bytes[i + 2] = a; bytes[i + 3] = a
            }
        }
        let provider = try #require(CGDataProvider(data: Data(bytes) as CFData))
        return try #require(CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    }
    func roundedAlpha(radius r: Double) -> (Int, Int) -> UInt8 {
        { x, y in
            if Double(x) + 0.5 < r, Double(y) + 0.5 < r {
                let dx = r - (Double(x) + 0.5), dy = r - (Double(y) + 0.5)
                return dx * dx + dy * dy <= r * r ? 255 : 0
            }
            return 255
        }
    }

    // 1. Standard macOS 1x (r=12) and Retina (r=24) corners on a large window stay in the 64x64 tile and match reference.
    for (w, h, r) in [(400, 300, 12.0), (1600, 1000, 24.0), (300, 300, 90.0)] {
        let alpha = roundedAlpha(radius: r)
        let image = try makeImage(width: w, height: h, alpha: alpha)
        let expected = WindowCapture.corner(width: w, height: h, alpha: alpha)
        #expect(WindowCapture.corner(of: image) == expected, "w=\(w) h=\(h) r=\(r)")
        #expect(expected > 0)
    }

    // 2. Square top-left with transparent bottom-left must measure 0 (proves top-left Y orientation).
    let bottomOnly = try makeImage(width: 200, height: 200) { x, y in
        (x < 30 && y >= 170) ? 0 : 255
    }
    #expect(WindowCapture.corner(of: bottomOnly) == 0)

    // 3. All-transparent top row escalates cleanly and returns 0.
    let transparent = try makeImage(width: 200, height: 120) { _, _ in 0 }
    #expect(WindowCapture.corner(of: transparent) == 0)
}

@Test func preCroppedAndFusedCaptureMatchesReferenceAcrossTinyFractionalScalesAndOverlays() throws {
    // Rich pattern with distinct colored blocks and gradients so any offset, flip, or resampling drift is caught.
    func makePattern(width: Int, height: Int) throws -> CGImage {
        let context = try #require(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        for y in stride(from: 0, to: height, by: 8) {
            for x in stride(from: 0, to: width, by: 8) {
                context.setFillColor(CGColor(
                    red: CGFloat((x * 7 + y * 3) % 251) / 250,
                    green: CGFloat((x * 11 + y * 5) % 251) / 250,
                    blue: CGFloat((x * 13 + y * 17) % 251) / 250, alpha: 1))
                context.fill(CGRect(x: x, y: y, width: 8, height: 8))
            }
        }
        return try #require(context.makeImage())
    }

    let cases: [(name: String, window: CGSize, scale: CGFloat, region: CGRect, edge: Int)] = [
        ("tiny-retina", CGSize(width: 400, height: 300), 2, CGRect(x: 120, y: 90, width: 4, height: 4), 1280),
        ("fractional-retina", CGSize(width: 300, height: 200), 2, CGRect(x: 10.25, y: 7.5, width: 15.5, height: 11.25), 1280),
        ("standard-1x", CGSize(width: 400, height: 300), 1, CGRect(x: 40, y: 30, width: 80, height: 60), 1280),
        ("downscaled-large", CGSize(width: 600, height: 400), 2, CGRect(x: 50, y: 40, width: 500, height: 320), 320),
    ]
    for item in cases {
        let source = try makePattern(width: Int(item.window.width * item.scale), height: Int(item.window.height * item.scale))
        let out = WindowCapture.size(window: item.region.size, edge: item.edge, native: item.scale)
        let refCropped = try referenceCrop(source, window: item.window, region: item.region, width: out.width, height: out.height)
        let optCropped = try WindowCapture.crop(source, window: item.window, region: item.region, width: out.width, height: out.height)
        let refBytes = try rgbaBytes(of: refCropped), optBytes = try rgbaBytes(of: optCropped)
        let maxDiff = zip(refBytes, optBytes).map { abs(Int($0) - Int($1)) }.max() ?? 0
        #expect(maxDiff <= 1, "\(item.name) crop drift maxDiff=\(maxDiff)")

        // Fused cropAndCompose with grid + marks matches un-fused compose(crop(...)) byte-for-byte.
        let marks = [CaptureMarks.Mark(label: "e1", box: CGRect(
            x: item.region.minX + item.region.width * 0.2, y: item.region.minY + item.region.height * 0.2,
            width: max(2, item.region.width * 0.5), height: max(2, item.region.height * 0.5)))]
        let grid = max(2.0, Double(item.region.width / 4))
        let refComposed = try WindowCapture.compose(refCropped, cursor: nil, marks: marks, grid: grid, shown: item.region)
        let optComposed = try WindowCapture.compose(optCropped, cursor: nil, marks: marks, grid: grid, shown: item.region)
        let fused = try WindowCapture.cropAndCompose(source, window: item.window, region: item.region, width: out.width, height: out.height,
                                                     marks: marks, grid: grid, shown: item.region)
        let refCompBytes = try rgbaBytes(of: refComposed), optCompBytes = try rgbaBytes(of: optComposed), fusedBytes = try rgbaBytes(of: fused)
        let fusedMaxDiff = zip(refCompBytes, fusedBytes).map { abs(Int($0) - Int($1)) }.max() ?? 0
        #expect(fusedMaxDiff <= 1, "\(item.name) fused vs reference drift maxDiff=\(fusedMaxDiff)")
        #expect(fusedBytes == optCompBytes, "\(item.name) fused single-pass must be byte-identical to two-pass crop+compose")
    }

    // Small downscaled region (triggers pre-crop path under downscaling) preserves exact sub-pixel geometry.
    let gw = 1200, gh = 800
    var gradBytes = [UInt8](repeating: 255, count: gw * gh * 4)
    for y in 0..<gh {
        for x in 0..<gw {
            let i = (y * gw + x) * 4
            gradBytes[i] = UInt8(x * 255 / (gw - 1)); gradBytes[i + 1] = UInt8(y * 255 / (gh - 1)); gradBytes[i + 2] = 0
        }
    }
    let gradProvider = try #require(CGDataProvider(data: Data(gradBytes) as CFData))
    let grad = try #require(CGImage(
        width: gw, height: gh, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: gw * 4,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
        provider: gradProvider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    let smallReg = CGRect(x: 100.5, y: 80.25, width: 120, height: 80)
    let refSmall = try referenceCrop(grad, window: CGSize(width: 600, height: 400), region: smallReg, width: 80, height: 53)
    let optSmall = try WindowCapture.crop(grad, window: CGSize(width: 600, height: 400), region: smallReg, width: 80, height: 53)
    let smallMaxDiff = zip(try rgbaBytes(of: refSmall), try rgbaBytes(of: optSmall)).map { abs(Int($0) - Int($1)) }.max() ?? 0
    #expect(smallMaxDiff <= 1, "small pre-cropped downscale drift maxDiff=\(smallMaxDiff)")
}

@Test func regionCaptureScaleBoundsLargeRegionsAndPreservesTinyRetinaSharpness() throws {
    // Tiny region on Retina stays full 2x.
    #expect(WindowCapture.regionCaptureScale(window: CGSize(width: 1600, height: 1000),
                                             region: CGRect(x: 100, y: 100, width: 120, height: 80), edge: 1280, native: 2) == 2)
    // Medium region downscales capture to exact needed scale (1280 / 800 = 1.6).
    let medium = WindowCapture.regionCaptureScale(window: CGSize(width: 1600, height: 1000),
                                                  region: CGRect(x: 0, y: 0, width: 800, height: 600), edge: 1280, native: 2)
    #expect(abs(medium - 1.6) < 0.0001)
    // Large region floors at 1.0x (never below 1 px/pt).
    #expect(WindowCapture.regionCaptureScale(window: CGSize(width: 1600, height: 1000),
                                             region: CGRect(x: 0, y: 0, width: 1600, height: 1000), edge: 1280, native: 2) == 1)
    // Standard 1x display stays 1.0x.
    #expect(WindowCapture.regionCaptureScale(window: CGSize(width: 1600, height: 1000),
                                             region: CGRect(x: 100, y: 100, width: 120, height: 80), edge: 1280, native: 1) == 1)
    // Live resize rejection: region outside shrunk window throws invalid-region (matching Actuator.capture resize guard).
    let shrunk = CGRect(x: 0, y: 0, width: 400, height: 300)
    #expect(throws: HelperError.self) { _ = try CapturedFrame.region([300, 200, 200, 200], in: shrunk) }
    let valid = try CapturedFrame.region([50, 50, 200, 150], in: shrunk)
    #expect(valid == CGRect(x: 50, y: 50, width: 200, height: 150))
}

@Test func explicitBackgroundInputOverridesBothSymbolicRoutes() throws {
    for name in ["focus_toolbar", "mission_control"] {
        let chord = try #require(PointerInput.resolveChord(name, symbolicResolver: { _ in (key: 1, flags: []) }))
        for (global, foreground): (Bool?, Bool?) in [(false, nil), (nil, false), (false, false)] {
            let route = Actuator.resolveKeyRouting(v6: true, chords: [chord], explicitGlobal: global, explicitForeground: foreground,
                                                  detachedEditor: false, bundleId: "com.google.Chrome")
            #expect(!route.global && !route.foreground)
            #expect(!PointerInput.usesSystemKeyboard(chord, global: route.global || route.foreground, processOnly: true))
        }
        #expect(PointerInput.usesSystemKeyboard(chord, global: false, processOnly: false))
    }
}

@Test func ordinaryKeysRetainTheirRecipientAndTabCanStartANewOne() throws {
    let first = AXUIElementCreateApplication(30001)
    let second = AXUIElementCreateApplication(30002)
    let plain = try #require(PointerInput.resolveChord("a"))
    let tab = try #require(PointerInput.resolveChord("tab"))
    #expect(!plain.canMoveFocus)
    #expect(tab.canMoveFocus)
    #expect(throws: HelperError.self) {
        try Actuator.checkIntendedTarget(intended: first, current: second, isRelated: { _, _ in false })
    }
}

@Test func cancellingADragDuringItsHoldReleasesTheButtonWithoutMoving() throws {
    var down = false
    var released: CGPoint?
    #expect(throws: HelperError.self) {
        try PointerInput.drag([.zero, CGPoint(x: 50, y: 30)], check: {
            if down { throw HelperError(code: "cancelled", message: "Stopped") }
        }, send: { _, _ in down = true; return true }, release: { released = $0 }, trace: { _ in }, hold: 1)
    }
    #expect(released == .zero)
}

@Test func aForegroundStrokeNeedsTheSameClearWindowAcrossItsEntirePath() {
    let frame = CGRect(x: 10, y: 20, width: 400, height: 300)
    let path = CGRect(x: 40, y: 80, width: 240, height: 15)
    func window(_ id: UInt32, _ bounds: CGRect, pid: Int32 = 10003) -> JSON {
        [kCGWindowNumber as String: id, kCGWindowBounds as String: bounds.dictionaryRepresentation, kCGWindowOwnerPID as String: pid]
    }
    let target = window(42, frame)
    let middle = CGRect(x: 120, y: 60, width: 40, height: 100)
    func clear(_ windows: [JSON]) -> Bool {
        Actuator.frontmost(window: 42, pid: 10003, frame: frame, area: path, windows: { windows })
    }
    #expect(clear([target]))
    #expect(clear([window(10, middle, pid: getpid()), target]))
    #expect(!clear([window(10, middle), target]))
    var overlay = window(11, middle, pid: 10004)
    #expect(!Actuator.frontmost(window: 42, pid: 10003, frame: frame, area: path,
                                receives: { _ in true }, windows: { [overlay, target] }))
    overlay[kCGWindowLayer as String] = 20
    let above = [overlay, target]
    #expect(Actuator.frontmost(window: 42, pid: 10003, frame: frame, area: path,
                               receives: { path.contains($0) && middle.contains($0) }, windows: { above }))
    #expect(!Actuator.frontmost(window: 42, pid: 10003, frame: frame, area: path,
                                receives: { $0.x != middle.midX }, windows: { above }))
    #expect(!Actuator.frontmost(window: 42, pid: 10003, frame: frame, area: path,
                                receives: { _ in true }, windows: { [above[0]] }))
    #expect(!clear([window(42, frame, pid: 10004)]))
    #expect(!clear([window(42, frame.offsetBy(dx: 2, dy: 0))]))
    #expect(!clear([]))
    let point = CGPoint(x: 20, y: 45)
    #expect(Actuator.canvas(at: point, entries: [["role": "AXUnknown", "frame": [0, 0, 200, 150]]]))
    #expect(!Actuator.canvas(at: point, entries: [["role": "AXSlider", "frame": [0, 0, 200, 150]]]))
}

@Test func aCanvasDragKeepsTheButtonDownThroughEverySampleAndReleasesOnceAtTheEnd() throws {
    let start = CGPoint(x: 506, y: 548), corner = CGPoint(x: 516, y: 548), end = CGPoint(x: 516, y: 558)
    let samples = Array(PointerInput.stroke([start, corner, end], spacing: 1))
    var held = false
    var painted: [CGPoint] = [], releases: [CGPoint] = []
    try PointerInput.drag(samples, check: {}, send: { type, point in
        #expect(type == (held ? .leftMouseDragged : .leftMouseDown))
        held = true
        painted.append(point)
        return true
    }, release: { point in
        #expect(held)
        held = false
        releases.append(point)
    }, trace: { _ in })
    #expect(!held)
    #expect(painted == samples)
    #expect(painted.contains(corner))
    #expect(releases == [end])
}

@Test func foregroundStrokeSamplesAreContinuousAndDetectAnIndependentPointerMove() {
    let samples = Array(PointerInput.stroke([.zero, CGPoint(x: 215, y: 0)], spacing: 1))
    #expect(samples.count == 216)
    let tail = Array(samples.suffix(6))
    #expect(PointerInput.nearStroke(CGPoint(x: 212.5, y: 0.5), recent: tail))
    #expect(!PointerInput.nearStroke(CGPoint(x: 195, y: 45), recent: tail))
}
