import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

// MARK: - PeriodSubstitutionGuard & typing pacing

@Test func periodSubstitutionGuardDisablesAndRestoresAcrossValuesThrowsAndNesting() {
    var stored: CFPropertyList? = kCFBooleanTrue
    var writes: [CFPropertyList?] = []
    var syncs = 0
    let guardObj = PointerInput.PeriodSubstitutionGuard(store: .init(
        read: { stored },
        write: { value in stored = value; writes.append(value) },
        synchronize: { syncs += 1 }
    ))

    // 1. Originally true -> sets false during body, restores true after.
    let result = guardObj.withDisabled {
        #expect((stored as? Bool) == false)
        return 42
    }
    #expect(result == 42)
    #expect((stored as? Bool) == true)
    #expect(writes.count == 2 && syncs == 2)

    // 2. Originally nil (unset) -> sets false, removes key (nil) on restore, even when throwing.
    stored = nil
    writes.removeAll()
    syncs = 0
    #expect(throws: HelperError.self) {
        try guardObj.withDisabled {
            #expect((stored as? Bool) == false)
            throw HelperError(code: "cancelled", message: "Stopped")
        }
    }
    #expect(stored == nil, "unset global preference must be restored to nil on throw/cancel")
    #expect(writes.count == 2 && syncs == 2)

    // 3. Originally false -> no-op (zero writes, zero syncs).
    stored = kCFBooleanFalse
    writes.removeAll()
    syncs = 0
    guardObj.withDisabled {
        #expect((stored as? Bool) == false)
    }
    #expect(writes.isEmpty && syncs == 0)

    // 4. Nested / concurrent guards refcount: write once on entry, restore only when outermost exits.
    stored = kCFBooleanTrue
    writes.removeAll()
    syncs = 0
    guardObj.withDisabled {
        #expect(writes.count == 1 && (stored as? Bool) == false)
        guardObj.withDisabled {
            #expect(writes.count == 1 && (stored as? Bool) == false)
        }
        #expect(writes.count == 1 && (stored as? Bool) == false, "inner exit must not restore while outer holds guard")
    }
    #expect(writes.count == 2 && (stored as? Bool) == true && syncs == 2)
    #expect(PointerInput.textEventDelay > 0 && PointerInput.textEventDelay <= 0.002)
}

// MARK: - Symbolic macOS hotkeys

