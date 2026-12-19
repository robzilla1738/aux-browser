import AppKit
import ApplicationServices
import AuxComputerUseKit

typealias AXActions = AuxComputerUseKit.Accessibility

/// The helper owns window-server integration, launch restrictions and action reporting.
extension AXActions {
    /// Aux processes are excluded from the helper's own actuation targets.
    static let refusedBundles: Set<String> = [
        "dev.aux.browser", "dev.aux.browser.canary", "dev.aux.browser.daemon.computer-use", "dev.aux.browser.computer-use",
    ]

    /// AX ranges and the returned cursor use UTF-16 offsets. Request one extra unit at either end
    /// so a caller can start on either half of a surrogate pair without damaging the character.
    /// Falls back through `AXValue`, `AXTextMarkerRange`, and `AXVisibleCharacterRange` for
    /// WebKit, Mail, Notes, PDFKit, and rich editors that leave `AXNumberOfCharacters` / `AXValue` empty.
    static func textPage(of element: AXUIElement, offset: Int, length: Int, markerIO: AX.MarkerTextIO = .live) -> JSON {
        var reportedZero = false
        if let count: NSNumber = attribute(element, kAXNumberOfCharactersAttribute), count.intValue >= 0 {
            let total = count.intValue
            if total == 0 {
                reportedZero = true
            } else {
                let start = min(total, offset), lower = max(0, start - 1)
                var range = CFRange(location: lower, length: min(total - lower, length + 2))
                if let parameter = AXValueCreate(.cfRange, &range) {
                    var result: CFTypeRef?
                    if AXUIElementCopyParameterizedAttributeValue(element, kAXStringForRangeParameterizedAttribute as CFString, parameter, &result) == .success,
                       let text = result as? String, (text as NSString).length == range.length {
                        return textPage(text as NSString, base: lower, total: total, offset: start, length: length)
                    }
                }
            }
        }
        if let text = AX.string(element, kAXValueAttribute) as NSString? {
            return textPage(text, base: 0, total: text.length, offset: offset, length: length)
        }
        if let fallback = AX.fallbackText(of: element, io: markerIO) as NSString? {
            return textPage(fallback, base: 0, total: fallback.length, offset: offset, length: length)
        }
        if reportedZero {
            return ["text": "", "offset": 0, "end": 0, "total": 0]
        }
        return [:]
    }

    static func textPage(_ text: NSString, base: Int, total: Int, offset: Int, length: Int) -> JSON {
        var start = min(total, offset) - base, end = min(text.length, start + length)
        if start < text.length, start > 0, UTF16.isTrailSurrogate(text.character(at: start)) { start -= 1 }
        if end < text.length, UTF16.isTrailSurrogate(text.character(at: end)) { end += 1 }
        return ["text": text.substring(with: NSRange(location: start, length: end - start)),
                "offset": base + start, "end": base + end, "total": total]
    }