@Test func symbolicHotKeysResolveLiveRemapsPreferencesAndDefaultsSafely() throws {
    let required = [
        "spotlight", "mission_control", "application_windows", "show_desktop",
        "space_left", "space_right", "focus_menu_bar", "focus_dock", "focus_toolbar",
        "focus_next_window", "focus_next_control", "next_input_source", "previous_input_source",
        "focus_floating_window", "focus_status_items", "focus_application_window",
        "toggle_dock_autohide", "look_up_word", "screenshot",
    ]
    for name in required {
        #expect(PointerInput.symbolicHotKeys[name] != nil, "missing symbolic hotkey \(name)")
        let resolved = try #require(PointerInput.resolveChord(name))
        #expect(resolved.system && resolved.symbolic, "\(name) must route as a system symbolic hotkey")
        #expect(resolved.key < 128, "\(name) must resolve to a valid virtual keycode")
    }

    // Live WindowServer remap (e.g. user remapped Spotlight to Option+Space) wins over defaults.
    let remapped = PointerInput.resolveSymbolicHotKey(
        "spotlight",
        systemQuery: { id in id == 64 ? (CGKeyCode(kVK_Space), .maskAlternate) : nil },
        preferences: { nil }
    )
    #expect(remapped?.key == CGKeyCode(kVK_Space) && remapped?.flags == .maskAlternate)

    // Preference fallback parses AppleSymbolicHotKeys `value.parameters = [ascii, vk, mods]`.
    let fromPrefs = PointerInput.resolveSymbolicHotKey(
        "space_right",
        systemQuery: { _ in nil },
        preferences: {
            ["81": ["enabled": true, "value": ["type": "standard", "parameters": [65535, kVK_ANSI_L, Int(CGEventFlags.maskControl.rawValue | CGEventFlags.maskAlternate.rawValue)]]]]
        }
    )
    #expect(fromPrefs?.key == CGKeyCode(kVK_ANSI_L))
    #expect(fromPrefs?.flags == [.maskControl, .maskAlternate])

    // Also parses Carbon `CopySymbolicHotKeys`-style dictionary (`kHISymbolicHotKeyCode` / `kHISymbolicHotKeyModifiers`)
    // using real Carbon `EventModifiers` bits (`cmdKey = 0x0100`, `shiftKey = 0x0200`, `optionKey = 0x0800`, `controlKey = 0x1000`).
    let carbonDict: [String: Any] = [
        kHISymbolicHotKeyCode as String: NSNumber(value: kVK_Space),
        kHISymbolicHotKeyModifiers as String: NSNumber(value: cmdKey | shiftKey), // 0x0300 = 768
        kHISymbolicHotKeyEnabled as String: true,
    ]
    let parsedCarbon = try #require(PointerInput.parseSymbolicHotKeyEntry(carbonDict))
    #expect(parsedCarbon.key == CGKeyCode(kVK_Space) && parsedCarbon.flags == [.maskCommand, .maskShift])

    let carbonOptCtrl: [String: Any] = [
        kHISymbolicHotKeyCode as String: NSNumber(value: kVK_ANSI_D),
        kHISymbolicHotKeyModifiers as String: NSNumber(value: cmdKey | optionKey | controlKey), // 0x1900
    ]
    let parsedOptCtrl = try #require(PointerInput.parseSymbolicHotKeyEntry(carbonOptCtrl))
    #expect(parsedOptCtrl.key == CGKeyCode(kVK_ANSI_D) && parsedOptCtrl.flags == [.maskCommand, .maskAlternate, .maskControl])

    // Desktop-wide vs window-scoped symbolic hotkey routing & explicit `global: false` preservation.
    let globalHotKeys = Set(["spotlight", "mission_control", "application_windows", "show_desktop",
                             "space_left", "space_right", "focus_dock", "focus_status_items",
                             "toggle_dock_autohide", "screenshot"])
    for name in required {
        let chord = try #require(PointerInput.resolveChord(name))
        #expect(chord.globalSymbolic == globalHotKeys.contains(name), "\(name) globalSymbolic mismatch")
    }
    let spotlight = try #require(PointerInput.resolveChord("spotlight"))
    let toolbar = try #require(PointerInput.resolveChord("focus_toolbar"))
    let cmdS = try #require(PointerInput.resolveChord("cmd+s"))
    #expect(Actuator.resolveKeyRouting(v6: true, chords: [spotlight], explicitGlobal: nil, explicitForeground: nil, detachedEditor: false, bundleId: "com.apple.Notes") == (true, false))
    #expect(Actuator.resolveKeyRouting(v6: true, chords: [spotlight], explicitGlobal: false, explicitForeground: nil, detachedEditor: false, bundleId: "com.apple.Notes") == (false, false), "explicit global: false must be honored")
    #expect(Actuator.resolveKeyRouting(v6: true, chords: [toolbar], explicitGlobal: nil, explicitForeground: nil, detachedEditor: false, bundleId: "com.apple.Notes") == (false, true), "window-scoped symbolic hotkey activates target window instead of skipping focus")
    #expect(Actuator.resolveKeyRouting(v6: true, chords: [toolbar], explicitGlobal: nil, explicitForeground: false, detachedEditor: false, bundleId: "com.apple.Notes") == (false, false))
    #expect(Actuator.resolveKeyRouting(v6: true, chords: [cmdS], explicitGlobal: nil, explicitForeground: nil, detachedEditor: false, bundleId: "com.apple.Notes") == (false, false))

    // Unassigned 0xFFFF keycode is rejected cleanly and falls back to macOS default.
    let fallback = PointerInput.resolveSymbolicHotKey(
        "spotlight",
        systemQuery: { _ in nil },
        preferences: {
            ["64": ["enabled": false, "value": ["type": "standard", "parameters": [65535, 65535, 0]]]]
        }
    )
    #expect(fallback?.key == CGKeyCode(kVK_Space) && fallback?.flags == .maskCommand)

    // Prefix modifiers combine cleanly with symbolic hotkeys, and unknown names still return nil.
    let shifted = PointerInput.resolveChord("shift+mission_control") { name in
        name == "mission_control" ? (CGKeyCode(kVK_UpArrow), .maskControl) : nil
    }
    #expect(shifted == PointerInput.ResolvedChord(key: CGKeyCode(kVK_UpArrow), flags: [.maskControl, .maskShift], system: true, symbolic: true, globalSymbolic: true))
    #expect(PointerInput.resolveChord("not_a_real_symbolic_hotkey") == nil)
}

// MARK: - Secure Input diagnostics (strictly diagnostic, never a refusal)

@Test func secureInputDiagnosticResolvesOwnerAndSerializesOnlyWhenActive() {
    // Inactive -> empty JSON fields (zero noise).
    let inactive = SecureInput.current(enabled: { false }, consoleUsers: {
        [["kCGSSessionOnConsoleKey": true, "kCGSSessionSecureInputPID": NSNumber(value: 999)]]
    })
    #expect(!inactive.active && inactive.jsonFields.isEmpty)

    // Active with multiple sessions -> prefers active on-console user PID.
    let users: [[String: Any]] = [
        ["kCGSSessionOnConsoleKey": false, "kCGSSessionSecureInputPID": NSNumber(value: 111)],
        ["kCGSSessionOnConsoleKey": true, "kCGSSessionSecureInputPID": NSNumber(value: 4242)],
    ]
    #expect(SecureInput.ownerPID(from: users) == 4242)

    let active = SecureInput.current(
        enabled: { true },
        consoleUsers: { users },
        appInfo: { pid in pid == 4242 ? ("1Password", "com.1password.1password") : (nil, nil) }
    )
    #expect(active.active && active.pid == 4242 && active.app == "1Password" && active.bundleId == "com.1password.1password")
    let fields = active.jsonFields
    #expect(fields["secureInput"] as? Bool == true)
    #expect(fields["secureInputPid"] as? Int == 4242)
    #expect(fields["secureInputApp"] as? String == "1Password")
    #expect(fields["secureInputBundleId"] as? String == "com.1password.1password")

    // Active with unknown/missing owner PID still reports `secureInput: true` cleanly without crashing.
    let unknownOwner = SecureInput.current(
        enabled: { true },
        consoleUsers: { [["kCGSSessionOnConsoleKey": true, "kCGSSessionSecureInputPID": NSNumber(value: 0)]] }
    )
    #expect(unknownOwner.active && unknownOwner.pid == nil)
    #expect(unknownOwner.jsonFields["secureInput"] as? Bool == true)
    #expect(unknownOwner.jsonFields["secureInputPid"] == nil)

    // HelperError.json carries Secure Input fields when attached, and omits them otherwise.
    var err = HelperError(code: "window-focus-changed", message: "Focus changed")
    #expect(err.json["secureInput"] == nil)
    err.secureInput = active
    let errJson = err.json
    #expect(errJson["secureInput"] as? Bool == true)
    #expect(errJson["secureInputPid"] as? Int == 4242)
    #expect(errJson["secureInputApp"] as? String == "1Password")
    #expect(errJson["secureInputBundleId"] as? String == "com.1password.1password")
}

// MARK: - Split human-input quiet-period politeness