    /// Polls `done` every 2 ms until it holds or `within` passes; → whether it held. A read-back in place of a fixed sleep:
    /// an app that applied the value at once is read at once.
    /// The longest a value is read back for before the next way of setting it is tried: an app that applies it at once is
    /// read at once, so this is waited out only by an app that never shows it.
    static let valueWindow: TimeInterval = 0.15
    static func readBack(within: TimeInterval, _ done: () -> Bool) -> Bool {
        Settle.until(done, limit: within, step: 0.002, now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) })
    }

    /// The scroll bar value (0 to 1) that brings a control to the middle of what its scroll area shows, along one
    /// axis: each a start and a length in screen points. nil when the control already shows whole there, or the
    /// content does not scroll that way.
    static func scrollValue(element: (start: CGFloat, length: CGFloat), content: (start: CGFloat, length: CGFloat), shown: (start: CGFloat, length: CGFloat)) -> Double? {
        let room = content.length - shown.length
        guard room > 1 else { return nil }
        if element.start >= shown.start, element.start + element.length <= shown.start + shown.length { return nil }
        let offset = element.start + element.length / 2 - content.start - shown.length / 2
        return Double(min(1, max(0, offset / room)))
    }

    /// Brings a control into view through every enclosing scroll area (handling nested `AXScrollArea`s):
    /// adjusts each scroll area from innermost to outermost, re-reading the element's updated position
    /// after each adjustment so outer scroll views center it accurately too.
    private static func scrollIntoView(_ element: AXUIElement) -> AXError {
        scrollIntoView(
            element,
            parentOf: { attribute($0, kAXParentAttribute) },
            roleOf: { AX.string($0, kAXRoleAttribute) },
            frameOf: frame(of:),
            contentsOf: { (attribute($0, kAXContentsAttribute) as [AXUIElement]?) ?? [] },
            setBar: { area, vertical, value in
                guard let bar = scrollBar(area, vertical: vertical) else { return .actionUnsupported }
                return AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: value))
            }
        )
    }

    static func scrollIntoView(
        _ element: AXUIElement,
        parentOf: (AXUIElement) -> AXUIElement?,
        roleOf: (AXUIElement) -> String?,
        frameOf: (AXUIElement) -> CGRect?,
        contentsOf: (AXUIElement) -> [AXUIElement],
        setBar: (AXUIElement, Bool, Double) -> AXError
    ) -> AXError {
        guard var place = frameOf(element) else { return .actionUnsupported }
        var parent = parentOf(element)
        var foundArea = false
        var lastError: AXError?
        for _ in 0..<40 {
            guard let area = parent else { break }
            // What the area scrolls is everything in it: a plain view that holds the controls is not itself an
            // Accessibility element, so the area's contents are then the controls, and their extent is their union.
            if roleOf(area) == "AXScrollArea", let shown = frameOf(area),
               let content = contentsOf(area).compactMap(frameOf).reduce(nil as CGRect?, { $0?.union($1) ?? $1 }) {
                foundArea = true
                var adjusted = false
                for vertical in [true, false] {
                    let value = vertical
                        ? scrollValue(element: (place.minY, place.height), content: (content.minY, content.height), shown: (shown.minY, shown.height))
                        : scrollValue(element: (place.minX, place.width), content: (content.minX, content.width), shown: (shown.minX, shown.width))
                    guard let value else { continue }
                    let status = setBar(area, vertical, value)
                    if status == .success { adjusted = true } else { lastError = status }
                }
                if adjusted, let updated = frameOf(element) {
                    place = updated
                }
            }
            parent = parentOf(area)
        }
        if foundArea { return lastError ?? .success }
        return .actionUnsupported
    }

    /// The window server's id of an Accessibility window, by the system's own mapping (resolved by name;
    /// nil where it is missing). Exact where matching frames is not: a window still animating open, or
    /// two windows of one size in one place.
    private static let windowNumber: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError)? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
        return unsafeBitCast(symbol, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
    }()
    static func windowId(of window: AXUIElement) -> CGWindowID? {
        var id: CGWindowID = 0
        guard let windowNumber, windowNumber(window, &id) == .success, id != 0 else { return nil }
        return id
    }

    /// The sheets attached to a window, and theirs (a confirmation over a save sheet).
    private static func sheets(of window: AXUIElement, depth: Int = 0) -> [AXUIElement] {
        guard depth < 4 else { return [] }
        let found = ((attribute(window, kAXChildrenAttribute) as [AXUIElement]?) ?? []).filter { AX.string($0, kAXRoleAttribute) == "AXSheet" }
        return found + found.flatMap { sheets(of: $0, depth: depth + 1) }
    }

    /// The AX window for a CGWindowList window of `pid`: the one the system maps to that id, else the
    /// one whose frame matches exactly one.
    static func window(_ id: CGWindowID, pid: pid_t) -> AXUIElement? {
        window(id, pid: pid, windows: attribute(AXUIElementCreateApplication(pid), kAXWindowsAttribute) ?? [])
    }

    static func window(_ id: CGWindowID, pid: pid_t, windows: [AXUIElement]) -> AXUIElement? {
        // By the system's own mapping first: it needs no bounds, so a minimised window (which the window server no
        // longer lists with its frame) is still found and can be restored.
        if let exact = windows.first(where: { windowId(of: $0) == id }) { return exact }
        // A sheet is a window of its own to the window server and a child of its parent to Accessibility: it is
        // not among the app's windows, so an export or save sheet named by its own id was never found.
        let attached = windows.flatMap { sheets(of: $0) }
        if let sheet = attached.first(where: { windowId(of: $0) == id }) { return sheet }
        guard let bounds = windowBounds(id, pid: pid) else { return nil }
        let all = windows + attached
        return pick(all.map { frame(of: $0) ?? .null }, bounds: bounds).map { all[$0] }
    }

    static func readBackState(of element: AXUIElement, action: String, secure: Bool,
                              read: (AXUIElement, [String]) -> [String: Any] = AXActions.read) -> (readBack: JSON, observed: String?, stateActual: Bool?) {
        var names = [kAXTitleAttribute, kAXEnabledAttribute]
        if !secure { names.append(kAXValueAttribute) }
        let stateAction = stateActions[action]
        if let stateAction { names.append(stateAction.attribute) }
        let values = read(element, names)
        var readBack: JSON = [:]
        let observed = secure ? nil : valueText(values[kAXValueAttribute])
        if let observed { readBack["value"] = String(observed.prefix(AX.maxValue)) }
        readBack["title"] = text(values[kAXTitleAttribute])
        readBack["enabled"] = values[kAXEnabledAttribute] as? Bool
        let stateActual = stateAction.flatMap { values[$0.attribute] as? Bool }
        return (readBack, observed, stateActual)
    }

    /// Performs one action on an element and reads the result back from it. With `watch` (the app's
    /// process, when its notifications are listened to) the read-back waits until the app has settled
    /// (`Settle`) and the result says what was heard: `activity`, `settled`. Without it, for `settle`.
    static func perform(_ name: String, on element: AXUIElement, value: String?, app: NSRunningApplication, settle: TimeInterval = 0.15,
                        watch: pid_t? = nil, least: TimeInterval = Settle.leastFirst, secure knownSecure: Bool? = nil) -> JSON {
        let frontBefore = NSWorkspace.shared.frontmostApplication?.bundleIdentifier, activeBefore = app.isActive
        let mark = watch.flatMap(ChangeWatch.shared.mark(pid:))
        let secure = knownSecure ?? AX.isSecure(element)
        var status: AXError
        var numeric = false
        // Whether the element now reads the wanted value. A numeric control reads back as a number: 0.5 and "0.50" are the same value.
        func currentValue() -> String? {
            let value: CFTypeRef? = AX.attribute(element, kAXValueAttribute)
            return valueText(value)
        }
        func matches(_ read: String?, _ wanted: String) -> Bool {
            guard let read else { return false }
            if numeric, let wanted = Double(wanted), let got = Double(read) { return abs(got - wanted) < 0.0005 }
            return read == wanted
        }
        switch name {
        case "setValue", "replaceText":
            var current: CFTypeRef?
            if !secure { AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &current) }
            numeric = !secure && name == "setValue" && current is NSNumber
            let wanted = value!, window = max(settle, valueWindow)
            let set = { setValue(wanted, on: element, like: numeric ? current : nil) }
            let readsBack = { (within: TimeInterval) in AXActions.readBack(within: within) { matches(currentValue(), wanted) } }
            if name == "replaceText" {
                // A background text field that accepts AXValue does not need a field editor or to borrow the keyboard.
                // Another toolkit might accept the write without applying it. Keep its selection path when the read-back differs.
                if !secure, !activeBefore, (attribute(element, kAXFocusedAttribute) as Bool?) == false,
                   isSettable(element, kAXValueAttribute) {
                    status = set()
                    if status == .success && readsBack(window) { break }
                    AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &current)
                }
                // Preserve the focused edit path and the notifications from replacing a text selection.
                // On a secure field, read only character count so AXValue is never requested.
                let length = secure
                    ? ((attribute(element, kAXNumberOfCharactersAttribute) as NSNumber?)?.intValue ?? 0)
                    : ((current as? String) ?? "").utf16.count
                var range = CFRange(location: 0, length: length)
                if let all = AXValueCreate(.cfRange, &range) { _ = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, all) }
                status = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, value! as CFString)
            } else {
                status = set()
            }
            // An app can accept either and change nothing: AccessKit's fields ignore a replaced selection, and its
            // number fields take a value only while they have the keyboard focus. The value is set then, focused. Each
            // step reads the value back as soon as the app has it, for `settle` at most, instead of waiting it out.
            guard !secure else { break }
            if !readsBack(window), name == "replaceText" {
                status = set()
                _ = readsBack(window)
            }
            if status == .success, !matches(currentValue(), wanted), isSettable(element, kAXFocusedAttribute),
               AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
                _ = AXActions.readBack(within: window) { (attribute(element, kAXFocusedAttribute) as Bool?) == true }
                status = set()
            }
        default:
            if stateActions[name] != nil || scrollActions[name] != nil {
                status = dispatch(name, on: element)
            } else if name == "scrollToVisible", !actionNames(element).contains(actions[name]!) {
                status = scrollIntoView(element)
            } else {
                status = AXUIElementPerformAction(element, actions[name]! as CFString)
            }
        }
        // Let the app apply it before reading back.
        let heard = mark.map { ChangeWatch.shared.settle($0, first: settle, least: least) }
        if heard == nil, least > 0 { Thread.sleep(forTimeInterval: settle) }
        let frontAfter = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        let (readBack, observed, stateActual) = readBackState(of: element, action: name, secure: secure)
        var result: JSON = [
            "performed": status == .success, "axError": Int(status.rawValue), "action": name, "readBack": readBack,
            "frontmostBefore": frontBefore as Any, "frontmostAfter": frontAfter as Any,
            "targetActivated": !activeBefore && app.isActive, "frontmostChanged": frontBefore != frontAfter,
        ]
        if !secure, valueActions.contains(name), let value, let observed { result["valueMatches"] = matches(observed, value) }
        if let state = stateActions[name], let actual = stateActual {
            result["stateMatches"] = actual == state.value
            let field = name == "focus" ? "focused" : name == "select" ? "selected" : "expanded"
            result["after"] = [field: actual]
        }
        if let heard { result["activity"] = heard.activity; result["settled"] = heard.settled }
        return result
    }
}