@Test func humanInputQuietRespectsSplitWindowsSelfExcludesSyntheticEventsAndBoundsWait() throws {
    // 1. Idle user -> zero wait.
    var clock: TimeInterval = 50.0
    var sleeps: [TimeInterval] = []
    let idleWait = try PointerInput.HumanInputQuiet.wait(
        for: .pointer,
        lastSyntheticAt: -1,
        now: { clock },
        pointerAge: { 2.0 },
        clickAge: { 5.0 },
        keyboardAge: { 0.01 },
        sleep: { sleeps.append($0); clock += $0 }
    )
    #expect(idleWait == 0 && sleeps.isEmpty, "keyboard activity must not stall pointer quiet window")

    // 2. Recent human mouse movement yields only for remaining pointerWindow, not keyboardWindow.
    clock = 100.0
    let humanMoveAt = 99.96 // 40ms ago -> needs 80ms of 120ms pointerWindow
    sleeps.removeAll()
    let pointerYield = try PointerInput.HumanInputQuiet.wait(
        for: .pointer,
        lastSyntheticAt: 95.0,
        now: { clock },
        pointerAge: { clock - humanMoveAt },
        clickAge: { 5.0 },
        keyboardAge: { 5.0 },
        sleep: { sleeps.append($0); clock += $0 }
    )
    #expect(pointerYield >= 0.079 && pointerYield <= 0.095, "expected ~80ms yield, got \(pointerYield)")

    // 3. Recent human typing yields for keyboardWindow (180ms), NOT mouse movement.
    clock = 200.0
    let humanKeyAt = 199.95 // 50ms ago -> needs 130ms
    let keyYield = try PointerInput.HumanInputQuiet.wait(
        for: .keyboard,
        lastSyntheticAt: 190.0,
        now: { clock },
        pointerAge: { 0.01 },
        clickAge: { 5.0 },
        keyboardAge: { clock - humanKeyAt },
        sleep: { clock += $0 }
    )
    #expect(keyYield >= 0.129 && keyYield <= 0.145, "expected ~130ms yield, got \(keyYield)")

    // 4. Aux's own immediately preceding global synthetic event is excluded (zero false yield).
    let selfEventWait = PointerInput.HumanInputQuiet.remainingWait(
        for: .keyboard,
        pointerAge: 10,
        clickAge: 10,
        keyboardAge: 0.005,
        now: 300.010,
        lastSyntheticAt: 300.000
    )
    #expect(selfEventWait == 0, "Aux's own preceding synthetic event must never stall the next batch step")

    // 5. Continuous human activity hits bounded maxWait and proceeds (never stalls or refuses).
    clock = 400.0
    let bounded = try PointerInput.HumanInputQuiet.wait(
        for: .pointer,
        lastSyntheticAt: -1,
        now: { clock },
        pointerAge: { 0.0 },
        clickAge: { 0.0 },
        keyboardAge: { 0.0 },
        sleep: { clock += $0 }
    )
    #expect(bounded >= PointerInput.HumanInputQuiet.maxWait - 0.002 && bounded <= PointerInput.HumanInputQuiet.maxWait + 0.02)

    // 6. Stop / cancellation interrupts immediately before sleeping.
    clock = 500.0
    #expect(throws: HelperError.self) {
        try PointerInput.HumanInputQuiet.wait(
            for: .keyboard,
            lastSyntheticAt: -1,
            now: { clock },
            pointerAge: { 10 },
            clickAge: { 0.01 },
            keyboardAge: { 10 },
            sleep: { clock += $0 },
            check: { throw HelperError(code: "cancelled", message: "Stopped") }
        )
    }
    #expect(clock == 500.0)
}

// MARK: - AXTextMarkerRange / AXVisibleCharacterRange + SF Symbol + Disclosure

@Test func axTextMarkerAndVisibleCharacterRangeFallbacksExtractTextCleanly() {
    let element = AXUIElementCreateApplication(41001)
    let fakeRange = "marker-range-token" as CFString

    // 1. Direct AXTextMarkerRangeForUIElement -> AXStringForTextMarkerRange.
    let directIO = AX.MarkerTextIO(
        copyAttribute: { _, _ in nil },
        copyParameterized: { _, name, param in
            if name == "AXTextMarkerRangeForUIElement" { return fakeRange }
            if name == "AXStringForTextMarkerRange", (param as? String) == "marker-range-token" {
                return "Hello from WebKit" as CFString
            }
            return nil
        }
    )
    #expect(AX.fallbackText(of: element, io: directIO) == "Hello from WebKit")

    // 2. Fallback to AXStartTextMarker/AXEndTextMarker -> AXAttributedStringForTextMarkerRange.
    let startEndIO = AX.MarkerTextIO(
        copyAttribute: { _, name in
            if name == "AXStartTextMarker" { return "m0" as CFString }
            if name == "AXEndTextMarker" { return "m9" as CFString }
            return nil
        },
        copyParameterized: { _, name, _ in
            if name == "AXTextMarkerRangeForUnorderedTextMarkers" { return fakeRange }
            if name == "AXAttributedStringForTextMarkerRange" {
                return NSAttributedString(string: "Rich Notes body")
            }
            return nil
        }
    )
    #expect(AX.fallbackText(of: element, io: startEndIO) == "Rich Notes body")

    // 3. Fallback to AXVisibleCharacterRange -> AXStringForRange when text markers unsupported.
    var visible = CFRange(location: 0, length: 12)
    let visibleValue = AXValueCreate(.cfRange, &visible)!
    let visibleIO = AX.MarkerTextIO(
        copyAttribute: { _, name in
            name == kAXVisibleCharacterRangeAttribute ? visibleValue : nil
        },
        copyParameterized: { _, name, _ in
            name == kAXStringForRangeParameterizedAttribute ? ("Visible page" as CFString) : nil
        }
    )
    #expect(AX.fallbackText(of: element, io: visibleIO) == "Visible page")

    // 4. Unsupported/error AX returns nil cleanly without hanging or throwing.
    let emptyIO = AX.MarkerTextIO(copyAttribute: { _, _ in nil }, copyParameterized: { _, _, _ in nil })
    #expect(AX.fallbackText(of: element, io: emptyIO) == nil)

    // 5. Role guard: populated AXWebArea does not trigger full-doc marker dump; empty AXWebArea & text roles do.
    #expect(AX.supportsMarkerTextFallback(role: "AXTextArea", subrole: nil, hasChildren: true))
    #expect(AX.supportsMarkerTextFallback(role: "AXGroup", subrole: "AXContentEditable", hasChildren: true))
    #expect(AX.supportsMarkerTextFallback(role: "AXWebArea", subrole: nil, hasChildren: false))
    #expect(!AX.supportsMarkerTextFallback(role: "AXWebArea", subrole: nil, hasChildren: true))
    #expect(!AX.supportsMarkerTextFallback(role: "AXButton", subrole: nil, hasChildren: false))

    // 6. AXActions.textPage falls back through markerIO and pages offsets cleanly.
    let page = AXActions.textPage(of: element, offset: 6, length: 4, markerIO: directIO)
    #expect(page["text"] as? String == "from")
    #expect(page["offset"] as? Int == 6 && page["end"] as? Int == 10 && page["total"] as? Int == 17)

    // 7. AX.tree uses marker fallback on empty-value text areas and surfaces SF Symbol on icon-only buttons.
    let treeBtn = AXUIElementCreateApplication(41010)
    let treeEditor = AXUIElementCreateApplication(41011)
    let treeWin = AXUIElementCreateApplication(41012)
    let treeAttrs: [AXKey: [String: Any]] = [
        AXKey(element: treeWin): [kAXRoleAttribute: "AXWindow", kAXTitleAttribute: "Notes", kAXChildrenAttribute: [treeBtn, treeEditor]],
        AXKey(element: treeBtn): [kAXRoleAttribute: "AXButton", kAXIdentifierAttribute: "magnifyingglass"],
        AXKey(element: treeEditor): [kAXRoleAttribute: "AXTextArea", kAXTitleAttribute: "Note"],
    ]
    let rendered = AX.tree(
        of: treeWin,
        deadline: Date().addingTimeInterval(5),
        read: { el, names in
            let dict = treeAttrs[AXKey(element: el)] ?? [:]
            var out: [String: Any] = [:]
            for name in names { if let v = dict[name] { out[name] = v } }
            return out
        },
        fallbackText: { CFEqual($0, treeEditor) ? "Notes marker text" : nil },
        isSystemSymbol: { $0 == "magnifyingglass" }
    )
    #expect(rendered.text.contains("symbol=\"magnifyingglass\""))
    #expect(rendered.text.contains("value=\"Notes marker text\""))
    #expect(rendered.hasText)
}

@Test func sfSymbolHintsHelpLabelsAndDisclosureStatesSurfaceWithoutBloat() throws {
    // Live AppKit SF Symbol check works safely off-main too and rejects non-symbols.
    #expect(AX.sfSymbolName(from: "magnifyingglass") == "magnifyingglass")
    #expect(AX.sfSymbolName(from: "square.and.pencil") == "square.and.pencil")
    #expect(AX.sfSymbolName(from: "_NS:42") == nil)
    #expect(AX.sfSymbolName(from: "not.a.real.symbol.xyz") == nil)
    #expect(AX.sfSymbolName(from: "SubmitButton") == nil)

    // Walk integration: icon-only button with child AXImage SF symbol + AXHelp tooltip, labelled button (no symbol bloat),
    // collapsed disclosure triangle & group, and marker-text fallback on an empty AXValue rich editor (never on secure field).
    let iconImage = AXUIElementCreateApplication(42001)
    let iconButton = AXUIElementCreateApplication(42002)
    let labelledButton = AXUIElementCreateApplication(42003)
    let disclosure = AXUIElementCreateApplication(42004)
    let richEditor = AXUIElementCreateApplication(42005)
    let passwordField = AXUIElementCreateApplication(42006)
    let window = AXUIElementCreateApplication(42000)

    let attrs: [AXKey: [String: Any]] = [
        AXKey(element: window): [kAXRoleAttribute: "AXWindow", kAXTitleAttribute: "Test", kAXChildrenAttribute: [iconButton, labelledButton, disclosure, richEditor, passwordField]],
        AXKey(element: iconButton): [kAXRoleAttribute: "AXButton", kAXHelpAttribute: "Compose message", kAXChildrenAttribute: [iconImage]],
        AXKey(element: iconImage): [kAXRoleAttribute: "AXImage", kAXIdentifierAttribute: "square.and.pencil"],
        AXKey(element: labelledButton): [kAXRoleAttribute: "AXButton", kAXTitleAttribute: "Send", kAXIdentifierAttribute: "paperplane"],
        AXKey(element: disclosure): [kAXRoleAttribute: "AXDisclosureTriangle", kAXTitleAttribute: "Advanced", kAXValueAttribute: NSNumber(value: 0)],
        AXKey(element: richEditor): [kAXRoleAttribute: "AXTextArea", kAXTitleAttribute: "Body"],
        AXKey(element: passwordField): [kAXRoleAttribute: "AXTextField", kAXSubroleAttribute: "AXSecureTextField", kAXTitleAttribute: "Password"],
    ]
    var fallbackCalledOnSecure = false
    let io = Actuator.WalkIO(
        read: { element, names in
            let stored = attrs[AXKey(element: element)] ?? [:]
            var out: [String: Any] = [:]
            for name in names { if let v = stored[name] { out[name] = v } }
            return out
        },
        labelText: { _ in nil },
        offered: { element, _ in
            if CFEqual(element, iconButton) || CFEqual(element, labelledButton) || CFEqual(element, disclosure) { return ["press"] }
            if CFEqual(element, richEditor) || CFEqual(element, passwordField) { return ["replaceText"] }
            return []
        },
        childrenAttribute: { _, _ in nil },
        fallbackText: { element in
            if CFEqual(element, passwordField) { fallbackCalledOnSecure = true; return "SECRET" }
            if CFEqual(element, richEditor) { return "Marker fallback content" }
            return nil
        },
        isSystemSymbol: { ["square.and.pencil", "paperplane"].contains($0) }
    )

    let walked = Actuator.walk([window], menu: false, origin: .zero, find: nil, catalyst: true, io: io)
    let iconEntry = try #require(walked.elements.first { $0["symbol"] as? String == "square.and.pencil" })
    #expect(iconEntry["title"] as? String == "Compose message", "icon-only button picks up AXHelp and child SF Symbol")

    let sendEntry = try #require(walked.elements.first { $0["title"] as? String == "Send" })
    #expect(sendEntry["symbol"] == nil, "already-labelled controls omit symbol to avoid AX bloat")

    let discEntry = try #require(walked.elements.first { $0["role"] as? String == "AXDisclosureTriangle" })
    #expect(discEntry["expanded"] as? Bool == false, "collapsed disclosure triangle exposes expanded: false")

    let editorEntry = try #require(walked.elements.first { $0["role"] as? String == "AXTextArea" })
    #expect(editorEntry["value"] as? String == "Marker fallback content")

    let pwEntry = try #require(walked.elements.first { $0["subrole"] as? String == "AXSecureTextField" })
    #expect(pwEntry["value"] == nil && !fallbackCalledOnSecure, "text-marker fallback must NEVER touch secure fields")

    // Actuator.locate finds icon-only controls by SF Symbol name too.
    let located = Actuator.locate(walked.elements, name: "square.and.pencil", role: "button", within: nil)
    #expect(located.count == 1 && located.first?["title"] as? String == "Compose message")
}

// MARK: - Multi-display overview & Slipstream HUD capture hygiene

@Test func multiDisplayOverviewLayoutCursorDisplayAndHudExclusionAreExact() throws {
    // 1. Capture hygiene: excludes own PID AND sibling Aux Computer Use helper bundle IDs (Observer/LivePanel HUD).
    let myPid = getpid()
    #expect(WindowCapture.shouldExcludeFromScreenCapture(pid: myPid, bundleId: nil, selfPid: myPid))
    #expect(WindowCapture.shouldExcludeFromScreenCapture(pid: myPid + 100, bundleId: "dev.aux.browser.daemon.computer-use", selfPid: myPid))
    #expect(WindowCapture.shouldExcludeFromScreenCapture(pid: myPid + 101, bundleId: "dev.aux.browser.computer-use", selfPid: myPid))
    #expect(WindowCapture.shouldExcludeFromScreenCapture(pid: myPid + 102, bundleId: "dev.aux.rig.computer-use", selfPid: myPid))
    #expect(!WindowCapture.shouldExcludeFromScreenCapture(pid: myPid + 103, bundleId: "com.apple.Safari", selfPid: myPid))

    // 2. Cursor display lookup handles negative multi-display coordinates and edge fallback.
    let frames: [(id: Int, frame: CGRect)] = [
        (1, CGRect(x: 0, y: 0, width: 1512, height: 982)),
        (2, CGRect(x: -1920, y: -100, width: 1920, height: 1080)),
    ]
    #expect(Displays.displayContaining(point: CGPoint(x: 400, y: 300), in: frames) == 1)
    #expect(Displays.displayContaining(point: CGPoint(x: -500, y: 200), in: frames) == 2)
    #expect(Displays.displayContaining(point: CGPoint(x: 1512, y: 982), in: frames) == 1, "bottom-right edge clamps to nearest display")

    // 3. Single display produces no overview strip.
    let main = WindowCapture.DisplayInfo(display: 1, name: "Built-in", frame: CGRect(x: 0, y: 0, width: 1512, height: 982), scale: 2, main: true)
    let left = WindowCapture.DisplayInfo(display: 2, name: "Studio Display", frame: CGRect(x: -2560, y: 0, width: 2560, height: 1440), scale: 2, main: false)
    #expect(WindowCapture.overviewLayout(displays: [main], activeDisplay: 1, cursorDisplay: 1) == nil)

    // 4. Multi-display layout sorts spatially left-to-right, preserves aspect ratio, and composites cleanly.
    let layout = try #require(WindowCapture.overviewLayout(displays: [main, left], activeDisplay: 1, cursorDisplay: 2))
    #expect(layout.tiles.map(\.display) == [2, 1], "left display appears before main display")
    #expect(layout.tiles[0].cursor && !layout.tiles[0].active)
    #expect(layout.tiles[1].active && !layout.tiles[1].cursor && layout.tiles[1].main)
    #expect(layout.width <= 960 && layout.height > 48)
    for tile in layout.tiles {
        #expect(tile.rect.minX >= 0 && tile.rect.maxX <= CGFloat(layout.width))
        #expect(tile.rect.minY >= 0 && tile.rect.maxY <= CGFloat(layout.height))
    }

    func solidImage(r: CGFloat, g: CGFloat, b: CGFloat) throws -> CGImage {
        let ctx = try #require(CGContext(data: nil, width: 80, height: 50, bitsPerComponent: 8, bytesPerRow: 0,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        ctx.setFillColor(CGColor(red: r, green: g, blue: b, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: 80, height: 50))
        return try #require(ctx.makeImage())
    }
    let composite = try WindowCapture.composeOverview(
        images: [1: try solidImage(r: 0.2, g: 0.6, b: 0.9), 2: try solidImage(r: 0.9, g: 0.5, b: 0.2)],
        layout: layout
    )
    #expect(composite.width == layout.width && composite.height == layout.height)
}
